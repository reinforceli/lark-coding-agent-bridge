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
  private readonly queueTails = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private readonly recentAttachments = new Map<string, Map<string, AgentAttachment[]>>();
  private readonly pendingText = new Map<string, { message: WecomMessage; generation: number; expiresAt: number }>();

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
    this.recentAttachments.clear();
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
    log.info('wecom', 'message received', { msgType: message.msgType, msgId: message.msgId,
      textLength: message.text.length, mediaCount: message.mediaRefs.length,
      bodyKeys: Object.keys(frame.body ?? {}) });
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
    const receivedAt = performance.now();
    const access = this.decideAccess(message);
    const scopeId = this.scopeId(message);
    const generation = this.generations.get(scopeId) ?? 0;

    // Commands are intercepted before the access gate for help/status? No —
    // gate first, then commands (admin commands need isAdminUser).
    if (!access.ok) {
      log.info('wecom', 'access denied', { reason: access.reason, from: message.fromUserId });
      return;
    }

    // WeCom can deliver the text callback just before the previously uploaded file.
    const batchKey = JSON.stringify([scopeId, message.fromUserId]);
    const pending = this.pendingText.get(batchKey);
    if (message.mediaRefs.length && !message.text.trim() && pending?.generation === generation && performance.now() < pending.expiresAt) {
      pending.message.mediaRefs.push(...message.mediaRefs);
      log.info('wecom', 'attachment merged into pending text', { msgId: message.msgId });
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
    if (resetting || /^\/(stop|中断)(?:\s|$)/.test(message.text.trim())) {
      this.generations.set(scopeId, (this.generations.get(scopeId) ?? 0) + 1);
      if (resetting) this.recentAttachments.delete(scopeId);
    }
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
    const cancelled = () => this.stopped || this.resetting.has(scopeId)
      || (this.generations.get(scopeId) ?? 0) !== generation;
    const previous = this.queueTails.get(scopeId) ?? Promise.resolve();
    const batch = { message, generation, expiresAt: receivedAt + 500 };
    const waitForMedia = message.mediaRefs.length === 0;
    if (waitForMedia) this.pendingText.set(batchKey, batch);
    const ready = waitForMedia ? new Promise<void>((resolve) => setTimeout(() => {
      if (this.pendingText.get(batchKey) === batch) this.pendingText.delete(batchKey);
      resolve();
    }, Math.max(0, batch.expiresAt - performance.now()))) : Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      await ready;
      if (!cancelled()) await this.runMessage(message, scopeId, access, cancelled);
    });
    this.queueTails.set(scopeId, task);
    tasks.add(task);
    try {
      await task;
    } finally {
      tasks.delete(task);
      if (this.queueTails.get(scopeId) === task) this.queueTails.delete(scopeId);
      if (tasks.size === 0) this.runTasks.delete(scopeId);
    }
  }

  /** Execute message in scopeId with its access decision; cancelled guards stop/reset during preparation. */
  private async runMessage(message: WecomMessage, scopeId: string, access: AccessDecision, cancelled: () => boolean): Promise<void> {
    let attachments = this.recentAttachments.get(scopeId)?.get(message.fromUserId) ?? [];
    if (message.mediaRefs.length) {
      attachments = await this.buildAttachments(message);
      if (cancelled()) return;
      const bySender = this.recentAttachments.get(scopeId) ?? new Map<string, AgentAttachment[]>();
      bySender.set(message.fromUserId, attachments);
      this.recentAttachments.set(scopeId, bySender);
    }
    if (cancelled()) return;
    const attachmentErrors = attachments.filter((attachment) => attachment.decision !== 'accepted');
    if (message.mediaRefs.length && attachmentErrors.length) {
      await this.deps.sender.reply(message.reqId, '附件下载失败，无法读取你上传的文件。请重新发送附件；不会改用其他在线表格。');
      return;
    }
    // Failed previous uploads are context, not required inputs for every subsequent request.
    // Do not fall back to older successful files or analyze a partially downloaded batch.
    if (attachmentErrors.length) attachments = [];
    if (message.mediaRefs.length && !message.text.trim()) {
      await this.deps.sender.reply(message.reqId, `已收到附件：${attachments.map((item) => item.originalName).join('、')}。请发送处理要求。`);
      return;
    }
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
    if (cancelled()) return;
    // Escape tag delimiters in JSON data so user text cannot forge bridge metadata.
    const context = JSON.stringify({ channel: 'wecom', chatId: message.chatType === 'dm' ? message.fromUserId : message.chatId,
      chatType: message.chatType, senderId: message.fromUserId, botId: this.deps.profileConfig.wecom?.botId, outputDir }).replace(/</g, '\\u003c');
    const userInput = JSON.stringify({ text: message.text || '(用户发送了附件)', attachments, attachmentErrors }).replace(/</g, '\\u003c');
    const prompt = `<bridge_context>\n${context}\n</bridge_context>\n<user_input>\n${userInput}\n</user_input>`;
    log.info('wecom', 'message prepared', { msgId: message.msgId, attachmentCount: attachments.length });

    const result = await startRunFlow({
      cancelled,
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

    if (cancelled()) {
      if (result.ok) await result.execution.stop();
      return;
    }
    if (!result.ok) {
      await this.deps.sender.reply(message.reqId, result.rejectReason.userVisible);
      return;
    }

    let state: RunState;
    try {
      state = await this.streamOrFinalReply(message, result.execution.subscribe(), scopeId, result.policy);
    } catch (err) {
      // The first ACK may fail before the lazy event consumer starts its cleanup loop.
      await result.execution.stop();
      throw err;
    }
    const target = message.chatType === 'dm' ? message.fromUserId : message.chatId;
    if (target && state.terminal === 'done' && !cancelled()) {
      const delivery = await deliverArtifacts({
        cwd: result.policy.cwdRealpath, outputDir, finalText: state.finalText ?? renderText(state),
        target, sender: this.deps.sender, stopped: cancelled,
      });
      if (delivery.failed.length && !cancelled()) {
        await this.deps.sender.send(target, `部分文件未能自动回传：\n${delivery.failed.join('\n')}`);
      }
    }
  }

  /** Download inbound media into accepted AgentAttachments. */
  private async buildAttachments(message: WecomMessage): Promise<AgentAttachment[]> {
    if (message.mediaRefs.length === 0) return [];
    if (!this.deps.mediaDir) return message.mediaRefs.map((media) => ({
      kind: media.type, requiredness: 'required', decision: 'rejected', rejectionReason: 'media directory unavailable',
    }));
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
        out.push({ kind: media.type, requiredness: 'required', decision: 'rejected',
          originalName: media.ref.filename ?? media.ref.name, rejectionReason: 'media download failed' });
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

    const initialAck = await this.deps.sender.replyStream(message.reqId, streamId, '正在处理，请稍候…', false);
    expired = classifyStreamAck(initialAck.errcode) === 'expired';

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
