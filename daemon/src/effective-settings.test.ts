import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { FAKE_SPEC } from "./adapter/fake"
import type { AdapterRegistry } from "./adapter"
import type { AgentAdapter, AgentModel, EffectiveReport } from "./adapter/types"
import { pairDevice } from "./pair"
import { invokeFrame, type Frame } from "./protocol"
import { startServer } from "./server"
import { SessionService } from "./session-service"
import {
  type EffectiveDefault,
  type StoredEffective,
  configuredDefault,
  effectiveDefault,
  mergeDefault,
  resolveEffective,
} from "./session/effective-settings"
import { Store } from "./store"
import { scaled } from "./test-support/wait"

const CATALOG: AgentModel[] = [
  { id: "gpt-a", label: "GPT A", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
  { id: "gpt-b", label: "GPT B", efforts: ["low", "high"], defaultEffort: "low" },
]

const observed = (over: Partial<StoredEffective> = {}): StoredEffective => ({
  agent: "codex", choice: { model: "", effort: "" }, model: "gpt-b", label: "GPT B", effort: "high", at: 50, ...over,
})

describe("resolveEffective priority", () => {
  const config: EffectiveDefault = { model: { id: "gpt-b", label: "GPT B" }, effort: "high", source: "config" }
  const cases: Array<[string, Parameters<typeof resolveEffective>[0], ReturnType<typeof resolveEffective>]> = [
    ["nothing known", { agent: "codex", choice: { model: "", effort: "" }, at: 1 }, undefined],
    ["the choice alone, labelled from the list",
      { agent: "codex", choice: { model: "gpt-b", effort: "low" }, catalog: CATALOG, at: 1 },
      { model: { id: "gpt-b", label: "GPT B" }, effort: "low", source: "session", at: 1 }],
    ["the agent's fresh report beats the choice",
      { agent: "codex", choice: { model: "", effort: "" }, observed: observed(), fallback: config, catalog: CATALOG, at: 1 },
      { model: { id: "gpt-b", label: "GPT B" }, effort: "high", source: "agent", at: 50 }],
    ["a report heard under another choice is stale",
      { agent: "codex", choice: { model: "gpt-a", effort: "" }, observed: observed(), catalog: CATALOG, at: 1 },
      { model: { id: "gpt-a", label: "GPT A" }, effort: "medium", source: "catalog", at: 1 }],
    ["a report for another agent is stale",
      { agent: "claude", choice: { model: "", effort: "" }, observed: observed(), at: 1 }, undefined],
    ["config beats the list when the choice is unset",
      { agent: "codex", choice: { model: "", effort: "" }, fallback: config, catalog: CATALOG, at: 1 },
      { model: { id: "gpt-b", label: "GPT B" }, effort: "high", source: "config", at: 1 }],
    ["a chosen model with no effort takes that model's listed default, named as the list's guess",
      { agent: "codex", choice: { model: "gpt-b", effort: "" }, fallback: config, catalog: CATALOG, at: 1 },
      { model: { id: "gpt-b", label: "GPT B" }, effort: "low", source: "catalog", at: 1 }],
    ["a report with the model only keeps the choice's effort",
      { agent: "claude", choice: { model: "", effort: "high" }, observed: { agent: "claude", choice: { model: "", effort: "high" }, model: "opus", label: "Opus 5.5", at: 9 }, at: 1 },
      { model: { id: "opus", label: "Opus 5.5" }, effort: "high", source: "session", at: 9 }],
  ]
  for (const [name, input, expected] of cases) test(name, () => expect(resolveEffective(input)).toEqual(expected))
})

describe("mergeDefault", () => {
  test("Codex config disagreeing with the catalog's isDefault: the config wins", () => {
    const report: EffectiveReport = { model: "gpt-b", effort: "high", source: "config" }
    expect(mergeDefault(report, CATALOG, "catalog")).toEqual({ model: { id: "gpt-b", label: "GPT B" }, effort: "high", source: "config" })
  })

  test("a config naming only the effort keeps the catalog's model and is no stronger than it", () => {
    expect(mergeDefault({ effort: "high", source: "config" }, CATALOG, "catalog"))
      .toEqual({ model: { id: "gpt-a", label: "GPT A" }, effort: "high", source: "catalog" })
  })

  test("a config naming only the model takes that model's listed effort", () => {
    expect(mergeDefault({ model: "gpt-b", source: "config" }, CATALOG, "catalog"))
      .toEqual({ model: { id: "gpt-b", label: "GPT B" }, effort: "low", source: "catalog" })
  })

  test("no config: the list's own default, under the adapter's declared source", () => {
    expect(mergeDefault(undefined, CATALOG, "agent")).toEqual({ model: { id: "gpt-a", label: "GPT A" }, effort: "medium", source: "agent" })
    expect(mergeDefault(undefined, [{ id: "x", label: "X", efforts: [] }], "catalog")).toBeUndefined()
  })
})

function adapterWith(over: Partial<AgentAdapter> = {}, id = "codex"): AgentAdapter {
  return { spec: { ...FAKE_SPEC, id, label: id }, reply: async () => {}, ...over }
}

describe("configuredDefault cache", () => {
  test("one read per (agent, cwd, config mtime); a changed config is read again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-effective-"))
    try {
      const file = join(dir, "config.toml")
      await Bun.write(file, "model = 'a'")
      let reads = 0
      const adapter = adapterWith({
        effectiveConfigPaths: () => [file],
        effectiveSettings: async () => {
          reads += 1
          return { model: `m${reads}`, source: "config" }
        },
      })
      expect(await configuredDefault(adapter, dir, 1_000)).toEqual({ model: "m1", source: "config" })
      expect(await configuredDefault(adapter, dir, 2_000)).toEqual({ model: "m1", source: "config" })
      expect(await configuredDefault(adapter, "/elsewhere", 2_000)).toEqual({ model: "m2", source: "config" })
      await Bun.write(file, "model = 'b'")
      const { utimesSync } = await import("node:fs")
      utimesSync(file, new Date(), new Date(Date.now() + 5_000))
      expect(await configuredDefault(adapter, dir, 3_000)).toEqual({ model: "m3", source: "config" })
      expect(reads).toBe(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a failed read falls back to the list and is not retried for a minute (N2)", async () => {
    let reads = 0
    const adapter = adapterWith({ effectiveSettings: async () => {
      reads += 1
      throw new Error("Claude get_settings probe did not answer")
    } })
    expect(await effectiveDefault(adapter, "/x", CATALOG)).toEqual({ model: { id: "gpt-a", label: "GPT A" }, effort: "medium", source: "catalog" })
    expect(await effectiveDefault(adapter, "/x", CATALOG)).toEqual({ model: { id: "gpt-a", label: "GPT A" }, effort: "medium", source: "catalog" })
    expect(await configuredDefault(adapter, "/x")).toBeUndefined()
    expect(reads).toBe(1)
    // A minute later it is tried again.
    expect(await configuredDefault(adapter, "/x", Date.now() + 61_000)).toBeUndefined()
    expect(reads).toBe(2)
  })

  test("a failed re-read keeps the previous answer", async () => {
    let reads = 0
    const adapter = adapterWith({ effectiveSettings: async () => {
      reads += 1
      if (reads > 1) throw new Error("gone")
      return { model: "gpt-b", source: "config" }
    } })
    expect(await configuredDefault(adapter, "/y")).toEqual({ model: "gpt-b", source: "config" })
    expect(await configuredDefault(adapter, "/y", Date.now() + 11 * 60_000)).toEqual({ model: "gpt-b", source: "config" })
    expect(reads).toBe(2)
  })

  test("stale-while-revalidate: a changed config answers with the old value at once and the new one next time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-effective-swr-"))
    try {
      const file = join(dir, "config.toml")
      await Bun.write(file, "a")
      let reads = 0
      let release = () => {}
      const adapter = adapterWith({
        listModels: async () => CATALOG,
        effectiveConfigPaths: () => [file],
        effectiveSettings: async () => {
          reads += 1
          if (reads === 2) await new Promise<void>((resolve) => { release = resolve })
          return { model: reads === 1 ? "gpt-b" : "gpt-a", source: "config" }
        },
      })
      expect((await effectiveDefault(adapter, dir, CATALOG))?.model?.id).toBe("gpt-b")
      const { utimesSync } = await import("node:fs")
      utimesSync(file, new Date(), new Date(Date.now() + 5_000))
      const started = Date.now()
      // The second read hangs: the old answer comes back without waiting for it.
      expect((await effectiveDefault(adapter, dir, CATALOG))?.model?.id).toBe("gpt-b")
      expect(Date.now() - started).toBeLessThan(scaled(200))
      expect(reads).toBe(2)
      release()
      await Bun.sleep(10)
      expect((await effectiveDefault(adapter, dir, CATALOG))?.model?.id).toBe("gpt-a")
      expect(reads).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a first read waits at most ~300 ms by default, then lands in the cache for the next call", async () => {
    let finish = (_value: EffectiveReport) => {}
    const adapter = adapterWith({ effectiveSettings: () => new Promise<EffectiveReport>((resolve) => { finish = resolve }) })
    const started = Date.now()
    expect(await effectiveDefault(adapter, "/first", CATALOG)).toEqual({ model: { id: "gpt-a", label: "GPT A" }, effort: "medium", source: "catalog" })
    expect(Date.now() - started).toBeLessThan(scaled(1_000))
    finish({ model: "gpt-b", effort: "high", source: "config" })
    await Bun.sleep(10)
    expect(await effectiveDefault(adapter, "/first", CATALOG)).toEqual({ model: { id: "gpt-b", label: "GPT B" }, effort: "high", source: "config" })
  })

  test("a slow config read does not hold models.list past the wait", async () => {
    const adapter = adapterWith({ effectiveSettings: () => new Promise(() => {}) })
    const started = Date.now()
    expect(await effectiveDefault(adapter, "/slow", CATALOG, 30)).toEqual({ model: { id: "gpt-a", label: "GPT A" }, effort: "medium", source: "catalog" })
    expect(Date.now() - started).toBeLessThan(scaled(1_000))
  })
})

function harness(adapter: AgentAdapter, store = new Store(":memory:")) {
  const events: Frame[] = []
  const registry: AdapterRegistry = { get: (id) => (id === adapter.spec.id ? adapter : undefined), list: () => [adapter] }
  const service = new SessionService(store, registry, (frame) => events.push(frame))
  return { store, events, service }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

type Row = { id: string; model: string; effort: string; resolved?: Record<string, unknown>; updatedAt: number; version: number }

describe("session rows carry resolved", () => {
  test("an effective report is persisted, published by session.upsert, and survives a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-effective-db-"))
    try {
      const path = join(dir, "rudder.db")
      const adapter = adapterWith({
        listModels: async () => CATALOG,
        reply: async (_text, ctx) => {
          ctx.emit({ type: "native", nativeId: "thr-1" })
          await ctx.emit({ type: "effective", model: "gpt-b", effort: "high" })
        },
      })
      const h = harness(adapter, new Store(path))
      await h.service.invoke("models.list", { agent: "codex" }, "warm")
      const created = await h.service.invoke("session.create", { agent: "codex", title: "t" }, "c")
      const id = (created.result as { session: Row }).session.id
      const before = (created.result as { session: Row }).session
      expect(before.resolved).toBeUndefined()
      const sent = await h.service.invoke("message.send", { sessionId: id, text: "go" }, "m")
      expect(sent.error).toBeUndefined()
      await waitFor(() => h.events.some((frame) => frame.name === "session.upsert" && (frame.payload as Row).resolved !== undefined))
      const upsert = h.events.filter((frame) => frame.name === "session.upsert").map((frame) => frame.payload as Row).find((row) => row.resolved)!
      expect(upsert.resolved).toEqual({ model: { id: "gpt-b", label: "GPT B" }, effort: "high", source: "agent", at: expect.any(Number) })
      // A report is not a content change: the list order key stays; the sync version moves so deltas carry it.
      const row = h.store.getSession(id)!
      expect(JSON.parse(row.effective_settings!)).toMatchObject({ agent: "codex", choice: { model: "", effort: "" }, model: "gpt-b", label: "GPT B", effort: "high" })
      await waitFor(() => h.store.getSession(id)?.status === "idle")
      await Bun.sleep(20)
      h.store.close()
      const again = harness(adapter, new Store(path))
      const listed = await again.service.invoke("session.get", { id }, "g")
      expect((listed.result as { session: Row }).session.resolved).toMatchObject({ model: { id: "gpt-b" }, effort: "high", source: "agent" })
      again.store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the same report again writes nothing; a changed choice makes the old report stale", async () => {
    const adapter = adapterWith({
      listModels: async () => CATALOG,
      reply: async (_text, ctx) => {
        await ctx.emit({ type: "effective", model: "gpt-a", effort: "medium" })
      },
    })
    const h = harness(adapter)
    await h.service.invoke("models.list", { agent: "codex" }, "warm")
    const created = await h.service.invoke("session.create", { agent: "codex", title: "t" }, "c")
    const id = (created.result as { session: Row }).session.id
    await h.service.invoke("message.send", { sessionId: id, text: "one" }, "m1")
    await waitFor(() => h.store.getSession(id)?.effective_settings != null && h.store.getSession(id)?.status === "idle")
    const first = h.store.getSession(id)!
    await h.service.invoke("message.send", { sessionId: id, text: "two" }, "m2")
    await waitFor(() => h.store.getSession(id)?.status === "idle" && (h.store.getSession(id)?.version ?? 0) > (first.version ?? 0))
    expect(h.store.getSession(id)!.effective_settings).toBe(first.effective_settings)
    const patched = await h.service.invoke("session.patch", { id, model: "gpt-b" }, "p")
    expect(patched.error).toBeUndefined()
    const shown = (await h.service.invoke("session.get", { id }, "g")).result as { session: Row }
    expect(shown.session.resolved).toMatchObject({ model: { id: "gpt-b", label: "GPT B" }, effort: "low", source: "catalog" })
  })

  test("a report that lands after the user changed the model belongs to the turn's choice, not the new one", async () => {
    let release = () => {}
    const adapter = adapterWith({
      listModels: async () => CATALOG,
      reply: async (_text, ctx) => {
        await new Promise<void>((resolve) => { release = resolve })
        await ctx.emit({ type: "effective", model: "gpt-a", effort: "medium" })
      },
    })
    const h = harness(adapter)
    await h.service.invoke("models.list", { agent: "codex" }, "warm")
    const created = await h.service.invoke("session.create", { agent: "codex", title: "t" }, "c")
    const id = (created.result as { session: Row }).session.id
    await h.service.invoke("message.send", { sessionId: id, text: "one" }, "m1")
    await waitFor(() => h.store.getSession(id)?.status === "running")
    expect((await h.service.invoke("session.patch", { id, model: "gpt-b" }, "p")).error).toBeUndefined()
    release()
    await waitFor(() => h.store.getSession(id)?.effective_settings != null)
    expect(JSON.parse(h.store.getSession(id)!.effective_settings!).choice).toEqual({ model: "", effort: "" })
    const shown = (await h.service.invoke("session.get", { id }, "g")).result as { session: Row }
    expect(shown.session.resolved).toMatchObject({ model: { id: "gpt-b" }, source: "catalog" })
  })

  test("a report without a running turn's session is ignored; an empty report writes nothing", async () => {
    const adapter = adapterWith({ reply: async (_text, ctx) => {
      await ctx.emit({ type: "effective" })
    } })
    const h = harness(adapter)
    const created = await h.service.invoke("session.create", { agent: "codex", title: "t" }, "c")
    const id = (created.result as { session: Row }).session.id
    await h.service.invoke("message.send", { sessionId: id, text: "one" }, "m1")
    await waitFor(() => h.store.getSession(id)?.status === "idle")
    expect(h.store.getSession(id)!.effective_settings ?? null).toBeNull()
  })
})

describe("models.list effective", () => {
  test("Codex-style: config/read names another model than model/list's isDefault, and the config wins", async () => {
    const adapter = adapterWith({
      listModels: async () => CATALOG,
      effectiveSettings: async () => ({ model: "gpt-b", effort: "high", source: "config" }),
    })
    const h = harness(adapter)
    const reply = await h.service.invoke("models.list", { agent: "codex", cwd: tmpdir() }, "m")
    expect((reply.result as { effective: unknown }).effective).toEqual({ model: { id: "gpt-b", label: "GPT B" }, effort: "high", source: "config" })
    expect((reply.result as { models: AgentModel[] }).models).toEqual(CATALOG)
  })

  test("an agent whose list marks its live default says so; one with no default omits the field", async () => {
    const live = harness(adapterWith({ listModels: async () => CATALOG, catalogDefaultSource: "agent" }, "pi"))
    const reply = await live.service.invoke("models.list", { agent: "pi" }, "m")
    expect((reply.result as { effective: unknown }).effective).toEqual({ model: { id: "gpt-a", label: "GPT A" }, effort: "medium", source: "agent" })
    const plain = harness(adapterWith({ listModels: async () => [{ id: "x", label: "X", efforts: [] }] }, "plain"))
    const bare = await plain.service.invoke("models.list", { agent: "plain" }, "m")
    expect("effective" in (bare.result as object)).toBe(false)
  })

  test("hello advertises effectiveSettings", async () => {
    const h = harness(adapterWith())
    const hello = await h.service.invoke("hello", {}, "h")
    expect((hello.result as { features: string[] }).features).toContain("effectiveSettings")
  })

  test("server.ts WebSocket hello preserves effectiveSettings and compaction without enabling unrequested wire features", async () => {
    const store = new Store(":memory:")
    const paired = pairDevice(store, "iPhone")
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      tls: null,
      adapter: adapterWith(),
    })
    const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, {
      headers: { authorization: `Bearer ${paired.sessionKey}` },
    } as never)
    try {
      const reply = await new Promise<Frame>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("hello timed out")), 5_000)
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify(invokeFrame("h-ws", "hello", { features: ["open"] })))
        })
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as Frame
          if (frame.id === "h-ws") {
            clearTimeout(timer)
            resolve(frame)
          }
        })
        ws.addEventListener("error", () => {
          clearTimeout(timer)
          reject(new Error("ws error"))
        })
      })
      const features = (reply.result as { features: string[] }).features
      expect(features).toContain("effectiveSettings")
      expect(features).toContain("compaction")
      expect(features).toContain("open")
      expect(features).not.toContain("deflate")
      expect(features).not.toContain("delta")
      expect(features).not.toContain("muxLanes")
    } finally {
      ws.close()
      started.server.stop(true)
    }
  })
})

describe("migration", () => {
  test("an older database gains effective_settings; writing it keeps updated_at and moves the sync version", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-effective-migrate-"))
    try {
      const path = join(dir, "rudder.db")
      const legacy = new Database(path)
      legacy.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, agent TEXT NOT NULL, status TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`)
      legacy.query("INSERT INTO sessions (id, title, agent, status, updated_at) VALUES ('s1', 'old', 'codex', 'idle', 1234)").run()
      legacy.close()
      const store = new Store(path)
      const before = store.getSession("s1")!
      expect(before.effective_settings).toBeNull()
      expect(store.setEffectiveSettings("s1", JSON.stringify({ agent: "codex", choice: { model: "", effort: "" }, model: "gpt-b", at: 1 }))).toBe(true)
      expect(store.setEffectiveSettings("s1", JSON.stringify({ agent: "codex", choice: { model: "", effort: "" }, model: "gpt-b", at: 1 }))).toBe(false)
      const after = store.getSession("s1")!
      expect(after.updated_at).toBe(1234)
      expect(after.active_at ?? null).toBe(before.active_at ?? null)
      expect(after.version).toBeGreaterThan(before.version!)
      store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
