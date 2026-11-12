import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';

/** Generate a local creator proof for profileDir; only its hash is persisted, for 24 hours. */
export async function createOwnerBindingCode(profileDir: string): Promise<string> {
  const code = randomBytes(24).toString('base64url');
  await writeFileAtomic(join(profileDir, 'wecom-owner-binding.json'), JSON.stringify({
    hash: createHash('sha256').update(code).digest('hex'), expiresAt: Date.now() + 86400000,
  }), { mode: 0o600 });
  return code;
}

/** Verify code against the private host-issued proof, without recording the plaintext. */
export async function verifyOwnerBindingCode(profileDir: string, code: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{32}$/.test(code)) return false;
  try {
    const proof = JSON.parse(await readFile(join(profileDir, 'wecom-owner-binding.json'), 'utf8'));
    if (typeof proof.hash !== 'string' || !/^[0-9a-f]{64}$/.test(proof.hash) || typeof proof.expiresAt !== 'number' || proof.expiresAt <= Date.now()) return false;
    return timingSafeEqual(Buffer.from(proof.hash, 'hex'), createHash('sha256').update(code).digest());
  } catch { return false; }
}
