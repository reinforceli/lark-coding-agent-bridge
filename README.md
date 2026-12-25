# lark-channel-bridge

A lightweight bot that bridges Feishu / Lark messenger with your local Claude Code or Codex CLI. Run one command, scan a QR code to bind a PersonalAgent app, and talk to your local coding agent from chat.

[中文 README](./README.zh.md)

For a product walkthrough, see the [Feishu document](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e).

## What it does

- Forwards Feishu / Lark messages to local Claude Code or Codex CLI. Send a DM directly, or `@bot` in a group.
- **Streaming card**: text replies and tool calls update on one Lark card in real time.
- **COT process messages**: optionally send a process message with agent progress text and tool calls, then send the final answer separately.
- **Session continuity**: each chat, topic, or document comment thread keeps its own session.
- **Queueing and batching**: messages sent in quick succession are handled together; messages sent during a run are queued for the next turn, while commands like `/new`, `/cd`, `/ws use`, and `/stop` can interrupt the current task.
- **Multiple workspaces**: use `/cd` to switch the current project, and `/ws` to save and reuse common project directories.
- **Images and files**: send them to the bot directly, and the bridge downloads them locally for the agent.
- **Interactive cards**: `/help`, `/ws list`, and `/status` return cards with clickable buttons.

## Prerequisites

- Node.js **>= 20.12.0**
- At least one local agent installed and logged in:
  - Claude Code: `claude`, see https://docs.anthropic.com/en/docs/claude-code/quickstart
  - Codex CLI: `codex`, see https://developers.openai.com/codex/cli
- A Feishu / Lark **PersonalAgent** app. The first-run QR wizard can create and bind one for you.

## Install

```bash
npm i -g lark-channel-bridge
# or
pnpm add -g lark-channel-bridge
```

## First run

```bash
lark-channel-bridge run
```

The first run opens a QR-code wizard:

1. A QR code renders in your terminal.
2. Scan it with the Feishu / Lark app.
3. Pick or create a PersonalAgent app.
4. If prompted, choose which agent to initialize.
5. Config is written to `~/.lark-channel/config.json`.

You do not need to choose a project directory up front. The bridge creates a profile-managed default working directory; after startup, send `/cd <path>` in Feishu / Lark to switch to a real project.

If you already have a PersonalAgent app, pass `--app-id` during initialization to skip app creation. The command prompts for the App Secret.

```bash
lark-channel-bridge run --app-id cli_xxx
# or initialize and start the background service directly
lark-channel-bridge start --app-id cli_xxx
```

For Lark global apps, add `--tenant lark`.

## Background service

Use `run` for first-run setup and foreground debugging. After the bot can send and receive messages, stop the foreground process with `Ctrl-C`, then use an OS-managed service for background operation:

```bash
lark-channel-bridge start
lark-channel-bridge status
lark-channel-bridge stop
```

Install globally before using service commands. The daemon's launchd plist / systemd unit / Windows task records the bridge CLI path; if that path comes from an npm temp cache through `npx`, the daemon can break when the cache is cleaned. `run` is fine through `npx` as a one-shot foreground process.

Service commands install a per-profile service:

```bash
lark-channel-bridge start [--profile <name>]
lark-channel-bridge stop [--profile <name>]
lark-channel-bridge restart [--profile <name>]
lark-channel-bridge status [--profile <name>]
lark-channel-bridge unregister [--profile <name>]
```

Platform mapping:
- **macOS**: launchd user agent `ai.lark-channel-bridge.bot.<profile>`
- **Linux**: systemd user unit `lark-channel-bridge.bot.<profile>.service`
- **Windows**: Task Scheduler task `LarkChannelBridge.Bot.<profile>`, launched through a `.cmd` wrapper

Daemon logs are under `~/.lark-channel/profiles/<profile>/logs/daemon/`.

### Multiple profiles: Claude and Codex

By default, the bridge starts with the currently selected profile. Use `profile use <name>` to change it. Each profile keeps its own app credentials, sessions, working directories, and logs. Create multiple profiles only when you need to connect multiple PersonalAgent apps, or run Claude and Codex as separate bots:

```bash
lark-channel-bridge start --profile claude --agent claude
lark-channel-bridge start --profile codex --agent codex
```

For example, to restart only the Codex bot:

```bash
lark-channel-bridge restart --profile codex
lark-channel-bridge status --profile codex
```

### WeCom (企业微信) bridging

Beyond Feishu/Lark, the bridge can also connect a local agent to a WeCom **Smart Robot** over its openws long-lived WebSocket — no public callback endpoint required. Create a WeCom profile with `profile create --channel wecom`:

```bash
lark-channel-bridge profile create wx --agent claude --channel wecom \
  --wecom-bot-id <bot_id> --wecom-secret <secret> --wecom-owner <admin userid>
lark-channel-bridge run --profile wx
```

During creation the bridge performs a Smart Robot subscribe handshake against the gateway to validate the credentials, and only writes the profile if validation passes (credentials are stored in the `0600`-permission `config.json`). If the bot ID and secret are omitted, an interactive terminal offers QR code creation/connection or manual entry. The QR code can also be opened through a browser link, expires after five minutes, and can be cancelled with Ctrl-C; this works on Windows and Linux. `--wecom-ws-url` overrides the default gateway URL.

WeCom profiles reuse session, working-directory, multi-profile, and `run/ps/kill` lifecycle management. Management commands use plain text and cover settings, access, workspaces, session history, timeouts, and the current instance (see below); Feishu card buttons are unavailable. Access is denied by default except for the owner, admins, and allowlisted users/groups. Inbound images/files (with AES decryption) and native streaming are supported. Expired streams continue collecting the final result and proactively deliver it to the DM user or original group. `/new` stops the current run and drains old events before clearing sessions; restart stops the old runtime first.

Claude/Codex WeCom profiles use a dedicated prompt and CLI environment, with per-message chat/sender context, local attachment paths, and an output directory. Feishu routing variables are removed. Business operations use `wecom-cli` (install version >=1.2.1 and authorize it separately from the WebSocket bot).

The CLI defaults to `<profileDir>/wecom-cli`. On the host, set `WECOM_CLI_CONFIG_DIR` to that absolute directory, run `wecom-cli auth init`, then check `wecom-cli auth show --status`. To reuse an existing authorization, pass `--wecom-cli-config-dir <absolute path>` when creating the profile or set `wecom.cliConfigDir`. Verify the directory belongs to the intended account. Inherited `WECOM_CLI_ACCESS_TOKEN` overrides are removed so this binding takes precedence.

Automatic artifact delivery collects files from the workspace's `.wecom-output/<run-id>/` or local workspace file links in the final Markdown answer. It deduplicates, uploads, and sends them to the originating DM/group: PNG/JPEG up to 10 MiB as images, other files up to 20 MiB as files, at most 10 per run. Failures are reported. The bridge does not scan the entire workspace, send common credential files, follow symlinks outside the workspace, or continue sending during stop/reset. Output directories remain available for manual cleanup after delivery.

Media downloads connect directly to a validated IP while preserving the original Host and TLS certificate verification. Private/reserved addresses and redirects are rejected, avoiding a second DNS lookup; requests have a 30-second timeout and size limits.

Current limits: tasks in the same conversation run in order; management uses plain text, without Feishu card buttons. The WebSocket secret remains plaintext in the config (`0600` is a permission, not encryption; Windows access also depends on ACLs); CLI credentials are managed by `wecom-cli`. Mock tests do not replace live-bot validation: verify credentials, DMs/groups, attachments, artifact delivery, and stop/restart before deployment. Output directories remain in the workspace for cleanup after delivery.

### WeCom management commands

The creator has management rights after binding their real chat identity. If `--wecom-owner` is omitted, profile creation prints a one-time `/claim-owner <code>` command. The creator must send it in a DM to the bot after startup to become the owner, with all admin rights. The code expires after 24 hours, only its hash is stored, and it is deleted after use; do not share it or send it in a group. A profile with an explicit `--wecom-owner` needs no binding. The first person to message the bot is never made an admin automatically. For an older profile without an owner, run `lark-channel-bridge profile owner-code <profile>` on the host; an already owned profile cannot be claimed again.

Authorized users can use `/help`, `/status`, `/new` (`/reset`), `/stop`, and `/timeout [1-120|off|default]`. `/new` clears the current session, recent attachments, and its timeout override. The idle watchdog applies to later runs and pauses during tool execution. In DMs, `/resume [1-20]` lists compatible recorded history for the current profile, conversation, agent, working directory, and permission mode (five entries by default); `/resume use <token>` restores one. Tokens expire after ten minutes, can be used once, and are bound to the sender. Other users' history, Feishu profiles, unverifiable local history, and history not recorded in the WeCom catalog are excluded.

Only the owner and admins can use the following commands:

| Command | Effect |
| --- | --- |
| `/config` | Show current settings, access lists, and available models as text |
| `/config set <key> <value>` | Save a setting for later runs; the current run keeps its settings |
| `/config reset <key>` | Restore one setting to its default |
| `/invite user <userid>` / `/remove user <userid>` | Add/remove a DM allowlist entry |
| `/invite admin <userid>` / `/remove admin <userid>` | Add/remove an admin; the owner's inherent rights cannot be removed |
| `/invite group` / `/remove group` | Run in the target group to allow/remove that group |
| `/invite all group` | Allow groups from which this bot has actually received messages, **not every joined group** |
| `/cd <absolute or ~/path>` | Stop the old run, switch this conversation's directory, and reset its session |
| `/ws list` / `/ws save <name>` | List/save a named workspace for this conversation |
| `/ws use <name>` / `/ws remove <name>` | Switch workspace and reset the session / remove an alias without deleting files |
| `/ps` / `/exit <id or #1>` | Inspect/stop this WeCom profile only; other profiles and the supervisor keep running |
| `/reconnect` | Stop the old run and reconnect; a stop failure prevents reconnection |
| `/doctor [description]` | Run fixed, low-sensitivity checks without executing the description or exposing credentials/raw CLI output |

WeCom `/config` is a **plain-text command**, unlike Feishu/Lark's interactive `/config` card. Use `/config` to list the available keys, `/config set <key> <value>` to change one, or `/config reset <key>` to restore its default. Supported keys are `model` (choose from `/config`), `messageReply` (`stream` or `text`), `showToolCalls` (`true` or `false`), `cotMessages` (`off`, `brief`, or `detailed`), `maxConcurrentRuns` (1–50), and `runIdleTimeoutMinutes` (0–120; 0 disables it). The default model follows the agent default. Access changes use `/invite` and `/remove`, not `/config set`; they take effect immediately, including a fresh access check before queued/preparing runs start. Other settings affect later runs; lowering concurrency does not interrupt a current run.

Changes are saved atomically to the current WeCom profile under the config-file lock. User targets can be a real WeCom `userid`, a known `@userid`, or a resolvable `@name` (for example `/invite admin @name` or `/remove user @name`). Name lookup requires an authorized `wecom-cli` >=1.2.1 and an exact, unique directory match; ambiguous, partial, incomplete, or unauthorized results make no change. Directory IDs and chat callback IDs can belong to different identity systems, so prefer a known chat userid. WeCom `/config` does not expose Feishu's card, lark-cli identity policy, meeting settings, or secret editing. Known groups and history are kept in `wecom-known-groups.json` and `wecom-history.json` under the profile directory.

To validate in a real chat, try `/help` and `/config`, switch `messageReply` for a new message, add/remove a test userid, then try `/ws` and `/resume`. Finally run a task and test `/stop`, `/reconnect`, and `/exit #1` in a test group as appropriate. If Feishu is running alongside it, confirm Feishu still responds. Local tests do not send validation messages to live chats automatically.

## Commands

### Host CLI

```text
lark-channel-bridge run [--profile <name>] [--agent claude|codex] [--workspace <path>] [-c <config>]
lark-channel-bridge migrate [--profile <name>] [--agent claude|codex]
lark-channel-bridge ps
lark-channel-bridge kill <id|#>
lark-channel-bridge --help
```

`profile use <name>` changes the profile used by later default starts. Use these profile management commands when running separate Claude / Codex bots, connecting multiple PersonalAgent apps, or doing scripted deployment:

```bash
lark-channel-bridge profile create claude --agent claude
lark-channel-bridge profile create codex --agent codex
lark-channel-bridge profile list
lark-channel-bridge profile use <name>
lark-channel-bridge profile remove <name>
lark-channel-bridge profile remove <name> --purge --yes
lark-channel-bridge profile export <name> [--output ./profile.json] [--force]
lark-channel-bridge profile export <name> --include-secrets --yes
```

`profile remove` archives local state by default, including the active profile. If other profiles remain, the bridge switches to the next one; if it was the last profile, the root config is cleared so the same name can be created again. `--purge --yes` permanently deletes local state. `profile export` redacts app secrets by default; `--include-secrets --yes` includes sensitive config.

If a profile was created with the wrong agent kind, stop or unregister any matching background service first, then run `profile remove <name>` and recreate it with the intended `--agent`.

### Slash commands inside Feishu / Lark

| Command | Effect |
|---|---|
| `/new`, `/reset` | Clear the current session |
| `/cd <path>` | Switch working directory and reset the session |
| `/ws list` | List named workspaces |
| `/ws save <name>` | Save the current working directory as a named workspace |
| `/ws use <name>` | Switch to a named workspace |
| `/ws remove <name>` | Delete a named workspace |
| `/resume` | Resume compatible history for the same agent, working directory, and permission mode |
| `/status` | Show profile, agent, working directory, session, lark-cli identity, and run state |
| `/config` | Adjust presentation preferences, access settings, and lark-cli identity policy |
| `/invite user @name` | Allow a user to use the bot in DMs |
| `/invite admin @name` | Add an access-control admin |
| `/invite group` | Allow the current group to use the bot |
| `/invite all group` | Allow all groups the bot has joined |
| `/remove user @name`, `/remove admin @name`, `/remove group` | Remove access entries |
| `/stop` | Stop the current run, including the card stop button |
| `/timeout [N\|off\|default]` | Set or clear the current session idle watchdog |
| `/ps` | List local bridge processes |
| `/exit <id\|#>` | Stop a bridge process |
| `/reconnect` | Force a WebSocket reconnect |
| `/doctor [description]` | Run low-sensitive diagnostics |
| `/help` | Help card |

DMs do not require an @ mention. Groups and topic groups require `@bot` by default; `@all` is ignored. Cloud-doc comments in supported document types run when the bot is mentioned.

## Reply Display and COT

`/config` controls three presentation settings:

- **Message reply mode**: `message card` streams the final reply; `plain text` sends once after the run finishes.
- **Tool-call display**: controls whether tool blocks appear in the final card / markdown reply.
- **COT process message**: `off` sends only the final reply; `brief` first sends a COT message with agent progress text and tool summaries; `detailed` also includes tool args and truncated output.

When COT is enabled, the bridge splits the process view and final answer into two messages. The COT message is for tracing what the agent did; the final answer is still generated from the agent's raw text, without heuristic bridge-side filtering. If an agent emits final-answer text as ordinary stream text, that text can also appear in the COT process message.

## lark-cli identity policy

Each profile uses a profile-local lark-cli directory at `~/.lark-channel/profiles/<profile>/lark-cli`. The agent process receives `LARKSUITE_CLI_CONFIG_DIR` for that directory, so personal authorization in one profile is not shared with another profile.

The default policy is `bot-only`: lark-cli uses the app/bot identity and does not access personal resources. When a user authorizes personal resources such as calendar, mail, or drive, the current profile can switch to `user-default`, which keeps app identity available and also allows the authorized user identity. Owner/admin users can inspect or change this policy in `/config`; `/status` shows the current summary as `lark-cli: app` or `lark-cli: user-ready`.

## Working directories

Each profile may define a default working directory through `workspaces.default`. New profiles may be created with `--workspace <path>`; if omitted, the bridge creates a profile-managed default working directory.

This is a profile-field snippet. Do not replace the whole `config.json` with it; edit the matching profile's `workspaces` field.

```json
{
  "workspaces": {
    "default": "/Users/me/.lark-channel-workspaces/claude/default"
  }
}
```

The bridge checks that a selected directory exists, is a directory, and is not an overly broad location such as `/`, the home root, a system directory, or a temp root. The working directory is only the current directory for an agent run. It is not a filesystem sandbox; actual file access still depends on the local agent process and its permission mode.

## Permission modes

The recommended user-facing profile config is `permissions.defaultAccess` and `permissions.maxAccess`. New profiles default to `full` for both values so the bridge can keep local tools, authorization flows, file writes, and other agent features fully usable. To tighten a profile, set one or both values to `workspace` or `read-only`; stricter modes can limit local tool execution, login/authorization flows, file writes, and similar capabilities.

This is a profile-field snippet. Do not replace the whole `config.json` with it; edit the matching profile's `permissions` field.

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

Mode mapping:

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

The legacy `sandbox` field is still readable for old configs. After the bridge saves the profile, it migrates that setting to canonical `permissions`.

### Per-profile tool restrictions

`toolPolicy` is optional and independent of `permissions.defaultAccess` / `maxAccess`. The examples below are **fields inside a profile**: add them under `profiles.<profile>` in `~/.lark-channel/config.json`; do not replace the entire config file. An omitted policy preserves the existing tool behavior. Restart the bridge process after changing it, then check `/status`.

| Field | Effect |
|---|---|
| `toolPolicy.claude.allowTools` | Built-in tool allowlist. Omit it for no allowlist; `[]` disables all built-in tools. |
| `toolPolicy.claude.denyTools` | Deny tool names or matching tool calls, with or without an allowlist. |
| `toolPolicy.codex.nativeRules` | Set to `true` to load native Codex rules from this profile's isolated `CODEX_HOME/rules/`. |

#### Claude Code

For example, allow `Read` and `Edit` while denying reads from a specific directory:

```json
{
  "toolPolicy": {
    "claude": {
      "allowTools": ["Read", "Edit"],
      "denyTools": ["Read(./secrets/**)"]
    }
  }
}
```

`allowTools` is passed to Claude's `--tools`. It accepts plain built-in tool names; `Bash`, `PowerShell`, `Agent`, the CLI special value `default`, and MCP tool names are rejected. Whenever `allowTools` is present, the bridge also denies every `mcp__*` tool. `denyTools` is passed to `--disallowedTools`; entries can be tool names or patterns such as `Read(./secrets/**)`. Deny rules still apply when an allowlist is present. Names must start with a letter or underscore and cannot contain `& | < > ^ % "` or a newline, which could be misread by the Windows command wrapper.

To keep shell tools while denying selected commands, **omit** `allowTools` and use only deny rules:

```json
{
  "toolPolicy": {
    "claude": {
      "denyTools": ["Bash(rm *)", "PowerShell(Remove-Item *)"]
    }
  }
}
```

These patterns match tool calls Claude recognizes. Another command, script, or subprocess may still achieve the same effect. For a hard filesystem boundary, also tighten `permissions` or use OS isolation.

#### Codex

Put Codex command allow and deny rules in native `.rules` files. The bridge config enables them and selects an isolated directory:

```json
{
  "codex": { "binaryPath": "codex", "inheritCodexHome": false },
  "toolPolicy": { "codex": { "nativeRules": true } }
}
```

`codex.inheritCodexHome` **must be `false`**. Do not also set `codex.codexHome` or `codex.ignoreUserConfig: true`. Put at least one `.rules` file under `~/.lark-channel/profiles/<profile>/codex-home/rules/`. On Windows, `~` is the home of the account running the bridge. If `LARK_CHANNEL_HOME` is set, use its `profiles/<profile>/codex-home/rules/` directory instead. A run fails before spawning Codex when the rules file is missing. The isolated `CODEX_HOME` also has separate login state, so sign in to Codex for that directory.

Example `default.rules`:

```python
prefix_rule(pattern = ["gh", "pr", "view"], decision = "allow")
prefix_rule(pattern = ["rm"], decision = "forbidden")
```

The bridge then omits `--ignore-rules`. Check a match with `codex execpolicy check --rules <rules-file> -- <command>`. An `allow` rule permits matching commands under Codex's native policy; it does **not** mean “deny every other command.” Native rules primarily govern commands outside the sandbox and do not form a strict command or MCP tool allowlist in `full` mode. The bridge still launches Codex with `approval_policy="never"`, so rules requiring interactive approval cannot prompt through chat.

## Data directories

| Path | Content |
|---|---|
| `~/.lark-channel/config.json` | Root config with profiles and active profile |
| `~/.lark-channel/active-profile` | Last selected profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | Session state |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | Agent-aware session catalog |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | Current and named workspace bindings |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | Profile-local encrypted secrets |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | Profile-local lark-cli directory |
| `~/.lark-channel/profiles/<profile>/media/` | Attachment cache |
| `~/.lark-channel/profiles/<profile>/logs/` | Structured run logs |
| `~/.lark-channel/registry/processes.json` | Local process registry |
| `~/.lark-channel/registry/locks/` | Profile and app locks |

Readable runtime logs in the terminal and daemon output start with the event time, for example `[2026-12-03T10:23:45.123+08:00] ▶ run start …`. The time uses the host's local offset. Events also written to JSONL use the same value in their `ts` field.

Set `LARK_CHANNEL_HOME=/path/to/state` to move all local bridge state. `LARK_CHANNEL_LOG_DAYS` overrides log retention.

## Access control

### Group session resume on Feishu and WeCom

After granting ordinary chat access, an owner or admin can run `/invite resume` in the target group. Members and bots can then use `/resume use <raw ID>` for that group's Codex threads or Claude Code sessions. `/remove resume` disables switching and preserves the bindings. Use `/new` to leave the current session. DMs retain the token flow.

All profiles using the same config share the root-level `groupResume` field. For example, add `"groupResume": {"feishu":{"oc_example":{"enabled":true,"codex":["thread-id"],"claude":[]}},"wecom":{}}` alongside `profiles`. New group sessions are recorded in `group-sessions.json` beside the config. An administrator must manually assign unregistered local IDs in the config. Only share sessions suitable for the group. Conflicting assignments across groups or platforms are rejected. The receiving agent must have access to the original session in its current workspace. See [the configuration example](README.zh.md#在飞书和企业微信群中恢复会话).

**Chat access is private by default: out of the box, only *you* can use the bot in DMs and groups.** "You" = whoever created / owns the Feishu app (the person who scanned the QR to set it up). The bot figures out who the app owner is automatically from Feishu, so **solo chat use needs zero configuration** — you can DM it and `@`-mention it in any group, and everyone else's chat messages are silently ignored (no "permission denied" reply, which would only confirm the bot exists). Cloud-doc comments are document-scoped; see below.

To let other people or groups in, add them to one of three lists:

| List | Controls | Add | Remove |
|------|----------|-----|--------|
| **Allowed users** | who can DM the bot | `/invite user @them` | `/remove user @them` |
| **Allowed chats** | which groups the bot answers in (for **everyone** in them) | `/invite group` (current group) / `/invite all group` (every group the bot is in) | `/remove group` (current group) |
| **Admins** | who can change settings, and use the bot in any group | `/invite admin @them` | `/remove admin @them` |

> `/invite` and `/remove` can only be run by **you (the creator) and admins**. The `@` in the command points at the *target person* (not the bot) — the bot resolves the mention to their identity, so you never deal with raw IDs.

### Two identities that bypass everything

- **You (the creator)**: subject to no list at all — DMs, any group, every command. You **can never lock yourself out**: even if the lists get messed up, DM the bot and send `/config` to get back in. Transfer the app's ownership in the Feishu console and the bot follows the new owner automatically.
- **Admins**: can DM, run management commands like `/config`, and **bypass the allowed-chats list** — the bot answers them in any group, listed or not. Good for teammates who co-maintain the bot.

### Common setups

- **Just me** → nothing to do; this is the default.
- **Let a teammate DM the bot** → `/invite user @them`
- **Open a work group to everyone in it** → send `/invite group` inside that group
- **First-time setup, onboard every group the bot is already in** → `/invite all group` pulls them all into the list at once; trim with `/remove group` afterwards
- **Add a co-admin** → `/invite admin @them`

### Worth knowing

- Changes take effect on the **next message** — no restart needed.
- **In groups you must `@` the bot first** (DMs don't need it). That's a separate toggle (`/config` → "require @ in groups"), independent of the lists above.
- Strangers get pure silence — no reply at all. The one exception: if someone `@`-mentions the bot in a group that hasn't been opened up, the bot posts a friendly one-liner telling them an admin can run `/invite group` to enable it.
- Cloud-doc comments are document-scoped: anyone who can comment in a supported document and mention the bot can trigger a reply.

### Advanced: editing the config file directly

If you'd rather not do it inside Feishu, `/invite` and `/config` write the matching profile's `access` field in `~/.lark-channel/config.json`. Empty lists mean nobody from that list, not open access. This is a profile-field snippet; do not replace the whole `config.json` with it:

```json
{
  "schemaVersion": 2,
  "profiles": {
    "claude": {
      "agentKind": "claude",
      "access": {
        "allowedUsers": ["ou_xxxxxxxxxxxxx"],
        "allowedChats": ["oc_xxxxxxxxxxxxx"],
        "admins": ["ou_xxxxxxxxxxxxx"],
        "requireMentionInGroup": true
      }
    }
  }
}
```

`allowedUsers` / `admins` take user `open_id`s; `allowedChats` takes group `chat_id`s. The easiest way to find an ID by hand: have the person message the bot (or `@` it in the group), then check the active profile's log:

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/<profile>/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

Each line carries `chatId` (group / DM id) and `senderId` (user `open_id`). After a manual edit, **restart the bridge** or send `/reconnect` from an allowed admin context to apply it. For day-to-day tweaks `/invite` / `/config` are easier; direct edits are mainly for deployment scripts that pre-seed access.

## Cloud-doc comments

Cloud-doc comments do not need a separate workspace binding or document allowlist. In supported document comments, mention the bot and the bridge replies in the same thread. Comment runs reuse the document session key and fall back to the user home directory when no document cwd was previously recorded.

## FAQ

**The bot stays silent or the local CLI never replies.** Usually the local `claude` or `codex` CLI is not logged in, or the current session points to a working directory that no longer exists. Send `/status` to inspect; `/new` often fixes it by starting a fresh session.

**The agent subprocess looks frozen (card stuck on the last frame).** The bridge supports an idle watchdog: if the agent emits nothing for N minutes, the process is killed and the card is annotated with the auto-termination reason. Disabled by default. Enable with `/config` globally, or `/timeout 10` for the current session; `/timeout off` disables it for the session; `/timeout default` clears the session override.

**The agent says it cannot see an image I sent.** Upgrade to the latest version. Releases before 0.1.0 had a filename-dedup bug.

## Testing and CI

Local checks:

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` includes unit, integration, and process-level adapter tests. CI runs on macOS, Ubuntu, and Windows with `pnpm install --frozen-lockfile`, `pnpm test`, `pnpm typecheck`, and `pnpm build`.

## Deploy from source

Build and package the current checkout before installing it:

~~~bash
pnpm build
npm pack --ignore-scripts
~~~

Install the filename printed by npm with `npm install -g ./lark-channel-bridge-<version>.tgz`. Replace the placeholder with the version in the generated filename, then restart the Bridge service.


## Optional telemetry

By default the bridge reports **nothing**: no metrics, no logs leave your machine, and it pulls in zero telemetry dependencies. The hook below is inert unless you opt in.

To wire up your own monitoring, point an environment variable at a module that default-exports (or exports `createAdapter`) an `AdapterFactory`:

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package lark-channel-bridge start
```

That module receives every `log.*` event plus error/metric hooks and forwards them wherever you like. The interface is exported from the package root:

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'lark-channel-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* ship event */},
  recordError(err, ctx) {/* ship exception */},
  recordMetric(name, value, tags) {/* ship metric */},
  flush(timeoutMs) {/* drain buffered events */},
});
export default createAdapter;
```

A missing module, a bad factory, or a throwing adapter all degrade to noop — telemetry can never stop the bridge from starting or break logging.

## License

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="Feedback group QR code" width="360">
