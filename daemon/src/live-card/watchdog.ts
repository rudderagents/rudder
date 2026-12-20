import type { CardFsmPhase, CardTimers } from "./fsm"

export type WatchdogCardSnapshot = {
  deviceKey: string
  phase: CardFsmPhase
  hasBusyFocus: boolean
  hasValidTicket: boolean
  lastPushAt?: number
  timers: CardTimers
}

export type LiveCardWatchdogOptions = {
  intervalMs?: number
  staleThresholdMs?: number
  healCooldownMs?: number
  now?: () => number
  log?: (line: string) => void
  audit: () => readonly WatchdogCardSnapshot[]
  onHeal: (deviceKey: string, reason: string) => void
}

const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000
const DEFAULT_STALE_THRESHOLD_MS = 90_000
const DEFAULT_HEAL_COOLDOWN_MS = 60_000

/**
 * Periodically inspects active LiveCard FSM snapshots for silent stalls or dropped drivers.
 * The underlying interval is armed lazily while cards exist and cleared immediately when empty or closed.
 */
export class LiveCardWatchdog {
  private readonly intervalMs: number
  private readonly staleThresholdMs: number
  private readonly healCooldownMs: number
  private readonly now: () => number
  private readonly log: (line: string) => void
  private readonly lastHealedAt = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | null = null
  private closed = false

  constructor(private readonly options: LiveCardWatchdogOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS
    this.staleThresholdMs = options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS
    this.healCooldownMs = options.healCooldownMs ?? DEFAULT_HEAL_COOLDOWN_MS
    this.now = options.now ?? Date.now
    this.log = options.log ?? ((line) => console.warn(line))
  }

  syncLifecycle(activeCards: number) {
    if (this.closed || this.intervalMs <= 0 || activeCards <= 0) {
      this.stopTimer()
      if (activeCards <= 0) this.lastHealedAt.clear()
      return
    }
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      if (!this.closed) this.sweep()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  isActive(): boolean {
    return this.timer !== null
  }

  close() {
    this.closed = true
    this.stopTimer()
    this.lastHealedAt.clear()
  }

  sweep(): string[] {
    if (this.closed) return []
    const now = this.now()
    const healed: string[] = []
    const snapshots = this.options.audit()
    const liveKeys = new Set<string>()
    for (const snap of snapshots) {
      liveKeys.add(snap.deviceKey)
      const reason = this.violationFor(snap, now)
      if (!reason) continue
      const prevHeal = this.lastHealedAt.get(snap.deviceKey)
      if (prevHeal !== undefined && now - prevHeal < this.healCooldownMs) continue
      this.lastHealedAt.set(snap.deviceKey, now)
      const ageLabel = snap.lastPushAt !== undefined ? `${now - snap.lastPushAt}ms` : "never"
      this.log(`live-card: watchdog healed device ${snap.deviceKey.slice(0, 8)} (${reason}; phase=${snap.phase}, lastPushAge=${ageLabel})`)
      this.options.onHeal(snap.deviceKey, reason)
      healed.push(snap.deviceKey)
    }
    for (const key of this.lastHealedAt.keys()) {
      if (!liveKeys.has(key)) this.lastHealedAt.delete(key)
    }
    return healed
  }

  private violationFor(snap: WatchdogCardSnapshot, now: number): string | null {
    if (!snap.hasBusyFocus || !snap.hasValidTicket) return null
    if (snap.phase !== "idle") return null
    const noDriver =
      snap.timers.coalesce === null &&
      snap.timers.heartbeat === null &&
      snap.timers.retry === null &&
      snap.timers.adopting === null &&
      snap.timers.grace === null
    if (noDriver) return "missing_driver"
    if (
      snap.lastPushAt !== undefined &&
      now - snap.lastPushAt >= this.staleThresholdMs &&
      (snap.timers.heartbeat === null || snap.timers.heartbeat < now - 5_000)
    ) {
      return "silent_push_stall"
    }
    return null
  }

  private stopTimer() {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
