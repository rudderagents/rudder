import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, spyOn, test } from "bun:test"
import type { AdapterRegistry } from "./adapter"
import { AgentError } from "./adapter/agent-error"
import { createFakeAdapter, FAKE_SPEC } from "./adapter/fake"
import type { AdapterContext, AgentAdapter } from "./adapter/types"
import type { Frame } from "./protocol"
import type { PushPayload } from "./push"
import { type AutoResumeTimings, RESUME_PROMPT, type ServiceHooks, SessionService } from "./session-service"
import { Store } from "./store"
import { scaled } from "./test-support/wait"

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

type Mode = { kind: "auth" } | { kind: "silent" } | { kind: "ok" } | { kind: "limit"; resetIn: number } | { kind: "hold" }

// One fake Claude whose next turns answer, hit a usage limit resetting `resetIn` ms from now, or wait for release
// and then end as the mode then says.
function harness(timings: Partial<AutoResumeTimings> = {}, store = new Store(":memory:"), workspaceRoot?: string, onFrame?: (frame: Frame) => void, handoff?: ServiceHooks["handoff"]) {
  const seen: string[] = []
  const releases: Array<() => void> = []
  const pushes: PushPayload[] = []
  const events: Frame[] = []
  let exited = false
  let active: AdapterContext | undefined
  let mode: Mode = { kind: "ok" }
  const fake = createFakeAdapter({ ...FAKE_SPEC, id: "claude", label: "Claude" })
  const claude: AgentAdapter = {
    ...fake,
    recoveryActivity: () => ({ processExited: exited, openBackground: 0 }),
    reply: async (text: string, ctx: AdapterContext) => {
      exited = false
      active = ctx
      seen.push(text)
      if (mode.kind === "hold") await new Promise<void>((resolve) => releases.push(resolve))
      // Read after the hold: a released turn ends the way the test set it meanwhile.
      const now = mode
      if (now.kind === "auth") throw new AgentError("Sign in", { code: "auth_required" })
      if (now.kind === "silent") { exited = true; return }
      if (now.kind === "limit") {
        ctx.emit({ type: "native", nativeId: ctx.nativeId ?? `native-${ctx.sessionId}` })
        throw new AgentError("usage limit", { code: "usage_limit", resetsAt: Date.now() + now.resetIn })
      }
      await fake.reply("ok", ctx)
      ctx.emit({ type: "lifecycle", phase: "terminal", terminalStatus: "completed", confirmedResult: true })
    },
  }
  // A second agent to switch to (r73 G); it always answers.
  const codexSeen: string[] = []
  const fakeCodex = createFakeAdapter({ ...FAKE_SPEC, id: "codex", label: "Codex" })
  const codex: AgentAdapter = {
    ...fakeCodex,
    reply: async (text: string, ctx: AdapterContext) => {
      codexSeen.push(text)
      return fakeCodex.reply("ok", ctx)
    },
  }
  const registry: AdapterRegistry = {
    get: (id) => (id === "claude" ? claude : id === "codex" ? codex : undefined),
    list: () => [claude, codex],
  }
  const service = new SessionService(store, registry, (frame) => { events.push(frame); onFrame?.(frame) }, {
    push: (payload) => pushes.push(payload), workspaceRoot, handoff, eventCursor: () => events.length,
    autoResume: { jitterMs: 0, restartDelayMs: 20, ...timings },
  })
  const idle = (id: string) =>
    events.filter((event) => {
      const payload = (event.payload ?? {}) as Record<string, unknown>
      return event.name === "agent.status" && payload.sessionId === id && payload.status === "idle"
    }).length
  const send = async (id: string, text: string) => {
    const before = idle(id)
    const sent = await service.invoke("message.send", { sessionId: id, text }, crypto.randomUUID())
    expect(sent.error).toBeUndefined()
    if (mode.kind !== "hold") await waitFor(() => idle(id) > before)
  }
  const resumes = (origin = "auto_resume") =>
    store.listMessages(store.listSessions()[0]?.id ?? "", { limit: 100 })
      .filter((message) => message.role === "user" && JSON.parse(message.payload ?? "{}").origin === origin).length
  return {
    emit: (event: Parameters<AdapterContext["emit"]>[0]) => active!.emit(event),
    claude, codex, store, service, seen, codexSeen, pushes, events, send, idle, resumes,
    setMode: (next: Mode) => {
      mode = next
    },
    release: () => releases.shift()?.(),
  }
}

async function fireAtReset(h: ReturnType<typeof harness>, id: string, turnId: string) {
  const now = spyOn(Date, "now").mockReturnValue(h.store.getLimitResume(id)!.resets_at + 1)
  try {
    await h.service["fireLimitResume"](id, turnId)
  } finally {
    now.mockRestore()
  }
}

describe("continuing after a usage limit resets (r73 A)", () => {
  test("defaults to off on a fresh daemon and does not arm limit resume", async () => {
    const h = harness()
    expect(h.service.machine()).toMatchObject({ autoResumeLimits: false, continueAfterRestart: false })
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 60 })
    await h.send(id, "first")
    expect(h.store.getLimitResume(id)).toBeNull()
    h.setMode({ kind: "ok" })
    await Bun.sleep(120)
    expect(h.seen).toEqual(["first"])
  })

  test("continues once at the reset, tells the phone, and lets the paused queue go", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "hold" })
    await h.send(id, "first")
    await h.send(id, "queued")
    h.setMode({ kind: "limit", resetIn: 80 })
    h.release()
    await waitFor(() => h.store.getLimitResume(id) !== null)
    const upsert = h.events.findLast((event) => event.name === "session.upsert" && (event.payload as { id?: string }).id === id)
    expect((upsert?.payload as { autoResumeAt?: number } | undefined)?.autoResumeAt).toBe(h.store.getLimitResume(id)?.resets_at)
    h.setMode({ kind: "ok" })
    await waitFor(() => h.seen.length === 3)
    expect(h.seen).toEqual(["first", RESUME_PROMPT, "queued"])
    expect(h.resumes()).toBe(1)
    expect(h.store.getLimitResume(id)).toBeNull()
    expect(h.pushes.filter((push) => push.kind === "resumed")).toEqual([
      expect.objectContaining({ kind: "resumed", resume: "limit", sessionId: id }),
    ])
    await Bun.sleep(100)
    expect(h.seen.length).toBe(3)
  })

  test("a temporary failed prompt write keeps the usage-limit task for retry", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 60_000 })
    await h.send(id, "first")
    const pending = h.store.getLimitResume(id)!
    h.store.db.exec(`CREATE TRIGGER test_limit_resume_failure BEFORE INSERT ON messages
      WHEN json_extract(NEW.payload, '$.origin') = 'auto_resume'
      BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`)
    await fireAtReset(h, id, pending.turn_id)
    expect(h.store.getLimitResume(id)?.turn_id).toBe(pending.turn_id)
    expect(h.resumes()).toBe(0)
    h.store.db.exec("DROP TRIGGER test_limit_resume_failure")
    h.setMode({ kind: "ok" })
    await fireAtReset(h, id, pending.turn_id)
    expect(h.store.getLimitResume(id)).toBeNull()
    expect(h.resumes()).toBe(1)
    await h.service.shutdown()
  })

  test("a message sent by hand meanwhile replaces the resume", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 60 })
    await h.send(id, "first")
    expect(h.store.getLimitResume(id)).not.toBeNull()
    h.setMode({ kind: "ok" })
    await h.send(id, "by hand")
    expect(h.store.getLimitResume(id)).toBeNull()
    await Bun.sleep(120)
    expect(h.seen).toEqual(["first", "by hand"])
  })

  test("off in settings: nothing waits, and turning it off drops what was waiting", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 60 })
    await h.send(id, "first")
    expect(h.store.getLimitResume(id)).not.toBeNull()
    const patched = await h.service.invoke("machine.patch", { autoResumeLimits: false }, crypto.randomUUID())
    expect((patched.result as { machine: { autoResumeLimits: boolean } }).machine.autoResumeLimits).toBe(false)
    expect(h.store.getLimitResume(id)).toBeNull()
    await h.send(id, "again")
    expect(h.store.getLimitResume(id)).toBeNull()
    h.setMode({ kind: "ok" })
    await Bun.sleep(120)
    expect(h.seen).toEqual(["first", "again"])
  })

  test("a restart picks the wait up from the table", async () => {
    const store = new Store(":memory:")
    store.setMeta("auto_resume_limits", "1")
    const before = harness({}, store)
    const id = store.createSession({ agent: "claude" }).id
    before.setMode({ kind: "limit", resetIn: 150 })
    await before.send(id, "first")
    await before.service.shutdown(0)
    const after = harness({}, store)
    await waitFor(() => after.seen.length === 1)
    expect(after.seen).toEqual([RESUME_PROMPT])
    expect(before.seen).toEqual(["first"])
  })

  test("a reset more than 24 hours away is given up", async () => {
    const h = harness({ maxArmMs: 100 })
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 500 })
    await h.send(id, "first")
    expect(h.store.getLimitResume(id)).toBeNull()
    // A stored row past the cap (an older rudderd, a changed clock) is dropped when armed after a restart.
    h.store.setLimitResume(id, h.store.listLatestTurns()[0]!.id, Date.now() + 500)
    await h.service.shutdown(0)
    harness({ maxArmMs: 100 }, h.store)
    expect(h.store.getLimitResume(id)).toBeNull()
  })

  test("a corrected reset outside the automatic window removes the earlier timer", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "hold" })
    await h.send(id, "first")
    await waitFor(() => h.seen.length === 1)
    const turnId = h.store.latestVisibleTurn(id)!.id
    h.service.observeTurnLimit(id, turnId, Date.now() + 60_000)
    expect(h.store.getLimitResume(id)).not.toBeNull()
    h.service.observeTurnLimit(id, turnId, Date.now() + 2 * 86_400_000)
    expect(h.store.getLimitResume(id)).toBeNull()
    expect(h.store.currentTurnLimit(id)?.reservation).toBe("none")
    h.setMode({ kind: "silent" })
    h.release()
    await h.service.shutdown()
  })

  test("a manual reservation beyond the timer range survives restart and can be cancelled or dispatched exactly at reset", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 40 * 86_400_000 })
    await h.send(id, "first")
    const turnId = h.store.latestVisibleTurn(id)!.id
    const patch = (service: SessionService, cancel: boolean) => service.invoke("session.autoResume", { id, turnId, cancel }, "phone")
    const timers = spyOn(globalThis, "setTimeout")
    try {
      expect((await patch(h.service, false)).result).toMatchObject({ armed: true })
      expect(timers.mock.calls.some((call) => call[1] === 2_147_483_647)).toBe(true)
    } finally {
      timers.mockRestore()
    }
    const row = h.store.getLimitResume(id)!
    await h.service.shutdown(0)
    const after = harness({}, h.store)
    expect(h.store.getLimitResume(id)).toEqual(row)
    expect((await patch(after.service, true)).result).toMatchObject({ cancelled: true })
    expect(h.store.getLimitResume(id)).toBeNull()
    expect((await patch(after.service, false)).result).toMatchObject({ armed: true })
    const now = spyOn(Date, "now").mockReturnValue(row.resets_at - 1)
    try {
      await after.service["fireLimitResume"](id, turnId)
      expect(after.resumes()).toBe(0)
      now.mockReturnValue(row.resets_at)
      await after.service["fireLimitResume"](id, turnId)
      expect(after.resumes()).toBe(1)
      expect(h.store.getLimitResume(id)).toBeNull()
    } finally {
      now.mockRestore()
      await after.service.shutdown()
    }
  })

  test("cancel from the phone stops the resume", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 60 })
    await h.send(id, "first")
    const cancelled = await h.service.invoke("session.autoResume", { id, cancel: true }, crypto.randomUUID())
    expect(cancelled.result).toEqual(expect.objectContaining({ ok: true, cancelled: true }))
    expect((cancelled.result as { session: { autoResumeAt?: number } }).session.autoResumeAt).toBeUndefined()
    h.setMode({ kind: "ok" })
    await Bun.sleep(120)
    expect(h.seen).toEqual(["first"])
  })

  test("rewinding drops a paused queue: it was written against the turns removed", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "hold" })
    await h.send(id, "first")
    const request = { sessionId: id, text: "queued", clientMessageId: "12121212-1212-4212-8212-121212121212" }
    expect((await h.service.invoke("message.send", request, crypto.randomUUID())).result).toHaveProperty("queued")
    h.setMode({ kind: "limit", resetIn: 60_000 })
    h.release()
    await waitFor(() => h.store.getLimitResume(id) !== null)
    const before = h.events.length
    const rewound = await h.service.invoke("session.rewind", { id, seq: 1 }, crypto.randomUUID())
    expect(rewound.error).toBeUndefined()
    const listed = await h.service.invoke("queue.list", { sessionId: id }, crypto.randomUUID())
    expect((listed.result as { items: unknown[] }).items).toEqual([])
    const frames = h.events.slice(before).filter((event) => event.name === "queue.upsert")
    expect(frames.map((event) => (event.payload as { items: unknown[] }).items)).toContainEqual([])
    const retried = await h.service.invoke("message.send", request, crypto.randomUUID())
    expect((retried.result as { cancelled?: boolean }).cancelled).toBe(true)
    h.setMode({ kind: "ok" })
    await h.send(id, "after")
    await Bun.sleep(60)
    expect(h.seen).toHaveLength(2)
    expect(h.seen[1]?.endsWith("after")).toBe(true)
    expect(h.seen.some((text) => text.includes("queued"))).toBe(false)
  })
})

describe("turning the resume back on from the phone (r73 A 恢复)", () => {
  test("cancel then re-arm: the resume waits again and runs at the reset", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 80 })
    await h.send(id, "first")
    const resetsAt = h.store.getLimitResume(id)?.resets_at
    await h.service.invoke("session.autoResume", { id, cancel: true }, crypto.randomUUID())
    expect(h.store.getLimitResume(id)).toBeNull()
    const armed = await h.service.invoke("session.autoResume", { id, cancel: false }, crypto.randomUUID())
    expect(armed.result).toEqual(expect.objectContaining({ ok: true, armed: true }))
    expect((armed.result as { session: { autoResumeAt?: number } }).session.autoResumeAt).toBe(resetsAt)
    const upsert = h.events.findLast((event) => event.name === "session.upsert" && (event.payload as { id?: string }).id === id)
    expect((upsert?.payload as { autoResumeAt?: number } | undefined)?.autoResumeAt).toBe(resetsAt)
    h.setMode({ kind: "ok" })
    await waitFor(() => h.seen.length === 2)
    expect(h.seen).toEqual(["first", RESUME_PROMPT])
    expect(h.resumes()).toBe(1)
  })

  test("nothing to arm: setting off, reset passed, or the last turn did not stop at a limit", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    await h.send(id, "fine")
    const notFailed = await h.service.invoke("session.autoResume", { id, cancel: false }, crypto.randomUUID())
    expect(notFailed.result).toEqual(expect.objectContaining({ ok: true, armed: false }))

    h.setMode({ kind: "limit", resetIn: 60 })
    await h.send(id, "limited")
    await h.service.invoke("session.autoResume", { id, cancel: true }, crypto.randomUUID())
    await h.service.invoke("machine.patch", { autoResumeLimits: false }, crypto.randomUUID())
    const off = await h.service.invoke("session.autoResume", { id, cancel: false }, crypto.randomUUID())
    expect(off.result).toEqual(expect.objectContaining({ ok: true, armed: false }))
    expect(h.store.getLimitResume(id)).toBeNull()

    await h.service.invoke("machine.patch", { autoResumeLimits: true }, crypto.randomUUID())
    await Bun.sleep(80)
    const passed = await h.service.invoke("session.autoResume", { id, cancel: false }, crypto.randomUUID())
    expect(passed.result).toEqual(expect.objectContaining({ ok: true, armed: false }))
    expect(h.seen).toEqual(["fine", "limited"])

    const bad = await h.service.invoke("session.autoResume", { id }, crypto.randomUUID())
    expect(bad.error?.code).toBe("invalid")
  })
})

describe("carrying on with a fallback agent (r73 G)", () => {
  test("switching drops the wait; an empty fallback_resume send gives the new agent the resume prompt", async () => {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 60 })
    await h.send(id, "first")
    expect(h.store.getLimitResume(id)).not.toBeNull()
    const switched = await h.service.invoke("session.switchAgent", { id, agent: "codex", model: "" }, crypto.randomUUID())
    expect(switched.error).toBeUndefined()
    expect(h.store.getLimitResume(id)).toBeNull()
    const notice = h.events.findLast((event) => event.name === "message.append")?.payload as { agentSwitch?: unknown }
    expect(notice.agentSwitch).toEqual({ from: { agent: "claude", model: "" }, to: { agent: "codex", model: "" } })

    const before = h.idle(id)
    const sent = await h.service.invoke("message.send", { sessionId: id, text: "", origin: "fallback_resume" }, crypto.randomUUID())
    expect(sent.error).toBeUndefined()
    await waitFor(() => h.idle(id) > before)
    expect(h.codexSeen).toEqual([expect.stringContaining(RESUME_PROMPT)])
    expect(h.resumes("fallback_resume")).toBe(1)
    const appended = h.events.filter((event) => event.name === "message.append").map((event) => event.payload as { role?: string; origin?: string })
    expect(appended.findLast((message) => message.role === "user")?.origin).toBe("fallback_resume")
    await Bun.sleep(100)
    expect(h.seen).toEqual(["first"])
  })

  test("switchAgent {resume: true} marks the notice and sends the continuation itself (r72 App)", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 60 })
    await h.send(id, "first")
    const before = h.idle(id)
    const switched = await h.service.invoke("session.switchAgent", { id, agent: "codex", model: "", resume: true }, crypto.randomUUID())
    expect(switched.error).toBeUndefined()
    expect(switched.result).toEqual(expect.objectContaining({ resumed: true }))
    expect(h.store.getLimitResume(id)).toBeNull()
    await waitFor(() => h.idle(id) > before)
    expect(h.codexSeen).toEqual([expect.stringContaining(RESUME_PROMPT)])
    expect(h.resumes("fallback_resume")).toBe(1)

    // The notice (already `resume: true`) reaches the phone before the continuation message does.
    const appended = h.events.filter((event) => event.name === "message.append").map((event) => event.payload as {
      role?: string; origin?: string; agentSwitch?: unknown
    })
    const noticeAt = appended.findIndex((message) => message.agentSwitch !== undefined)
    const resumeAt = appended.findIndex((message) => message.origin === "fallback_resume")
    expect(appended[noticeAt]?.agentSwitch).toEqual({ from: { agent: "claude", model: "" }, to: { agent: "codex", model: "" }, resume: true })
    expect(resumeAt).toBeGreaterThan(noticeAt)

    // History pages carry the same flag.
    const listed = await h.service.invoke("session.get", { id, markRead: false }, crypto.randomUUID())
    const rows = (listed.result as { messages: { agentSwitch?: { resume?: boolean } }[] }).messages
    expect(rows.find((message) => message.agentSwitch)?.agentSwitch?.resume).toBe(true)
  })

  test("a plain switch has no resume flag; a refused resume switch sends nothing", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "claude" }).id
    await h.send(id, "first")
    h.setMode({ kind: "hold" })
    await h.send(id, "long job")
    await waitFor(() => h.seen.length === 2)
    const refused = await h.service.invoke("session.switchAgent", { id, agent: "codex", model: "", resume: true }, crypto.randomUUID())
    expect(refused.error?.code).toBe("busy")
    expect(h.resumes("fallback_resume")).toBe(0)
    expect(h.codexSeen).toEqual([])
  })
})

describe("continuing after rudderd restarts (r73 B)", () => {
  async function cutShort(timings: Partial<AutoResumeTimings> = {}) {
    const store = new Store(":memory:")
    const before = harness(timings, store)
    const id = store.createSession({ agent: "claude" }).id
    await before.send(id, "warm up")
    expect(store.getSession(id)?.native_id).not.toBeNull()
    before.setMode({ kind: "hold" })
    await before.send(id, "long job")
    await waitFor(() => before.seen.length === 2)
    return { store, id, before }
  }

  test("a turn the restart cut short is continued once when enabled", async () => {
    const { store } = await cutShort()
    store.setMeta("continue_after_restart", "1")
    const after = harness({}, store)
    await waitFor(() => after.seen.length === 1)
    expect(after.seen).toEqual([RESUME_PROMPT])
    expect(after.resumes("restart_resume")).toBe(1)
    await Bun.sleep(80)
    expect(after.seen.length).toBe(1)
  })

  test("off by default and off in settings: not continued", async () => {
    const { store } = await cutShort()
    const defaultOff = harness({}, store)
    await Bun.sleep(80)
    expect(defaultOff.seen).toEqual([])
    expect((defaultOff.service.machine() as { continueAfterRestart: boolean }).continueAfterRestart).toBe(false)

    store.setMeta("continue_after_restart", "0")
    const explicitOff = harness({}, store)
    await Bun.sleep(80)
    expect(explicitOff.seen).toEqual([])
    expect((explicitOff.service.machine() as { continueAfterRestart: boolean }).continueAfterRestart).toBe(false)
  })

  test("cut short longer ago than the window: not continued", async () => {
    const { store } = await cutShort()
    store.setMeta("continue_after_restart", "1")
    await Bun.sleep(30)
    const after = harness({ restartWindowMs: 10 }, store)
    await Bun.sleep(80)
    expect(after.seen).toEqual([])
  })

  test("no agent-native session to go back to: not continued", async () => {
    const { store, id } = await cutShort()
    store.setMeta("continue_after_restart", "1")
    store.patchSession(id, { nativeId: null })
    const after = harness({}, store)
    await Bun.sleep(80)
    expect(after.seen).toEqual([])
  })
})

test("observed and terminal limits update one row across incremental and snapshot sync", async () => {
  const h = harness()
  const id = h.store.createSession({ agent: "claude" }).id
  h.setMode({ kind: "hold" })
  await h.send(id, "first")
  await waitFor(() => h.seen.length === 1)
  const turn = h.store.latestVisibleTurn(id)!
  await h.emit({ type: "text", id: "work", text: "Processed the input." })
  await h.emit({ type: "usage_limit_observed" })
  await h.emit({ type: "usage_limit_observed" })
  const rows = () => h.store.listMessages(id).filter(row => JSON.parse(row.payload ?? "{}").limitRecovery)
  expect(rows()).toHaveLength(1)
  const first = rows()[0]!
  expect(first.kind).toBe("text")
  expect(h.store.getTurn(turn.id)?.phase).toBe("running")
  const event = h.events.findLast(frame => frame.name === "message.append")!
  expect(event.payload).toMatchObject({ id: first.id, kind: "text", text: first.text })
  expect(JSON.parse(JSON.stringify(event.payload))).not.toHaveProperty("error")
  const open = await h.service.invoke("session.get", { id }, "legacy")
  expect(open.result).toMatchObject({ messages: expect.arrayContaining([event.payload]) })
  h.setMode({ kind: "limit", resetIn: 1000 })
  h.release()
  await waitFor(() => h.idle(id) > 0)
  expect(rows()).toHaveLength(1)
  expect(rows()[0]).toMatchObject({ id: first.id, seq: first.seq, kind: "error" })
  expect(rows()[0]!.rev!).toBeGreaterThan(first.rev!)
  const snapshot = await h.service.invoke("session.get", { id }, "phone")
  expect(snapshot.result).toMatchObject({ session: { limitRecovery: { turnId: turn.id } }, messages: expect.arrayContaining([expect.objectContaining({ id: first.id, error: { code: "usage_limit", resetsAt: expect.any(Number) } })]) })
})

test("only explicit pre-send rejection permits resend and subsequent work promotes it", async () => {
  const h = harness()
  const id = h.store.createSession({ agent: "claude" }).id
  h.setMode({ kind: "hold" })
  await h.send(id, "first")
  await waitFor(() => h.seen.length === 1)
  const turn = h.store.latestVisibleTurn(id)!
  h.service.observeTurnLimit(id, turn.id, undefined, "rejected_before_send")
  expect(h.store.currentTurnLimit(id)?.action).toBe("resend")
  await h.emit({ type: "text", id: "worked", text: "Processed." })
  h.service.observeTurnLimit(id, turn.id, undefined, "rejected_before_send")
  expect(h.store.currentTurnLimit(id)?.action).toBe("continue")
  h.setMode({ kind: "ok" })
  h.release()
  await waitFor(() => h.idle(id) > 0)
})

for (const backgroundFirst of [true, false]) {
  test(`background activity ${backgroundFirst ? "before" : "after"} rejection requires continuation without advancing the turn`, async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "hold" })
    await h.send(id, "first")
    await waitFor(() => h.seen.length === 1)
    const turn = h.store.latestVisibleTurn(id)!
    const background = () => h.emit({ type: "background", open: 1, tasks: [], paused: false })
    if (backgroundFirst) await background()
    h.service.observeTurnLimit(id, turn.id, undefined, "rejected_before_send")
    if (!backgroundFirst) {
      expect(h.store.currentTurnLimit(id)?.action).toBe("resend")
      await background()
    }
    expect(h.store.currentTurnLimit(id)?.action).toBe("continue")
    expect(h.store.getTurn(turn.id)?.phase).toBe(turn.phase)
    await h.emit({ type: "background", open: 0, tasks: [], paused: false })
    h.setMode({ kind: "ok" })
    h.release()
    await waitFor(() => h.idle(id) > 0)
  })
}

test("an explicit turn reservation waits for resultless completion, even with automation off", async () => {
  const h = harness()
  const id = h.store.createSession({ agent: "claude" }).id
  h.setMode({ kind: "hold" })
  await h.send(id, "first")
  await waitFor(() => h.seen.length === 1)
  const turnId = h.store.listLatestTurns()[0]!.id
  h.service.observeTurnLimit(id, turnId)
  const cardId = h.store.latestVisibleTurn(id)!.limit_message_id
  expect(cardId).toBeTruthy()
  h.service.observeTurnLimit(id, turnId, Date.now() + 30)
  expect(h.store.latestVisibleTurn(id)!.limit_message_id).toBe(cardId)
  const reserve = () => h.service.invoke("session.autoResume", { id, turnId, cancel: false }, crypto.randomUUID())
  await Promise.all([reserve(), reserve()])
  expect(h.store.currentTurnLimit(id)?.reservation).toBe("armed")
  await Bun.sleep(45)
  expect(h.resumes()).toBe(0)
  h.setMode({ kind: "silent" })
  h.release()
  await waitFor(() => h.resumes() === 1)
  expect(h.seen).toEqual(["first", RESUME_PROMPT])
  await h.service.shutdown()
  const after = harness({}, h.store)
  expect(after.store.getLimitResume(id)).toBeNull()
  expect(after.resumes()).toBe(1)
  await after.service.shutdown()
})

test("two background tasks retain a due reservation until both settle", async () => {
  const h = harness()
  h.store.setMeta("auto_resume_limits", "1")
  const id = h.store.createSession({ agent: "claude" }).id
  h.setMode({ kind: "hold" })
  await h.send(id, "first")
  await waitFor(() => h.seen.length === 1)
  const turn = h.store.latestVisibleTurn(id)!
  await h.emit({ type: "background", open: 2, tasks: [], paused: true })
  h.service.observeTurnLimit(id, turn.id, Date.now() - 10)
  await h.service.invoke("session.autoResume", { id, turnId: turn.id, cancel: false }, "phone")
  h.setMode({ kind: "silent" })
  h.release()
  await Bun.sleep(15)
  expect(h.store.latestVisibleTurn(id)?.phase).not.toBe("failed")
  expect(h.resumes()).toBe(0)
  await h.emit({ type: "background", open: 1, tasks: [], paused: true })
  expect(h.resumes()).toBe(0)
  await h.emit({ type: "background", open: 0, tasks: [], paused: false })
  await waitFor(() => h.resumes() === 1)
  expect(h.seen).toEqual(["first", RESUME_PROMPT])
  await h.service.shutdown()
})

test("confirmed completion, a stale device, and an unknown reset cannot schedule a duplicate", async () => {
  const h = harness()
  const id = h.store.createSession({ agent: "claude" }).id
  h.setMode({ kind: "hold" })
  await h.send(id, "first")
  await waitFor(() => h.seen.length === 1)
  const turn = h.store.latestVisibleTurn(id)!
  const patch = (turnId: string, cancel: boolean) => h.service.invoke("session.autoResume", { id, turnId, cancel }, "phone")
  h.service.observeTurnLimit(id, turn.id)
  expect((await patch(turn.id, false)).result).toMatchObject({ armed: false })
  h.service.observeTurnLimit(id, turn.id, Date.now() + 20)
  expect((await patch(turn.id, false)).result).toMatchObject({ armed: true })
  expect((await patch("obsolete", true)).result).toMatchObject({ cancelled: false, session: { limitRecovery: { reservation: "armed" } } })
  h.setMode({ kind: "silent" })
  await h.emit({ type: "lifecycle", phase: "terminal", terminalStatus: "completed", confirmedResult: true })
  h.release()
  await waitFor(() => h.idle(id) > 0)
  expect(h.store.getLimitResume(id)).toBeNull()
  expect((await patch(turn.id, false)).result).toMatchObject({ armed: false })
  expect(h.resumes()).toBe(0)
  await h.service.shutdown()
})

test("resend preserves the original attachment and atomically consumes a unique send identity", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-limit-replay-")))
  const h = harness({}, undefined, cwd)
  try {
    const id = h.store.createSession({ agent: "claude", cwd }).id
    const file = await h.service.uploadAttachment(id, "note.txt", new TextEncoder().encode("hello"))
    h.setMode({ kind: "hold" })
    await h.service.invoke("message.send", { sessionId: id, text: "entire prompt", attachments: [file.id] }, "phone")
    await waitFor(() => h.seen.length === 1)
    const turn = h.store.latestVisibleTurn(id)!
    h.service.observeTurnLimit(id, turn.id, Date.now() + 60_000, "rejected_before_send")
    const patch = (cancel: boolean) => h.service.invoke("session.autoResume", { id, turnId: turn.id, cancel }, "phone")
    await patch(false)
    h.setMode({ kind: "silent" })
    h.release()
    await waitFor(() => h.idle(id) > 0)
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 60_001)
    const cancelled = h.service["fireLimitResume"](id, turn.id)
    await patch(true)
    await cancelled
    expect(h.resumes()).toBe(0)
    await patch(false)
    await Promise.all([h.service["fireLimitResume"](id, turn.id), h.service["fireLimitResume"](id, turn.id)])
    clock.mockRestore()
    await waitFor(() => h.seen.length === 2)
    expect(h.seen[1]).toBe(h.seen[0]!)
    const receipt = h.store.db.query("SELECT result FROM message_sends WHERE client_message_id = ?").all(`limit-recovery/${turn.id}`) as { result: string }[]
    expect(receipt).toHaveLength(1)
    expect(JSON.parse(receipt[0]!.result)).toMatchObject({ message: { text: "entire prompt", attachments: [{ id: file.id }] } })
    expect(h.store.getLimitResume(id)).toBeNull()
  } finally {
    await h.service.shutdown()
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("restarting before claim, after durable claim, and after agent delivery never duplicates recovery", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rudder-limit-crash-")))
  const store = new Store(":memory:")
  store.setMeta("auto_resume_limits", "1")
  store.setMeta("continue_after_restart", "1")
  const id = store.createSession({ agent: "claude" }).id
  const snapshot = (name: string) => writeFileSync(join(dir, name), store.db.serialize())
  const before = harness({}, store, undefined, frame => {
    if (frame.name === "message.append" && (frame.payload as { origin?: string }).origin === "auto_resume") snapshot("committed")
  })
  try {
    before.setMode({ kind: "limit", resetIn: 60_000 })
    await before.send(id, "first")
    const pending = store.getLimitResume(id)!
    snapshot("unclaimed")
    before.setMode({ kind: "hold" })
    await fireAtReset(before, id, pending.turn_id)
    await waitFor(() => before.seen.length === 2)
    snapshot("delivered")
    for (const stage of ["unclaimed", "committed", "delivered"]) {
      const restored = new Store(join(dir, stage))
      const clock = spyOn(Date, "now").mockReturnValue(pending.resets_at + 100)
      try {
        const after = harness({}, restored)
        await Bun.sleep(50)
        expect(after.seen).toEqual(stage === "delivered" ? [] : [RESUME_PROMPT])
        expect(after.resumes()).toBe(1)
        if (stage === "delivered") expect(restored.latestVisibleTurn(id)?.outcome).toContain("delivery unconfirmed")
        await after.service.shutdown()
      } finally {
        clock.mockRestore()
        restored.db.close()
      }
    }
  } finally {
    before.setMode({ kind: "silent" })
    before.release()
    await before.service.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const action of ["stop", "archive"] as const) {
  test(`${action} invalidates an active reservation before the final adapter event`, async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "hold" })
    await h.send(id, "first")
    await waitFor(() => h.seen.length === 1)
    const turn = h.store.latestVisibleTurn(id)!
    h.service.observeTurnLimit(id, turn.id, Date.now() + 60_000)
    const patch = await h.service.invoke("session.autoResume", { id, turnId: turn.id, cancel: false }, "phone")
    expect(patch.result).toMatchObject({ armed: true })
    const result = action === "stop"
      ? await h.service.invoke("message.steer", { sessionId: id, action: "cancel", expectedTurnId: turn.id }, "phone")
      : await h.service.invoke("session.patch", { id, archived: true }, "phone")
    expect(result.error).toBeUndefined()
    expect(h.store.getLimitResume(id)).toBeNull()
    h.setMode({ kind: "silent" })
    h.release()
    await waitFor(() => h.store.latestVisibleTurn(id)?.phase === (action === "stop" ? "interrupted" : "failed"))
    expect(h.resumes()).toBe(0)
    expect(h.store.getLimitResume(id)).toBeNull()
    await h.service.shutdown()
  })
}

test("a missing terminal needs positive exit evidence for the current execution and zero background tasks", async () => {
  const h = harness()
  const id = h.store.createSession({ agent: "claude" }).id
  h.setMode({ kind: "hold" })
  await h.send(id, "first")
  await waitFor(() => h.seen.length === 1)
  const turn = h.store.latestVisibleTurn(id)!
  h.service.observeTurnLimit(id, turn.id, Date.now() + 60_000)
  await h.service.invoke("session.autoResume", { id, turnId: turn.id, cancel: false }, "phone")
  let activity: ReturnType<NonNullable<AgentAdapter["recoveryActivity"]>>
  h.claude.recoveryActivity = identity => {
    expect(identity.turnId).toBe(turn.id)
    return activity
  }
  h.setMode({ kind: "silent" })
  h.release()
  await Bun.sleep(10)
  for (activity of [undefined, { processExited: false, openBackground: 0 }, { processExited: true, openBackground: 2 }]) {
    await fireAtReset(h, id, turn.id)
    expect(h.resumes()).toBe(0)
    expect(h.store.latestVisibleTurn(id)?.phase).not.toBe("failed")
  }
  activity = { processExited: true, openBackground: 0 }
  await fireAtReset(h, id, turn.id)
  await waitFor(() => h.store.latestVisibleTurn(id)?.phase === "failed")
  h.setMode({ kind: "silent" })
  h.release()
  await fireAtReset(h, id, turn.id)
  await waitFor(() => h.seen.length === 2)
  expect(h.resumes()).toBe(1)
  await h.service.shutdown()
})

test("old re-arm requests reuse a pre-migration error card with no turn link", async () => {
  const h = harness()
  const id = h.store.createSession({ agent: "claude" }).id
  h.setMode({ kind: "limit", resetIn: 60_000 })
  await h.send(id, "old prompt")
  const turn = h.store.latestVisibleTurn(id)!
  h.store.db.query("UPDATE session_turns SET limit_message_id = NULL WHERE id = ?").run(turn.id)
  h.store.db.query("UPDATE messages SET turn_id = NULL, payload = json_remove(payload, '$.limitRecovery') WHERE id = ?").run(turn.limit_message_id!)
  h.store.setMeta("auto_resume_limits", "1")
  const request = await h.service.invoke("session.autoResume", { id, cancel: false }, "legacy")
  expect(request.result).toMatchObject({ armed: true, session: { limitRecovery: { reservation: "armed", action: "continue" } } })
  expect(h.store.latestVisibleTurn(id)?.limit_message_id).toBe(turn.limit_message_id)
  h.setMode({ kind: "silent" })
  await fireAtReset(h, id, turn.id)
  expect(h.resumes()).toBe(1)
  await h.service.shutdown()
})

test("a user can stop an unresolved resultless return even without an armed timer", async () => {
  const h = harness()
  const id = h.store.createSession({ agent: "claude" }).id
  h.setMode({ kind: "hold" })
  await h.send(id, "first")
  await waitFor(() => h.seen.length === 1)
  const turn = h.store.latestVisibleTurn(id)!
  h.service.observeTurnLimit(id, turn.id)
  h.claude.recoveryActivity = () => undefined
  await h.emit({ type: "lifecycle", phase: "terminal", terminalStatus: "completed" })
  h.setMode({ kind: "silent" })
  h.release()
  await Bun.sleep(10)
  expect(h.store.latestVisibleTurn(id)?.phase).toBe(turn.phase)
  const stopped = await h.service.invoke("message.steer", { sessionId: id, action: "cancel", expectedTurnId: turn.id }, "phone")
  expect(stopped.result).toMatchObject({ ok: true })
  await waitFor(() => h.store.latestVisibleTurn(id)?.phase === "interrupted")
  expect(h.resumes()).toBe(0)
  await h.service.shutdown()
})

for (const initial of ["manual", "promoted", "automatic", "legacy"] as const) {
  test(`positive jitter applies the correct due time for ${initial} reservations`, async () => {
    const jitterMs = 60_000
    const h = harness({ jitterMs })
    const id = h.store.createSession({ agent: "claude" }).id
    if (initial !== "manual") h.store.setMeta("auto_resume_limits", "1")
    h.setMode({ kind: "limit", resetIn: 150 })
    await h.send(id, "first")
    const limit = h.store.currentTurnLimit(id)!
    const resetsAt = limit.resetsAt!
    h.setMode({ kind: "silent" })
    try {
      const automatic = initial === "automatic" || initial === "legacy"
      if (initial === "legacy") {
        await h.service.invoke("session.autoResume", { id, cancel: true }, "phone")
        const rearmed = await h.service.invoke("session.autoResume", { id, cancel: false }, "phone")
        expect(rearmed.result).toMatchObject({ armed: true })
      } else if (!automatic) {
        const reserved = await h.service.invoke("session.autoResume", { id, turnId: limit.turnId, cancel: false }, "phone")
        expect(reserved.result).toMatchObject({ armed: true, session: { autoResumeAt: resetsAt } })
      }
      expect(h.store.getLimitResume(id)?.manual).toBe(automatic ? 0 : 1)
      expect(h.resumes()).toBe(0)
      if (automatic) {
        await fireAtReset(h, id, limit.turnId)
        expect(h.resumes()).toBe(0)
        const due = spyOn(Date, "now").mockReturnValue(resetsAt + jitterMs)
        try {
          await h.service["fireLimitResume"](id, limit.turnId)
        } finally {
          due.mockRestore()
        }
      }
      await waitFor(() => h.resumes() === 1, 800)
      const sent = h.store.listMessages(id).find(message => message.role === "user" && message.id !== h.store.getTurn(limit.turnId)?.user_message_id)
      expect(sent!.created_at).toBeGreaterThanOrEqual(resetsAt + (automatic ? jitterMs : 0))
      expect(h.store.getLimitResume(id)).toBeNull()
    } finally {
      await h.service.shutdown()
    }
  })
}

for (const end of ["ok", "auth", "stop", "archive", "limit"] as const) {
  test(`recovery availability after ${end} agrees across the open session, directory and action`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-limit-availability-"))
    const store = new Store(join(dir, "test.db"))
    const h = harness({}, store)
    try {
      const id = store.createSession({ agent: "claude" }).id
      h.setMode({ kind: "hold" })
      await h.send(id, "first")
      await waitFor(() => h.seen.length === 1)
      const turn = store.latestVisibleTurn(id)!
      h.service.observeTurnLimit(id, turn.id, Date.now() + 60_000)
      const recovery = { turnId: turn.id }
      const initial = await h.service.invoke("session.get", { id }, "phone")
      expect(initial.result).toMatchObject({ session: { limitRecovery: recovery } })
      if (end === "stop") await h.service.invoke("message.steer", { sessionId: id, action: "cancel", expectedTurnId: turn.id }, "phone")
      else if (end === "archive") await h.service.invoke("session.patch", { id, archived: true }, "phone")
      else {
        h.setMode(end === "limit" ? { kind: "limit", resetIn: 60_000 } : { kind: end })
        h.release()
        await waitFor(() => h.idle(id) > 0)
      }
      const opened = await h.service.invoke("session.get", { id }, "phone")
      expect(opened.result).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ limitRecovery: expect.objectContaining(recovery) })]) })
      const page = await h.service.directorySync!.open("peer", undefined, { id: "page", bytes: 1 << 20 })
      const sessions = page.records.flatMap(record => record.kind === "upsert" ? [record.session] : [])
      expect(sessions).toHaveLength(1)
      const expected = end === "limit" ? expect.objectContaining(recovery) : undefined
      expect((opened.result as { session: { limitRecovery?: unknown } }).session.limitRecovery).toEqual(expected)
      expect(sessions[0]!.limitRecovery).toEqual(expected)
      const armed = await h.service.invoke("session.autoResume", { id, turnId: turn.id, cancel: false }, "phone")
      expect(armed.result).toMatchObject({ ok: true, armed: end === "limit" })
    } finally {
      h.setMode({ kind: "silent" })
      h.release()
      await h.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

describe("turn-scoped agent handoff", () => {
  async function fixture() {
    const h = harness()
    h.store.setMeta("auto_resume_limits", "1")
    const id = h.store.createSession({ agent: "claude" }).id
    h.setMode({ kind: "limit", resetIn: 60_000 })
    await h.send(id, "initial")
    const turnId = h.store.getLimitResume(id)!.turn_id
    const handoff = (agent = "codex", expectedTurnId = turnId) =>
      h.service.invoke("session.switchAgent", { id, agent, resume: true, expectedTurnId }, crypto.randomUUID())
    h.setMode({ kind: "ok" })
    return { h, id, turnId, handoff }
  }

  test("a handoff receipt survives completion and arbitrates both devices and the timer", async () => {
    const { h, id, turnId, handoff } = await fixture()
    try {
      const [first, concurrent] = await Promise.all([handoff(), handoff()])
      expect(concurrent.result).toEqual(first.result)
      expect(first.result).toMatchObject({ resumed: true })
      await waitFor(() => h.idle(id) === 2)
      expect((await handoff()).result).toEqual(first.result)
      expect((await handoff("claude")).error).toMatchObject({ code: "recovery_claimed", winnerAgent: "codex" })
      await h.service["fireLimitResume"](id, turnId)
      expect(h.codexSeen.length + h.seen.length - 1).toBe(1)
      expect(h.store.getLimitResume(id)).toBeNull()
    } finally { await h.service.shutdown() }
  })

  test("a completed timer reports its original agent to a stale card", async () => {
    const { h, id, turnId, handoff } = await fixture()
    try {
      await fireAtReset(h, id, turnId)
      await waitFor(() => h.idle(id) === 2)
      expect((await handoff()).error).toMatchObject({ code: "recovery_claimed", winnerAgent: "claude" })
      expect(h.codexSeen.length + h.seen.length - 1).toBe(1)
    } finally { await h.service.shutdown() }
  })

  test("an ordinary switch supersedes only its own source turn, even after switching back", async () => {
    const { h, id, turnId, handoff } = await fixture()
    try {
      h.store.createSession({ agent: "codex" })
      expect(h.store.currentTurnLimit(id)?.reservation).toBe("armed")
      for (const agent of ["codex", "claude"]) {
        const switched = await h.service.invoke("session.switchAgent", { id, agent }, "settings")
        expect(switched.error).toBeUndefined()
        h.service.observeTurnLimit(id, turnId, Date.now() + 60_000)
        expect(h.store.writeTurnLimit(id, turnId, { terminal: { text: "late failure" } })).toBeNull()
        for (const params of [{ id, turnId }, { id }]) {
          const result = await h.service.invoke("session.autoResume", { ...params, cancel: false }, "old")
          expect(result.result).toMatchObject({ armed: false })
          expect((result.result as {session: object}).session).not.toHaveProperty("limitRecovery")
        }
        expect((await handoff()).error?.code).toBe("stale_turn")
        await h.service["fireLimitResume"](id, turnId)
      }
      expect(h.codexSeen.length + h.seen.length - 1).toBe(0)
    } finally { await h.service.shutdown() }
  })

  test("a handoff honors permission changes acknowledged during target detection", async () => {
    const { h, id, handoff } = await fixture()
    const entered = Promise.withResolvers<void>()
    const detect = Promise.withResolvers<{ available: boolean }>()
    h.codex.detect = () => { entered.resolve(); return detect.promise }
    try {
      expect((await h.service.invoke("session.patch", { id, permissionMode: "acceptEdits" }, "wide")).error).toBeUndefined()
      const switching = handoff()
      await entered.promise
      expect((await h.service.invoke("session.patch", { id, permissionMode: "ask" }, "narrow")).error).toBeUndefined()
      detect.resolve({ available: true })
      expect((await switching).result).toMatchObject({ resumed: true, session: { permissionMode: "ask" } })
      expect(h.store.getSession(id)?.permission_mode).toBe("ask")
    } finally { detect.resolve({ available: true }); await h.service.shutdown() }
  })

  for (const change of ["clear", "rewind"]) {
    test(`a ${change} invalidates historical handoff receipts and their previews`, async () => {
      const { h, id, turnId, handoff } = await fixture()
      try {
        expect((await handoff()).result).toMatchObject({ resumed: true })
        await waitFor(() => h.idle(id) === 2)
        if (change === "clear") h.store.clearMessages(id)
        else h.store.rewindSession(id, 1)
        expect(h.store.getSend({ sessionId: id, deviceId: "daemon:limit", clientMessageId: `limit-recovery/${turnId}`, requestHash: "" })).toBeNull()
        expect((await handoff()).error?.code).toBe("stale_turn")
        expect(h.codexSeen).toHaveLength(1)
      } finally { await h.service.shutdown() }
    })
  }

  test("cancellation wins while the target agent checks availability", async () => {
    const { h, id, turnId, handoff } = await fixture()
    const detect = Promise.withResolvers<{ available: boolean }>()
    h.codex.detect = () => detect.promise
    try {
      const transfer = handoff()
      const cancel = await h.service.invoke("session.autoResume", { id, turnId, cancel: true }, "other")
      expect(cancel.result).toMatchObject({ cancelled: true })
      detect.resolve({ available: true })
      expect((await transfer).error?.code).toBe("stale_turn")
      await h.service["fireLimitResume"](id, turnId)
      expect(h.store.getSession(id)?.agent).toBe("claude")
      expect(h.codexSeen.length + h.seen.length - 1).toBe(0)
    } finally { await h.service.shutdown() }
  })

  test("a stale card, unavailable target and failed continuation write preserve the reservation", async () => {
    const { h, id, handoff } = await fixture()
    try {
      expect((await handoff("codex", "another-turn")).error?.code).toBe("stale_turn")
      expect((await handoff("missing")).error?.code).toBe("invalid")
      const detect = h.codex.detect
      h.codex.detect = async () => ({ available: false, reason: "fixture unavailable" })
      expect((await handoff()).error?.code).toBe("unavailable")
      h.codex.detect = detect
      h.store.db.exec(`CREATE TRIGGER reject_transfer BEFORE INSERT ON messages
        WHEN json_extract(NEW.payload, '$.origin') = 'fallback_resume'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
      expect((await handoff()).error?.message).toContain("injected failure")
      expect(h.store.getSession(id)?.agent).toBe("claude")
      expect(h.store.currentTurnLimit(id)?.reservation).toBe("armed")
      expect(h.store.getLimitResume(id)).not.toBeNull()
      expect(h.codexSeen.length + h.seen.length - 1).toBe(0)
    } finally { await h.service.shutdown() }
  })
})

test("handoff wins during a timer attachment read and replays across the commit/start boundary", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-handoff-attachments-")))
  const store = new Store(":memory:")
  let captured = false
  const h = harness({}, store, cwd, frame => {
    if (!captured && frame.name === "message.append" && (frame.payload as { origin?: string }).origin === "fallback_resume") {
      writeFileSync(join(cwd, "committed.db"), store.db.serialize())
      captured = true
    }
  })
  const release = Promise.withResolvers<void>()
  try {
    const id = store.createSession({ agent: "claude", cwd }).id
    const file = await h.service.uploadAttachment(id, "note.txt", new TextEncoder().encode("contents"))
    h.setMode({ kind: "hold" })
    await h.service.invoke("message.send", { sessionId: id, text: "original prompt", attachments: [file.id] }, "phone")
    await waitFor(() => h.seen.length === 1)
    const turn = store.latestVisibleTurn(id)!
    h.service.observeTurnLimit(id, turn.id, Date.now() + 60_000, "rejected_before_send")
    await h.service.invoke("session.autoResume", { id, turnId: turn.id, cancel: false }, "phone")
    h.setMode({ kind: "silent" })
    h.release()
    await waitFor(() => h.idle(id) === 1)
    const entered = Promise.withResolvers<void>()
    const read = h.service["loadSendAttachments"].bind(h.service)
    h.service["loadSendAttachments"] = async (...args) => {
      const attachments = await read(...args)
      entered.resolve()
      await release.promise
      return attachments
    }
    const firing = fireAtReset(h, id, turn.id)
    await entered.promise
    h.service["loadSendAttachments"] = read
    const params = { id, agent: "codex", resume: true, expectedTurnId: turn.id }
    const first = await h.service.invoke("session.switchAgent", params, "second")
    expect(first.result).toMatchObject({ resumed: true })
    release.resolve()
    await firing
    await waitFor(() => h.idle(id) === 2)
    expect(h.seen.length).toBe(1)
    expect(h.codexSeen).toHaveLength(1)
    expect(h.codexSeen[0]).toContain("original prompt")
    expect(h.resumes("fallback_resume")).toBe(1)
    expect(h.resumes()).toBe(0)
    const restored = new Store(join(cwd, "committed.db"))
    const after = harness({}, restored, cwd)
    try {
      await waitFor(() => after.idle(id) === 1)
      expect(after.codexSeen).toEqual(h.codexSeen)
      expect(after.seen).toEqual([])
      expect(after.resumes("fallback_resume")).toBe(1)
      expect((await after.service.invoke("session.switchAgent", params, "reconnect")).result).toEqual(first.result)
      expect(after.codexSeen).toHaveLength(1)
    } finally { await after.service.shutdown(); restored.db.close() }
  } finally {
    release.resolve()
    await h.service.shutdown()
    store.db.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})

for (const change of ["terminal", "archive", "model"] as const) {
  test(`a pending recovery checks ${change} again after the restart probe`, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rudder-recovery-owner-")))
    const store = new Store(":memory:")
    store.setMeta("auto_resume_limits", "1")
    const id = store.createSession({ agent: "claude" }).id
    const db = join(dir, "accepted.db")
    let captured = false
    const before = harness({}, store, undefined, frame => {
      if (!captured && frame.name === "message.append" && (frame.payload as { origin?: string }).origin === "auto_resume") {
        writeFileSync(db, store.db.serialize())
        captured = true
      }
    })
    try {
      before.setMode({ kind: "limit", resetIn: 60_000 })
      await before.send(id, "initial")
      before.setMode({ kind: "ok" })
      await fireAtReset(before, id, store.getLimitResume(id)!.turn_id)
      await waitFor(() => before.idle(id) === 2)
      const restored = new Store(db)
      const after = harness({}, restored, undefined, undefined, {
        registryDir: dir, projectsDir: dir, probe: { alive: pid => pid === 70000, startTime: () => "start" },
      })
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      after.claude.detect = async () => { entered.resolve(); await release.promise; return { available: true } }
      try {
        await entered.promise
        if (change === "terminal") {
          writeFileSync(join(dir, "70000.json"), JSON.stringify({
            pid: 70000, sessionId: restored.getSession(id)!.native_id, cwd: dir, startedAt: Date.now(), procStart: "start",
            version: "2.1.312", kind: "interactive", entrypoint: "cli", status: "idle", updatedAt: Date.now(),
          }))
        } else {
          const patch = await after.service.invoke("session.patch", change === "archive" ? { id, archived: true } : { id, model: "different" }, "other")
          expect(patch.error).toBeUndefined()
        }
        release.resolve()
        await waitFor(() => after.idle(id) === 1)
        expect(after.seen).toHaveLength(0)
        expect(restored.latestVisibleTurn(id)?.phase).toBe("failed")
      } finally { release.resolve(); await after.service.shutdown(); restored.db.close() }
    } finally { await before.service.shutdown(); store.db.close(); rmSync(dir, { recursive: true, force: true }) }
  })
}
