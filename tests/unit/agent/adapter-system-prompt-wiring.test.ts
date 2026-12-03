import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import {
  buildBridgeSystemPrompt,
  prefixBridgeSystemPrompt,
} from '../../../src/agent/bridge-system-prompt';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter';
import { CodexAdapter } from '../../../src/agent/codex/adapter';
import { createRuntimeAgent } from '../../../src/runtime/agent-runtime';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { resolve } from 'node:path';

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = 0;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

describe('WeCom adapter routing', () => {
  it.each(['claude', 'codex'] as const)('injects WeCom CLI environment and prompt into %s', async (agentKind) => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const configDir = resolve('wecom-authorized');
    const adapter = createRuntimeAgent(createDefaultProfileConfig({
      agentKind, channelKind: 'wecom',
      wecom: { botId: 'b', secret: 'do-not-inject', cliConfigDir: configDir },
      ...(agentKind === 'codex' ? { codex: { binaryPath: 'codex' } } : {}),
    }), { profileDir: resolve('test-profile'), profile: 'wx' });
    const old = process.env.LARK_CHANNEL;
    process.env.LARK_CHANNEL = '1';
    try {
      adapter.run({ runId: 'wecom', prompt: 'hello', cwd: '/tmp' });
      const [,, options] = spawnMock.spawnProcess.mock.calls[0]!;
      expect(options.detached).toBe(process.platform !== 'win32');
      expect(options.env.WECOM_CLI_CONFIG_DIR).toBe(configDir);
      expect(options.env.WECOM_CHANNEL_PROFILE).toBe('wx');
      expect(options.env.LARK_CHANNEL).toBeUndefined();
      expect(JSON.stringify(options.env)).not.toContain('do-not-inject');
      const args = spawnMock.spawnProcess.mock.calls[0]![1] as string[];
      const prompt = agentKind === 'claude'
        ? readFileSync(args[args.indexOf('--append-system-prompt-file') + 1]!, 'utf8')
        : await readAll(child.stdin);
      expect(prompt).toContain('企业微信桥接运行约定');
      expect(prompt).toContain('wecom-cli auth show --status');
      expect(prompt).not.toContain('LARKSUITE_CLI_CONFIG_DIR');
      child.emit('close', 0);
    } finally {
      if (old === undefined) delete process.env.LARK_CHANNEL;
      else process.env.LARK_CHANNEL = old;
    }
  });
});

describe('ClaudeAdapter system prompt wiring', () => {
  it('passes tool allow and deny rules on fresh and resumed runs', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter({ toolPolicy: {
      allowTools: ['Read', 'Edit'], denyTools: ['Edit(./secret/**)'],
    } });
    adapter.run({ runId: 'fresh', prompt: 'hi', cwd: '/tmp' });
    adapter.run({ runId: 'resume', prompt: 'hi', cwd: '/tmp', sessionId: 'session-1' });
    for (const [, args] of spawnMock.spawnProcess.mock.calls) {
      expect(args).toContain('--tools');
      expect(args.slice(args.indexOf('--tools') + 1, args.indexOf('--disallowedTools')))
        .toEqual(['Read', 'Edit']);
      expect(args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--disallowedTools') + 3))
        .toEqual(['Edit(./secret/**)', 'mcp__*']);
    }
  });

  it('passes an empty whitelist as an empty --tools value', () => {
    spawnMock.spawnProcess.mockReturnValue(fakeChild());
    new ClaudeAdapter({ toolPolicy: { allowTools: [] } })
      .run({ runId: 'empty', prompt: 'hi', cwd: '/tmp' });
    const args = spawnMock.spawnProcess.mock.calls[0]![1] as string[];
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toContain('mcp__*');
  });

  it('finishes reading when a stopped process exited before the stream was consumed', async () => {
    const child = fakeChild();
    child.exitCode = 1;
    spawnMock.spawnProcess.mockReturnValue(child);
    const run = new ClaudeAdapter().run({ runId: 'already-exited', prompt: 'test', cwd: '/tmp' });
    let finished = false;
    const consumed = (async () => { for await (const _event of run.events) { /* drain */ } finished = true; })();
    try {
      await vi.waitFor(() => expect(finished).toBe(true));
      await consumed;
    } finally {
      child.stdout.end();
      child.emit('close', 1);
    }
  });

  it('appends the identity-aware bridge system prompt via a temp file after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    // The prompt goes via stdin, never argv (cmd.exe would mangle it on Windows).
    expect(await readAll(child.stdin)).toBe('hi');
    expect(systemPromptFileContent()).toBe(
      buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(await readAll(child.stdin)).toBe('hi');
    expect(systemPromptFileContent()).toBe(buildBridgeSystemPrompt(undefined));
  });

  function systemPromptFileContent(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    const flagIndex = args.indexOf('--append-system-prompt-file');
    expect(flagIndex).toBeGreaterThan(-1);
    expect(args).not.toContain('--append-system-prompt');
    return readFileSync(args[flagIndex + 1] as string, 'utf8');
  }
});

describe('CodexAdapter system prompt wiring', () => {
  it('loads profile rules from an isolated Codex home when tool policy is enabled', () => {
    spawnMock.spawnProcess.mockReturnValue(fakeChild());
    const profileDir = resolve('test-codex-rules-profile');
    const profile = createDefaultProfileConfig({
      agentKind: 'codex', channelKind: 'wecom',
      wecom: { botId: 'b', secret: 's' },
      codex: { binaryPath: 'codex', inheritCodexHome: false },
      toolPolicy: { codex: { nativeRules: true } },
    });
    createRuntimeAgent(profile, { profileDir }).run({ runId: 'r', prompt: 'hi', cwd: '/tmp' });
    const [, args, options] = spawnMock.spawnProcess.mock.calls[0]!;
    expect(args).not.toContain('--ignore-rules');
    expect(options.env.CODEX_HOME).toBe(resolve(profileDir, 'codex-home'));
  });

  function codexAdapter(): CodexAdapter {
    return new CodexAdapter({
      binary: '/usr/local/bin/codex',
      profileStateDir: '/tmp/codex-profile',
    });
  }

  it('prefixes stdin with the identity-aware bridge system prompt after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = codexAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    const stdin = await readAll(child.stdin);
    expect(stdin).toBe(
      prefixBridgeSystemPrompt('hi', { openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = codexAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    const stdin = await readAll(child.stdin);
    expect(stdin).toBe(prefixBridgeSystemPrompt('hi', undefined));
  });
});

async function readAll(stream: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
