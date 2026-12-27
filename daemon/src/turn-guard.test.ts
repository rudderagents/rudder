import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { FAKE_SPEC } from "./adapter/fake"
import type { AdapterContext, AgentAdapter, AgentEvent, BackgroundTask } from "./adapter/types"
import { messagePublic } from "./store"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { Store, type TurnOutcome } from "./store"
import { scaled } from "./test-support/wait"

// Silence alone is not completion evidence. Explicit stop remains immediate.

const GUARD = { checkMs: 10, writingMs: 60, blindMidWritingMs: 85, blindWritingMs: 130, thinkingMs: 180, retryGraceMs: 10 }

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

// Holds the turn open the way a hung CLI does; only the daemon's abort lets reply() go.
function hang(ctx: AdapterContext): Promise<void> {
  return new Promise((_resolve, reject) => {
    if (ctx.signal.aborted) return reject(new Error("aborted"))
    ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
  })
}

function task(id: string, status: BackgroundTask["status"]): BackgroundTask {
  return { id, kind: "command", title: id, startedAt: 1, status }
}

function harness(reply: AgentAdapter["reply"], extra: Partial<AgentAdapter> = {}) {
  const store = new Store(":memory:")
  const adapter: AgentAdapter = {
    spec: { id: "claude", label: "Claude Code", transport: "fake", experimental: false, capabilities: FAKE_SPEC.capabilities },
    reply,
    ...extra,
  }
  const events: Frame[] = []
  const service = new SessionService(store, adapter, (frame) => events.push(frame), { turnGuard: GUARD })
  const idles = () =>
    events.filter((event) => event.name === "agent.status" && (event.payload as { status?: string }).status === "idle").length
  const outcome = (sessionId: string): TurnOutcome | undefined => {
    const row = store.listLatestTurns().find((turn) => turn.session_id === sessionId)
    return row?.outcome ? (JSON.parse(row.outcome) as TurnOutcome) : undefined
  }
  const start = async () => {
    const created = await service.invoke("session.create", { title: "守护", agent: "claude" }, "c1")
    const sessionId = (created.result as { session: { id: string } }).session.id
    await service.invoke("message.send", { sessionId, text: "go" }, "s1")
    return sessionId
  }
  return { store, service, events, idles, outcome, start }
}

let warn: ReturnType<typeof spyOn<Console, "warn">>
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())
const warned = (text: string) => warn.mock.calls.some((call: unknown[]) => String(call[0]).includes(text))

describe("turn guard", () => {
  test("usage is not terminal evidence and silence is shown as a stall", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "working" })
      ctx.emit({ type: "usage", usage: { inputTokens: 1, outputTokens: 1 } })
      ctx.emit({ type: "reasoning", id: "r1", text: "still thinking", done: false })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await Bun.sleep(GUARD.thinkingMs * 2)
    expect(h.outcome(sessionId)).toBeUndefined()
    expect(warned("stalled while thinking")).toBe(true)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(h.outcome(sessionId)?.termination?.cause).toBe("user_stop")
  })

  test("stopped background work without a terminal result stays unknown", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "background", open: 1, paused: true, tasks: [task("b1", "running")] })
      ctx.emit({ type: "background", open: 0, paused: true, tasks: [task("b1", "cancelled")] })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await Bun.sleep(GUARD.thinkingMs * 2)
    expect(h.outcome(sessionId)).toBeUndefined()
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("background work that finished on its own waits for the follow-up past the short limit", async () => {
    let whileOwed: (string | undefined)[] = []
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "started the tests in the background" })
      ctx.emit({ type: "background", open: 1, paused: true, tasks: [task("b1", "running")] })
      await Bun.sleep(40)
      ctx.emit({ type: "background", open: 0, paused: true, tasks: [task("b1", "done")] })
      await Bun.sleep(100)
      whileOwed = h.events.filter((event) => event.name === "agent.status").map((event) => (event.payload as { status?: string }).status)
      ctx.emit({ type: "status", status: "running" })
      ctx.emit({ type: "text", id: "t2", text: "all green" })
      ctx.emit({ type: "usage", usage: { inputTokens: 1, outputTokens: 1 } })
    })
    const sessionId = await h.start()
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(h.outcome(sessionId)).toMatchObject({ phase: "done" })
    expect(warned("stuck")).toBe(false)
    // idle while the work ran (the lock screen keeps it), running again once it finished and the answer is owed
    expect(whileOwed.slice(-2)).toEqual(["idle", "running"])
  })

  test("an absent follow-up is shown rather than invented or interrupted", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "background", open: 1, paused: true, tasks: [task("b1", "running")] })
      ctx.emit({ type: "background", open: 0, paused: true, tasks: [task("b1", "done")] })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await Bun.sleep(GUARD.thinkingMs * 2)
    expect(h.outcome(sessionId)).toBeUndefined()
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("explicit engine completion settles even when the adapter promise hangs", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "verified result" })
      ctx.emit({ type: "lifecycle", phase: "terminal", terminalStatus: "completed", pendingFinalization: false })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(h.outcome(sessionId)?.phase).toBe("done")
  })

  test("an announced back-off is not stopped by the guard", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "retry", attempt: 1, delayMs: GUARD.thinkingMs * 2 })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await Bun.sleep(GUARD.thinkingMs * 3)
    expect(h.outcome(sessionId)).toBeUndefined()
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("a tool still running keeps the turn alive", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "tool", id: "x1", tool: "Bash", title: "make", kind: "execute", status: "running", detail: "" })
      ctx.emit({ type: "usage", usage: { inputTokens: 1, outputTokens: 1 } })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await Bun.sleep(GUARD.thinkingMs * 2)
    expect(h.idles()).toBe(0)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "x")
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(h.outcome(sessionId)?.reason).toBeUndefined()
  })

  test("a pending approval keeps the turn alive", async () => {
    const h = harness(async (_text, ctx) => {
      await ctx.askPermission({
        tool: "Bash",
        title: "rm",
        detail: "rm -rf build",
        kind: "execute",
        options: [{ id: "a", label: "Allow", kind: "allow_once" }],
      })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await Bun.sleep(GUARD.thinkingMs * 2)
    expect(h.idles()).toBe(0)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "x")
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(h.outcome(sessionId)?.reason).toBeUndefined()
  })

  test("a turn that ends on its own is untouched, and the next one starts and answers", async () => {
    let turns = 0
    const h = harness(async (_text, ctx) => {
      turns += 1
      ctx.emit({ type: "text", id: `t${turns}`, text: `reply ${turns}` })
      ctx.emit({ type: "usage", usage: { inputTokens: 1, outputTokens: 1 } })
    })
    const sessionId = await h.start()
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(h.outcome(sessionId)).toEqual(expect.objectContaining({ phase: "done" }))
    expect(h.outcome(sessionId)?.reason).toBeUndefined()
    await Bun.sleep(GUARD.thinkingMs)
    await h.service.invoke("message.send", { sessionId, text: "again" }, "s2")
    await waitFor(() => h.idles() >= 2)
    expect(turns).toBe(2)
    expect(h.outcome(sessionId)?.phase).toBe("done")
    expect(warned("stuck")).toBe(false)
  })

  // Plan 2026-11-18: process exit is every wait's breaker, open background work included, and the reason is the
  // agent's own exit line rather than a generic one.
  test("open background work does not keep a closed transport's turn open", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "started it in the background" })
      ctx.emit({ type: "background", open: 1, paused: true, tasks: [task("b1", "running")] })
      ctx.emit({ type: "lifecycle", phase: "working", transport: "closed", pendingFinalization: false, detail: "grok exited (code 1): boom" })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(h.outcome(sessionId)).toMatchObject({ phase: "failed", reason: "grok exited (code 1): boom", termination: { cause: "transport_closed" } })
  })

  test("an end the adapter inferred from quiet is recorded as inferred, the turn itself done", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "the background command finished" })
      ctx.emit({ type: "lifecycle", phase: "terminal", terminalStatus: "completed", pendingFinalization: false, inferred: { trigger: "short", quietMs: 3000 } })
    })
    const sessionId = await h.start()
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(h.outcome(sessionId)).toMatchObject({ phase: "done", termination: { cause: "inferred_quiet", evidence: { trigger: "short", quietMs: 3000 } } })
  })
})

type WireActivity = { state: string; attempt?: number; quietMs?: number } | undefined

describe("turn activity", () => {
  const activities = (h: ReturnType<typeof harness>): WireActivity[] => h.events
    .filter((event) => event.name === "turn.state")
    .map((event) => (event.payload as { turn: { activity?: WireActivity } }).turn.activity)
  const stalled = (h: ReturnType<typeof harness>) => activities(h).some((activity) => activity?.state === "stalled")
  const turnId = (h: ReturnType<typeof harness>, sessionId: string) => h.store.listLatestTurns().find((turn) => turn.session_id === sessionId)!.id
  const prompts = (h: ReturnType<typeof harness>, sessionId: string) =>
    h.store.listMessages(sessionId, { limit: 100 }).filter((row) => row.role === "user").map(messagePublic)

  // 2026-12-16: an Antigravity reply stood still in the middle of a sentence while usage frames kept the old clock moving.
  test("a half-written reply shows as stalled though usage frames keep coming", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "resin is more brittle than nylon. The" })
      const usage = setInterval(() => ctx.emit({ type: "usage", usage: { inputTokens: 1, outputTokens: 1 } }), 5)
      await hang(ctx).finally(() => clearInterval(usage))
    })
    const sessionId = await h.start()
    await waitFor(() => stalled(h))
    expect(activities(h).findLast((activity) => activity)?.quietMs).toBeGreaterThanOrEqual(GUARD.writingMs)
    expect(h.outcome(sessionId)).toBeUndefined()
    const listed = (await h.service.invoke("session.list", {}, "list")).result as { sessions: { turn?: { activity?: WireActivity } }[] }
    expect(listed.sessions[0]?.turn?.activity?.state).toBe("stalled")
    // A phone with another session open hears `session.upsert` only.
    const rows = h.events.filter((event) => event.name === "session.upsert").map((event) => event.payload as { turn?: { activity?: WireActivity } })
    expect(rows.some((row) => row.turn?.activity?.state === "stalled")).toBe(true)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
    expect(activities(h).at(-1)).toBeUndefined()
  })

  test("new text clears the stall at once and a retry is shown with its count", async () => {
    let resume!: () => void
    const gate = new Promise<void>((resolve) => { resume = resolve })
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "half" })
      await gate
      ctx.emit({ type: "text", id: "t1", text: "half a reply" })
      ctx.emit({ type: "retry", attempt: 2, delayMs: 1_000 })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await waitFor(() => stalled(h))
    resume()
    await waitFor(() => activities(h).at(-1)?.state === "retrying")
    const shown = activities(h)
    expect(shown.at(-1)).toEqual({ state: "retrying", attempt: 2 })
    expect(shown.at(-2)).toBeUndefined()
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("a running tool never shows as stalled", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "tool", id: "x1", tool: "Bash", title: "make", kind: "execute", status: "running", detail: "" })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await Bun.sleep(GUARD.thinkingMs * 3)
    expect(stalled(h)).toBe(false)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("the agent's own record holds a stall back", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "half" })
      await hang(ctx)
    }, { progressedAt: async () => Date.now() })
    const sessionId = await h.start()
    await Bun.sleep(GUARD.writingMs * 4)
    expect(stalled(h)).toBe(false)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("continuing stops the stalled turn and carries on exactly once, queue after it", async () => {
    const seen: string[] = []
    const h = harness(async (text, ctx) => {
      seen.push(text)
      ctx.emit({ type: "text", id: `t${seen.length}`, text: "half" })
      if (seen.length === 1) await hang(ctx)
    })
    const sessionId = await h.start()
    await h.service.invoke("message.send", { sessionId, text: "queued words" }, "q1")
    await waitFor(() => stalled(h))
    const first = turnId(h, sessionId)
    const request = { sessionId, expectedTurnId: first }
    const answers = await Promise.all([h.service.invoke("turn.continue", request, "a"), h.service.invoke("turn.continue", request, "b")])
    expect(answers.map((answer) => (answer.result as { ok?: boolean } | undefined)?.ok)).toEqual([true, true])
    await waitFor(() => seen.length === 3)
    await h.service.invoke("turn.continue", request, "c")
    await waitFor(() => h.outcome(sessionId)?.phase === "done")
    expect(seen).toHaveLength(3)
    expect(seen[2]).toBe("queued words")
    expect(JSON.parse(h.store.getTurn(first)!.outcome!).termination.cause).toBe("stall_continue")
    const resumed = prompts(h, sessionId).filter((row) => row.resumeReason === "stalled")
    expect(resumed).toHaveLength(1)
    expect(resumed[0]!.origin).toBe("fallback_resume")
  })

  test("a turn that picked up again is left alone, and another turn is refused", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "half" })
      await hang(ctx)
    })
    const sessionId = await h.start()
    const id = turnId(h, sessionId)
    expect((await h.service.invoke("turn.continue", { sessionId, expectedTurnId: id }, "a")).result).toEqual({ ok: true, recovered: true })
    expect(await h.service.invoke("turn.continue", { sessionId, expectedTurnId: "other" }, "b")).toMatchObject({ error: { code: "turn_changed" } })
    expect(h.outcome(sessionId)).toBeUndefined()
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  // Only an agent that proves it is at work while it writes a long tool call can be held to the short limit.
  // Blind agents stall faster when cut off mid-sentence than when paused cleanly at a sentence boundary.
  test("an agent that cannot report a long tool call distinguishes mid-sentence and clean pauses", async () => {
    const spells: number[] = []
    for (const [reportsProgress, text] of [[true, "half"], [false, "half"], [false, "half."]] as const) {
      const h = harness(async (_text, ctx) => {
        ctx.emit({ type: "text", id: "t1", text })
        await hang(ctx)
      }, { reportsProgress })
      const sessionId = await h.start()
      await waitFor(() => stalled(h))
      spells.push(activities(h).findLast((activity) => activity)!.quietMs!)
      await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
      await waitFor(() => h.outcome(sessionId) !== undefined)
    }
    expect(spells[0]).toBeGreaterThanOrEqual(GUARD.writingMs)
    expect(spells[1]).toBeGreaterThanOrEqual(GUARD.blindMidWritingMs)
    expect(spells[1]).toBeLessThan(GUARD.blindWritingMs)
    expect(spells[2]).toBeGreaterThanOrEqual(GUARD.blindWritingMs)
  })

  test("an approval that opens late clears the stall, and continuing leaves it alone", async () => {
    let ask!: () => void
    const gate = new Promise<void>((resolve) => { ask = resolve })
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "half" })
      await gate
      await ctx.askPermission({ tool: "Bash", title: "make", detail: "make", kind: "execute", options: [{ id: "allow", label: "Allow", kind: "allow_once" }] })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await waitFor(() => stalled(h))
    ask()
    await waitFor(() => activities(h).at(-1) === undefined)
    await Bun.sleep(GUARD.thinkingMs * 2)
    expect(activities(h).at(-1)).toBeUndefined()
    const answer = await h.service.invoke("turn.continue", { sessionId, expectedTurnId: turnId(h, sessionId) }, "a")
    expect(answer.result).toEqual({ ok: true, recovered: true })
    expect(h.outcome(sessionId)).toBeUndefined()
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("停止 pressed while the stalled turn winds down wins over carrying on", async () => {
    const seen: string[] = []
    let letGo!: () => void
    const gate = new Promise<void>((resolve) => { letGo = resolve })
    const h = harness(async (text, ctx) => {
      seen.push(text)
      ctx.emit({ type: "text", id: "t1", text: "half" })
      await hang(ctx).catch(() => gate.then(() => { throw new Error("aborted") }))
    })
    const sessionId = await h.start()
    await waitFor(() => stalled(h))
    const id = turnId(h, sessionId)
    const continuing = h.service.invoke("turn.continue", { sessionId, expectedTurnId: id }, "a")
    await Bun.sleep(GUARD.checkMs)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    letGo()
    await continuing
    await waitFor(() => h.outcome(sessionId) !== undefined)
    await Bun.sleep(GUARD.checkMs * 5)
    expect(seen).toEqual(["go"])
    expect(h.outcome(sessionId)?.termination?.cause).toBe("user_stop")
  })

  test("an agent that will not stop gets no follow-up", async () => {
    const seen: string[] = []
    let letGo!: () => void
    const gate = new Promise<void>((resolve) => { letGo = resolve })
    const h = harness(async (text, ctx) => {
      seen.push(text)
      ctx.emit({ type: "text", id: "t1", text: "half" })
      await gate
    })
    const sessionId = await h.start()
    await waitFor(() => stalled(h))
    const answer = await h.service.invoke("turn.continue", { sessionId, expectedTurnId: turnId(h, sessionId) }, "a")
    expect(answer).toMatchObject({ error: { code: "stop_failed" } })
    expect(seen).toEqual(["go"])
    letGo()
    await waitFor(() => h.outcome(sessionId) !== undefined)
  }, 20_000)

  test("ten thousand pieces of text send no turn state of their own", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "x" })
      const before = h.events.filter((event) => event.name === "turn.state").length
      for (let count = 2; count <= 10_000; count += 1) ctx.emit({ type: "text", id: "t1", text: "x".repeat(count % 50 + 1) })
      sent = h.events.filter((event) => event.name === "turn.state").length - before
    })
    let sent = -1
    const sessionId = await h.start()
    await waitFor(() => h.outcome(sessionId) !== undefined, 10_000)
    expect(sent).toBe(0)
  }, 20_000)

  test("what the agent's record held before this quiet spell does not put the stall off", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "half." })
      await hang(ctx)
    }, { progressedAt: (() => { let at: number | undefined; return async () => (at ??= Date.now()) })() })
    const sessionId = await h.start()
    await waitFor(() => stalled(h))
    expect(activities(h).findLast((activity) => activity)!.quietMs!).toBeGreaterThanOrEqual(GUARD.blindWritingMs)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("turn_activity_stats persists across turns, caps at 500 rows, and feeds diagnostics.snapshot", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "text", id: "t1", text: "half" })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await waitFor(() => stalled(h))
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
    const diag = (await h.service.invoke("diagnostics.snapshot", {}, "d1")).result as {
      snapshot: { turnActivity?: Array<{ agent: string; turns: number; stalledTurns: number; recoveredTurns: number; recoveryRate: number; writingP95Ms: number }> }
    }
    expect(diag.snapshot.turnActivity).toEqual([
      expect.objectContaining({ agent: "claude", turns: 1, stalledTurns: 1, recoveredTurns: 0, recoveryRate: 0 }),
    ])
    for (let i = 0; i < 510; i += 1) {
      h.store.recordTurnActivity({ at: 1_000 + i, agent: "antigravity", writingMs: i, thinkingMs: i * 2, stalled: i % 2 === 0 ? 1 : 0, recovered: i % 4 === 0 ? 1 : 0, endedBy: "done" })
    }
    const summary = h.store.turnActivitySummary()
    expect(summary.reduce((acc, row) => acc + row.turns, 0)).toBe(500)
    const agy = summary.find((row) => row.agent === "antigravity")!
    expect(agy.turns).toBe(500)
    expect(agy.stalledTurns).toBe(250)
    expect(agy.recoveredTurns).toBe(125)
    expect(agy.recoveryRate).toBe(0.5)
    expect(agy.writingP95Ms).toBeGreaterThanOrEqual(480)
  })

  test("transport open lifecycle on turn start does not clobber writing stage", async () => {
    const h = harness(async (_text, ctx) => {
      ctx.emit({ type: "lifecycle", phase: "working", transport: "open", pendingFinalization: false })
      ctx.emit({ type: "text", id: "t1", text: "half" })
      await hang(ctx)
    })
    const sessionId = await h.start()
    await waitFor(() => stalled(h))
    expect(warn.mock.calls.some((call: unknown[]) => String(call[0]).includes("stalled while writing") && String(call[0]).includes("transport open"))).toBe(true)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })

  test("preserveQuietSince retries advance attempt counts, escalate to stalled, and never flicker back", async () => {
    let emitRef!: (event: AgentEvent) => void
    const h = harness(async (_text, ctx) => {
      emitRef = ctx.emit
      await hang(ctx)
    })
    const sessionId = await h.start()
    await waitFor(() => emitRef !== undefined)
    emitRef({ type: "retry", attempt: 1, delayMs: GUARD.thinkingMs * 5, preserveQuietSince: true })
    await waitFor(() => activities(h).at(-1)?.state === "retrying")
    expect(activities(h).at(-1)).toEqual({ state: "retrying", attempt: 1 })

    emitRef({ type: "retry", attempt: 2, delayMs: GUARD.thinkingMs * 5, preserveQuietSince: true })
    await waitFor(() => {
      const last = activities(h).at(-1)
      return last?.state === "retrying" && last.attempt === 2
    })

    // Once real quiet time exceeds thinkingMs, the turn escalates to stalled.
    await waitFor(() => activities(h).at(-1)?.state === "stalled")
    const countBeforeLateRetry = activities(h).length
    emitRef({ type: "retry", attempt: 3, delayMs: GUARD.thinkingMs * 5, preserveQuietSince: true })
    await Bun.sleep(GUARD.checkMs * 2)
    expect(activities(h).at(-1)?.state).toBe("stalled")
    expect(activities(h).length).toBe(countBeforeLateRetry)

    // Real text progress clears the stalled state immediately.
    emitRef({ type: "text", id: "t1", text: "back" })
    await waitFor(() => activities(h).at(-1) === undefined)
    await h.service.invoke("message.steer", { sessionId, action: "cancel" }, "stop")
    await waitFor(() => h.outcome(sessionId) !== undefined)
  })
})
