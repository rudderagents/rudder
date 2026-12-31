// pi on its native RPC (`pi --mode rpc`, pi-rpc-client.ts): one pi process per Rudder session, in the session's
// folder. A turn is a `prompt` and ends on `agent_settled` once `get_state` agrees pi is idle; a steer is another prompt
// with `streamingBehavior: "steer"` that pi folds into the running agent run. Tool approval comes from Rudder's
// extension (pi-approval-extension.ts) as `extension_ui_request` confirm. Native id = the session file path.
// Contract: t3code provider-pi adapter; recordings in fixtures/pi-rpc/recorded (pi 1.5.2).
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, resolve, sep } from "node:path"
import { ancestorDirs, COMMAND_LIMITS, directoryStamp } from "../commands"
import { DATA_DIR } from "../config"
import { piPrompt } from "./images"
import { arr, errorMessage, num, obj, str, type Json } from "./json"
import type { RpcTimeoutError } from "./jsonrpc"
import { PI_MODES } from "./modes"
import { copyError, phoneCopy } from "../phone-copy"
import { PI_CALL_MARKER, PI_GATED_TOOLS, piApprovalExtensionSource } from "./pi-approval-extension"
import { piHistoryAsync, realOrUndefined, resultText, sessionSummaryCached, sessionsRoot, toolDetail, toolDiffs, toolKind } from "./pi-history"
import { PiRpc, piFailure } from "./pi-rpc-client"
import { waitForProcessRelease, evaluateProcessReuse, lastTurnProgress, trackTurnProgress, type ProcessLifecycleLog, resolveRuntimePolicy, shouldRetryControlTimeout } from "./process-supervisor"
import {
  HandoffUnsupported,
  ToolOutputThrottle,
  unlessAborted,
  type AdapterContext,
  type AdapterImage,
  type AgentAdapter,
  type AgentCommand,
  type AgentEvent,
  type AgentModel,
  type AgentSpec,
  type ExternalSession,
  type ManagedProcessStats,
  type PermissionOption,
  type ProcessRecycleReason,
  type ProcessRuntimePolicy,
  type QuestionItem,
  type RudderPermissionMode,
} from "./types"
import { binaryFingerprintCached, binaryStampCached, resolvedBinaryCached } from "./version"

const COMMANDS_CACHE_MS = 5 * 60_000
const COMMANDS_CACHE_MAX = 64

function parsePiCommands(reply: Json, cwd: string): AgentCommand[] {
  if (!Array.isArray(reply.commands)) throw new Error(`pi get_commands returned invalid metadata for ${cwd}`)
  const commands = new Map<string, AgentCommand>()
  for (const raw of reply.commands) {
    const item = obj(raw)
    const name = str(item.name)
    if (!name || commands.has(name)) continue
    const rawSource = str(item.source)
    const scope = str(obj(item.sourceInfo).scope)
    const source = scope === "project" ? "project" : scope === "user" ? "user" : "agent"
    const kind: AgentCommand["kind"] = rawSource === "skill" ? "skill" : "command"
    const description = str(item.description) || undefined
    commands.set(name, { name, insert: `/${name}`, kind, ...(description ? { description } : {}), source })
  }
  return [...commands.values()].sort((a, b) => a.name.localeCompare(b.name))
}

type Options = {
  spec: AgentSpec
  command: string[]
  watchedBinaryFiles?: () => readonly string[]
  diskVersion?: () => string | undefined
  runtimePolicy?: Partial<ProcessRuntimePolicy>
  lifecycleLog?: ProcessLifecycleLog
  requestTimeoutMs?: number
}
type ToolEvent = Extract<AgentEvent, { type: "tool" }>

const IDLE_MS = 15 * 60_000
// After our abort, how long to wait for pi's agent_settled before closing the process.
const STOP_MS = 5_000
const SETTLE_TRIES = 3
const SETTLE_DELAY_MS = 100
// pi refuses a prompt that races a compaction it already started; the prompt is held until compaction_end.
const COMPACTING_REJECTION = "Cannot submit a prompt while compaction is in progress"
const COMPACTING_RETRIES = 50
// readExternal reads the whole session file into memory.
const MAX_HISTORY_BYTES = 32 * 1024 * 1024
const BASE_LEVELS = ["minimal", "low", "medium", "high"]
const TOP_LEVELS = ["xhigh", "max"]
const GATED = new Set<string>(PI_GATED_TOOLS)

const OPTIONS: PermissionOption[] = [
  { id: "allow", label: "Allow once", kind: "allow_once" },
  { id: "deny", label: "Deny", kind: "reject_once" },
]

/** Whether `mode` starts pi with the approval extension. Every mode but bypassPermissions asks. */
const gatedMode = (mode: RudderPermissionMode) => mode !== "bypassPermissions"

function splitModel(model: string): { provider: string; modelId: string } | undefined {
  const at = model.indexOf("/")
  if (at <= 0 || at === model.length - 1) return undefined
  return { provider: model.slice(0, at), modelId: model.slice(at + 1) }
}

/** Reasoning levels a pi model takes: "off", the base levels its thinkingLevelMap does not null out, xhigh / max only when listed. */
export function piThinkingLevels(model: Json): string[] {
  if (model.reasoning !== true) return []
  const map = obj(model.thinkingLevelMap)
  return ["off", ...BASE_LEVELS.filter((level) => map[level] !== null), ...TOP_LEVELS.filter((level) => typeof map[level] === "string")]
}

function piModel(model: Json, current: Json, thinking: string): AgentModel | undefined {
  const id = str(model.id)
  const provider = str(model.provider)
  if (!id || !provider) return undefined
  const window = num(model.contextWindow)
  const isDefault = current.id === id && current.provider === provider
  const efforts = piThinkingLevels(model)
  return {
    id: `${provider}/${id}`, label: str(model.name) || id, vendor: provider, efforts,
    ...(isDefault ? { isDefault: true } : {}), ...(isDefault && efforts.includes(thinking) ? { defaultEffort: thinking } : {}),
    ...(window ? { contextWindows: [window] } : {}),
  }
}

type Block = { id: string; kind: "text" | "reasoning"; text: string; done: boolean; startedAt?: number }

type Turn = {
  ctx: AdapterContext
  key: string
  // Assistant message ordinal within the turn: blocks are keyed by (ordinal, contentIndex).
  ordinal: number
  blocks: Map<string, Block>
  tools: Map<string, ToolEvent & { args: Json }>
  toolThrottle: ToolOutputThrottle
  asked: Set<string>
  declined: Set<string>
  // Last non-zero usage per assistant message (message_update.usage is cumulative for its message).
  usage: Map<number, Json>
  cards: Map<string, AbortController>
  // The prompt went to pi (a held prompt has not).
  sent: boolean
  // agent_settled seen and no agent_start since: the next idle get_state ends the turn.
  settled: boolean
  probing: boolean
  steers: number
  interrupted: boolean
  error?: Error
  contextProbe?: symbol
  compactionId?: string
  ended: boolean
  done: Promise<void>
  finish: () => void
}

class PiSession {
  readonly rpc: PiRpc
  readonly startedAt = Date.now()
  lastActivityAt = Date.now()
  fingerprint = ""
  runningVersion?: string
  commandsStamp?: string
  draining?: ProcessRecycleReason
  poisoned = false
  controlTimeouts = 0
  closing?: Promise<void>
  nativeId = ""
  baseline: { model?: { provider: string; modelId: string }; thinking?: string } = {}
  // What this process was last told; "" = pi's own default (the baseline).
  private applied = { model: "", effort: "" }
  compacting = false
  private compactionWaiters: Array<() => void> = []
  turn?: Turn
  timer?: ReturnType<typeof setTimeout>

  constructor(
    readonly sessionId: string,
    readonly cwd: string,
    readonly gated: boolean,
    argv: string[],
    options: { requestTimeoutMs?: number } = {},
  ) {
    this.rpc = new PiRpc(argv, cwd, { requestTimeoutMs: options.requestTimeoutMs })
    this.rpc.onEvent = (frame) => {
      this.lastActivityAt = Date.now()
      this.receive(frame)
    }
    this.rpc.onFailure = (error) => {
      this.releaseCompaction()
      const turn = this.turn
      if (!turn || turn.ended) return
      if (!turn.interrupted) turn.error ??= error
      turn.finish()
    }
  }

  async open(ctx: AdapterContext) {
    // startTurn has checked it: an absolute path, and an existing file is under pi's sessions folder.
    const resume = ctx.nativeId
    const resumeExists = resume ? await access(resume).then(() => true, () => false) : false
    if (resume && !resumeExists) {
      if (ctx.requireNativeSession) throw new Error(`pi session ${resume} no longer exists on this computer`)
    } else if (resume) {
      const switched = await this.rpc.request("switch_session", { sessionPath: resume })
      if (switched.cancelled === true) throw new Error("pi refused to switch to the saved session")
    }
    // Defaults before any set_*: pi has no "unset", so leaving a model or effort restores these.
    const state = await this.rpc.request("get_state")
    const model = obj(state.model)
    if (str(model.provider) && str(model.id)) this.baseline.model = { provider: str(model.provider), modelId: str(model.id) }
    if (str(state.thinkingLevel)) this.baseline.thinking = str(state.thinkingLevel)
    this.nativeId = str(state.sessionFile)
    if (!this.nativeId) throw new Error("pi get_state returned no session file")
  }

  async configure(ctx: AdapterContext) {
    this.lastActivityAt = Date.now()
    const model = ctx.model ?? ""
    if (model !== this.applied.model) {
      const target = model ? splitModel(model) : this.baseline.model
      if (model && !target) throw new Error(`Not a pi model id: ${model}`)
      if (target) await this.rpc.request("set_model", target)
      this.applied.model = model
      // A model switch clamps the thinking level: set it again.
      this.applied.effort = "\u0000"
    }
    const effort = ctx.effort ?? ""
    if (effort !== this.applied.effort) {
      const level = effort || this.baseline.thinking
      if (level) await this.rpc.request("set_thinking_level", { level })
      this.applied.effort = effort
    }
  }

  private releaseCompaction() {
    this.compacting = false
    for (const wake of this.compactionWaiters.splice(0)) wake()
  }

  private waitCompaction(turn: Turn) {
    return Promise.race([new Promise<void>((resolve) => this.compactionWaiters.push(resolve)), turn.done])
  }

  /** Sends a prompt, holding it while pi compacts. False when the turn ended before it could go. */
  private async sendPrompt(turn: Turn, message: string, images: Json[], assertLaunchCurrent?: () => void): Promise<boolean> {
    let refused = 0
    for (;;) {
      if (this.compacting) await this.waitCompaction(turn)
      if (turn.ended || turn.ctx.signal.aborted) return false
      assertLaunchCurrent?.()
      turn.sent = true
      const ack = await Promise.race([
        this.rpc.prompt({ message, streamingBehavior: "steer", ...(images.length ? { images } : {}) }),
        turn.done.then(() => undefined),
      ])
      if (!ack) {
        this.rpc.retirePromptStream(new Error("pi turn ended without acknowledging its prompt"))
        return false
      }
      if (ack.success) return true
      if (!ack.error.startsWith(COMPACTING_REJECTION) || ++refused > COMPACTING_RETRIES) {
        throw piFailure(`pi rejected the prompt: ${ack.error || "no reason given"}`)
      }
      // compaction_start came before this answer, so `compacting` holds the prompt until compaction_end. When that
      // event was missed or already past, try again shortly.
      if (!this.compacting) await Bun.sleep(SETTLE_DELAY_MS)
    }
  }

  async steer(text: string, images: AdapterImage[] = []): Promise<boolean> {
    const turn = this.turn
    if (!turn || turn.ended || turn.ctx.signal.aborted) return false
    turn.steers += 1
    try {
      const prompt = images.length > 0 ? await piPrompt(text, images) : { text, images: [] as Json[] }
      if (turn.ended || turn.ctx.signal.aborted) return false
      if (!(await this.sendPrompt(turn, prompt.text, prompt.images))) return false
      return !turn.ended
    } catch {
      // A refused steer refuses only that message; the turn keeps running.
      return false
    } finally {
      turn.steers -= 1
      if (turn.settled) void this.probe(turn)
    }
  }

  // agent_settled is the end only when pi is idle with nothing queued (a steer may have started another run).
  private async probe(turn: Turn) {
    if (turn.probing || turn.ended) return
    turn.probing = true
    try {
      let answered = false
      for (let attempt = 0; attempt < SETTLE_TRIES; attempt++) {
        if (turn.ended || !turn.settled || turn.steers > 0 || this.compacting) return
        const state = await this.rpc.request("get_state").catch(() => undefined)
        if (turn.ended || !turn.settled) return
        if (state) {
          answered = true
          if (state.isStreaming !== true && state.isCompacting !== true && (num(state.pendingMessageCount) ?? 0) === 0) return turn.finish()
        }
        await Bun.sleep(SETTLE_DELAY_MS)
      }
      // pi never answered: nothing tells us it is still working.
      if (!answered) turn.finish()
    } finally {
      turn.probing = false
    }
  }

  private receive(frame: Json) {
    const type = str(frame.type)
    if (type === "compaction_start") this.compacting = true
    if (type === "extension_ui_request") return this.uiRequest(frame)
    const turn = this.turn
    if (type === "compaction_end") {
      this.releaseCompaction()
      if (turn && !turn.ended) {
        this.compaction(turn, frame, "done")
        if (turn.settled) void this.probe(turn)
      }
      return
    }
    if (!turn || turn.ended) return
    switch (type) {
      case "agent_start":
        turn.settled = false
        return
      case "message_start":
        if (obj(frame.message).role === "assistant") turn.ordinal += 1
        return
      case "message_update":
        return this.messageUpdate(turn, frame)
      case "message_end": {
        const message = obj(frame.message)
        if (message.role !== "assistant") return
        const usage = obj(message.usage)
        if ((num(usage.totalTokens) ?? 0) > 0) turn.usage.set(turn.ordinal, usage)
        if (message.stopReason === "aborted") turn.interrupted = true
        else if (message.stopReason === "error") turn.error ??= piFailure(`pi: ${str(message.errorMessage) || "the model request failed"}`)
        return
      }
      case "agent_end":
        if (frame.willRetry === true) turn.error = undefined
        return
      case "auto_retry_start":
        turn.error = undefined
        void turn.ctx.emit({ type: "retry", attempt: num(frame.attempt) ?? 1, ...(num(frame.maxAttempts) ? { maxAttempts: num(frame.maxAttempts) } : {}),
          ...(num(frame.delayMs) !== undefined ? { delayMs: num(frame.delayMs) } : {}), ...(str(frame.errorMessage) ? { reason: str(frame.errorMessage) } : {}) })
        return
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        return this.tool(turn, type, frame)
      case "compaction_start":
        return this.compaction(turn, frame, "running")
      case "agent_settled":
        turn.settled = true
        if (frame.aborted === true) {
          turn.interrupted = true
          return turn.finish()
        }
        return void this.probe(turn)
      default:
        // queue_update, turn_start / turn_end, thinking_level_changed and the rest: nothing for the phone.
        return
    }
  }

  private messageUpdate(turn: Turn, frame: Json) {
    const usage = obj(frame.usage)
    if ((num(usage.totalTokens) ?? 0) > 0) turn.usage.set(turn.ordinal, usage)
    const event = obj(frame.assistantMessageEvent)
    const kind = str(event.type)
    const match = /^(text|thinking)_(start|delta|end)$/.exec(kind)
    if (!match) return
    const key = `${turn.ordinal}:${num(event.contentIndex) ?? 0}`
    let block = turn.blocks.get(key)
    if (!block) {
      block = { id: `${turn.key}:${key}`, kind: match[1] === "text" ? "text" : "reasoning", text: "", done: false,
        ...(match[1] === "thinking" ? { startedAt: Date.now() } : {}) }
      turn.blocks.set(key, block)
    }
    const before = block.text
    if (match[2] === "delta" && typeof event.delta === "string") block.text += event.delta
    if (match[2] === "end") {
      if (typeof event.content === "string" && event.content) block.text = event.content
      block.done = true
    }
    if (!block.text || (block.text === before && match[2] !== "end")) return
    this.emitBlock(turn, block)
  }

  private emitBlock(turn: Turn, block: Block) {
    if (block.kind === "text") void turn.ctx.emit({ type: "text", id: block.id, text: block.text })
    else void turn.ctx.emit({ type: "reasoning", id: block.id, text: block.text, done: block.done, ...(block.startedAt ? { startedAt: block.startedAt } : {}) })
  }

  private tool(turn: Turn, type: string, frame: Json) {
    const id = str(frame.toolCallId)
    const tool = str(frame.toolName)
    if (!id || !tool) return
    const previous = turn.tools.get(id)
    const args = previous?.args ?? obj(frame.args)
    let event: ToolEvent & { args: Json }
    if (type === "tool_execution_end") {
      const result = obj(frame.result)
      const structured = obj(result.structuredContent)
      const exitCode = num(structured.exit_code)
      const failed = frame.isError === true
      const output = resultText(result)
      const diffs = failed ? undefined : toolDiffs(tool, args, obj(result.details))
      event = {
        type: "tool", id, tool, title: tool, kind: toolKind(tool), detail: toolDetail(args), args,
        status: !failed ? "completed" : turn.declined.has(id) ? "declined" : turn.interrupted ? "cancelled" : "failed",
        ...(output ? { output } : {}), ...(exitCode !== undefined ? { exitCode } : {}), ...(diffs ? { diffs } : {}),
      }
    } else {
      const output = type === "tool_execution_update" ? resultText(frame.partialResult) : ""
      event = { type: "tool", id, tool, title: tool, kind: toolKind(tool), detail: toolDetail(args), args, status: "running",
        ...(output ? { output } : previous?.output ? { output: previous.output } : {}) }
    }
    turn.tools.set(id, event)
    const { args: _args, ...wire } = event
    turn.toolThrottle.emit(wire)
  }

  private compaction(turn: Turn, frame: Json, state: "running" | "done") {
    if (state === "running" || !turn.compactionId) turn.compactionId = crypto.randomUUID()
    const result = obj(frame.result)
    const tokensBefore = num(result.tokensBefore)
    const tokensAfter = num(result.estimatedTokensAfter)
    void turn.ctx.emit({ type: "compaction", id: turn.compactionId, state, trigger: frame.reason === "manual" ? "manual" : "auto",
      ...(tokensBefore !== undefined ? { tokensBefore } : {}), ...(tokensAfter !== undefined ? { tokensAfter } : {}) })
    if (state === "done") {
      turn.compactionId = undefined
      if (frame.aborted === true) return
      const probe = Symbol()
      turn.contextProbe = probe
      const observedAt = Date.now()
      void this.rpc.request("get_session_stats").then((stats) => {
        if (turn.contextProbe !== probe || turn.ended || turn.ctx.signal.aborted) return
        const context = obj(stats?.contextUsage)
        const used = num(context.tokens)
        const size = num(context.contextWindow)
        if (used !== undefined && size !== undefined) turn.ctx.emit({ type: "contextSnapshot", used, size, observedAt })
      }, () => { /* The terminal stats query retries this optional observation. */ })
    }
  }

  // Dialogs from pi extensions. confirm (our approval extension) is an approval card, select / input / editor a
  // question card, notify plain text; the rest (setStatus, setWidget, setTitle, set_editor_text) needs no answer.
  private uiRequest(frame: Json) {
    const id = str(frame.id)
    const method = str(frame.method)
    const turn = this.turn
    const live = turn && !turn.ended && !turn.ctx.signal.aborted ? turn : undefined
    if (method === "notify") {
      const message = str(frame.message)
      // The extension's own words, not Rudder's: ordinary text, not a notice.
      if (live && message) void live.ctx.emit({ type: "text", id: crypto.randomUUID(), text: message })
      return
    }
    if (!id || !["confirm", "select", "input", "editor"].includes(method)) return
    // No turn to show it in (an extension asking at startup or between turns): cancel, or pi waits forever.
    if (!live) return this.rpc.send({ type: "extension_ui_response", id, cancelled: true })
    if (live.cards.has(id)) return
    const controller = new AbortController()
    live.cards.set(id, controller)
    const timeout = num(frame.timeout)
    const timer = timeout && timeout > 0 ? setTimeout(() => controller.abort(), timeout) : undefined
    const answer = method === "confirm" ? this.confirm(live, frame, controller.signal) : this.question(live, method, frame, controller.signal)
    void answer.catch(() => ({ cancelled: true })).then((reply) => {
      clearTimeout(timer)
      live.cards.delete(id)
      this.rpc.send({ type: "extension_ui_response", id, ...reply })
    })
  }

  private async confirm(turn: Turn, frame: Json, signal: AbortSignal): Promise<Json> {
    // Our extension ends the title with the call's toolCallId: pair exactly. Without it (another extension, an older
    // file) guess the first running gated call not yet asked, and show no diff for a guess.
    const raw = str(frame.title)
    const marker = raw.lastIndexOf(PI_CALL_MARKER)
    const callId = marker >= 0 && raw.endsWith("]") ? raw.slice(marker + PI_CALL_MARKER.length, -1) : ""
    const title = marker >= 0 ? raw.slice(0, marker) : raw
    const exact = callId ? turn.tools.get(callId) : undefined
    const call = callId ? exact : [...turn.tools.values()].find((tool) => tool.status === "running" && GATED.has(tool.tool) && !turn.asked.has(tool.id))
    if (call) turn.asked.add(call.id)
    const message = str(frame.message)
    const diffs = exact ? toolDiffs(exact.tool, exact.args, {}) : undefined
    const choice = await turn.ctx.askPermission({
      tool: call?.tool ?? "pi", title: message || title || call?.tool || "pi",
      detail: exact ? toolDetail(exact.args) || message : message, kind: call ? call.kind : "other", options: OPTIONS,
      ...(diffs ? { diffs } : {}), ...(call ? { toolId: call.id } : callId ? { toolId: callId } : {}),
    }, signal)
    if (choice === "allow" && !signal.aborted) return { confirmed: true }
    if (call) turn.declined.add(call.id)
    else if (callId) turn.declined.add(callId)
    return choice === "deny" ? { confirmed: false } : { cancelled: true }
  }

  private async question(turn: Turn, method: string, frame: Json, signal: AbortSignal): Promise<Json> {
    const title = str(frame.title)
    const message = str(frame.message) || str(frame.placeholder)
    // Nothing to word it with: the method name stands in (no Rudder prose the phone could not translate).
    const question = title || message || method
    const item: QuestionItem = {
      question, ...(title && message ? { header: message } : {}), multiSelect: false,
      options: method === "select" ? arr(frame.options).filter((option): option is string => typeof option === "string").map((label) => ({ label })) : [],
      allowsOther: method !== "select",
    }
    const answers = await turn.ctx.askQuestion({ questions: [item] }, signal)
    const value = answers?.[question]
    if (signal.aborted || value === undefined) return { cancelled: true }
    return { value: Array.isArray(value) ? value.join(", ") : value }
  }

  async run(userText: string, ctx: AdapterContext) {
    if (this.turn) throw new Error("pi session already has an active turn")
    ctx = trackTurnProgress(this, ctx)
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const turn: Turn = {
      ctx, key: crypto.randomUUID(), ordinal: 0, blocks: new Map(), tools: new Map(),
      toolThrottle: new ToolOutputThrottle((next) => {
        void ctx.emit(next)
      }),
      asked: new Set(), declined: new Set(),
      usage: new Map(), cards: new Map(), sent: false, settled: false, probing: false, steers: 0, interrupted: false, ended: false, done,
      finish: () => {
        if (turn.ended) return
        turn.ended = true
        turn.toolThrottle.dispose()
        for (const card of turn.cards.values()) card.abort()
        finish()
      },
    }
    this.turn = turn
    clearTimeout(this.timer)
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => {
      turn.interrupted = true
      for (const card of turn.cards.values()) card.abort()
      if (!turn.sent) return turn.finish()
      stopTimer = setTimeout(() => {
        void this.rpc.close()
        turn.finish()
      }, STOP_MS)
      // Queued steers first, or pi starts them once the abort lands. The abort answer may come after agent_settled.
      void (async () => {
        await this.rpc.request("clear_queue").catch(() => undefined)
        await this.rpc.request("abort")
        turn.settled = true
        await this.probe(turn)
      })().catch(() => {
        void this.rpc.close()
        turn.finish()
      })
    }
    try {
      if (ctx.nativeId !== this.nativeId) await ctx.emit({ type: "native", nativeId: this.nativeId })
      await this.configure(ctx)
      ctx.signal.addEventListener("abort", cancel, { once: true })
      ctx.signal.throwIfAborted()
      const prompt = await piPrompt(userText, ctx.images ?? [])
      if (await this.sendPrompt(turn, prompt.text, prompt.images, ctx.assertLaunchCurrent)) {
        // A slash command an extension handles may start no agent run, so no agent_settled: ask once.
        if (userText.startsWith("/")) {
          turn.settled = true
          void this.probe(turn)
        }
        await done
      }
    } catch (error) {
      if (!ctx.signal.aborted && !turn.interrupted) turn.error ??= error instanceof Error ? error : new Error(errorMessage(error))
      turn.finish()
    } finally {
      ctx.signal.removeEventListener("abort", cancel)
      clearTimeout(stopTimer)
      this.turn = undefined
    }
    await this.close(turn)
  }

  // Leftover cards, usage and the one terminal lifecycle; a failed turn then throws.
  private async close(turn: Turn) {
    const { ctx } = turn
    turn.toolThrottle.dispose()
    for (const block of turn.blocks.values()) {
      if (block.kind === "reasoning" && !block.done) {
        block.done = true
        this.emitBlock(turn, block)
      }
    }
    for (const { args: _args, ...tool } of turn.tools.values()) {
      if (tool.status === "running" || tool.status === "pending") void ctx.emit({ ...tool, status: "cancelled" })
    }
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0 }
    for (const entry of turn.usage.values()) {
      // pi's entry.input is already uncached; cacheRead and cacheWrite are reported in their own fields.
      usage.inputTokens += num(entry.input) ?? 0
      usage.cacheReadTokens += num(entry.cacheRead) ?? 0
      usage.cacheWriteTokens += num(entry.cacheWrite) ?? 0
      usage.outputTokens += num(entry.output) ?? 0
      usage.reasoningTokens += num(entry.reasoning) ?? 0
      usage.costUsd += num(obj(entry.cost).total) ?? 0
    }
    const observedAt = Date.now()
    const stats = !this.rpc.failure && turn.sent ? await this.rpc.request("get_session_stats").catch(() => undefined) : undefined
    const context = obj(stats?.contextUsage)
    const contextUsed = num(context.tokens)
    const contextSize = num(context.contextWindow)
    if (contextUsed !== undefined && contextSize !== undefined)
      await ctx.emit({ type: "contextSnapshot", used: contextUsed, size: contextSize, observedAt })
    if (turn.usage.size) {
      await ctx.emit({ type: "usage", usage: {
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens,
        ...(usage.cacheWriteTokens ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        ...(usage.reasoningTokens ? { reasoningTokens: usage.reasoningTokens } : {}),
        ...(usage.costUsd > 0 ? { costUsd: usage.costUsd } : {}),
        ...(contextUsed !== undefined ? { contextUsed } : {}), ...(contextSize ? { contextSize } : {}),
      } })
    }
    const failed = turn.error && !ctx.signal.aborted
    const terminalStatus = failed ? "failed" : turn.interrupted || ctx.signal.aborted ? "interrupted" : "completed"
    const closed = this.rpc.failure
    await ctx.emit({ type: "lifecycle", phase: "terminal", terminalStatus, transport: closed ? "closed" : "open", ...(closed ? { detail: closed.message } : {}) })
    if (failed) throw turn.error
  }
}

export function createPiAdapter(options: Options): AgentAdapter {
  const { spec, command } = options
  const executable = command[0] ?? "pi"
  const policy = resolveRuntimePolicy(options.runtimePolicy)
  const lifecycleLog = options.lifecycleLog
  const requestTimeoutMs = options.requestTimeoutMs
  const idleMs = options.runtimePolicy?.processIdleMs !== undefined ? policy.processIdleMs : IDLE_MS
  const sessions = new Map<string, PiSession>()
  const drainingSessions = new Set<PiSession>()
  const active = new Map<string, { signal: AbortSignal; done: Promise<object> }>()
  let extensionDir: Promise<string> | undefined
  let disposing = false

  const currentFingerprint = () => {
    const resolved = resolvedBinaryCached(executable) ?? executable
    return resolved ? binaryFingerprintCached(resolved, options.watchedBinaryFiles?.()) : ""
  }

  const recordLifecycle = (
    session: PiSession,
    reason: ProcessRecycleReason,
    action: "closed" | "draining" | "poisoned",
    detail?: string,
    rssBytes?: number,
  ) => {
    lifecycleLog?.record({
      at: Date.now(),
      agent: spec.id,
      pid: session.rpc.pid,
      reason,
      action,
      ...(session.runningVersion ? { runningVersion: session.runningVersion } : {}),
      ...(options.diskVersion ? { diskVersion: options.diskVersion() } : {}),
      binaryChanged: session.fingerprint !== "" && session.fingerprint !== currentFingerprint(),
      ...(rssBytes !== undefined ? { rssBytes } : {}),
      uptimeSec: Math.max(0, Math.round((Date.now() - session.startedAt) / 1000)),
      controlTimeouts: session.controlTimeouts,
      activeSessions: session.turn ? 1 : 0,
      ...(detail ? { detail } : {}),
    })
  }

  const allSessions = () => [...sessions.values(), ...drainingSessions]
  const findSession = (sessionId: string): PiSession | undefined =>
    sessions.get(sessionId) ?? [...drainingSessions].find((candidate) => candidate.sessionId === sessionId)
  const sessionsFor = (sessionId: string): PiSession[] =>
    allSessions().filter((candidate) => candidate.sessionId === sessionId)

  let extensionPromise: Promise<string> | undefined
  // Store under owner-only RUDDER_HOME (falling back to a fresh mkdtemp if absent) and write atomically.
  const ensureExtensionFile = async (): Promise<string> => {
    if (!DATA_DIR && !extensionDir) {
      extensionDir = mkdtemp(join(tmpdir(), "rudder-pi-"))
    }
    const baseDir = DATA_DIR ? join(DATA_DIR, "pi") : await extensionDir!
    let dir = baseDir
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
    } catch {
      extensionDir = mkdtemp(join(tmpdir(), "rudder-pi-"))
      dir = await extensionDir
    }
    const path = join(dir, "approval-extension.mjs")
    const expected = piApprovalExtensionSource()
    let current: string | null = null
    try {
      current = await readFile(path, "utf8")
    } catch {
      current = null
    }
    if (current !== expected) {
      const tmp = join(dir, `.approval-extension.${process.pid}.${crypto.randomUUID()}.tmp`)
      await writeFile(tmp, expected, { mode: 0o600 })
      try {
        await rename(tmp, path)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
    }
    return path
  }
  const extensionPath = async (): Promise<string> => {
    if (!extensionPromise) {
      extensionPromise = ensureExtensionFile().finally(() => {
        extensionPromise = undefined
      })
    }
    return extensionPromise
  }

  const argv = async (gated: boolean) => [...command, "--mode", "rpc", ...(gated ? ["--extension", await extensionPath()] : [])]

  const release = (
    sessionId: string,
    session = sessions.get(sessionId),
    reason?: ProcessRecycleReason,
    detail?: string,
    info?: { rssBytes?: number; logClose?: boolean },
  ) => {
    if (!session) return
    if (sessions.get(sessionId) === session) sessions.delete(sessionId)
    drainingSessions.add(session)
    clearTimeout(session.timer)
    // A turn still running here ends as stopped, not as a failed one, when its process goes.
    if (session.turn) session.turn.interrupted = true
    if (session.closing) return session.closing
    if (reason && info?.logClose !== false) recordLifecycle(session, reason, "closed", detail, info?.rssBytes)
    session.closing = Promise.resolve(session.rpc.close()).finally(() => {
      drainingSessions.delete(session)
    })
    return session.closing
  }

  const retireSession = async (
    session: PiSession,
    reason: ProcessRecycleReason,
    detail?: string,
    opts?: { force?: boolean; rssBytes?: number },
  ): Promise<"closed" | "draining" | "missing"> => {
    if (session.rpc.failure && !session.closing) return "missing"
    clearTimeout(session.timer)
    if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId)
    if (reason === "control_timeout") session.poisoned = true
    if (session.turn && !opts?.force) {
      if (!session.draining) {
        session.draining = reason
        drainingSessions.add(session)
        recordLifecycle(session, reason, "draining", detail, opts?.rssBytes)
      }
      return "draining"
    }
    await release(session.sessionId, session, reason, detail, { rssBytes: opts?.rssBytes })
    return "closed"
  }

  const poisonSession = (session: PiSession, error: RpcTimeoutError) => {
    if (error.method === "prompt") return
    session.controlTimeouts += 1
    session.poisoned = true
    recordLifecycle(session, "control_timeout", "poisoned", `${error.method}: ${errorMessage(error)}`)
    clearTimeout(session.timer)
    if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId)
    if (session.turn) {
      if (!session.draining) {
        session.draining = "control_timeout"
        drainingSessions.add(session)
        recordLifecycle(session, "control_timeout", "draining", `${error.method} timed out while busy`)
      }
      return
    }
    void release(session.sessionId, session, "control_timeout", `${error.method} timed out`, { logClose: false })
  }

  const evaluateSessionReuse = (session: PiSession) =>
    evaluateProcessReuse(
      {
        startedAt: session.startedAt,
        binaryFingerprint: session.fingerprint,
        runningVersion: session.runningVersion,
        draining: session.draining,
        poisoned: session.poisoned,
      },
      {
        binaryFingerprint: currentFingerprint(),
        diskVersion: options.diskVersion?.(),
        maxAgeMs: policy.maxAgeMs,
      },
    )

  let catalogGeneration = 0
  let modelsFlight: { generation: number; promise: Promise<AgentModel[]> } | undefined
  const commandCache = new Map<string, { at: number; commands: Promise<AgentCommand[]> }>()
  const discoveryProbes = new Set<PiRpc>()

  const piCatalogueStamp = async (cwd: string): Promise<string> => {
    const home = homedir()
    const agentDir = process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent")
    const ancestors = await ancestorDirs(cwd, { maxDepth: COMMAND_LIMITS.depth, stopAtGitRoot: false })
    const dirs = [
      ...ancestors.flatMap((dir) => [
        join(dir, ".pi", "skills"),
        join(dir, ".pi", "prompts"),
        join(dir, ".pi", "extensions"),
        join(dir, ".agents", "skills"),
      ]),
      join(agentDir, "skills"),
      join(agentDir, "prompts"),
      join(agentDir, "extensions"),
      join(home, ".agents", "skills"),
    ]
    const files = [
      ...ancestors.map((dir) => join(dir, ".pi", "settings.json")),
      join(agentDir, "settings.json"),
      join(agentDir, "trust.json"),
    ]
    return `${binaryStampCached(executable)}\0${await directoryStamp(dirs, files)}`
  }

  const probeCommands = async (realCwd: string, stamp: string): Promise<AgentCommand[]> => {
    const warm = [...sessions.values()].find(
      (session) =>
        !session.turn &&
        !session.closing &&
        !session.draining &&
        !session.poisoned &&
        !session.rpc.failure &&
        session.cwd === realCwd &&
        session.commandsStamp === stamp &&
        evaluateSessionReuse(session) === "reuse",
    )
    if (warm) {
      clearTimeout(warm.timer)
      try {
        const reply = await warm.rpc.request("get_commands")
        return parsePiCommands(reply, realCwd)
      } finally {
        if (!warm.turn && !warm.closing && !warm.draining && !warm.rpc.failure && idleMs > 0) {
          warm.timer = setTimeout(() => {
            void release(warm.sessionId, warm, "idle_retired", `pi process idle for ${idleMs} ms`)
          }, idleMs)
          warm.timer.unref?.()
        }
      }
    }
    if (disposing) throw new Error("pi adapter disposed")
    let rpc: PiRpc | undefined
    try {
      // Never pass --approve here so pi's project-trust boundary stays intact; --no-session keeps discovery read-only.
      rpc = new PiRpc([...(await argv(false)), "--no-session"], realCwd, { requestTimeoutMs })
      discoveryProbes.add(rpc)
      if (disposing) throw new Error("pi adapter disposed")
      const reply = await rpc.request("get_commands")
      return parsePiCommands(reply, realCwd)
    } finally {
      if (rpc) {
        discoveryProbes.delete(rpc)
        await rpc.close()
      }
    }
  }

  const listCommands = async (cwd: string): Promise<AgentCommand[]> => {
    const realCwd = await realpath(cwd).catch(() => resolve(cwd))
    const stamp = await piCatalogueStamp(realCwd)
    const now = Date.now()
    for (const [oldKey, oldEntry] of commandCache) {
      if (now - oldEntry.at >= COMMANDS_CACHE_MS) commandCache.delete(oldKey)
    }
    const key = `${stamp}\0${realCwd}`
    const hit = commandCache.get(key)
    if (hit) {
      commandCache.delete(key)
      commandCache.set(key, hit)
      return hit.commands
    }
    const entry = {
      at: now,
      commands: probeCommands(realCwd, stamp).catch((error: unknown) => {
        if (commandCache.get(key) === entry) commandCache.delete(key)
        throw error
      }),
    }
    commandCache.set(key, entry)
    if (commandCache.size > COMMANDS_CACHE_MAX) {
      const oldest = commandCache.keys().next().value
      if (oldest !== undefined) commandCache.delete(oldest)
    }
    return entry.commands
  }

  const listModels = (): Promise<AgentModel[]> => {
    if (modelsFlight && modelsFlight.generation === catalogGeneration) return modelsFlight.promise
    const generation = catalogGeneration
    const promise = (async () => {
      const tmp = await mkdtemp(join(tmpdir(), "rudder-pi-probe-"))
      let rpc: PiRpc | undefined
      try {
        rpc = new PiRpc([...(await argv(false)), "--no-session"], await realpath(tmp), { requestTimeoutMs })
        const state = await rpc.request("get_state")
        const reply = await rpc.request("get_available_models")
        const current = obj(state.model)
        return arr(reply.models).map(obj).flatMap((model) => piModel(model, current, str(state.thinkingLevel)) ?? [])
      } finally {
        await rpc?.close()
        await rm(tmp, { recursive: true, force: true })
      }
    })()
    const entry = { generation, promise }
    modelsFlight = entry
    void promise.finally(() => {
      if (modelsFlight === entry) modelsFlight = undefined
    }).catch(() => undefined)
    return promise
  }

  // Before starting pi. A session the old pi-acp bridge opened keeps its UUID as native id: only a file path can be
  // switched to, and only a session file under pi's own sessions folder (as readExternal checks) is handed to
  // switch_session; anything else gets the start-a-new-session copy.
  async function checkResume(resume: string) {
    if (!isAbsolute(resume)) throw copyError(phoneCopy.piLegacySession())
    const file = await realOrUndefined(resume).catch(() => undefined)
    if (!file) return
    const root = await realOrUndefined(sessionsRoot()).catch(() => undefined)
    if (!root || !file.startsWith(root + sep) || !file.endsWith(".jsonl")) throw copyError(phoneCopy.piLegacySession())
  }

  async function startTurn(userText: string, ctx: AdapterContext) {
    if ([...drainingSessions].some((session) => session.sessionId === ctx.sessionId || (ctx.nativeId && session.nativeId === ctx.nativeId))) {
      await waitForProcessRelease(() => ![...drainingSessions].some((session) =>
        session.sessionId === ctx.sessionId || (ctx.nativeId && session.nativeId === ctx.nativeId)), ctx.signal)
    }
    const cwd = await realpath(ctx.cwd)
    const gated = gatedMode(ctx.permissionMode)
    let session = sessions.get(ctx.sessionId)
    const resume = ctx.nativeId ?? session?.nativeId
    let reusedExisting = false
    if (session) {
      const decision = evaluateSessionReuse(session)
      if (decision !== "reuse") {
        await retireSession(session, decision.reason, decision.detail)
        session = undefined
      }
    }
    // A changed folder, mode or session, or a dead process: relaunch on the same session file.
    if (session && (session.cwd !== cwd || session.gated !== gated || session.rpc.failure || (ctx.nativeId && ctx.nativeId !== session.nativeId))) {
      await release(ctx.sessionId, session)
      session = undefined
    }
    if (session) {
      reusedExisting = true
      session.lastActivityAt = Date.now()
      try {
        // Run control-plane configuration before entering turn stream so a wedged process can retry once cleanly.
        await session.configure(ctx)
      } catch (error) {
        if (session.closing) await session.closing
        else await release(ctx.sessionId, session)
        session = undefined
        if (!shouldRetryControlTimeout(error, reusedExisting, ctx.signal)) throw error
      }
    }
    if (!session) {
      ctx.signal.throwIfAborted()
      if (resume) await checkResume(resume)
      const opened = new PiSession(ctx.sessionId, cwd, gated, await argv(gated), { requestTimeoutMs })
      opened.fingerprint = currentFingerprint()
      opened.runningVersion = options.diskVersion?.()
      opened.commandsStamp = await piCatalogueStamp(cwd).catch(() => undefined)
      opened.rpc.onTimeout = (error) => poisonSession(opened, error)
      const prevOnFailure = opened.rpc.onFailure
      opened.rpc.onFailure = (error) => {
        if (!disposing && !opened.closing) recordLifecycle(opened, "process_exited", "closed", errorMessage(error))
        prevOnFailure?.(error)
        if (!disposing && !opened.turn && sessions.get(ctx.sessionId) === opened) {
          void release(ctx.sessionId, opened)
        }
      }
      sessions.set(ctx.sessionId, opened)
      const abortOpen = () => { void opened.rpc.close() }
      ctx.signal.addEventListener("abort", abortOpen, { once: true })
      try {
        await opened.open({ ...ctx, nativeId: resume })
      } catch (error) {
        await release(ctx.sessionId, opened)
        throw error
      } finally {
        ctx.signal.removeEventListener("abort", abortOpen)
      }
      session = opened
    }
    try {
      ctx.signal.throwIfAborted()
      await session.run(userText, ctx)
    } finally {
      session.lastActivityAt = Date.now()
      if (session.draining) {
        await release(ctx.sessionId, session, session.draining, "drained pi process became idle")
      } else if (session.rpc.failure) {
        await release(ctx.sessionId, session)
      } else if (idleMs > 0) {
        clearTimeout(session.timer)
        session.timer = setTimeout(() => {
          void release(ctx.sessionId, session, "idle_retired", `pi process idle for ${idleMs} ms`)
        }, idleMs)
        session.timer.unref?.()
      }
    }
  }

  return {
    spec,
    tracksGenerationSubmission: true,
    async detect() {
      if (!resolvedBinaryCached(command[0] ?? "pi")) return { available: false, reason: `Command not installed: ${command[0]}` }
      try {
        if (!(await listModels()).length) return { available: false, reason: "pi has no model it can use. Run pi on the computer and sign in or set an API key." }
        return { available: true }
      } catch (error) {
        return { available: false, reason: errorMessage(error) }
      }
    },
    listModels,
    listCommands,
    forgetDetect() {
      catalogGeneration += 1
      modelsFlight = undefined
      commandCache.clear()
    },
    // isDefault / defaultEffort come from get_state: the model and thinking level pi itself starts with.
    catalogDefaultSource: "agent",
    listPermissionModes: () => PI_MODES,
    async setMode(sessionId, mode) {
      const session = findSession(sessionId)
      // Loading or dropping the approval extension takes a relaunch: the next turn does it.
      return !!session?.turn && !session.turn.ended && session.gated === gatedMode(mode)
    },
    async steer(sessionId, text, images) {
      const session = sessions.get(sessionId) ?? [...drainingSessions].find((candidate) => candidate.sessionId === sessionId && candidate.turn)
      return session ? session.steer(text, images) : false
    },
    async reply(userText, ctx) {
      ctx.signal.throwIfAborted()
      // A stopped turn may still be waiting for pi's agent_settled (up to STOP_MS): wait for it.
      for (let previous = active.get(ctx.sessionId); previous; previous = active.get(ctx.sessionId)) {
        if (!previous.signal.aborted) throw new Error("pi session already has an active turn")
        await unlessAborted(previous.done, ctx.signal)
        ctx.signal.throwIfAborted()
      }
      const { promise: done, resolve } = Promise.withResolvers<object>()
      active.set(ctx.sessionId, { signal: ctx.signal, done })
      try {
        await startTurn(userText, ctx)
      } finally {
        active.delete(ctx.sessionId)
        resolve({})
      }
    },
    listExternalIsFileBacked: true,
    hasLiveProcess() {
      return [...sessions.values()].some((session) => !session.closing && !session.draining && !session.poisoned)
    },
    async listExternal({ since, limit, cwd }) {
      if (!resolvedBinaryCached(command[0] ?? "pi")) throw new HandoffUnsupported("not_installed", `${command[0]} is not installed`)
      const root = sessionsRoot()
      const requested = cwd ? await realpath(cwd) : undefined
      const files: { path: string; updatedAt: number }[] = []
      const missingDirectory = (error: NodeJS.ErrnoException): never[] => {
        if (error.code === "ENOENT") return []
        throw error
      }
      const folders = await readdir(root, { withFileTypes: true }).catch(missingDirectory)
      for (const folder of folders) {
        if (!folder.isDirectory()) continue
        const names = await readdir(join(root, folder.name)).catch(missingDirectory)
        for (const name of names) {
          if (!name.endsWith(".jsonl")) continue
          const path = join(root, folder.name, name)
          const updatedAt = (await stat(path).catch(() => undefined))?.mtimeMs ?? 0
          if (updatedAt >= since) files.push({ path, updatedAt })
        }
      }
      files.sort((a, b) => b.updatedAt - a.updatedAt)
      const found: ExternalSession[] = []
      for (const file of files) {
        if (found.length >= limit) break
        const summary = await sessionSummaryCached(file.path)
        const directory = str(summary?.header.cwd)
        if (!summary?.firstUser || !isAbsolute(directory)) continue
        const resolved = await realOrUndefined(directory)
        if (!resolved || (requested && resolved !== requested)) continue
        const text = summary.firstUser
        found.push({ nativeId: file.path, title: text.split("\n", 1)[0]!.slice(0, 80), cwd: cwd ?? directory, updatedAt: Math.round(file.updatedAt),
          preview: text.slice(0, 200), hasHistory: true })
      }
      return found
    },
    async readExternal(nativeId) {
      const root = await realOrUndefined(sessionsRoot())
      const file = await realOrUndefined(nativeId)
      if (!root || !file?.startsWith(root + sep) || !file.endsWith(".jsonl")) throw new Error(`Not a pi session file: ${nativeId}`)
      for (const session of allSessions()) {
        if (session.nativeId && (await realOrUndefined(session.nativeId)) === file) {
          throw Object.assign(new Error("pi session is open in Rudder"), { code: "in_use" })
        }
      }
      const size = (await stat(file)).size
      if (size > MAX_HISTORY_BYTES) {
        throw new Error(`pi session file is ${Math.ceil(size / 1024 / 1024)} MB; Rudder imports at most ${MAX_HISTORY_BYTES / 1024 / 1024} MB`)
      }
      return { entries: await piHistoryAsync(await readFile(file, "utf8")) }
    },
    runtimePolicy: options.runtimePolicy,
    release(sessionId) {
      for (const session of sessionsFor(sessionId)) void release(sessionId, session)
    },
    forget(sessionId) {
      for (const session of sessionsFor(sessionId)) void release(sessionId, session)
    },
    processes() {
      return [...sessions.values(), ...drainingSessions]
        .filter((session) => !session.rpc.failure)
        .map((session) => ({
          agent: spec.id,
          pid: session.rpc.pid,
          sessionIds: [session.sessionId],
          shared: false,
        }))
    },
    processStats(): ManagedProcessStats[] {
      return [...sessions.values(), ...drainingSessions]
        .filter((session) => !session.rpc.failure)
        .map((session) => ({
          agent: spec.id,
          pid: session.rpc.pid,
          startedAt: session.startedAt,
          lastActivityAt: session.lastActivityAt,
          lastTurnProgress: lastTurnProgress(session),
          ...(session.runningVersion ? { runningVersion: session.runningVersion } : {}),
          busy: Boolean(session.turn),
          draining: session.draining !== undefined,
          poisoned: session.poisoned,
          controlTimeouts: session.controlTimeouts,
          activeSessions: 1,
        }))
    },
    async recycleProcess(pid, reason, info) {
      const target = [...sessions.values(), ...drainingSessions].find((session) => session.rpc.pid === pid)
      if (!target) return "missing"
      return retireSession(target, reason, info?.detail, { force: info?.force, rssBytes: info?.rssBytes })
    },
    async dispose() {
      disposing = true
      commandCache.clear()
      const probes = [...discoveryProbes]
      discoveryProbes.clear()
      const all = [...sessions.values(), ...drainingSessions]
      sessions.clear()
      drainingSessions.clear()
      await Promise.all([...probes.map((rpc) => rpc.close()), ...all.map((session) => release(session.sessionId, session))])
      const dir = await extensionDir?.catch(() => undefined)
      extensionDir = undefined
      if (dir) await rm(dir, { recursive: true, force: true })
    },
  }
}
