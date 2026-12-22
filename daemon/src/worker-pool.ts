import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { HistoryEntry } from "./adapter/types"
import { type AntigravityLogSummaryResult, type CpuWorkerResponse, type CpuWorkerTask, handleCpuTaskInline, type ImageLadderRung, type SearchBatchItem, type SearchBatchMatch } from "./workers/cpu-worker"
import type { TranscriptRead } from "./handoff/claude-transcript"

export type BoundedQueueOptions = {
  name: string
  maxConcurrency?: number
  maxQueue?: number
  taskTimeoutMs?: number
}

export type BoundedQueueMetrics = {
  active: number
  queued: number
  completed: number
  rejected: number
  timedOut: number
  maxWaitMs: number
}

type QueuedTask<T> = {
  fn: (signal: AbortSignal) => Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
  signal?: AbortSignal
  timeoutMs?: number
  enqueuedAt: number
  cleanupAbort?: () => void
}

function abortReason(signal: AbortSignal, fallbackMessage: string): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  if (typeof reason === "string" && reason) return new Error(reason)
  return Object.assign(new Error(fallbackMessage), { name: "AbortError" })
}

/**
 * Concurrency-bounded async FIFO queue with queue-depth cap, timeout enforcement, and AbortSignal cancellation.
 */
export class BoundedQueue {
  private readonly name: string
  private readonly maxConcurrency: number
  private readonly maxQueue: number
  private readonly taskTimeoutMs: number | undefined
  private readonly waiting: Array<QueuedTask<unknown>> = []
  private active = 0
  private completed = 0
  private rejected = 0
  private timedOut = 0
  private maxWaitMs = 0
  private closed = false

  constructor(options: BoundedQueueOptions) {
    this.name = options.name
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 2)
    this.maxQueue = Math.max(0, options.maxQueue ?? 32)
    this.taskTimeoutMs = options.taskTimeoutMs
  }

  run<T>(fn: (signal: AbortSignal) => Promise<T>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`${this.name} queue closed`))
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal, `${this.name} task aborted`))
    if (this.active >= this.maxConcurrency && this.waiting.length >= this.maxQueue) {
      this.rejected += 1
      return Promise.reject(
        Object.assign(new Error(`${this.name} queue full (${this.waiting.length}/${this.maxQueue})`), { code: "queue_full" }),
      )
    }
    return this.enqueue(fn, options)
  }

  tryRun<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T | "busy"> {
    if (this.closed) return Promise.reject(new Error(`${this.name} queue closed`))
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal, `${this.name} task aborted`))
    if (this.active >= this.maxConcurrency && this.waiting.length >= this.maxQueue) {
      this.rejected += 1
      return Promise.resolve("busy")
    }
    return this.enqueue(fn, options)
  }

  metrics(): BoundedQueueMetrics {
    return {
      active: this.active,
      queued: this.waiting.length,
      completed: this.completed,
      rejected: this.rejected,
      timedOut: this.timedOut,
      maxWaitMs: this.maxWaitMs,
    }
  }

  close() {
    this.closed = true
    while (this.waiting.length > 0) {
      const entry = this.waiting.shift()!
      entry.cleanupAbort?.()
      entry.reject(new Error(`${this.name} queue closed`))
    }
  }

  private enqueue<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: QueuedTask<T> = {
        fn,
        resolve,
        reject,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        enqueuedAt: Date.now(),
      }
      if (this.active < this.maxConcurrency) {
        this.startEntry(entry as QueuedTask<unknown>)
        return
      }
      if (options.signal) {
        const onAbort = () => {
          const idx = this.waiting.indexOf(entry as QueuedTask<unknown>)
          if (idx >= 0) this.waiting.splice(idx, 1)
          entry.cleanupAbort = undefined
          reject(abortReason(options.signal!, `${this.name} task aborted`))
        }
        options.signal.addEventListener("abort", onAbort, { once: true })
        entry.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort)
      }
      this.waiting.push(entry as QueuedTask<unknown>)
    })
  }

  private startEntry(entry: QueuedTask<unknown>) {
    entry.cleanupAbort?.()
    entry.cleanupAbort = undefined
    const waitMs = Math.max(0, Date.now() - entry.enqueuedAt)
    if (waitMs > this.maxWaitMs) this.maxWaitMs = waitMs

    this.active += 1
    const internalAbort = new AbortController()
    let settled = false
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null

    const onExternalAbort = () => {
      if (settled) return
      internalAbort.abort(abortReason(entry.signal!, `${this.name} task aborted`))
    }
    entry.signal?.addEventListener("abort", onExternalAbort, { once: true })

    const cleanup = () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle)
        timeoutHandle = null
      }
      entry.signal?.removeEventListener("abort", onExternalAbort)
    }

    const releaseSlot = (beforeDrain?: () => void) => {
      if (settled) return false
      settled = true
      cleanup()
      this.active = Math.max(0, this.active - 1)
      beforeDrain?.()
      this.drain()
      return true
    }

    const timeoutMs = entry.timeoutMs ?? this.taskTimeoutMs
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        const timeoutErr = Object.assign(new Error(`${this.name} task timed out after ${timeoutMs}ms`), { code: "timeout" })
        if (
          !releaseSlot(() => {
            this.timedOut += 1
            internalAbort.abort(timeoutErr)
          })
        ) {
          return
        }
        entry.reject(timeoutErr)
      }, timeoutMs)
      timeoutHandle.unref?.()
    }

    let launched: Promise<unknown>
    try {
      launched = Promise.resolve(entry.fn(internalAbort.signal))
    } catch (error) {
      launched = Promise.reject(error)
    }
    launched.then(
      (value) => {
        if (!releaseSlot()) return
        this.completed += 1
        entry.resolve(value)
      },
      (error) => {
        if (!releaseSlot()) return
        entry.reject(error)
      },
    )
  }

  private drain() {
    while (!this.closed && this.active < this.maxConcurrency && this.waiting.length > 0) {
      const next = this.waiting.shift()!
      if (next.signal?.aborted) {
        next.cleanupAbort?.()
        next.reject(abortReason(next.signal, `${this.name} task aborted`))
        continue
      }
      this.startEntry(next)
    }
  }
}

export type CpuWorkerRequest =
  | {
      kind: "parseDeepSeekJournal"
      nativeId: string
      cwd: string
      root?: string
    }
  | {
      kind: "matchSearchBatch"
      needle: string
      rangeLimit: number
      items: SearchBatchItem[]
    }
  | {
      kind: "imageEncodeJpegFile"
      sourcePath: string
      outPath: string
      maxEdge: number
      quality: number
    }
  | {
      kind: "imageEncodeJpegLadder"
      sourcePath: string
      outPath: string
      ladder: ReadonlyArray<ImageLadderRung>
      maxBytes: number
    }
  | {
      kind: "imageEncodeJpegBytes"
      data: Uint8Array
      maxEdge: number
      quality: number
    }
  | {
      kind: "sha256Hex"
      data: Uint8Array
    }
  | {
      kind: "screenPrepare"
      data: Uint8Array
      cacheKey: string
      cacheDir: string
      maxEdge: number
      quality: number
      encode: boolean
    }
  | {
      kind: "base64Decode"
      value: string
      emptyAllowed: boolean
    }
  | {
      kind: "antigravityLogSummary"
      dbPath: string
      start?: number
      loopLastStepField: number
      plannerResponseStep: number
      stepDone: number
    }
  | {
      kind: "parseClaudeTranscript"
      text: string
    }

export type CpuWorkerPoolOptions = {
  size?: number
  maxQueue?: number
  taskTimeoutMs?: number
  idleTimeoutMs?: number
  workerPath?: string
  workerUrl?: string
}

export type CpuWorkerPoolMetrics = {
  size: number
  liveWorkers: number
  active: number
  queued: number
  completed: number
  failed: number
  timedOut: number
  restarts: number
  maxWaitMs: number
}

type PendingWorkerJob = {
  id: number
  payload: Record<string, unknown>
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
  signal?: AbortSignal
  timeoutMs: number
  enqueuedAt: number
  cleanupAbort?: () => void
}

type IpcSubprocess = {
  send: (message: unknown) => void
  kill: (signal?: number | NodeJS.Signals) => void
  unref: () => void
  exited: Promise<number>
}

type WorkerSlot = {
  proc: IpcSubprocess
  busy: {
    job: PendingWorkerJob
    timer: ReturnType<typeof setTimeout> | null
    cleanupAbort?: () => void
  } | null
  idleTimer?: ReturnType<typeof setTimeout> | null
}

function resolveWorkerPath(options: CpuWorkerPoolOptions): { path: string; custom: boolean } {
  if (options.workerPath) return { path: options.workerPath, custom: true }
  if (options.workerUrl) {
    return {
      path: options.workerUrl.startsWith("file://") ? fileURLToPath(options.workerUrl) : options.workerUrl,
      custom: true,
    }
  }
  return { path: fileURLToPath(new URL("./workers/cpu-worker.ts", import.meta.url)), custom: false }
}

/**
 * Pool of Bun IPC child workers for offloading CPU-heavy parsing, decompression, and normalization off the main loop.
 * Workers spawn lazily, isolate timeouts/crashes by killing and respawning stuck processes, and clean up on close().
 */
/** True when running inside a `bun --compile` single-file binary (POSIX `$bunfs` or Windows `~bun`). */
export function isCompiledBunBinary(metaUrl: string = import.meta.url, mainPath: string = Bun.main): boolean {
  const winBunRe = /^[a-z]:[\\/]+~bun[\\/]/i
  return (
    metaUrl.includes("$bunfs") ||
    mainPath.includes("$bunfs") ||
    winBunRe.test(metaUrl.replace(/^file:\/+/i, "")) ||
    winBunRe.test(mainPath)
  )
}

export class CpuWorkerPool {
  private readonly size: number
  private readonly maxQueue: number
  private readonly taskTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly workerPath: string
  private readonly customWorker: boolean
  private readonly hasWorkerFile: boolean
  private readonly compiledWorkerMode: boolean
  private readonly slots: WorkerSlot[] = []
  private readonly waiting: PendingWorkerJob[] = []
  private nextId = 1
  private completed = 0
  private failed = 0
  private timedOut = 0
  private restarts = 0
  private maxWaitMs = 0
  private closed = false

  constructor(options: CpuWorkerPoolOptions = {}) {
    this.size = Math.max(1, options.size ?? 2)
    this.maxQueue = Math.max(0, options.maxQueue ?? 32)
    this.taskTimeoutMs = Math.max(1, options.taskTimeoutMs ?? 30_000)
    this.idleTimeoutMs = options.idleTimeoutMs ?? 120_000
    const resolved = resolveWorkerPath(options)
    this.workerPath = resolved.path
    this.customWorker = resolved.custom
    this.hasWorkerFile = existsSync(this.workerPath)
    this.compiledWorkerMode = !this.customWorker && !this.hasWorkerFile && isCompiledBunBinary(import.meta.url, Bun.main)
  }

  exec(
    req: { kind: "parseDeepSeekJournal"; nativeId: string; cwd: string; root?: string },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<HistoryEntry[]>
  exec(
    req: { kind: "matchSearchBatch"; needle: string; rangeLimit: number; items: SearchBatchItem[] },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<SearchBatchMatch[]>
  exec(
    req: { kind: "imageEncodeJpegFile"; sourcePath: string; outPath: string; maxEdge: number; quality: number },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ bytes: number }>
  exec(
    req: { kind: "imageEncodeJpegLadder"; sourcePath: string; outPath: string; ladder: ReadonlyArray<ImageLadderRung>; maxBytes: number },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ bytes: number }>
  exec(
    req: { kind: "imageEncodeJpegBytes"; data: Uint8Array; maxEdge: number; quality: number },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ data: Uint8Array }>
  exec(
    req: { kind: "sha256Hex"; data: Uint8Array },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<string>
  exec(
    req: { kind: "screenPrepare"; data: Uint8Array; cacheKey: string; cacheDir: string; maxEdge: number; quality: number; encode: boolean },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ key: string; encoded?: Uint8Array }>
  exec(
    req: { kind: "base64Decode"; value: string; emptyAllowed: boolean },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<Uint8Array>
  exec(
    req: { kind: "antigravityLogSummary"; dbPath: string; start?: number; loopLastStepField: number; plannerResponseStep: number; stepDone: number },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AntigravityLogSummaryResult | undefined>
  exec(
    req: { kind: "parseClaudeTranscript"; text: string },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TranscriptRead>
  exec(req: CpuWorkerRequest, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    if (!this.customWorker && !this.hasWorkerFile && !this.compiledWorkerMode) {
      return this.runInlineFallback(req, options)
    }
    return this.runRaw(req as Record<string, unknown>, options)
  }

  encodeImageJpegFile(
    sourcePath: string,
    outPath: string,
    maxEdge: number,
    quality: number,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ bytes: number }> {
    return this.exec({ kind: "imageEncodeJpegFile", sourcePath, outPath, maxEdge, quality }, options)
  }

  encodeImageJpegLadder(
    sourcePath: string,
    outPath: string,
    ladder: ReadonlyArray<ImageLadderRung>,
    maxBytes: number,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ bytes: number }> {
    return this.exec({ kind: "imageEncodeJpegLadder", sourcePath, outPath, ladder, maxBytes }, options)
  }

  async encodeImageJpegBytes(
    bytes: Uint8Array,
    maxEdge: number,
    quality: number,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<Buffer> {
    const res = await this.exec(
      { kind: "imageEncodeJpegBytes", data: bytes, maxEdge, quality },
      options,
    )
    return Buffer.from(res.data.buffer, res.data.byteOffset, res.data.byteLength)
  }

  sha256Hex(
    bytes: Uint8Array,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<string> {
    return this.exec({ kind: "sha256Hex", data: bytes }, options)
  }

  prepareScreenImage(
    bytes: Uint8Array,
    cacheKey: string,
    cacheDir: string,
    maxEdge: number,
    quality: number,
    encode: boolean,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ key: string; encoded?: Uint8Array }> {
    return this.exec({ kind: "screenPrepare", data: bytes, cacheKey, cacheDir, maxEdge, quality, encode }, options)
  }

  async decodeBase64Strict(
    value: string,
    emptyAllowed: boolean,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<Uint8Array> {
    const out = await this.exec({ kind: "base64Decode", value, emptyAllowed }, options)
    return out instanceof Uint8Array ? out : new Uint8Array(out)
  }

  antigravityLogSummary(
    dbPath: string,
    start: number | undefined,
    loopLastStepField: number,
    plannerResponseStep: number,
    stepDone: number,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AntigravityLogSummaryResult | undefined> {
    return this.exec(
      { kind: "antigravityLogSummary", dbPath, start, loopLastStepField, plannerResponseStep, stepDone },
      options,
    )
  }

  parseClaudeTranscript(
    text: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TranscriptRead> {
    return this.exec({ kind: "parseClaudeTranscript", text }, options)
  }

  private async runInlineFallback(
    req: CpuWorkerRequest,
    options: { signal?: AbortSignal },
  ): Promise<unknown> {
    if (this.closed) throw new Error("CpuWorkerPool closed")
    if (options.signal?.aborted) throw abortReason(options.signal, "CpuWorkerPool task aborted")
    try {
      const res = await handleCpuTaskInline({ ...req, id: 0 } as CpuWorkerTask)
      this.completed += 1
      return res
    } catch (error) {
      this.failed += 1
      throw error
    }
  }

  runRaw<T = unknown>(payload: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error("CpuWorkerPool closed"))
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal, "CpuWorkerPool task aborted"))
    const activeCount = this.slots.filter((slot) => slot.busy !== null).length
    if (activeCount >= this.size && this.waiting.length >= this.maxQueue) {
      this.failed += 1
      return Promise.reject(
        Object.assign(new Error(`CpuWorkerPool queue full (${this.waiting.length}/${this.maxQueue})`), { code: "queue_full" }),
      )
    }

    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const job: PendingWorkerJob = {
        id,
        payload,
        resolve: resolve as (value: unknown) => void,
        reject,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? this.taskTimeoutMs,
        enqueuedAt: Date.now(),
      }
      if (options.signal) {
        const onAbort = () => {
          const idx = this.waiting.indexOf(job)
          if (idx >= 0) {
            this.waiting.splice(idx, 1)
            job.cleanupAbort = undefined
            reject(abortReason(options.signal!, "CpuWorkerPool task aborted"))
          }
        }
        options.signal.addEventListener("abort", onAbort, { once: true })
        job.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort)
      }
      this.waiting.push(job)
      this.pump()
    })
  }

  metrics(): CpuWorkerPoolMetrics {
    return {
      size: this.size,
      liveWorkers: this.slots.length,
      active: this.slots.filter((slot) => slot.busy !== null).length,
      queued: this.waiting.length,
      completed: this.completed,
      failed: this.failed,
      timedOut: this.timedOut,
      restarts: this.restarts,
      maxWaitMs: this.maxWaitMs,
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    while (this.waiting.length > 0) {
      const job = this.waiting.shift()!
      job.cleanupAbort?.()
      job.reject(new Error("CpuWorkerPool closed"))
    }
    const allSlots = this.slots.splice(0, this.slots.length)
    for (const slot of allSlots) {
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer)
        slot.idleTimer = null
      }
      if (slot.busy) {
        if (slot.busy.timer !== null) clearTimeout(slot.busy.timer)
        slot.busy.cleanupAbort?.()
        slot.busy.job.reject(new Error("CpuWorkerPool closed"))
        slot.busy = null
      }
      try {
        slot.proc.kill("SIGKILL")
      } catch {
        // Process already exited.
      }
    }
  }

  private pump() {
    while (!this.closed && this.waiting.length > 0) {
      const job = this.waiting[0]!
      if (job.signal?.aborted) {
        this.waiting.shift()
        job.cleanupAbort?.()
        job.reject(abortReason(job.signal, "CpuWorkerPool task aborted"))
        continue
      }
      let slot = this.slots.find((candidate) => candidate.busy === null)
      if (!slot) {
        if (this.slots.length >= this.size) return
        try {
          slot = this.spawnSlot()
        } catch (error) {
          this.waiting.shift()
          job.cleanupAbort?.()
          job.cleanupAbort = undefined
          this.failed += 1
          job.reject(error instanceof Error ? error : new Error(String(error)))
          if (this.slots.length > 0) return
          continue
        }
      }
      this.waiting.shift()
      this.assignJob(slot, job)
    }
  }

  private spawnSlot(): WorkerSlot {
    const slot: WorkerSlot = {
      proc: null as unknown as IpcSubprocess,
      busy: null,
    }
    const command = this.compiledWorkerMode ? [process.execPath] : [process.execPath, this.workerPath]
    const proc = Bun.spawn(command, {
      ...(this.compiledWorkerMode ? { env: { ...process.env, RUDDER_CPU_WORKER: "1" } } : {}),
      ipc: (raw: unknown) => {
        const message = raw as CpuWorkerResponse | null
        const busy = slot.busy
        if (!busy || !message || message.id !== busy.job.id) return
        if (busy.timer !== null) clearTimeout(busy.timer)
        busy.cleanupAbort?.()
        slot.busy = null
        if (message.ok) {
          this.completed += 1
          busy.job.resolve(message.result)
        } else {
          this.failed += 1
          const err = Object.assign(new Error(message.error), message.code ? { code: message.code } : {})
          busy.job.reject(err)
        }
        this.pump()
        if (!this.closed && slot.busy === null) this.armIdleTimer(slot)
      },
      serialization: "advanced",
      stdin: "ignore",
      stdout: "ignore",
      windowsHide: true,
      stderr: "inherit",
    })
    proc.unref()
    slot.proc = proc
    void proc.exited.then((code) => {
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer)
        slot.idleTimer = null
      }
      if (this.closed) return
      const idx = this.slots.indexOf(slot)
      if (idx < 0) return
      if (slot.busy) {
        this.killSlot(slot, new Error(`CpuWorkerPool worker exited unexpectedly (code ${code})`), "failed")
      } else {
        this.slots.splice(idx, 1)
      }
    })
    this.slots.push(slot)
    return slot
  }

  private armIdleTimer(slot: WorkerSlot) {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    if (this.closed || slot.busy !== null || this.waiting.length > 0 || this.idleTimeoutMs <= 0) return
    const timer = setTimeout(() => {
      slot.idleTimer = null
      if (this.closed || slot.busy !== null || this.waiting.length > 0) return
      const idx = this.slots.indexOf(slot)
      if (idx < 0) return
      this.slots.splice(idx, 1)
      try {
        slot.proc.kill("SIGKILL")
      } catch {
        // Process already exited.
      }
    }, this.idleTimeoutMs)
    timer.unref?.()
    slot.idleTimer = timer
  }

  private assignJob(slot: WorkerSlot, job: PendingWorkerJob) {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    job.cleanupAbort?.()
    job.cleanupAbort = undefined
    const waitMs = Math.max(0, Date.now() - job.enqueuedAt)
    if (waitMs > this.maxWaitMs) this.maxWaitMs = waitMs

    const onAbort = () => {
      if (slot.busy?.job !== job) return
      this.killSlot(slot, abortReason(job.signal!, "CpuWorkerPool task aborted"), "aborted")
    }
    job.signal?.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      if (slot.busy?.job !== job) return
      const err = Object.assign(new Error(`CpuWorkerPool task timed out after ${job.timeoutMs}ms`), { code: "timeout" })
      this.killSlot(slot, err, "timedOut")
    }, job.timeoutMs)
    timer.unref?.()

    slot.busy = {
      job,
      timer,
      cleanupAbort: job.signal ? () => job.signal?.removeEventListener("abort", onAbort) : undefined,
    }
    try {
      slot.proc.send({ ...job.payload, id: job.id })
    } catch (error) {
      this.killSlot(slot, error instanceof Error ? error : new Error(String(error)), "failed")
    }
  }

  private killSlot(slot: WorkerSlot, reason: Error, kind: "timedOut" | "failed" | "aborted") {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    const idx = this.slots.indexOf(slot)
    if (idx >= 0) this.slots.splice(idx, 1)
    const busy = slot.busy
    slot.busy = null
    if (busy) {
      if (busy.timer !== null) clearTimeout(busy.timer)
      busy.cleanupAbort?.()
      if (kind === "timedOut") this.timedOut += 1
      else if (kind === "failed") this.failed += 1
      busy.job.reject(reason)
    }
    try {
      slot.proc.kill("SIGKILL")
    } catch {
      // Process already exited.
    }
    if (!this.closed) {
      this.restarts += 1
      this.pump()
    }
  }
}

export function isWorkerPoolEnabled(): boolean {
  const raw = (process.env.RUDDER_WORKER_POOL ?? "").trim().toLowerCase()
  return raw !== "off" && raw !== "false" && raw !== "0"
}

let sipsQueueInstance: BoundedQueue | null = null
let gitQueueInstance: BoundedQueue | null = null
let cpuPoolInstance: CpuWorkerPool | null = null

export function sharedSipsQueue(): BoundedQueue {
  if (!sipsQueueInstance) {
    sipsQueueInstance = new BoundedQueue({ name: "sips", maxConcurrency: 2, maxQueue: 16, taskTimeoutMs: 10_000 })
  }
  return sipsQueueInstance
}

export function sharedGitQueue(): BoundedQueue {
  if (!gitQueueInstance) {
    gitQueueInstance = new BoundedQueue({ name: "git", maxConcurrency: 3, maxQueue: 32, taskTimeoutMs: 30_000 })
  }
  return gitQueueInstance
}

export function sharedCpuPool(): CpuWorkerPool {
  if (!cpuPoolInstance) {
    cpuPoolInstance = new CpuWorkerPool({ size: 4, maxQueue: 32, taskTimeoutMs: 30_000 })
  }
  return cpuPoolInstance
}

export function workerPoolSnapshot() {
  return {
    enabled: isWorkerPoolEnabled(),
    sips: sipsQueueInstance?.metrics() ?? null,
    git: gitQueueInstance?.metrics() ?? null,
    cpu: cpuPoolInstance?.metrics() ?? null,
  }
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  if (items.length === 0) return results
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let cursor = 0
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor++
      if (idx >= items.length) return
      results[idx] = await fn(items[idx]!, idx)
    }
  })
  await Promise.all(workers)
  return results
}

export function closePools() {
  sipsQueueInstance?.close()
  sipsQueueInstance = null
  gitQueueInstance?.close()
  gitQueueInstance = null
  cpuPoolInstance?.close()
  cpuPoolInstance = null
}
