import { randomUUID } from 'node:crypto';
import {
  WECOM_MAX_STREAM_CONTENT_BYTES,
  WECOM_STREAM_EXPIRED,
  WECOM_STREAM_REQUEST_EXPIRED,
  WECOM_STREAM_NOT_SUBSCRIBED,
  WECOM_STREAM_VERSION_CONFLICT,
} from './protocol';

/** A fresh per-turn stream id, matching WeCom's `stream_<12 hex>` convention. */
export function newStreamId(rand: () => string = randomUUID): string {
  return `stream_${rand().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting a
 * multi-byte character. WeCom caps stream frames by BYTE length, not codepoints.
 */
export function truncateStreamContent(content: string, maxBytes = WECOM_MAX_STREAM_CONTENT_BYTES): string {
  if (Buffer.byteLength(content, 'utf8') <= maxBytes) return content;
  const buf = Buffer.from(content, 'utf8');
  let end = maxBytes;
  // Walk back off a partial multi-byte sequence: continuation bytes are 0b10xxxxxx.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  // Also step back one from the leading byte of a straddled codepoint.
  if (end > 0 && (buf[end - 1]! & 0xc0) === 0xc0) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/** Classify a stream-ack errcode for the reply loop. */
export type StreamAckAction = 'ok' | 'benign' | 'expired';

/**
 * Decide how a `aibot_respond_msg` stream ack should be handled:
 *  - `ok`      → success, keep streaming.
 *  - `benign`  → version conflict (6000): a newer frame already replaced this
 *                bubble; treat as delivered, do NOT raise or resend.
 *  - `expired` → the stream/req window is gone (846608/846604/846609): the
 *                caller must fall back to a proactive `aibot_send_msg`.
 */
export function classifyStreamAck(errcode: unknown): StreamAckAction {
  if (errcode === undefined || errcode === null || errcode === 0 || errcode === '0') return 'ok';
  const code = typeof errcode === 'string' ? Number(errcode) : errcode;
  if (code === WECOM_STREAM_VERSION_CONFLICT) return 'benign';
  if (
    code === WECOM_STREAM_EXPIRED ||
    code === WECOM_STREAM_REQUEST_EXPIRED ||
    code === WECOM_STREAM_NOT_SUBSCRIBED
  ) {
    return 'expired';
  }
  return 'expired';
}
