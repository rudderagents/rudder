import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inflateRawSync } from "node:zlib"
import { describe, expect, test } from "bun:test"
import { singleAdapterRegistry } from "./adapter"
import { createFakeAdapter } from "./adapter/fake"
import { EventHub } from "./event-hub"
import { invokeFrame, resultFrame, type Frame } from "./protocol"
import { DEFLATE } from "./relay/frame"
import { startServer } from "./server"
import { SessionService, TAIL_BYTES } from "./session-service"
import { messageOutline, Store } from "./store"
import { compressibleResult, deflateFrame, NEVER_COMPRESS_RESULT_METHODS, NEVER_COMPRESS_RESULT_PREFIXES } from "./ws-send"

type WsTestClient = {
  call(method: string, params?: Record<string, unknown>): Promise<{ frame: Frame; wireBytes: number; rawBytes: number; compressed: boolean }>
  events(name?: string): Frame[]
  close(): Promise<void>
}

async function openWsClient(port: number, sessionKey: string): Promise<WsTestClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
    headers: { authorization: `Bearer ${sessionKey}`, "x-rudder-chunks": "1" },
  } as never)
  ws.binaryType = "arraybuffer"
  const inflight = new Map<string, (answer: { frame: Frame; wireBytes: number; rawBytes: number; compressed: boolean }) => void>()
  const pushed: Frame[] = []
  let chunkParts: Buffer[] = []
  let chunkDeflated = false
  let wireAcc = 0

  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      const frame = JSON.parse(event.data) as Frame
      const wireBytes = Buffer.byteLength(event.data, "utf8")
      if (frame.type === "event") {
        pushed.push(frame)
        return
      }
      if (frame.id) {
        const resolve = inflight.get(frame.id)
        if (resolve) {
          inflight.delete(frame.id)
          resolve({ frame, wireBytes, rawBytes: wireBytes, compressed: false })
        }
      }
      return
    }
    const chunk = Buffer.from(event.data as ArrayBuffer)
    const flags = chunk[0] ?? 0
    const fin = (flags & 0x01) !== 0
    if (chunkParts.length === 0) chunkDeflated = (flags & DEFLATE) !== 0
    chunkParts.push(chunk.subarray(1))
    wireAcc += chunk.byteLength
    if (!fin) return
    const payload = Buffer.concat(chunkParts)
    const compressed = chunkDeflated
    chunkParts = []
    chunkDeflated = false
    const raw = compressed ? inflateRawSync(payload).toString("utf8") : payload.toString("utf8")
    const frame = JSON.parse(raw) as Frame
    const wireBytes = wireAcc
    wireAcc = 0
    if (frame.type === "event") {
      pushed.push(frame)
      return
    }
    if (frame.id) {
      const resolve = inflight.get(frame.id)
      if (resolve) {
        inflight.delete(frame.id)
        resolve({ frame, wireBytes, rawBytes: Buffer.byteLength(raw, "utf8"), compressed })
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve())
    ws.addEventListener("error", () => reject(new Error("ws connect failed")))
  })

  let nextId = 0
  return {
    call(method, params = {}) {
      const id = `r-${++nextId}`
      return new Promise((resolve) => {
        inflight.set(id, resolve)
        ws.send(JSON.stringify(invokeFrame(id, method, params)))
      })
    },
    events(name) {
      return name ? pushed.filter((frame) => frame.name === name) : [...pushed]
    },
    async close() {
      const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => resolve(), { once: true }))
      ws.close()
      await closed
    },
  }
}

describe("relay performance budgets", () => {
  test("default-on compression keeps sensitive deny-list uncompressed and deflates directorySync", () => {
    for (const prefix of NEVER_COMPRESS_RESULT_PREFIXES) {
      expect(compressibleResult(`${prefix}sample`, resultFrame("1", { data: "x".repeat(4096) }))).toBe(false)
    }
    for (const method of NEVER_COMPRESS_RESULT_METHODS) {
      expect(compressibleResult(method, resultFrame("1", { data: "x".repeat(4096) }))).toBe(false)
    }
    for (const method of ["session.directorySync", "session.open", "session.get", "message.changes", "history.page", "draft.list", "scheduled.list"]) {
      expect(compressibleResult(method, resultFrame("1", { data: "x".repeat(4096) }))).toBe(true)
    }
  })

  test("200-session compressed full directorySync < 90 KB and delta rebase includes volatile updates < 3 KB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-perf-dir-"))
    const store = new Store(join(dir, "store.db"))
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    const port = started.server.port!
    const pairResp = await fetch(`http://127.0.0.1:${port}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: started.pairLink().token, name: "perf-phone" }),
    })
    const { sessionKey } = await pairResp.json() as { sessionKey: string }
    const client = await openWsClient(port, sessionKey)
    try {
      const ids: string[] = []
      for (let i = 0; i < 200; i += 1) {
        const s = store.createSession({
          title: `Feature worktree task ${i} on rudder relay performance`,
          agent: i % 2 === 0 ? "claude" : "codex",
          cwd: `/Users/dev/workspace/project-${i % 12}`,
        })
        store.insertMessage({
          id: `preview-${i}`,
          session_id: s.id,
          kind: "text",
          role: "assistant",
          text: `Completed optimization pass ${i}: deflated directory sync and tail push budget checks look solid.`,
          payload: null,
          created_at: 1000 + i,
        })
        ids.push(s.id)
      }

      const hello = await client.call("hello", { features: ["deflate", "directorySync", "directoryDeltaRebase", "tailPush"] })
      const helloResult = hello.frame.result as { features: string[]; directoryEpoch: string; projectionEpoch: string }
      expect(helloResult.features).toContain("directoryDeltaRebase")
      expect(typeof helloResult.projectionEpoch).toBe("string")

      const full = await client.call("session.directorySync", {})
      const fullPage = full.frame.result as { mode: string; epoch: string; targetVersion: number; records: unknown[] }
      expect(fullPage.mode).toBe("full")
      expect(fullPage.records.length).toBe(200)
      expect(full.compressed).toBe(true)
      expect(full.wireBytes).toBeLessThan(90 * 1024)

      // Mutate 1 durable session, set & broadcast 1 volatile step, and schedule + cancel another volatile job.
      store.patchSession(ids[0]!, { title: "Updated durable title" })
      await (await client.call("message.send", {
        sessionId: ids[1]!,
        text: "future scheduled run",
        fireAt: Date.now() + 60_000,
      }))
      const scheduled = store.listScheduled(ids[1]!)
      expect(scheduled.length).toBe(1)
      // Simulate volatile pending cancellation on a third session by scheduling then cancelling on ids[2].
      await (await client.call("message.send", {
        sessionId: ids[2]!,
        text: "soon cancelled",
        fireAt: Date.now() + 60_000,
      }))
      const jobToCancel = store.listScheduled(ids[2]!)[0]!
      await client.call("scheduled.cancel", { id: jobToCancel.id })

      const delta = await client.call("session.directorySync", {
        base: { epoch: fullPage.epoch, version: fullPage.targetVersion },
      })
      const deltaPage = delta.frame.result as {
        mode: string
        records: Array<{ kind: string; session?: { id: string; scheduledCount?: number; title?: string } }>
      }
      expect(deltaPage.mode).toBe("delta")
      expect(deltaPage.records.length).toBeLessThanOrEqual(4)
      expect(delta.wireBytes).toBeLessThan(3 * 1024)
      const byId = new Map(deltaPage.records.flatMap((r) => (r.session ? [[r.session.id, r.session]] : [])))
      expect(byId.get(ids[0]!)?.title).toBe("Updated durable title")
      expect(byId.get(ids[1]!)?.scheduledCount).toBe(1)
      expect(byId.get(ids[2]!)?.scheduledCount).toBe(0)
    } finally {
      await client.close()
      started.hub.close()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("30-row coding turn with large idle reasoning fits tailFrame complete within 16 KB deflated", () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    try {
      const session = store.createSession({ agent: "codex" })
      store.insertMessage({
        id: "prompt-1",
        session_id: session.id,
        kind: "text",
        role: "user",
        text: "Optimize relay performance across connect, directory, and chat open",
        payload: null,
        created_at: 1,
      })
      for (let i = 1; i <= 14; i += 1) {
        store.insertMessage({
          id: `think-${i}`,
          session_id: session.id,
          kind: "reasoning",
          role: "assistant",
          text: `Reasoning step ${i}: analyzing transport waterfall and sqlite cache boundaries. `.repeat(20),
          payload: JSON.stringify({ startedAt: 1000 + i, endedAt: 1500 + i }),
          created_at: i * 2,
        })
        store.insertMessage({
          id: `tool-${i}`,
          session_id: session.id,
          kind: "tool",
          role: "assistant",
          text: `Bash ls -la ${i}`,
          payload: JSON.stringify({
            id: `tool-${i}`,
            tool: "Bash",
            title: "Run command",
            detail: `rg pattern-${i} src/`,
            kind: "execute",
            status: "completed",
            output: `output line ${i}\n`.repeat(120),
          }),
          created_at: i * 2 + 1,
        })
      }
      const reply = store.insertMessage({
        id: "reply-final",
        session_id: session.id,
        kind: "text",
        role: "assistant",
        text: "Applied optimization pass cleanly and verified all tests.",
        payload: null,
        created_at: 100,
      })

      // Idle newest reasoning should also outline when it is the newest row.
      const tail = service.tailFrame(session.id)!
      const payload = tail.payload as { rows: Array<{ id: string; trimmed?: boolean }>; complete: boolean }
      expect(payload.complete).toBe(true)
      expect(payload.rows.length).toBe(30)
      expect(payload.rows.find((r) => r.id === "think-1")?.trimmed).toBe(true)
      expect(payload.rows.find((r) => r.id === "tool-1")?.trimmed).toBe(true)
      expect(payload.rows.at(-1)?.id).toBe(reply.id)
      const rawBytes = Buffer.byteLength(JSON.stringify(payload.rows), "utf8")
      expect(rawBytes).toBeLessThanOrEqual(TAIL_BYTES)
      const deflated = deflateFrame(JSON.stringify(tail))!
      expect(deflated).not.toBeNull()
      expect(deflated.byteLength).toBeLessThan(16 * 1024)

      // Streaming newest reasoning (non-idle) stays full.
      const streamThought = store.insertMessage({
        id: "think-stream",
        session_id: session.id,
        kind: "reasoning",
        role: "assistant",
        text: "streaming ".repeat(40),
        payload: JSON.stringify({ startedAt: 2000 }),
        created_at: 101,
      })
      const liveMsg = messageOutline(streamThought, 1, { liveOutline: true, newestSeq: streamThought.seq, sessionIdle: false })
      expect(liveMsg.trimmed).toBeUndefined()
    } finally {
      service.shutdown()
    }
  })

  test("session.watch wantTail pushes at most 5 non-focused watched tails and respects tail permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-perf-watch-"))
    const store = new Store(join(dir, "store.db"))
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    const port = started.server.port!
    const pairResp = await fetch(`http://127.0.0.1:${port}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: started.pairLink().token, name: "watch-phone" }),
    })
    const { sessionKey } = await pairResp.json() as { sessionKey: string }
    const client = await openWsClient(port, sessionKey)
    const legacy = await openWsClient(port, sessionKey)
    try {
      const s1 = store.createSession({ agent: "codex" }).id
      const s2 = store.createSession({ agent: "codex" }).id
      const s3 = store.createSession({ agent: "codex" }).id
      const s4 = store.createSession({ agent: "codex" }).id
      const s5 = store.createSession({ agent: "codex" }).id
      const s6 = store.createSession({ agent: "codex" }).id
      const s7 = store.createSession({ agent: "codex" }).id
      for (const sid of [s1, s2, s3, s4, s5, s6, s7]) {
        store.insertMessage({ id: `${sid}-u`, session_id: sid, kind: "text", role: "user", text: `hi ${sid}`, payload: null, created_at: 1 })
        store.insertMessage({ id: `${sid}-a`, session_id: sid, kind: "text", role: "assistant", text: `ok ${sid}`, payload: null, created_at: 2 })
      }
      await client.call("hello", { features: ["deflate", "tailPush", "interest"] })
      await legacy.call("hello", { features: ["deflate"] })

      // Reject non-array wantTail cleanly.
      const invalid = await client.call("session.watch", { ids: [s1], wantTail: "bad" })
      expect(invalid.frame.type).toBe("error")

      // Verify interest.set with wantTail pushes tails for non-focused visible sessions (capped at 5) and rejects non-array.
      const badInterest = await client.call("interest.set", { seq: 1, focus: s1, visible: [s2], wantTail: "bad" })
      expect(badInterest.frame.type).toBe("error")
      const interestRes = await client.call("interest.set", {
        seq: 1,
        focus: s1,
        visible: [s1, s2, s3, s4, s5, s6, s7],
        wantTail: [s1, s2, s3, s4, s5, s6, s7, s2],
      })
      expect(interestRes.frame.result).toEqual({ applied: true, focus: s1, visible: [s2, s3, s4, s5, s6, s7] })
      await Bun.sleep(20)
      expect(client.events("session.tail").map((f) => (f.payload as { sessionId: string }).sessionId)).toEqual([s2, s3, s4, s5, s6])

      // Verify session.watch with wantTail also enforces cap=5.
      const res = await client.call("session.watch", {
        ids: [s1, s2, s3, s4, s5, s6, s7],
        wantTail: [s1, s2, s3, s4, s5, s6, s7, s2],
      })
      expect(res.frame.result).toEqual({ watching: [s1, s2, s3, s4, s5, s6, s7] })
      await Bun.sleep(20)
      const tailIds = client.events("session.tail").slice(5).map((f) => (f.payload as { sessionId: string }).sessionId)
      expect(tailIds).toEqual([s2, s3, s4, s5, s6])

      // Verify cap=5 even when none are focused: pass 6 watched ids in wantTail -> only first 5 pushed.
      const c2 = await openWsClient(port, sessionKey)
      await c2.call("hello", { features: ["deflate", "tailPush"] })
      await c2.call("session.watch", { ids: [s1, s2, s3, s4, s5, s6], wantTail: [s1, s2, s3, s4, s5, s6] })
      await Bun.sleep(20)
      expect(c2.events("session.tail").map((f) => (f.payload as { sessionId: string }).sessionId)).toEqual([s1, s2, s3, s4, s5])
      await c2.close()

      // Legacy socket without tailPush gets empty watching and no tails.
      const leg = await legacy.call("session.watch", { ids: [s1, s2], wantTail: [s1, s2] })
      expect(leg.frame.result).toEqual({ watching: [] })
      await Bun.sleep(20)
      expect(legacy.events("session.tail")).toEqual([])

      // EventHub queues wantTail arriving during replay and flushes on entering live (zero-drop).
      const flushed: string[][] = []
      const hub = new EventHub(null, {
        replaySleep: async () => {},
      })
      const fake: { send(raw: string): number; getBufferedAmount(): number } = {
        send: () => -1,
        getBufferedAmount: () => 0,
      }
      const baseline = hub.lastEventId
      hub.publish({ v: 1, id: "e1", type: "event", name: "session.upsert", payload: { id: s2 } })
      hub.publish({ v: 1, id: "e2", type: "event", name: "session.upsert", payload: { id: s3 } })
      hub.attach(fake, {
        tails: true,
        replayCap: { events: 50, bytes: 1024 * 1024 },
        onLive: (ids) => flushed.push(ids),
      })
      hub.helloStarted(fake)
      // Simulate mid-replay by deferring completion with a paused sleeper.
      let releaseReplay!: () => void
      const replayHub = new EventHub(null, {
        replaySleep: () => new Promise<void>((resolve) => { releaseReplay = resolve }),
      })
      const rBase = replayHub.lastEventId
      for (let i = 0; i < 40; i += 1) {
        replayHub.publish({ v: 1, id: `big-${i}`, type: "event", name: "session.upsert", payload: { id: s2, pad: "x".repeat(4000) } })
      }
      let bufBytes = 256 * 1024
      const replaySocket = {
        send: () => 1,
        getBufferedAmount: () => bufBytes,
      }
      replayHub.attach(replaySocket, {
        tails: true,
        replayCap: { events: 500, bytes: 4 * 1024 * 1024 },
        onLive: (ids) => flushed.push(ids),
      })
      replayHub.helloStarted(replaySocket)
      const flushPromise = replayHub.resume(replaySocket, { features: ["tailPush", "interest"], lastEventId: rBase }).flush()
      expect(replayHub.isReplaying(replaySocket)).toBe(true)
      const interest = replayHub.setInterest(replaySocket, 1, null, [s2, s3, s4, s5, s6, s7])
      expect(replayHub.queueWantTail(replaySocket, interest.visible, [s2, s3, s4, s5, s6, s7])).toBe(true)
      bufBytes = 0
      releaseReplay?.()
      await flushPromise
      expect(flushed).toEqual([[s2, s3, s4, s5, s6]])
      replayHub.close()
      expect(hub.watched(s1)).toBe(false)
      hub.close()
    } finally {
      await client.close()
      await legacy.close()
      started.hub.close()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("viewportOpen caps a 200-message turn at <= 28 KiB raw / <= 8 KiB deflated and defers large changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-viewport-open-"))
    const store = new Store(join(dir, "rudder.sqlite"))
    const service = new SessionService(store, singleAdapterRegistry(createFakeAdapter()), () => {})
    const session = store.createSession({ agent: "codex" })
    store.insertMessage({ id: "u0", session_id: session.id, kind: "text", role: "user", text: "build it", payload: null, created_at: 1 })
    for (let i = 0; i < 200; i += 1) {
      store.insertMessage({
        id: `m-${i}`,
        session_id: session.id,
        kind: i % 3 === 0 ? "tool" : "text",
        role: "assistant",
        text: `line ${i} ${"payload ".repeat(20)}`,
        payload: i % 3 === 0 ? JSON.stringify({ tool: { name: "Bash", status: "completed", detail: "echo " + "z".repeat(400) } }) : null,
        created_at: 2 + i,
      })
    }
    const generation = store.getSession(session.id)!.generation ?? 0
    const resp = await service.invoke("session.open", {
      id: session.id,
      outline: true,
      liveOutline: true,
      mode: "viewport",
      limit: 120,
      minCards: 12,
      generation,
      sinceRev: 0,
      changesLimit: 500,
    }, "vp-1")
    const raw = JSON.stringify(resp)
    const deflated = Bun.deflateSync(Buffer.from(raw, "utf8"))
    const result = (resp as { result: { messages: unknown[]; changes?: { rows: unknown[]; hasMore: boolean } } }).result
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(28 * 1024)
    expect(deflated.byteLength).toBeLessThanOrEqual(8 * 1024)
    expect(result.messages.length).toBeGreaterThan(0)
    expect(result.messages.length).toBeLessThanOrEqual(120)
    expect(result.changes?.rows).toEqual([])
    expect(result.changes?.hasMore).toBe(true)

    // Compact running-turn tail caps rows at 12 and bytes at 16 KiB.
    store.db.query("UPDATE sessions SET status = 'running' WHERE id = ?").run(session.id)
    const tail = service.tailFrame(session.id, { compact: true })
    const tailPayload = tail!.payload as { rows: unknown[] }
    expect(tailPayload.rows.length).toBeLessThanOrEqual(12)
    expect(Buffer.byteLength(JSON.stringify(tail), "utf8")).toBeLessThanOrEqual(17 * 1024)

    await service.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test("viewportOpen scans past a 30-step collapsed turn to reach >= 6 visible cards within 24 KiB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-viewport-collapsed-"))
    const store = new Store(join(dir, "rudder.sqlite"))
    const service = new SessionService(store, singleAdapterRegistry(createFakeAdapter()), () => {})
    const session = store.createSession({ agent: "codex" })
    let ts = 1
    for (let t = 0; t < 4; t += 1) {
      store.insertMessage({
        id: `u-${t}`,
        session_id: session.id,
        kind: "text",
        role: "user",
        text: `question ${t}`,
        payload: null,
        created_at: ts++,
      })
      store.insertMessage({
        id: `a-${t}`,
        session_id: session.id,
        kind: "text",
        role: "assistant",
        text: `answer ${t}`,
        payload: null,
        created_at: ts++,
      })
    }
    store.insertMessage({
      id: "u-fold",
      session_id: session.id,
      kind: "text",
      role: "user",
      text: "run search and inspect",
      payload: null,
      created_at: ts++,
    })
    for (let i = 0; i < 30; i += 1) {
      store.insertMessage({
        id: `step-${i}`,
        session_id: session.id,
        kind: i % 2 === 0 ? "reasoning" : "tool",
        role: "assistant",
        text: i % 2 === 0 ? `thought ${i}` : `rg item-${i}`,
        payload: i % 2 === 0
          ? JSON.stringify({ startedAt: 1000 + i, endedAt: 1100 + i })
          : JSON.stringify({ id: `tool-${i}`, tool: "Bash", title: "Search", detail: `rg item-${i}`, kind: "search", status: "completed", output: "ok" }),
        created_at: ts++,
      })
    }
    store.insertMessage({
      id: "a-fold",
      session_id: session.id,
      kind: "text",
      role: "assistant",
      text: "Done inspecting all matches.",
      payload: null,
      created_at: ts++,
    })
    const generation = store.getSession(session.id)!.generation ?? 0
    const resp = await service.invoke("session.open", {
      id: session.id,
      outline: true,
      liveOutline: true,
      mode: "viewport",
      limit: 24,
      minCards: 6,
      generation,
      sinceRev: 0,
      changesLimit: 500,
    }, "vp-fold")
    const raw = JSON.stringify(resp)
    const deflated = Bun.deflateSync(Buffer.from(raw, "utf8"))
    const result = (resp as { result: { messages: unknown[]; cardPage?: { cardsLoaded: number } } }).result
    expect(result.messages.length).toBeGreaterThan(24)
    expect(result.cardPage?.cardsLoaded ?? 0).toBeGreaterThanOrEqual(6)
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(28 * 1024)
    expect(deflated.byteLength).toBeLessThanOrEqual(8 * 1024)

    await service.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test("viewportOpen outlines settled live-turn edit diffs, skips empty assistant gaps, and scans past >120 rows within 64 KiB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-viewport-mega-live-"))
    const store = new Store(join(dir, "rudder.sqlite"))
    const service = new SessionService(store, singleAdapterRegistry(createFakeAdapter()), () => {})
    const session = store.createSession({ agent: "codex" })
    const longPath = "apps/android/app/src/main/kotlin/com/zysuccess/rudder/chat/VeryLongFeatureFileNameForDiffBudget.kt"
    const bigDiff = "+line\n".repeat(650)
    let ts = 1
    for (let t = 0; t < 3; t += 1) {
      store.insertMessage({ id: `eu-${t}`, session_id: session.id, kind: "text", role: "user", text: `early q ${t}`, payload: null, created_at: ts++ })
      store.insertMessage({ id: `ea-${t}`, session_id: session.id, kind: "text", role: "assistant", text: `early a ${t}`, payload: null, created_at: ts++ })
    }
    store.insertMessage({ id: "u-mega", session_id: session.id, kind: "text", role: "user", text: "/goal fix all", payload: null, turn_id: "t-mega", created_at: ts++ })
    // 150 settled edit/failed tools interleaved with empty assistant text rows (all inside one live turn)
    for (let i = 0; i < 150; i += 1) {
      if (i > 0 && i % 30 === 0) {
        store.insertMessage({
          id: `empty-${i}`,
          session_id: session.id,
          kind: "text",
          role: "assistant",
          text: "",
          payload: JSON.stringify({ turnId: "t-mega", nativeTaskId: `call_${i}` }),
          turn_id: "t-mega",
          created_at: ts++,
        })
      }
      store.insertMessage({
        id: `edit-${i}`,
        session_id: session.id,
        kind: "tool",
        role: "assistant",
        text: `edit: File Documents/Project/rudder-workspace/rudder/${longPath}`,
        payload: JSON.stringify({
          id: `tool-edit-${i}`,
          tool: "edit",
          title: `Edit ${longPath}`,
          detail: `/Users/zysuccess/Documents/Project/rudder-workspace/rudder/${longPath}`,
          kind: "edit",
          status: i % 15 === 0 ? "failed" : "completed",
          output: i % 15 === 0 ? "compile error\n" + "e".repeat(1024) : "updated",
          diffs: [{ path: longPath, patch: bigDiff }],
        }),
        turn_id: "t-mega",
        created_at: ts++,
      })
    }
    store.insertMessage({
      id: "tool-live",
      session_id: session.id,
      kind: "tool",
      role: "assistant",
      text: "execute: gradle test",
      payload: JSON.stringify({ id: "tool-live", tool: "execute", title: "Run tests", detail: "gradle test", status: "running", output: "running..." }),
      turn_id: "t-mega",
      created_at: ts++,
    })
    const generation = store.getSession(session.id)!.generation ?? 0
    const resp = await service.invoke("session.open", {
      id: session.id,
      outline: true,
      liveOutline: true,
      mode: "viewport",
      limit: 24,
      minCards: 6,
      generation,
      sinceRev: 0,
      changesLimit: 500,
    }, "vp-mega")
    const raw = JSON.stringify(resp)
    const deflated = Bun.deflateSync(Buffer.from(raw, "utf8"))
    const result = (resp as {
      result: {
        messages: Array<{ seq: number; id: string; trimmed?: boolean; tool?: { diffs?: Array<{ patch?: string }> } }>
        cardPage?: { cardsLoaded: number; rowsScanned: number; capHit: string }
      }
    }).result
    expect(result.messages.length).toBeGreaterThan(80)
    expect(result.cardPage?.cardsLoaded).toBe(1) // empty gaps must not create phantom cards
    expect(result.messages.find((m) => m.id === "tool-live")?.trimmed).toBeUndefined()
    for (const msg of result.messages) {
      if (msg.id.startsWith("edit-")) {
        expect(msg.trimmed, msg.id).toBe(true)
        expect(msg.tool?.diffs?.[0]?.patch).toBeUndefined()
      }
    }
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(66 * 1024)
    expect(deflated.byteLength).toBeLessThanOrEqual(16 * 1024)

    await service.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
})
