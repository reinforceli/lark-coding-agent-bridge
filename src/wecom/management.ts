import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProfileConfig } from '../config/profile-schema';
import { loadRootConfig, saveRootConfig, withConfigFileLock } from '../config/profile-store';
import { writeFileAtomic } from '../platform/atomic-write';
import { mergeProcessEnv, spawnProcess } from '../platform/spawn';
import { buildWecomChannelEnv } from '../agent/wecom-channel-env';
import type { AgentAdapter } from '../agent/types';
import type { SessionCatalogEntry } from '../session/catalog';
import { verifyOwnerBindingCode } from './owner-binding';

/** Host controls bound exclusively to one WeCom profile. */
export interface WecomManagement {
  /** 群恢复列表使用各平台共用的根配置路径。 */
  configPath?: string;
  profileName: string;
  profileDir: string;
  instanceId?: string;
  /** Persist mutate against the latest profile, then publish it in memory. */
  update(mutate: (profile: ProfileConfig) => void): Promise<void>;
  /** Remember an actual inbound group without granting access. */
  rememberGroup(chatId: string): Promise<void>;
  groups(): string[];
  history(): SessionCatalogEntry[];
  /** Persist a scoped run identity so later runs do not overwrite older restore candidates. */
  rememberSession(entry: SessionCatalogEntry): Promise<void>;
  doctor(): Promise<string>;
  /** Resolve a displayed @name through the profile's authorized directory. Never choose ambiguous matches. */
  resolveMember(query: string): Promise<{ userid?: string; message?: string }>;
  /** Bind a host-issued proof to the actual DM sender, once only. */
  claimOwner(code: string, senderId: string): Promise<boolean>;
  /** Called after the command reply and inbound handler have completed. */
  lifecycle?: (action: 'exit' | 'reconnect', target: string) => Promise<void>;
}

/** Build controls from explicit profile paths; never modify another profile or parent environment. */
export async function createWecomManagement(opts: {
  profileName: string; profileDir: string; configPath: string; profile: ProfileConfig;
  agent: AgentAdapter; instanceId?: string; lifecycle?: WecomManagement['lifecycle'];
}): Promise<WecomManagement> {
  const file = join(opts.profileDir, 'wecom-known-groups.json');
  const known = new Set<string>();
  const historyFile = join(opts.profileDir, 'wecom-history.json');
  let history: SessionCatalogEntry[] = [];
  try {
    const data: unknown = JSON.parse(await readFile(historyFile, 'utf8'));
    if (Array.isArray(data)) history = data.filter((entry) => entry && typeof entry.scopeId === 'string' && typeof entry.cwdRealpath === 'string' && typeof entry.policyFingerprint === 'string' && (entry.agentId === 'claude' ? typeof entry.sessionId === 'string' : entry.agentId === 'codex' && typeof entry.threadId === 'string'));
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try {
    const data: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (Array.isArray(data)) for (const id of data) if (typeof id === 'string') known.add(id);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let saving = Promise.resolve();
  return {
    profileName: opts.profileName, profileDir: opts.profileDir, instanceId: opts.instanceId, configPath: opts.configPath,
    lifecycle: opts.lifecycle,
    async claimOwner(code, senderId) {
      if (!senderId) return false;
      return withConfigFileLock(opts.configPath, async () => {
        const root = await loadRootConfig(opts.configPath);
        const profile = root?.profiles[opts.profileName];
        if (!root || profile?.channelKind !== 'wecom' || !profile.wecom || profile.wecom.ownerUserId || !await verifyOwnerBindingCode(opts.profileDir, code)) return false;
        profile.wecom.ownerUserId = senderId;
        await saveRootConfig(root, opts.configPath);
        Object.assign(opts.profile, profile);
        await unlink(join(opts.profileDir, 'wecom-owner-binding.json')).catch(() => {});
        return true;
      });
    },
    async update(mutate) {
      await withConfigFileLock(opts.configPath, async () => {
        const root = await loadRootConfig(opts.configPath);
        const profile = root?.profiles[opts.profileName];
        if (!root || !profile || profile.channelKind !== 'wecom') throw new Error('企业微信 profile 不存在');
        mutate(profile);
        await saveRootConfig(root, opts.configPath);
        Object.assign(opts.profile, profile);
      });
    },
    async rememberGroup(chatId) {
      saving = saving.catch(() => {}).then(async () => {
        if (known.has(chatId)) return;
        const next = [...known, chatId].slice(-10000);
        await writeFileAtomic(file, JSON.stringify(next), { mode: 0o600 });
        known.clear();
        for (const id of next) known.add(id);
      });
      await saving;
    },
    groups: () => [...known],
    history: () => history.map((entry) => ({ ...entry })),
    async rememberSession(entry) {
      saving = saving.catch(() => {}).then(async () => {
        const next = [entry, ...history.filter((old) => !(old.key === entry.key && old.sessionId === entry.sessionId && old.threadId === entry.threadId))].slice(0, 1000);
        await writeFileAtomic(historyFile, JSON.stringify(next), { mode: 0o600 });
        history = next;
      });
      await saving;
    },
    async doctor() {
      const availability = await opts.agent.checkAvailability?.();
      const env = mergeProcessEnv(process.env, buildWecomChannelEnv({
        profile: opts.profileName,
        configDir: opts.profile.wecom?.cliConfigDir ?? join(opts.profileDir, 'wecom-cli'),
      }));
      const version = await cliCheck(['--version'], env);
      const auth = await cliCheck(['auth', 'show', '--status'], env);
      // Never echo arbitrary CLI output: it may contain authorization URLs or credentials.
      return `agent: ${availability?.ok ? '可用' : '不可用或无法检查'}\nwecom-cli: ${version.ok ? version.output.match(/\d+\.\d+\.\d+/)?.[0] ?? '可用' : '不可用'}\nCLI 授权: ${!auth.ok ? '检查失败' : /unauthorized|未授权|"authorized"\s*:\s*false/i.test(auth.output) ? '未授权' : /authorized|已授权/i.test(auth.output) ? '已授权' : '无法确认，请在宿主机检查'}`;
    },
    async resolveMember(query) {
      const env = mergeProcessEnv(process.env, buildWecomChannelEnv({ profile: opts.profileName,
        configDir: opts.profile.wecom?.cliConfigDir ?? join(opts.profileDir, 'wecom-cli') }));
      const version = await cliCheck(['--version'], env);
      const semver = version.output.match(/(\d+)\.(\d+)\.(\d+)/);
      if (!version.ok || !semver || (+semver[1]! === 1 && (+semver[2]! < 2 || (+semver[2]! === 2 && +semver[3]! < 1))) || +semver[1]! < 1) return { message: '按姓名操作需要 wecom-cli >=1.2.1，请在宿主机安装或升级。' };
      const auth = await cliCheck(['auth', 'show', '--status'], env);
      if (!auth.ok || auth.output.trim() !== 'authorized') return { message: '当前 profile 的 wecom-cli 未授权或授权状态无法确认，请在宿主机完成授权，或使用明确的 userid。' };
      const result = await cliCheck(['contact', 'users', 'search', '--json', JSON.stringify({ keywords: [query], search_mode: 'list' })], env);
      if (!result.ok) return { message: '通讯录查询失败，未修改权限；请稍后重试或使用 userid。' };
      let body: { users?: Array<{ userid?: string; name?: string; alias?: string; departments?: string[] }>; users_count?: number; hint?: string };
      try { body = JSON.parse(result.output); } catch { return { message: '通讯录响应无法解析，未修改权限。' }; }
      if (!Array.isArray(body.users)) return { message: '通讯录未返回人员列表，未修改权限。' };
      const matches = body.users.filter((user) => typeof user.userid === 'string' && (user.name?.trim() === query || user.alias?.trim() === query || user.userid === query));
      const unique = [...new Map(matches.map((user) => [user.userid!, user])).values()];
      if (unique.length === 1 && !body.hint && !(typeof body.users_count === 'number' && body.users_count > body.users.length)) return { userid: unique[0]!.userid };
      const rows = (unique.length ? unique : body.users).slice(0, 5).map((user, i) => `${i + 1}. ${user.name ?? '(无姓名)'} ${user.alias ?? ''} ${(user.departments ?? []).join('/')}`);
      return { message: `${body.hint ? '查询结果不完整。' : ''}${unique.length > 1 ? '存在同名人员。' : '未找到唯一精确匹配的人员。'}未修改权限，请使用目标人员的明确 userid。${rows.length ? '\n' + rows.join('\n') : ''}` };
    },
  };
}

/** Run a fixed diagnostic argument list with bounded time/output and the profile's env. */
async function cliCheck(args: string[], env: NodeJS.ProcessEnv): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawnProcess('wecom-cli', args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const timer = setTimeout(() => { child.kill(); finish(false); }, 10000);
    const finish = (ok: boolean): void => { clearTimeout(timer); resolve({ ok, output }); };
    child.stdout?.on('data', (chunk) => { output = (output + String(chunk)).slice(0, 8192); });
    child.stderr?.resume();
    child.once('error', () => finish(false));
    child.once('close', (code) => finish(code === 0));
  });
}
