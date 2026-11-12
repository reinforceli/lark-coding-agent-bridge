/**
 * WeCom (企业微信) "Smart Robot" openws WebSocket application-layer protocol.
 *
 * Ported from the reference implementations `NousResearch/hermes-agent`
 * (plugins/platforms/wecom/adapter.py) and `WecomTeam/wecom-openclaw-plugin`.
 * Every frame over the single WebSocket is a JSON object of shape
 * `{ cmd, headers: { req_id }, body }`. This file holds the command names and
 * the minimal TypeScript view of the frames we send and receive; the wire
 * bodies are intentionally typed loosely because WeCom sends more fields than
 * we consume.
 */

/** Default Smart-Robot gateway. Override via `wecom.websocketUrl`. */
export const WECOM_DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';

// Outbound (we → WeCom) commands.
export const CMD_SUBSCRIBE = 'aibot_subscribe'; // auth handshake (bot_id + secret)
export const CMD_RESPOND = 'aibot_respond_msg'; // passive reply correlated to an inbound req_id
export const CMD_SEND = 'aibot_send_msg'; // proactive send (userid for DM, chatid for groups)
export const CMD_PING = 'ping'; // heartbeat

// Chunked media upload (we → WeCom). Yields a media_id for CMD_SEND/reply.
export const CMD_UPLOAD_INIT = 'aibot_upload_media_init';
export const CMD_UPLOAD_CHUNK = 'aibot_upload_media_chunk';
export const CMD_UPLOAD_FINISH = 'aibot_upload_media_finish';

// Inbound (WeCom → we) commands.
export const CMD_MSG_CALLBACK = 'aibot_msg_callback';
export const CMD_MSG_CALLBACK_LEGACY = 'aibot_callback';
export const CMD_EVENT_CALLBACK = 'aibot_event_callback';

/** WeCom client-side hard split for a single text message (chars). */
export const WECOM_MAX_MESSAGE_LENGTH = 4000;

/**
 * Native-streaming per-frame cap. WeCom enforces this on the UTF-8 BYTE length
 * of `stream.content`, not the codepoint count — truncate by bytes.
 */
export const WECOM_MAX_STREAM_CONTENT_BYTES = 20_480;

/**
 * Beyond this many seconds the ~6-min stream window has likely closed; decline
 * sending `finish=true` past it and fall back to a proactive send instead.
 */
export const WECOM_STREAM_SAFE_DURATION_S = 330;

/**
 * Stream error codes. `expired`/`requestExpired` mean the window is gone and we
 * must fall back to a proactive `aibot_send_msg`. `versionConflict` (6000) is
 * benign: a newer frame already replaced this bubble — treat as delivered.
 */
export const WECOM_STREAM_EXPIRED = 846608;
export const WECOM_STREAM_REQUEST_EXPIRED = 846604;
export const WECOM_STREAM_NOT_SUBSCRIBED = 846609;
export const WECOM_STREAM_VERSION_CONFLICT = 6000;

/** Media upload chunking + per-type byte ceilings (WeCom caps). */
export const WECOM_UPLOAD_CHUNK_BYTES = 512 * 1024;
export const WECOM_UPLOAD_MAX_CHUNKS = 100;
export const WECOM_MEDIA_MAX_BYTES = {
  image: 10 * 1024 * 1024,
  video: 10 * 1024 * 1024,
  voice: 2 * 1024 * 1024,
  file: 20 * 1024 * 1024,
} as const;
export type WecomMediaType = keyof typeof WECOM_MEDIA_MAX_BYTES;

/** Reconnect backoff ladder in seconds; the last entry is the ceiling. */
export const WECOM_RECONNECT_BACKOFF = [2, 5, 10, 30, 60] as const;

export const WECOM_HEARTBEAT_INTERVAL_MS = 30_000;
export const WECOM_CONNECT_TIMEOUT_MS = 20_000;
export const WECOM_REQUEST_TIMEOUT_MS = 15_000;

/** Command names that carry an inbound chat message. */
export const WECOM_CALLBACK_COMMANDS: ReadonlySet<string> = new Set([
  CMD_MSG_CALLBACK,
  CMD_MSG_CALLBACK_LEGACY,
]);

/** One application frame in either direction. */
export interface WecomFrame {
  cmd?: string;
  /** Gateway ACK status is top-level; ACK frames need not carry cmd or body. */
  errcode?: number | string;
  errmsg?: string;
  headers?: { req_id?: string } & Record<string, unknown>;
  body?: Record<string, unknown>;
}

/** Body of an inbound `aibot_msg_callback`. Only the fields we read are typed. */
export interface WecomInboundBody {
  msgid?: string;
  chatid?: string;
  /** 'group' for group chats; anything else (or absent) → DM/p2p. */
  chattype?: string;
  from?: { userid?: string };
  msgtype?: string;
  text?: { content?: string };
  voice?: { content?: string };
  mixed?: {
    msg_item?: Array<{
      msgtype?: string;
      text?: { content?: string };
      image?: WecomMediaRef;
      voice?: { content?: string };
      file?: WecomMediaRef;
    }>;
  };
  quote?: { msgtype?: string; text?: { content?: string }; image?: WecomMediaRef; file?: WecomMediaRef };
  /** Inbound image: WeCom gives a URL + AES key (or inline base64). */
  image?: WecomMediaRef;
  /** Inbound file (or nested under `appmsg` for Office/PDF shares). */
  file?: WecomMediaRef;
  appmsg?: { attachment?: { type?: string; file?: WecomMediaRef }[] };
  [key: string]: unknown;
}

/** A downloadable media reference inside an inbound WeCom body. */
export interface WecomMediaRef {
  url?: string;
  /** Base64 AES key (may need `=` padding); IV is its first 16 bytes. */
  aeskey?: string;
  /** Inline base64 payload, when WeCom sends it instead of a URL. */
  base64?: string;
  media_id?: string;
  name?: string;
  filename?: string;
  filesize?: number;
}

/** Response `body` for the subscribe handshake / send / respond acks. */
export interface WecomAckBody {
  errcode?: number | string | null;
  errmsg?: string;
  [key: string]: unknown;
}

/**
 * True when a WeCom ack body denotes success. WeCom returns errcode 0 (number
 * or string) or omits it entirely on success; anything else is a failure.
 */
export function isWeComAckOk(errcode: unknown): boolean {
  return errcode === undefined || errcode === null || errcode === 0 || errcode === '0';
}

/** Build a fresh `req_id` for a frame we originate (prefixed for debuggability). */
export function newWeComReqId(prefix: string, rand: () => string): string {
  return `${prefix}-${rand()}`;
}
