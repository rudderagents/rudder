// Antigravity 1.5.24 with one subagent, as seen on 2026-12-05: session/prompt stays open while it runs, a second
// session/prompt ends the first with a bare end_turn and gets the report, session/cancel kills it. The subagent runs
// until $HOME/report exists. The prompt picks the case: SLOW writes a long tool call after its words, AGAIN wakes the
// subagent by send_message. HANG answers and never ends its session/prompt (1.5.28, 2026-12-10), with its
// conversation log ending on a finished planner response; HANG_BUSY's log ends on a tool still running; STUCK hangs
// the same way after the subagent's report wakes it. ASYNC_MAIL (1.5.30, 2026-12-13): a command goes async, ends while
// the model still speaks, and its report waits unread in the mailbox; the model reads it later in the same open prompt.
// WAKE_RUN: after an answered prompt agy wakes on its own and works on, with pauses longer than the quiet window, while
// an earlier stop's notice lies unread. WAKE_STALL wakes the same way and then stops moving without a loop record.
// Each spawn and each wake leaves the parent's letter in the subagent's own mailbox, as agy 1.5.32 does (657 of 657
// subagents on 2026-12-16). WAKE_QUIETLY wakes it with no word of it on ACP; REVIVE wakes it, answers, stops its loop
// and leaves session/prompt open. The report "idle" / "error" in $HOME/report is sent by the system instead.
// AGY_NO_LOOPS=1 keeps a log without executor_metadata, as agy before 1.5.30.
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const home = process.env.HOME!
const sessionId = "11111111-1111-4111-8111-111111111111"
const subagent = "22222222-2222-4222-8222-222222222222"
const brain = join(home, ".gemini/antigravity-cli/brain", sessionId, ".system_generated")
type Frame = { id?: number; method?: string; params?: { sessionId?: string; prompt?: { text: string }[] } }
const multiSession = process.env.AGY_MULTI_SESSION === "1"
const openBySession = new Map<string, number>()
const send = (frame: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`)
const update = (fields: object) => send({ method: "session/update", params: { sessionId, update: fields } })
const say = (text: string) => {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
  update({ sessionUpdate: "usage_update", used: 10, size: 100 })
}
const state = (value: string) => writeFileSync(join(brain, "subagents", `${subagent}.json`), JSON.stringify({
  conversationId: subagent, subagentDescriptor: { typeName: "self", role: "Sleep Runner" }, state: value, spawnStepIndex: 4,
}))
// The conversation log (WAL, closed between writes): CORTEX_STEP_TYPE_PLANNER_RESPONSE = 15, a tool step = 132; status 2 running, 3 done.
const conversations = join(home, ".gemini/antigravity-cli/conversations")
// executor_metadata gets a row as each agent loop stops: protobuf field 1 its stop reason, field 3 its last step.
const withLog = (write: (db: Database) => void) => {
  mkdirSync(conversations, { recursive: true })
  const db = new Database(join(conversations, `${sessionId}.db`))
  // As agy 1.5.28 keeps it: WAL, closed between writes, so no -wal / -shm beside it.
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB)")
  if (!process.env.AGY_NO_LOOPS) db.run("CREATE TABLE IF NOT EXISTS executor_metadata (idx INTEGER PRIMARY KEY, data BLOB)")
  write(db)
  db.run("PRAGMA wal_checkpoint(TRUNCATE)")
  db.close()
  for (const suffix of ["-wal", "-shm"]) rmSync(join(conversations, `${sessionId}.db${suffix}`), { force: true })
}
const varint = (value: number) => {
  const bytes: number[] = []
  for (; value > 0x7f; value >>>= 7) bytes.push((value & 0x7f) | 0x80)
  return [...bytes, value]
}
const logSteps = (...steps: [type: number, status: number][]) => withLog((db) => {
  for (const [type, status] of steps) db.run("INSERT INTO steps (step_type, status) VALUES (?, ?)", [type, status])
})
const endLoop = () => process.env.AGY_NO_LOOPS || withLog((db) => {
  const last = (db.query("SELECT max(idx) AS idx FROM steps").get() as { idx: number }).idx
  db.run("INSERT INTO executor_metadata (data) VALUES (?)", [new Uint8Array([0x08, 4, 0x18, ...varint(last)])])
})
// The mailbox: a report is a file, read.json lists the ones the model has taken in; tasks/ holds each async command's log.
const mailbox = join(brain, "messages")
const mail = (id: string, task: number) => {
  mkdirSync(mailbox, { recursive: true })
  writeFileSync(join(mailbox, `${id}.json`), JSON.stringify({
    id, recipient: sessionId, sender: `${sessionId}/task-${task}`, priority: "MESSAGE_PRIORITY_HIGH", timestamp: new Date().toISOString(),
    content: `Task id "${sessionId}/task-${task}" finished with result:\nok`,
  }))
}
const stopNotice = (id: string) => {
  mkdirSync(mailbox, { recursive: true })
  writeFileSync(join(mailbox, `${id}.json`), JSON.stringify({
    id, recipient: sessionId, sender: "system", priority: "MESSAGE_PRIORITY_LOW", timestamp: new Date().toISOString(),
    content: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation.",
  }))
}
// The parent's letter to the subagent: what starts it, and what wakes it later.
const letter = () => {
  const box = join(home, ".gemini/antigravity-cli/brain", subagent, ".system_generated", "messages")
  mkdirSync(box, { recursive: true })
  const id = crypto.randomUUID()
  writeFileSync(join(box, `${id}.json`), JSON.stringify({ id, recipient: subagent, sender: sessionId, priority: "MESSAGE_PRIORITY_HIGH", timestamp: new Date().toISOString(), content: "go on" }))
}
const report = () => {
  reports += 1
  const how = readFileSync(join(home, "report"), "utf8")
  const id = `report-${process.pid}-${reports}`
  const [sender, content] = how === "idle" ? ["system", `Subagent ${subagent} has gone idle. This was the subagent's most recent response: BETA`]
    : how === "error" ? ["system", `The subagent Sleep Runner (self) with id "${subagent}" encountered an error and has either stopped or failed to start execution`]
    : [subagent, "BETA"]
  writeFileSync(join(brain, "messages", `${id}.json`), JSON.stringify({ id, recipient: sessionId, sender, priority: "MESSAGE_PRIORITY_HIGH", timestamp: new Date().toISOString(), content }))
  return id
}
const taken = new Set<string>()
const readMail = (...ids: string[]) => {
  for (const id of ids) taken.add(id)
  writeFileSync(join(mailbox, "read.json"), JSON.stringify(Object.fromEntries([...taken].map((id) => [id, true]))))
}
const startTask = (task: number) => {
  mkdirSync(join(brain, "tasks"), { recursive: true })
  writeFileSync(join(brain, "tasks", `task-${task}.log`), "running\n")
}
const later = (ms: number, then: () => void) => setTimeout(then, ms)
let open: number | undefined
let running = false
let reports = 0
let hang = false
let mode: "subagent" | "watchdog" | "bg_cmd" | "standalone_schedule" = "subagent"

setInterval(() => {
  if (!running || !existsSync(join(home, "report"))) return
  running = false
  const reported = mode === "bg_cmd" || mode === "standalone_schedule" ? "" : report()
  rmSync(join(home, "report"))
  if (mode === "bg_cmd") {
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_cmd",
      name: "run_command",
      status: "completed",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: "previous exit code 91\nCommand exited with code 0." } }],
    })
    setTimeout(() => {
      say("\n\nDONE")
      send({ id: open, result: { stopReason: "end_turn" } })
      open = undefined
    }, 100)
    return
  }
  if (mode === "standalone_schedule") {
    update({ sessionUpdate: "tool_call_update", toolCallId: "call_sched", name: "schedule", status: "completed", kind: "other", title: "Run schedule" })
    setTimeout(() => {
      say("\n\nFIRED")
      send({ id: open, result: { stopReason: "end_turn" } })
      open = undefined
    }, 100)
    return
  }
  if (hang) {
    setTimeout(() => {
      say("\n\nBETA")
      setTimeout(() => {
        readMail(reported)
        logSteps([132, 3], [15, 3])
        endLoop()
      }, 40)
    }, 100)
    return
  }
  if (mode === "watchdog") {
    update({ sessionUpdate: "tool_call_update", toolCallId: "call_sched", name: "schedule", status: "completed", kind: "other", title: "Run schedule" })
  }
  setTimeout(() => {
    readMail(reported)
    say("\n\nBETA")
    send({ id: open, result: { stopReason: "end_turn" } })
    open = undefined
  }, 1_500)
}, 50)

function handle({ id, method, params }: Frame) {
  // The turns before this process left their own finished answer in the log.
  if (method === "initialize") {
    logSteps([15, 3])
    endLoop()
  }
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } }, agentInfo: { name: "Antigravity ACP Server", version: "1.5.24" } } })
  else if (method === "session/prompt") {
    const targetSession = multiSession && params?.sessionId ? params.sessionId : sessionId
    if (multiSession) {
      const prev = openBySession.get(targetSession)
      if (prev !== undefined) send({ id: prev, result: { stopReason: "end_turn" } })
      if (id !== undefined) openBySession.set(targetSession, id)
    } else {
      if (open !== undefined) send({ id: open, result: { stopReason: "end_turn" } })
      open = id
    }
    const promptText = (params?.prompt ?? []).map((block) => block.text).join("\n")
    hang = false
    if (promptText.includes("SILENT_DONE")) {
      logSteps([132, 3], [15, 3])
      endLoop()
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ALL DONE" } })
      return
    }
    if (promptText.includes("SILENT_HUNG")) {
      if (multiSession) {
        send({ method: "session/update", params: { sessionId: targetSession, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CUT OFF MID" } } } })
        return
      }
      logSteps([15, 8])
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CUT OFF MID" } })
      return
    }
    if (promptText.includes("HANG")) {
      if (promptText.includes("HANG_BUSY")) {
        logSteps([132, 3], [132, 2])
      } else {
        logSteps([132, 3], [15, 3])
        endLoop()
      }
      say("ANSWERED")
      return
    }
    if (promptText.includes("ASYNC_MAIL")) {
      const cmd = { toolCallId: "call_async", name: "run_command", kind: "execute", title: "capture", rawInput: { CommandLine: "capture", WaitMsBeforeAsync: 100 } }
      update({ sessionUpdate: "tool_call", status: "in_progress", ...cmd })
      logSteps([132, 3])
      startTask(9)
      update({ sessionUpdate: "tool_call_update", status: "completed", ...cmd, content: [{ type: "content", content: { type: "text", text: "Command exited with code 0." } }] })
      mail("mail-9", 9)
      say("COLLECTING")
      logSteps([15, 3])
      later(1_500, () => {
        readMail("mail-9")
        logSteps([101, 3], [15, 3])
        say("\n\nDONE")
        endLoop()
        send({ id: open, result: { stopReason: "end_turn" } })
        open = undefined
      })
      return
    }
    if (promptText.includes("WAKE_RUN") || promptText.includes("WAKE_STALL")) {
      const stall = promptText.includes("WAKE_STALL")
      stopNotice("notice-1")
      say("QUEUED")
      logSteps([15, 3])
      endLoop()
      send({ id: open, result: { stopReason: "end_turn" } })
      open = undefined
      const step = (n: number) => {
        const call = { toolCallId: `call_wake_${n}`, name: "read_file", kind: "read", title: `Read ${n}` }
        update({ sessionUpdate: "tool_call", status: "in_progress", ...call })
        update({ sessionUpdate: "tool_call_update", status: "completed", ...call })
      }
      later(200, () => {
        mail("mail-w", 7)
        readMail("mail-w")
        logSteps([101, 3], [132, 3])
        step(1)
        update({ sessionUpdate: "usage_update", used: 10, size: 100 })
      })
      if (stall) return
      later(900, () => {
        logSteps([132, 3])
        step(2)
        update({ sessionUpdate: "usage_update", used: 10, size: 100 })
      })
      if (promptText.includes("WAKE_RUN_SUBAGENT")) {
        later(1_200, () => {
          mode = "subagent"
          hang = true
          running = true
          letter()
          say("DELEGATED")
          later(40, () => {
            logSteps([132, 3], [15, 3])
            endLoop()
          })
        })
        return
      }
      later(1_600, () => {
        say("WRAPPED")
        later(40, () => {
          logSteps([15, 3])
          endLoop()
        })
      })
      return
    }
    hang = promptText.includes("STUCK")
    if (promptText.includes("PING")) return say("PING")
    if (promptText.includes("REVIVE") || promptText.includes("WAKE_QUIETLY")) {
      mode = "subagent"
      hang = true
      running = true
      letter()
      if (promptText.includes("REVIVE")) update({ sessionUpdate: "tool_call", toolCallId: "call_2", name: "send_message", status: "completed", kind: "other", title: "Run send_message", rawInput: { Recipient: subagent, Message: "go on" } })
      logSteps([132, 3], [15, 3])
      endLoop()
      return say("WOKEN")
    }
    if (promptText.includes("AGAIN")) {
      mode = "subagent"
      running = true
      letter()
      update({ sessionUpdate: "tool_call", toolCallId: "call_2", name: "send_message", status: "completed", kind: "other", title: "Run send_message", rawInput: { Recipient: subagent, Message: "go on" } })
      return say("WOKEN")
    }
    if (promptText.includes("FG_CMD")) {
      const cmd = { toolCallId: "call_fg", name: "run_command", kind: "execute", title: "echo hi", rawInput: { CommandLine: "echo hi", WaitMsBeforeAsync: 5000 } }
      update({ sessionUpdate: "tool_call", status: "in_progress", ...cmd })
      update({ sessionUpdate: "tool_call_update", status: "completed", ...cmd, content: [{ type: "content", content: { type: "text", text: "Command exited with code 0." } }] })
      say("OK")
      send({ id: open, result: { stopReason: "end_turn" } })
      open = undefined
      return
    }
    if (promptText.includes("BG_CMD")) {
      mode = "bg_cmd"
      update({ sessionUpdate: "tool_call", toolCallId: "call_cmd", name: "run_command", kind: "execute", status: "in_progress", title: "swift test --filter Foo", rawInput: { CommandLine: "swift test --filter Foo", WaitMsBeforeAsync: 500 } })
      running = true
      setTimeout(() => say("RUNNING TESTS"), 50)
      return
    }
    if (promptText.includes("STANDALONE_SCHEDULE")) {
      mode = "standalone_schedule"
      update({ sessionUpdate: "tool_call", toolCallId: "call_sched", name: "schedule", kind: "other", status: "in_progress", title: "Run schedule", rawInput: { DurationSeconds: 300, Prompt: "Check build" } })
      running = true
      return say("SCHEDULED")
    }
    mode = promptText.includes("SCHEDULE_WATCHDOG") ? "watchdog" : "subagent"
    const call = { toolCallId: "call_1", name: "invoke_subagent", kind: "other", title: "Run invoke_subagent", rawInput: { Prompt: "sleep", Role: "Sleep Runner", TypeName: "self" } }
    update({ sessionUpdate: "tool_call", status: "in_progress", ...call })
    for (const name of ["subagents", "messages"]) mkdirSync(join(brain, name), { recursive: true })
    state("SUBAGENT_STATE_ALIVE")
    letter()
    running = true
    update({ sessionUpdate: "tool_call_update", status: "completed", ...call })
    if (mode === "watchdog") {
      update({ sessionUpdate: "tool_call", toolCallId: "call_sched", name: "schedule", kind: "other", status: "in_progress", title: "Run schedule", rawInput: { DurationSeconds: 360, Prompt: "Safety wakeup", TimerCondition: subagent } })
      return say("STARTED")
    }
    if (promptText.includes("SILENT")) {
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Waiting silently." } })
      update({ sessionUpdate: "usage_update", used: 10, size: 100 })
      return
    }
    if (!promptText.includes("SLOW")) return say("STARTED")
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Now I edit." } })
    setTimeout(() => {
      update({ sessionUpdate: "usage_update", used: 10, size: 100 })
      update({ sessionUpdate: "tool_call", toolCallId: "call_3", name: "edit", status: "completed", kind: "edit", title: "Edit" })
      say("EDITED")
    }, 4_000)
  } else if (method === "session/cancel") {
    if (multiSession && params?.sessionId) {
      const target = openBySession.get(params.sessionId)
      if (target !== undefined) {
        openBySession.delete(params.sessionId)
        send({ id: target, result: { stopReason: "cancelled" } })
      }
      return
    }
    writeFileSync(join(home, "cancelled"), "")
    running = false
    if (existsSync(join(brain, "subagents"))) state("SUBAGENT_STATE_KILLED")
    send({ id: open, result: { stopReason: "cancelled" } })
    open = undefined
  } else if (id !== undefined) {
    const returnedSessionId = multiSession && method === "session/new" ? crypto.randomUUID() : sessionId
    send({ id, result: method?.startsWith("session/") ? { sessionId: returnedSessionId } : {} })
  }
}

let buffer = ""
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk)
  const lines = buffer.split("\n")
  buffer = lines.pop()!
  for (const line of lines) if (line.trim()) handle(JSON.parse(line))
}
