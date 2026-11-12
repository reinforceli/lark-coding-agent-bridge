import type { WecomTransport } from './transport';
import type { WecomAckBody, WecomFrame, WecomMediaType } from './protocol';
import {
  CMD_RESPOND,
  CMD_SEND,
  CMD_UPLOAD_INIT,
  CMD_UPLOAD_CHUNK,
  CMD_UPLOAD_FINISH,
  WECOM_MAX_MESSAGE_LENGTH,
  WECOM_UPLOAD_CHUNK_BYTES,
  WECOM_UPLOAD_MAX_CHUNKS,
  WECOM_MEDIA_MAX_BYTES,
  isWeComAckOk,
  newWeComReqId,
} from './protocol';
import { createHash, randomUUID } from 'node:crypto';

/** Result of a successful media upload: the id to reference in a send/reply. */
export interface WecomUploadResult {
  mediaId: string;
}

/** A single chunk of an outbound message. */
export interface WecomTextChunk {
  content: string;
}

/**
 * Split text into <= {@link WECOM_MAX_MESSAGE_LENGTH}-char chunks, preferring
 * line boundaries so markdown blocks stay intact when possible. Pure function
 * (no transport) so it's unit-testable in isolation.
 */
export function chunkText(text: string, maxLen = WECOM_MAX_MESSAGE_LENGTH): WecomTextChunk[] {
  if (text.length <= maxLen) return [{ content: text }];
  const chunks: WecomTextChunk[] = [];
  let buf = '';
  for (const line of text.split('\n')) {
    // A single line longer than maxLen is hard-split.
    if (line.length > maxLen) {
      if (buf) {
        chunks.push({ content: buf });
        buf = '';
      }
      for (let i = 0; i < line.length; i += maxLen) {
        chunks.push({ content: line.slice(i, i + maxLen) });
      }
      continue;
    }
    const candidate = buf ? `${buf}\n${line}` : line;
    if (candidate.length > maxLen) {
      chunks.push({ content: buf });
      buf = line;
    } else {
      buf = candidate;
    }
  }
  if (buf) chunks.push({ content: buf });
  return chunks;
}

/** Build a markdown message body for the given content. */
function markdownBody(content: string): Record<string, unknown> {
  return { msgtype: 'markdown', markdown: { content } };
}

/** Build a media message body: `{ msgtype, [msgtype]: { media_id } }`. */
function mediaBody(type: WecomMediaType, mediaId: string): Record<string, unknown> {
  return { msgtype: type, [type]: { media_id: mediaId } };
}

/**
 * Outbound sender over a {@link WecomTransport}.
 *
 * Two modes, matching WeCom's Smart-Robot semantics:
 *  - passive reply (`aibot_respond_msg`) correlated to an inbound `req_id`;
 *  - proactive send (`aibot_send_msg`) addressed by userid (DM) or chatid (group).
 */
export class WecomSender {
  private readonly transport: WecomTransport;

  /** Bind a sender to a live transport. */
  constructor(transport: WecomTransport) {
    this.transport = transport;
  }

  /**
   * Reply passively to an inbound message. Each chunk is sent as its own
   * `aibot_respond_msg` frame carrying the original `req_id`. Returns the acks.
   */
  async reply(reqId: string, text: string): Promise<WecomAckBody[]> {
    const acks: WecomAckBody[] = [];
    for (const chunk of chunkText(text)) {
      const frame: WecomFrame = {
        cmd: CMD_RESPOND,
        headers: { req_id: reqId },
        body: markdownBody(chunk.content),
      };
      this.transport.sendFrame(frame);
      acks.push({});
    }
    return acks;
  }

  /**
   * Send one native-stream frame as a passive reply. Reuses the inbound
   * `reqId` (WeCom correlates the whole stream to it) and awaits the ack so the
   * caller can detect window expiry via {@link classifyStreamAck}. Intermediate
   * frames pass `finish=false`; the terminal frame `finish=true`.
   */
  replyStream(
    reqId: string,
    streamId: string,
    content: string,
    finish: boolean,
  ): Promise<WecomAckBody> {
    return this.transport.request(
      CMD_RESPOND,
      { msgtype: 'stream', stream: { id: streamId, finish, content } },
      reqId,
    );
  }

  /**
   * Proactively send to a DM userid or group chatid. Returns the final ack so the
   * caller can detect delivery failures on the last chunk.
   */
  async send(chatId: string, text: string): Promise<WecomAckBody> {
    let last: WecomAckBody = {};
    for (const chunk of chunkText(text)) {
      last = await this.transport.request(
        CMD_SEND,
        { chatid: chatId, ...markdownBody(chunk.content) },
        newWeComReqId('send', randomUUID),
      );
      if (!isWeComAckOk(last.errcode)) return last;
    }
    return last;
  }

  /**
   * Upload a buffer as media (image/voice/video/file) via the three-step
   * `init → chunk* → finish` protocol, returning the `media_id`. Chunks are
   * base64-encoded at {@link WECOM_UPLOAD_CHUNK_BYTES}; oversized files throw.
   */
  async uploadMedia(
    type: WecomMediaType,
    filename: string,
    data: Buffer,
  ): Promise<WecomUploadResult> {
    const max = WECOM_MEDIA_MAX_BYTES[type];
    if (data.length > max) {
      throw new Error(`media too large for ${type}: ${data.length} > ${max} bytes`);
    }
    const chunkSize = WECOM_UPLOAD_CHUNK_BYTES;
    const totalChunks = Math.max(1, Math.ceil(data.length / chunkSize));
    if (totalChunks > WECOM_UPLOAD_MAX_CHUNKS) {
      throw new Error(`too many chunks: ${totalChunks} > ${WECOM_UPLOAD_MAX_CHUNKS}`);
    }
    const md5 = createHash('md5').update(data).digest('hex');

    const init = await this.transport.request(
      CMD_UPLOAD_INIT,
      { type, filename, total_size: data.length, total_chunks: totalChunks, md5 },
      newWeComReqId('upinit', randomUUID),
    );
    if (!isWeComAckOk(init.errcode)) throw new Error(`upload init failed: ${init.errmsg ?? init.errcode}`);
    const uploadId = String(init.upload_id ?? '');
    if (!uploadId) throw new Error('upload init returned no upload_id');

    for (let i = 0; i < totalChunks; i++) {
      const slice = data.subarray(i * chunkSize, (i + 1) * chunkSize);
      const ack = await this.transport.request(
        CMD_UPLOAD_CHUNK,
        { upload_id: uploadId, chunk_index: i, base64_data: slice.toString('base64') },
        newWeComReqId('upchunk', randomUUID),
      );
      if (!isWeComAckOk(ack.errcode)) throw new Error(`upload chunk ${i} failed: ${ack.errmsg ?? ack.errcode}`);
    }

    const finish = await this.transport.request(
      CMD_UPLOAD_FINISH,
      { upload_id: uploadId },
      newWeComReqId('upfin', randomUUID),
    );
    if (!isWeComAckOk(finish.errcode)) throw new Error(`upload finish failed: ${finish.errmsg ?? finish.errcode}`);
    const mediaId = String(finish.media_id ?? '');
    if (!mediaId) throw new Error('upload finish returned no media_id');
    return { mediaId };
  }

  /** Proactively send uploaded media to a DM by chatid. */
  sendMedia(chatId: string, type: WecomMediaType, mediaId: string): Promise<WecomAckBody> {
    return this.transport.request(
      CMD_SEND,
      { chatid: chatId, ...mediaBody(type, mediaId) },
      newWeComReqId('sendmedia', randomUUID),
    );
  }

  /** Passively reply with uploaded media, correlated to the inbound req_id. */
  replyMedia(reqId: string, type: WecomMediaType, mediaId: string): Promise<WecomAckBody> {
    return this.transport.request(CMD_RESPOND, mediaBody(type, mediaId), reqId);
  }
}
