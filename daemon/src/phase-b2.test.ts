import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeAdapter } from "./adapter/fake"
import { DomainBus } from "./events/domain-bus"
import { NotifyPolicy } from "./notify-policy"
import { attachProjections } from "./projections"
import { eventFrame } from "./protocol"
import { PushNotifier } from "./push"
import { startServer } from "./server"
import { SessionService } from "./session-service"
import { Store } from "./store"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function localGet(socketPath: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    const chunks: Buffer[] = []
    socket.on("connect", () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`)
    })
    socket.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    socket.on("error", reject)
    socket.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      const sep = raw.indexOf("\r\n\r\n")
      const head = sep >= 0 ? raw.slice(0, sep) : raw
      const status = Number(/HTTP\/1\.\d (\d+)/.exec(head)?.[1] ?? "0")
      const bodyText = sep >= 0 ? raw.slice(sep + 4) : "{}"
      resolve({ status, body: JSON.parse(bodyText) as Record<string, unknown> })
    })
  })
}

describe("Phase B2 DomainBus, projections, and Outbox integration", () => {
  test("throwing DomainBus subscriber never blocks LiveCard/Notify projections or SessionService and meets <1ms dispatch budget", async () => {
    const dir = makeTempDir("rudder-b2-bus-")
    const store = new Store(join(dir, "bus.sqlite"))
    store.putDevice({
      id: "dev-phone-1",
      session_key: "a".repeat(64),
      name: "iPhone",
      created_at: Date.now(),
      push_token: "ticket-valid-token-001",
      kind: "phone",
    })
    const bus = new DomainBus({ onError: () => {} })
    const notifyPolicy = new NotifyPolicy()
    const pushed: Array<{ kind: string; title: string; body: string }> = []
    const cardEvents: string[] = []
    const fakeCard = {
      forget: (id: string) => cardEvents.push(`forget:${id}`),
      turnStarted: (id: string) => cardEvents.push(`turnStarted:${id}`),
      status: (id: string, status: string) => cardEvents.push(`status:${id}:${status}`),
      tool: (id: string) => cardEvents.push(`tool:${id}`),
      plan: (id: string) => cardEvents.push(`plan:${id}`),
      background: (id: string, open: number) => cardEvents.push(`background:${id}:${open}`),
      armPermission: () => new Set<string>(),
      armQuestion: () => new Set<string>(),
      settle: () => {},
      takeResult: (id: string) => {
        cardEvents.push(`takeResult:${id}`)
        return new Set<string>()
      },
    }

    bus.subscribe("faulty-observer", () => {
      throw new Error("simulated projection failure")
    })
    const attachments = attachProjections({
      bus,
      store,
      notifyPolicy,
      card: fakeCard as never,
      push: (payload) => {
        pushed.push({ kind: payload.kind, title: payload.title, body: payload.body })
      },
    })

    const session = store.createSession({ title: "B2 Test", agent: "fake", cwd: dir })
    const adapter = createFakeAdapter()
    let shouldFail = false
    adapter.reply = async (_text, context) => {
      context.emit({ type: "status", status: "running" })
      if (shouldFail) throw new Error("boom")
      context.emit({ type: "text", id: crypto.randomUUID(), text: "All good." })
    }
    const service = new SessionService(store, adapter, () => {}, {
      domainBus: bus,
      attachDefaultProjections: false,
      notifyPolicy,
      workspaceRoot: dir,
      card: fakeCard as never,
      push: (payload) => {
        pushed.push({ kind: payload.kind, title: payload.title, body: payload.body })
      },
    })

    try {
      const sendFrame = await service.invoke(
        "message.send",
        { sessionId: session.id, text: "hello b2", clientMessageId: crypto.randomUUID() },
        "req-b2-1",
        { deviceKey: "a".repeat(64) },
      )
      expect(sendFrame.type).toBe("result")
      if (sendFrame.type === "result") {
        expect((sendFrame.result as { turn?: { id: string } }).turn?.id).toBeTruthy()
      }
      const deadline = Date.now() + 3000
      while (store.getSession(session.id)?.status !== "idle" && Date.now() < deadline) {
        await Bun.sleep(10)
      }
      await service.turnSettled(session.id)
      await Bun.sleep(30)

      expect(cardEvents.some((item) => item.startsWith(`turnStarted:${session.id}`))).toBe(true)
      expect(cardEvents.some((item) => item.startsWith(`takeResult:${session.id}`))).toBe(true)
      expect(pushed).toEqual([])

      // A failing turn still flows through NotifyProjection on DomainBus.
      shouldFail = true
      await service.invoke(
        "message.send",
        { sessionId: session.id, text: "hello fail", clientMessageId: crypto.randomUUID() },
        "req-b2-2",
        { deviceKey: "a".repeat(64) },
      )
      while (!pushed.some((item) => item.kind === "done") && Date.now() < deadline) {
        await Bun.sleep(10)
      }
      await service.turnSettled(session.id)
      expect(pushed.some((item) => item.kind === "done" && item.body === "boom")).toBe(true)
      expect(bus.metrics().subscriberErrors).toBeGreaterThanOrEqual(3)

      const startNs = Bun.nanoseconds()
      const rounds = 200
      for (let i = 0; i < rounds; i += 1) {
        bus.publish({ type: "watch.frame", important: i % 2 === 0 })
      }
      const perPublishMs = (Bun.nanoseconds() - startNs) / 1e6 / rounds
      expect(perPublishMs).toBeLessThan(1)
    } finally {
      attachments.detach()
      await service.shutdown()
      bus.close()
      store.close()
    }
  })

  test.skipIf(process.platform === "win32")("server startup replays pending outbox once, skips settled rows, and exposes metrics on /local/activity", async () => {
    const dir = makeTempDir("rudder-b2-srv-")
    const dbPath = join(dir, "srv.sqlite")
    const socket = join(dir, "ctl.sock")

    // Seed persistent store with a device, a settled permission, and a valid pending push.
    const store1 = new Store(dbPath)
    store1.putDevice({
      id: "dev-1",
      session_key: "b".repeat(64),
      name: "iPhone",
      created_at: Date.now(),
      push_token: "ticket-outbox-test-1",
      kind: "phone",
    })
    const session = store1.createSession({ title: "Replay", agent: "fake", cwd: dir })
    store1.insertMessage({
      id: "perm-settled-1",
      session_id: session.id,
      kind: "permission",
      role: "assistant",
      text: "Bash: ls",
      payload: JSON.stringify({ id: "perm-settled-1", tool: "Bash", title: "ls", detail: "ls", status: "allowed" }),
      created_at: Date.now(),
    })

    let failAttempt = true
    let deliveredCount = 0
    const push1 = new PushNotifier(store1, {
      gateway: "https://push.fixture.invalid",
      retryDelayMs: 0,
      laterDelayMs: 60_000,
      fetch: ((async (url: string | URL | Request) => {
        const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url
        if (target.endsWith("/v1/ticket-endpoint")) return new Response("not found", { status: 404 })
        if (failAttempt) return new Response("unavailable", { status: 503 })
        deliveredCount += 1
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown) as typeof fetch,
    })

    await push1.notify({ v: 1, kind: "done", sessionId: session.id, eventId: "ev-done-1", title: "Replay", body: "Finished" })
    store1.outbox.enqueue({
      deliveryId: "dev-1:ev:perm:perm-settled-1",
      deviceId: "dev-1",
      sessionId: session.id,
      kind: "permission",
      payloadJson: JSON.stringify({
        v: 1,
        kind: "permission",
        sessionId: session.id,
        permissionId: "perm-settled-1",
        eventId: "perm:perm-settled-1",
        title: "Replay",
        body: "Bash: ls",
      }),
    })
    expect(store1.outbox.metrics().pending).toBe(2)
    push1.close()
    store1.close()

    // Restart server: rapid crash-restart ignores prior 60s backoff, replays once, and /local/activity reflects outbox + domainBus.
    failAttempt = false
    const store2 = new Store(dbPath)
    const push2 = new PushNotifier(store2, {
      gateway: "https://push.fixture.invalid",
      retryDelayMs: 0,
      fetch: ((async (url: string | URL | Request) => {
        const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url
        if (target.endsWith("/v1/ticket-endpoint")) return new Response("not found", { status: 404 })
        deliveredCount += 1
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown) as typeof fetch,
    })
    const started = startServer({
      store: store2,
      host: "127.0.0.1",
      port: 0,
      localSocket: socket,
      adapter: createFakeAdapter(),
      push: push2,
    })

    try {
      await Bun.sleep(120)
      expect(deliveredCount).toBe(1)
      expect(store2.outbox.metrics()).toEqual({ pending: 0, delivered: 1, cancelled: 1, dead: 0 })

      const res = await localGet(socket, "/local/activity")
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty("domainBus")
      expect(res.body).toHaveProperty("outbox")
      expect(res.body.outbox).toEqual({ pending: 0, delivered: 1, cancelled: 1, dead: 0 })
      expect((res.body.domainBus as { historyCapacity: number }).historyCapacity).toBe(2048)

      // Streaming message.delta frames with unchanged device revision must not flood DomainBus history.
      const beforePublish = (res.body.domainBus as { published: number }).published
      started.broadcast(eventFrame("session.upsert", { id: session.id, status: "running" }), eventFrame("message.delta", { id: "d1" }))
      const afterDelta = await localGet(socket, "/local/activity")
      const afterDeltaCount = (afterDelta.body.domainBus as { published: number }).published
      // One initial watch state sync for devicesRevision; repeated delta frames are suppressed.
      started.broadcast(eventFrame("session.upsert", { id: session.id, status: "running" }), eventFrame("message.delta", { id: "d2" }))
      const afterSecondDelta = await localGet(socket, "/local/activity")
      expect((afterSecondDelta.body.domainBus as { published: number }).published).toBe(afterDeltaCount)
      expect(afterDeltaCount - beforePublish).toBeLessThanOrEqual(1)

      // A second replay never double-delivers.
      await push2.replayPendingOutbox()
      expect(deliveredCount).toBe(1)
    } finally {
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      store2.close()
    }
  })

  test("schedules live process outbox retry timer for failed done notifications", async () => {
    const store = new Store(":memory:")
    store.putDevice({
      id: "dev-live-1",
      session_key: "c".repeat(64),
      name: "iPhone",
      created_at: Date.now(),
      push_token: "ticket-live-retry-1",
      kind: "phone",
    })
    let attempts = 0
    const notifier = new PushNotifier(store, {
      gateway: "https://push.fixture.invalid",
      retryDelayMs: 1,
      laterDelayMs: 25,
      outboxDelayMs: 25,
      fetch: ((async (url: string | URL | Request) => {
        const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url
        if (target.endsWith("/v1/ticket-endpoint")) return new Response("not found", { status: 404 })
        attempts += 1
        if (attempts <= 2) return new Response("unavailable", { status: 503 })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown) as typeof fetch,
    })

    try {
      await notifier.notify({ v: 1, kind: "done", sessionId: "s-live-1", eventId: "ev-live-1", title: "Live Retry", body: "Ready" })
      expect(attempts).toBe(2)
      expect(store.outbox.metrics().pending).toBe(1)

      const deadline = Date.now() + 500
      while (store.outbox.metrics().delivered < 1 && Date.now() < deadline) {
        await Bun.sleep(10)
      }
      expect(attempts).toBe(3)
      expect(store.outbox.metrics()).toEqual({ pending: 0, delivered: 1, cancelled: 0, dead: 0 })
    } finally {
      notifier.close()
      store.close()
    }
  })
})
