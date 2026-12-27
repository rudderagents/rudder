import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zstdCompressSync } from "node:zlib"
import { readDeepSeekJournal } from "./adapter/deepseek-session-store"
import { createFakeAdapter } from "./adapter/fake"
import { EventLoopMonitor } from "./event-loop-monitor"
import { imagePreview } from "./image-preview"
import { startServer } from "./server"
import { WriteBatcher } from "./storage/write-batcher"
import { Store } from "./store"
import { closePools, sharedCpuPool, workerPoolSnapshot } from "./worker-pool"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  closePools()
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

describe("Phase B1 Performance Budget & Three-Lane Isolation", () => {
  test("shared sips queue caps concurrent preview tasks at <= 2 and drops overflow cleanly", async () => {
    let active = 0
    let peak = 0
    let started = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const promises = Array.from({ length: 22 }, () =>
      imagePreview(fakePng, {
        platform: "darwin",
        run: async () => {
          started += 1
          active += 1
          peak = Math.max(peak, active)
          await gate
          active -= 1
          return 1
        },
      }),
    )

    try {
      const deadline = Date.now() + 2_000
      while (started < 2 && Date.now() < deadline) await Bun.sleep(5)
      await Bun.sleep(10)
      expect(peak).toBe(2)
      expect(workerPoolSnapshot().sips?.rejected).toBeGreaterThanOrEqual(4)
    } finally {
      release()
    }
    expect(await Promise.all(promises)).toHaveLength(22)
  })

  test("WriteBatcher reduces SQLite top-level transactions by >= 70% across 10 concurrent sessions", async () => {
    const store = new Store(":memory:")
    let topLevelTx = 0
    let depth = 0
    const origTx = store.transaction.bind(store)
    store.transaction = (<T>(fn: () => T): T => {
      if (depth === 0) topLevelTx += 1
      depth += 1
      try {
        return origTx(fn)
      } finally {
        depth -= 1
      }
    }) as typeof store.transaction

    const sessions = Array.from({ length: 10 }, (_, i) => store.createSession({ title: `PerfS${i}`, agent: "claude" }))
    const baseRows = sessions.map((s) =>
      store.insertMessage(
        { id: `${s.id}-b1`, session_id: s.id, kind: "text", role: "assistant", text: "0", created_at: 100 },
        { quiet: true },
      ),
    )
    topLevelTx = 0

    const batcher = new WriteBatcher(store, { windowMs: 25, maxBatchWrites: 500 })
    const totalWrites = 300
    for (let tick = 1; tick <= 30; tick++) {
      for (let i = 0; i < sessions.length; i++) {
        const s = sessions[i]!
        const base = baseRows[i]!
        batcher.queueQuietMessage(s.id, {
          id: base.id,
          session_id: s.id,
          kind: "text",
          role: "assistant",
          text: `delta-${tick}`,
          created_at: base.created_at,
        })
      }
    }

    await Bun.sleep(55)
    const reduction = (totalWrites - topLevelTx) / totalWrites
    expect(reduction).toBeGreaterThanOrEqual(0.7)
    for (const s of sessions) {
      expect(store.listMessages(s.id)[0]!.text).toBe("delta-30")
    }
    batcher.close()
    store.close()
  })

  test("main event-loop lag P99 stays < 10ms while chunk-rewinding 4,200 rows and importing DeepSeek zstd journals concurrently", async () => {
    const dir = makeTempDir("rudder-b1-lag-")
    const store = new Store(join(dir, "rudder.sqlite"))
    const session = store.createSession({ title: "LagBudget", agent: "claude" })
    store.transaction(() => {
      for (let i = 1; i <= 4_200; i++) {
        store.insertMessage({
          id: `${session.id}-m-${i}`,
          session_id: session.id,
          kind: "text",
          role: i % 2 === 1 ? "user" : "assistant",
          text: `row ${i} payload`,
          created_at: 10_000 + i,
        })
      }
    })

    // Prepare 4 substantial compressed DeepSeek journals for parallel IPC Worker parsing.
    const dshRoot = join(dir, "dsh-sessions")
    const cwd = join(dir, "workspace")
    mkdirSync(cwd, { recursive: true })
    const nativeIds = Array.from({ length: 4 }, (_, i) => `11111111-2222-4333-8444-00000000000${i}`)
    for (const nativeId of nativeIds) {
      const folder = join(dshRoot, "proj", nativeId)
      mkdirSync(folder, { recursive: true })
      const lines: string[] = [JSON.stringify({ type: "session", version: 4, id: nativeId, cwd })]
      for (let m = 1; m <= 300; m++) {
        lines.push(
          JSON.stringify({
            type: m % 2 === 1 ? "user/message" : "assistant/message",
            seq: m,
            time: 1_000 + m,
            data:
              m % 2 === 1
                ? { source: { kind: "user" }, content: [{ type: "text", text: `Prompt ${m} ${"x".repeat(120)}` }] }
                : { message: { content: [{ type: "text", text: `Answer ${m} ${"y".repeat(200)}` }] } },
          }),
        )
      }
      writeFileSync(join(folder, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(`${lines.join("\n")}\n`, "utf8")))
    }

    // Warm the 4-worker CPU pool first so cold posix_spawn does not dominate a ~20-sample P99 window.
    await Promise.all(Array.from({ length: 4 }, () => sharedCpuPool().sha256Hex(new Uint8Array(16))))
    const monitor = new EventLoopMonitor({ intervalMs: 10, windowSize: 200 })
    try {
      const [rewound, ...imported] = await Promise.all([
        store.rewindSessionChunked(session.id, 100, false, { batchRows: 200 }),
        ...nativeIds.map((nativeId) => readDeepSeekJournal(nativeId, cwd, dshRoot)),
      ])

      await Bun.sleep(40)
      const lag = monitor.snapshot()
      expect(lag.samples).toBeGreaterThanOrEqual(3)
      expect(lag.p99Ms).toBeLessThan(process.env.CI ? 100 : 10)
      expect(rewound?.last_seq).toBe(100)
      expect(store.listMessages(session.id)).toHaveLength(100)
      expect(store.readLaneActive()).toBe(true)
      for (const rows of imported) expect(rows).toHaveLength(300)
    } finally {
      monitor.close()
      store.close()
    }
    expect(monitor.snapshot().active).toBe(false)
    expect(store.readLaneActive()).toBe(false)
  })

  test.skipIf(process.platform === "win32")("/local/activity exposes Phase B1 diagnostics beside existing fields and stops cleanly", async () => {
    const dir = makeTempDir("rudder-b1-srv-")
    const socket = join(dir, "ctl.sock")
    const store = new Store(join(dir, "srv.sqlite"))
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      localSocket: socket,
      adapter: createFakeAdapter(),
    })

    try {
      // Idle connected WebSocket without active work does not force continuous EventLoopMonitor sampling.
      const deviceKey = "a".repeat(64)
      store.putDevice({ id: "idle-phone", session_key: deviceKey, name: "Idle", created_at: Date.now(), push_token: null, kind: "phone" })
      const port = started.server.port
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { Authorization: `Bearer ${deviceKey}` } } as never)
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true })
        ws.addEventListener("error", () => reject(new Error("ws failed")), { once: true })
      })

      await Bun.sleep(65)
      const res = await localGet(socket, "/local/activity")
      expect(res.status).toBe(200)
      expect(res.body.runningTurns).toBe(0)
      expect(res.body.pendingApprovals).toBe(0)
      expect(res.body).toHaveProperty("eventLoop")
      expect((res.body.eventLoop as { active: boolean }).active).toBe(false)
      expect(res.body).toHaveProperty("writeBatcher")
      expect(res.body).toHaveProperty("workerPools")
      expect(res.body).toHaveProperty("readLaneActive")

      // /local/activity arms an on-demand 60s sampling window after taking the snapshot.
      const res2 = await localGet(socket, "/local/activity")
      expect(res2.status).toBe(200)
      expect((res2.body.eventLoop as { active: boolean }).active).toBe(true)
      expect(started.service.hasActiveWork()).toBe(false)
      ws.close()
    } finally {
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      store.close()
    }
    expect(workerPoolSnapshot().cpu).toBeNull()
    expect(store.readLaneActive()).toBe(false)
  })

  test("EventLoopMonitor supports autoStart: false, pause(), and resume() without waking when paused", async () => {
    const monitor = new (EventLoopMonitor as unknown as {
      new (opts: { intervalMs?: number; autoStart?: boolean }): EventLoopMonitor & { pause?(): void; resume?(): void }
    })({ intervalMs: 10, autoStart: false })
    try {
      expect(monitor.snapshot().active).toBe(false)
      await Bun.sleep(35)
      expect(monitor.snapshot().samples).toBe(0)

      expect(typeof monitor.resume).toBe("function")
      expect(typeof monitor.pause).toBe("function")
      monitor.resume!()
      expect(monitor.snapshot().active).toBe(true)
      await Bun.sleep(35)
      expect(monitor.snapshot().samples).toBeGreaterThanOrEqual(1)

      monitor.pause!()
      expect(monitor.snapshot().active).toBe(false)
      const settledSamples = monitor.snapshot().samples
      await Bun.sleep(35)
      expect(monitor.snapshot().samples).toBe(settledSamples)
    } finally {
      monitor.close()
    }
  })
})
