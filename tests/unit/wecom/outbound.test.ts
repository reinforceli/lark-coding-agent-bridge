import { describe, expect, it } from 'vitest';
import { chunkText } from '../../../src/wecom/outbound.js';

describe('wecom outbound chunkText', () => {
  it('returns a single chunk when under the limit', () => {
    expect(chunkText('short', 10)).toEqual([{ content: 'short' }]);
  });

  it('splits on line boundaries when possible', () => {
    const chunks = chunkText('aaa\nbbb\nccc', 4);
    // Each chunk <= 4 chars; joins preserved where they fit.
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(4);
    expect(chunks.map((c) => c.content).join('\n')).toBe('aaa\nbbb\nccc');
  });

  it('hard-splits a single overlong line', () => {
    const long = 'x'.repeat(25);
    const chunks = chunkText(long, 10);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.content).join('')).toBe(long);
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(10);
  });

  it('matches the default 4000-char ceiling', () => {
    const text = 'y'.repeat(8500);
    const chunks = chunkText(text);
    expect(chunks.every((c) => c.content.length <= 4000)).toBe(true);
    expect(chunks.map((c) => c.content).join('')).toBe(text);
  });
});
