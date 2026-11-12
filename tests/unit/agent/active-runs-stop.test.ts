import { describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import type { AgentRun } from '../../../src/agent/types.js';

describe('ActiveRuns shutdown failures', () => {
  it('attempts every stop and retains failed runs for retry', async () => {
    const active = new ActiveRuns();
    const failure = new Error('cannot terminate process group');
    const failed = { stop: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined) } as unknown as AgentRun;
    const successful = { stop: vi.fn().mockResolvedValue(undefined) } as unknown as AgentRun;
    active.register('failed', failed);
    active.register('successful', successful);
    await expect(active.stopAll()).rejects.toMatchObject({ errors: [failure] });
    expect(successful.stop).toHaveBeenCalledOnce();
    expect(active.scopes()).toEqual(['failed']);
    await active.stopAll();
    expect(active.snapshot()).toEqual([]);
  });
});
