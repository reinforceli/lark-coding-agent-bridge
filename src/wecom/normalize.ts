import type { WecomFrame, WecomInboundBody } from './protocol';
import { CMD_EVENT_CALLBACK, WECOM_CALLBACK_COMMANDS } from './protocol';
import { extractInboundMedia, type WecomInboundMedia } from './media';

/**
 * Normalized inbound WeCom chat message, decoupled from both the raw wire
 * frame and Feishu's `NormalizedMessage`. The `reqId` is the correlation key
 * WeCom expects on a passive reply (`aibot_respond_msg.headers.req_id`);
 * `chatId` + `fromUserId` are used for proactive sends and access control.
 */
export interface WecomMessage {
  /** WeCom `msgid`; stable per delivery — the dedup key. */
  msgId: string;
  /** Correlation id from the frame headers; required to reply passively. */
  reqId: string;
  /** Group chat id. Absent for DMs. */
  chatId?: string;
  /** 'group' for group chats, 'dm' for one-to-one. */
  chatType: 'group' | 'dm';
  /** Sender's WeCom userid. */
  fromUserId: string;
  /** Message type discriminator (`text` / `voice` / `mixed` / ...). */
  msgType: string;
  /** The plain-text prompt to hand the agent (quote prefix prepended if any). */
  text: string;
  /** True when there is no usable text (and no media) after normalization. */
  isEmpty: boolean;
  /** Inbound media references (image/file/appmsg/mixed); empty for text-only. */
  mediaRefs: WecomInboundMedia[];
  /** The originating frame, kept for advanced consumers. */
  raw: WecomFrame;
}

/** Outcome of classifying one inbound frame. */
export type WecomInbound =
  | { kind: 'message'; message: WecomMessage }
  | { kind: 'event'; cmd: string; body: Record<string, unknown> }
  | { kind: 'unknown'; cmd: string };

/**
 * Join the parts of a `mixed` message (WeCom bundles text + transcribed voice
 * as a list of `msg_item`s) into a single text block.
 */
function mixedText(body: WecomInboundBody): string {
  const items = body.mixed?.msg_item ?? [];
  return items
    .map((item) => item.text?.content ?? '')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * Extract the best-effort text for a message: direct `text`, a voice
 * transcription (`voice.content`, WeCom already runs ASR), or a `mixed` bundle.
 */
function extractText(body: WecomInboundBody): string {
  const direct = body.text?.content;
  if (direct && direct.trim()) return direct.trim();
  const voice = body.voice?.content;
  if (voice && voice.trim()) return voice.trim();
  return mixedText(body);
}

/**
 * Render a quoted (reply-reference) message as a prefix line so the agent sees
 * what the user is replying to. Quoted media is extracted separately.
 */
function quotePrefix(body: WecomInboundBody): string {
  const q = body.quote;
  if (!q) return '';
  const content = q.text?.content?.trim();
  if (!content) return '';
  return `[引用] ${content}\n`;
}

/**
 * In group chats WeCom prepends the bot's `@name` to the text of the message
 * that mentioned it. Strip a single leading @-mention token so the prompt the
 * agent sees matches a DM.
 */
function stripLeadingMention(text: string): string {
  // Without a separator the name boundary is unknown. Preserve the text rather
  // than swallowing a question attached directly to the mention.
  return text.replace(/^@\S+\s+/, '').trim();
}

/**
 * Classify and normalize one application frame. Message callbacks become a
 * `WecomMessage`; event callbacks pass through as `event`; anything else is
 * `unknown` (ack frames are consumed by the transport, not here).
 */
export function classifyInbound(frame: WecomFrame): WecomInbound {
  const cmd = frame.cmd ?? '';
  if (WECOM_CALLBACK_COMMANDS.has(cmd)) {
    const body = (frame.body ?? {}) as WecomInboundBody;
    const text = extractText(body);
    const isGroup = body.chattype === 'group';
    const content = `${quotePrefix(body)}${isGroup ? stripLeadingMention(text) : text}`.trim();
    const mediaRefs = extractInboundMedia(body);
    const message: WecomMessage = {
      msgId: body.msgid ?? frame.headers?.req_id ?? '',
      reqId: frame.headers?.req_id ?? '',
      ...(body.chatid ? { chatId: body.chatid } : {}),
      chatType: isGroup ? 'group' : 'dm',
      fromUserId: body.from?.userid ?? '',
      msgType: body.msgtype ?? 'text',
      text: content,
      isEmpty: content.length === 0 && mediaRefs.length === 0,
      mediaRefs,
      raw: frame,
    };
    return { kind: 'message', message };
  }
  if (cmd === CMD_EVENT_CALLBACK) {
    return { kind: 'event', cmd, body: (frame.body ?? {}) as Record<string, unknown> };
  }
  return { kind: 'unknown', cmd };
}

/**
 * Dedup helper: a WeCom message has already been seen if its `msgId` is in the
 * provided set. Callers own the set and its eviction policy.
 */
export function isDuplicate(msgId: string, seen: ReadonlySet<string>): boolean {
  return seen.has(msgId);
}
