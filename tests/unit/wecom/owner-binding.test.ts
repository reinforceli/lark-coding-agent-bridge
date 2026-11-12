import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTmpProfile } from '../../helpers/tmp-profile.js';
import { createOwnerBindingCode, verifyOwnerBindingCode } from '../../../src/wecom/owner-binding.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0)) await cleanup(); });

describe('creator binding proof', () => {
  it('stores only a digest, expires after 24 hours, and replaces old codes', async () => {
    const tmp = await createTmpProfile(); cleanups.push(tmp.cleanup);
    const first = await createOwnerBindingCode(tmp.profile);
    expect(await verifyOwnerBindingCode(tmp.profile, first)).toBe(true);
    expect(await readFile(join(tmp.profile, 'wecom-owner-binding.json'), 'utf8')).not.toContain(first);
    const second = await createOwnerBindingCode(tmp.profile);
    expect(await verifyOwnerBindingCode(tmp.profile, first)).toBe(false);
    expect(await verifyOwnerBindingCode(tmp.profile, second)).toBe(true);
    vi.useFakeTimers(); vi.setSystemTime(Date.now() + 86400001);
    expect(await verifyOwnerBindingCode(tmp.profile, second)).toBe(false);
  });
});
