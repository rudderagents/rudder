import { describe, expect, test } from "bun:test"
import { SimClock } from "../testing/sim-clock"
import {
  checkRelayLinkInvariants,
  createRelayLinkFsmState,
  effectiveRelayKeepalive,
  nextRelayPingerDueAtMs,
  type RelayLinkFsmConfig,
  stepRelayLinkFsm,
} from "./link-fsm"

const DEFAULT_CONFIG: RelayLinkFsmConfig = {
  minBackoffMs: 1000,
  maxBackoffMs: 60_000,
  connectTimeoutMs: 15_000,
  pingIntervalMs: 6_000,
  silenceMs: 15_000,
}

type SimTrace = {
  finalState: string
  transitions: number
  retriesScheduled: number
  drops: number
}

function runRelayLinkSeed(seed: number, steps = 160): SimTrace {
  const clock = new SimClock({ seed, startMs: 1_700_000_000_000 })
  const fsm = createRelayLinkFsmState(DEFAULT_CONFIG)
  let connectTimerId: number | null = null
  let retryTimerId: number | null = null
  let probeTimerId: number | null = null
  let pingerGen: number | null = null
  let activeSocketGen: number | null = null
  let socketOpen = false
  let transitions = 0
  let retriesScheduled = 0
  let drops = 0

  const apply = (effects: ReturnType<typeof stepRelayLinkFsm>) => {
    for (const effect of effects) {
      switch (effect.type) {
        case "stateChanged":
          transitions += 1
          break
        case "clearConnectTimer":
          if (connectTimerId !== null) clock.cancel(connectTimerId)
          connectTimerId = null
          break
        case "clearRetryTimer":
          if (retryTimerId !== null) clock.cancel(retryTimerId)
          retryTimerId = null
          break
        case "clearProbeTimer":
          if (probeTimerId !== null) clock.cancel(probeTimerId)
          probeTimerId = null
          break
        case "stopPinger":
          pingerGen = null
          break
        case "openSocket":
          activeSocketGen = effect.gen
          socketOpen = false
          connectTimerId = clock.schedule(effect.connectTimeoutMs, () => {
            connectTimerId = null
            if (activeSocketGen !== effect.gen || socketOpen) return
            apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "connectTimeout", nowMs: clock.now(), gen: effect.gen }, clock.random()))
          })
          break
        case "closeSocket":
          if (activeSocketGen === effect.gen) {
            activeSocketGen = null
            socketOpen = false
          }
          break
        case "dropConnections":
          drops += 1
          break
        case "startPinger":
          pingerGen = effect.gen
          break
        case "armProbeTimer":
          probeTimerId = clock.schedule(effect.timeoutMs, () => {
            probeTimerId = null
            apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "probeTimeout", nowMs: clock.now(), gen: effect.gen }, clock.random()))
          })
          break
        case "scheduleRetry":
          retriesScheduled += 1
          expect(effect.delayMs).toBeGreaterThanOrEqual(1)
          expect(effect.delayMs).toBeLessThanOrEqual(DEFAULT_CONFIG.maxBackoffMs * 1.3 + 1)
          retryTimerId = clock.schedule(effect.delayMs, () => {
            retryTimerId = null
            apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "retryTimerFired", gen: effect.gen, nowMs: clock.now() }, clock.random()))
          })
          break
        case "sendPing":
        case "log":
          break
      }
    }
    expect(checkRelayLinkInvariants(fsm, DEFAULT_CONFIG)).toEqual([])
  }

  apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "start", nowMs: clock.now() }, clock.random()))

  for (let i = 0; i < steps; i++) {
    const dt = clock.randInt(50, 12_000)
    clock.advanceBy(dt)

    if (pingerGen !== null && activeSocketGen === pingerGen) {
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "tick", nowMs: clock.now(), gen: pingerGen, socketOpen }, clock.random()))
    }

    const roll = clock.randInt(0, 99)
    const gen = activeSocketGen ?? Math.max(1, fsm.generation - 1)
    if (roll < 18 && activeSocketGen !== null && !socketOpen) {
      socketOpen = true
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketOpen", nowMs: clock.now(), gen: activeSocketGen }, clock.random()))
    } else if (roll < 36 && activeSocketGen !== null && socketOpen) {
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketPong", nowMs: clock.now(), gen: activeSocketGen }, clock.random()))
    } else if (roll < 50 && activeSocketGen !== null && socketOpen) {
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketActivity", nowMs: clock.now(), gen: activeSocketGen }, clock.random()))
    } else if (roll < 62 && activeSocketGen !== null) {
      activeSocketGen = null
      socketOpen = false
      apply(
        stepRelayLinkFsm(
          fsm,
          DEFAULT_CONFIG,
          { type: "socketClosed", nowMs: clock.now(), gen, code: 1006, reason: "net drop" },
          clock.random(),
        ),
      )
    } else if (roll < 70 && activeSocketGen !== null) {
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "pingFailed", nowMs: clock.now(), gen }, clock.random()))
    } else if (roll < 78) {
      apply(
        stepRelayLinkFsm(
          fsm,
          DEFAULT_CONFIG,
          { type: "probeOrReconnect", nowMs: clock.now(), timeoutMs: 4_500, socketOpen },
          clock.random(),
        ),
      )
    } else if (roll < 84) {
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "reconnectNow", nowMs: clock.now() }, clock.random()))
    } else if (roll < 90 && fsm.state === "connecting") {
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "openFailed", errorText: "ECONNREFUSED" }, clock.random()))
    } else if (roll < 94) {
      // Inject stale generation event to prove old socket callbacks are ignored.
      const staleGen = Math.max(0, gen - 1)
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketClosed", nowMs: clock.now(), gen: staleGen, code: 1000, reason: "stale" }, clock.random()))
    } else if (roll >= 98) {
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "stop" }, clock.random()))
      expect(clock.pendingCount()).toBe(0)
      apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "start", nowMs: clock.now() }, clock.random()))
    }
  }

  apply(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "stop" }, clock.random()))
  expect(fsm.state).toBe("stopped")
  expect(clock.pendingCount()).toBe(0)
  return { finalState: fsm.state, transitions, retriesScheduled, drops }
}

describe("RelayLinkFsm deterministic simulation", () => {
  test("passes 600 randomized chaos seeds with zero invariant violations or timer leaks", () => {
    for (let seed = 1; seed <= 600; seed++) {
      const trace = runRelayLinkSeed(seed)
      expect(trace.finalState).toBe("stopped")
      expect(trace.transitions).toBeGreaterThanOrEqual(2)
    }
  })

  test("same seed replays identically", () => {
    expect(runRelayLinkSeed(4242, 120)).toEqual(runRelayLinkSeed(4242, 120))
  })

  test("silence timeout without prior inbound traffic bumps generation and ignores stale events in waiting", () => {
    const fsm = createRelayLinkFsmState(DEFAULT_CONFIG)
    stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "start" }, 0)
    const firstGen = fsm.generation
    stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketOpen", nowMs: 1_000, gen: firstGen }, 0)
    const timeoutEffects = stepRelayLinkFsm(
      fsm,
      DEFAULT_CONFIG,
      { type: "tick", nowMs: 1_000 + DEFAULT_CONFIG.silenceMs + 1, gen: firstGen, socketOpen: true },
      0,
    )
    expect(fsm.state).toBe("waiting")
    expect(fsm.generation).toBeGreaterThan(firstGen)
    expect(timeoutEffects.some((e) => e.type === "scheduleRetry")).toBe(true)

    const backoffAfterTimeout = fsm.backoffMs
    expect(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketPong", nowMs: 50_000, gen: firstGen }, 0)).toEqual([])
    expect(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketClosed", nowMs: 50_000, gen: firstGen, code: 1006, reason: "late" }, 0)).toEqual([])
    expect(stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketClosed", nowMs: 50_000, gen: fsm.generation, code: 1006, reason: "waiting" }, 0)).toEqual([])
    expect(fsm.backoffMs).toBe(backoffAfterTimeout)
    expect(checkRelayLinkInvariants(fsm, DEFAULT_CONFIG)).toEqual([])
  })

  test("probeOrReconnect cancels stale connecting dial after 1s and redials immediately", () => {
    const fsm = createRelayLinkFsmState(DEFAULT_CONFIG)
    const startEffects = stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "start", nowMs: 1_000 }, 0)
    expect(startEffects.some((e) => e.type === "openSocket" && e.gen === 1)).toBe(true)
    expect(fsm.state).toBe("connecting")

    // Within 1s of dial start, ignore redundant network-change probes.
    expect(
      stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "probeOrReconnect", nowMs: 1_500, timeoutMs: 4_500, socketOpen: false }, 0),
    ).toEqual([])
    expect(fsm.generation).toBe(1)

    // After 1,500 ms stuck in connecting, force-terminate the stale dial and open a fresh socket immediately.
    const redialEffects = stepRelayLinkFsm(
      fsm,
      DEFAULT_CONFIG,
      { type: "probeOrReconnect", nowMs: 2_500, timeoutMs: 4_500, socketOpen: false },
      0,
    )
    const closeIdx = redialEffects.findIndex(
      (e) => e.type === "closeSocket" && e.gen === 1 && e.force === true,
    )
    const openIdx = redialEffects.findIndex((e) => e.type === "openSocket" && e.gen === 2)
    expect(closeIdx).toBeGreaterThanOrEqual(0)
    expect(openIdx).toBeGreaterThan(closeIdx)
    expect(fsm.state).toBe("connecting")
    expect(fsm.generation).toBe(2)
    expect(checkRelayLinkInvariants(fsm, DEFAULT_CONFIG)).toEqual([])
  })

  test("pingFailed emits force closeSocket before scheduling retry", () => {
    const fsm = createRelayLinkFsmState(DEFAULT_CONFIG)
    stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "start", nowMs: 1_000 }, 0)
    const firstGen = fsm.generation
    stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "socketOpen", nowMs: 1_100, gen: firstGen }, 0)

    const effects = stepRelayLinkFsm(fsm, DEFAULT_CONFIG, { type: "pingFailed", nowMs: 11_100, gen: firstGen }, 0)
    const closeIdx = effects.findIndex(
      (e) =>
        e.type === "closeSocket" &&
        e.gen === firstGen &&
        e.code === 4000 &&
        e.reason === "ping failed" &&
        e.force === true,
    )
    const retryIdx = effects.findIndex((e) => e.type === "scheduleRetry")
    expect(closeIdx).toBeGreaterThanOrEqual(0)
    expect(retryIdx).toBeGreaterThan(closeIdx)
    expect(fsm.state).toBe("waiting")
    expect(checkRelayLinkInvariants(fsm, DEFAULT_CONFIG)).toEqual([])
  })

  test("half-open link trips silenceMs at 15s with force terminate", () => {
    const config: RelayLinkFsmConfig = {
      ...DEFAULT_CONFIG,
      pingIntervalMs: 6_000,
      silenceMs: 15_000,
    }
    const fsm = createRelayLinkFsmState(config)
    stepRelayLinkFsm(fsm, config, { type: "start", nowMs: 1_000 }, 0)
    const firstGen = fsm.generation
    stepRelayLinkFsm(fsm, config, { type: "socketOpen", nowMs: 1_000, gen: firstGen }, 0)

    const beforeDeadline = stepRelayLinkFsm(
      fsm,
      config,
      { type: "tick", nowMs: 16_000, gen: firstGen, socketOpen: true },
      0,
    )
    expect(beforeDeadline.some((e) => e.type === "closeSocket")).toBe(false)

    const atDeadline = stepRelayLinkFsm(
      fsm,
      config,
      { type: "tick", nowMs: 16_001, gen: firstGen, socketOpen: true },
      0,
    )
    expect(atDeadline).toContainEqual({
      type: "closeSocket",
      gen: firstGen,
      code: 4000,
      reason: "relay silent",
      swallowError: true,
      force: true,
    })
    expect(checkRelayLinkInvariants(fsm, config)).toEqual([])
  })

  test("nextRelayPingerDueAtMs computes exact deadline and idle/active keepalive tightens on connectionsChanged", () => {
    const config: RelayLinkFsmConfig = {
      ...DEFAULT_CONFIG,
      pingIntervalMs: 6_000,
      silenceMs: 15_000,
      idlePingIntervalMs: 45_000,
      idleSilenceMs: 93_000,
    }
    const fsm = createRelayLinkFsmState(config)
    stepRelayLinkFsm(fsm, config, { type: "start", nowMs: 1_000 }, 0)
    const gen = fsm.generation
    const openEffects = stepRelayLinkFsm(fsm, config, { type: "socketOpen", nowMs: 1_000, gen }, 0)
    expect(effectiveRelayKeepalive(fsm, config)).toEqual({ pingIntervalMs: 45_000, silenceMs: 93_000 })
    expect(nextRelayPingerDueAtMs(fsm, config)).toBe(46_000)
    expect(openEffects).toContainEqual({ type: "startPinger", gen, delayMs: 45_000 })

    // Opening a phone connection tightens keepalive back to active 6s / 15s immediately.
    const activeEffects = stepRelayLinkFsm(fsm, config, { type: "connectionsChanged", count: 1, nowMs: 2_000 }, 0)
    expect(effectiveRelayKeepalive(fsm, config)).toEqual({ pingIntervalMs: 6_000, silenceMs: 15_000 })
    expect(nextRelayPingerDueAtMs(fsm, config)).toBe(7_000)
    expect(activeEffects).toContainEqual({ type: "startPinger", gen, delayMs: 5_000 })

    // Dropping back to 0 connections relaxes back to 45s idle backoff.
    const idleEffects = stepRelayLinkFsm(fsm, config, { type: "connectionsChanged", count: 0, nowMs: 3_000 }, 0)
    expect(effectiveRelayKeepalive(fsm, config)).toEqual({ pingIntervalMs: 45_000, silenceMs: 93_000 })
    expect(nextRelayPingerDueAtMs(fsm, config)).toBe(46_000)
    expect(idleEffects).toContainEqual({ type: "startPinger", gen, delayMs: 43_000 })
  })
})
