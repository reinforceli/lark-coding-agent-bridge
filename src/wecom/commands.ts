import type { ActiveRuns } from '../bot/active-runs';
import type { ProfileConfig } from '../config/profile-schema';
import { log } from '../core/logger';
import { resolveWorkingDirectory } from '../policy/workspace';
import type { SessionStore } from '../session/store';
import type { SessionCatalog } from '../session/catalog';
import type { WorkspaceStore } from '../workspace/store';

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
}

/** Command help text (also the `/help` reply). */
const HELP = [
  '可用命令：',
  '/help — 显示本帮助',
  '/new — 结束当前会话，开始新会话',
  '/stop — 中断当前正在运行的任务',
  '/status — 查看当前会话状态（agent / 工作目录）',
  '/cd <绝对路径> — 切换本会话的工作目录（仅管理员）',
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

  switch (name) {
    case 'help':
    case 'start':
    case '帮助':
      return HELP;
    case 'new':
    case 'clear':
    case 'reset': {
      deps.sessions.clear(deps.scopeId);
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
    case 'status': {
      const cwd = deps.workspaces.cwdFor(deps.scopeId) ?? deps.profile.workspaces.default ?? '(默认)';
      return [
        `agent: ${deps.profile.agentKind}`,
        `工作目录: ${cwd}`,
        `会话: ${deps.scopeId}`,
      ].join('\n');
    }
    case 'cd': {
      if (!deps.isAdmin) return '只有管理员可以切换工作目录（/cd）。';
      if (!arg) return '用法：/cd <绝对路径>';
      const resolved = await resolveWorkingDirectory(arg);
      if (!resolved.ok) return `无法切换到该目录：${resolved.userVisible}`;
      deps.workspaces.setCwd(deps.scopeId, resolved.cwdRealpath);
      return `已切换工作目录：${resolved.cwdRealpath}`;
    }
    default:
      return `未知命令：/${name}\n\n${HELP}`;
  }
}
