import { execFile, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { log } from '../core/logger';

/** Signal the owned POSIX group identified by pid; only ESRCH means it has disappeared. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

/** Stop child and its group; POSIX callers must spawn detached, without unref(). */
export async function stopProcessTree(child: ChildProcess, graceMs: number): Promise<void> {
  const pid = child.pid;
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    log.info('agent', 'stop-process-tree', { pid });
    await new Promise<void>((resolve, reject) => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 30_000 }, (err) => {
          // taskkill exit 128 can race a naturally exiting root. Other failures stay visible.
          if (err && !(err.code === 128 && (child.exitCode !== null || child.signalCode !== null))) reject(err);
          else resolve();
        });
    });
    return;
  }

  // The leader may already have exited while descendants remain in this group.
  log.info('agent', 'stop-sigterm', { pid, graceMs });
  if (!signalGroup(pid, 'SIGTERM')) return;
  const deadline = performance.now() + Math.max(0, graceMs);
  while (performance.now() < deadline) {
    if (!signalGroup(pid, 0)) return;
    await delay(Math.min(50, Math.max(1, deadline - performance.now())));
  }
  if (signalGroup(pid, 0)) {
    log.warn('agent', 'stop-sigkill', { pid, graceMs, reason: 'grace-period-expired' });
    signalGroup(pid, 'SIGKILL');
  }
}
