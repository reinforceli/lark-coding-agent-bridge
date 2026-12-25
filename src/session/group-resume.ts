import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentKind, ChannelKind, GroupResume, ProfileConfig } from '../config/profile-schema';
import { loadRootConfig, saveRootConfig, withConfigFileLock } from '../config/profile-store';
import { writeFileAtomic } from '../platform/atomic-write';
import type { SessionCatalog, SessionCatalogIdentity } from './catalog';
import type { SessionStore } from './store';
import { listCodexThreadHistory } from './codex-history';
import { claudeSessionExists } from './history';

type Group = { configPath: string; channel: ChannelKind; chatId: string };
type History = Partial<Record<ChannelKind, Record<string, Partial<Record<AgentKind, string[]>>>>>;
const platforms = ['feishu', 'wecom'] as const;
const validId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/;

/** @param group 当前群的可信消息上下文，拒绝原型属性和缺失的群 ID。 */
function validGroup(group: Group) {
  return !!group.chatId && !(group.chatId in Object.prototype);
}

/** @param group 群上下文 @param enabled 开关 @param profileName 接收机器人配置 @param admin 使用最新权限复核操作者 */
export async function setGroupResume(group: Group, enabled: boolean, profileName: string,
  admin: (profile: ProfileConfig) => boolean): Promise<string> {
  if (!validGroup(group)) return '请在目标群执行此命令。';
  return withConfigFileLock(group.configPath, async () => {
    const root = await loadRootConfig(group.configPath);
    const profile = root?.profiles[profileName];
    if (!root || !profile || profile.channelKind !== group.channel || !admin(profile))
      return '当前无管理权限，未修改配置。';
    const config = root.groupResume ??= {};
    const groups = config[group.channel] ??= {};
    const previous = groups[group.chatId];
    if (!previous && !enabled) return '当前群未开启会话恢复权限。';
    if (previous?.enabled !== enabled) {
      groups[group.chatId] = { codex: [], claude: [], ...previous, enabled };
      await saveRootConfig(root, group.configPath);
    }
    return enabled ? '已开启当前群的会话恢复权限。仅限本群的 Codex、Claude Code 会话。' : '已关闭当前群的会话恢复权限，保留原有绑定。';
  });
}

/** @param group 同一根配置下的所有机器人共享归属记录。 */
function historyPath(group: Group) {
  return join(dirname(group.configPath), 'group-sessions.json');
}

/** @param group 目标群，历史文件损坏时禁止覆盖或放行。 */
async function history(group: Group): Promise<History> {
  try {
    const data = JSON.parse(await readFile(historyPath(group), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('群历史格式错误');
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/** @param sources 手工绑定和自动归属 @param group 目标群 @param kind 智能体类型 @param id 原始 ID */
function ownership(sources: (GroupResume | History)[], group: Group, kind: AgentKind, id: string) {
  let found = false;
  for (const source of sources) {
    for (const channel of platforms) {
      const entries = source[channel];
      if (entries === undefined) continue;
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw Error('群配置格式错误');
      for (const [chatId, entry] of Object.entries(entries)) {
        const ids = entry[kind];
        if (ids === undefined) continue;
        if (!Array.isArray(ids) || !ids.every(x => typeof x === 'string')) throw Error('群会话列表格式错误');
        if (!ids.includes(id)) continue;
        if (channel !== group.channel || chatId !== group.chatId) return 'other';
        found = true;
      }
    }
  }
  return found ? 'own' : 'none';
}

/** 只由群内新运行的系统事件调用。@param group 来源群 @param kind 引擎 @param id 新会话 ID */
export async function rememberGroupSession(group: Group, kind: AgentKind, id: string) {
  if (!validGroup(group) || !validId.test(id)) return;
  await withConfigFileLock(group.configPath, async () => {
    const root = await loadRootConfig(group.configPath);
    if (!root) return;
    const data = await history(group);
    if (ownership([root.groupResume ?? {}, data], group, kind, id) !== 'none') return;
    const groups = data[group.channel] ??= {};
    const entry = groups[group.chatId] ??= {};
    (entry[kind] ??= []).push(id);
    await writeFileAtomic(historyPath(group), JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  });
}

type Restore = Group & {
  profile: ProfileConfig;
  profileDir: string;
  catalog: SessionCatalog;
  sessions: SessionStore;
  identity: SessionCatalogIdentity;
  reset: () => Promise<void>;
  current: () => boolean;
  lookup?: typeof listCodexThreadHistory;
};

/** @param ctx 可信目标群和本次运行环境 @param id 原始会话 ID */
async function denial(ctx: Restore, id: string) {
  const config = (await loadRootConfig(ctx.configPath))?.groupResume;
  if (!validGroup(ctx) || config?.[ctx.channel]?.[ctx.chatId]?.enabled !== true)
    return '本群未开启会话恢复，请管理员执行 /invite resume。';
  if (ownership([config, await history(ctx)], ctx, ctx.identity.agentId, id) !== 'own')
    return '该会话未绑定到当前群或存在归属冲突，无法恢复。';
}

/** @param ctx 本次恢复上下文 @param id 原始会话 ID，精确核对本地目录。 */
async function exists(ctx: Restore, id: string) {
  const cwd = ctx.identity.cwdRealpath;
  if (ctx.identity.agentId === 'claude') return claudeSessionExists(cwd, id);
  const codex = ctx.profile.codex;
  if (!codex?.binaryPath) return false;
  const threads = await (ctx.lookup ?? listCodexThreadHistory)({
    binary: codex.binaryPath, cwd, profileStateDir: ctx.profileDir, threadId: id, limit: 1,
    codexHome: codex.codexHome, inheritCodexHome: codex.inheritCodexHome,
  });
  const entry = threads.find(thread => thread.threadId === id);
  return !!entry && await realpath(entry.cwd) === await realpath(cwd);
}

const switches = new Map<string, Promise<string>>();

/** 按群依次处理切换。@param ctx 目标群和执行环境 @param id 原始会话 ID */
export async function restoreGroupSession(ctx: Restore, id: string): Promise<string> {
  const key = JSON.stringify([ctx.configPath, ctx.channel, ctx.chatId]);
  const previous = switches.get(key) ?? Promise.resolve('');
  const pending = previous.then(() => restore(ctx, id)).catch(() => '会话恢复失败，请检查配置和宿主机日志。');
  switches.set(key, pending);
  try {
    return await pending;
  } finally {
    if (switches.get(key) === pending) switches.delete(key);
  }
}

/** @param ctx 当前平台、群、策略及会话存储 @param id 群中请求的原始 ID */
async function restore(ctx: Restore, id: string): Promise<string> {
  if (!validId.test(id)) return '用法：/resume use <原始会话ID>';
  const { identity, sessions, catalog } = ctx;
  const { agentId, scopeId, cwdRealpath } = identity;
  if (ctx.profile.agentKind !== agentId || ctx.profile.channelKind !== ctx.channel)
    return '智能体类型或平台不匹配，无法恢复。';
  const reason = await denial(ctx, id);
  if (reason) return reason;
  if (!await exists(ctx, id).catch(() => false)) return '会话不存在或工作目录不匹配，无法恢复。';
  if (!ctx.current()) return '当前权限或工作目录已变化，无法恢复。';
  await ctx.reset();
  return withConfigFileLock(ctx.configPath, async () => {
    const reject = await denial(ctx, id);
    if (reject) return reject;
    if (!ctx.current()) return '当前权限或工作目录已变化，无法恢复。';
    if (agentId === 'claude') {
      catalog.upsertActive({ ...identity, sessionId: id });
      sessions.set(scopeId, id, cwdRealpath);
    } else {
      catalog.upsertActive({ ...identity, threadId: id });
    }
    await Promise.all([sessions.flush(), catalog.flush()]);
    return '已完成，请继续发送下一条消息。';
  });
}
