/** Minimum age (ms) of an in-flight CONNECTING dial before a network change cancels and redials it. */
export const STALE_CONNECT_MS = 1_000
/** Minimum time (ms) a relay link must stay open before resetting reconnect backoff. */
export const MIN_STABLE_OPEN_MS = 30_000

export type RelayLinkState = "connecting" | "connected" | "waiting" | "stopped"

export type RelayCloseRecord = {
  code: number
  reason: string
  at: number
}

export type RelayLinkFsmConfig = {
  minBackoffMs: number
  maxBackoffMs: number
  connectTimeoutMs: number
  pingIntervalMs: number
  silenceMs: number
  idlePingIntervalMs?: number
  idleSilenceMs?: number
  /** Optional coarse cadence (ms) to align idle pings across multiple RelayLink instances. */
  idleAlignWindowMs?: number
  /** How long a link must stay open before backoff resets to `minBackoffMs` (defaults to `MIN_STABLE_OPEN_MS`). */
  minStableOpenMs?: number
}

export type RelayLinkFsmState = {
  state: RelayLinkState
  generation: number
  backoffMs: number
  connectStartedAtMs: number | null
  connectedAtMs: number | null
  lastHeardMs: number
  heardOnSocket: boolean
  lastPingMs: number
  lastProbePingMs: number | null
  pingSentAtMs: number | null
  rttMs: number | null
  lastClose: RelayCloseRecord | null
  probeArmed: boolean
  connectTimerArmed: boolean
  retryTimerArmed: boolean
  pingerArmed: boolean
  pingerDueAtMs: number | null
  hasConnections: boolean
}

export type RelayLinkEvent =
  | { type: "start"; nowMs?: number }
  | { type: "stop" }
  | { type: "openFailed"; errorText: string }
  | { type: "socketOpen"; nowMs: number; gen: number }
  | { type: "socketPong"; nowMs: number; gen: number }
  | { type: "socketActivity"; nowMs: number; gen: number }
  | { type: "connectionsChanged"; count: number; nowMs: number }
  | { type: "socketClosed"; nowMs: number; gen: number; code: number; reason: string; retryAfterMs?: number; stopReconnect?: boolean }
  | { type: "connectTimeout"; nowMs: number; gen: number }
  | { type: "tick"; nowMs: number; gen: number; socketOpen: boolean }
  | { type: "pingFailed"; nowMs: number; gen: number }
  | { type: "retryTimerFired"; gen: number; nowMs?: number }
  | { type: "probeOrReconnect"; nowMs: number; timeoutMs: number; socketOpen: boolean }
  | { type: "probePing"; nowMs: number; cooldownMs: number; socketOpen: boolean }
  | { type: "probeTimeout"; nowMs: number; gen: number }
  | { type: "reconnectNow"; nowMs: number }

export type RelayLinkEffect =
  | { type: "stateChanged"; state: RelayLinkState }
  | { type: "clearRetryTimer" }
  | { type: "clearConnectTimer" }
  | { type: "clearProbeTimer" }
  | { type: "stopPinger" }
  | { type: "openSocket"; gen: number; connectTimeoutMs: number }
  | { type: "closeSocket"; gen: number; code: number; reason: string; swallowError: boolean; force?: boolean }
  | { type: "dropConnections"; code: number; reason: string }
  | { type: "startPinger"; gen: number; delayMs: number }
  | { type: "sendPing"; gen: number }
  | { type: "armProbeTimer"; gen: number; timeoutMs: number }
  | { type: "scheduleRetry"; gen: number; delayMs: number }
  | { type: "log"; message: string }

/** Active keepalive intervals when sessions are present, relaxed to idle backoff when `conns.size === 0`. */
export function effectiveRelayKeepalive(fsm: RelayLinkFsmState, config: RelayLinkFsmConfig): { pingIntervalMs: number; silenceMs: number } {
  if (fsm.hasConnections) return { pingIntervalMs: config.pingIntervalMs, silenceMs: config.silenceMs }
  return {
    pingIntervalMs: config.idlePingIntervalMs ?? config.pingIntervalMs,
    silenceMs: config.idleSilenceMs ?? config.silenceMs,
  }
}

/** Next monotonic timestamp when either keepalive ping or silence check must run. */
export function nextRelayPingerDueAtMs(fsm: RelayLinkFsmState, config: RelayLinkFsmConfig): number {
  const { pingIntervalMs, silenceMs } = effectiveRelayKeepalive(fsm, config)
  return Math.min(fsm.lastPingMs + pingIntervalMs, fsm.lastHeardMs + silenceMs + 1)
}

function armPingerToNextDeadline(
  fsm: RelayLinkFsmState,
  config: RelayLinkFsmConfig,
  nowMs: number,
  effects: RelayLinkEffect[],
  forceReschedule: boolean,
): void {
  let dueAt = nextRelayPingerDueAtMs(fsm, config)
  const align = !fsm.hasConnections ? (config.idleAlignWindowMs ?? 0) : 0
  if (align > 0) {
    const { silenceMs } = effectiveRelayKeepalive(fsm, config)
    const aligned = Math.ceil(dueAt / align) * align
    if (aligned <= fsm.lastHeardMs + silenceMs) dueAt = aligned
  }
  if (!forceReschedule && fsm.pingerArmed && fsm.pingerDueAtMs === dueAt) return
  fsm.pingerArmed = true
  fsm.pingerDueAtMs = dueAt
  effects.push({ type: "startPinger", gen: fsm.generation, delayMs: Math.max(1, dueAt - nowMs) })
}

/** Initializes pure Sans-IO state for a relay outbound WebSocket lifecycle. */
export function createRelayLinkFsmState(config: RelayLinkFsmConfig): RelayLinkFsmState {
  return {
    state: "stopped",
    generation: 0,
    backoffMs: config.minBackoffMs,
    connectStartedAtMs: null,
    connectedAtMs: null,
    lastHeardMs: 0,
    heardOnSocket: false,
    lastPingMs: 0,
    lastProbePingMs: null,
    pingSentAtMs: null,
    rttMs: null,
    lastClose: null,
    probeArmed: false,
    connectTimerArmed: false,
    retryTimerArmed: false,
    pingerArmed: false,
    pingerDueAtMs: null,
    hasConnections: false,
  }
}

function transitionState(fsm: RelayLinkFsmState, next: RelayLinkState, effects: RelayLinkEffect[]): void {
  if (fsm.state === next) return
  fsm.state = next
  effects.push({ type: "stateChanged", state: next })
}

function recordClose(fsm: RelayLinkFsmState, nowMs: number, code: number, reason: string): void {
  fsm.lastClose = { code, reason, at: nowMs }
  fsm.rttMs = null
  fsm.pingSentAtMs = null
}

function clearTransportTimers(fsm: RelayLinkFsmState, effects: RelayLinkEffect[]): void {
  if (fsm.connectTimerArmed) {
    fsm.connectTimerArmed = false
    effects.push({ type: "clearConnectTimer" })
  }
  if (fsm.probeArmed) {
    fsm.probeArmed = false
    effects.push({ type: "clearProbeTimer" })
  }
  if (fsm.pingerArmed) {
    fsm.pingerArmed = false
    fsm.pingerDueAtMs = null
    effects.push({ type: "stopPinger" })
  }
}

function scheduleRetry(
  fsm: RelayLinkFsmState,
  config: RelayLinkFsmConfig,
  randomUnit: number,
  effects: RelayLinkEffect[],
  overrideDelayMs?: number,
): void {
  if (fsm.state === "stopped") return
  fsm.connectStartedAtMs = null
  fsm.connectedAtMs = null
  if (fsm.retryTimerArmed) {
    fsm.retryTimerArmed = false
    effects.push({ type: "clearRetryTimer" })
  }
  transitionState(fsm, "waiting", effects)
  const boundedJitter = Number.isFinite(randomUnit) ? Math.min(1, Math.max(0, randomUnit)) : 0
  const baseDelay = overrideDelayMs !== undefined ? Math.max(config.minBackoffMs, overrideDelayMs) : fsm.backoffMs
  const delayMs = Math.min(2_147_000_000, Math.max(1, baseDelay * (1 + boundedJitter * 0.3)))
  fsm.backoffMs = Math.min(config.maxBackoffMs, Math.max(config.minBackoffMs, fsm.backoffMs * 2))
  fsm.retryTimerArmed = true
  effects.push({ type: "scheduleRetry", gen: fsm.generation, delayMs })
}

function beginConnect(fsm: RelayLinkFsmState, config: RelayLinkFsmConfig, nowMs: number, effects: RelayLinkEffect[]): void {
  clearTransportTimers(fsm, effects)
  fsm.generation += 1
  fsm.heardOnSocket = false
  fsm.connectStartedAtMs = nowMs
  fsm.connectTimerArmed = true
  transitionState(fsm, "connecting", effects)
  effects.push({ type: "openSocket", gen: fsm.generation, connectTimeoutMs: config.connectTimeoutMs })
}

function markHeard(fsm: RelayLinkFsmState, config: RelayLinkFsmConfig, nowMs: number, effects: RelayLinkEffect[]): void {
  if (fsm.probeArmed) {
    fsm.probeArmed = false
    effects.push({ type: "clearProbeTimer" })
  }
  fsm.heardOnSocket = true
  fsm.lastHeardMs = nowMs
  const minStable = config.minStableOpenMs ?? MIN_STABLE_OPEN_MS
  if (fsm.connectedAtMs !== null && nowMs - fsm.connectedAtMs >= minStable) {
    fsm.backoffMs = config.minBackoffMs
  }
  if (fsm.state === "connected" && fsm.pingerArmed) {
    armPingerToNextDeadline(fsm, config, nowMs, effects, false)
  }
}

function forceReconnect(fsm: RelayLinkFsmState, config: RelayLinkFsmConfig, nowMs: number, effects: RelayLinkEffect[]): void {
  if (fsm.state === "stopped") return
  effects.push({ type: "log", message: "network changed, redialing (closing 4010 network changed)" })
  if (fsm.retryTimerArmed) {
    fsm.retryTimerArmed = false
    effects.push({ type: "clearRetryTimer" })
  }
  const activeGen = fsm.generation
  clearTransportTimers(fsm, effects)
  effects.push({ type: "dropConnections", code: 4010, reason: "network changed" })
  recordClose(fsm, nowMs, 4010, "network changed")
  effects.push({ type: "closeSocket", gen: activeGen, code: 4010, reason: "network changed", swallowError: true, force: true })
  fsm.backoffMs = config.minBackoffMs
  beginConnect(fsm, config, nowMs, effects)
}

/**
 * Pure Sans-IO step function for `RelayLink`. Returns ordered side effects for the thin WebSocket shell.
 * `randomUnit` supplies `[0, 1)` jitter for retry scheduling so simulation runs stay 100% deterministic.
 */
export function stepRelayLinkFsm(
  fsm: RelayLinkFsmState,
  config: RelayLinkFsmConfig,
  event: RelayLinkEvent,
  randomUnit = 0,
): RelayLinkEffect[] {
  const effects: RelayLinkEffect[] = []

  switch (event.type) {
    case "start": {
      if (fsm.state !== "stopped") return effects
      beginConnect(fsm, config, event.nowMs ?? 0, effects)
      return effects
    }

    case "stop": {
      const activeGen = fsm.generation
      fsm.generation += 1
      fsm.connectStartedAtMs = null
      fsm.connectedAtMs = null
      transitionState(fsm, "stopped", effects)
      if (fsm.retryTimerArmed) {
        fsm.retryTimerArmed = false
        effects.push({ type: "clearRetryTimer" })
      }
      clearTransportTimers(fsm, effects)
      effects.push({ type: "dropConnections", code: 1000, reason: "daemon stopping" })
      effects.push({ type: "closeSocket", gen: activeGen, code: 1000, reason: "daemon stopping", swallowError: false, force: false })
      return effects
    }

    case "openFailed": {
      if (fsm.state !== "connecting") return effects
      fsm.generation += 1
      clearTransportTimers(fsm, effects)
      effects.push({ type: "log", message: event.errorText })
      scheduleRetry(fsm, config, randomUnit, effects)
      return effects
    }

    case "socketOpen": {
      if (event.gen !== fsm.generation || fsm.state !== "connecting") return effects
      if (fsm.connectTimerArmed) {
        fsm.connectTimerArmed = false
        effects.push({ type: "clearConnectTimer" })
      }
      fsm.connectStartedAtMs = null
      fsm.connectedAtMs = event.nowMs
      fsm.lastPingMs = event.nowMs
      fsm.pingSentAtMs = event.nowMs
      fsm.lastHeardMs = event.nowMs
      transitionState(fsm, "connected", effects)
      effects.push({ type: "sendPing", gen: event.gen })
      armPingerToNextDeadline(fsm, config, event.nowMs, effects, true)
      return effects
    }

    case "connectionsChanged": {
      const hasConnections = event.count > 0
      if (hasConnections === fsm.hasConnections) return effects
      const prevKeepalive = effectiveRelayKeepalive(fsm, config)
      fsm.hasConnections = hasConnections
      if (fsm.state !== "connected") return effects
      const nextKeepalive = effectiveRelayKeepalive(fsm, config)
      if (
        hasConnections &&
        event.nowMs - fsm.lastHeardMs <= prevKeepalive.silenceMs &&
        event.nowMs - fsm.lastHeardMs > nextKeepalive.silenceMs
      ) {
        fsm.lastHeardMs = Math.max(fsm.lastHeardMs, event.nowMs - Math.floor(nextKeepalive.silenceMs / 2))
      }
      armPingerToNextDeadline(fsm, config, event.nowMs, effects, false)
      return effects
    }

    case "socketPong": {
      if (event.gen !== fsm.generation || fsm.state !== "connected") return effects
      markHeard(fsm, config, event.nowMs, effects)
      if (fsm.pingSentAtMs !== null) fsm.rttMs = Math.max(0, event.nowMs - fsm.pingSentAtMs)
      fsm.pingSentAtMs = null
      return effects
    }

    case "socketActivity": {
      if (event.gen !== fsm.generation || fsm.state !== "connected") return effects
      markHeard(fsm, config, event.nowMs, effects)
      return effects
    }

    case "socketClosed": {
      if (event.gen !== fsm.generation || (fsm.state !== "connecting" && fsm.state !== "connected")) return effects
      fsm.generation += 1
      clearTransportTimers(fsm, effects)
      effects.push({ type: "dropConnections", code: event.code, reason: event.reason })
      recordClose(fsm, event.nowMs, event.code, event.reason)
      effects.push({
        type: "log",
        message: `closed (${event.code}${event.reason ? ` ${event.reason}` : ""})`,
      })
      if (event.stopReconnect || event.code === 4026) {
        fsm.connectStartedAtMs = null
        fsm.connectedAtMs = null
        transitionState(fsm, "stopped", effects)
        return effects
      }
      const codeDelayMs =
        event.retryAfterMs !== undefined
          ? event.retryAfterMs
          : event.code === 4001 || event.code === 4003
            ? 300_000
            : undefined
      scheduleRetry(fsm, config, randomUnit, effects, codeDelayMs)
      return effects
    }

    case "connectTimeout": {
      if (event.gen !== fsm.generation || fsm.state !== "connecting") return effects
      fsm.generation += 1
      fsm.connectTimerArmed = false
      effects.push({ type: "log", message: `connect timed out after ${config.connectTimeoutMs} ms` })
      recordClose(fsm, event.nowMs, 4000, "connect timeout")
      effects.push({ type: "closeSocket", gen: event.gen, code: 4000, reason: "connect timeout", swallowError: true, force: true })
      scheduleRetry(fsm, config, randomUnit, effects)
      return effects
    }

    case "tick": {
      if (event.gen !== fsm.generation || fsm.state !== "connected") return effects
      const { pingIntervalMs, silenceMs } = effectiveRelayKeepalive(fsm, config)
      if (event.nowMs - fsm.lastHeardMs > silenceMs) {
        const previouslyHeard = fsm.heardOnSocket
        effects.push({
          type: "log",
          message: `silent for ${event.nowMs - fsm.lastHeardMs} ms, reconnecting (closing 4000 relay silent)`,
        })
        clearTransportTimers(fsm, effects)
        effects.push({ type: "dropConnections", code: 4000, reason: "relay silent" })
        recordClose(fsm, event.nowMs, 4000, "relay silent")
        effects.push({ type: "closeSocket", gen: event.gen, code: 4000, reason: "relay silent", swallowError: true, force: true })
        if (previouslyHeard) {
          fsm.backoffMs = config.minBackoffMs
          beginConnect(fsm, config, event.nowMs, effects)
        } else {
          fsm.generation += 1
          scheduleRetry(fsm, config, randomUnit, effects)
        }
        return effects
      }
      if (event.nowMs - fsm.lastPingMs >= pingIntervalMs) {
        fsm.lastPingMs = event.nowMs
        fsm.pingSentAtMs = event.nowMs
        if (event.socketOpen) effects.push({ type: "sendPing", gen: event.gen })
      }
      armPingerToNextDeadline(fsm, config, event.nowMs, effects, true)
      return effects
    }

    case "pingFailed": {
      if (event.gen !== fsm.generation || fsm.state !== "connected") return effects
      fsm.generation += 1
      clearTransportTimers(fsm, effects)
      effects.push({ type: "dropConnections", code: 4000, reason: "ping failed" })
      recordClose(fsm, event.nowMs, 4000, "ping failed")
      effects.push({ type: "closeSocket", gen: event.gen, code: 4000, reason: "ping failed", swallowError: true, force: true })
      scheduleRetry(fsm, config, randomUnit, effects)
      return effects
    }

    case "retryTimerFired": {
      if (event.gen !== fsm.generation || !fsm.retryTimerArmed) return effects
      fsm.retryTimerArmed = false
      if (fsm.state === "stopped") return effects
      beginConnect(fsm, config, event.nowMs ?? fsm.lastClose?.at ?? 0, effects)
      return effects
    }

    case "probeOrReconnect": {
      if (fsm.state === "stopped") return effects
      if (fsm.state === "connecting") {
        if (fsm.connectStartedAtMs !== null && event.nowMs - fsm.connectStartedAtMs > STALE_CONNECT_MS) {
          forceReconnect(fsm, config, event.nowMs, effects)
        }
        return effects
      }
      if (fsm.state !== "connected" || !event.socketOpen) {
        forceReconnect(fsm, config, event.nowMs, effects)
        return effects
      }
      if (fsm.probeArmed) return effects
      fsm.lastPingMs = event.nowMs
      fsm.pingSentAtMs = event.nowMs
      fsm.probeArmed = true
      effects.push({ type: "armProbeTimer", gen: fsm.generation, timeoutMs: event.timeoutMs })
      effects.push({ type: "sendPing", gen: fsm.generation })
      armPingerToNextDeadline(fsm, config, event.nowMs, effects, false)
      return effects
    }

    case "probePing": {
      if (fsm.state !== "connected" || !event.socketOpen) return effects
      if (fsm.pingSentAtMs !== null) return effects
      if (fsm.lastProbePingMs !== null && event.nowMs - fsm.lastProbePingMs < event.cooldownMs) return effects
      fsm.lastPingMs = event.nowMs
      fsm.lastProbePingMs = event.nowMs
      fsm.pingSentAtMs = event.nowMs
      effects.push({ type: "sendPing", gen: fsm.generation })
      return effects
    }

    case "probeTimeout": {
      if (event.gen !== fsm.generation || !fsm.probeArmed) return effects
      fsm.probeArmed = false
      if (fsm.state === "connected") forceReconnect(fsm, config, event.nowMs, effects)
      return effects
    }

    case "reconnectNow": {
      forceReconnect(fsm, config, event.nowMs, effects)
      return effects
    }
  }
}

/** Verifies structural invariants across all RelayLink FSM transitions; returns descriptions of any violations. */
export function checkRelayLinkInvariants(fsm: RelayLinkFsmState, config: RelayLinkFsmConfig): string[] {
  const issues: string[] = []
  if (fsm.backoffMs < config.minBackoffMs || fsm.backoffMs > config.maxBackoffMs) {
    issues.push(`backoff ${fsm.backoffMs} outside [${config.minBackoffMs}, ${config.maxBackoffMs}]`)
  }
  if (fsm.rttMs !== null && fsm.rttMs < 0) {
    issues.push(`negative rttMs ${fsm.rttMs}`)
  }
  if (fsm.state === "stopped") {
    if (fsm.probeArmed || fsm.connectTimerArmed || fsm.retryTimerArmed || fsm.pingerArmed) {
      issues.push("stopped state retained armed timers")
    }
  }
  if (fsm.state === "waiting") {
    if (fsm.pingerArmed) issues.push("waiting state still has active pinger")
    if (fsm.connectTimerArmed) issues.push("waiting state still has active connect timer")
    if (fsm.probeArmed) issues.push("waiting state still has active probe timer")
    if (!fsm.retryTimerArmed) issues.push("waiting state lacks retry timer")
  }
  if (fsm.state === "connecting") {
    if (fsm.pingerArmed) issues.push("connecting state has active pinger before socketOpen")
    if (fsm.connectStartedAtMs === null) issues.push("connecting state lacks connectStartedAtMs")
  } else if (fsm.connectStartedAtMs !== null) {
    issues.push("non-connecting state retained connectStartedAtMs")
  }
  return issues
}
