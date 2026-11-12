import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { RunExecution } from '../../../src/runtime/run-executor.js';
import { initialState, reduce } from '../../../src/card/run-state.js';
import { renderWecomOutput, watchWecomRun } from '../../../src/wecom/run-output.js';

afterEach(() => vi.useRealTimers());

/** Adapt events and a stop stub into a managed execution for idle tests. */
function execution(events: AsyncIterable<AgentEvent>, stop = vi.fn(async () => {})): RunExecution {
  return { subscribe: () => events, stop } as unknown as RunExecution;
}

describe('WeCom output preferences and idle watchdog', () => {
  it('stops an idle run and emits timeout, not failure', async () => {
    vi.useFakeTimers();
    const next = new Promise<IteratorResult<AgentEvent>>(() => {});
    const source = { [Symbol.asyncIterator]: () => ({ next: () => next, return: async () => ({ done: true as const, value: undefined }) }) };
    const run = execution(source);
    const events = watchWecomRun(run, 1);
    const pending = events.next();
    await vi.advanceTimersByTimeAsync(60000);
    expect(await pending).toEqual({ done: false, value: { type: 'done', terminationReason: 'timeout' } });
    expect(run.stop).toHaveBeenCalledOnce();
    await events.return(undefined);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('pauses the watchdog for a tool then re-arms it after its result', async () => {
    vi.useFakeTimers();
    let release!: (event: IteratorResult<AgentEvent>) => void;
    let call = 0;
    const source = { [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<AgentEvent>> => ++call === 1 ? Promise.resolve({ done: false, value: { type: 'tool_use', id: 'tool', name: 'Bash', input: {} } }) : new Promise((resolve) => { release = resolve; }),
      return: async () => ({ done: true as const, value: undefined }),
    }) };
    const run = execution(source);
    const events = watchWecomRun(run, 1);
    await events.next();
    const toolPending = events.next();
    await vi.advanceTimersByTimeAsync(120000);
    expect(run.stop).not.toHaveBeenCalled();
    release({ done: false, value: { type: 'tool_result', id: 'tool', output: 'done', isError: false } });
    await toolPending;
    const idlePending = events.next();
    await vi.advanceTimersByTimeAsync(60000);
    expect((await idlePending).value).toMatchObject({ terminationReason: 'timeout' });
    await events.return(undefined);
  });

  it('preserves a real stop failure', async () => {
    vi.useFakeTimers();
    const source = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<AgentEvent>>(() => {}), return: async () => ({ done: true as const, value: undefined }) }) };
    const run = execution(source, vi.fn(async () => { throw new Error('cannot stop'); }));
    const pending = expect(watchWecomRun(run, 1).next()).rejects.toThrow('cannot stop');
    await vi.advanceTimersByTimeAsync(60000);
    await pending;
  });

  it('renders tool visibility and reasoning modes without dropping terminal status', () => {
    let state = reduce(initialState, { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'echo hello' } });
    state = reduce(state, { type: 'thinking', delta: 'summary'.repeat(100) });
    state = reduce(state, { type: 'done', terminationReason: 'interrupted' });
    const hidden = renderWecomOutput(state, { showToolCalls: false, cotMessages: 'off' });
    expect(hidden).not.toContain('Bash'); expect(hidden).not.toContain('summary'); expect(hidden).toContain('中断');
    expect(renderWecomOutput(state, { showToolCalls: true, cotMessages: 'brief' })).toContain('Bash');
    expect(renderWecomOutput(state, { cotMessages: 'detailed' }).length).toBeGreaterThan(renderWecomOutput(state, { cotMessages: 'brief' }).length);
  });
});
