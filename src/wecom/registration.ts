import { setTimeout as delay } from 'node:timers/promises';

// Protocol: WecomTeam/wecom-cli, crates/wecom-cli/src/auth/qrcode.rs.
const BASE = 'https://work.weixin.qq.com/ai/qc/';
const SOURCE = 'wecom_cli_external';

/** Ephemeral QR session; scode must not be persisted or logged. */
export interface WecomQrSession {
  scode: string;
  authUrl: string;
  pageUrl: string;
}

/** Request JSON from the official endpoint; signal bounds requests and supports user cancellation. */
async function request(url: URL, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw new Error(`企业微信扫码接口请求失败（HTTP ${response.status}）`);
  const body = await response.json() as { data?: Record<string, unknown> };
  if (!body?.data || typeof body.data !== 'object') throw new Error('企业微信扫码接口返回格式异常');
  return body.data;
}

/** Create a QR session for the current OS; signal cancels the network request. */
export async function createWecomQrSession(signal?: AbortSignal): Promise<WecomQrSession> {
  const url = new URL('generate', BASE);
  url.searchParams.set('source', SOURCE);
  url.searchParams.set('plat', String(process.platform === 'win32' ? 2 : process.platform === 'darwin' ? 1 : process.platform === 'linux' ? 3 : 0));
  const data = await request(url, signal);
  if (typeof data.scode !== 'string' || !data.scode || typeof data.auth_url !== 'string' || !data.auth_url) {
    throw new Error('企业微信未返回有效二维码，请重试或选择手动接入');
  }
  const auth = new URL(data.auth_url);
  if (auth.protocol !== 'https:' || auth.hostname !== 'work.weixin.qq.com' || auth.username || auth.password) {
    throw new Error('企业微信返回了非预期的扫码地址');
  }
  const page = new URL('gen', BASE);
  page.searchParams.set('source', SOURCE);
  page.searchParams.set('scode', data.scode);
  return { scode: data.scode, authUrl: auth.href, pageUrl: page.href };
}

/** Wait up to five minutes for session approval; signal cancels polling, timeoutMs is injectable for tests. */
export async function waitForWecomQrCredentials(
  session: WecomQrSession,
  signal?: AbortSignal,
  timeoutMs = 300_000,
): Promise<{ botId: string; secret: string }> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const url = new URL('query_result', BASE);
  url.searchParams.set('scode', session.scode);
  try {
    while (true) {
      combined.throwIfAborted();
      const data = await request(url, combined);
      if (data.status === 'success') {
        const bot = data.bot_info as { botid?: unknown; secret?: unknown } | undefined;
        if (typeof bot?.botid !== 'string' || !bot.botid.trim() || typeof bot.secret !== 'string' || !bot.secret.trim()) {
          throw new Error('扫码成功但未返回完整机器人凭证，请重新接入');
        }
        return { botId: bot.botid.trim(), secret: bot.secret.trim() };
      }
      if (data.status === 'expired' || data.status === 'cancelled' || data.status === 'denied') {
        throw new Error('二维码已失效或授权已取消，请重新扫码或选择手动接入');
      }
      await delay(3_000, undefined, { signal: combined });
    }
  } catch (err) {
    if (deadline.aborted && !signal?.aborted) throw new Error('扫码等待超时，请重新运行创建命令获取二维码');
    throw err;
  }
}
