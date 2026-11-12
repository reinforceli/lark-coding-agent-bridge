import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWecomQrSession, waitForWecomQrCredentials } from '../../../src/wecom/registration';

const session = { scode: 'session-code', authUrl: 'https://work.weixin.qq.com/scan', pageUrl: 'https://work.weixin.qq.com/ai/qc/gen' };
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** Build a JSON response for data returned by the official QR endpoint. */
function reply(data: unknown): Response { return new Response(JSON.stringify({ data }), { status: 200 }); }

describe('WeCom QR registration', () => {
  it('requests an OS-specific QR session and builds a browser fallback URL', async () => {
    const fetch = vi.fn().mockResolvedValue(reply({ scode: 'code+value', auth_url: session.authUrl }));
    vi.stubGlobal('fetch', fetch);
    const result = await createWecomQrSession();
    const requestUrl = fetch.mock.calls[0]![0] as URL;
    expect(requestUrl.origin).toBe('https://work.weixin.qq.com');
    expect(requestUrl.searchParams.get('plat')).toBe(process.platform === 'win32' ? '2' : process.platform === 'darwin' ? '1' : '3');
    expect(new URL(result.pageUrl).searchParams.get('scode')).toBe('code+value');
    expect(result.authUrl).toBe(session.authUrl);
  });

  it.each([{}, { scode: 'code', auth_url: 'http://work.weixin.qq.com/scan' }, { scode: 'code', auth_url: 'https://other.example/scan' }])('rejects malformed or unexpected QR responses', async (data) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(data)));
    await expect(createWecomQrSession()).rejects.toThrow();
  });

  it('waits for approval and returns credentials without logging them', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(reply({ status: 'waiting' }))
      .mockResolvedValueOnce(reply({ status: 'success', bot_info: { botid: 'bot', secret: 'private-secret' } }));
    vi.stubGlobal('fetch', fetch);
    const pending = waitForWecomQrCredentials(session);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toEqual({ botId: 'bot', secret: 'private-secret' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects incomplete approved credentials', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ status: 'success', bot_info: { secret: 'private-secret' } })));
    await expect(waitForWecomQrCredentials(session)).rejects.toThrow('未返回完整机器人凭证');
  });

  it('ends polling after timeout', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ status: 'waiting' })));
    await expect(waitForWecomQrCredentials(session, undefined, 20)).rejects.toThrow('扫码等待超时');
  });

  it('cancels without starting another network request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    controller.abort();
    await expect(waitForWecomQrCredentials(session, controller.signal)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports server rejection without including response credentials', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('private-secret', { status: 503 })));
    await expect(createWecomQrSession()).rejects.toThrow('HTTP 503');
  });
});
