import { CHUNK_BYTES, DEFLATE, FLAG_LANE_MASK, FLAG_LANE_SHIFT, LANE_COUNT, MUX_CHUNK_BYTES } from "./frame"

export type Lane = 0 | 1 | 2

export const LANE_P0: Lane = 0
export const LANE_P1: Lane = 1
export const LANE_P2: Lane = 2

const P0_RPC_METHODS: ReadonlySet<string> = new Set([
  "hello",
  "interest.set",
  "session.watch",
  "session.open",
  "session.get",
  "message.send",
  "message.steer",
  "message.stop",
  "turn.stop",
  "turn.continue",
  "permission.respond",
  "question.respond",
  "replyCard.respond",
])

const P0_RPC_PREFIXES = ["device.", "pair.", "auth.", "config."] as const

const P2_RPC_METHODS: ReadonlySet<string> = new Set([
  "message.changes",
  "history.page",
  "message.bodies",
  "message.search",
  "session.export",
  "turn.preview",
  "turn.changes",
  "turn.diff",
])

const P2_RPC_PREFIXES = ["file.", "attachment.", "preview.", "usage.", "perf.", "diagnostics."] as const

export function rpcPriority(method: string): Lane {
  if (P0_RPC_METHODS.has(method) || P0_RPC_PREFIXES.some((p) => method.startsWith(p))) return LANE_P0
  if (P2_RPC_METHODS.has(method) || P2_RPC_PREFIXES.some((p) => method.startsWith(p))) return LANE_P2
  return LANE_P1
}

/**
 * All numbered EventHub frames stay on `LANE_P1` so `eventId` / `prev` / `tip` stay strictly FIFO
 * across event types while unnumbered P0 interactive RPCs still preempt at 16 KiB boundaries.
 */
export function eventPriority(_name: string): Lane {
  return LANE_P1
}

export function encodeChunkFlags(deflated: boolean, lane: Lane): number {
  const shifted = (lane << FLAG_LANE_SHIFT) & FLAG_LANE_MASK
  return (deflated ? DEFLATE : 0) | shifted
}

export type PlaintextChunkSender = {
  sendPlaintextChunk(chunk: Buffer): boolean
  getBufferedAmount(): number
}

type QueueItem = {
  bytes: Buffer
  offset: number
  flags: number
  chunkBytes: number
  lane: Lane
  totalBytes: number
  resolve: (ok: boolean) => void
}

export type PriorityQueueOptions = {
  maxDepth?: number
  maxBytes?: number
  yieldHighWater?: () => number
  drainSleepMs?: number
  maxWaitMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  scheduleTick?: (fn: () => void) => void
  onOverflow?: (reason: string) => void
}

const DEFAULT_SLEEP = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const DEFAULT_TICK = (fn: () => void) => setImmediate(fn)
const FIN = 0x01

/**
 * Three-lane plaintext chunk scheduler for `muxLanes` relay connections.
 *
 * Stores unencrypted bytes + offset and seals exactly ONE chunk at send time so Noise transport
 * nonces always match wire emission order while letting P0 preempt P1/P2 on every 16 KiB boundary.
 */
export class SocketPriorityQueue {
  private readonly lanes: [QueueItem[], QueueItem[], QueueItem[]] = [[], [], []]
  private readonly heads: [number, number, number] = [0, 0, 0]
  private readonly maxDepth: number
  private readonly maxBytes: number
  private readonly yieldHighWater: () => number
  private readonly drainSleepMs: number
  private readonly maxWaitMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly scheduleTick: (fn: () => void) => void
  private readonly onOverflow?: (reason: string) => void

  private queuedBytes = 0
  private depth = 0
  private dropped = false
  private pumping = false
  private drainWaiters: Array<() => void> = []
  private wakeWaiter: (() => void) | null = null

  constructor(
    private readonly sender: PlaintextChunkSender,
    options: PriorityQueueOptions = {},
  ) {
    this.maxDepth = options.maxDepth ?? 128
    this.maxBytes = options.maxBytes ?? 8 * 1024 * 1024
    this.yieldHighWater = options.yieldHighWater ?? (() => 1024 * 1024)
    this.drainSleepMs = options.drainSleepMs ?? 20
    this.maxWaitMs = options.maxWaitMs ?? 30_000
    this.sleep = options.sleep ?? DEFAULT_SLEEP
    this.now = options.now ?? Date.now
    this.scheduleTick = options.scheduleTick ?? DEFAULT_TICK
    this.onOverflow = options.onOverflow
  }

  get hasPending(): boolean {
    return this.depth > 0
  }

  get pendingBytes(): number {
    return this.queuedBytes
  }

  get pendingDepth(): number {
    return this.depth
  }

  get isDropped(): boolean {
    return this.dropped
  }

  enqueue(bytes: Buffer, flags: number, lane: Lane, chunkBytes?: number): Promise<boolean> {
    if (this.dropped) return Promise.resolve(false)
    const step = chunkBytes ?? (lane === LANE_P0 ? CHUNK_BYTES : MUX_CHUNK_BYTES)
    const total = bytes.byteLength
    const buffered = this.sender.getBufferedAmount()
    const cap = lane === LANE_P0 ? this.maxBytes * 2 : this.maxBytes
    if (this.depth >= this.maxDepth) {
      this.overflow(`priority queue depth ${this.depth} >= ${this.maxDepth}`)
      return Promise.resolve(false)
    }
    if (buffered + this.queuedBytes + total > cap && this.depth > 0) {
      this.overflow(`${buffered + this.queuedBytes + total} queued bytes exceed cap ${cap}`)
      return Promise.resolve(false)
    }
    if (buffered > cap) {
      this.overflow(`${buffered} buffered bytes exceed cap ${cap}`)
      return Promise.resolve(false)
    }

    return new Promise<boolean>((resolve) => {
      const item: QueueItem = {
        bytes,
        offset: 0,
        flags: encodeChunkFlags((flags & DEFLATE) !== 0, lane),
        chunkBytes: Math.max(1, Math.min(CHUNK_BYTES, step)),
        lane,
        totalBytes: total,
        resolve,
      }
      this.lanes[lane].push(item)
      this.queuedBytes += total
      this.depth += 1
      if (lane === LANE_P0 && this.wakeWaiter) {
        const wake = this.wakeWaiter
        this.wakeWaiter = null
        wake()
      }
      if (!this.pumping) {
        this.pumping = true
        this.scheduleTick(() => {
          void this.pump()
        })
      }
    })
  }

  /**
   * Sends a lane-0 frame synchronously when no queued chunk is waiting behind the pump, keeping
   * `hello` strictly ahead of replay chunks without violating Noise nonce ordering.
   */
  sendImmediateIfIdle(bytes: Buffer, flags: number): boolean | Promise<boolean> {
    if (this.dropped) return false
    if (this.hasPending || this.pumping) {
      return this.enqueue(bytes, flags, LANE_P0, CHUNK_BYTES)
    }
    const baseFlags = encodeChunkFlags((flags & DEFLATE) !== 0, LANE_P0)
    if (bytes.byteLength === 0) {
      return this.sender.sendPlaintextChunk(Buffer.from([baseFlags | FIN]))
    }
    let offset = 0
    while (offset < bytes.byteLength) {
      const end = Math.min(bytes.byteLength, offset + CHUNK_BYTES)
      const chunk = Buffer.allocUnsafe(1 + (end - offset))
      chunk[0] = baseFlags | (end === bytes.byteLength ? FIN : 0)
      bytes.copy(chunk, 1, offset, end)
      if (!this.sender.sendPlaintextChunk(chunk)) {
        this.drop()
        return false
      }
      offset = end
    }
    return true
  }

  waitForDrain(): Promise<void> {
    if (!this.hasPending && !this.pumping) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve)
    })
  }

  drop(): void {
    if (this.dropped) return
    this.dropped = true
    if (this.wakeWaiter) {
      const wake = this.wakeWaiter
      this.wakeWaiter = null
      wake()
    }
    for (let i = 0; i < LANE_COUNT; i += 1) {
      const lane = this.lanes[i]!
      const head = this.heads[i]!
      for (let j = head; j < lane.length; j += 1) {
        lane[j]!.resolve(false)
      }
      lane.length = 0
      this.heads[i] = 0
    }
    this.queuedBytes = 0
    this.depth = 0
    this.resolveDrainWaiters()
  }

  private overflow(reason: string): void {
    this.drop()
    this.onOverflow?.(reason)
  }

  private resolveDrainWaiters(): void {
    const waiters = this.drainWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  private pickNext(): QueueItem | undefined {
    for (let i = 0; i < LANE_COUNT; i += 1) {
      const lane = this.lanes[i]!
      const head = this.heads[i]!
      if (head < lane.length) return lane[head]
    }
    return undefined
  }

  private dequeueHead(laneIndex: Lane): QueueItem | undefined {
    const lane = this.lanes[laneIndex]!
    const head = this.heads[laneIndex]!
    if (head >= lane.length) return undefined
    const item = lane[head]!
    lane[head] = undefined as unknown as QueueItem
    const nextHead = head + 1
    if (nextHead >= lane.length) {
      lane.length = 0
      this.heads[laneIndex] = 0
    } else if (nextHead >= 64 && nextHead * 2 >= lane.length) {
      lane.splice(0, nextHead)
      this.heads[laneIndex] = 0
    } else {
      this.heads[laneIndex] = nextHead
    }
    return item
  }

  private shiftCompleted(item: QueueItem): void {
    this.dequeueHead(item.lane)
    this.depth = Math.max(0, this.depth - 1)
    this.queuedBytes = Math.max(0, this.queuedBytes - (item.totalBytes - item.offset))
    item.offset = item.totalBytes
    item.resolve(true)
  }

  private waitDrainOrPreempt(): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        if (this.wakeWaiter === done) this.wakeWaiter = null
        resolve()
      }
      this.wakeWaiter = done
      void this.sleep(this.drainSleepMs).then(done)
    })
  }

  private async pump(): Promise<void> {
    try {
      let drainStarted: number | null = null
      while (!this.dropped) {
        const item = this.pickNext()
        if (!item) break

        // Lower-priority lanes yield under backpressure so P0 can always preempt.
        if (item.lane !== LANE_P0) {
          const highWater = this.yieldHighWater()
          const buffered = this.sender.getBufferedAmount()
          if (buffered >= highWater) {
            drainStarted ??= this.now()
            if (this.now() - drainStarted >= this.maxWaitMs) {
              this.overflow(`priority queue waited ${this.maxWaitMs} ms for send buffer to drain`)
              return
            }
            await this.waitDrainOrPreempt()
            continue
          }
          drainStarted = null
        } else {
          drainStarted = null
        }

        const remaining = item.totalBytes - item.offset
        if (item.totalBytes === 0) {
          const ok = this.sender.sendPlaintextChunk(Buffer.from([item.flags | FIN]))
          if (!ok) {
            this.drop()
            return
          }
          this.shiftCompleted(item)
          continue
        }

        const end = Math.min(item.totalBytes, item.offset + item.chunkBytes)
        const sliceLen = end - item.offset
        const chunk = Buffer.allocUnsafe(1 + sliceLen)
        chunk[0] = item.flags | (end === item.totalBytes ? FIN : 0)
        item.bytes.copy(chunk, 1, item.offset, end)
        const ok = this.sender.sendPlaintextChunk(chunk)
        if (!ok) {
          this.drop()
          return
        }
        item.offset = end
        this.queuedBytes = Math.max(0, this.queuedBytes - Math.min(remaining, sliceLen))
        if (item.offset >= item.totalBytes) {
          this.dequeueHead(item.lane)
          this.depth = Math.max(0, this.depth - 1)
          item.resolve(true)
        }

        // Yield between P1/P2 chunks so P0 frames arriving on the event loop preempt cleanly.
        if (item.lane !== LANE_P0 && this.hasPending && !this.dropped) {
          await new Promise<void>((resolve) => this.scheduleTick(resolve))
        }
      }
    } finally {
      this.pumping = false
      if (!this.hasPending) this.resolveDrainWaiters()
    }
  }
}
