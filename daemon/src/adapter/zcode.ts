import { mkdtemp, realpath, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, isAbsolute, join, resolve } from "node:path"
import { withAttachmentPaths } from "../attachments"
import { ancestorDirs, COMMAND_LIMITS, commandNamesIn, directoryStamp, projectDirs } from "../commands"
import { AgentError, classifyAgentFailure } from "./agent-error"
import { INLINE_IMAGE_LIMIT_BYTES } from "./images"
import { PLAN_OPTIONS, ZCODE_MODES } from "./modes"
import { arr, errorMessage, flattenAnswers, isObject, num, obj, parseQuestions, str, type Json } from "./json"
import { redactSecrets } from "./redact"
import { createTimedWaiter, resolveRpcRequestOptions, RpcTimeoutError, type RpcRequestOptions } from "./jsonrpc"
import { waitForProcessRelease, evaluateProcessReuse, lastTurnProgress, trackTurnProgress, type ProcessLifecycleLog, resolveRuntimePolicy } from "./process-supervisor"
import { spawnLines, type LineProcess } from "./stdio"
import {
  HandoffUnsupported,
  ToolOutputThrottle,
  unlessAborted,
  type AdapterContext,
  type AgentAdapter,
  type AgentCommand,
  type AgentModel,
  type AgentSpec,
  type HistoryEntry,
  type ManagedProcessStats,
  type PermissionOption,
  type ProcessRecycleReason,
  type ProcessRuntimePolicy,
  type ToolKind,
  type ToolStatus,
} from "./types"
import { binaryFingerprint, binaryStampCached, resolvedBinary, resolvedBinaryCached } from "./version"

const COMMANDS_CACHE_MS = 5 * 60_000
const COMMANDS_CACHE_MAX = 64

/** Formats `/skill <name> [task]` into ZCode CLI's manual skill invocation prompt. */
export function expandZCodeSkillPrompt(userText: string): string {
  const match = /^\/skill\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(userText.trim())
  if (!match?.[1] || !/^[A-Za-z0-9._:/@-]+$/.test(match[1])) return userText
  const skillName = match[1]
  const task = (match[2] ?? "").trim()
  const body =
    task.length > 0
      ? `User request: ${task}`
      : "No additional user request was provided. Load the skill and respond according to its instructions."
  return [
    `Use the skill named \`${skillName}\` for this turn.`,
    `First call the \`Skill\` tool with name \`${skillName}\` before doing the task.`,
    "After the skill content is loaded, follow its instructions and continue.",
    "",
    body,
  ].join("\n")
}

function isUnsupportedZCodeMethod(error: unknown): boolean {
  return /-32601\b|method not found|unknown method/i.test(errorMessage(error))
}

function commandRank(command: AgentCommand): number {
  const scopeRank = command.source === "project" ? 0 : command.source === "user" ? 1 : command.source.startsWith("plugin:") ? 2 : 3
  const kindRank = command.kind === "skill" ? 0 : 1
  return scopeRank * 2 + kindRank
}

type Options = {
  spec: AgentSpec
  command: string[]
  watchedBinaryFiles?: () => readonly string[]
  diskVersion?: () => string | undefined
  runtimePolicy?: Partial<ProcessRuntimePolicy>
  lifecycleLog?: ProcessLifecycleLog
  requestTimeoutMs?: number
  listTimeoutMs?: number
}
type PendingRequest = { resolve: (value: Json) => void; reject: (error: Error) => void }
const REQUEST_MS = 20_000
const STOP_MS = 1_500
const IDLE_MS = 15 * 60_000

function failure(message: string): Error {
  const safe = redactSecrets(message)
  const info = classifyAgentFailure("zcode", safe)
  return info ? new AgentError(safe, info) : new Error(safe)
}

class ZCodeConnection {
  readonly child: LineProcess
  private nextId = 0
  private readonly pending = new Map<number, PendingRequest>()
  onFrame?: (frame: Json) => void
  onFailure?: (error: Error) => void
  onTimeout?: (error: RpcTimeoutError) => void
  onUserInput?: (params: Json, reply: (result: Json) => void) => void
  failure?: Error
  private readonly defaultTimeoutMs: number

  constructor(command: string[], cwd: string, options: { requestTimeoutMs?: number } = {}) {
    this.defaultTimeoutMs = options.requestTimeoutMs ?? REQUEST_MS
    this.child = spawnLines(command, { cwd, env: process.env, onLine: (line) => this.receive(line) })
    void this.child.exited.then((code) => {
      const detail = this.child.stderrTail()
      this.fail(failure(`ZCode exited with code ${code}${detail ? `: ${detail}` : ""}`))
    })
  }

  async handshake(timeoutOrOptions?: number | RpcRequestOptions) {
    const caps = await this.request("runtime/capabilities", {}, timeoutOrOptions)
    if (caps.sessionWorkspaceRouting !== true || caps.historyFirst !== true) {
      throw new Error("Unsupported ZCode app-server protocol: session routing or history is missing")
    }
  }

  request(
    method: string,
    params: Json,
    timeoutOrOptions: number | RpcRequestOptions = this.defaultTimeoutMs,
    telemetryMethod = method,
  ): Promise<Json> {
    if (this.failure) return Promise.reject(this.failure)
    const { timeoutMs, signal } = resolveRpcRequestOptions(timeoutOrOptions, this.defaultTimeoutMs)
    if (signal?.aborted) {
      const err = new RpcTimeoutError(telemetryMethod, timeoutMs ?? 0, true, `ZCode aborted ${method}`)
      this.onTimeout?.(err)
      return Promise.reject(err)
    }
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const waiter = createTimedWaiter<Json>({
        method: telemetryMethod,
        timeoutMs,
        signal,
        timeoutMessage: () => `ZCode ${method} timed out`,
        abortMessage: () => `ZCode aborted ${method}`,
        onTimeout: (err) => this.onTimeout?.(err),
        onCancel: () => this.pending.delete(id),
        resolve,
        reject,
      })
      this.pending.set(id, waiter)
      this.send({ id, method, params })
    })
  }

  async command(type: string, sessionId: string | null, payload: Json, commandId = crypto.randomUUID()): Promise<Json> {
    const ack = await this.request(
      "v4/command",
      { commandId, sessionId, type, payload, clientId: "rudder", issuedAt: Date.now() },
      this.defaultTimeoutMs,
      `v4/command:${type}`,
    )
    if (ack.commandId !== commandId) throw new Error(`ZCode ${type} returned a different command ID`)
    if (ack.status === "accepted" || (ack.status === "noop" && (type === "stop" || type === "resolveInteraction"))) return ack
    throw failure(`ZCode ${type}: ${str(ack.message) || str(ack.reasonCode) || "command was not accepted"}`)
  }

  private send(frame: Json) {
    this.child.write(JSON.stringify(frame))
  }

  private receive(line: string) {
    try {
      const frame: unknown = JSON.parse(line)
      if (!isObject(frame) || "jsonrpc" in frame) throw new Error("Unsupported ZCode NDJSON envelope")
      const method = str(frame.method)
      if (method) {
        if (typeof frame.id === "string" || typeof frame.id === "number") {
          if (method === "session/requestRuntimePreferences") {
            this.send({ id: frame.id, result: { nativeSearchEnhancementsEnabled: false, askUserQuestionAutoResolutionEnabled: false } })
          } else if (method === "interaction/requestUserInput") {
            const id = frame.id
            if (this.onUserInput) this.onUserInput(obj(frame.params), (result) => this.send({ id, result }))
            else this.send({ id, result: { action: "cancel" } })
          } else if (method !== "interaction/requestPermission") {
            // Replying on the reverse permission RPC would race the v4 phone decision.
            this.send({ id: frame.id, error: { code: -32601, message: "Unsupported client request" } })
          }
        } else if (method === "v4/conversation/frame") {
          this.onFrame?.(obj(frame.params))
        }
        return
      }
      if (typeof frame.id !== "number") return
      const request = this.pending.get(frame.id)
      if (!request) return
      this.pending.delete(frame.id)
      if (isObject(frame.error)) request.reject(failure(`ZCode protocol error ${num(frame.error.code) ?? ""}: ${str(frame.error.message)}`))
      else if (isObject(frame.result)) request.resolve(frame.result)
      else request.reject(new Error("Unsupported ZCode response"))
    } catch (error) {
      this.fail(failure(errorMessage(error)))
      void this.child.stop()
    }
  }

  private fail(error: Error) {
    if (this.failure) return
    this.failure = error
    for (const waiter of this.pending.values()) waiter.reject(error)
    this.pending.clear()
    this.onFailure?.(error)
  }

  close() {
    return this.child.stop({ closeStdinFirst: true })
  }
}

type FragmentGroup = { count: number; size: number; crc: string; bytes: number; parts: Map<number, Buffer> }
class ConversationFrames {
  private readonly fragments = new Map<string, FragmentGroup>()

  read(wire: Json): Json | undefined {
    if (wire.wireVersion !== 3) throw new Error("Unsupported ZCode conversation wire version")
    if (wire.kind === "complete") return obj(wire.frame)
    if (wire.kind !== "fragment") throw new Error("Unsupported ZCode conversation wire frame")
    const id = str(wire.logicalFrameId)
    const count = num(wire.fragmentCount) ?? 0
    const index = num(wire.fragmentIndex) ?? -1
    const size = num(wire.logicalBytes) ?? 0
    const crc = str(obj(wire.checksum).value)
    if (!id || !Number.isInteger(count) || !Number.isInteger(index) || !Number.isInteger(size) ||
        count < 1 || count > 1024 || index < 0 || index >= count || size < 1 || size > 16 * 1024 * 1024 ||
        obj(wire.checksum).algorithm !== "crc32" || !/^[0-9a-f]{8}$/.test(crc)) {
      throw new Error("Invalid ZCode conversation fragment")
    }
    let group = this.fragments.get(id)
    if (!group) {
      if (this.fragments.size >= 2) throw new Error("Too many partial ZCode conversation frames")
      group = { count, size, crc, bytes: 0, parts: new Map() }
      this.fragments.set(id, group)
    }
    if (group.count !== count || group.size !== size || group.crc !== crc || group.parts.has(index)) {
      throw new Error("Inconsistent ZCode conversation fragment")
    }
    const part = Buffer.from(str(wire.dataBase64), "base64")
    group.bytes += part.length
    if (!part.length || group.bytes > size) throw new Error("Invalid ZCode conversation fragment size")
    group.parts.set(index, part)
    if (group.parts.size !== count) return
    this.fragments.delete(id)
    const bytes = Buffer.concat(Array.from({ length: count }, (_, partIndex) => group.parts.get(partIndex)!))
    if (bytes.length !== size || Bun.hash.crc32(bytes).toString(16).padStart(8, "0") !== crc) {
      throw new Error("Corrupt ZCode conversation frame")
    }
    return obj(JSON.parse(bytes.toString("utf8")))
  }
}

const TOOL_STATUS: Record<string, ToolStatus> = {
  inputStreaming: "pending", pendingApproval: "pending", running: "running", success: "completed",
  failed: "failed", error: "failed", cancelled: "cancelled",
}
const OPTION_KIND: Record<string, PermissionOption["kind"]> = { allowOnce: "allow_once", deny: "reject_once" }

function toolKind(tool: string): ToolKind {
  if (/write|edit|patch|notebook/i.test(tool)) return "edit"
  if (/bash|shell|terminal/i.test(tool)) return "execute"
  if (/read|list/i.test(tool)) return "read"
  if (/grep|glob|search/i.test(tool)) return "search"
  if (/fetch/i.test(tool)) return "fetch"
  return "other"
}

function summarize(input: unknown): string {
  return typeof input === "string" ? input : input === undefined ? "" : JSON.stringify(input)
}

type Turn = {
  ctx: AdapterContext
  commandId: string
  turnId?: string
  executionId?: string
  binding?: Promise<void>
  terminal?: "completed" | "interrupted" | "failed"
  stop: () => void
  rows: Map<number, Json>
  toolThrottle: ToolOutputThrottle
  permissions: Map<string, AbortController>
  inputs: AbortController
  finish: (error?: Error) => void
}

function modelId(selection: unknown): string | undefined {
  const ref = obj(selection)
  const provider = str(ref.providerId)
  const model = str(ref.modelId)
  return provider && model ? JSON.stringify([provider, model]) : undefined
}

function modelSelection(value: string | undefined, effort: string | undefined): Json | undefined {
  if (!value) return
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw Object.assign(new Error(`Invalid ZCode model selection: "${value}"`), { code: "invalid" })
  }
  const [providerId, modelId] = arr(parsed)
  if (typeof providerId !== "string" || typeof modelId !== "string" || !providerId || !modelId) {
    throw Object.assign(new Error(`Invalid ZCode model selection: "${value}"`), { code: "invalid" })
  }
  return { providerId, modelId, ...(effort ? { options: { reasoningLevel: effort } } : {}) }
}

function historyRow(nativeId: string, row: Json): HistoryEntry | undefined {
  const rowId = num(row.rowId)
  if (rowId === undefined || row.visibility !== "visible") return undefined
  const id = `zcode:${nativeId}:${rowId}`
  const at = num(row.createdAt)
  const text = str(row.text)
  if (row.kind === "userInput" && text) return { type: "user", id, at, text }
  if (row.kind === "assistantText" && text) return { type: "text", id, at, text }
  if (row.kind === "reasoning" && text) return { type: "reasoning", id, at, text, done: true }
  const tool = str(row.toolName)
  if (row.kind !== "toolCall" || !tool) return undefined
  const output = summarize(obj(row.output).text ?? row.output)
  const status = TOOL_STATUS[str(row.status)]
  return { type: "tool", id, at, tool, title: tool, kind: toolKind(tool),
    status: !status || status === "pending" || status === "running" ? "cancelled" : status,
    detail: summarize(row.input ?? row.inputText), ...(output ? { output } : {}) }
}

class ZCodeSession {
  readonly startedAt = Date.now()
  lastActivityAt = Date.now()
  fingerprint = ""
  runningVersion?: string
  draining?: ProcessRecycleReason
  poisoned = false
  controlTimeouts = 0
  closing?: Promise<void>
  private readonly topic: string
  private readonly frames = new ConversationFrames()
  private subscriptionId?: string
  private config: Json = {}
  private snapshotReady?: (snapshot: Json) => void
  private rejectSnapshot?: (error: Error) => void
  turn?: Turn
  timer?: ReturnType<typeof setTimeout>

  constructor(readonly sessionId: string, readonly connection: ZCodeConnection, readonly cwd: string, readonly nativeId: string) {
    this.topic = `conversation/${nativeId}`
    connection.onFrame = (frame) => {
      this.lastActivityAt = Date.now()
      this.receive(frame)
    }
    connection.onUserInput = (params, reply) => this.userInput(params, reply)
    connection.onFailure = (error) => {
      this.rejectSnapshot?.(error)
      this.turn?.finish(error)
    }
  }

  async open(create: boolean) {
    await this.connection.handshake()
    if (create) {
      const answer = await this.connection.command("createSession", null, {
        workspaceId: this.cwd, sessionId: this.nativeId, config: { mode: "build" },
      })
      if (obj(answer.result).sessionId !== this.nativeId) throw new Error("ZCode changed the created session identity")
    }
    const received = new Promise<Json>((resolve, reject) => {
      this.snapshotReady = resolve
      this.rejectSnapshot = reject
    })
    void received.catch(() => {})
    const timer = setTimeout(() => this.rejectSnapshot?.(new Error("ZCode subscription did not send a snapshot")), REQUEST_MS)
    try {
      const reply = await this.connection.request("v4/conversation/subscribe", {
        topic: this.topic, connectionId: "rudder", clientMode: "desktop-continuous",
        workspace: { workspacePath: this.cwd, workspaceKey: this.cwd },
      })
      const subscriptionId = str(obj(reply.ack).subscriptionId)
      if (!subscriptionId || (this.subscriptionId && this.subscriptionId !== subscriptionId)) {
        throw new Error("ZCode returned a different subscription identity")
      }
      this.subscriptionId = subscriptionId
      this.config = obj((await received).config)
    } finally {
      clearTimeout(timer)
      this.snapshotReady = this.rejectSnapshot = undefined
    }
  }

  private receive(wire: Json) {
    if (wire.topic !== this.topic || typeof wire.subscriptionId !== "string") return
    if (this.subscriptionId && wire.subscriptionId !== this.subscriptionId) return
    const frame = this.frames.read(wire)
    if (!frame) return
    if (frame.topic !== this.topic || frame.subscriptionId !== wire.subscriptionId) {
      throw new Error("ZCode conversation frame has a different subscription identity")
    }
    const payload = obj(frame.payload)
    if (payload.kind === "snapshot") {
      const snapshot = obj(payload.snapshot)
      if (snapshot.protocolVersion !== 1) throw new Error("Unsupported ZCode conversation snapshot")
      if (snapshot.sessionId !== this.nativeId) throw new Error("ZCode returned a different session identity")
      this.subscriptionId = wire.subscriptionId
      this.snapshotReady?.(snapshot)
      return
    }
    if (payload.kind !== "deltas") return
    for (const item of arr(payload.deltas)) {
      if (this.turn) this.update(this.turn, obj(item))
    }
  }

  private update(turn: Turn, delta: Json) {
    if (delta.op === "state.updated") {
      const patch = obj(delta.patch)
      const control = obj(patch.control)
      const running = arr(control.activeWorks).map(obj).find((work) => work.sourceCommandId === turn.commandId)
      if (running) {
        turn.executionId = str(running.foregroundExecutionId) || undefined
        if (turn.ctx.signal.aborted) turn.stop()
      }
      if (isObject(patch.config)) this.config = { ...this.config, ...patch.config }
      if (!turn.ctx.signal.aborted && turn.turnId) {
        if (!turn.terminal && Array.isArray(patch.pendingInteractions)) this.updatePermissions(turn, patch.pendingInteractions)
        const title = str(obj(patch.meta).title)
        if (title) void turn.ctx.emit({ type: "title", title })
        const context = obj(obj(patch.usage).contextWindow)
        const used = num(context.usedTokens)
        const size = num(context.maxTokens)
        const contextUsed = used !== undefined && Number.isSafeInteger(used) && used >= 0 ? used : undefined
        const contextSize = size !== undefined && Number.isSafeInteger(size) && size > 0 ? size : undefined
        if (contextUsed !== undefined && contextSize !== undefined)
          void turn.ctx.emit({ type: "contextSnapshot", used: contextUsed, size: contextSize, observedAt: Date.now() })
        else if (contextSize !== undefined) void turn.ctx.emit({ type: "contextWindow", value: contextSize })
      }
      return
    }
    if (delta.op === "row.delta") {
      const existing = turn.rows.get(num(delta.rowId) ?? -1)
      if (!turn.ctx.signal.aborted && existing && delta.path === "text" && typeof delta.append === "string") {
        this.publishRow(turn, { ...existing, text: str(existing.text) + delta.append })
      }
      return
    }
    if (delta.op !== "row.appended" && delta.op !== "row.upserted") return
    const row = obj(delta.row)
    if (row.kind === "turnHeader" && row.sourceCommandId === turn.commandId) {
      turn.turnId = str(row.turnId)
      if (!turn.binding && turn.turnId) {
        // V4 drafts are only persisted once the first turn starts. An empty draft
        // must never become a durable Rudder binding that cannot be resumed.
        turn.binding = Promise.resolve(turn.ctx.emit({ type: "native", nativeId: this.nativeId }))
        void turn.binding.catch((error: unknown) => turn.finish(failure(errorMessage(error))))
      }
      if (!turn.turnId || turn.terminal) return
      if (row.state === "completedSuccess") turn.terminal = "completed"
      if (row.state === "completedInterrupted") turn.terminal = "interrupted"
      if (row.state === "failed") turn.terminal = "failed"
      if (turn.terminal) {
        for (const request of turn.permissions.values()) request.abort()
        turn.inputs.abort()
        turn.finish()
      }
      return
    }
    if (!turn.ctx.signal.aborted && turn.turnId && row.turnId === turn.turnId) this.publishRow(turn, row)
  }

  private publishRow(turn: Turn, row: Json) {
    const rowId = num(row.rowId)
    const id = str(row.entityId)
    if (rowId === undefined || !id) return
    const previous = turn.rows.get(rowId)
    turn.rows.set(rowId, row)
    if (row.kind === "assistantText" && typeof row.text === "string" && row.text && row.text !== previous?.text) {
      void turn.ctx.emit({ type: "text", id, text: row.text })
    } else if (row.kind === "reasoning" && typeof row.text === "string" && row.text &&
      (row.text !== previous?.text || row.state !== previous?.state)) {
      void turn.ctx.emit({ type: "reasoning", id, text: row.text, done: row.state === "complete" })
    } else if (row.kind === "toolCall") {
      const tool = str(row.toolName)
      if (!tool) return
      const output = summarize(obj(row.output).text ?? row.output)
      turn.toolThrottle.emit({
        type: "tool", id: str(row.toolCallId) || id, tool, title: tool, kind: toolKind(tool),
        status: TOOL_STATUS[str(row.status)] ?? "pending", detail: summarize(row.input ?? row.inputText),
        ...(output ? { output } : {}),
      })
    }
  }

  private updatePermissions(turn: Turn, interactions: unknown[]) {
    const found = new Set<string>()
    for (const item of interactions.map(obj)) {
      if (item.kind !== "permission") continue
      const id = str(item.interactionId)
      const payload = obj(item.payload)
      const anchor = turn.rows.get(num(item.anchorRowId) ?? -1)
      if (!id || anchor?.kind !== "toolCall" || anchor.toolCallId !== payload.toolCallId) continue
      found.add(id)
      if (turn.permissions.has(id)) continue
      const controller = new AbortController()
      turn.permissions.set(id, controller)
      void this.approve(turn, id, payload, controller).catch((error: unknown) => {
        if (!controller.signal.aborted && !turn.ctx.signal.aborted) turn.finish(failure(errorMessage(error)))
      })
    }
    for (const [id, controller] of turn.permissions) {
      if (!found.has(id)) {
        turn.permissions.delete(id)
        controller.abort()
      }
    }
  }

  private async approve(turn: Turn, interactionId: string, payload: Json, controller: AbortController) {
    try {
      const options: PermissionOption[] = arr(payload.options).map(obj).flatMap((option) => {
        const id = str(option.optionId)
        const kind = OPTION_KIND[str(option.kind)]
        return id && kind ? [{ id, kind, label: str(option.label) || id }] : []
      })
      const tool = str(payload.toolName)
      const selection = await turn.ctx.askPermission({
        tool, title: str(payload.summary) || tool, detail: summarize(payload.detail),
        kind: toolKind(tool), options, toolId: str(payload.toolCallId) || undefined,
      }, controller.signal)
      if (controller.signal.aborted || turn.ctx.signal.aborted || this.turn !== turn) return
      const answer = options.find((option) => option.id === selection)
      const optionId = answer?.id ?? options.find((option) => option.kind === "reject_once")?.id ?? "deny"
      await this.connection.command("resolveInteraction", this.nativeId, { interactionId, answer: { optionId } })
    } finally {
      if (turn.permissions.get(interactionId) === controller) turn.permissions.delete(interactionId)
    }
  }

  // Reverse `interaction/requestUserInput`: AskUserQuestion becomes a question card, ExitPlanMode a plan approval.
  // The v4 `pendingInteractions` entry of kind "userInput" is deliberately ignored by updatePermissions.
  private userInput(params: Json, reply: (result: Json) => void) {
    const turn = this.turn
    if (!turn || turn.terminal || turn.ctx.signal.aborted || (params.sessionId !== undefined && params.sessionId !== this.nativeId)) {
      reply({ action: "cancel" })
      return
    }
    void this.askInput(turn, params).then(reply, (error: unknown) => {
      reply({ action: "cancel" })
      if (!turn.inputs.signal.aborted && !turn.ctx.signal.aborted) turn.finish(failure(errorMessage(error)))
    })
  }

  private async askInput(turn: Turn, params: Json): Promise<Json> {
    const signal = turn.inputs.signal
    const live = () => !signal.aborted && !turn.ctx.signal.aborted && this.turn === turn
    if (obj(params.schema).interaction === "plan_approval") {
      const first = obj(arr(params.questions)[0])
      const question = str(first.question) || "Review this implementation plan."
      const approve = str(obj(arr(first.options)[0]).label) || "Approve"
      const plan = str(obj(params.input).plan)
      const choice = await turn.ctx.askPermission({
        tool: str(params.toolName) || "ExitPlanMode", title: "Approve plan", detail: plan, kind: "other", options: PLAN_OPTIONS,
        toolId: str(params.toolCallId) || undefined,
      }, signal)
      if (!live() || !choice) return { action: "cancel" }
      return choice === "approved" ? { action: "accept", content: { answers: { [question]: approve } } } : { action: "decline" }
    }
    const questions = parseQuestions(params.questions, true)
    if (!questions.length) return { action: "cancel" }
    const answers = await turn.ctx.askQuestion({ questions }, signal)
    if (!live() || !answers) return { action: "cancel" }
    return { action: "accept", content: { answers: flattenAnswers(answers) } }
  }

  async reply(userText: string, ctx: AdapterContext) {
    if (this.turn) throw new Error("ZCode conversation already has an active turn")
    ctx = trackTurnProgress(this, ctx)
    ctx.signal.throwIfAborted()
    const commandId = crypto.randomUUID()
    const selection = modelSelection(ctx.model, ctx.effort) ??
      (ctx.effort && isObject(this.config.modelSelection) ? {
        ...this.config.modelSelection, options: { ...obj(this.config.modelSelection.options), reasoningLevel: ctx.effort },
      } : undefined)
    const native = ZCODE_MODES.find((mode) => mode.id === ctx.permissionMode)?.native ?? "build"
    const attachments: Json[] = []
    const skipped: string[] = []
    for (const image of ctx.images ?? []) {
      // Over the cap: fall back to the path in the text, like the ACP / Claude adapters do (images.ts).
      if (image.bytes > INLINE_IMAGE_LIMIT_BYTES) {
        skipped.push(image.path)
        continue
      }
      attachments.push({ ref: image.path, fileName: basename(image.path), mime: image.mediaType, bytes: image.bytes })
    }
    const text = withAttachmentPaths(expandZCodeSkillPrompt(userText), skipped)
    let finish!: Turn["finish"]
    const toolThrottle = new ToolOutputThrottle((next) => {
      void ctx.emit(next)
    })
    const streamed = new Promise<void>((resolve, reject) => {
      finish = (error) => {
        toolThrottle.dispose()
        if (error) reject(error)
        else resolve()
      }
    })
    void streamed.catch(() => {})
    let stopIssued = false
    const stop = () => {
      if (stopIssued || !turn.executionId) return
      stopIssued = true
      void this.connection.command("stop", this.nativeId, {
        expectedForegroundExecutionId: turn.executionId,
      }).catch(() => { void this.connection.close() })
    }
    const turn: Turn = { ctx, commandId, rows: new Map(), toolThrottle, permissions: new Map(), inputs: new AbortController(), finish, stop }
    this.turn = turn
    let cancelTimer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => {
      for (const request of turn.permissions.values()) request.abort()
      turn.inputs.abort()
      cancelTimer = setTimeout(() => {
        void this.connection.close()
        finish()
      }, STOP_MS)
      stop()
    }
    ctx.signal.addEventListener("abort", cancel, { once: true })
    try {
      ctx.assertLaunchCurrent?.()
      const ack = await this.connection.command("sendText", this.nativeId, {
        text, mode: native, ...(native === "plan" ? { planEnabled: true } : {}),
        ...(attachments.length ? { attachments } : {}), ...(selection ? { modelSelection: selection } : {}),
      }, commandId)
      if (obj(ack.result).delivery !== "startNow") throw new Error("ZCode conversation is already running a turn")
      await streamed
      await turn.binding
      if (turn.terminal) {
        await ctx.emit({ type: "lifecycle", phase: "terminal", nativeTurnId: turn.turnId, terminalStatus: turn.terminal, transport: "open" })
        if (turn.terminal === "failed") throw failure(`ZCode reported that turn ${turn.turnId} failed`)
      }
    } catch (error) {
      if (!ctx.signal.aborted) throw error
    } finally {
      this.turn = undefined
      turn.toolThrottle.dispose()
      ctx.signal.removeEventListener("abort", cancel)
      clearTimeout(cancelTimer)
      for (const request of turn.permissions.values()) request.abort()
      turn.inputs.abort()
    }
  }
}

export function createZCodeAdapter(options: Options): AgentAdapter {
  const { spec, command } = options
  const executable = command[0] ?? "zcode"
  const policy = resolveRuntimePolicy(options.runtimePolicy)
  const lifecycleLog = options.lifecycleLog
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_MS
  const listTimeoutMs = options.listTimeoutMs ?? requestTimeoutMs
  const idleMs = options.runtimePolicy?.processIdleMs !== undefined ? policy.processIdleMs : IDLE_MS
  const sessions = new Map<string, ZCodeSession>()
  const drainingSessions = new Set<ZCodeSession>()
  const active = new Map<string, { signal: AbortSignal; done: Promise<object> }>()
  let disposing = false

  const allSessions = () => [...sessions.values(), ...drainingSessions]
  const sessionsFor = (sessionId: string): ZCodeSession[] =>
    allSessions().filter((candidate) => candidate.sessionId === sessionId)

  const currentFingerprint = () => {
    const resolved = resolvedBinary(executable) ?? executable
    return resolved ? binaryFingerprint(resolved, options.watchedBinaryFiles?.()) : ""
  }

  const recordLifecycle = (
    session: Pick<ZCodeSession, "runningVersion" | "fingerprint" | "startedAt" | "controlTimeouts" | "turn"> & { pid: number },
    reason: ProcessRecycleReason,
    action: "closed" | "draining" | "poisoned",
    detail?: string,
    rssBytes?: number,
  ) => {
    lifecycleLog?.record({
      at: Date.now(),
      agent: spec.id,
      pid: session.pid,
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
    if (session.closing) return session.closing
    if (reason && info?.logClose !== false) {
      recordLifecycle({ ...session, pid: session.connection.child.pid, turn: session.turn }, reason, "closed", detail, info?.rssBytes)
    }
    session.closing = session.connection.close().finally(() => {
      drainingSessions.delete(session)
    })
    return session.closing
  }

  const retireSession = async (
    session: ZCodeSession,
    reason: ProcessRecycleReason,
    detail?: string,
    opts?: { force?: boolean; rssBytes?: number },
  ): Promise<"closed" | "draining" | "missing"> => {
    if (session.connection.failure && !session.closing) return "missing"
    clearTimeout(session.timer)
    if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId)
    if (reason === "control_timeout") session.poisoned = true
    if (session.turn && !opts?.force) {
      if (!session.draining) {
        session.draining = reason
        drainingSessions.add(session)
        recordLifecycle({ ...session, pid: session.connection.child.pid, turn: session.turn }, reason, "draining", detail, opts?.rssBytes)
      }
      return "draining"
    }
    await release(session.sessionId, session, reason, detail, { rssBytes: opts?.rssBytes })
    return "closed"
  }

  const poisonSession = (session: ZCodeSession, error: RpcTimeoutError) => {
    if (error.method === "v4/command:sendText") return
    session.controlTimeouts += 1
    session.poisoned = true
    recordLifecycle({ ...session, pid: session.connection.child.pid, turn: session.turn }, "control_timeout", "poisoned", `${error.method}: ${errorMessage(error)}`)
    clearTimeout(session.timer)
    if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId)
    if (session.turn) {
      if (!session.draining) {
        session.draining = "control_timeout"
        drainingSessions.add(session)
        recordLifecycle({ ...session, pid: session.connection.child.pid, turn: session.turn }, "control_timeout", "draining", `${error.method} timed out while busy`)
      }
      return
    }
    void release(session.sessionId, session, "control_timeout", `${error.method} timed out`, { logClose: false })
  }

  const evaluateSessionReuse = (session: ZCodeSession) =>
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
  let catalogFlight: { generation: number; promise: Promise<AgentModel[]> } | undefined
  const commandCache = new Map<string, { at: number; commands: Promise<AgentCommand[]> }>()
  const discoveryConns = new Set<ZCodeConnection>()

  const zcodeCatalogueStamp = async (cwd: string): Promise<string> => {
    const home = homedir()
    const dataBase = process.env.ZCODE_DATA_BASE_DIR || home
    const ancestors = await ancestorDirs(cwd, { maxDepth: COMMAND_LIMITS.depth, stopAtGitRoot: true })
    const dirs = [
      ...ancestors.flatMap((dir) => [join(dir, ".zcode", "skills"), join(dir, ".zcode", "commands"), join(dir, ".agents", "skills")]),
      join(dataBase, ".zcode", "skills"),
      join(dataBase, ".zcode", "commands"),
      join(home, ".agents", "skills"),
      join(dataBase, ".zcode", "cli", "plugins"),
    ]
    const files = [...ancestors.map((dir) => join(dir, ".zcode", "settings.json")), join(dataBase, ".zcode", "settings.json")]
    return `${binaryStampCached(executable)}\0${await directoryStamp(dirs, files)}`
  }

  const localZCodeCommandNames = async (realCwd: string): Promise<{ project: Set<string>; user: Set<string> }> => {
    const home = homedir()
    const dataBase = process.env.ZCODE_DATA_BASE_DIR || home
    const [realDataBase, dirs] = await Promise.all([
      realpath(dataBase).catch(() => resolve(dataBase)),
      projectDirs(realCwd, { maxDepth: COMMAND_LIMITS.depth, home }),
    ])
    const fold = (p: string) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p)
    const budget = { entries: 0 }
    const project = new Set<string>()
    for (const dir of dirs) {
      const realDir = await realpath(dir).catch(() => resolve(dir))
      if (fold(realDir) === fold(realDataBase)) continue
      for (const name of await commandNamesIn(join(dir, ".zcode", "commands"), budget)) project.add(name)
    }
    const user = await commandNamesIn(join(dataBase, ".zcode", "commands"), budget)
    return { project, user }
  }

  const probeCommands = async (realCwd: string, nativeId?: string): Promise<AgentCommand[]> => {
    const healthy = (s: ZCodeSession) =>
      !s.closing && !s.draining && !s.poisoned && !s.connection.failure && s.cwd === realCwd && evaluateSessionReuse(s) === "reuse"
    const live = nativeId
      ? [...sessions.values()].find((s) => healthy(s) && s.nativeId === nativeId)
      : [...sessions.values()].find(healthy)

    let conn = live?.connection
    let owned = false
    if (!conn) {
      if (disposing) throw new Error("ZCode adapter disposed")
      conn = new ZCodeConnection(command, realCwd, { requestTimeoutMs })
      discoveryConns.add(conn)
      owned = true
    }
    try {
      if (owned) {
        if (disposing) throw new Error("ZCode adapter disposed")
        await conn.handshake({ timeoutMs: listTimeoutMs })
      }
      const workspace = { workspacePath: realCwd, workspaceKey: realCwd }
      const skillParams: Json = live && (!nativeId || live.nativeId === nativeId) ? { workspace, sessionId: live.nativeId } : { workspace }
      let presentationUnsupported = false
      let skillsUnsupported = false
      const [presentation, skillCatalog, localNames] = await Promise.all([
        conn.request("workspace/readPresentation", { workspace }, { timeoutMs: listTimeoutMs }).catch((error: unknown) => {
          if (isUnsupportedZCodeMethod(error)) {
            presentationUnsupported = true
            return undefined
          }
          throw error
        }),
        conn.request("skills/referenceCatalog", skillParams, { timeoutMs: listTimeoutMs }).catch((error: unknown) => {
          if (isUnsupportedZCodeMethod(error)) {
            skillsUnsupported = true
            return undefined
          }
          throw error
        }),
        localZCodeCommandNames(realCwd),
      ])
      if (presentationUnsupported && skillsUnsupported) return []
      const merged = new Map<string, AgentCommand>()
      const put = (cmd: AgentCommand) => {
        const existing = merged.get(cmd.name)
        if (!existing || commandRank(cmd) < commandRank(existing)) merged.set(cmd.name, cmd)
      }
      if (skillCatalog) {
        if (!Array.isArray(skillCatalog.skills)) throw new Error(`ZCode skills/referenceCatalog returned invalid metadata for ${realCwd}`)
        for (const raw of skillCatalog.skills) {
          const skill = obj(raw)
          const rawName = str(skill.name)
          if (!rawName || skill.enabled === false) continue
          const scope = str(skill.scope)
          const plugin = scope === "plugin" ? str(skill.pluginName) : ""
          const name = plugin && !rawName.startsWith(`${plugin}:`) ? `${plugin}:${rawName}` : rawName
          const source = scope === "workspace" ? "project" : scope === "user" ? "user" : plugin ? `plugin:${plugin}` : "agent"
          const description = str(skill.description) || undefined
          put({ name, insert: `/skill ${rawName}`, kind: "skill", ...(description ? { description } : {}), source })
        }
      }
      if (presentation) {
        if (!Array.isArray(presentation.slashCommands)) {
          throw new Error(`ZCode workspace/readPresentation returned invalid metadata for ${realCwd}`)
        }
        for (const raw of presentation.slashCommands) {
          const item = obj(raw)
          const name = str(item.name)
          if (!name) continue
          const rawSource = str(item.source)
          const source =
            rawSource === "custom"
              ? localNames.project.has(name)
                ? "project"
                : localNames.user.has(name)
                  ? "user"
                  : "agent"
              : "agent"
          const description = str(item.description) || undefined
          put({ name, insert: `/${name}`, kind: "command", ...(description ? { description } : {}), source })
        }
      }
      return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name))
    } finally {
      if (owned) {
        discoveryConns.delete(conn)
        await conn.close()
      }
    }
  }

  const listCommands = async (cwd: string, nativeId?: string): Promise<AgentCommand[]> => {
    const realCwd = await realpath(cwd).catch(() => resolve(cwd))
    const stamp = await zcodeCatalogueStamp(realCwd)
    const now = Date.now()
    for (const [oldKey, oldEntry] of commandCache) {
      if (now - oldEntry.at >= COMMANDS_CACHE_MS) commandCache.delete(oldKey)
    }
    const key = `${stamp}\0${realCwd}\0${nativeId ?? ""}`
    const hit = commandCache.get(key)
    if (hit) {
      commandCache.delete(key)
      commandCache.set(key, hit)
      return hit.commands
    }
    const entry = {
      at: now,
      commands: probeCommands(realCwd, nativeId).catch((error: unknown) => {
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

  const catalog = (): Promise<AgentModel[]> => {
    if (catalogFlight && catalogFlight.generation === catalogGeneration) return catalogFlight.promise
    const generation = catalogGeneration
    const promise = (async () => {
      const tmp = await mkdtemp(join(tmpdir(), "rudder-zcode-probe-"))
      let connection: ZCodeConnection | undefined
      try {
        const cwd = await realpath(tmp)
        connection = new ZCodeConnection(command, cwd, { requestTimeoutMs })
        await connection.handshake()
        // A deferred draft exposes the CLI's filtered provider catalog without calling a model.
        const draft = await connection.request("session/create", {
          workspace: { workspacePath: cwd, workspaceKey: cwd }, mode: "build", persistence: "deferred",
        })
        if (obj(draft.protocol).name !== "ZCode Protocol" || obj(draft.protocol).version !== 1) {
          throw new Error("Unsupported ZCode model catalog protocol")
        }
        const models = obj(obj(draft.settings).model)
        const current = modelId(models.current)
        return arr(models.available).map(obj).flatMap((model) => {
          const id = modelId(model.ref)
          if (!id) return []
          const reasoning = obj(model.reasoning)
          const window = num(model.contextWindow)
          return [{
            id, label: str(model.label) || str(obj(model.ref).modelId), vendor: str(model.providerLabel) || undefined,
            efforts: arr(reasoning.levels).map(obj).map((entry) => str(entry.value)).filter(Boolean),
            defaultEffort: str(reasoning.defaultLevel) || undefined, isDefault: id === current,
            contextWindows: window ? [window] : undefined,
          }]
        })
      } finally {
        await connection?.close()
        await rm(tmp, { recursive: true, force: true })
      }
    })()
    const entry = { generation, promise }
    catalogFlight = entry
    void promise.finally(() => {
      if (catalogFlight === entry) catalogFlight = undefined
    }).catch(() => undefined)
    return promise
  }

  return {
    spec,
    tracksGenerationSubmission: true,
    runtimePolicy: options.runtimePolicy,
    async detect() {
      if (!resolvedBinaryCached(command[0])) return { available: false, reason: `Command not installed: ${command[0]}` }
      try {
        if (!(await catalog()).length) return { available: false, reason: "ZCode is not signed in. Run zcode login or configure a model provider." }
        return { available: true }
      } catch (error) {
        return { available: false, reason: errorMessage(error) }
      }
    },
    listModels: catalog,
    listCommands,
    forgetDetect() {
      catalogGeneration += 1
      catalogFlight = undefined
      commandCache.clear()
    },
    // isDefault / defaultEffort come from zcode's own `current` model and its reasoning.defaultLevel.
    catalogDefaultSource: "agent",
    externalReadInWorkspace: true,
    async listExternal({ since, limit, cwd, signal, background }) {
      if (!resolvedBinaryCached(command[0])) throw new HandoffUnsupported("not_installed", `${command[0]} is not installed`)
      if (background) return []
      const conn = new ZCodeConnection(command, homedir(), { requestTimeoutMs })
      conn.onTimeout = (err) => {
        recordLifecycle(
          { pid: conn.child.pid, startedAt: Date.now(), fingerprint: currentFingerprint(), runningVersion: options.diskVersion?.(), controlTimeouts: 1, turn: undefined },
          "control_timeout",
          "poisoned",
          `${err.method}: ${errorMessage(err)}`,
        )
      }
      try {
        await conn.handshake({ timeoutMs: listTimeoutMs, signal })
        const result = await conn.request("session/list", { limit: cwd ? 200 : limit }, { timeoutMs: listTimeoutMs, signal })
        const requested = cwd ? await realpath(cwd) : undefined
        const entries = []
        for (const row of arr(result.sessions).map(obj)) {
          const nativeId = str(row.sessionId)
          const directory = str(obj(row.workspace).workspacePath)
          const updatedAt = num(row.updatedAt) ?? 0
          if (!nativeId.startsWith("sess_") || !isAbsolute(directory) || updatedAt < since || row.sessionKind !== "interactive") continue
          const resolved = await realpath(directory).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
            throw error
          })
          if (!resolved || (requested && resolved !== requested)) continue
          entries.push({ nativeId, cwd: cwd ?? directory, title: str(row.title), updatedAt,
            ...(row.titleSource === "first_input" ? { hasHistory: true } : {}) })
        }
        return entries.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
      } finally {
        await conn.close()
      }
    },
    async readExternal(nativeId, cwd) {
      if (allSessions().some((session) => session.nativeId === nativeId)) {
        throw Object.assign(new Error("ZCode session is open in Rudder"), { code: "in_use" })
      }
      const workspace = await realpath(cwd)
      const conn = new ZCodeConnection(command, workspace, { requestTimeoutMs })
      try {
        await conn.handshake()
        const pages: HistoryEntry[][] = []
        let beforeRowId: number | undefined
        let epoch: string | undefined
        let revision: number | undefined
        for (let index = 0; index < 200; index += 1) {
          const page = await conn.request("v4/conversation/rowsRange", {
            workspace: { workspacePath: workspace, workspaceKey: workspace }, sessionId: nativeId, limit: 100,
            ...(beforeRowId === undefined ? {} : { beforeRowId }),
          })
          const pageEpoch = str(page.atLogEpoch)
          const pageRevision = num(page.atRevision)
          if (!pageEpoch || pageRevision === undefined || !Array.isArray(page.rows) || typeof page.hasMore !== "boolean") {
            throw new Error("ZCode returned an unsupported history page")
          }
          if (epoch !== undefined && (epoch !== pageEpoch || revision !== pageRevision)) {
            throw new Error("ZCode history changed while reading it. Close it on the computer and try again.")
          }
          epoch = pageEpoch
          revision = pageRevision
          const rows = page.rows.map(obj)
          pages.push(rows.flatMap((row) => historyRow(nativeId, row) ?? []))
          if (!page.hasMore) return { entries: pages.reverse().flat() }
          const first = num(rows[0]?.rowId)
          if (first === undefined || (beforeRowId !== undefined && first >= beforeRowId)) {
            throw new Error("ZCode did not advance the history cursor")
          }
          beforeRowId = first
        }
        throw new Error("ZCode history has more than 20,000 rows and cannot be imported")
      } finally {
        await conn.close()
      }
    },
    async reply(userText, ctx) {
      ctx.signal.throwIfAborted()
      for (let previous = active.get(ctx.sessionId); previous; previous = active.get(ctx.sessionId)) {
        if (!previous.signal.aborted) throw new Error("ZCode conversation already has an active turn")
        // The service releases its turn slot immediately on cancellation. ZCode's
        // dedicated process must finish closing before another can load its session.
        await unlessAborted(previous.done, ctx.signal)
        ctx.signal.throwIfAborted()
      }
      const { promise: done, resolve: finish } = Promise.withResolvers<object>()
      active.set(ctx.sessionId, { signal: ctx.signal, done })
      let session: ZCodeSession | undefined
      try {
        const cwd = await realpath(ctx.cwd)
        if ([...drainingSessions].some((s) => s.sessionId === ctx.sessionId || (ctx.nativeId && s.nativeId === ctx.nativeId))) {
          await waitForProcessRelease(() => ![...drainingSessions].some((s) =>
            s.sessionId === ctx.sessionId || (ctx.nativeId && s.nativeId === ctx.nativeId)), ctx.signal)
        }
        session = sessions.get(ctx.sessionId)
        let priorNativeId: string | undefined
        if (session) {
          const decision = evaluateSessionReuse(session)
          if (decision !== "reuse") {
            priorNativeId = session.nativeId
            await retireSession(session, decision.reason, decision.detail)
            session = undefined
          }
        }
        if (session && (session.cwd !== cwd || (ctx.nativeId && session.nativeId !== ctx.nativeId) || session.connection.failure)) {
          await release(ctx.sessionId, session)
          session = undefined
        }
        if (!session) {
          const native = ctx.nativeId ?? priorNativeId ?? `sess_${crypto.randomUUID().replaceAll("-", "")}`
          ctx.signal.throwIfAborted()
          const conn = new ZCodeConnection(command, cwd, { requestTimeoutMs })
          const opened = new ZCodeSession(ctx.sessionId, conn, cwd, native)
          opened.fingerprint = currentFingerprint()
          opened.runningVersion = options.diskVersion?.()
          conn.onTimeout = (err) => poisonSession(opened, err)
          const prevOnFailure = conn.onFailure
          conn.onFailure = (error) => {
            if (!disposing && !opened.closing) {
              recordLifecycle({ ...opened, pid: conn.child.pid, turn: opened.turn }, "process_exited", "closed", errorMessage(error))
            }
            prevOnFailure?.(error)
            if (!disposing && !opened.turn && sessions.get(ctx.sessionId) === opened) {
              void release(ctx.sessionId, opened)
            }
          }
          sessions.set(ctx.sessionId, opened)
          session = opened
          const abortOpen = () => { void opened.connection.close() }
          ctx.signal.addEventListener("abort", abortOpen, { once: true })
          try {
            await opened.open(!ctx.nativeId && !priorNativeId)
          } finally {
            ctx.signal.removeEventListener("abort", abortOpen)
          }
        }
        clearTimeout(session.timer)
        session.lastActivityAt = Date.now()
        ctx.signal.throwIfAborted()
        await session.reply(userText, ctx)
        session.lastActivityAt = Date.now()
        if (session.draining) {
          await release(ctx.sessionId, session, session.draining, "drained zcode process became idle")
        } else if (ctx.signal.aborted) {
          await release(ctx.sessionId, session)
        } else if (idleMs > 0) {
          session.timer = setTimeout(() => {
            void release(ctx.sessionId, session, "idle_retired", `zcode process idle for ${idleMs} ms`)
          }, idleMs).unref()
        }
      } catch (error) {
        await release(ctx.sessionId, session, session?.draining, session?.draining ? "drained zcode process failed" : undefined)
        if (!ctx.signal.aborted) throw error
      } finally {
        active.delete(ctx.sessionId)
        finish({})
      }
    },
    release(sessionId) {
      for (const session of sessionsFor(sessionId)) void release(sessionId, session)
    },
    forget(sessionId) {
      for (const session of sessionsFor(sessionId)) void release(sessionId, session)
    },
    processes() {
      return [...sessions.values(), ...drainingSessions]
        .filter((session) => !session.connection.failure)
        .map((session) => ({
          agent: spec.id,
          pid: session.connection.child.pid,
          sessionIds: [session.sessionId],
          shared: false,
        }))
    },
    processStats(): ManagedProcessStats[] {
      return [...sessions.values(), ...drainingSessions]
        .filter((session) => !session.connection.failure)
        .map((session) => ({
          agent: spec.id,
          pid: session.connection.child.pid,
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
      const target = [...sessions.values(), ...drainingSessions].find((session) => session.connection.child.pid === pid)
      if (!target) return "missing"
      return retireSession(target, reason, info?.detail, { force: info?.force, rssBytes: info?.rssBytes })
    },
    async dispose() {
      disposing = true
      commandCache.clear()
      const probes = [...discoveryConns]
      discoveryConns.clear()
      const all = [...sessions.values(), ...drainingSessions]
      sessions.clear()
      drainingSessions.clear()
      await Promise.all([...probes.map((conn) => conn.close()), ...all.map((session) => release(session.sessionId, session))])
    },
  }
}
