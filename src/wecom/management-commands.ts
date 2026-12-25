import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { WecomCommandDeps } from './commands';
import { supportedModels, normalizeModelSelection } from '../agent/models';
import { claudeCapability, codexCapability } from '../agent/capability';
import { resolveWorkingDirectory } from '../policy/workspace';
import { evaluateRunPolicy } from '../policy/run-policy';
import { listRecentSessions } from '../session/history';
import { listCodexThreadHistory } from '../session/codex-history';
import type { SessionCatalogIdentity } from '../session/catalog';
import { restoreGroupSession, setGroupResume } from '../session/group-resume';

const DEFAULTS = { model: 'default', messageReply: 'stream', showToolCalls: true, cotMessages: 'off', maxConcurrentRuns: 10, runIdleTimeoutMinutes: 0 };
type PreferenceKey = keyof typeof DEFAULTS;
const candidates = new Map<string, { owner: object; sender: string; identity: SessionCatalogIdentity; expires: number; sessionId?: string; threadId?: string }>();

/** Handle platform-specific management commands; deps binds every operation to the current profile/scope. */
export async function handleManagementCommand(name: string, arg: string, deps: WecomCommandDeps): Promise<string | undefined> {
  const { profile, management, scopeId, sessions, workspaces } = deps;
  const cwd = workspaces.cwdFor(scopeId) ?? profile.workspaces.default ?? '';
  const parts = arg.split(/\s+/).filter(Boolean);
  const prefix = `${scopeId}::`;
  switch (name) {
    case 'config': {
      if (!arg) return Object.entries(DEFAULTS).map(([key, value]) => `${key}: ${key === 'model' ? normalizeModelSelection(profile.agentKind, profile.preferences.model) : key === 'messageReply' ? profile.preferences.messageReply === 'text' && profile.preferences.messageReplyMigrated ? 'text' : 'stream' : (profile.preferences as Record<string, unknown>)[key] ?? value}`).join('\n')
        + `\n允许用户: ${profile.access.allowedUsers.join(', ') || '(无)'}\n管理员: ${profile.access.admins.join(', ') || '(仅所有者)'}\n允许群: ${profile.access.allowedChats.join(', ') || '(无)'}` + '\n用法：/config set <配置项> <值>；/config reset <配置项>\n影响后续运行；当前任务保持原配置。访问权限使用 /invite、/remove。\nmodel 可选：' + supportedModels(profile.agentKind).map((m) => m.value).join(', ');
      if (!management) return '配置保存接口不可用。';
      const [action, key, raw] = parts;
      if ((action !== 'set' && action !== 'reset') || !key || !Object.hasOwn(DEFAULTS, key) || parts.length !== (action === 'set' ? 3 : 2)) return '用法：/config set <配置项> <值> 或 /config reset <配置项>；/config 查看可修改项。';
      const value = action === 'reset' ? undefined : preferenceValue(key as PreferenceKey, raw!, deps);
      await management.update((next) => {
        if (deps.senderId && deps.senderId !== next.wecom?.ownerUserId && !next.access.admins.includes(deps.senderId)) throw new Error('管理权限已被撤销');
        const preferences = next.preferences as Record<string, unknown>;
        if (value === undefined) delete preferences[key]; else preferences[key] = value;
        if (key === 'messageReply') next.preferences.messageReplyMigrated = true;
      });
      return `已保存 ${key}，后续运行生效；当前任务不受影响。`;
    }
    case 'invite':
    case 'remove': {
      if (!management) return '配置保存接口不可用。';
      if (arg === 'resume') {
        if (deps.chatType !== 'group' || !deps.chatId) return '请在目标群执行此命令。';
        if (!management.configPath || !deps.isAdmin || !deps.senderId) return '只有管理员可修改群会话恢复权限。';
        const sender = deps.senderId;
        return setGroupResume(
          { channel: 'wecom', configPath: management.configPath, chatId: deps.chatId },
          name === 'invite', management.profileName,
          latest => sender === latest.wecom?.ownerUserId || latest.access.admins.includes(sender),
        );
      }
      const kind = parts[0];
      let id = parts.slice(1).join(' ').trim();
      if ((kind === 'user' || kind === 'admin') && id.startsWith('@')) {
        const query = id.slice(1).trim();
        if (!query || query.length > 100 || /[\r\n]/.test(query)) return '请提供一个有效的 @姓名 或 userid。';
        const knownIds = [...profile.access.allowedUsers, ...profile.access.admins, profile.wecom?.ownerUserId];
        if (knownIds.includes(query)) id = query;
        else {
          const resolved = await management.resolveMember(query);
          if (!resolved.userid) return resolved.message ?? '无法确定目标人员，未修改权限。';
          id = resolved.userid;
        }
        // Directory lookup is asynchronous: recheck the operator after another admin may have revoked access.
        if (deps.senderId && deps.senderId !== profile.wecom?.ownerUserId && !profile.access.admins.includes(deps.senderId)) return '管理员权限已被撤销，未修改权限。';
      }
      let field: 'allowedUsers' | 'admins' | 'allowedChats';
      let ids: string[];
      if ((kind === 'user' || kind === 'admin') && id && !id.startsWith('@') && /^[a-zA-Z0-9_.@-]+$/.test(id)) {
        field = kind === 'user' ? 'allowedUsers' : 'admins'; ids = [id];
      } else if (kind === 'group' && parts.length === 1) {
        if (deps.chatType !== 'group' || !deps.chatId) return '请在目标群执行此命令。';
        field = 'allowedChats'; ids = [deps.chatId];
      } else if (name === 'invite' && arg === 'all group') {
        field = 'allowedChats'; ids = management.groups();
        if (!ids.length) return '暂无已知群；请先在目标群给机器人发送消息。';
      } else return '用法：/invite 或 /remove user|admin <userid>；群授权使用 group。无法从显示名确定用户，请提供 userid。';
      if (name === 'remove' && ids.includes(profile.wecom?.ownerUserId ?? '')) return '不能移除所有者的固有权限。';
      let changed = 0;
      await management.update((next) => {
        if (deps.senderId && deps.senderId !== next.wecom?.ownerUserId && !next.access.admins.includes(deps.senderId)) throw new Error('管理权限已被撤销');
        const values = new Set(next.access[field]);
        for (const target of ids) {
          if (name === 'invite') { if (!values.has(target)) changed++; values.add(target); }
          else if (values.delete(target)) changed++;
        }
        next.access[field] = [...values];
      });
      return `已${name === 'invite' ? '添加' : '移除'} ${changed} 项，${ids.length - changed} 项无需变更。立即生效。${arg === 'all group' ? '\n范围仅为当前机器人的已知群，不代表全部已加入群。' : ''}`;
    }
    case 'cd':
    case 'ws': {
      const sub = name === 'cd' ? 'cd' : parts[0] ?? 'list';
      const alias = parts.slice(1).join(' ');
      if (sub === 'list') {
        const rows = Object.entries(workspaces.listNamed()).filter(([key]) => key.startsWith(prefix));
        return `当前目录：${cwd}\n${rows.map(([key, path]) => `${key.slice(prefix.length)}: ${path}`).join('\n') || '暂无命名工作区。'}`;
      }
      if (sub !== 'cd' && (!alias || alias.length > 100)) return '用法：/ws save|use|remove <名称>（1–100 字符）';
      if (sub === 'save') {
        const resolved = await resolveWorkingDirectory(cwd);
        if (!resolved.ok) return resolved.userVisible;
        workspaces.saveNamed(prefix + alias, resolved.cwdRealpath); await workspaces.flush(); return `已保存工作区：${alias}`;
      }
      if (sub === 'remove' || sub === 'rm') {
        const removed = workspaces.removeNamed(prefix + alias); await workspaces.flush(); return removed ? '已删除工作区别名，目录文件未删除。' : '未找到工作区别名。';
      }
      if (sub !== 'cd' && sub !== 'use') return '用法：/ws list|save|use|remove';
      let target = sub === 'cd' ? arg : workspaces.getNamed(prefix + alias);
      if (!target) return '用法：/cd <绝对路径> 或 /ws use <有效工作区别名>。';
      if (target.startsWith('~/') || target.startsWith('~\\')) target = join(homedir(), target.slice(2));
      if (!isAbsolute(target)) return '请使用绝对路径或 ~/ 路径。';
      const resolved = await resolveWorkingDirectory(target);
      if (!resolved.ok) return resolved.userVisible;
      await deps.resetScope?.();
      clearSession(deps);
      workspaces.setCwd(scopeId, resolved.cwdRealpath);
      await Promise.all([workspaces.flush(), sessions.flush(), deps.sessionCatalog?.flush()]);
      return `已切换工作目录：${resolved.cwdRealpath}\n会话已重置。`;
    }
    case 'timeout': {
      if (!arg) return `当前会话空闲超时：${sessions.getIdleTimeoutMinutes(scopeId) ?? profile.preferences.runIdleTimeoutMinutes ?? 0} 分钟（0 为关闭）\n来源：${sessions.getIdleTimeoutMinutes(scopeId) === undefined ? '全局默认' : '会话覆盖'}\n/timeout 1–120|off|default；后续运行生效。`;
      if (arg === 'default') sessions.clearIdleTimeoutOverride(scopeId);
      else if (arg === 'off' || arg === '0') sessions.setIdleTimeoutMinutes(scopeId, 0);
      else if (/^\d+$/.test(arg) && +arg >= 1 && +arg <= 120) sessions.setIdleTimeoutMinutes(scopeId, +arg);
      else return '用法：/timeout [1-120|off|default]';
      await sessions.flush(); return '已更新会话空闲超时，后续运行生效。';
    }
    case 'status': return `profile: ${management?.profileName ?? '当前'}\nagent: ${profile.agentKind}\nmodel: ${normalizeModelSelection(profile.agentKind, profile.preferences.model)}\n工作目录: ${cwd}\n会话: ${scopeId}\n运行: ${deps.activeRuns.get(scopeId) ? '执行中' : '无活动任务'}；处理/排队消息: ${deps.queued ?? 0}\n连接: ${deps.connected === false ? '未连接' : '已连接'}\n空闲超时: ${sessions.getIdleTimeoutMinutes(scopeId) ?? profile.preferences.runIdleTimeoutMinutes ?? 0} 分钟`;
    case 'ps': return `#1 ${management?.instanceId ?? '(未注册)'}\nprofile: ${management?.profileName ?? '当前'}\nPID: ${process.pid}\nagent: ${profile.agentKind}\n连接: ${deps.connected === false ? '未连接' : '已连接'}\n活动任务: ${deps.activeRuns.snapshot().length}\n仅列出当前企业微信 profile。`;
    case 'exit':
    case 'reconnect': {
      if (!management?.lifecycle || !deps.afterReply) return '当前运行方式不支持生命周期管理。';
      if (name === 'exit' && !(arg === '#1' || arg === '1' || (management.instanceId && arg === management.instanceId))) return '仅允许关闭 /ps 中的当前实例；用法：/exit <id|#1>。';
      if (name === 'reconnect' && arg) return '用法：/reconnect';
      deps.afterReply(name); return name === 'exit' ? '正在关闭当前企业微信 profile，其他机器人不受影响。' : '正在停止当前任务并重连。';
    }
    case 'doctor': {
      if (!management) return '诊断接口不可用。';
      const dir = await resolveWorkingDirectory(cwd);
      return `工作目录: ${dir.ok ? '可访问' : '不可访问'}\n连接: ${deps.connected === false ? '未连接' : '已连接'}\n${await management.doctor()}\n诊断仅执行固定检查，不执行描述中的指令。`;
    }
    case 'resume': return resume(arg, deps, cwd);
    default: return undefined;
  }
}

/** Validate the supported key/value pair using the current agent's model catalog. */
function preferenceValue(key: PreferenceKey, raw: string, deps: WecomCommandDeps): string | number | boolean {
  if (key === 'model' && supportedModels(deps.profile.agentKind).some((model) => model.value === raw)) return raw;
  if (key === 'messageReply' && ['stream', 'text'].includes(raw)) return raw === 'stream' ? 'card' : 'text';
  if (key === 'cotMessages' && ['off', 'brief', 'detailed'].includes(raw)) return raw;
  if (key === 'showToolCalls' && ['true', 'false'].includes(raw)) return raw === 'true';
  if ((key === 'maxConcurrentRuns' || key === 'runIdleTimeoutMinutes') && /^\d+$/.test(raw)) {
    const value = +raw;
    if (value >= (key === 'maxConcurrentRuns' ? 1 : 0) && value <= (key === 'maxConcurrentRuns' ? 50 : 120)) return value;
  }
  throw new Error(`配置值无效：${key}；请使用 /config 查看可修改项。`);
}

/** Clear the current scope's sessions and timeout without altering another conversation. */
function clearSession(deps: WecomCommandDeps): void {
  deps.sessions.clear(deps.scopeId);
  deps.sessions.clearIdleTimeoutOverride(deps.scopeId);
  for (const entry of deps.sessionCatalog?.entries() ?? []) if (entry.scopeId === deps.scopeId) deps.sessionCatalog?.archiveActive(entry);
}

/** List compatible history and apply short-lived, scope-bound restore tokens. */
async function resume(arg: string, deps: WecomCommandDeps, cwd: string): Promise<string> {
  if (deps.chatType === 'group' && !arg.startsWith('use '))
    return '群聊不展示历史，请私聊使用 /resume。已授权群可使用 /resume use <原始会话ID>。';
  if (!deps.sessionCatalog || !deps.senderId) return '会话历史接口不可用。';
  const workspace = await resolveWorkingDirectory(cwd);
  if (!workspace.ok) return workspace.userVisible;
  const profile = deps.profile;
  const policy = evaluateRunPolicy({ scope: { source: 'im', actorId: deps.senderId, ...(deps.chatId ? { chatId: deps.chatId } : {}) }, prompt: '', attachments: [], requestedCwd: cwd, cwdRealpath: workspace.cwdRealpath,
    access: { ok: true, reason: deps.isAdmin ? 'allowed-admin' : 'allowed-user' }, capability: profile.agentKind === 'claude' ? claudeCapability(profile) : codexCapability(profile), profileConfig: profile, now: Date.now(), codexHome: profile.codex?.codexHome, inheritCodexHome: profile.codex?.inheritCodexHome });
  if (!policy.ok) return policy.rejectReason.userVisible;
  const identity: SessionCatalogIdentity = { scopeId: deps.scopeId, agentId: profile.agentKind, cwdRealpath: workspace.cwdRealpath, policyFingerprint: policy.policyFingerprint };
  if (deps.chatType === 'group') {
    const management = deps.management;
    if (!management?.configPath || !deps.chatId || deps.scopeId !== 'wecom:group:' + deps.chatId)
      return '当前群配置不可用，无法恢复。';
    const snapshot = () => JSON.stringify([profile.permissions, profile.access, profile.sandbox, profile.codex,
      deps.workspaces.cwdFor(deps.scopeId) ?? profile.workspaces.default ?? '']);
    const before = snapshot();
    return restoreGroupSession({
      channel: 'wecom', chatId: deps.chatId, configPath: management.configPath, profile,
      profileDir: management.profileDir, catalog: deps.sessionCatalog, sessions: deps.sessions, identity,
      current: () => before === snapshot(),
      reset: async () => { await deps.resetScope?.(); },
    }, arg.slice(4).trim());
  }
  for (const [key, value] of candidates) if (value.expires <= Date.now()) candidates.delete(key);
  if (arg.startsWith('use ')) {
    const token = arg.slice(4).trim();
    const candidate = candidates.get(token);
    if (!candidate || candidate.owner !== deps.sessions || candidate.sender !== deps.senderId || JSON.stringify(candidate.identity) !== JSON.stringify(identity)) return '恢复令牌无效、过期或上下文已改变，请重新 /resume。';
    candidates.delete(token);
    const before = JSON.stringify([profile.permissions, profile.access, profile.sandbox, profile.codex]);
    await deps.resetScope?.();
    if (candidate.expires <= Date.now() || before !== JSON.stringify([profile.permissions, profile.access, profile.sandbox, profile.codex]) || cwd !== (deps.workspaces.cwdFor(deps.scopeId) ?? profile.workspaces.default ?? '')) {
      return '恢复上下文已改变或令牌已过期，请重新 /resume。';
    }
    clearSession(deps);
    deps.sessionCatalog.upsertActive({ ...identity, sessionId: candidate.sessionId, threadId: candidate.threadId });
    if (candidate.sessionId && profile.agentKind === 'claude') deps.sessions.set(deps.scopeId, candidate.sessionId, workspace.cwdRealpath);
    await Promise.all([deps.sessions.flush(), deps.sessionCatalog.flush()]);
    return '已恢复会话，下一条消息继续该会话。';
  }
  if (arg && (!/^\d+$/.test(arg) || +arg < 1 || +arg > 20)) return '用法：/resume [1-20] 或 /resume use <令牌>';
  const limit = arg ? +arg : 5;
  // Restrict history to entries recorded under this exact profile/scope/policy.
  const compatible = [...(deps.management?.history() ?? []), ...deps.sessionCatalog.entries()].filter((entry) => entry.scopeId === identity.scopeId && entry.agentId === identity.agentId && entry.cwdRealpath === identity.cwdRealpath && entry.policyFingerprint === identity.policyFingerprint);
  if (!compatible.length) return '暂无当前 agent、目录、权限兼容的已记录历史。';
  const history: Array<{ sessionId?: string; threadId?: string; label: string }> = profile.agentKind === 'claude'
    ? (await listRecentSessions(workspace.cwdRealpath, 20)).filter((entry) => compatible.some((known) => known.sessionId === entry.sessionId)).map((entry) => ({ sessionId: entry.sessionId, threadId: undefined, label: entry.preview }))
    : (await listCodexThreadHistory({ binary: profile.codex!.binaryPath, cwd: workspace.cwdRealpath, limit: 20, profileStateDir: deps.management?.profileDir ?? workspace.cwdRealpath, codexHome: profile.codex?.codexHome, inheritCodexHome: profile.codex?.inheritCodexHome })).filter((entry) => compatible.some((known) => known.threadId === entry.threadId)).map((entry) => ({ sessionId: undefined, threadId: entry.threadId, label: entry.preview }));
  for (const entry of compatible) if (!history.some((item) => profile.agentKind === 'claude' ? item.sessionId === entry.sessionId : item.threadId === entry.threadId)) history.push({ sessionId: entry.sessionId, threadId: entry.threadId, label: entry.lastSummary ?? '已记录会话' });
  for (const [token, candidate] of candidates) if (candidate.owner === deps.sessions && candidate.identity.scopeId === deps.scopeId && candidate.sender === deps.senderId) candidates.delete(token);
  while (candidates.size > 10000) candidates.delete(candidates.keys().next().value!);
  const rows = history.slice(0, limit).map((entry, index) => {
    const token = randomUUID();
    candidates.set(token, { owner: deps.sessions, sender: deps.senderId!, identity, expires: Date.now() + 600000, sessionId: entry.sessionId, threadId: entry.threadId });
    return `${index + 1}. ${entry.label.slice(0, 160)}\n/resume use ${token}`;
  });
  return rows.length ? rows.join('\n\n') + '\n令牌 10 分钟有效，仅当前会话可用。' : '暂无当前 agent、目录、权限兼容的已记录历史。';
}
