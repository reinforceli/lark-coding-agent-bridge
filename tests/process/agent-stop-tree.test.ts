import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../../src/agent/claude/adapter';
import { CodexAdapter } from '../../src/agent/codex/adapter';

/** True if pid is still executing; an unreaped POSIX zombie no longer executes or holds pipes. */
function executing(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform === 'win32') return true;
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return Boolean(state) && !state.startsWith('Z');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH' || (err as { status?: number }).status === 1) return false;
    throw err;
  }
}

describe.each(['claude', 'codex'] as const)('%s real process tree shutdown', (kind) => {
  for (const leaderExits of [false, true]) {
    it.skipIf(leaderExits && process.platform === 'win32')(`stops a stubborn descendant, leaderExited=${leaderExits}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'agent-tree-'));
      const binary = join(dir, 'agent.mjs');
      const record = join(dir, 'child.json');
      const descendant = `process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);`;
      await writeFile(binary, `#!/usr/bin/env node
  import { spawn } from 'node:child_process';
  import { writeFileSync } from 'node:fs';
  process.stdin.resume();
  const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true });
  child.once('message', () => {
    writeFileSync(${JSON.stringify(record)}, JSON.stringify({ pid: child.pid }));
    ${leaderExits ? 'process.exit(0);' : 'setInterval(() => {}, 1000);'}
  });
  `);
      await chmod(binary, 0o755);
      const adapter = kind === 'claude' ? new ClaudeAdapter({ binary }) : new CodexAdapter({ binary, profileStateDir: dir });
      const run = adapter.run({ runId: 'tree', prompt: 'test', cwd: dir, stopGraceMs: 100 });
      let descendantPid: number | undefined;
      try {
        await vi.waitFor(async () => { descendantPid = JSON.parse(await readFile(record, 'utf8')).pid; expect(descendantPid).toBeGreaterThan(0); }, { timeout: 5_000 });
        if (leaderExits) expect(await run.waitForExit(2_000)).toBe(true);
        expect(executing(descendantPid!)).toBe(true);
        await Promise.all([run.stop(), run.stop()]); // Concurrent callers share one shutdown.
        await vi.waitFor(() => expect(executing(descendantPid!)).toBe(false), { timeout: 3_000 });
        let drained = false;
        const consume = (async () => { for await (const _event of run.events) { /* drain */ } drained = true; })();
        await vi.waitFor(() => expect(drained).toBe(true), { timeout: 2_000 });
        await consume;
      } finally {
        await run.stop();
        if (descendantPid && executing(descendantPid)) process.kill(descendantPid, 'SIGKILL');
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }, 15_000);
  }
});
