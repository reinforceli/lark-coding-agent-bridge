import type {
  AppCredentials,
  AppPreferences,
  MessageReplyMode,
  SecretsConfig,
} from './schema';
import {
  normalizePermissions,
  permissionsToLegacySandbox,
  type AccessMode,
  type CodexSandboxMode,
  type PermissionConfig,
  type PermissionSource,
} from './permissions';

export type AgentKind = 'claude' | 'codex';
/** Which IM platform a profile bridges. Defaults to `'feishu'`. */
export type ChannelKind = 'feishu' | 'wecom';
export type SandboxMode = CodexSandboxMode;
export type { AccessMode, PermissionConfig, PermissionSource };

/**
 * WeCom "Smart Robot" credentials for a `channelKind: 'wecom'` profile.
 * `botId` + `secret` come from the Smart Robot's openws config; the WebSocket
 * gateway is overridden only for non-default deployments.
 */
export interface WecomCredentials {
  /** Smart Robot `bot_id`. */
  botId: string;
  /** Smart Robot `secret`. */
  secret: string;
  /** WebSocket gateway override. Defaults to the Smart-Robot openws URL. */
  websocketUrl?: string;
  /** Stable device id for the subscribe handshake; generated when absent. */
  deviceId?: string;
  /**
   * WeCom userid of the bot's owner. Like the Feishu app creator, this user
   * bypasses all access gating and can run admin commands, and can never be
   * locked out.
   */
  ownerUserId?: string;
  /** Absolute CLI authorization directory; defaults to <profileDir>/wecom-cli. */
  cliConfigDir?: string;
}

export interface ProfileAccess {
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  requireMentionInGroup: boolean;
  /**
   * Per-chat override of {@link requireMentionInGroup}, keyed by chat_id.
   * `true` = require an @-mention in that chat, `false` = respond to every
   * message. A chat absent from the map follows the global setting. Takes
   * priority over `requireMentionInGroup` for the chats it lists.
   */
  chatRequireMention?: Record<string, boolean>;
}

export interface SandboxConfig {
  default?: SandboxMode;
  max?: SandboxMode;
  defaultMode: SandboxMode;
  maxMode: SandboxMode;
}

export interface CodexConfig {
  binaryPath: string;
  realpath?: string;
  version?: string;
  sha256?: string;
  owner?: number;
  mode?: number;
  codexHome?: string;
  inheritCodexHome?: boolean;
  ignoreUserConfig?: boolean;
  ignoreRules?: boolean;
}

/** Optional per-profile tool restrictions, independent of filesystem access. */
export interface ToolPolicyConfig {
  claude?: {
    allowTools?: string[];
    denyTools?: string[];
  };
  codex?: {
    nativeRules: true;
  };
}

export interface AttachmentConfig {
  maxCount: number;
  maxBytes: number;
  maxFileBytes: number;
  imageMaxBytes: number;
  cacheTtlMs: number;
  cacheMaxBytes: number;
}

export type CommentConfig = Record<string, never>;

/** Where the agent's answer goes when it responds to meeting content. */
export type MeetingRespondIn = 'meeting' | 'im' | 'both';

/**
 * Where the end-of-meeting summary is delivered.
 *  - `origin`: the chat the bot was told to join from (`/meeting join` there).
 *  - `owner`: the bot owner's direct message.
 * Either way the other one is used as a fallback, so a summary is never
 * silently dropped just because the preferred target isn't available (a
 * console-initiated join has no origin chat; an unresolved owner has no DM).
 */
export type MeetingSummaryTarget = 'origin' | 'owner';

/**
 * In-meeting agent ("智能体入会", path 2 / TAT): the bot joins a Feishu meeting
 * as a real participant, receives in-meeting activity (transcript, chat,
 * participants, doc shares) and can answer in the meeting or over IM.
 *
 * Off by default — the capability is gated by a Feishu allowlist plus the
 * `vc:meeting.bot.join:write` scope, so it must be opted into per profile.
 */
export interface MeetingConfig {
  enabled: boolean;
  /** Auto-join when the bot is invited (needs `vc.bot.meeting_invited_v1` push). */
  autoJoinOnInvite: boolean;
  transcript: {
    /** Rolling transcript lines kept as agent context. */
    keep: number;
    /** Debounce window (ms) before a sentence counts as final; 0 = emit every update. */
    stabilizeMs: number;
  };
  /** Where answers go. */
  respondIn: MeetingRespondIn;
  /**
   * Extra prefix that makes an in-meeting chat message a question for the agent.
   * `@<bot 当前名字>` is always accepted on top of this, so the natural thing to
   * type works without configuring anything.
   */
  trigger: string;
  /** Base interval for the `bots/events` poller (idle rounds back off). */
  pollIntervalMs: number;
  /** Summarize the meeting to IM when it ends. */
  summaryOnEnd: boolean;
  /** Preferred destination for that summary. See {@link MeetingSummaryTarget}. */
  summaryTarget: MeetingSummaryTarget;
}

export type LarkCliIdentityPreset = 'bot-only' | 'user-default';

/**
 * Deployment mode — a single switch that binds two behaviors together
 * (see the "团队版 Bot 权限调整" spec):
 *   - `personal` (default, the status quo): only owner + allowlisted
 *     users/chats can use the bot; the CLI may carry owner's personal (user)
 *     authorization per {@link LarkCliConfig.identityPreset}.
 *   - `team`: anyone can @-use the bot (no allowlist gating), and the CLI is
 *     forced to `bot-only` so it never carries owner's personal authorization.
 *
 * The two behaviors are intentionally bound to one switch, not two configs.
 * Admin/sensitive commands stay owner/admin-gated in both modes.
 */
export type ProfileMode = 'personal' | 'team';

export type LarkCliUserImportStatus =
  | 'not-needed'
  | 'imported'
  | 'skipped-existing-private-user'
  | 'skipped-no-local-user'
  | 'failed';

export interface LarkCliConfig {
  identityPreset: LarkCliIdentityPreset;
  localUserImport?: {
    status: LarkCliUserImportStatus;
    attemptedAt?: string;
    importedAt?: string;
    reason?: string;
  };
}

export interface ProfileConfig {
  schemaVersion: 2;
  agentKind: AgentKind;
  /** IM platform this profile bridges. Default 'feishu'. See {@link ChannelKind}. */
  channelKind: ChannelKind;
  /** Deployment mode switch. Default 'personal'. See {@link ProfileMode}. */
  mode: ProfileMode;
  accounts: {
    app: AppCredentials;
  };
  /** WeCom Smart-Robot credentials. Present only when channelKind is 'wecom'. */
  wecom?: WecomCredentials;
  secrets?: SecretsConfig;
  preferences: Omit<AppPreferences, 'access' | 'requireMentionInGroup'>;
  access: ProfileAccess;
  workspaces: {
    default?: string;
  };
  sandbox: SandboxConfig;
  permissions: PermissionConfig;
  toolPolicy?: ToolPolicyConfig;
  permissionSource?: PermissionSource;
  codex?: CodexConfig;
  attachments: AttachmentConfig;
  comments: CommentConfig;
  /** In-meeting agent settings. See {@link MeetingConfig}. */
  meeting: MeetingConfig;
  larkCli: LarkCliConfig;
}

/**
 * The lark-cli identity preset that actually takes effect, after applying the
 * deployment-mode override. Team mode forces `bot-only` regardless of the
 * user's stored {@link LarkCliConfig.identityPreset} (which is preserved so it
 * comes back into effect when switching back to personal mode). This is the
 * single source of truth for "team mode forces bot-only" — every place that
 * applies the lark-cli identity policy should read through here.
 */
export function effectiveLarkCliIdentity(
  profile: Pick<ProfileConfig, 'mode' | 'larkCli'>,
): LarkCliIdentityPreset {
  return profile.mode === 'team' ? 'bot-only' : profile.larkCli.identityPreset;
}

/** 各平台独立的群恢复开关及管理员手工绑定的原始会话 ID。 */
export type GroupResume = Partial<Record<ChannelKind, Record<string, {
  enabled: boolean;
  codex?: string[];
  claude?: string[];
}>>>;

export interface RootConfig {
  groupResume?: GroupResume;
  schemaVersion: 2;
  activeProfile: string;
  preferences: Record<string, never>;
  secrets?: SecretsConfig;
  migrations?: {
    permissionDefaultsV1?: string[];
  };
  profiles: Record<string, ProfileConfig>;
}

export interface CreateDefaultProfileConfigInput {
  agentKind: AgentKind;
  /** IM platform to bridge. Default 'feishu'. */
  channelKind?: ChannelKind;
  /** Deployment mode. Default 'personal'. */
  mode?: ProfileMode;
  /** Required for feishu profiles; omit for wecom profiles. */
  accounts?: {
    app: AppCredentials;
  };
  /** Required for wecom profiles. */
  wecom?: WecomCredentials;
  preferences?: AppPreferences;
  access?: Partial<ProfileAccess>;
  sandbox?: Partial<SandboxConfig>;
  permissions?: Partial<PermissionConfig>;
  toolPolicy?: ToolPolicyConfig;
  codex?: CodexConfig;
  secrets?: SecretsConfig;
}

export function createDefaultProfileConfig(
  input: CreateDefaultProfileConfigInput,
): ProfileConfig {
  return normalizeProfileConfig({
    schemaVersion: 2,
    ...input,
  });
}

export function normalizeProfileConfig(input: unknown): ProfileConfig {
  if (!input || typeof input !== 'object') {
    throw new Error('profile config must be an object');
  }
  const raw = input as {
    schemaVersion?: unknown;
    agentKind?: unknown;
    channelKind?: unknown;
    mode?: unknown;
    accounts?: unknown;
    wecom?: unknown;
    secrets?: SecretsConfig;
    preferences?: (AppPreferences & { access?: Partial<ProfileAccess> }) | undefined;
    access?: Partial<ProfileAccess>;
    workspaces?: {
      default?: unknown;
      // Legacy workspace authorization fields are accepted for config
      // compatibility only; normalizeWorkspaces drops them.
      trusted?: unknown;
      trustedRoots?: unknown;
      riskFlags?: unknown;
    };
    sandbox?: Partial<SandboxConfig>;
    permissions?: Partial<PermissionConfig>;
    toolPolicy?: ToolPolicyConfig;
    codex?: CodexConfig & { flags?: unknown };
    attachments?: Partial<AttachmentConfig>;
    comments?: unknown;
    meeting?: unknown;
    larkCli?: unknown;
  };

  if (raw.schemaVersion !== 2) {
    throw new Error('profile schemaVersion must be 2');
  }
  if (raw.agentKind !== 'claude' && raw.agentKind !== 'codex') {
    throw new Error('agentKind must be claude or codex');
  }
  const channelKind: ChannelKind = raw.channelKind === 'wecom' ? 'wecom' : 'feishu';
  const wecom = channelKind === 'wecom' ? normalizeWecom(raw.wecom) : undefined;
  // WeCom profiles carry no Lark app; keep `accounts.app` structurally present
  // (the Feishu code paths that read it never run for a wecom profile) so the
  // shared ProfileConfig type stays non-breaking across the codebase.
  const accounts = channelKind === 'wecom' ? wecomPlaceholderAccounts() : normalizeAccounts(raw.accounts);
  if (raw.agentKind === 'codex' && !raw.codex) {
    throw new Error('codex profile requires codex configuration');
  }

  const preferences = normalizePreferences(raw.preferences);
  const access = normalizeAccess(
    raw.access ?? raw.preferences?.access,
    raw.preferences?.requireMentionInGroup,
  );
  const { permissions, source: permissionSource } = normalizePermissions({
    permissions: raw.permissions,
    sandbox: raw.sandbox,
  });
  const sandbox = permissionsToLegacySandbox(permissions);
  const toolPolicy = normalizeToolPolicy(raw.toolPolicy, raw.agentKind, raw.codex);
  const workspaces = normalizeWorkspaces(raw.workspaces);
  const comments = normalizeComments(raw.comments);
  const meeting = normalizeMeeting(raw.meeting);
  const larkCli = normalizeLarkCli(raw.larkCli);

  return {
    schemaVersion: 2,
    agentKind: raw.agentKind,
    channelKind,
    mode: raw.mode === 'team' ? 'team' : 'personal',
    accounts,
    ...(wecom ? { wecom } : {}),
    ...(raw.secrets ? { secrets: raw.secrets } : {}),
    preferences,
    access,
    workspaces,
    sandbox,
    permissions,
    ...(toolPolicy ? { toolPolicy } : {}),
    permissionSource,
    ...(raw.codex ? { codex: normalizeCodex(raw.codex) } : {}),
    attachments: {
      maxCount: numberOr(raw.attachments?.maxCount, 10),
      maxBytes: numberOr(raw.attachments?.maxBytes, 100 * 1024 * 1024),
      maxFileBytes: numberOr(raw.attachments?.maxFileBytes, 25 * 1024 * 1024),
      imageMaxBytes: numberOr(raw.attachments?.imageMaxBytes, 25 * 1024 * 1024),
      cacheTtlMs: numberOr(raw.attachments?.cacheTtlMs, 24 * 60 * 60 * 1000),
      cacheMaxBytes: numberOr(raw.attachments?.cacheMaxBytes, 512 * 1024 * 1024),
    },
    comments,
    meeting,
    larkCli,
  };
}

function normalizeAccounts(input: unknown): ProfileConfig['accounts'] {
  if (!input || typeof input !== 'object') {
    throw new Error('accounts.app is required');
  }
  const accounts = input as { app?: Partial<AppCredentials> };
  const app = accounts.app;
  if (!app?.id || !app.secret || (app.tenant !== 'feishu' && app.tenant !== 'lark')) {
    throw new Error('accounts.app is incomplete');
  }
  return {
    app: {
      id: app.id,
      secret: app.secret,
      tenant: app.tenant,
    },
  };
}

/**
 * Validate WeCom Smart-Robot credentials. `botId` and `secret` are mandatory;
 * `websocketUrl`/`deviceId` are optional overrides.
 */
function normalizeWecom(input: unknown): WecomCredentials {
  if (!input || typeof input !== 'object') {
    throw new Error('wecom.botId and wecom.secret are required for a wecom profile');
  }
  const raw = input as {
    botId?: unknown;
    secret?: unknown;
    websocketUrl?: unknown;
    deviceId?: unknown;
    ownerUserId?: unknown;
    cliConfigDir?: unknown;
  };
  if (typeof raw.botId !== 'string' || !raw.botId.trim() || typeof raw.secret !== 'string' || !raw.secret.trim()) {
    throw new Error('wecom.botId and wecom.secret are required for a wecom profile');
  }
  return {
    botId: raw.botId.trim(),
    secret: raw.secret.trim(),
    ...(typeof raw.cliConfigDir === 'string' && raw.cliConfigDir.trim() ? { cliConfigDir: raw.cliConfigDir.trim() } : {}),
    ...(typeof raw.websocketUrl === 'string' && raw.websocketUrl.trim()
      ? { websocketUrl: raw.websocketUrl.trim() }
      : {}),
    ...(typeof raw.deviceId === 'string' && raw.deviceId.trim() ? { deviceId: raw.deviceId.trim() } : {}),
    ...(typeof raw.ownerUserId === 'string' && raw.ownerUserId.trim()
      ? { ownerUserId: raw.ownerUserId.trim() }
      : {}),
  };
}

/**
 * Structural stand-in for `accounts.app` on a WeCom profile. The Feishu
 * credential-resolution paths never run for wecom, so the values are inert;
 * this only keeps the shared ProfileConfig shape non-optional for `app`.
 */
function wecomPlaceholderAccounts(): ProfileConfig['accounts'] {
  return { app: { id: '', secret: '', tenant: 'feishu' } };
}

function normalizePreferences(
  preferences: AppPreferences | undefined,
): ProfileConfig['preferences'] {
  const {
    access: _access,
    requireMentionInGroup: _mention,
    messageReply,
    ...rest
  } = preferences ?? {};
  if (messageReply !== undefined && isMessageReply(messageReply)) {
    return {
      ...rest,
      messageReply,
    };
  }
  return rest;
}

function isMessageReply(value: unknown): value is MessageReplyMode {
  return value === 'card' || value === 'markdown' || value === 'text';
}

function normalizeAccess(
  access: Partial<ProfileAccess> | undefined,
  legacyRequireMentionInGroup: boolean | undefined,
): ProfileAccess {
  const chatRequireMention = normalizeChatMentionMap(access?.chatRequireMention);
  return {
    allowedUsers: stringArray(access?.allowedUsers),
    allowedChats: stringArray(access?.allowedChats),
    admins: stringArray(access?.admins),
    requireMentionInGroup: access?.requireMentionInGroup ?? legacyRequireMentionInGroup ?? true,
    // Omit when empty so configs without per-chat overrides stay clean.
    ...(Object.keys(chatRequireMention).length > 0 ? { chatRequireMention } : {}),
  };
}

/** Keep only string→boolean entries; drop anything malformed. */
function normalizeChatMentionMap(input: unknown): Record<string, boolean> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, boolean> = {};
  for (const [chatId, value] of Object.entries(input as Record<string, unknown>)) {
    if (chatId && typeof value === 'boolean') out[chatId] = value;
  }
  return out;
}

function normalizeWorkspaces(input: {
  default?: unknown;
  trusted?: unknown;
  trustedRoots?: unknown;
  riskFlags?: unknown;
} | undefined): ProfileConfig['workspaces'] {
  const defaultWorkspace = typeof input?.default === 'string' && input.default.trim()
    ? input.default.trim()
    : undefined;
  return defaultWorkspace ? { default: defaultWorkspace } : {};
}

function normalizeCodex(input: CodexConfig & { flags?: unknown }): CodexConfig {
  const codex: CodexConfig = {
    binaryPath: input.binaryPath,
    ...(typeof input.realpath === 'string' ? { realpath: input.realpath } : {}),
    ...(typeof input.version === 'string' ? { version: input.version } : {}),
    ...(typeof input.sha256 === 'string' ? { sha256: input.sha256 } : {}),
    ...(typeof input.owner === 'number' ? { owner: input.owner } : {}),
    ...(typeof input.mode === 'number' ? { mode: input.mode } : {}),
    ...(typeof input.codexHome === 'string' ? { codexHome: input.codexHome } : {}),
    inheritCodexHome: input.inheritCodexHome !== false,
    ignoreUserConfig: input.ignoreUserConfig === true,
    ignoreRules: input.ignoreRules !== false,
  };
  return codex;
}

/** Validate tool restrictions before they reach CLI arguments.
 * @param input Tool policy supplied by the profile.
 * @param agentKind Agent selected by the profile.
 * @param codex Codex home settings used to check native rule isolation.
 */
function normalizeToolPolicy(
  input: ToolPolicyConfig | undefined,
  agentKind: AgentKind,
  codex: CodexConfig | undefined,
): ToolPolicyConfig | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('toolPolicy must be an object');
  }
  if (agentKind === 'claude' && input.codex) throw new Error('toolPolicy.codex requires a Codex profile');
  if (agentKind === 'codex' && input.claude) throw new Error('toolPolicy.claude requires a Claude profile');
  const claude = input.claude;
  if (claude !== undefined && (!claude || typeof claude !== 'object' || Array.isArray(claude))) {
    throw new Error('toolPolicy.claude must be an object');
  }
  for (const field of Object.keys(claude ?? {})) {
    if (field !== 'allowTools' && field !== 'denyTools') {
      throw new Error(`unknown toolPolicy.claude field: ${field}`);
    }
  }
  const allowTools = normalizeToolNames(claude?.allowTools, 'allowTools');
  const denyTools = normalizeToolNames(claude?.denyTools, 'denyTools');
  if (allowTools?.some((tool) => !/^[A-Za-z][A-Za-z0-9_]*$/.test(tool) ||
      ['bash', 'powershell', 'agent', 'default'].includes(tool.toLowerCase()) || tool.toLowerCase().startsWith('mcp__'))) {
    throw new Error('toolPolicy.claude.allowTools accepts only non-shell built-in tools');
  }
  if (denyTools?.some((tool) => !/^[A-Za-z_]/.test(tool) || /[&|<>^%"\r\n]/.test(tool))) {
    throw new Error('toolPolicy.claude.denyTools contains unsupported command characters');
  }
  const nativeRules = input.codex?.nativeRules;
  if (input.codex !== undefined && nativeRules !== true) {
    throw new Error('toolPolicy.codex.nativeRules must be true');
  }
  if (nativeRules && (codex?.inheritCodexHome !== false || codex?.codexHome || codex?.ignoreUserConfig === true)) {
    throw new Error('toolPolicy.codex.nativeRules requires inheritCodexHome=false, no codexHome, and ignoreUserConfig=false');
  }
  return {
    ...(claude ? { claude: { ...(allowTools ? { allowTools } : {}), ...(denyTools ? { denyTools } : {}) } } : {}),
    ...(nativeRules ? { codex: { nativeRules: true } } : {}),
  };
}

/** Preserve the distinction between an omitted whitelist and an empty whitelist.
 * @param input Tool names or patterns from the profile.
 * @param field Field name used in validation errors.
 */
function normalizeToolNames(input: unknown, field: string): string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.some((value) => typeof value !== 'string' || !value.trim())) {
    throw new Error(`toolPolicy.claude.${field} must be a string array`);
  }
  return input.map((value: string) => value.trim());
}

function normalizeComments(_input: unknown): CommentConfig {
  return {};
}

/** Defaults keep the in-meeting agent off until a profile opts in. */
export const MEETING_DEFAULTS: MeetingConfig = {
  enabled: false,
  autoJoinOnInvite: false,
  transcript: { keep: 200, stabilizeMs: 0 },
  respondIn: 'meeting',
  trigger: '@bot',
  pollIntervalMs: 3000,
  summaryOnEnd: false,
  summaryTarget: 'origin',
};

function normalizeMeeting(input: unknown): MeetingConfig {
  const raw = (input && typeof input === 'object' ? input : {}) as {
    enabled?: unknown;
    autoJoinOnInvite?: unknown;
    transcript?: { keep?: unknown; stabilizeMs?: unknown };
    respondIn?: unknown;
    trigger?: unknown;
    pollIntervalMs?: unknown;
    summaryOnEnd?: unknown;
    summaryTarget?: unknown;
  };
  const trigger = typeof raw.trigger === 'string' && raw.trigger.trim() ? raw.trigger.trim() : MEETING_DEFAULTS.trigger;
  return {
    enabled: raw.enabled === true,
    autoJoinOnInvite: raw.autoJoinOnInvite === true,
    transcript: {
      keep: clampNumber(raw.transcript?.keep, 10, 2000, MEETING_DEFAULTS.transcript.keep),
      // 0 is meaningful here ("no debounce"), so it can't go through numberOr.
      stabilizeMs: clampNumber(raw.transcript?.stabilizeMs, 0, 30_000, MEETING_DEFAULTS.transcript.stabilizeMs),
    },
    respondIn:
      raw.respondIn === 'im' || raw.respondIn === 'both' || raw.respondIn === 'meeting'
        ? raw.respondIn
        : MEETING_DEFAULTS.respondIn,
    trigger,
    pollIntervalMs: clampNumber(raw.pollIntervalMs, 1000, 60_000, MEETING_DEFAULTS.pollIntervalMs),
    summaryOnEnd: raw.summaryOnEnd === true,
    summaryTarget:
      raw.summaryTarget === 'owner' || raw.summaryTarget === 'origin'
        ? raw.summaryTarget
        : MEETING_DEFAULTS.summaryTarget,
  };
}

/** Like {@link numberOr} but keeps 0 and bounds the result. */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizeLarkCli(input: unknown): LarkCliConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { identityPreset: 'bot-only' };
  }
  const raw = input as {
    identityPreset?: unknown;
    localUserImport?: unknown;
  };
  const identityPreset: LarkCliIdentityPreset =
    raw.identityPreset === 'user-default' ? 'user-default' : 'bot-only';
  const localUserImport = normalizeLarkCliUserImport(raw.localUserImport);
  return {
    identityPreset,
    ...(localUserImport ? { localUserImport } : {}),
  };
}

function normalizeLarkCliUserImport(input: unknown): LarkCliConfig['localUserImport'] | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as {
    status?: unknown;
    attemptedAt?: unknown;
    importedAt?: unknown;
    reason?: unknown;
  };
  if (!isLarkCliUserImportStatus(raw.status)) return undefined;
  return {
    status: raw.status,
    ...(typeof raw.attemptedAt === 'string' ? { attemptedAt: raw.attemptedAt } : {}),
    ...(typeof raw.importedAt === 'string' ? { importedAt: raw.importedAt } : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
}

function isLarkCliUserImportStatus(value: unknown): value is LarkCliUserImportStatus {
  return (
    value === 'not-needed' ||
    value === 'imported' ||
    value === 'skipped-existing-private-user' ||
    value === 'skipped-no-local-user' ||
    value === 'failed'
  );
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}
