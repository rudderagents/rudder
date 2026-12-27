import { open, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export type AntigravityProcessRetryEvent = {
  attempt: number
  backoffMs: number
  reason: string
  generation: number
  offset: number
}

const MAX_PID_LOG_CACHE = 64
const MAX_CHUNK_BYTES = 65_536
const MAX_CARRY_BYTES = 4_096
const MAX_MISS_LOOKUPS = 2
const MISS_RETRY_MS = 5_000
const MAX_REASON_CHARS = 200

const PID_LOG_FILE_RE = /^acp-server-\d{8}_\d{6}-(\d+)\.log$/
const RETRY_LINE_RE =
  /\bretry\.go:\d+\]\s*CallWithRetry:\s*attempt\s+(\d+)\s+failed\s+\((.+)\),\s*retrying\s+in\s+([0-9.]+)(ms|s|m|h)\b/

function unitMs(unit: string): number {
  switch (unit) {
    case "ms":
      return 1
    case "s":
      return 1_000
    case "m":
      return 60_000
    case "h":
      return 3_600_000
    default:
      return 1_000
  }
}

export function parseCallWithRetryLine(line: string): Omit<AntigravityProcessRetryEvent, "offset" | "generation"> | undefined {
  const match = RETRY_LINE_RE.exec(line)
  if (!match) return undefined
  const attempt = Number.parseInt(match[1]!, 10)
  const rawReason = match[2]!.trim()
  const amount = Number.parseFloat(match[3]!)
  const unit = match[4]!
  if (!Number.isFinite(attempt) || attempt <= 0 || !Number.isFinite(amount) || amount < 0) return undefined
  const backoffMs = Math.round(amount * unitMs(unit))
  const reason = rawReason.length > MAX_REASON_CHARS ? rawReason.slice(0, MAX_REASON_CHARS) : rawReason
  return { attempt, backoffMs, reason }
}

type PidLogEntry = {
  path?: string
  generation: number
  offset: number
  carry: string
  misses: number
  nextLookupAt: number
  seekAfterResolve: boolean
}

/**
 * Bounded incremental reader for Antigravity's per-PID `acp-server-YYYYMMDD_HHMMSS-<pid>.log`.
 * All I/O is asynchronous; missing files hit a bounded negative cache (at most 2 directory scans per PID).
 */
export class AntigravityProcessLogReader {
  private readonly logDir: () => string
  private readonly now: () => number
  private readonly maxEntries: number
  private readonly maxChunkBytes: number
  private readonly entries = new Map<number, PidLogEntry>()
  private _dirScanCount = 0

  constructor(options: { logDir?: () => string; now?: () => number; maxEntries?: number; maxChunkBytes?: number } = {}) {
    this.logDir = options.logDir ?? (() => join(process.env.HOME || homedir(), ".gemini/antigravity-cli/log"))
    this.now = options.now ?? (() => Date.now())
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_PID_LOG_CACHE)
    this.maxChunkBytes = Math.max(1024, options.maxChunkBytes ?? MAX_CHUNK_BYTES)
  }

  get dirScanCount(): number {
    return this._dirScanCount
  }

  private getOrCreate(pid: number): PidLogEntry {
    const existing = this.entries.get(pid)
    if (existing) {
      this.entries.delete(pid)
      this.entries.set(pid, existing)
      return existing
    }
    const created: PidLogEntry = {
      generation: 0,
      offset: 0,
      carry: "",
      misses: 0,
      nextLookupAt: 0,
      seekAfterResolve: false,
    }
    this.entries.set(pid, created)
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    return created
  }

  private async resolveLogPath(pid: number, entry: PidLogEntry): Promise<string | undefined> {
    if (entry.path) return entry.path
    if (entry.misses >= MAX_MISS_LOOKUPS) return undefined
    const now = this.now()
    if (entry.misses > 0 && now < entry.nextLookupAt) return undefined
    this._dirScanCount += 1
    const dir = this.logDir()
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      entry.misses += 1
      entry.nextLookupAt = now + MISS_RETRY_MS
      return undefined
    }
    const suffix = `-${pid}.log`
    let best: string | undefined
    for (const name of names) {
      if (!name.endsWith(suffix)) continue
      const match = PID_LOG_FILE_RE.exec(name)
      if (!match || Number.parseInt(match[1]!, 10) !== pid) continue
      if (best === undefined || name > best) best = name
    }
    if (!best) {
      entry.misses += 1
      entry.nextLookupAt = now + MISS_RETRY_MS
      return undefined
    }
    entry.path = join(dir, best)
    return entry.path
  }

  async seekToEnd(pid: number): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0) return
    const entry = this.getOrCreate(pid)
    const path = await this.resolveLogPath(pid, entry)
    if (!path) {
      entry.seekAfterResolve = true
      entry.generation += 1
      entry.offset = 0
      entry.carry = ""
      return
    }
    try {
      const info = await stat(path)
      entry.generation += 1
      entry.offset = info.size
      entry.carry = ""
      entry.seekAfterResolve = false
    } catch {
      entry.path = undefined
      entry.seekAfterResolve = true
      entry.generation += 1
      entry.offset = 0
      entry.carry = ""
    }
  }

  async poll(pid: number): Promise<AntigravityProcessRetryEvent | undefined> {
    if (!Number.isInteger(pid) || pid <= 0) return undefined
    const entry = this.getOrCreate(pid)
    const hadPath = Boolean(entry.path)
    const path = await this.resolveLogPath(pid, entry)
    if (!path) return undefined
    let size: number
    try {
      size = (await stat(path)).size
    } catch {
      entry.path = undefined
      entry.generation += 1
      entry.carry = ""
      entry.offset = 0
      return undefined
    }
    if (!hadPath) {
      if (entry.seekAfterResolve) {
        entry.seekAfterResolve = false
        entry.generation += 1
        entry.offset = 0
        entry.carry = ""
      } else {
        entry.generation += 1
        entry.offset = size
        entry.carry = ""
        return undefined
      }
    }
    if (size < entry.offset) {
      entry.generation += 1
      entry.offset = 0
      entry.carry = ""
    }
    if (size === entry.offset) return undefined

    let droppedLeadingLine = false
    let readStart = entry.offset
    if (size - readStart > this.maxChunkBytes) {
      readStart = size - this.maxChunkBytes
      entry.carry = ""
      droppedLeadingLine = true
    }
    const readLen = size - readStart
    const buffer = Buffer.allocUnsafe(readLen)
    const fh = await open(path, "r")
    let bytesRead = 0
    try {
      const res = await fh.read(buffer, 0, readLen, readStart)
      bytesRead = res.bytesRead
    } finally {
      await fh.close()
    }
    if (bytesRead <= 0) return undefined
    entry.offset = readStart + bytesRead

    const chunk = buffer.subarray(0, bytesRead).toString("utf8")
    let text = entry.carry + chunk
    if (droppedLeadingLine) {
      const firstNewline = text.indexOf("\n")
      if (firstNewline < 0) {
        entry.carry = ""
        return undefined
      }
      text = text.slice(firstNewline + 1)
    }
    const lastNewline = text.lastIndexOf("\n")
    if (lastNewline < 0) {
      entry.carry = text.length > MAX_CARRY_BYTES ? text.slice(-MAX_CARRY_BYTES) : text
      return undefined
    }
    const complete = text.slice(0, lastNewline)
    const remainder = text.slice(lastNewline + 1)
    entry.carry = remainder.length > MAX_CARRY_BYTES ? remainder.slice(-MAX_CARRY_BYTES) : remainder

    let newest: AntigravityProcessRetryEvent | undefined
    for (const line of complete.split("\n")) {
      const parsed = parseCallWithRetryLine(line)
      if (parsed) newest = { ...parsed, generation: entry.generation, offset: entry.offset }
    }
    return newest
  }

  forget(pid: number): void {
    this.entries.delete(pid)
  }

  retain(activePids: ReadonlySet<number>): void {
    for (const pid of this.entries.keys()) {
      if (!activePids.has(pid)) this.entries.delete(pid)
    }
  }
}
