import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { WecomSender } from './outbound';
import { isWeComAckOk, WECOM_MEDIA_MAX_BYTES } from './protocol';

/** True only when child is a descendant of root on the current platform. */
function inside(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel);
}

/** Create a unique delivery directory within cwd; reject an output-root symlink escape. */
export async function createOutputDir(cwd: string): Promise<string> {
  const root = await realpath(cwd);
  const parent = join(root, '.wecom-output');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const realParent = await realpath(parent);
  if (!inside(root, realParent)) throw new Error('WeCom output directory escapes workspace');
  const dir = join(realParent, randomUUID());
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

/** Delivery summary; failures are visible to the user and never reported as successful sends. */
export interface ArtifactDelivery {
  sent: string[];
  failed: string[];
}

/** Find local Markdown link destinations in finalText, excluding network URLs. */
function linkedFiles(finalText: string): string[] {
  const files: string[] = [];
  for (const match of finalText.matchAll(/!?\[[^\]]*\]\((?:<([^>]+)>|([^\n)]+))\)/g)) {
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (/^https?:|^data:|^#/i.test(raw)) continue;
    try { files.push(raw.startsWith('file:') ? fileURLToPath(raw) : decodeURIComponent(raw)); } catch { /* malformed link */ }
  }
  return files;
}

/** Identify common credential paths in a relative filename before considering automatic delivery. */
function sensitive(path: string): boolean {
  return path.split(/[\\/]/).some((part) =>
    (part.startsWith('.') && part !== '.wecom-output') ||
    /^(node_modules|credentials(?:\..*)?|secrets(?:\..*)?)$/i.test(part) || /\.(pem|key|pfx|p12)$/i.test(part));
}

/** Upload run output/linked files under cwd to target; stopped prevents sends during shutdown/reset. */
export async function deliverArtifacts(input: {
  cwd: string;
  outputDir: string;
  finalText: string;
  target: string;
  sender: WecomSender;
  stopped: () => boolean;
}): Promise<ArtifactDelivery> {
  const result: ArtifactDelivery = { sent: [], failed: [] };
  const cwd = await realpath(input.cwd);
  const candidates = linkedFiles(input.finalText);
  let visited = 0;
  /** Scan only this run's output directory, bounded by depth and entry count; never follow symlinks. */
  const scan = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4 || visited > 100) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++visited > 100) { result.failed.push('产物数量超过扫描上限'); break; }
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isFile()) candidates.push(path);
      else if (entry.isDirectory()) await scan(path, depth + 1);
    }
  };
  const output = await realpath(input.outputDir);
  if (!inside(cwd, output)) throw new Error('WeCom output directory escapes workspace');
  await scan(output, 0);
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (input.stopped()) break;
    const name = basename(candidate);
    try {
      let path: string;
      try {
        path = await realpath(resolve(cwd, candidate));
      } catch (err) {
        // Bare/relative links may refer to this run's output directory.
        // Only retry a missing relative path; never reinterpret absolute or escaping links.
        const outputPath = resolve(output, candidate);
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || isAbsolute(candidate) || !inside(output, outputPath)) throw err;
        path = await realpath(outputPath);
      }
      const key = process.platform === 'win32' ? path.toLowerCase() : path;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!inside(cwd, path) || sensitive(relative(cwd, path))) throw new Error('文件不在可回传的工作目录范围内');
      if (result.sent.length >= 10) throw new Error('每次最多自动回传 10 个文件');
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes: Buffer;
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error('不是普通文件');
        if (stat.size > WECOM_MEDIA_MAX_BYTES.file) throw new Error('文件超过 20 MiB');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of file.createReadStream({ autoClose: false })) {
          const data = chunk as Buffer;
          size += data.length;
          if (size > WECOM_MEDIA_MAX_BYTES.file) throw new Error('文件超过 20 MiB');
          chunks.push(data);
        }
        bytes = Buffer.concat(chunks);
      } finally { await file.close(); }
      const image = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
        (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff);
      const type = image && bytes.length <= WECOM_MEDIA_MAX_BYTES.image ? 'image' : 'file';
      if (input.stopped()) break;
      const uploaded = await input.sender.uploadMedia(type, name, bytes);
      if (input.stopped()) break;
      const ack = await input.sender.sendMedia(input.target, type, uploaded.mediaId);
      if (!isWeComAckOk(ack.errcode)) throw new Error(`发送失败（${ack.errcode}）`);
      result.sent.push(name);
    } catch (err) {
      result.failed.push(`${name}: ${err instanceof Error ? err.message : '回传失败'}`);
    }
  }
  return result;
}
