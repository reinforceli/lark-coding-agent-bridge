import { describe, expect, it } from 'vitest';
import { classifyStreamAck, newStreamId, truncateStreamContent } from '../../../src/wecom/streaming.js';
import { WECOM_MAX_STREAM_CONTENT_BYTES } from '../../../src/wecom/protocol.js';

/** True when a string decodes cleanly (no U+FFFD from a split codepoint). */
function isValidUtf8Text(s: string): boolean {
  return !s.includes('\uFFFD');
}

describe('wecom streaming', () => {
  it('newStreamId yields a stream_<12 hex> id', () => {
    const id = newStreamId(() => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(id).toBe('stream_aaaaaaaabbbb');
  });

  it('truncateStreamContent leaves short content untouched', () => {
    expect(truncateStreamContent('你好', 100)).toBe('你好');
  });

  it('truncateStreamContent cuts on byte budget without splitting a codepoint', () => {
    // Each CJK char is 3 bytes in UTF-8.
    const out = truncateStreamContent('你好世界', 7);
    // 7 bytes can't fit a 4th char (would be byte 10) → 2 chars = 6 bytes.
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(7);
    expect(out).toBe('你好');
  });

  it('truncateStreamContent cuts at every byte budget without splitting a codepoint', () => {
    // 1-byte ASCII, 3-byte CJK and 4-byte emoji interleaved: every possible
    // budget must yield a valid, whole-codepoint prefix of the original.
    const original = 'a你😀b长🎉c😀';
    const total = Buffer.byteLength(original, 'utf8');
    for (let budget = 0; budget <= total + 1; budget += 1) {
      const out = truncateStreamContent(original, budget);
      expect(Buffer.byteLength(out, 'utf8'), `budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(isValidUtf8Text(out), `budget ${budget}`).toBe(true);
      expect(original.startsWith(out), `budget ${budget}`).toBe(true);
    }
  });

  it('truncateStreamContent leaves content exactly at the byte cap untouched', () => {
    expect(truncateStreamContent('你好', 6)).toBe('你好');
    expect(truncateStreamContent('😀', 4)).toBe('😀');
  });

  it('truncateStreamContent yields nothing when the first codepoint cannot fit', () => {
    expect(truncateStreamContent('😀abc', 2)).toBe('');
    expect(truncateStreamContent('你好', 0)).toBe('');
  });

  it('truncateStreamContent applies WeCom 20480-byte default cap', () => {
    const out = truncateStreamContent('你'.repeat(7_000)); // 21000 bytes in
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(WECOM_MAX_STREAM_CONTENT_BYTES);
    expect(Buffer.byteLength(out, 'utf8')).toBeGreaterThan(WECOM_MAX_STREAM_CONTENT_BYTES - 4);
    expect(isValidUtf8Text(out)).toBe(true);
  });

  it('newStreamId builds unique stream_<12 hex> ids from the default randomness', () => {
    const a = newStreamId();
    const b = newStreamId();
    expect(a).toMatch(/^stream_[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
  });

  it('classifyStreamAck treats string-encoded errcodes like their numeric forms', () => {
    // WeCom sometimes returns errcode as a string. A '6000' that is not coerced
    // would be read as `expired` and trigger a proactive send next to the
    // already-delivered bubble — i.e. a duplicate answer in the chat.
    expect(classifyStreamAck('6000')).toBe('benign');
    expect(classifyStreamAck('846608')).toBe('expired');
    expect(classifyStreamAck('846604')).toBe('expired');
    expect(classifyStreamAck('846609')).toBe('expired');
  });

  it('classifyStreamAck fails closed for malformed errcodes', () => {
    for (const value of ['boom', NaN, -1, { errcode: 0 }, true]) {
      expect(classifyStreamAck(value)).toBe('expired');
    }
  });

  it('classifyStreamAck maps errcodes to actions', () => {
    expect(classifyStreamAck(0)).toBe('ok');
    expect(classifyStreamAck(undefined)).toBe('ok');
    expect(classifyStreamAck('0')).toBe('ok');
    expect(classifyStreamAck(6000)).toBe('benign');
    expect(classifyStreamAck(846608)).toBe('expired');
    expect(classifyStreamAck(846604)).toBe('expired');
    expect(classifyStreamAck(846609)).toBe('expired');
    expect(classifyStreamAck(999999)).toBe('expired');
  });
});
