import { open, unlink, type FileHandle } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as yieldTurn } from "node:timers/promises"
import { chooseDirectorySyncMode, type DirectoryCommitCursor, type DirectorySyncPage, type DirectorySyncRecord } from "./directory-sync-contract"
import { resultFrame } from "./protocol"
import { LEGACY_RESULT_BYTES, wireBytes, type ResultBudget } from "./rpc-response"
import type { Store, DirectorySessionRow, sessionPublic } from "./store"

type Projection = {
  eventWatermark: number
  present(row: DirectorySessionRow): ReturnType<typeof sessionPublic>
  canDelta?: (since: number) => boolean
  extraDeltaIds?: (since: number) => Iterable<string>
}
type PageLocation = { offset: number; length: number }
type Sealed = {
  owner: string
  file: FileHandle
  pages: PageLocation[]
  cursors: string[]
  bytes: number
  highestPage: number
  absoluteExpiry: number
  expires: number
  discarded?: boolean
  timer?: ReturnType<typeof setTimeout>
}
const defaults = {
  targetBytes: 512 * 1024, snapshotBytes: 256 * 1024 * 1024, hostBytes: 512 * 1024 * 1024,
  captureMs: 30_000, ttlMs: 300_000, maxAgeMs: 900_000, scratchDir: tmpdir(), now: Date.now,
  openScratch: (path: string) => open(path, "wx+", 0o600),
}
const entryLimit = LEGACY_RESULT_BYTES - 16 * 1024
const limit = (cause?: unknown) => Object.assign(new Error("Directory capture exceeded its resource budget", { cause }), { code: "directory_snapshot_limit" })
const expired = () => Object.assign(new Error("Directory continuation is no longer available"), { code: "directory_snapshot_expired" })
const tooLarge = () => Object.assign(new Error("Directory entry exceeds the route's result budget"), { code: "directory_entry_too_large" })

export class DirectorySync {
  private readonly options: typeof defaults
  private readonly cursors = new Map<string, { sealed: Sealed; index: number }>()
  private readonly published = new Set<Sealed>()
  private readonly building = new Set<Promise<unknown>>()
  private readonly cancel = new Set<() => void>()
  private bytes = 0
  private closed = false

  constructor(private readonly store: Store, private readonly freeze: () => Projection, options: Partial<typeof defaults> = {}) {
    this.options = { ...defaults, ...options }
  }

  private async discard(sealed: Sealed) {
    if (sealed.discarded) return
    sealed.discarded = true
    clearTimeout(sealed.timer)
    this.published.delete(sealed)
    for (const cursor of sealed.cursors) this.cursors.delete(cursor)
    try { await sealed.file.close() } finally { this.bytes = Math.max(0, this.bytes - sealed.bytes) }
  }

  async close() {
    this.closed = true
    for (const cancel of this.cancel) cancel()
    await Promise.all([...this.published].map(sealed => this.discard(sealed)))
    await Promise.allSettled(this.building)
  }

  private startCaptureRaw(owner: string, base: DirectoryCommitCursor | undefined, budget: ResultBudget): Promise<string> {
    if (this.closed || this.building.size >= 2) return Promise.reject(limit())
    const capture = this.captureRaw(owner, base, budget)
    this.building.add(capture)
    return capture.then(
      (raw) => {
        this.building.delete(capture)
        return raw
      },
      (error) => {
        this.building.delete(capture)
        throw error
      },
    )
  }

  open(owner: string, base: DirectoryCommitCursor | undefined, budget: ResultBudget): Promise<DirectorySyncPage> {
    return this.startCaptureRaw(owner, base, budget).then((raw) => JSON.parse(raw) as DirectorySyncPage)
  }

  /** Captures the directory snapshot and returns page 0 as raw UTF-8 JSON without round-tripping through `JSON.parse`. */
  openRaw(owner: string, base: DirectoryCommitCursor | undefined, budget: ResultBudget): Promise<string> {
    return this.startCaptureRaw(owner, base, budget)
  }

  private async captureRaw(owner: string, base: DirectoryCommitCursor | undefined, budget: ResultBudget): Promise<string> {
    const start = this.options.now()
    let cancelled = false
    const check = () => { if (cancelled || this.closed || this.options.now() - start >= this.options.captureMs) throw limit() }
    let reader: ReturnType<Store["directoryReadView"]> | undefined
    let iterator: Generator<DirectorySyncRecord> | undefined
    const releaseReader = () => {
      iterator?.return(undefined)
      reader?.close()
      reader = undefined
    }
    const cancel = () => { cancelled = true; releaseReader() }
    this.cancel.add(cancel)
    const deadline = setTimeout(cancel, this.options.captureMs)
    deadline.unref()
    let sealed: Sealed | undefined
    try {
      reader = this.store.directoryReadView()
      const projection = this.freeze()
      let mode = chooseDirectorySyncMode(base, reader, reader.horizon)
      if (mode === "delta" && projection.canDelta && !projection.canDelta(base!.version)) mode = "full"
      if (mode === "delta" && projection.extraDeltaIds && reader.rowById) {
        const sinceVersion = base!.version
        for (const id of projection.extraDeltaIds(sinceVersion)) {
          const row = reader.rowById.get(id)
          // Rust delta rebase strictly requires version > base_ver; fall back to full snapshot for volatile-only rows.
          if (row && (typeof row.version !== "number" || row.version <= sinceVersion)) {
            mode = "full"
            break
          }
        }
      }
      const since = mode === "delta" ? base!.version : -1
      const snapshotId = crypto.randomUUID()
      const header = {
        snapshotId, mode, epoch: reader.epoch, baseVersion: mode === "delta" ? since : null,
        targetVersion: reader.version, eventWatermark: projection.eventWatermark,
      }
      const path = join(this.options.scratchDir, `rudder-directory-${snapshotId}`)
      check()
      const file = await this.options.openScratch(path)
      const output: Sealed = { owner, file, pages: [], cursors: [], bytes: 0, highestPage: 0, absoluteExpiry: 0, expires: 0 }
      sealed = output
      // The open descriptor owns the bytes. Process exit also releases unfinished and published directories.
      await unlink(path)
      check()
      const reserve = (size: number) => {
        if (output.bytes + size > this.options.snapshotBytes || this.bytes + size > this.options.hostBytes) throw limit()
        this.bytes += size
        output.bytes += size
      }
      let offset = 0
      let parts: string[] = []
      let recordBytes = 0
      let nextCursor = crypto.randomUUID()
      const nullEnvelopeOverhead = wireBytes(resultFrame(budget.id, null)) - 4
      const blank = () => ({ ...header, index: output.pages.length, records: [], nextCursor })
      let overhead = wireBytes(resultFrame(budget.id, blank()))
      const pageLimit = Math.min(this.options.targetBytes, budget.bytes)
      const flush = async (more: boolean) => {
        check()
        const meta = JSON.stringify({ ...header, index: output.pages.length, nextCursor: more ? nextCursor : null })
        const raw = Buffer.from(`${meta.slice(0, -1)},"records":[${parts.join(",")}]}`)
        if (raw.length + nullEnvelopeOverhead > Math.min(LEGACY_RESULT_BYTES, budget.bytes)) throw tooLarge()
        reserve(raw.length - recordBytes)
        await file.writeFile(raw)
        output.pages.push({ offset, length: raw.length })
        offset += raw.length
        if (more) output.cursors.push(nextCursor)
        nextCursor = crypto.randomUUID()
        parts = []
        recordBytes = 0
        overhead = wireBytes(resultFrame(budget.id, blank()))
      }
      function* records(view: NonNullable<typeof reader>): Generator<DirectorySyncRecord> {
        const seen = mode === "delta" && projection.extraDeltaIds ? new Set<string>() : undefined
        for (const row of view.rows.iterate(since)) {
          seen?.add(row.id)
          yield { kind: "upsert", session: projection.present(row) }
        }
        if (mode === "delta" && projection.extraDeltaIds && view.rowById) {
          for (const id of projection.extraDeltaIds(since)) {
            if (seen!.has(id)) continue
            seen!.add(id)
            const row = view.rowById.get(id)
            if (row && typeof row.version === "number" && row.version > since) yield { kind: "upsert", session: projection.present(row) }
          }
        }
        if (mode === "delta") for (const { id } of view.deleted.iterate(since)) yield { kind: "delete", id }
      }
      let batchStart = performance.now()
      let count = 0
      iterator = records(reader)
      for (const record of iterator) {
        check()
        const raw = JSON.stringify(record)
        const size = Buffer.byteLength(raw)
        if (size > entryLimit) throw tooLarge()
        if (parts.length && overhead + recordBytes + 1 + size > pageLimit) await flush(true)
        const added = size + (parts.length ? 1 : 0)
        reserve(added)
        recordBytes += added
        parts.push(raw)
        if (++count >= 128 || performance.now() - batchStart >= 5) {
          await yieldTurn()
          count = 0
          batchStart = performance.now()
        }
      }
      await flush(false)
      check()
      releaseReader()
      console.debug(`rudderd: captured directory pages=${output.pages.length} bytes=${output.bytes}`)
      const first = await this.readRaw(output, 0, budget)
      check()
      if (output.cursors.length) {
        const publishedAt = this.options.now()
        output.absoluteExpiry = publishedAt + this.options.maxAgeMs
        this.renew(output, publishedAt)
        this.published.add(output)
        for (const [i, cursor] of output.cursors.entries()) this.cursors.set(cursor, { sealed: output, index: i + 1 })
        sealed = undefined
      }
      return first
    } catch (error) {
      if (error instanceof Error && "code" in error && (error.code === "ENOSPC" || error.code === "EDQUOT")) throw limit(error)
      throw error
    } finally {
      clearTimeout(deadline)
      this.cancel.delete(cancel)
      releaseReader()
      if (sealed) await this.discard(sealed)
    }
  }

  private renew(sealed: Sealed, now: number) {
    clearTimeout(sealed.timer)
    sealed.expires = Math.min(now + this.options.ttlMs, sealed.absoluteExpiry)
    sealed.timer = setTimeout(() => { void this.discard(sealed) }, Math.max(0, sealed.expires - now))
    sealed.timer.unref()
  }

  private async readRaw(sealed: Sealed, index: number, budget: ResultBudget): Promise<string> {
    const page = sealed.pages[index]!
    if (page.length + wireBytes(resultFrame(budget.id, null)) - 4 > budget.bytes) throw tooLarge()
    const data = Buffer.allocUnsafe(page.length)
    let read = 0
    while (read < page.length) {
      const { bytesRead } = await sealed.file.read(data, read, page.length - read, page.offset + read)
      if (!bytesRead) throw new Error("Incomplete sealed directory file")
      read += bytesRead
    }
    return data.toString("utf8")
  }

  async next(owner: string, cursor: string, budget: ResultBudget) {
    const { pageJson, admit } = await this.nextRaw(owner, cursor, budget)
    return { page: JSON.parse(pageJson) as DirectorySyncPage, admit }
  }

  /** Reads a continuation page as raw UTF-8 JSON so RPC framing can splice it without `JSON.parse`. */
  async nextRaw(owner: string, cursor: string, budget: ResultBudget) {
    const entry = this.cursors.get(cursor)
    if (!entry || entry.sealed.owner !== owner) throw expired()
    if (this.options.now() >= entry.sealed.expires) {
      await this.discard(entry.sealed)
      throw expired()
    }
    const pageJson = await this.readRaw(entry.sealed, entry.index, budget).catch(error => {
      if (!this.cursors.has(cursor)) throw expired()
      throw error
    })
    // The send runs synchronously under the final authority and expiry checks. A dropped frame earns no extra time.
    const admit = (enqueue: () => boolean) => {
      const now = this.options.now()
      if (this.cursors.get(cursor) !== entry || now >= entry.sealed.expires) throw expired()
      if (enqueue() && entry.index > entry.sealed.highestPage) {
        entry.sealed.highestPage = entry.index
        this.renew(entry.sealed, now)
      }
    }
    return { pageJson, admit }
  }
}
