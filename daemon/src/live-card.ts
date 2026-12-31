import type { PlanEntry, ToolKind, ToolStatus } from "./adapter/types"
import { appLocale } from "./app-locale"
import { RESULT_COPY_CHARS, SWIFT_REFERENCE_UNIX, type LiveTurnEnd } from "./live-activity"
import { AlertLadder, type LiveAlert } from "./live-alerts"
import {
  type CardFsmConfig,
  type CardFsmEffect,
  type CardFsmEvent,
  type CardFsmState,
  type CardFrame,
  type CardTimerKind,
  createCardFsmState,
  stepCardFsm,
} from "./live-card/fsm"
import { LiveCardWatchdog, type WatchdogCardSnapshot } from "./live-card/watchdog"
import {
  ACTIVITY_TOKEN,
  ADOPT_HOLD_MS,
  type AlertKind,
  alertKey,
  alertKind,
  CARD_HEARTBEAT_MS,
  CARD_RETRY_MS,
  CARD_STALE_SECONDS,
  CARD_SURE_MS,
  type CardArc,
  type CardPhase,
  cardPhaseFor,
  cardPhaseOf,
  candidatesForTracks,
  clip,
  continueNotice,
  DEFAULT_KEEP_SECONDS,
  FOLLOW_HOLD_MS,
  type Focus,
  type FocusCandidate,
  fail,
  INLINE_RETRY_DELAY_MS,
  KEEP_CHOICES,
  LINGER_MS,
  type LiveCardSyncDiagnostics,
  type LiveCardSyncReply,
  type LiveFallbackPayload,
  type LiveNoticeFallback,
  mapKind,
  type OthersWait,
  othersOf,
  parseCardMeta,
  parseLiveStart,
  type PersistedCardMeta,
  type PlanProgress,
  pickFocus,
  planProgress,
  positionOf,
  QUESTION_CHARS,
  REASSERT_MS,
  REGISTER_GRACE_MS,
  RESULT_CHARS,
  ROTATE_AFTER_MS,
  readLiveStart,
  relevance,
  renderCardState,
  requestOf,
  START_DELAY_MS,
  STEP_CHARS,
  STOPPED_MS,
  SUMMARY_CHARS,
  stayMsForTrack,
  swiftSeconds,
  TITLE_CHARS,
  type Track,
  type TrackPhase,
  waitNoticeKey,
  YIELD_APPROVAL_MS,
  YIELD_QUESTION_MS,
} from "./live-card/model"
import {
  BAD_TICKET_REASONS,
  dedupDevicesByEndpoint,
  firstPromptLine,
  firstSentence,
  GATEWAY_TIMEOUT_MS,
  isAndroidPushDevice,
  isPushTicket,
  MAX_TIMER_MS,
  RETRY_AFTER_MAX_MS,
  sealLive,
} from "./push"
import { isSubagentTool, subagentStep } from "./session-title"
import type { DeviceRow, LiveCardRow, LiveStart, Store } from "./store"

export {
  ADOPT_HOLD_MS,
  CARD_HEARTBEAT_MS,
  CARD_RETRY_MS,
  CARD_STALE_SECONDS,
  CARD_SURE_MS,
  type CardPhase,
  continueNotice,
  FOLLOW_HOLD_MS,
  type Focus,
  type FocusCandidate,
  LINGER_MS,
  type LiveCardSyncDiagnostics,
  type LiveCardSyncReply,
  type LiveFallbackPayload,
  type LiveNoticeFallback,
  type OthersWait,
  othersOf,
  parseLiveStart,
  type PlanProgress,
  pickFocus,
  planProgress,
  positionOf,
  STOPPED_MS,
  type Track,
  YIELD_APPROVAL_MS,
  YIELD_QUESTION_MS,
}

const DEFAULT_SYNC_PROBE_COOLDOWN_MS = 30_000
const DEFAULT_PLAIN_RESET_RETRY_DELAY_MS = 150

function isTransientConnectionReset(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === "TimeoutError" || error.name === "AbortError") return false
  const code = (error as { code?: unknown }).code
  if (code === "ECONNRESET" || code === "ECONNABORTED" || code === "EPIPE") return true
  const causeCode = (error as { cause?: { code?: unknown } }).cause?.code
  if (causeCode === "ECONNRESET" || causeCode === "ECONNABORTED" || causeCode === "EPIPE") return true
  return /ECONNRESET|socket connection was closed|EPIPE|ECONNABORTED/i.test(error.message)
}

/**
 * One Live Activity per phone for this computer. The phone
 * starts it (`liveActivity.register {scope: "computer"}`); from then on rudderd decides which session it shows and
 * pushes every session's turns into the same card, including turns the phone did not start.
 *
 * Per session it keeps a `Track` (the turn's step, approval, question, result) in plaintext; each card seals what it
 * shows with its own phone's key at push time.
 */

async function sleepUntilAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

class TimerMap {
  private readonly handles = new Map<CardTimerKind, ReturnType<typeof setTimeout>>()

  arm(kind: CardTimerKind, deadlineMs: number, now: () => number, onFire: () => void) {
    this.clear(kind)
    const schedule = (remaining: number) => {
      const safeRemaining = Number.isFinite(remaining) ? remaining : 0
      const delay = Math.max(0, Math.min(safeRemaining, MAX_TIMER_MS))
      const timer = setTimeout(() => {
        if (this.handles.get(kind) !== timer) return
        if (safeRemaining > MAX_TIMER_MS) {
          schedule(deadlineMs - now())
          return
        }
        this.handles.delete(kind)
        onFire()
      }, delay)
      timer.unref?.()
      this.handles.set(kind, timer)
    }
    schedule(deadlineMs - now())
  }

  clear(kind: CardTimerKind) {
    const timer = this.handles.get(kind)
    if (timer) clearTimeout(timer)
    this.handles.delete(kind)
  }

  clearAll() {
    for (const timer of this.handles.values()) clearTimeout(timer)
    this.handles.clear()
  }

  has(kind: CardTimerKind): boolean {
    return this.handles.has(kind)
  }

  activeCount(): number {
    return this.handles.size
  }
}

type CardFramePayload = {
  row: LiveCardRow
  state: Record<string, unknown>
}

type Card = {
  deviceKey: string
  fsm: CardFsmState<CardFramePayload>
  arc?: CardArc
  timers: TimerMap
  abort?: AbortController
  previousAlert?: { noticeKey: string; done: Promise<void> }
  settledWaiters: Array<() => void>
  endWaiters: Array<{ row: LiveCardRow; resolve: (ended: boolean) => void }>
}

export type LiveCardOptions = {
  gateway: string | null
  fetch?: typeof fetch
  coalesceMs?: number
  minStepIntervalMs?: number
  heartbeatMs?: number
  sureMs?: number
  retryMs?: number
  random?: () => number
  trackKeepMs?: number
  rotateAfterMs?: number
  /** v103: how long the followed session's 做完, or a failure, holds the card (`FOLLOW_HOLD_MS`). */
  holdMs?: number
  /** v103: how long the island keeps 「做完」 once everything finished (`LINGER_MS`). */
  lingerMs?: number
  requestTimeoutMs?: number
  reassertMs?: number
  now?: () => number
  log?: (line: string) => void
  /** The adapter's display name for a session's agent (`Claude Code`). */
  agentLabel?: (agentId: string) => string | undefined
  /** 7h50: the phone ends this card and starts a new one (ActivityKit's 8-hour cap). */
  onRotate?: (deviceKey: string) => void
  onTicketDropped?: (device: DeviceRow, reason: string) => void
  onLiveStartDropped?: (device: DeviceRow, reason: string) => void
  /** Delay before one immediate inline retry when a gateway request throws a network error (default 1000ms). */
  inlineRetryDelayMs?: number
  /** Notified whenever a Live Activity push response includes an opaque gateway `endpoint`. */
  onEndpointResolved?: (deviceId: string, ticket: string, endpoint: string) => void
  /** The name hello shows; sealed into a card rudderd starts (r70 1.2a). */
  machineName?: () => string
  startDelayMs?: number
  /** How often the live-card liveness watchdog sweeps active cards (default 60s; 0 disables). */
  watchdogIntervalMs?: number
  /** Threshold after lastPushAt before watchdog flags silent push stall (default >= 90s). */
  watchdogStaleThresholdMs?: number
  /** Minimum cooldown between foreground sync APNs recovery probes per card (default 30s). */
  syncProbeCooldownMs?: number
  /** Delay before one inline retry on transient ECONNRESET for plain updates (default 150ms). */
  plainResetRetryDelayMs?: number
  /** Returns true when another session already rang a `done` on the same physical endpoint within the cooldown window. */
  shouldMuteDoneAlert?: (deviceKey: string, sessionId: string) => boolean
  /** Resolves the immutable audit eventId for a notice when it is planned so delayed fallbacks keep their original ID. */
  resolveEventId?: (info: { sessionId: string; requestId?: string; kind: AlertKind }) => string | null
  /** Reports confirmed Live Activity alerts, atomic fallbacks, and delegated fallback resolution outcomes for audit/cooldown. */
  onAlertDelivered?: (info: {
    deviceKey: string
    sessionId: string
    requestId?: string
    eventId?: string
    kind: AlertKind
    deliveryId?: string
    via: "liveactivity" | "fallback" | "fallback_resolve"
    outcome: "alert" | "live_dedup" | "failed"
    gatewayStatus: string
    reason?: string
  }) => void
  /** Reports a `done` notice absorbed silently by an active deliverable card or shared 2-minute cooldown window. */
  onNoticeAbsorbed?: (info: {
    deviceKey: string
    sessionId: string
    requestId?: string
    eventId?: string
    kind: AlertKind
    reason: string
  }) => void
}

type RegisterInput = {
  activityId: string
  pushToken: string
  keepSeconds: number
  locale: string
  deviceKey: string | undefined
  startedAt?: number
}

type SyncInput = {
  deviceKey: string | undefined
  activityId: string | null
  stale: boolean
  startedAt?: number
}

type Notice = {
  sessionId: string
  requestId?: string
  eventId?: string
  result: boolean
  /** A missing device is routed to a banner, even if it registers or takes focus later. */
  cards: Map<string, "pending" | "accepted" | "absorbed">
  delegated?: Set<string>
  sealedFallbacks?: Map<string, LiveFallbackPayload>
  send?: (deviceKey: string) => void
  prepareFallback?: (deviceKey: string) => LiveFallbackPayload | null
  onFallbackDelivered?: (deviceKey: string) => void
  atomicFallback?: boolean
  retired?: boolean
}

type PostOutcome =
  | { status: "superseded" }
  | { status: "ok"; phase?: CardPhase; liveGone: boolean }
  | {
      status: "failed"
      error: string
      retryable: boolean
      retryAfterMs?: number | null
      dropCard?: boolean
      stopPending?: boolean
      noticeKey?: string
      skipFallback?: boolean
      delegated?: boolean
    }

export class LiveCardNotifier {
  private readonly fetch: typeof fetch
  private readonly fsmConfig: CardFsmConfig
  private readonly rotateAfterMs: number
  private readonly holdMs: number
  private readonly lingerMs: number
  /** v103: the session the phone last sent to (not a continuation). Every card follows it. */
  private follow: string | undefined
  private readonly requestTimeoutMs: number
  private readonly now: () => number
  private readonly log: (line: string) => void
  private readonly tracks = new Map<string, Track>()
  private trackPruneTimer?: ReturnType<typeof setTimeout>
  private readonly cards = new Map<string, Card>()
  private readonly notices = new Map<string, Notice>()
  /** The deployed gateway may predate the 等你回答 alert (B-4); after one refusal, questions alert without it. */
  private questionAlertRefused = false
  /** The deployed gateway may predate `titleKey` / `bodyKey`; after one refusal, alerts go as the paired language's text. */
  private readonly ladder: AlertLadder
  /** The deployed gateway predates v79's `others.wait`; after one refusal, cards go without it until restart. */
  private waitRefused = false
  private summaryRefused = false
  /** r70 1.2a: phones whose card rudderd started this busy stretch (no activity token yet), and starts waiting to go. */
  private readonly startSent = new Set<string>()
  private cachedStartablesRev = -1
  private cachedDevices: DeviceRow[] = []
  private cachedStartables = new Map<string, LiveStart | undefined>()
  private readonly startTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Android phones whose start is on its way: a second one would restart the card that start is about to open. */
  private readonly starting = new Set<string>()
  /** Counts the session events `touchAll` reported, so a start or an end can tell whether one came during its request. */
  private touches = 0
  /** `updatedAt` (ms) of the last frame rendered for an Android phone. */
  private lastUpdatedAt = 0
  /** The deployed gateway predates push-to-start: stop asking until restart. */
  private startRefused = false
  /** The deployed gateway rejects `fallback` / `deliveryId` / `scope` / `event: "fallback"`; stop attaching until restart. */
  private fallbackRefused = false
  private fallbackResolveRefused = false
  private scopeRefused = false
  private closed = false
  private readonly inlineRetryDelayMs: number
  private readonly plainResetRetryDelayMs: number
  private readonly syncProbeCooldownMs: number
  private readonly startDelayMs: number
  private readonly watchdog: LiveCardWatchdog

  constructor(
    private readonly store: Store,
    private readonly options: LiveCardOptions,
  ) {
    this.fetch = options.fetch ?? fetch
    this.fsmConfig = {
      coalesceMs: options.coalesceMs ?? 1000,
      minStepIntervalMs: options.minStepIntervalMs ?? 2000,
      heartbeatMs: options.heartbeatMs ?? CARD_HEARTBEAT_MS,
      sureMs: options.sureMs ?? CARD_SURE_MS,
      retryMs: options.retryMs ?? CARD_RETRY_MS,
      reassertMs: options.reassertMs ?? REASSERT_MS,
    }
    this.rotateAfterMs = options.rotateAfterMs ?? ROTATE_AFTER_MS
    this.holdMs = options.holdMs ?? FOLLOW_HOLD_MS
    this.lingerMs = options.lingerMs ?? LINGER_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? GATEWAY_TIMEOUT_MS
    this.now = options.now ?? Date.now
    this.log = options.log ?? ((line) => console.warn(`${new Date().toISOString()} ${line}`))
    this.ladder = new AlertLadder((line) => this.log(`live-card: ${line}`))
    this.inlineRetryDelayMs = options.inlineRetryDelayMs ?? INLINE_RETRY_DELAY_MS
    this.plainResetRetryDelayMs = options.plainResetRetryDelayMs ?? DEFAULT_PLAIN_RESET_RETRY_DELAY_MS
    this.syncProbeCooldownMs = options.syncProbeCooldownMs ?? DEFAULT_SYNC_PROBE_COOLDOWN_MS
    this.startDelayMs = options.startDelayMs ?? START_DELAY_MS
    this.watchdog = new LiveCardWatchdog({
      intervalMs: options.watchdogIntervalMs,
      staleThresholdMs: options.watchdogStaleThresholdMs ?? Math.max(90_000, this.fsmConfig.heartbeatMs + 30_000),
      now: this.now,
      log: this.log,
      audit: () => this.watchdogSnapshots(),
      onHeal: (deviceKey) => {
        const card = this.cards.get(deviceKey)
        if (!card || this.closed) return
        if (card.fsm.failure !== undefined) card.fsm.failure = undefined
        this.dispatchCard(card, { type: "WatchdogHeal" })
      },
    })
  }

  // MARK: phone

  register(input: RegisterInput): LiveCardSyncReply {
    if (!input.deviceKey) fail("device key required", "unauthorized")
    if (!ACTIVITY_TOKEN.test(input.pushToken)) fail("pushToken must be 32–400 hex characters", "invalid")
    if (!input.activityId) fail("activityId required", "invalid")
    const now = this.now()
    const keep = KEEP_CHOICES.has(input.keepSeconds) ? input.keepSeconds : DEFAULT_KEEP_SECONDS
    const locale = appLocale(input.locale)
    const deviceKey = input.deviceKey
    const previous = this.store.liveCard(deviceKey)
    const previousAlert = this.outstandingAlert(deviceKey)
    this.startSent.delete(deviceKey)
    this.cancelStart(deviceKey)
    // An Android phone has one card token per computer, so the next card can arrive while the last one's end is under way.
    const reused = previous?.push_token === input.pushToken
    const reopened = reused && this.cards.get(deviceKey)?.fsm.phase === "ending" && this.android(deviceKey)
    const same = reused && !reopened
    const hydratedMeta = same && previous ? parseCardMeta(previous.state) : null
    const row: LiveCardRow = {
      device_key: deviceKey,
      activity_id: input.activityId,
      push_token: input.pushToken,
      keep_seconds: keep,
      locale,
      started_at: same && previous ? previous.started_at : Math.max(now, reopened && previous ? previous.started_at + 1 : 0),
      focus_session: same && previous ? previous.focus_session : null,
      state: same && previous ? previous.state : null,
    }
    const existingCard = same ? this.cards.get(deviceKey) : undefined
    const initialCandidates = this.candidates(row)
    const initialFocus = pickFocus(initialCandidates, existingCard?.fsm.focus, now, this.follow, this.holdMs)
    const currentSeq = same ? Math.max(existingCard?.fsm.seq ?? 0, hydratedMeta?.seq ?? 0) : 0
    const cardStartedAt = input.startedAt ?? row.started_at
    const pastGrace = now - cardStartedAt >= REGISTER_GRACE_MS || (same && currentSeq > 0)
    const adopting = same && existingCard?.fsm.phase === "adopting"
    if (!initialFocus && !adopting && pastGrace) {
      if (previous && !reused) {
        if (previousAlert) {
          void previousAlert.done.then(() => {
            if (!this.closed) void this.postEnd(previous)
          })
        } else {
          void this.postEnd(previous)
        }
      }
      if (same && previous) {
        this.drop(previous)
      } else {
        if (previous) this.resolveDelegatedRetry(existingCard ?? this.cards.get(deviceKey), previous)
        this.store.deleteLiveCard(deviceKey)
        this.retireCard(deviceKey)
      }
      const dismissAtMs = this.lockDismissal(row)
      return {
        ok: true,
        action: "end",
        ...(dismissAtMs !== undefined ? { dismissAtMs } : {}),
        diagnostics: this.diagnostics(deviceKey, existingCard, initialCandidates.length, null, null),
      }
    }
    if (!same && previous) this.resolveDelegatedRetry(existingCard ?? this.cards.get(deviceKey), previous)
    this.store.putLiveCard(row)
    if (!same) this.resetCard(deviceKey)
    const current = this.card(deviceKey)
    if (same && hydratedMeta && current.fsm.seq === 0) this.hydrateMeta(current, hydratedMeta)
    if (!same && previousAlert) {
      current.previousAlert = previousAlert
      this.dispatchCard(current, { type: "WaitPreviousAlert", noticeKey: previousAlert.noticeKey })
    }
    this.armRotate(deviceKey)
    if (this.trackPruneTimer) this.pruneTracks(this.store.listLiveCards())
    // A token rotation does not cancel an already transmitted alert. Wait for its outcome before retrying it
    // on the replacement or sending a banner for an event the replacement no longer shows.
    const refresh = () => {
      if (this.closed || this.cards.get(deviceKey) !== current) return
      current.previousAlert = undefined
      if (current.fsm.phase === "waiting_previous_alert") {
        this.dispatchCard(current, { type: "PreviousAlertSettled", urgentRefresh: !same })
      } else if (current.fsm.phase === "ending") {
        this.dispatchCard(current, { type: "PreviousAlertSettled", urgentRefresh: false })
        return
      } else {
        this.schedule(deviceKey, !same)
      }
      if (!same) {
        const replacement = current.fsm.pending?.noticeKey
        for (const key of this.notices.keys()) {
          if (key !== replacement) this.fallback(key, deviceKey)
        }
      }
    }
    if (!same && previousAlert) void previousAlert.done.then(refresh)
    else if (!current.previousAlert) refresh()
    if (previous && !reused) {
      if (previousAlert) {
        void previousAlert.done.then(() => {
          if (!this.closed) void this.postEnd(previous)
        })
      } else {
        void this.postEnd(previous)
      }
    }
    const postRow = this.store.liveCard(deviceKey) ?? row
    const postCard = this.cards.get(deviceKey) ?? current
    const postCandidates = this.candidates(postRow)
    const postFocus = pickFocus(postCandidates, postCard.fsm.focus, this.now(), this.follow, this.holdMs)
    if (postFocus) {
      const track = this.tracks.get(postFocus)
      const phase = track ? cardPhaseFor(track) : null
      if (!postCard.fsm.focus || postCard.fsm.focus.sessionId !== postFocus) {
        postCard.fsm.focus = { sessionId: postFocus, since: this.now() }
      }
      const state = this.render(postRow, postCard, false, postCandidates)
      return {
        ok: true,
        action: "update",
        state,
        diagnostics: this.diagnostics(deviceKey, postCard, postCandidates.length, postFocus, phase),
      }
    }
    return {
      ok: true,
      action: "keep",
      diagnostics: this.diagnostics(deviceKey, postCard, postCandidates.length, null, null),
    }
  }

  /**
   * Bi-directional reconciliation called when the phone comes online / foregrounds or detects a stale card.
   * Cleans up mismatched or orphaned server rows, ends zombie cards with no active focus, or returns a fresh
   * rendered frame (and triggers an APNs push when `stale` is true).
   */
  sync(input: SyncInput): LiveCardSyncReply {
    if (!input.deviceKey) fail("device key required", "unauthorized")
    const deviceKey = input.deviceKey
    const now = this.now()
    const row = this.store.liveCard(deviceKey)
    if (input.activityId === null) {
      if (row) this.drop(row)
      const synthetic: LiveCardRow = {
        device_key: deviceKey,
        activity_id: "",
        push_token: "",
        keep_seconds: DEFAULT_KEEP_SECONDS,
        locale: "zh-Hans",
        started_at: now,
        focus_session: null,
        state: null,
      }
      const candidates = this.candidates(synthetic)
      const focus = pickFocus(candidates, undefined, now, this.follow, this.holdMs)
      const track = focus ? this.tracks.get(focus) : undefined
      return {
        ok: true,
        action: "keep",
        diagnostics: this.diagnostics(deviceKey, undefined, candidates.length, focus ?? null, track ? cardPhaseFor(track) : null),
      }
    }
    if ((row && row.activity_id !== input.activityId) || !row) {
      const refRow: LiveCardRow = row ?? {
        device_key: deviceKey,
        activity_id: input.activityId,
        push_token: "",
        keep_seconds: DEFAULT_KEEP_SECONDS,
        locale: "zh-Hans",
        started_at: input.startedAt ?? now,
        focus_session: null,
        state: null,
      }
      if (row) {
        this.drop(row)
        if (!this.android(deviceKey)) void this.postEnd(row)
      }
      const candidates = this.candidates(refRow)
      const focus = pickFocus(candidates, undefined, now, this.follow, this.holdMs)
      const track = focus ? this.tracks.get(focus) : undefined
      const pastGrace = input.startedAt !== undefined && now - input.startedAt >= REGISTER_GRACE_MS
      if (!focus && pastGrace) {
        const dismissAtMs = this.lockDismissal(refRow)
        return {
          ok: true,
          action: "end",
          ...(dismissAtMs !== undefined ? { dismissAtMs } : {}),
          diagnostics: this.diagnostics(deviceKey, undefined, candidates.length, null, null),
        }
      }
      return {
        ok: true,
        action: "reregister",
        diagnostics: this.diagnostics(deviceKey, undefined, candidates.length, focus ?? null, track ? cardPhaseFor(track) : null),
      }
    }
    const card = this.card(deviceKey)
    if (card.fsm.seq === 0) this.hydrateMeta(card, parseCardMeta(row.state))
    const candidates = this.candidates(row)
    const focus = pickFocus(candidates, card.fsm.focus, now, this.follow, this.holdMs)
    if (!focus) {
      const cardStartedAt = input.startedAt ?? row.started_at
      const inGrace = card.fsm.seq === 0 && cardStartedAt + REGISTER_GRACE_MS > now
      if (card.fsm.phase === "adopting" || inGrace) {
        return {
          ok: true,
          action: "keep",
          diagnostics: this.diagnostics(deviceKey, card, candidates.length, null, null),
        }
      }
      const dismissAtMs = this.lockDismissal(row)
      this.drop(row)
      return {
        ok: true,
        action: "end",
        ...(dismissAtMs !== undefined ? { dismissAtMs } : {}),
        diagnostics: this.diagnostics(deviceKey, card, candidates.length, null, null),
      }
    }
    const track = this.tracks.get(focus)!
    if (card.fsm.phase === "adopting") {
      this.dispatchCard(card, { type: "ClearAdopting" })
    }
    if (card.fsm.focus?.sessionId !== focus) card.fsm.focus = { sessionId: focus, since: now }
    const state = this.render(row, card, false, candidates)
    if (input.stale) {
      this.schedule(deviceKey, true, true)
    } else if (card.fsm.phase === "idle" && this.hasValidTicket(deviceKey)) {
      const hasError = Boolean(card.fsm.lastError)
      const staleByAge =
        card.fsm.lastPushAt !== undefined &&
        now - card.fsm.lastPushAt >= Math.max(this.fsmConfig.heartbeatMs, this.fsmConfig.sureMs)
      const cooldownElapsed =
        card.fsm.lastSyncProbeAt === undefined || now - card.fsm.lastSyncProbeAt >= this.syncProbeCooldownMs
      if ((hasError || staleByAge) && cooldownElapsed) {
        card.fsm.lastSyncProbeAt = now
        if (card.fsm.failure !== undefined) card.fsm.failure = undefined
        this.schedule(deviceKey, true, true)
      }
    }
    return {
      ok: true,
      action: "update",
      state,
      diagnostics: this.diagnostics(deviceKey, card, candidates.length, focus, cardPhaseFor(track)),
    }
  }

  async end(activityId: string, deviceKey?: string): Promise<{ ok: true }> {
    const row = this.store.liveCardByActivity(activityId)
    if (!row || (deviceKey !== undefined && row.device_key !== deviceKey)) return { ok: true }
    await this.endAndDrop(row)
    return { ok: true }
  }

  owns(deviceKey: string | undefined): boolean {
    return deviceKey !== undefined && this.store.liveCard(deviceKey) !== null
  }

  /** Read-only check for whether `deviceKey` currently holds a live card capable of receiving updates/fallbacks. */
  hasDeliverableCard(deviceKey: string): boolean {
    const row = this.store.liveCard(deviceKey)
    if (!row) return false
    const card = this.cards.get(deviceKey)
    if (!card) return this.hasValidTicket(deviceKey)
    return this.deliverable(row, card, !this.fallbackRefused)
  }

  // MARK: sessions

  turnStarted(sessionId: string, prompt: string, options: { continuation?: boolean } = {}) {
    const now = this.now()
    const track = this.track(sessionId, true)!
    Object.assign(track, {
      phase: "running" as TrackPhase,
      stalled: undefined,
      // A continuation's text is the agent's own summary (Codex: "Subagent finished: …"), not something the user asked.
      prompt: options.continuation ? undefined : firstPromptLine(prompt),
      continuation: options.continuation === true,
      turnStartedAt: now,
      lastEventAt: now,
      endedAt: undefined,
      resultNoticeKey: undefined,
      stepKind: undefined,
      stepTool: undefined,
      stepPlain: undefined,
      stepStartedAt: undefined,
      stepToolId: undefined,
      stepToolStatus: undefined,
      toolCount: 0,
      started: new Set<string>(),
      completed: new Set<string>(),
      backgroundOpen: 0,
      approval: undefined,
      question: undefined,
      result: undefined,
      resultCopy: undefined,
      reason: undefined,
      changes: undefined,
      plan: undefined,
      stopped: undefined,
    })
    // v103: the card follows what you last sent; an agent's own continuation does not move it.
    if (!options.continuation) this.follow = sessionId
    this.clearNotices(sessionId, true)
    this.touchAll(false)
  }

  /** v103: the turn's task list changed (`plan` event). */
  plan(sessionId: string, entries: PlanEntry[]) {
    const track = this.tracks.get(sessionId)
    if (!track || (track.phase !== "running" && track.phase !== "waiting")) return
    const next = planProgress(entries)
    const same = next?.index === track.plan?.index && next?.total === track.plan?.total && next?.item === track.plan?.item
    if (same) return
    track.plan = next
    track.lastEventAt = this.now()
    this.touchAll(false)
  }

  tool(sessionId: string, event: { id: string; tool?: string; title: string; kind: ToolKind; status: ToolStatus }) {
    const track = this.tracks.get(sessionId)
    if (track?.phase !== "running") return
    const now = this.now()
    track.lastEventAt = now
    const terminal = event.status === "completed" || event.status === "failed" || event.status === "declined" || event.status === "cancelled"
    const counted = terminal && !track.completed.has(event.id)
    if (counted) {
      track.completed.add(event.id)
      track.toolCount = track.completed.size
    }
    const starting = event.status === "running" || (event.status === "pending" && !track.started.has(event.id))
    let changed = false
    if (starting) {
      track.started.add(event.id)
      const kind = mapKind(event.kind)
      const agent = isSubagentTool(event.tool)
      // A sub-agent's description is a sentence, not a tool name: a short head of it, or nothing (Codex `wait`).
      const title = agent ? subagentStep(event.title, event.tool!) || undefined : clip(event.title, STEP_CHARS)
      const stepTool = agent ? ("agent" as const) : undefined
      changed =
        track.stepToolId !== event.id || track.stepToolStatus !== event.status || track.stepKind !== kind || track.stepPlain !== title || track.stepTool !== stepTool
      if (changed) {
        track.stepToolId = event.id
        track.stepToolStatus = event.status
        track.stepKind = kind
        track.stepTool = stepTool
        track.stepPlain = title
        track.stepStartedAt = now
      }
    }
    // A competing session can still change focus or the other-session line through lastEventAt.
    if (counted || changed || ((terminal || starting) && this.tracks.size > 1)) this.touchAll(false)
  }

  background(sessionId: string, open: number) {
    const track = this.tracks.get(sessionId)
    if (!track || track.backgroundOpen === open) return
    track.backgroundOpen = open
    if (track.phase === "running") this.touchAll(false)
  }

  stalled(sessionId: string, stalled: boolean) {
    const track = this.tracks.get(sessionId)
    if (!track || (track.stalled ?? false) === stalled) return
    track.stalled = stalled || undefined
    if (track.phase === "running") this.touchAll(false)
  }

  /**
   * Returns the devices whose cards will carry the approval. Only those devices defer their banners.
   * `viewOnly` (v182 2304): the card waits on it without a way to decide it and without an alert of its own; no device
   * is covered, so the caller's view-only banner goes out as the one signal.
   */
  armPermission(
    sessionId: string,
    request: { id: string; tool: string; detail: string; kind: ToolKind },
    send: (deviceKey: string) => void,
    options: { viewOnly?: boolean; fallback?: LiveNoticeFallback } = {},
  ): ReadonlySet<string> {
    const track = this.tracks.get(sessionId)
    if (!track) return new Set()
    track.approval = options.viewOnly
      ? { requestId: request.id, tool: "", summary: "", viewOnly: true }
      : { requestId: request.id, tool: request.tool, summary: clip(request.detail, SUMMARY_CHARS) }
    track.stepKind = mapKind(request.kind)
    track.stepTool = undefined
    if (track.phase !== "waiting") track.waitingSince = this.now()
    track.phase = "waiting"
    track.lastEventAt = this.now()
    if (options.viewOnly) {
      this.touchAll(true)
      return new Set()
    }
    return this.carry(track, request.id, send, options.fallback)
  }

  /** Same for a question (B-3: the card's 「打开作答 ↗」 stands in for the notification; deviation §1203). */
  armQuestion(
    sessionId: string,
    request: { id: string; questions: { question: string }[] },
    send: (deviceKey: string) => void,
    fallback?: LiveNoticeFallback,
  ): ReadonlySet<string> {
    const track = this.tracks.get(sessionId)
    if (!track) return new Set()
    track.question = { requestId: request.id, title: clip(request.questions[0]?.question ?? "", QUESTION_CHARS), count: request.questions.length }
    if (track.phase !== "waiting") track.waitingSince = this.now()
    if (!track.approval) track.phase = "waiting"
    track.lastEventAt = this.now()
    return this.carry(track, request.id, send, fallback)
  }

  settle(sessionId: string, requestId: string) {
    this.notices.delete(waitNoticeKey(sessionId, requestId))
    const track = this.tracks.get(sessionId)
    if (!track) return
    const matched = track.approval?.requestId === requestId || track.question?.requestId === requestId
    if (track.approval?.requestId === requestId) track.approval = undefined
    if (track.question?.requestId === requestId) track.question = undefined
    // Answered: the agent goes on, so the card shows it running now instead of holding the 等你 rank until the
    // agent's next status (device test 11-08: an answered question kept the card).
    if (track.phase === "waiting" && matched) {
      if (!track.approval && !track.question) track.phase = "running"
      track.lastEventAt = this.now()
      this.touchAll(true)
    }
  }

  status(sessionId: string, status: "running" | "idle" | "waiting", end?: LiveTurnEnd) {
    const track = this.tracks.get(sessionId)
    if (!track) return
    track.lastEventAt = this.now()
    if (status === "idle") {
      this.finish(track, end ?? { phase: "done" })
      return
    }
    if (status === "waiting") {
      if (!track.approval && !track.question) return
      if (track.phase !== "waiting") track.waitingSince = this.now()
      track.phase = "waiting"
      this.touchAll(true)
      return
    }
    if (track.phase === "running" && !track.approval && !track.question) return
    track.approval = undefined
    track.question = undefined
    track.phase = "running"
    this.touchAll(true)
  }

  /** Returns the devices covered by this result and arms a banner for each pending card independently. */
  takeResult(sessionId: string, send: (deviceKey: string) => void, fallback?: LiveNoticeFallback): ReadonlySet<string> {
    const track = this.tracks.get(sessionId)
    const key = track && alertKey(track)
    const notice = key ? this.notices.get(key) : undefined
    if (!notice?.result) return new Set()
    notice.send = send
    if (fallback?.prepare) notice.prepareFallback = fallback.prepare
    if (fallback?.onDelivered) notice.onFallbackDelivered = fallback.onDelivered
    return new Set(notice.cards.keys())
  }

  forget(sessionId: string) {
    this.tracks.delete(sessionId)
    if (this.follow === sessionId) this.follow = undefined
    this.clearNotices(sessionId)
    this.touchAll(true)
  }

  /**
   * Startup: the cards the last process left stay on the phones. A turn the restart cut short is continued a few seconds
   * later and updates the same activity; a card that still has nothing to show after `holdMs` ends as before.
   */
  adoptAll(holdMs = ADOPT_HOLD_MS) {
    if (this.closed) return
    const rows = this.store.listLiveCards()
    if (!this.options.gateway) {
      for (const row of rows) this.drop(row)
      return
    }
    for (const row of rows) {
      const key = row.device_key
      const card = this.card(key)
      this.hydrateMeta(card, parseCardMeta(row.state))
      this.dispatchCard(card, { type: "StartAdopting", holdMs })
      this.armRotate(key)
    }
  }

  /** Every card ends now (shutdown in tests, or a card nobody can update any more). */
  async abandonAll() {
    if (this.trackPruneTimer) clearTimeout(this.trackPruneTimer)
    this.trackPruneTimer = undefined
    const rows = this.store.listLiveCards()
    if (rows.length === 0) return
    if (this.options.gateway) await Promise.all(rows.map((row) => this.postEnd(row)))
    for (const row of rows) this.drop(row)
  }

  /** Cancels all pending timers without ending cards on the phones (for clean shutdown/restart). */
  close() {
    this.closed = true
    this.watchdog.close()
    if (this.trackPruneTimer) clearTimeout(this.trackPruneTimer)
    this.trackPruneTimer = undefined
    for (const key of [...this.startTimers.keys()]) this.cancelStart(key)
    for (const card of this.cards.values()) {
      this.dispatchCard(card, { type: "Close" })
      card.timers.clearAll()
      card.abort?.abort()
      card.abort = undefined
      this.resolveSettledWaiters(card)
      this.resolveEndWaiters(card, false)
    }
  }

  /** Ends and drops any registered card for `deviceKey` (including already-deleted revoked/replaced rows). */
  dropDeviceCard(deviceKey: string, ticketOverride?: string): void
  dropDeviceCard(deviceKey: string, rowOverride?: LiveCardRow | null, ticketOverride?: string): void
  dropDeviceCard(deviceKey: string, rowOrTicket?: LiveCardRow | null | string, ticketOverride?: string) {
    const rowOverride = typeof rowOrTicket === "string" ? undefined : (rowOrTicket ?? undefined)
    const ticket = typeof rowOrTicket === "string" ? rowOrTicket : ticketOverride
    this.startSent.delete(deviceKey)
    this.cancelStart(deviceKey)
    const dbRow = this.store.liveCard(deviceKey)
    const row = rowOverride ?? dbRow
    const existing = this.cards.get(deviceKey)
    if (!row) {
      if (existing && (existing.fsm.phase !== "ending" || !dbRow)) {
        this.forceRetireCard(deviceKey, existing)
      }
      return
    }
    const stillInDb = dbRow !== null && dbRow.push_token === row.push_token && dbRow.started_at === row.started_at
    if (stillInDb) {
      if (existing?.fsm.phase === "ending" || existing?.fsm.phase === "closed") return
      void this.endAndDrop(row, undefined, ticket)
      return
    }
    this.forceRetireCard(deviceKey, existing)
    if (!this.closed && this.options.gateway && ticket && isPushTicket(ticket)) {
      void this.postEnd(row, undefined, ticket)
    }
  }

  /** Resumes pushing when a device whose card failed without a retry timer (e.g. missing/dropped ticket) registers a fresh push ticket. */
  pushRegistered(deviceKey: string) {
    if (this.closed) return
    const row = this.store.liveCard(deviceKey)
    if (!row) {
      this.considerStarts(this.store.listLiveCards())
      return
    }
    const card = this.cards.get(deviceKey)
    if (!card) return
    this.dispatchCard(card, { type: "PushRegistered" })
  }

  /** Test and debug view: what each card would show now. */
  snapshot(deviceKey: string): Record<string, unknown> | undefined {
    const row = this.store.liveCard(deviceKey)
    const card = this.cards.get(deviceKey)
    if (!row || !card) return undefined
    return this.render(row, card, false)
  }

  // MARK: focus

  private carry(track: Track, requestId: string, send: (deviceKey: string) => void, fallback?: LiveNoticeFallback): ReadonlySet<string> {
    const rows = this.store.listLiveCards()
    const key = waitNoticeKey(track.sessionId, requestId)
    const notice = this.planNotice(track, key, rows, false, fallback, requestId)
    notice.send = send
    const covered = new Set(notice.cards.keys())
    this.touchAll(true, rows, key)
    return covered
  }

  private planNotice(
    track: Track,
    key: string,
    rows: readonly LiveCardRow[],
    result: boolean,
    fallback?: LiveNoticeFallback,
    requestId?: string,
  ): Notice {
    const atomicFallback = Boolean(fallback?.atomic ?? fallback?.prepare)
    const kind = alertKind(track)
    const eventId = kind
      ? (this.options.resolveEventId?.({ sessionId: track.sessionId, requestId, kind }) ?? undefined)
      : undefined
    const notice: Notice = {
      sessionId: track.sessionId,
      ...(requestId ? { requestId } : {}),
      ...(eventId ? { eventId } : {}),
      result,
      cards: new Map(),
      ...(fallback?.prepare ? { prepareFallback: fallback.prepare } : {}),
      ...(fallback?.onDelivered ? { onFallbackDelivered: fallback.onDelivered } : {}),
      atomicFallback,
    }
    if (alertKey(track) === key) {
      for (const row of rows) {
        const card = this.card(row.device_key)
        if (!this.deliverable(row, card, atomicFallback)) continue
        const isFocused = this.focusFor(row, card) === track.sessionId
        if (result && track.phase === "done") {
          notice.cards.set(row.device_key, "absorbed")
          this.options.onNoticeAbsorbed?.({
            deviceKey: row.device_key,
            sessionId: track.sessionId,
            eventId,
            kind: "done",
            reason: isFocused ? "done_silent" : "card_active_absorbs_done",
          })
        } else if (isFocused) {
          notice.cards.set(row.device_key, "pending")
        }
      }
    }
    this.notices.set(key, notice)
    return notice
  }

  private fallback(key: string, deviceKey: string) {
    const notice = this.notices.get(key)
    if (notice?.cards.get(deviceKey) !== "pending") return
    if (notice.delegated?.has(deviceKey)) {
      // Hard invariant: once a request carries { deliveryId, fallback }, never emit an out-of-band banner.
      notice.cards.delete(deviceKey)
      notice.delegated.delete(deviceKey)
      notice.sealedFallbacks?.delete(deviceKey)
      this.releaseRetiredNotice(key, notice)
      return
    }
    notice.cards.delete(deviceKey)
    notice.sealedFallbacks?.delete(deviceKey)
    notice.send?.(deviceKey)
    this.releaseRetiredNotice(key, notice)
  }

  private releaseRetiredNotice(key: string, notice: Notice) {
    if (notice.retired && ![...notice.cards.values()].includes("pending")) this.notices.delete(key)
  }

  private isNoticeHeldByCard(key: string, deviceKey: string): boolean {
    const card = this.cards.get(deviceKey)
    if (!card) return false
    return (
      card.fsm.pending?.noticeKey === key ||
      card.fsm.inflight?.frame.noticeKey === key ||
      card.previousAlert?.noticeKey === key ||
      (card.fsm.retryDelivery?.noticeKey === key && card.fsm.retryDelivery.delegated === true)
    )
  }

  private releaseRetiredNotices(deviceKey?: string) {
    for (const [key, notice] of [...this.notices]) {
      if (!notice.retired) continue
      const targets = deviceKey ? (notice.cards.has(deviceKey) ? [deviceKey] : []) : [...notice.cards.keys()]
      for (const target of targets) {
        if (notice.cards.get(target) === "pending" && !this.isNoticeHeldByCard(key, target)) {
          this.fallback(key, target)
        }
      }
      this.releaseRetiredNotice(key, notice)
    }
  }

  private clearNotices(sessionId: string, sendPendingResults = false) {
    for (const [key, notice] of [...this.notices]) {
      if (notice.sessionId !== sessionId) continue
      if (!sendPendingResults || !notice.result) {
        this.notices.delete(key)
        continue
      }
      notice.retired = true
      for (const deviceKey of [...notice.cards.keys()]) {
        // A queued, in-flight, or gateway-delegated result still owns its delivery until it is replaced or responds.
        if (!this.isNoticeHeldByCard(key, deviceKey)) {
          this.fallback(key, deviceKey)
        }
      }
      this.releaseRetiredNotice(key, notice)
    }
  }

  private finish(track: Track, end: LiveTurnEnd) {
    const now = this.now()
    this.clearNotices(track.sessionId, true)
    track.approval = undefined
    track.question = undefined
    track.endedAt = now
    track.backgroundOpen = 0
    track.stalled = undefined
    // v115 (replaces deviation §1205, where it left the card): a turn the user stopped stays as 「已中断」, quietly.
    const stopped = end.phase === "interrupted" && !end.silent
    const failed = !stopped && (end.silent || end.phase === "failed")
    track.phase = failed ? "failed" : "done"
    track.stopped = stopped || undefined
    track.resultNoticeKey = stopped ? undefined : `${track.sessionId}:result:${crypto.randomUUID()}`
    track.reason = end.silent ? { code: "agent_silent" } : stopped ? undefined : end.reason
    track.changes = end.changes
    const text = !stopped && end.result ? firstSentence(end.result.replace(/^Error: /, ""), RESULT_CHARS) : ""
    track.result = text || undefined
    track.resultCopy = failed && !end.silent ? end.copy : undefined
    const rows = this.store.listLiveCards()
    this.pruneTracks(rows)
    const key = alertKey(track)
    if (key) this.planNotice(track, key, rows, true, end.atomicFallback ? { atomic: true } : undefined)
    this.touchAll(true, rows, key)
  }

  private candidates(row: LiveCardRow): FocusCandidate[] {
    return candidatesForTracks(this.tracks.values(), row, this.now(), this.lingerMs)
  }

  /** How long a finished turn keeps the card when nothing else runs. */
  private stayMs(track: Track, row: LiveCardRow): number {
    return stayMsForTrack(track, row, this.lingerMs)
  }

  private focusFor(row: LiveCardRow, card: Card): string | undefined {
    return pickFocus(this.candidates(row), card.fsm.focus, this.now(), this.follow, this.holdMs)
  }

  private pruneTracks(rows: readonly LiveCardRow[]) {
    if (this.trackPruneTimer) clearTimeout(this.trackPruneTimer)
    this.trackPruneTimer = undefined
    if (this.closed) return
    const now = this.now()
    const keep = rows.reduce((longest, row) => Math.max(longest, row.keep_seconds * 1000),
      this.options.trackKeepMs ?? DEFAULT_KEEP_SECONDS * 1000)
    let next = Infinity
    for (const [id, track] of this.tracks) {
      if (track.phase !== "done" && track.phase !== "failed") continue
      const due = (track.endedAt ?? now) + keep
      if (due <= now) {
        this.tracks.delete(id)
        this.clearNotices(id, true)
      } else next = Math.min(next, due)
    }
    if (next === Infinity) return
    this.trackPruneTimer = setTimeout(() => {
      if (!this.closed) this.pruneTracks(this.store.listLiveCards())
    }, next - now)
    this.trackPruneTimer.unref?.()
  }

  // MARK: pushing

  private touchAll(urgent: boolean, rows = this.store.listLiveCards(), noticeKey?: string) {
    this.touches += 1
    for (const row of rows) {
      const key = row.device_key
      this.schedule(key, urgent)
      if (!noticeKey) continue
      const card = this.cards.get(key)
      if (!card?.previousAlert && card?.fsm.pending?.noticeKey !== noticeKey && card?.fsm.inflight?.frame.noticeKey !== noticeKey) {
        this.fallback(noticeKey, key)
      }
    }
    this.considerStarts(rows)
  }

  // MARK: push-to-start (r70 1.2a)

  /**
   * Something runs or waits and a phone that allows it has no card from this computer: start one by push, so a turn
   * begun in the terminal or while the app was killed still shows. One start per phone per busy stretch — rudderd cannot
   * update or end an iPhone's card until the phone wakes and registers its activity token. An Android phone's card takes
   * updates on the token that started it and is adopted at once (`adoptStarted`).
   */
  private startableCache(): { devices: DeviceRow[]; startables: Map<string, LiveStart | undefined> } {
    const rev = this.store.devicesRevision
    if (rev !== this.cachedStartablesRev) {
      const devices = dedupDevicesByEndpoint(this.store.listDevices())
      const startables = new Map<string, LiveStart | undefined>()
      for (const device of devices) {
        startables.set(
          device.session_key,
          device.push_token && isPushTicket(device.push_token) ? readLiveStart(device.live_start) : undefined,
        )
      }
      this.cachedStartablesRev = rev
      this.cachedDevices = devices
      this.cachedStartables = startables
    }
    return { devices: this.cachedDevices, startables: this.cachedStartables }
  }

  private considerStarts(rows: readonly LiveCardRow[]) {
    if (this.closed || !this.options.gateway || this.startRefused) return
    if (!this.busy(DEFAULT_KEEP_SECONDS)) {
      this.startSent.clear()
      for (const key of [...this.startTimers.keys()]) this.cancelStart(key)
      return
    }
    const registered = new Set(rows.map((row) => row.device_key))
    const { devices, startables } = this.startableCache()
    const registeredEndpoints = new Set<string>()
    for (const device of devices) {
      if (registered.has(device.session_key) && device.push_endpoint) registeredEndpoints.add(device.push_endpoint)
    }
    for (const device of devices) {
      const key = device.session_key
      if (registered.has(key) || (device.push_endpoint && registeredEndpoints.has(device.push_endpoint))) continue
      if (this.startSent.has(key) || this.startTimers.has(key) || !startables.get(key)) continue
      const timer = setTimeout(() => {
        this.startTimers.delete(key)
        void this.start(key)
      }, this.startDelayMs)
      timer.unref?.()
      this.startTimers.set(key, timer)
    }
  }

  private startable(device: DeviceRow, checkRegistered = true): LiveStart | undefined {
    if (!device.push_token || !isPushTicket(device.push_token)) return undefined
    if (checkRegistered && this.store.liveCard(device.session_key)) return undefined
    return this.startableCache().startables.get(device.session_key) ?? readLiveStart(device.live_start)
  }

  private cancelStart(deviceKey: string) {
    const timer = this.startTimers.get(deviceKey)
    if (timer) clearTimeout(timer)
    this.startTimers.delete(deviceKey)
  }

  private busy(keepSeconds: number): boolean {
    const now = this.now()
    return [...this.tracks.values()].some(
      (track) => (track.phase === "running" || track.phase === "waiting") && !((track.endedAt ?? Number.POSITIVE_INFINITY) + keepSeconds * 1000 <= now),
    )
  }

  private async start(deviceKey: string) {
    if (this.closed) return
    if (!this.android(deviceKey)) return this.postStart(deviceKey)
    if (this.starting.has(deviceKey)) return
    this.starting.add(deviceKey)
    try {
      await this.postStart(deviceKey)
    } finally {
      this.starting.delete(deviceKey)
    }
  }

  private downgradeOthers(status: number, message: string | undefined, others: Record<string, unknown> | undefined): boolean {
    if (status !== 400 || !others || !message?.includes("contentState.others carries only")) return false
    if (others.activeTotal !== undefined || others.waitKinds !== undefined) {
      this.summaryRefused = true
      delete others.activeTotal
      delete others.waitKinds
      return true
    }
    if (others.wait !== undefined) {
      this.waitRefused = true
      delete others.wait
      return true
    }
    return false
  }

  private async postStart(deviceKey: string) {
    if (this.closed) return
    const device = this.store.deviceByKey(deviceKey)
    const start = device ? this.startable(device) : undefined
    if (!device || !start || this.startSent.has(deviceKey) || this.startRefused || !this.busy(start.keepSeconds)) return
    const now = this.now()
    const row: LiveCardRow = {
      device_key: deviceKey,
      activity_id: "",
      push_token: start.token,
      keep_seconds: start.keepSeconds,
      locale: start.locale,
      started_at: now,
      focus_session: null,
      state: null,
    }
    const focus = pickFocus(this.candidates(row), undefined, now, this.follow, this.holdMs)
    const track = focus ? this.tracks.get(focus) : undefined
    if (!focus || !track) return
    const card = this.newCard(deviceKey, now, focus)
    const touches = this.touches
    const contentState = this.render(row, card, true)
    const key = alertKey(track)
    const notice = key ? this.notices.get(key) : undefined
    // Push-to-start needs an alert, even when this phone already has a banner for the waiting event.
    const rawKind = alertKind(track)
    const kind = notice && notice.cards.get(deviceKey) !== "pending" ? "started" : rawKind && rawKind !== "done" ? rawKind : "started"
    const alert = () => this.alertFor(start.locale, kind) ?? this.alertFor(start.locale, "started")
    // Clear on the lock screen without the app: only the phone's own id for this pairing, its colour, and a date.
    const attributes: Record<string, unknown> = { accountId: start.accountId, startedAt: swiftSeconds(now) }
    const name = this.options.machineName?.() ?? ""
    if (name) attributes.machineNameSealed = sealLive(deviceKey, clip(name, TITLE_CHARS), { field: "machineName", sessionId: "" })
    if (start.hue !== undefined) attributes.machineHue = start.hue
    const body: Record<string, unknown> = {
      ticket: device.push_token,
      kind: "liveactivity",
      token: start.token,
      priority: 10,
      event: "start",
      attributesType: "RudderComputerAttributes",
      attributes,
      contentState,
      staleDate: Math.floor(now / 1000) + CARD_STALE_SECONDS,
      relevanceScore: relevance(contentState.phase),
      alert: alert(),
    }
    if (!this.scopeRefused && device && !device.push_endpoint && this.options.onEndpointResolved !== undefined) {
      body.scope = this.store.pushScope()
    }
    this.startSent.add(deviceKey)
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (this.closed) return
      let response: Response
      try {
        response = await this.fetch(`${this.options.gateway}/v1/push`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        })
      } catch (error) {
        if (this.closed) return
        if (attempt === 1) continue
        this.startSent.delete(deviceKey)
        this.log(`live-card: device ${deviceKey.slice(0, 8)} start: gateway unreachable: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      if (this.closed) {
        void response.body?.cancel().catch(() => undefined)
        return
      }
      if (response.ok) {
        const okReply = (await response.json().catch(() => ({}))) as { endpoint?: string }
        if (this.closed) return
        if (typeof okReply.endpoint === "string" && okReply.endpoint && device.push_token) {
          this.options.onEndpointResolved?.(device.id, device.push_token, okReply.endpoint)
        }
        if (this.android(deviceKey)) {
          card.fsm.alerted = key
          card.fsm.asked = requestOf(contentState)
          this.adoptStarted({ ...row, activity_id: `android:${start.token.slice(0, 16)}`, focus_session: focus }, card, touches !== this.touches)
        }
        return
      }
      if (response.status >= 500 && attempt === 1) continue
      const reply = (await response.json().catch(() => ({}))) as { error?: string; reason?: string; message?: string; detail?: string }
      if (this.closed) return
      if (response.status === 400 && body.scope !== undefined && `${reply.error ?? ""} ${reply.message ?? ""} ${reply.detail ?? ""}`.includes("scope")) {
        if (!this.scopeRefused) {
          this.log(`live-card: gateway rejected scope (${reply.message ?? reply.error ?? "400"}); endpoint attachment disabled until restart`)
        }
        this.scopeRefused = true
        delete body.scope
        attempt = 0
        continue
      }
      if (this.downgradeOthers(response.status, reply.message, contentState.others as Record<string, unknown> | undefined)) {
        attempt = 0
        continue
      }
      if (this.ladder.refused(response.status, body.alert, reply.message)) {
        body.alert = alert()
        attempt = 0
        continue
      }
      if (response.status === 400 && /event|attributes/.test(reply.message ?? "")) {
        // A gateway older than r70 1.2a: cards start from the phone only, as before.
        this.startRefused = true
        this.log("live-card: the push gateway does not start cards yet; the phone starts them")
        return
      }
      if ((response.status === 410 && reply.reason && BAD_TICKET_REASONS.has(reply.reason)) || (response.status === 400 && reply.error === "bad_ticket")) {
        if (this.store.clearDevicePushToken(device.id, device.push_token!)) this.options.onTicketDropped?.(device, reply.reason ?? reply.error ?? "bad_ticket")
        this.startSent.delete(deviceKey)
        return
      }
      if (response.status === 410 && this.android(deviceKey)) {
        // The card token is permanent, so `live_start` stays; `startSent` holds the next try until the next busy stretch.
        this.log(`live-card: device ${deviceKey.slice(0, 8)} start refused with 410 ${reply.reason ?? ""}`.trimEnd())
        return
      }
      if (response.status === 410) {
        // Compare against the token we sent so a concurrent rotation or withdrawal is never wiped.
        const fresh = this.store.deviceByKey(deviceKey)
        const matchesSent = readLiveStart(fresh?.live_start)?.token === start.token
        if (fresh && matchesSent) {
          this.store.setDeviceLiveStart(deviceKey, null)
          this.options.onLiveStartDropped?.(fresh, reply.reason ?? reply.error ?? "live_start_gone")
        }
        this.startSent.delete(deviceKey)
        this.log(`live-card: device ${deviceKey.slice(0, 8)} push-to-start token gone`)
        return
      }
      this.log(`live-card: device ${deviceKey.slice(0, 8)} start failed with ${response.status} ${reply.error ?? ""}`.trimEnd())
      return
    }
  }

  /** Takes over the card an Android phone just opened by push. `outdated`: something changed since its frame was drawn. */
  private adoptStarted(row: LiveCardRow, card: Card, outdated: boolean) {
    if (this.closed) return
    const key = row.device_key
    if (this.store.liveCard(key)?.push_token === row.push_token) {
      // The phone registered meanwhile, and the start may have reached it after that card's first update.
      this.schedule(key, true)
      return
    }
    // Unpaired, withdrew `liveStart`, or has another card by now.
    const device = this.store.deviceByKey(key)
    if (!device || this.startable(device)?.token !== row.push_token) return
    this.startSent.delete(key)
    this.store.putLiveCard(row)
    this.retireCard(key)
    this.cards.set(key, card)
    this.watchdog.syncLifecycle(this.cards.size)
    if (this.trackPruneTimer) this.pruneTracks(this.store.listLiveCards())
    this.dispatchCard(card, { type: "ArmHeartbeat", busy: true })
    if (outdated) this.schedule(key, true)
  }

  // MARK: FSM shell orchestration

  private schedule(deviceKey: string, urgent: boolean, reassert = false) {
    if (this.closed) return
    const card = this.card(deviceKey)
    this.dispatchCard(card, { type: "Schedule", urgent, reassert })
  }

  private flush(deviceKey: string, reassert = false) {
    if (this.closed) return
    const row = this.store.liveCard(deviceKey)
    const card = this.cards.get(deviceKey)
    if (!row || !card || card.fsm.phase === "waiting_previous_alert" || card.fsm.phase === "ending" || card.fsm.phase === "closed") return
    const now = this.now()
    const candidates = this.candidates(row)
    const focus = pickFocus(candidates, card.fsm.focus, now, this.follow, this.holdMs)
    if (!focus) {
      if (card.fsm.phase === "adopting") return
      const grace = row.started_at + REGISTER_GRACE_MS - now
      if (card.fsm.seq === 0 && grace > 0) {
        this.dispatchCard(card, { type: "ArmGrace", deadlineMs: now + grace })
        return
      }
      void this.endAndDrop(row, this.lockDismissal(row))
      return
    }
    if (card.fsm.focus?.sessionId !== focus) card.fsm.focus = { sessionId: focus, since: now }
    const busy = candidates.some((candidate) => candidate.phase === "running" || candidate.phase === "waiting")
    const track = this.tracks.get(focus)!
    const key = alertKey(track)
    const notice = key ? this.notices.get(key) : undefined
    // A view-only approval or successful done never alerts on the card; its first frame still goes at 10.
    const viewOnly = track.phase === "waiting" && track.approval?.viewOnly === true
    const silentDone = track.phase === "done"
    const reuse = key !== undefined && card.fsm.retryDelivery?.noticeKey === key && notice?.cards.get(deviceKey) === "pending"
    const fresh = key !== undefined && key !== card.fsm.alerted
    const alert = !viewOnly && !silentDone && ((fresh && (!notice || notice.cards.get(deviceKey) === "pending")) || reuse)
    const quietSure = fresh && (viewOnly || silentDone)
    if (alert || quietSure) card.fsm.alerted = key
    const state = this.render(row, card, true, candidates)
    card.fsm.lastSentAt = now
    this.dispatchCard(card, { type: "ArmDismiss", deadlineMs: this.dismissDeadline(row, track, busy) })
    const kind: AlertKind | undefined = reuse ? card.fsm.retryDelivery!.kind : alert ? alertKind(track) : undefined
    const deliveryId = kind ? (reuse ? card.fsm.retryDelivery!.deliveryId : crypto.randomUUID()) : undefined
    const urgent = state.approval !== undefined || state.question !== undefined || state.viewOnly === true
    this.dispatchCard(card, {
      type: "EnqueueFrame",
      frame: {
        state: { row, state },
        forceSure: alert || reassert || quietSure,
        kind,
        deliveryId,
        noticeKey: key,
        focus,
        gen: card.fsm.gen,
        busy,
        urgent,
        requestId: requestOf(state),
        breakRetry: fresh || reassert,
      },
    })
  }

  private dismissDeadline(row: LiveCardRow, shown: Track, busy: boolean): number | null {
    if (this.closed || shown.endedAt === undefined || (shown.phase !== "done" && shown.phase !== "failed")) return null
    const stay = busy && !shown.stopped ? this.holdMs : this.stayMs(shown, row)
    return shown.endedAt + stay
  }

  private dispatchCard(card: Card, event: CardFsmEvent<CardFramePayload>) {
    if (this.closed && event.type !== "Close") return
    const result = stepCardFsm(card.fsm, event, {
      nowMs: this.now(),
      randomUnit: (this.options.random ?? Math.random)(),
      config: this.fsmConfig,
    })
    card.fsm = result.state
    for (const eff of result.effects) {
      this.executeEffect(card, eff)
    }
    if (!this.closed) this.releaseRetiredNotices(card.deviceKey)
  }

  private executeEffect(card: Card, eff: CardFsmEffect<CardFramePayload>) {
    switch (eff.type) {
      case "ArmTimer":
        card.timers.arm(eff.kind, eff.deadlineMs, this.now, () => {
          if (this.closed || card.fsm.phase === "closed") return
          this.dispatchCard(card, { type: "TimerFired", kind: eff.kind, gen: eff.gen })
        })
        return
      case "ClearTimer":
        card.timers.clear(eff.kind)
        return
      case "ClearAllTimers":
        card.timers.clearAll()
        return
      case "ScheduleDispatch": {
        const gen = eff.gen
        queueMicrotask(() => {
          if (this.closed || card.fsm.phase === "closed") return
          this.dispatchCard(card, { type: "DispatchReady", gen })
        })
        return
      }
      case "FlushNeeded":
        this.flush(card.deviceKey, eff.reassert)
        return
      case "SendUpdate":
        this.launchUpdate(card, eff.frame, eff.priority, eff.gen)
        return
      case "AbortInflight":
        card.abort?.abort()
        card.abort = undefined
        return
      case "SendEnd": {
        const gen = eff.gen
        queueMicrotask(() => {
          if (this.closed || this.cards.get(card.deviceKey) !== card || card.fsm.phase !== "ending" || card.fsm.gen !== gen) return
          const row = this.store.liveCard(card.deviceKey)
          if (!row || !this.holds(row)) {
            this.resolveEndWaiters(card, false)
            this.dispatchCard(card, { type: "Close" })
            return
          }
          void this.launchEnd(card, row, eff.dismissal, eff.ticketOverride, gen)
        })
        return
      }
      case "DropCard": {
        const currentRow = this.store.liveCard(card.deviceKey)
        if (currentRow && this.cards.get(card.deviceKey) === card) {
          this.dropRowAndCard(currentRow, card)
        } else {
          this.resolveEndWaiters(card, false)
        }
        return
      }
      case "RotateCard": {
        const row = this.store.liveCard(card.deviceKey)
        if (row && !this.android(card.deviceKey)) void this.rotate(row)
        return
      }
      case "FallbackNotice":
        this.fallback(eff.noticeKey, card.deviceKey)
        return
      case "ResolveDelegatedFallback": {
        const notice = this.notices.get(eff.noticeKey)
        if (notice?.cards.get(card.deviceKey) !== "pending") {
          notice?.delegated?.delete(card.deviceKey)
          notice?.sealedFallbacks?.delete(card.deviceKey)
          if (notice) this.releaseRetiredNotice(eff.noticeKey, notice)
          return
        }
        const row = this.store.liveCard(card.deviceKey)
        const fallbackPayload =
          notice.sealedFallbacks?.get(card.deviceKey) ?? notice.prepareFallback?.(card.deviceKey) ?? undefined
        const sessionId = notice.sessionId
        const requestId = notice.requestId
        const eventId = notice.eventId
        notice.cards.delete(card.deviceKey)
        notice.delegated?.delete(card.deviceKey)
        notice.sealedFallbacks?.delete(card.deviceKey)
        this.releaseRetiredNotice(eff.noticeKey, notice)
        if (!row || !fallbackPayload || !this.options.gateway) {
          this.options.onAlertDelivered?.({
            deviceKey: card.deviceKey,
            sessionId,
            requestId,
            eventId,
            kind: eff.kind,
            deliveryId: eff.deliveryId,
            via: "fallback_resolve",
            outcome: "failed",
            gatewayStatus: "missing_row_or_fallback",
          })
          return
        }
        void this.postFallbackResolve(row, eff.deliveryId, eff.kind, sessionId, requestId, eventId, fallbackPayload)
        return
      }
      case "CheckReassert": {
        if (this.closed || this.cards.get(card.deviceKey) !== card) return
        const track = this.tracks.get(eff.focus)
        if (card.fsm.focus?.sessionId !== eff.focus || track?.phase !== "waiting") return
        if ((track.approval?.requestId ?? track.question?.requestId ?? "") !== eff.requestId) return
        this.flush(card.deviceKey, true)
        return
      }
      case "InflightSettled":
        this.resolveSettledWaiters(card)
        return
    }
  }

  private launchUpdate(card: Card, frame: CardFrame<CardFramePayload>, priority: 5 | 10, gen: number) {
    const { row, state } = frame.state
    if (this.closed || this.cards.get(row.device_key) !== card || !this.holds(row)) {
      queueMicrotask(() => {
        if (this.closed || this.cards.get(row.device_key) !== card) {
          this.resolveSettledWaiters(card)
          return
        }
        if (card.fsm.phase !== "closed") this.dispatchCard(card, { type: "PostSuperseded", gen })
      })
      return
    }
    const notice = frame.noticeKey ? this.notices.get(frame.noticeKey) : undefined
    const kind = notice && notice.cards.get(row.device_key) !== "pending" ? undefined : frame.kind
    const deliveryId = kind ? frame.deliveryId : undefined
    const abort = new AbortController()
    card.abort = abort
    void this.post(row, "update", state, priority, kind, undefined, frame.noticeKey, abort.signal, deliveryId).then((outcome) => {
      if (card.abort === abort) card.abort = undefined
      if (this.closed) {
        this.resolveSettledWaiters(card)
        return
      }
      const sameCard = this.cards.get(row.device_key) === card && this.holds(row)
      if (outcome.status === "superseded") {
        if (!sameCard) {
          this.resolveSettledWaiters(card)
          return
        }
        if (card.fsm.phase !== "closed") this.dispatchCard(card, { type: "PostSuperseded", gen })
        return
      }
      if (outcome.status === "ok") {
        if (!sameCard) {
          this.resolveSettledWaiters(card)
          return
        }
        this.dispatchCard(card, {
          type: "PostSucceeded",
          gen,
          event: "update",
          focus: frame.focus,
          priority,
          noticeKey: frame.noticeKey,
          phase: outcome.phase,
          liveGone: outcome.liveGone,
        })
        if (!outcome.liveGone && this.holds(row)) {
          this.persistMeta(row, card, frame.focus ?? null, outcome.phase)
        }
        return
      }
      if (!sameCard) {
        this.resolveSettledWaiters(card)
        return
      }
      if (card.fsm.lastError !== outcome.error) {
        this.log(`live-card: device ${row.device_key.slice(0, 8)} ${outcome.error}`)
      }
      const focusSnapshot = card.fsm.focus?.sessionId ?? null
      this.dispatchCard(card, {
        type: "PostFailed",
        gen,
        event: "update",
        error: outcome.error,
        retryable: outcome.retryable,
        retryAfterMs: outcome.retryAfterMs,
        dropCard: outcome.dropCard,
        stopPending: outcome.stopPending,
        noticeKey: outcome.noticeKey,
        skipFallback: outcome.skipFallback,
        delegated: outcome.delegated,
      })
      if (!outcome.dropCard && this.holds(row)) {
        this.persistMeta(row, card, focusSnapshot)
      }
    })
  }

  private async launchEnd(card: Card, row: LiveCardRow, dismissal: number | undefined, ticketOverride: string | undefined, gen: number) {
    const outcome = await this.postEnd(row, dismissal, ticketOverride)
    if (this.closed) {
      this.resolveSettledWaiters(card)
      this.resolveEndWaiters(card, false)
      return
    }
    const stillHolds = this.cards.get(row.device_key) === card && this.holds(row)
    if (!stillHolds) {
      this.resolveSettledWaiters(card)
      this.resolveEndWaiters(card, false)
      if (this.cards.get(row.device_key) === card && card.fsm.phase === "ending") {
        this.forceRetireCard(row.device_key, card)
      }
      return
    }
    if (outcome.status === "ok" || outcome.status === "superseded") {
      this.dispatchCard(card, { type: "PostSucceeded", gen, event: "end", priority: 10 })
    } else {
      if (card.fsm.lastError !== outcome.error) {
        this.log(`live-card: device ${row.device_key.slice(0, 8)} ${outcome.error}`)
      }
      this.dispatchCard(card, {
        type: "PostFailed",
        gen,
        event: "end",
        error: outcome.error,
        retryable: false,
        noticeKey: outcome.noticeKey,
        skipFallback: outcome.skipFallback,
      })
    }
  }

  private render(row: LiveCardRow, card: Card, advance: boolean, preparedCandidates?: FocusCandidate[]): Record<string, unknown> {
    const nextSeq = advance ? ++card.fsm.seq : card.fsm.seq
    const result = renderCardState({
      row,
      tracks: this.tracks,
      focusSessionId: card.fsm.focus?.sessionId,
      seq: nextSeq,
      updatedAtSeconds: this.updatedAt(row.device_key),
      arc: card.arc,
      heartbeatDue: card.fsm.heartbeatDue,
      advance,
      preparedCandidates,
      nowMs: this.now(),
      lingerMs: this.lingerMs,
      waitRefused: this.waitRefused,
      summaryRefused: this.summaryRefused,
      getSession: (id) => this.store.getSession(id),
      agentLabel: this.options.agentLabel,
      seal: (text, field, requestId = "", sessionId) =>
        sealLive(row.device_key, text, { field, sessionId: sessionId ?? card.fsm.focus?.sessionId ?? "", requestId }),
      resultCopyChars: RESULT_COPY_CHARS,
      swiftRefUnix: SWIFT_REFERENCE_UNIX,
    })
    if (advance) {
      card.arc = result.nextArc
      card.fsm.heartbeatDue = result.nextHeartbeatDue
    }
    return result.state
  }

  private async endAndDrop(row: LiveCardRow, dismissal?: number, ticketOverride?: string): Promise<boolean> {
    if (!this.holds(row)) return false
    const existing = this.cards.get(row.device_key)
    if (existing?.fsm.phase === "ending" || existing?.fsm.phase === "closed") return false
    const touches = this.touches
    const card = existing ?? this.card(row.device_key)
    if (!existing && card.fsm.seq === 0) this.hydrateMeta(card, parseCardMeta(row.state))
    const done = new Promise<boolean>((resolve) => {
      card.endWaiters.push({ row, resolve })
    })
    this.dispatchCard(card, { type: "BeginEnd", dismissal, ticketOverride })
    const ended = await done
    // A session event during the end, such as a new turn, found the card still registered and started none.
    if (ended && touches !== this.touches && this.android(row.device_key)) this.considerStarts(this.store.listLiveCards())
    return ended
  }

  private lockDismissal(row: LiveCardRow): number | undefined {
    const now = this.now()
    let last: Track | undefined
    for (const track of this.tracks.values()) {
      if (track.phase !== "done" && track.phase !== "failed") continue
      if ((track.endedAt ?? 0) > (last?.endedAt ?? 0)) last = track
    }
    // A stopped turn leaves the lock screen with the card.
    if (last?.endedAt === undefined || last.stopped) return undefined
    const until = last.endedAt + row.keep_seconds * 1000
    return until > now ? until : undefined
  }

  private async postEnd(row: LiveCardRow, dismissal?: number, ticketOverride?: string): Promise<PostOutcome> {
    if (this.closed) return { status: "superseded" }
    const card = this.cards.get(row.device_key)
    const isAndroid = this.android(row.device_key) || row.activity_id.startsWith("android:")
    const state: Record<string, unknown> =
      card && this.holds(row)
        ? this.render(row, card, true)
        : { phase: "done", seq: 1_000_000, sessionId: "", toolCount: 0, ...(isAndroid ? { updatedAt: this.updatedAt(row.device_key, isAndroid) } : {}) }
    const until = dismissal ?? this.now()
    state.dismissAt = swiftSeconds(until)
    return this.post(row, "end", state, 10, undefined, Math.floor(until / 1000), undefined, undefined, undefined, ticketOverride)
  }

  /** The card `row` describes is still the phone's. Android cards share a token, so `started_at` tells them apart. */
  private holds(row: LiveCardRow): boolean {
    if (this.closed) return false
    const live = this.store.liveCard(row.device_key)
    return live?.push_token === row.push_token && live.started_at === row.started_at
  }

  private android(deviceKey: string): boolean {
    const device = this.store.deviceByKey(deviceKey)
    return device !== null && isAndroidPushDevice(device)
  }

  /**
   * When a frame was drawn. The gateway orders an Android phone's cards by it, because they share a token: there it rises
   * with every frame, also within one millisecond and when this computer's clock steps back.
   */
  private updatedAt(deviceKey: string, forceAndroid = false): number {
    if (!forceAndroid && !this.android(deviceKey)) return swiftSeconds(this.now())
    this.lastUpdatedAt = Math.max(this.now(), this.lastUpdatedAt + 1)
    return swiftSeconds(this.lastUpdatedAt)
  }

  private deliverable(row: LiveCardRow, card: Card, atomicFallback = false): boolean {
    if (!this.options.gateway) return false
    const ticket = this.store.deviceByKey(row.device_key)?.push_token
    if (!ticket || !isPushTicket(ticket)) return false
    if (card.fsm.phase === "ending" || card.fsm.phase === "closed") return false
    return card.fsm.failure === undefined || (atomicFallback && !this.fallbackRefused)
  }

  private async post(
    row: LiveCardRow,
    event: "update" | "end",
    contentState: Record<string, unknown>,
    priority: 5 | 10,
    alertKindValue: AlertKind | undefined,
    dismissalDate: number | undefined,
    noticeKey?: string,
    superseded?: AbortSignal,
    deliveryId?: string,
    ticketOverride?: string,
  ): Promise<PostOutcome> {
    if (this.closed || !this.options.gateway) return { status: "superseded" }
    const device = this.store.deviceByKey(row.device_key)
    const ticket = ticketOverride ?? device?.push_token
    if ((!device && !ticketOverride) || !ticket || !isPushTicket(ticket)) {
      return { status: "failed", error: "has no gateway ticket; not pushed", retryable: false, stopPending: true, noticeKey }
    }
    const alert = alertKindValue ? this.alertText(row, alertKindValue) : undefined
    const notice = noticeKey ? this.notices.get(noticeKey) : undefined
    const fallbackPayload =
      alert &&
      !this.fallbackRefused &&
      notice?.prepareFallback &&
      notice.cards.get(row.device_key) === "pending"
        ? (notice.prepareFallback(row.device_key) ?? undefined)
        : undefined
    const others = contentState.others as Record<string, unknown> | undefined
    // Frames rendered before the refusal came back are still queued with the line.
    if (this.summaryRefused && others) {
      delete others.activeTotal
      delete others.waitKinds
    }
    if (this.waitRefused) delete others?.wait
    const body: Record<string, unknown> = {
      ticket,
      kind: "liveactivity",
      token: row.push_token,
      priority,
      event,
      contentState,
      staleDate: Math.floor(this.now() / 1000) + CARD_STALE_SECONDS,
      relevanceScore: relevance(contentState.phase),
    }
    if (!this.scopeRefused && device && !device.push_endpoint && this.options.onEndpointResolved !== undefined) {
      body.scope = this.store.pushScope()
    }
    if (dismissalDate !== undefined) body.dismissalDate = dismissalDate
    if (alert) body.alert = alert
    if (deliveryId && !this.fallbackRefused) body.deliveryId = deliveryId
    if (fallbackPayload && deliveryId && !this.fallbackRefused) {
      body.fallback = fallbackPayload
      if (notice) {
        if (!notice.delegated) notice.delegated = new Set()
        notice.delegated.add(row.device_key)
        if (!notice.sealedFallbacks) notice.sealedFallbacks = new Map()
        notice.sealedFallbacks.set(row.device_key, fallbackPayload)
      }
    }
    const timeout = () => AbortSignal.timeout(this.requestTimeoutMs)
    for (let attempt = 1; attempt <= 2; attempt++) {
      // A newer frame took this one's place: not a failure, nothing to retry or fall back to.
      if (superseded?.aborted || this.closed) return { status: "superseded" }
      let response: Response
      try {
        response = await this.fetch(`${this.options.gateway}/v1/push`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: superseded ? AbortSignal.any([timeout(), superseded]) : timeout(),
        })
      } catch (error) {
        if (superseded?.aborted || this.closed) return { status: "superseded" }
        if (attempt === 1) {
          if (event === "end") continue
          if (deliveryId !== undefined) {
            await sleepUntilAborted(this.inlineRetryDelayMs, superseded)
            if (superseded?.aborted || this.closed) return { status: "superseded" }
            continue
          }
          if (isTransientConnectionReset(error)) {
            await sleepUntilAborted(this.plainResetRetryDelayMs, superseded)
            if (superseded?.aborted || this.closed) return { status: "superseded" }
            continue
          }
        }
        const delegated = body.fallback !== undefined
        const reason = error instanceof Error ? error.message : String(error)
        if (delegated && alertKindValue === "done" && notice) {
          this.options.onAlertDelivered?.({
            deviceKey: row.device_key,
            sessionId: notice.sessionId,
            requestId: notice.requestId,
            eventId: notice.eventId,
            kind: "done",
            deliveryId,
            via: "liveactivity",
            outcome: "live_dedup",
            gatewayStatus: "timeout_delegated",
            reason,
          })
        }
        return {
          status: "failed",
          error: `gateway unreachable: ${reason}`,
          retryable: event === "update",
          noticeKey,
          skipFallback: delegated,
          delegated,
        }
      }
      if (this.closed) {
        void response.body?.cancel().catch(() => undefined)
        return { status: "superseded" }
      }
      if (response.ok) {
        const okReply = (await response.json().catch(() => ({}))) as {
          endpoint?: string
          delivered?: string
          liveGone?: boolean
        }
        if (this.closed) return { status: "superseded" }
        if (device && typeof okReply.endpoint === "string" && okReply.endpoint) {
          this.options.onEndpointResolved?.(device.id, ticket, okReply.endpoint)
        }
        if (event === "update" && noticeKey && notice) {
          notice.delegated?.delete(row.device_key)
          notice.sealedFallbacks?.delete(row.device_key)
          if (okReply.delivered === "fallback") {
            if (notice.cards.delete(row.device_key)) {
              notice.onFallbackDelivered?.(row.device_key)
              this.options.onAlertDelivered?.({
                deviceKey: row.device_key,
                sessionId: notice.sessionId,
                requestId: notice.requestId,
                eventId: notice.eventId,
                kind: alertKindValue ?? "done",
                deliveryId,
                via: "fallback",
                outcome: "alert",
                gatewayStatus: "200:fallback",
              })
              this.releaseRetiredNotice(noticeKey, notice)
            }
          } else if (notice.cards.get(row.device_key) === "pending") {
            notice.cards.set(row.device_key, "accepted")
            if (alertKindValue) {
              this.options.onAlertDelivered?.({
                deviceKey: row.device_key,
                sessionId: notice.sessionId,
                requestId: notice.requestId,
                eventId: notice.eventId,
                kind: alertKindValue,
                deliveryId,
                via: "liveactivity",
                outcome: "alert",
                gatewayStatus: "200:liveactivity",
              })
            }
            this.releaseRetiredNotice(noticeKey, notice)
          }
        }
        return { status: "ok", phase: cardPhaseOf(contentState.phase), liveGone: Boolean(okReply.liveGone && event === "update") }
      }
      if (event === "end" && response.status >= 500 && attempt === 1) continue
      const reply = (await response.json().catch(() => ({}))) as {
        error?: string
        reason?: string
        message?: string
        detail?: string
        fallbackDelivered?: boolean
      }
      if (this.closed) return { status: "superseded" }
      if (
        response.status === 400 &&
        (body.fallback !== undefined || body.deliveryId !== undefined) &&
        /(fallback|deliveryId)/.test(`${reply.error ?? ""} ${reply.message ?? ""} ${reply.detail ?? ""}`) &&
        !/fallback\.(ciphertext|collapseId)/.test(`${reply.message ?? ""} ${reply.detail ?? ""}`)
      ) {
        this.fallbackRefused = true
        notice?.delegated?.delete(row.device_key)
        notice?.sealedFallbacks?.delete(row.device_key)
        delete body.fallback
        delete body.deliveryId
        attempt = 0
        continue
      }
      if (response.status === 400 && body.scope !== undefined && `${reply.error ?? ""} ${reply.message ?? ""} ${reply.detail ?? ""}`.includes("scope")) {
        if (!this.scopeRefused) {
          this.log(`live-card: gateway rejected scope (${reply.message ?? reply.error ?? "400"}); endpoint attachment disabled until restart`)
        }
        this.scopeRefused = true
        delete body.scope
        attempt = 0
        continue
      }
      if (alertKindValue && this.ladder.refused(response.status, body.alert, reply.message)) {
        const plain = this.alertText(row, alertKindValue)
        if (plain) body.alert = plain
        else delete body.alert
        attempt = 0
        continue
      }
      if (response.status === 400 && body.alert && alertKindValue === "question" && /alert/.test(reply.message ?? "")) {
        // A gateway older than B-4 knows no 等你回答 alert: show the question silently rather than not at all.
        this.questionAlertRefused = true
        delete body.alert
        attempt = 0
        continue
      }
      if (this.downgradeOthers(response.status, reply.message, others)) {
        attempt = 0
        continue
      }
      const fallbackDelivered = reply.fallbackDelivered === true
      if (fallbackDelivered && noticeKey) {
        notice?.delegated?.delete(row.device_key)
        notice?.sealedFallbacks?.delete(row.device_key)
        if (notice?.cards.delete(row.device_key)) {
          notice.onFallbackDelivered?.(row.device_key)
          this.options.onAlertDelivered?.({
            deviceKey: row.device_key,
            sessionId: notice.sessionId,
            requestId: notice.requestId,
            eventId: notice.eventId,
            kind: alertKindValue ?? "done",
            deliveryId,
            via: "fallback",
            outcome: "alert",
            gatewayStatus: "410:fallback",
          })
          this.releaseRetiredNotice(noticeKey, notice)
        }
      }
      const delegated = body.fallback !== undefined && !fallbackDelivered
      if ((response.status === 410 && reply.reason && BAD_TICKET_REASONS.has(reply.reason)) || (response.status === 400 && reply.error === "bad_ticket")) {
        notice?.delegated?.delete(row.device_key)
        notice?.sealedFallbacks?.delete(row.device_key)
        if (device && this.store.clearDevicePushToken(device.id, ticket)) this.options.onTicketDropped?.(device, reply.reason ?? reply.error ?? "bad_ticket")
        return {
          status: "failed",
          error: `push failed with ${response.status} ${reply.reason ?? reply.error ?? ""}; ticket dropped`.trimEnd(),
          retryable: false,
          stopPending: true,
          noticeKey: fallbackDelivered ? undefined : noticeKey,
          skipFallback: fallbackDelivered || delegated,
        }
      }
      if (response.status === 410) {
        // HTTP 410 without fallbackDelivered means neither Live Activity nor fallback was delivered
        // (gateway returns 200 when atomic fallback runs, or a legacy gateway ignored fallback).
        notice?.delegated?.delete(row.device_key)
        notice?.sealedFallbacks?.delete(row.device_key)
        return {
          status: "failed",
          error: `push failed with 410 ${reply.reason ?? ""}; card gone`.trimEnd(),
          retryable: false,
          dropCard: event === "update",
          noticeKey: fallbackDelivered ? undefined : noticeKey,
          skipFallback: fallbackDelivered,
          delegated: false,
        }
      }
      const retryable = event === "update" && (response.status === 429 || response.status >= 500)
      const retryAfterMs = this.parseRetryAfterMs(response.headers.get("Retry-After"))
      if (!retryable) {
        notice?.delegated?.delete(row.device_key)
        notice?.sealedFallbacks?.delete(row.device_key)
      }
      return {
        status: "failed",
        error: `push failed with ${response.status} ${reply.error ?? ""}`.trimEnd(),
        retryable,
        retryAfterMs,
        noticeKey,
        skipFallback: retryable ? delegated : false,
        delegated: retryable ? delegated : false,
      }
    }
    return { status: "superseded" }
  }

  /**
   * Resolves a delegated `waiting`/`question`/`failed` delivery through the gateway's `event: "fallback"` endpoint.
   * Never invokes `PushNotifier.notify()`, preserving the hard dedup invariant even when resolution fails.
   */
  private async postFallbackResolve(
    row: LiveCardRow,
    deliveryId: string,
    kind: AlertKind,
    sessionId: string,
    requestId: string | undefined,
    eventId: string | undefined,
    fallbackPayload: LiveFallbackPayload,
  ): Promise<void> {
    if (this.closed || !this.options.gateway) return
    const report = (outcome: "alert" | "live_dedup" | "failed", gatewayStatus: string, reason?: string) => {
      this.options.onAlertDelivered?.({
        deviceKey: row.device_key,
        sessionId,
        requestId,
        eventId,
        kind,
        deliveryId,
        via: "fallback_resolve",
        outcome,
        gatewayStatus,
        reason,
      })
    }
    if (this.fallbackResolveRefused) {
      report("failed", "400:unsupported", "fallback_resolve_refused")
      return
    }
    const body: Record<string, unknown> = {
      kind: "liveactivity",
      token: row.push_token,
      event: "fallback",
      deliveryId,
      fallback: fallbackPayload,
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (this.closed) return
      const currentDevice = this.store.deviceByKey(row.device_key)
      const currentTicket = currentDevice?.push_token
      if (!currentDevice || !currentTicket || !isPushTicket(currentTicket)) {
        report("failed", "no_ticket")
        return
      }
      body.ticket = currentTicket
      if (!this.scopeRefused && !currentDevice.push_endpoint && this.options.onEndpointResolved !== undefined) {
        body.scope = this.store.pushScope()
      } else {
        delete body.scope
      }
      let response: Response
      try {
        response = await this.fetch(`${this.options.gateway}/v1/push`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        })
      } catch (error) {
        if (this.closed) return
        if (attempt === 1) {
          await sleepUntilAborted(this.inlineRetryDelayMs)
          continue
        }
        const reason = error instanceof Error ? error.message : String(error)
        this.log(`live-card: device ${row.device_key.slice(0, 8)} fallback resolve unreachable: ${reason}`)
        report("failed", "network_error", reason)
        return
      }
      if (this.closed) {
        void response.body?.cancel().catch(() => undefined)
        return
      }
      if (response.ok) {
        const okReply = (await response.json().catch(() => ({}))) as {
          endpoint?: string
          delivered?: string
          deduplicated?: boolean
        }
        if (this.closed) return
        if (typeof okReply.endpoint === "string" && okReply.endpoint) {
          this.options.onEndpointResolved?.(currentDevice.id, currentTicket, okReply.endpoint)
        }
        if (okReply.delivered === "fallback" && !okReply.deduplicated) {
          report("alert", "200:fallback")
        } else {
          report(
            "live_dedup",
            okReply.delivered === "fallback" ? "200:fallback:dedup" : "200:liveactivity:dedup",
          )
        }
        return
      }
      if (response.status >= 500 && attempt === 1) {
        await sleepUntilAborted(this.inlineRetryDelayMs)
        continue
      }
      const reply = (await response.json().catch(() => ({}))) as {
        error?: string
        reason?: string
        message?: string
        detail?: string
      }
      if (this.closed) return
      const detail = `${reply.error ?? ""} ${reply.message ?? ""} ${reply.detail ?? ""}`
      if (response.status === 400 && body.scope !== undefined && detail.includes("scope")) {
        if (!this.scopeRefused) {
          this.log(`live-card: gateway rejected scope (${reply.message ?? reply.error ?? "400"}); endpoint attachment disabled until restart`)
        }
        this.scopeRefused = true
        delete body.scope
        attempt = 0
        continue
      }
      if (response.status === 400 && /event must be|unsupported|unknown.*(?:event|fallback)/i.test(detail)) {
        this.fallbackResolveRefused = true
        this.log("live-card: push gateway does not support event=fallback yet; delegated fallback skipped")
        report("failed", "400:unsupported", "fallback_resolve_refused")
        return
      }
      if ((response.status === 410 && reply.reason && BAD_TICKET_REASONS.has(reply.reason)) || (response.status === 400 && reply.error === "bad_ticket")) {
        if (this.store.clearDevicePushToken(currentDevice.id, currentTicket)) this.options.onTicketDropped?.(currentDevice, reply.reason ?? reply.error ?? "bad_ticket")
        report("failed", `${response.status}:bad_ticket`, reply.reason ?? reply.error)
        return
      }
      const msg = `${response.status} ${reply.error ?? ""} ${reply.reason ?? ""}`.trim()
      this.log(`live-card: device ${row.device_key.slice(0, 8)} fallback resolve failed with ${msg}`)
      report("failed", msg, reply.reason ?? reply.error)
      return
    }
  }

  private parseRetryAfterMs(retryAfter: string | null): number | null {
    const trimmed = retryAfter?.trim()
    if (!trimmed) return null
    if (/^\d+$/.test(trimmed)) return Math.min(Math.max(0, Number(trimmed) * 1000), RETRY_AFTER_MAX_MS)
    const parsed = Date.parse(trimmed) - this.now()
    return Number.isFinite(parsed) ? Math.min(Math.max(0, parsed), RETRY_AFTER_MAX_MS) : null
  }

  private hydrateMeta(card: Card, meta: PersistedCardMeta | null) {
    if (!meta) return
    card.fsm.seq = Math.max(card.fsm.seq, meta.seq)
    if (meta.lastSureAt !== undefined) card.fsm.lastSureAt = meta.lastSureAt
    if (meta.lastPushAt !== undefined) card.fsm.lastPushAt = meta.lastPushAt
    if (meta.lastPhase !== undefined) card.fsm.lastPhase = meta.lastPhase
    if (meta.lastError) card.fsm.lastError = meta.lastError
  }

  private persistMeta(row: LiveCardRow, card: Card, focus: string | null, phase?: CardPhase) {
    const meta: PersistedCardMeta = {
      seq: card.fsm.seq,
      ...(card.fsm.lastPushAt !== undefined ? { lastPushAt: card.fsm.lastPushAt } : {}),
      lastSureAt: card.fsm.lastSureAt,
      ...(phase !== undefined ? { lastPhase: phase } : card.fsm.lastPhase !== undefined ? { lastPhase: card.fsm.lastPhase } : {}),
      lastFocus: focus,
      lastError: card.fsm.lastError ?? null,
    }
    this.store.noteLiveCard(row.device_key, row.push_token, focus, JSON.stringify(meta))
  }

  private diagnostics(deviceKey: string, card: Card | undefined, candidateCount: number, focus: string | null, phase: CardPhase | null): LiveCardSyncDiagnostics {
    return {
      focusSession: focus,
      phase,
      candidateCount,
      adopting: card?.fsm.phase === "adopting",
      lastPushAt: card?.fsm.lastPushAt ?? null,
      lastError: card?.fsm.lastError ?? null,
      seq: card?.fsm.seq ?? 0,
      liveStartRegistered: Boolean(this.store.deviceByKey(deviceKey)?.live_start),
    }
  }

  private alertText(row: LiveCardRow, kind: AlertKind): LiveAlert | undefined {
    return this.alertFor(row.locale, kind)
  }

  /**
   * Fixed texts only: the alert crosses Cloudflare and APNs in the clear (r59 F-10). Sent as the Chinese pair in
   * `titleKey` / `bodyKey`, which the phone translates from the app's catalog into its own language; an older
   * gateway gets plain text (`AlertLadder`).
   */
  private alertFor(locale: string, kind: AlertKind | "started"): LiveAlert | undefined {
    if (kind === "question" && this.questionAlertRefused) return undefined
    return this.ladder.alert(locale, kind)
  }

  // MARK: bookkeeping

  private track(sessionId: string, create: boolean): Track | undefined {
    let track = this.tracks.get(sessionId)
    if (!track && create) {
      const now = this.now()
      track = { sessionId, phase: "running", turnStartedAt: now, lastEventAt: now, seenAt: now, toolCount: 0, started: new Set(), completed: new Set(), backgroundOpen: 0 }
      this.tracks.set(sessionId, track)
    }
    return track
  }

  private newCard(deviceKey: string, nowMs: number, focusSessionId?: string): Card {
    const fsm = createCardFsmState<CardFramePayload>(nowMs)
    if (focusSessionId) fsm.focus = { sessionId: focusSessionId, since: nowMs }
    return {
      deviceKey,
      fsm,
      timers: new TimerMap(),
      settledWaiters: [],
      endWaiters: [],
    }
  }

  private card(deviceKey: string): Card {
    let card = this.cards.get(deviceKey)
    if (!card) {
      card = this.newCard(deviceKey, this.now())
      this.cards.set(deviceKey, card)
      this.watchdog.syncLifecycle(this.cards.size)
    }
    return card
  }

  private outstandingAlert(deviceKey: string): Card["previousAlert"] {
    const card = this.cards.get(deviceKey)
    if (!card) return undefined
    if (card.previousAlert) return card.previousAlert
    const inflight = card.fsm.inflight
    if (!inflight?.alerts || !inflight.frame.noticeKey) return undefined
    const done = new Promise<void>((resolve) => {
      card.settledWaiters.push(resolve)
    })
    return { noticeKey: inflight.frame.noticeKey, done }
  }

  private resolveSettledWaiters(card: Card) {
    const waiters = card.settledWaiters.splice(0, card.settledWaiters.length)
    for (const resolve of waiters) resolve()
  }

  private resolveEndWaiters(card: Card, ended: boolean) {
    const waiters = card.endWaiters.splice(0, card.endWaiters.length)
    for (const waiter of waiters) waiter.resolve(ended && this.holds(waiter.row))
  }

  private forceRetireCard(deviceKey: string, card = this.cards.get(deviceKey)) {
    if (card) {
      card.timers.clearAll()
      card.abort?.abort()
      card.abort = undefined
      if (card.fsm.phase !== "closed") {
        this.dispatchCard(card, { type: "Close" })
      }
      this.resolveSettledWaiters(card)
      this.resolveEndWaiters(card, false)
      if (this.cards.get(deviceKey) === card) this.cards.delete(deviceKey)
      this.watchdog.syncLifecycle(this.cards.size)
    }
    for (const [key, notice] of [...this.notices]) {
      notice.cards.delete(deviceKey)
      notice.delegated?.delete(deviceKey)
      notice.sealedFallbacks?.delete(deviceKey)
      this.releaseRetiredNotice(key, notice)
    }
    if (this.trackPruneTimer) this.pruneTracks(this.store.listLiveCards())
  }

  private retireCard(deviceKey: string) {
    const card = this.cards.get(deviceKey)
    if (!card) return
    card.timers.clearAll()
    this.resolveEndWaiters(card, false)
    if (card.fsm.phase !== "closed" && card.fsm.inflight === null) {
      this.dispatchCard(card, { type: "Close" })
    }
    this.cards.delete(deviceKey)
    this.watchdog.syncLifecycle(this.cards.size)
  }

  private resetCard(deviceKey: string) {
    this.retireCard(deviceKey)
    this.card(deviceKey)
  }

  /** Resolves an abandoned delegated retry before card retirement or token replacement drops it. */
  private resolveDelegatedRetry(card: Card | undefined, row: LiveCardRow | null) {
    const delivery = card?.fsm.retryDelivery
    if (!card || !row || !delivery?.delegated) return
    card.fsm.retryDelivery = undefined
    if (delivery.kind === "done") return
    const notice = this.notices.get(delivery.noticeKey)
    if (notice?.cards.get(row.device_key) !== "pending") {
      notice?.delegated?.delete(row.device_key)
      notice?.sealedFallbacks?.delete(row.device_key)
      if (notice) this.releaseRetiredNotice(delivery.noticeKey, notice)
      return
    }
    const fallbackPayload =
      notice.sealedFallbacks?.get(row.device_key) ?? notice.prepareFallback?.(row.device_key) ?? undefined
    const sessionId = notice.sessionId
    const requestId = notice.requestId
    const eventId = notice.eventId
    notice.cards.delete(row.device_key)
    notice.delegated?.delete(row.device_key)
    notice.sealedFallbacks?.delete(row.device_key)
    this.releaseRetiredNotice(delivery.noticeKey, notice)
    if (!fallbackPayload || !this.options.gateway) {
      this.options.onAlertDelivered?.({
        deviceKey: row.device_key,
        sessionId,
        requestId,
        eventId,
        kind: delivery.kind,
        deliveryId: delivery.deliveryId,
        via: "fallback_resolve",
        outcome: "failed",
        gatewayStatus: "missing_row_or_fallback",
      })
      return
    }
    void this.postFallbackResolve(row, delivery.deliveryId, delivery.kind, sessionId, requestId, eventId, fallbackPayload)
  }

  private dropRowAndCard(row: LiveCardRow, card: Card | undefined) {
    if (!this.holds(row)) {
      if (card) this.resolveEndWaiters(card, false)
      return
    }
    this.resolveDelegatedRetry(card, row)
    const waiters = card ? card.endWaiters.splice(0, card.endWaiters.length) : []
    this.store.deleteLiveCard(row.device_key, row.push_token)
    if (card) {
      card.timers.clearAll()
      if (card.fsm.phase !== "closed") {
        this.dispatchCard(card, { type: "Close" })
      }
      this.resolveSettledWaiters(card)
      if (this.cards.get(row.device_key) === card) this.cards.delete(row.device_key)
    } else {
      this.cards.delete(row.device_key)
    }
    this.watchdog.syncLifecycle(this.cards.size)
    for (const waiter of waiters) waiter.resolve(true)
    for (const key of [...this.notices.keys()]) this.fallback(key, row.device_key)
    this.releaseRetiredNotices(row.device_key)
    if (this.trackPruneTimer) this.pruneTracks(this.store.listLiveCards())
  }

  private drop(row: LiveCardRow) {
    this.dropRowAndCard(row, this.cards.get(row.device_key))
  }

  private armRotate(deviceKey: string) {
    if (this.closed) return
    const row = this.store.liveCard(deviceKey)
    const card = this.cards.get(deviceKey)
    if (!row || !card) return
    this.dispatchCard(card, { type: "ArmRotate", deadlineMs: row.started_at + this.rotateAfterMs })
  }

  private async rotate(row: LiveCardRow) {
    if (await this.endAndDrop(row)) this.options.onRotate?.(row.device_key)
  }

  private hasValidTicket(deviceKey: string): boolean {
    if (!this.options.gateway) return false
    const ticket = this.store.deviceByKey(deviceKey)?.push_token
    return typeof ticket === "string" && isPushTicket(ticket)
  }

  private watchdogSnapshots(): WatchdogCardSnapshot[] {
    const snapshots: WatchdogCardSnapshot[] = []
    for (const [deviceKey, card] of this.cards) {
      const row = this.store.liveCard(deviceKey)
      const candidates = row ? this.candidates(row) : []
      const hasBusyFocus = candidates.some((candidate) => candidate.phase === "running" || candidate.phase === "waiting")
      snapshots.push({
        deviceKey,
        phase: card.fsm.phase,
        hasBusyFocus,
        hasValidTicket: this.hasValidTicket(deviceKey),
        lastPushAt: card.fsm.lastPushAt,
        timers: { ...card.fsm.timers },
      })
    }
    return snapshots
  }

  protected runWatchdogSweep(): string[] {
    return this.watchdog.sweep()
  }

  protected activeTimerCount(): number {
    let count = (this.trackPruneTimer ? 1 : 0) + this.startTimers.size + (this.watchdog.isActive() ? 1 : 0)
    for (const card of this.cards.values()) count += card.timers.activeCount()
    return count
  }

  protected cardPhaseSnapshot(): Array<{ deviceKey: string; fsm: CardFsmState<CardFramePayload>; timerCount: number }> {
    return [...this.cards.entries()].map(([deviceKey, card]) => ({
      deviceKey,
      fsm: card.fsm,
      timerCount: card.timers.activeCount(),
    }))
  }
}
