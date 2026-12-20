import { modelAcceptsImages } from "../../../v32"
import { arr, isObject, num, obj, parseQuestions, flattenAnswers, str, type Json } from "../../json"
import { RpcError, type Rpc } from "../../jsonrpc"
import { PLAN_OPTIONS } from "../../modes"
import type { AgentQuota, BackgroundTaskKind, QuotaReadOptions, QuotaWindow, TurnUsage } from "../../types"
import type { AcpDialect, AcpDialectHost } from "../dialect"
import { cachedQuota, clampPercent, mapQuotaPeriod, parseResetTimestamp, QUOTA_TIMEOUT_MS, QuotaReadError } from "../quota"
import { breakBlocks, CLIENT_INFO, type Connection, elicitAnswer, type LiveSession, type PoolName, type Turn, untilCancelled } from "../types"

const PERIOD_MINUTES: Record<string, number> = {
  USAGE_PERIOD_TYPE_DAILY: 1440,
  USAGE_PERIOD_TYPE_WEEKLY: 10080,
  USAGE_PERIOD_TYPE_MONTHLY: 43200,
}
const GROK_TASK_DONE = new Set(["completed", "failed", "killed", "cancelled"])
// Grok's own follow-up prompt after a background command or a subagent ends: `_meta.promptId` is prefix + task id.
const GROK_WAKE_PROMPTS = ["task-completed-", "subagent-completed-"]
const GROK_SUBAGENT_ID = /^Subagent started in background\.\nsubagent_id: (\S+)$/m

type GrokSessionState = {
  // Grok's latest `_x.ai/queue/changed` for this session: queued prompt ids and the one running.
  grokQueue?: { entries: string[]; running?: string }
  // Prompt ids the queue has shown since the last user prompt: an announced wake already seen is not waited for.
  grokSeen?: Set<string>
}

type GrokTurnState = {
  // Grok subagent id -> the spawn_subagent tool call that started it, whose card shows the subagent's result.
  subagentCalls: Map<string, string>
  waking: boolean
  grokTasks: Set<string>
  grokSubagents: Set<string>
  grokWakes: Set<string>
  grokQueued: Set<string>
  grokOwedMs: number
  grokOwedTimer?: ReturnType<typeof setTimeout>
}

/**
 * Parse Grok `_x.ai/billing` (Grok 1.x) into a single reset window with subscription tier.
 */
export function grokQuota(result: Json, now = Date.now()): AgentQuota | undefined {
  const config = obj(result.config)
  const used = num(config.creditUsagePercent)
  if (used === undefined) return undefined
  const period = obj(config.currentPeriod)
  const minutes = PERIOD_MINUTES[str(period.type)]
  const reset = Date.parse(str(period.end) || str(config.billingPeriodEnd))
  const plan = str(result.subscription_tier)
  return {
    ...(plan ? { plan } : {}),
    windows: [
      {
        ...(minutes ? { minutes } : {}),
        usedPercent: clampPercent(used),
        ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
      },
    ],
    updatedAt: now,
  }
}

const GROK_PLAN_TAGS = new Set(["planUsage", "plan_usage"])

/**
 * Parse Grok 2.x `_x.ai/account/usage` (`AccountUsage` internally tagged enum) into quota windows.
 */
export function grokAccountUsage(raw: unknown, now = Date.now()): AgentQuota | undefined {
  if (!isObject(raw)) return undefined
  const root = isObject(raw.accountUsage) ? raw.accountUsage : isObject(raw.usage) ? raw.usage : raw
  const tag = str(root.type || root.kind || root.variant)
  if (tag && !GROK_PLAN_TAGS.has(tag)) return undefined

  const candidates = isObject(root)
    ? arr(root.windows).length
      ? arr(root.windows)
      : arr(root.periods).length
        ? arr(root.periods)
        : [root]
    : []

  const windows: QuotaWindow[] = []
  for (const item of candidates) {
    if (!isObject(item)) continue
    const used = num(item.usedPercent ?? item.used_percent ?? item.creditUsagePercent)
    if (used === undefined) continue
    const periodRaw = str(item.period || item.usagePeriod || item.window || (item !== root ? item.type : ""))
    const period = periodRaw ? mapQuotaPeriod(periodRaw) : {}
    const resetsAt = parseResetTimestamp(item.resetsAtMs ?? item.resets_at_ms ?? item.resetsAt ?? item.resets_at ?? item.resetTime)
    windows.push({
      ...period,
      usedPercent: clampPercent(used),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    })
  }
  if (!windows.length) return undefined
  const plan = str(root.plan || root.planName || root.plan_name || root.tier || root.subscription_tier || raw.plan || raw.subscription_tier)
  return { ...(plan ? { plan } : {}), windows, updatedAt: now }
}

function isMethodNotFound(error: unknown): boolean {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof RpcError && cause.code === -32601) return true
    if (/method not found|unknown ACP extension method/i.test(cause.message)) return true
  }
  return false
}

function parseGrokWakePrefix(promptId: string): string | undefined {
  return GROK_WAKE_PROMPTS.find((prefix) => promptId.startsWith(prefix))
}

function parseGrokExtraUsage(result: Json | undefined): TurnUsage | undefined {
  const grok = obj(obj(result?._meta).usage)
  if (!Object.keys(grok).length) return undefined
  const usage: TurnUsage = {}
  const fields: Array<[keyof TurnUsage, string]> = [
    ["inputTokens", "inputTokens"],
    ["outputTokens", "outputTokens"],
    ["cacheReadTokens", "cachedReadTokens"],
    ["cacheWriteTokens", "cacheCreationTokens"],
    ["reasoningTokens", "reasoningTokens"],
  ]
  for (const [key, from] of fields) {
    const value = grok[from]
    if (typeof value === "number" && Number.isFinite(value)) usage[key] = value
  }
  // xAI bills in USD ticks of 1e-10 dollars (inferred, research §8).
  if (typeof grok.costUsdTicks === "number") usage.costUsd = grok.costUsdTicks / 1e10
  return Object.keys(usage).length ? usage : undefined
}

async function question(turn: Turn, params: Json) {
  breakBlocks(turn)
  const answers = await turn.ctx.askQuestion({ questions: parseQuestions(params.questions, true) }, turn.withdraw.signal)
  if (!answers) return { outcome: "cancelled" }
  return { outcome: "accepted", answers: flattenAnswers(answers) }
}

async function grokElicit(turn: Turn, params: Json) {
  const { action, content } = await elicitAnswer(turn, str(params.serverName), params)
  return content === undefined ? { outcome: action } : { outcome: action, content }
}

async function exitPlan(turn: Turn, params: Json) {
  breakBlocks(turn)
  const choice = await turn.ctx.askPermission(
    { tool: "exit_plan_mode", title: "Approve plan", detail: str(params.planContent), kind: "other", options: PLAN_OPTIONS },
    turn.withdraw.signal,
  )
  return { outcome: choice === "approved" ? "approved" : "rejected" }
}

function createGrokInstance(host: AcpDialectHost) {
  const sessionStates = new WeakMap<LiveSession, GrokSessionState>()
  const turnStates = new WeakMap<Turn, GrokTurnState>()
  let steerResult: "ok" | "missing" | undefined

  const getSession = (session: LiveSession): GrokSessionState => {
    let state = sessionStates.get(session)
    if (!state) {
      state = {}
      sessionStates.set(session, state)
    }
    return state
  }

  const getTurn = (turn: Turn): GrokTurnState => {
    let state = turnStates.get(turn)
    if (!state) {
      state = {
        subagentCalls: new Map(),
        waking: false,
        grokTasks: new Set(),
        grokSubagents: new Set(),
        grokWakes: new Set(),
        grokQueued: new Set(),
        grokOwedMs: host.continuationDeadlineMs,
      }
      turnStates.set(turn, state)
    }
    return state
  }

  async function askSteer(rpc: Rpc): Promise<"ok" | "missing" | "unavailable"> {
    if (steerResult) return steerResult
    try {
      await rpc.request("x.ai/interject", { probe: true }, 3000)
      steerResult = "ok"
      return "ok"
    } catch (error) {
      const code = error instanceof RpcError ? error.code : undefined
      if (code === -32601) {
        steerResult = "missing"
        return "missing"
      }
      return "unavailable"
    }
  }

  const grokLimits = cachedQuota(
    host.label,
    async (options?: QuotaReadOptions) => {
      const conn = await host.connect(undefined, undefined, { touchIdle: !options?.noSpawn, noSpawn: options?.noSpawn })
      try {
        try {
          const result = await host.call(conn.rpc, "_x.ai/account/usage", {}, QUOTA_TIMEOUT_MS)
          if (isObject(result) && result.type === "planUsage" && result.partialFailure === true) {
            throw new QuotaReadError("transient", "grok account usage reported partialFailure")
          }
          return grokAccountUsage(result)
        } catch (error) {
          if (!isMethodNotFound(error)) throw error
          const legacy = await host.call(conn.rpc, "_x.ai/billing", {}, QUOTA_TIMEOUT_MS)
          return grokQuota(obj(legacy))
        }
      } finally {
        host.settleControl?.(conn)
      }
    },
    { credentialsChangedAt: host.credentialsChangedAt },
  )

  function owedWakes(session: LiveSession, turn: Turn): string[] {
    const queue = getSession(session).grokQueue
    if (!queue || queue.running) return []
    const tState = getTurn(turn)
    return [...tState.grokQueued].filter((id) => !queue.entries.includes(id))
  }

  function watchOwedWake(session: LiveSession, turn: Turn) {
    const tState = getTurn(turn)
    if (owedWakes(session, turn).length === 0) {
      clearTimeout(tState.grokOwedTimer)
      tState.grokOwedTimer = undefined
      return
    }
    tState.grokOwedTimer ??= setTimeout(() => {
      tState.grokOwedTimer = undefined
      const owed = session.turn === turn ? owedWakes(session, turn) : []
      if (owed.length === 0) return
      for (const id of owed) tState.grokQueued.delete(id)
      turn.inferred = { trigger: "long" }
      settleGrok(session)
    }, tState.grokOwedMs)
  }

  function grokIdle(session: LiveSession, turn: Turn): boolean {
    const queue = getSession(session).grokQueue
    const tState = getTurn(turn)
    return (
      queue !== undefined &&
      queue.entries.length === 0 &&
      !queue.running &&
      tState.grokQueued.size === 0 &&
      tState.grokTasks.size === 0 &&
      tState.grokSubagents.size === 0 &&
      tState.grokWakes.size === 0
    )
  }

  function settleGrok(session: LiveSession) {
    const turn = session.loading ? undefined : session.turn
    if (!turn?.releaseHold || !grokIdle(session, turn)) return
    turn.followupSettled = true
    turn.releaseHold()
  }

  function grokQueueChanged(sessions: Map<string, LiveSession>, params: Json) {
    const session = sessions.get(str(params.sessionId))
    if (!session) return
    const entries = arr(params.entries).map((entry) => str(obj(entry).id)).filter(Boolean)
    const running = str(params.runningPromptId)
    const sState = getSession(session)
    sState.grokQueue = { entries, ...(running ? { running } : {}) }
    sState.grokSeen ??= new Set()
    const turn = session.turn
    const tState = turn ? getTurn(turn) : undefined
    for (const id of running ? [...entries, running] : entries) {
      sState.grokSeen.add(id)
      tState?.grokWakes.delete(id)
    }
    if (tState) {
      for (const id of entries) tState.grokQueued.add(id)
      if (running) for (const id of tState.grokQueued) if (!entries.includes(id)) tState.grokQueued.delete(id)
      watchOwedWake(session, turn!)
    }
    settleGrok(session)
  }

  function trackGrok(session: LiveSession, turn: Turn, kind: unknown, update: Json) {
    const sState = getSession(session)
    const tState = getTurn(turn)
    const legacy = sState.grokQueue === undefined
    const expectWake = (promptId: string) => {
      if (!sState.grokSeen?.has(promptId) && sState.grokQueue?.running !== promptId) tState.grokWakes.add(promptId)
    }
    const start = (id: string, command: unknown, callId?: string, taskKind: BackgroundTaskKind = "command") => {
      const entry = callId ? turn.tools.get(callId) : undefined
      const title = str(command) || str(obj(entry?.raw.rawInput).command) || str(obj(update.rawInput).command)
      turn.background.start(id, { kind: taskKind, title: title.split("\n")[0] ?? "", ...(entry ? { toolId: entry.id } : {}) })
      if (turn.background.has(id)) (taskKind === "subagent" ? tState.grokSubagents : tState.grokTasks).add(id)
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = str(update.toolCallId)
      const raw = obj(update.rawOutput)
      const spawned = GROK_SUBAGENT_ID.exec(str(raw.text))?.[1]
      if (spawned && callId) {
        tState.subagentCalls.set(spawned, callId)
        const entry = turn.tools.get(callId)
        if (turn.background.has(spawned)) {
          if (entry) turn.background.attachTool(spawned, entry.id)
        } else start(spawned, obj(entry?.raw.rawInput).description, callId, "subagent")
        return
      }
      if (str(raw.type) !== "BackgroundTaskStarted") return
      const id = str(raw.task_id)
      if (id) start(id, undefined, callId || undefined)
      return
    }
    if (kind === "subagent_spawned") {
      const id = str(update.subagent_id)
      const callId = tState.subagentCalls.get(id)
      if (id) start(id, update.description, callId, "subagent")
      return
    }
    if (kind === "subagent_finished") {
      const id = str(update.subagent_id)
      if (!id || !turn.background.knows(id)) return
      const callId = tState.subagentCalls.get(id)
      const entry = callId ? turn.tools.get(callId) : undefined
      const output = str(update.output)
      if (entry && output) {
        entry.raw.content = [{ type: "content", content: { type: "text", text: output } }]
        host.emitTool(turn, entry, callId!)
      }
      const status = str(update.status)
      turn.background.end(id, status === "completed" ? "done" : status === "cancelled" || status === "killed" ? "cancelled" : "failed")
      tState.grokSubagents.delete(id)
      if (update.will_wake === true) expectWake(`subagent-completed-${id}`)
      if (legacy && update.will_wake !== true && turn.releaseHold && !tState.waking && turn.background.open === 0) {
        turn.followupSettled = true
        turn.releaseHold?.()
      }
      return
    }
    if (kind === "task_backgrounded") {
      const id = str(update.task_id)
      if (id) start(id, update.command, str(update.tool_call_id) || undefined)
      return
    }
    if (kind === "task_completed") {
      const snapshot = obj(update.task_snapshot)
      const id = str(snapshot.task_id) || str(update.task_id)
      if (!id || !turn.background.knows(id)) return
      const exit = num(snapshot.exit_code)
      turn.background.end(id, exit !== undefined && exit !== 0 ? "failed" : "done", exit)
      tState.grokTasks.delete(id)
      if (update.will_wake === true) expectWake(`task-completed-${id}`)
      return
    }
    if (kind === "background_tasks") {
      const listed = new Set(arr(update.tasks).map(obj).filter((task) => str(task.status) === "running").map((task) => str(task.task_id)))
      for (const id of tState.grokTasks) if (!listed.has(id)) tState.grokTasks.delete(id)
      for (const task of arr(update.tasks).map(obj)) {
        const id = str(task.task_id)
        if (!id || !turn.background.knows(id)) continue
        const status = str(task.status)
        const exit = num(task.exit_code)
        if (status === "running" && turn.background.has(id)) tState.grokTasks.add(id)
        else if (status === "failed" || (status === "completed" && exit !== undefined && exit !== 0)) turn.background.end(id, "failed", exit)
        else if (status === "killed" || status === "cancelled") turn.background.end(id, "cancelled", exit)
        else if (GROK_TASK_DONE.has(status)) turn.background.end(id, "done", exit)
      }
      return
    }
    if (kind === "turn_completed") {
      tState.grokWakes.clear()
      tState.grokQueued.delete(str(update.prompt_id))
    }
    if (!legacy) return
    if (kind === "turn_completed") tState.waking = false
    if (kind === "turn_completed" && turn.background.open === 0) {
      turn.followupSettled = true
      turn.releaseHold?.()
    }
  }

  function noteGrokBackground(session: LiveSession, turn: Turn, kind: unknown, update: Json) {
    trackGrok(session, turn, kind, update)
    if (getSession(session).grokQueue) settleGrok(session)
  }

  return {
    limits: grokLimits,
    async probeSteer() {
      if (steerResult) return steerResult
      const live = host.findLiveConnection()
      if (!live || live.rpc.closed) return "unavailable" as const
      return askSteer(live.rpc)
    },
    async beforeTurn(conn: Connection, _session: LiveSession, ctx: { emit: (event: import("../../types").AgentEvent) => void }) {
      const before = steerResult
      const probed = await askSteer(conn.rpc)
      if (probed !== "unavailable" && before !== probed) ctx.emit({ type: "steer", result: probed })
    },
    onPoolClose(_poolName: PoolName, runsTurns: boolean) {
      if (runsTurns) steerResult = undefined
    },
    onNotification(sessions: Map<string, LiveSession>, method: string, params: Json, meta: Json) {
      if (
        method === "_x.ai/session/update" ||
        method === "_x.ai/session_notification" ||
        method === "_x.ai/task_backgrounded" ||
        method === "_x.ai/task_completed"
      ) {
        host.dispatchUpdate(sessions, params, meta)
      }
      if (method === "_x.ai/models/update") host.absorbModels(params)
      if (method === "_x.ai/queue/changed") grokQueueChanged(sessions, params)
    },
    async onServerRequest(turn: Turn | undefined, method: string, params: Json) {
      switch (method) {
        case "_x.ai/ask_user_question":
          return { handled: true as const, result: turn ? await question(turn, params) : { outcome: "cancelled" } }
        case "_x.ai/mcp/elicit":
          return { handled: true as const, result: turn ? await grokElicit(turn, params) : { outcome: "cancel" } }
        case "_x.ai/exit_plan_mode":
          return { handled: true as const, result: turn ? await exitPlan(turn, params) : { outcome: "rejected" } }
        default:
          return { handled: false as const }
      }
    },
    onSessionUpdate(session: LiveSession, update: Json) {
      const sState = getSession(session)
      if (update.sessionUpdate === "turn_completed" && sState.grokQueue && str(update.prompt_id)) {
        sState.grokSeen ??= new Set()
        sState.grokSeen.add(str(update.prompt_id))
        if (sState.grokQueue.running === str(update.prompt_id)) sState.grokQueue.running = undefined
      }
    },
    parseWakePrompt(meta: Json) {
      const promptId = str(meta.promptId)
      const prefix = parseGrokWakePrefix(promptId)
      if (!prefix) return undefined
      const key = promptId.slice(prefix.length)
      return { taskId: key, key }
    },
    onOwnWake(turn: Turn) {
      getTurn(turn).waking = true
    },
    onTurnUpdate(session: LiveSession, turn: Turn, kind: unknown, update: Json) {
      if (
        kind === "background_tasks" ||
        kind === "task_backgrounded" ||
        kind === "task_completed" ||
        kind === "subagent_spawned" ||
        kind === "subagent_finished" ||
        kind === "turn_completed"
      ) {
        noteGrokBackground(session, turn, kind, update)
        return true
      }
      return false
    },
    afterToolUpdate(session: LiveSession, turn: Turn, kind: unknown, update: Json) {
      noteGrokBackground(session, turn, kind, update)
    },
    onPromptStart(session: LiveSession) {
      getSession(session).grokSeen = undefined
    },
    useContinuationQuietTimer() {
      return false
    },
    afterContinuationFold(session: LiveSession) {
      if (getSession(session).grokQueue) settleGrok(session)
    },
    async afterPromptReturn(_conn: Connection, session: LiveSession, turn: Turn, _result: Json | undefined, cancelGraceMs: number) {
      const sState = getSession(session)
      const queued = sState.grokQueue !== undefined
      const holds = queued ? !grokIdle(session, turn) : turn.background.open > 0 && !turn.followupSettled
      if (!turn.ctx.signal.aborted && !turn.closed && holds) {
        turn.paused = true
        const held = new Promise<void>((resolve) => {
          turn.releaseHold = resolve
        })
        turn.background.publish()
        if (queued || !(turn.followupSettled && turn.background.open === 0)) await untilCancelled(held, turn.ctx.signal, cancelGraceMs)
      }
    },
    cleanupTurn(turn: Turn) {
      clearTimeout(turnStates.get(turn)?.grokOwedTimer)
    },
    extraPromptUsage: parseGrokExtraUsage,
  }
}

/** Grok CLI ACP dialect: dual plain/approve pools, `_x.ai/*` extensions, queue/background hold, and billing quota. */
export const grokDialect: AcpDialect = {
  name: "grok",
  keepDefaultModelInPlace: true,
  nonPoisoningRpcMethods: ["x.ai/interject", "_x.ai/account/usage", "_x.ai/billing"],
  poolName(mode) {
    return mode === "bypassPermissions" ? "approve" : "plain"
  },
  commandForPool(name, command) {
    if (name !== "approve") return command
    const at = command.lastIndexOf("stdio")
    if (at < 0) return [...command, "--always-approve"]
    return [...command.slice(0, at), "--always-approve", ...command.slice(at)]
  },
  isDedicatedPool(name) {
    return name === "approve"
  },
  initializeParams() {
    return CLIENT_INFO
  },
  modelAcceptsImages(model, agentReported) {
    return modelAcceptsImages("grok", model, agentReported).accepts
  },
  resolveToolName(raw, _native, _kind, standardName) {
    return str(obj(obj(raw._meta)["x.ai/tool"]).name) || standardName
  },
  resolveToolOutput(raw, standardOutput) {
    const rawOutput = obj(raw.rawOutput)
    if (rawOutput.type === "TaskOutput") {
      const single = obj(rawOutput.Result)
      if (typeof single.output === "string") return single.output
      const results = arr(obj(rawOutput.MultiResult).results).map(obj)
      if (results.length) return results.map((task) => `${str(task.command).split("\n")[0]}\n${str(task.output)}`).join("\n")
    }
    return standardOutput
  },
  createInstance: createGrokInstance,
}
