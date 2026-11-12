import { describe, expect, it } from 'vitest';
import { validateWecomCredentials, type ValidationTransportFactory } from '../../../src/wecom/wizard.js';
import type { WecomTransport } from '../../../src/wecom/transport.js';

/** Factory that triggers onReady/onClose/never based on the given mode. */
function factory(mode: 'ready' | 'close' | 'silent'): ValidationTransportFactory {
  return (o) =>
    ({
      start: () => {
        if (mode === 'ready') o.onReady();
        else if (mode === 'close') o.onClose({ code: 1006, reason: 'rejected' });
        // 'silent': never settles → exercises the timeout path.
      },
      stop: () => {},
    }) as unknown as WecomTransport;
}

describe('validateWecomCredentials', () => {
  it('resolves ok when the subscribe handshake succeeds', async () => {
    const r = await validateWecomCredentials('b', 's', 'wss://x', { factory: factory('ready') });
    expect(r).toEqual({ ok: true });
  });

  it('resolves not-ok with a reason when the connection closes', async () => {
    const r = await validateWecomCredentials('b', 's', 'wss://x', { factory: factory('close') });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('rejected');
  });

  it('times out when the handshake never settles', async () => {
    const r = await validateWecomCredentials('b', 's', 'wss://x', { factory: factory('silent'), timeoutMs: 30 });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('超时');
  });
});
