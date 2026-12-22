import { redactSecrets } from "./adapter/redact"
import type { DiagnosticState, ProcessHealthSnapshot } from "./adapter/diagnostics"
import type { AgentAdapter } from "./adapter/types"

export type DaemonDiagnosticCategory = "rpc" | "ws" | "relay" | "turn" | "process" | "push" | "account" | "http" | "update"
export type DaemonDiagnosticLevel = "info" | "warn" | "error"

export type DaemonDiagnosticEvent = {
  at: string
  cat: DaemonDiagnosticCategory
  level: DaemonDiagnosticLevel
  msg: string
}

export type DaemonAgentSessionSummary = {
  agent: string
  state: "ready" | "unsupported" | "timeout" | "failed"
  runtimeScope?: "session" | "configuration"
  permissionSource?: "native" | "override" | "unknown"
  mcp?: { state: DiagnosticState; total: number; enabled: number; failed: number; error?: string }
  hooks?: { state: DiagnosticState; enabled: number; errors: number; pendingTrust?: number }
}

export type TurnActivitySummary = {
  agent: string
  turns: number
  stalledTurns: number
  recoveredTurns: number
  recoveryRate: number
  writingP95Ms: number
  thinkingP95Ms: number
}

export type DaemonDiagnosticsSnapshot = {
  schemaVersion: 1
  rudderdVersion: string
  platform: string
  arch: string
  uptimeSec: number
  memoryRssMiB: number
  connectedClients: number
  runningTurns: number
  pendingApprovals: number
  agents: Array<{ id: string; available: boolean; version?: string; reason?: string }>
  processHealth: ProcessHealthSnapshot
  agentSession?: DaemonAgentSessionSummary
  turnActivity?: TurnActivitySummary[]
  events: DaemonDiagnosticEvent[]
}

const POSIX_HOME_RE = /\/(Users|home)\/[^/\s"'\\]+/g
const WINDOWS_USER_RE = /([A-Za-z]:\\Users\\)[^\\\s"']+/gi
const CONTAINER_UUID_RE =
  /(\/Containers\/(?:Data|Shared|Bundle)\/(?:Application|AppGroup|PluginKitPlugin)\/)[0-9a-f-]{36}/gi
const DEVICE_UUID_RE = /(\/Devices\/)[0-9a-f-]{36}/gi
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const IPV4_RE = /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w.])/g
const IPV6_RE = /(?<![\w:])(?=[0-9a-f:]*(?:[a-f]|::))(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi
const PRIVATE_HOST_RE = /(?<![\w.-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ts\.net|local|lan|home|internal)(?![\w-])/gi

/**
 * Strips credentials, usernames in local paths, container/device UUIDs, emails, and host/IP literals
 * so daemon diagnostic snapshots remain non-secret even when an upstream error carries raw context.
 */
export function sanitizeDiagnosticText(text: string, maxChars = 240): string {
  let out = redactSecrets(text)
  out = out.replace(POSIX_HOME_RE, "/$1/~")
  out = out.replace(WINDOWS_USER_RE, "$1~")
  out = out.replace(CONTAINER_UUID_RE, "$1<container>")
  out = out.replace(DEVICE_UUID_RE, "$1<device>")
  out = out.replace(EMAIL_RE, "[email]")
  out = out.replace(IPV4_RE, "[host]")
  out = out.replace(IPV6_RE, "[host]")
  out = out.replace(PRIVATE_HOST_RE, "[host]")
  out = out.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim()
  if (maxChars > 0 && out.length > maxChars) {
    return `${out.slice(0, Math.max(1, maxChars - 1))}…`
  }
  return out
}

export function sanitizeProcessHealth(health: ProcessHealthSnapshot): ProcessHealthSnapshot {
  return {
    live: health.live,
    recentRecycles: health.recentRecycles.map((entry) => ({
      ...entry,
      ...(entry.detail ? { detail: sanitizeDiagnosticText(entry.detail, 180) } : {}),
    })),
    recentHandoffs: health.recentHandoffs,
  }
}

export class DaemonDiagnosticLog {
  private readonly entries: DaemonDiagnosticEvent[] = []
  private readonly maxEntries: number
  private readonly maxLineChars: number
  private readonly now: () => number

  constructor(options: { maxEntries?: number; maxLineChars?: number; now?: () => number } = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 300)
    this.maxLineChars = Math.max(32, options.maxLineChars ?? 240)
    this.now = options.now ?? Date.now
  }

  record(cat: DaemonDiagnosticCategory, level: DaemonDiagnosticLevel, msg: string): void {
    try {
      const sanitized = sanitizeDiagnosticText(msg, this.maxLineChars)
      if (!sanitized) return
      this.entries.push({
        at: new Date(this.now()).toISOString(),
        cat,
        level,
        msg: sanitized,
      })
      if (this.entries.length > this.maxEntries) {
        this.entries.splice(0, this.entries.length - this.maxEntries)
      }
    } catch {
      // Diagnostic recording must never break runtime traffic.
    }
  }

  recent(limit = 120, maxBytes = 16 * 1024): DaemonDiagnosticEvent[] {
    if (limit <= 0 || maxBytes <= 0 || this.entries.length === 0) return []
    const collected: DaemonDiagnosticEvent[] = []
    let used = 2 // surrounding JSON array brackets
    for (let index = this.entries.length - 1; index >= 0 && collected.length < limit; index -= 1) {
      const entry = this.entries[index]!
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + (collected.length > 0 ? 1 : 0)
      if (used + entryBytes > maxBytes) break
      used += entryBytes
      collected.push(entry)
    }
    collected.reverse()
    return collected
  }

  get size(): number {
    return this.entries.length
  }
}

export async function summarizeSessionAgentDiagnostics(
  adapter: AgentAdapter | undefined,
  agentId: string,
  cwd: string,
  permissionMode: string,
  nativeId: string | undefined,
  timeoutMs = 3000,
): Promise<DaemonAgentSessionSummary> {
  if (!adapter?.diagnostics) {
    return { agent: agentId, state: "unsupported" }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const probePromise = adapter.diagnostics(cwd, nativeId)
    // Prevent an unhandled rejection if the probe rejects after the timeout has already won the race.
    probePromise.catch(() => undefined)
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs))
      timer.unref?.()
    })
    const outcome = await Promise.race([probePromise, timeoutPromise])
    if (outcome === "timeout") {
      return { agent: agentId, state: "timeout" }
    }
    const enabledMcp = outcome.mcp.servers.filter((server) => server.enabled).length
    const failedMcp = outcome.mcp.servers.filter((server) => server.state === "failed").length
    return {
      agent: outcome.agent || agentId,
      state: "ready",
      ...(outcome.runtimeScope ? { runtimeScope: outcome.runtimeScope } : {}),
      permissionSource: permissionMode === "native" ? outcome.permissionSource : "override",
      mcp: {
        state: outcome.mcp.state,
        total: outcome.mcp.servers.length,
        enabled: enabledMcp,
        failed: failedMcp,
        ...(outcome.mcp.error ? { error: sanitizeDiagnosticText(outcome.mcp.error, 120) } : {}),
      },
      hooks: {
        state: outcome.hooks.state,
        enabled: outcome.hooks.enabled,
        errors: outcome.hooks.errors,
        ...(outcome.hooks.pendingTrust !== undefined ? { pendingTrust: outcome.hooks.pendingTrust } : {}),
      },
    }
  } catch {
    return { agent: agentId, state: "failed" }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
