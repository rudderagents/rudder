import type { TerminalLocale } from "../qr"
import { compareVersions } from "../update-check"
import type { Channel } from "./channels"
import type { DrainGate } from "./drain-gate"
import { type IdleSnapshot, isIdle, isQuiet } from "./idle"
import type { Journal } from "./journal"
import { manualGate, type PolicyInput, decide } from "./policy"
import { BACKOFF_MS, type ReleaseSource } from "./release-source"
import type { UpdateStateStore } from "./state"
import type { BlockReason, FailureRecord, Phase, UpdateLevel, UpdateStatus } from "./types"

export type CoordinatorDeps = {
  current: string
  state: UpdateStateStore
  journal: Journal
  source: ReleaseSource
  channel: Channel
  drain: DrainGate
  idle: () => IdleSnapshot
  localSchemaEpoch: () => number
  /** Defaults to process.platform; Policy gates Windows on the manifest flag. */
  platform?: NodeJS.Platform
  envAutoOff: boolean
  checkEnabled: boolean
  onStatus: (s: UpdateStatus) => void
  onRestarting: (target: string) => Promise<void>
  onRemind: (r: { target: string; level: UpdateLevel; summary: Record<string, string> }) => void
  locale?: TerminalLocale
  log?: (line: string) => void
  now?: () => number
  random?: () => number
  setTimer?: typeof setTimeout
  clearTimer?: typeof clearTimeout
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

const DAY_MS = 24 * 60 * 60_000
const CHECK_CADENCE_MS = 6 * 60 * 60_000
const FIRST_CHECK_MAX_MS = CHECK_CADENCE_MS
const CACHE_MS = 10 * 60_000
const IDLE_POLL_MS = 30_000
/** First check after a restart that remembers a target: soon, so the offer becomes applicable (spec: within 60 s). */
const SEEDED_FIRST_CHECK_MAX_MS = 60_000
/** After the app took over the install: how long a handoff counts as in progress before it may be asked again. */
const HANDOFF_MS = DAY_MS

/**
 * Drives check -> decide -> wait for idle -> drain -> apply -> restart with one unref'd timer.
 * The timer fires at the earliest of "next check" and "next action"; every wake-up reads counters only.
 * Invariant: whenever apply does not end in a restart, the drain lease is released.
 */
/** A little over 24 h, so the second critical push is due when the pass runs. */
const REMIND_AGAIN_MS = 24 * 60 * 60 * 1000 + 60_000

export class UpdateCoordinator {
  private readonly now: () => number
  private readonly random: () => number
  private readonly setTimer: typeof setTimeout
  private readonly clearTimer: typeof clearTimeout

  private phase: Phase = "idle"
  private target: string | null = null
  private level: UpdateLevel | null = null
  private summary: Record<string, string> | null = null
  private blockedBy: BlockReason | null = null
  private needsQuiet = false
  private manualPending = false
  private manualTarget: string | null = null
  private canApplyNow = false
  private cannotApplyReason: string | null = null

  private started = false
  private stopped = false
  private working = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private nextCheckAt: number | null = null
  private actionAt: number | null = null
  private holdUntil = 0
  private failStreak: number
  private gen = 0
  private abort: AbortController | null = null
  private checking: Promise<void> | null = null
  private lastEmitted = ""
  private handoffUntil = 0

  constructor(private readonly deps: CoordinatorDeps) {
    this.now = deps.now ?? Date.now
    this.random = deps.random ?? Math.random
    this.setTimer = deps.setTimer ?? setTimeout
    this.clearTimer = deps.clearTimer ?? clearTimeout
    const s = deps.state.get()
    this.failStreak = s.lastCheckOk ? 0 : s.backoffStep
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    if (!this.deps.checkEnabled) return
    // A remembered target (seed) has no manifest in this process yet: look soon so it can be applied.
    const window = this.target !== null ? SEEDED_FIRST_CHECK_MAX_MS : FIRST_CHECK_MAX_MS
    this.nextCheckAt = this.now() + Math.floor(this.random() * window)
    this.reschedule()
  }

  /**
   * An earlier process died mid-apply (journal stage "applying"). Waits for idle, drains and applies again; the
   * package-manager call is re-entrant. Dropped when auto is off: nothing here may apply what the person turned off.
   */
  async resumeApply(target: string): Promise<void> {
    if (this.stopped || this.phase === "draining" || this.phase === "applying" || this.phase === "restarting") return
    // The interrupted apply was an automatic one (the journal has no origin), so it passes the full auto policy again.
    if (!this.mayResume(target)) {
      await this.deps.journal.clear()
      return
    }
    this.setTarget(target)
    this.blockedBy = null
    this.manualPending = true
    this.manualTarget = target
    this.enterWaiting()
    await this.refreshApplicability()
    this.emit()
    this.reschedule()
  }

  private mayResume(target: string): boolean {
    const s = this.deps.state.get()
    if (!this.deps.checkEnabled || !s.auto || this.deps.envAutoOff || s.halted[target] === true) return false
    if (s.failures.some((f) => f.version === target && f.attempts >= 2)) return false
    const release = this.deps.source.current()?.rudderd
    if (!release) return true
    const d = decide(this.policyInput())
    return d.action === "auto" && d.target === target && release.version === target
  }

  /**
   * Shows the newest version a previous run saw (state.json) until the first check of this run decides again.
   * Silent: it emits nothing, so an early status event cannot overwrite what the file remembers.
   */
  seed(available: { version: string; level: UpdateLevel }): void {
    if (this.started || this.target !== null || this.phase !== "idle") return
    if (compareVersions(available.version, this.deps.current) <= 0) return
    // A halt is sticky across restarts: a halted build is never offered, whatever the network says (or does not).
    if (this.deps.state.get().halted[available.version] === true) return
    this.target = available.version
    this.level = available.level
    this.phase = "available"
  }

  status(): UpdateStatus {
    const s = this.deps.state.get()
    const failure = s.failures.at(-1) ?? null
    const waiting = this.phase === "waitingIdle"
    // A target remembered from state.json (seed) that already failed twice (or was rolled back) shows as failed at once,
    // without waiting for the first pass; in-memory only.
    const gated = this.phase === "available" && this.target !== null && s.failures.some((f) => f.version === this.target && f.attempts >= 2)
    return {
      current: this.deps.current,
      channel: this.deps.channel.kind,
      phase: gated ? "failed" : this.phase,
      target: this.target,
      level: this.level,
      summary: this.summary,
      auto: s.auto,
      blockedBy: gated ? (this.blockedBy ?? "failedTwice") : this.blockedBy,
      canApply: this.canApplyNow,
      cannotApplyReason: this.cannotApplyReason,
      manualCommand: this.target ? this.deps.channel.manualCommand(this.deps.locale ?? "en") : null,
      waitingFor: waiting ? (this.needsQuiet && !this.manualPending ? "quiet" : "idle") : null,
      manualPending: this.manualPending,
      lastUpdate: s.lastUpdate,
      lastFailure: failure,
      rolledBackFrom: s.rolledBack?.from ?? null,
    }
  }

  checkNow(): Promise<UpdateStatus> {
    return this.check(true).then(() => this.status())
  }

  async applyNow(): Promise<{ accepted: true } | { accepted: false; reason: string }> {
    // A target remembered from before a restart has no manifest behind it yet: ask the network first.
    if (this.target !== null && this.deps.source.current() === null) {
      await this.check(true)
      if (this.deps.source.current() === null) return { accepted: false, reason: "checkFailed" }
    }
    const input = this.policyInput()
    const gate = manualGate(input)
    if (!gate.ok) return { accepted: false, reason: gate.reason }
    const can = await this.deps.channel.canApply(gate.target, { manual: true })
    if (!can.ok) return { accepted: false, reason: can.reason }
    if (this.phase === "applying" || this.phase === "restarting") return { accepted: true }
    this.manualPending = true
    this.manualTarget = gate.target
    this.holdUntil = 0
    if (this.phase !== "draining") {
      this.setTarget(input.release?.version ?? gate.target)
      this.blockedBy = null
      this.enterWaiting()
    }
    this.emit()
    this.reschedule()
    return { accepted: true }
  }

  async setAuto(enabled: boolean): Promise<UpdateStatus> {
    await this.deps.state.update((s) => {
      s.auto = enabled
    })
    if (enabled && this.target !== null && this.deps.source.current() === null) await this.check(true)
    this.cancelDrain()
    await this.evaluate()
    return this.status()
  }

  async cancelManual(): Promise<UpdateStatus> {
    if (!this.manualPending || (this.phase !== "waitingIdle" && this.phase !== "draining")) return this.status()
    this.manualPending = false
    this.manualTarget = null
    this.cancelDrain()
    await this.evaluate()
    return this.status()
  }

  stop(): void {
    this.stopped = true
    this.gen++
    this.abort?.abort()
    this.abort = null
    if (this.timer) this.clearTimer(this.timer)
    this.timer = null
    // Process exit: the lease dies with the process; releasing it would flush queued sends the exit then aborts.
    this.deps.drain.abandon()
  }

  // --- checking ---

  private check(allowCache: boolean): Promise<void> {
    if (!this.deps.checkEnabled || this.stopped) return Promise.resolve()
    this.checking ??= this.runCheck(allowCache).finally(() => {
      this.checking = null
    })
    return this.checking
  }

  private async runCheck(allowCache: boolean): Promise<void> {
    if (!(allowCache && this.deps.source.cachedWithin(CACHE_MS))) {
      const result = await this.deps.source.check().catch(() => ({ kind: "failed" as const }))
      const at = this.now()
      if (result.kind === "failed") {
        this.failStreak += 1
        this.nextCheckAt = at + BACKOFF_MS[Math.min(this.failStreak - 1, BACKOFF_MS.length - 1)]
      } else {
        this.failStreak = 0
        this.nextCheckAt = at + CHECK_CADENCE_MS
      }
    }
    await this.evaluate()
  }

  // --- decision ---

  private policyInput(): PolicyInput {
    const s = this.deps.state.get()
    return {
      current: this.deps.current,
      release: this.deps.source.current()?.rudderd ?? null,
      control: s.control,
      auto: s.auto,
      envAutoOff: this.deps.envAutoOff,
      channel: this.deps.channel.kind,
      installId: s.installId,
      failures: s.failures,
      localSchemaEpoch: this.deps.localSchemaEpoch(),
      platform: this.deps.platform ?? process.platform,
      windowsEnabled: this.deps.source.current()?.windowsEnabled ?? false,
    }
  }

  private setTarget(version: string | null, release?: { level: UpdateLevel; summary: Record<string, string> }): void {
    if (version !== this.target) {
      this.holdUntil = 0
      if (this.manualPending && version !== this.manualTarget) {
        this.manualPending = false
        this.manualTarget = null
      }
    }
    this.target = version
    this.level = release?.level ?? (version ? this.level : null)
    this.summary = release?.summary ?? (version ? this.summary : null)
  }

  private async evaluate(): Promise<void> {
    if (this.stopped || this.phase === "draining" || this.phase === "applying" || this.phase === "restarting") return
    if (this.phase === "verifying") {
      // The app is installing: leave it alone until the handoff is stale, then treat it as an ordinary offer again.
      if (this.now() < this.handoffUntil) return
      this.phase = "available"
    }
    const input = this.policyInput()
    const release = input.release
    this.blockedBy = null
    const info = release ? { level: release.level, summary: release.summary } : undefined
    const manual = release ? manualGate(input) : null
    if (this.manualPending && manual?.ok && manual.target === this.manualTarget && release) {
      this.setTarget(release.version, info)
      this.enterWaiting()
    } else {
      this.manualPending = false
      this.manualTarget = null
      const d = decide(input)
      if (d.action === "none") {
        this.setTarget(null)
        this.phase = "idle"
        this.actionAt = null
      } else if (d.action === "remind" && (d.blockedBy === "halted" || d.blockedBy === "schemaEpoch")) {
        // A halted or incompatible build is never advertised: no push, no offer in status.
        this.setTarget(null)
        this.phase = "idle"
        this.actionAt = null
      } else {
        this.setTarget(d.target, info)
        if (d.action === "remind") {
          this.blockedBy = d.blockedBy
          // Two failed tries (or a rollback) show as the failed card, which carries the retry button (D4).
          this.phase = d.blockedBy === "failedTwice" ? "failed" : "available"
          this.actionAt = null
          // Only "the person turned it off or it cannot be managed here" asks for attention; failures and rollout wait quietly.
          if (d.blockedBy === "autoOff" || d.blockedBy === "control" || d.blockedBy === "unmanaged") {
            this.remind(d.target)
            // A critical notice that has had its first push gets one more after 24 h; this is the same single timer.
            if (this.level === "critical") {
              const pushed = this.deps.state.get().pushes.find((p) => p.version === d.target)
              if (!pushed || pushed.sent < 2) this.actionAt = Math.max((pushed?.firstAt ?? this.now()) + REMIND_AGAIN_MS, this.now() + 60_000)
            }
          }
        } else {
          this.needsQuiet = d.needsQuiet
          this.enterWaiting()
        }
      }
    }
    await this.refreshApplicability()
    this.emit()
    this.reschedule()
  }

  private remind(target: string): void {
    if (!this.level || !this.summary) return
    // Every pass: the listener decides whether anything is due (one push per version, a second for critical after 24 h).
    this.deps.onRemind({ target, level: this.level, summary: this.summary })
  }

  /** Waiting for idle, unless a retry/backoff hold is still running. */
  private enterWaiting(): void {
    const at = this.now()
    if (at < this.holdUntil) {
      this.phase = this.deps.state.get().failures.some((f) => f.version === this.target) ? "failed" : "available"
      this.actionAt = this.holdUntil
      return
    }
    this.phase = "waitingIdle"
    this.actionAt = at
  }

  private async refreshApplicability(): Promise<void> {
    if (!this.target) {
      this.canApplyNow = false
      this.cannotApplyReason = null
      return
    }
    const gate = manualGate(this.policyInput())
    if (!gate.ok) {
      this.canApplyNow = false
      this.cannotApplyReason = gate.reason
      return
    }
    const can = await this.deps.channel.canApply(this.target)
    this.canApplyNow = can.ok
    this.cannotApplyReason = can.ok ? null : can.reason
  }

  // --- apply path ---

  /** Aborts a drain in flight; the drain releases its own lease and the stale run returns silently. */
  private cancelDrain(): void {
    if (this.phase !== "draining") return
    this.gen++
    this.abort?.abort()
    this.abort = null
    this.deps.drain.release()
    this.phase = "available"
  }

  private async tryApply(): Promise<void> {
    if (this.phase !== "waitingIdle" || !this.target) return
    const target = this.target
    const quiet = this.needsQuiet && !this.manualPending
    const snap = this.deps.idle()
    if (!(quiet ? isQuiet(snap, this.now()) : isIdle(snap))) {
      this.actionAt = this.now() + IDLE_POLL_MS
      return
    }
    const gen = ++this.gen
    const ac = new AbortController()
    this.abort = ac
    this.phase = "draining"
    this.actionAt = null
    this.emit()
    const back = (): void => {
      this.phase = "waitingIdle"
      this.actionAt = this.now() + IDLE_POLL_MS
      this.emit()
    }
    let drained: string
    try {
      drained = await this.deps.drain.drain(ac.signal)
    } catch (e) {
      this.log(`update: drain failed: ${errText(e)}`)
      this.deps.drain.release()
      if (gen === this.gen) back()
      return
    }
    if (gen !== this.gen) {
      this.deps.drain.release()
      return
    }
    // Lease renewal failing or a late arrival: look again before touching anything.
    if (drained !== "drained" || !this.deps.drain.held() || !isIdle(this.deps.idle())) {
      this.deps.drain.release()
      back()
      return
    }
    await this.applyChannel(target, gen, ac)
  }

  private async applyChannel(target: string, gen: number, ac: AbortController): Promise<void> {
    const priorFailure = this.deps.state.get().failures.find((f) => f.version === target)
    const prior = priorFailure?.attempts ?? 0
    const priorCrashes = [...(priorFailure?.crashTimes ?? [])]
    const startedAt = this.now()
    let restarting = false
    try {
      await this.deps.journal.write({ target, from: this.deps.current, stage: "applying", startedAt, attempt: prior + 1, crashes: priorCrashes })
      if (gen !== this.gen) {
        // Cancelled or stopped while the entry was being written: nothing is applying, so leave no stale entry.
        await this.deps.journal.clear()
        return
      }
      this.phase = "applying"
      this.emit()
      const result = await this.deps.channel.apply(target, ac.signal).catch((e: unknown) => ({
        kind: "failed" as const,
        reason: (e instanceof Error ? e.message : String(e)).slice(0, 200),
      }))
      if (gen !== this.gen) {
        await this.deps.journal.clear()
        return
      }
      if (result.kind === "handedOff") {
        // The app (Sparkle) installs and relaunches rudderd itself: keep the journal at "restarting" so the next start
        // settles it, keep this process running, and give the lease back. Nothing else is asked until the handoff is stale.
        await this.deps.journal.write({ target, from: this.deps.current, stage: "restarting", startedAt, attempt: prior + 1, crashes: priorCrashes })
        this.manualPending = false
        this.manualTarget = null
        this.phase = "verifying"
        this.handoffUntil = this.now() + HANDOFF_MS
        this.actionAt = this.handoffUntil
        this.emit()
        return
      }
      if (result.kind === "applied") {
        await this.deps.journal.write({ target, from: this.deps.current, stage: "restarting", startedAt, attempt: prior + 1, crashes: priorCrashes })
        this.phase = "restarting"
        this.emit()
        restarting = true
        try {
          await this.deps.onRestarting(target)
        } catch (e) {
          // The update is already on disk, but the daemon kept running: move back to "available" with backoff so it never wedges.
          restarting = false
          this.phase = "available"
          this.holdUntil = this.now() + BACKOFF_MS[0]
          this.actionAt = this.holdUntil
          this.log(`update: restart hook failed after apply of ${target}: ${errText(e)}`)
          this.emit()
          this.reschedule()
        }
        return
      }
      await this.deps.journal.clear()
      if (result.kind === "retryLater") {
        this.holdUntil = this.now() + result.afterMs
        this.phase = "available"
        this.actionAt = this.holdUntil
      } else {
        await this.recordFailure(target, result.reason)
      }
    } catch (e) {
      restarting = false
      await this.deps.journal.clear().catch((err: unknown) => this.log(`update: journal clear failed: ${errText(err)}`))
      await this.recordFailure(target, errText(e).slice(0, 200))
    } finally {
      if (!restarting) this.deps.drain.release()
      if (gen === this.gen) this.abort = null
    }
    if (gen === this.gen) this.emit()
  }

  private async recordFailure(target: string, reason: string): Promise<void> {
    const at = this.now()
    let attempts = 0
    await this.deps.state.update((s) => {
      const found = s.failures.find((f) => f.version === target)
      const rec: FailureRecord = found ?? { version: target, attempts: 0, reason, at }
      rec.attempts += 1
      rec.reason = reason
      rec.at = at
      if (!found) s.failures.push(rec)
      attempts = rec.attempts
    })
    this.manualPending = false
    this.manualTarget = null
    this.phase = "failed"
    this.holdUntil = at + BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]
    this.actionAt = this.holdUntil
  }

  // --- timer ---

  private reschedule(): void {
    if (this.stopped) return
    const busy = this.phase === "draining" || this.phase === "applying" || this.phase === "restarting"
    const times: number[] = []
    if (this.actionAt !== null && !busy) times.push(this.actionAt)
    if (this.started && this.deps.checkEnabled && this.nextCheckAt !== null && !busy) times.push(this.nextCheckAt)
    // Always clear the old handle, even one that already fired: sets - clears never exceeds 1.
    if (this.timer) this.clearTimer(this.timer)
    this.timer = null
    if (times.length === 0) return
    const delay = Math.max(0, Math.min(...times) - this.now())
    const timer = this.setTimer(() => void this.tick(), delay)
    ;(timer as { unref?: () => void }).unref?.()
    this.timer = timer
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.working) return
    this.working = true
    try {
      const at = this.now()
      if (this.started && this.deps.checkEnabled && this.nextCheckAt !== null && at >= this.nextCheckAt) await this.check(false)
      if (this.actionAt !== null && this.now() >= this.actionAt) {
        this.actionAt = null
        if (this.phase === "waitingIdle") await this.tryApply()
        else if (this.phase === "available" || this.phase === "failed" || this.phase === "verifying") await this.evaluate()
      }
    } catch (e) {
      // A failed pass must not leave the machine without a timer; the next wake-up retries.
      this.log(`update: pass failed: ${errText(e)}`)
      this.actionAt ??= this.now() + IDLE_POLL_MS
    } finally {
      this.working = false
      this.reschedule()
    }
  }

  private log(line: string): void {
    this.deps.log?.(line)
  }

  private emit(): void {
    const status = this.status()
    const key = JSON.stringify(status)
    if (key === this.lastEmitted) return
    this.lastEmitted = key
    try {
      this.deps.onStatus(status)
    } catch (e) {
      // A broken broadcaster must not stall updates.
      this.log(`update: status broadcast failed: ${errText(e)}`)
    }
  }
}
