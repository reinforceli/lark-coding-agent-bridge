import { createDecipheriv } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { WecomInboundBody, WecomMediaRef, WecomMediaType } from './protocol';
import { WECOM_MEDIA_MAX_BYTES } from './protocol';

/** An inbound media reference tagged with its resolved type. */
export interface WecomInboundMedia {
  type: WecomMediaType;
  ref: WecomMediaRef;
}

/**
 * Strip PKCS#7 padding from a decrypted block. WeCom pads to the 16-byte AES
 * block size; the last byte(s) are the pad length.
 */
function stripPkcs7(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  const pad = buf[buf.length - 1]!;
  if (pad < 1 || pad > 16 || pad > buf.length) return buf;
  return buf.subarray(0, buf.length - pad);
}

/**
 * Decrypt a WeCom media blob with AES-256-CBC. The key is the base64-decoded
 * `aeskey` (with `=` padding compensated); the IV is the key's first 16 bytes.
 * WeCom sends the aeskey URL-encoded, so it's `decodeURIComponent`-normalized
 * first. Returns the raw (still padded) decrypted bytes.
 */
export function decryptMedia(ciphertext: Buffer, aeskey: string): Buffer {
  const normalized = decodeURIComponent(aeskey).trim();
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const key = Buffer.from(padded, 'base64');
  const iv = key.subarray(0, 16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  const out = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return stripPkcs7(out);
}

/** Non-public IPv4 networks, including metadata, multicast and reserved ranges. */
const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blockedV4.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blockedV6.addSubnet(address, prefix, 'ipv6');
}

/** Reject ip unless it is public unicast; mapped/transition IPv6 cannot bypass IPv4 checks. */
function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) return blockedV4.check(ip, 'ipv4');
  return isIP(ip) !== 6 || !globalV6.check(ip, 'ipv6') || blockedV6.check(ip, 'ipv6');
}

/**
 * Refuse URLs that could reach internal networks: only http(s), and only hosts
 * that resolve to public addresses.
 */
async function assertSafeUrl(url: string): Promise<{ url: URL; address: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('invalid media url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('media url must be http(s)');
  }
  if (parsed.username || parsed.password) throw new Error('media url must not contain credentials');
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error('media url resolves to a private address');
    return { url: parsed, address: host };
  }
  const records = await lookup(host, { all: true });
  if (records.length === 0) throw new Error('media host does not resolve');
  if (records.some((r) => isPrivateIp(r.address))) throw new Error('media host resolves to a private address');
  return { url: parsed, address: records[0]!.address };
}

/**
 * Download a media URL into a Buffer, capped at `maxBytes`. Streams the body and
 * aborts once the cap is crossed so a hostile/oversized URL can't exhaust memory.
 */
export async function downloadMedia(url: string, maxBytes: number): Promise<Buffer> {
  const safe = await assertSafeUrl(url);
  const secure = safe.url.protocol === 'https:';
  const hostname = safe.url.hostname.replace(/^\[|\]$/g, '');
  // Connect to the validated literal IP. Preserve Host and TLS SNI/certificate
  // verification for the original name; no second DNS resolution or proxy agent.
  const res = await new Promise<IncomingMessage>((resolveResponse, reject) => {
    const req = (secure ? httpsRequest : httpRequest)({
      protocol: safe.url.protocol,
      hostname: safe.address,
      port: safe.url.port || (secure ? 443 : 80),
      path: `${safe.url.pathname}${safe.url.search}`,
      headers: { Host: safe.url.host },
      ...(secure && !isIP(hostname) ? { servername: hostname } : {}),
      agent: false,
      signal: AbortSignal.timeout(30_000),
    }, resolveResponse);
    req.on('error', reject);
    req.end();
  });
  try {
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) throw new Error('media url redirects are not followed');
    if (status < 200 || status >= 300) throw new Error(`media download failed: HTTP ${status}`);
    const declared = Number(res.headers['content-length'] ?? 0);
    if (declared > maxBytes) throw new Error(`media too large: ${declared} > ${maxBytes}`);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res) {
      const bytes = Buffer.from(chunk as Uint8Array);
      total += bytes.length;
      if (total > maxBytes) throw new Error(`media exceeded ${maxBytes} bytes`);
      chunks.push(bytes);
    }
    return Buffer.concat(chunks);
  } finally {
    res.destroy();
  }
}

/**
 * Resolve one inbound media ref to decrypted bytes: inline base64 first, else
 * download the URL. If an `aeskey` is present the payload is decrypted.
 */
export async function loadMedia(ref: WecomMediaRef, type: WecomMediaType): Promise<Buffer> {
  const max = WECOM_MEDIA_MAX_BYTES[type];
  let raw: Buffer;
  if (ref.base64) {
    raw = Buffer.from(ref.base64, 'base64');
  } else if (ref.url) {
    raw = await downloadMedia(ref.url, max);
  } else {
    throw new Error('media ref has neither base64 nor url');
  }
  if (ref.aeskey) raw = decryptMedia(raw, ref.aeskey);
  if (raw.length > max) throw new Error(`media too large after decrypt: ${raw.length} > ${max}`);
  return raw;
}

/**
 * Extract every media reference from an inbound body (image/file/appmsg/mixed),
 * each tagged with its resolved type. Voice is transcription-only in WeCom Smart
 * Robot (already surfaced as text), so it isn't treated as a downloadable here.
 */
export function extractInboundMedia(body: WecomInboundBody): WecomInboundMedia[] {
  const out: WecomInboundMedia[] = [];
  if (body.image) out.push({ type: 'image', ref: body.image });
  if (body.file) out.push({ type: 'file', ref: body.file });
  if (body.quote?.image) out.push({ type: 'image', ref: body.quote.image });
  if (body.quote?.file) out.push({ type: 'file', ref: body.quote.file });
  for (const attachment of body.appmsg?.attachment ?? []) {
    if (attachment.file) out.push({ type: 'file', ref: attachment.file });
  }
  for (const item of body.mixed?.msg_item ?? []) {
    if (item.image) out.push({ type: 'image', ref: item.image });
    if (item.file) out.push({ type: 'file', ref: item.file });
  }
  return out;
}
