import { RETRY_AFTER_MAX_MS } from "../push"
import type { AlertKind, CardPhase, Focus } from "./model"

export type CardFsmPhase =
  | "idle"
  | "waiting_previous_alert"
  | "adopting"
  | "grace"
  | "sending"
  | "backoff"
  | "ending"
  | "closed"

export type CardTimerKind = "coalesce" | "grace" | "heartbeat" | "retry" | "dismiss" | "rotate" | "reassert" | "adopting"

export type CardTimers = Record<CardTimerKind, number | null>

export const CARD_TIMER_KINDS: readonly CardTimerKind[] = [
  "coalesce",
  "grace",
  "heartbeat",
  "retry",
  "dismiss",
  "rotate",
  "reassert",
  "adopting",
] as const

export type CardFsmConfig = {
  coalesceMs: number
  minStepIntervalMs: number
  heartbeatMs: number
  sureMs: number
  retryMs: number
  reassertMs: number
}

export type CardFrame<TPayload = Record<string, unknown>> = {
  state: TPayload
  forceSure: boolean
  kind: AlertKind | undefined
  noticeKey: string | undefined
  focus: string
  gen: number
  busy: boolean
  urgent: boolean
  requestId?: string
  breakRetry?: boolean
  deliveryId?: string
  cutShort?: boolean
}

export type CardRetryDelivery = {
  noticeKey: string
  deliveryId: string
  kind: AlertKind
  delegated?: boolean
}

export type CardInflight<TPayload = Record<string, unknown>> = {
  frame: CardFrame<TPayload>
  priority: 5 | 10
  alerts: boolean
  aborted: boolean
  startGen: number
}

export type CardReassertTarget = {
  sent: number
  focus: string
  requestId: string
  gen: number
}

export type CardEndRequest = {
  dismissal?: number
  ticketOverride?: string
  postEndStarted: boolean
}

export type CardFsmState<TPayload = Record<string, unknown>> = {
  phase: CardFsmPhase
  gen: number
  seq: number
  sent: number
  lastSentAt: number
  lastPushAt?: number
  lastSureAt: number
  lastPhase?: CardPhase
  focus?: Focus
  alerted?: string
  asked?: string
  failure?: string
  lastError?: string
  retryFailures: number
  retryDelivery?: CardRetryDelivery
  previousAlertKey: string | null
  inflight: CardInflight<TPayload> | null
  pending: CardFrame<TPayload> | null
  dispatchQueued: boolean
  reassertTarget: CardReassertTarget | null
  endRequest: CardEndRequest | null
  heartbeatDue: boolean
  lastSyncProbeAt?: number
  timers: CardTimers
}

export type CardFsmEvent<TPayload = Record<string, unknown>> =
  | { type: "Schedule"; urgent: boolean; reassert?: boolean }
  | { type: "WaitPreviousAlert"; noticeKey: string }
  | { type: "PreviousAlertSettled"; urgentRefresh: boolean }
  | { type: "StartAdopting"; holdMs: number }
  | { type: "ClearAdopting" }
  | { type: "ArmGrace"; deadlineMs: number }
  | { type: "ArmHeartbeat"; busy: boolean }
  | { type: "ArmRotate"; deadlineMs: number }
  | { type: "ArmDismiss"; deadlineMs: number | null }
  | { type: "EnqueueFrame"; frame: CardFrame<TPayload> }
  | { type: "DispatchReady"; gen: number }
  | {
      type: "PostSucceeded"
      gen: number
      event: "update" | "end"
      focus?: string
      priority: 5 | 10
      noticeKey?: string
      phase?: CardPhase
      liveGone?: boolean
    }
  | {
      type: "PostFailed"
      gen: number
      event: "update" | "end"
      error: string
      retryable: boolean
      retryAfterMs?: number | null
      dropCard?: boolean
      stopPending?: boolean
      noticeKey?: string
      skipFallback?: boolean
      delegated?: boolean
    }
  | { type: "PostSuperseded"; gen: number }
  | { type: "TimerFired"; kind: CardTimerKind; gen: number }
  | { type: "BeginEnd"; dismissal?: number; ticketOverride?: string }
  | { type: "PushRegistered" }
  | { type: "WatchdogHeal" }
  | { type: "Close" }

export type CardFsmEffect<TPayload = Record<string, unknown>> =
  | { type: "ArmTimer"; kind: CardTimerKind; deadlineMs: number; gen: number }
  | { type: "ClearTimer"; kind: CardTimerKind }
  | { type: "ClearAllTimers" }
  | { type: "ScheduleDispatch"; gen: number }
  | { type: "FlushNeeded"; reassert: boolean }
  | { type: "SendUpdate"; frame: CardFrame<TPayload>; priority: 5 | 10; gen: number }
  | { type: "AbortInflight" }
  | { type: "SendEnd"; dismissal?: number; ticketOverride?: string; gen: number }
  | { type: "DropCard" }
  | { type: "RotateCard" }
  | { type: "FallbackNotice"; noticeKey: string }
  | { type: "ResolveDelegatedFallback"; noticeKey: string; deliveryId: string; kind: AlertKind }
  | { type: "CheckReassert"; focus: string; requestId: string; sent: number; gen: number }
  | { type: "InflightSettled" }

export type StepContext = {
  nowMs: number
  randomUnit: number
  config: CardFsmConfig
}

export type StepResult<TPayload = Record<string, unknown>> = {
  state: CardFsmState<TPayload>
  effects: CardFsmEffect<TPayload>[]
}

export function emptyTimers(): CardTimers {
  return {
    coalesce: null,
    grace: null,
    heartbeat: null,
    retry: null,
    dismiss: null,
    rotate: null,
    reassert: null,
    adopting: null,
  }
}

export function createCardFsmState<TPayload = Record<string, unknown>>(nowMs: number): CardFsmState<TPayload> {
  return {
    phase: "idle",
    gen: 0,
    seq: 0,
    sent: 0,
    lastSentAt: 0,
    lastSureAt: nowMs,
    retryFailures: 0,
    previousAlertKey: null,
    inflight: null,
    pending: null,
    dispatchQueued: false,
    reassertTarget: null,
    endRequest: null,
    heartbeatDue: false,
    timers: emptyTimers(),
  }
}

export function checkCardInvariants<TPayload>(state: CardFsmState<TPayload>): void {
  for (const kind of CARD_TIMER_KINDS) {
    const deadline = state.timers[kind]
    if (deadline !== null && !Number.isFinite(deadline)) {
      throw new Error(`CardFSM invariant failed: timer ${kind} has non-finite deadline ${deadline}`)
    }
  }
  if (state.timers.retry !== null && state.timers.heartbeat !== null) {
    throw new Error("CardFSM invariant failed: retry and heartbeat timers cannot coexist")
  }
  const allTimersNull = CARD_TIMER_KINDS.every((kind) => state.timers[kind] === null)

  switch (state.phase) {
    case "closed":
      if (
        !allTimersNull ||
        state.inflight !== null ||
        state.pending !== null ||
        state.dispatchQueued ||
        state.previousAlertKey !== null ||
        state.reassertTarget !== null ||
        state.endRequest !== null
      ) {
        throw new Error(`CardFSM invariant failed in closed phase: ${JSON.stringify(state)}`)
      }
      return
    case "ending":
      if (
        !allTimersNull ||
        state.pending !== null ||
        state.dispatchQueued ||
        state.endRequest === null ||
        state.reassertTarget !== null ||
        (state.inflight === null && state.previousAlertKey === null && !state.endRequest.postEndStarted)
      ) {
        throw new Error(`CardFSM invariant failed in ending phase: ${JSON.stringify(state)}`)
      }
      return
    case "waiting_previous_alert":
      if (
        state.previousAlertKey === null ||
        state.inflight !== null ||
        state.pending !== null ||
        state.dispatchQueued ||
        state.timers.retry !== null ||
        state.timers.grace !== null ||
        state.timers.heartbeat !== null ||
        state.endRequest !== null
      ) {
        throw new Error(`CardFSM invariant failed in waiting_previous_alert phase: ${JSON.stringify(state)}`)
      }
      return
    case "sending":
      if (
        (state.inflight === null && !(state.pending !== null && state.dispatchQueued)) ||
        state.timers.retry !== null ||
        state.timers.grace !== null ||
        state.timers.adopting !== null ||
        state.previousAlertKey !== null ||
        state.endRequest !== null
      ) {
        throw new Error(`CardFSM invariant failed in sending phase: ${JSON.stringify(state)}`)
      }
      return
    case "backoff":
      if (
        state.inflight !== null ||
        state.dispatchQueued ||
        state.timers.retry === null ||
        state.timers.heartbeat !== null ||
        state.timers.grace !== null ||
        state.timers.adopting !== null ||
        state.previousAlertKey !== null ||
        state.endRequest !== null ||
        state.pending?.breakRetry === true
      ) {
        throw new Error(`CardFSM invariant failed in backoff phase: ${JSON.stringify(state)}`)
      }
      return
    case "adopting":
      if (
        state.timers.adopting === null ||
        state.inflight !== null ||
        state.pending !== null ||
        state.dispatchQueued ||
        state.timers.retry !== null ||
        state.timers.grace !== null ||
        state.previousAlertKey !== null ||
        state.endRequest !== null
      ) {
        throw new Error(`CardFSM invariant failed in adopting phase: ${JSON.stringify(state)}`)
      }
      return
    case "grace":
      if (
        state.timers.grace === null ||
        state.inflight !== null ||
        state.pending !== null ||
        state.dispatchQueued ||
        state.timers.retry !== null ||
        state.timers.adopting !== null ||
        state.previousAlertKey !== null ||
        state.endRequest !== null
      ) {
        throw new Error(`CardFSM invariant failed in grace phase: ${JSON.stringify(state)}`)
      }
      return
    case "idle":
      if (
        state.inflight !== null ||
        state.pending !== null ||
        state.dispatchQueued ||
        state.timers.retry !== null ||
        state.timers.grace !== null ||
        state.timers.adopting !== null ||
        state.previousAlertKey !== null ||
        state.endRequest !== null
      ) {
        throw new Error(`CardFSM invariant failed in idle phase: ${JSON.stringify(state)}`)
      }
      return
  }
}

export function stepCardFsm<TPayload = Record<string, unknown>>(
  prev: CardFsmState<TPayload>,
  event: CardFsmEvent<TPayload>,
  ctx: StepContext,
): StepResult<TPayload> {
  if (prev.phase === "closed") {
    return { state: prev, effects: [] }
  }

  const effects: CardFsmEffect<TPayload>[] = []
  const state: CardFsmState<TPayload> = {
    ...prev,
    timers: { ...prev.timers },
  }

  const armTimer = (kind: CardTimerKind, deadlineMs: number, gen = state.gen) => {
    state.timers[kind] = deadlineMs
    effects.push({ type: "ArmTimer", kind, deadlineMs, gen })
  }

  const clearTimer = (kind: CardTimerKind) => {
    if (state.timers[kind] === null) return
    state.timers[kind] = null
    effects.push({ type: "ClearTimer", kind })
  }

  const clearAllTimers = (force = false) => {
    const hadAny = force || CARD_TIMER_KINDS.some((kind) => state.timers[kind] !== null)
    state.timers = emptyTimers()
    if (hadAny) effects.push({ type: "ClearAllTimers" })
  }

  const canFallbackPending = (noticeKey: string | undefined, excludeInflightKey?: string): noticeKey is string => {
    if (!noticeKey) return false
    if (noticeKey === excludeInflightKey) return false
    if (noticeKey === state.previousAlertKey) return false
    if (state.retryDelivery?.noticeKey === noticeKey && state.retryDelivery.delegated) return false
    return true
  }

  const startSendFrame = (frame: CardFrame<TPayload>) => {
    clearTimer("retry")
    const cleared = state.asked !== undefined && state.asked !== frame.requestId
    const priority: 5 | 10 = frame.forceSure || cleared || ctx.nowMs - state.lastSureAt >= ctx.config.sureMs ? 10 : 5
    state.asked = state.asked ?? frame.requestId
    state.inflight = {
      frame,
      priority,
      alerts: frame.kind !== undefined,
      aborted: false,
      startGen: state.gen,
    }
    state.phase = "sending"
    effects.push({ type: "SendUpdate", frame, priority, gen: state.gen })
  }

  const scheduleCoalesceOrFlush = (urgent: boolean, reassert = false) => {
    clearTimer("grace")
    if (state.phase === "grace") state.phase = "idle"
    if (urgent) {
      clearTimer("coalesce")
      effects.push({ type: "FlushNeeded", reassert })
      return
    }
    if (state.timers.coalesce !== null) return
    const since = ctx.nowMs - state.lastSentAt
    const wait = Math.max(ctx.config.coalesceMs, ctx.config.minStepIntervalMs - since)
    armTimer("coalesce", ctx.nowMs + Math.max(0, wait))
  }

  const settleInEndingIfReady = () => {
    if (state.phase !== "ending" || !state.endRequest) return
    if (state.inflight !== null || state.previousAlertKey !== null || state.endRequest.postEndStarted) return
    state.endRequest = { ...state.endRequest, postEndStarted: true }
    effects.push({
      type: "SendEnd",
      ...(state.endRequest.dismissal !== undefined ? { dismissal: state.endRequest.dismissal } : {}),
      ...(state.endRequest.ticketOverride !== undefined ? { ticketOverride: state.endRequest.ticketOverride } : {}),
      gen: state.gen,
    })
  }

  switch (event.type) {
    case "Close": {
      state.gen += 1
      clearAllTimers(true)
      if (state.inflight !== null && !state.inflight.aborted) {
        effects.push({ type: "AbortInflight" })
      }
      if (state.inflight !== null || state.previousAlertKey !== null || state.endRequest !== null) {
        effects.push({ type: "InflightSettled" })
      }
      state.inflight = null
      state.pending = null
      state.retryDelivery = undefined
      state.dispatchQueued = false
      state.previousAlertKey = null
      state.reassertTarget = null
      state.endRequest = null
      state.phase = "closed"
      break
    }

    case "WaitPreviousAlert": {
      if (state.phase === "ending" || state.inflight !== null) break
      clearTimer("grace")
      clearTimer("adopting")
      clearTimer("coalesce")
      clearTimer("retry")
      clearTimer("heartbeat")
      clearTimer("reassert")
      state.reassertTarget = null
      if (canFallbackPending(state.pending?.noticeKey)) {
        effects.push({ type: "FallbackNotice", noticeKey: state.pending!.noticeKey! })
      }
      state.pending = null
      state.dispatchQueued = false
      state.previousAlertKey = event.noticeKey
      state.phase = "waiting_previous_alert"
      break
    }

    case "PreviousAlertSettled": {
      if (state.phase === "ending") {
        if (state.previousAlertKey !== null) {
          state.previousAlertKey = null
          settleInEndingIfReady()
        }
        break
      }
      if (state.phase !== "waiting_previous_alert") break
      state.previousAlertKey = null
      state.phase = "idle"
      scheduleCoalesceOrFlush(event.urgentRefresh)
      break
    }

    case "StartAdopting": {
      if (state.phase !== "idle" && state.phase !== "adopting" && state.phase !== "grace") break
      clearTimer("grace")
      state.phase = "adopting"
      armTimer("adopting", ctx.nowMs + Math.max(0, event.holdMs))
      break
    }

    case "ClearAdopting": {
      clearTimer("adopting")
      if (state.phase === "adopting") state.phase = "idle"
      break
    }

    case "ArmGrace": {
      if (state.phase !== "idle" && state.phase !== "grace") break
      state.phase = "grace"
      armTimer("grace", event.deadlineMs)
      break
    }

    case "ArmHeartbeat": {
      if (state.phase === "ending" || state.phase === "waiting_previous_alert" || state.phase === "backoff") break
      if (!event.busy) {
        clearTimer("heartbeat")
      } else {
        armTimer("heartbeat", ctx.nowMs + ctx.config.heartbeatMs)
      }
      break
    }

    case "ArmRotate": {
      if (state.phase === "ending") break
      armTimer("rotate", event.deadlineMs)
      break
    }

    case "ArmDismiss": {
      if (state.phase === "ending") break
      if (event.deadlineMs === null) {
        clearTimer("dismiss")
      } else {
        armTimer("dismiss", event.deadlineMs)
      }
      break
    }

    case "Schedule": {
      if (state.phase === "ending" || state.phase === "waiting_previous_alert") break
      scheduleCoalesceOrFlush(event.urgent, event.reassert)
      break
    }

    case "EnqueueFrame": {
      if (state.phase === "ending" || state.phase === "waiting_previous_alert" || event.frame.gen !== state.gen) {
        break
      }
      clearTimer("grace")
      clearTimer("adopting")
      if (state.phase === "grace" || state.phase === "adopting") {
        state.phase = "idle"
      }

      const nextFrame: CardFrame<TPayload> = { ...event.frame }
      const older = state.pending
      if (older?.kind && !nextFrame.kind && older.noticeKey === nextFrame.noticeKey) {
        nextFrame.kind = older.kind
        nextFrame.forceSure = true
        if (older.deliveryId) nextFrame.deliveryId = older.deliveryId
      }
      if (older?.forceSure && older.noticeKey === nextFrame.noticeKey) nextFrame.forceSure = true
      if (older?.cutShort) nextFrame.cutShort = true
      if (older?.breakRetry) nextFrame.breakRetry = true
      if (canFallbackPending(older?.noticeKey, state.inflight?.frame.noticeKey) && older!.noticeKey !== nextFrame.noticeKey) {
        effects.push({ type: "FallbackNotice", noticeKey: older!.noticeKey! })
      }
      if (nextFrame.kind && nextFrame.deliveryId && nextFrame.noticeKey) {
        if (
          state.retryDelivery?.delegated &&
          state.retryDelivery.noticeKey !== nextFrame.noticeKey &&
          state.retryDelivery.noticeKey !== state.inflight?.frame.noticeKey
        ) {
          if (state.retryDelivery.kind !== "done") {
            effects.push({
              type: "ResolveDelegatedFallback",
              noticeKey: state.retryDelivery.noticeKey,
              deliveryId: state.retryDelivery.deliveryId,
              kind: state.retryDelivery.kind,
            })
          }
        }
        const keepDelegated = state.retryDelivery?.noticeKey === nextFrame.noticeKey && state.retryDelivery.delegated
        state.retryDelivery = {
          noticeKey: nextFrame.noticeKey,
          deliveryId: nextFrame.deliveryId,
          kind: nextFrame.kind,
          ...(keepDelegated ? { delegated: true } : {}),
        }
      }

      if (state.phase === "backoff") {
        state.pending = nextFrame
        if (nextFrame.breakRetry) {
          clearTimer("retry")
          state.phase = "sending"
          state.dispatchQueued = true
          effects.push({ type: "ScheduleDispatch", gen: state.gen })
        }
        break
      }

      if (state.phase === "sending") {
        if (nextFrame.urgent && state.inflight && !state.inflight.frame.urgent && !state.inflight.alerts && !state.inflight.aborted) {
          state.inflight = { ...state.inflight, aborted: true }
          nextFrame.cutShort = true
          effects.push({ type: "AbortInflight" })
        }
        state.pending = nextFrame
        if (state.inflight === null && !state.dispatchQueued) {
          state.dispatchQueued = true
          effects.push({ type: "ScheduleDispatch", gen: state.gen })
        }
        break
      }

      // idle
      state.pending = nextFrame
      state.phase = "sending"
      state.dispatchQueued = true
      effects.push({ type: "ScheduleDispatch", gen: state.gen })
      break
    }

    case "DispatchReady": {
      if (state.phase !== "sending" || event.gen !== state.gen || !state.dispatchQueued) break
      state.dispatchQueued = false
      if (state.inflight !== null) break
      if (state.pending === null) {
        state.phase = "idle"
        effects.push({ type: "InflightSettled" })
        break
      }
      const next = state.pending
      state.pending = null
      startSendFrame(next)
      break
    }

    case "PostSucceeded": {
      if (state.phase === "ending") {
        if (event.event === "end") {
          if (!state.endRequest?.postEndStarted || event.gen !== state.gen) break
          state.gen += 1
          clearAllTimers()
          state.inflight = null
          state.pending = null
          state.endRequest = null
          state.phase = "closed"
          effects.push({ type: "DropCard" }, { type: "InflightSettled" })
          break
        }
        if (!state.inflight || event.gen !== state.inflight.startGen) break
        state.inflight = null
        effects.push({ type: "InflightSettled" })
        settleInEndingIfReady()
        break
      }

      if (state.phase !== "sending" || !state.inflight || event.gen !== state.inflight.startGen || event.event !== "update") {
        break
      }
      const finishedFrame = state.inflight.frame
      const finishPriority = state.inflight.priority
      state.inflight = null
      state.failure = undefined
      state.lastError = undefined
      state.retryFailures = 0
      state.lastPushAt = ctx.nowMs
      if (finishPriority === 10) state.lastSureAt = ctx.nowMs
      if (event.phase !== undefined) state.lastPhase = event.phase
      state.sent += 1
      state.asked = finishedFrame.requestId
      let resolvedLiveGoneKey: string | undefined
      if (state.retryDelivery) {
        if (state.retryDelivery.noticeKey === finishedFrame.noticeKey) {
          state.retryDelivery = undefined
        } else if (event.liveGone || state.pending?.noticeKey !== state.retryDelivery.noticeKey) {
          const superseded = state.retryDelivery
          state.retryDelivery = undefined
          if (superseded.delegated && superseded.kind !== "done") {
            resolvedLiveGoneKey = superseded.noticeKey
            effects.push({
              type: "ResolveDelegatedFallback",
              noticeKey: superseded.noticeKey,
              deliveryId: superseded.deliveryId,
              kind: superseded.kind,
            })
          }
        }
      }

      if (event.liveGone) {
        if (canFallbackPending(state.pending?.noticeKey) && state.pending!.noticeKey !== resolvedLiveGoneKey) {
          effects.push({ type: "FallbackNotice", noticeKey: state.pending!.noticeKey! })
        }
        state.pending = null
        state.dispatchQueued = false
        clearTimer("coalesce")
        clearTimer("heartbeat")
        clearTimer("retry")
        clearTimer("dismiss")
        clearTimer("rotate")
        clearTimer("reassert")
        state.reassertTarget = null
        state.phase = "idle"
        effects.push({ type: "DropCard" }, { type: "InflightSettled" })
        break
      }

      if (state.pending !== null) {
        if (finishedFrame.cutShort) {
          state.reassertTarget = {
            sent: state.sent,
            focus: finishedFrame.focus,
            requestId: finishedFrame.requestId ?? "",
            gen: state.gen,
          }
          armTimer("reassert", ctx.nowMs + ctx.config.reassertMs)
        }
        if (!state.dispatchQueued) {
          const next = state.pending
          state.pending = null
          startSendFrame(next)
        }
        break
      }

      state.phase = "idle"
      if (finishedFrame.busy) {
        armTimer("heartbeat", ctx.nowMs + ctx.config.heartbeatMs)
      } else {
        clearTimer("heartbeat")
      }
      if (finishedFrame.cutShort) {
        state.reassertTarget = {
          sent: state.sent,
          focus: finishedFrame.focus,
          requestId: finishedFrame.requestId ?? "",
          gen: state.gen,
        }
        armTimer("reassert", ctx.nowMs + ctx.config.reassertMs)
      }
      effects.push({ type: "InflightSettled" })
      break
    }

    case "PostSuperseded": {
      if (state.phase === "ending") {
        if (!state.inflight || event.gen !== state.inflight.startGen) break
        state.inflight = null
        effects.push({ type: "InflightSettled" })
        settleInEndingIfReady()
        break
      }
      if (state.phase !== "sending" || !state.inflight || event.gen !== state.inflight.startGen) break
      state.inflight = null
      if (state.pending !== null) {
        if (!state.dispatchQueued) {
          const next = state.pending
          state.pending = null
          startSendFrame(next)
        }
        break
      }
      state.phase = "idle"
      effects.push({ type: "InflightSettled" })
      break
    }

    case "PostFailed": {
      if (state.phase === "ending") {
        if (event.event === "end") {
          if (!state.endRequest?.postEndStarted || event.gen !== state.gen) break
          state.failure = event.error
          state.lastError = event.error
          if (event.noticeKey && !event.skipFallback) {
            if (state.retryDelivery?.noticeKey === event.noticeKey) state.retryDelivery = undefined
            effects.push({ type: "FallbackNotice", noticeKey: event.noticeKey })
          }
          state.gen += 1
          clearAllTimers()
          state.inflight = null
          state.pending = null
          state.endRequest = null
          state.phase = "closed"
          effects.push({ type: "DropCard" }, { type: "InflightSettled" })
          break
        }
        if (!state.inflight || event.gen !== state.inflight.startGen) break
        state.inflight = null
        effects.push({ type: "InflightSettled" })
        settleInEndingIfReady()
        break
      }

      if (state.phase !== "sending" || !state.inflight || event.gen !== state.inflight.startGen || event.event !== "update") {
        break
      }

      const failedFrame = state.inflight.frame
      state.inflight = null
      state.failure = event.error
      state.lastError = event.error
      const noticeKey = event.noticeKey ?? failedFrame.noticeKey
      if (event.delegated && noticeKey && state.retryDelivery?.noticeKey === noticeKey) {
        state.retryDelivery = { ...state.retryDelivery, delegated: true }
      }
      if (!event.skipFallback && noticeKey) {
        if (state.retryDelivery?.noticeKey === noticeKey) state.retryDelivery = undefined
        effects.push({ type: "FallbackNotice", noticeKey })
      }

      if (event.dropCard) {
        let resolvedKey: string | undefined
        if (state.retryDelivery) {
          const abandoned = state.retryDelivery
          state.retryDelivery = undefined
          if (abandoned.delegated && abandoned.kind !== "done" && abandoned.noticeKey !== noticeKey) {
            resolvedKey = abandoned.noticeKey
            effects.push({
              type: "ResolveDelegatedFallback",
              noticeKey: abandoned.noticeKey,
              deliveryId: abandoned.deliveryId,
              kind: abandoned.kind,
            })
          }
        }
        if (canFallbackPending(state.pending?.noticeKey) && state.pending!.noticeKey !== resolvedKey) {
          effects.push({ type: "FallbackNotice", noticeKey: state.pending!.noticeKey! })
        }
        state.pending = null
        state.dispatchQueued = false
        clearAllTimers()
        state.reassertTarget = null
        state.phase = "idle"
        effects.push({ type: "DropCard" }, { type: "InflightSettled" })
        break
      }

      if (event.retryable) {
        if (state.pending?.breakRetry) {
          if (!state.dispatchQueued) {
            const next = state.pending
            state.pending = null
            startSendFrame(next)
          }
          break
        }
        const failures = state.retryFailures + 1
        state.retryFailures = failures
        const base = Math.min(ctx.config.retryMs * 2 ** Math.min(failures - 1, 3), 120_000)
        const jitter = Math.ceil(base * (1 + 0.2 * Math.max(0, Math.min(ctx.randomUnit, 0.999999))))
        const serverDelay =
          event.retryAfterMs !== undefined && event.retryAfterMs !== null && Number.isFinite(event.retryAfterMs)
            ? Math.min(Math.max(0, event.retryAfterMs), RETRY_AFTER_MAX_MS)
            : 0
        const dueMs = ctx.nowMs + Math.max(jitter, serverDelay, 0)
        clearTimer("heartbeat")
        armTimer("retry", dueMs)
        state.phase = "backoff"
        effects.push({ type: "InflightSettled" })
        break
      }

      // Non-retryable failure (e.g. bad_ticket or fatal 400).
      if (event.stopPending) {
        let resolvedKey: string | undefined
        if (state.retryDelivery) {
          const abandoned = state.retryDelivery
          state.retryDelivery = undefined
          if (abandoned.delegated && abandoned.kind !== "done" && abandoned.noticeKey !== noticeKey) {
            resolvedKey = abandoned.noticeKey
            effects.push({
              type: "ResolveDelegatedFallback",
              noticeKey: abandoned.noticeKey,
              deliveryId: abandoned.deliveryId,
              kind: abandoned.kind,
            })
          }
        }
        if (canFallbackPending(state.pending?.noticeKey) && state.pending!.noticeKey !== resolvedKey) {
          effects.push({ type: "FallbackNotice", noticeKey: state.pending!.noticeKey! })
        }
        clearTimer("heartbeat")
        state.pending = null
        state.dispatchQueued = false
        state.phase = "idle"
        effects.push({ type: "InflightSettled" })
        break
      }
      if (state.pending !== null) {
        if (!state.dispatchQueued) {
          const next = state.pending
          state.pending = null
          startSendFrame(next)
        }
        break
      }
      state.phase = "idle"
      effects.push({ type: "InflightSettled" })
      break
    }

    case "TimerFired": {
      if (state.phase === "ending" || event.gen !== state.gen || state.timers[event.kind] === null) break
      state.timers[event.kind] = null

      switch (event.kind) {
        case "coalesce":
          effects.push({ type: "FlushNeeded", reassert: false })
          break
        case "grace":
          if (state.phase === "grace") state.phase = "idle"
          effects.push({ type: "FlushNeeded", reassert: false })
          break
        case "adopting":
          if (state.phase === "adopting") state.phase = "idle"
          effects.push({ type: "FlushNeeded", reassert: false })
          break
        case "dismiss":
          clearTimer("coalesce")
          effects.push({ type: "FlushNeeded", reassert: false })
          break
        case "heartbeat":
          state.heartbeatDue = true
          scheduleCoalesceOrFlush(false)
          break
        case "retry":
          clearTimer("coalesce")
          if (state.phase === "backoff") {
            if (state.pending !== null) {
              state.phase = "sending"
              state.dispatchQueued = true
              effects.push({ type: "ScheduleDispatch", gen: state.gen }, { type: "FlushNeeded", reassert: false })
            } else {
              state.phase = "idle"
              effects.push({ type: "FlushNeeded", reassert: false })
            }
          }
          break
        case "reassert": {
          const target = state.reassertTarget
          state.reassertTarget = null
          if (target && state.phase === "idle" && target.sent === state.sent && target.gen === state.gen) {
            effects.push({ type: "CheckReassert", ...target })
          }
          break
        }
        case "rotate":
          effects.push({ type: "RotateCard" })
          break
      }
      break
    }

    case "BeginEnd": {
      if (state.phase === "ending") break
      const hadInflight = state.inflight !== null
      const hadPrevAlert = state.previousAlertKey !== null
      let resolvedKey: string | undefined
      if (state.retryDelivery?.delegated && state.retryDelivery.noticeKey !== state.inflight?.frame.noticeKey) {
        const abandoned = state.retryDelivery
        state.retryDelivery = undefined
        if (abandoned.kind !== "done") {
          resolvedKey = abandoned.noticeKey
          effects.push({
            type: "ResolveDelegatedFallback",
            noticeKey: abandoned.noticeKey,
            deliveryId: abandoned.deliveryId,
            kind: abandoned.kind,
          })
        }
      }
      if (canFallbackPending(state.pending?.noticeKey, state.inflight?.frame.noticeKey) && state.pending!.noticeKey !== resolvedKey) {
        effects.push({ type: "FallbackNotice", noticeKey: state.pending!.noticeKey! })
      }
      state.gen += 1
      clearAllTimers(true)
      state.pending = null
      state.dispatchQueued = false
      state.reassertTarget = null
      const postEndStarted = !hadInflight && !hadPrevAlert
      state.endRequest = {
        ...(event.dismissal !== undefined ? { dismissal: event.dismissal } : {}),
        ...(event.ticketOverride !== undefined ? { ticketOverride: event.ticketOverride } : {}),
        postEndStarted,
      }
      state.phase = "ending"
      if (postEndStarted) {
        effects.push({
          type: "SendEnd",
          ...(event.dismissal !== undefined ? { dismissal: event.dismissal } : {}),
          ...(event.ticketOverride !== undefined ? { ticketOverride: event.ticketOverride } : {}),
          gen: state.gen,
        })
      }
      break
    }

    case "PushRegistered": {
      if (state.phase !== "idle" || state.failure === undefined) break
      scheduleCoalesceOrFlush(true, true)
      break
    }

    case "WatchdogHeal": {
      if (state.phase === "ending" || state.phase === "waiting_previous_alert") break
      if (state.phase === "backoff") {
        clearTimer("retry")
        clearTimer("coalesce")
        if (state.pending !== null) {
          state.phase = "sending"
          state.dispatchQueued = true
          effects.push({ type: "ScheduleDispatch", gen: state.gen }, { type: "FlushNeeded", reassert: true })
        } else {
          state.phase = "idle"
          scheduleCoalesceOrFlush(true, true)
        }
      } else if (state.phase === "idle") {
        scheduleCoalesceOrFlush(true, true)
      }
      break
    }
  }

  checkCardInvariants(state)
  return { state, effects }
}
