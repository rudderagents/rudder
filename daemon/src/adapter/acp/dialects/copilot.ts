import { arr, isObject, num, obj, str, type Json } from "../../json"
import { copilotMultiplier, modelLineage } from "../../model-vendor"
import { BackgroundListSkipped, type AgentQuota, type QuotaWindow, type RudderPermissionMode } from "../../types"
import type { AcpDialect, AcpDialectHost } from "../dialect"
import { cachedQuota, clampPercent, classifyQuotaError, killSubprocessWithEscalation, mapQuotaPeriod, parseResetTimestamp, QUOTA_TIMEOUT_MS, QuotaReadError, resolveExecutableAsync } from "../quota"
import { chunkText, CLIENT_INFO, type Connection, isOpen, type LiveSession, type ToolEntry, type Turn, wantedMode } from "../types"

const COPILOT_SESSION_EVENT = "github.com/copilot/sessionEvent"

/** Opt-in `_meta` capability sent on Copilot `initialize` so subagent and session-idle events arrive. */
export const COPILOT_CAPABILITIES_META = {
  "github.com/copilot": { events: ["subagent.started", "subagent.completed", "subagent.failed", "session.idle", "assistant.turn_start"] },
}

const COPILOT_CLIENT_INFO = {
  ...CLIENT_INFO,
  clientCapabilities: { ...CLIENT_INFO.clientCapabilities, _meta: COPILOT_CAPABILITIES_META },
}

const COPILOT_LOST_SESSION = [
  "session event delivery failed: session not found: ",
  "session lock unavailable during is_session_generation_current: acquisition timed out",
]

/** True when Copilot failed with a session-state error requiring process replacement and retry. */
export function copilotLostSession(error: unknown): boolean {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    const rpc = cause as Error & { code?: unknown; data?: unknown }
    if (rpc.code !== -32603) continue
    const texts = [rpc.message, str(obj(rpc.data).details)]
    if (texts.some((text) => COPILOT_LOST_SESSION.some((marker) => text.includes(marker)))) return true
  }
  return false
}

function copilotTask(input: Json): boolean {
  return typeof input.agent_type === "string" && typeof input.prompt === "string"
}

type CopilotSessionState = {
  copilotIdle?: boolean
}

type CopilotTurnState = {
  copilotAgents: Map<string, string>
  copilotSpeech: Map<string, string>
}

const COPILOT_QUOTA_ID = 1
const COPILOT_MONTHLY = { kind: "monthly", minutes: 43200 } as const
const COPILOT_EXTRA_PERIODS: ReadonlyArray<readonly [string, string]> = [
  ["session", "five_hour"],
  ["five_hour", "five_hour"],
  ["daily", "daily"],
  ["weekly", "seven_day"],
  ["seven_day", "seven_day"],
]

function parseCopilotSnapshot(
  raw: unknown,
  period: Pick<QuotaWindow, "kind" | "minutes">,
  now: number,
  limit?: string,
): QuotaWindow | undefined {
  if (!isObject(raw)) return undefined
  if (raw.hasQuota === false || raw.isUnlimitedEntitlement === true) return undefined
  const entitlement = num(raw.entitlementRequests)
  if (entitlement === undefined || entitlement <= 0) return undefined

  const remaining = num(raw.remainingPercentage)
  const used = num(raw.usedRequests)
  const usedPercent =
    remaining !== undefined
      ? clampPercent(100 - remaining)
      : used !== undefined
        ? clampPercent((used / entitlement) * 100)
        : undefined
  if (usedPercent === undefined) return undefined

  const parsedReset = parseResetTimestamp(raw.resetDate)
  // Unused Free tier reports resetDate ~= request clock; omit it so fresh 0% does not look expired.
  const resetsAt = parsedReset !== undefined && !(usedPercent === 0 && parsedReset <= now + 5_000) ? parsedReset : undefined
  return {
    ...(limit ? { limit } : {}),
    ...period,
    usedPercent,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

/**
 * Parse GitHub Copilot headless JSON-RPC `account.getQuota` result into metered subscription windows.
 */
export function copilotQuota(raw: unknown, now = Date.now()): AgentQuota | undefined {
  if (!isObject(raw) || !isObject(raw.quotaSnapshots)) return undefined
  const snapshots = raw.quotaSnapshots
  const windows: QuotaWindow[] = []

  const primary =
    parseCopilotSnapshot(snapshots.premium_interactions, COPILOT_MONTHLY, now) ??
    parseCopilotSnapshot(snapshots.chat, COPILOT_MONTHLY, now)
  if (primary) windows.push(primary)

  for (const [key, periodName] of COPILOT_EXTRA_PERIODS) {
    const win = parseCopilotSnapshot(snapshots[key], mapQuotaPeriod(periodName), now)
    if (win) windows.push(win)
  }

  if (!windows.length) {
    const completions = parseCopilotSnapshot(snapshots.completions, COPILOT_MONTHLY, now, "Completions")
    if (completions) windows.push(completions)
  }
  return windows.length ? { windows, updatedAt: now } : undefined
}

function headerBoundary(buffer: Buffer): { index: number; sepLen: number } | undefined {
  const crlf = buffer.indexOf("\r\n\r\n")
  const lf = buffer.indexOf("\n\n")
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) return { index: crlf, sepLen: 4 }
  if (lf >= 0) return { index: lf, sepLen: 2 }
  return undefined
}

async function readCopilotQuota(command: readonly string[]): Promise<AgentQuota | undefined> {
  const bin = await resolveExecutableAsync(command)
  if (!bin) return undefined
  const proc = Bun.spawn([bin, "--headless", "--stdio", "--no-auto-update"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  })
  const reader = proc.stdout.getReader()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void reader.cancel().catch(() => {})
    try {
      proc.kill("SIGTERM")
    } catch {}
  }, QUOTA_TIMEOUT_MS)
  timer.unref?.()

  try {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: COPILOT_QUOTA_ID, method: "account.getQuota", params: {} })
    const frame = `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`
    await proc.stdin.write(frame)
    await proc.stdin.flush?.()

    const MAX_QUOTA_BYTES = 1024 * 1024
    let buffer: Buffer = Buffer.alloc(0)
    while (!timedOut) {
      const { value, done } = await reader.read()
      if (done) break
      if (buffer.length + value.byteLength > MAX_QUOTA_BYTES) {
        throw new QuotaReadError("transient", "copilot quota response exceeded 1 MiB limit")
      }
      buffer = buffer.length ? Buffer.concat([buffer, value]) : Buffer.from(value)
      while (true) {
        const boundary = headerBoundary(buffer)
        if (!boundary) break
        const header = buffer.subarray(0, boundary.index).toString("latin1")
        const match = /^content-length:\s*(\d+)\s*$/im.exec(header)
        if (!match) throw new QuotaReadError("transient", "copilot quota response missing Content-Length header")
        const length = Number(match[1])
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_QUOTA_BYTES) {
          throw new QuotaReadError("transient", `copilot quota response Content-Length out of bounds: ${match[1]}`)
        }
        const bodyStart = boundary.index + boundary.sepLen
        const bodyEnd = bodyStart + length
        if (buffer.length < bodyEnd) break
        const body = buffer.subarray(bodyStart, bodyEnd).toString("utf8")
        buffer = buffer.subarray(bodyEnd)
        const msg = JSON.parse(body) as unknown
        if (isObject(msg) && msg.id === COPILOT_QUOTA_ID) {
          if (msg.error !== undefined) {
            const errMsg = isObject(msg.error) && typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error)
            throw new QuotaReadError(classifyQuotaError(errMsg), `copilot account.getQuota failed: ${errMsg}`)
          }
          return copilotQuota(msg.result)
        }
      }
    }
    if (timedOut) throw new QuotaReadError("transient", `copilot quota timed out after ${QUOTA_TIMEOUT_MS} ms`)
    throw new QuotaReadError("transient", "copilot quota process exited without response")
  } finally {
    clearTimeout(timer)
    void reader.cancel().catch(() => {})
    try {
      await proc.stdin.end()
    } catch {}
    await killSubprocessWithEscalation(proc)
  }
}

function createCopilotInstance(host: AcpDialectHost) {
  const copilotLimits = cachedQuota(host.label, (options) => {
    if (options?.noSpawn) return Promise.reject(new BackgroundListSkipped(`${host.label} has no warm quota cache`))
    return readCopilotQuota(host.command)
  }, {
    credentialsChangedAt: host.credentialsChangedAt,
  })
  const sessionStates = new WeakMap<LiveSession, CopilotSessionState>()
  const turnStates = new WeakMap<Turn, CopilotTurnState>()

  const getSession = (session: LiveSession): CopilotSessionState => {
    let state = sessionStates.get(session)
    if (!state) {
      state = {}
      sessionStates.set(session, state)
    }
    return state
  }

  const getTurn = (turn: Turn): CopilotTurnState => {
    let state = turnStates.get(turn)
    if (!state) {
      state = { copilotAgents: new Map(), copilotSpeech: new Map() }
      turnStates.set(turn, state)
    }
    return state
  }

  function copilotEvent(sessions: Map<string, LiveSession>, params: Json) {
    const session = sessions.get(str(params.sessionId))
    if (session && !params.agentId && (params.type === "session.idle" || params.type === "assistant.turn_start")) {
      const sState = getSession(session)
      sState.copilotIdle = params.type === "session.idle"
      if (sState.copilotIdle && session.turn?.continuation && !session.loading) session.turn.releaseHold?.()
      return
    }
    const turn = session?.turn
    const agentId = str(params.agentId)
    const callId = str(obj(params.data).toolCallId)
    if (!turn || !agentId || !callId) return
    const tState = getTurn(turn)
    const entry = turn.tools.get(callId)
    if (params.type === "subagent.started") {
      tState.copilotAgents.set(agentId, callId)
      const input = obj(entry?.raw.rawInput)
      if (!entry || input.mode !== "background") return
      entry.raw.copilotBackground = agentId
      turn.background.start(agentId, { kind: "subagent", title: str(input.description) || str(input.name), toolId: entry.id })
    } else if (params.type === "subagent.completed" || params.type === "subagent.failed") {
      if (!entry?.raw.copilotBackground || entry.raw.copilotEnded) return
      const completed = params.type === "subagent.completed"
      const output = completed ? (tState.copilotSpeech.get(agentId) ?? "").trim() : str(obj(params.data).error)
      entry.raw.copilotEnded = { status: completed ? "completed" : "failed", ...(output ? { output } : {}) }
      turn.background.end(agentId, completed ? "done" : "failed")
    } else return
    host.emitTool(turn, entry, callId)
  }

  return {
    limits: copilotLimits,
    async applyModeExtras(conn: Connection, session: LiveSession, mode: RudderPermissionMode) {
      if (!session.config.some((entry) => entry.category === "permissions")) return
      if (mode === "bypassPermissions") {
        const agent = wantedMode(session, "ask")
        if (agent) {
          await host.call(conn.rpc, "session/set_mode", { sessionId: session.id, modeId: agent })
          session.modeId = agent
        }
      }
      await host.setOption(conn, session, "permissions", mode === "bypassPermissions" ? "on" : "off")
    },
    onNotification(sessions: Map<string, LiveSession>, method: string, params: Json) {
      if (method === COPILOT_SESSION_EVENT) copilotEvent(sessions, params)
    },
    onCollectWake(session: LiveSession) {
      const sState = getSession(session)
      if (sState.copilotIdle) sState.copilotIdle = false
    },
    absorbSubagentUpdate(turn: Turn, update: Json) {
      const callId = str(update.toolCallId)
      if (callId && turn.childCalls.has(callId)) return true
      const agentId = str(obj(obj(update._meta)["github.com/copilot"]).agentId)
      if (!agentId) return false
      const tState = getTurn(turn)
      const parent = tState.copilotAgents.get(agentId) || ""
      if (!parent || !turn.tools.has(parent)) return true
      if (callId) turn.childCalls.add(callId)
      if (update.sessionUpdate === "agent_message_chunk") {
        tState.copilotSpeech.set(agentId, (tState.copilotSpeech.get(agentId) ?? "") + chunkText(update))
      }
      return true
    },
    useContinuationQuietTimer(session: LiveSession) {
      return getSession(session).copilotIdle === undefined
    },
    afterContinuationFold(session: LiveSession, turn: Turn) {
      if (getSession(session).copilotIdle) turn.releaseHold?.()
    },
    async onPromptError(conn: Connection, session: LiveSession, turn: Turn, error: unknown) {
      if (copilotLostSession(error)) {
        await conn.rpc.close()
        turn.closed = undefined
        throw Object.assign(error as Error, { lostSession: { nativeId: session.id, heard: turn.heard ?? false } })
      }
    },
  }
}

/** GitHub Copilot CLI ACP dialect: capability opt-in, `sessionEvent` subagents/idle, todo suppression, and lost-session recovery. */
export const copilotDialect: AcpDialect = {
  name: "copilot",
  keepDefaultModelInPlace: true,
  initializeParams() {
    return COPILOT_CLIENT_INFO
  },
  parseModelMeta(model) {
    const multiplier = copilotMultiplier(obj(model._meta).copilotUsage)
    const priceTier = str(obj(model._meta).copilotPriceCategory)
    return {
      ...(multiplier !== undefined ? { multiplier } : {}),
      ...(priceTier ? { priceTier } : {}),
    }
  },
  enrichModel(model, unique, meta) {
    const multiVendor = unique.some(({ id }) => meta.get(id)?.multiplier !== undefined)
    return multiVendor ? { ...model, ...modelLineage(model.id) } : model
  },
  isSubagentMeta(meta) {
    return Boolean(obj(meta["github.com/copilot"]).agentId)
  },
  classifyMessageChunk(update, text, ctx) {
    if (!update.messageId && text.startsWith("Info: ")) return "ignore"
    if (!update.messageId && text.startsWith("Error: ")) return "notice"
    if (ctx?.turn && !ctx.turn.text && /^Info: \S/.test(text) && [...ctx.turn.tools.values()].some((entry) => isOpen(entry.raw, copilotDialect))) {
      return "ignore"
    }
    return "normal"
  },
  shouldHideToolCall(kind, update) {
    return kind === "tool_call" && update.kind === "other" && /\btodos\b/i.test(str(obj(update.rawInput).query))
  },
  isToolOpen(raw) {
    return raw.copilotBackground ? !raw.copilotEnded : undefined
  },
  resolveToolName(raw, _native, _kind, standardName) {
    return copilotTask(obj(raw.rawInput)) ? "Agent" : standardName
  },
  resolveToolExitCode(raw, standardExitCode) {
    if (standardExitCode !== undefined) return standardExitCode
    for (const item of arr(obj(raw.rawOutput).contents)) {
      const content = obj(item)
      if (content.type === "shell_exit" && typeof content.exitCode === "number") return content.exitCode
    }
    return undefined
  },
  formatToolEvent(entry: ToolEntry, event) {
    if (!entry.raw.copilotBackground) return event
    const ended = obj(entry.raw.copilotEnded)
    const next = {
      ...event,
      status: ended.status === "failed" ? ("failed" as const) : ended.status === "completed" ? ("completed" as const) : ("running" as const),
    }
    if (typeof ended.output === "string") next.output = ended.output
    else delete next.output
    return next
  },
  onCancelOpenTool(turn, entry) {
    if (entry.raw.copilotBackground) turn.background.end(str(entry.raw.copilotBackground), "cancelled")
  },
  createInstance: createCopilotInstance,
}
