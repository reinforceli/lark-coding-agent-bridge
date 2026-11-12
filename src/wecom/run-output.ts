import type { AgentEvent } from '../agent/types';
import type { RunExecution } from '../runtime/run-executor';
import type { RunState } from '../card/run-state';
import { renderText } from '../card/text-renderer';
import type { ProfileConfig } from '../config/profile-schema';

/** Consume execution with an idle timer; minutes=0 disables it and active tools suspend it. */
export async function* watchWecomRun(execution: RunExecution, minutes: number): AsyncGenerator<AgentEvent> {
  const iterator = execution.subscribe()[Symbol.asyncIterator]();
  const tools = new Set<string>();
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = Symbol('idle');
      const timeout = new Promise<typeof idle>((resolve) => {
        if (minutes > 0 && tools.size === 0) timer = setTimeout(() => resolve(idle), minutes * 60000);
      });
      let next: IteratorResult<AgentEvent> | typeof idle;
      try { next = await Promise.race([iterator.next(), timeout]); }
      finally { if (timer) clearTimeout(timer); }
      if (next === idle) {
        await execution.stop();
        yield { type: 'done', terminationReason: 'timeout' };
        return;
      }
      if (next.done) return;
      const event = next.value;
      if (event.type === 'tool_use') tools.add(event.id);
      if (event.type === 'tool_result') tools.delete(event.id);
      yield event;
      if (event.type === 'done' || event.type === 'error') return;
    }
  } finally { await iterator.return?.(); }
}

/** Render state with a per-run preference snapshot, preserving terminal status and final text. */
export function renderWecomOutput(state: RunState, preferences: ProfileConfig['preferences']): string {
  const visible = { ...state, blocks: preferences.showToolCalls === false ? state.blocks.filter((block) => block.kind !== 'tool') : state.blocks };
  const text = state.terminal === 'done' && state.finalText?.trim() ? state.finalText.trim() : renderText(visible);
  const reasoning = state.reasoning.content.trim();
  const mode = preferences.cotMessages ?? 'off';
  if (!reasoning || mode === 'off') return text;
  const shown = mode === 'brief' ? reasoning.slice(0, 240) : reasoning;
  return `思考摘要：\n${shown}\n\n${text}`;
}
