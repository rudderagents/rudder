/** Mulberry32 deterministic PRNG producing floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type ScheduledTask = {
  id: number
  atMs: number
  run: () => void
}

/**
 * Deterministic virtual clock and min-ordered timer scheduler for simulation tests.
 * Uses zero real OS timers so randomized simulations execute instantaneously and reproducibly.
 */
export class SimClock {
  private currentMs: number
  private readonly rng: () => number
  private nextId = 1
  private tasks: ScheduledTask[] = []

  constructor(options: { seed?: number; startMs?: number } = {}) {
    this.currentMs = options.startMs ?? 1_700_000_000_000
    this.rng = mulberry32(options.seed ?? 1)
  }

  now(): number {
    return this.currentMs
  }

  random(): number {
    return this.rng()
  }

  randInt(min: number, maxInclusive: number): number {
    if (maxInclusive <= min) return min
    return min + Math.floor(this.rng() * (maxInclusive - min + 1))
  }

  schedule(delayMs: number, run: () => void): number {
    const id = this.nextId++
    const clampedDelay = Number.isFinite(delayMs) ? Math.max(0, Math.floor(delayMs)) : 0
    this.tasks.push({ id, atMs: this.currentMs + clampedDelay, run })
    return id
  }

  cancel(id: number): void {
    const idx = this.tasks.findIndex((task) => task.id === id)
    if (idx >= 0) this.tasks.splice(idx, 1)
  }

  pendingCount(): number {
    return this.tasks.length
  }

  nextDueAt(): number | null {
    if (this.tasks.length === 0) return null
    let earliest = this.tasks[0]!.atMs
    for (let i = 1; i < this.tasks.length; i++) {
      if (this.tasks[i]!.atMs < earliest) earliest = this.tasks[i]!.atMs
    }
    return earliest
  }

  /** Advances virtual time by `deltaMs`, firing due callbacks in chronological FIFO order. */
  advanceBy(deltaMs: number): number {
    const step = Number.isFinite(deltaMs) ? Math.max(0, Math.floor(deltaMs)) : 0
    return this.advanceTo(this.currentMs + step)
  }

  /** Advances virtual time to `targetMs`, executing any tasks scheduled at or before `targetMs`. */
  advanceTo(targetMs: number): number {
    if (targetMs < this.currentMs) return 0
    let executed = 0
    while (true) {
      let nextIdx = -1
      for (let i = 0; i < this.tasks.length; i++) {
        const task = this.tasks[i]!
        if (task.atMs > targetMs) continue
        if (
          nextIdx === -1 ||
          task.atMs < this.tasks[nextIdx]!.atMs ||
          (task.atMs === this.tasks[nextIdx]!.atMs && task.id < this.tasks[nextIdx]!.id)
        ) {
          nextIdx = i
        }
      }
      if (nextIdx === -1) break
      const next = this.tasks.splice(nextIdx, 1)[0]!
      if (next.atMs > this.currentMs) this.currentMs = next.atMs
      executed += 1
      next.run()
    }
    if (targetMs > this.currentMs) this.currentMs = targetMs
    return executed
  }

  clear(): void {
    this.tasks.length = 0
  }
}
