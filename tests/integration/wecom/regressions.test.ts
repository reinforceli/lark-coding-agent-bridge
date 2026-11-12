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
      preferences: { maxConcurrentRuns: 1 },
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
  it('explains missing group file data instead of running on a quoted text-only callback', async () => {
    const h = await harness();
    h.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'group-file-missing' }, body: {
      msgid: 'group-file-missing', chatid: 'group1', chattype: 'group', from: { userid: 'u1' },
      msgtype: 'text', text: { content: '@bot 这文件有什么内容？' },
      quote: { msgtype: 'text', text: { content: '带宽出租-月度销量.xlsx' } },
    } });
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('没有把群聊中的文件内容传给机器人'));
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('passes a group file question with an online source link to the agent', async () => {
    const h = await harness();
    h.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'group-online-file' }, body: {
      msgid: 'group-online-file', chatid: 'group1', chattype: 'group', from: { userid: 'u1' },
      msgtype: 'text', text: { content: '@bot 这文件有什么内容？ https://doc.weixin.qq.com/sheet/example' },
    } });
    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(1), { timeout: 2000 });
    expect(h.agent.runOptions[0]!.prompt).toContain('https://doc.weixin.qq.com/sheet/example');
    expect(JSON.stringify(h.sent)).not.toContain('没有把群聊中的文件内容传给机器人');
  });

  it('downloads a quoted group file and passes its bytes with the current question to the agent', async () => {
    const h = await harness();
    const bytes = Buffer.from('quoted workbook');
    h.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'group-quote' }, body: {
      msgid: 'group-quote', chatid: 'group1', chattype: 'group', from: { userid: 'u1' },
      msgtype: 'text', text: { content: '@bot 这文件有什么内容？' },
      quote: { msgtype: 'file', file: { base64: bytes.toString('base64'), filename: 'monthly.xlsx' } },
    } });
    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(1), { timeout: 2000 });
    const prompt = h.agent.runOptions[0]!.prompt;
    const input = JSON.parse(prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(prompt).toContain('这文件有什么内容？');
    expect(input.attachments).toHaveLength(1);
    expect(input.attachments[0]).toMatchObject({ originalName: 'monthly.xlsx', decision: 'accepted' });
    expect(await readFile(input.attachments[0].path)).toEqual(bytes);
  });

  it('cancels preparation on stop and releases the slot for the next message', async () => {
    const agent = new FakeAgentAdapter({ id: 'claude' });
    let release!: () => void;
    const prepare = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    Object.assign(agent, { prepareRun: prepare });
    const h = await harness(agent);
    h.receive(message('old request', 'prepare-old'));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    h.receive(message('/stop', 'prepare-stop'));
    await vi.waitFor(() => expect(h.sent.length).toBeGreaterThan(0));
    release();
    h.receive(message('new request', 'prepare-new'));
    await vi.waitFor(() => expect(agent.runs).toHaveLength(1), { timeout: 2000 });
    expect(agent.runs[0]!.opts.prompt).toContain('new request');
  });

  it('does not deliver a file when stop arrives during upload', async () => {
    const agent = new FakeAgentAdapter({ id: 'claude' });
    vi.spyOn(agent, 'run').mockImplementation((opts) => ({
      runId: opts.runId, stop: async () => {}, waitForExit: async () => true,
      events: (async function* (): AsyncIterable<AgentEvent> {
        const context = JSON.parse(opts.prompt.match(/<bridge_context>\n(.*?)\n<\/bridge_context>/s)![1]!);
        if (opts.prompt.includes('generate')) await writeFile(join(context.outputDir, 'result.txt'), 'report');
        yield { type: 'done', terminationReason: 'normal' };
      })(),
    }));
    const h = await harness(agent);
    let release!: () => void;
    h.request.mockImplementation(async (cmd, body) => {
      h.sent.push({ cmd, body });
      if (cmd === 'aibot_upload_media_init') await new Promise<void>((resolve) => { release = resolve; });
      return { errcode: 0, upload_id: 'up', media_id: 'media' };
    });
    h.receive(message('generate', 'upload-old'));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    h.receive(message('/stop', 'upload-stop'));
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('当前没有正在运行的任务'));
    release();
    h.receive(message('followup', 'upload-followup'));
    await vi.waitFor(() => expect(agent.run).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(h.sent.some((frame) => frame.cmd === 'aibot_send_msg' && frame.body?.msgtype === 'file')).toBe(false);
  });

  it('starts a new message after stopping the previous run', async () => {
    const fake = blockingAgent();
    const h = await harness(fake.agent);
    h.receive(message('first', 'before-stop'));
    await vi.waitFor(() => expect(fake.agent.run).toHaveBeenCalledOnce());
    h.receive(message('/stop', 'stop-now'));
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('已中断'));
    h.receive(message('next', 'after-stop'));
    await vi.waitFor(() => expect(fake.agent.run).toHaveBeenCalledTimes(2));
  });

  it('merges a file callback delivered after its text into a single run', async () => {
    vi.spyOn(media, 'loadMedia').mockResolvedValue(Buffer.from('late workbook'));
    const h = await harness();
    h.receive(message('汇总销量', 'text-before-file'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'late-upload' }, body: {
      msgid: 'late-upload', from: { userid: 'u1' }, msgtype: 'file',
      file: { filename: 'monthly.xlsx', url: 'https://example.com/file' },
    } });
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(1));
    const input = JSON.parse(h.agent.runOptions[0]!.prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(input.text).toBe('汇总销量');
    expect(input.attachments).toHaveLength(1);
    expect(await readFile(input.attachments[0].path, 'utf8')).toBe('late workbook');
    expect(JSON.stringify(h.sent)).not.toContain('请发送处理要求');
  });

  it('waits for file download and passes its exact bytes to the following text request', async () => {
    let finish!: (bytes: Buffer) => void;
    vi.spyOn(media, 'loadMedia').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const h = await harness();
    h.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'upload' }, body: {
      msgid: 'upload', from: { userid: 'u1' }, msgtype: 'file',
      file: { filename: 'monthly.xlsx', url: 'https://example.com/file' },
    } });
    h.receive(message('汇总上传附件', 'summarize'));
    await vi.waitFor(() => expect(media.loadMedia).toHaveBeenCalledOnce());
    expect(h.agent.runs).toHaveLength(0);
    finish(Buffer.from('the uploaded workbook'));
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(1));
    const input = JSON.parse(h.agent.runOptions[0]!.prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(input.text).toBe('汇总上传附件');
    expect(input.attachments[0]).toMatchObject({ originalName: 'monthly.xlsx', decision: 'accepted' });
    expect(await readFile(input.attachments[0].path, 'utf8')).toBe('the uploaded workbook');
    expect(JSON.stringify(h.sent)).not.toContain('当前会话已有运行');
    h.receive(message('/new', 'clear-file'));
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('已开始新会话'));
    h.receive(message('next', 'no-file'));
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(2));
    expect(h.agent.runOptions[1]!.prompt).toContain('"attachments":[]');
  });

  it('does not silently substitute other data when attachment download fails', async () => {
    vi.spyOn(media, 'loadMedia').mockRejectedValue(new Error('download unavailable'));
    const h = await harness();
    h.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'bad-file' }, body: {
      msgid: 'bad-file', from: { userid: 'u1' }, msgtype: 'file',
      file: { filename: 'monthly.xlsx', url: 'https://example.com/file' },
    } });
    h.receive(message('汇总', 'bad-followup'));
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(1));
    expect(h.sent.filter((frame) => JSON.stringify(frame).includes('附件下载失败'))).toHaveLength(1);
    const input = JSON.parse(h.agent.runOptions[0]!.prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(input.attachments).toEqual([]);
    expect(input.attachmentErrors[0]).toMatchObject({ originalName: 'monthly.xlsx', decision: 'rejected' });
    h.receive(message('你好', 'unrelated-after-failure'));
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(2));
    expect(JSON.stringify(h.sent)).not.toContain('当前会话已有运行');
  });

  it('does not merge a late independent file into text waiting behind a long run', async () => {
    vi.spyOn(media, 'loadMedia').mockResolvedValue(Buffer.from('independent file'));
    const fake = blockingAgent();
    const h = await harness(fake.agent);
    h.receive(message('long task', 'long-task'));
    await vi.waitFor(() => expect(fake.agent.run).toHaveBeenCalledOnce());
    h.receive(message('unrelated queued question', 'queued-text'));
    await new Promise((resolve) => setTimeout(resolve, 650));
    h.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'independent-file' }, body: {
      msgid: 'independent-file', from: { userid: 'u1' }, msgtype: 'file',
      file: { filename: 'later.xlsx', url: 'https://example.com/file' },
    } });
    await fake.stop();
    await vi.waitFor(() => expect(fake.agent.run).toHaveBeenCalledTimes(2));
    const options = vi.mocked(fake.agent.run).mock.calls[1]![0];
    const input = JSON.parse(options.prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(input.attachments).toEqual([]);
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('已收到附件'));
  });

  it.each([1, 2])('stops and releases the single pool slot when ACK %s rejects', async (failureIndex) => {
    vi.spyOn(log, 'fail').mockImplementation(() => {});
    const fake = blockingAgent();
    const h = await harness(fake.agent);
    let requests = 0;
    h.request.mockImplementation(async (cmd, body) => {
      if (++requests === failureIndex) throw new Error('ACK failed');
      h.sent.push({ cmd, body });
      return { errcode: 0 };
    });
    h.receive(message('first', 'initial-failure'));
    await vi.waitFor(() => expect(fake.stop).toHaveBeenCalledOnce());
    expect(fake.wait).toHaveBeenCalled();
    h.receive(message('next', 'after-initial-failure'));
    await vi.waitFor(() => expect(fake.agent.run).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(h.sent)).not.toContain('当前会话已有运行');
  });

  it('rejects a directly attached failed file, then accepts a successful replacement', async () => {
    vi.spyOn(media, 'loadMedia').mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(Buffer.from('replacement'));
    const h = await harness();
    const upload = (id: string): WecomFrame => ({ cmd: 'aibot_msg_callback', headers: { req_id: id }, body: {
      msgid: id, from: { userid: 'u1' }, msgtype: 'file', text: { content: '分析附件' },
      file: { filename: 'report.xlsx', url: 'https://example.com/file' },
    } });
    h.receive(upload('direct-failure'));
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('附件下载失败'));
    expect(h.agent.runs).toHaveLength(0);
    h.receive(upload('replacement'));
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(1));
    const input = JSON.parse(h.agent.runOptions[0]!.prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(input.attachmentErrors).toEqual([]);
    expect(input.attachments[0].decision).toBe('accepted');
  });

  it.each(['finish', 'stop', 'reset', 'disconnect'])('handles queued messages on %s without concurrent runs', async (action) => {
    const fake = blockingAgent();
    const h = await harness(fake.agent);
    h.receive(message('first', 'queue-first'));
    await vi.waitFor(() => expect(fake.agent.run).toHaveBeenCalledOnce());
    h.receive(message('second', 'queue-second'));
    if (action === 'finish') {
      await fake.stop();
      await vi.waitFor(() => expect(fake.agent.run).toHaveBeenCalledTimes(2));
    } else {
      if (action === 'disconnect') await h.handle.disconnect();
      else {
        h.receive(message(action === 'stop' ? '/stop' : '/new', 'queue-cancel'));
        await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain(action === 'stop' ? '已中断' : '已开始新会话'));
      }
      await h.handle.disconnect();
      expect(fake.agent.run).toHaveBeenCalledOnce();
    }
    expect(JSON.stringify(h.sent)).not.toContain('当前会话已有运行');
  });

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
    expect(h.request.mock.calls[0]?.[1]).toMatchObject({
      stream: { content: '正在处理，请稍候…', finish: false },
    });
    await h.handle.disconnect();
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(fake.wait).toHaveBeenCalled();
    expect(flush).toHaveBeenCalled();
    h.receive(message('another', 'after-stop'));
    expect(fake.agent.run).toHaveBeenCalledOnce();
  });

  it('keeps the WeCom connection usable when stopping an agent fails, then permits retry', async () => {
    const fake = blockingAgent();
    fake.stop.mockRejectedValueOnce(new Error('stop failed'));
    const h = await harness(fake.agent);
    h.receive(message('run', 'live-failure'));
    await vi.waitFor(() => expect(fake.agent.run).toHaveBeenCalledOnce());
    await expect(h.handle.disconnect()).rejects.toThrow();
    h.receive(message('/status', 'still-connected'));
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('profile:'));
    await h.handle.disconnect();
    expect(fake.stop).toHaveBeenCalledTimes(2);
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
    await vi.waitFor(() => expect(JSON.stringify(h.sent)).toContain('已收到附件'));
    expect(h.agent.runs).toHaveLength(0);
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
