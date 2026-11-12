import { createCipheriv, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decryptMedia, downloadMedia, extractInboundMedia, loadMedia } from '../../../src/wecom/media.js';
import type { WecomInboundBody } from '../../../src/wecom/protocol.js';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { request as httpRequest, type RequestOptions, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';

vi.mock('node:http', () => ({ request: vi.fn() }));
vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

/** PKCS#7-pad + AES-256-CBC encrypt (IV = first 16 key bytes) to mirror WeCom. */
function encryptForWeCom(plain: Buffer, key: Buffer): Buffer {
  const iv = key.subarray(0, 16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

/** Build a response stream from the status, size header and byte chunks in init. */
function fakeResponse(init: {
  status?: number;
  ok?: boolean;
  contentLength?: number;
  chunks?: Buffer[];
}): IncomingMessage {
  const chunks = init.chunks ?? [];
  return Object.assign(Readable.from(chunks), {
    statusCode: init.status ?? 200,
    headers: { 'content-length': String(init.contentLength ?? 0) },
  }) as IncomingMessage;
}

/**
 * Install request stubs that record options and never touch the network.
 * `respond` supplies the fake reply; the default throws so an unexpected
 * request is loud rather than silently succeeding.
 */
function stubFetch(respond: () => IncomingMessage = () => {
  throw new Error('network is disabled in tests');
}): { urls: string[]; inits: RequestOptions[] } {
  const urls: string[] = [];
  const inits: RequestOptions[] = [];
  const request = (init: RequestOptions, callback: (res: IncomingMessage) => void) => {
    urls.push(String(init.hostname));
    inits.push(init);
    const req = Object.assign(new EventEmitter(), { end: () => {
      queueMicrotask(() => {
        try { callback(respond()); } catch (err) { req.emit('error', err); }
      });
    } });
    return req;
  };
  vi.mocked(httpRequest).mockImplementation(request as typeof httpRequest);
  vi.mocked(httpsRequest).mockImplementation(request as typeof httpsRequest);
  return { urls, inits };
}

afterEach(() => vi.resetAllMocks());

describe('wecom media', () => {
  it.each(['file', 'image'] as const)('extracts a quoted %s with its download credentials intact', (type) => {
    const ref = { url: 'https://example.com/attachment', aeskey: 'test-key', filename: '月度销量.xlsx' };
    expect(extractInboundMedia({ quote: { msgtype: type, [type]: ref } })).toEqual([{ type, ref }]);
  });

  it('decryptMedia round-trips an AES-256-CBC blob keyed by base64 aeskey', () => {
    const key = randomBytes(32);
    const aeskey = key.toString('base64');
    const plain = Buffer.from('企业微信附件内容 📎', 'utf8');
    const ct = encryptForWeCom(plain, key);
    expect(decryptMedia(ct, aeskey).toString('utf8')).toBe(plain.toString('utf8'));
  });

  it('loadMedia decodes an inline base64 ref (no network)', async () => {
    const bytes = await loadMedia({ base64: Buffer.from('hello', 'utf8').toString('base64') }, 'file');
    expect(bytes.toString('utf8')).toBe('hello');
  });

  it('loadMedia rejects a ref with neither base64 nor url', async () => {
    await expect(loadMedia({}, 'file')).rejects.toThrow(/neither base64 nor url/);
  });

  it('downloadMedia refuses private/loopback hosts (SSRF guard)', async () => {
    await expect(downloadMedia('http://127.0.0.1/x.png', 1024)).rejects.toThrow(/private address/);
  });

  it('downloadMedia refuses cloud-metadata endpoints (SSRF guard)', async () => {
    for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://100.100.100.200/latest/meta-data/']) {
      await expect(downloadMedia(url, 1024)).rejects.toThrow(/private address/);
    }
  });

  it('downloadMedia blocks every private IPv4 range and never issues a request', async () => {
    const fetchSpy = stubFetch();
    const blocked = [
      'http://127.0.0.1/x', // loopback
      'http://10.1.2.3/x', // RFC1918 /8
      'http://192.168.4.5/x', // RFC1918 /16
      'http://172.16.0.1/x', // RFC1918 /12 lower bound
      'http://172.31.255.255/x', // RFC1918 /12 upper bound
      'http://169.254.169.254/x', // link-local (cloud metadata)
      'http://100.64.0.1/x', // CGNAT /10 lower bound
      'http://100.127.255.255/x', // CGNAT /10 upper bound
      'http://0.0.0.0/x', // unspecified
    ];
    for (const url of blocked) {
      await expect(downloadMedia(url, 1024)).rejects.toThrow(/private address/);
    }
    expect(fetchSpy.urls).toEqual([]);
  });

  it('downloadMedia does not over-block the public ranges adjacent to private ones', async () => {
    // Each of these sits one step outside a blocked range; a sloppy range regex
    // (e.g. `172\.(1[6-9]|2\d|3\d)` or `100\.\d+`) would reject them and break
    // legitimate media downloads.
    const fetchSpy = stubFetch();
    const allowed = [
      'http://172.15.255.255/x',
      'http://172.32.0.1/x',
      'http://100.63.255.255/x',
      'http://100.128.0.1/x',
      'http://169.253.0.1/x',
      'http://11.0.0.1/x',
      'http://192.169.0.1/x',
    ];
    for (const url of allowed) {
      // The guard passed and the request was attempted (the stub then errors).
      await expect(downloadMedia(url, 1024)).rejects.toThrow(/network is disabled in tests/);
    }
    expect(fetchSpy.urls).toHaveLength(allowed.length);
  });

  it('downloadMedia refuses IPv6 loopback/link-local/ULA literals without any request', async () => {
    // Asserted as "no request leaves the process" rather than by error text:
    // whether a bracketed literal is caught by the IP guard or by the resolver
    // differs per platform, but neither path may reach fetch().
    const fetchSpy = stubFetch();
    for (const url of ['http://[::1]/x', 'http://[fe90::1]/x', 'http://[fd12:3456::1]/x', 'http://[fc00::1]/x', 'http://[::ffff:127.0.0.1]/x', 'http://[2002:7f00:1::]/x']) {
      await expect(downloadMedia(url, 1024)).rejects.toThrow();
    }
    expect(fetchSpy.urls).toEqual([]);
  });

  it('downloadMedia rejects non-http(s) schemes', async () => {
    const fetchSpy = stubFetch();
    for (const url of ['file:///etc/passwd', 'ftp://10.0.0.1/x', 'data:text/plain,hi', 'gopher://x/y']) {
      await expect(downloadMedia(url, 1024)).rejects.toThrow(/http\(s\)/);
    }
    expect(fetchSpy.urls).toEqual([]);
  });

  it('downloadMedia rejects an unparseable url instead of fetching it', async () => {
    const fetchSpy = stubFetch();
    await expect(downloadMedia('not a url', 1024)).rejects.toThrow(/invalid media url/);
    expect(fetchSpy.urls).toEqual([]);
  });

  it('downloadMedia refuses redirects without issuing a second request', async () => {
    const fetchSpy = stubFetch(() => fakeResponse({ status: 302, ok: false }));
    await expect(downloadMedia('http://8.8.8.8/x', 1024)).rejects.toThrow(/redirects are not followed/);
    expect(fetchSpy.urls).toHaveLength(1);
  });

  it('pins the connection to the first validated IP while retaining Host and TLS identity', async () => {
    const spy = stubFetch(() => fakeResponse({ chunks: [Buffer.from('ok')] }));
    vi.mocked(lookup).mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }] as never)
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
    expect((await downloadMedia('https://media.example:8443/a?b=c', 1024)).toString()).toBe('ok');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(spy.inits[0]).toMatchObject({ hostname: '8.8.8.8', port: '8443', servername: 'media.example', headers: { Host: 'media.example:8443' }, path: '/a?b=c', agent: false });
  });

  it('rejects a mixed public/private DNS answer before opening a connection', async () => {
    const spy = stubFetch();
    vi.mocked(lookup).mockResolvedValue([{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }] as never);
    await expect(downloadMedia('https://media.example/a', 1024)).rejects.toThrow(/private address/);
    expect(spy.urls).toHaveLength(0);
  });

  it('downloadMedia aborts once the streamed body crosses maxBytes', async () => {
    stubFetch(() =>
      fakeResponse({ chunks: [Buffer.alloc(400), Buffer.alloc(400), Buffer.alloc(400)] }),
    );
    await expect(downloadMedia('http://8.8.8.8/x', 1000)).rejects.toThrow(/exceeded 1000 bytes/);
  });

  it('loadMedia re-checks the size ceiling after decryption', async () => {
    // A payload that looks small encoded but is oversized once decrypted must not
    // slip past the per-type cap.
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1, 0x41);
    await expect(loadMedia({ base64: oversized.toString('base64') }, 'voice')).rejects.toThrow(
      /too large after decrypt/,
    );
  });

  it('decryptMedia accepts a WeCom aeskey that is URL-encoded and missing base64 padding', () => {
    // A key whose base64 form starts with `+` (leading 0xf8: 111110xxxx → index
    // 62), sent the way WeCom sends it: form-encoded (`+` → `%2B`) and with the
    // trailing `=` padding stripped.
    const key = Buffer.concat([Buffer.from([0xf8]), Buffer.alloc(31, 0)]);
    const b64 = key.toString('base64');
    expect(b64.startsWith('+')).toBe(true);
    expect(b64.endsWith('=')).toBe(true);
    const aeskey = b64.replace(/\+/g, '%2B').replace(/=+$/, '');
    const plain = Buffer.from('图片字节流', 'utf8');
    const ct = encryptForWeCom(plain, key);
    expect(decryptMedia(ct, aeskey).toString('utf8')).toBe(plain.toString('utf8'));
  });

  it('extractInboundMedia collects image/file/appmsg/mixed refs', () => {
    const body = {
      image: { url: 'http://public/img' },
      file: { url: 'http://public/f', filename: 'a.txt' },
      appmsg: { attachment: [{ file: { url: 'http://public/doc' } }] },
      mixed: { msg_item: [{ image: { url: 'http://public/m1' } }, { file: { url: 'http://public/m2' } }] },
    } as unknown as WecomInboundBody;
    const refs = extractInboundMedia(body);
    const types = refs.map((r) => r.type);
    expect(types).toEqual(['image', 'file', 'file', 'image', 'file']);
  });
});
