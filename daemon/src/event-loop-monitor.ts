export type EventLoopLagSnapshot = {
  active: boolean
  samples: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
}

/**
 * Samples event-loop scheduling drift into a fixed-size ring buffer using an unref'd timer.
 */
export class EventLoopMonitor {
  private readonly intervalMs: number
  private readonly ring: Float64Array
  private count = 0
  private cursor = 0
  private maxMs = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(options: { intervalMs?: number; windowSize?: number; autoStart?: boolean } = {}) {
    this.intervalMs = Math.max(5, options.intervalMs ?? 200)
    const size = Math.max(8, options.windowSize ?? 120)
    this.ring = new Float64Array(size)
    if (options.autoStart !== false) this.scheduleNext()
  }

  record(lagMs: number) {
    const clean = Math.max(0, Number.isFinite(lagMs) ? lagMs : 0)
    this.ring[this.cursor] = clean
    this.cursor = (this.cursor + 1) % this.ring.length
    if (this.count < this.ring.length) this.count += 1
    if (clean > this.maxMs) this.maxMs = clean
  }

  snapshot(): EventLoopLagSnapshot {
    if (this.count === 0) {
      return { active: !this.closed && this.timer !== null, samples: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
    }
    const sorted = Array.from(this.ring.subarray(0, this.count)).sort((a, b) => a - b)
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0
    return {
      active: !this.closed && this.timer !== null,
      samples: this.count,
      p50Ms: Math.round(at(0.5) * 100) / 100,
      p95Ms: Math.round(at(0.95) * 100) / 100,
      p99Ms: Math.round(at(0.99) * 100) / 100,
      maxMs: Math.round(this.maxMs * 100) / 100,
    }
  }

  pause() {
    if (this.closed || this.timer === null) return
    clearTimeout(this.timer)
    this.timer = null
  }

  resume() {
    if (this.closed || this.timer !== null) return
    this.scheduleNext()
  }

  close() {
    if (this.closed) return
    this.closed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private scheduleNext() {
    if (this.closed) return
    const expectedAt = performance.now() + this.intervalMs
    const handle = setTimeout(() => {
      this.timer = null
      if (this.closed) return
      this.record(performance.now() - expectedAt)
      this.scheduleNext()
    }, this.intervalMs)
    handle.unref?.()
    this.timer = handle
  }
}
