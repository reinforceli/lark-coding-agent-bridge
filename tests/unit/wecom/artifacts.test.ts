import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOutputDir, deliverArtifacts } from '../../../src/wecom/artifacts';
import type { WecomSender } from '../../../src/wecom/outbound';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

/** Create a real workspace and fake sender; ack controls the delivery result. */
async function setup(ack = 0) {
  const root = await mkdtemp(join(tmpdir(), 'wecom-artifacts-'));
  roots.push(root);
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const outputDir = await createOutputDir(cwd);
  const uploadMedia = vi.fn(async () => ({ mediaId: 'uploaded' }));
  const sendMedia = vi.fn(async () => ({ errcode: ack }));
  return { root, cwd, outputDir, uploadMedia, sendMedia, sender: { uploadMedia, sendMedia } as unknown as WecomSender };
}

describe('WeCom artifact delivery', () => {
  it('resolves a relative output link and sends the scanned file only once without a false failure', async () => {
    const h = await setup();
    await writeFile(join(h.outputDir, '测试数据-销量汇总.xlsx'), 'workbook');
    const result = await deliverArtifacts({ ...h, target: 'u',
      finalText: '[交付文件](测试数据-销量汇总.xlsx)', stopped: () => false });
    expect(result).toEqual({ sent: ['测试数据-销量汇总.xlsx'], failed: [] });
    expect(h.uploadMedia).toHaveBeenCalledTimes(1);
  });

  it('still reports genuinely missing relative links', async () => {
    const h = await setup();
    const result = await deliverArtifacts({ ...h, target: 'u', finalText: '[文件](missing.xlsx)', stopped: () => false });
    expect(result.sent).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(h.uploadMedia).not.toHaveBeenCalled();
  });

  it('preserves workspace-relative links when a different output file has the same name', async () => {
    const h = await setup();
    await writeFile(join(h.cwd, 'report.csv'), 'workspace');
    await writeFile(join(h.outputDir, 'report.csv'), 'output');
    const result = await deliverArtifacts({ ...h, target: 'u', finalText: '[文件](report.csv)', stopped: () => false });
    expect(result.failed).toEqual([]);
    expect(h.uploadMedia).toHaveBeenCalledWith('file', 'report.csv', Buffer.from('workspace'));
    expect(h.uploadMedia).toHaveBeenCalledWith('file', 'report.csv', Buffer.from('output'));
  });

  it('sends PNGs as images and reports as files, deduplicating final-text links', async () => {
    const h = await setup();
    const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
    const image = join(h.outputDir, 'chart.png');
    await writeFile(image, png);
    await writeFile(join(h.outputDir, 'report.csv'), 'a,b\n1,2');
    const result = await deliverArtifacts({ ...h, target: 'user', finalText: `[图](<${image}>)`, stopped: () => false });
    expect(result.sent.sort()).toEqual(['chart.png', 'report.csv']);
    expect(result.failed).toEqual([]);
    expect(h.uploadMedia).toHaveBeenCalledWith('image', 'chart.png', png);
    expect(h.sendMedia).toHaveBeenCalledTimes(2);
  });

  it('does not scan unrelated files and blocks linked paths outside cwd or containing credentials', async () => {
    const h = await setup();
    await writeFile(join(h.root, 'outside.txt'), 'private');
    await writeFile(join(h.cwd, '.env'), 'TOKEN=secret');
    await writeFile(join(h.cwd, 'unrelated.txt'), 'not requested');
    const result = await deliverArtifacts({ ...h, target: 'group', finalText: '[a](../outside.txt) [b](.env)', stopped: () => false });
    expect(result.sent).toEqual([]);
    expect(result.failed).toHaveLength(2);
    expect(h.uploadMedia).not.toHaveBeenCalled();
  });

  it('rejects symlink escapes even when the link looks like a workspace file', async () => {
    const h = await setup();
    const outside = join(h.root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'secret.txt'), 'secret');
    await symlink(outside, join(h.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await deliverArtifacts({ ...h, target: 'u', finalText: '[a](linked/secret.txt)', stopped: () => false });
    expect(result.failed).toHaveLength(1);
    expect(h.uploadMedia).not.toHaveBeenCalled();
  });

  it('keeps failed sends out of the success list', async () => {
    const h = await setup(93006);
    await writeFile(join(h.outputDir, 'report.txt'), 'report');
    const result = await deliverArtifacts({ ...h, target: 'u', finalText: '', stopped: () => false });
    expect(result.sent).toEqual([]);
    expect(result.failed[0]).toContain('93006');
  });

  it('does not send an uploaded file when the run was stopped during upload', async () => {
    const h = await setup();
    let stopped = false;
    h.uploadMedia.mockImplementation(async () => { stopped = true; return { mediaId: 'uploaded' }; });
    await writeFile(join(h.outputDir, 'report.txt'), 'report');
    const result = await deliverArtifacts({ ...h, target: 'u', finalText: '', stopped: () => stopped });
    expect(result.sent).toEqual([]);
    expect(h.sendMedia).not.toHaveBeenCalled();
  });

  it('refuses oversized files and continues delivering the other files', async () => {
    const h = await setup();
    await writeFile(join(h.outputDir, 'huge.bin'), Buffer.alloc(20 * 1024 * 1024 + 1));
    await writeFile(join(h.outputDir, 'small.txt'), 'ok');
    const result = await deliverArtifacts({ ...h, target: 'u', finalText: '', stopped: () => false });
    expect(result.sent).toEqual(['small.txt']);
    expect(result.failed[0]).toContain('20 MiB');
  });
});
