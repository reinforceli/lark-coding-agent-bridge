import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { startWecomBridge, wecomAccessFor } from '../../../src/wecom/runtime.js';
import { WECOM_DEFAULT_WS_URL } from '../../../src/wecom/protocol.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import type { WecomTransport } from '../../../src/wecom/transport.js';

describe('wecomAccessFor', () => {
  it('maps profile access lists + owner bypass', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'claude',
      channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's', ownerUserId: 'owner1' },
      access: { allowedUsers: ['u1'], allowedChats: ['c1'], admins: ['a1'] },
    });
    expect(wecomAccessFor(profile)).toEqual({
      allowedUsers: ['u1'],
      allowedChats: ['c1'],
      admins: ['a1'],
      ownerUserId: 'owner1',
    });
  });

  it('omits ownerUserId when unset', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'claude',
      channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's' },
    });
    expect(wecomAccessFor(profile)).not.toHaveProperty('ownerUserId');
  });
});

describe('startWecomBridge', () => {
  it('constructs the transport from wecom creds, starts it, and stops on disconnect', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wecom-rt-'));
    try {
      const profile = createDefaultProfileConfig({
        agentKind: 'claude',
        channelKind: 'wecom',
        wecom: { botId: 'bot-9', secret: 'sec-9', websocketUrl: 'wss://custom.example' },
      });
      let saw: { botId: string; secret: string; url: string } | undefined;
      let started = false;
      let stopped = false;
      const handle = await startWecomBridge({
        profileConfig: profile,
        agent: new FakeAgentAdapter({ id: 'claude', events: [] }),
        sessions: new SessionStore(join(tmp, 'sessions.json')),
        workspaces: new WorkspaceStore(join(tmp, 'workspaces.json')),
        appPaths: { mediaDir: join(tmp, 'media') },
        transportFactory: (o) => {
          saw = { botId: o.botId, secret: o.secret, url: o.url };
          return {
            start: () => {
              started = true;
            },
            stop: () => {
              stopped = true;
            },
          } as unknown as WecomTransport;
        },
      });

      expect(saw).toEqual({ botId: 'bot-9', secret: 'sec-9', url: 'wss://custom.example' });
      expect(started).toBe(true);
      await handle.disconnect();
      expect(stopped).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('defaults the websocket url to the Smart-Robot gateway', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wecom-rt2-'));
    try {
      const profile = createDefaultProfileConfig({
        agentKind: 'claude',
        channelKind: 'wecom',
        wecom: { botId: 'b', secret: 's' },
      });
      let url = '';
      await startWecomBridge({
        profileConfig: profile,
        agent: new FakeAgentAdapter({ id: 'claude', events: [] }),
        sessions: new SessionStore(join(tmp, 'sessions.json')),
        workspaces: new WorkspaceStore(join(tmp, 'workspaces.json')),
        appPaths: { mediaDir: join(tmp, 'media') },
        transportFactory: (o) => {
          url = o.url;
          return { start: () => {}, stop: () => {} } as unknown as WecomTransport;
        },
      });
      expect(url).toBe(WECOM_DEFAULT_WS_URL);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
