export const WATCH_WAIT_MAX_S = 25

type Waiter = { key: string | null; since: number; resolve: (version: number) => void; timer: ReturnType<typeof setTimeout>; detach: () => void }

/** Wakes long-polling watches when the persisted session.list version moves. */
export class ChangeFeed {
  private readonly waiters = new Set<Waiter>()
  private readonly recheckMs: number
  private scheduled = false
  private closed = false
  private recheck: ReturnType<typeof setInterval> | null = null

  constructor(private readonly version: () => number, options: { recheckMs?: number } = {}) {
    this.recheckMs = options.recheckMs ?? 2000
  }

  get waiting(): number {
    return this.waiters.size
  }

  /** Called on every broadcast; coalesced to one version read per microtask. */
  poke(): void {
    if (this.closed || this.scheduled || this.waiters.size === 0) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (!this.closed) this.flush()
    })
  }

  /** Wakes every parked poll of a revoked device key at once. */
  cancelDevice(key: string): void {
    if (this.closed) return
    let current: number | undefined
    for (const waiter of this.waiters) {
      if (waiter.key !== key) continue
      current ??= this.version()
      waiter.resolve(current)
    }
  }

  /** Stops the safety-net timer and resolves all parked waiters without reading `version()`. */
  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.recheck) {
      clearInterval(this.recheck)
      this.recheck = null
    }
    for (const waiter of [...this.waiters]) {
      waiter.resolve(waiter.since)
    }
  }

  /** True while the safety-net timer runs (it stops with the last waiter). */
  get rechecking(): boolean {
    return this.recheck !== null
  }

  wait(since: number, waitMs: number, signal?: AbortSignal, key: string | null = null): Promise<number> {
    if (this.closed) return Promise.resolve(since)
    const current = this.version()
    if (current !== since || waitMs <= 0 || signal?.aborted) return Promise.resolve(current)
    return new Promise((resolve) => {
      const finish = (version: number) => {
        if (!this.waiters.delete(waiter)) return
        clearTimeout(waiter.timer)
        waiter.detach()
        if (this.waiters.size === 0 && this.recheck) {
          clearInterval(this.recheck)
          this.recheck = null
        }
        resolve(version)
      }
      const onAbort = () => finish(this.closed ? since : this.version())
      signal?.addEventListener("abort", onAbort, { once: true })
      const timer = setTimeout(onAbort, waitMs)
      timer.unref?.()
      const waiter: Waiter = {
        key,
        since,
        resolve: finish,
        timer,
        detach: () => signal?.removeEventListener("abort", onAbort),
      }
      this.waiters.add(waiter)
      // Safety net for a change that never went through broadcast.
      if (!this.recheck) {
        this.recheck = setInterval(() => this.flush(), this.recheckMs)
        this.recheck.unref?.()
      }
    })
  }

  private flush() {
    if (this.closed || this.waiters.size === 0) return
    const current = this.version()
    for (const waiter of this.waiters) if (waiter.since !== current) waiter.resolve(current)
  }
}
