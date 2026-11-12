import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runProfileCreate } from '../../../src/cli/commands/profile.js';
import { resolveAppPaths } from '../../../src/config/app-paths.js';
import { loadRootConfig } from '../../../src/config/profile-store.js';
import type { ValidationTransportFactory } from '../../../src/wecom/wizard.js';
import type { WecomTransport } from '../../../src/wecom/transport.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-wecom-create-'));
  roots.push(root);
  return root;
}

/** A validation factory whose subscribe handshake succeeds/fails on demand. */
function factoryOutcome(ok: boolean): ValidationTransportFactory {
  return (o) =>
    ({
      start: () => {
        if (ok) o.onReady();
        else o.onClose({ code: 1006, reason: 'invalid credentials' });
      },
      stop: () => {},
    }) as unknown as WecomTransport;
}

describe('profile create (wecom)', () => {
  it('rejects an existing profile before requesting QR or manual credentials', async () => {
    const root = await makeRoot();
    await runProfileCreate('wx', { rootDir: root, channel: 'wecom', wecomBotId: 'bot', wecomSecret: 'secret', wecomValidationFactory: factoryOutcome(true) });
    await expect(runProfileCreate('wx', { rootDir: root, channel: 'wecom' })).rejects.toThrow('profile already exists');
  });

  it('creates a wecom profile after credential validation succeeds', async () => {
    const root = await makeRoot();
    await runProfileCreate('wx', {
      rootDir: root,
      agent: 'claude',
      channel: 'wecom',
      wecomBotId: 'bot-1',
      wecomSecret: 'sec-1',
      wecomOwner: 'owner-1',
      wecomCliConfigDir: join(root, 'authorized-cli'),
      wecomValidationFactory: factoryOutcome(true),
    });

    const saved = await loadRootConfig(join(root, 'config.json'));
    const wx = saved?.profiles.wx;
    expect(wx?.channelKind).toBe('wecom');
    expect(wx?.wecom).toMatchObject({ botId: 'bot-1', secret: 'sec-1', ownerUserId: 'owner-1' });
    expect(wx?.wecom?.cliConfigDir).toBe(join(root, 'authorized-cli'));
    expect(saved?.activeProfile).toBe('wx');

    const appPaths = resolveAppPaths({ rootDir: root, profile: 'wx' });
    expect(wx?.workspaces.default).toBe(await realpath(appPaths.defaultWorkspaceDir));

    // Round-trip serialization keeps channelKind + wecom across save/load.
    const raw = JSON.parse(await readFile(join(root, 'config.json'), 'utf8')) as Record<string, unknown>;
    const profiles = (raw.profiles as Record<string, Record<string, unknown>>);
    expect(profiles.wx?.channelKind).toBe('wecom');
    expect(profiles.wx?.wecom).toMatchObject({ botId: 'bot-1' });
  });

  it('does not persist a wecom profile when validation fails', async () => {
    const root = await makeRoot();
    await expect(
      runProfileCreate('wx', {
        rootDir: root,
        agent: 'claude',
        channel: 'wecom',
        wecomBotId: 'bot-1',
        wecomSecret: 'bad',
        wecomValidationFactory: factoryOutcome(false),
      }),
    ).rejects.toThrow(/凭证校验失败/);
    expect(await loadRootConfig(join(root, 'config.json'))).toBeUndefined();
  });
});
