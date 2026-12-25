# lark-channel-bridge

把飞书 / Lark 消息和本地 Claude Code 或 Codex CLI 打通的轻量 bot。用一条命令启动，扫码绑定 PersonalAgent 应用，然后在飞书里和本机编程助手对话，让它读图、处理文件、改代码。

[English README](./README.md)

关于能实现的效果，详情可以阅读[飞书文档](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e)

## 主要功能

- 在飞书私聊直接发消息，或在群里 `@bot`，把任务转给本机 Claude Code / Codex CLI。
- **流式卡片**：文本回复和工具调用实时更新在同一张卡片上。
- **COT 过程消息**：可选先发一条过程消息展示 agent 的阶段性文本和工具调用，再单独发送最终答案。
- **会话延续**：每个聊天、话题或文档评论有自己的会话，不会互相串。
- **排队与消息合并**：短时间连续发送的消息会合并处理；任务运行中收到的普通消息会排队到下一轮，`/new`、`/cd`、`/ws use`、`/stop` 这类命令可以中断当前任务。
- **多工作空间**：用 `/cd` 切换当前项目，用 `/ws` 保存和复用常用项目目录。
- **图片 / 文件**：直接发给 bot，bridge 下载到本地后交给本机 agent 处理。
- **卡片按钮**：`/help`、`/ws list`、`/status` 返回可点击的交互卡片。

## 前置条件

- Node.js **>= 20.12.0**
- 本机至少安装并登录一个 agent：
  - Claude Code：`claude`，安装说明：https://docs.anthropic.com/en/docs/claude-code/quickstart
  - Codex CLI：`codex`，安装说明：https://developers.openai.com/codex/cli
- 一个飞书 / Lark PersonalAgent 应用。首次启动的扫码向导可以帮你创建并绑定。

## 安装

```bash
npm i -g lark-channel-bridge
# 或
pnpm add -g lark-channel-bridge
```

## 首次启动

```bash
lark-channel-bridge run
```

第一次运行会进入扫码向导：

1. 终端渲染二维码。
2. 用飞书 App 扫码。
3. 选择或创建 PersonalAgent 应用。
4. 如果终端提示，选择本次要初始化的 agent。
5. 成功后配置写入 `~/.lark-channel/config.json`。

没有指定项目目录也可以启动。bridge 会创建一个 profile 托管的默认工作目录；启动后在飞书里发送 `/cd <path>` 切到实际项目。

如果已经有 PersonalAgent app，可以在初始化时传 `--app-id` 跳过创建应用流程；命令会提示输入 App Secret。

```bash
lark-channel-bridge run --app-id cli_xxx
# 或直接初始化并启动后台服务
lark-channel-bridge start --app-id cli_xxx
```

Lark 国际版应用可加 `--tenant lark`。

## 后台运行

`run` 适合首次配置和前台调试。确认 bot 能正常收发消息后，先用 `Ctrl-C` 停掉前台进程，再用系统服务常驻后台：

```bash
lark-channel-bridge start
lark-channel-bridge status
lark-channel-bridge stop
```

服务层命令必须先全局安装，不能直接用 `npx`。daemon 的 launchd plist / systemd unit / Windows 任务会记录 bridge CLI 的路径；如果这个路径来自 npm 临时缓存，缓存清掉后 daemon 就起不来。`run` 用 `npx` 单次启动没问题。

服务层命令按 profile 注册，每个 profile 有独立服务：

```bash
lark-channel-bridge start [--profile <name>]
lark-channel-bridge stop [--profile <name>]
lark-channel-bridge restart [--profile <name>]
lark-channel-bridge status [--profile <name>]
lark-channel-bridge unregister [--profile <name>]
```

平台映射：
- **macOS**：launchd 用户代理 `ai.lark-channel-bridge.bot.<profile>`
- **Linux**：systemd 用户单元 `lark-channel-bridge.bot.<profile>.service`
- **Windows**：Task Scheduler 任务 `LarkChannelBridge.Bot.<profile>`，launcher 是 `.cmd`

daemon 日志在 `~/.lark-channel/profiles/<profile>/logs/daemon/`。

### 多 profile：分别运行 Claude 和 Codex

默认情况下，bridge 使用当前激活的 profile；可以通过 `profile use <name>` 切换。每个 profile 会维护独立的应用凭据、会话、工作目录和日志。只有在需要同时连接多个 PersonalAgent 应用，或分别运行 Claude 和 Codex 时，才需要创建多个 profile：

```bash
lark-channel-bridge start --profile claude --agent claude
lark-channel-bridge start --profile codex --agent codex
```

例如只重启 Codex bot：

```bash
lark-channel-bridge restart --profile codex
lark-channel-bridge status --profile codex
```

### 企业微信（WeCom）桥接

除了飞书，bridge 也支持通过企业微信「智能机器人」（Smart Robot，openws 长连接）接入本地 agent，无需公网回调地址。用 `profile create --channel wecom` 创建一个 WeCom profile：

```bash
lark-channel-bridge profile create wx --agent claude --channel wecom \
  --wecom-bot-id <bot_id> --wecom-secret <secret> --wecom-owner <管理员 userid>
lark-channel-bridge run --profile wx
```

创建时会与企业微信网关做一次 Smart Robot 订阅握手以校验凭据，校验通过才写入配置（凭据保存在 `0600` 权限的 `config.json` 中）。省略 bot_id 和 secret 参数时，交互式终端可选择「扫码创建／接入智能机器人」或「手动填写」。扫码方式会显示终端二维码和浏览器备用链接，使用企业微信扫码确认后自动获取凭据，最多等待 5 分钟，Ctrl+C 可取消；Windows 和 Linux 均支持。可选 `--wecom-ws-url` 覆盖默认网关地址。

WeCom profile 复用会话、工作目录、多 profile 与 `run/ps/kill` 生命周期管理。管理命令采用文本交互，支持配置、访问控制、工作区、会话恢复、超时和当前实例管理，详见下方命令表；不提供飞书卡片按钮。访问控制默认关闭：拥有者、管理员及已加入白名单的用户/群可用。图片与文件接收（含 AES 解密）与原生流式回复均已支持。流窗口过期后继续收集最终结果，并向私聊用户或原群聊主动发送；`/new` 会停止当前任务、等待旧事件处理结束，再清理会话；重启会先停止旧运行。

Claude/Codex 的 WeCom profile 使用企业微信专用提示词和 CLI 环境。每条消息包含会话、发送者、附件本地路径和本次运行的 `outputDir`；不会注入飞书路由变量。企业微信业务操作使用 `wecom-cli`（需安装 ≥1.2.1 版本并授权），机器人 WebSocket 凭据与 CLI 授权分别管理。

CLI 默认使用 `<profileDir>/wecom-cli` 独立授权目录。在宿主机设置 `WECOM_CLI_CONFIG_DIR` 为该绝对路径后执行 `wecom-cli auth init`，再用 `wecom-cli auth show --status` 检查。已有授权目录可在创建 profile 时通过 `--wecom-cli-config-dir <绝对路径>` 绑定，或设置 `wecom.cliConfigDir`；请确保授权属于预期的企业微信账号。桥接会清除继承的 `WECOM_CLI_ACCESS_TOKEN`，以该目录中的授权为准。

产物自动回传：agent 将交付文件放入工作目录的 `.wecom-output/<本次运行标识>/`，或在最终回复中用 Markdown 链接引用工作目录内的文件。桥接会去重、上传并回发到原单聊/群聊；PNG/JPEG（≤10 MiB）作为图片，其他文件（≤20 MiB）作为文件。每轮最多自动回传 10 个文件；失败会给出提示。不会扫描整个工作目录，不发送越界路径、常见凭据文件或符号链接指向的外部文件；停止/重置过程中不继续发送。

媒体下载只连接 DNS 校验通过的固定 IP，保留原域名的 Host 与 TLS 证书校验，拒绝内网/保留地址及重定向，避免校验后再次解析 DNS。下载有 30 秒请求超时和大小限制。

当前边界：同一会话的任务按顺序执行，管理命令采用文本交互，不提供飞书卡片按钮。WeCom WebSocket secret 目前以明文保存在配置文件中（`0600` 是文件权限，不是加密，Windows 访问控制还取决于 ACL）；CLI 凭据由 `wecom-cli` 自行管理。本地模拟测试不能替代真实机器人联调，部署前仍需验证凭据、单聊/群聊、附件、产物回传和停止/重启。产物目录保留在工作目录中，可在确认交付后自行清理。

### 企业微信管理命令

创建者默认拥有管理权限，但必须先绑定真实聊天身份：创建时不填写 `--wecom-owner`，终端会显示一次性 `/claim-owner <绑定码>`；启动机器人后由创建者在私聊发送，即自动成为所有者（含全部管理员权限）。绑定码 24 小时有效，磁盘仅保存哈希，使用后删除；不要转发或发送到群里。已明确填写 `--wecom-owner` 的 profile 无需此步骤。不会把第一个陌生发消息的人自动设为管理员。

旧 profile 未设置所有者时，在宿主机运行 `lark-channel-bridge profile owner-code <profile>` 生成绑定码；无需重新创建机器人。已绑定所有者的 profile 不允许再次认领。

普通授权用户可以使用 `/help`、`/status`、`/new`（`/reset`）、`/stop`、`/timeout [1-120|off|default]`。`/new` 清除当前会话、最近附件和会话超时覆盖；空闲超时对后续运行生效，工具执行期间暂停计时。

私聊 `/resume [1-20]` 列出当前 profile、会话、agent、工作目录和权限兼容的已记录历史，默认 5 条。使用返回的 `/resume use <令牌>` 恢复；令牌 10 分钟有效、一次性且绑定发送者。不会展示其他用户、飞书 profile 或无法验证权限的本机历史。升级前未记录在企业微信会话目录中的历史不会自动导入。

以下命令仅所有者和管理员可用：

| 命令 | 用途 |
| --- | --- |
| `/config` | 查看当前配置、权限列表及可选模型 |
| `/config set <key> <value>` | 保存配置，后续运行生效，当前任务保持原配置 |
| `/config reset <key>` | 恢复该项默认值 |
| `/invite user <userid>` / `/remove user <userid>` | 添加/移除私聊白名单 |
| `/invite admin <userid>` / `/remove admin <userid>` | 添加/移除管理员，不能移除所有者固有权限 |
| `/invite group` / `/remove group` | 在目标群执行，添加/移除当前群授权 |
| `/invite all group` | 放行当前机器人实际收到过消息的已知群，**不是全部已加入群** |
| `/cd <绝对路径或 ~/路径>` | 停止旧任务，切换当前会话目录并重置会话 |
| `/ws list` / `/ws save <名称>` | 列出/保存当前会话的命名工作区 |
| `/ws use <名称>` / `/ws remove <名称>` | 切换工作区并重置会话 / 删除别名，不删除目录 |
| `/ps` / `/exit <id或#1>` | 查看/关闭当前企业微信 profile，不终止其他 profile 或 supervisor |
| `/reconnect` | 停止旧任务后重新连接；停止失败不继续重连 |
| `/doctor [描述]` | 固定的低敏诊断，不执行描述中的指令，不回显凭据或原始 CLI 输出 |

企业微信的 `/config` 是**纯文本命令**，与飞书的交互式 `/config` 卡片不同。发送 `/config` 查看可修改项；用 `/config set <key> <value>` 修改单项，用 `/config reset <key>` 恢复默认值。访问权限通过 `/invite` 和 `/remove` 修改，不能用 `/config set` 修改权限。

可修改的 key：`model`（以 `/config` 列表为准）、`messageReply`（`stream`/`text`）、`showToolCalls`（`true`/`false`）、`cotMessages`（`off`/`brief`/`detailed`）、`maxConcurrentRuns`（1–50）、`runIdleTimeoutMinutes`（0–120，0 关闭）。授权修改立即生效，尚在队列或准备阶段的任务在启动前重新检查权限；其他设置影响后续运行，降低并发不会中断已有任务。默认模型表示跟随 agent 默认模型。

配置只写当前企业微信 profile，复用配置文件锁及原子保存。用户参数支持真实企业微信 `userid`、已知账号的 `@userid`，以及 `/invite admin @姓名`、`/remove user @姓名`。姓名通过当前 profile 授权的 wecom-cli 通讯录精确匹配（需 >=1.2.1）；重名、模糊匹配、查询结果不完整或未授权时不修改权限。通讯录 ID 与聊天回调 ID 可能属于不同标识体系，已有聊天账号优先使用已知 userid；不要按显示名自行认定二者相同。本轮不提供交互卡片、密钥修改、飞书 CLI 身份策略和会议设置。已知群与历史分别保存在 profile 目录的 `wecom-known-groups.json`、`wecom-history.json`。

验收顺序：先 `/help`、`/config`，再切换 `messageReply` 验证新消息输出；用测试 userid 验证添加/移除权限；测试 `/ws` 与 `/resume`；最后运行任务并测试 `/stop`、`/reconnect` 和 `/exit #1`。群权限测试需在测试群中进行；并行运行飞书时确认其仍正常响应。真实聊天验收需由已授权机器人完成，本地测试不会自动向聊天发送验收消息。

## 命令速查

### 宿主 CLI

```text
lark-channel-bridge run [--profile <name>] [--agent claude|codex] [--workspace <path>] [-c <config>]
lark-channel-bridge migrate [--profile <name>] [--agent claude|codex]
lark-channel-bridge ps
lark-channel-bridge kill <id|#>
lark-channel-bridge --help
```

`profile use <name>` 会切换后续默认启动使用的 profile。需要同时跑 Claude / Codex 两个 bot、连接多套 PersonalAgent 应用，或做脚本化部署时，再使用这些 profile 管理命令：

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

`profile remove` 默认归档本地状态，也可以删除当前激活的 profile。若还剩其他 profile，会自动切到下一个；若这是最后一个 profile，会清空 root config，之后可以用同名重新创建。只有加 `--purge --yes` 才会永久删除。`profile export` 默认脱敏 app secret；只有加 `--include-secrets --yes` 才会导出敏感配置。

如果某个 profile 被建成了错误的 agent 类型，先 `stop` 或 `unregister --profile <name>` 清理对应后台服务，再 `profile remove <name>`，然后用正确的 `--agent` 重新创建。

### 飞书内斜杠命令

| 命令 | 作用 |
|---|---|
| `/new`, `/reset` | 清空当前会话 |
| `/cd <path>` | 切换工作目录并重置会话 |
| `/ws list` | 列出命名工作空间 |
| `/ws save <name>` | 把当前工作目录保存为命名工作空间 |
| `/ws use <name>` | 切换到命名工作空间 |
| `/ws remove <name>` | 删除命名工作空间 |
| `/resume` | 恢复同 agent、工作目录、权限模式兼容的历史会话 |
| `/status` | 查看 profile、agent、工作目录、会话、lark-cli 身份和运行状态 |
| `/config` | 调整展示偏好、访问控制和 lark-cli 身份策略 |
| `/invite user @某人` | 允许用户私聊使用 bot |
| `/invite admin @某人` | 添加访问控制管理员 |
| `/invite group` | 允许当前群使用 bot |
| `/invite all group` | 允许 bot 所在的所有群使用 |
| `/remove user @某人`, `/remove admin @某人`, `/remove group` | 移除访问控制条目 |
| `/stop` | 停止当前 run，也可点卡片停止按钮 |
| `/timeout [N\|off\|default]` | 设置或清除当前会话的 idle watchdog |
| `/ps` | 列出本机 bridge 进程 |
| `/exit <id\|#>` | 停止指定 bridge 进程 |
| `/reconnect` | 强制 WebSocket 重连 |
| `/doctor [描述]` | 执行低敏诊断 |
| `/help` | 帮助卡片 |

私聊不需要 @。群和话题群默认必须 `@bot`；`@all` 会被忽略。支持的云文档评论里 @bot 就会触发回复。

## 回复展示与 COT

`/config` 可以调整三类展示选项：

- **消息回复方式**：`消息卡片` 流式更新最终回复；`纯文本` 在 run 完成后一次性发送。
- **工具调用显示**：控制最终回复卡片 / markdown 中是否展示工具块。
- **COT 过程消息**：`关闭` 只发送最终回复；`简略` 先用 COT 消息展示 agent 的过程文本和工具摘要；`详细` 还会展示工具参数和截断后的输出。

开启 COT 后，bridge 会把过程消息和最终答案拆成两条消息。过程消息用于追踪 agent 做了什么；最终答案仍由 agent 原始文本生成，bridge 不做启发式过滤。若 agent 把最终答案也作为普通流式文本输出，COT 过程消息中可能会出现对应片段。

## lark-cli 身份策略

每个 profile 都使用当前 profile 的 lark-cli 目录：`~/.lark-channel/profiles/<profile>/lark-cli`。agent 子进程会收到指向这个目录的 `LARKSUITE_CLI_CONFIG_DIR`，所以一个 profile 里的个人授权不会共享给另一个 profile。

默认策略是 `bot-only`：lark-cli 使用应用 / bot 身份，不访问个人资源。当用户为了日历、邮箱、云盘等个人资源完成授权后，当前 profile 可以切到 `user-default`，保留应用身份，同时允许已授权的用户身份。owner/admin 可以在 `/config` 查看或切换这个策略；`/status` 会用 `lark-cli: app` 或 `lark-cli: user-ready` 展示当前摘要。

## 工作目录

每个 profile 都可以有一个默认工作目录：`workspaces.default`。新建 profile 时可以传 `--workspace <path>` 作为初始目录；没传时 bridge 会创建一个 profile 托管的默认工作目录。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `workspaces` 字段。

```json
{
  "workspaces": {
    "default": "/Users/me/.lark-channel-workspaces/claude/default"
  }
}
```

bridge 会检查所选目录存在、是目录，并且不是 `/`、Home 根、系统目录或临时目录根这类范围过大的位置。工作目录只是 agent run 的当前目录，不是文件系统 sandbox；agent 实际能访问哪些文件仍取决于本机 agent 进程及其权限模式。

## 权限模式

推荐给用户配置的是 `permissions.defaultAccess` 和 `permissions.maxAccess`。新 profile 默认两项都是 `full`，以保持 bridge 的本地工具、授权流程、文件写入等能力完整可用。如需收紧权限，可以改成 `workspace` 或 `read-only`；收紧后本地工具执行、登录 / 授权流程、文件写入等能力可能受限。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `permissions` 字段。

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

模式映射：

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

旧版 `sandbox` 字段仍可读取。bridge 保存 profile 后，会把该设置迁移为 canonical `permissions`。

### 按 profile 限制工具

`toolPolicy` 是每个 profile 的可选字段，与 `permissions.defaultAccess` / `maxAccess` 独立。下面都是 **profile 内部的字段片段**，请添加到 `~/.lark-channel/config.json` 的 `profiles.<profile>` 下，不要用片段覆盖整个配置文件。未配置时保持现有工具行为；修改后重启对应 bridge 进程，再用 `/status` 查看是否启用。

| 字段 | 作用 |
|---|---|
| `toolPolicy.claude.allowTools` | 内置工具白名单。省略表示不设置白名单；`[]` 表示禁用全部内置工具。 |
| `toolPolicy.claude.denyTools` | 禁止指定工具或工具调用模式，可单独使用，也可和白名单一起使用。 |
| `toolPolicy.codex.nativeRules` | 设为 `true` 后，从该 profile 的独立 `CODEX_HOME/rules/` 加载 Codex 原生规则。 |

#### Claude Code

例如只开放 `Read`、`Edit`，并禁止读取指定目录：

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

`allowTools` 会传给 Claude 的 `--tools`。白名单只接受普通内置工具名；`Bash`、`PowerShell`、`Agent`、CLI 特殊值 `default` 以及 MCP 工具名都不能列入。只要配置了 `allowTools`，bridge 还会禁止全部 `mcp__*` 工具。`denyTools` 会传给 `--disallowedTools`，规则可以写工具名或模式，例如 `Read(./secrets/**)`；禁止规则与白名单同时配置时仍生效。规则名须以英文字母或下划线开头，不能包含 `& | < > ^ % "` 或换行，以免 Windows 命令包装器误解析。

若需要保留 shell 工具，同时禁止部分命令，**省略** `allowTools`，只配置禁止名单：

```json
{
  "toolPolicy": {
    "claude": {
      "denyTools": ["Bash(rm *)", "PowerShell(Remove-Item *)"]
    }
  }
}
```

这类模式只匹配 Claude 识别的工具调用；通过其他命令、脚本或子进程仍可能产生相同效果。需要文件系统硬隔离时，应同时收紧 `permissions` 或使用操作系统隔离。

#### Codex

Codex 的允许、禁止命令写在原生 `.rules` 文件中；bridge 配置只负责启用规则和选择独立目录：

```json
{
  "codex": { "binaryPath": "codex", "inheritCodexHome": false },
  "toolPolicy": { "codex": { "nativeRules": true } }
}
```

`codex.inheritCodexHome` **必须为 `false`**；不能同时设置 `codex.codexHome` 或 `codex.ignoreUserConfig: true`。将至少一个 `.rules` 文件放到 `~/.lark-channel/profiles/<profile>/codex-home/rules/`。Windows 上 `~` 对应当前运行 bridge 的账户目录；若设置了 `LARK_CHANNEL_HOME`，从该目录下的 `profiles/<profile>/codex-home/rules/` 查找。缺少规则文件时任务会在启动 Codex 前失败。独立 `CODEX_HOME` 的登录状态也独立，需要在该目录下完成一次 Codex 登录。

`default.rules` 示例：

```python
prefix_rule(pattern = ["gh", "pr", "view"], decision = "allow")
prefix_rule(pattern = ["rm"], decision = "forbidden")
```

启用后 bridge 不再传 `--ignore-rules`。用 `codex execpolicy check --rules <规则文件> -- <命令>` 测试匹配结果。`allow` 是对匹配命令的原生放行规则，**不是“只允许这些命令”的白名单**；Codex 规则主要控制沙箱外命令，`full` 模式下不能依靠它拦截所有命令或 MCP 工具。项目仍以 `approval_policy="never"` 启动 Codex，需人工批准的规则不会在聊天中弹出交互确认。

## 数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-channel/config.json` | root config，包含 profiles 和 active profile |
| `~/.lark-channel/active-profile` | 最近选择的 profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | 会话状态 |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | agent-aware 会话索引 |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | 当前和命名工作空间绑定 |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | profile 本地加密 secret |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | 当前 profile 的 lark-cli 目录 |
| `~/.lark-channel/profiles/<profile>/media/` | 附件缓存 |
| `~/.lark-channel/profiles/<profile>/logs/` | 结构化运行日志 |
| `~/.lark-channel/registry/processes.json` | 本机进程注册表 |
| `~/.lark-channel/registry/locks/` | profile lock 和 app lock |

终端和后台服务的可读运行日志以事件发生时间开头，例如 `[2026-12-03T10:23:45.123+08:00] ▶ run start …`。时间使用运行机器的本地时区。同时写入 JSONL 的事件，其 `ts` 字段使用同一个时间值。

设置 `LARK_CHANNEL_HOME=/path/to/state` 可以迁移整棵本地状态目录。`LARK_CHANNEL_LOG_DAYS` 可以调整日志保留天数。

## 访问控制

**聊天访问默认是私有的：开箱即用时，只有"你"能在私聊和群聊里用这个 bot。** 这里的"你" = 创建 / 拥有这个飞书应用的人（也就是扫码把 bot 建起来的那位）。bot 会自动从飞书查出谁是应用 owner，所以**一个人用聊天入口完全不用配置**——你私聊它、在任意群里 @它都正常工作，其他人的聊天消息会被静默忽略（bot 不会回"你没权限"，免得暴露自己的存在）。云文档评论按文档权限生效，见下文。

想让别的同事或某些群也能用，就把他们加进下面三类名单：

| 名单 | 控制谁 | 加入 | 移除 |
|------|--------|------|------|
| **允许私聊的用户** | 谁可以私聊 bot | `/invite user @某人` | `/remove user @某人` |
| **响应的群** | bot 在哪些群里对**群内所有人**响应 | `/invite group`（当前群）/ `/invite all group`（bot 所在的全部群） | `/remove group`（当前群） |
| **管理员** | 谁能改设置、并能在任意群用 bot | `/invite admin @某人` | `/remove admin @某人` |

> `/invite`、`/remove` 这些命令只有**你（创建者）和管理员**能发。命令里 @ 的是**对方**（不是 @ bot），bot 会自动把 @ 解析成对应的人，你不用手动去找 ID。

### 两种"畅通无阻"的身份

- **你（创建者）**：不受任何名单限制——私聊、任意群、所有命令都能用，而且**永远锁不死自己**：哪怕名单配乱了，回到 bot 私聊发 `/config` 总能进来。在飞书后台把应用 owner 转给别人后，bot 也会自动跟着切换。
- **管理员**：能私聊、能用 `/config` 等管理命令，而且**不受"响应的群"名单限制**——无论群在不在名单里，bot 都会回他们。适合给一起维护 bot 的同事。

### 几种常见配置

- **只给自己用** → 什么都不用做，默认就是。
- **让某个同事能私聊 bot** → `/invite user @他`
- **让某个工作群里所有人都能用** → 在那个群里发 `/invite group`
- **第一次配，想把 bot 已经在的群一次性全开放** → 发 `/invite all group` 一键拉取 bot 所在的全部群加入名单，之后再用 `/remove group` 删掉不想要的
- **再拉个人一起当管理员** → `/invite admin @他`

### 还需要知道的

- 改完**下一条消息**就生效，不用重启。
- **群里默认要先 @bot 才会回**（私聊不用 @）。这是另一个独立开关（`/config` →"群里需要 @ bot"），和上面的名单是两回事。
- 陌生人发消息一律静默丢弃，不会有任何回复。唯一的例外：有人在一个还没开放的群里 @bot，bot 会回一句友好提示，告诉他可以让管理员发 `/invite group` 开放这个群。
- 云文档评论按文档权限生效：能在支持的文档里评论并 @bot 的人可以触发回复。

### 在飞书和企业微信群中恢复会话

1. 先按原有规则开放聊天权限。在目标群中，机器人所有者或管理员发送 `@机器人 /invite resume` 开启恢复。重复执行不会清除已有绑定。`/invite group` 和 `/invite all group` 只管理普通群访问。
2. 收到群消息的机器人按当前引擎处理 `@机器人 /resume use <原始会话ID>`。群成员和能向该机器人发送消息的应用都可操作。群内不列出历史。私聊继续用一次性候选令牌。
3. 管理员发送 `@机器人 /remove resume` 关闭后续切换，保留记录。若要退出当前会话，另发 `/new`。

群恢复配置放在 `~/.lark-channel/config.json` 的根节点，与 `profiles` 同级。共用该配置的机器人共享开关和会话归属。下面只展示新增字段。手工编辑后下一次恢复命令即读取最新配置。

```json
{
  "groupResume": {
    "feishu": {
      "oc_example": { "enabled": true, "codex": ["example-thread-id"], "claude": [] }
    },
    "wecom": {
      "example-chat-id": { "enabled": true, "codex": [], "claude": ["example-session-id"] }
    }
  }
}
```

新版在群内新建的会话自动记入根配置同目录的 `group-sessions.json`，切换和重启均保留。升级前未登记的会话、后台生成的视频会话和其他本机会话须由管理员将原始 ID 填入目标群对应的数组。向群开放前确认会话内容适合群内成员查看。不得将同一引擎的会话 ID 绑定给多个群或平台，发生冲突时拒绝恢复。

恢复时核验接收机器人的当前策略和真实工作目录。Codex 须能通过相同的 CODEX_HOME 读取线程，Claude Code 须能访问该目录对应的本机会话文件。成功回执表示已选中会话，下一条消息才执行续聊。权限不足、目录不符或找不到会话时，先核查配置和原会话所在机器。多个版本共用配置时，旧版本保存配置可能丢弃新字段，请先备份配置。

### 高级：直接改配置文件

不想在飞书里点的话，`/invite`、`/config` 背后写的是 `~/.lark-channel/config.json` 中对应 profile 的 `access` 字段。空白名单表示这个名单没人，不表示所有人都能用。下面只是 profile 里的字段片段，不要整段覆盖 `config.json`：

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

`allowedUsers` / `admins` 填用户 `open_id`，`allowedChats` 填群 `chat_id`。手动找 ID 最简单的办法：让对方给 bot 发条消息（群里就 @ 它一下），然后看当前 profile 的日志：

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/<profile>/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

每行都带 `chatId`（群 / 私聊 ID）和 `senderId`（用户 `open_id`）。手改完后**重启 bridge**，或在允许的 admin 上下文里发 `/reconnect` 让它生效。日常调整还是 `/invite` / `/config` 更省事，直接改文件主要用于部署脚本预填。

## 云文档评论

云文档评论不再需要单独绑定工作目录或维护文档白名单。支持的文档评论里 @bot 后，bridge 会在同一个评论线程里回复。评论运行复用文档级 session key；没有记录过文档 cwd 时回退到用户 home 目录。

## 常见问题

**bot 没反应 / agent 不回复**：通常是本机 `claude` 或 `codex` CLI 没登录，或者当前会话指向了不存在的工作目录。发 `/status` 看当前状态；`/new` 重开会话往往就好。

**agent 子进程假死（卡片停在最后一帧不动）**：支持 idle 探活。agent 一段时间没输出就会被 SIGTERM kill，卡片末尾会标出自动终止原因。默认关闭。开启方式：`/config` 设全局值（分钟），或 `/timeout 10` 只对当前会话生效；`/timeout off` 关掉当前会话的探活；`/timeout default` 清掉会话覆盖，回退到全局设置。

**图片发过去 agent 说看不到**：升级到最新版，0.1.0 之前的版本有文件名去重 bug。

## 测试与 CI

本地检查：

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` 包含 unit、integration 和 process-level adapter 测试。CI 在 macOS、Ubuntu、Windows 上执行 `pnpm install --frozen-lockfile`、`pnpm test`、`pnpm typecheck` 和 `pnpm build`。

完成上面的构建后，运行 `npm pack --ignore-scripts` 打包当前源码。后续安装命令中的 `<version>` 请替换为 npm 输出的包文件名中的版本号。

包包含编译产物和运行入口，不包含机器人凭据、项目 node_modules；测试机安装时会下载运行依赖。

1. 在测试机安装到独立目录，避免覆盖全局正式版：

~~~powershell
npm install --prefix D:\bridge-test "./lark-channel-bridge-<version>.tgz"
~~~

3. 使用独立测试配置启动：

$env:LARK_CHANNEL_HOME = 'D:\bridge-test-data'

# 交互输入测试机器人的凭据
& D:\bridge-test\node_modules\.bin\lark-channel-bridge.cmd profile create wx-test --agent claude --channel wecom

& D:\bridge-test\node_modules\.bin\lark-channel-bridge.cmd run --profile wx-test  

测试机需安装并登录 Claude 或 Codex；测试企业微信业务工具还需安装、授权 wecom-cli。测试机器人也应独立使用，避免同一机器人长连接互相踢下线。

## 从源码部署到生产环境

在当前源码目录执行以下命令。安装时使用本次打包输出的文件名，然后重启 Bridge 服务。

~~~powershell
pnpm build
npm pack --ignore-scripts
npm install -g "./lark-channel-bridge-<version>.tgz"
~~~

## 可选：遥测（Telemetry）

默认情况下 bridge **不上报任何数据**：没有指标、没有日志离开你的机器，也不引入任何遥测依赖。下面这个钩子在你主动开启前完全是空操作。

想接自己的监控时，用环境变量指向一个 default export（或导出 `createAdapter`）`AdapterFactory` 的模块：

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package lark-channel-bridge start
```

该模块会收到每一条 `log.*` 事件，以及错误 / 指标钩子，转发到任何你想要的地方。接口从包根导出：

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'lark-channel-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* 上报事件 */},
  recordError(err, ctx) {/* 上报异常 */},
  recordMetric(name, value, tags) {/* 上报指标 */},
  flush(timeoutMs) {/* 冲刷缓冲事件 */},
});
export default createAdapter;
```

模块不存在、工厂函数不合法、或者 adapter 抛错，都会降级为空操作——遥测永远不会阻止 bridge 启动，也不会打断日志。

## 许可

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="飞书反馈群二维码" width="360">
