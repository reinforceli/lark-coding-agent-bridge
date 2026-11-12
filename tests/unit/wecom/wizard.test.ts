import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWecomRegistrationWizard, validateWecomCredentials, type ValidationTransportFactory } from '../../../src/wecom/wizard.js';
import type { WecomTransport } from '../../../src/wecom/transport.js';
import * as prompts from '@clack/prompts';
import * as registration from '../../../src/wecom/registration';

vi.mock('@clack/prompts', () => ({ intro: vi.fn(), select: vi.fn(), text: vi.fn(), password: vi.fn(), cancel: vi.fn(),
  isCancel: (value: unknown) => typeof value === 'symbol', log: { info: vi.fn(), success: vi.fn() } }));
vi.mock('../../../src/wecom/registration', () => ({ createWecomQrSession: vi.fn(), waitForWecomQrCredentials: vi.fn() }));
vi.mock('qrcode-terminal', () => ({ default: { generate: vi.fn() } }));

const inputTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const outputTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
afterEach(() => {
  for (const [stream, descriptor] of [[process.stdin, inputTTY], [process.stdout, outputTTY]] as const) {
    if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
    else Reflect.deleteProperty(stream, 'isTTY');
  }
  vi.clearAllMocks();
});

/** Simulate an interactive terminal without requiring real user input. */
function interactive(): void {
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
}

describe('WeCom registration choices', () => {
  it('uses scanned credentials without asking for bot id or secret', async () => {
    interactive();
    vi.mocked(prompts.select).mockResolvedValue('qr');
    vi.mocked(registration.createWecomQrSession).mockResolvedValue({ scode: 's', authUrl: 'https://work.weixin.qq.com/scan', pageUrl: 'https://work.weixin.qq.com/page' });
    vi.mocked(registration.waitForWecomQrCredentials).mockResolvedValue({ botId: 'qr-bot', secret: 'qr-secret' });
    const listeners = process.listenerCount('SIGINT');
    expect(await runWecomRegistrationWizard({ ownerUserId: 'owner', factory: factory('ready') })).toMatchObject({ botId: 'qr-bot', secret: 'qr-secret' });
    expect(prompts.text).not.toHaveBeenCalled();
    expect(prompts.password).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGINT')).toBe(listeners);
  });

  it('retains manual credential entry', async () => {
    interactive();
    vi.mocked(prompts.select).mockResolvedValue('manual');
    vi.mocked(prompts.text).mockResolvedValue('manual-bot');
    vi.mocked(prompts.password).mockResolvedValue('manual-secret');
    expect(await runWecomRegistrationWizard({ ownerUserId: 'owner', factory: factory('ready') })).toMatchObject({ botId: 'manual-bot', secret: 'manual-secret' });
    expect(registration.createWecomQrSession).not.toHaveBeenCalled();
  });

  it('does not start QR creation when cancelled', async () => {
    interactive();
    vi.mocked(prompts.select).mockResolvedValue(Symbol('cancel'));
    await expect(runWecomRegistrationWizard()).rejects.toThrow('已取消');
    expect(registration.createWecomQrSession).not.toHaveBeenCalled();
  });

  it('keeps supplied credentials noninteractive', async () => {
    expect(await runWecomRegistrationWizard({ botId: 'existing', secret: 'secret', ownerUserId: 'owner', factory: factory('ready') })).toMatchObject({ botId: 'existing' });
    expect(prompts.select).not.toHaveBeenCalled();
  });
});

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
