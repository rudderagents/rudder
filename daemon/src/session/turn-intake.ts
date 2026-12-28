import { keepHandled } from "./background-handled"
import {
  CONFIG_PERMISSION_MODES, CONTINUE_DEVICE, FAILED_TERMINAL_GRACE_MS, type MessageOrigin, RESUME_PROMPT, type RecoveryTransfer, SCHEDULE_MAX_WAIT_MS, SCHEDULE_RETRY_MS, SEVEN_DAYS_MS, STOP_GRACE_MS, type SessionServiceHost, agentImages, leftRunningExtras, optionalNumber, promptOrigin,
} from "./service-types"
import { CONTINUE_FALLBACK, continuationClientId } from "../continuation"
import { checkActivity } from "./activity"
import { decideTurnHealth } from "../turn-health"
import type { TurnExecutionIdentity, TurnTermination, TurnTerminationCause } from "../turn-termination"
import { createHash } from "node:crypto"
import { AgentError } from "../adapter/agent-error"
import { imageMediaType } from "../adapter/images"
import {
  enqueueItem,
  modelAcceptsImages,
  steerControl,
  takeNext,
  type DaemonQueueItem,
  type SteerControl,
} from "../v32"
import type { Actor } from "../watch/api"
import type { AgentEvent, ContinuationOffer, RudderPermissionMode } from "../adapter/types"
import { eventFrame, type Frame } from "../protocol"
import {
  messagePublic,
  scheduledPublic,
  type MessageRow,
  type SessionRow,
  type SendIdentity,
  type ScheduledRow,
  type TurnRow,
  turnPublic,
} from "../store"
import { type Attachment, attachmentPublic, withAttachments } from "../attachments"
import { mapConcurrent } from "../worker-pool"
import { parseReplyCardAnswer, type ReplyCard, type ReplyCardAnswer } from "../cards/reply-card"

/** Fires scheduled sends as they fall due (server.ts). Without it only explicit `tickScheduled` calls fire them. */
export function startScheduler(this: SessionServiceHost) {
  this.scheduler ??= { timer: null }
  this.armScheduler()
}

export function stopScheduler(this: SessionServiceHost) {
  if (this.scheduler?.timer) clearTimeout(this.scheduler.timer)
  this.scheduler = null
}

// Aims the one timer at the earliest pending job; none pending, no timer.
export function armScheduler(this: SessionServiceHost) {
  const scheduler = this.scheduler
  if (!scheduler) return
  if (scheduler.timer) clearTimeout(scheduler.timer)
  scheduler.timer = null
  if (this.drainLease) return
  let wait = 0
  try {
    const at = this.store.nextScheduledAt()
    if (at === null) return
    wait = at - Date.now()
  } catch (error) {
    console.warn("rudderd: could not read the next scheduled send:", error)
  }
  const timer = setTimeout(
    () => {
      if (scheduler.timer !== timer) return
      scheduler.timer = null
      void this.tickScheduled().catch((error) => console.warn("rudderd: scheduled tick failed:", error))
    },
    wait > 0 ? Math.min(wait, SCHEDULE_MAX_WAIT_MS) : SCHEDULE_RETRY_MS,
  )
  timer.unref?.()
  scheduler.timer = timer
}

export function tickScheduled(this: SessionServiceHost): Promise<void> {
  this.scheduledTick ??= this.fireDueScheduled().finally(() => {
    this.scheduledTick = null
    this.armScheduler()
  })
  return this.scheduledTick
}

export async function fireDueScheduled(this: SessionServiceHost) {
  for (const job of this.store.dueScheduled()) {
    const id = job.session_id
    if (this.shuttingDown || this.drainLease) return
    await this.yieldHeldTurn(id)
    if (this.generating.has(id) || this.startingQueued.has(id) || this.sessionMutations.has(id)) continue
    if (this.handoff?.heldElsewhere(id)) continue
    // v212: a scheduled send waits while its session is archived and goes once it is unarchived.
    if (this.store.getSession(id)?.archived === 1) continue
    try {
      let payload: { attachmentIds?: unknown; agentReportsImages?: boolean } | null = null
      if (job.payload) {
        try {
          const parsed: unknown = JSON.parse(job.payload)
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid payload shape")
          payload = parsed
        } catch {
          throw Object.assign(new Error("scheduled attachment metadata is invalid"), { code: "invalid" })
        }
      }
      const attachments = payload ? await this.loadSendAttachments(id, payload.attachmentIds) : []
      if (this.shuttingDown) return
      this.sendMessage(id, job.text, undefined, attachments, payload?.agentReportsImages !== false, undefined, undefined, undefined, undefined, false, { scheduled: job })
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === "busy" || code === "held_elsewhere" || code === "scheduled_conflict") continue
      if (code !== "not_found" && code !== "invalid") {
        console.warn(`rudderd: scheduled send ${job.id} kept for retry:`, error)
        continue
      }
      const message = error instanceof Error ? error.message : "scheduled send failed"
      const failed = this.store.claimScheduled(job.id, "failed", message)
      if (!failed) continue
      this.broadcast(eventFrame("scheduled.failed", { ...scheduledPublic(failed), message }))
      const session = this.publicSession(id)
      if (session) this.broadcast(eventFrame("session.upsert", session))
    }
  }
}

export async function ensureSteerProbe(this: SessionServiceHost, agent: string): Promise<SteerControl> {
  const cached = this.steerCache.get(agent)
  if (cached) return cached
  const adapter = this.adapters.get(agent)
  const probed = adapter?.probeSteer ? await adapter.probeSteer() : null
  const capability = adapter?.spec.capabilities.steer === true
  const hasSteer = typeof adapter?.steer === "function"
  // No process to ask yet. Do not cache that: the next turn may connect and answer.
  if (probed === "unavailable") return steerControl(agent, capability, hasSteer, null)
  const control = steerControl(agent, capability, hasSteer, probed)
  this.steerCache.set(agent, control)
  return control
}

export async function requireSpeed(this: SessionServiceHost, agent: string, model: string, value: string) {
  const models = await this.agentModels(agent)
  const offered = models?.find((entry) => entry.id === model)?.speeds ?? []
  if (!offered.some((choice) => choice.id === value)) {
    throw Object.assign(new Error(`${agent} model "${model}" does not offer speed ${value}`), { code: "invalid" })
  }
}

export async function requireContextWindow(this: SessionServiceHost, agent: string, model: string, value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw Object.assign(new Error("contextWindow must be a positive integer"), { code: "invalid" })
  }
  const models = await this.agentModels(agent)
  const offered = models?.find((entry) => entry.id === model)?.contextWindows ?? []
  if (!offered.includes(value)) {
    throw Object.assign(new Error(`${agent} model "${model}" does not offer contextWindow ${value}`), { code: "invalid" })
  }
}

/** `message.send`, plus a wait row when it opened a turn right after the session's last one finished (not when queued or scheduled). */
export async function sendRecordingWait(this: SessionServiceHost, params: Record<string, unknown>, context: { deviceKey?: string; actor?: Actor }) {
  const sessionId = String(params.sessionId ?? "")
  const before = this.latestTurns.get(sessionId)
  const ended = before ? this.store.getTurn(before.id) : null
  const actor = this.actorOf(context)
  const result = await this.sendOnce(params, context.deviceKey, undefined, actor)
  const after = this.latestTurns.get(sessionId)
  if (actor && ended?.phase === "done" && after && after.id !== ended.id) {
    this.store.recordWaitSettle({ at: Date.now(), kind: "message", actorKind: actor.kind, waitedMs: Date.now() - ended.updated_at })
  }
  return result
}

export async function sendOnce(this: SessionServiceHost, params: Record<string, unknown>, deviceKey?: string, queueIndex?: number, actor?: Actor): Promise<unknown> {
  const sessionId = String(params.sessionId ?? "")
  const origin = params.origin === "review" || params.origin === "fallback_resume" ? params.origin : undefined
  // r73 G: the phone sends the continuation without words; the agent gets the automatic resume's prompt.
  const text = origin === "fallback_resume" && !String(params.text ?? "").trim() ? RESUME_PROMPT : String(params.text ?? "")
  const fireAt = optionalNumber(params.fireAt)
  const reportsImages = params.agentReportsImages !== false
  // The phone's tap on a reply choice card: an answer goes into the running turn rather than waiting behind it.
  const answer = params.answer === true
  let replyCardAnswer: ReplyCardAnswer | undefined
  if (params.replyCardAnswer !== undefined) {
    if (queueIndex !== undefined || fireAt !== undefined) {
      throw Object.assign(new Error("replyCardAnswer cannot be scheduled or queue-inserted"), { code: "conflict" })
    }
    replyCardAnswer = parseReplyCardAnswer(params.replyCardAnswer)
    if (!replyCardAnswer) {
      throw Object.assign(new Error("replyCardAnswer is invalid"), { code: "invalid" })
    }
  }
  const expectedGeneration = params.expectedGeneration
  if (expectedGeneration !== undefined
    && (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0)) {
    throw Object.assign(new Error("expectedGeneration must be a nonnegative integer"), { code: "invalid" })
  }
  // A tap on one of the agent's choice cards answers it; only typed words need the session unarchived.
  const newWords = !answer && !replyCardAnswer
  if (params.clientMessageId === undefined) {
    if (newWords) this.requireUnarchived(sessionId)
    return this.sendWithAttachments(sessionId, text, fireAt, params.attachments, reportsImages, undefined, undefined, origin, undefined, answer, expectedGeneration, replyCardAnswer, actor)
  }
  const content = { text, fireAt: fireAt ?? null, attachments: params.attachments ?? [], reportsImages,
    ...(queueIndex !== undefined ? { queueIndex } : {}) }
  const identity: SendIdentity = {
    ...this.identifySend(params, deviceKey),
    requestHash: `v2:${createHash("sha256").update(JSON.stringify({ ...content, origin: origin ?? null, answer, ...(replyCardAnswer ? { replyCardAnswer } : {}) })).digest("hex")}`,
  }
  const existing = this.store.getSend(identity)
  if (existing) {
    const recorded = this.sendResult(existing.result)
    const recordedOrigin = (recorded.queued as DaemonQueueItem | undefined)?.origin
      ?? (recorded.message as { origin?: string } | undefined)?.origin
    const legacy = !answer && !replyCardAnswer && origin === recordedOrigin
      && existing.request_hash === createHash("sha256").update(JSON.stringify(content)).digest("hex")
    if (existing.request_hash !== identity.requestHash && !legacy) {
      throw Object.assign(new Error("clientMessageId already used with different content"), { code: "conflict" })
    }
    return recorded
  }
  const key = JSON.stringify([identity.sessionId, identity.deviceId, identity.clientMessageId])
  const pending = this.sendRequests.get(key)
  if (pending) {
    if (pending.hash !== identity.requestHash || pending.expectedGeneration !== expectedGeneration) {
      throw Object.assign(new Error("clientMessageId already in use with different content or generation"), { code: "conflict" })
    }
    return pending.task
  }
  // Checked after the receipts: a send taken before the session was archived still answers its retries.
  if (newWords) this.requireUnarchived(sessionId)
  const task = this.sendWithAttachments(sessionId, text, fireAt, params.attachments, reportsImages, identity, queueIndex, origin, undefined, answer, expectedGeneration, replyCardAnswer, actor)
  this.sendRequests.set(key, { hash: identity.requestHash, expectedGeneration, task })
  try {
    return await task
  } finally {
    this.sendRequests.delete(key)
  }
}

export function identifySend(this: SessionServiceHost, params: Record<string, unknown>, deviceKey?: string): SendIdentity {
  if (typeof params.clientMessageId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(params.clientMessageId)) {
    throw Object.assign(new Error("clientMessageId must be a UUID"), { code: "invalid" })
  }
  return {
    sessionId: String(params.sessionId ?? ""), clientMessageId: params.clientMessageId.toLowerCase(), requestHash: "",
    deviceId: this.senderId(deviceKey),
  }
}

export function senderId(this: SessionServiceHost, deviceKey?: string): string {
  if (!deviceKey) return "local"
  return this.store.deviceByKey(deviceKey)?.id
    ?? createHash("sha256").update(deviceKey).digest("hex")
}

export function sendResult(this: SessionServiceHost, stored: string): Record<string, unknown> {
  const result = JSON.parse(stored) as { message?: { id: string }; turn?: { id: string } }
  if (result.message && !this.store.getMessage(result.message.id)) return { ...result, message: undefined, turn: undefined, removed: true }
  const turn = result.turn ? this.store.getTurn(result.turn.id) : null
  return { ...result, ...(turn ? { turn: turnPublic(turn) } : {}) }
}

function hasSkippedQuestionTurn(host: SessionServiceHost, sessionId: string): boolean {
  const skippedTurnId = host.skippedQuestionTurns.get(sessionId)
  return skippedTurnId !== undefined && skippedTurnId === host.latestTurns.get(sessionId)?.id
}

function isAutoGoIn(host: SessionServiceHost, sessionId: string, answer: boolean): boolean {
  return host.backgroundPaused.has(sessionId)
    || answer
    || host.openAsks.has(sessionId)
    || host.asksBlocking(sessionId)
    || hasSkippedQuestionTurn(host, sessionId)
}

function hasRunningBackgroundTasks(host: SessionServiceHost, sessionId: string): boolean {
  return host.backgroundTasks.get(sessionId)?.some((task) => task.status === "running") === true
}

function validateDirectSendPreflight(
  host: SessionServiceHost,
  sessionId: string,
  text: string,
  attachments: Attachment[],
  agentReportsImages: boolean,
  expectedGeneration?: number,
): SessionRow {
  const session = host.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  host.requireSendGeneration(session, expectedGeneration)
  if (!text.trim() && attachments.length === 0) throw Object.assign(new Error("text required"), { code: "invalid" })
  host.handoff?.gate(sessionId)
  const decision = modelAcceptsImages(session.agent, session.model, agentReportsImages)
  const images = agentImages(attachments)
  if (images.length > 0 && !decision.accepts) {
    throw Object.assign(new Error(`${session.model || session.agent} does not accept images`), { code: "invalid" })
  }
  if (images.length > decision.cap) {
    throw Object.assign(new Error(`at most ${decision.cap} images`), { code: "invalid" })
  }
  return session
}

// `attachments`: ids from POST /v1/sessions/:id/attachments. The agent gets their paths after the text.
export async function sendWithAttachments(this: SessionServiceHost, sessionId: string, text: string, fireAt: number | undefined, raw: unknown, agentReportsImages = true, identity?: SendIdentity, queueIndex?: number, origin?: MessageOrigin, owner?: symbol, answer = false, expectedGeneration?: number, replyCardAnswer?: ReplyCardAnswer, actor?: Actor) {
  this.requireMutationFree(sessionId, owner)
  const attachments = raw === undefined || raw === null ? [] : await this.loadSendAttachments(sessionId, raw, expectedGeneration)
  let preflightedSession: SessionRow | undefined
  let probedControl: SteerControl | undefined
  const isDirectReplaceCandidate = () =>
    owner === undefined
    && fireAt === undefined
    && queueIndex === undefined
    && origin !== "agent_continue"
    && origin !== "stall_resume"
    && !replyCardAnswer
    && !this.drainLease
    && this.generating.has(sessionId)
    && (this.outbound.get(sessionId)?.length ?? 0) === 0
    && !hasRunningBackgroundTasks(this, sessionId)
    && (this.asksBlocking(sessionId) || hasSkippedQuestionTurn(this, sessionId))
  if (isDirectReplaceCandidate()) {
    // Validate before touching any running turn so an invalid send never aborts active work.
    preflightedSession = validateDirectSendPreflight(this, sessionId, text, attachments, agentReportsImages, expectedGeneration)
    probedControl = await this.ensureSteerProbe(preflightedSession.agent)
    if (probedControl !== "steer") {
      return this.withSessionMutation(sessionId, async (mutOwner) => {
        if (isDirectReplaceCandidate()) {
          validateDirectSendPreflight(this, sessionId, text, attachments, agentReportsImages, expectedGeneration)
          if (this.asksBlocking(sessionId)) this.supersedeQuestions(sessionId)
          this.skippedQuestionTurns.delete(sessionId)
          await this.stopTurn(sessionId, STOP_GRACE_MS, "queue_promote")
        }
        return this.withSessionActor(sessionId, () =>
          this.sendMessage(sessionId, text, fireAt, attachments, agentReportsImages, identity, queueIndex, origin, mutOwner, answer, { expectedGeneration, replyCardAnswer, actor }),
        )
      })
    }
  }
  const isDirectSteerCandidate = () =>
    owner === undefined
    && fireAt === undefined
    && queueIndex === undefined
    && origin === undefined
    && !replyCardAnswer
    && !this.drainLease
    && this.generating.has(sessionId)
    && (this.outbound.get(sessionId)?.length ?? 0) === 0
    && isAutoGoIn(this, sessionId, answer)
  if (isDirectSteerCandidate()) {
    const session = preflightedSession ?? validateDirectSendPreflight(this, sessionId, text, attachments, agentReportsImages, expectedGeneration)
    preflightedSession = session
    const control = probedControl ?? await this.ensureSteerProbe(session.agent)
    probedControl = control
    if (control === "steer" && typeof this.adapters.get(session.agent)?.steer === "function") {
      return this.withSessionMutation(sessionId, async (mutOwner) => {
        this.requireNotDraining()
        const currentSession = this.store.getSession(sessionId)
        if (!currentSession || currentSession.generation !== session.generation || currentSession.agent !== session.agent) {
          throw Object.assign(new Error("session changed while preparing to steer"), { code: "busy" })
        }
        if (this.generating.has(sessionId) && isDirectSteerCandidate() && this.aborts.has(sessionId)) {
          validateDirectSendPreflight(this, sessionId, text, attachments, agentReportsImages, expectedGeneration)
          const adapter = this.adapters.get(currentSession.agent)
          if (typeof adapter?.steer === "function") {
            const nonImages = attachments.filter((attachment) => !imageMediaType(attachment.name))
            const images = agentImages(attachments)
            if (identity) {
              this.store.putSend(identity, { ok: false, uncertain: true, clientMessageId: identity.clientMessageId })
            }
            const accepted = await adapter.steer(sessionId, withAttachments(text, nonImages), images.length > 0 ? images : undefined)
            if (accepted) {
              return this.withSessionActor(sessionId, () => {
                const originalTurn = this.latestTurns.get(sessionId)
                this.supersedeQuestions(sessionId)
                this.openAsks.delete(sessionId)
                const steered = this.store.transaction(() => {
                  const message = this.store.insertMessage({
                    id: crypto.randomUUID(),
                    session_id: sessionId,
                    kind: "text",
                    role: "user",
                    text,
                    payload: JSON.stringify({
                      steer: "sent",
                      steerWaiting: true,
                      turnId: originalTurn?.id,
                      ...(attachments.length ? { attachments: attachments.map(attachmentPublic) } : {}),
                      ...(identity ? { clientMessageId: identity.clientMessageId, clientDeviceId: identity.deviceId } : {}),
                    }),
                    created_at: Date.now(),
                  })
                  const result = {
                    ok: true,
                    message: messagePublic(message),
                    ...(originalTurn ? { turn: turnPublic(originalTurn) } : {}),
                    ...(identity ? { clientMessageId: identity.clientMessageId } : {}),
                  }
                  if (identity) this.store.putSend(identity, result)
                  return { message, result }
                })
                this.broadcast(eventFrame("message.append", messagePublic(steered.message)))
                this.nameFromSteer(sessionId, text)
                this.pendingSteer.set(sessionId, steered.message.id)
                return steered.result
              })
            }
            if (identity) this.store.deleteUncertainSend(identity)
          }
        }
        return this.withSessionActor(sessionId, () =>
          this.sendMessage(sessionId, text, fireAt, attachments, agentReportsImages, identity, queueIndex, origin, mutOwner, answer, { expectedGeneration, replyCardAnswer, actor, skipAutoSteer: true }),
        )
      })
    }
  }
  const isDirectYieldCandidate = () =>
    owner === undefined
    && fireAt === undefined
    && queueIndex === undefined
    && origin !== "agent_continue"
    && origin !== "stall_resume"
    && !replyCardAnswer
    && !this.drainLease
    && this.generating.has(sessionId)
    && (this.outbound.get(sessionId)?.length ?? 0) === 0
    && this.backgroundPaused.has(sessionId)
    && !this.pausedQueues.has(sessionId)
    && !this.pendingKind(sessionId)
  if (isDirectYieldCandidate()) {
    const session = preflightedSession ?? validateDirectSendPreflight(this, sessionId, text, attachments, agentReportsImages, expectedGeneration)
    const control = probedControl ?? await this.ensureSteerProbe(session.agent)
    if (control !== "steer" && typeof this.adapters.get(session.agent)?.yieldHeldTurn === "function") {
      return this.withSessionMutation(sessionId, async (mutOwner) => {
        if (isDirectYieldCandidate()) {
          validateDirectSendPreflight(this, sessionId, text, attachments, agentReportsImages, expectedGeneration)
          await this.yieldHeldTurn(sessionId)
        }
        return this.withSessionActor(sessionId, () =>
          this.sendMessage(sessionId, text, fireAt, attachments, agentReportsImages, identity, queueIndex, origin, mutOwner, answer, { expectedGeneration, replyCardAnswer, actor }),
        )
      })
    }
  }
  return this.withSessionActor(sessionId, () =>
    this.sendMessage(sessionId, text, fireAt, attachments, agentReportsImages, identity, queueIndex, origin, owner, answer, { expectedGeneration, replyCardAnswer, actor }),
  )
}

export function requireSendGeneration(this: SessionServiceHost, session: SessionRow, expectedGeneration?: number) {
  if (expectedGeneration !== undefined && (session.generation ?? 0) !== expectedGeneration) {
    throw Object.assign(new Error("Session history changed; reload it before sending"), { code: "stale_generation" })
  }
}

export async function loadSendAttachments(this: SessionServiceHost, sessionId: string, raw: unknown, expectedGeneration?: number): Promise<Attachment[]> {
  if (!Array.isArray(raw) || raw.length > 20 || !raw.every((id) => typeof id === "string")) {
    throw Object.assign(new Error("attachments must be at most 20 ids"), { code: "invalid" })
  }
  const session = this.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  this.requireSendGeneration(session, expectedGeneration)
  const loaded = await mapConcurrent(raw as string[], 8, async (id) => {
    const found = (await this.savedAttachment(session, id))?.attachment
    if (!found) throw Object.assign(new Error(`attachment ${id} not found`), { code: "not_found" })
    return found
  })
  const attachments: Attachment[] = loaded
  const current = this.store.getSession(sessionId)
  if (current) this.requireSendGeneration(current, expectedGeneration)
  if (!current || current.generation !== session.generation || current.agent !== session.agent || current.cwd !== session.cwd) {
    throw Object.assign(new Error("session changed while loading attachments"), { code: "busy" })
  }
  return attachments
}

export function sendMessage(this: SessionServiceHost, sessionId: string, text: string, fireAt?: number, attachments: Attachment[] = [], agentReportsImages = true, identity?: SendIdentity, queueIndex?: number, origin?: MessageOrigin, owner?: symbol, answer = false, { scheduled, expectedGeneration, transfer, replyCardAnswer, actor, skipAutoSteer }: { scheduled?: ScheduledRow; expectedGeneration?: number; transfer?: RecoveryTransfer; replyCardAnswer?: ReplyCardAnswer; actor?: Actor; skipAutoSteer?: boolean } = {}) {
  this.requireMutationFree(sessionId, owner)
  if (scheduled) {
    this.requireIdle(sessionId)
    if (this.store.getScheduled(scheduled.id)?.status !== "pending") {
      throw Object.assign(new Error("scheduled send already settled"), { code: "scheduled_conflict" })
    }
  }
  let session = this.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  this.requireSendGeneration(session, expectedGeneration)
  if (!text.trim() && attachments.length === 0) throw Object.assign(new Error("text required"), { code: "invalid" })
  // One writer per Claude session: a terminal holds it, so this send is refused, not queued.
  this.handoff?.gate(sessionId)
  const target = transfer ?? session
  const decision = modelAcceptsImages(target.agent, target.model, agentReportsImages)
  const images = agentImages(attachments)
  if (images.length > 0 && !decision.accepts) {
    throw Object.assign(new Error(`${target.model || target.agent} does not accept images`), { code: "invalid" })
  }
  if (images.length > decision.cap) {
    throw Object.assign(new Error(`at most ${decision.cap} images`), { code: "invalid" })
  }
  if (transfer) this.requireIdle(sessionId)
  if ((this.generating.has(sessionId) || queueIndex !== undefined) && fireAt === undefined) {
    if (replyCardAnswer) {
      throw Object.assign(new Error("replyCard is no longer pending"), { code: "conflict" })
    }
    // A continuation starts only once the queue is empty (startContinuation); it never joins the phone's queue.
    if (origin === "agent_continue" || origin === "stall_resume") throw Object.assign(new Error("session is busy"), { code: "busy" })
    if (!identity) this.requireNotDraining()
    const queued = this.enqueueSend(sessionId, text, attachments, identity, queueIndex, origin)
    // The agent has said its piece and only background work holds the turn (a shell that never exits holds it for
    // hours), or this answers a question the running turn asked (a tapped choice, or anything after Codex's async
    // question): with nothing ahead of it, the phone's message goes in now. Refused or with images, it stays queued.
    // Not while the daemon drains for a handover: no new work starts then.
    // A question card the turn is blocked on would hold a queued message forever; the message replaces the answer.
    const goesIn = !skipAutoSteer && isAutoGoIn(this, sessionId, answer)
    if (!this.drainLease && queueIndex === undefined && origin === undefined && goesIn && this.outbound.get(sessionId)?.length === 1) {
      queueMicrotask(() => {
        void this.steerQueued(sessionId, queued.queued.id, true).catch(() => undefined)
      })
    }
    return queued
  }
  if (fireAt !== undefined) {
    if (!Number.isFinite(fireAt)) throw Object.assign(new Error("fireAt invalid"), { code: "invalid" })
    if (fireAt > Date.now() + SEVEN_DAYS_MS) {
      throw Object.assign(new Error("fireAt must be within 7 days"), { code: "invalid" })
    }
    if (fireAt > Date.now() + 500) {
      const job = this.store.transaction(() => {
        const job = this.store.insertScheduled({
          id: crypto.randomUUID(), session_id: sessionId, text, fire_at: fireAt,
          payload: attachments.length ? JSON.stringify({ attachmentIds: attachments.map(({ id }) => id), agentReportsImages }) : null,
        })
        if (identity) this.store.putSend(identity, { ok: true, scheduled: scheduledPublic(job), clientMessageId: identity.clientMessageId })
        return job
      })
      const pub = this.publicSession(sessionId)!
      this.broadcast(eventFrame("session.upsert", pub))
      this.broadcast(eventFrame("scheduled.upsert", scheduledPublic(job)))
      this.armScheduler()
      return { ok: true, scheduled: scheduledPublic(job), ...(identity ? { clientMessageId: identity.clientMessageId } : {}) }
    }
  }
  this.requireNotDraining()
  this.requireIdle(sessionId)
  if (this.streams.get(sessionId)?.closing && !this.flushStream(sessionId)) {
    throw Object.assign(new Error("the previous turn still has pending output; retry the send"), { code: "busy" })
  }
  const previous = this.latestTurns.get(sessionId)
  const handoffFrames: Frame[] = []
  const recovery = identity?.deviceId === "daemon:limit"
  const { user, result, turn, fired, expired, answeredCardRow } = this.store.transaction(() => {
    let answeredCardRow: MessageRow | undefined
    if (replyCardAnswer) {
      const targetRow = this.store.getMessage(replyCardAnswer.cardId)
      const targetCard = targetRow && targetRow.session_id === sessionId && targetRow.kind === "text" && targetRow.role === "assistant"
        ? messagePublic(targetRow).replyCard
        : undefined
      if (!previous || !targetRow || targetRow.turn_id !== previous.id || !targetCard || targetCard.origin !== "inferred" || targetCard.status !== "pending") {
        throw Object.assign(new Error("replyCard is already answered or expired"), { code: "conflict" })
      }
      const item = targetCard.items.find((entry) => entry.id === replyCardAnswer.itemId)
      if (!item) throw Object.assign(new Error("replyCard item not found"), { code: "invalid" })
      if ("optionId" in replyCardAnswer && !item.options.some((entry) => entry.id === replyCardAnswer.optionId)) {
        throw Object.assign(new Error("replyCard option not found"), { code: "invalid" })
      }
      const settledCard: ReplyCard = {
        ...targetCard,
        status: "answered",
        ...("optionId" in replyCardAnswer
          ? { selectedOptionIds: { [replyCardAnswer.itemId]: [replyCardAnswer.optionId] } }
          : { answerTexts: { [replyCardAnswer.itemId]: replyCardAnswer.text } }),
        ...(actor ? { answeredBy: actor } : {}),
      }
      const existingPayload = targetRow.payload ? JSON.parse(targetRow.payload) : {}
      answeredCardRow = this.store.insertMessage({
        ...targetRow,
        payload: JSON.stringify({ ...existingPayload, replyCard: settledCard }),
      })
    }
    const expired = previous ? this.store.expireReplyCards(previous, answeredCardRow?.id) : []
    const fired = scheduled ? this.store.claimScheduled(scheduled.id, "sent") : null
    if (scheduled && !fired) throw Object.assign(new Error("scheduled send already settled"), { code: "scheduled_conflict" })
    // The resume is consumed only if the replacement prompt is durably accepted.
    const pending = this.store.getLimitResume(sessionId)
    if (origin === "auto_resume" && (!pending || pending.turn_id !== previous?.id || this.limitResumeDueAt(pending) > Date.now()
      || this.store.latestVisibleTurn(sessionId)?.id !== previous?.id || !identity || this.store.getSend(identity))) {
      throw new Error("The limit recovery has already been consumed")
    }
    if (recovery && identity && this.store.getSend(identity)) throw new Error("The recovery was already accepted")
    if (origin === "auto_resume" && previous) this.requireRecoveryTurn(sessionId, previous.id)
    const switched = transfer?.apply()
    if (switched) {
      session = switched.session
      handoffFrames.push(eventFrame("message.append", messagePublic(switched.notice)))
    }
    const activeSession = session!
    const card = pending && this.store.writeTurnLimit(sessionId, pending.turn_id, { reservation: origin === "auto_resume" ? "dispatched" : "cancelled" })
    if (card) handoffFrames.push(eventFrame("message.append", messagePublic(card)))
    this.store.deleteLimitResume(sessionId)
    this.handoff?.phoneTurn(sessionId, handoffFrames)
    const userId = crypto.randomUUID()
    const trackGeneration = !recovery && origin !== "agent_continue" && this.adapters.get(activeSession.agent)?.tracksGenerationSubmission === true
    const turn = this.store.createTurn(sessionId, userId, identity?.clientMessageId ?? scheduled?.id, trackGeneration)
    const execution: TurnExecutionIdentity = { sessionId, turnId: turn.id, generation: activeSession.generation ?? 0,
      agentId: activeSession.agent, ...(activeSession.native_id ? { nativeSessionId: activeSession.native_id } : {}), ...(this.agentVersions.get(activeSession.agent) ? { agentVersion: this.agentVersions.get(activeSession.agent) } : {}) }
    this.store.setTurnExecution(turn.id, execution)
    const fields = {
      turnId: turn.id,
      ...(origin ? { origin } : {}),
      ...(attachments.length ? { attachments: attachments.map(attachmentPublic) } : {}),
      ...(identity ? { clientMessageId: identity.clientMessageId } : {}),
      ...(identity ? { clientDeviceId: identity.deviceId } : {}),
    }
    const user = this.store.insertMessage({
      id: userId, session_id: sessionId, kind: "text", role: "user", text,
      payload: Object.keys(fields).length ? JSON.stringify(fields) : null, created_at: Date.now(),
    })
    const result = { ok: true, ...(identity ? { clientMessageId: identity.clientMessageId, message: messagePublic(user), turn: turnPublic(turn) } : {}) }
    if (identity) {
      const handoff = transfer && recovery ? { resumed: true, session: this.presentRow(this.store.getSession(sessionId)!,
        { scheduledCount: this.store.scheduledCount(sessionId) }, new Map([[sessionId, turn]])) } : undefined
      this.store.putSend(identity, recovery ? { ...result, recovery: { agent: activeSession.agent, model: activeSession.model,
        delivery: "pending", ...(handoff ? { handoff } : {}) } } : result)
    }
    return { user, result, turn, fired, expired, answeredCardRow }
  })
  transfer?.afterCommit()
  // A prompt's turn replays what the agent kept for a buffered continuation (the adapter folds it in first).
  if (origin !== "agent_continue") {
    const waiting = (this.continuations.get(sessionId) ?? []).filter((offer) => offer.delivery !== "buffered")
    if (waiting.length > 0) this.continuations.set(sessionId, waiting)
    else this.continuations.delete(sessionId)
  }
  clearTimeout(this.resumeTimers.get(sessionId))
  this.resumeTimers.delete(sessionId)
  if (this.pausedQueues.delete(sessionId)) this.broadcast(this.queueFrame(sessionId, this.outbound.get(sessionId)))

  this.latestTurns.set(sessionId, turn)
  if (answeredCardRow) this.broadcast(eventFrame("message.append", messagePublic(answeredCardRow)))
  for (const row of expired) this.broadcast(eventFrame("message.append", messagePublic(row)))
  if (fired) this.broadcast(eventFrame("scheduled.fired", scheduledPublic(fired)))
  for (const frame of handoffFrames) this.broadcast(frame)
  this.broadcast(eventFrame("message.append", messagePublic(user)))
  this.broadcast(eventFrame("turn.state", { sessionId, turn: turnPublic(turn) }))

  this.notifySession(sessionId)
  if (origin !== "agent_continue") this.nameFromMessage(session, text)

  this.startAcceptedTurn(turn, text, attachments, origin)
  return result
}

export async function restoreAcceptedDelivery(this: SessionServiceHost, turn: TurnRow) {
  const id = turn.session_id
  try {
    const user = this.store.getMessage(turn.user_message_id)
    const execution: TurnExecutionIdentity | undefined = turn.execution ? JSON.parse(turn.execution) : undefined
    if (!user || !execution) throw new Error("The accepted message or execution is missing")
    const ids = messagePublic(user).attachments?.map(a => a.id) ?? []
    const attachments = ids.length ? await this.loadSendAttachments(id, ids, execution.generation) : []
    if (this.shuttingDown) return
    if (!this.ownsLimitExecution(execution) || this.store.getSession(id)?.archived) {
      throw new Error("The accepted recovery no longer owns the session")
    }
    const savedOrigin = promptOrigin(user)
    const origin = turn.generation_delivery === "pending"
      ? savedOrigin as MessageOrigin | undefined
      : savedOrigin === "fallback_resume" ? "fallback_resume" : "auto_resume"
    this.startAcceptedTurn(turn, user.text, attachments, origin)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const failed = this.store.advanceTurn(turn.id, "failed")
    this.store.setTurnOutcome(turn.id, { phase: "failed", endedAt: Date.now(), reason })
    if (failed) this.latestTurns.set(id, this.store.getTurn(turn.id)!)
    this.store.patchSession(id, { status: "idle" })
    this.notifySession(id)
    console.warn(`rudderd: restoring recovery for ${id} failed: ${reason}`)
  } finally {
    this.startingQueued.delete(id)
  }
}

export function startAcceptedTurn(this: SessionServiceHost, turn: TurnRow, text: string, attachments: Attachment[], origin: MessageOrigin | undefined) {
  const sessionId = turn.session_id
  this.generating.add(sessionId)
  this.backgroundTasks.delete(sessionId)
  this.turnSteps.set(sessionId, new Set())
  if (!this.leftRunning.get(sessionId)?.tasks.some((task) => task.status === "running")) this.leftRunning.delete(sessionId)
  this.publishDomainEvent({
    type: "turn.started",
    sessionId,
    promptText: text,
    continuation: origin === "agent_continue",
  })
  this.emitStatus(sessionId, "running")
  const abort = new AbortController()
  this.aborts.set(sessionId, abort)
  this.openAsks.delete(sessionId)
  this.skippedQuestionTurns.delete(sessionId)
  const agentText = withAttachments(text, attachments.filter(a => !imageMediaType(a.name)))
  const generationTask = this.generate(sessionId, agentText, abort, agentImages(attachments))
  this.turns.set(sessionId, generationTask)
  void generationTask
    .catch((error: unknown) => {
      console.warn(`rudderd: turn generation for ${sessionId} rejected:`, error)
      this.diagnosticLog.record("turn", "warn", `turn generation rejected: ${error instanceof Error ? error.message : String(error)}`)
    })
    .finally(() => {
      if (this.turns.get(sessionId) === generationTask) this.turns.delete(sessionId)
    })
}

export function requireMutationFree(this: SessionServiceHost, sessionId: string, owner?: symbol, options?: { allowSwitch?: boolean }) {
  const active = this.sessionMutations.get(sessionId)
  if (active === undefined || active === owner) return
  if (options?.allowSwitch && this.switchMutationOwners.has(active)) return
  throw Object.assign(new Error("session is busy"), { code: "busy" })
}

export async function withSessionMutation<T>(
  this: SessionServiceHost,
  sessionId: string,
  work: (owner: symbol) => Promise<T>,
  options?: { allowSwitchReads?: boolean },
): Promise<T> {
  this.requireMutationFree(sessionId)
  if (this.startingQueued.has(sessionId)) throw Object.assign(new Error("session is busy"), { code: "busy" })
  const owner = Symbol()
  this.sessionMutations.set(sessionId, owner)
  if (options?.allowSwitchReads) this.switchMutationOwners.add(owner)
  try {
    return await work(owner)
  } finally {
    this.switchMutationOwners.delete(owner)
    this.sessionMutations.delete(sessionId)
    this.flushOutbound(sessionId)
  }
}

// Busy means a turn is live in this process; the stored status can be stale after a crash.
/** v212: new words go into a session only after it is unarchived; answers to its open cards still go through. */
export function requireUnarchived(this: SessionServiceHost, sessionId: string) {
  if (this.store.getSession(sessionId)?.archived === 1) {
    throw Object.assign(new Error("session is archived; unarchive it before sending"), { code: "archived" })
  }
}

/** v212: what an archived session held back — its queue, continuations and due scheduled sends — goes now. */
export function releaseUnarchived(this: SessionServiceHost, sessionId: string) {
  this.flushOutbound(sessionId)
  void this.tickScheduled().catch((error) => console.warn("rudderd: scheduled tick failed:", error))
}

export function requireIdle(this: SessionServiceHost, sessionId: string) {
  if (this.generating.has(sessionId) || this.startingQueued.has(sessionId)) throw Object.assign(new Error("session is busy"), { code: "busy" })
}

export function enqueueSend(this: SessionServiceHost, sessionId: string, text: string, attachments: Attachment[], identity?: SendIdentity, queueIndex?: number, origin?: Exclude<MessageOrigin, "agent_continue" | "stall_resume">) {
  const item: DaemonQueueItem = {
    id: crypto.randomUUID(),
    sessionId,
    text,
    ...(origin ? { origin } : {}),
    attachmentIds: attachments.map((attachment) => attachment.id),
    hasImages: agentImages(attachments).length > 0,
    ...(identity ? { clientMessageId: identity.clientMessageId } : {}),
    ...(identity ? { clientDeviceId: identity.deviceId } : {}),
  }
  const queue = enqueueItem(this.outbound.get(sessionId) ?? [], item)
  if (queueIndex !== undefined) {
    queue.pop()
    queue.splice(Math.min(queueIndex, queue.length), 0, item)
  }
  if (identity) {
    const queuedIdentity = { ...identity, queueId: item.id }
    this.store.transaction(() => {
      this.store.putSend(queuedIdentity, { ok: true, queued: item, clientMessageId: identity.clientMessageId })
      this.store.putQueueOrder(sessionId, queue)
    })
    this.queuedIdentities.set(item.id, queuedIdentity)
  }
  this.outbound.set(sessionId, queue)
  this.broadcast(this.queueFrame(sessionId, this.outbound.get(sessionId)))
  if (queueIndex !== undefined) queueMicrotask(() => this.flushOutbound(sessionId))
  this.yieldToQueue(sessionId)
  return { ok: true, queued: item, ...(identity ? { clientMessageId: identity.clientMessageId } : {}) }
}

export function removeQueued(this: SessionServiceHost, sessionId: string, id: string) {
  const item = this.outbound.get(sessionId)?.find((entry) => entry.id === id)
  if (item) this.finishQueued(item, { ok: true, cancelled: true })
  const rest = (this.outbound.get(sessionId) ?? []).filter((item) => item.id !== id)
  this.outbound.set(sessionId, rest)
  this.broadcast(this.queueFrame(sessionId, rest))
  return { ok: true, cancelled: item !== undefined, items: rest }
}

export async function sendQueued(this: SessionServiceHost, sessionId: string, id: string, deviceKey?: string) {
  const sender = this.senderId(deviceKey)
  if (!this.outbound.get(sessionId)?.some((entry) => entry.id === id)) {
    const record = this.store.findSendByQueue(sessionId, sender, id)
    if (record) return this.sendResult(record.result)
    throw Object.assign(new Error("queued message not found"), { code: "not_found" })
  }
  if (this.queuedIdentities.get(id)?.deviceId !== sender) throw Object.assign(new Error("queued send identity is not owned by this device"), { code: "forbidden" })
  return this.withSessionMutation(sessionId, async (owner) => {
    await this.stopTurn(sessionId, STOP_GRACE_MS, "queue_promote")
    this.requireIdle(sessionId)
    // A queue edit can replace both the item and its receipt while the turn stops.
    const item = this.outbound.get(sessionId)?.find((entry) => entry.id === id)
    const identity = this.queuedIdentities.get(id)
    if (!item || !identity) throw Object.assign(new Error("queued message not found"), { code: "not_found" })
    if (identity.deviceId !== sender) throw Object.assign(new Error("queued send identity is not owned by this device"), { code: "forbidden" })
    this.outbound.set(sessionId, (this.outbound.get(sessionId) ?? []).filter((entry) => entry.id !== id))
    try {
      const result = await this.sendWithAttachments(sessionId, item.text, undefined, item.attachmentIds, true, identity, undefined, item.origin, owner)
      this.queuedIdentities.delete(id)
      this.broadcast(this.queueFrame(sessionId, this.outbound.get(sessionId) ?? []))
      return result
    } catch (error) {
      this.finishQueued(item, { ok: false, failed: true })
      this.broadcast(this.queueFrame(sessionId, this.outbound.get(sessionId) ?? [], id))
      throw error
    }
  })
}

export function editQueued(this: SessionServiceHost, params: Record<string, unknown>, deviceKey?: string) {
  const sessionId = String(params.sessionId ?? "")
  const id = String(params.id ?? "")
  const text = typeof params.text === "string" ? params.text.trim() : ""
  if (!text) throw Object.assign(new Error("text required"), { code: "invalid" })
  const identity = this.identifySend(params, deviceKey)
  identity.queueId = id
  const existing = this.store.getSend(identity)
  if (existing) {
    const result = this.sendResult(existing.result)
    const content = (result.queued as DaemonQueueItem | undefined)?.text ?? (result.message as { text?: string } | undefined)?.text
    if (result.queueId !== id || (content !== undefined && content !== text)) throw Object.assign(new Error("clientMessageId already used with different content"), { code: "conflict" })
    return { ...result, items: this.outbound.get(sessionId) ?? [] }
  }
  const queue = this.outbound.get(sessionId) ?? []
  const item = queue.find((entry) => entry.id === id)
  const original = this.queuedIdentities.get(id)
  if (!item || !original) throw Object.assign(new Error("queued message not found"), { code: "not_found" })
  if (original.deviceId !== identity.deviceId) throw Object.assign(new Error("queued send identity is not owned by this device"), { code: "forbidden" })
  identity.requestHash = `v2:${createHash("sha256").update(JSON.stringify({
    text, fireAt: null, attachments: item.attachmentIds, reportsImages: true, origin: item.origin ?? null, answer: false,
  })).digest("hex")}`
  const edited = { ...item, text, clientMessageId: identity.clientMessageId, clientDeviceId: identity.deviceId }
  enqueueItem(queue.filter((entry) => entry.id !== id), edited)
  const next = queue.map((entry) => entry.id === id ? edited : entry)
  this.store.transaction(() => {
    this.store.putSend(original, { ok: true, cancelled: true, clientMessageId: original.clientMessageId })
    this.store.putSend(identity, { ok: true, queued: edited, clientMessageId: identity.clientMessageId })
    this.store.putQueueOrder(sessionId, next)
  })
  this.queuedIdentities.set(id, identity)
  this.outbound.set(sessionId, next)
  this.broadcast(this.queueFrame(sessionId, next))
  return { ok: true, queued: edited, items: next, clientMessageId: identity.clientMessageId }
}

/** `waiting`: the phone's own send while the turn was paused on background work, not a tapped 插话. */
export async function steerQueued(this: SessionServiceHost, sessionId: string, id: string, waiting = false) {
  const item = (this.outbound.get(sessionId) ?? []).find((entry) => entry.id === id)
  if (!item) throw Object.assign(new Error("queued message not found"), { code: "not_found" })
  const session = this.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const control = await this.ensureSteerProbe(session.agent)
  if (control === "stop-and-send") {
    throw Object.assign(new Error("this computer stops the turn before sending"), { code: "stop-and-send" })
  }
  const attachments: Attachment[] = []
  for (const attachmentId of item.attachmentIds) {
    const attachment = (await this.savedAttachment(session, attachmentId))?.attachment
    if (!attachment) throw Object.assign(new Error(`queued attachment ${attachmentId} is missing`), { code: "not_found" })
    attachments.push(attachment)
  }
  const images = agentImages(attachments)
  if (images.length > 0) {
    const adapter = this.adapters.get(session.agent)
    const decision = modelAcceptsImages(session.agent, session.model, adapter?.spec.capabilities.images !== false)
    if (!decision.accepts) {
      throw Object.assign(new Error(`${session.model || session.agent} does not accept images`), { code: "invalid" })
    }
    if (images.length > decision.cap) {
      throw Object.assign(new Error(`at most ${decision.cap} images`), { code: "invalid" })
    }
  }
  const nonImages = attachments.filter((attachment) => !imageMediaType(attachment.name))
  return this.withSessionMutation(sessionId, async () => {
    this.requireNotDraining()
    const currentSession = this.store.getSession(sessionId)
    if (!currentSession || currentSession.generation !== session.generation || currentSession.agent !== session.agent) {
      throw Object.assign(new Error("session changed while preparing to steer"), { code: "busy" })
    }
    const originalTurn = this.latestTurns.get(sessionId)
    // A probe or attachment read may have overlapped a queue flush. Use the current queue.
    const current = this.outbound.get(sessionId) ?? []
    const index = current.findIndex((entry) => entry.id === id)
    if (index < 0) throw Object.assign(new Error("queued message is already being sent"), { code: "idle" })
    // Editing preserves the attachment IDs, but replaces the text and its send identity.
    const item = current[index]!
    this.outbound.set(sessionId, current.filter((entry) => entry.id !== id))
    // Back to the place it left; past the end of a queue that shrank meanwhile, it goes first.
    const reinserted = (): DaemonQueueItem[] => {
      const now = [...(this.outbound.get(sessionId) ?? [])]
      now.splice(index > now.length ? 0 : index, 0, item)
      return now
    }
    const adapter = this.adapters.get(session.agent)
    if (!adapter?.steer || !this.aborts.has(sessionId)) {
      this.outbound.set(sessionId, reinserted())
      throw Object.assign(new Error("no active turn to steer"), { code: "idle" })
    }
    const identity = this.queuedIdentities.get(item.id)
    if (identity) this.store.putSend(identity, { ok: false, uncertain: true, clientMessageId: identity.clientMessageId })
    let accepted: boolean
    try {
      accepted = await adapter.steer(sessionId, withAttachments(item.text, nonImages), images.length > 0 ? images : undefined)
    } catch (error) {
      this.finishQueued(item, { ok: false, uncertain: true })
      this.broadcast(this.queueFrame(sessionId, this.outbound.get(sessionId) ?? [], item.id))
      throw error
    }
    if (!accepted) {
      const queue = reinserted()
      if (identity) this.store.transaction(() => {
        this.store.putSend(identity, { ok: true, queued: item, clientMessageId: identity.clientMessageId })
        this.store.putQueueOrder(sessionId, queue)
      })
      this.outbound.set(sessionId, queue)
      this.broadcast(this.queueFrame(sessionId, queue, item.id))
      throw Object.assign(new Error("steer was not accepted"), { code: "idle" })
    }
    // The answer to the turn's async question reads as an ordinary message, like a reply to a waiting agent.
    const answers = this.supersedeQuestions(sessionId) || this.openAsks.delete(sessionId)
    const steered = this.store.transaction(() => {
      const message = this.store.insertMessage({
        id: crypto.randomUUID(), session_id: sessionId, kind: "text", role: "user", text: item.text,
        payload: JSON.stringify({ steer: "sent", ...(answers || waiting ? { steerWaiting: true } : {}), turnId: originalTurn?.id, ...(item.origin ? { origin: item.origin } : {}),
          attachments: attachments.map(attachmentPublic),
          ...(identity ? { clientMessageId: identity.clientMessageId, clientDeviceId: identity.deviceId } : {}) }), created_at: Date.now(),
      })
      this.finishQueued(item, { ok: true, message: messagePublic(message), ...(originalTurn ? { turn: turnPublic(originalTurn) } : {}) })
      return message
    })
    this.broadcast(eventFrame("message.append", messagePublic(steered)))
    this.nameFromSteer(sessionId, item.text)
    this.pendingSteer.set(sessionId, steered.id)
    this.broadcast(this.queueFrame(sessionId, this.outbound.get(sessionId) ?? []))
    return { ok: true, steered: item.id }
  })
}

/** r64 v64 A2: 继续发送. Lets a paused queue go without a new message, whichever phone queued it. */
export function resumeQueue(this: SessionServiceHost, sessionId: string) {
  if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const items = this.outbound.get(sessionId) ?? []
  if (items.length === 0) throw Object.assign(new Error("nothing is queued"), { code: "idle" })
  this.pausedQueues.delete(sessionId)
  this.broadcast(this.queueFrame(sessionId, items))
  this.yieldToQueue(sessionId)
  this.flushOutbound(sessionId)
  return { ok: true, items: this.outbound.get(sessionId) ?? [] }
}

function requeueFront(host: SessionServiceHost, sessionId: string, item: DaemonQueueItem): void {
  const current = host.outbound.get(sessionId) ?? []
  // Restore ahead of newer items without enforcing MAX_QUEUE so an interrupted dequeue never drops a message.
  const queued = [item, ...current.filter((entry) => entry.id !== item.id)]
  if (host.store.getSession(sessionId)) host.store.putQueueOrder(sessionId, queued)
  host.outbound.set(sessionId, queued)
  host.broadcast(host.queueFrame(sessionId, queued))
}

export function flushOutbound(this: SessionServiceHost, sessionId: string) {
  if (this.shuttingDown || this.drainLease || this.generating.has(sessionId) || this.startingQueued.has(sessionId) || this.sessionMutations.has(sessionId)) return
  // A usage limit, a sign-in or a restart left this queue waiting; the next turn that starts lets it go.
  if (this.pausedQueues.has(sessionId) || this.streams.get(sessionId)?.closing) return
  // v212: an archived session keeps its queue and continuations until it is unarchived.
  if (this.store.getSession(sessionId)?.archived === 1) return
  // Queued behind a turn that overlapped a terminal: it waits until the terminal gives the session back.
  if (this.handoff?.heldElsewhere(sessionId)) return
  const { next, rest } = takeNext(this.outbound.get(sessionId) ?? [])
  // The user's queued sends go first; an agent continuation waits for an empty queue.
  if (!next) return this.startContinuation(sessionId)
  this.startingQueued.add(sessionId)
  this.outbound.set(sessionId, rest)
  this.broadcast(this.queueFrame(sessionId, rest))
  const session = this.store.getSession(sessionId)
  if (!session) {
    this.startingQueued.delete(sessionId)
    this.finishQueued(next, { ok: false, cancelled: true })
    return
  }
  const identity = this.queuedIdentities.get(next.id)
  const attachments: Attachment[] = []
  void (async () => {
    for (const id of next.attachmentIds) {
      const found = (await this.savedAttachment(session, id))?.attachment
      if (!found) throw new Error(`queued attachment ${id} is missing`)
      attachments.push(found)
    }
    this.startingQueued.delete(sessionId)
    if (
      this.shuttingDown ||
      this.drainLease ||
      this.store.getSession(sessionId)?.archived === 1 ||
      this.handoff?.heldElsewhere(sessionId) ||
      this.sessionMutations.has(sessionId)
    ) {
      requeueFront(this, sessionId, next)
      return
    }
    try {
      this.sendMessage(sessionId, next.text, undefined, attachments, true, identity, undefined, next.origin)
      this.queuedIdentities.delete(next.id)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === "busy" || code === "archived" || code === "held_elsewhere") {
        requeueFront(this, sessionId, next)
        return
      }
      throw error
    }
  })().catch((error: unknown) => {
    this.startingQueued.delete(sessionId)
    this.finishQueued(next, { ok: false, failed: true })
    console.warn(`rudderd: queued send ${next.id} failed:`, error)
    this.diagnosticLog.record("turn", "warn", `queued send failed: ${error instanceof Error ? error.message : String(error)}`)
    this.broadcast(this.queueFrame(sessionId, this.outbound.get(sessionId) ?? [], next.id))
    this.flushOutbound(sessionId)
  })
}

/**
 * The agent spoke after its turn about nothing that turn's tasks own (plan 2026-11-17 D1–D6): a new turn carries it,
 * after the user's queued sends. Offers wait in the order they came; a repeat of one waiting or already sent is taken
 * once.
 */
export function continueFromAgent(this: SessionServiceHost, offer: ContinuationOffer): boolean {
  const sessionId = offer.identity.sessionId
  if (this.shuttingDown || this.staleOffer(offer)) {
    console.warn(`rudderd: continuation ${offer.key} for ${sessionId} dropped (${this.shuttingDown ? "shutting down" : "stale identity"})`)
    return false
  }
  const waiting = this.continuations.get(sessionId) ?? []
  if (waiting.some((held) => held.key === offer.key)) return true
  if (this.store.getSend({ sessionId, deviceId: CONTINUE_DEVICE, clientMessageId: continuationClientId(offer), requestHash: "" })) return false
  this.continuations.set(sessionId, [...waiting, offer])
  this.flushOutbound(sessionId)
  return true
}

/** D6: the session is gone or archived, or its generation, agent or native session moved on since the offer. */
export function staleOffer(this: SessionServiceHost, offer: ContinuationOffer): boolean {
  const session = this.store.getSession(offer.identity.sessionId)
  return !session || session.archived === 1 || (session.generation ?? 0) !== offer.identity.generation
    || session.agent !== offer.identity.agentId || session.native_id !== offer.identity.nativeSessionId
}

export function startContinuation(this: SessionServiceHost, sessionId: string): void {
  const [offer, ...rest] = this.continuations.get(sessionId) ?? []
  if (!offer) return
  if (rest.length > 0) this.continuations.set(sessionId, rest)
  else this.continuations.delete(sessionId)
  // Held behind a turn, a rewind, a fork or an agent switch may have moved the session on.
  if (this.staleOffer(offer)) {
    console.warn(`rudderd: continuation ${offer.key} for ${sessionId} dropped (stale identity when it came up)`)
    // The next one waiting is checked on its own.
    this.startContinuation(sessionId)
    return
  }
  const clientMessageId = continuationClientId(offer)
  this.continuationTurns.set(clientMessageId, offer)
  const text = offer.detail.trim() || CONTINUE_FALLBACK
  try {
    this.sendMessage(sessionId, text, undefined, [], true,
      { sessionId, deviceId: CONTINUE_DEVICE, clientMessageId, requestHash: createHash("sha256").update(text).digest("hex") }, undefined, "agent_continue")
  } catch (error) {
    this.continuationTurns.delete(clientMessageId)
    console.warn(`rudderd: continuation ${offer.key} for ${sessionId} failed:`, error)
    this.diagnosticLog.record("turn", "warn", `continuation failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** A stop: the pending continuations go, and the agent forgets what it buffered for them. */
export function dropContinuation(this: SessionServiceHost, sessionId: string) {
  this.continuations.delete(sessionId)
  const session = this.store.getSession(sessionId)
  if (session) this.adapters.get(session.agent)?.cancelContinuation?.(sessionId)
}

export function queueFrame(this: SessionServiceHost, sessionId: string, items: DaemonQueueItem[] | undefined, failed?: string): Frame {
  const paused = this.pausedQueues.get(sessionId)
  return eventFrame("queue.upsert", { sessionId, items: items ?? [], ...(failed ? { failed } : {}), ...(paused ? { paused } : {}) })
}

export function finishQueued(this: SessionServiceHost, item: DaemonQueueItem, result: Record<string, unknown>) {
  const identity = this.queuedIdentities.get(item.id)
  if (identity) this.store.putSend(identity, { ...result, clientMessageId: identity.clientMessageId })
  this.queuedIdentities.delete(item.id)
}

export function cancelQueued<T>(this: SessionServiceHost, sessionId: string, commit?: () => T): T | undefined {
  const queue = this.outbound.get(sessionId) ?? []
  const result = this.store.transaction(() => {
    const result = commit?.()
    for (const item of queue) {
      const identity = this.queuedIdentities.get(item.id)
      if (identity) this.store.putSend(identity, { ok: true, cancelled: true, clientMessageId: identity.clientMessageId })
    }
    return result
  })
  this.dropContinuation(sessionId)
  for (const item of queue) this.queuedIdentities.delete(item.id)
  this.outbound.delete(sessionId)
  this.pausedQueues.delete(sessionId)
  this.broadcast(this.queueFrame(sessionId, []))
  return result
}

export async function waitForLimitBackground(this: SessionServiceHost, sessionId: string, signal: AbortSignal) {
  if (!this.latestTurns.get(sessionId)?.limit_message_id || !this.backgroundOpen.has(sessionId) || signal.aborted) return
  await new Promise<void>(resolve => {
    const finish = () => {
      signal.removeEventListener("abort", finish)
      this.backgroundDrained.delete(sessionId)
      resolve()
    }
    signal.addEventListener("abort", finish, { once: true })
    this.backgroundDrained.set(sessionId, finish)
  })
}

export function noteBackground(this: SessionServiceHost, sessionId: string, event: Extract<AgentEvent, { type: "background" }>) {
  const row = this.latestTurns.get(sessionId)
  const executed = row && this.store.getTurn(row.id)
  const session = this.store.getSession(sessionId)
  if (executed?.execution && session?.native_id) {
    const identity = { ...JSON.parse(executed.execution) as TurnExecutionIdentity, nativeSessionId: session.native_id }
    for (const task of event.tasks) this.lateEvents.register(identity, task.id)
  }
  // Own each task update so a frozen directory can retain it while the adapter continues.
  this.backgroundTasks.set(sessionId, keepHandled(this.backgroundTasks.get(sessionId), event.tasks))
  if (event.open > 0) this.backgroundOpen.set(sessionId, event.open)
  else {
    this.backgroundOpen.delete(sessionId)
    this.backgroundDrained.get(sessionId)?.()
  }
  const pause = event.paused && event.open > 0
  if (event.paused && event.open === 0 && event.tasks.some((task) => task.status === "done" || task.status === "failed")) {
    this.followUpDue.add(sessionId)
    // The agent is reading the results to answer: the phone shows it running, with its stop key, not idle.
    if (this.backgroundPaused.delete(sessionId)) {
      this.dropPendingForks(sessionId)
      this.publishDomainEvent({ type: "turn.background", sessionId, open: 0 })
      this.resumeStatus(sessionId)
      return
    }
  }
  if (pause) this.publishDomainEvent({ type: "turn.background", sessionId, open: event.open })
  if (pause && !this.backgroundPaused.has(sessionId)) {
    this.backgroundPaused.add(sessionId)
    this.emitStatus(sessionId, "idle", { holdLive: true })
    this.yieldToQueue(sessionId)
    return
  }
  this.notifySession(sessionId)
}

/**
 * A turn held open only by background tasks, for an agent that cannot take a message inside it: ends it, as if the
 * tasks did not hold it, and waits for that. The next turn takes the tasks over. A subagent's request on screen is
 * answered first.
 */
export async function yieldHeldTurn(this: SessionServiceHost, sessionId: string) {
  const session = this.store.getSession(sessionId)
  if (!session || this.drainLease || this.pausedQueues.has(sessionId) || !this.backgroundPaused.has(sessionId) || this.pendingKind(sessionId)) return
  if (this.adapters.get(session.agent)?.yieldHeldTurn?.(sessionId)) await this.turns.get(sessionId)?.catch(() => {})
}

/** The agent speaks again: a copy made while it waited has none of that, so it replays its transcript instead. */
export function dropPendingForks(this: SessionServiceHost, sessionId: string) {
  const nativeId = this.store.getSession(sessionId)?.native_id
  if (nativeId) this.store.dropForksOf(nativeId)
}

/** Whatever the user queued, however it was sent, does not wait for background tasks. */
export function yieldToQueue(this: SessionServiceHost, sessionId: string) {
  queueMicrotask(() => {
    if (this.outbound.get(sessionId)?.length) void this.yieldHeldTurn(sessionId)
  })
}

export function closeBackground(this: SessionServiceHost, sessionId: string) {
  this.turnSteps.delete(sessionId)
  const tasks = this.backgroundTasks.get(sessionId)
  if (!tasks?.length) return
  const now = Date.now()
  this.backgroundTasks.set(
    sessionId,
    tasks.map((task) => (task.status === "running" ? { ...task, status: "cancelled", endedAt: now } : task)),
  )
}

/** Stop all. The agent stops the tasks one by one where it can; otherwise this turn stops (`stoppedTurn`). */
export async function stopBackground(this: SessionServiceHost, sessionId: string) {
  const pre = await this.withSessionActor(sessionId, () => {
    const session = this.store.getSession(sessionId)
    if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
    if (!this.generating.has(sessionId) || (this.backgroundOpen.get(sessionId) ?? 0) === 0) {
      const left = leftRunningExtras(session, this.leftRunning.get(sessionId))?.backgroundOpen ?? 0
      return { mode: "left" as const, agent: session.agent, left }
    }
    const stopped = this.backgroundOpen.get(sessionId) ?? 0
    const abort = this.aborts.get(sessionId)
    const turnId = this.latestTurns.get(sessionId)?.id
    this.followUpDue.delete(sessionId)
    return { mode: "active" as const, agent: session.agent, stopped, abort, turnId }
  })
  const adapter = this.adapters.get(pre.agent)
  if (pre.mode === "left") {
    const stopped = pre.left > 0 && await adapter?.stopBackground?.(sessionId).catch(() => false)
    return { ok: true, stopped: stopped ? pre.left : 0 }
  }
  const done = adapter?.stopBackground ? await adapter.stopBackground(sessionId).catch(() => false) : false
  if (done) return { ok: true, stopped: pre.stopped }
  const shouldStopTurn = await this.withSessionActor(sessionId, () =>
    Boolean(pre.abort && this.aborts.get(sessionId) === pre.abort && this.latestTurns.get(sessionId)?.id === pre.turnId),
  )
  if (!shouldStopTurn) return { ok: true, stopped: pre.stopped }
  await this.stopTurn(sessionId, STOP_GRACE_MS, "background_stop")
  return { ok: true, stopped: pre.stopped, stoppedTurn: true }
}

/**
 * Returns true once authoritative lifecycle evidence can settle the turn. Quiet unknown work stays inspectable;
 * explicit user stops never pass through this guard.
 */
export function checkStuck(this: SessionServiceHost, sessionId: string, now = Date.now()): boolean {
  if (!this.generating.has(sessionId)) return true
  const health = this.health.get(sessionId)
  if (!health) return false
  health.waiting = this.pendingKind(sessionId) !== null
  health.openTools = [...(this.turnTools.get(sessionId)?.tools.values() ?? [])].filter((tool) => tool.status === "running" || tool.status === "pending").length
  health.openBackground = this.backgroundOpen.get(sessionId) ?? 0
  const decision = decideTurnHealth(health)
  const gap = now - health.lastCheckAt
  health.lastCheckAt = now
  if (this.latestTurns.get(sessionId)?.limit_message_id && !this.aborts.get(sessionId)?.signal.aborted) {
    if (health.openBackground > 0) return false
    if (!health.confirmedResult && (!health.terminalStatus || health.terminalStatus === "completed")) {
      if (!this.ownsLimitExecution(health.identity)) return false
      const activity = this.adapters.get(health.identity.agentId)?.recoveryActivity?.(health.identity)
      if (!activity?.processExited || activity.openBackground !== 0) return false
      const resetsAt = this.store.currentTurnLimit(sessionId)?.resetsAt
      this.terminalReceipts.get(sessionId)?.reject(new AgentError("Usage limit reached.", { code: "usage_limit", resetsAt }))
      return true
    }
  }
  if (decision === "continue") {
    checkActivity(this, sessionId, health, gap, now)
    return false
  }
  if (decision === "finish_terminal" && health.terminalStatus === "failed"
    && now < (health.failedTerminalAt ?? now) + FAILED_TERMINAL_GRACE_MS) return false
  if (decision === "fail_transport") {
    this.recordStop(sessionId, "transport_closed")
    this.terminalReceipts.get(sessionId)?.reject(new Error(health.closeDetail ?? "Agent transport closed before completion"))
  } else this.terminalReceipts.get(sessionId)?.resolve()
  return true
}

export function recordStop(this: SessionServiceHost, sessionId: string, cause: TurnTerminationCause, evidence?: TurnTermination["evidence"]): TurnTermination | undefined {
  const turn = this.latestTurns.get(sessionId)
  if (!turn) return undefined
  const row = this.store.getTurn(turn.id)
  const engine = row?.execution ? JSON.parse(row.execution) as TurnExecutionIdentity : undefined
  const termination = this.store.setTurnTermination(turn.id, { cause, requestedAt: Date.now(), ...(engine ? { engine } : {}), ...(evidence ? { evidence } : {}) })
  const encoded = JSON.stringify(termination)
  if (encoded !== turn.termination) {
    this.latestTurns.set(sessionId, { ...turn, termination: encoded })
    if (turn.limit_message_id && termination.cause !== "usage_limit") {
      this.store.touchSession(sessionId)
      this.notifySession(sessionId)
    }
  }
  return termination
}

export async function stopTurn(this: SessionServiceHost, sessionId: string, graceMs = STOP_GRACE_MS, cause: TurnTerminationCause = "user_stop") {
  if (cause !== "queue_promote") this.dropContinuation(sessionId)
  this.cancelLimitResume(sessionId)
  this.recordStop(sessionId, cause)
  this.aborts.get(sessionId)?.abort()
  const turn = this.turns.get(sessionId)
  if (turn) await Promise.race([turn.catch(() => {}), Bun.sleep(graceMs)])
}

export async function steerMessage(this: SessionServiceHost, sessionId: string, action: string, text: string, expectedTurnId?: unknown, reply?: { claim: () => void; refused: () => void }) {
  if (action === "cancel") {
    const abort = this.aborts.get(sessionId)
    if (!abort) throw Object.assign(new Error("session is not generating"), { code: "idle" })
    if (expectedTurnId !== undefined && (typeof expectedTurnId !== "string" || expectedTurnId.length === 0)) {
      throw Object.assign(new Error("expectedTurnId must name a turn"), { code: "invalid" })
    }
    if (expectedTurnId !== undefined && this.latestTurns.get(sessionId)?.id !== expectedTurnId) {
      throw Object.assign(new Error("the requested turn is no longer running"), { code: "turn_changed" })
    }
    this.dropContinuation(sessionId)
    this.cancelLimitResume(sessionId)
    this.recordStop(sessionId, "user_stop")
    abort.abort()
    return { ok: true }
  }
  if (action !== "steer") throw Object.assign(new Error("unsupported steer action"), { code: "invalid" })
  const session = this.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const adapter = this.adapters.get(session.agent)
  const control = await this.ensureSteerProbe(session.agent)
  if (control !== "steer" || !adapter?.steer) {
    const code = control === "stop-and-send" ? "stop-and-send" : "unsupported"
    throw Object.assign(new Error(`${adapter?.spec.label ?? session.agent} cannot take input mid-turn`), { code })
  }
  const steer = adapter.steer.bind(adapter)
  if (!text.trim()) throw Object.assign(new Error("text required"), { code: "invalid" })
  return this.withSessionMutation(sessionId, async () => {
    this.requireNotDraining()
    const current = this.store.getSession(sessionId)
    if (!current || current.generation !== session.generation || current.agent !== session.agent) {
      throw Object.assign(new Error("session changed while preparing to steer"), { code: "busy" })
    }
    if (!this.aborts.has(sessionId)) throw Object.assign(new Error("session is not generating"), { code: "idle" })
    reply?.claim()
    const accepted = await steer(sessionId, text)
    if (!accepted) {
      reply?.refused()
      throw Object.assign(new Error("no active turn to steer"), { code: "idle" })
    }
    const answers = this.supersedeQuestions(sessionId) || this.openAsks.delete(sessionId)
    const steered = this.appendMessage({
      id: crypto.randomUUID(),
      session_id: sessionId,
      kind: "text",
      role: "user",
      text,
      payload: JSON.stringify({ steer: "sent", ...(answers || reply ? { steerWaiting: true } : {}) }),
      created_at: Date.now(),
    })
    this.nameFromSteer(sessionId, text)
    this.pendingSteer.set(sessionId, steered.id)
    return { ok: true }
  })
}

// Raw config value, legacy names included, so older clients keep their picker state.
export function configPermissionMode(this: SessionServiceHost): string {
  const value = this.store.getMeta("permission_mode")
  return value && CONFIG_PERMISSION_MODES.has(value) ? value : "ask"
}

export function defaultPermissionMode(this: SessionServiceHost): RudderPermissionMode {
  const value = this.configPermissionMode()
  if (value === "allow" || value === "acceptEdits") return "acceptEdits"
  if (value === "deny" || value === "plan") return "plan"
  return "ask"
}

export function setConfig(this: SessionServiceHost, params: Record<string, unknown>) {
  const mode = params.permissionMode
  if (typeof mode === "string" && CONFIG_PERMISSION_MODES.has(mode)) {
    this.store.setMeta("permission_mode", mode)
  }
  if (typeof params.model === "string") {
    this.store.setMeta("default_model", params.model)
  }
  const permissionMode = this.configPermissionMode()
  this.broadcast(eventFrame("config.upsert", { permissionMode, model: this.store.getMeta("default_model") }))
  return { permissionMode, model: this.store.getMeta("default_model") }
}

export function patchMachine(this: SessionServiceHost, params: Record<string, unknown>) {
  const updates: [string, string][] = []
  if (typeof params.name === "string" && params.name.trim()) updates.push(["machine_name", params.name.trim()])
  for (const [param, key] of [["autoResumeLimits", "auto_resume_limits"], ["continueAfterRestart", "continue_after_restart"], ["localPreviewEnabled", "local_preview_enabled"]] as const) {
    const value = params[param]
    if (value === undefined) continue
    if (typeof value !== "boolean") throw Object.assign(new Error(`${param} must be a boolean`), { code: "invalid" })
    updates.push([key, value ? "1" : "0"])
  }
  this.store.transaction(() => {
    for (const [key, value] of updates) this.store.setMeta(key, value)
  })
  if (params.localPreviewEnabled !== undefined) this.preview.invalidateConfigCache()
  // Off means off for turns already waiting too.
  if (params.autoResumeLimits === false) {
    for (const row of this.store.listLimitResumes()) if (!row.manual) this.cancelLimitResume(row.session_id)
  }
  const machine = this.machine()
  this.broadcast(eventFrame("machine.upsert", machine))
  return { machine }
}

export function cancelScheduled(this: SessionServiceHost, id: string) {
  const updated = this.store.claimScheduled(id, "cancelled")
  if (!updated) {
    const current = this.store.getScheduled(id)
    if (!current) throw Object.assign(new Error("scheduled not found"), { code: "not_found" })
    throw Object.assign(new Error(`scheduled already ${current.status}`), { code: "conflict" })
  }
  const pub = this.publicSession(updated.session_id)
  if (pub) this.broadcast(eventFrame("session.upsert", pub))
  this.broadcast(eventFrame("scheduled.upsert", scheduledPublic(updated)))
  this.armScheduler()
  return { scheduled: scheduledPublic(updated) }
}

/** `ifText`: write only while the stored draft still reads that (no row reads ""). The app clears a sent draft this
 * way, so a draft saved after the send, by this phone or another, is kept. `applied: false` returns what is stored. */
export function setDraft(this: SessionServiceHost, sessionId: string, text: string, ifText?: string) {
  if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
  if (ifText !== undefined) {
    const current = this.store.getDraft(sessionId)
    if ((current?.text ?? "") !== ifText) {
      return {
        draft: { sessionId, text: current?.text ?? "", updatedAt: current?.updated_at ?? null },
        applied: false,
      }
    }
  }
  const draft = this.store.setDraft(sessionId, text)
  return { draft: { sessionId: draft.session_id, text: draft.text, updatedAt: draft.updated_at }, applied: true }
}

export function getDraft(this: SessionServiceHost, sessionId: string) {
  if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const draft = this.store.getDraft(sessionId)
  return { draft: draft ? { sessionId: draft.session_id, text: draft.text, updatedAt: draft.updated_at } : null }
}
