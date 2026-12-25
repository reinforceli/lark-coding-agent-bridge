import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { rememberGroupSession } from '../../../src/session/group-resume.js';
import * as codexHistory from '../../../src/session/codex-history.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { normalizeProfileConfig } from '../../../src/config/profile-schema.js';
import { createRootConfig, loadRootConfig, saveRootConfig, withConfigFileLock } from '../../../src/config/profile-store.js';
import { SessionStore } from '../../../src/session/store.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { ProcessPool } from '../../../src/bot/process-pool.js';
import { RunExecutor } from '../../../src/runtime/run-executor.js';
import { claudeCapability } from '../../../src/agent/capability.js';
import { createWecomManagement } from '../../../src/wecom/management.js';
import { handleWecomCommand, type WecomCommandDeps } from '../../../src/wecom/commands.js';
import { WecomBridge } from '../../../src/wecom/channel.js';
import { WecomSender } from '../../../src/wecom/outbound.js';
import type { WecomTransport } from '../../../src/wecom/transport.js';
import { evaluateRunPolicy } from '../../../src/policy/run-policy.js';
import { realpath } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as spawning from '../../../src/platform/spawn.js';
import { createOwnerBindingCode } from '../../../src/wecom/owner-binding.js';
import type { AgentEvent } from '../../../src/agent/types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

/** Real persisted profile and bridge; commands bypass the agent and run against scope u1. */
async function harness() {
  const tmp = await createTmpProfile('wecom-management-');
  cleanups.push(tmp.cleanup);
  const configPath = join(tmp.root, 'config.json');
  const profile = normalizeProfileConfig({ schemaVersion: 2, agentKind: 'claude', channelKind: 'wecom',
    wecom: { botId: 'bot', secret: 'secret', ownerUserId: 'u1' }, workspaces: { default: tmp.workspace } });
  const root = createRootConfig('wx', profile);
  root.profiles.feishu = normalizeProfileConfig({ schemaVersion: 2, agentKind: 'claude', accounts: { app: { id: 'app', secret: 'other', tenant: 'feishu' } } });
  await saveRootConfig(root, configPath);
  const savedRoot = (await loadRootConfig(configPath))!;
  const agent = new FakeAgentAdapter({ id: 'claude', events: [{ type: 'final_text', content: 'hello' }, { type: 'done', terminationReason: 'normal' }] });
  const lifecycle = vi.fn(async () => {});
  const management = await createWecomManagement({ profileName: 'wx', profileDir: tmp.profile, configPath, profile, agent, instanceId: 'wx-id', lifecycle });
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const sessionCatalog = new SessionCatalog(join(tmp.profile, 'catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const activeRuns = new ActiveRuns();
  cleanups.push(async () => { await Promise.all([sessions.flush(), sessionCatalog.flush(), workspaces.flush()]); });
  const deps: WecomCommandDeps = { scopeId: 'wecom:dm:u1', senderId: 'u1', chatType: 'dm', isAdmin: true, profile, management, sessions, sessionCatalog, workspaces, activeRuns, resetScope: vi.fn(async () => {}), afterReply: vi.fn() };
  const request = vi.fn(async (..._args: unknown[]) => ({ errcode: 0 }));
  const transport = { request, sendFrame: (frame: unknown) => { void request(frame); }, start: vi.fn(), stop: vi.fn(), isReady: () => true } as unknown as WecomTransport;
  const bridge = new WecomBridge({ transport, sender: new WecomSender(transport), executor: new RunExecutor({ agent, activeRuns, pool: new ProcessPool(() => 1) }),
    activeRuns, capability: claudeCapability(profile), profileConfig: profile, sessions, sessionCatalog, workspaces, management, dynamicPreferences: true });
  bridge.start();
  let id = 0;
  /** Deliver text as sender and optional group through the actual access gate. */
  const receive = (text: string, sender = 'u1', group?: string) => bridge.onFrame({ cmd: 'aibot_msg_callback', headers: { req_id: String(++id) }, body: {
    msgid: String(id), from: { userid: sender }, msgtype: 'text', text: { content: text }, ...(group ? { chatid: group, chattype: 'group' } : {}),
  } });
  return { tmp, configPath, root: savedRoot, deps, profile, management, bridge, receive, request, agent, lifecycle };
}

describe('WeCom management commands', () => {
  it('switches WeCom Codex threads in order and honors revocation during lookup', async () => {
    const h = await harness();
    const profile = normalizeProfileConfig({ ...h.profile, agentKind: 'codex', codex: { binaryPath: 'codex' } });
    const group = { ...h.deps, profile, scopeId: 'wecom:group:g', chatType: 'group' as const, chatId: 'g' };
    const root = (await loadRootConfig(h.configPath))!;
    root.profiles.wx = profile;
    root.groupResume = { wecom: { g: { enabled: true, codex: ['thread-1', 'thread-2', 'revoked'] } } };
    await saveRootConfig(root, h.configPath);
    const provider = vi.spyOn(codexHistory, 'listCodexThreadHistory').mockImplementation(async ({ threadId, cwd }) => {
      if (threadId === 'revoked') await handleWecomCommand('/remove resume', group);
      return [{ threadId: threadId!, cwd, source: 'appServer', preview: '', createdAtMs: 1, updatedAtMs: 1 }];
    });
    try {
      const results = await Promise.all(['thread-1', 'thread-2'].map(id => handleWecomCommand('/resume use ' + id, group)));
      expect(results.every(reply => reply?.includes('已完成'))).toBe(true);
      expect(await handleWecomCommand('/resume use revoked', group)).toContain('未开启');
      expect(group.sessionCatalog?.entries().find(e => e.scopeId === group.scopeId)?.threadId).toBe('thread-2');
    } finally {
      provider.mockRestore();
    }
  });

  it('enables group Claude resume for members and rejects cross-group sessions before reset', async () => {
    const h = await harness();
    const group = { ...h.deps, scopeId: 'wecom:group:g1', chatType: 'group' as const, chatId: 'g1' };
    const member = { ...group, isAdmin: false, senderId: 'member' };
    expect(await handleWecomCommand('/invite resume', member)).toContain('管理员');
    expect(await handleWecomCommand('/invite resume', h.deps)).toContain('目标群');
    expect(await handleWecomCommand('/invite resume', group)).toContain('已开启');
    const cwd = await realpath(h.tmp.workspace);
    const dir = join(h.tmp.root, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'session-test.jsonl'), JSON.stringify({ sessionId: 'session-test', cwd }));
    await rememberGroupSession({ configPath: h.configPath, channel: 'wecom', chatId: 'g1' }, 'claude', 'session-test');
    await rememberGroupSession({ configPath: h.configPath, channel: 'wecom', chatId: 'g2' }, 'claude', 'other');
    expect(await handleWecomCommand('/resume use other', member)).toContain('未绑定');
    expect(group.resetScope).not.toHaveBeenCalled();
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', h.tmp.root);
    try {
      expect(await handleWecomCommand('/resume use session-test', member)).toContain('已完成');
      expect(group.sessions.resumeFor(group.scopeId, cwd)).toBe('session-test');
      expect(await handleWecomCommand('/remove resume', group)).toContain('已关闭');
      expect(await handleWecomCommand('/resume use session-test', member)).toContain('未开启');
      expect(group.resetScope).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('binds the creator from a host proof before the access gate and rejects reuse', async () => {
    const h = await harness();
    await h.management.update((profile) => { delete profile.wecom!.ownerUserId; });
    const code = await createOwnerBindingCode(h.tmp.profile);
    await h.receive('/claim-owner invalid', 'creator');
    expect(h.profile.wecom?.ownerUserId).toBeUndefined();
    await h.receive('/claim-owner ' + code, 'creator', 'group');
    expect(h.profile.wecom?.ownerUserId).toBeUndefined();
    await h.receive('/claim-owner ' + code, 'creator');
    expect(h.profile.wecom?.ownerUserId).toBe('creator');
    expect((await loadRootConfig(h.configPath))!.profiles.wx!.wecom?.ownerUserId).toBe('creator');
    await h.receive('/claim-owner ' + code, 'attacker');
    expect(h.profile.wecom?.ownerUserId).toBe('creator');
    await h.receive('/invite user friend', 'creator');
    expect(h.profile.access.allowedUsers).toContain('friend');
  });

  it.each(['user', 'group'])('does not start queued runs after revoking %s access', async (kind) => {
    const h = await harness();
    const group = kind === 'group' ? 'g' : undefined;
    await h.receive(kind === 'group' ? '/invite group' : '/invite user u2', 'u1', group);
    let finish!: () => void;
    const ended = new Promise<void>((resolve) => { finish = resolve; });
    const run = vi.spyOn(h.agent, 'run').mockImplementation((opts) => ({
      runId: opts.runId, stop: async () => { finish(); }, waitForExit: async () => true,
      events: (async function* (): AsyncIterable<AgentEvent> { await ended; yield { type: 'done', terminationReason: 'normal' }; })(),
    }));
    const first = h.receive('first', 'u2', group);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const queued = h.receive('queued', 'u2', group);
    try {
      await h.receive(kind === 'group' ? '/remove group' : '/remove user u2', 'u1', group);
    } finally { finish(); }
    await Promise.all([first, queued]);
    expect(run).toHaveBeenCalledOnce();
  });

  it('does not spawn after access is revoked during preparation', async () => {
    const h = await harness();
    await h.receive('/invite user u2');
    let finish!: () => void;
    const prepare = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    Object.assign(h.agent, { prepareRun: prepare });
    const run = vi.spyOn(h.agent, 'run');
    const pending = h.receive('prepare', 'u2');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    try { await h.receive('/remove user u2'); } finally { finish(); }
    await pending;
    expect(run).not.toHaveBeenCalled();
  });

  it.each([false, true])('resolves @names without granting ambiguous matches (ambiguous=%s)', async (ambiguous) => {
    const h = await harness();
    const spawn = vi.spyOn(spawning, 'spawnProcess').mockImplementation((_binary, args) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
      queueMicrotask(() => {
        child.stdout.write(args?.[0] === '--version' ? 'wecom-cli 1.3.4' : args?.[0] === 'auth' ? 'authorized' : JSON.stringify({ users: [
          { userid: 'zhang1', name: '张 三', departments: ['研发'] }, ...(ambiguous ? [{ userid: 'zhang2', name: '张 三', departments: ['市场'] }] : []),
        ] }));
        child.emit('close', 0);
      });
      return child as unknown as ReturnType<typeof spawning.spawnProcess>;
    });
    const result = await handleWecomCommand('/invite admin @张 三', h.deps);
    expect(h.profile.access.admins).toEqual(ambiguous ? [] : ['zhang1']);
    expect(result).toContain(ambiguous ? '同名' : '已添加');
    expect(spawn.mock.calls[2]?.[1]).toEqual(['contact', 'users', 'search', '--json', JSON.stringify({ keywords: ['张 三'], search_mode: 'list' })]);
  });

  it('accepts @userid for already-known accounts without guessing a display name', async () => {
    const h = await harness();
    await h.receive('/invite user Qiang');
    expect(await handleWecomCommand('/invite admin @Qiang', h.deps)).toContain('已添加');
    expect(h.profile.access.admins).toContain('Qiang');
  });
  it('persists concurrent settings without changing Feishu and reloads the settings', async () => {
    const h = await harness();
    await Promise.all([handleWecomCommand('/config set maxConcurrentRuns 3', h.deps), handleWecomCommand('/config set showToolCalls false', h.deps)]);
    const root = (await loadRootConfig(h.configPath))!;
    expect(root.profiles.feishu).toEqual(h.root.profiles.feishu);
    expect(root.profiles.wx!.preferences).toMatchObject({ maxConcurrentRuns: 3, showToolCalls: false });
    expect(h.profile.preferences).toMatchObject({ maxConcurrentRuns: 3, showToolCalls: false });
    await handleWecomCommand('/config reset maxConcurrentRuns', h.deps);
    expect(h.profile.preferences.maxConcurrentRuns).toBeUndefined();
  });

  it('rejects a queued config update after the operator loses admin rights', async () => {
    const h = await harness();
    await h.management.update((profile) => { profile.access.admins.push('admin2'); });
    const deps = { ...h.deps, senderId: 'admin2', isAdmin: true };
    let queued!: Promise<string | undefined>;
    await withConfigFileLock(h.configPath, async () => {
      queued = handleWecomCommand('/config set showToolCalls false', deps);
      const root = (await loadRootConfig(h.configPath))!;
      root.profiles.wx!.access.admins = [];
      await saveRootConfig(root, h.configPath);
      h.profile.access.admins = [];
    });
    await expect(queued).rejects.toThrow('管理权限已被撤销');
    expect((await loadRootConfig(h.configPath))!.profiles.wx!.preferences.showToolCalls).not.toBe(false);
  });

  it.each(['/config set maxConcurrentRuns 51', '/config set showToolCalls yes', '/config set model unknown', '/config set runIdleTimeoutMinutes -1'])("rejects invalid settings: %s", async (command) => {
    const h = await harness();
    const before = JSON.stringify(h.profile);
    await expect(handleWecomCommand(command, h.deps)).rejects.toThrow('配置值无效');
    expect(JSON.stringify(h.profile)).toBe(before);
  });

  it('leaves live settings unchanged when the target profile has disappeared', async () => {
    const h = await harness();
    const root = (await loadRootConfig(h.configPath))!;
    delete root.profiles.wx;
    root.activeProfile = 'feishu';
    await saveRootConfig(root, h.configPath);
    const before = JSON.stringify(h.profile);
    await expect(handleWecomCommand('/config set showToolCalls false', h.deps)).rejects.toThrow();
    expect(JSON.stringify(h.profile)).toBe(before);
  });

  it.each(['config', 'invite user u2', 'remove user u2', 'cd /tmp', 'ws list', 'ps', 'exit #1', 'reconnect', 'doctor'])('denies non-admin %s', async (command) => {
    const h = await harness();
    expect(await handleWecomCommand('/' + command, { ...h.deps, isAdmin: false })).toContain('管理员');
  });

  it('applies access immediately and keeps owner permission', async () => {
    const h = await harness();
    await h.receive('/help', 'u2'); expect(h.request).not.toHaveBeenCalled();
    await h.receive('/invite user u2');
    h.request.mockClear();
    await h.receive('/help', 'u2'); expect(h.request).toHaveBeenCalledOnce();
    await h.receive('/remove user u2');
    h.request.mockClear();
    await h.receive('/help', 'u2'); expect(h.request).not.toHaveBeenCalled();
    expect(await handleWecomCommand('/remove admin u1', h.deps)).toContain('不能');
  });

  it('records denied groups without granting access, then explicitly allows known groups', async () => {
    const h = await harness();
    await h.receive('hello', 'u2', 'group-1');
    expect(h.management.groups()).toEqual(['group-1']);
    expect(h.profile.access.allowedChats).toEqual([]);
    expect(await handleWecomCommand('/invite all group', h.deps)).toContain('已知群');
    expect(h.profile.access.allowedChats).toEqual(['group-1']);
    const reloaded = await createWecomManagement({ profileName: 'wx', profileDir: h.tmp.profile, configPath: h.configPath, profile: h.profile, agent: h.agent });
    expect(reloaded.groups()).toEqual(['group-1']);
    expect(await handleWecomCommand('/invite group', h.deps)).toContain('目标群');
  });

  it('saves scope-local aliases and resets only after a valid directory is resolved', async () => {
    const h = await harness();
    await handleWecomCommand('/ws save main', h.deps);
    expect(await handleWecomCommand('/ws list', { ...h.deps, scopeId: 'wecom:dm:other' })).toContain('暂无');
    await handleWecomCommand('/cd relative', h.deps);
    expect(h.deps.resetScope).not.toHaveBeenCalled();
    h.deps.sessions.set('wecom:dm:u1', 'old', h.tmp.workspace);
    await handleWecomCommand('/ws use main', h.deps);
    expect(h.deps.resetScope).toHaveBeenCalledOnce();
    expect(h.deps.sessions.getRaw('wecom:dm:u1')?.sessionId).toBeUndefined();
    expect(await handleWecomCommand('/ws remove main', h.deps)).toContain('目录文件未删除');
  });

  it('sets timeout, rejects partial numbers, and clears override on new', async () => {
    const h = await harness();
    await handleWecomCommand('/timeout 2', h.deps);
    expect(await handleWecomCommand('/timeout 2junk', h.deps)).toContain('用法');
    expect(h.deps.sessions.getIdleTimeoutMinutes(h.deps.scopeId)).toBe(2);
    await handleWecomCommand('/new', h.deps);
    expect(h.deps.sessions.getIdleTimeoutMinutes(h.deps.scopeId)).toBeUndefined();
  });

  it('changes streaming mode for the next run and executes lifecycle only after reply', async () => {
    const h = await harness();
    await h.receive('/config set messageReply text');
    h.request.mockClear();
    await h.receive('hello');
    expect(JSON.stringify(h.request.mock.calls)).not.toContain('正在处理');
    expect(JSON.stringify(h.request.mock.calls)).toContain('hello');
    await h.receive('/reconnect');
    expect(h.lifecycle).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h.lifecycle).toHaveBeenCalledWith('reconnect', 'u1'));
  });

  it('rejects other profile exit targets', async () => {
    const h = await harness();
    expect(await handleWecomCommand('/exit feishu-id', h.deps)).toContain('仅允许');
    expect(h.deps.afterReply).not.toHaveBeenCalled();
    await handleWecomCommand('/exit #1', h.deps);
    expect(h.deps.afterReply).toHaveBeenCalledWith('exit');
  });

  it('diagnoses with fixed arguments and does not echo secrets or execute descriptions', async () => {
    const h = await harness();
    const spawn = vi.spyOn(spawning, 'spawnProcess').mockImplementation((_binary, args) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
      queueMicrotask(() => {
        child.stdout.write(args?.[0] === '--version' ? 'wecom-cli 1.2.1' : '{"authorized":false,"token":"DO-NOT-ECHO"}');
        child.emit('close', 0);
      });
      return child as unknown as ReturnType<typeof spawning.spawnProcess>;
    });
    const result = await handleWecomCommand('/doctor execute rm -rf', h.deps);
    expect(result).toContain('1.2.1');
    expect(result).toContain('未授权');
    expect(result).not.toContain('DO-NOT-ECHO');
    expect(spawn.mock.calls.map((call) => call[1])).toEqual([['--version'], ['auth', 'show', '--status']]);
    expect(spawn.mock.calls[0]?.[2]?.env?.WECOM_CLI_CONFIG_DIR).toBe(join(h.tmp.profile, 'wecom-cli'));
  });

  it('invalidates a restore token when permissions change while draining', async () => {
    const h = await harness();
    const cwd = await realpath(h.tmp.workspace);
    const policy = evaluateRunPolicy({ scope: { source: 'im', actorId: 'u1' }, prompt: '', attachments: [], requestedCwd: cwd, cwdRealpath: cwd,
      access: { ok: true, reason: 'allowed-admin' }, capability: claudeCapability(h.profile), profileConfig: h.profile, now: Date.now() });
    if (!policy.ok) throw new Error('policy failed');
    h.deps.sessionCatalog!.upsertActive({ scopeId: h.deps.scopeId, agentId: 'claude', cwdRealpath: cwd, policyFingerprint: policy.policyFingerprint, sessionId: 'old' });
    const list = await handleWecomCommand('/resume', h.deps);
    const token = list!.match(/\/resume use (\S+)/)![1]!;
    h.deps.resetScope = async () => { h.profile.access.allowedUsers.push('new-user'); };
    expect(await handleWecomCommand('/resume use ' + token, h.deps)).toContain('上下文已改变');
    expect(h.deps.sessions.getRaw(h.deps.scopeId)?.sessionId).toBeUndefined();
  });

  it('restores a compatible archived session with a one-use scope-bound token', async () => {
    const h = await harness();
    const cwd = await realpath(h.tmp.workspace);
    const policy = evaluateRunPolicy({ scope: { source: 'im', actorId: 'u1' }, prompt: '', attachments: [], requestedCwd: cwd, cwdRealpath: cwd,
      access: { ok: true, reason: 'allowed-admin' }, capability: claudeCapability(h.profile), profileConfig: h.profile, now: Date.now() });
    if (!policy.ok) throw new Error('policy failed');
    const entry = h.deps.sessionCatalog!.upsertActive({ scopeId: h.deps.scopeId, agentId: 'claude', cwdRealpath: cwd, policyFingerprint: policy.policyFingerprint, sessionId: 'old-session' });
    await h.management.rememberSession(entry);
    h.deps.sessionCatalog!.archiveActive(entry);
    const list = await handleWecomCommand('/resume', h.deps);
    const token = list!.match(/\/resume use (\S+)/)![1]!;
    expect(await handleWecomCommand('/resume use ' + token, { ...h.deps, senderId: 'u2' })).toContain('无效');
    expect(await handleWecomCommand('/resume use ' + token, h.deps)).toContain('已恢复');
    expect(h.deps.sessions.getRaw(h.deps.scopeId)?.sessionId).toBe('old-session');
    expect(await handleWecomCommand('/resume use ' + token, h.deps)).toContain('无效');
    expect(await handleWecomCommand('/resume', { ...h.deps, chatType: 'group' })).toContain('群聊不展示');
  });
});
