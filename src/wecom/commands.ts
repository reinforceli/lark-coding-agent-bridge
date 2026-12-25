import type { ActiveRuns } from '../bot/active-runs';
import type { ProfileConfig } from '../config/profile-schema';
import { log } from '../core/logger';
import type { SessionStore } from '../session/store';
import type { SessionCatalog } from '../session/catalog';
import type { WorkspaceStore } from '../workspace/store';
import type { WecomManagement } from './management';
import { handleManagementCommand } from './management-commands';

/**
 * Dependencies for the WeCom command layer. Deliberately minimal and platform-
 * agnostic: it drives the same stores/`ActiveRuns` the run pipeline uses, but
 * renders plain text (WeCom Smart Robot has no interactive card forms here).
 */
export interface WecomCommandDeps {
  /** Session scope key for the current chat (see WecomBridge.scopeId). */
  scopeId: string;
  /** Whether the sender is an owner/admin (for gated commands like /cd). */
  isAdmin: boolean;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  profile: ProfileConfig;
  management?: WecomManagement;
  senderId?: string;
  chatId?: string;
  chatType?: 'dm' | 'group';
  connected?: boolean;
  queued?: number;
  /** Reset the scope after input validation, draining old runs before mutation. */
  resetScope?: () => Promise<void>;
  /** Schedule lifecycle work only after the command response has been delivered. */
  afterReply?: (action: 'exit' | 'reconnect') => void;
}

/** Command help text (also the `/help` reply). */
const HELP = [
  '可用命令：',
  '/help — 显示本帮助',
  '/new — 结束当前会话，开始新会话',
  '/stop — 中断当前正在运行的任务',
  '/status — 查看当前会话状态（agent / 工作目录）',
  '/cd <绝对路径> — 切换本会话的工作目录（仅管理员）',
  '/ws list|save <名称>|use <名称>|remove <名称> — 工作区别名（管理员）',
  '/resume [1-20] / /resume use <令牌> — 私聊恢复兼容会话',
  '/invite resume / /remove resume — 管理员开启或关闭本群恢复权限',
  '/resume use <原始会话ID> — 恢复已归属本群的会话',
  '/timeout [1-120|off|default] — 当前会话空闲超时（分钟）',
  '/config [set <配置项> <值>|reset <配置项>] — 配置（管理员）',
  '/invite user|admin <userid或@姓名> / /remove user|admin <userid或@姓名> — 访问管理（管理员）',
  '/invite group / /remove group — 当前群授权（管理员）',
  '/invite all group — 放行已知群，不代表全部已加入群（管理员）',
  '/ps / /exit <id|#1> — 仅管理当前 profile（管理员）',
  '/reconnect / /doctor [描述] — 重连 / 诊断（管理员）',
].join('\n');

/**
 * Handle a leading-slash command. Returns the reply text when `text` is a
 * command, or `undefined` when it is ordinary prose (caller proceeds to the
 * agent run). Unknown commands return a short hint so the user learns the set.
 */
export async function handleWecomCommand(text: string, deps: WecomCommandDeps): Promise<string | undefined> {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return undefined;

  const [name, ...rest] = trimmed.slice(1).split(/\s+/);
  const arg = rest.join(' ').trim();
  if (['config', 'invite', 'remove', 'ws', 'cd', 'ps', 'exit', 'reconnect', 'doctor'].includes(name ?? '') && !deps.isAdmin) {
    return `只有管理员可以执行 /${name}。`;
  }
  const managed = await handleManagementCommand(name ?? '', arg, deps);
  if (managed !== undefined) return managed;

  switch (name) {
    case 'help':
    case 'start':
    case '帮助':
      return HELP;
    case 'new':
    case 'clear':
    case 'reset': {
      await deps.resetScope?.();
      deps.sessions.clear(deps.scopeId);
      deps.sessions.clearIdleTimeoutOverride(deps.scopeId);
      for (const entry of deps.sessionCatalog?.entries() ?? []) {
        if (entry.scopeId === deps.scopeId) deps.sessionCatalog?.archiveActive(entry);
      }
      return '已开始新会话。';
    }
    case 'stop':
    case '中断': {
      const handle = deps.activeRuns.get(deps.scopeId);
      if (!handle) return '当前没有正在运行的任务。';
      handle.interrupted = true;
      try {
        await handle.run.stop();
        if (!await handle.run.waitForExit(30_000)) return '任务尚未退出，请稍后查看状态。';
        deps.activeRuns.unregister(deps.scopeId, handle.run);
        return '已中断当前运行。';
      } catch (err) {
        log.fail('wecom', err, { step: 'stop' });
        return '停止任务失败，无法确认进程已退出，请检查宿主机日志。';
      }
    }
    default:
      return `未知命令：/${name}\n\n${HELP}`;
  }
}
