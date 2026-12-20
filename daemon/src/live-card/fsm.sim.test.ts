import { describe, expect, test } from "bun:test"
import { CARD_HEARTBEAT_MS, CARD_RETRY_MS, CARD_STALE_SECONDS, CARD_SURE_MS, REASSERT_MS } from "./model"
import {
  CARD_TIMER_KINDS,
  type CardFsmConfig,
  type CardFsmEffect,
  type CardFsmEvent,
  type CardFsmState,
  type CardFrame,
  type CardTimerKind,
  checkCardInvariants,
  createCardFsmState,
  stepCardFsm,
} from "./fsm"

const CONFIG: CardFsmConfig = {
  coalesceMs: 250,
  minStepIntervalMs: 500,
  heartbeatMs: CARD_HEARTBEAT_MS,
  sureMs: CARD_SURE_MS,
  retryMs: CARD_RETRY_MS,
  reassertMs: REASSERT_MS,
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type PendingNet = {
  cardId: number
  kind: "update" | "end"
  gen: number
  dueAtMs: number
  priority: 5 | 10
  frame?: CardFrame<{ seq: number; phase: string; requestId?: string }>
  aborted: boolean
}

type QueuedTask = {
  cardId: number
  atMs: number
  kind: "dispatch" | "previous_alert"
  gen?: number
}

function runSimulationSeed(seed: number, chaosSteps = 220): { stepDurationsMs: number[] } {
  const rand = mulberry32(seed)
  let nowMs = 1_800_000_000_000
  let cardId = 1
  let state: CardFsmState<{ seq: number; phase: string; requestId?: string }> = createCardFsmState(nowMs)
  const hostTimers = new Map<CardTimerKind, { deadlineMs: number; gen: number }>()
  const tasks: QueuedTask[] = []
  let activeNet: PendingNet | null = null
  const staleAbortedNets: PendingNet[] = []

  // Simulated external world state.
  let seqCounter = 0
  let requestCounter = 0
  let cardAlive = true
  let busy = true
  let validTicket = true
  let gatewayHealthy = true
  let forceUrgentNext = false
  let pendingAlertFlush: { noticeKey: string; urgent: boolean; requestId: string } | null = null

  // Invariant tracking across the whole seed run.
  const sentSeqs: number[] = []
  const priority10Times: number[] = []
  let totalDeliveries = 0
  const noticeDeliveries = new Map<string, number>()
  const noticeFallbacks = new Map<string, number>()
  const knownNotices = new Set<string>()
  const activeAlerts = new Set<string>()
  let closed = false
  let postAfterCloseCount = 0
  const stepDurationsMs: number[] = []
  const trace: string[] = []
  const log = (entry: string) => {
    trace.push(`t=${nowMs - 1_800_000_000_000}:${entry}`)
    if (trace.length > 40) trace.shift()
  }

  const recordDelivery = (noticeKey: string | undefined) => {
    if (!noticeKey) return
    if (!activeAlerts.has(noticeKey)) return
    activeAlerts.delete(noticeKey)
    noticeDeliveries.set(noticeKey, (noticeDeliveries.get(noticeKey) ?? 0) + 1)
  }

  const recordFallback = (noticeKey: string | undefined) => {
    if (!noticeKey) return
    if (!activeAlerts.has(noticeKey)) return
    activeAlerts.delete(noticeKey)
    noticeFallbacks.set(noticeKey, (noticeFallbacks.get(noticeKey) ?? 0) + 1)
  }

  const buildNextFrame = (reassert: boolean): CardFrame<{ seq: number; phase: string; requestId?: string }> => {
    const seq = ++seqCounter
    const alertChoice = pendingAlertFlush
    pendingAlertFlush = null
    let urgent = reassert || forceUrgentNext
    forceUrgentNext = false
    let kind: CardFrame["kind"]
    let noticeKey: string | undefined
    let deliveryId: string | undefined
    let requestId: string | undefined
    let forceSure = reassert
    let breakRetry = reassert

    if (alertChoice) {
      urgent = true
      kind = alertChoice.urgent ? "waiting" : "done"
      noticeKey = alertChoice.noticeKey
      deliveryId = `del-${noticeKey}`
      requestId = alertChoice.requestId
      forceSure = true
      breakRetry = true
    } else if (reassert) {
      forceSure = true
      breakRetry = true
      urgent = true
    }

    return {
      state: { seq, phase: busy ? "running" : "done", ...(requestId ? { requestId } : {}) },
      forceSure,
      kind,
      noticeKey,
      focus: "sess-1",
      gen: state.gen,
      busy,
      urgent,
      requestId,
      breakRetry,
      deliveryId,
    }
  }

  const applyEvent = (event: CardFsmEvent<{ seq: number; phase: string; requestId?: string }>) => {
    const t0 = performance.now()
    const res = stepCardFsm(state, event, { nowMs, randomUnit: rand(), config: CONFIG })
    const dt = performance.now() - t0
    stepDurationsMs.push(dt)
    state = res.state
    checkCardInvariants(state)

    // Sync check: host active inflight never exceeds 1 non-aborted request.
    if (activeNet && staleAbortedNets.filter((n) => !n.aborted).length > 0) {
      throw new Error(`seed ${seed}: multiple non-aborted in-flight requests`)
    }

    const queue: CardFsmEffect<{ seq: number; phase: string; requestId?: string }>[] = [...res.effects]
    while (queue.length > 0) {
      const eff = queue.shift()!
      switch (eff.type) {
        case "ArmTimer":
          hostTimers.set(eff.kind, { deadlineMs: eff.deadlineMs, gen: eff.gen })
          break
        case "ClearTimer":
          hostTimers.delete(eff.kind)
          break
        case "ClearAllTimers":
          hostTimers.clear()
          break
        case "ScheduleDispatch":
          tasks.push({ cardId, atMs: nowMs, kind: "dispatch", gen: eff.gen })
          break
        case "FlushNeeded": {
          if (!cardAlive || closed) break
          if (state.phase === "ending" || state.phase === "waiting_previous_alert") break
          if (!busy && state.seq === 0 && rand() < 0.5) {
            const sub = stepCardFsm(state, { type: "ArmGrace", deadlineMs: nowMs + 60_000 }, { nowMs, randomUnit: rand(), config: CONFIG })
            state = sub.state
            queue.push(...sub.effects)
            break
          }
          if (!busy && rand() < 0.3) {
            const sub = stepCardFsm(state, { type: "BeginEnd" }, { nowMs, randomUnit: rand(), config: CONFIG })
            state = sub.state
            queue.push(...sub.effects)
            break
          }
          const frame = buildNextFrame(eff.reassert)
          const sub = stepCardFsm(state, { type: "EnqueueFrame", frame }, { nowMs, randomUnit: rand(), config: CONFIG })
          state = sub.state
          queue.push(...sub.effects)
          break
        }
        case "SendUpdate": {
          if (closed) postAfterCloseCount += 1
          if (activeNet !== null) {
            throw new Error(`seed ${seed}: SendUpdate emitted while activeNet already in flight`)
          }
          const delay = 10 + Math.floor(rand() * 80)
          activeNet = {
            cardId,
            kind: "update",
            gen: eff.gen,
            dueAtMs: nowMs + delay,
            priority: eff.priority,
            frame: eff.frame,
            aborted: false,
          }
          break
        }
        case "AbortInflight": {
          if (activeNet && !activeNet.aborted) {
            activeNet.aborted = true
            activeNet.dueAtMs = nowMs + Math.floor(rand() * 15)
            staleAbortedNets.push(activeNet)
            activeNet = null
          }
          break
        }
        case "SendEnd": {
          if (closed) postAfterCloseCount += 1
          if (activeNet !== null) {
            throw new Error(`seed ${seed}: SendEnd emitted while activeNet still active`)
          }
          activeNet = {
            cardId,
            kind: "end",
            gen: eff.gen,
            dueAtMs: nowMs + 15 + Math.floor(rand() * 40),
            priority: 10,
            aborted: false,
          }
          break
        }
        case "DropCard": {
          cardAlive = false
          for (const key of [...activeAlerts]) recordFallback(key)
          break
        }
        case "RotateCard": {
          // Simulate token rotation: retire the old card into a fresh FSM while preserving an outstanding in-flight alert.
          const prevNoticeKey = state.pending?.noticeKey
          if (prevNoticeKey && prevNoticeKey !== activeNet?.frame?.noticeKey) {
            recordFallback(prevNoticeKey)
          }
          const alertNk = activeNet && activeNet.kind === "update" && activeNet.frame?.kind ? activeNet.frame.noticeKey : undefined
          if (activeNet) {
            if (activeNet.frame?.kind && activeNet.frame.noticeKey) {
              // The previous token's in-flight alert settles as delivered or fallback when its network timer expires,
              // then releases waiting_previous_alert on the replacement card.
              const prevAlertFrame = activeNet.frame
              if (gatewayHealthy) {
                if (prevAlertFrame.state.seq > (sentSeqs.at(-1) ?? 0)) sentSeqs.push(prevAlertFrame.state.seq)
                if (activeNet.priority === 10) priority10Times.push(nowMs)
                recordDelivery(prevAlertFrame.noticeKey)
              } else {
                recordFallback(prevAlertFrame.noticeKey)
              }
            }
            activeNet.aborted = true
            staleAbortedNets.push(activeNet)
            activeNet = null
          }
          hostTimers.clear()
          cardId += 1
          state = createCardFsmState(nowMs)
          if (alertNk) {
            const r = stepCardFsm(state, { type: "WaitPreviousAlert", noticeKey: alertNk }, { nowMs, randomUnit: rand(), config: CONFIG })
            state = r.state
            queue.push(...r.effects)
            tasks.push({ cardId, atMs: nowMs + 50, kind: "previous_alert" })
          } else if (busy) {
            // Fresh replacement card registered by phone immediately flushes current busy state.
            const r = stepCardFsm(state, { type: "Schedule", urgent: true }, { nowMs, randomUnit: rand(), config: CONFIG })
            state = r.state
            queue.push(...r.effects)
          }
          break
        }
        case "FallbackNotice":
          recordFallback(eff.noticeKey)
          break
        case "CheckReassert": {
          forceUrgentNext = true
          const r = stepCardFsm(state, { type: "Schedule", urgent: true, reassert: true }, { nowMs, randomUnit: rand(), config: CONFIG })
          state = r.state
          queue.push(...r.effects)
          break
        }
        case "InflightSettled":
          break
      }
    }

    // Verify 1:1 sync between hostTimers and state.timers.
    for (const k of CARD_TIMER_KINDS) {
      const fsmDue = state.timers[k]
      const hostTimer = hostTimers.get(k)
      if ((fsmDue === null) !== (hostTimer === undefined)) {
        throw new Error(`seed ${seed}: host timer desync on ${k} fsm=${fsmDue} host=${hostTimer?.deadlineMs}\ntrace: ${trace.join(" | ")}`)
      }
    }
  }

  const pumpNextEvent = (limitMs: number): boolean => {
    let bestAt = limitMs + 1
    let source: "task" | "timer" | "net" | "aborted" | null = null
    let chosenTimer: { kind: CardTimerKind; gen: number } | null = null
    let taskIdx = -1
    let abortedIdx = -1

    for (let i = 0; i < tasks.length; i++) {
      if (tasks[i]!.atMs < bestAt) {
        bestAt = tasks[i]!.atMs
        source = "task"
        taskIdx = i
      }
    }
    for (const [kind, t] of hostTimers) {
      if (t.deadlineMs < bestAt) {
        bestAt = t.deadlineMs
        source = "timer"
        chosenTimer = { kind, gen: t.gen }
      }
    }
    if (activeNet && activeNet.dueAtMs < bestAt) {
      bestAt = activeNet.dueAtMs
      source = "net"
    }
    for (let i = 0; i < staleAbortedNets.length; i++) {
      if (staleAbortedNets[i]!.dueAtMs < bestAt) {
        bestAt = staleAbortedNets[i]!.dueAtMs
        source = "aborted"
        abortedIdx = i
      }
    }

    if (source === null || bestAt > limitMs) return false
    nowMs = Math.max(nowMs, bestAt)

    if (source === "task") {
      const task = tasks.splice(taskIdx, 1)[0]!
      if (task.cardId !== cardId) return true
      if (task.kind === "dispatch") {
        log(`dispatch(g=${task.gen})`)
        applyEvent({ type: "DispatchReady", gen: task.gen! })
      } else {
        log("prevAlertSettled")
        applyEvent({ type: "PreviousAlertSettled", urgentRefresh: true })
      }
      return true
    }

    if (source === "timer" && chosenTimer) {
      hostTimers.delete(chosenTimer.kind)
      log(`timer(${chosenTimer.kind})`)
      applyEvent({ type: "TimerFired", kind: chosenTimer.kind, gen: chosenTimer.gen })
      return true
    }

    if (source === "aborted") {
      const net = staleAbortedNets.splice(abortedIdx, 1)[0]!
      if (net.cardId !== cardId) return true
      log(`superseded(g=${net.gen})`)
      applyEvent({ type: "PostSuperseded", gen: net.gen })
      return true
    }

    if (source === "net" && activeNet) {
      const net = activeNet
      activeNet = null
      if (net.kind === "end") {
        log(`netEnd(g=${net.gen})`)
        if (gatewayHealthy) {
          applyEvent({ type: "PostSucceeded", gen: net.gen, event: "end", priority: 10 })
        } else {
          applyEvent({ type: "PostFailed", gen: net.gen, event: "end", error: "502", retryable: false })
        }
        return true
      }

      const frame = net.frame!
      if (!validTicket) {
        log(`netBadTicket(g=${net.gen})`)
        recordFallback(frame.noticeKey)
        applyEvent({
          type: "PostFailed",
          gen: net.gen,
          event: "update",
          error: "push failed with 410 BadDeviceToken; ticket dropped",
          retryable: false,
          stopPending: true,
          noticeKey: frame.noticeKey,
        })
        return true
      }

      if (gatewayHealthy) {
        const prevSeq = sentSeqs.at(-1) ?? 0
        if (frame.state.seq <= prevSeq) {
          throw new Error(`seed ${seed}: non-monotonic delivered seq ${frame.state.seq} <= ${prevSeq}\ntrace: ${trace.join(" | ")}`)
        }
        sentSeqs.push(frame.state.seq)
        totalDeliveries += 1
        if (net.priority === 10) priority10Times.push(nowMs)
        recordDelivery(frame.noticeKey)
        log(`netOk(s=${frame.state.seq},p=${net.priority})`)
        applyEvent({
          type: "PostSucceeded",
          gen: net.gen,
          event: "update",
          focus: frame.focus,
          priority: net.priority,
          noticeKey: frame.noticeKey,
          phase: frame.busy ? "running" : "done",
        })
        return true
      }

      // Gateway unhealthy -> choose failure mode.
      const r = rand()
      if (r < 0.35) {
        log(`netEconnreset(g=${net.gen})`)
        applyEvent({
          type: "PostFailed",
          gen: net.gen,
          event: "update",
          error: "ECONNRESET",
          retryable: true,
          noticeKey: frame.noticeKey,
        })
      } else if (r < 0.65) {
        log(`netTimeout(g=${net.gen})`)
        applyEvent({
          type: "PostFailed",
          gen: net.gen,
          event: "update",
          error: "timeout",
          retryable: true,
          noticeKey: frame.noticeKey,
        })
      } else if (r < 0.88) {
        log(`net429(g=${net.gen})`)
        applyEvent({
          type: "PostFailed",
          gen: net.gen,
          event: "update",
          error: "429",
          retryable: true,
          retryAfterMs: 1_000 + Math.floor(rand() * 4_000),
          noticeKey: frame.noticeKey,
        })
      } else {
        // BadDeviceToken clearing push ticket.
        validTicket = false
        log(`net410BadTicket(g=${net.gen})`)
        applyEvent({
          type: "PostFailed",
          gen: net.gen,
          event: "update",
          error: "push failed with 410 BadDeviceToken; ticket dropped",
          retryable: false,
          stopPending: true,
          noticeKey: frame.noticeKey,
        })
      }
      return true
    }

    return false
  }

  const advanceVirtual = (deltaMs: number) => {
    const target = nowMs + deltaMs
    while (pumpNextEvent(target)) {
      // keep draining up to target time
    }
    nowMs = Math.max(nowMs, target)
  }

  // Initial kickoff so the card begins active.
  log("init")
  applyEvent({ type: "Schedule", urgent: true })

  // Phase 1: Random fault & event interleaving storm.
  for (let i = 0; i < chaosSteps && cardAlive; i++) {
    advanceVirtual(Math.floor(rand() * 600))
    const p = rand()
    if (p < 0.28) {
      log("tool")
      applyEvent({ type: "Schedule", urgent: false })
    } else if (p < 0.44) {
      const reqId = `req-${++requestCounter}`
      const noticeKey = `sess-1:${reqId}`
      knownNotices.add(noticeKey)
      activeAlerts.add(noticeKey)
      pendingAlertFlush = { noticeKey, urgent: true, requestId: reqId }
      log(`alert(${reqId})`)
      applyEvent({ type: "Schedule", urgent: true })
      // Guard if pendingAlertFlush wasn't consumed (e.g. while waiting_previous_alert or ending):
      if (pendingAlertFlush) {
        activeAlerts.delete(pendingAlertFlush.noticeKey)
        knownNotices.delete(pendingAlertFlush.noticeKey)
        pendingAlertFlush = null
      }
    } else if (p < 0.54) {
      forceUrgentNext = true
      log("syncStale")
      applyEvent({ type: "Schedule", urgent: true, reassert: true })
      forceUrgentNext = false
    } else if (p < 0.72) {
      gatewayHealthy = rand() < 0.55
      log(`gw(${gatewayHealthy ? "up" : "down"})`)
    } else if (p < 0.8) {
      if (!validTicket) {
        validTicket = true
        log("pushRegistered")
        applyEvent({ type: "PushRegistered" })
      } else {
        log("adopt")
        applyEvent({ type: "StartAdopting", holdMs: 2_000 })
      }
    } else if (p < 0.88) {
      log("armRotate")
      applyEvent({ type: "ArmRotate", deadlineMs: nowMs + 2_000 })
    } else {
      log("watchdogHeal")
      applyEvent({ type: "WatchdogHeal" })
    }
  }

  // Phase 2: Invariant 1 (Liveness) & Invariant 4 (Priority-10 freshness under healthy gateway).
  if (cardAlive) {
    busy = true
    gatewayHealthy = true
    if (!validTicket) {
      validTicket = true
      applyEvent({ type: "PushRegistered" })
    }
    advanceVirtual(200) // settle microtasks / previous_alert if any
    applyEvent({ type: "Schedule", urgent: false })

    // Verify busy active card always has an active driver (either sending or scheduled timer).
    const hasDriver =
      state.phase === "sending" ||
      state.timers.coalesce !== null ||
      state.timers.retry !== null ||
      state.timers.heartbeat !== null ||
      state.timers.adopting !== null ||
      state.timers.grace !== null
    if (!hasDriver) {
      throw new Error(`seed ${seed}: card lost all drivers in phase=${state.phase}\ntrace: ${trace.join(" | ")}`)
    }

    const deliveredBeforeRecovery = totalDeliveries
    // Advance past worst-case backoff + inline latency (max backoff capped at 120s * 1.2 = 144s).
    advanceVirtual(150_000)
    if (totalDeliveries <= deliveredBeforeRecovery) {
      throw new Error(
        `seed ${seed}: LIVENESS VIOLATION after 150s healthy gateway; phase=${state.phase} timers=${JSON.stringify(state.timers)} lastError=${state.lastError}\ntrace: ${trace.join(" | ")}`,
      )
    }

    // Check priority-10 freshness across > sureMs + heartbeatMs quiet window.
    const countP10Before = priority10Times.length
    advanceVirtual(CONFIG.sureMs + CONFIG.heartbeatMs + 2_000)
    const p10Delta = priority10Times.length - countP10Before
    const maxGapMs = Math.max(
      0,
      ...priority10Times.slice(1).map((t, idx) => t - priority10Times[idx]!),
    )
    if (p10Delta < 1 || maxGapMs > CARD_STALE_SECONDS * 1000) {
      throw new Error(
        `seed ${seed}: PRIORITY-10 FRESHNESS VIOLATION p10Delta=${p10Delta} maxGapMs=${maxGapMs}\ntrace: ${trace.join(" | ")}`,
      )
    }
  }

  // Phase 3: Exercise BeginEnd on even seeds, then Clean Close & Complete Teardown (Invariant 5).
  if (cardAlive && seed % 2 === 0) {
    busy = false
    gatewayHealthy = true
    log("beginEnd")
    applyEvent({ type: "BeginEnd" })
    advanceVirtual(500)
    if (state.phase !== "closed") {
      throw new Error(`seed ${seed}: BeginEnd did not close cleanly; phase=${state.phase}\ntrace: ${trace.join(" | ")}`)
    }
  }

  log("close")
  closed = true
  applyEvent({ type: "Close" })
  advanceVirtual(10_000)

  if (hostTimers.size !== 0) {
    throw new Error(`seed ${seed}: timer leak after Close: ${[...hostTimers.keys()].join(",")}`)
  }
  if (postAfterCloseCount !== 0) {
    throw new Error(`seed ${seed}: emitted ${postAfterCloseCount} outbound requests after Close`)
  }

  // Invariant 3: Alert completeness — every known alerting notice was settled exactly once (delivered or fallback).
  for (const key of knownNotices) {
    const total = (noticeDeliveries.get(key) ?? 0) + (noticeFallbacks.get(key) ?? 0)
    if (total !== 1) {
      throw new Error(
        `seed ${seed}: alert notice ${key} resolved ${total} times (deliveries=${noticeDeliveries.get(key) ?? 0}, fallbacks=${noticeFallbacks.get(key) ?? 0})\ntrace: ${trace.join(" | ")}`,
      )
    }
  }

  return { stepDurationsMs }
}

describe("LiveCardFSM deterministic simulation fuzz suite (DST)", () => {
  const seeds = Number(process.env.RUDDER_SIM_SEEDS ?? 500)

  test(`${seeds} deterministic seeds preserve liveness, mutual exclusion, alert completeness, monotonicity, and clean close`, () => {
    const allSteps: number[] = []
    for (let seed = 1; seed <= seeds; seed++) {
      const { stepDurationsMs } = runSimulationSeed(seed, 220)
      for (const dt of stepDurationsMs) allSteps.push(dt)
    }
    allSteps.sort((a, b) => a - b)
    const p99 = allSteps[Math.min(allSteps.length - 1, Math.floor(allSteps.length * 0.99))] ?? 0
    expect(p99).toBeLessThan(0.5)
  })
})
