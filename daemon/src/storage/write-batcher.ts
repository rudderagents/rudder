import type { MessageRow, Store } from "../store"

export type QuietMessageWrite = Omit<MessageRow, "seq" | "payload"> & {
  seq?: number
  payload?: string | null
}

export type WriteBatcherCallbacks = {
  onSaved?: (row: MessageRow) => void
  onConflict?: (error: unknown) => void
  onError?: (error: unknown) => void
}

export type WriteBatcherOptions = {
  windowMs?: number
  maxBatchWrites?: number
}

export type WriteBatcherMetrics = {
  enabled: boolean
  windowMs: number
  pending: number
  enqueued: number
  coalesced: number
  flushed: number
  transactions: number
}

type PendingEntry = {
  sessionId: string
  row: QuietMessageWrite
  callbacks?: WriteBatcherCallbacks
}

export function isWriteBatcherEnabled(): boolean {
  const raw = (process.env.RUDDER_WRITE_BATCHER ?? "").trim().toLowerCase()
  return raw !== "off" && raw !== "false" && raw !== "0"
}

/**
 * Coalesces quiet streaming message updates across concurrent sessions into single SQLite transactions.
 * Repeated updates to the same message ID overwrite prior buffered contents in memory within the batch window.
 */
export class WriteBatcher {
  private readonly windowMs: number
  private readonly maxBatchWrites: number
  private readonly pending = new Map<string, Map<string, PendingEntry>>()
  private pendingTotal = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private enqueued = 0
  private coalesced = 0
  private flushed = 0
  private transactions = 0
  private closed = false

  constructor(
    private readonly store: Store,
    options: WriteBatcherOptions = {},
  ) {
    this.windowMs = Math.max(1, options.windowMs ?? 75)
    this.maxBatchWrites = Math.max(1, options.maxBatchWrites ?? 200)
  }

  isEnabled(): boolean {
    return isWriteBatcherEnabled()
  }

  pendingCount(): number {
    return this.pendingTotal
  }

  metrics(): WriteBatcherMetrics {
    return {
      enabled: this.isEnabled(),
      windowMs: this.windowMs,
      pending: this.pendingTotal,
      enqueued: this.enqueued,
      coalesced: this.coalesced,
      flushed: this.flushed,
      transactions: this.transactions,
    }
  }

  queueQuietMessage(sessionId: string, row: QuietMessageWrite, callbacks?: WriteBatcherCallbacks): void {
    this.enqueued += 1
    if (this.closed || !this.isEnabled()) {
      this.commitEntries([{ sessionId, row, callbacks }])
      return
    }
    let sessionQueue = this.pending.get(sessionId)
    if (!sessionQueue) {
      sessionQueue = new Map<string, PendingEntry>()
      this.pending.set(sessionId, sessionQueue)
    }
    if (sessionQueue.has(row.id)) {
      this.coalesced += 1
    } else {
      this.pendingTotal += 1
    }
    sessionQueue.set(row.id, { sessionId, row, callbacks })
    if (this.pendingTotal >= this.maxBatchWrites) {
      this.flush()
      return
    }
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null
        if (!this.closed) this.flush()
      }, this.windowMs)
      this.timer.unref?.()
    }
  }

  flush(sessionId?: string): number {
    if (sessionId !== undefined) {
      const sessionQueue = this.pending.get(sessionId)
      if (!sessionQueue || sessionQueue.size === 0) return 0
      this.pending.delete(sessionId)
      this.pendingTotal = Math.max(0, this.pendingTotal - sessionQueue.size)
      if (this.pendingTotal === 0 && this.timer !== null) {
        clearTimeout(this.timer)
        this.timer = null
      }
      return this.commitEntries([...sessionQueue.values()])
    }
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.pending.size === 0) return 0
    const batch: PendingEntry[] = []
    for (const sessionQueue of this.pending.values()) {
      for (const entry of sessionQueue.values()) batch.push(entry)
    }
    this.pending.clear()
    this.pendingTotal = 0
    return this.commitEntries(batch)
  }

  discardSession(sessionId: string): void {
    const sessionQueue = this.pending.get(sessionId)
    if (!sessionQueue) return
    this.pending.delete(sessionId)
    this.pendingTotal = Math.max(0, this.pendingTotal - sessionQueue.size)
    if (this.pendingTotal === 0 && this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  close(options: { discard?: boolean } = {}): void {
    if (this.closed) return
    this.closed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (options.discard) {
      this.pending.clear()
      this.pendingTotal = 0
      return
    }
    try {
      this.flush()
    } catch {
      // Underlying Store may already have closed during test teardown.
    }
  }

  private commitEntries(entries: PendingEntry[]): number {
    if (entries.length === 0) return 0
    const saved = new Array<MessageRow | undefined>(entries.length)
    const conflicts = new Array<unknown>(entries.length)
    try {
      this.store.transaction(() => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]!
          try {
            saved[i] = this.store.insertMessage(entry.row, { quiet: true })
          } catch (error) {
            if ((error as { code?: string }).code !== "conflict") throw error
            conflicts[i] = error
          }
        }
      })
    } catch (error) {
      for (const entry of entries) entry.callbacks?.onError?.(error)
      return 0
    }
    this.transactions += 1
    let written = 0
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      if (conflicts[i] !== undefined) {
        entry.callbacks?.onConflict?.(conflicts[i])
        continue
      }
      const row = saved[i]
      if (row) {
        written += 1
        entry.callbacks?.onSaved?.(row)
      }
    }
    this.flushed += written
    return written
  }
}
