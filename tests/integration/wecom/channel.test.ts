import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import type { AgentEvent } from '../../../src/agent/types.js';
import { claudeCapability } from '../../../src/agent/capability.js';
import { normalizeProfileConfig, type ProfileConfig } from '../../../src/config/profile-schema.js';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { ProcessPool } from '../../../src/bot/process-pool.js';
import { RunExecutor } from '../../../src/runtime/run-executor.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { WecomBridge, type WecomAccess } from '../../../src/wecom/channel.js';
import { WecomSender } from '../../../src/wecom/outbound.js';
import { WecomTransport, type WsLike } from '../../../src/wecom/transport.js';
import type { WecomFrame } from '../../../src/wecom/protocol.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

class FakeSocket {
  readyState: number = CONNECTING;
  readonly sent: WecomFrame[] = [];
  /** errcode the auto-ack for a stream frame carries (default 0 = delivered). */
  streamAckErrcode: number = 0;
  /** errcode the auto-ack for a proactive `aibot_send_msg` carries. */
  sendAckErrcode: number = 0;
  /** Runs just before a stream frame is acked — lets a test age the run. */
  beforeStreamAck?: () => void;
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  on(event: string, cb: (...args: unknown[]) => void): void {
    (this.handlers[event] ??= []).push(cb);
  }
  send(data: string): void {
    const frame = JSON.parse(data) as WecomFrame;
    this.sent.push(frame);
    // Stream replies go through transport.request (awaits an ack); auto-ack so
    // the bridge's reply loop resolves. Passive markdown replies are
    // fire-and-forget and need no ack.
    if (frame.cmd === 'aibot_respond_msg' && (frame.body as { msgtype?: string })?.msgtype === 'stream') {
      const reqId = frame.headers?.req_id;
      this.beforeStreamAck?.();
      if (reqId) {
        this.message({ cmd: 'aibot_respond_msg', headers: { req_id: reqId }, body: { errcode: this.streamAckErrcode } });
      }
    }
    // Proactive sends also await their ack.
    if (frame.cmd === 'aibot_send_msg' && frame.headers?.req_id) {
      this.message({
        cmd: 'aibot_send_msg',
        headers: { req_id: frame.headers.req_id },
        body: { errcode: this.sendAckErrcode },
      });
    }
  }
  close(): void {
    this.readyState = CLOSED;
    this.fire('close', 1000, 'bye');
  }
  fire(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers[event] ?? []) cb(...args);
  }
  open(): void {
    this.readyState = OPEN;
    this.fire('open');
  }
  message(frame: WecomFrame): void {
    this.fire('message', Buffer.from(JSON.stringify(frame), 'utf8'));
  }
}

/** Bring a fake-socket transport up to subscribed (OPEN) state. */
async function openTransport(): Promise<{ transport: WecomTransport; sock: FakeSocket }> {
  let sock: FakeSocket | null = null;
  const transport = new WecomTransport({
    botId: 'b',
    secret: 's',
    wsFactory: () => {
      sock = new FakeSocket();
      return sock as unknown as WsLike;
    },
  });
  transport.start();
  sock!.open();
  await Promise.resolve();
  const subReq = sock!.sent[0]!.headers!.req_id!;
  sock!.message({ cmd: 'aibot_subscribe', headers: { req_id: subReq }, body: { errcode: 0 } });
  await Promise.resolve();
  return { transport, sock: sock! };
}

const msgFrame = (body: Record<string, unknown>, reqId = 'mreq'): WecomFrame => ({
  cmd: 'aibot_msg_callback',
  headers: { req_id: reqId },
  body,
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

describe('wecom channel (integration)', () => {
  it('runs an inbound DM through the core pipeline and replies with markdown', async () => {
    const tmp = await createTmpProfile();
    cleanups.push(tmp.cleanup);

    const profile: ProfileConfig = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's' },
      workspaces: { default: tmp.workspace },
    });
    const capability = claudeCapability(profile);

    const agentEvents: AgentEvent[] = [
      { type: 'system', sessionId: 's-1', cwd: tmp.workspace },
      { type: 'final_text', content: '这是给企业微信的答复' },
      { type: 'done', terminationReason: 'normal' },
    ];
    const agent = new FakeAgentAdapter({ id: 'claude', events: agentEvents });
    const activeRuns = new ActiveRuns();
    const executor = new RunExecutor({
      agent,
      pool: new ProcessPool(() => 4),
      activeRuns,
    });
    const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));

    const { transport, sock } = await openTransport();
    const sender = new WecomSender(transport);
    const bridge = new WecomBridge({
      transport,
      sender,
      executor,
      activeRuns,
      capability,
      profileConfig: profile,
      sessions,
      workspaces,
      access: { allowedUsers: ['u1'], allowedChats: [], admins: [] },
    });

    await bridge.onFrame(
      msgFrame({ msgid: 'm1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '你好' } }, 'reply-42'),
    );

    // A passive reply correlated to the inbound req_id, as markdown.
    const replies = sock.sent.filter((f) => f.cmd === 'aibot_respond_msg');
    expect(replies).toHaveLength(1);
    expect(replies[0]!.headers?.req_id).toBe('reply-42');
    expect(replies[0]!.body).toMatchObject({
      msgtype: 'markdown',
      markdown: { content: '这是给企业微信的答复' },
    });

    // Metadata and accepted attachment paths accompany the user's original text.
    expect(agent.runOptions[0]?.prompt).toContain('<bridge_context>');
    expect(agent.runOptions[0]?.prompt).toContain('"text":"你好"');
    expect(agent.runOptions[0]?.prompt).toContain('"channel":"wecom"');

    await sessions.flush();
    transport.stop();
  });

  it('dedups a repeated msgid (no second run)', async () => {
    const tmp = await createTmpProfile();
    cleanups.push(tmp.cleanup);
    const profile = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's' },
      workspaces: { default: tmp.workspace },
    });
    const capability = claudeCapability(profile);
    const agentEvents: AgentEvent[] = [
      { type: 'final_text', content: 'ok' },
      { type: 'done', terminationReason: 'normal' },
    ];
    const agent = new FakeAgentAdapter({ id: 'claude', events: [agentEvents, agentEvents] });
    const activeRuns = new ActiveRuns();
    const executor = new RunExecutor({ agent, pool: new ProcessPool(() => 4), activeRuns });
    const { transport, sock } = await openTransport();
    const bridge = new WecomBridge({
      transport,
      sender: new WecomSender(transport),
      executor,
      activeRuns,
      capability,
      profileConfig: profile,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      access: { allowedUsers: ['u1'], allowedChats: [], admins: [] },
    });
    const frame = msgFrame({ msgid: 'dup', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'x' } });
    await bridge.onFrame(frame);
    await bridge.onFrame(frame);
    expect(sock.sent.filter((f) => f.cmd === 'aibot_respond_msg')).toHaveLength(1);
    transport.stop();
  });

  it('denies a group message when the chat is not allowlisted', async () => {
    const tmp = await createTmpProfile();
    cleanups.push(tmp.cleanup);
    const profile = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's' },
      workspaces: { default: tmp.workspace },
    });
    const capability = claudeCapability(profile);
    const agent = new FakeAgentAdapter({ id: 'claude', events: [] });
    const activeRuns = new ActiveRuns();
    const executor = new RunExecutor({ agent, pool: new ProcessPool(() => 4), activeRuns });
    const { transport, sock } = await openTransport();
    const bridge = new WecomBridge({
      transport,
      sender: new WecomSender(transport),
      executor,
      activeRuns,
      capability,
      profileConfig: profile,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      access: { allowedUsers: [], allowedChats: [], admins: [] },
    });
    await bridge.onFrame(
      msgFrame({ msgid: 'g1', chatid: 'unknown-room', chattype: 'group', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@bot 帮我' } }),
    );
    // Denied → no run, no reply frame.
    expect(agent.runs).toHaveLength(0);
    expect(sock.sent.filter((f) => f.cmd === 'aibot_respond_msg')).toHaveLength(0);
    transport.stop();
  });

  it('denies everyone when no access config is supplied (private by default)', async () => {
    const tmp = await createTmpProfile();
    cleanups.push(tmp.cleanup);
    const profile = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's' },
      workspaces: { default: tmp.workspace },
    });
    const capability = claudeCapability(profile);
    const agent = new FakeAgentAdapter({ id: 'claude', events: [] });
    const activeRuns = new ActiveRuns();
    const executor = new RunExecutor({ agent, pool: new ProcessPool(() => 4), activeRuns });
    const { transport, sock } = await openTransport();
    const bridge = new WecomBridge({
      transport,
      sender: new WecomSender(transport),
      executor,
      activeRuns,
      capability,
      profileConfig: profile,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      // no `access` dep at all
    });
    await bridge.onFrame(msgFrame({ msgid: 'a1', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'hi' } }));
    expect(agent.runs).toHaveLength(0);
    expect(sock.sent.filter((f) => f.cmd === 'aibot_respond_msg')).toHaveLength(0);
    transport.stop();
  });

  it('streams native stream frames when streaming is enabled', async () => {
    const tmp = await createTmpProfile();
    cleanups.push(tmp.cleanup);
    const profile = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's' },
      workspaces: { default: tmp.workspace },
    });
    const capability = claudeCapability(profile);
    const agentEvents: AgentEvent[] = [
      { type: 'text', delta: '部分' },
      { type: 'final_text', content: '完整的流式答复' },
      { type: 'done', terminationReason: 'normal' },
    ];
    const agent = new FakeAgentAdapter({ id: 'claude', events: agentEvents });
    const activeRuns = new ActiveRuns();
    const executor = new RunExecutor({ agent, pool: new ProcessPool(() => 4), activeRuns });
    const { transport, sock } = await openTransport();
    const bridge = new WecomBridge({
      transport,
      sender: new WecomSender(transport),
      executor,
      activeRuns,
      capability,
      profileConfig: profile,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      access: { allowedUsers: ['u1'], allowedChats: [], admins: [] },
      streaming: true,
    });

    await bridge.onFrame(
      msgFrame({ msgid: 'st1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '流式' } }, 'reply-77'),
    );

    const streams = sock.sent.filter(
      (f) => f.cmd === 'aibot_respond_msg' && (f.body as { msgtype?: string })?.msgtype === 'stream',
    );
    expect(streams.length).toBeGreaterThanOrEqual(2);
    // Every stream frame is correlated to the inbound req_id.
    for (const f of streams) expect(f.headers?.req_id).toBe('reply-77');
    // The terminal frame carries finish=true and the full text.
    const last = streams[streams.length - 1]!;
    const stream = (last.body as { stream: { finish: boolean; content: string } }).stream;
    expect(stream.finish).toBe(true);
    expect(stream.content).toContain('完整的流式答复');
    // An earlier frame was intermediate (finish=false).
    const streamObjs = streams.map((f) => (f.body as { stream: { finish: boolean } }).stream);
    expect(streamObjs.some((s) => s.finish === false)).toBe(true);

    transport.stop();
  });

  it('intercepts a slash command before running the agent', async () => {
    const tmp = await createTmpProfile();
    cleanups.push(tmp.cleanup);
    const profile = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's' },
      workspaces: { default: tmp.workspace },
    });
    const capability = claudeCapability(profile);
    const agent = new FakeAgentAdapter({ id: 'claude', events: [] });
    const activeRuns = new ActiveRuns();
    const executor = new RunExecutor({ agent, pool: new ProcessPool(() => 4), activeRuns });
    const { transport, sock } = await openTransport();
    const bridge = new WecomBridge({
      transport,
      sender: new WecomSender(transport),
      executor,
      activeRuns,
      capability,
      profileConfig: profile,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      access: { allowedUsers: ['u1'], allowedChats: [], admins: [] },
    });

    await bridge.onFrame(msgFrame({ msgid: 'c1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '/help' } }, 'reply-9'));
    // No agent run for a command; a text reply is sent instead.
    expect(agent.runs).toHaveLength(0);
    const replies = sock.sent.filter((f) => f.cmd === 'aibot_respond_msg');
    expect(replies).toHaveLength(1);
    expect((replies[0]!.body as { markdown: { content: string } }).markdown.content).toContain('可用命令');
    transport.stop();
  });
});

/** Mutable fake clock: the harness starts at 0 and a test can age the run. */
interface HarnessClock {
  elapsedMs: number;
}

/**
 * Shared scaffolding for the stream-fallback / access-gate tests: a real
 * transport over the fake socket, real stores, real executor, fake agent.
 */
async function makeHarness(
  opts: {
    access?: WecomAccess;
    streaming?: boolean;
    events?: readonly (readonly AgentEvent[])[] | readonly AgentEvent[];
    dedupMax?: number;
  } = {},
): Promise<{
  tmp: Awaited<ReturnType<typeof createTmpProfile>>;
  bridge: WecomBridge;
  sock: () => FakeSocket;
  agent: FakeAgentAdapter;
  workspaces: WorkspaceStore;
  clock: HarnessClock;
  stop: () => void;
}> {
  const tmp = await createTmpProfile('wecom-harness-');
  cleanups.push(tmp.cleanup);
  const profile: ProfileConfig = normalizeProfileConfig({
    schemaVersion: 2,
    agentKind: 'claude',
    channelKind: 'wecom',
    wecom: { botId: 'b', secret: 's' },
    workspaces: { default: tmp.workspace },
  });
  const agent = new FakeAgentAdapter({
    id: 'claude',
    events: opts.events ?? [
      [
        { type: 'text', delta: '部分答复' },
        { type: 'final_text', content: '完整答复' },
        { type: 'done', terminationReason: 'normal' },
      ],
    ],
  });
  const activeRuns = new ActiveRuns();
  const executor = new RunExecutor({ agent, pool: new ProcessPool(() => 4), activeRuns });
  // Anchor the fake clock to real epoch time: the RunExecutor checks policy
  // expiry against real Date.now(), so an absolute-0 clock would make every
  // policy look already-expired. Tests age the run by adding to `elapsedMs`.
  const clockBase = Date.now();
  const clock: HarnessClock = { elapsedMs: 0 };
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));

  let sock: FakeSocket | null = null;
  const transport = new WecomTransport({
    botId: 'b',
    secret: 's',
    wsFactory: () => {
      sock = new FakeSocket();
      return sock as unknown as WsLike;
    },
  });
  transport.start();
  sock!.open();
  await Promise.resolve();
  const subReq = sock!.sent[0]!.headers!.req_id!;
  sock!.message({ cmd: 'aibot_subscribe', headers: { req_id: subReq }, body: { errcode: 0 } });
  await Promise.resolve();

  const bridge = new WecomBridge({
    transport,
    sender: new WecomSender(transport),
    executor,
    activeRuns,
    capability: claudeCapability(profile),
    profileConfig: profile,
    sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
    workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
    now: () => clockBase + clock.elapsedMs,
    ...(opts.access ? { access: opts.access } : {}),
    ...(opts.streaming !== undefined ? { streaming: opts.streaming } : {}),
    ...(opts.dedupMax !== undefined ? { dedupMax: opts.dedupMax } : {}),
  });

  return {
    tmp,
    bridge,
    sock: () => sock as FakeSocket,
    agent,
    workspaces: (bridge as unknown as { deps: { workspaces: WorkspaceStore } }).deps.workspaces,
    clock,
    stop: () => transport.stop(),
  };
}

const allowUser = (userid: string): WecomAccess => ({
  allowedUsers: [userid],
  allowedChats: [],
  admins: [],
});

const dmFrom = (userid: string, text: string, msgid: string, chatid?: string): WecomFrame =>
  msgFrame({
    msgid,
    ...(chatid ? { chatid } : {}),
    from: { userid },
    msgtype: 'text',
    text: { content: text },
  });

describe('wecom stream-expiry fallback', () => {
  it('proactively sends the final answer when a DM stream window expires mid-run', async () => {
    const h = await makeHarness({ streaming: true, access: allowUser('u1') });
    const sock = h.sock();
    sock.streamAckErrcode = 846608; // the window closed while the agent was working

    await h.bridge.onFrame(dmFrom('u1', '帮我看看', 'exp1', 'wm_dm_1'), );

    // Continue consuming after expiry so the complete answer reaches the user.
    const sends = sock.sent.filter((f) => f.cmd === 'aibot_send_msg');
    expect(sends).toHaveLength(1);
    expect((sends[0]!.body as { chatid: string }).chatid).toBe('u1');
    expect(JSON.stringify(sends[0]!.body)).toContain('完整答复');
    // Stop sending stream frames once the window has expired.
    const streams = sock.sent.filter(
      (f) => f.cmd === 'aibot_respond_msg' && (f.body as { msgtype?: string })?.msgtype === 'stream',
    );
    expect(streams).toHaveLength(1);
    h.stop();
  });

  it('sends the final answer to the sender when a DM has no chatid', async () => {
    const h = await makeHarness({ streaming: true, access: allowUser('u1') });
    h.sock().streamAckErrcode = 846608;
    await h.bridge.onFrame(dmFrom('u1', '帮我看看', 'no-chatid'));
    const sends = h.sock().sent.filter((f) => f.cmd === 'aibot_send_msg');
    expect(sends).toHaveLength(1);
    expect(sends[0]!.body).toMatchObject({ chatid: 'u1', markdown: { content: '完整答复' } });
    h.stop();
  });

  it('skips the finish frame and proactively sends once the run outlives the stream window', async () => {
    const h = await makeHarness({ streaming: true, access: allowUser('u1') });
    const sock = h.sock();
    // Age the run past the 330s safe duration as soon as the first frame is acked.
    sock.beforeStreamAck = () => {
      h.clock.elapsedMs = 400_000;
    };

    await h.bridge.onFrame(dmFrom('u1', '长任务', 'exp2', 'wm_dm_2'));

    const streams = sock.sent.filter(
      (f) => f.cmd === 'aibot_respond_msg' && (f.body as { msgtype?: string })?.msgtype === 'stream',
    );
    // No finish=true frame may be attempted against a closed window.
    expect(streams.length).toBeGreaterThan(0);
    for (const f of streams) {
      expect((f.body as { stream: { finish: boolean } }).stream.finish, 'no finish frame past the window').toBe(false);
    }
    const sends = sock.sent.filter((f) => f.cmd === 'aibot_send_msg');
    expect(sends).toHaveLength(1);
    expect(JSON.stringify(sends[0]!.body)).toContain('完整答复');
    h.stop();
  });

  it('proactively sends the final answer to the group after stream expiry', async () => {
    const h = await makeHarness({ streaming: true, access: { allowedUsers: [], allowedChats: ['wr1'], admins: [] } });
    const sock = h.sock();
    sock.streamAckErrcode = 846604;

    await h.bridge.onFrame(
      msgFrame({
        msgid: 'grp-exp',
        chatid: 'wr1',
        chattype: 'group',
        from: { userid: 'u1' },
        msgtype: 'text',
        text: { content: '@bot 帮我' },
      }),
    );

    const sends = sock.sent.filter((f) => f.cmd === 'aibot_send_msg');
    expect(sends).toHaveLength(1);
    expect(sends[0]!.body).toMatchObject({ chatid: 'wr1', markdown: { content: '完整答复' } });
    h.stop();
  });

  it('keeps streaming on a benign version-conflict ack and still finishes', async () => {
    const h = await makeHarness({ streaming: true, access: allowUser('u1') });
    const sock = h.sock();
    sock.streamAckErrcode = 6000; // a newer frame already replaced this one

    await h.bridge.onFrame(dmFrom('u1', '流式', 'vc1', 'wm_dm_3'));

    // Treating 6000 as expiry would deliver the answer twice (stream + proactive).
    expect(sock.sent.filter((f) => f.cmd === 'aibot_send_msg')).toHaveLength(0);
    const finishFrames = sock.sent.filter(
      (f) =>
        f.cmd === 'aibot_respond_msg' &&
        (f.body as { msgtype?: string; stream?: { finish: boolean } })?.stream?.finish === true,
    );
    expect(finishFrames).toHaveLength(1);
    h.stop();
  });
});

describe('wecom dedup bound', () => {
  it('evicts the oldest msgid so old replays run again while recent ones stay deduped', async () => {
    const h = await makeHarness({ access: allowUser('u1'), dedupMax: 2, events: [[]] });
    const frame = (id: string) => msgFrame({ msgid: id, from: { userid: 'u1' }, msgtype: 'text', text: { content: 'x' } });

    for (const id of ['m1', 'm2', 'm3', 'm1', 'm3']) await h.bridge.onFrame(frame(id));

    // m1,m2,m3 run; m1 was evicted (so it runs again); m3 (recent) stays deduped.
    // Anything else here means the bound is unbounded, or the eviction dropped
    // the newest key instead of the oldest.
    expect(h.agent.runs).toHaveLength(4);
    h.stop();
  });
});

describe('wecom access gate wiring', () => {
  it('lets the owner through empty allowlists', async () => {
    const h = await makeHarness({
      access: { allowedUsers: [], allowedChats: [], admins: [], ownerUserId: 'owner1' },
    });
    await h.bridge.onFrame(dmFrom('owner1', '在吗', 'own1'));
    expect(h.agent.runs).toHaveLength(1);
    h.stop();
  });

  it('lets an admin through empty user/chat allowlists', async () => {
    const h = await makeHarness({ access: { allowedUsers: [], allowedChats: [], admins: ['a1'] } });
    await h.bridge.onFrame(dmFrom('a1', '在吗', 'adm1'));
    expect(h.agent.runs).toHaveLength(1);
    h.stop();
  });

  it('lets an allowlisted group chat run', async () => {
    const h = await makeHarness({ access: { allowedUsers: [], allowedChats: ['wr1'], admins: [] } });
    await h.bridge.onFrame(
      msgFrame({
        msgid: 'grp-ok',
        chatid: 'wr1',
        chattype: 'group',
        from: { userid: 'anyone' },
        msgtype: 'text',
        text: { content: '@bot 帮我' },
      }),
    );
    expect(h.agent.runs).toHaveLength(1);
    h.stop();
  });

  it('refuses /cd for an allowlisted non-admin and leaves the scope cwd untouched', async () => {
    const h = await makeHarness({ access: allowUser('u1') });
    await h.bridge.onFrame(dmFrom('u1', `/cd ${h.tmp.workspace}`, 'cd-denied'), );
    const replies = h.sock().sent.filter((f) => f.cmd === 'aibot_respond_msg');
    expect(replies).toHaveLength(1);
    expect((replies[0]!.body as { markdown: { content: string } }).markdown.content).toContain('管理员');
    expect(h.workspaces.cwdFor('wecom:dm:u1')).toBeUndefined();
    // The refused command must not fall through to an agent run either.
    expect(h.agent.runs).toHaveLength(0);
    await h.workspaces.flush();
    h.stop();
  });

  it('applies /cd for an admin and persists it for that scope', async () => {
    const h = await makeHarness({ access: { allowedUsers: [], allowedChats: [], admins: ['a1'] } });
    await h.bridge.onFrame(dmFrom('a1', `/cd ${h.tmp.workspace}`, 'cd-ok'));
    const replies = h.sock().sent.filter((f) => f.cmd === 'aibot_respond_msg');
    expect(replies).toHaveLength(1);
    expect((replies[0]!.body as { markdown: { content: string } }).markdown.content).toContain('已切换工作目录');
    expect(h.workspaces.cwdFor('wecom:dm:a1')).toBeTruthy();
    await h.workspaces.flush();
    h.stop();
  });
});

describe('wecom kick handling', () => {
  it('stops auto-reconnect when the gateway sends a kick event', async () => {
    for (const body of [{ eventtype: 'disconnected_event' }, { event: 'kickout' }, { event: { eventtype: 'disconnected_event' } }]) {
      vi.useFakeTimers();
      try {
        const h = await makeHarness({ access: allowUser('u1') });
        const first = h.sock();
        await h.bridge.onFrame({ cmd: 'aibot_event_callback', headers: { req_id: 'e1' }, body });
        first.close();
        vi.advanceTimersByTime(120_000);
        // No second socket: the bridge must not fight the newer subscriber.
        expect(h.sock()).toBe(first);
        h.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  });
});
