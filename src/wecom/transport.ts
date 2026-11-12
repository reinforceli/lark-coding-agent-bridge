import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import {
  CMD_PING,
  CMD_SUBSCRIBE,
  WECOM_CONNECT_TIMEOUT_MS,
  WECOM_DEFAULT_WS_URL,
  WECOM_HEARTBEAT_INTERVAL_MS,
  WECOM_RECONNECT_BACKOFF,
  WECOM_REQUEST_TIMEOUT_MS,
  isWeComAckOk,
  newWeComReqId,
  type WecomAckBody,
  type WecomFrame,
} from './protocol';

/** Minimal WebSocket surface the transport needs — lets tests inject a fake. */
export interface WsLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (raw: Buffer | string) => void): void;
  on(event: 'close', cb: (code: number, reason: string) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  readyState: number;
}

/** Factory for the underlying socket. Defaults to the `ws` client. */
export type WsFactory = (url: string) => WsLike;

export interface WecomTransportOptions {
  /** Smart-Robot gateway. Defaults to {@link WECOM_DEFAULT_WS_URL}. */
  url?: string;
  /** Smart Robot `bot_id`. */
  botId: string;
  /** Smart Robot `secret`. */
  secret: string;
  /** Stable device identifier for the subscribe handshake. */
  deviceId?: string;
  /** Injectable socket factory (tests). */
  wsFactory?: WsFactory;
  /** Called for every non-ack inbound frame (messages/events). */
  onFrame?: (frame: WecomFrame) => void;
  /** Called when the subscribe handshake succeeds and the socket is live. */
  onReady?: () => void;
  /** Called on socket close, with the reason WeCom gave (if any). */
  onClose?: (info: { code: number; reason: string }) => void;
  /** Logger seam; defaults to no-op. */
  log?: (level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>) => void;
}

interface PendingRequest {
  resolve: (body: WecomAckBody) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Application-layer client for the WeCom "Smart Robot" openws gateway.
 *
 * Owns one WebSocket: performs the `aibot_subscribe` auth handshake, keeps the
 * connection alive with periodic `ping`s, correlates ack responses by `req_id`,
 * and reconnects with a backoff ladder (suppressing reconnect when WeCom tells
 * us we were displaced by a newer connection).
 */
export class WecomTransport {
  private readonly url: string;
  private readonly botId: string;
  private readonly secret: string;
  private readonly deviceId: string;
  private readonly wsFactory: WsFactory;
  private readonly onFrame?: (frame: WecomFrame) => void;
  private readonly onReady?: () => void;
  private readonly onClose?: (info: { code: number; reason: string }) => void;
  private readonly log: NonNullable<WecomTransportOptions['log']>;

  private ws: WsLike | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private heartbeat: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private subscribed = false;
  /** Set when WeCom sends a kick/disconnect event: don't auto-reconnect. */
  private kicked = false;

  /** Create a transport. Does not connect until {@link start} is called. */
  constructor(opts: WecomTransportOptions) {
    this.url = opts.url ?? WECOM_DEFAULT_WS_URL;
    this.botId = opts.botId;
    this.secret = opts.secret;
    this.deviceId = opts.deviceId ?? randomUUID();
    this.wsFactory =
      opts.wsFactory ??
      ((url) => new WebSocket(url) as unknown as WsLike);
    this.onFrame = opts.onFrame;
    this.onReady = opts.onReady;
    this.onClose = opts.onClose;
    this.log = opts.log ?? (() => {});
  }

  /** Open the socket and perform the subscribe handshake. */
  start(): void {
    this.closed = false;
    this.kicked = false;
    this.connect();
  }

  /** Tear down: stop reconnecting, fail pending requests, close the socket. */
  stop(): void {
    this.closed = true;
    this.subscribed = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    this.failAllPending(new Error('transport stopped'));
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* socket already gone */
      }
      this.ws = null;
    }
  }

  /** True when subscribed and the socket is open. */
  isReady(): boolean {
    return this.subscribed && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Send a command frame and resolve with its ack body, correlated by req_id.
   * Rejects after {@link WECOM_REQUEST_TIMEOUT_MS} or on connection loss.
   */
  request(cmd: string, body: Record<string, unknown>, reqId?: string): Promise<WecomAckBody> {
    const id = reqId ?? newWeComReqId('req', randomUUID);
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('transport not connected'));
    }
    return new Promise<WecomAckBody>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request timeout: ${cmd}`));
      }, WECOM_REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.sendFrame({ cmd, headers: { req_id: id }, body });
    });
  }

  /**
   * Fire-and-forget a frame (used for replies that don't need an ack wait,
   * and for the inbound-correlated `aibot_respond_msg`).
   */
  sendFrame(frame: WecomFrame): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.log('warn', 'sendFrame skipped: socket not open', { cmd: frame.cmd });
      return;
    }
    this.ws.send(JSON.stringify(frame));
  }

  // --- internals -----------------------------------------------------------

  /** Open a socket and wire its lifecycle handlers. */
  private connect(): void {
    let settled = false;
    let socket: WsLike;
    try {
      socket = this.wsFactory(this.url);
    } catch (err) {
      this.log('error', 'ws factory failed', { err: String(err) });
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      this.log('warn', 'connect timeout');
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }, WECOM_CONNECT_TIMEOUT_MS);

    socket.on('open', () => {
      void this.handleOpen(socket, () => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
        }
      });
    });

    socket.on('message', (raw) => this.handleMessage(socket, raw, () => {
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
      }
    }));

    socket.on('close', (code, reason) => {
      clearTimeout(connectTimer);
      this.handleClose(socket, code, reason);
    });

    socket.on('error', (err) => {
      this.log('error', 'socket error', { err: String(err) });
    });
  }

  /** On socket open, run the subscribe handshake; mark ready on success. */
  private async handleOpen(socket: WsLike, markSettled: () => void): Promise<void> {
    this.log('info', 'socket open, subscribing');
    markSettled();
    try {
      const ack = await this.request(
        CMD_SUBSCRIBE,
        { bot_id: this.botId, secret: this.secret, device_id: this.deviceId },
      );
      if (!isWeComAckOk(ack.errcode)) {
        this.log('error', 'subscribe rejected', { errcode: ack.errcode, errmsg: ack.errmsg });
        // Auth failure shouldn't hammer the gateway; close and let backoff ride.
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        return;
      }
      if (this.closed || this.ws !== socket) return;
      this.subscribed = true;
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      this.onReady?.();
    } catch (err) {
      this.log('error', 'subscribe failed', { err: String(err) });
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
  }

  /** Parse one inbound frame: route acks to pending, messages to onFrame. */
  private handleMessage(socket: WsLike, raw: Buffer | string, markSettled: () => void): void {
    if (this.ws !== socket || this.closed) return;
    markSettled();
    let frame: WecomFrame;
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      frame = JSON.parse(text) as WecomFrame;
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
    } catch (err) {
      this.log('warn', 'unparseable frame', { err: String(err) });
      return;
    }

    const reqId = frame.headers?.req_id;
    // A heartbeat response arrives as a `pong`/ping-ack; settle it silently.
    if (frame.cmd === 'pong') return;

    if (reqId && this.pending.has(reqId)) {
      const entry = this.pending.get(reqId)!;
      this.pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.resolve({
        ...frame.body,
        ...(frame.errcode !== undefined ? { errcode: frame.errcode } : {}),
        ...(frame.errmsg !== undefined ? { errmsg: frame.errmsg } : {}),
      } as WecomAckBody);
      return;
    }

    this.onFrame?.(frame);
  }

  /** On socket close: fail pending, notify, and reconnect unless kicked/stopped. */
  private handleClose(socket: WsLike, code: number, reason: string): void {
    if (this.ws !== socket) return; // stale handler from a replaced socket
    this.ws = null;
    this.subscribed = false;
    this.stopHeartbeat();
    this.failAllPending(new Error('connection closed'));
    this.onClose?.({ code, reason });
    if (!this.closed && !this.kicked) {
      this.scheduleReconnect();
    }
  }

  /** Reconnect after the next backoff rung; capped at the last entry. */
  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const idx = Math.min(this.reconnectAttempt, WECOM_RECONNECT_BACKOFF.length - 1);
    const delayMs = WECOM_RECONNECT_BACKOFF[idx]! * 1000;
    this.reconnectAttempt += 1;
    this.log('info', 'scheduling reconnect', { attempt: this.reconnectAttempt, delayMs });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed) this.connect();
    }, delayMs);
  }

  /** Periodic `ping` to keep the gateway connection alive. */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendFrame({ cmd: CMD_PING, headers: { req_id: newWeComReqId('hb', randomUUID) }, body: {} });
      }
    }, WECOM_HEARTBEAT_INTERVAL_MS);
  }

  /** Stop the heartbeat interval if running. */
  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  /** Reject every in-flight request (on close/stop). */
  private failAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  /**
   * Signal that WeCom displaced this connection (newer subscribe elsewhere):
   * stop auto-reconnecting so we don't fight the other client.
   */
  markKicked(): void {
    this.kicked = true;
  }
}
