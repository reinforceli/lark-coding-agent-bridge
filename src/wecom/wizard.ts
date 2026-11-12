import * as p from '@clack/prompts';
import type { WecomCredentials } from '../config/profile-schema';
import { log } from '../core/logger';
import { WECOM_DEFAULT_WS_URL } from './protocol';
import { WecomTransport } from './transport';

/** Outcome of validating Smart-Robot credentials against the gateway. */
export interface WecomValidation {
  ok: boolean;
  reason?: string;
}

/** Injectable seam so tests (and offline checks) can drive the handshake. */
export type ValidationTransportFactory = (opts: {
  botId: string;
  secret: string;
  url: string;
  onReady: () => void;
  onClose: (info: { code: number; reason: string }) => void;
}) => WecomTransport;

/**
 * Validate WeCom Smart-Robot credentials by opening a short-lived connection and
 * performing the `aibot_subscribe` handshake. Resolves ok on subscribe success;
 * resolves (does not reject) on auth failure, close, or timeout so callers can
 * print a friendly message.
 */
export async function validateWecomCredentials(
  botId: string,
  secret: string,
  url: string = WECOM_DEFAULT_WS_URL,
  opts: { factory?: ValidationTransportFactory; timeoutMs?: number } = {},
): Promise<WecomValidation> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const factory: ValidationTransportFactory =
    opts.factory ??
    ((o) => new WecomTransport({ botId: o.botId, secret: o.secret, url: o.url, onReady: o.onReady, onClose: o.onClose }));

  return new Promise<WecomValidation>((resolve) => {
    let settled = false;
    const finish = (result: WecomValidation): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        transport.stop();
      } catch {
        /* already closed */
      }
      resolve(result);
    };
    const transport = factory({
      botId,
      secret,
      url,
      onReady: () => finish({ ok: true }),
      onClose: ({ reason }) => finish({ ok: false, reason: reason || 'connection closed (credentials rejected?)' }),
    });
    const timer = setTimeout(() => finish({ ok: false, reason: `握手超时（${timeoutMs}ms）` }), timeoutMs);
    transport.start();
  });
}

function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * Interactive WeCom Smart-Robot onboarding: prompt for botId/secret/owner
 * (falling back to non-interactive line prompts), validate against the gateway,
 * and return the credentials. Throws on cancel or failed validation.
 */
export async function runWecomRegistrationWizard(
  opts: { botId?: string; secret?: string; ownerUserId?: string; websocketUrl?: string; factory?: ValidationTransportFactory } = {},
): Promise<WecomCredentials> {
  let botId = opts.botId?.trim();
  let secret = opts.secret?.trim();
  let ownerUserId = opts.ownerUserId?.trim();

  if (!botId) {
    if (!isInteractive()) throw new Error('缺少 --wecom-bot-id；非交互模式无法输入');
    p.intro('企业微信 Smart Robot 接入');
    const v = await p.text({ message: '输入 Smart Robot 的 bot_id：' });
    if (p.isCancel(v)) { p.cancel('已取消。'); throw new UserCancelledError('已取消启动。'); }
    botId = String(v).trim();
  }
  if (!secret) {
    if (!isInteractive()) throw new Error('缺少 --wecom-secret；非交互模式无法输入');
    const v = await p.password({ message: '输入 Smart Robot 的 secret：' });
    if (p.isCancel(v)) { p.cancel('已取消。'); throw new UserCancelledError('已取消启动。'); }
    secret = String(v).trim();
  }
  if (!ownerUserId && isInteractive()) {
    const v = await p.text({ message: '（可选）输入管理员/拥有者的 wecom userid：', placeholder: '留空跳过' });
    if (p.isCancel(v)) { p.cancel('已取消。'); throw new UserCancelledError('已取消启动。'); }
    ownerUserId = String(v).trim();
  }

  if (!botId || !secret) throw new Error('wecom bot_id 与 secret 均为必填');

  const url = opts.websocketUrl?.trim() || WECOM_DEFAULT_WS_URL;
  if (isInteractive()) p.log.info('正在校验 Smart Robot 凭证…');
  const check = await validateWecomCredentials(botId, secret, url, opts.factory ? { factory: opts.factory } : {});
  if (!check.ok) {
    log.warn('wecom', 'credential validation failed', { reason: check.reason });
    throw new Error(`企业微信凭证校验失败：${check.reason ?? 'unknown'}`);
  }
  if (isInteractive()) p.log.success('✓ Smart Robot 凭证校验通过');

  return {
    botId,
    secret,
    ...(url !== WECOM_DEFAULT_WS_URL ? { websocketUrl: url } : {}),
    ...(ownerUserId ? { ownerUserId } : {}),
  };
}

class UserCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserCancelledError';
  }
}
