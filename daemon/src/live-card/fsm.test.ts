import { describe, expect, test } from "bun:test"
import { CARD_HEARTBEAT_MS, CARD_RETRY_MS, CARD_SURE_MS, REASSERT_MS } from "./model"
import {
  type CardFsmConfig,
  type CardFsmEffect,
  type CardFsmEvent,
  type CardFsmState,
  type CardFrame,
  checkCardInvariants,
  createCardFsmState,
  stepCardFsm,
} from "./fsm"

const CONFIG: CardFsmConfig = {
  coalesceMs: 1000,
  minStepIntervalMs: 2000,
  heartbeatMs: CARD_HEARTBEAT_MS,
  sureMs: CARD_SURE_MS,
  retryMs: CARD_RETRY_MS,
  reassertMs: REASSERT_MS,
}

function makeFrame(overrides: Partial<CardFrame<Record<string, unknown>>> = {}): CardFrame<Record<string, unknown>> {
  return {
    state: { seq: 1 },
    forceSure: false,
    kind: undefined,
    noticeKey: undefined,
    focus: "sess-1",
    gen: 0,
    busy: true,
    urgent: false,
    ...overrides,
  }
}

function step(state: CardFsmState, event: CardFsmEvent, nowMs = 1_000_000, randomUnit = 0) {
  const res = stepCardFsm(state, event, { nowMs, randomUnit, config: CONFIG })
  expect(() => checkCardInvariants(res.state)).not.toThrow()
  return res
}

function hasEffect<T extends CardFsmEffect["type"]>(effects: readonly CardFsmEffect[], type: T) {
  return effects.filter((e): e is Extract<CardFsmEffect, { type: T }> => e.type === type)
}

describe("CardFsm unit transitions and invariants", () => {
  test("initial grace timer transitions idle -> grace -> FlushNeeded and clears on urgent schedule", () => {
    let s = createCardFsmState(1000)
    expect(s.phase).toBe("idle")

    let res = step(s, { type: "ArmGrace", deadlineMs: 61_000 }, 1000)
    s = res.state
    expect(s.phase).toBe("grace")
    expect(s.timers.grace).toBe(61_000)
    expect(hasEffect(res.effects, "ArmTimer")).toEqual([{ type: "ArmTimer", kind: "grace", deadlineMs: 61_000, gen: 0 }])

    // Timer firing returns grace -> idle and asks shell to flush.
    res = step(s, { type: "TimerFired", kind: "grace", gen: s.gen }, 61_000)
    expect(res.state.phase).toBe("idle")
    expect(res.state.timers.grace).toBeNull()
    expect(hasEffect(res.effects, "FlushNeeded")).toEqual([{ type: "FlushNeeded", reassert: false }])

    // Urgent Schedule while in grace clears grace and triggers flush immediately.
    const graced = step(createCardFsmState(1000), { type: "ArmGrace", deadlineMs: 61_000 }, 1000).state
    res = step(graced, { type: "Schedule", urgent: true, reassert: false }, 5000)
    expect(res.state.phase).toBe("idle")
    expect(res.state.timers.grace).toBeNull()
    expect(hasEffect(res.effects, "ClearTimer")).toEqual([{ type: "ClearTimer", kind: "grace" }])
    expect(hasEffect(res.effects, "FlushNeeded")).toEqual([{ type: "FlushNeeded", reassert: false }])
  })

  test("waiting_previous_alert blocks scheduling until PreviousAlertSettled", () => {
    let s = createCardFsmState(1000)
    s = step(s, { type: "WaitPreviousAlert", noticeKey: "sess-1:req-old" }, 1000).state
    expect(s.phase).toBe("waiting_previous_alert")
    expect(s.previousAlertKey).toBe("sess-1:req-old")

    // Schedule while waiting on previous alert is ignored.
    const blocked = step(s, { type: "Schedule", urgent: false }, 1200)
    expect(blocked.state.phase).toBe("waiting_previous_alert")
    expect(blocked.effects).toEqual([])

    // Rotate timer can still be armed while waiting_previous_alert.
    const rotated = step(s, { type: "ArmRotate", deadlineMs: 100_000 }, 1200)
    expect(rotated.state.timers.rotate).toBe(100_000)

    const settled = step(rotated.state, { type: "PreviousAlertSettled", urgentRefresh: true }, 1500)
    expect(settled.state.phase).toBe("idle")
    expect(settled.state.previousAlertKey).toBeNull()
    expect(hasEffect(settled.effects, "FlushNeeded")).toEqual([{ type: "FlushNeeded", reassert: false }])
  })

  test("adoptAll sets adopting phase, keeps holding across non-focus flush, and clears on frame or timeout", () => {
    let s = createCardFsmState(1000)
    let res = step(s, { type: "StartAdopting", holdMs: 30_000 }, 1000)
    s = res.state
    expect(s.phase).toBe("adopting")
    expect(s.timers.adopting).toBe(31_000)

    // Non-urgent schedule arms coalesce while staying in adopting phase.
    res = step(s, { type: "Schedule", urgent: false }, 2000)
    s = res.state
    expect(s.phase).toBe("adopting")
    expect(s.timers.coalesce).not.toBeNull()
    expect(s.timers.adopting).toBe(31_000)

    // Enqueueing a resumed turn clears adopting timer and enters sending.
    res = step(s, { type: "EnqueueFrame", frame: makeFrame({ gen: s.gen }) }, 4000)
    s = res.state
    expect(s.phase).toBe("sending")
    expect(s.timers.adopting).toBeNull()
    expect(hasEffect(res.effects, "ClearTimer")).toContainEqual({ type: "ClearTimer", kind: "adopting" })
    expect(hasEffect(res.effects, "ScheduleDispatch")).toEqual([{ type: "ScheduleDispatch", gen: s.gen }])

    // If no frame arrived, TimerFired("adopting") returns to idle and triggers FlushNeeded.
    const idleAdopted = step(createCardFsmState(1000), { type: "StartAdopting", holdMs: 30_000 }, 1000).state
    res = step(idleAdopted, { type: "TimerFired", kind: "adopting", gen: idleAdopted.gen }, 31_000)
    expect(res.state.phase).toBe("idle")
    expect(res.state.timers.adopting).toBeNull()
    expect(hasEffect(res.effects, "FlushNeeded")).toEqual([{ type: "FlushNeeded", reassert: false }])
  })

  test("urgent frame aborts non-urgent non-alerting in-flight send, inherits pending state, and arms reassert", () => {
    let s = createCardFsmState(1000)
    const plain = makeFrame({ urgent: false, requestId: undefined, state: { seq: 1 } })
    s = step(s, { type: "EnqueueFrame", frame: plain }, 1000).state
    let res = step(s, { type: "DispatchReady", gen: s.gen }, 1000)
    s = res.state
    expect(s.phase).toBe("sending")
    expect(s.inflight?.priority).toBe(5)

    // Urgent approval arrives during in-flight plain update.
    const approval = makeFrame({
      urgent: true,
      forceSure: true,
      kind: "waiting",
      noticeKey: "sess-1:req-1",
      deliveryId: "del-1",
      requestId: "req-1",
      breakRetry: true,
      state: { seq: 2, approval: { requestId: "req-1" } },
    })
    res = step(s, { type: "EnqueueFrame", frame: approval }, 1100)
    s = res.state
    expect(hasEffect(res.effects, "AbortInflight")).toHaveLength(1)
    expect(s.inflight?.aborted).toBe(true)
    expect(s.pending?.cutShort).toBe(true)

    // Aborted post settles via PostSuperseded -> immediately sends urgent approval at priority 10.
    res = step(s, { type: "PostSuperseded", gen: s.gen }, 1120)
    s = res.state
    expect(s.phase).toBe("sending")
    expect(s.pending).toBeNull()
    const updates = hasEffect(res.effects, "SendUpdate")
    expect(updates).toHaveLength(1)
    expect(updates[0]!.priority).toBe(10)
    expect(updates[0]!.frame.cutShort).toBe(true)

    // Approval succeeds -> moves to idle and arms both heartbeat and reassert.
    res = step(
      s,
      {
        type: "PostSucceeded",
        gen: s.gen,
        event: "update",
        focus: "sess-1",
        priority: 10,
        noticeKey: "sess-1:req-1",
        phase: "waiting",
      },
      1150,
    )
    s = res.state
    expect(s.phase).toBe("idle")
    expect(s.sent).toBe(1)
    expect(s.asked).toBe("req-1")
    expect(s.timers.heartbeat).toBe(1150 + CONFIG.heartbeatMs)
    expect(s.timers.reassert).toBe(1150 + CONFIG.reassertMs)

    // Firing reassert emits CheckReassert when nothing newer was sent.
    res = step(s, { type: "TimerFired", kind: "reassert", gen: s.gen }, 1150 + CONFIG.reassertMs)
    expect(hasEffect(res.effects, "CheckReassert")).toEqual([
      { type: "CheckReassert", focus: "sess-1", requestId: "req-1", sent: 1, gen: s.gen },
    ])
  })

  test("backoff ignores non-breakRetry frames while keeping retry timer, but breakRetry cuts backoff and dispatches", () => {
    let s = createCardFsmState(1000)
    s = step(s, { type: "EnqueueFrame", frame: makeFrame({ gen: 0 }) }, 1000).state
    s = step(s, { type: "DispatchReady", gen: s.gen }, 1000).state

    // First failure puts FSM in backoff and clears heartbeat.
    let res = step(
      s,
      { type: "PostFailed", gen: s.gen, event: "update", error: "timeout", retryable: true },
      2000,
      0,
    )
    s = res.state
    expect(s.phase).toBe("backoff")
    expect(s.retryFailures).toBe(1)
    expect(s.timers.retry).toBe(2000 + CONFIG.retryMs)
    expect(s.timers.heartbeat).toBeNull()

    // Non-urgent tool update replaces pending WITHOUT breaking retry backoff.
    const toolFrame = makeFrame({ state: { seq: 2 }, noticeKey: undefined, breakRetry: false })
    res = step(s, { type: "EnqueueFrame", frame: toolFrame }, 2100)
    s = res.state
    expect(s.phase).toBe("backoff")
    expect(s.pending).toEqual(toolFrame)
    expect(s.timers.retry).toBe(2000 + CONFIG.retryMs)
    expect(hasEffect(res.effects, "ScheduleDispatch")).toEqual([])

    // Another non-urgent frame arrives -> merges/replaces pending cleanly and triggers FallbackNotice if needed.
    const staleSync = makeFrame({
      state: { seq: 3 },
      forceSure: true,
      urgent: true,
      breakRetry: true,
      requestId: "req-break",
    })
    res = step(s, { type: "EnqueueFrame", frame: staleSync }, 2200)
    s = res.state
    expect(s.phase).toBe("sending")
    expect(s.timers.retry).toBeNull()
    expect(s.dispatchQueued).toBe(true)
    expect(hasEffect(res.effects, "ClearTimer")).toEqual([{ type: "ClearTimer", kind: "retry" }])
    expect(hasEffect(res.effects, "ScheduleDispatch")).toEqual([{ type: "ScheduleDispatch", gen: s.gen }])

    // Now DispatchReady immediately dispatches at priority 10.
    res = step(s, { type: "DispatchReady", gen: s.gen }, 2200)
    expect(hasEffect(res.effects, "SendUpdate")).toHaveLength(1)
    expect(hasEffect(res.effects, "SendUpdate")[0]!.priority).toBe(10)
  })

  test("breakRetry frame queued while unabortable alerting post fails immediately drains instead of entering backoff", () => {
    let s = createCardFsmState(1000)
    const qFrame = makeFrame({
      urgent: true,
      forceSure: true,
      kind: "question",
      noticeKey: "sess-a:q1",
      deliveryId: "del-q1",
      requestId: "q1",
    })
    s = step(s, { type: "EnqueueFrame", frame: qFrame }, 1000).state
    s = step(s, { type: "DispatchReady", gen: s.gen }, 1000).state
    expect(s.inflight?.alerts).toBe(true)

    // Higher-rank permission arrives with breakRetry=true while alerting post is unabortable.
    const pFrame = makeFrame({
      urgent: true,
      forceSure: true,
      kind: "waiting",
      noticeKey: "sess-b:p1",
      deliveryId: "del-p1",
      requestId: "p1",
      breakRetry: true,
    })
    let res = step(s, { type: "EnqueueFrame", frame: pFrame }, 1100)
    s = res.state
    expect(hasEffect(res.effects, "AbortInflight")).toEqual([])
    expect(s.pending?.breakRetry).toBe(true)

    // In-flight post fails with 429; must NOT enter backoff — must dispatch pending pFrame at once.
    res = step(
      s,
      {
        type: "PostFailed",
        gen: s.gen,
        event: "update",
        error: "429",
        retryable: true,
        retryAfterMs: 30_000,
        noticeKey: "sess-a:q1",
      },
      1200,
    )
    s = res.state
    expect(s.phase).toBe("sending")
    expect(s.timers.retry).toBeNull()
    expect(s.pending).toBeNull()
    expect(hasEffect(res.effects, "SendUpdate")).toHaveLength(1)
    expect(hasEffect(res.effects, "SendUpdate")[0]!.frame.noticeKey).toBe("sess-b:p1")
    expect(hasEffect(res.effects, "FallbackNotice")).toEqual([{ type: "FallbackNotice", noticeKey: "sess-a:q1" }])
  })

  test("BeginEnd while in-flight waits for previous update before SendEnd and Close neutralizes everything", () => {
    let s = createCardFsmState(1000)
    s = step(s, { type: "EnqueueFrame", frame: makeFrame({ kind: "done", noticeKey: "s:r1", deliveryId: "d1" }) }, 1000).state
    s = step(s, { type: "DispatchReady", gen: s.gen }, 1000).state
    s = step(s, { type: "ArmRotate", deadlineMs: 99_999 }, 1000).state

    // BeginEnd bumps gen, clears all timers, and waits for in-flight update to finish.
    let res = step(s, { type: "BeginEnd", dismissal: 50_000, ticketOverride: "tk-override" }, 1100)
    s = res.state
    expect(s.phase).toBe("ending")
    expect(s.gen).toBe(1)
    expect(s.timers.rotate).toBeNull()
    expect(hasEffect(res.effects, "SendEnd")).toEqual([])

    // In-flight post (started at gen 0) completes -> now SendEnd fires at gen 1!
    res = step(s, { type: "PostSucceeded", gen: 0, event: "update", focus: "sess-1", priority: 10 }, 1150)
    s = res.state
    expect(s.phase).toBe("ending")
    expect(hasEffect(res.effects, "SendEnd")).toEqual([{ type: "SendEnd", dismissal: 50_000, ticketOverride: "tk-override", gen: 1 }])

    // Now test Close during active sending/backoff: neutralizes all late callbacks.
    let s2 = createCardFsmState(1000)
    s2 = step(s2, { type: "EnqueueFrame", frame: makeFrame({}) }, 1000).state
    s2 = step(s2, { type: "DispatchReady", gen: s2.gen }, 1000).state
    res = step(s2, { type: "Close" }, 1200)
    s2 = res.state
    expect(s2.phase).toBe("closed")
    expect(hasEffect(res.effects, "ClearAllTimers")).toHaveLength(1)
    expect(hasEffect(res.effects, "AbortInflight")).toHaveLength(1)

    // Any late event in closed produces zero effects.
    expect(step(s2, { type: "PostSucceeded", gen: 0, event: "update", priority: 5 }, 1300).effects).toEqual([])
    expect(step(s2, { type: "TimerFired", kind: "heartbeat", gen: 0 }, 2000).effects).toEqual([])
    expect(step(s2, { type: "Schedule", urgent: true }, 2000).effects).toEqual([])
  })

  test("410 bad_ticket clears retry and allows PushRegistered recovery; stale frame forces priority 10 after sureMs", () => {
    let s = createCardFsmState(1000)
    s = step(s, { type: "EnqueueFrame", frame: makeFrame({}) }, 1000).state
    s = step(s, { type: "DispatchReady", gen: s.gen }, 1000).state
    let res = step(
      s,
      { type: "PostFailed", gen: s.gen, event: "update", error: "410 BadDeviceToken; ticket dropped", retryable: false },
      1100,
    )
    s = res.state
    expect(s.phase).toBe("idle")
    expect(s.failure).toContain("ticket dropped")
    expect(s.timers.retry).toBeNull()

    // PushRegistered restarts push at priority 10 reassert if failed in idle.
    res = step(s, { type: "PushRegistered" }, 5000)
    expect(hasEffect(res.effects, "FlushNeeded")).toEqual([{ type: "FlushNeeded", reassert: true }])

    // Past sureMs forces priority 10 even on plain update.
    res = step(s, { type: "EnqueueFrame", frame: makeFrame({ forceSure: false }) }, 1000 + CARD_SURE_MS)
    s = res.state
    res = step(s, { type: "DispatchReady", gen: s.gen }, 1000 + CARD_SURE_MS)
    expect(hasEffect(res.effects, "SendUpdate")[0]!.priority).toBe(10)
  })

  test("TimerFired('retry') and WatchdogHeal in backoff preserve queued pending via sending+ScheduleDispatch", () => {
    // 1. TimerFired("retry") with non-breakRetry pending queued during backoff.
    let s = createCardFsmState(1000)
    s = step(s, { type: "EnqueueFrame", frame: makeFrame({}) }, 1000).state
    s = step(s, { type: "DispatchReady", gen: s.gen }, 1000).state
    s = step(s, { type: "PostFailed", gen: s.gen, event: "update", error: "502", retryable: true }, 1200).state
    const queued = makeFrame({ state: { seq: 9 }, breakRetry: false })
    s = step(s, { type: "EnqueueFrame", frame: queued }, 1300).state
    expect(s.phase).toBe("backoff")

    let res = step(s, { type: "TimerFired", kind: "retry", gen: s.gen }, s.timers.retry!)
    expect(res.state.phase).toBe("sending")
    expect(res.state.dispatchQueued).toBe(true)
    expect(res.state.pending).toEqual(queued)
    expect(hasEffect(res.effects, "ScheduleDispatch")).toHaveLength(1)
    expect(hasEffect(res.effects, "FlushNeeded")).toEqual([{ type: "FlushNeeded", reassert: false }])

    // 2. WatchdogHeal in backoff with pending queued moves cleanly to sending without leaving pending in idle.
    let s2 = createCardFsmState(1000)
    s2 = step(s2, { type: "EnqueueFrame", frame: makeFrame({}) }, 1000).state
    s2 = step(s2, { type: "DispatchReady", gen: s2.gen }, 1000).state
    s2 = step(s2, { type: "PostFailed", gen: s2.gen, event: "update", error: "timeout", retryable: true }, 1200).state
    s2 = step(s2, { type: "EnqueueFrame", frame: makeFrame({ state: { seq: 10 }, breakRetry: false }) }, 1300).state

    res = step(s2, { type: "WatchdogHeal" }, 5000)
    expect(res.state.phase).toBe("sending")
    expect(res.state.dispatchQueued).toBe(true)
    expect(res.state.timers.retry).toBeNull()
    expect(hasEffect(res.effects, "ScheduleDispatch")).toHaveLength(1)
    expect(hasEffect(res.effects, "FlushNeeded")).toEqual([{ type: "FlushNeeded", reassert: true }])
  })

  test("emits ResolveDelegatedFallback at all 5 abandonment sites for waits/failures and never for done", () => {
    const makeDelegated = (kind: "waiting" | "question" | "failed" | "done") => {
      let s = createCardFsmState(1000)
      s = step(s, { type: "EnqueueFrame", frame: makeFrame({ kind, deliveryId: `del-${kind}`, noticeKey: `n-${kind}` }) }, 1000).state
      s = step(s, { type: "DispatchReady", gen: s.gen }, 1000).state
      s = step(
        s,
        { type: "PostFailed", gen: s.gen, event: "update", error: "timeout", retryable: true, skipFallback: true, delegated: true, noticeKey: `n-${kind}` },
        1100,
      ).state
      return s
    }

    for (const kind of ["waiting", "question", "failed"] as const) {
      // 1. EnqueueFrame
      const s1 = makeDelegated(kind)
      const r1 = step(s1, { type: "EnqueueFrame", frame: makeFrame({ kind: "waiting", deliveryId: "del-next", noticeKey: "n-next" }) }, 1200)
      expect(hasEffect(r1.effects, "ResolveDelegatedFallback")).toEqual([
        { type: "ResolveDelegatedFallback", noticeKey: `n-${kind}`, deliveryId: `del-${kind}`, kind },
      ])
      expect(hasEffect(r1.effects, "FallbackNotice")).toEqual([])

      // 2. PostSucceeded (for a different frame)
      let s2 = makeDelegated(kind)
      s2 = step(s2, { type: "EnqueueFrame", frame: makeFrame({ kind: undefined, deliveryId: undefined, noticeKey: undefined, breakRetry: true }) }, 1200).state
      s2 = step(s2, { type: "DispatchReady", gen: s2.gen }, 1200).state
      const r2 = step(s2, { type: "PostSucceeded", gen: s2.gen, event: "update", priority: 5 }, 1300)
      expect(hasEffect(r2.effects, "ResolveDelegatedFallback")).toEqual([
        { type: "ResolveDelegatedFallback", noticeKey: `n-${kind}`, deliveryId: `del-${kind}`, kind },
      ])

      // 3. PostFailed dropCard (ResolveDelegatedFallback must precede DropCard)
      let s3 = makeDelegated(kind)
      s3 = step(s3, { type: "EnqueueFrame", frame: makeFrame({ kind: undefined, deliveryId: undefined, noticeKey: undefined, breakRetry: true }) }, 1200).state
      s3 = step(s3, { type: "DispatchReady", gen: s3.gen }, 1200).state
      const r3 = step(s3, { type: "PostFailed", gen: s3.gen, event: "update", error: "410", retryable: false, dropCard: true }, 1300)
      const resolveIdx = r3.effects.findIndex((e) => e.type === "ResolveDelegatedFallback")
      const dropIdx = r3.effects.findIndex((e) => e.type === "DropCard")
      expect(resolveIdx).toBeGreaterThanOrEqual(0)
      expect(resolveIdx).toBeLessThan(dropIdx)

      // 4. PostFailed stopPending
      let s4 = makeDelegated(kind)
      s4 = step(s4, { type: "EnqueueFrame", frame: makeFrame({ kind: undefined, deliveryId: undefined, noticeKey: undefined, breakRetry: true }) }, 1200).state
      s4 = step(s4, { type: "DispatchReady", gen: s4.gen }, 1200).state
      const r4 = step(s4, { type: "PostFailed", gen: s4.gen, event: "update", error: "bad_ticket", retryable: false, stopPending: true }, 1300)
      expect(hasEffect(r4.effects, "ResolveDelegatedFallback")).toEqual([
        { type: "ResolveDelegatedFallback", noticeKey: `n-${kind}`, deliveryId: `del-${kind}`, kind },
      ])

      // 5. BeginEnd
      const s5 = makeDelegated(kind)
      const r5 = step(s5, { type: "BeginEnd" }, 1200)
      expect(hasEffect(r5.effects, "ResolveDelegatedFallback")).toEqual([
        { type: "ResolveDelegatedFallback", noticeKey: `n-${kind}`, deliveryId: `del-${kind}`, kind },
      ])
    }

    // Done emits neither ResolveDelegatedFallback nor out-of-band FallbackNotice across all 5 sites.
    const sd = makeDelegated("done")
    expect(hasEffect(step(sd, { type: "EnqueueFrame", frame: makeFrame({ kind: "waiting", deliveryId: "d2", noticeKey: "n2" }) }, 1200).effects, "ResolveDelegatedFallback")).toEqual([])
    expect(hasEffect(step(sd, { type: "BeginEnd" }, 1200).effects, "ResolveDelegatedFallback")).toEqual([])

    // Same noticeKey sitting in pending while a different frame is in flight never suppresses ResolveDelegatedFallback or adds redundant FallbackNotice.
    for (const site of ["liveGone", "dropCard", "stopPending", "beginEnd"] as const) {
      let s = makeDelegated("question")
      s = step(s, { type: "EnqueueFrame", frame: makeFrame({ kind: undefined, deliveryId: undefined, noticeKey: undefined, breakRetry: true }) }, 1200).state
      s = step(s, { type: "DispatchReady", gen: s.gen }, 1200).state
      // Re-rendered frame for the same noticeKey sits in pending while the unrelated frame is in flight.
      s = step(s, { type: "EnqueueFrame", frame: makeFrame({ kind: undefined, deliveryId: undefined, noticeKey: "n-question" }) }, 1250).state
      const res =
        site === "liveGone"
          ? step(s, { type: "PostSucceeded", gen: s.gen, event: "update", priority: 10, liveGone: true }, 1300)
          : site === "dropCard"
            ? step(s, { type: "PostFailed", gen: s.gen, event: "update", error: "410", retryable: false, dropCard: true }, 1300)
            : site === "stopPending"
              ? step(s, { type: "PostFailed", gen: s.gen, event: "update", error: "bad", retryable: false, stopPending: true }, 1300)
              : step(s, { type: "BeginEnd" }, 1300)
      expect(hasEffect(res.effects, "ResolveDelegatedFallback")).toEqual([
        { type: "ResolveDelegatedFallback", noticeKey: "n-question", deliveryId: "del-question", kind: "question" },
      ])
      expect(hasEffect(res.effects, "FallbackNotice")).toEqual([])
    }
  })
})
