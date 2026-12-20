// Text rudderd writes for the phone to show, as a stable code with its arguments beside the Simplified Chinese text it
// has always sent. A phone that knows the code words it in its own language (`apps/apple/App/DaemonCopy.swift`, whose catalog
// keys are these same texts); an older phone, or one that does not know a code, shows `text`. An argument is plain
// (a command, a path, an agent's label, an error the agent wrote) or another piece of copy, worded the same way.

export type PhoneCopyArg = string | PhoneCopy
export type PhoneCopy = { code: string; args?: Record<string, PhoneCopyArg>; text: string }

function textOf(arg: PhoneCopyArg): string {
  return typeof arg === "string" ? arg : arg.text
}

export function isPhoneCopy(value: unknown): value is PhoneCopy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const copy = value as { code?: unknown; text?: unknown }
  return typeof copy.code === "string" && typeof copy.text === "string"
}

/** The copy an error carries (`withCopy`), if any. */
export function copyOf(error: unknown): PhoneCopy | undefined {
  const copy = (error as { copy?: unknown } | null)?.copy
  return isPhoneCopy(copy) ? copy : undefined
}

/** An Error whose message is the copy's text and that keeps the copy for the phone. */
export function copyError(copy: PhoneCopy, fields: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(copy.text), { ...fields, copy })
}

export const phoneCopy = {
  commandMissing: (command: string): PhoneCopy => ({ code: "command_missing", args: { command }, text: `未找到命令 ${command}` }),
  agentSignedOut: (agent: string, command: string): PhoneCopy => ({
    code: "agent_signed_out",
    args: { agent, command },
    text: `${agent} 未登录。请在电脑上运行 ${command}。`,
  }),
  agentSilentTurn: (agent: string): PhoneCopy => ({
    code: "agent_silent_turn",
    args: { agent },
    text: `${agent} 本轮未回复。请在电脑上检查登录状态和 API 密钥。`,
  }),
  agentOutdated: (agent: string, version: string, minimum: string): PhoneCopy => ({
    code: "agent_outdated",
    args: { agent, version, minimum },
    text: `${agent} 版本过低（当前为 ${version}，需要 ${minimum} 或更高版本）。`,
  }),
  agentStartFailed: (agent: string, detail: PhoneCopyArg): PhoneCopy => ({
    code: "agent_start_failed",
    args: { agent, detail },
    text: `${agent} 启动失败：${textOf(detail)}`,
  }),
  // The command on PATH is a link: `path` is the file it resolves to.
  agentStartFailedAt: (agent: string, command: string, path: string, detail: PhoneCopyArg): PhoneCopy => ({
    code: "agent_start_failed_at",
    args: { agent, command, path, detail },
    text: `${agent} 启动失败（${command} → ${path}）：${textOf(detail)}`,
  }),
  // ACP `initialize` named another agent (or none): the command on PATH is not the agent it is configured as.
  agentMismatch: (command: string, agent: string, reported: string): PhoneCopy =>
    reported
      ? { code: "agent_mismatch", args: { command, agent, reported }, text: `${command} 并非 ${agent}（实际返回：${reported}），请检查电脑上的命令路径。` }
      : { code: "agent_mismatch_unnamed", args: { command, agent }, text: `${command} 并非 ${agent}（未返回识别信息），请检查电脑上的命令路径。` },
  // Claude Code's own sign-in: `claude`, then /login inside it. "未登录" keeps `unavailableCode` at auth_required.
  claudeSignedOut: (): PhoneCopy => ({ code: "claude_signed_out", text: "Claude Code 未登录。请在电脑上运行 claude，再输入 /login。" }),
  // Plan 2026-11-17-agent-questions: questions the phone cannot show yet (design v96).
  mcpFormUnsupported: (server: string): PhoneCopy => ({
    code: "mcp_form_unsupported",
    args: { server },
    text: `暂不支持填写 ${server} 请求的 MCP 表单。请求已拒绝。`,
  }),
  mcpUrlUnsupported: (server: string, message: string): PhoneCopy => ({
    code: "mcp_url_unsupported",
    args: { server, message },
    text: `暂不支持 ${server} 请求的浏览器操作（${message}）。请求已拒绝。`,
  }),
  questionSecretSkipped: (agent: string, question: string): PhoneCopy => ({
    code: "question_secret_skipped",
    args: { agent, question },
    text: `暂不支持输入 ${agent} 请求的密钥（「${question}」），已跳过。`,
  }),
  // opencode 2.x speaks another protocol than the 1.x rudderd drives.
  opencodeUnsupportedMajor: (): PhoneCopy => ({ code: "opencode_unsupported_major", text: "暂不支持 opencode 2.x" }),
  // pi-acp's session ids are UUIDs; pi's own RPC resumes by session file path.
  piLegacySession: (): PhoneCopy => ({ code: "pi_legacy_session", text: "此会话由旧版协议创建，请新建会话继续" }),
  agentUnknown: (agent: string): PhoneCopy => ({ code: "agent_unknown", args: { agent }, text: `未知 Agent：${agent}` }),
  agentUnavailable: (agent: string, reason?: PhoneCopyArg): PhoneCopy => {
    const why = reason ?? { code: "reason_unknown", text: "未知原因" }
    return { code: "agent_unavailable", args: { agent, reason: why }, text: `${agent} 不可用：${textOf(why)}` }
  },
  cwdUnavailable: (path: string, detail: PhoneCopyArg): PhoneCopy => ({
    code: "cwd_unavailable",
    args: { path, detail },
    text: `工作目录不可用：${path}（${textOf(detail)}）`,
  }),
  hiddenPath: (): PhoneCopy => ({ code: "hidden_path", text: "暂不支持访问隐藏文件（以 . 开头）" }),
  // A terminal opened the session between the send and the agent's start (handoff §2 rule 3).
  terminalTookOver: (): PhoneCopy => ({ code: "terminal_took_over", text: "会话已在电脑终端中打开，本轮未启动。" }),
  nativeWriterBusy: (): PhoneCopy => ({ code: "native_writer_busy", text: "原 Codex 会话仍在电脑的其他客户端中打开，请关闭后重试。" }),
  // Shown before the reply when a stale --resume id forced a fresh Claude session.
  staleResume: (): PhoneCopy => ({
    code: "stale_resume",
    text: "原 Claude 会话已失效，本轮已在新会话中继续（不包含此前上下文）",
  }),
  // The first message of the sample session a fresh install starts with.
  welcome: (): PhoneCopy => ({ code: "welcome", text: "Rudder 已就绪。发送一条消息即可开始。" }),
  demoTitle: (): PhoneCopy => ({ code: "demo_title", text: "示例会话" }),
}
