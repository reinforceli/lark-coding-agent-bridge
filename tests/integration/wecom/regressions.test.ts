import { afterEach, describe, expect, it, vi } from 'vitest';
import { join, dirname, resolve } from 'node:path';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import type { AgentEvent, AgentRun } from '../../../src/agent/types';
import { normalizeProfileConfig } from '../../../src/config/profile-schema';
import { SessionStore } from '../../../src/session/store';
import { SessionCatalog } from '../../../src/session/catalog';
import { WorkspaceStore } from '../../../src/workspace/store';
import { startWecomBridge, type WecomTransportFactory } from '../../../src/wecom/runtime';
import type { WecomTransport } from '../../../src/wecom/transport';
import type { WecomFrame } from '../../../src/wecom/protocol';
import * as media from '../../../src/wecom/media';
import { log } from '../../../src/core/logger';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** Construct a runtime with real stores and executor; agent selects the fake run behavior. */
async function harness(agent = new FakeAgentAdapter({ id: 'claude' })) {
  const tmp = await createTmpProfile('wecom-regression-');
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const catalog = new SessionCatalog(join(tmp.profile, 'catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const sent: WecomFrame[] = [];
  let receive!: Parameters<WecomTransportFactory>[0]['onFrame'];
  const request = vi.fn(async (cmd: string, body: Record<string, unknown>) => {
    sent.push({ cmd, body });
    return { errcode: 0 };
  });
  const handle = await startWecomBridge({
    profileConfig: normalizeProfileConfig({
      schemaVersion: 2, agentKind: agent.id, channelKind: 'wecom',
      ...(agent.id === 'codex' ? { codex: { binaryPath: 'codex' } } : {}),
      wecom: { botId: 'b', secret: 's', ownerUserId: 'u1' },
      workspaces: { default: tmp.workspace },
    }),
    agent, sessions, sessionCatalog: catalog, workspaces,
    appPaths: { mediaDir: join(tmp.profile, 'media') },
    transportFactory: (options) => {
      receive = options.onFrame;
      return {
        start: vi.fn(), stop: vi.fn(), request,
        sendFrame: (frame: WecomFrame) => sent.push(frame),
      } as unknown as WecomTransport;
    },
  });
  cleanups.push(async () => { await handle.disconnect(); await tmp.cleanup(); });
  return { tmp, sessions, catalog, workspaces, sent, receive, request, handle, agent };
}

/** Build an incoming DM; text is the command/prompt and id isolates dedup keys. */
function message(text: string, id: string): WecomFrame {
  return { cmd: 'aibot_msg_callback', headers: { req_id: id }, body: {
    msgid: id, from: { userid: 'u1' }, msgtype: 'text', text: { content: text },
  } };
}

/** A run that remains live until stop(), optionally emitting a late session event on exit. */
function blockingAgent(lateSession = false): { agent: FakeAgentAdapter; stop: ReturnType<typeof vi.fn>; wait: ReturnType<typeof vi.fn> } {
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => { finish = resolve; });
  const stop = vi.fn(async () => { finish(); });
  const wait = vi.fn(async () => { await ended; return true; });
  const agent = new FakeAgentAdapter({ id: 'claude' });
  vi.spyOn(agent, 'run').mockImplementation((opts): AgentRun => ({
    runId: opts.runId, stop, waitForExit: wait,
    events: (async function* (): AsyncIterable<AgentEvent> {
      yield { type: 'text', delta: 'working' };
      await ended;
      if (lateSession) yield { type: 'system', sessionId: 'late-old-session' };
      yield { type: 'done', terminationReason: 'interrupted' };
    })(),
  }));
  return { agent, stop, wait };
}

describe('WeCom review regressions', () => {
  it.each(['claude', 'codex'] as const)('returns %s generated files through upload and native media send', async (id) => {
    const agent = new FakeAgentAdapter({ id });
    vi.spyOn(agent, 'run').mockImplementation((opts) => ({
      runId: opts.runId, stop: async () => {}, waitForExit: async () => true,
      events: (async function* (): AsyncIterable<AgentEvent> {
        const context = JSON.parse(opts.prompt.match(/<bridge_context>\n(.*?)\n<\/bridge_context>/s)![1]!);
        expect(context.chatId).toBe('u1');
        expect(context.channel).toBe('wecom');
        await writeFile(join(context.outputDir, 'result.txt'), 'generated result');
        yield { type: 'final_text', content: '报告已生成' };
        yield { type: 'done', terminationReason: 'normal' };
      })(),
    }));
    const h = await harness(agent);
    h.request.mockImplementation(async (cmd, body) => {
      h.sent.push({ cmd, body });
      return { errcode: 0, upload_id: 'up', media_id: 'media' };
    });
    h.receive(message('生成报告', 'artifact'));
    await vi.waitFor(() => expect(h.sent.some((frame) => frame.cmd === 'aibot_send_msg' && frame.body?.msgtype === 'file')).toBe(true));
    expect(h.sent.find((frame) => frame.cmd === 'aibot_upload_media_init')!.body).toMatchObject({ filename: 'result.txt', type: 'file' });
    expect(h.sent.find((frame) => frame.cmd === 'aibot_send_msg')!.body).toMatchObject({ chatid: 'u1', file: { media_id: 'media' } });
  });
  it('catches a rejected stream ACK at the runtime boundary', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    const h = await harness(new FakeAgentAdapter({ id: 'claude', events: [{ type: 'text', delta: 'hi' }] }));
    h.request.mockRejectedValueOnce(new Error('ACK timeout'));
    h.receive(message('hello', 'ack'));
    await vi.waitFor(() => expect(fail).toHaveBeenCalledWith('wecom', expect.any(Error), { step: 'inbound' }));
  });

  it('stops and awaits live runs, flushes stores, and ignores frames after disconnect', async () => {
    const fake = blockingAgent();
    const h = await harness(fake.agent);
    const flush = vi.spyOn(h.sessions, 'flush');
    h.receive(message('run', 'live'));
    await vi.waitFor(() => expect(h.request).toHaveBeenCalled());
    await h.handle.disconnect();
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(fake.wait).toHaveBeenCalled();
    expect(flush).toHaveBeenCalled();
    h.receive(message('another', 'after-stop'));
    expect(fake.agent.run).toHaveBeenCalledOnce();
  });

  it('does not launch an agent whose preparation finishes after disconnect', async () => {
    const agent = new FakeAgentAdapter({ id: 'claude' });
    let release!: () => void;
    const prepare = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    Object.assign(agent, { prepareRun: prepare });
    const h = await harness(agent);
    h.receive(message('run', 'preparing'));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    const stopped = h.handle.disconnect();
    release();
    await stopped;
    expect(agent.runs).toHaveLength(0);
  });

  it.each(['../../../target.txt', '..\\..\\target.txt', 'C:\\target.txt'])('keeps untrusted filename %s inside the media directory', async (filename) => {
    vi.spyOn(media, 'loadMedia').mockResolvedValue(Buffer.from('attachment'));
    const h = await harness();
    h.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'file' }, body: {
      msgid: 'file', from: { userid: 'u1' }, msgtype: 'file', file: { filename, url: 'https://example.com/file' },
    } });
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(1));
    const dir = join(h.tmp.profile, 'media');
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const path = join(dir, files[0]!);
    expect(dirname(resolve(path))).toBe(resolve(dir));
    expect(files[0]).toMatch(/^[0-9a-f-]{36}\.txt$/);
    expect(await readFile(path, 'utf8')).toBe('attachment');
  });

  it.each(['claude', 'codex'] as const)('/new prevents resuming the previous %s session', async (id) => {
    const event: AgentEvent = id === 'claude'
      ? { type: 'system', sessionId: 'old-session' }
      : { type: 'system', threadId: 'old-thread' };
    const h = await harness(new FakeAgentAdapter({ id, events: [[event], []] }));
    h.receive(message('first', 'first'));
    await vi.waitFor(() => expect(h.catalog.entries()).toHaveLength(1));
    h.receive(message('/new', 'reset'));
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('已开始新会话'));
    expect(h.catalog.entries()[0]!.status).toBe('archived');
    h.receive(message('second', 'second'));
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(2));
    expect(h.agent.runOptions[1]!.sessionId).toBeUndefined();
    expect(h.agent.runOptions[1]!.threadId).toBeUndefined();
  });

  it('/new drains late old-run session events before clearing both stores', async () => {
    const fake = blockingAgent(true);
    const h = await harness(fake.agent);
    h.receive(message('first', 'live-reset'));
    await vi.waitFor(() => expect(h.request).toHaveBeenCalled());
    h.receive(message('/new', 'reset-live'));
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('已开始新会话'));
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(h.sessions.getRaw('wecom:dm:u1')).toBeUndefined();
    expect(h.catalog.entries().every((entry) => entry.status === 'archived')).toBe(true);
  });
});
