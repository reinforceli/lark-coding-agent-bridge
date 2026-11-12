import { describe, expect, it, vi } from 'vitest';
import { handleWecomCommand, type WecomCommandDeps } from '../../../src/wecom/commands.js';

/** Build a deps object with stub stores; the caller overrides specific fields. */
function deps(over: Partial<WecomCommandDeps> = {}): WecomCommandDeps {
  return {
    scopeId: 'wecom:dm:u1',
    isAdmin: false,
    sessions: { clear: vi.fn(), clearIdleTimeoutOverride: vi.fn(), getIdleTimeoutMinutes: vi.fn() } as unknown as WecomCommandDeps['sessions'],
    workspaces: { cwdFor: vi.fn(() => '/work'), setCwd: vi.fn() } as unknown as WecomCommandDeps['workspaces'],
    activeRuns: { get: vi.fn(() => undefined) } as unknown as WecomCommandDeps['activeRuns'],
    profile: {
      agentKind: 'claude',
      preferences: {},
      workspaces: { default: '/default' },
    } as unknown as WecomCommandDeps['profile'],
    ...over,
  };
}

describe('wecom commands', () => {
  it('returns undefined for ordinary prose (caller proceeds to the run)', async () => {
    expect(await handleWecomCommand('帮我改个 bug', deps())).toBeUndefined();
  });

  it('/help lists the available commands', async () => {
    const reply = await handleWecomCommand('/help', deps());
    expect(reply).toContain('/new');
    expect(reply).toContain('/cd');
  });

  it('/new clears the session for the scope', async () => {
    const d = deps();
    const reply = await handleWecomCommand('/new', d);
    expect(reply).toContain('新会话');
    expect(d.sessions.clear).toHaveBeenCalledWith('wecom:dm:u1');
  });

  it('/stop reports whether a run was interrupted', async () => {
    const handle = { interrupted: false, run: { stop: vi.fn(async () => {}), waitForExit: vi.fn(async () => true) } };
    const d = deps({ activeRuns: { get: () => handle, unregister: vi.fn() } as unknown as WecomCommandDeps['activeRuns'] });
    expect(await handleWecomCommand('/stop', d)).toContain('已中断');
    expect(handle.run.waitForExit).toHaveBeenCalled();
    expect(d.activeRuns.unregister).toHaveBeenCalled();
  });

  it('/stop does not claim success when terminating the process group fails', async () => {
    const handle = { interrupted: false, run: { stop: vi.fn(async () => { throw new Error('EPERM'); }) } };
    const unregister = vi.fn();
    const d = deps({ activeRuns: { get: () => handle, unregister } as unknown as WecomCommandDeps['activeRuns'] });
    expect(await handleWecomCommand('/stop', d)).toContain('停止任务失败');
    expect(unregister).not.toHaveBeenCalled();
  });

  it('/status shows agent, cwd, and scope', async () => {
    const reply = await handleWecomCommand('/status', deps());
    expect(reply).toContain('agent: claude');
    expect(reply).toContain('/work');
    expect(reply).toContain('wecom:dm:u1');
  });

  it('/cd is admin-only', async () => {
    const reply = await handleWecomCommand('/cd /tmp/x', deps({ isAdmin: false }));
    expect(reply).toContain('管理员');
  });

  it('/cd without an argument shows usage', async () => {
    const reply = await handleWecomCommand('/cd', deps({ isAdmin: true }));
    expect(reply).toContain('用法');
  });

  it('unknown command returns a hint plus help', async () => {
    const reply = await handleWecomCommand('/frobnicate', deps());
    expect(reply).toContain('未知命令');
    expect(reply).toContain('可用命令');
  });
});
