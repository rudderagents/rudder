import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zstdCompressSync } from "node:zlib"
import { imagePreview } from "./image-preview"
import { isRustImageAvailable } from "./native/rust-bridge"
import { ThumbCache } from "./watch/thumbs"
import { BoundedQueue, closePools, CpuWorkerPool, isWorkerPoolEnabled, sharedSipsQueue } from "./worker-pool"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("BoundedQueue", () => {
  test("enforces maxConcurrency and rejects overflow cleanly while tryRun returns busy", async () => {
    const queue = new BoundedQueue({ name: "test-cap", maxConcurrency: 2, maxQueue: 2 })
    let active = 0
    let maxSeen = 0
    const releases: Array<() => void> = []

    const launch = (id: number) =>
      queue.run(async () => {
        active += 1
        maxSeen = Math.max(maxSeen, active)
        await new Promise<void>((resolve) => releases.push(resolve))
        active -= 1
        return id
      })

    // 2 active + 2 queued = capacity 4
    const p1 = launch(1)
    const p2 = launch(2)
    const p3 = launch(3)
    const p4 = launch(4)

    await Bun.sleep(10)
    expect(maxSeen).toBe(2)
    expect(queue.metrics().active).toBe(2)
    expect(queue.metrics().queued).toBe(2)

    expect(await queue.tryRun(async () => 5)).toBe("busy")
    await expect(launch(6)).rejects.toThrow(/queue full/i)
    expect(queue.metrics().rejected).toBeGreaterThanOrEqual(2)

    while (releases.length > 0 || active > 0) {
      while (releases.length > 0) releases.shift()!()
      await Bun.sleep(5)
    }

    expect(await Promise.all([p1, p2, p3, p4])).toEqual([1, 2, 3, 4])
    expect(queue.metrics().completed).toBe(4)
    expect(queue.metrics().active).toBe(0)
    expect(queue.metrics().queued).toBe(0)
    queue.close()
  })

  test("aborts queued and active tasks via AbortSignal and enforces taskTimeoutMs", async () => {
    const queue = new BoundedQueue({ name: "test-abort", maxConcurrency: 1, maxQueue: 8, taskTimeoutMs: 60 })
    let releaseFirst!: () => void
    const first = queue.run(
      () =>
        new Promise<string>((resolve) => {
          releaseFirst = () => resolve("first")
        }),
      { timeoutMs: 2_000 },
    )

    let queuedRan = false
    const ac = new AbortController()
    const queuedTask = queue.run(
      async () => {
        queuedRan = true
        return "never"
      },
      { signal: ac.signal },
    )
    ac.abort(new Error("cancelled_in_queue"))
    await expect(queuedTask).rejects.toThrow(/cancelled_in_queue/)
    expect(queuedRan).toBe(false)

    releaseFirst()
    expect(await first).toBe("first")

    // Timeout releases slot for subsequent task
    await expect(queue.run(() => Bun.sleep(500))).rejects.toThrow(/timed out/i)
    expect(queue.metrics().timedOut).toBe(1)
    expect(await queue.run(async () => "ok", { timeoutMs: 500 })).toBe("ok")
    queue.close()
  })

  test("close rejects queued tasks immediately", async () => {
    const queue = new BoundedQueue({ name: "test-close", maxConcurrency: 1, maxQueue: 4 })
    let holdResolve!: () => void
    const held = queue.run(
      () =>
        new Promise<void>((resolve) => {
          holdResolve = resolve
        }),
    )
    const waiting = queue.run(async () => "later")
    queue.close()
    await expect(waiting).rejects.toThrow(/closed/i)
    holdResolve()
    await held.catch(() => undefined)
  })
})

describe("CpuWorkerPool & worker dispatch", () => {
  test("parses DeepSeek zstd session journal and matches NFKC search batch inside Bun Workers", async () => {
    const root = makeTempDir("rudder-dsh-")
    const cwd = join(root, "workspace")
    const dshRoot = join(root, "sessions")
    const nativeId = "11111111-2222-4333-8444-555555555555"
    mkdirSync(cwd, { recursive: true })
    mkdirSync(join(dshRoot, "proj", nativeId), { recursive: true })

    const lines = [
      JSON.stringify({ type: "session", version: 4, id: nativeId, cwd }),
      JSON.stringify({
        type: "user/message",
        seq: 1,
        time: 1000,
        data: { source: { kind: "user" }, content: [{ type: "text", text: "Hello DeepSeek" }] },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 2,
        time: 2000,
        data: { message: { content: [{ type: "text", text: "Response text" }] } },
      }),
    ].join("\n")

    writeFileSync(join(dshRoot, "proj", nativeId, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(`${lines}\n`, "utf8")))

    const pool = new CpuWorkerPool({ size: 2, maxQueue: 16, taskTimeoutMs: 5_000 })
    try {
      const history = await pool.exec({
        kind: "parseDeepSeekJournal",
        nativeId,
        cwd,
        root: dshRoot,
      })
      expect(history).toEqual([
        { type: "user", id: `dsh:${nativeId}:1`, text: "Hello DeepSeek", at: 1000 },
        { type: "text", id: `dsh:${nativeId}:2`, text: "Response text", at: 2000 },
      ])

      const matches = await pool.exec({
        kind: "matchSearchBatch",
        needle: "cache",
        rangeLimit: 10,
        items: [
          { id: "m1", text: "Warm ＣＡＣＨＥ hit and cache miss" },
          { id: "m2", text: "unrelated line" },
        ],
      })
      expect(matches).toEqual([
        { id: "m1", count: 2, ranges: [[5, 5], [19, 5]], rangesTruncated: false },
        { id: "m2", count: 0, ranges: [], rangesTruncated: false },
      ])

      const otherCwd = makeTempDir("rudder-dsh-other-")
      await expect(pool.exec({ kind: "parseDeepSeekJournal", nativeId, cwd: otherCwd, root: dshRoot })).rejects.toThrow("did not match")
    } finally {
      pool.close()
    }
    expect(pool.metrics().liveWorkers).toBe(0)
    expect(pool.metrics().active).toBe(0)
  })

  test("terminates and respawns timed-out worker without breaking subsequent tasks", async () => {
    const dir = makeTempDir("rudder-hang-worker-")
    const workerFile = join(dir, "hang-worker.ts")
    writeFileSync(
      workerFile,
      `process.on("message", (data: { id: number; hang?: boolean; value?: number }) => {
  if (data.hang) return
  ;(process as unknown as { send?: (msg: unknown) => void }).send?.({ id: data.id, ok: true, result: (data.value ?? 0) * 2 })
})
process.on("disconnect", () => process.exit(0))
`,
    )

    const pool = new CpuWorkerPool({
      size: 1,
      maxQueue: 8,
      taskTimeoutMs: 60,
      workerPath: workerFile,
    })
    try {
      await expect(pool.runRaw({ hang: true })).rejects.toThrow(/timed out/i)
      expect(pool.metrics().timedOut).toBe(1)
      expect(pool.metrics().restarts).toBe(1)

      const out = await pool.runRaw<number>({ value: 21 })
      expect(out).toBe(42)
    } finally {
      pool.close()
    }
    expect(pool.metrics().liveWorkers).toBe(0)
  })

  test("isWorkerPoolEnabled respects RUDDER_WORKER_POOL env toggle", () => {
    const prev = process.env.RUDDER_WORKER_POOL
    try {
      delete process.env.RUDDER_WORKER_POOL
      expect(isWorkerPoolEnabled()).toBe(true)
      process.env.RUDDER_WORKER_POOL = "off"
      expect(isWorkerPoolEnabled()).toBe(false)
      process.env.RUDDER_WORKER_POOL = "on"
      expect(isWorkerPoolEnabled()).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.RUDDER_WORKER_POOL
      else process.env.RUDDER_WORKER_POOL = prev
    }
  })

  test("BoundedQueue aborts timed-out task signal before starting next task and preview/thumb catch rejections", async () => {
    const events: string[] = []
    const queue = new BoundedQueue({ name: "abort-order", maxConcurrency: 1, maxQueue: 4, taskTimeoutMs: 30 })
    const first = queue.run(
      (signal) =>
        new Promise<string>(() => {
          signal.addEventListener("abort", () => events.push("first-aborted"), { once: true })
        }),
    )
    const second = queue.run(async () => {
      events.push("second-started")
      return "done"
    })

    await expect(first).rejects.toThrow(/timed out/i)
    expect(await second).toBe("done")
    expect(events).toEqual(["first-aborted", "second-started"])
    queue.close()

    const thumbQueue = new BoundedQueue({ name: "thumb-timeout", maxConcurrency: 1, maxQueue: 4, taskTimeoutMs: 25 })
    const thumbs = new ThumbCache(4, thumbQueue)
    expect(await thumbs.getOrMake("k1", () => new Promise(() => {}))).toBe("unavailable")
    thumbQueue.close()
    expect(await thumbs.getOrMake("k2", async () => "unavailable")).toBe("unavailable")

    const sipsSpy = spyOn(sharedSipsQueue(), "tryRun").mockRejectedValueOnce(
      Object.assign(new Error("sips timeout"), { code: "timeout" }),
    )
    try {
      expect(await imagePreview(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { platform: "darwin" })).toBeUndefined()
    } finally {
      sipsSpy.mockRestore()
      closePools()
    }
  })

  test("CpuWorkerPool.pump rejects job, cleans up abort listener, and records failure when spawnSlot throws", async () => {
    const dir = makeTempDir("rudder-spawn-fail-")
    const workerFile = join(dir, "ok-worker.ts")
    writeFileSync(
      workerFile,
      `process.on("message", (data: { id: number; value?: number }) => {
  ;(process as unknown as { send?: (msg: unknown) => void }).send?.({ id: data.id, ok: true, result: (data.value ?? 0) + 1 })
})
process.on("disconnect", () => process.exit(0))
`,
    )
    const pool = new CpuWorkerPool({ size: 1, maxQueue: 4, taskTimeoutMs: 2_000, workerPath: workerFile })
    const ac = new AbortController()
    const spawnSpy = spyOn(Bun, "spawn").mockImplementationOnce(() => {
      throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" })
    })
    try {
      await expect(pool.runRaw({ value: 1 }, { signal: ac.signal })).rejects.toThrow("spawn ENOMEM")
      expect(pool.metrics()).toMatchObject({ failed: 1, queued: 0, active: 0, liveWorkers: 0 })
      // Abort signal listener was detached when spawnSlot failed.
      ac.abort()
      // Subsequent task once spawn recovers still works cleanly.
      expect(await pool.runRaw<number>({ value: 41 })).toBe(42)
    } finally {
      spawnSpy.mockRestore()
      pool.close()
    }
  })

  test("CpuWorkerPool.pump rejects all queued jobs when last slot dies and spawnSlot throws", async () => {
    const dir = makeTempDir("rudder-spawn-fail-multi-")
    const workerFile = join(dir, "slow-worker.ts")
    writeFileSync(
      workerFile,
      `process.on("message", (data: { id: number; delayMs?: number }) => {
  setTimeout(() => {
    ;(process as unknown as { send?: (msg: unknown) => void }).send?.({ id: data.id, ok: true, result: "ok" })
  }, data.delayMs ?? 0)
})
process.on("disconnect", () => process.exit(0))
`,
    )
    const pool = new CpuWorkerPool({ size: 1, maxQueue: 4, taskTimeoutMs: 50, workerPath: workerFile })
    let calls = 0
    const origSpawn = Bun.spawn.bind(Bun)
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((cmd: unknown, options: unknown) => {
      calls += 1
      if (calls === 1) return origSpawn(cmd as string[], options as never)
      throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" })
    }) as typeof Bun.spawn)
    try {
      const p1 = pool.runRaw({ delayMs: 500 }).catch((error: unknown) => error)
      const p2 = pool.runRaw({ delayMs: 0 }).catch((error: unknown) => error)
      const p3 = pool.runRaw({ delayMs: 0 }).catch((error: unknown) => error)
      const [e1, e2, e3] = await Promise.all([p1, p2, p3])
      expect((e1 as Error).message).toContain("CpuWorkerPool task timed out")
      expect((e2 as Error).message).toContain("spawn ENOMEM")
      expect((e3 as Error).message).toContain("spawn ENOMEM")
      expect(pool.metrics()).toMatchObject({ queued: 0, active: 0, liveWorkers: 0 })
    } finally {
      spawnSpy.mockRestore()
      pool.close()
    }
  })

  test("CpuWorkerPool retires idle worker processes after idleTimeoutMs and respawns lazily", async () => {
    const dir = makeTempDir("rudder-worker-idle-")
    const workerFile = join(dir, "idle-worker.ts")
    writeFileSync(
      workerFile,
      `process.on("message", (data: { id: number; value?: number }) => {
  ;(process as unknown as { send?: (msg: unknown) => void }).send?.({ id: data.id, ok: true, result: (data.value ?? 0) + 1 })
})
process.on("disconnect", () => process.exit(0))
`,
    )
    const pool = new CpuWorkerPool({ size: 2, maxQueue: 4, taskTimeoutMs: 2_000, idleTimeoutMs: 60, workerPath: workerFile })
    try {
      expect(await pool.runRaw<number>({ value: 1 })).toBe(2)
      expect(pool.metrics().liveWorkers).toBe(1)
      const deadline = Date.now() + 1_500
      while (pool.metrics().liveWorkers > 0 && Date.now() < deadline) await Bun.sleep(10)
      expect(pool.metrics().liveWorkers).toBe(0)
      expect(await pool.runRaw<number>({ value: 9 })).toBe(10)
      expect(pool.metrics().liveWorkers).toBe(1)
    } finally {
      pool.close()
    }
  })

  test("CpuWorkerPool executes prepareScreenImage, sha256Hex, and encodeImageJpegLadder over advanced IPC", async () => {
    const dir = makeTempDir("rudder-worker-img-")
    const src = join(dir, "tiny.png")
    const out = join(dir, "thumb.jpg")
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR42mP8z8AARAwMjAgAAKcBAQ0m2a4AAAAASUVORK5CYII=",
      "base64",
    )
    writeFileSync(src, tinyPng)
    const pool = new CpuWorkerPool({ size: 1, maxQueue: 4, taskTimeoutMs: 5_000 })
    try {
      const hash = await pool.sha256Hex(tinyPng)
      expect(hash).toMatch(/^[0-9a-f]{64}$/)
      const prepNoEncode = await pool.prepareScreenImage(tinyPng, "cache-k", dir, 4, 80, false)
      expect(prepNoEncode.key).toMatch(/^[0-9a-f]{64}$/)
      expect(prepNoEncode.encoded).toBeUndefined()

      if (isRustImageAvailable()) {
        const ladderRes = await pool.encodeImageJpegLadder(src, out, [[4, 90], [2, 60]], 16 * 1024)
        expect(ladderRes.bytes).toBeGreaterThan(0)
        const jpg = await pool.encodeImageJpegBytes(tinyPng, 4, 80)
        expect(Buffer.isBuffer(jpg)).toBe(true)
        expect(jpg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
        const prep = await pool.prepareScreenImage(tinyPng, "cache-k", dir, 4, 80, true)
        expect(prep.key).toBe(prepNoEncode.key)
        expect(prep.encoded).toBeInstanceOf(Uint8Array)
        expect(Buffer.from(prep.encoded!).subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
      }
    } finally {
      pool.close()
    }
  })
})
