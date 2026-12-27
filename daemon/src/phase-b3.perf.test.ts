import { describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeAdapter } from "./adapter/fake"
import { localRequest } from "./local"
import { startServer } from "./server"
import { Store } from "./store"

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

describe("Phase B3 SessionActorPool performance and /local/activity observability", () => {
  test("executes 200 RPCs across 10 concurrent sessions with P99 < 10 ms, strict FIFO order, and zero actor leaks", async () => {
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "rudder-b3-perf-")))
    const socket = join(tmpDir, "local.sock")
    const store = new Store(":memory:")
    const adapter = {
      ...createFakeAdapter(),
      reply: async () => {},
    }
    const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, adapter })
    const { service } = started
    try {
      const sessionIds = Array.from({ length: 10 }, (_, idx) =>
        store.createSession({ agent: "fake", title: `perf-${idx}` }).id,
      )

      // Warm JIT and SQLite prepared statements across all 10 sessions first.
      await Promise.all(
        sessionIds.map((id, idx) => service.invoke("session.ack", { id }, `warm-${idx}`)),
      )

      const rounds = 20
      const latenciesMs: number[] = []
      for (let step = 0; step < rounds; step++) {
        const wave = await Promise.all(
          sessionIds.map(async (sessionId, s) => {
            const reqId = `perf-${s}-${step}`
            const t0 = performance.now()
            let frame: Awaited<ReturnType<typeof service.invoke>>
            if (step % 4 === 0) {
              frame = await service.invoke("session.patch", { id: sessionId, title: `perf-${s}-s${step}` }, reqId)
            } else if (step % 4 === 1) {
              frame = await service.invoke("draft.set", { sessionId, text: `draft-${s}-${step}` }, reqId)
            } else if (step % 4 === 2) {
              frame = await service.invoke("session.ack", { id: sessionId }, reqId)
            } else if (step === rounds - 1) {
              frame = await service.invoke("message.send", { sessionId, text: `go-${s}-${step}` }, reqId)
            } else {
              frame = await service.invoke("draft.set", { sessionId, text: `draft-${s}-${step}` }, reqId)
            }
            latenciesMs.push(performance.now() - t0)
            return frame.type
          }),
        )
        expect(wave.every((type) => type === "result")).toBe(true)
      }

      // Same-session burst: 20 simultaneous RPCs on sessionIds[0] serialize strictly FIFO.
      const burst = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          service.invoke("draft.set", { sessionId: sessionIds[0]!, text: `burst-${i}` }, `burst-${i}`),
        ),
      )
      expect(burst.every((frame) => frame.type === "result")).toBe(true)
      expect(store.getDraft(sessionIds[0]!)?.text).toBe("burst-19")

      await Promise.all(sessionIds.map((id) => service.turnSettled(id)))

      for (let s = 0; s < sessionIds.length; s++) {
        const id = sessionIds[s]!
        expect(store.getSession(id)?.title).toBe(`perf-${s}-s16`)
        if (s > 0) expect(store.getDraft(id)?.text).toBe(`draft-${s}-17`)
      }

      const p50 = percentile(latenciesMs, 50)
      const p95 = percentile(latenciesMs, 95)
      const p99 = percentile(latenciesMs, 99)
      console.log(
        `phase-b3 10-session concurrent RPC latency (200 calls): p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms p99=${p99.toFixed(2)}ms`,
      )
      expect(p99).toBeLessThan(process.env.CI ? 60 : 10)

      const metrics = service.actorMetrics()
      expect(metrics.activeActors).toBe(0)
      expect(metrics.queuedCommands).toBe(0)
      expect(metrics.rejectedCommands).toBe(0)
      expect(metrics.processedCommands).toBeGreaterThanOrEqual(220)
      expect(metrics.maxQueueDepth).toBeGreaterThanOrEqual(10)

      const activity = await localRequest(socket, "GET", "/local/activity")
      expect(activity?.status).toBe(200)
      expect(activity?.body).toMatchObject({
        readLaneActive: expect.any(Boolean),
        eventLoop: { active: expect.any(Boolean), samples: expect.any(Number) },
        writeBatcher: { pending: expect.any(Number), enabled: expect.any(Boolean) },
        workerPools: { enabled: expect.any(Boolean) },
        domainBus: { published: expect.any(Number) },
        outbox: { pending: expect.any(Number) },
        sessionActors: {
          activeActors: 0,
          queuedCommands: 0,
          processedCommands: metrics.processedCommands,
          rejectedCommands: 0,
          closed: false,
        },
      })
    } finally {
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
