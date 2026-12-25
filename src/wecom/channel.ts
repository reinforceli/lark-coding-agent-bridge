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
import { evaluateRunPolicy } from '../policy/run-policy';
import type { RunExecutor } from '../runtime/run-executor';
import type { ActiveRuns } from '../bot/active-runs';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { ProfileConfig } from '../config/profile-schema';
import type { WorkspaceStore } from '../workspace/store';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import { rememberGroupSession } from '../session/group-resume';
import { classifyInbound, type WecomMessage } from './normalize';
import { loadMedia } from './media';
import type { WecomSender } from './outbound';
import { classifyStreamAck, newStreamId, truncateStreamContent } from './streaming';
import type { WecomFrame } from './protocol';
import type { WecomTransport } from './transport';
import { handleWecomCommand, type WecomCommandDeps } from './commands';
import { resolveWorkingDirectory } from '../policy/workspace';
import { createOutputDir, deliverArtifacts } from './artifacts';
import type { WecomManagement } from './management';
import { getMessageReplyMode } from '../config/schema';
import { watchWecomRun, renderWecomOutput } from './run-output';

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
  management?: WecomManagement;
  dynamicPreferences?: boolean;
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
  private lifecyclePending = false;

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
    const rawText = (frame.body?.text as { content?: unknown } | undefined)?.content;
    log.info('wecom', 'message received', { msgType: message.msgType, msgId: message.msgId,
      rawTextLength: typeof rawText === 'string' ? rawText.length : 0,
      textLength: message.text.length, mediaCount: message.mediaRefs.length,
      bodyKeys: Object.keys(frame.body ?? {}) });
    if (message.isEmpty || this.isSeen(message.msgId)) return;
    await this.handleMessage(message);
  }

  // --- internals -----------------------------------------------------------

  /** Resolve live access settings after a successful profile update. */
  private currentAccess(): WecomAccess | undefined {
    if (!this.deps.management) return this.deps.access;
    return { ...this.deps.profileConfig.access, ownerUserId: this.deps.profileConfig.wecom?.ownerUserId };
  }

  /** Cancel and drain scopeId before commands replace its workspace or session. */
  private async resetScope(scopeId: string): Promise<void> {
    if (this.resetting.has(scopeId)) throw new Error('当前会话正在重置');
    this.resetting.add(scopeId);
    this.generations.set(scopeId, (this.generations.get(scopeId) ?? 0) + 1);
    this.recentAttachments.delete(scopeId);
    const resume = this.deps.activeRuns.pauseNewRuns('wecom session reset');
    try {
      const handle = this.deps.activeRuns.get(scopeId);
      if (handle) {
        handle.interrupted = true;
        await handle.run.stop();
        if (!await handle.run.waitForExit(30000)) throw new Error('WeCom agent did not exit during reset');
      }
      await Promise.allSettled([...(this.runTasks.get(scopeId) ?? [])]);
    } finally {
      this.resetting.delete(scopeId);
      resume();
    }
  }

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
    const access = this.currentAccess();
    if (!access) return false;
    if (access.ownerUserId && access.ownerUserId === message.fromUserId) return true;
    return access.admins.includes(message.fromUserId);
  }

  /** Private-by-default allowlist gate with owner/admin bypass. */
  private decideAccess(message: WecomMessage): AccessDecision {
    const access = this.currentAccess();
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
    if (/^\/claim-owner(?:\s|$)/.test(message.text.trim())) {
      if (message.chatType !== 'dm') {
        await this.deps.sender.reply(message.reqId, '创建者绑定仅限私聊，请勿在群里发送绑定码。');
        return;
      }
      const bound = await this.deps.management?.claimOwner(message.text.trim().slice('/claim-owner'.length).trim(), message.fromUserId);
      await this.deps.sender.reply(message.reqId, bound ? '创建者身份已绑定，你现在默认拥有管理员权限，可使用 /config 和 /invite。' : '绑定码无效、已过期或所有者已绑定。请在宿主机生成新的绑定码。');
      return;
    }
    if (this.lifecyclePending) {
      await this.deps.sender.reply(message.reqId, '当前实例正在关闭或重连，请稍后重试。');
      return;
    }
    if (message.chatType === 'group' && message.chatId) {
      await this.deps.management?.rememberGroup(message.chatId).catch((error) => log.fail('wecom', error, { step: 'remember-group' }));
    }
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

    let afterReply: 'exit' | 'reconnect' | undefined;
    const commandDeps: WecomCommandDeps = {
      scopeId,
      isAdmin: this.isAdminUser(message),
      sessions: this.deps.sessions,
      ...(this.deps.sessionCatalog ? { sessionCatalog: this.deps.sessionCatalog } : {}),
      workspaces: this.deps.workspaces,
      activeRuns: this.deps.activeRuns,
      profile: this.deps.profileConfig,
      management: this.deps.management,
      senderId: message.fromUserId, chatId: message.chatId, chatType: message.chatType,
      connected: this.deps.transport.isReady?.() ?? this.running,
      queued: this.runTasks.get(scopeId)?.size ?? 0,
      resetScope: () => this.resetScope(scopeId),
      afterReply: (action) => { afterReply = action; },
    };
    if (this.resetting.has(scopeId)) {
      await this.deps.sender.reply(message.reqId, '当前会话正在重置，请稍后重试。');
      return;
    }
    if (/^\/(stop|中断)(?:\s|$)/.test(message.text.trim())) {
      this.generations.set(scopeId, (this.generations.get(scopeId) ?? 0) + 1);
    }
    let commandReply: string | undefined;
    try {
      commandReply = await handleWecomCommand(message.text, commandDeps);
    } catch (error) {
      log.fail('wecom', error, { step: 'command' });
      commandReply = error instanceof Error && error.message.startsWith('配置值无效：') ? error.message : '命令执行失败，未确认修改成功，请检查宿主机日志。';
    }
    if (commandReply !== undefined) {
      await this.deps.sender.reply(message.reqId, commandReply);
      await Promise.all([this.deps.sessions.flush(), this.deps.sessionCatalog?.flush(), this.deps.workspaces.flush()]);
      if (afterReply && this.deps.management?.lifecycle && !this.lifecyclePending) {
        this.lifecyclePending = true;
        const action = afterReply;
        const target = message.chatId ?? message.fromUserId;
        setTimeout(() => {
          void this.deps.management!.lifecycle!(action, target).catch(async (error) => {
            log.fail('wecom', error, { step: action });
            this.lifecyclePending = false;
            await this.deps.sender.send(target, '关闭或重连失败，请检查宿主机日志；未确认停止成功。').catch(() => {});
          });
        }, 0);
      }
      return;
    }

    if (this.stopped) return;
    const tasks = this.runTasks.get(scopeId) ?? new Set<Promise<void>>();
    this.runTasks.set(scopeId, tasks);
    const cancelled = () => this.stopped || this.resetting.has(scopeId)
      || (this.generations.get(scopeId) ?? 0) !== generation || !this.decideAccess(message).ok;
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
      const latestAccess = this.decideAccess(message);
      if (!cancelled() && latestAccess.ok) await this.runMessage(message, scopeId, latestAccess, cancelled);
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
    if (message.chatType === 'group' && attachments.length === 0
      && !/https?:\/\/\S+/i.test(message.text)
      && /(?:这|该)(?:个|份|张)?(?:文件|附件|表格)|刚上传的(?:文件|附件)/i.test(message.text)) {
      await this.deps.sender.reply(message.reqId,
        '收到你的提问，但企业微信没有把群聊中的文件内容传给机器人，当前无法读取这份文件。请在机器人私聊中上传原文件，或提供机器人有权限访问的在线表格、微盘链接。');
      return;
    }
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

    const runProfile = structuredClone(this.deps.profileConfig);
    const result = await startRunFlow({
      cancelled,
      scopeId,
      scope,
      prompt,
      attachments,
      access,
      capability: this.deps.capability,
      profileConfig: runProfile,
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

    const preferences = { ...runProfile.preferences };
    // History compatibility excludes this turn's attachment shape, but keeps cwd and permission policy.
    const historyPolicy = evaluateRunPolicy({ scope, prompt: '', attachments: [], requestedCwd: result.policy.cwdRealpath,
      cwdRealpath: result.policy.cwdRealpath, access, capability: this.deps.capability, profileConfig: runProfile, now: this.now(),
      codexHome: runProfile.codex?.codexHome, inheritCodexHome: runProfile.codex?.inheritCodexHome });
    const historyFingerprint = historyPolicy.ok ? historyPolicy.policyFingerprint : result.policy.policyFingerprint;
    const idleMinutes = this.deps.sessions.getIdleTimeoutMinutes(scopeId) ?? preferences.runIdleTimeoutMinutes ?? 0;
    const streaming = this.deps.dynamicPreferences
      ? getMessageReplyMode({ accounts: this.deps.profileConfig.accounts, preferences }) !== 'text' : Boolean(this.deps.streaming);
    let state: RunState;
    try {
      const events = watchWecomRun(result.execution, idleMinutes);
      const configPath = this.deps.management?.configPath;
      const source = !result.resumeFrom && message.chatType === 'group' && message.chatId && configPath
        ? this.recordGroupEvents(events, configPath, message.chatId) : events;
      state = await this.streamOrFinalReply(message, source, scopeId, result.policy, preferences, idleMinutes, streaming, historyFingerprint);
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
    preferences: ProfileConfig['preferences'],
    idleMinutes: number,
    streaming: boolean,
    historyFingerprint: string,
  ): Promise<RunState> {
    if (!streaming) {
      const state = await this.consumeFinal(events, scopeId, policy, historyFingerprint);
      if (state.terminal === 'idle_timeout') state.idleTimeoutMinutes = idleMinutes;
      const text = renderWecomOutput(state, preferences);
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
      if (event.type === 'system' || event.type === 'done') {
        const entry = this.deps.sessionCatalog?.activeFor({ scopeId, agentId: this.deps.capability.agentId, cwdRealpath: policy.cwdRealpath, policyFingerprint: policy.policyFingerprint });
        if (entry) await this.deps.management?.rememberSession({ ...entry, policyFingerprint: historyFingerprint });
      }
      state = reduce(state, event);
      if (state.terminal === 'idle_timeout') state.idleTimeoutMinutes = idleMinutes;
      // Emit an intermediate frame whenever the visible text grows.
      if (!expired && (event.type === 'text' || event.type === 'final_text' || event.type === 'tool_use' || event.type === 'tool_result' || event.type === 'thinking')) {
        const content = truncateStreamContent(renderWecomOutput(state, preferences));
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
    const content = truncateStreamContent(renderWecomOutput(state, preferences));
    if (!content) return state;
    const tooOld = expired || (this.now() - startedAt) / 1000 > 330;
    const finishAck = tooOld
      ? { errcode: 846608 }
      : await this.deps.sender.replyStream(message.reqId, streamId, content, true);
    if (classifyStreamAck(finishAck.errcode) === 'expired') {
      await this.finalizeViaSend(message, state, preferences);
    }
    return state;
  }

  /** Send final text after expiry: DMs use the sender userid; groups use their chatid. */
  private async finalizeViaSend(message: WecomMessage, state: RunState, preferences: ProfileConfig['preferences']): Promise<void> {
    const text = renderWecomOutput(state, preferences);
    if (!text) return;
    const target = message.chatType === 'dm' ? message.fromUserId : message.chatId;
    if (target) {
      const ack = await this.deps.sender.send(target, text);
      if (classifyStreamAck(ack.errcode) !== 'ok') throw new Error(`WeCom fallback send failed: ${ack.errcode}`);
    } else {
      log.warn('wecom', 'stream expired; missing fallback target', { chatId: message.chatId });
    }
  }

  /** @param events 新会话事件流 @param configPath 全局配置 @param chatId 实际来源群 */
  private async *recordGroupEvents(events: AsyncIterable<AgentEvent>, configPath: string, chatId: string) {
    const kind = this.deps.capability.agentId;
    for await (const event of events) {
      if (event.type === 'system') {
        const id = kind === 'codex' ? event.threadId : event.sessionId;
        if (id) await rememberGroupSession({ configPath, channel: 'wecom', chatId }, kind, id)
          .catch(err => log.fail('group-session', err));
      }
      yield event;
    }
  }

  /** Drain the event stream into a RunState without streaming (final reply). */
  private async consumeFinal(
    events: AsyncIterable<AgentEvent>,
    scopeId: string,
    policy: import('../policy/run-policy').RunPolicyAllow,
    historyFingerprint: string,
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
      if (event.type === 'system' || event.type === 'done') {
        const entry = this.deps.sessionCatalog?.activeFor({ scopeId, agentId: this.deps.capability.agentId, cwdRealpath: policy.cwdRealpath, policyFingerprint: policy.policyFingerprint });
        if (entry) await this.deps.management?.rememberSession({ ...entry, policyFingerprint: historyFingerprint });
      }
      state = reduce(state, event);
    }
    return finalizeIfRunning(state);
  }
}
