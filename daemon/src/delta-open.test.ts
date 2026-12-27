import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { singleAdapterRegistry } from "./adapter"
import { createFakeAdapter } from "./adapter/fake"
import { EventHub, HUB_FEATURES } from "./event-hub"
import { serializeFrame } from "./rpc-response"
import { SessionService } from "./session-service"
import { Store } from "./store"

function makeHarness(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const store = new Store(join(dir, "rudder.sqlite"))
  const service = new SessionService(store, singleAdapterRegistry(createFakeAdapter()), () => {})
  const session = store.createSession({ agent: "codex" })
  for (let i = 0; i < 30; i += 1) {
    store.insertMessage({
      id: `m-${i}`,
      session_id: session.id,
      kind: "text",
      role: i % 2 === 0 ? "user" : "assistant",
      text: `message ${i} ${"content ".repeat(12)}`,
      payload: null,
      created_at: 100 + i,
    })
  }
  return {
    dir,
    store,
    service,
    session,
    async close() {
      await service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe("deltaOpen protocol", () => {
  test("HUB_FEATURES advertises deltaOpen only to full sockets", () => {
    expect(HUB_FEATURES).toContain("deltaOpen")
    const hub = new EventHub(null)
    const fullSock = { send() {} }
    hub.attach(fullSock)
    const fullRes = hub.resume(fullSock, { features: ["open", "deltaOpen"], profile: "full" })
    expect(fullRes.result.features).toContain("deltaOpen")

    const filteredSock = { send() {} }
    hub.attach(filteredSock, { only: new Set(["permission.ask"]) })
    const filteredRes = hub.resume(filteredSock, { features: ["open", "deltaOpen"], profile: "full" })
    expect(filteredRes.result.features).not.toContain("deltaOpen")
  })

  test("zero-delta open skips snapshotWindow and returns windowOmitted with empty messages", async () => {
    const h = makeHarness("rudder-delta-open-zero-")
    try {
      const current = h.store.getSession(h.session.id)!
      const generation = current.generation ?? 0
      const lastRev = current.rev_counter ?? 0

      let listMessageCalls = 0
      const origListMessages = h.store.listMessages.bind(h.store)
      h.store.listMessages = (...args) => {
        listMessageCalls += 1
        return origListMessages(...args)
      }

      const frame = await h.service.invoke("session.open", {
        id: h.session.id,
        outline: true,
        liveOutline: true,
        limit: 120,
        generation,
        sinceRev: lastRev,
        changesLimit: 500,
        omitWindowWhenDeltaFits: true,
      }, "delta-zero")

      expect(listMessageCalls).toBe(0)
      const wire = JSON.parse(serializeFrame(frame))
      expect(wire.type).toBe("result")
      expect(wire.result.windowOmitted).toBe(true)
      expect(wire.result.messages).toEqual([])
      expect(wire.result.hasMore).toBe(false)
      expect(wire.result.changes).toEqual({ rows: [], lastRev, hasMore: false })
      expect(Buffer.byteLength(serializeFrame(frame), "utf8")).toBeLessThan(2048)
    } finally {
      await h.close()
    }
  })

  test("small delta open skips snapshotWindow and returns only changed rows", async () => {
    const h = makeHarness("rudder-delta-open-small-")
    try {
      const before = h.store.getSession(h.session.id)!
      const generation = before.generation ?? 0
      const sinceRev = before.rev_counter ?? 0

      h.store.insertMessage({
        id: "m-new-1",
        session_id: h.session.id,
        kind: "text",
        role: "user",
        text: "follow up question",
        payload: null,
        created_at: 500,
      })
      h.store.insertMessage({
        id: "m-new-2",
        session_id: h.session.id,
        kind: "text",
        role: "assistant",
        text: "short answer",
        payload: null,
        created_at: 501,
      })
      const after = h.store.getSession(h.session.id)!

      let listMessageCalls = 0
      const origListMessages = h.store.listMessages.bind(h.store)
      h.store.listMessages = (...args) => {
        listMessageCalls += 1
        return origListMessages(...args)
      }

      const frame = await h.service.invoke("session.open", {
        id: h.session.id,
        outline: true,
        limit: 120,
        generation,
        sinceRev,
        changesLimit: 500,
        omitWindowWhenDeltaFits: true,
      }, "delta-small")

      expect(listMessageCalls).toBe(0)
      const wire = JSON.parse(serializeFrame(frame))
      expect(wire.result.windowOmitted).toBe(true)
      expect(wire.result.messages).toEqual([])
      expect(wire.result.changes.hasMore).toBe(false)
      expect(wire.result.changes.lastRev).toBe(after.rev_counter)
      expect(wire.result.changes.rows.map((r: { id: string }) => r.id)).toEqual(["m-new-1", "m-new-2"])
    } finally {
      await h.close()
    }
  })

  test("large delta or viewport inline overflow falls back to snapshotWindow", async () => {
    const h = makeHarness("rudder-delta-open-fallback-")
    try {
      const before = h.store.getSession(h.session.id)!
      const generation = before.generation ?? 0
      const sinceRev = before.rev_counter ?? 0

      for (let i = 0; i < 35; i += 1) {
        h.store.insertMessage({
          id: `m-big-${i}`,
          session_id: h.session.id,
          kind: "text",
          role: i % 2 === 0 ? "user" : "assistant",
          text: `big ${i} ${"x".repeat(1000)}`,
          payload: null,
          created_at: 600 + i,
        })
      }

      const frame = await h.service.invoke("session.open", {
        id: h.session.id,
        outline: true,
        liveOutline: true,
        mode: "viewport",
        limit: 24,
        minCards: 6,
        generation,
        sinceRev,
        changesLimit: 500,
        omitWindowWhenDeltaFits: true,
      }, "delta-vp-overflow")

      const wire = JSON.parse(serializeFrame(frame))
      expect(wire.result.windowOmitted).toBeUndefined()
      expect(wire.result.messages.length).toBeGreaterThan(0)
      expect(wire.result.changes.hasMore).toBe(true)

      const limitedFrame = await h.service.invoke("session.open", {
        id: h.session.id,
        outline: true,
        limit: 20,
        generation,
        sinceRev,
        changesLimit: 2,
        omitWindowWhenDeltaFits: true,
      }, "delta-page-limit")
      const limitedWire = JSON.parse(serializeFrame(limitedFrame))
      expect(limitedWire.result.windowOmitted).toBeUndefined()
      expect(limitedWire.result.messages.length).toBeGreaterThan(0)
      expect(limitedWire.result.changes.hasMore).toBe(true)
    } finally {
      await h.close()
    }
  })

  test("generation mismatch resets with window; legacy client without flag keeps window", async () => {
    const h = makeHarness("rudder-delta-open-compat-")
    try {
      const current = h.store.getSession(h.session.id)!
      const generation = current.generation ?? 0
      const lastRev = current.rev_counter ?? 0

      const mismatch = await h.service.invoke("session.open", {
        id: h.session.id,
        outline: true,
        limit: 20,
        generation: generation + 1,
        sinceRev: lastRev,
        changesLimit: 500,
        omitWindowWhenDeltaFits: true,
      }, "delta-gen")
      const mismatchWire = JSON.parse(serializeFrame(mismatch))
      expect(mismatchWire.result.reset).toBe(true)
      expect(mismatchWire.result.windowOmitted).toBeUndefined()
      expect(mismatchWire.result.messages.length).toBe(20)

      const futureCursor = await h.service.invoke("session.open", {
        id: h.session.id,
        outline: true,
        limit: 20,
        generation,
        sinceRev: lastRev + 5,
        changesLimit: 500,
        omitWindowWhenDeltaFits: true,
      }, "delta-future")
      const futureWire = JSON.parse(serializeFrame(futureCursor))
      expect(futureWire.result.windowOmitted).toBeUndefined()
      expect(futureWire.result.messages.length).toBe(20)

      const legacy = await h.service.invoke("session.open", {
        id: h.session.id,
        outline: true,
        limit: 20,
        generation,
        sinceRev: lastRev,
        changesLimit: 500,
      }, "delta-legacy")
      const legacyWire = JSON.parse(serializeFrame(legacy))
      expect(legacyWire.result.windowOmitted).toBeUndefined()
      expect(legacyWire.result.messages.length).toBe(20)
      expect(legacyWire.result.changes).toEqual({ rows: [], lastRev, hasMore: false })
    } finally {
      await h.close()
    }
  })
})
