import { describe, expect, test } from "bun:test"
import { LiveCardNotifier, type LiveCardOptions } from "../live-card"
import { Store } from "../store"
import {
  type CardFsmConfig,
  type CardFsmState,
  checkCardInvariants,
  createCardFsmState,
  stepCardFsm,
} from "./fsm"
import { CARD_HEARTBEAT_MS, CARD_RETRY_MS, CARD_SURE_MS, REASSERT_MS } from "./model"

type PerfPayload = {
  seq: number
  tag: string
}

class InspectableLiveCardNotifier extends LiveCardNotifier {
  constructor(store: Store, options: LiveCardOptions) {
    super(store, options)
  }

  timerCount(): number {
    return this.activeTimerCount()
  }

  snapshots() {
    return this.cardPhaseSnapshot()
  }
}

function hexKey(index: number): string {
  return index.toString(16).padStart(2, "0").repeat(32)
}

function hexToken(prefixHex: string, index: number): string {
  return `${prefixHex}${index.toString(16).padStart(2, "0")}`.padEnd(64, "a")
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting after ${timeoutMs}ms`)
    }
    await Bun.sleep(5)
  }
}

const FSM_PERF_CONFIG: CardFsmConfig = {
  coalesceMs: 100,
  minStepIntervalMs: 250,
  heartbeatMs: CARD_HEARTBEAT_MS,
  sureMs: CARD_SURE_MS,
  retryMs: CARD_RETRY_MS,
  reassertMs: REASSERT_MS,
}

describe("LiveCard Phase A concurrency, step budget, and close safety", () => {
  test("20 cards x 10 sessions x 1,000 events keep stepCardFsm P99 under 0.5 ms with invariant integrity", () => {
    const deviceCount = 20
    const sessionCount = 10
    const eventsPerCard = 1000
    const cards: CardFsmState<PerfPayload>[] = Array.from({ length: deviceCount }, (_, i) =>
      createCardFsmState<PerfPayload>(1_800_000_000_000 + i),
    )

    // Warm up JIT across a few transitions before measuring step durations.
    for (let w = 0; w < 200; w++) {
      const warmup = createCardFsmState<PerfPayload>(1_800_000_000_000 + w)
      stepCardFsm(
        warmup,
        { type: "Schedule", urgent: false, reassert: false },
        { nowMs: 1_800_000_000_000 + w, randomUnit: 0.5, config: FSM_PERF_CONFIG },
      )
    }

    const durationsMs: number[] = []
    const postOkCounts = new Array<number>(deviceCount).fill(0)
    let nowMs = 1_800_000_100_000
    let seqCounter = 1

    for (let e = 0; e < eventsPerCard; e++) {
      const sessionIdx = e % sessionCount
      const urgent = e % 17 === 0
      for (let d = 0; d < deviceCount; d++) {
        nowMs += 20
        const card = cards[d]!
        const t0 = performance.now()
        let current = card
        const step = (event: Parameters<typeof stepCardFsm<PerfPayload>>[1]) => {
          const out = stepCardFsm(current, event, { nowMs, randomUnit: ((e + d) % 97) / 100, config: FSM_PERF_CONFIG })
          current = out.state
          checkCardInvariants(current)
          return out.effects
        }

        const schedEffects = [
          ...step({ type: "ArmHeartbeat", busy: true }),
          ...step({ type: "Schedule", urgent, reassert: false }),
        ]
        if (!schedEffects.some((fx) => fx.type === "FlushNeeded") && current.timers.coalesce !== null) {
          step({ type: "TimerFired", kind: "coalesce", gen: current.gen })
        }

        const needsFlush = current.phase === "idle" || current.phase === "backoff"
        if (needsFlush) {
          let failTransient = (e + d) % 23 === 0
          const queue = [
            ...step({
              type: "EnqueueFrame",
              frame: {
                state: { seq: seqCounter++, tag: `s${sessionIdx}-e${e}` },
                forceSure: urgent,
                kind: undefined,
                noticeKey: undefined,
                focus: `session-${sessionIdx}`,
                gen: current.gen,
                busy: true,
                urgent,
                cutShort: urgent,
                breakRetry: urgent,
              },
            }),
          ]

          while (queue.length > 0) {
            const effect = queue.shift()!
            if (effect.type === "ScheduleDispatch") {
              queue.push(...step({ type: "DispatchReady", gen: effect.gen }))
            } else if (effect.type === "SendUpdate") {
              if (failTransient) {
                failTransient = false
                step({
                  type: "PostFailed",
                  gen: effect.gen,
                  event: "update",
                  error: "gateway 502",
                  retryable: true,
                })
                queue.push(...step({ type: "TimerFired", kind: "retry", gen: current.gen }))
              } else {
                step({
                  type: "PostSucceeded",
                  gen: effect.gen,
                  event: "update",
                  focus: effect.frame.focus,
                  priority: effect.priority,
                  phase: "running",
                  liveGone: false,
                })
                postOkCounts[d] = (postOkCounts[d] ?? 0) + 1
              }
            }
          }
        } else if (e % 11 === 0) {
          step({ type: "WatchdogHeal" })
        }

        durationsMs.push(performance.now() - t0)
        cards[d] = current
      }
    }

    durationsMs.sort((a, b) => a - b)
    const p99Index = Math.min(durationsMs.length - 1, Math.floor(durationsMs.length * 0.99))
    const p99Ms = durationsMs[p99Index]!
    expect(p99Ms).toBeLessThan(0.5)
    for (let d = 0; d < deviceCount; d++) {
      expect(postOkCounts[d]).toBeGreaterThanOrEqual(200)
      expect(cards[d]!.lastPushAt).toBeGreaterThan(1_800_000_000_000)
    }
  })

  test("20 mixed iOS/Android devices x 10 sessions x 1,000 events progress seq cleanly under LiveCardNotifier", async () => {
    const store = new Store(":memory:")
    const deviceCount = 20
    const sessionCount = 10
    const eventCount = 1000
    const pushCountByToken = new Map<string, number>()
    const seqHistoryByToken = new Map<string, number[]>()
    const androidUpdatedAtByToken = new Map<string, number[]>()
    const iosUpdatedAtByToken = new Map<string, number[]>()
    const androidGlobalUpdatedAt: number[] = []
    const iosTokens = new Set<string>()
    const androidTokens = new Set<string>()

    const fetchGateway = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        token: string
        event: "update" | "end"
        contentState: { seq?: number; updatedAt?: unknown }
      }
      if (body.event === "update") {
        pushCountByToken.set(body.token, (pushCountByToken.get(body.token) ?? 0) + 1)
        const list = seqHistoryByToken.get(body.token) ?? []
        if (typeof body.contentState.seq === "number") list.push(body.contentState.seq)
        seqHistoryByToken.set(body.token, list)
        if (androidTokens.has(body.token) && typeof body.contentState.updatedAt === "number") {
          const stamps = androidUpdatedAtByToken.get(body.token) ?? []
          stamps.push(body.contentState.updatedAt)
          androidUpdatedAtByToken.set(body.token, stamps)
          androidGlobalUpdatedAt.push(body.contentState.updatedAt)
        } else if (iosTokens.has(body.token) && typeof body.contentState.updatedAt === "number") {
          const stamps = iosUpdatedAtByToken.get(body.token) ?? []
          stamps.push(body.contentState.updatedAt)
          iosUpdatedAtByToken.set(body.token, stamps)
        }
      }
      return new Response("{}")
    }) as typeof fetch

    const card = new InspectableLiveCardNotifier(store, {
      gateway: "https://push.example",
      fetch: fetchGateway,
      coalesceMs: 2,
      minStepIntervalMs: 2,
      heartbeatMs: 500,
      sureMs: 500,
      retryMs: 20,
      reassertMs: 500,
      watchdogIntervalMs: 60_000,
      log: () => {},
    })

    try {
      const tokens: string[] = []
      for (let i = 0; i < deviceCount; i++) {
        const deviceKey = hexKey(i + 1)
        const isAndroid = i % 2 === 1
        const token = hexToken(isAndroid ? "a0" : "10", i + 1)
        tokens.push(token)
        if (isAndroid) androidTokens.add(token)
        else iosTokens.add(token)

        store.putDevice({
          id: `dev-${i}`,
          session_key: deviceKey,
          name: isAndroid ? `Android-${i}` : `iPhone-${i}`,
          created_at: 1,
          push_token: `ticket-dev-${i}-aaaaaaaaaa`,
        })
        if (isAndroid) store.setDevicePushPlatform(deviceKey, "android")

        card.register({
          activityId: `${isAndroid ? "android" : "ios"}-${i}`,
          pushToken: token,
          keepSeconds: 600,
          locale: i % 3 === 0 ? "zh" : "en",
          deviceKey,
        })
      }

      const sessions = Array.from({ length: sessionCount }, (_, s) => `perf-session-${s}`)
      for (const sessionId of sessions) {
        card.turnStarted(sessionId, `Task ${sessionId}`)
        card.status(sessionId, "running")
      }

      for (let step = 0; step < eventCount; step++) {
        const sessionId = sessions[step % sessionCount]!
        const toolId = `tool-${step}`
        const mod = step % 5
        if (mod === 0) {
          card.tool(sessionId, { id: toolId, tool: "Bash", title: `Run step ${step}`, kind: "execute", status: "running" })
        } else if (mod === 1) {
          card.tool(sessionId, {
            id: `tool-${step - 1}`,
            tool: "Bash",
            title: `Run step ${step - 1}`,
            kind: "execute",
            status: "completed",
          })
        } else if (mod === 2) {
          card.plan(sessionId, [
            { content: `Step ${step}`, status: "in_progress" },
            { content: `Step ${step + 1}`, status: "pending" },
          ])
        } else if (mod === 3) {
          const reqId = `req-${step}`
          card.armPermission(sessionId, { id: reqId, tool: "Bash", detail: `cmd ${step}`, kind: "execute" }, () => {})
          card.status(sessionId, "waiting")
          card.settle(sessionId, reqId)
          card.status(sessionId, "running")
        } else {
          card.tool(sessionId, { id: `read-${step}`, tool: "Read", title: `Read file ${step}`, kind: "read", status: "running" })
        }
        if (step % 50 === 49) await Bun.sleep(4)
      }

      await waitFor(() => tokens.every((t) => (pushCountByToken.get(t) ?? 0) >= 2))

      for (const token of tokens) {
        const pushes = pushCountByToken.get(token) ?? 0
        expect(pushes).toBeGreaterThanOrEqual(2)
        const seqs = seqHistoryByToken.get(token) ?? []
        expect(seqs.length).toBeGreaterThanOrEqual(2)
        for (let k = 1; k < seqs.length; k++) {
          expect(seqs[k]!).toBeGreaterThan(seqs[k - 1]!)
        }
        if (androidTokens.has(token)) {
          const stamps = androidUpdatedAtByToken.get(token) ?? []
          expect(stamps.length).toBeGreaterThanOrEqual(2)
          for (let k = 1; k < stamps.length; k++) expect(stamps[k]!).toBeGreaterThan(stamps[k - 1]!)
        } else {
          expect((iosUpdatedAtByToken.get(token) ?? []).length).toBeGreaterThanOrEqual(2)
        }
      }
      expect(androidGlobalUpdatedAt.length).toBeGreaterThanOrEqual(20)
      for (let k = 1; k < androidGlobalUpdatedAt.length; k++) {
        expect(androidGlobalUpdatedAt[k]!).toBeGreaterThan(androidGlobalUpdatedAt[k - 1]!)
      }
    } finally {
      await card.abandonAll()
      expect(card.timerCount()).toBe(0)
      store.db.close()
    }
  })

  test("close-race safety: close + db.close with 20 held fetches, plain ECONNRESET retries, backoff, and active watchdog", async () => {
    const unhandled: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => unhandled.push(reason)
    const onUncaughtException = (error: unknown) => unhandled.push(error)
    process.on("unhandledRejection", onUnhandledRejection)
    process.on("uncaughtException", onUncaughtException)

    const store = new Store(":memory:")
    const logs: string[] = []
    const heldHandles: Array<{ resolve: (res: Response) => void; reject: (err: Error) => void; kind: number }> = []
    const resetAttempts = new Map<string, number>()
    const backoffTokens = new Set<string>()
    const resetTokens = new Set<string>()
    const heldTokens = new Set<string>()

    let clock = 1_800_000_000_000
    const fetchGateway = ((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { token: string }
      if (resetTokens.has(body.token)) {
        const nextAttempt = (resetAttempts.get(body.token) ?? 0) + 1
        resetAttempts.set(body.token, nextAttempt)
        return Promise.reject(new Error("ECONNRESET"))
      }
      if (backoffTokens.has(body.token)) {
        return Promise.resolve(new Response(JSON.stringify({ error: "unavailable" }), { status: 500 }))
      }
      if (heldTokens.has(body.token)) {
        return new Promise<Response>((resolve, reject) => {
          heldHandles.push({ resolve, reject, kind: heldHandles.length })
        })
      }
      return Promise.resolve(new Response("{}"))
    }) as typeof fetch

    const card = new InspectableLiveCardNotifier(store, {
      gateway: "https://push.example",
      fetch: fetchGateway,
      coalesceMs: 1,
      minStepIntervalMs: 1,
      retryMs: 120,
      plainResetRetryDelayMs: 120,
      inlineRetryDelayMs: 120,
      heartbeatMs: 100,
      sureMs: 100,
      reassertMs: 100,
      watchdogIntervalMs: 15,
      now: () => clock,
      log: (line) => logs.push(line),
    })

    try {
      card.turnStarted("close-race-session", "Stress test close")
      card.status("close-race-session", "running")

      const registerDevice = (idx: number, role: "held" | "reset" | "backoff") => {
        const deviceKey = hexKey(idx + 1)
        const token = hexToken(role === "held" ? "b0" : role === "reset" ? "c0" : "d0", idx + 1)
        if (role === "held") heldTokens.add(token)
        else if (role === "reset") resetTokens.add(token)
        else backoffTokens.add(token)

        store.putDevice({
          id: `race-${idx}`,
          session_key: deviceKey,
          name: `Race-${idx}`,
          created_at: clock,
          push_token: `ticket-race-${idx}-aaaaaaaaaa`,
        })
        card.register({
          activityId: `race-act-${idx}`,
          pushToken: token,
          keepSeconds: 600,
          locale: "en",
          deviceKey,
          startedAt: clock,
        })
      }

      for (let i = 0; i < 20; i++) registerDevice(i, "held")
      for (let i = 20; i < 22; i++) registerDevice(i, "reset")
      for (let i = 22; i < 24; i++) registerDevice(i, "backoff")

      await waitFor(
        () =>
          heldHandles.length === 20 &&
          [...resetTokens].every((t) => (resetAttempts.get(t) ?? 0) === 1) &&
          card.snapshots().filter((s) => s.fsm.phase === "backoff").length === 2,
      )

      // Allow at least one active 15ms watchdog sweep while cards are in-flight/sleeping/backed-off,
      // while staying well inside the 120ms reset sleep & retry timers.
      await Bun.sleep(25)
      clock += 25
      expect(card.timerCount()).toBeGreaterThanOrEqual(3)

      // Close notifier and underlying SQLite database while all 24 fetches/retries/timers are live.
      card.close()
      store.db.close()
      expect(card.timerCount()).toBe(0)

      // Release all 20 held fetches AFTER db.close() with mixed outcomes.
      for (const handle of heldHandles) {
        if (handle.kind % 3 === 0) handle.resolve(new Response("{}"))
        else if (handle.kind % 3 === 1) handle.resolve(new Response("{}", { status: 500 }))
        else handle.reject(new Error("ECONNRESET"))
      }

      // Wait longer than retryMs / plainResetRetryDelayMs / watchdogIntervalMs to catch any leaked timers.
      await Bun.sleep(150)

      expect(card.timerCount()).toBe(0)
      for (const token of resetTokens) {
        expect(resetAttempts.get(token)).toBe(1)
      }
      const closedDbLogs = logs.filter((line) => /sqlite|closed|cannot use/i.test(line))
      expect(closedDbLogs).toEqual([])
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandledRejection)
      process.off("uncaughtException", onUncaughtException)
      card.close()
      try {
        store.db.close()
      } catch {
        // Already closed during stress assertion.
      }
    }
  })
})
