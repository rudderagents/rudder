import { MAX_BATCH_SESSIONS, type PushChanges, type PushPayload } from "./push"

/** v67 A4: finished sessions within this window share one push notice per device. */
export const DONE_WINDOW_MS = 120_000

/** What to hand the push gateway for one event. `sound` is what the phone does with it (the extension mutes a batch). */
export type PlannedPush = { payload: PushPayload; collapseId?: string; sound: boolean; windowId?: string }

export type FinishedEntry = { sessionId: string; title: string; changes?: PushChanges }

export type NotifyWindow = {
  id: string
  startedAt: number
  finished: FinishedEntry[]
  revision: number
}

export type NotifyPolicyFsmState = {
  windows: Map<string | undefined, NotifyWindow>
}

export type NotifyPolicyInput = {
  payload: PushPayload
  stoppedByUser: boolean
  deviceKey?: string
  nowMs: number
  /** Optional concrete window id from an earlier preview so atomic fallback collapse IDs stay aligned. */
  windowId?: string
}

/** Creates an empty Sans-IO notification batching state. */
export function createNotifyPolicyFsmState(): NotifyPolicyFsmState {
  return { windows: new Map() }
}

/** Prunes expired per-device windows before accepting new events. */
export function pruneExpiredNotifyWindows(state: NotifyPolicyFsmState, nowMs: number, windowMs: number): void {
  for (const [deviceKey, window] of state.windows) {
    if (nowMs - window.startedAt >= windowMs) state.windows.delete(deviceKey)
  }
}

export function formatWindowPush(
  windowId: string,
  revision: number,
  sessions: readonly FinishedEntry[],
  payload: PushPayload,
): PlannedPush {
  const collapseId = `done-w-${windowId}`
  if (sessions.length === 1) return { payload, collapseId, sound: true, windowId }
  const totals = sessions.reduce(
    (sum, entry) => ({
      added: sum.added + (entry.changes?.added ?? 0),
      removed: sum.removed + (entry.changes?.removed ?? 0),
      files: sum.files + (entry.changes?.files ?? 0),
    }),
    { added: 0, removed: 0, files: 0 },
  )
  const listed = sessions.slice(0, MAX_BATCH_SESSIONS).map((entry) => ({ sessionId: entry.sessionId, title: entry.title }))
  return {
    payload: {
      v: 1,
      kind: "doneBatch",
      sessionId: "",
      ...(payload.eventId ? { eventId: `batch:${windowId}:${revision}` } : {}),
      // What an extension older than v67 shows: it knows neither the kind nor these fields.
      title: `${sessions.length} 个会话已完成`,
      body: listed.map((entry) => entry.title).join(" · "),
      ...(payload.machine ? { machine: payload.machine } : {}),
      sessions: listed,
      count: sessions.length,
      ...totals,
    },
    collapseId,
    sound: false,
    windowId,
  }
}

/** Pure Sans-IO transition when a turn ends, updating batch window state only for non-stopped successful completions. */
export function stepNotifyPolicyTurnEnded(
  state: NotifyPolicyFsmState,
  windowMs: number,
  input: NotifyPolicyInput,
  nextWindowId: () => string,
): PlannedPush | null {
  if (input.stoppedByUser) return null
  if (input.payload.outcome !== undefined && input.payload.outcome !== "done") {
    return { payload: input.payload, collapseId: `done-${input.payload.sessionId}`, sound: true }
  }
  pruneExpiredNotifyWindows(state, input.nowMs, windowMs)
  let window = state.windows.get(input.deviceKey)
  if (!window) {
    window = { id: input.windowId ?? nextWindowId(), startedAt: input.nowMs, finished: [], revision: 0 }
    state.windows.set(input.deviceKey, window)
  }
  const finished: FinishedEntry = {
    sessionId: input.payload.sessionId,
    title: input.payload.title,
    ...(input.payload.changes ? { changes: input.payload.changes } : {}),
  }
  const index = window.finished.findIndex((entry) => entry.sessionId === input.payload.sessionId)
  if (index >= 0) window.finished[index] = finished
  else window.finished.push(finished)
  window.revision += 1
  return formatWindowPush(window.id, window.revision, window.finished, input.payload)
}

/** Side-effect-free preview of `stepNotifyPolicyTurnEnded` for pre-sealing Live Activity fallbacks. */
export function previewNotifyPolicyTurnEnded(
  state: NotifyPolicyFsmState,
  windowMs: number,
  input: NotifyPolicyInput,
): PlannedPush | null {
  if (input.stoppedByUser) return null
  if (input.payload.outcome !== undefined && input.payload.outcome !== "done") {
    return { payload: input.payload, collapseId: `done-${input.payload.sessionId}`, sound: true }
  }
  const existing = state.windows.get(input.deviceKey)
  const active = existing && input.nowMs - existing.startedAt < windowMs ? existing : undefined
  const finished: FinishedEntry = {
    sessionId: input.payload.sessionId,
    title: input.payload.title,
    ...(input.payload.changes ? { changes: input.payload.changes } : {}),
  }
  const list = active ? [...active.finished] : []
  const index = list.findIndex((entry) => entry.sessionId === input.payload.sessionId)
  if (index >= 0) list[index] = finished
  else list.push(finished)
  const nextRevision = (active?.revision ?? 0) + 1
  return formatWindowPush(active?.id ?? input.windowId ?? "preview", nextRevision, list, input.payload)
}

/** Records an audible `done` delivered outside `stepNotifyPolicyTurnEnded` (e.g. a Live Card alert) into the shared window. */
export function recordNotifyPolicyAudibleDone(
  state: NotifyPolicyFsmState,
  windowMs: number,
  input: { endpointKey: string; sessionId: string; title: string; changes?: PushChanges; nowMs: number },
  nextWindowId: () => string,
): NotifyWindow {
  pruneExpiredNotifyWindows(state, input.nowMs, windowMs)
  let window = state.windows.get(input.endpointKey)
  if (!window) {
    window = { id: nextWindowId(), startedAt: input.nowMs, finished: [], revision: 0 }
    state.windows.set(input.endpointKey, window)
  }
  const finished: FinishedEntry = {
    sessionId: input.sessionId,
    title: input.title,
    ...(input.changes ? { changes: input.changes } : {}),
  }
  const index = window.finished.findIndex((entry) => entry.sessionId === input.sessionId)
  if (index >= 0) window.finished[index] = finished
  else window.finished.push(finished)
  window.revision += 1
  return window
}

/** Whether another session already produced an audible `done` on `endpointKey` inside the active window. */
export function hasRecentOtherDoneInWindow(
  state: NotifyPolicyFsmState,
  windowMs: number,
  endpointKey: string,
  sessionId: string,
  nowMs: number,
): boolean {
  const window = state.windows.get(endpointKey)
  if (!window || nowMs - window.startedAt >= windowMs) return false
  return window.finished.some((entry) => entry.sessionId !== sessionId)
}

/** Validates invariants over active notification batch windows. */
export function checkNotifyPolicyInvariants(state: NotifyPolicyFsmState): string[] {
  const issues: string[] = []
  for (const [deviceKey, win] of state.windows) {
    if (win.finished.length === 0) issues.push(`empty window ${win.id} for device ${String(deviceKey)}`)
    if (win.revision < win.finished.length) {
      issues.push(`window ${win.id} revision ${win.revision} < entries ${win.finished.length}`)
    }
    const seen = new Set<string>()
    for (const entry of win.finished) {
      if (seen.has(entry.sessionId)) issues.push(`duplicate session ${entry.sessionId} in window ${win.id}`)
      seen.add(entry.sessionId)
    }
  }
  return issues
}
