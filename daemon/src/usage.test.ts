import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { BUILTIN_AGENTS, type AdapterRegistry } from "./adapter"
import { createAcpAdapter } from "./adapter/acp"
import { cachedQuota } from "./adapter/acp/quota"
import { createClaudeAdapter } from "./adapter/claude"
import { FAKE_SPEC } from "./adapter/fake"
import type { AgentAdapter, AgentQuota, QuotaReadOptions, TurnUsage } from "./adapter/types"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { Store, type UsageEventRow } from "./store"

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

function scripted(id: string, label: string, reply: AgentAdapter["reply"]): AgentAdapter {
  return { spec: { ...FAKE_SPEC, id, label }, reply }
}

function registryOf(...adapters: AgentAdapter[]): AdapterRegistry {
  return { get: (id) => adapters.find((adapter) => adapter.spec.id === id), list: () => adapters }
}

function harness(adapters: AdapterRegistry, store = new Store(":memory:"), hooks: ConstructorParameters<typeof SessionService>[3] = {}) {
  const events: Frame[] = []
  const service = new SessionService(store, adapters, (frame) => events.push(frame), hooks)
  const idles = (sessionId: string) =>
    events.filter((event) => {
      const payload = (event.payload ?? {}) as Record<string, unknown>
      return event.name === "agent.status" && payload.sessionId === sessionId && payload.status === "idle"
    }).length
  return {
    store,
    service,
    frames: events,
    async call(method: string, params: Record<string, unknown> = {}) {
      return service.invoke(method, params, crypto.randomUUID())
    },
    async create(params: Record<string, unknown>) {
      const created = await service.invoke("session.create", params, crypto.randomUUID())
      if (created.type !== "result") throw new Error(created.error?.message)
      return (created.result as { session: { id: string } }).session.id
    },
    async turn(sessionId: string, text: string) {
      const before = idles(sessionId)
      const sent = await service.invoke("message.send", { sessionId, text }, crypto.randomUUID())
      if (sent.type !== "result") throw new Error(sent.error?.message)
      const started = Date.now()
      while (idles(sessionId) <= before) {
        if (Date.now() - started > 2000) throw new Error("turn timed out")
        await Bun.sleep(5)
      }
    },
    events(sessionId?: string): UsageEventRow[] {
      const rows = store.db.query("SELECT * FROM usage_events ORDER BY created_at, rowid").all() as UsageEventRow[]
      return sessionId ? rows.filter((row) => row.session_id === sessionId) : rows
    },
  }
}

// Each prompt is a JSON list of usage events for that turn.
function usageAgent(id = "claude", label = "Claude Code") {
  return scripted(id, label, async (text, ctx) => {
    for (const usage of JSON.parse(text) as TurnUsage[]) ctx.emit({ type: "usage", usage })
  })
}

type Seed = { session: string; agent: string; model?: string; at: number; usage: TurnUsage; turn?: string }

function seed(store: Store, rows: Seed[]) {
  const sessions = new Map<string, string>()
  for (const row of rows) {
    let id = sessions.get(row.session)
    if (!id) {
      id = store.createSession({ title: row.session, agent: row.agent, model: row.model }).id
      sessions.set(row.session, id)
    }
    store.recordUsage(id, { turnId: row.turn ?? crypto.randomUUID(), agent: row.agent, model: row.model ?? "" }, row.usage, row.at)
  }
  return sessions
}

describe("usage events", () => {
  test("each turn writes one row with the session's agent, model and title", async () => {
    const h = harness(registryOf(usageAgent()))
    const id = await h.create({ agent: "claude", model: "opus", title: "Fix login" })
    await h.turn(id, JSON.stringify([{ inputTokens: 10, outputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 3, reasoningTokens: 2, costUsd: 0.25, contextUsed: 100, contextSize: 1000 }]))
    await h.turn(id, JSON.stringify([{ inputTokens: 1, outputTokens: 1, costUsd: 0.5 }]))
    const rows = h.events(id)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      session_title: "Fix login",
      agent: "claude",
      model: "opus",
      input_tokens: 10,
      output_tokens: 5,
      cache_read_tokens: 7,
      cache_write_tokens: 3,
      reasoning_tokens: 2,
      cost_usd: 0.25,
      context_used: 100,
      context_size: 1000,
    })
    expect(rows[1]).toMatchObject({ input_tokens: 1, cost_usd: 0.5, context_used: null, context_size: null })
    expect(rows[0]!.turn_id).not.toBe(rows[1]!.turn_id)
    // The session's running total is unchanged by the new table.
    expect(h.store.getSession(id)!.usage).toBe(JSON.stringify({ inputTokens: 11, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 3, reasoningTokens: 2, costUsd: 0.75, contextUsed: 100, contextSize: 1000 }))
  })

  test("two usage events in one turn merge into that turn's row", async () => {
    const h = harness(registryOf(usageAgent()))
    const id = await h.create({ agent: "claude" })
    await h.turn(id, JSON.stringify([
      { inputTokens: 10, outputTokens: 5, contextUsed: 100, contextSize: 1000 },
      { inputTokens: 4, costUsd: 0.1, contextUsed: 150 },
    ]))
    const rows = h.events(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ model: "", input_tokens: 14, output_tokens: 5, cost_usd: 0.1, context_used: 150, context_size: 1000 })
  })

  test("a missing cost is NULL, a reported zero stays 0", async () => {
    const h = harness(registryOf(usageAgent()))
    const id = await h.create({ agent: "claude" })
    await h.turn(id, JSON.stringify([{ inputTokens: 1 }]))
    await h.turn(id, JSON.stringify([{ inputTokens: 1, costUsd: 0 }]))
    await h.turn(id, JSON.stringify([{ inputTokens: 1 }, { outputTokens: 1 }]))
    expect(h.events(id).map((row) => row.cost_usd)).toEqual([null, 0, null])
  })

  test("deleting a session keeps its usage rows and title snapshot", async () => {
    const h = harness(registryOf(usageAgent()))
    const id = await h.create({ agent: "claude", title: "Gone soon" })
    await h.turn(id, JSON.stringify([{ inputTokens: 9, costUsd: 0.2 }]))
    const deleted = await h.call("session.delete", { id })
    expect(deleted.type).toBe("result")
    expect(h.store.getSession(id)).toBeNull()
    expect(h.events(id)).toHaveLength(1)
    expect(h.events(id)[0]).toMatchObject({ session_title: "Gone soon", input_tokens: 9 })
    const summary = await h.call("usage.summary", {})
    expect((summary.result as { totals: { inputTokens: number; sessions: number } }).totals).toMatchObject({ inputTokens: 9, sessions: 1 })
  })
})

describe("usage.summary", () => {
  // 2026-10-21 23:30 and 2026-10-22 00:30 in UTC+8 are both 2026-10-21 in UTC.
  const BEFORE_MIDNIGHT = Date.UTC(2026, 9, 21, 15, 30)
  const AFTER_MIDNIGHT = Date.UTC(2026, 9, 21, 16, 30)

  function fixture() {
    const h = harness(registryOf(usageAgent("claude", "Claude Code"), usageAgent("grok", "Grok")))
    seed(h.store, [
      { session: "a", agent: "claude", model: "opus", at: BEFORE_MIDNIGHT, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, costUsd: 0.5 } },
      { session: "a", agent: "claude", model: "opus", at: AFTER_MIDNIGHT, usage: { inputTokens: 200, outputTokens: 20, cacheWriteTokens: 5, costUsd: 1 } },
      { session: "b", agent: "claude", model: "sonnet", at: AFTER_MIDNIGHT, usage: { inputTokens: 10, outputTokens: 1 } },
      { session: "c", agent: "grok", at: AFTER_MIDNIGHT + HOUR, usage: { inputTokens: 1000, outputTokens: 100, reasoningTokens: 30 } },
    ])
    return h
  }

  type Summary = {
    machine: { name: string }
    generatedAt: number
    range: { from: number | null; to: number | null }
    totals: Record<string, unknown>
    byDay: Array<Record<string, unknown>>
    byAgent: Array<Record<string, unknown>>
    byModel: Array<Record<string, unknown>>
    byHour?: Array<Record<string, unknown>>
  }

  async function summary(h: ReturnType<typeof harness>, params: Record<string, unknown> = {}) {
    const frame = await h.call("usage.summary", params)
    if (frame.type !== "result") throw new Error(frame.error?.message)
    return frame.result as Summary
  }

  test("days split at the phone's local midnight", async () => {
    const h = fixture()
    const utc = await summary(h)
    expect(utc.byDay.map((day) => [day.day, day.turns])).toEqual([["2026-10-21", 4]])
    const beijing = await summary(h, { tz: 480 })
    expect(beijing.byDay.map((day) => [day.day, day.turns])).toEqual([["2026-10-21", 1], ["2026-10-22", 3]])
    expect(beijing.byDay[1]).toMatchObject({ inputTokens: 1210, costUsd: 1, costPartial: true, sessions: 3 })
    // UTC-16:30 would put the first row on 2026-10-20, but offsets stop at ±14 h.
    const samoa = await summary(h, { tz: -660 })
    expect(samoa.byDay.map((day) => [day.day, day.turns])).toEqual([["2026-10-21", 4]])
  })

  test("byHour splits at local midnight when asked", async () => {
    const h = fixture()
    const result = await summary(h, { tz: 480, hours: true })
    expect(result.byHour?.map((row) => row.hour)).toEqual([0, 1, 23])
    expect(result.byHour?.[0]).toMatchObject({ inputTokens: 210, turns: 2, sessions: 2, costUsd: 1, costPartial: true })
    expect(result.byHour?.[1]).toMatchObject({ inputTokens: 1000, reasoningTokens: 30 })
    expect(result.byHour?.[2]).toMatchObject({ inputTokens: 100, costUsd: 0.5 })
  })

  test("byHour is cached apart from the default summary", async () => {
    const h = fixture()
    expect("byHour" in (await summary(h, { tz: 480 }))).toBe(false)
    expect((await summary(h, { tz: 480, hours: true })).byHour).toHaveLength(3)
    for (const hours of [undefined, false, null]) {
      expect("byHour" in (await summary(h, { tz: 480, hours }))).toBe(false)
    }
  })

  test("hours must be a boolean", async () => {
    const frame = await fixture().call("usage.summary", { hours: "yes" })
    expect(frame.type).toBe("error")
    expect(frame.error).toMatchObject({ code: "invalid", message: "hours must be a boolean" })
  })

  test("byHour wraps before the local epoch and honors a half-open range independently of byDay", async () => {
    const h = harness(registryOf(usageAgent()))
    const from = 30 * 60_000
    const to = from + HOUR
    seed(h.store, [
      { session: "a", agent: "claude", at: from, usage: { inputTokens: 10 } },
      { session: "a", agent: "claude", at: to - 1, usage: { inputTokens: 5 } },
      { session: "b", agent: "claude", at: to, usage: { inputTokens: 20 } },
    ])
    const query = { tz: -90, hours: true, bucket: "none", from, to }
    const result = await summary(h, query)
    expect(result.byDay).toEqual([])
    expect(result.byHour).toMatchObject([{ hour: 23, inputTokens: 15, turns: 2, sessions: 1 }])
    expect((await summary(h, { ...query, from: to })).byHour).toEqual([])
  })

  test("totals, byAgent and byModel add up; cost sums only what was reported", async () => {
    const h = fixture()
    const result = await summary(h)
    expect(result.totals).toEqual({
      inputTokens: 1310,
      outputTokens: 131,
      cacheReadTokens: 50,
      cacheWriteTokens: 5,
      reasoningTokens: 30,
      costUsd: 1.5,
      costPartial: true,
      turns: 4,
      sessions: 3,
    })
    expect(result.byAgent).toEqual([
      { agent: "grok", label: "Grok", inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 30, costUsd: null, costPartial: false, turns: 1, sessions: 1 },
      { agent: "claude", label: "Claude Code", inputTokens: 310, outputTokens: 31, cacheReadTokens: 50, cacheWriteTokens: 5, reasoningTokens: 0, costUsd: 1.5, costPartial: true, turns: 3, sessions: 2 },
    ])
    expect(result.byModel.map((row) => [row.agent, row.model, row.inputTokens, row.costUsd, row.costPartial])).toEqual([
      ["grok", "", 1000, null, false],
      ["claude", "opus", 300, 1.5, false],
      ["claude", "sonnet", 10, null, false],
    ])
    expect(result.machine).toEqual({ name: expect.any(String) })
    expect(result.range).toEqual({ from: null, to: null })
  })

  test("from is inclusive, to exclusive; bucket none drops byDay", async () => {
    const h = fixture()
    const result = await summary(h, { from: AFTER_MIDNIGHT, to: AFTER_MIDNIGHT + HOUR, bucket: "none" })
    expect(result.range).toEqual({ from: AFTER_MIDNIGHT, to: AFTER_MIDNIGHT + HOUR })
    expect(result.byDay).toEqual([])
    expect(result.totals).toMatchObject({ inputTokens: 210, turns: 2, sessions: 2, costUsd: 1, costPartial: true })
  })

  test("an empty range returns zero totals and empty groups", async () => {
    const h = fixture()
    const result = await summary(h, { from: AFTER_MIDNIGHT + DAY })
    expect(result.totals).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
      costPartial: false,
      turns: 0,
      sessions: 0,
    })
    expect(result.byDay).toEqual([])
    expect(result.byAgent).toEqual([])
    expect(result.byModel).toEqual([])
  })

  test("bad params are invalid", async () => {
    const h = fixture()
    for (const params of [
      { from: 10, to: 5 },
      { from: "yesterday" },
      { to: Number.NaN },
      { bucket: "week" },
      { tz: 841 },
      { tz: -841 },
      { tz: 30.5 },
    ]) {
      const frame = await h.call("usage.summary", params)
      expect(frame.type).toBe("error")
      expect(frame.error?.code).toBe("invalid")
    }
    expect((await h.call("usage.summary", { tz: 840, from: 5, to: 5 })).type).toBe("result")
  })

  // 2,000 sessions of 25 turns each; a session's turns fall within two hours, about 20 sessions a day.
  test("50k rows summarise in under 50 ms", () => {
    const store = new Store(":memory:")
    const insert = store.db.query(
      `INSERT INTO usage_events(id, session_id, session_title, agent, model, turn_id, created_at,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd)
       VALUES (?, ?, 't', ?, ?, ?, ?, 100, 10, 50, 5, 1, ?)`,
    )
    const agents = ["claude", "codex", "grok", "copilot"]
    const start = Date.UTC(2026, 6, 1)
    store.transaction(() => {
      for (let i = 0; i < 50_000; i++) {
        const session = Math.floor(i / 25)
        const agent = agents[session % agents.length]!
        const at = start + session * 72 * 60_000 + (i % 25) * 4 * 60_000
        insert.run(crypto.randomUUID(), `00000000-0000-4000-8000-${String(session).padStart(12, "0")}`, agent, `${agent}-m${session % 3}`, crypto.randomUUID(), at, agent === "grok" ? null : 0.01)
      }
    })
    const query = { bucket: "day" as const, tz: 480, hours: false }
    const t0 = performance.now()
    const result = store.usageSummary(query)
    const first = performance.now() - t0
    const t1 = performance.now()
    store.usageSummary({ ...query, from: start + 30 * DAY })
    const ranged = performance.now() - t1
    console.log(`usage.summary 50k rows: ${first.toFixed(1)} ms all, ${ranged.toFixed(1)} ms from day 30`)
    expect(result.totals).toMatchObject({ inputTokens: 5_000_000, turns: 50_000, costPartial: true })
    expect(result.byDay.length).toBe(101)
    expect(result.byModel).toHaveLength(12)
    // Shared CI runners are several times slower than a Mac and share their cores; the 50 ms budget is for a Mac.
    expect(first).toBeLessThan(process.env.CI ? 250 : 50)
  })

  // perf-1112 round two (R6): the stats page re-read every event on each visit, 25 ms at 50k rows on a Mac.
  test("the same range is answered from memory until a usage event is written", () => {
    const store = new Store(":memory:")
    const session = store.createSession({ agent: "claude" })
    const query = { bucket: "day" as const, tz: 480, hours: false }
    const reads: string[] = []
    const query0 = store.db.query.bind(store.db)
    store.db.query = ((sql: string) => {
      if (sql.includes("FROM usage_events")) reads.push(sql)
      return query0(sql)
    }) as typeof store.db.query
    store.recordUsage(session.id, { turnId: "t1", agent: "claude", model: "m" }, { inputTokens: 10 })
    const first = store.usageSummary(query)
    for (let i = 0; i < 5; i++) expect(store.usageSummary(query)).toBe(first)
    expect(reads).toHaveLength(1)
    store.usageSummary({ ...query, from: 0 })
    expect(reads).toHaveLength(2)
    store.recordUsage(session.id, { turnId: "t2", agent: "claude", model: "m" }, { inputTokens: 5 })
    expect(store.usageSummary(query).totals.inputTokens).toBe(15)
    expect(reads).toHaveLength(3)
  })
})

describe("usage limits", () => {
  const quota = { plan: "plus", windows: [{ minutes: 300, usedPercent: 34, resetsAt: 1_793_400_000_000 }], updatedAt: 1 }

  test("usage.summary and usage.limits carry each reporting agent's limits; failures and hangs are left out", async () => {
    const codex: AgentAdapter = { ...scripted("codex", "Codex", async () => {}), limits: async () => quota }
    const claude: AgentAdapter = { ...scripted("claude", "Claude Code", async () => {}), limits: async () => ({ windows: [], updatedAt: 2 }) }
    const broken: AgentAdapter = {
      ...scripted("pi", "pi", async () => {}),
      limits: async () => {
        throw new Error("boom")
      },
    }
    const silent: AgentAdapter = { ...scripted("grok", "Grok", async () => {}), limits: async () => undefined }
    const h = harness(registryOf(codex, claude, broken, silent))
    const expected = [
      { agent: "codex", label: "Codex", ...quota },
      { agent: "claude", label: "Claude Code", windows: [], updatedAt: 2 },
    ]
    const limits = await h.call("usage.limits", {})
    expect((limits.result as { limits: unknown; refreshing: boolean }).limits).toEqual(expected)
    expect((limits.result as { refreshing: boolean }).refreshing).toBe(false)
    const summary = await h.call("usage.summary", {})
    expect(summary.type).toBe("result")
    expect((summary.result as { limits: unknown }).limits).toEqual(expected)
  })
})

// Owner 2026-11-18: the stats page showed Codex and Grok but no Claude. Claude's first read after a rudderd restart
// starts a CLI (2–6 s, longer on a busy Mac) and a read over the limit dropped the agent from the answer.
describe("usage limits that answer late", () => {
  const read = (percent: number, at: number) => ({ plan: "max", windows: [{ kind: "five_hour", minutes: 300, usedPercent: percent }], updatedAt: at })

  test("a read past the limit answers with the last numbers", async () => {
    let next: () => Promise<ReturnType<typeof read> | undefined> = async () => read(11, 1)
    const claude: AgentAdapter = { ...scripted("claude", "Claude Code", async () => {}), limits: () => next() }
    const h = harness(registryOf(claude), new Store(":memory:"), { quotaTimeoutMs: 20, quotaStaleMs: 0 })
    const first = await h.call("usage.limits", {})
    expect((first.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(11, 1) }])
    next = () => new Promise((resolve) => setTimeout(() => resolve(read(12, 2)), 200))
    const late = await h.call("usage.limits", {})
    expect((late.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(11, 1) }])
    next = async () => {
      throw new Error("boom")
    }
    const failed = await h.call("usage.summary", {})
    expect((failed.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(11, 1) }])
  })

  test("a late reading updates the fallback for the next request", async () => {
    const late = Promise.withResolvers<ReturnType<typeof read>>()
    let calls = 0
    const claude: AgentAdapter = {
      ...scripted("claude", "Claude Code", async () => {}),
      limits: async () => {
        calls += 1
        if (calls === 1) return read(90, 1)
        if (calls === 2) return late.promise
        return new Promise(() => {})
      },
    }
    const h = harness(registryOf(claude), new Store(":memory:"), { quotaTimeoutMs: 20, quotaStaleMs: 0 })
    await h.call("usage.limits", {})
    const [overdue, concurrent] = await Promise.all([h.call("usage.limits", {}), h.call("usage.summary", {})])
    expect((overdue.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(90, 1) }])
    expect((concurrent.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(90, 1) }])
    expect(calls).toBe(2)
    late.resolve(read(10, 2))
    await Bun.sleep(0)

    const updated = await h.call("usage.limits", {})
    expect((updated.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(10, 2) }])
  })

  // v225 Task 16: a slow agent with no earlier numbers used to be absent, then pop into the list when its read landed.
  test("a read past the limit with no earlier numbers still gets its row, empty, in adapter order", async () => {
    const slow: AgentAdapter = { ...scripted("antigravity", "Antigravity", async () => {}), limits: () => new Promise(() => {}) }
    const codex: AgentAdapter = { ...scripted("codex", "Codex", async () => {}), limits: async () => read(34, 1) }
    const h = harness(registryOf(slow, codex), new Store(":memory:"), { quotaTimeoutMs: 20 })
    const first = await h.call("usage.limits", {})
    expect((first.result as { limits: unknown }).limits).toEqual([
      { agent: "antigravity", label: "Antigravity", windows: [], updatedAt: expect.any(Number) },
      { agent: "codex", label: "Codex", ...read(34, 1) },
    ])
    // The placeholder is dated "now", never 1970: a client must not print 「1/1 08:00 取回」 under it.
    const placeholder = (first.result as { limits: { agent: string; updatedAt: number }[] }).limits[0]!
    expect(placeholder.updatedAt).toBeGreaterThan(1_700_000_000_000)
  })

  test("an agent that reports nothing is dropped, not kept from before", async () => {
    let next: ReturnType<typeof read> | undefined = read(11, 1)
    const claude: AgentAdapter = { ...scripted("claude", "Claude Code", async () => {}), limits: async () => next }
    const h = harness(registryOf(claude), new Store(":memory:"), { quotaTimeoutMs: 20, quotaStaleMs: 0 })
    await h.call("usage.limits", {})
    next = undefined
    const warm = await h.call("usage.limits", {})
    // Warm SWR serves cached snapshot immediately while dropping it in background and broadcasting the update.
    expect((warm.result as { refreshing: boolean }).refreshing).toBe(true)
    await Bun.sleep(10)
    const now = await h.call("usage.limits", {})
    expect((now.result as { limits: unknown }).limits).toEqual([])
  })

  // Owner 2026-12-05: after a restart a slow agent was missing from the stats page until its first read landed.
  test("the last numbers outlive a restart", async () => {
    const store = new Store(":memory:")
    const before: AgentAdapter = { ...scripted("claude", "Claude Code", async () => {}), limits: async () => read(40, 1) }
    await harness(registryOf(before), store, { quotaTimeoutMs: 20 }).call("usage.limits", {})
    let fail = false
    const after: AgentAdapter = {
      ...scripted("claude", "Claude Code", async () => {}),
      limits: () => (fail ? Promise.reject(new Error("timed out")) : new Promise(() => {})),
    }
    const restarted = harness(registryOf(after), store, { quotaTimeoutMs: 20 })
    const slow = await restarted.call("usage.limits", {})
    expect((slow.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(40, 1) }])
    fail = true
    const again = harness(registryOf(after), store, { quotaTimeoutMs: 20 })
    const failed = await again.call("usage.limits", {})
    expect((failed.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(40, 1) }])
  })

  test("an agent that reports nothing is forgotten across restarts too", async () => {
    const store = new Store(":memory:")
    let next: ReturnType<typeof read> | undefined = read(40, 1)
    const claude: AgentAdapter = { ...scripted("claude", "Claude Code", async () => {}), limits: async () => next }
    await harness(registryOf(claude), store, { quotaTimeoutMs: 20 }).call("usage.limits", {})
    next = undefined
    await harness(registryOf(claude), store, { quotaTimeoutMs: 20 }).call("usage.limits", {})
    await Bun.sleep(10)
    const silent: AgentAdapter = { ...scripted("claude", "Claude Code", async () => {}), limits: () => new Promise(() => {}) }
    const later = await harness(registryOf(silent), store, { quotaTimeoutMs: 20 }).call("usage.limits", {})
    // No old numbers come back; a still-silent agent is only an empty row (v225: laid out, nothing to show yet).
    expect((later.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", windows: [], updatedAt: expect.any(Number) }])
  })

  test("warmQuota reads every agent once so the first ask has numbers", async () => {
    let reads = 0
    const claude: AgentAdapter = {
      ...scripted("claude", "Claude Code", async () => {}),
      limits: () => {
        reads += 1
        return reads === 1 ? new Promise((resolve) => setTimeout(() => resolve(read(11, 1)), 60)) : new Promise(() => {})
      },
    }
    const h = harness(registryOf(claude), new Store(":memory:"), { quotaTimeoutMs: 20 })
    await h.service.warmQuota()
    const first = await h.call("usage.limits", {})
    expect((first.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...read(11, 1) }])
  })
})

describe("usage limits SWR, push, and cache protection", () => {
  const sample = (percent: number, at = Date.now()): AgentQuota => ({
    plan: "max",
    windows: [{ kind: "five_hour", minutes: 300, usedPercent: percent }],
    updatedAt: at,
  })

  async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
    const started = Date.now()
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out")
      await Bun.sleep(5)
    }
  }

  test("usage.summary returns immediately (< 100ms) even when a provider takes 3000ms", async () => {
    const store = new Store(":memory:")
    const cached = sample(22, 1)
    store.setMeta("quota.last", JSON.stringify({ claude: cached }))
    let releaseSlow: (() => void) | undefined
    const slow: AgentAdapter = {
      ...scripted("claude", "Claude Code", async () => {}),
      limits: () =>
        new Promise<AgentQuota>((resolve) => {
          const timer = setTimeout(() => resolve(sample(55, Date.now())), 3000)
          timer.unref?.()
          releaseSlow = () => {
            clearTimeout(timer)
            resolve(sample(55, Date.now()))
          }
        }),
    }
    const h = harness(registryOf(slow), store)
    const t0 = performance.now()
    const frame = await h.call("usage.summary", {})
    const elapsed = performance.now() - t0
    expect(frame.type).toBe("result")
    expect(elapsed).toBeLessThan(100)
    expect((frame.result as { limits: unknown }).limits).toEqual([{ agent: "claude", label: "Claude Code", ...cached }])
    releaseSlow?.()
    await h.service.shutdown(50)
  })

  test("usage.limits SWR returns cached snapshot immediately and broadcasts usage.limits.updated when slow provider finishes", async () => {
    const store = new Store(":memory:")
    const oldQuota = sample(18, 1)
    store.setMeta("quota.last", JSON.stringify({ claude: oldQuota }))
    const deferred = Promise.withResolvers<AgentQuota>()
    const slow: AgentAdapter = {
      ...scripted("claude", "Claude Code", async () => {}),
      limits: () => deferred.promise,
    }
    const h = harness(registryOf(slow), store)
    const t0 = performance.now()
    const first = await h.call("usage.limits", {})
    const elapsed = performance.now() - t0
    expect(first.type).toBe("result")
    expect(elapsed).toBeLessThan(50)
    expect(first.result).toMatchObject({
      limits: [{ agent: "claude", label: "Claude Code", ...oldQuota }],
      refreshing: true,
    })

    const freshQuota = sample(47, Date.now())
    deferred.resolve(freshQuota)
    await waitFor(() =>
      h.frames.some(
        (frame) =>
          frame.name === "usage.limits.updated" &&
          (frame.payload as { refreshing?: boolean } | undefined)?.refreshing === false,
      ),
    )
    const push = h.frames.filter((frame) => frame.name === "usage.limits.updated").at(-1)
    expect(push?.payload).toMatchObject({
      limits: [{ agent: "claude", label: "Claude Code", ...freshQuota }],
      refreshing: false,
    })
  })

  test("usage.limits { force: true } bypasses adapter TTL", async () => {
    let reads = 0
    const limitsFn = cachedQuota(
      "Test",
      async () => {
        reads += 1
        return sample(10 + reads, Date.now())
      },
      60_000,
    )
    const adapter: AgentAdapter = {
      ...scripted("grok", "Grok", async () => {}),
      limits: (opts?: QuotaReadOptions) => limitsFn(opts),
    }
    const h = harness(registryOf(adapter))
    const first = await h.call("usage.limits", {})
    expect(first.type).toBe("result")
    expect(reads).toBe(1)

    // Within 60s TTL, normal usage.limits does not re-read adapter.
    await h.call("usage.limits", {})
    expect(reads).toBe(1)

    // With force: true, adapter TTL is bypassed and read count increments.
    const forced = await h.call("usage.limits", { force: true })
    expect(forced.type).toBe("result")
    expect((forced.result as { refreshing?: boolean }).refreshing).toBe(true)
    await waitFor(() =>
      h.frames.some(
        (frame) =>
          frame.name === "usage.limits.updated" &&
          (frame.payload as { refreshing?: boolean } | undefined)?.refreshing === false,
      ),
    )
    expect(reads).toBe(2)
  })

  test("transient timeout or ACP error preserves persisted SQLite lastQuota", async () => {
    const store = new Store(":memory:")
    const valid = sample(33, 1)
    store.setMeta("quota.last", JSON.stringify({ grok: valid }))

    let mode: "timeout" | "error" = "timeout"
    const limitsFn = cachedQuota(
      "Grok",
      async () => {
        if (mode === "timeout") throw new Error("Grok did not answer _x.ai/account/usage within 15000 ms")
        throw new Error("ACP transport closed")
      },
      { ttlMs: 60_000, transientBackoffMs: 30_000 },
    )
    const adapter: AgentAdapter = {
      ...scripted("grok", "Grok", async () => {}),
      limits: (opts?: QuotaReadOptions) => limitsFn(opts),
    }
    const h = harness(registryOf(adapter), store)
    const doneUpdates = () =>
      h.frames.filter(
        (frame) =>
          frame.name === "usage.limits.updated" &&
          (frame.payload as { refreshing?: boolean } | undefined)?.refreshing === false,
      ).length
    const res1 = await h.call("usage.limits", {})
    expect((res1.result as { limits: unknown }).limits).toEqual([{ agent: "grok", label: "Grok", ...valid }])
    await waitFor(() => doneUpdates() >= 1)
    expect(JSON.parse(store.getMeta("quota.last") ?? "{}")).toEqual({ grok: valid })

    const beforeForce = doneUpdates()
    mode = "error"
    const res2 = await h.call("usage.limits", { force: true })
    expect((res2.result as { limits: unknown }).limits).toEqual([{ agent: "grok", label: "Grok", ...valid }])
    await waitFor(() => doneUpdates() >= beforeForce + 1)
    expect(JSON.parse(store.getMeta("quota.last") ?? "{}")).toEqual({ grok: valid })
  })

  test("Claude fetchUsage timeout does not blacklist get_usage for 10 minutes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-claude-quota-timeout-"))
    const fixturesDir = join(import.meta.dir, "adapter", "fixtures", "claude")
    const fakeClaude = join(fixturesDir, "fake-claude.ts")
    const usageFixture = join(fixturesDir, "usage.jsonl")
    const hangFixture = join(dir, "hang-usage.jsonl")
    writeFileSync(hangFixture, `${JSON.stringify({ get_usage: "hang" })}\n`)
    const claudeSpec = BUILTIN_AGENTS.find((entry) => entry.spec.id === "claude")!.spec
    let spawns = 0
    let clock = 1_000_000
    const adapter = createClaudeAdapter({
      spec: claudeSpec,
      command: process.execPath,
      usageTimeoutMs: 1_500,
      now: () => clock,
      args: (base) => {
        const scenario = spawns === 0 ? hangFixture : usageFixture
        const log = join(dir, `stdin-${spawns}.jsonl`)
        spawns += 1
        return [fakeClaude, scenario, log, ...base]
      },
    })
    try {
      // First attempt times out: throws transient error instead of caching 10-min "unsupported".
      await expect(adapter.limits!()).rejects.toThrow(/did not answer get_usage/i)
      expect(spawns).toBe(1)

      // Within 30s transient backoff, does not hammer CLI.
      clock += 10_000
      await expect(adapter.limits!()).rejects.toThrow(/did not answer get_usage/i)
      expect(spawns).toBe(1)

      // After 35s (> 30s transient backoff, << 10 min unsupported backoff), retry succeeds!
      clock += 25_000
      const quota = await adapter.limits!()
      expect(spawns).toBe(2)
      expect(quota?.plan).toBe("max")
      expect(quota?.windows).toHaveLength(3)
    } finally {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)

  test("unauthenticated Grok enters 15-minute backoff instead of hammering on every call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-grok-unauth-"))
    const scenarioPath = join(dir, "scenario.json")
    const logPath = join(dir, "log.jsonl")
    writeFileSync(
      scenarioPath,
      JSON.stringify({
        initialize: { protocolVersion: 1, agentInfo: { name: "grok", version: "2.0.1" }, agentCapabilities: {} },
        newSession: {},
        turns: {},
        rpc: {
          "_x.ai/account/usage": { error: { code: -32000, message: "Authentication required" } },
        },
      }),
    )
    const grokSpec = BUILTIN_AGENTS.find((entry) => entry.spec.id === "grok")!.spec
    let credStamp = 0
    const adapter = createAcpAdapter({
      spec: grokSpec,
      command: [process.execPath, join(import.meta.dir, "adapter", "fixtures", "acp", "fake-agent.ts"), scenarioPath, logPath],
      credentialStamp: () => credStamp,
    })
    const h = harness(registryOf(adapter))
    try {
      const r1 = await h.call("usage.limits", {})
      const framesAfterFirst = h.frames.filter((frame) => frame.name === "usage.limits.updated").length
      const r2 = await h.call("usage.limits", {})
      const r3 = await h.call("usage.limits", {})
      // Backed-off provider must not stay refreshing or emit redundant broadcasts.
      expect((r1.result as { refreshing: boolean }).refreshing).toBe(false)
      expect((r2.result as { refreshing: boolean }).refreshing).toBe(false)
      expect((r3.result as { refreshing: boolean }).refreshing).toBe(false)
      expect(h.frames.filter((frame) => frame.name === "usage.limits.updated")).toHaveLength(framesAfterFirst)
      const methods = () =>
        readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => (JSON.parse(line) as { method?: string }).method)
      expect(methods().filter((method) => method === "_x.ai/account/usage")).toHaveLength(1)

      // Credential update clears the 15-min auth backoff in both agent-catalog and cachedQuota.
      credStamp = Date.now() + 10_000
      await h.call("usage.limits", {})
      expect(methods().filter((method) => method === "_x.ai/account/usage")).toHaveLength(2)
    } finally {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    }

    // Verify 15-minute auth backoff vs 60s normal TTL and credential-change clearing using a deterministic clock.
    let clock = 1_000_000
    let attempts = 0
    let credAt = 0
    const authCached = cachedQuota(
      "Grok",
      async () => {
        attempts += 1
        throw new Error("Authentication required")
      },
      { now: () => clock, credentialsChangedAt: () => credAt },
    )
    await expect(authCached()).rejects.toThrow(/Authentication required/i)
    clock += 10 * 60_000 // 10 min > 60s TTL, still inside 15 min auth backoff
    await expect(authCached()).rejects.toThrow(/Authentication required/i)
    expect(attempts).toBe(1)
    credAt = clock + 1 // credential file changed -> bypasses remaining auth backoff
    await expect(authCached()).rejects.toThrow(/Authentication required/i)
    expect(attempts).toBe(2)
    clock += 16 * 60_000 // > 15 min auth backoff
    await expect(authCached()).rejects.toThrow(/Authentication required/i)
    expect(attempts).toBe(3)
  })

  test("concurrent cold-start usage.limits callers do not drop usage.limits.updated when first caller times out while second still waits", async () => {
    const slowQuota = sample(77, Date.now())
    const deferred = Promise.withResolvers<AgentQuota>()
    const slow: AgentAdapter = { ...scripted("claude", "Claude Code", async () => {}), limits: () => deferred.promise }
    const h = harness(registryOf(slow), new Store(":memory:"), { quotaColdWaitMs: 60 })

    // Client A enters cold-start wait at t=0.
    const callA = h.call("usage.limits", {})
    // Client B enters cold-start wait 40ms later, so it is still waiting when Client A times out at ~60ms.
    await Bun.sleep(40)
    const callB = h.call("usage.limits", {})

    const resA = await callA
    expect(resA.type).toBe("result")
    expect(resA.result).toMatchObject({
      limits: [{ agent: "claude", label: "Claude Code", windows: [], updatedAt: expect.any(Number) }],
      refreshing: true,
    })

    // Resolve slow provider while Client B is still inside its cold-start wait window.
    deferred.resolve(slowQuota)
    const resB = await callB
    expect(resB.type).toBe("result")
    expect(resB.result).toMatchObject({
      limits: [{ agent: "claude", label: "Claude Code", ...slowQuota }],
      refreshing: false,
    })

    // Client A must still receive usage.limits.updated with the fresh quota and refreshing: false.
    await waitFor(() =>
      h.frames.some(
        (frame) =>
          frame.name === "usage.limits.updated" &&
          (frame.payload as { refreshing?: boolean } | undefined)?.refreshing === false,
      ),
    )
    const push = h.frames.filter((frame) => frame.name === "usage.limits.updated").at(-1)
    expect(push?.payload).toMatchObject({
      limits: [{ agent: "claude", label: "Claude Code", ...slowQuota }],
      refreshing: false,
    })
  })

  test("cold start usage.limits waits up to quotaColdWaitMs, returns partial results + refreshing, and pushes remaining providers", async () => {
    const fastQuota = sample(25, Date.now())
    const slowQuota = sample(60, Date.now())
    const slowDeferred = Promise.withResolvers<AgentQuota>()
    const fast: AgentAdapter = { ...scripted("codex", "Codex", async () => {}), limits: async () => fastQuota }
    const slow: AgentAdapter = { ...scripted("claude", "Claude Code", async () => {}), limits: () => slowDeferred.promise }
    const h = harness(registryOf(fast, slow), new Store(":memory:"), { quotaColdWaitMs: 30 })

    const first = await h.call("usage.limits", {})
    expect(first.type).toBe("result")
    expect(first.result).toMatchObject({
      limits: [
        { agent: "codex", label: "Codex", ...fastQuota },
        { agent: "claude", label: "Claude Code", windows: [], updatedAt: expect.any(Number) },
      ],
      refreshing: true,
    })

    slowDeferred.resolve(slowQuota)
    await waitFor(() =>
      h.frames.some(
        (frame) =>
          frame.name === "usage.limits.updated" &&
          (frame.payload as { refreshing?: boolean } | undefined)?.refreshing === false,
      ),
    )
    const push = h.frames.filter((frame) => frame.name === "usage.limits.updated").at(-1)
    expect(push?.payload).toMatchObject({
      limits: [
        { agent: "codex", label: "Codex", ...fastQuota },
        { agent: "claude", label: "Claude Code", ...slowQuota },
      ],
      refreshing: false,
    })
  })
})

describe("usage backfill", () => {
  test("an install without usage_events gets one row per session with usage, once", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-usage-"))
    try {
      const path = join(dir, "rudder.sqlite")
      const old = new Store(path)
      const used = old.createSession({ title: "Old work", agent: "codex", model: "gpt-5" })
      const empty = old.createSession({ title: "Nothing yet" })
      old.patchSession(used.id, { usage: { inputTokens: 500, outputTokens: 50, costUsd: 0.75, contextUsed: 10, contextSize: 100 } })
      old.db.query("UPDATE sessions SET updated_at = 1700000000000 WHERE id = ?").run(used.id)
      old.db.query("UPDATE sessions SET usage = '{}' WHERE id = ?").run(empty.id)
      // Simulate the schema before this table existed.
      old.db.exec("DROP TABLE usage_events")
      old.db.close()

      const upgraded = new Store(path)
      const rows = upgraded.db.query("SELECT * FROM usage_events").all() as UsageEventRow[]
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        session_id: used.id,
        session_title: "Old work",
        agent: "codex",
        model: "gpt-5",
        turn_id: "backfill",
        created_at: 1700000000000,
        input_tokens: 500,
        output_tokens: 50,
        cache_read_tokens: 0,
        cost_usd: 0.75,
        context_used: 10,
        context_size: 100,
      })
      const summary = upgraded.usageSummary({ bucket: "day", tz: 0, hours: false })
      // A backfilled row carries totals, not a turn count.
      expect(summary.totals).toMatchObject({ inputTokens: 500, turns: 0, sessions: 1 })
      upgraded.db.close()

      const again = new Store(path)
      expect((again.db.query("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number }).n).toBe(1)
      again.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test("context observations reach the session without billing and ignore older observations", async () => {
  const h = harness(registryOf(scripted("claude", "Claude", async (_, ctx) => {
    for (const [used, at] of [[17, 10], [0, 12], [99, 11]] as const)
      await ctx.emit({ type: "contextSnapshot", used, size: 100, observedAt: at })
  })))
  const id = await h.create({ agent: "claude" })
  await h.turn(id, "sample context")
  expect(JSON.parse(h.store.getSession(id)!.usage!)).toMatchObject({ contextUsed: 0, contextSize: 100, contextObservedAt: 12 })
  expect(h.events(id)).toHaveLength(0)
})

test("changing the window rejects old samples and preserves billing totals", () => {
  const store = new Store(":memory:")
  const id = store.createSession({ title: "Window", agent: "codex" }).id
  const turn = { turnId: "turn", agent: "codex", model: "" }
  store.recordUsage(id, turn, { inputTokens: 7 })
  store.patchContextUsage(id, 12, 100, 1000)
  store.patchSession(id, { contextWindow: 200 })
  store.patchContextUsage(id, 80, 100, 1001)
  store.recordUsage(id, turn, { inputTokens: 2, contextUsed: 80, contextSize: 100 })
  expect(JSON.parse(store.getSession(id)!.usage!)).toEqual({ inputTokens: 9 })
  store.patchContextUsage(id, 0, 200)
  expect(JSON.parse(store.getSession(id)!.usage!)).toMatchObject({ inputTokens: 9, contextUsed: 0, contextSize: 200 })
  store.clearMessages(id)
  expect(JSON.parse(store.getSession(id)!.usage!)).toEqual({ inputTokens: 9 })
})

test("billing cannot mix incomplete or invalid readings into a legacy pair", () => {
  const store = new Store(":memory:")
  const id = store.createSession({ title: "Legacy", agent: "codex" }).id
  store.patchSession(id, { usage: { contextUsed: 10, contextSize: 100 } })
  for (const usage of [{ contextUsed: 50 }, { contextUsed: -1, contextSize: 99 }])
    store.recordUsage(id, { turnId: "t", agent: "codex", model: "" }, { ...usage, outputTokens: 1 })
  expect(JSON.parse(store.getSession(id)!.usage!)).toEqual({ contextUsed: 10, contextSize: 100, outputTokens: 2 })
})
