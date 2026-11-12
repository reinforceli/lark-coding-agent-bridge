import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, loadRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { Supervisor } from '../../../src/runtime/supervisor';
import type { StartWecomBridgeDeps } from '../../../src/wecom/runtime.js';

const roots: string[] = [];
const wecomStarted: string[] = [];
const wecomDisconnected: string[] = [];
// Fail if the WeCom path ever calls the Feishu startChannel.
const feishuStarted: string[] = [];
let root: string;
let sup: Supervisor;
let disconnectError: Error | undefined;
let lifecycle: StartWecomBridgeDeps['lifecycle'];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const stubStartChannel: any = async (deps: any) => {
  feishuStarted.push(deps.appPaths.profile);
  return { channel: { botIdentity: { name: 'x' } }, disconnect: async () => {} };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const stubStartWecom: any = async (deps: any) => {
  lifecycle = deps.lifecycle;
  wecomStarted.push(deps.profileConfig.wecom.botId);
  return {
    disconnect: async () => {
      if (disconnectError) throw disconnectError;
      wecomDisconnected.push(deps.profileConfig.wecom.botId);
    },
  };
};

function wecomProfile(botId: string) {
  return createDefaultProfileConfig({
    agentKind: 'claude',
    channelKind: 'wecom',
    wecom: { botId, secret: 's', ownerUserId: 'owner1' },
  });
}

beforeEach(async () => {
  disconnectError = undefined;
  wecomStarted.length = 0;
  wecomDisconnected.length = 0;
  feishuStarted.length = 0;
  root = await mkdtemp(join(tmpdir(), 'bridge-sup-wecom-'));
  roots.push(root);
  const configPath = join(root, 'config.json');

  await mkdir(join(root, 'profiles', 'wx'), { recursive: true });
  await saveRootConfig(createRootConfig('wx', wecomProfile('bot_x')), configPath);
  const rc = (await loadRootConfig(configPath))!;
  for (const name of ['wx2', 'wxdup'] as const) {
    await mkdir(join(root, 'profiles', name), { recursive: true });
    rc.profiles[name] = wecomProfile(name === 'wxdup' ? 'bot_x' : 'bot_y');
  }
  await saveRootConfig(rc, configPath);

  sup = new Supervisor({
    configPath,
    rootDir: root,
    runPreflight: false,
    startChannelFn: stubStartChannel,
    startWecomBridgeFn: stubStartWecom,
  });
});

afterEach(async () => {
  disconnectError = undefined;
  await sup.shutdown();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe('Supervisor (wecom branch)', () => {
  it('restarts WeCom through stop/start without entering the Feishu reconnect path', async () => {
    await sup.startProfile('wx');
    await sup.restartProfile('wx');
    expect(wecomStarted).toEqual(['bot_x', 'bot_x']);
    expect(wecomDisconnected).toEqual(['bot_x']);
    expect(feishuStarted).toHaveLength(0);
    expect(sup.isOnline('wx')).toBe(true);
  });

  it('retains the profile and prevents replacement when disconnect fails', async () => {
    await sup.startProfile('wx');
    disconnectError = new Error('agent still running');
    await expect(sup.restartProfile('wx')).rejects.toThrow('agent still running');
    expect(sup.isOnline('wx')).toBe(true);
    expect(wecomStarted).toEqual(['bot_x']);
    await expect(sup.startProfile('wxdup')).rejects.toThrow(/已被 profile/);
  });
  it('brings a wecom profile online via the wecom bridge, not the feishu channel', async () => {
    await sup.startProfile('wx');
    expect(sup.isOnline('wx')).toBe(true);
    expect(wecomStarted).toContain('bot_x');
    expect(feishuStarted).toHaveLength(0);
    expect(sup.list()[0]).toMatchObject({ profile: 'wx', online: true, botName: 'bot_x' });
  });

  it('stops a wecom profile via its handle', async () => {
    await sup.startProfile('wx');
    await sup.stopProfile('wx');
    expect(sup.isOnline('wx')).toBe(false);
    expect(wecomDisconnected).toContain('bot_x');
  });

  it('refuses two wecom profiles sharing one bot id', async () => {
    await sup.startProfile('wx'); // bot_x
    await expect(sup.startProfile('wxdup')).rejects.toThrow(/已被 profile/);
    expect(sup.isOnline('wxdup')).toBe(false);
  });

  it('hosts a feishu profile and a wecom profile side by side', async () => {
    await sup.startProfile('wx'); // wecom bot_x
    // add a feishu profile to the same config
    const configPath = join(root, 'config.json');
    const rc = (await loadRootConfig(configPath))!;
    await mkdir(join(root, 'profiles', 'fs'), { recursive: true });
    rc.profiles.fs = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_fs', secret: '${APP_SECRET}', tenant: 'feishu' } },
    });
    await saveRootConfig(rc, configPath);
    await sup.startProfile('fs');
    expect(sup.list().map((s) => s.profile).sort()).toEqual(['fs', 'wx']);
    expect(wecomStarted).toContain('bot_x');
    expect(feishuStarted).toContain('fs');
    await lifecycle!('reconnect', 'owner1');
    expect(sup.isOnline('fs')).toBe(true);
    expect(sup.isOnline('wx')).toBe(true);
    await lifecycle!('exit', 'owner1');
    expect(sup.isOnline('wx')).toBe(false);
    expect(sup.isOnline('fs')).toBe(true);
  });
});
