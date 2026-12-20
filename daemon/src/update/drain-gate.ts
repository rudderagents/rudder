import type { IdleSnapshot } from "./idle"

export type DrainLeaseFn = (
  action: "prepare" | "status" | "release",
  id: string,
) => { runningTurns: number; pendingApprovals: number } | null

export type DrainResult = "drained" | "leaseHeld" | "gaveUp"

/**
 * Holds the service drain lease (no new turns start) until running turns, approvals and background tasks are gone.
 * The lease expires on its own after 60 s without a renewal, so a crashed coordinator never leaves a dangling lease.
 * Scheduled sends are held back by the lease itself, so they are not waited for. Turns are never aborted.
 */
export class DrainGate {
  private readonly renewMs: number
  private readonly giveUpMs: number
  private readonly now: () => number
  private readonly setTimer: typeof setTimeout
  private readonly clearTimer: typeof clearTimeout
  private id: string | null = null
  private keepAlive: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly lease: DrainLeaseFn,
    private readonly idle: () => IdleSnapshot,
    opts: { renewMs?: number; giveUpMs?: number; now?: () => number; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout } = {},
  ) {
    this.renewMs = opts.renewMs ?? 20_000
    this.giveUpMs = opts.giveUpMs ?? 180_000
    this.now = opts.now ?? Date.now
    this.setTimer = opts.setTimer ?? setTimeout
    this.clearTimer = opts.clearTimer ?? clearTimeout
  }

  async drain(signal: AbortSignal): Promise<DrainResult> {
    if (this.id) throw new Error("drain already in progress")
    const id = crypto.randomUUID()
    const deadline = this.now() + this.giveUpMs
    let state: { runningTurns: number; pendingApprovals: number } | null
    try {
      state = this.lease("prepare", id)
    } catch (error) {
      this.release()
      throw error
    }
    if (!state) return "leaseHeld"
    this.id = id
    try {
      for (;;) {
        if (signal.aborted) return this.settle("gaveUp")
        if (state.runningTurns === 0 && state.pendingApprovals === 0 && this.idle().backgroundTasks === 0) {
          this.startKeepAlive()
          return "drained"
        }
        if (this.now() >= deadline) return this.settle("gaveUp")
        await this.wait(signal)
        if (signal.aborted) return this.settle("gaveUp")
        const next = this.lease("status", id)
        if (!next) {
          this.id = null
          return "gaveUp"
        }
        state = next
      }
    } catch (error) {
      this.release()
      throw error
    }
  }

  /** Idempotent; also what the caller uses after "drained" if it decides not to restart. */
  release(): void {
    this.stopKeepAlive()
    const id = this.id
    this.id = null
    if (id) this.lease("release", id)
  }

  /**
   * Process exit: forget the lease without telling the service. The lease lives in this process's memory, and
   * releasing it would flush queued sends that the exit then aborts a moment later.
   */
  abandon(): void {
    this.stopKeepAlive()
    this.id = null
  }

  /** True while we hold a lease (drained and not yet released, or still draining). */
  held(): boolean {
    return this.id !== null
  }

  /** After "drained" the lease must outlive a long apply (brew can take 10 min): renew until release(). */
  private startKeepAlive(): void {
    this.stopKeepAlive()
    const tick = () => {
      const id = this.id
      if (!id) return
      let next: unknown
      try {
        next = this.lease("status", id)
      } catch {
        next = null
      }
      if (!next) {
        // The server dropped the lease (expired or taken over): nothing left to renew or release.
        this.id = null
        this.keepAlive = null
        return
      }
      this.keepAlive = this.arm(tick)
    }
    this.keepAlive = this.arm(tick)
  }

  private arm(fn: () => void): ReturnType<typeof setTimeout> {
    const timer = this.setTimer(fn, this.renewMs)
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  }

  private stopKeepAlive(): void {
    if (this.keepAlive) this.clearTimer(this.keepAlive)
    this.keepAlive = null
  }

  private settle(result: DrainResult): DrainResult {
    this.release()
    return result
  }

  private wait(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done)
        this.clearTimer(timer)
        resolve()
      }
      const timer = this.setTimer(done, this.renewMs)
      ;(timer as { unref?: () => void }).unref?.()
      signal.addEventListener("abort", done, { once: true })
    })
  }
}
