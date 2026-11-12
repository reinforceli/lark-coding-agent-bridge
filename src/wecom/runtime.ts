import { claudeCapability, codexCapability, type AgentCapability } from '../agent/capability';
import type { AgentAdapter } from '../agent/types';
import { ActiveRuns } from '../bot/active-runs';
import { ProcessPool } from '../bot/process-pool';
import { RunExecutor } from '../runtime/run-executor';
import { getMaxConcurrentRuns, getMessageReplyMode } from '../config/schema';
import type { AppPaths } from '../config/app-paths';
import type { ProfileConfig } from '../config/profile-schema';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { WecomBridge, type WecomAccess } from './channel';
import { WecomSender } from './outbound';
import { WECOM_DEFAULT_WS_URL, type WecomFrame } from './protocol';
import { WecomTransport } from './transport';
import { log } from '../core/logger';

/** A running WeCom bridge, shaped to match what the supervisor needs from a bridge. */
export interface WecomHandle {
  /** Tear down: stop the transport, fail pending requests, stop reconnecting. */
  disconnect(): Promise<void>;
}

/** Injectable transport factory (tests supply a fake-socket transport). */
export type WecomTransportFactory = (opts: {
  botId: string;
  secret: string;
  url: string;
  deviceId?: string;
  onFrame: (frame: WecomFrame) => void;
}) => WecomTransport;

export interface StartWecomBridgeDeps {
  profileConfig: ProfileConfig;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  appPaths: Pick<AppPaths, 'mediaDir'>;
  /** Defaults to the agent-kind capability derived from `profileConfig`. */
  capability?: AgentCapability;
  /** Override the transport (tests). */
  transportFactory?: WecomTransportFactory;
  /** Override the native-stream toggle (tests). Defaults from `messageReply`. */
  streaming?: boolean;
}

/** Resolve the WeCom access allowlist from the profile (private by default). */
export function wecomAccessFor(profileConfig: ProfileConfig): WecomAccess {
  return {
    allowedUsers: profileConfig.access.allowedUsers,
    allowedChats: profileConfig.access.allowedChats,
    admins: profileConfig.access.admins,
    ...(profileConfig.wecom?.ownerUserId ? { ownerUserId: profileConfig.wecom.ownerUserId } : {}),
  };
}

/**
 * Build and start a {@link WecomBridge} from a WeCom profile: wire the Smart-
 * Robot transport to the shared run pipeline (executor + stores + capability).
 * Returns a handle whose `disconnect()` stops the bridge.
 */
export async function startWecomBridge(deps: StartWecomBridgeDeps): Promise<WecomHandle> {
  const { profileConfig, agent, sessions, workspaces, appPaths } = deps;
  const creds = profileConfig.wecom;
  if (!creds) throw new Error('startWecomBridge requires a profileConfig with wecom credentials');

  const capability: AgentCapability =
    deps.capability ?? (profileConfig.agentKind === 'codex' ? codexCapability(profileConfig) : claudeCapability(profileConfig));

  const activeRuns = new ActiveRuns();
  const pool = new ProcessPool(() => getMaxConcurrentRuns({ accounts: profileConfig.accounts, preferences: profileConfig.preferences }));
  const executor = new RunExecutor({ agent, pool, activeRuns });

  const streaming = deps.streaming ?? getMessageReplyMode({ accounts: profileConfig.accounts, preferences: profileConfig.preferences }) !== 'text';

  let bridge: WecomBridge;
  const pending = new Set<Promise<void>>();
  const factory: WecomTransportFactory =
    deps.transportFactory ??
    ((o) => new WecomTransport({ botId: o.botId, secret: o.secret, url: o.url, ...(o.deviceId ? { deviceId: o.deviceId } : {}), onFrame: o.onFrame }));
  const transport = factory({
    botId: creds.botId,
    secret: creds.secret,
    url: creds.websocketUrl ?? WECOM_DEFAULT_WS_URL,
    ...(creds.deviceId ? { deviceId: creds.deviceId } : {}),
    onFrame: (frame) => {
      log.info('wecom', 'inbound frame', { cmd: frame.cmd, bodyKeys: Object.keys(frame.body ?? {}) });
      const task = bridge.onFrame(frame).catch((err: unknown) => {
        log.fail('wecom', err, { step: 'inbound' });
      });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    },
  });

  bridge = new WecomBridge({
    transport,
    sender: new WecomSender(transport),
    executor,
    activeRuns,
    capability,
    profileConfig,
    sessions,
    ...(deps.sessionCatalog ? { sessionCatalog: deps.sessionCatalog } : {}),
    workspaces,
    access: wecomAccessFor(profileConfig),
    mediaDir: appPaths.mediaDir,
    streaming,
  });

  bridge.start();
  let disconnecting: Promise<void> | undefined;
  return {
    disconnect: () => {
      disconnecting ??= (async () => {
        activeRuns.pauseNewRuns('wecom stopping');
        bridge.stop();
        const runs = activeRuns.snapshot();
        await activeRuns.stopAll();
        const exited = await Promise.all(runs.map(({ run }) => run.waitForExit(30_000)));
        if (exited.some((ok) => !ok)) throw new Error('WeCom agent did not exit during shutdown');
        await Promise.all([...pending]);
        await Promise.all([sessions.flush(), workspaces.flush(), deps.sessionCatalog?.flush()]);
      })();
      return disconnecting;
    },
  };
}
