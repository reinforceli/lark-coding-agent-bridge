import { describe, expect, it } from 'vitest';
import { classifyInbound, isDuplicate } from '../../../src/wecom/normalize.js';
import type { WecomFrame } from '../../../src/wecom/protocol.js';

const msgFrame = (body: Record<string, unknown>, reqId = 'r1'): WecomFrame => ({
  cmd: 'aibot_msg_callback',
  headers: { req_id: reqId },
  body,
});

describe('wecom normalize', () => {
  it('preserves the question and quoted Excel reference in a group reply', () => {
    const ref = { url: 'https://example.com/monthly.xlsx', aeskey: 'test-key' };
    const inbound = classifyInbound(msgFrame({
      msgid: 'quoted-excel', chatid: 'wr1', chattype: 'group', from: { userid: 'u1' },
      msgtype: 'text', text: { content: '@bot 这文件有什么内容？' },
      quote: { msgtype: 'file', file: ref },
    }));
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.text).toBe('这文件有什么内容？');
    expect(inbound.message.mediaRefs).toEqual([{ type: 'file', ref }]);
    expect(inbound.message.isEmpty).toBe(false);
  });

  it('normalizes a DM text message', () => {
    const inbound = classifyInbound(
      msgFrame({ msgid: 'm1', from: { userid: 'u9' }, msgtype: 'text', text: { content: 'hello' } }),
    );
    expect(inbound.kind).toBe('message');
    if (inbound.kind !== 'message') return;
    expect(inbound.message).toMatchObject({
      msgId: 'm1',
      reqId: 'r1',
      chatType: 'dm',
      fromUserId: 'u9',
      text: 'hello',
      isEmpty: false,
    });
  });

  it('strips a leading @mention in group chats and sets chatType group', () => {
    const inbound = classifyInbound(
      msgFrame({
        msgid: 'm2',
        chatid: 'wr123',
        chattype: 'group',
        from: { userid: 'u1' },
        msgtype: 'text',
        text: { content: '@小助手 帮我看看这段代码' },
      }),
    );
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.chatType).toBe('group');
    expect(inbound.message.chatId).toBe('wr123');
    expect(inbound.message.text).toBe('帮我看看这段代码');
  });

  it('prepends a quote prefix', () => {
    const inbound = classifyInbound(
      msgFrame({
        msgid: 'm3',
        from: { userid: 'u1' },
        msgtype: 'text',
        text: { content: '总结一下' },
        quote: { msgtype: 'text', text: { content: '原文内容' } },
      }),
    );
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.text).toBe('[引用] 原文内容\n总结一下');
  });

  it('uses voice transcription when text is absent', () => {
    const inbound = classifyInbound(
      msgFrame({ msgid: 'm4', from: { userid: 'u1' }, msgtype: 'voice', voice: { content: '语音转文字' } }),
    );
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.text).toBe('语音转文字');
  });

  it('joins mixed items', () => {
    const inbound = classifyInbound(
      msgFrame({
        msgid: 'm5',
        from: { userid: 'u1' },
        msgtype: 'mixed',
        mixed: { msg_item: [{ msgtype: 'voice', voice: {} }, { msgtype: 'text', text: { content: '补充' } }] },
      }),
    );
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.text).toBe('补充');
  });

  it('marks empty content', () => {
    const inbound = classifyInbound(msgFrame({ msgid: 'm6', from: { userid: 'u1' }, msgtype: 'text' }));
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.isEmpty).toBe(true);
  });

  it('normalizes the legacy `aibot_callback` command as a message', () => {
    // Older Smart-Robot gateways use `aibot_callback`; if it stops being treated
    // as a message callback every inbound DM from those tenants is dropped.
    const inbound = classifyInbound({
      cmd: 'aibot_callback',
      headers: { req_id: 'legacy-1' },
      body: { msgid: 'm7', from: { userid: 'u1' }, msgtype: 'text', text: { content: '旧版消息' } },
    });
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.text).toBe('旧版消息');
    expect(inbound.message.msgId).toBe('m7');
  });

  it('falls back to the frame req_id as the dedup key when msgid is absent', () => {
    const inbound = classifyInbound(
      msgFrame({ from: { userid: 'u1' }, msgtype: 'text', text: { content: '无 msgid' } }, 'req-77'),
    );
    if (inbound.kind !== 'message') throw new Error('expected message');
    // Without this fallback every such message would share the '' key and be
    // deduped away after the first one.
    expect(inbound.message.msgId).toBe('req-77');
  });

  it('tolerates a message frame with no body and no headers', () => {
    const inbound = classifyInbound({ cmd: 'aibot_msg_callback' });
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message).toMatchObject({ msgId: '', reqId: '', fromUserId: '', chatType: 'dm', isEmpty: true });
  });

  it('preserves an undelimited group mention because its name boundary is unknown', () => {
    const inbound = classifyInbound(
      msgFrame({
        msgid: 'm8',
        chatid: 'wr1',
        chattype: 'group',
        from: { userid: 'u1' },
        msgtype: 'text',
        text: { content: '@小助手 ' },
      }),
    );
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.text).toBe('@小助手');
    expect(inbound.message.isEmpty).toBe(false);
  });

  it.each(['@lark-coding-agent-bridge这文件有什么内容？', '@bot\u200b这文件有什么内容？'])(
    'does not discard a group question without a whitespace separator: %s', (content) => {
      const inbound = classifyInbound(msgFrame({
        msgid: 'undelimited', chatid: 'wr1', chattype: 'group',
        from: { userid: 'u1' }, msgtype: 'text', text: { content },
      }));
      if (inbound.kind !== 'message') throw new Error('expected message');
      expect(inbound.message.text).toBe(content);
      expect(inbound.message.isEmpty).toBe(false);
    },
  );

  it('keeps a mention-looking filename out of the strip (only one leading token removed)', () => {
    const inbound = classifyInbound(
      msgFrame({
        msgid: 'm9',
        chatid: 'wr1',
        chattype: 'group',
        from: { userid: 'u1' },
        msgtype: 'text',
        text: { content: '@bot 看 @README.md 这个文件' },
      }),
    );
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.text).toBe('看 @README.md 这个文件');
  });

  it('treats a group chattype value of "single" as a DM', () => {
    // Anything but 'group' must fall through to DM, otherwise passive-reply
    // semantics (req_id) get mixed up with proactive-send ones.
    const inbound = classifyInbound(
      msgFrame({ msgid: 'm10', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'hi' } }),
    );
    if (inbound.kind !== 'message') throw new Error('expected message');
    expect(inbound.message.chatType).toBe('dm');
  });

  it('classifies event callbacks and unknown commands', () => {
    const ev = classifyInbound({ cmd: 'aibot_event_callback', headers: { req_id: 'x' }, body: { event: 'disconnect' } });
    expect(ev.kind).toBe('event');
    const unk = classifyInbound({ cmd: 'aibot_respond_msg_ack', body: {} });
    expect(unk.kind).toBe('unknown');
  });

  it('dedups by msgId', () => {
    expect(isDuplicate('m1', new Set(['m1']))).toBe(true);
    expect(isDuplicate('m2', new Set(['m1']))).toBe(false);
  });
});
