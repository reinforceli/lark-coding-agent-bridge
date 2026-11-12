import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopProcessTree } from '../../../src/platform/process-tree';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => { Object.defineProperty(process, 'platform', platform); vi.restoreAllMocks(); });

/** Fake POSIX leader with an already recorded exit; descendants may still exist. */
function exitedLeader(): ChildProcess {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  return { pid: 424242, exitCode: 0, signalCode: null } as ChildProcess;
}

describe('POSIX process group shutdown', () => {
  it('escalates the whole group even when its leader has already exited', async () => {
    const child = exitedLeader();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    await stopProcessTree(child, 0);
    expect(kill.mock.calls).toEqual([[-424242, 'SIGTERM'], [-424242, 0], [-424242, 'SIGKILL']]);
  });

  it('accepts ESRCH as an already absent group', async () => {
    const child = exitedLeader();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    await expect(stopProcessTree(child, 1)).resolves.toBeUndefined();
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('reports EPERM instead of claiming the group was stopped', async () => {
    const child = exitedLeader();
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    await expect(stopProcessTree(child, 0)).rejects.toMatchObject({ code: 'EPERM' });
  });

  it('does not send a signal with an absent pid', async () => {
    const child = exitedLeader();
    Object.defineProperty(child, 'pid', { value: undefined });
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    await stopProcessTree(child, 0);
    expect(kill).not.toHaveBeenCalled();
  });
});
