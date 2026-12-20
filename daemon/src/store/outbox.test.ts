import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openPush, PushNotifier, type PushPayload } from "../push"
import { Store } from "../store"

const tempDirs: string[] = []

function makeDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "rudder-outbox-"))
  tempDirs.push(dir)
  return join(dir, "rudder.sqlite")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("OutboxRepository & PushNotifier durable replay", () => {
  test("deduplicates by deliveryId, tracks failures -> dead, cancels per session, and prunes old entries", () => {
    const store = new Store(":memory:")
    try {
      const inserted = store.outbox.enqueue({
        deliveryId: "d1:ev:e-1",
        deviceId: "d1",
        sessionId: "s1",
        kind: "done",
        payloadJson: JSON.stringify({ v: 1, kind: "done", sessionId: "s1", title: "T", body: "B", eventId: "e-1" }),
        collapseId: "done-s1",
        nowMs: 1_000,
        expiresAt: 61_000,
      })
      expect(inserted).toBe(true)
      // Duplicate deliveryId is ignored idempotently.
      expect(
        store.outbox.enqueue({
          deliveryId: "d1:ev:e-1",
          deviceId: "d1",
          sessionId: "s1",
          kind: "done",
          payloadJson: "{}",
          nowMs: 1_500,
        }),
      ).toBe(false)

      expect(store.outbox.listDue(1_000)).toHaveLength(1)
      expect(store.outbox.markFailed("d1:ev:e-1", 5_000, "gateway 502", 3, 1_100)).toBe("pending")
      expect(store.outbox.listDue(4_999)).toHaveLength(0)
      expect(store.outbox.listDue(5_000)).toHaveLength(1)
      expect(store.outbox.markFailed("d1:ev:e-1", 10_000, "gateway 503", 3, 5_100)).toBe("pending")
      expect(store.outbox.markFailed("d1:ev:e-1", 20_000, "gateway 504", 3, 10_100)).toBe("dead")
      expect(store.outbox.metrics()).toEqual({ pending: 0, delivered: 0, cancelled: 0, dead: 1 })

      store.outbox.enqueue({
        deliveryId: "d1:perm:p-2",
        deviceId: "d1",
        sessionId: "s2",
        kind: "permission",
        payloadJson: "{}",
        nowMs: 2_000,
        expiresAt: 100_000,
      })
      expect(store.outbox.cancelForSession("s2", 2_500)).toBe(1)
      expect(store.outbox.metrics()).toEqual({ pending: 0, delivered: 0, cancelled: 1, dead: 1 })

      expect(store.outbox.pruneOld(20_000, 5_000)).toBe(2)
      expect(store.outbox.metrics()).toEqual({ pending: 0, delivered: 0, cancelled: 0, dead: 0 })
    } finally {
      store.close()
    }
  })

  test("crash restart replays due durable pushes once, skips already-delivered, and skips settled approvals", async () => {
    const dbPath = makeDbPath()
    const key = "1".repeat(64)
    const store1 = new Store(dbPath)
    store1.putDevice({ id: "d1", session_key: key, name: "iPhone", created_at: 1, push_token: "ticket-iphone-valid-1234" })

    const firstCalls: string[] = []
    const downFetch = (async () => {
      firstCalls.push("fail")
      return new Response(JSON.stringify({ error: "upstream" }), { status: 503, headers: { "content-type": "application/json" } })
    }) as unknown as typeof globalThis.fetch

    const notifier1 = new PushNotifier(store1, {
      gateway: "https://g",
      fetch: downFetch,
      retryDelayMs: 1,
      laterDelayMs: 5,
      log: () => {},
    })
    const donePayload: PushPayload = {
      v: 1,
      kind: "done",
      sessionId: "s-crash",
      title: "Fix",
      body: "Done cleanly.",
      eventId: "ev-done-1",
      sentAt: 10_000,
    }
    const permPayload: PushPayload = {
      v: 1,
      kind: "permission",
      sessionId: "s-crash",
      title: "Approve",
      body: "Bash ls",
      permissionId: "perm-settled",
      eventId: "ev-perm-1",
      sentAt: 10_001,
    }
    try {
      await notifier1.notify(donePayload)
      await notifier1.notify(permPayload)
      expect(firstCalls).toHaveLength(4) // 2 attempts each
      expect(store1.outbox.metrics().pending).toBe(2)
    } finally {
      notifier1.close()
      store1.close()
    }

    // Daemon restarts on the same database: perm-settled is no longer waiting, done should replay once.
    const store2 = new Store(dbPath)
    const replayed: PushPayload[] = []
    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { ciphertext: string }
      replayed.push(openPush(key, body.ciphertext))
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof globalThis.fetch

    const notifier2 = new PushNotifier(store2, {
      gateway: "https://g",
      fetch: okFetch,
      retryDelayMs: 1,
      laterDelayMs: 5,
      log: () => {},
    })
    notifier2.stillWaiting = () => false

    const processed = await notifier2.replayPendingOutbox({ nowMs: Date.now() + 60_000 })
    expect(processed).toBe(1)
    expect(replayed).toHaveLength(1)
    expect(replayed[0]).toMatchObject({ kind: "done", sessionId: "s-crash", eventId: "ev-done-1" })
    expect(store2.outbox.metrics()).toEqual({ pending: 0, delivered: 1, cancelled: 1, dead: 0 })

    // Re-running notify with the same deterministic eventId does NOT double-send an already-delivered push.
    await notifier2.notify(donePayload)
    expect(replayed).toHaveLength(1)

    notifier2.close()
    store2.close()
  })

  test("respects RUDDER_PUSH_OUTBOX=off fallback and close() prevents late post-await writes", async () => {
    const prev = process.env.RUDDER_PUSH_OUTBOX
    const store = new Store(":memory:")
    store.putDevice({ id: "d1", session_key: "2".repeat(64), name: "iPhone", created_at: 1, push_token: "ticket-iphone-valid-5678" })
    try {
      process.env.RUDDER_PUSH_OUTBOX = "off"
      const calls: number[] = []
      const notifier = new PushNotifier(store, {
        gateway: "https://g",
        fetch: (async () => {
          calls.push(1)
          return new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json" } })
        }) as unknown as typeof globalThis.fetch,
        retryDelayMs: 1,
        log: () => {},
      })
      await notifier.notify({ v: 1, kind: "done", sessionId: "s1", title: "t", body: "b", eventId: "e-off" })
      expect(calls).toHaveLength(2)
      expect(store.outbox.metrics().pending).toBe(0)
      notifier.close()

      delete process.env.RUDDER_PUSH_OUTBOX
      let resolveFetch!: (res: Response) => void
      const inflight = new PushNotifier(store, {
        gateway: "https://g",
        fetch: (() =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve
          })) as unknown as typeof globalThis.fetch,
        log: () => {},
      })
      const pendingNotify = inflight.notify({ v: 1, kind: "done", sessionId: "s2", title: "t", body: "b", eventId: "e-close" })
      await Bun.sleep(5)
      inflight.close()
      resolveFetch(new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json" } }))
      await pendingNotify
      // Closed notifier stops without retrying a second attempt or arming timers.
      expect(await inflight.replayPendingOutbox()).toBe(0)
    } finally {
      if (prev === undefined) delete process.env.RUDDER_PUSH_OUTBOX
      else process.env.RUDDER_PUSH_OUTBOX = prev
      store.close()
    }
  })
})
