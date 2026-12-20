import { type PushNotifier, sealBytes } from "../push"
import type { DeviceRow, Store } from "../store"
import {
  cancelWatchTimer,
  completeWatchRefreshBatch,
  createWatchRefreshFsmState,
  evaluateWatchSchedule,
  fireWatchRefreshFsm,
  stopWatchRefreshFsm,
  type WatchRefreshEffect,
  type WatchRefreshFsmConfig,
  type WatchRefreshFsmState,
} from "./refresh-fsm"

export const WATCH_REFRESH_COLLAPSE_ID = "watch-refresh"
const DEFAULT_MIN_INTERVAL_MS = 15 * 60_000
const DEFAULT_SETTLE_MS = 60_000

export type WatchRefresherDeps = {
  store: Store
  push: Pick<PushNotifier, "background">
  needsYou: () => number
  version: () => number
  now?: () => number
  /** At most one background push per watch every `minIntervalMs`. */
  minIntervalMs?: number
  /** A change waits this long first, so a burst of approvals sends one push. */
  settleMs?: number
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/**
 * Silent refresh pushes for watch rows: thin I/O adapter driving `WatchRefreshFsm`.
 * Pokes come with every broadcast, so without a watch holding a ticket a poke reads only `devicesRevision`.
 */
export class WatchRefresher {
  private readonly now: () => number
  private readonly fsmConfig: WatchRefreshFsmConfig
  private readonly fsm: WatchRefreshFsmState = createWatchRefreshFsmState()
  private readonly setTimer: (run: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private cached: { revision: number; watches: DeviceRow[] } | null = null
  private timer: unknown = null
  private scheduled = false

  constructor(private readonly deps: WatchRefresherDeps) {
    this.now = deps.now ?? Date.now
    this.fsmConfig = {
      minIntervalMs: deps.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
      settleMs: deps.settleMs ?? DEFAULT_SETTLE_MS,
    }
    this.setTimer =
      deps.setTimer ??
      ((run, ms) => {
        const handle = setTimeout(run, ms)
        handle.unref?.()
        return handle
      })
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  /** Watch rows holding a ticket, re-read only after a device write. */
  private watches(): DeviceRow[] {
    const revision = this.deps.store.devicesRevision
    if (this.cached?.revision !== revision) {
      this.cached = { revision, watches: this.deps.store.pushWatches() }
    }
    return this.cached.watches
  }

  /** Called on every broadcast; coalesced to one count read per microtask. */
  poke(countMayChange = true): void {
    if (this.fsm.stopped || this.scheduled || this.fsm.firing) return
    if (!countMayChange && this.cached?.revision === this.deps.store.devicesRevision) return
    if (this.watches().length === 0) {
      const effects: WatchRefreshEffect[] = []
      cancelWatchTimer(this.fsm, effects)
      this.applyEffects(effects, [])
      return
    }
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      this.schedule()
    })
  }

  private schedule(): void {
    if (this.fsm.stopped || this.fsm.firing) return
    const watches = this.watches()
    const watchIds = watches.map((w) => w.id)
    const effects = evaluateWatchSchedule(this.fsm, this.fsmConfig, watchIds, this.deps.needsYou(), this.now())
    this.applyEffects(effects, watches)
  }

  private cancelTimerHandle(): void {
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
  }

  private applyEffects(effects: WatchRefreshEffect[], watches: DeviceRow[]): void {
    for (const effect of effects) {
      switch (effect.type) {
        case "cancelTimer":
          this.cancelTimerHandle()
          break
        case "armTimer":
          this.timer = this.setTimer(() => this.fire(), effect.delayMs)
          break
        case "sendBatch":
          void this.runSendBatch(effect, watches)
          break
      }
    }
  }

  private fire(): void {
    this.timer = null
    if (this.fsm.stopped) return
    const watches = this.watches()
    const effects = fireWatchRefreshFsm(
      this.fsm,
      this.fsmConfig,
      watches.map((w) => w.id),
      this.deps.needsYou(),
      this.deps.version(),
      this.now(),
    )
    this.applyEffects(effects, watches)
  }

  private async runSendBatch(
    effect: Extract<WatchRefreshEffect, { type: "sendBatch" }>,
    watches: DeviceRow[],
  ): Promise<void> {
    const byId = new Map(watches.map((w) => [w.id, w]))
    const outcomes: Array<{ watchId: string; delivered: boolean }> = []
    try {
      for (const watchId of effect.watchIds) {
        if (this.fsm.stopped) break
        const watch = byId.get(watchId)
        if (!watch) continue
        const data = sealBytes(
          watch.session_key,
          Buffer.from(JSON.stringify({ v: 1, needsYou: effect.needsYou, version: effect.version })),
        )
        const delivered = await this.deps.push.background(watch, data, WATCH_REFRESH_COLLAPSE_ID).catch((error) => {
          console.warn(
            `watch refresh: device ${watch.id} push failed: ${error instanceof Error ? error.message : String(error)}`,
          )
          return false
        })
        outcomes.push({ watchId, delivered })
      }
    } finally {
      if (this.fsm.stopped) {
        this.fsm.firing = false
      } else {
        const nextWatches = this.watches()
        const followUp = completeWatchRefreshBatch(this.fsm, this.fsmConfig, {
          firedAtMs: effect.firedAtMs,
          needsYouSent: effect.needsYou,
          outcomes,
          watchIds: nextWatches.map((w) => w.id),
          currentNeedsYou: this.deps.needsYou(),
          nowMs: this.now(),
        })
        this.applyEffects(followUp, nextWatches)
      }
    }
  }

  stop(): void {
    const effects = stopWatchRefreshFsm(this.fsm)
    this.applyEffects(effects, [])
  }
}
