import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentCapability } from '../agent/capability';
import type { AgentEvent } from '../agent/types';
import { finalizeIfRunning, initialState, reduce, type RunState } from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { log } from '../core/logger';
import type { AccessDecision } from '../policy/access';
import type { AgentAttachment, ScopeContext } from '../policy/run-policy';
import type { RunExecutor } from '../runtime/run-executor';
import type { ActiveRuns } from '../bot/active-runs';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { ProfileConfig } from '../config/profile-schema';
import type { WorkspaceStore } from '../workspace/store';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import { classifyInbound, type WecomMessage } from './normalize';
import { loadMedia } from './media';
import type { WecomSender } from './outbound';
import { classifyStreamAck, newStreamId, truncateStreamContent } from './streaming';
import type { WecomFrame } from './protocol';
import type { WecomTransport } from './transport';
import { handleWecomCommand, type WecomCommandDeps } from './commands';
import { resolveWorkingDirectory } from '../policy/workspace';
import { createOutputDir, deliverArtifacts } from './artifacts';

/** Simple WeCom-layer access allowlist. Empty list = nobody (private by default). */
export interface WecomAccess {
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  /** Owner userid: bypasses all gating + can run admin commands. */
  ownerUserId?: string;
}

/** Constructor dependencies for {@link WecomBridge}. All are core, platform-agnostic pieces. */
export interface WecomBridgeDeps {
  transport: WecomTransport;
  sender: WecomSender;
  executor: RunExecutor;
  activeRuns: ActiveRuns;
  capability: AgentCapability;
  profileConfig: ProfileConfig;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  sessionCatalog?: SessionCatalog;
  access?: WecomAccess;
  /** Emit native-stream frames during a run instead of one final markdown blob. */
  streaming?: boolean;
  /** Directory for downloaded inbound media (attachments handed to the agent). */
  mediaDir?: string;
  now?: () => number;
  /** Cap on retained msgid dedup keys; oldest are evicted past this. */
  dedupMax?: number;
}

/** Event subtypes we act on; a kick/disconnect stops auto-reconnect. */
const KICK_EVENTS = new Set(['disconnected_event', 'disconnect', 'kickout', 'kick_out']);

/**
 * Bridges WeCom Smart-Robot messages into the shared agent run pipeline.
 *
 * Reuses the platform-agnostic core ({@link startRunFlow} → {@link RunExecutor}
 * → {@link reduce} → {@link renderText}); the WeCom-specific parts are inbound
 * normalization/media, native streaming reply, and a text command layer. Card
 * rendering, meetings and cloud-doc comments (Feishu-only) are out of scope.
 */
export class WecomBridge {
  private readonly deps: WecomBridgeDeps;
  private readonly now: () => number;
  private readonly seen: Set<string> = new Set();
  private readonly dedupMax: number;
  private running = false;
  private stopped = false;
  private readonly runTasks = new Map<string, Set<Promise<void>>>();
  private readonly resetting = new Set<string>();

  constructor(deps: WecomBridgeDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.dedupMax = deps.dedupMax ?? 5000;
  }

  /** Start the transport and attach the frame handler at the transport layer. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.deps.transport.start();
  }

  /** Stop the transport. */
  stop(): void {
    this.running = false;
    this.stopped = true;
    this.deps.transport.stop();
  }

  /**
   * Entry point for every inbound frame from the transport. Public so the
   * transport's `onFrame` can call it; also callable directly from tests.
   */
  async onFrame(frame: WecomFrame): Promise<void> {
    if (this.stopped) return;
    const inbound = classifyInbound(frame);
    if (inbound.kind === 'event') {
      this.handleEvent(inbound.body);
      return;
    }
    if (inbound.kind !== 'message') return;
    const message = inbound.message;
    if (message.isEmpty || this.isSeen(message.msgId)) return;
    await this.handleMessage(message);
  }

  // --- internals -----------------------------------------------------------

  /** Handle an `aibot_event_callback`: a kick suppresses auto-reconnect. */
  private handleEvent(body: Record<string, unknown>): void {
    const event = body.event;
    const kind = String(body.eventtype ?? (event && typeof event === 'object'
      ? (event as Record<string, unknown>).eventtype : event) ?? '').toLowerCase();
    if (KICK_EVENTS.has(kind)) {
      log.warn('wecom', 'kicked by gateway, suppressing reconnect', { eventtype: kind });
      this.deps.transport.markKicked();
    }
  }

  /** Dedup by msgid with a bounded FIFO so the set never grows unbounded. */
  private isSeen(msgId: string): boolean {
    if (!msgId) return false;
    if (this.seen.has(msgId)) return true;
    this.seen.add(msgId);
    if (this.seen.size > this.dedupMax) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }

  /** Map a WeCom message to a scope key so sessions stay per-chat. */
  private scopeId(message: WecomMessage): string {
    return message.chatType === 'group'
      ? `wecom:group:${message.chatId ?? message.fromUserId}`
      : `wecom:dm:${message.fromUserId}`;
  }

  /** Is this sender an owner or admin (allowed to run admin commands). */
  private isAdminUser(message: WecomMessage): boolean {
    const access = this.deps.access;
    if (!access) return false;
    if (access.ownerUserId && access.ownerUserId === message.fromUserId) return true;
    return access.admins.includes(message.fromUserId);
  }

  /** Private-by-default allowlist gate with owner/admin bypass. */
  private decideAccess(message: WecomMessage): AccessDecision {
    const access = this.deps.access;
    if (!access) return this.deny(message);
    if (access.ownerUserId && access.ownerUserId === message.fromUserId) return { ok: true, reason: 'owner' };
    if (access.admins.includes(message.fromUserId)) return { ok: true, reason: 'allowed-admin' };
    if (message.chatType === 'group') {
      return access.allowedChats.includes(message.chatId ?? '')
        ? { ok: true, reason: 'allowed-chat' }
        : { ok: false, reason: 'denied-chat' };
    }
    return access.allowedUsers.includes(message.fromUserId)
      ? { ok: true, reason: 'allowed-user' }
      : { ok: false, reason: 'denied-user' };
  }

  /** Deny for the appropriate chat type when no access config is present. */
  private deny(message: WecomMessage): AccessDecision {
    return message.chatType === 'group'
      ? { ok: false, reason: 'denied-chat' }
      : { ok: false, reason: 'denied-user' };
  }

  /** Run one message through commands or the shared pipeline and reply. */
  private async handleMessage(message: WecomMessage): Promise<void> {
    const access = this.decideAccess(message);
    const scopeId = this.scopeId(message);

    // Commands are intercepted before the access gate for help/status? No —
    // gate first, then commands (admin commands need isAdminUser).
    if (!access.ok) {
      log.info('wecom', 'access denied', { reason: access.reason, from: message.fromUserId });
      return;
    }

    const commandDeps: WecomCommandDeps = {
      scopeId,
      isAdmin: this.isAdminUser(message),
      sessions: this.deps.sessions,
      ...(this.deps.sessionCatalog ? { sessionCatalog: this.deps.sessionCatalog } : {}),
      workspaces: this.deps.workspaces,
      activeRuns: this.deps.activeRuns,
      profile: this.deps.profileConfig,
    };
    if (this.resetting.has(scopeId)) {
      await this.deps.sender.reply(message.reqId, '当前会话正在重置，请稍后重试。');
      return;
    }
    const resetting = /^\/(new|clear|reset)(?:\s|$)/.test(message.text.trim());
    let commandReply: string | undefined;
    if (resetting) {
      this.resetting.add(scopeId);
      const resume = this.deps.activeRuns.pauseNewRuns('wecom session reset');
      try {
        const handle = this.deps.activeRuns.get(scopeId);
        if (handle) {
          handle.interrupted = true;
          await handle.run.stop();
          if (!await handle.run.waitForExit(30_000)) throw new Error('WeCom agent did not exit during reset');
        }
        await Promise.allSettled([...(this.runTasks.get(scopeId) ?? [])]);
        commandReply = await handleWecomCommand(message.text, commandDeps);
        await Promise.all([this.deps.sessions.flush(), this.deps.sessionCatalog?.flush()]);
      } finally {
        this.resetting.delete(scopeId);
        resume();
      }
    } else {
      commandReply = await handleWecomCommand(message.text, commandDeps);
    }
    if (commandReply !== undefined) {
      await this.deps.sender.reply(message.reqId, commandReply);
      return;
    }

    if (this.stopped) return;
    const tasks = this.runTasks.get(scopeId) ?? new Set<Promise<void>>();
    this.runTasks.set(scopeId, tasks);
    const task = this.runMessage(message, scopeId, access);
    tasks.add(task);
    try {
      await task;
    } finally {
      tasks.delete(task);
      if (tasks.size === 0) this.runTasks.delete(scopeId);
    }
  }

  /** Execute an authorized message; scopeId identifies its session and access its policy decision. */
  private async runMessage(message: WecomMessage, scopeId: string, access: AccessDecision): Promise<void> {
    const attachments = await this.buildAttachments(message);
    if (this.stopped || this.resetting.has(scopeId)) return;
    const scope: ScopeContext = {
      source: 'im',
      actorId: message.fromUserId,
      ...(message.chatId ? { chatId: message.chatId } : {}),
    };

    const workspace = await resolveWorkingDirectory(this.deps.workspaces.cwdFor(scopeId) ?? this.deps.profileConfig.workspaces.default ?? '');
    if (!workspace.ok) {
      await this.deps.sender.reply(message.reqId, workspace.userVisible);
      return;
    }
    const outputDir = await createOutputDir(workspace.cwdRealpath);
    // Escape tag delimiters in JSON data so user text cannot forge bridge metadata.
    const context = JSON.stringify({ channel: 'wecom', chatId: message.chatType === 'dm' ? message.fromUserId : message.chatId,
      chatType: message.chatType, senderId: message.fromUserId, botId: this.deps.profileConfig.wecom?.botId, outputDir }).replace(/</g, '\\u003c');
    const userInput = JSON.stringify({ text: message.text || '(用户发送了附件)', attachments }).replace(/</g, '\\u003c');
    const prompt = `<bridge_context>\n${context}\n</bridge_context>\n<user_input>\n${userInput}\n</user_input>`;

    const result = await startRunFlow({
      scopeId,
      scope,
      prompt,
      attachments,
      access,
      capability: this.deps.capability,
      profileConfig: this.deps.profileConfig,
      sessions: this.deps.sessions,
      ...(this.deps.sessionCatalog ? { sessionCatalog: this.deps.sessionCatalog } : {}),
      workspaces: this.deps.workspaces,
      executor: this.deps.executor,
      now: this.now(),
      observability: { profile: 'wecom', agent: this.deps.capability.agentId, source: 'wecom', stage: 'im' },
    });

    if (!result.ok) {
      await this.deps.sender.reply(message.reqId, result.rejectReason.userVisible);
      return;
    }

    const state = await this.streamOrFinalReply(message, result.execution.subscribe(), scopeId, result.policy);
    const target = message.chatType === 'dm' ? message.fromUserId : message.chatId;
    if (target && state.terminal === 'done' && !this.stopped && !this.resetting.has(scopeId)) {
      const delivery = await deliverArtifacts({
        cwd: result.policy.cwdRealpath, outputDir, finalText: state.finalText ?? renderText(state),
        target, sender: this.deps.sender, stopped: () => this.stopped || this.resetting.has(scopeId),
      });
      if (delivery.failed.length && !this.stopped && !this.resetting.has(scopeId)) {
        await this.deps.sender.send(target, `部分文件未能自动回传：\n${delivery.failed.join('\n')}`);
      }
    }
  }

  /** Download inbound media into accepted AgentAttachments. */
  private async buildAttachments(message: WecomMessage): Promise<AgentAttachment[]> {
    if (message.mediaRefs.length === 0 || !this.deps.mediaDir) return [];
    const dir = this.deps.mediaDir;
    await mkdir(dir, { recursive: true });
    const out: AgentAttachment[] = [];
    for (const media of message.mediaRefs) {
      try {
        const bytes = await loadMedia(media.ref, media.type);
        const name = media.ref.filename ?? media.ref.name ?? `${media.type}-${randomUUID().slice(0, 8)}`;
        const suffix = extname(name);
        const path = resolve(dir, `${randomUUID()}${/^\.[a-zA-Z0-9]{1,10}$/.test(suffix) ? suffix : ''}`);
        const local = relative(resolve(dir), path);
        if (local.startsWith('..') || isAbsolute(local)) throw new Error('Unsafe media path');
        await writeFile(path, bytes, { flag: 'wx' });
        out.push({
          kind: media.type,
          requiredness: 'optional',
          decision: 'accepted',
          originalName: name,
          size: bytes.length,
          path,
        });
      } catch (err) {
        log.warn('wecom', 'media download failed', { type: media.type, err: String(err) });
      }
    }
    return out;
  }

  /**
   * Deliver the run output: as native-stream frames when `streaming` is on
   * (with a proactive-send fallback if the stream window expires), else one
   * final markdown reply. Persists the session on the `system` event.
   */
  private async streamOrFinalReply(
    message: WecomMessage,
    events: AsyncIterable<AgentEvent>,
    scopeId: string,
    policy: import('../policy/run-policy').RunPolicyAllow,
  ): Promise<RunState> {
    if (!this.deps.streaming) {
      const state = await this.consumeFinal(events, scopeId, policy);
      const text = state.finalText?.trim() || renderText(state);
      if (text) await this.deps.sender.reply(message.reqId, text);
      return state;
    }

    const startedAt = this.now();
    const streamId = newStreamId();
    let state: RunState = initialState;
    let lastSentContent: string | undefined;
    let expired = false;

    for await (const event of events) {
      recordRunSessionEvent({
        scopeId,
        sessions: this.deps.sessions,
        ...(this.deps.sessionCatalog ? { sessionCatalog: this.deps.sessionCatalog } : {}),
        capability: this.deps.capability,
        policy,
        event,
      });
      state = reduce(state, event);
      // Emit an intermediate frame whenever the visible text grows.
      if (!expired && (event.type === 'text' || event.type === 'final_text')) {
        const content = truncateStreamContent(renderText(state));
        if (content !== lastSentContent) {
          lastSentContent = content;
          const ack = await this.deps.sender.replyStream(message.reqId, streamId, content, false);
          if (classifyStreamAck(ack.errcode) === 'expired') {
            expired = true;
          }
        }
      }
    }

    state = finalizeIfRunning(state);
    const content = truncateStreamContent(state.finalText?.trim() || renderText(state));
    if (!content) return state;
    const tooOld = expired || (this.now() - startedAt) / 1000 > 330;
    const finishAck = tooOld
      ? { errcode: 846608 }
      : await this.deps.sender.replyStream(message.reqId, streamId, content, true);
    if (classifyStreamAck(finishAck.errcode) === 'expired') {
      await this.finalizeViaSend(message, state);
    }
    return state;
  }

  /** Send final text after expiry: DMs use the sender userid; groups use their chatid. */
  private async finalizeViaSend(message: WecomMessage, state: RunState): Promise<void> {
    const text = state.finalText?.trim() || renderText(state);
    if (!text) return;
    const target = message.chatType === 'dm' ? message.fromUserId : message.chatId;
    if (target) {
      const ack = await this.deps.sender.send(target, text);
      if (classifyStreamAck(ack.errcode) !== 'ok') throw new Error(`WeCom fallback send failed: ${ack.errcode}`);
    } else {
      log.warn('wecom', 'stream expired; missing fallback target', { chatId: message.chatId });
    }
  }

  /** Drain the event stream into a RunState without streaming (final reply). */
  private async consumeFinal(
    events: AsyncIterable<AgentEvent>,
    scopeId: string,
    policy: import('../policy/run-policy').RunPolicyAllow,
  ): Promise<RunState> {
    let state: RunState = initialState;
    for await (const event of events) {
      recordRunSessionEvent({
        scopeId,
        sessions: this.deps.sessions,
        ...(this.deps.sessionCatalog ? { sessionCatalog: this.deps.sessionCatalog } : {}),
        capability: this.deps.capability,
        policy,
        event,
      });
      state = reduce(state, event);
    }
    return finalizeIfRunning(state);
  }
}
