import { Database } from "bun:sqlite"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createAcpAdapter } from "./acp"
import { _setSilentWatchMsForTest } from "./acp/dialects/antigravity"
import { AntigravityProcessLogReader } from "./acp/dialects/antigravity-process-log"
import { createCodexAdapter } from "./codex"
import { BUILTIN_AGENTS } from "./index"
import { CodexChildren } from "./codex-children"
import type { AdapterContext, AgentAdapter, AgentEvent, ContinuationOffer, LeftRunningReport } from "./types"
import type { Frame } from "../protocol"
import { SessionService } from "../session-service"
import { Store } from "../store"

// 2026-12-05: a subagent that outlives its parent's speech, replayed from what Qwen Code 0.26.3, Kimi Code 2.8.1 and
// Codex 0.169.0 really sent.
const FIXTURES = join(import.meta.dir, "fixtures")
const spec = (id: string) => BUILTIN_AGENTS.find((entry) => entry.spec.id === id)!.spec
type Background = Extract<AgentEvent, { type: "background" }>

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function command(agent: string, scenario: string, path = join(FIXTURES, agent, "recorded", `${scenario}.jsonl`)) {
  const dir = mkdtempSync(join(tmpdir(), `rudder-background-${agent}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const recorded = join(FIXTURES, agent, "recorded")
  const bank = readdirSync(recorded).map((name) => join(recorded, name))
  return [process.execPath, join(FIXTURES, "replay-rpc.ts"), `${path}+${join(recorded, "turn-ok.jsonl")}`, join(dir, "launches"), ...bank]
}

function acp(agent: "qwen" | "kimi", continuationDeadlineMs = 400, wrap = (line: string[]) => line) {
  const adapter = createAcpAdapter({
    spec: spec(agent), command: wrap(command(agent, "background-agent")), cancelGraceMs: 300, continuationDeadlineMs,
    ...(agent === "qwen" ? { chunkUsage: true } : {}),
  })
  cleanups.push(() => adapter.dispose?.())
  return adapter
}

function start(adapter: AgentAdapter, overrides: Partial<AdapterContext> = {}, text = "go") {
  const events: AgentEvent[] = []
  const abort = new AbortController()
  let ended = false
  const done = adapter.reply(text, {
    sessionId: "s1", cwd: tmpdir(), permissionMode: "ask", signal: abort.signal,
    emit: (event) => void events.push(event),
    askPermission: async (request) => request.options.find((option) => option.kind === "allow_once")?.id ?? null,
    askQuestion: async () => null,
    ...overrides,
  }).finally(() => {
    ended = true
  })
  done.catch(() => {})
  const background = () => events.filter((event): event is Background => event.type === "background")
  return {
    events, abort, done, background,
    ended: () => ended,
    paused: () => until(() => background().some((event) => event.paused && event.open === 1)),
    texts: () => [...new Map(events.flatMap((event) => (event.type === "text" && !event.notice ? [[event.id, event.text] as const] : []))).values()],
    nativeId: () => events.flatMap((event) => (event.type === "native" ? [event.nativeId] : []))[0]!,
  }
}

async function until(ready: () => boolean, ms = 8_000) {
  const deadline = Date.now() + ms
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await Bun.sleep(10)
  }
}

describe("Qwen Code background agent", () => {
  test("holds the answered turn, then takes in its own follow-up once", async () => {
    const adapter = acp("qwen")
    const run = start(adapter)
    await run.paused()
    expect(run.ended()).toBe(false)
    expect(run.background().at(-1)!.tasks).toMatchObject([{ kind: "subagent", title: "Run sleep and echo", toolId: expect.any(String), status: "running" }])
    await run.done
    expect(run.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
    expect(run.texts()).toEqual(["I'll look up the agent tool schema, then launch it.", "started", expect.stringMatching(/^Background subagent finished/)])
    expect(run.events.findLast((event) => event.type === "lifecycle")).not.toHaveProperty("inferred")
    const next = start(adapter, { nativeId: run.nativeId() })
    await next.done
    expect(next.texts().length).toBeGreaterThan(0)
    expect(next.background()).toEqual([])
  }, 20_000)

  test("the user's next message ends the hold and its turn takes the task over", async () => {
    const adapter = acp("qwen")
    const run = start(adapter)
    expect(adapter.yieldHeldTurn!("s1")).toBe(false)
    await run.paused()
    expect(adapter.yieldHeldTurn!("other")).toBe(false)
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    const next = start(adapter, { nativeId: run.nativeId() })
    await next.done
    expect(next.background()[0]).toMatchObject({ open: 1, paused: false, tasks: [{ title: "Run sleep and echo", startedAt: run.background()[0]!.tasks[0]!.startedAt }] })
    expect(next.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
  }, 20_000)

  test("its follow-up is not cut while it asks or runs a silent tool, and its words start their own message", async () => {
    const recording = readFileSync(join(FIXTURES, "qwen", "recorded", "background-agent.jsonl"), "utf8").trim().split("\n")
    const sessionId = "00000000-0000-4000-8000-000000000001"
    const out = (frame: object) => JSON.stringify({ dir: "out", frame: { jsonrpc: "2.0", ...frame } })
    const update = (fields: object) => out({ method: "session/update", params: { sessionId, update: fields } })
    const at = recording.findIndex((line) => line.includes('"agent_thought_chunk"') && line.includes('"backgroundTurn"'))
    const reply = recording.findIndex((line) => line.includes("Background subagent finished"))
    const dir = mkdtempSync(join(tmpdir(), "rudder-qwen-followup-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, "followup.jsonl")
    writeFileSync(path, [
      ...recording.slice(0, at),
      out({ id: 70, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "c9", title: "Shell" }, options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] } }),
      JSON.stringify({ dir: "in", frame: { jsonrpc: "2.0", id: 70, result: {} } }),
      update({ sessionUpdate: "tool_call", toolCallId: "c9", title: "Shell", kind: "execute", status: "in_progress" }),
      JSON.stringify({ dir: "wait", ms: 900 }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "c9", status: "completed" }),
      ...recording.slice(reply),
    ].join("\n"))
    const adapter = createAcpAdapter({ spec: spec("qwen"), command: command("qwen", "", path), cancelGraceMs: 300, continuationDeadlineMs: 400 })
    cleanups.push(() => adapter.dispose?.())
    const run = start(adapter, { askPermission: (_request, signal) => Bun.sleep(900).then(() => (signal?.aborted ? null : "yes")) })
    await run.done
    expect(run.texts().at(-1)).toMatch(/^Background subagent finished/)
    expect(run.events.findLast((event) => event.type === "tool" && event.kind === "execute")).toMatchObject({ status: "completed" })
    expect(run.events.findLast((event) => event.type === "lifecycle")).not.toHaveProperty("inferred")
  }, 20_000)

  test("a request that comes between a yielded turn and the next one is asked in the next one", async () => {
    const recording = readFileSync(join(FIXTURES, "qwen", "recorded", "background-agent.jsonl"), "utf8").trim().split("\n")
    const at = recording.findIndex((line) => line.includes('"dir": "wait"')) + 1
    const dir = mkdtempSync(join(tmpdir(), "rudder-qwen-gap-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, "gap.jsonl")
    const params = { sessionId: "00000000-0000-4000-8000-000000000001", toolCall: { toolCallId: "c9", title: "Shell" }, options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] }
    writeFileSync(path, [
      ...recording.slice(0, at),
      JSON.stringify({ dir: "out", frame: { jsonrpc: "2.0", id: 71, method: "session/request_permission", params } }),
      JSON.stringify({ dir: "in", frame: { jsonrpc: "2.0", id: 71, result: {} } }),
      ...recording.slice(at),
    ].join("\n"))
    const sent = join(dir, "sent.jsonl")
    const make = (requestTimeoutMs: number) => {
      const adapter = createAcpAdapter({ spec: spec("qwen"), command: ["sh", "-c", 'tee "$0" | "$@"', sent, ...command("qwen", "", path)], cancelGraceMs: 300, continuationDeadlineMs: 400, requestTimeoutMs })
      cleanups.push(() => adapter.dispose?.())
      return adapter
    }
    const answer = () => readFileSync(sent, "utf8").split("\n").find((line) => line.includes('"id":71,'))
    const adapter = make(5_000)
    const run = start(adapter)
    await run.paused()
    adapter.yieldHeldTurn!("s1")
    await run.done
    await Bun.sleep(700)
    expect(answer()).toBeUndefined()
    const next = start(adapter, { nativeId: run.nativeId() })
    await next.done
    expect(answer()).toContain('"optionId":"yes"')

    // No next turn: the subagent is told no instead of waiting for ever.
    const alone = make(1_000)
    const last = start(alone)
    await last.paused()
    alone.yieldHeldTurn!("s1")
    await last.done
    await until(() => answer()?.includes('"outcome":"cancelled"') === true, 3_000)
  }, 20_000)

  test("a stop ends the held turn at once and asks Qwen to stop the agent", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    cleanups.push(() => warn.mockRestore())
    const run = start(acp("qwen"))
    await run.paused()
    run.abort.abort()
    await Promise.race([run.done, Bun.sleep(250).then(() => Promise.reject(new Error("still held")))])
    // The recording holds no answer to the request, so the replay refuses it.
    await until(() => warn.mock.calls.some(([text]) => String(text).includes("background agent general-purpose-call_00_ET_Ozu0jJx2uqDfJDoa2Otx9944 was not stopped")))
  }, 20_000)
})

describe("Kimi Code background agent", () => {
  const SESSION = "session_0262e1b2-4db1-4882-99a9-fb1f62dc0df9"
  const lines = readFileSync(join(FIXTURES, "kimi", "background-agent.wire.jsonl"), "utf8").trim().split("\n").map((line) => `${line}\n`)
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-kimi-home-"))
    const before = process.env.KIMI_CODE_HOME
    process.env.KIMI_CODE_HOME = dir
    cleanups.push(() => {
      if (before === undefined) delete process.env.KIMI_CODE_HOME
      else process.env.KIMI_CODE_HOME = before
      rmSync(dir, { recursive: true, force: true })
    })
    return (workspace: string) => join(dir, "sessions", workspace, SESSION, "agents", "main", "wire.jsonl")
  }
  const journal = (path: string, text: string) => {
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, text)
  }

  test("holds the answered turn until the session journal says the agent ended", async () => {
    const path = home()
    journal(path("wd_a"), lines.slice(0, 4).join(""))
    const run = start(acp("kimi", 3_000))
    await run.paused()
    await Bun.sleep(1_200)
    expect(run.ended()).toBe(false)
    // The journal moves, and its last line is still being written.
    mkdirSync(join(path("wd_b"), "../../../.."), { recursive: true })
    renameSync(join(path("wd_a"), "../../.."), join(path("wd_b"), "../../.."))
    appendFileSync(path("wd_b"), lines[4]! + lines[5]!.slice(0, 90))
    await Bun.sleep(1_200)
    expect(run.ended()).toBe(false)
    appendFileSync(path("wd_b"), lines[5]!.slice(90))
    await run.done
    expect(run.background().at(-1)).toMatchObject({ open: 0, tasks: [{ title: "Run sleep command and report", status: "done" }] })
    expect(run.events.findLast((event) => event.type === "tool")).toMatchObject({ status: "completed", output: expect.stringContaining("Stdout: `BGDONE`") })
  }, 20_000)

  test("a stop closes the session in Kimi, which takes the agent with it", async () => {
    const path = home()("wd_a")
    journal(path, lines.slice(0, 4).join(""))
    const sent = join(path, "../sent.jsonl")
    const run = start(acp("kimi", 3_000, (line) => ["sh", "-c", 'tee "$0" | "$@"', sent, ...line]))
    await run.paused()
    expect(readFileSync(sent, "utf8")).not.toContain("session/close")
    run.abort.abort()
    await run.done
    await until(() => readFileSync(sent, "utf8").includes('"session/close"'))
  }, 20_000)

  test("a stop on the last session of a retiring process lets the process close", async () => {
    const path = home()("wd_a")
    journal(path, lines.slice(0, 4).join(""))
    const adapter = acp("kimi", 3_000)
    const run = start(adapter)
    await run.paused()
    expect(await adapter.recycleProcess!(adapter.processes!()[0]!.pid, "cli_upgraded")).toBe("draining")
    run.abort.abort()
    await run.done
    await until(() => adapter.processes!().length === 0, 3_000)
  }, 20_000)

  test("closes the turn when there is no journal to read", async () => {
    home()
    const run = start(acp("kimi"))
    await run.paused()
    await run.done
    expect(run.events.findLast((event) => event.type === "lifecycle")).toMatchObject({ inferred: { trigger: "long" } })
    expect(run.events.findLast((event) => event.type === "tool")).toMatchObject({ status: "completed" })
  }, 20_000)

  test("the user's next message ends the hold and its turn hears the end", async () => {
    const path = home()("wd_a")
    journal(path, lines.slice(0, 4).join(""))
    const adapter = acp("kimi")
    const run = start(adapter)
    await run.paused()
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    appendFileSync(path, lines.slice(4).join(""))
    const next = start(adapter, { nativeId: run.nativeId() })
    await next.done
    expect(next.background()[0]).toMatchObject({ open: 1 })
    expect(next.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
  }, 20_000)
})

describe("Codex subagent", () => {
  const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "codex" }

  test("outlives its parent's turn: reported until it ends, the turn itself is not held", async () => {
    const adapter = createCodexAdapter({ spec: spec("codex"), command: command("codex", "wake-child") })
    cleanups.push(() => adapter.dispose?.())
    const reports: LeftRunningReport[] = []
    const offers: ContinuationOffer[] = []
    adapter.setLeftRunningSink!((report) => void reports.push(report))
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const run = start(adapter, { executionIdentity: identity })
    await run.done
    expect(run.background()).toEqual([])
    await until(() => reports.length > 0 && offers.length > 0)
    expect(reports[0]).toMatchObject({
      identity: { ...identity, nativeSessionId: run.nativeId() },
      tasks: [{ kind: "subagent", title: expect.stringContaining("sleep 20 && echo CHILD_DONE"), toolId: expect.any(String), status: "running" }],
    })
    // Its late approval still opens the one continuation turn; its end opens none.
    const approval = start(adapter, { executionIdentity: { ...identity, turnId: "t2" }, nativeId: run.nativeId(), continuation: { key: offers[0]!.key, delivery: "buffered" } })
    await approval.done
    await until(() => reports.at(-1)!.tasks.every((task) => task.status === "done"))
    expect(offers).toHaveLength(1)
  }, 20_000)

  test("a running subagent keeps its parent's idle thread loaded, but not for ever", async () => {
    const adapter = createCodexAdapter({ spec: spec("codex"), command: command("codex", "wake-child"), threadIdleMs: 150 })
    cleanups.push(() => adapter.dispose?.())
    const reports: LeftRunningReport[] = []
    adapter.setLeftRunningSink!((report) => void reports.push(report))
    // Its approval is never answered, so it never ends.
    adapter.setContinuationSink!(() => true)
    await start(adapter, { executionIdentity: identity }).done
    await until(() => reports.length > 0)
    await Bun.sleep(400)
    expect(reports.at(-1)!.tasks[0]!.status).toBe("running")
    await until(() => reports.at(-1)!.tasks[0]!.status === "cancelled", 2_000)
  }, 20_000)

  test("a subagent the process takes down with it is no longer running", async () => {
    const adapter = createCodexAdapter({ spec: spec("codex"), command: command("codex", "wake-child") })
    cleanups.push(() => adapter.dispose?.())
    const reports: LeftRunningReport[] = []
    adapter.setLeftRunningSink!((report) => void reports.push(report))
    adapter.setContinuationSink!(() => true)
    await start(adapter, { executionIdentity: identity }).done
    await until(() => reports.length > 0)
    await adapter.dispose!()
    await until(() => reports.at(-1)!.tasks[0]!.status === "cancelled")
  }, 20_000)
})

// What the phone reads of session.get.
type Row = { status: string; backgroundOpen?: number; backgroundTasks?: unknown[]; pending?: string | null }

test("a background task nobody reports the end of keeps its process for two hours, whatever else the process hears", async () => {
  const adapter = acp("qwen")
  const run = start(adapter)
  await run.paused()
  expect(adapter.yieldHeldTurn!("s1")).toBe(true)
  await run.done
  expect(adapter.processStats!().some((stat) => stat.openWork)).toBe(true)
  const real = Date.now
  const clock = spyOn(Date, "now").mockImplementation(() => real() + 3 * 60 * 60_000)
  try {
    await adapter.detect!()
    expect(adapter.processStats!().some((stat) => stat.openWork)).toBe(false)
  } finally {
    clock.mockRestore()
  }
}, 20_000)

describe("the session while a subagent outlives the speech", () => {
  function serve(agent: string, adapter: AgentAdapter) {
    const root = mkdtempSync(join(tmpdir(), "rudder-left-running-"))
    const store = new Store(":memory:")
    const frames: Frame[] = []
    const live: string[] = []
    const service = new SessionService(store, adapter, (frame) => frames.push(frame), { workspaceRoot: root, card: new Proxy({}, { get: (_target, name) => (name === "status" ? (_id: string, status: string) => void live.push(status) : name === "then" ? undefined : () => new Set()) }) } as never)
    const { id } = store.createSession({ agent, cwd: root })
    cleanups.unshift(async () => {
      await service.shutdown()
      store.db.close()
      rmSync(root, { recursive: true, force: true })
    })
    const session = async () => ((await service.invoke("session.get", { id }, "phone")).result as { session: Row }).session
    const send = (text: string) => service.invoke("message.send", { sessionId: id, text }, "phone")
    const asks = () => store.listMessages(id).filter((row) => row.role === "user").map((row) => row.text)
    const turns = () => store.db.query<{ phase: string }, []>("SELECT phase FROM session_turns ORDER BY rowid").all().map((row) => row.phase)
    const waitFor = async (ready: (row: Row) => boolean) => {
      const deadline = Date.now() + 8_000
      for (;;) {
        const row = await session()
        if (ready(row)) return row
        if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(row)}`)
        await Bun.sleep(10)
      }
    }
    return { id, service, store, frames, live, send, asks, turns, waitFor }
  }
  const waiting = (row: Row) => row.status === "idle" && row.backgroundOpen === 1

  test("Qwen Code: idle with the count; the next message starts its own turn and keeps the count", async () => {
    const h = serve("qwen", acp("qwen"))
    await h.send("first")
    await h.waitFor(waiting)
    expect(h.turns()).toEqual(["running"])
    await h.send("second")
    await h.waitFor((row) => h.turns().length === 2 && row.backgroundOpen === 1)
    expect(h.asks()).toEqual(["first", "second"])
    await h.waitFor((row) => row.status === "idle" && !row.backgroundOpen && h.turns().every((phase) => phase === "done"))
  }, 20_000)

  test("Qwen Code: a message queued while the agent spoke does not wait for the subagent", async () => {
    const h = serve("qwen", acp("qwen"))
    await h.send("first")
    await h.send("second")
    await h.waitFor((row) => h.turns().length === 2 && row.backgroundOpen === 1)
    await h.waitFor((row) => row.status === "idle" && h.turns().every((phase) => phase === "done"))
  }, 20_000)

  // A held turn that ends only when told to, as the ACP adapters hold theirs.
  function held() {
    let ctx!: AdapterContext
    const texts: string[] = []
    let finish = () => {}
    const adapter: AgentAdapter = {
      spec: { ...spec("qwen"), id: "qwen" },
      async reply(text, next) {
        texts.push(text)
        next.emit({ type: "native", nativeId: "native-1" })
        if (texts.length > 1) return
        ctx = next
        next.emit({ type: "text", id: "reply-1", text: "started" })
        next.emit({ type: "background", open: 1, paused: true, tasks: [{ id: "t", kind: "subagent", title: "Sleep", startedAt: 1, status: "running" }] })
        await new Promise<void>((resolve) => {
          finish = resolve
          next.signal.addEventListener("abort", () => resolve())
        })
      },
      yieldHeldTurn() {
        finish()
        return true
      },
    }
    const h = serve("qwen", adapter)
    const ask = () => ctx.askPermission({ tool: "Shell", title: "Run", detail: "ls", kind: "execute", options: [{ id: "yes", label: "Yes", kind: "allow_once" }, { id: "no", label: "No", kind: "reject_once" }] })
    return { ...h, texts, ask, emit: (event: AgentEvent) => void ctx.emit(event) }
  }

  test("a review comment and an inserted message end the hold too, in the order they were sent", async () => {
    const h = held()
    await h.send("first")
    await h.waitFor(waiting)
    await h.service.invoke("message.send", { sessionId: h.id, text: "a review", origin: "review" }, "a")
    await h.service.invoke("message.send", { sessionId: h.id, text: "plain" }, "b")
    await until(() => h.texts.length === 3)
    expect(h.texts).toEqual(["first", "a review", "plain"])
    const other = held()
    await other.send("first")
    await other.waitFor(waiting)
    const inserted = await other.service.invoke("queue.insert", { sessionId: other.id, text: "inserted", index: 0, clientMessageId: crypto.randomUUID() }, "c")
    expect(inserted).toMatchObject({ type: "result" })
    await until(() => other.texts.length === 2)
  })

  test("a subagent's approval on screen survives a new message and an agent switch; the message goes once it is answered", async () => {
    const h = held()
    await h.send("first")
    await h.waitFor(waiting)
    const answer = h.ask()
    await h.waitFor((row) => row.pending === "permission")
    await h.send("second")
    const switched = await h.service.invoke("session.switchAgent", { id: h.id, agent: "other" }, "s")
    expect(switched.error).toBeDefined()
    const copied = await h.service.invoke("session.fork", { id: h.id }, "f")
    expect(copied.error?.code).toBe("busy")
    await Bun.sleep(50)
    expect(h.texts).toEqual(["first"])
    const row = h.frames.findLast((frame) => frame.name === "permission.asked")!.payload as { id: string }
    await h.service.invoke("permission.respond", { id: row.id, optionId: "yes" }, "p")
    expect(await answer).toBe("yes")
    await until(() => h.texts.length === 2)
  })

  test("steerable background-paused send steers directly without queue.upsert and keeps steerWaiting", async () => {
    const steered: string[] = []
    let finish = () => {}
    const adapter: AgentAdapter = {
      spec: { ...spec("qwen"), id: "steerable", capabilities: { ...spec("qwen").capabilities, steer: true } },
      async reply(_text, next) {
        next.emit({ type: "native", nativeId: "native-1" })
        next.emit({ type: "text", id: "reply-1", text: "started" })
        next.emit({ type: "background", open: 1, paused: true, tasks: [{ id: "t", kind: "subagent", title: "Sleep", startedAt: 1, status: "running" }] })
        await new Promise<void>((resolve) => {
          finish = resolve
          next.signal.addEventListener("abort", () => resolve())
        })
      },
      async steer(_sessionId, text) {
        steered.push(text)
        return true
      },
    }
    const h = serve("steerable", adapter)
    await h.send("first")
    await h.waitFor(waiting)
    const framesBefore = h.frames.length
    const clientMessageId = crypto.randomUUID()
    const reply = await h.service.invoke("message.send", { sessionId: h.id, text: "follow up", clientMessageId }, "phone")
    expect(reply).toMatchObject({ type: "result", result: { ok: true, clientMessageId, message: { text: "follow up" } } })
    expect((reply.result as Record<string, unknown>).queued).toBeUndefined()
    expect(steered).toEqual(["follow up"])
    const added = h.frames.slice(framesBefore)
    expect(added.filter((frame) => frame.name === "queue.upsert")).toHaveLength(0)
    const msg = h.store.listMessages(h.id).find((row) => row.text === "follow up")
    expect(JSON.parse(msg?.payload ?? "{}")).toMatchObject({ steer: "sent", steerWaiting: true, clientMessageId })
    finish()
    await h.waitFor((row) => row.status === "idle")
  })

  test("steerable background-paused send falls back to one clean queue entry when steer returns false", async () => {
    let finish = () => {}
    const adapter: AgentAdapter = {
      spec: { ...spec("qwen"), id: "steerable", capabilities: { ...spec("qwen").capabilities, steer: true } },
      async reply(_text, next) {
        next.emit({ type: "native", nativeId: "native-1" })
        next.emit({ type: "text", id: "reply-1", text: "started" })
        next.emit({ type: "background", open: 1, paused: true, tasks: [{ id: "t", kind: "subagent", title: "Sleep", startedAt: 1, status: "running" }] })
        await new Promise<void>((resolve) => {
          finish = resolve
          next.signal.addEventListener("abort", () => resolve())
        })
      },
      async steer() {
        return false
      },
    }
    const h = serve("steerable", adapter)
    await h.send("first")
    await h.waitFor(waiting)
    const framesBefore = h.frames.length
    const clientMessageId = crypto.randomUUID()
    const reply = await h.service.invoke("message.send", { sessionId: h.id, text: "queued once", clientMessageId }, "phone")
    expect(reply).toMatchObject({ type: "result", result: { ok: true, clientMessageId, queued: { text: "queued once" } } })
    const queueFrames = h.frames.slice(framesBefore).filter((frame) => frame.name === "queue.upsert")
    expect(queueFrames).toHaveLength(1)
    const receipt = h.store.db
      .query<{ result: string }, [string, string]>("SELECT result FROM message_sends WHERE session_id = ? AND client_message_id = ?")
      .get(h.id, clientMessageId)
    expect(receipt).not.toBeNull()
    expect(JSON.parse(receipt!.result)).toMatchObject({ ok: true, queued: { text: "queued once" } })
    expect(JSON.parse(receipt!.result).uncertain).toBeUndefined()
    finish()
    await until(() => h.asks().includes("queued once"))
  })

  test("steerable background-paused send clears uncertain receipt when steer returns false and fallback throws", async () => {
    let finish = () => {}
    let bumpGeneration = () => {}
    let attempt = 0
    let sawUncertainReceipt = false
    const clientMessageId = crypto.randomUUID()
    const h = serve("steerable", {
      spec: { ...spec("qwen"), id: "steerable", capabilities: { ...spec("qwen").capabilities, steer: true } },
      async reply(text, next) {
        if (text === "first") {
          next.emit({ type: "native", nativeId: "native-1" })
          next.emit({ type: "text", id: "reply-1", text: "started" })
          next.emit({ type: "background", open: 1, paused: true, tasks: [{ id: "t", kind: "subagent", title: "Sleep", startedAt: 1, status: "running" }] })
          await new Promise<void>((resolve) => {
            finish = resolve
            next.signal.addEventListener("abort", () => resolve())
          })
          return
        }
        next.emit({ type: "text", id: "reply-2", text: "retried" })
      },
      async steer() {
        if (attempt === 0) {
          const provisional = h.store.db
            .query<{ result: string }, [string, string]>("SELECT result FROM message_sends WHERE session_id = ? AND client_message_id = ?")
            .get(h.id, clientMessageId)
          expect(provisional).not.toBeNull()
          expect(JSON.parse(provisional!.result)).toMatchObject({ ok: false, uncertain: true, clientMessageId })
          sawUncertainReceipt = true
          bumpGeneration()
        }
        attempt += 1
        return false
      },
    })
    bumpGeneration = () => {
      h.store.db.run("UPDATE sessions SET generation = generation + 1 WHERE id = ?", [h.id])
    }
    await h.send("first")
    await h.waitFor(waiting)
    const reply = await h.service.invoke("message.send", { sessionId: h.id, text: "retry me", clientMessageId, expectedGeneration: 0 }, "phone")
    expect(reply).toMatchObject({ type: "error", error: { code: "stale_generation" } })
    expect(sawUncertainReceipt).toBe(true)
    const receipt = h.store.db
      .query<{ result: string }, [string, string]>("SELECT result FROM message_sends WHERE session_id = ? AND client_message_id = ?")
      .get(h.id, clientMessageId)
    expect(receipt).toBeNull()
    expect(h.store.listMessages(h.id).some((row) => row.text === "retry me")).toBe(false)
    expect(h.store.listQueuedSends()).toHaveLength(0)

    const retry = await h.service.invoke("message.send", { sessionId: h.id, text: "retry me", clientMessageId, expectedGeneration: 1 }, "phone")
    expect(retry).toMatchObject({ type: "result", result: { ok: true, clientMessageId, queued: { text: "retry me" } } })
    expect(h.store.listQueuedSends()).toHaveLength(1)
    finish()
    await h.waitFor((row) => row.status === "idle")
  })

  test("non-steerable background-paused send yields directly without queue.upsert unless an approval is pending", async () => {
    const direct = held()
    await direct.send("first")
    await direct.waitFor(waiting)
    const framesBefore = direct.frames.length
    const clientMessageId = crypto.randomUUID()
    const reply = await direct.service.invoke("message.send", { sessionId: direct.id, text: "direct next", clientMessageId }, "phone")
    expect(reply).toMatchObject({ type: "result", result: { ok: true, clientMessageId, message: { text: "direct next" } } })
    expect((reply.result as Record<string, unknown>).queued).toBeUndefined()
    expect(direct.frames.slice(framesBefore).filter((frame) => frame.name === "queue.upsert")).toHaveLength(0)
    await until(() => direct.texts.length === 2)
    expect(direct.texts).toEqual(["first", "direct next"])

    const pending = held()
    await pending.send("first")
    await pending.waitFor(waiting)
    const answer = pending.ask()
    await pending.waitFor((row) => row.pending === "permission")
    const pendingBefore = pending.frames.length
    const queuedReply = await pending.service.invoke("message.send", { sessionId: pending.id, text: "waits approval" }, "phone")
    expect(queuedReply).toMatchObject({ type: "result", result: { ok: true, queued: { text: "waits approval" } } })
    expect(pending.frames.slice(pendingBefore).filter((frame) => frame.name === "queue.upsert").length).toBeGreaterThanOrEqual(1)
    const permission = pending.frames.findLast((frame) => frame.name === "permission.asked")!.payload as { id: string }
    await pending.service.invoke("permission.respond", { id: permission.id, optionId: "yes" }, "p")
    await answer
    await until(() => pending.texts.length === 2)
  })

  test("after a background approval the turn and the live card run again while the session is idle", async () => {
    const h = held()
    await h.send("first")
    await h.waitFor(waiting)
    const answer = h.ask()
    await h.waitFor((row) => row.pending === "permission")
    const before = h.live.length
    await h.service.invoke("permission.respond", { id: (h.frames.findLast((frame) => frame.name === "permission.asked")!.payload as { id: string }).id, optionId: "yes" }, "p")
    await answer
    await h.waitFor(waiting)
    expect(h.turns()).toEqual(["running"])
    expect(h.live.slice(before)).toEqual(["running"])
  })

  test("a copy leaves the source's turn and count alone", async () => {
    const h = held()
    await h.send("first")
    await h.waitFor(waiting)
    const copied = await h.service.invoke("session.fork", { id: h.id }, "f")
    expect(copied.error).toBeUndefined()
    await h.waitFor(waiting)
    expect(h.turns()[0]).toBe("running")
    // What the source says next is not in the copy's transcript, so the copy must not fork the agent's memory of it.
    const copy = (copied.result as { session: { id: string } }).session.id
    expect(h.store.getSession(copy)!.fork_native).toBe("native-1")
    h.emit({ type: "status", status: "running" })
    expect(h.store.getSession(copy)!.fork_native).toBeNull()
  })

  test("Qwen Code: the chat can be cleared while only the subagent runs", async () => {
    const h = serve("qwen", acp("qwen"))
    await h.send("first")
    await h.waitFor(waiting)
    await h.service.invoke("session.clear", { id: h.id }, "phone")
    expect(h.asks()).toEqual([])
    await h.waitFor((row) => row.status === "idle" && !row.backgroundOpen)
  }, 20_000)

  test("Codex: the turn is done, the count stays until the subagent ends, and it can be stopped", async () => {
    const adapter = createCodexAdapter({ spec: spec("codex"), command: command("codex", "wake-child") })
    cleanups.push(() => adapter.dispose?.())
    const h = serve("codex", adapter)
    await h.send("first")
    const row = await h.waitFor((row) => row.backgroundOpen === 1 && Boolean(row.pending))
    expect(row.backgroundTasks).toMatchObject([{ kind: "subagent", status: "running" }])
    expect(h.turns()[0]).toBe("done")
    const stopped = await h.service.invoke("background.stop", { sessionId: h.id }, "phone")
    // Sent for the subagent's own turn; some recording in the bank answers it.
    expect(stopped.result).toEqual({ ok: true, stopped: 1 })
    await h.service.invoke("message.steer", { sessionId: h.id, action: "cancel" }, "phone")
    await h.waitFor((row) => row.status === "idle" && !row.backgroundOpen)
  }, 20_000)

  function codexScript(lines: object[]) {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-bg-"))
    const scriptPath = join(dir, "script.jsonl")
    const logPath = join(dir, "log.jsonl")
    writeFileSync(scriptPath, lines.map((entry) => JSON.stringify(entry)).join("\n"))
    const adapter = createCodexAdapter({ spec: spec("codex"), command: [process.execPath, join(FIXTURES, "codex", "fake-app-server.ts"), scriptPath, logPath] })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const logs = () =>
      readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { dir?: string; msg?: { method?: string; params?: Record<string, unknown> } })
    return { adapter, logs }
  }

  test("Codex 0.174 subAgentActivity outlives parent turn: card stays completed, late approval holds, and stopBackground interrupts it", async () => {
    const { adapter, logs } = codexScript([
      { expect: "initialize", result: { userAgent: "rudder/0.174.0" } },
      { expect: "initialized" },
      { expect: "thread/start", result: { thread: { id: "thr-p", turns: [] } } },
      { expect: "turn/start", result: { turn: { id: "turn-p1", status: "inProgress" } } },
      { send: { method: "turn/started", params: { threadId: "thr-p", turn: { id: "turn-p1", status: "inProgress" } } } },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-p",
            turnId: "turn-p1",
            item: { type: "subAgentActivity", id: "sa-1", kind: "started", agentThreadId: "thr-c1", agentPath: "/root/review" },
          },
        },
      },
      { send: { method: "turn/started", params: { threadId: "thr-c1", turn: { id: "turn-c1", status: "inProgress" } } } },
      {
        send: {
          method: "item/completed",
          params: { threadId: "thr-p", turnId: "turn-p1", item: { type: "agentMessage", id: "msg-p1", text: "Spawned.", phase: "final_answer" } },
        },
      },
      { send: { method: "turn/completed", params: { threadId: "thr-p", turn: { id: "turn-p1", itemsView: "full", status: "completed" } } } },
      { send: { method: "thread/status/changed", params: { threadId: "thr-p", status: { type: "idle" } } } },
      {
        send: {
          id: 10,
          method: "item/commandExecution/requestApproval",
          params: { kind: "command", threadId: "thr-c1", turnId: "turn-c1", itemId: "exec-1", command: "/bin/zsh -lc 'sleep 20'" },
        },
      },
      { reply: 10 },
      { expect: "turn/interrupt", result: {} },
      { send: { method: "turn/completed", params: { threadId: "thr-c1", turn: { id: "turn-c1", itemsView: "full", status: "interrupted" } } } },
    ])
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "codex" }
    const reports: LeftRunningReport[] = []
    const offers: ContinuationOffer[] = []
    adapter.setLeftRunningSink!((report) => void reports.push(report))
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)

    const run = start(adapter, { executionIdentity: identity })
    await run.done
    expect(run.background()).toEqual([])
    const card = run.events.findLast((event) => event.type === "tool" && event.tool === "Agent")
    expect(card).toMatchObject({ id: "codex:thr-p:sa-1", title: "review", status: "completed" })

    await until(() => reports.length > 0 && offers.length > 0)
    expect(reports[0]).toMatchObject({
      identity: { ...identity, nativeSessionId: "thr-p" },
      tasks: [{ id: "thr-c1", kind: "subagent", title: "review", toolId: "codex:thr-p:sa-1", status: "running" }],
    })

    const approval = start(adapter, {
      executionIdentity: { ...identity, turnId: "t2" },
      nativeId: "thr-p",
      continuation: { key: offers[0]!.key, delivery: "buffered" },
    })
    await approval.done
    expect(await adapter.stopBackground!("s1")).toBe(true)
    await until(() => reports.at(-1)!.tasks.every((task) => task.status === "cancelled"))
    const interrupts = logs().filter((entry) => entry.dir === "c2s" && entry.msg?.method === "turn/interrupt").map((entry) => entry.msg!.params)
    expect(interrupts).toEqual([{ threadId: "thr-c1", turnId: "turn-c1" }])
  }, 20_000)

  test("Codex 0.174 subAgentActivity interacted wakes an earlier turn's subagent and closes on activity completed", async () => {
    const { adapter } = codexScript([
      { expect: "initialize", result: { userAgent: "rudder/0.174.0" } },
      { expect: "initialized" },
      { expect: "thread/start", result: { thread: { id: "thr-p", turns: [] } } },
      { expect: "turn/start", result: { turn: { id: "turn-p1", status: "inProgress" } } },
      { send: { method: "turn/started", params: { threadId: "thr-p", turn: { id: "turn-p1", status: "inProgress" } } } },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-p",
            turnId: "turn-p1",
            item: { type: "subAgentActivity", id: "sa-1", kind: "started", agentThreadId: "thr-c1", agentPath: "/root/review" },
          },
        },
      },
      { send: { method: "turn/started", params: { threadId: "thr-c1", turn: { id: "turn-c1", status: "inProgress" } } } },
      { send: { method: "turn/completed", params: { threadId: "thr-c1", turn: { id: "turn-c1", itemsView: "full", status: "completed" } } } },
      { send: { method: "turn/completed", params: { threadId: "thr-p", turn: { id: "turn-p1", itemsView: "full", status: "completed" } } } },
      { send: { method: "thread/status/changed", params: { threadId: "thr-p", status: { type: "idle" } } } },
      { expect: "turn/start", result: { turn: { id: "turn-p2", status: "inProgress" } } },
      { send: { method: "turn/started", params: { threadId: "thr-p", turn: { id: "turn-p2", status: "inProgress" } } } },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-p",
            turnId: "turn-p2",
            item: { type: "subAgentActivity", id: "sa-2", kind: "interacted", agentThreadId: "thr-c1", agentPath: "/root/review" },
          },
        },
      },
      { send: { method: "turn/completed", params: { threadId: "thr-p", turn: { id: "turn-p2", itemsView: "full", status: "completed" } } } },
      { send: { method: "thread/status/changed", params: { threadId: "thr-p", status: { type: "idle" } } } },
      { sleep: 50 },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-p",
            turnId: "turn-p2",
            item: { type: "subAgentActivity", id: "sa-3", kind: "completed", agentThreadId: "thr-c1", agentPath: "/root/review" },
          },
        },
      },
    ])
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "codex" }
    const reports: LeftRunningReport[] = []
    adapter.setLeftRunningSink!((report) => void reports.push(report))

    await start(adapter, { executionIdentity: identity }).done
    expect(reports).toEqual([])

    const second = start(adapter, { executionIdentity: { ...identity, turnId: "t2" }, nativeId: "thr-p" }, "wake it")
    await second.done
    const wakeCard = second.events.findLast((event) => event.type === "tool" && event.tool === "Agent")
    expect(wakeCard).toMatchObject({ id: "codex:thr-p:sa-2", title: "review", status: "completed" })
    await until(() => reports.length >= 2)
    expect(reports[0]!.tasks).toMatchObject([{ id: "thr-c1", kind: "subagent", title: "review", status: "running" }])
    expect(reports.at(-1)!.tasks).toMatchObject([{ id: "thr-c1", status: "done" }])
  }, 20_000)
})

describe("Antigravity subagents", () => {
  function agy(extra: { continuationQuietMs?: number; continuationDeadlineMs?: number; idleCloseMs?: number; diskVersion?: () => string; unansweredPromptCheckMs?: number; sessionProcess?: boolean } = {}, env: string[] = []) {
    const home = mkdtempSync(join(tmpdir(), "rudder-agy-home-"))
    const before = process.env.HOME
    process.env.HOME = home
    const adapter = createAcpAdapter({
      spec: spec("antigravity"), command: ["/usr/bin/env", `HOME=${home}`, ...env, process.execPath, join(FIXTURES, "fake-agy-subagents.ts")], cancelGraceMs: 300, sessionProcess: true,
      unansweredPromptCheckMs: 300, ...extra,
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      process.env.HOME = before
      rmSync(home, { recursive: true, force: true })
    })
    return { adapter, home, report: (how: "" | "idle" | "error" = "") => writeFileSync(join(home, "report"), how) }
  }

  // 2026-12-16 20:00: rudderd had restarted since the subagents were made, so it did not know the three agy woke. No
  // strip showed, the turn ended on the log 15 s later, and the process was reclaimed as idle with all three running.
  for (const [what, prompt] of [["by send_message", "REVIVE"], ["with no word of it on ACP", "WAKE_QUIETLY"]] as const) {
    test(`a subagent an earlier process made, woken ${what}, counts and holds its turn`, async () => {
      const { adapter, report } = agy()
      const run = start(adapter)
      await run.paused()
      await adapter.recycleProcess!(adapter.processes!()[0]!.pid, "idle_retired", { force: true })
      await run.done.catch(() => {})
      const woken = start(adapter, { nativeId: run.nativeId() }, prompt)
      await woken.paused()
      expect(woken.background().at(-1)!.tasks).toMatchObject([{ kind: "subagent", title: "Sleep Runner", status: "running" }])
      await Bun.sleep(1_000)
      expect(woken.ended()).toBe(false)
      expect(adapter.processStats!()).toMatchObject([{ busy: true, openWork: true }])
      report()
      await woken.done
      expect(woken.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
      expect(woken.texts()).toEqual(["WOKEN", "\n\nBETA"])
      expect(adapter.processStats!()).toMatchObject([{ busy: false, openWork: false }])
    }, 20_000)
  }

  // 2026-12-16: a frozen agy never showed as stalled, because rudderd's own reads kept the log's file times fresh.
  test("the conversation log tells when agy last moved, and reading it is no movement", async () => {
    const { adapter, home } = agy()
    const run = start(adapter, {}, "HANG")
    await run.done
    const identity = { sessionId: "s1", turnId: "t", generation: 0, agentId: "antigravity" }
    const path = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)
    expect(await adapter.progressedAt!(identity)).toBeUndefined()
    utimesSync(path, new Date(), new Date())
    expect(await adapter.progressedAt!(identity)).toBeUndefined()
    const before = Date.now()
    const db = new Database(path)
    db.run("UPDATE steps SET step_payload = ? WHERE idx = (SELECT max(idx) FROM steps)", [new Uint8Array(8)])
    db.close()
    const moved = await adapter.progressedAt!(identity)
    expect(moved).toBeGreaterThanOrEqual(before)
    await Bun.sleep(20)
    expect(await adapter.progressedAt!(identity)).toBe(moved)
    rmSync(join(home, ".gemini"), { recursive: true, force: true })
    expect(await adapter.progressedAt!(identity)).toBeUndefined()
  }, 20_000)

  test("progressedAt rescues a finished log without usage_update and leaves mid-stream hangs open", async () => {
    const { adapter } = agy({ unansweredPromptCheckMs: 60_000 })
    const identity = { sessionId: "s1", turnId: "t", generation: 0, agentId: "antigravity" }
    let now = Date.now()
    const realNow = Date.now
    const spy = spyOn(Date, "now").mockImplementation(() => now)
    try {
      const doneRun = start(adapter, {}, "SILENT_DONE")
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (doneRun.texts().length > 0) { clearInterval(timer); resolve() }
        }, 10)
      })
      expect(doneRun.ended()).toBe(false)
      // First look seeds mark; advance past SILENT_COMPLETE_MS (60s) and verify rescue ends the turn.
      expect(await adapter.progressedAt!(identity)).toBeUndefined()
      now += 65_000
      const rescued = await adapter.progressedAt!(identity)
      expect(rescued).toBeUndefined()
      await doneRun.done
      expect(doneRun.ended()).toBe(true)

      const hungRun = start(adapter, { nativeId: doneRun.nativeId() }, "SILENT_HUNG")
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (hungRun.texts().some((text) => text.includes("CUT OFF MID"))) { clearInterval(timer); resolve() }
        }, 10)
      })
      now += 10_000
      const firstHung = await adapter.progressedAt!(identity)
      now += 120_000
      const secondHung = await adapter.progressedAt!(identity)
      expect(secondHung).toBe(firstHung)
      expect(hungRun.ended()).toBe(false)
      hungRun.abort.abort()
      await hungRun.done.catch(() => {})
    } finally {
      now = realNow()
      spy.mockRestore()
    }
  }, 20_000)

  test("progressedAt ignores USER_INPUT (14), ERROR_MESSAGE (17), and SYSTEM_MESSAGE (101) steps and emits preserveQuietSince retries", async () => {
    const { adapter, home } = agy({ unansweredPromptCheckMs: 60_000 })
    const identity = { sessionId: "s1", turnId: "t", generation: 0, agentId: "antigravity" }
    const run = start(adapter, {}, "SILENT_HUNG")
    await until(() => run.texts().some((text) => text.includes("CUT OFF MID")))
    const path = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)

    const appendStep = (stepType: number, status = 3) => {
      const db = new Database(path)
      db.run("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)", [stepType, status, new Uint8Array(12)])
      db.run("PRAGMA wal_checkpoint(TRUNCATE)")
      db.close()
      for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true })
    }

    // Seed mark and establish a baseline real progress timestamp.
    expect(await adapter.progressedAt!(identity)).toBeUndefined()
    appendStep(132)
    const t0 = await adapter.progressedAt!(identity)
    expect(typeof t0).toBe("number")
    await Bun.sleep(20)

    // USER_INPUT (14) written by a new prompt must not look like model progress.
    appendStep(14)
    expect(await adapter.progressedAt!(identity)).toBe(t0)
    await Bun.sleep(20)

    // ERROR_MESSAGE (17) must not advance progress, and emits retrying attempt 1 with preserveQuietSince.
    appendStep(17)
    expect(await adapter.progressedAt!(identity)).toBe(t0)
    expect(run.events.filter((e) => e.type === "retry")).toEqual([
      { type: "retry", attempt: 1, delayMs: 330_000, preserveQuietSince: true },
    ])
    await Bun.sleep(20)

    // SYSTEM_MESSAGE (101, e.g. Stop hook block) must neither advance progress nor break the error streak or double-emit.
    appendStep(101)
    expect(await adapter.progressedAt!(identity)).toBe(t0)
    expect(run.events.filter((e) => e.type === "retry")).toHaveLength(1)
    await Bun.sleep(20)

    // Second ERROR_MESSAGE (17) increments attempt to 2 without moving progressedAt.
    appendStep(17)
    expect(await adapter.progressedAt!(identity)).toBe(t0)
    expect(run.events.filter((e) => e.type === "retry")).toEqual([
      { type: "retry", attempt: 1, delayMs: 330_000, preserveQuietSince: true },
      { type: "retry", attempt: 2, delayMs: 330_000, preserveQuietSince: true },
    ])
    await Bun.sleep(20)

    // Real PLANNER_RESPONSE (15) and CHECKPOINT (23) steps still advance progressedAt.
    appendStep(15)
    const t1 = await adapter.progressedAt!(identity)
    expect(t1).toBeGreaterThan(t0!)
    await Bun.sleep(20)
    appendStep(23)
    const t2 = await adapter.progressedAt!(identity)
    expect(t2).toBeGreaterThan(t1!)

    // Leave trailing ERROR_MESSAGE steps on the prior turn and confirm a new turn ignores stale errors <= startStep.
    appendStep(17)
    appendStep(17)
    run.abort.abort()
    await run.done.catch(() => {})

    const next = start(adapter, { nativeId: run.nativeId() }, "PING")
    await until(() => next.texts().includes("PING"))
    expect(await adapter.progressedAt!(identity)).toBe(t2)
    expect(next.events.filter((e) => e.type === "retry")).toEqual([])
    // Leave an unpolled PLANNER_RESPONSE (15) + trailing ERROR_MESSAGE (17) at the end of `next` before ending it.
    appendStep(15)
    appendStep(17)
    next.abort.abort()
    await next.done.catch(() => {})

    // On the next turn, beforeTurn must sync marks to the pre-turn baseline so the very first progressedAt poll does not
    // treat the prior turn's unpolled PLANNER_RESPONSE as new progress, USER_INPUT breaks the prior error streak, and attempt 1 emits immediately.
    const third = start(adapter, { nativeId: run.nativeId() }, "PING")
    await until(() => third.texts().includes("PING"))
    appendStep(14)
    appendStep(101)
    appendStep(17)
    expect(await adapter.progressedAt!(identity)).toBe(t2)
    expect(third.events.filter((e) => e.type === "retry")).toEqual([
      { type: "retry", attempt: 1, delayMs: 330_000, preserveQuietSince: true },
    ])
    third.abort.abort()
    await third.done.catch(() => {})
  }, 20_000)

  test("a subagent the last process took down is not counted by the next one", async () => {
    const { adapter } = agy()
    const run = start(adapter)
    await run.paused()
    await adapter.recycleProcess!(adapter.processes!()[0]!.pid, "idle_retired", { force: true })
    await run.done.catch(() => {})
    const next = start(adapter, { nativeId: run.nativeId() }, "HANG")
    await next.done
    expect(next.background()).toEqual([])
    expect(adapter.processStats!()).toMatchObject([{ busy: false, openWork: false }])
  }, 20_000)

  for (const how of ["idle", "error"] as const) {
    test(`the system's letter that a subagent stopped (${how}) ends it`, async () => {
      const { adapter, report } = agy()
      const run = start(adapter)
      await run.paused()
      report(how)
      await run.done
      expect(run.background().at(-1)).toMatchObject({ open: 0 })
    }, 20_000)
  }

  test("a continuation that waits for its subagent outlasts the deadline and sends no cancel", async () => {
    const { adapter, home, report } = agy({ continuationQuietMs: 200, continuationDeadlineMs: 1_500 })
    const first = start(adapter)
    await first.paused()
    report()
    await first.done
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "antigravity" }
    const offers: ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const run = start(adapter, { executionIdentity: identity, nativeId: first.nativeId() }, "WAKE_RUN_SUBAGENT")
    await run.done
    await until(() => offers.length > 0)
    const wake = start(adapter, { executionIdentity: { ...identity, turnId: "t2" }, nativeId: first.nativeId(), continuation: { key: offers[0]!.key, delivery: "buffered" } }, "")
    await wake.paused()
    await Bun.sleep(2_500)
    expect(wake.ended()).toBe(false)
    expect(existsSync(join(home, "cancelled"))).toBe(false)
    report()
    await wake.done
    expect(wake.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
    expect(wake.events.findLast((event) => event.type === "lifecycle")).not.toHaveProperty("inferred")
  }, 30_000)

  test("a woken subagent that writes nothing for hours stops holding its turn", async () => {
    const { adapter, report } = agy()
    const first = start(adapter)
    await first.paused()
    report()
    await first.done
    const run = start(adapter, { nativeId: first.nativeId() }, "REVIVE")
    await run.paused()
    const real = Date.now
    const clock = spyOn(Date, "now").mockImplementation(() => real() + 3 * 60 * 60_000)
    try {
      // Watch polling backs off up to 30 s when fs.watch sees no file writes, plus 1 s overdue confirmation poll.
      await Promise.race([run.done, new Promise((_, reject) => setTimeout(() => reject(new Error("still held")), 35_000))])
      expect(run.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "cancelled" }] })
    } finally {
      clock.mockRestore()
    }
  }, 55_000)

  test("a retiring process keeps its running subagent, takes the next message, and closes once the work is over", async () => {
    const { adapter, report } = agy()
    const run = start(adapter)
    await run.paused()
    const pid = adapter.processes!()[0]!.pid
    expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    await Bun.sleep(300)
    expect(adapter.processStats!()).toMatchObject([{ pid, openWork: true, draining: true }])
    const next = start(adapter, { nativeId: run.nativeId() }, "PING")
    await next.paused()
    expect(adapter.processStats!()).toMatchObject([{ pid, draining: false }])
    expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
    report()
    await next.done
    expect(next.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
    await until(() => !adapter.processStats!().some((stat) => stat.pid === pid))
  }, 20_000)

  test("after an upgrade the next message stays on the process whose subagent runs, and a later one moves over", async () => {
    let version = "1.0.0"
    const { adapter, report } = agy({ diskVersion: () => version })
    const run = start(adapter)
    await run.paused()
    const pid = adapter.processes!()[0]!.pid
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    version = "1.0.1"
    const next = start(adapter, { nativeId: run.nativeId() }, "PING")
    await next.paused()
    expect(adapter.processStats!()).toMatchObject([{ pid }])
    report()
    await next.done
    await start(adapter, { nativeId: run.nativeId() }, "FG_CMD").done
    expect(adapter.processStats!().some((stat) => stat.pid === pid)).toBe(false)
  }, 20_000)

  test("opening the chat leaves a retiring process its running subagent", async () => {
    const { adapter, home } = agy()
    const run = start(adapter)
    await run.paused()
    const pid = adapter.processes!()[0]!.pid
    expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    adapter.warm!({ sessionId: "s1", cwd: home, nativeId: run.nativeId() } as Parameters<NonNullable<typeof adapter.warm>>[0])
    await Bun.sleep(1_500)
    expect(adapter.processStats!()).toMatchObject([{ pid, activeSessions: 1, openWork: true }])
  }, 20_000)

  test("a process asked to retire after its turn ended on a running subagent waits too", async () => {
    const { adapter, report } = agy()
    const run = start(adapter)
    await run.paused()
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    const pid = adapter.processes!()[0]!.pid
    expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
    const next = start(adapter, { nativeId: run.nativeId() }, "PING")
    await next.paused()
    expect(adapter.processStats!()).toMatchObject([{ pid, draining: false }])
    report()
    await next.done
  }, 20_000)

  test("a retiring process delivers agy's answer to the report it waited for", async () => {
    const { adapter, report } = agy()
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "antigravity" }
    const offers: ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const first = start(adapter, { executionIdentity: identity })
    await first.paused()
    report()
    await first.done
    const run = start(adapter, { executionIdentity: { ...identity, turnId: "t2" }, nativeId: first.nativeId() }, "REVIVE")
    await run.paused()
    const pid = adapter.processes!()[0]!.pid
    expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    expect(adapter.processStats!()).toMatchObject([{ pid, openWork: true }])
    report()
    await until(() => offers.length > 0)
    expect(adapter.processStats!()).toMatchObject([{ pid, openWork: true }])
    const wake = start(adapter, { executionIdentity: { ...identity, turnId: "t3" }, nativeId: first.nativeId(), continuation: { key: offers[0]!.key, delivery: "buffered" } }, "")
    await wake.done
    expect(JSON.stringify(wake.events)).toContain("BETA")
  }, 30_000)

  test("the idle close waits for a subagent no turn holds", async () => {
    const { adapter, report } = agy({ idleCloseMs: 200 })
    const run = start(adapter)
    await run.paused()
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    await Bun.sleep(1_000)
    expect(adapter.processStats!()).toMatchObject([{ openWork: true }])
    report()
    await until(() => adapter.processStats!().length === 0)
  }, 20_000)

  test("a subagent still running after its turn was yielded keeps the process from being idle", async () => {
    const { adapter, report } = agy()
    const run = start(adapter)
    await run.paused()
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    expect(adapter.processStats!()).toMatchObject([{ busy: false, openWork: true }])
    report()
    await until(() => adapter.processStats!()[0]!.openWork === false)
  }, 20_000)

  test("counts the subagent while the agent waits, until it reports", async () => {
    const { adapter, report } = agy()
    const run = start(adapter)
    await run.paused()
    expect(run.background().at(-1)!.tasks).toMatchObject([{ kind: "subagent", title: "Sleep Runner", toolId: expect.any(String), status: "running" }])
    expect(run.ended()).toBe(false)
    report()
    await run.done
    expect(run.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
    expect(run.texts()).toEqual(["STARTED", "\n\nBETA"])
  }, 20_000)

  test("the user's next message goes in at once and its turn takes the subagent over", async () => {
    const { adapter, report } = agy()
    const run = start(adapter)
    await run.paused()
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    const pid = adapter.processes!()[0]!.pid
    const next = start(adapter, { nativeId: run.nativeId() }, "PING")
    await next.paused()
    report()
    await next.done
    expect(adapter.processes!()[0]!.pid).toBe(pid)
    expect(next.background().at(-1)).toMatchObject({ open: 0, tasks: [{ title: "Sleep Runner", status: "done" }] })
    expect(next.texts()).toEqual(["PING", "\n\nBETA"])
    // Woken again in a later turn, it counts again.
    const again = start(adapter, { nativeId: run.nativeId() }, "AGAIN")
    await again.paused()
    report()
    await again.done
    expect(again.background().at(-1)).toMatchObject({ open: 0, tasks: [{ title: "Sleep Runner", status: "done" }] })
  }, 20_000)

  test("an answer whose session/prompt never comes ends on the conversation log, and the next message goes at once", async () => {
    const { adapter } = agy()
    const run = start(adapter, {}, "HANG")
    await run.done
    expect(run.texts()).toEqual(["ANSWERED"])
    expect(run.events.findLast((event) => event.type === "lifecycle")).toMatchObject({ phase: "terminal", terminalStatus: "completed" })
    const pid = adapter.processes!()[0]!.pid
    const sentAt = Date.now()
    const next = start(adapter, { nativeId: run.nativeId() }, "FG_CMD")
    await next.done
    expect(next.texts()).toEqual(["OK"])
    // The open prompt does not hold the next one back, and its process stays.
    expect(Date.now() - sentAt).toBeLessThan(250)
    expect(adapter.processes!()[0]!.pid).toBe(pid)
  }, 20_000)

  // 2026-12-13 23:59: a command agy had sent async ended while the model spoke; its report sat unread in the mailbox
  // and the agent loop had not stopped, yet the turn was ended on the log and the rest of the run became 62 wakes.
  test("a quiet answer stays open while agy's mailbox holds an unread report, and ends on agy's own answer", async () => {
    const { adapter } = agy()
    const offers: ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const run = start(adapter, { executionIdentity: { sessionId: "s1", turnId: "t1", generation: 0, agentId: "antigravity" } }, "ASYNC_MAIL")
    await run.done
    expect(run.texts()).toEqual(["COLLECTING\n\nDONE"])
    const terminal = run.events.findLast((event) => event.type === "lifecycle")
    expect(terminal).toMatchObject({ phase: "terminal", terminalStatus: "completed" })
    expect(terminal).not.toHaveProperty("inferred")
    expect(offers).toEqual([])
  }, 20_000)

  test("a run agy starts on its own after its answer is one continuation, ended when its agent loop stops", async () => {
    // Pauses outlast the quiet window and the whole run outlasts the deadline; neither cuts a loop that keeps moving.
    const { adapter } = agy({ continuationQuietMs: 200, continuationDeadlineMs: 800 })
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "antigravity" }
    const offers: ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const run = start(adapter, { executionIdentity: identity }, "WAKE_RUN")
    await run.done
    await until(() => offers.length > 0)
    const wake = start(adapter, { executionIdentity: { ...identity, turnId: "t2" }, nativeId: run.nativeId(), continuation: { key: offers[0]!.key, delivery: "buffered" } }, "")
    await wake.done
    const tools = new Set(wake.events.flatMap((event) => (event.type === "tool" ? [event.title] : [])))
    expect([...tools]).toEqual(["Read 1", "Read 2"])
    expect(wake.texts()).toEqual(["WRAPPED"])
    expect(wake.events.findLast((event) => event.type === "lifecycle")).not.toHaveProperty("inferred")
    expect(wake.events.some((event) => event.type === "tool" && event.status === "cancelled")).toBe(false)
    expect(offers).toHaveLength(1)
  }, 20_000)

  test("a wake that stops moving without a loop record is ended by the deadline", async () => {
    const { adapter } = agy({ continuationQuietMs: 200, continuationDeadlineMs: 500 })
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "antigravity" }
    const offers: ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const run = start(adapter, { executionIdentity: identity }, "WAKE_STALL")
    await run.done
    await until(() => offers.length > 0)
    const wake = start(adapter, { executionIdentity: { ...identity, turnId: "t2" }, nativeId: run.nativeId(), continuation: { key: offers[0]!.key, delivery: "buffered" } }, "")
    await wake.done
    expect(wake.events.findLast((event) => event.type === "lifecycle")).toMatchObject({ inferred: { trigger: "long" } })
  }, 20_000)

  test("agy before loop records still ends an unanswered prompt on its last finished planner response", async () => {
    const { adapter } = agy({}, ["AGY_NO_LOOPS=1"])
    const run = start(adapter, {}, "HANG")
    await run.done
    expect(run.texts()).toEqual(["ANSWERED"])
    expect(run.events.findLast((event) => event.type === "lifecycle")).toMatchObject({ phase: "terminal", terminalStatus: "completed" })
  }, 20_000)

  test("a quiet answer stays open while the conversation log has a step still running", async () => {
    const { adapter } = agy()
    const run = start(adapter, {}, "HANG_BUSY")
    await until(() => run.texts().length > 0)
    await Bun.sleep(1_500)
    expect(run.ended()).toBe(false)
    run.abort.abort()
    await run.done
  }, 20_000)

  test("a turn woken by its subagent's report ends on the conversation log when session/prompt never comes", async () => {
    const { adapter, report } = agy()
    const run = start(adapter, {}, "STUCK")
    await run.paused()
    report()
    await run.done
    expect(run.texts()).toEqual(["STARTED", "\n\nBETA"])
    expect(run.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
    expect(run.events.findLast((event) => event.type === "lifecycle")).toMatchObject({ phase: "terminal", terminalStatus: "completed" })
  }, 20_000)

  test("a stop ends the turn and leaves nothing for the next one", async () => {
    const { adapter } = agy()
    const run = start(adapter)
    await run.paused()
    run.abort.abort()
    await run.done
    const next = start(adapter, { nativeId: run.nativeId() }, "PING")
    await until(() => next.texts().length > 0)
    await Bun.sleep(1_200)
    expect(next.background()).toEqual([])
    next.abort.abort()
    await next.done
  }, 20_000)

  test("does not pause while the agent still writes a tool call after its words", async () => {
    const { adapter, report } = agy()
    const run = start(adapter, {}, "SLOW")
    await until(() => run.texts().includes("Now I edit."))
    await Bun.sleep(3_500)
    expect(run.background().some((event) => event.paused)).toBe(false)
    await run.paused()
    expect(run.texts()).toContain("EDITED")
    report()
    await run.done
  }, 20_000)

  test("conditional schedule watchdog does not block pause or get double-counted, and yields without cancelling", async () => {
    const { adapter, report } = agy()
    const run = start(adapter, {}, "SCHEDULE_WATCHDOG")
    await run.paused()
    expect(run.background().at(-1)).toMatchObject({
      open: 1,
      paused: true,
      tasks: [{ kind: "subagent", title: "Sleep Runner", status: "running" }],
    })
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    const scheduleCancel = run.events.some(
      (event) => event.type === "tool" && event.title === "Run schedule" && event.status === "cancelled",
    )
    expect(scheduleCancel).toBe(false)

    const next = start(adapter, { nativeId: run.nativeId() }, "PING")
    await next.paused()
    report()
    await next.done
    expect(next.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
  }, 20_000)

  test("silent wait after usage_update pauses for subagent without agent_message_chunk", async () => {
    const { adapter, report } = agy()
    const run = start(adapter, {}, "SILENT")
    await run.paused()
    expect(run.texts()).toEqual([])
    expect(run.background().at(-1)).toMatchObject({
      open: 1,
      paused: true,
      tasks: [{ kind: "subagent", title: "Sleep Runner", status: "running" }],
    })
    report()
    await run.done
    expect(run.background().at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
  }, 20_000)

  test("promotes backgrounded run_command to command task, carries cleanly across yield, and reads exitCode", async () => {
    const { adapter, report } = agy()
    const run = start(adapter, {}, "BG_CMD")
    await run.paused()
    expect(run.background().at(-1)).toMatchObject({
      open: 1,
      paused: true,
      tasks: [{ kind: "command", title: "swift test --filter Foo", toolId: expect.any(String), status: "running" }],
    })
    expect(adapter.yieldHeldTurn!("s1")).toBe(true)
    await run.done
    const cmdCancel = run.events.some(
      (event) => event.type === "tool" && event.kind === "execute" && event.status === "cancelled",
    )
    expect(cmdCancel).toBe(false)

    const next = start(adapter, { nativeId: run.nativeId() }, "PING")
    await next.paused()
    report()
    await next.done
    expect(next.background().at(-1)).toMatchObject({
      open: 0,
      tasks: [{ kind: "command", title: "swift test --filter Foo", status: "done", exitCode: 0 }],
    })
  }, 20_000)

  test("foreground run_command emits no background task", async () => {
    const { adapter } = agy()
    const run = start(adapter, {}, "FG_CMD")
    await run.done
    expect(run.background()).toEqual([])
    expect(run.texts()).toEqual(["OK"])
  }, 20_000)

  test("standalone schedule timer is tracked as a command background task and completes", async () => {
    const { adapter, report } = agy()
    const run = start(adapter, {}, "STANDALONE_SCHEDULE")
    await run.paused()
    expect(run.background().at(-1)).toMatchObject({
      open: 1,
      paused: true,
      tasks: [{ kind: "command", title: "Check build", toolId: expect.any(String), status: "running" }],
    })
    report()
    await run.done
    expect(run.background().at(-1)).toMatchObject({
      open: 0,
      tasks: [{ kind: "command", title: "Check build", status: "done" }],
    })
    expect(run.texts()).toEqual(["SCHEDULED", "\n\nFIRED"])
  }, 20_000)

  const encVarint = (value: number): number[] => {
    const bytes: number[] = []
    let v = value
    while (v >= 0x80) {
      bytes.push((v % 128) | 0x80)
      v = Math.floor(v / 128)
    }
    bytes.push(v)
    return bytes
  }
  const pbV = (field: number, value: number) => new Uint8Array([...encVarint(field * 8), ...encVarint(value)])
  const pbB = (field: number, data: Uint8Array | string) => {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data
    return new Uint8Array([...encVarint(field * 8 + 2), ...encVarint(bytes.length), ...bytes])
  }
  const joinPb = (...chunks: Uint8Array[]) => {
    const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0))
    let at = 0
    for (const c of chunks) {
      out.set(c, at)
      at += c.length
    }
    return out
  }
  const stepMeta = (opts: { createdSec?: number; inputTokens?: number; errors?: string[] }) =>
    joinPb(
      ...(opts.createdSec !== undefined ? [pbB(1, pbV(1, opts.createdSec))] : []),
      ...(opts.inputTokens !== undefined ? [pbB(9, pbV(2, opts.inputTokens))] : []),
      ...(opts.errors ?? []).map((err) => pbB(28, pbB(3, err))),
    )
  let syntheticDbMtimeOffsetMs = 0
  const flushAndBumpDbMtime = (db: Database, dbPath: string) => {
    db.run("PRAGMA wal_checkpoint(TRUNCATE)")
    db.close()
    syntheticDbMtimeOffsetMs += 10
    const nextMs = Math.max(Date.now(), statSync(dbPath).mtimeMs) + syntheticDbMtimeOffsetMs
    const ts = new Date(nextMs)
    utimesSync(dbPath, ts, ts)
  }
  const writeStep = (dbPath: string, stepType: number, status: number, metadata?: Uint8Array) => {
    const db = new Database(dbPath)
    db.run("PRAGMA busy_timeout = 2000")
    db.run("INSERT INTO steps (step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?)", [
      stepType,
      status,
      new Uint8Array(12),
      metadata ?? null,
    ])
    const idx = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id
    flushAndBumpDbMtime(db, dbPath)
    return idx
  }
  const updateStep = (dbPath: string, idx: number, status: number, metadata?: Uint8Array) => {
    const db = new Database(dbPath)
    db.run("PRAGMA busy_timeout = 2000")
    if (metadata !== undefined) db.run("UPDATE steps SET status = ?, metadata = ? WHERE idx = ?", [status, metadata, idx])
    else db.run("UPDATE steps SET status = ? WHERE idx = ?", [status, idx])
    flushAndBumpDbMtime(db, dbPath)
  }

  test("silent watcher streams CHECKPOINT compaction running to done with matching id and token counts", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home } = agy({ unansweredPromptCheckMs: 60_000 })
    const run = start(adapter, {}, "SILENT_HUNG")
    await until(() => run.texts().some((text) => text.includes("CUT OFF MID")))
    const dbPath = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)

    const cpIdx = writeStep(dbPath, 23, 2, stepMeta({ createdSec: 1_798_186_587, inputTokens: 614_748 }))
    await until(() => run.events.some((e) => e.type === "compaction" && e.state === "running"), 3_000)
    const started = run.events.find((e): e is Extract<AgentEvent, { type: "compaction" }> => e.type === "compaction" && e.state === "running")!
    expect(started).toMatchObject({
      state: "running",
      trigger: "auto",
      startedAt: 1_798_186_587_000,
      tokensBefore: 614_748,
    })

    updateStep(dbPath, cpIdx, 3)
    writeStep(dbPath, 15, 3, stepMeta({ inputTokens: 36_711 }))
    await until(() => run.events.some((e) => e.type === "compaction" && e.state === "done"), 3_000)
    const ended = run.events.find((e): e is Extract<AgentEvent, { type: "compaction" }> => e.type === "compaction" && e.state === "done")!
    expect(ended).toMatchObject({
      id: started.id,
      state: "done",
      trigger: "auto",
      tokensBefore: 614_748,
      tokensAfter: 36_711,
    })
    run.abort.abort()
    await run.done.catch(() => {})
  }, 20_000)

  test("CallWithRetry mid-compaction emits retry and progressedAt does not wipe it via double-counted CHECKPOINT", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home } = agy({ unansweredPromptCheckMs: 60_000 })
    const identity = { sessionId: "s1", turnId: "t", generation: 0, agentId: "antigravity" }
    const run = start(adapter, {}, "SILENT_HUNG")
    await until(() => run.texts().some((text) => text.includes("CUT OFF MID")))
    const dbPath = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)
    const pid = adapter.processes!()[0]!.pid
    const logDir = join(home, ".gemini/antigravity-cli/log")
    mkdirSync(logDir, { recursive: true })
    const pidLog = join(logDir, `acp-server-20261225_161019-${pid}.log`)
    writeFileSync(pidLog, "")

    // Establish pre-compaction progress baseline.
    expect(await adapter.progressedAt!(identity)).toBeUndefined()
    writeStep(dbPath, 132, 3)
    const baselineAt = await adapter.progressedAt!(identity)
    expect(typeof baselineAt).toBe("number")
    await Bun.sleep(20)

    // Silent watcher emits running compaction and syncs marks so the CHECKPOINT is not double-counted later.
    writeStep(dbPath, 23, 2, stepMeta({ createdSec: 1_798_186_587, inputTokens: 614_748 }))
    await until(() => run.events.some((e) => e.type === "compaction" && e.state === "running"), 3_000)

    // Append a transport-level CallWithRetry line (no ERROR_MESSAGE row in SQLite).
    appendFileSync(
      pidLog,
      'I1225 16:19:00.765108 2848 retry.go:64] CallWithRetry: attempt 1 failed (write: broken pipe), retrying in 1s\n',
    )
    await until(() => run.events.some((e) => e.type === "retry"), 8_000)
    expect(run.events.filter((e) => e.type === "retry")).toEqual([
      { type: "retry", attempt: 1, delayMs: 330_000, reason: "write: broken pipe", preserveQuietSince: true },
    ])

    // Subsequent progressedAt polls must not advance past baselineAt (which would clear the retry banner).
    expect(await adapter.progressedAt!(identity)).toBe(baselineAt)
    await Bun.sleep(20)
    expect(await adapter.progressedAt!(identity)).toBe(baselineAt)
    run.abort.abort()
    await run.done.catch(() => {})
  }, 20_000)

  test("aborting mid-compaction emits closing compaction done event with matching id", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home } = agy({ unansweredPromptCheckMs: 60_000 })
    const run = start(adapter, {}, "SILENT_HUNG")
    await until(() => run.texts().some((text) => text.includes("CUT OFF MID")))
    const dbPath = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)

    writeStep(dbPath, 23, 2, stepMeta({ createdSec: 1_798_186_587, inputTokens: 614_748 }))
    await until(() => run.events.some((e) => e.type === "compaction" && e.state === "running"), 3_000)
    run.abort.abort()
    await run.done.catch(() => {})

    const compactions = run.events.filter((e): e is Extract<AgentEvent, { type: "compaction" }> => e.type === "compaction")
    expect(compactions).toHaveLength(2)
    expect(compactions[0]!.state).toBe("running")
    expect(compactions[1]).toMatchObject({ id: compactions[0]!.id, state: "done", trigger: "auto" })
  }, 20_000)

  test("closes running compaction immediately when ACP thought or message output arrives", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home, report } = agy({ unansweredPromptCheckMs: 60_000 })
    const run = start(adapter, {}, "STUCK")
    await until(() => run.texts().includes("STARTED"))
    const dbPath = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)

    writeStep(dbPath, 23, 2, stepMeta({ createdSec: 1_798_186_587, inputTokens: 614_748 }))
    await adapter.progressedAt!({ sessionId: "s1", turnId: "t", generation: 0, agentId: "antigravity" })
    await until(() => run.events.some((e) => e.type === "compaction" && e.state === "running"), 3_000)
    const started = run.events.find((e): e is Extract<AgentEvent, { type: "compaction" }> => e.type === "compaction" && e.state === "running")!

    // Trigger fake agy to emit "\n\nBETA" without marking step 23 DONE in SQLite.
    report()
    await until(() => run.texts().some((text) => text.includes("BETA")), 5_000)
    const compactions = run.events.filter((e): e is Extract<AgentEvent, { type: "compaction" }> => e.type === "compaction")
    expect(compactions).toHaveLength(2)
    expect(compactions[1]).toMatchObject({ id: started.id, state: "done", trigger: "auto" })
    run.abort.abort()
    await run.done.catch(() => {})
  }, 20_000)

  test("Turn 2 ignores stale completed CHECKPOINT and prior CallWithRetry lines from Turn 1", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home } = agy({ unansweredPromptCheckMs: 60_000 })
    const first = start(adapter, {}, "SILENT_HUNG")
    await until(() => first.texts().some((text) => text.includes("CUT OFF MID")))
    const dbPath = join(home, ".gemini/antigravity-cli/conversations", `${first.nativeId()}.db`)
    const pid = adapter.processes!()[0]!.pid
    const logDir = join(home, ".gemini/antigravity-cli/log")
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      join(logDir, `acp-server-20261225_161019-${pid}.log`),
      "I1225 16:15:00.000000 1 retry.go:64] CallWithRetry: attempt 2 failed (old turn retry), retrying in 2s\n",
    )
    writeStep(dbPath, 23, 3, stepMeta({ inputTokens: 614_748 }))
    first.abort.abort()
    await first.done.catch(() => {})

    const second = start(adapter, { nativeId: first.nativeId() }, "SILENT_HUNG")
    await until(() => second.texts().some((text) => text.includes("CUT OFF MID")))
    await Bun.sleep(200)
    expect(second.events.filter((e) => e.type === "compaction")).toEqual([])
    expect(second.events.filter((e) => e.type === "retry")).toEqual([])
    second.abort.abort()
    await second.done.catch(() => {})
  }, 20_000)

  test("falls back to active-step metadata field 28 retries and skips DONE steps", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home } = agy({ unansweredPromptCheckMs: 60_000 })
    const run = start(adapter, {}, "SILENT_HUNG")
    await until(() => run.texts().some((text) => text.includes("CUT OFF MID")))
    const dbPath = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)

    const prIdx = writeStep(dbPath, 15, 2, stepMeta({ errors: ["stream idle timeout"] }))
    await until(() => run.events.some((e) => e.type === "retry"), 3_000)
    expect(run.events.filter((e) => e.type === "retry")).toEqual([
      { type: "retry", attempt: 1, delayMs: 330_000, preserveQuietSince: true },
    ])
    updateStep(dbPath, prIdx, 3)
    run.abort.abort()
    await run.done.catch(() => {})

    const next = start(adapter, { nativeId: run.nativeId() }, "SILENT_HUNG")
    await until(() => next.texts().some((text) => text.includes("CUT OFF MID")))
    await Bun.sleep(200)
    expect(next.events.filter((e) => e.type === "retry")).toEqual([])
    next.abort.abort()
    await next.done.catch(() => {})
  }, 20_000)

  test("silent watcher skips disk polls while streaming and stops after cleanupTurn", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const pollSpy = spyOn(AntigravityProcessLogReader.prototype, "poll")
    cleanups.push(() => pollSpy.mockRestore())
    const { adapter } = agy({ unansweredPromptCheckMs: 60_000 })
    const run = start(adapter, {}, "FG_CMD")
    await run.done
    const callsAtEnd = pollSpy.mock.calls.length
    expect(callsAtEnd).toBe(0)
    await Bun.sleep(150)
    expect(pollSpy.mock.calls.length).toBe(callsAtEnd)
  }, 20_000)

  test("skips per-PID CallWithRetry polling when multiple sessions share one process", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home } = agy({ sessionProcess: false, unansweredPromptCheckMs: 60_000 }, ["AGY_MULTI_SESSION=1"])
    const run1 = start(adapter, { sessionId: "s1" }, "SILENT_HUNG")
    const run2 = start(adapter, { sessionId: "s2" }, "SILENT_HUNG")
    await until(() => run1.texts().some((text) => text.includes("CUT OFF MID")) && run2.texts().some((text) => text.includes("CUT OFF MID")))
    expect(adapter.processes!().length).toBe(1)
    const pid = adapter.processes!()[0]!.pid
    const logDir = join(home, ".gemini/antigravity-cli/log")
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      join(logDir, `acp-server-20261225_161019-${pid}.log`),
      "I1225 16:19:00.765108 2848 retry.go:64] CallWithRetry: attempt 1 failed (write: broken pipe), retrying in 1s\n",
    )
    await Bun.sleep(250)
    expect(run1.events.filter((e) => e.type === "retry")).toEqual([])
    expect(run2.events.filter((e) => e.type === "retry")).toEqual([])
    run1.abort.abort()
    run2.abort.abort()
    await Promise.all([run1.done.catch(() => {}), run2.done.catch(() => {})])
  }, 20_000)

  test("progressedAt-first poll on retry-induced mark change returns baselineAt instead of wiping retry banner", async () => {
    _setSilentWatchMsForTest([60_000])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home } = agy({ unansweredPromptCheckMs: 60_000 })
    const identity = { sessionId: "s1", turnId: "t", generation: 0, agentId: "antigravity" }
    const run = start(adapter, {}, "SILENT_HUNG")
    await until(() => run.texts().some((text) => text.includes("CUT OFF MID")))
    const dbPath = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)

    expect(await adapter.progressedAt!(identity)).toBeUndefined()
    const prIdx = writeStep(dbPath, 15, 2)
    const baselineAt = await adapter.progressedAt!(identity)
    expect(typeof baselineAt).toBe("number")
    await Bun.sleep(20)

    updateStep(dbPath, prIdx, 2, stepMeta({ errors: ["stream idle timeout"] }))
    const afterRetryAt = await adapter.progressedAt!(identity)
    expect(run.events.filter((e) => e.type === "retry")).toEqual([
      { type: "retry", attempt: 1, delayMs: 330_000, preserveQuietSince: true },
    ])
    expect(afterRetryAt).toBe(baselineAt)
    run.abort.abort()
    await run.done.catch(() => {})
  }, 20_000)

  test("emits CallWithRetry written after per-PID log truncation even when new offset is smaller", async () => {
    _setSilentWatchMsForTest([30, 40, 50])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home } = agy({ unansweredPromptCheckMs: 60_000 })
    const run = start(adapter, {}, "SILENT_HUNG")
    await until(() => run.texts().some((text) => text.includes("CUT OFF MID")))
    const pid = adapter.processes!()[0]!.pid
    const logDir = join(home, ".gemini/antigravity-cli/log")
    mkdirSync(logDir, { recursive: true })
    const pidLog = join(logDir, `acp-server-20261225_161019-${pid}.log`)
    writeFileSync(pidLog, "")

    appendFileSync(
      pidLog,
      `${"z".repeat(400)}\nI1225 16:19:00.000000 1 retry.go:64] CallWithRetry: attempt 1 failed (first pipe), retrying in 1s\n`,
    )
    await until(() => run.events.filter((e) => e.type === "retry").length >= 1, 8_000)

    writeFileSync(
      pidLog,
      "I1225 16:20:00.000000 1 retry.go:64] CallWithRetry: attempt 2 failed (after rotate), retrying in 2s\n",
    )
    await until(() => run.events.some((e) => e.type === "retry" && e.reason === "after rotate"), 8_000)
    expect(run.events.filter((e) => e.type === "retry").at(-1)).toMatchObject({
      type: "retry",
      attempt: 2,
      reason: "after rotate",
      preserveQuietSince: true,
    })
    run.abort.abort()
    await run.done.catch(() => {})
  }, 20_000)

  test("streaming chunk does not trigger ghost retry from same active step metadata field 28", async () => {
    _setSilentWatchMsForTest([60_000])
    cleanups.push(() => _setSilentWatchMsForTest())
    const { adapter, home, report } = agy({ unansweredPromptCheckMs: 60_000 })
    const identity = { sessionId: "s1", turnId: "t", generation: 0, agentId: "antigravity" }
    const run = start(adapter, {}, "STUCK")
    await until(() => run.texts().includes("STARTED"))
    const dbPath = join(home, ".gemini/antigravity-cli/conversations", `${run.nativeId()}.db`)
    const pid = adapter.processes!()[0]!.pid
    const logDir = join(home, ".gemini/antigravity-cli/log")
    mkdirSync(logDir, { recursive: true })
    const pidLog = join(logDir, `acp-server-20261225_161019-${pid}.log`)
    writeFileSync(pidLog, "")
    const prIdx = writeStep(dbPath, 15, 2)
    await adapter.progressedAt!(identity)

    appendFileSync(
      pidLog,
      "I1225 16:19:00.000000 1 retry.go:64] CallWithRetry: attempt 1 failed (transient reset), retrying in 1s\n",
    )
    const deadline = Date.now() + 8_000
    while (!run.events.some((e) => e.type === "retry")) {
      if (Date.now() > deadline) throw new Error("timed out waiting for initial retry")
      await adapter.progressedAt!(identity)
      await Bun.sleep(100)
    }
    expect(run.events.filter((e) => e.type === "retry")).toHaveLength(1)

    // Streaming output arrives, then pauses while the same active step still carries its historical field 28 error.
    report()
    await until(() => run.texts().some((text) => text.includes("BETA")), 5_000)
    updateStep(dbPath, prIdx, 2, stepMeta({ errors: ["transient reset"] }))
    await adapter.progressedAt!(identity)
    expect(run.events.filter((e) => e.type === "retry")).toHaveLength(1)
    run.abort.abort()
    await run.done.catch(() => {})
  }, 20_000)
})

test("late spawn cannot revive a finished child and a reopened run cannot stop the old turn", async () => {
  const conn = {}
  const card = { title: "A", toolId: "item" }
  const children = new CodexChildren(() => ({ sessionId: "s", turnId: "t", generation: 0, agentId: "codex", nativeSessionId: "p" }), () => false, 1000)
  children.started("c", "first")
  children.completed("c", "first", "interrupted")
  children.spawned(conn, "p", "c", card, true)
  children.report("p")
  expect(children.open("p")).toEqual([])
  children.reopened(conn, "p", "c", card)
  expect(children.open("p")[0]?.turnId).toBeUndefined()
  const interrupted: string[] = []
  const stopping = children.stop("p", async (_, __, id) => { interrupted.push(id) })
  children.completed("c", "first", "completed")
  children.started("c", "next")
  expect(await stopping).toBe(true)
  expect(interrupted).toEqual(["next"])
  expect(children.open("p")[0]?.turnId).toBe("next")
})

test.each(["parent first", "child first"])("a reopened Codex generation finishes once (%s)", (order) => {
  const conn = {}
  const owner = { sessionId: "s", turnId: "t", generation: 0, agentId: "codex", nativeSessionId: "p" }
  const children = new CodexChildren(() => owner, () => false, 1000)
  const reports: LeftRunningReport[] = []
  children.sink = (report) => reports.push(report)
  children.spawned(conn, "p", "c", { title: "spawn", toolId: "spawn" }, true)
  children.started("c", "old")
  children.completed("c", "old", "completed")
  const activity = { title: "resume", toolId: "resume" }
  if (order === "parent first") children.reopened(conn, "p", "c", activity)
  children.started("c", "next")
  children.completed("c", "next", "interrupted")
  if (order === "child first") children.reopened(conn, "p", "c", activity)
  children.reopened(conn, "p", "c", activity)
  expect(children.open("p")).toEqual([])
  expect(reports.at(-1)?.tasks[0]?.status).toBe("cancelled")
})
