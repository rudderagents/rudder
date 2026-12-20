// A scripted `pi --mode rpc` for pi-rpc.test.ts. Usage: bun fake-pi.ts <log> [startup-ui] --mode rpc [--extension <file>]
// Every stdin line is appended to <log>. A prompt `replay:<scenario>#<n>` plays the n-th turn of
// recorded/<scenario>.jsonl as recorded: what pi wrote is written back (answers to the recorder's own requests are
// skipped), and a recorded input inside the turn (extension_ui_response, a steer prompt, clear_queue, abort) waits for
// the adapter to send one, whose id then replaces the recorded one. `script:<name>` prompts play the hand-written
// turns below. Other requests (get_state, set_model, …) are answered from this fake's own state.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type Frame, type RecordedLine, recordedSpawn } from "../recorded"

const args = process.argv.slice(2)
const log = args[0]!
const flags = new Set(args.slice(1))
appendFileSync(log, `argv ${JSON.stringify(args.slice(1))}\n`)
// Like pi: a missing --extension file is a startup error.
const extension = args.indexOf("--extension")
if (extension >= 0 && !existsSync(args[extension + 1]!)) {
  console.error(`Extension not found: ${args[extension + 1]}`)
  process.exit(1)
}
const recorded = (scenario: string) => join(import.meta.dir, "recorded", `${scenario}.jsonl`)

const modelsData = recordedSpawn(recorded("models")).find((line) => "frame" in line && line.frame.command === "get_available_models")
const models: Frame[] = (modelsData && "frame" in modelsData ? modelsData.frame.data.models : []) as Frame[]
let model = models[0]!
let thinkingLevel = "high"
let streaming = false
let compacting = false
let raceCompaction = false

const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(process.cwd(), ".pi-agent")
const sessionId = crypto.randomUUID()
const folder = join(agentDir, "sessions", "--fake--")
mkdirSync(folder, { recursive: true })
let sessionFile = join(folder, `${new Date().toISOString().replaceAll(":", "-")}_${sessionId}.jsonl`)
writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`)

const write = (frame: Frame, crlf = false) => process.stdout.write(`${JSON.stringify(frame)}${crlf ? "\r\n" : "\n"}`)
const respond = (frame: Frame, data?: unknown, error?: string) =>
  write({ ...(frame.id ? { id: frame.id } : {}), type: "response", command: frame.type, success: !error, ...(data !== undefined ? { data } : {}), ...(error ? { error } : {}) })

// While a turn plays, inputs it may wait for are queued here instead of answered generically.
let playing = false
const inbox: Frame[] = []
let waiter: { type: string; resolve: (frame: Frame) => void } | undefined
const WAITS = new Set(["extension_ui_response", "prompt", "clear_queue", "abort"])

function waitFor(type: string): Promise<Frame> {
  const index = inbox.findIndex((frame) => frame.type === type)
  if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]!)
  return new Promise((resolve) => {
    waiter = { type, resolve }
  })
}

function track(frame: Frame) {
  if (frame.type === "agent_start") streaming = true
  if (frame.type === "agent_settled") streaming = false
}

/** The lines of the n-th user turn of a recording, up to the recorder's next own request. */
function turnLines(scenario: string, n: number): RecordedLine[] {
  const lines = recordedSpawn(recorded(scenario))
  let seen = 0
  let start = -1
  for (const [index, line] of lines.entries()) {
    if (line.dir === "in" && "frame" in line && line.frame.type === "prompt" && !line.frame.streamingBehavior && ++seen === n) {
      start = index + 1
      break
    }
  }
  if (start < 0) throw new Error(`no turn ${n} in ${scenario}`)
  const out: RecordedLine[] = []
  for (const line of lines.slice(start)) {
    if (line.dir === "in" && "frame" in line && !(WAITS.has(line.frame.type) && (line.frame.type !== "prompt" || line.frame.streamingBehavior))) break
    out.push(line)
  }
  return out
}

async function replay(scenario: string, n: number) {
  const ids = new Map<string, string>()
  for (const line of turnLines(scenario, n)) {
    if (!("frame" in line)) continue
    const frame = line.frame
    if (line.dir === "in") {
      const got = await waitFor(frame.type)
      if (typeof frame.id === "string" && typeof got.id === "string") ids.set(frame.id, got.id)
      continue
    }
    if (frame.type === "response" && typeof frame.id === "string") {
      const id = ids.get(frame.id)
      if (id) write({ ...frame, id })
      continue
    }
    track(frame)
    write(frame)
  }
}

const usage = (total: number) => ({ input: total ? total - 5 : 0, output: total ? 5 : 0, cacheRead: 0, cacheWrite: 0, totalTokens: total,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: total ? 0.001 : 0 } })

function begin() {
  write({ type: "response", command: "prompt", success: true, data: { disposition: "started" } })
  for (const frame of [{ type: "agent_start" }, { type: "turn_start" }]) {
    track(frame)
    write(frame)
  }
}

function say(text: string, crlf = false) {
  write({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } }, crlf)
  write({ type: "message_update", usage: usage(0), assistantMessageEvent: { type: "text_start", contentIndex: 0 } }, crlf)
  write({ type: "message_update", usage: usage(0), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } }, crlf)
  write({ type: "message_update", usage: usage(100), assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text } }, crlf)
  write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: usage(100) } }, crlf)
}

function end(aborted = false, crlf = false) {
  for (const frame of [{ type: "turn_end" }, { type: "agent_end", willRetry: false }, { type: "agent_settled", aborted }]) {
    track(frame)
    write(frame, crlf)
  }
}

async function script(name: string) {
  if (name === "settled-without-ack") {
    write({ type: "agent_start" })
    say("settled without an ACK")
    return end()
  }
  if (name === "select" || name === "select-timeout") {
    begin()
    write({ type: "extension_ui_request", id: "note-1", method: "notify", message: "Heads up from an extension" })
    const id = name === "select" ? "sel-1" : "sel-2"
    write({ type: "extension_ui_request", id, method: "select", title: "Pick a color", options: ["red", "blue"],
      ...(name === "select-timeout" ? { timeout: 150 } : {}) })
    const answer = await waitFor("extension_ui_response")
    say(`picked ${answer.cancelled ? "nothing" : answer.value}`)
    return end()
  }
  if (name === "parallel") {
    // Three gated calls start together; the first never asks, the other two ask in reverse order with the call id
    // in the title, as Rudder's extension words it.
    begin()
    const long = `echo ${"x".repeat(600)}`
    const calls = [
      { toolCallId: "w0", toolName: "write", args: { path: "never.txt", content: "a" } },
      { toolCallId: "b1", toolName: "bash", args: { command: long } },
      { toolCallId: "e2", toolName: "edit", args: { path: "f.txt", edits: [{ oldText: "a", newText: "b" }] } },
    ]
    for (const call of calls) write({ type: "tool_execution_start", ...call })
    for (const [id, call, message] of [["c-e2", calls[2]!, "edit f.txt"], ["c-b1", calls[1]!, `${long.slice(0, 500)}\u2026`]] as const) {
      write({ type: "extension_ui_request", id, method: "confirm", title: `Allow ${call.toolName}? [rudder-call:${call.toolCallId}]`, message })
      const answer = await waitFor("extension_ui_response")
      write({ type: "tool_execution_end", toolCallId: call.toolCallId, toolName: call.toolName,
        result: { content: [{ type: "text", text: answer.confirmed ? "ok" : "declined" }], details: {} }, isError: !answer.confirmed })
    }
    write({ type: "tool_execution_end", toolCallId: "w0", toolName: "write", result: { content: [{ type: "text", text: "ok" }] }, isError: false })
    say("done")
    return end()
  }
  if (name === "crlf") {
    write({ type: "response", command: "prompt", success: true, data: { disposition: "started" } }, true)
    track({ type: "agent_start" })
    write({ type: "agent_start" }, true)
    say("a b c", true)
    return end(false, true)
  }
  if (name === "hang") {
    begin()
    write({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } })
    write({ type: "message_update", usage: usage(0), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "working" } })
    respond(await waitFor("clear_queue"), { steering: [], followUp: [] })
    const abort = await waitFor("abort")
    await Bun.sleep(300)
    write({ type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "This operation was aborted" } })
    end(true)
    return respond(abort)
  }
  if (name === "error") {
    begin()
    write({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } })
    write({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "provider said 500" } })
    return end()
  }
  if (name === "compact-race") {
    // The next prompt races an automatic compaction this turn's end starts.
    raceCompaction = true
    begin()
    say("first")
    return end()
  }
  begin()
  say(name.startsWith("say ") ? name.slice(4) : name)
  end()
}

async function prompt(frame: Frame) {
  const message = String(frame.message ?? "")
  appendFileSync(sessionFile, `${JSON.stringify({ type: "message", id: crypto.randomUUID().slice(0, 8), parentId: null, timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text: message }] } })}\n`)
  if (raceCompaction) {
    raceCompaction = false
    compacting = true
    write({ type: "compaction_start", reason: "threshold" })
    respond(frame, undefined, "Cannot submit a prompt while compaction is in progress")
    setTimeout(() => {
      compacting = false
      write({ type: "compaction_end", reason: "threshold", result: { summary: "short", tokensBefore: 5000, estimatedTokensAfter: 800 }, aborted: false, willRetry: false })
    }, 150)
    return
  }
  if (compacting) return respond(frame, undefined, "Cannot submit a prompt while compaction is in progress")
  playing = true
  try {
    const replayed = /^replay:([\w-]+)#(\d+)$/.exec(message)
    if (replayed) await replay(replayed[1]!, Number(replayed[2]))
    else await script(message.startsWith("script:") ? message.slice(7) : `say ${message}`)
  } finally {
    playing = false
    inbox.length = 0
  }
}

function handle(frame: Frame) {
  if (waiter && frame.type === waiter.type) {
    const { resolve } = waiter
    waiter = undefined
    return resolve(frame)
  }
  if (playing && WAITS.has(frame.type)) return void inbox.push(frame)
  switch (frame.type) {
    case "prompt":
      return void prompt(frame)
    case "get_state":
      return respond(frame, { model, thinkingLevel, isStreaming: streaming, isCompacting: compacting, steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time", sessionFile, sessionId, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0 })
    case "get_session_stats":
      return respond(frame, { sessionFile, sessionId, contextUsage: { tokens: 1568, contextWindow: 1_000_000, percent: 0.16 } })
    case "get_available_models":
      return respond(frame, { models })
    case "set_model": {
      const found = models.find((m) => m.provider === frame.provider && m.id === frame.modelId)
      if (!found) return respond(frame, undefined, `Model not found: ${frame.provider}/${frame.modelId}`)
      model = found
      return respond(frame, found)
    }
    case "set_thinking_level":
      thinkingLevel = frame.level === "xhigh" ? "max" : String(frame.level)
      write({ type: "thinking_level_changed", level: thinkingLevel })
      return respond(frame)
    case "switch_session":
      sessionFile = String(frame.sessionPath)
      return respond(frame, { cancelled: false })
    case "clear_queue":
      return respond(frame, { steering: [], followUp: [] })
    case "abort":
      return respond(frame)
    default:
      if (frame.id) respond(frame, undefined, `Unknown command: ${frame.type}`)
  }
}

if (flags.has("startup-ui")) write({ type: "extension_ui_request", id: "startup-1", method: "confirm", title: "Allow startup?", message: "an extension asks" })

const decoder = new TextDecoder()
let buffer = ""
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    appendFileSync(log, `${line}\n`)
    handle(JSON.parse(line) as Frame)
  }
}
