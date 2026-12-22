// Structured agent failures (r48). The phone draws a card per code; any other failure stays
// plain text. Adapters throw `AgentError` when the agent's own protocol names the cause (Codex codexErrorInfo,
// an ACP auth error); everything else is read from the failure text by `classifyAgentFailure`.

import { BUILTIN_AGENT_META } from "./core/builtin-metadata"

export type AgentErrorInfo =
  // resetsAt: ms on the daemon clock, when known.
  | { code: "usage_limit"; resetsAt?: number }
  // command: what to run in a terminal on the computer, when the agent names one.
  | { code: "auth_required"; command?: string }
  // detail: the last lines of the process's stderr.
  | { code: "agent_exited"; exitCode?: number; detail?: string }

export class AgentError extends Error {
  constructor(
    message: string,
    readonly info: AgentErrorInfo,
    options?: { cause?: unknown },
  ) {
    super(message, options)
  }
}

const CUSTOM_LOGIN_COMMANDS = new Map<string, string>()

/** Registers or clears a terminal login hint for a dynamically configured agent. */
export function registerLoginCommand(agent: string, command: string | undefined) {
  if (command) CUSTOM_LOGIN_COMMANDS.set(agent, command)
  else CUSTOM_LOGIN_COMMANDS.delete(agent)
}

export function loginCommand(agent: string, text = ""): string | undefined {
  const named = text.match(/\brun\s+[`'"]?((?:[a-z][\w.-]*\s+)?(?:login|auth\s+login))\b/i)?.[1]
  return named ?? CUSTOM_LOGIN_COMMANDS.get(agent) ?? BUILTIN_AGENT_META[agent]?.loginCommand
}

const STDERR_LINES = 6

/** The tail of a process's stderr, the part that says why it died. */
export function stderrTail(stderr: string): string | undefined {
  const lines = stderr
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
  return lines.length > 0 ? lines.slice(-STDERR_LINES).join("\n") : undefined
}

const USAGE_LIMIT = /usage limit|usageLimitExceeded|limit reached|rate limit(?:ed|(?: has been)? exceeded)|quota (?:has been )?(?:exceeded|reached)|insufficient_quota/i
const AUTH = /\b401\b|unauthori[sz]ed|unauthenticated|not (?:logged|signed) in|please run \/login|invalid api key|authentication (?:failed|required)|requiresOpenaiAuth|未登录/i
const EXITED = /exited(?:\s+early)?\s+(?:with code|\(code)\s*(-?\d+)\)?(?:[^:]*:\s*([\s\S]*))?/i
const RESET_IN_RE = /\bresets\s+in\s+(\d+\s*[dhms](?:\s*\d+\s*[dhms]){0,3})(?!\s*\d+\s*[a-z])(?=$|[^a-z0-9])/i
const DURATION_PART_RE = /(\d+)\s*([dhms])/gi
const MAX_RESET_IN_MS = 365 * 86_400_000
const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
}

/** Parses relative reset countdowns like "Resets in 20h31m42s." into milliseconds. */
export function parseResetInDurationMs(message: string): number | undefined {
  const match = RESET_IN_RE.exec(message)
  if (!match?.[1]) return undefined
  const seenUnits = new Set<string>()
  let totalMs = 0
  for (const part of match[1].matchAll(DURATION_PART_RE)) {
    const value = Number(part[1])
    const unit = part[2]!.toLowerCase()
    const unitMs = DURATION_UNIT_MS[unit]
    if (seenUnits.has(unit) || !Number.isFinite(value) || value < 0 || !unitMs) return undefined
    seenUnits.add(unit)
    totalMs += value * unitMs
  }
  return Number.isFinite(totalMs) && totalMs > 0 && totalMs <= MAX_RESET_IN_MS ? totalMs : undefined
}

/** Reads a failure's text. Undefined: an ordinary error with no card of its own. */
export function classifyAgentFailure(agent: string, message: string, now = Date.now()): AgentErrorInfo | undefined {
  if (USAGE_LIMIT.test(message)) {
    // Claude CLI: "Claude AI usage limit reached|1761944400" (unix seconds).
    const stamp = Number(message.match(/limit reached\|(\d{9,13})/i)?.[1])
    if (Number.isFinite(stamp) && stamp > 0) {
      return { code: "usage_limit", resetsAt: stamp > 1e12 ? stamp : stamp * 1000 }
    }
    const resetInMs = parseResetInDurationMs(message)
    return resetInMs !== undefined ? { code: "usage_limit", resetsAt: now + resetInMs } : { code: "usage_limit" }
  }
  if (AUTH.test(message)) {
    const command = loginCommand(agent, message)
    return command ? { code: "auth_required", command } : { code: "auth_required" }
  }
  const exited = message.match(EXITED)
  if (exited) {
    const info: AgentErrorInfo = { code: "agent_exited", exitCode: Number(exited[1]) }
    const detail = stderrTail(exited[2] ?? "")
    if (detail) info.detail = detail
    return info
  }
  return undefined
}

/** `unavailableCode` for `hello.agents[]`, from a detect reason. */
export function unavailableCode(reason: string | undefined): "not_installed" | "auth_required" | "failed" {
  const text = (reason ?? "").trim()
  if (text.startsWith("未找到命令")) return "not_installed"
  return AUTH.test(text) || /\b403\b/.test(text) ? "auth_required" : "failed"
}
