import { createHash } from "node:crypto"
import type { AgentEvent } from "../adapter/types"
import { eventFrame } from "../protocol"
import { type SendIdentity, type TurnOutcome, turnPublic } from "../store"
import {
  type ActivityLimits, type ActivityStage, excuseSilence, hasOpenGate, judgeActivity, type JudgedActivity, noteProgress, noteRetry, noteSpell, publicActivity, quietSince, sameActivity, writingLimitMs,
} from "../turn-activity"
import type { TurnHealth } from "../turn-health"
import type { TurnTermination } from "../turn-termination"
import { RESUME_PROMPT, type SessionServiceHost, STOP_GRACE_MS } from "./service-types"

const PROBE_TIMEOUT_MS = 2_000
const recheckTimers = new WeakMap<TurnHealth, ReturnType<typeof setTimeout>>()

export function clearActivityTimers(health: TurnHealth | undefined): void {
  if (!health) return
  const existing = recheckTimers.get(health)
  if (existing !== undefined) {
    clearTimeout(existing)
    recheckTimers.delete(health)
  }
}

function scheduleMidSentenceRecheck(
  host: SessionServiceHost,
  sessionId: string,
  health: TurnHealth,
  limits: ActivityLimits,
  now: number,
): void {
  clearActivityTimers(health)
  const { activity } = health
  if (
    activity.stage !== "writing" ||
    activity.midSentence !== true ||
    hasOpenGate(health) ||
    activity.published?.state === "stalled" ||
    (activity.published?.state === "retrying" && !activity.retry?.preserveQuietSince)
  ) return
  const remaining = limits.writingMs - (now - quietSince(activity))
  if (remaining < 0 || remaining >= host.guard.checkMs) return
  const delay = Math.max(10, Math.min(remaining + 50, host.guard.checkMs))
  const timer = setTimeout(() => {
    recheckTimers.delete(health)
    if (host.health.get(sessionId) !== health || host.aborts.get(sessionId)?.signal.aborted) return
    host.checkStuck(sessionId)
  }, delay)
  timer.unref?.()
  recheckTimers.set(health, timer)
}

/** The stage an event proves, or undefined for one that is not progress (usage, quota, status, notices). */
export function progressStage(event: AgentEvent): ActivityStage | undefined {
  switch (event.type) {
    case "text":
      return event.notice || event.text.length === 0 ? undefined : "writing"
    case "reasoning":
    case "tool":
    case "plan":
    case "image":
    case "background":
    case "compaction":
    case "progress":
      return "thinking"
    default:
      return undefined
  }
}

export function progressed(host: SessionServiceHost, sessionId: string, health: TurnHealth, stage: ActivityStage, midSentence?: boolean): void {
  clearActivityTimers(health)
  // Only the agent moving again is a recovery; a wake, a retry or a question that clears the note is not.
  if (health.activity.published?.state === "stalled") health.activity.recoveries += 1
  noteProgress(health.activity, stage, Date.now(), midSentence)
  if (health.activity.published) publish(host, sessionId, health, undefined)
}

export function retrying(
  host: SessionServiceHost,
  sessionId: string,
  health: TurnHealth,
  attempt: number,
  delayMs: number,
  preserveQuietSince = false,
): void {
  const now = Date.now()
  clearActivityTimers(health)
  noteRetry(health.activity, attempt, delayMs, now, preserveQuietSince ? { preserveQuietSince: true } : undefined)
  const limits = limitsOf(host, health.identity.agentId, health.activity)
  const next = judgeActivity(health.activity, health, now, limits)
  publish(host, sessionId, health, next)
  if (preserveQuietSince && next?.state !== "stalled") {
    scheduleMidSentenceRecheck(host, sessionId, health, limits, now)
  }
}

/** An approval or a question has opened: the turn waits for the reader, not the reader for the turn. */
export function waitsForReader(host: SessionServiceHost, sessionId: string): void {
  const health = host.health.get(sessionId)
  if (!health) return
  clearActivityTimers(health)
  health.activity.stage = "thinking"
  health.activity.midSentence = undefined
  excuseSilence(health.activity, Date.now())
  publish(host, sessionId, health, undefined)
}

/**
 * Only an agent that proves it is at work while it writes a tool call can be held to the short limit at all times.
 * Blind agents get a tighter mid-sentence limit (90s) and a longer clean-boundary limit (150s) for large tool calls.
 */
function limitsOf(host: SessionServiceHost, agentId: string, activity: TurnHealth["activity"]): ActivityLimits {
  const reportsProgress = host.adapters.get(agentId)?.reportsProgress === true
  const writingMs = writingLimitMs(activity, host.guard, reportsProgress)
  return writingMs === host.guard.writingMs ? host.guard : { ...host.guard, writingMs }
}

/** Runs on the turn guard's timer with the gates already refreshed. `gap`: how long since the last check. */
export function checkActivity(host: SessionServiceHost, sessionId: string, health: TurnHealth, gap: number, now: number): void {
  const { activity } = health
  if (host.aborts.get(sessionId)?.signal.aborted) {
    clearActivityTimers(health)
    return
  }
  // What follows a tool or an answer starts with the model's thinking.
  if (hasOpenGate(health)) {
    clearActivityTimers(health)
    activity.stage = "thinking"
    activity.midSentence = undefined
  }
  if (hasOpenGate(health) || gap > host.guard.checkMs * 2) excuseSilence(activity, now)
  const limits = limitsOf(host, health.identity.agentId, activity)
  const judged = judgeActivity(activity, health, now, limits)
  // Asked on every quiet check, not only at the limit: the agent's record tells a change only against an earlier look.
  const quiet = !hasOpenGate(health) && (judged?.state !== "retrying" || activity.retry?.preserveQuietSince === true) && now - activity.progressAt >= host.guard.checkMs
  const probe = quiet ? host.adapters.get(health.identity.agentId)?.progressedAt : undefined
  if (!probe) {
    publish(host, sessionId, health, judged)
    scheduleMidSentenceRecheck(host, sessionId, health, limits, now)
    return
  }
  if (activity.probing) return
  activity.probing = true
  let clearProbeTimeout = () => {}
  const timeout = new Promise<undefined>((resolve) => {
    const timer = setTimeout(resolve, PROBE_TIMEOUT_MS)
    timer.unref?.()
    clearProbeTimeout = () => clearTimeout(timer)
  })
  void Promise.race([probe(health.identity), timeout])
    .finally(clearProbeTimeout)
    .catch((error) => {
      host.diagnosticLog.record("turn", "warn", `reading the agent's own progress failed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    })
    .then((at) => {
      activity.probing = false
      if (host.health.get(sessionId) !== health || host.aborts.get(sessionId)?.signal.aborted) {
        clearActivityTimers(health)
        return
      }
      const current = Date.now()
      const looked = activity.probed === activity.progressAt
      if (looked && at !== undefined && at > activity.progressAt) {
        if (activity.published?.state === "stalled") activity.recoveries += 1
        noteProgress(activity, activity.stage, Math.min(at, current), activity.midSentence)
      }
      activity.probed = activity.progressAt
      const currentLimits = limitsOf(host, health.identity.agentId, activity)
      publish(host, sessionId, health, judgeActivity(activity, health, current, currentLimits))
      scheduleMidSentenceRecheck(host, sessionId, health, currentLimits, current)
    })
}

function publish(host: SessionServiceHost, sessionId: string, health: TurnHealth, next: JudgedActivity | undefined): void {
  const { activity, identity } = health
  if (next?.state === "stalled") clearActivityTimers(health)
  if (sameActivity(activity.published, next)) return
  if (next?.state === "stalled") {
    activity.stalls += 1
    console.warn(`rudderd: turn ${identity.turnId} stalled while ${activity.stage} (agent ${identity.agentId}, transport ${health.transport})`)
  }
  const wasStalled = activity.published?.state === "stalled"
  activity.published = next
  if (wasStalled !== (next?.state === "stalled")) host.publishDomainEvent({ type: "turn.stalled", sessionId, stalled: !wasStalled })
  const turn = host.latestTurns.get(sessionId)
  if (turn?.id !== identity.turnId) return
  host.broadcast(eventFrame("turn.state", { sessionId, turn: { ...turnPublic(turn), ...activityField(host, sessionId) } }))
  // The session list draws a stall too, and only `session.upsert` reaches a phone that does not have this session open.
  if (wasStalled !== (next?.state === "stalled")) host.notifySession(sessionId)
  else host.noteVolatile(sessionId)
}

export function activityField(host: SessionServiceHost, sessionId: string) {
  const activity = publicActivity(host.health.get(sessionId)?.activity)
  return activity ? { activity } : {}
}

export function isStalled(host: SessionServiceHost, sessionId: string): boolean {
  return host.health.get(sessionId)?.activity.published?.state === "stalled"
}

/** One line per turn, durations only: what the stall limits are tuned from (also persisted in SQLite). */
export function logActivity(host: SessionServiceHost, sessionId: string, endedBy = "unknown"): void {
  const health = host.health.get(sessionId)
  if (!health) return
  clearActivityTimers(health)
  const now = Date.now()
  // The quiet a stall ended in counts as well: it is the one the limits are for.
  if (isStalled(host, sessionId)) noteSpell(health.activity, now)
  const { longest, stalls, recoveries } = health.activity
  const spells = Object.entries(longest).map(([stage, ms]) => `${stage}=${Math.round(ms / 1000)}s`).join(" ")
  host.diagnosticLog.record("turn", "info", `turn quiet spells: agent=${health.identity.agentId} ${spells} stalls=${stalls} recovered=${recoveries}`)
  try {
    host.store.recordTurnActivity({
      at: now,
      agent: health.identity.agentId,
      writingMs: Math.round(longest.writing ?? 0),
      thinkingMs: Math.round(longest.thinking ?? 0),
      stalled: stalls,
      recovered: recoveries,
      endedBy,
    })
  } catch {}
}

const STALL_DEVICE = "daemon:stall"

/**
 * The phone's 「停止并继续」: stops the stalled turn and asks the agent to go on from there. Sent at most once per stalled
 * turn, however many devices ask and however often a lost answer is retried.
 */
export async function continueTurn(host: SessionServiceHost, sessionId: string, expectedTurnId: unknown): Promise<unknown> {
  if (typeof expectedTurnId !== "string" || !expectedTurnId) throw fail("expectedTurnId must name a turn", "invalid")
  const identity: SendIdentity = { sessionId, deviceId: STALL_DEVICE, clientMessageId: `stall-continue/${expectedTurnId}`,
    requestHash: createHash("sha256").update(RESUME_PROMPT).digest("hex") }
  const sent = host.store.getSend(identity)
  if (sent) return host.sendResult(sent.result)
  const key = JSON.stringify([sessionId, STALL_DEVICE, identity.clientMessageId])
  const pending = host.sendRequests.get(key)
  if (pending) return pending.task
  host.requireUnarchived(sessionId)
  host.requireNotDraining()
  host.handoff?.gate(sessionId)
  if (host.latestTurns.get(sessionId)?.id !== expectedTurnId) throw fail("the requested turn is no longer running", "turn_changed")
  if (!stoppedToContinue(host, expectedTurnId)) {
    if (!host.generating.has(sessionId)) throw fail("the requested turn is no longer running", "turn_changed")
    // It picked up again before the tap arrived: stopping it now would throw away work.
    // A stop already on its way is not a recovery, whatever the agent still wrote; a turn that now waits for the reader is.
    const stopping = host.aborts.get(sessionId)?.signal.aborted === true
    if (!stopping && (!isStalled(host, sessionId) || host.pendingKind(sessionId))) return { ok: true, recovered: true }
  }
  const task = host.withSessionMutation(sessionId, async (owner) => {
    if (host.generating.has(sessionId)) await host.stopTurn(sessionId, STOP_GRACE_MS, "stall_continue")
    if (host.generating.has(sessionId)) throw fail("the agent did not stop", "stop_failed")
    // It finished after all, or someone pressed 停止 meanwhile: then nothing is to carry on.
    const ended = host.store.getTurn(expectedTurnId)
    const cause = ended?.termination ? (JSON.parse(ended.termination) as TurnTermination).cause : undefined
    if (ended?.phase === "done" || (ended?.phase === "interrupted" && cause !== "stall_continue")) return { ok: true, recovered: true }
    return host.sendWithAttachments(sessionId, RESUME_PROMPT, undefined, undefined, true, identity, undefined, "stall_resume", owner)
  })
  host.sendRequests.set(key, { hash: identity.requestHash, expectedGeneration: undefined, task })
  try {
    return await task
  } finally {
    host.sendRequests.delete(key)
  }
}

/** An earlier request stopped this turn but did not get as far as the follow-up; asking again finishes the job. */
function stoppedToContinue(host: SessionServiceHost, turnId: string): boolean {
  const turn = host.store.getTurn(turnId)
  if (turn?.phase !== "interrupted" || !turn.outcome) return false
  return (JSON.parse(turn.outcome) as TurnOutcome).termination?.cause === "stall_continue"
}

function fail(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}
