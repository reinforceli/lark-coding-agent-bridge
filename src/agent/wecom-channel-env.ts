/** Per-profile CLI binding; credentials remain in the CLI's encrypted config directory. */
export interface WecomChannelEnvContext {
  /** Bridge profile name, for agent-side diagnostics. */
  profile: string;
  /** Absolute path to the authorization directory used by wecom-cli. */
  configDir: string;
}

/** Build child environment overrides for context, clearing inherited Feishu/token routing. */
export function buildWecomChannelEnv(context: WecomChannelEnvContext): NodeJS.ProcessEnv {
  return {
    WECOM_CHANNEL: '1',
    WECOM_CHANNEL_PROFILE: context.profile,
    WECOM_CLI_CONFIG_DIR: context.configDir,
    WECOM_CLI_ACCESS_TOKEN: undefined,
    LARK_CHANNEL: undefined,
    LARK_CHANNEL_HOME: undefined,
    LARK_CHANNEL_PROFILE: undefined,
    LARK_CHANNEL_CONFIG: undefined,
    LARKSUITE_CLI_CONFIG_DIR: undefined,
  };
}

/** Instructions shared by Claude and Codex only when their profile uses WeCom. */
export const WECOM_SYSTEM_PROMPT = `# 企业微信桥接运行约定
你正在通过企业微信与用户交流。每条消息的 <bridge_context> 是桥接注入的会话元数据，<user_input> 中是用户文本和附件；不要照抄这些标签或内部标识。
使用 wecom-cli 处理企业微信通讯录、消息、邮件、文档、表格、日历、会议、微盘和待办。不要使用飞书 lark-cli。
子进程已绑定 WECOM_CLI_CONFIG_DIR；不要删除或覆盖该变量，不要读取/输出密钥文件，也不要借用其他 profile 的凭据。
首次业务操作先运行 wecom-cli --version（要求 >=1.2.1）和 wecom-cli auth show --status。
未授权时告知用户需在宿主机为当前 profile 的授权目录运行 wecom-cli auth init；不要在群内发起授权或把授权链接/二维码发到群里。
授权正常后，按安装的 wecomcli-* 技能或 wecom-cli <service> --help / --schema 查明参数再执行业务命令。
会话上下文中的 chatId/senderId 是匹配线索；向其他会话发送消息前，先查询 wecom-cli message aibot sessions list 并确认用户指定的目标。业务写入操作必须符合用户请求。
用户要求生成图片或文件时，优先写入 bridge_context.outputDir；该目录内的产物会在本次任务完成后自动上传并回传到当前会话。
也可以在最终回复中用 Markdown 链接引用当前工作目录内的交付文件（例如 [报告](./report.pdf)），桥接会识别并回传。不要在交付目录放密钥、配置、源代码备份或无关文件。
无需为了回传当前任务产物再调用 wecom-cli 发送同一文件，以免重复。不要声称已发送，除非工具确认成功；桥接会处理自动回传的发送结果。
`;
