import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from '../../../src/agent/codex/adapter';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Codex native tool rules', () => {
  it('fails before spawning when the isolated home has no .rules file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-codex-rules-'));
    roots.push(root);
    const adapter = new CodexAdapter({ binary: 'codex', profileStateDir: root,
      inheritCodexHome: false, nativeRules: true });
    await expect(adapter.prepareRun()).rejects.toThrow('requires a .rules file');
  });

  it('accepts a profile-local .rules file and refuses inherited homes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-codex-rules-'));
    roots.push(root);
    const rulesDir = join(root, 'codex-home', 'rules');
    await mkdir(rulesDir, { recursive: true });
    await writeFile(join(rulesDir, 'default.rules'), 'prefix_rule(pattern = ["git"], decision = "forbidden")');
    const adapter = new CodexAdapter({ binary: 'codex', profileStateDir: root,
      inheritCodexHome: false, nativeRules: true });
    vi.spyOn(adapter, 'checkAvailability').mockResolvedValue({ ok: true });
    await expect(adapter.prepareRun()).resolves.toBeUndefined();
    expect(() => new CodexAdapter({ binary: 'codex', profileStateDir: root,
      nativeRules: true })).toThrow('requires an isolated Codex home');
  });
});
