import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WecomTransport, type WecomTransportOptions, type WsLike } from '../../../src/wecom/transport.js';
import type { WecomFrame } from '../../../src/wecom/protocol.js';

// WebSocket readyState constants (mirror `ws`): CONNECTING/OPEN/CLOSING/CLOSED.
const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;
const CLOSE_NORMAL = 1000;

/** Minimal controllable fake socket; cast to {@link WsLike} at the boundary. */
class FakeSocket {
  readyState: number = CONNECTING;
  readonly sent: WecomFrame[] = [];
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {};

  on(event: string, cb: (...args: unknown[]) => void): void {
    (this.handlers[event] ??= []).push(cb);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as WecomFrame);
  }
  close(): void {
    this.readyState = CLOSED;
    this.fire('close', CLOSE_NORMAL, 'bye');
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

function start(opts: Partial<WecomTransportOptions> & { botId?: string; secret?: string } = {}) {
  let sock: FakeSocket | null = null;
  const transport = new WecomTransport({
    botId: 'bot1',
    secret: 'sec1',
    ...opts,
    wsFactory: (url: string) => {
      sock = new FakeSocket();
      return sock as unknown as WsLike;
    },
  });
  return { transport, socket: () => sock as FakeSocket };
}

describe('wecom transport', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('rejects real top-level authentication errors without becoming ready', async () => {
    const onReady = vi.fn();
    const { transport, socket } = start({ onReady });
    transport.start();
    socket().open();
    expect(transport.isReady()).toBe(false);
    socket().message({ headers: { req_id: socket().sent[0]!.headers!.req_id }, errcode: 40001, errmsg: 'bad secret' });
    await Promise.resolve();
    expect(onReady).not.toHaveBeenCalled();
    expect(socket().readyState).toBe(CLOSED);
    transport.stop();
  });

  it('preserves top-level expiry errors and ACK body payloads', async () => {
    const { transport, socket } = start();
    transport.start();
    socket().open();
    socket().message({ headers: { req_id: socket().sent[0]!.headers!.req_id }, errcode: 0 });
    await Promise.resolve();
    expect(transport.isReady()).toBe(true);
    const reply = transport.request('aibot_respond_msg', {}, 'reply');
    socket().message({ headers: { req_id: 'reply' }, errcode: 846608, errmsg: 'expired', body: { media_id: 'm1' } });
    await expect(reply).resolves.toMatchObject({ errcode: 846608, errmsg: 'expired', media_id: 'm1' });
    transport.stop();
  });

  it('performs subscribe handshake and calls onReady on ack errcode 0', async () => {
    const onReady = vi.fn();
    const { transport, socket } = start({ onReady });
    transport.start();
    const sock = socket();
    sock.open();
    await Promise.resolve();
    expect(sock.sent[0]?.cmd).toBe('aibot_subscribe');
    const reqId = sock.sent[0]!.headers!.req_id!;
    sock.message({ cmd: 'aibot_subscribe', headers: { req_id: reqId }, body: { errcode: 0 } });
    await Promise.resolve();
    expect(onReady).toHaveBeenCalledTimes(1);
    transport.stop();
  });

  it('routes inbound message frames to onFrame', async () => {
    const frames: WecomFrame[] = [];
    const { transport, socket } = start({ onFrame: (f) => frames.push(f) });
    transport.start();
    const sock = socket();
    sock.open();
    await Promise.resolve();
    const subReq = sock.sent[0]!.headers!.req_id!;
    sock.message({ cmd: 'aibot_subscribe', headers: { req_id: subReq }, body: { errcode: 0 } });
    await Promise.resolve();
    sock.message({ cmd: 'aibot_msg_callback', headers: { req_id: 'mreq' }, body: { msgid: 'm1' } });
    expect(frames.some((f) => f.cmd === 'aibot_msg_callback')).toBe(true);
    transport.stop();
  });

  it('schedules a reconnect after an unexpected close', async () => {
    const onClose = vi.fn();
    const { transport, socket } = start({ onClose });
    transport.start();
    const sock = socket();
    sock.open();
    await Promise.resolve();
    sock.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    // First backoff rung = 2s; advancing opens a new socket.
    vi.advanceTimersByTime(2000);
    expect(socket()).not.toBe(sock);
    transport.stop();
  });

  it('stop() prevents further reconnects', async () => {
    const { transport, socket } = start();
    transport.start();
    const sock = socket();
    sock.open();
    await Promise.resolve();
    transport.stop();
    sock.close();
    const before = socket();
    vi.advanceTimersByTime(10000);
    expect(socket()).toBe(before);
  });

  it('stop() fails in-flight requests instead of leaving callers hung', async () => {
    const { transport, socket } = start();
    transport.start();
    const sock = socket();
    sock.open();
    await Promise.resolve();
    const subReq = sock.sent[0]!.headers!.req_id!;
    sock.message({ cmd: 'aibot_subscribe', headers: { req_id: subReq }, body: { errcode: 0 } });
    await Promise.resolve();

    // A proactive send awaits its ack; tearing down must resolve that promise,
    // otherwise a shutdown mid-reply leaves the bridge awaiting forever.
    const pending = transport.request('aibot_send_msg', { chatid: 'c1' });
    transport.stop();
    await expect(pending).rejects.toThrow(/transport stopped/);
  });

  it('markKicked() suppresses the auto-reconnect after the gateway drops us', async () => {
    const { transport, socket } = start();
    transport.start();
    const sock = socket();
    sock.open();
    await Promise.resolve();
    const subReq = sock.sent[0]!.headers!.req_id!;
    sock.message({ cmd: 'aibot_subscribe', headers: { req_id: subReq }, body: { errcode: 0 } });
    await Promise.resolve();

    // Displaced by a newer subscribe: reconnecting would just bounce the other
    // client, so no new socket may be created.
    transport.markKicked();
    sock.close();
    vi.advanceTimersByTime(120_000);
    expect(socket()).toBe(sock);
    expect(transport.isReady()).toBe(false);
  });

  it('a rejected subscribe closes the socket, skips onReady and retries with backoff', async () => {
    const onReady = vi.fn();
    const { transport, socket } = start({ onReady });
    transport.start();
    const sock = socket();
    sock.open();
    await Promise.resolve();
    const subReq = sock.sent[0]!.headers!.req_id!;
    // Bad secret: the gateway acks with a non-zero errcode.
    sock.message({ cmd: 'aibot_subscribe', headers: { req_id: subReq }, body: { errcode: 93000 } });
    await Promise.resolve();

    expect(onReady).not.toHaveBeenCalled();
    expect(transport.isReady()).toBe(false);
    // It must not hammer the gateway: the retry waits for the first backoff rung.
    vi.advanceTimersByTime(1999);
    expect(socket()).toBe(sock);
    vi.advanceTimersByTime(1);
    expect(socket()).not.toBe(sock);
    transport.stop();
  });

  it('reconnect delays follow the backoff ladder and cap at its last rung', async () => {
    const { transport, socket } = start();
    transport.start();
    // WECOM_RECONNECT_BACKOFF = [2, 5, 10, 30, 60]; the ladder must clamp at 60s
    // so a long outage can't grow the timers unbounded.
    for (const delayMs of [2000, 5000, 10000, 30000, 60000, 60000]) {
      const sock = socket();
      sock.open();
      await Promise.resolve();
      sock.close();
      vi.advanceTimersByTime(delayMs - 1);
      expect(socket(), `no reconnect before ${delayMs}ms`).toBe(sock);
      vi.advanceTimersByTime(1);
      expect(socket(), `reconnect expected at ${delayMs}ms`).not.toBe(sock);
    }
    transport.stop();
  });

  it('ignores frames that are not valid JSON and keeps the connection usable', async () => {
    const frames: WecomFrame[] = [];
    const { transport, socket } = start({ onFrame: (f) => frames.push(f) });
    transport.start();
    const sock = socket();
    sock.open();
    await Promise.resolve();
    const subReq = sock.sent[0]!.headers!.req_id!;
    sock.message({ cmd: 'aibot_subscribe', headers: { req_id: subReq }, body: { errcode: 0 } });
    await Promise.resolve();

    sock.fire('message', Buffer.from('{not json', 'utf8'));
    expect(frames).toHaveLength(0);
    // Still connected: a good frame right after the garbage is delivered.
    sock.message({ cmd: 'aibot_msg_callback', headers: { req_id: 'm2' }, body: { msgid: 'm2' } });
    expect(frames.map((f) => f.cmd)).toEqual(['aibot_msg_callback']);
    transport.stop();
  });
});
