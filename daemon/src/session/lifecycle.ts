import {
  CLOSED_TOOL, DEFAULT_TITLES, EXPORT_LIMIT_BYTES, EXPORT_TRUNCATED_NOTE, HISTORY_PAGE, LIMIT_RESUME_RETRIES, RESUME_PROMPT, SCHEDULE_RETRY_MS, STOP_GRACE_MS, type SessionServiceHost, WARM_DELAY_MS, actionableLimit, errorCode, isDirectory, promptOrigin, recoveryIdentity,
} from "./service-types"
import { type ResultBudget, wireBytes } from "../rpc-response"
import { restartMessageId, type TurnExecutionIdentity } from "../turn-termination"
import { createHash } from "node:crypto"
import { CARRY_OVER_ROWS, carryOverTranscript, withCarryOver } from "../carry-over"
import { eventFrame, resultFrame } from "../protocol"
import {
  messagePublic,
  turnEndOf,
  type SessionCreateReceipt,
  type SessionRow,
  type SendIdentity,
  type RewindBoundary,
  type LimitResumeRow,
  type TurnPhase,
} from "../store"
import {
  ATTACHMENT_LIMIT_BYTES,
  readPlainFile,
  removeAttachments,
  saveAttachment,
} from "../attachments"
import { resolveSafeAsync, WORKSPACE_ROOT } from "../workspace"
import { mapConcurrent } from "../worker-pool"
import { forgetTurnPreviewCacheForSession } from "./history-rpc"
import { clearActivityTimers } from "./activity"
import { removeSnapshotArchives, restoreOwnedPaths, type TurnChanges } from "../turn-changes"

export function settingOn(this: SessionServiceHost, key: "auto_resume_limits" | "continue_after_restart"): boolean {
  return this.store.getMeta(key) === "1"
}

export function limitResumeDueAt(this: SessionServiceHost, row: Pick<LimitResumeRow, "resets_at" | "manual">): number {
  return row.resets_at + (row.manual ? 0 : this.autoResume.jitterMs)
}

/** r73 A: a usage limit with a known reset stopped this turn; continue it once the limit resets. */
export function scheduleLimitResume(this: SessionServiceHost, sessionId: string, turnId: string, resetsAt: number, manual = false, rearm = false) {
  const limit = this.store.currentTurnLimit(sessionId)
  const pending = this.store.getLimitResume(sessionId)
  if (this.latestTurns.get(sessionId)?.limit_superseded) return
  const explicitlyReserved = manual || (pending?.turn_id === turnId && !!pending.manual)
  const dueAt = this.limitResumeDueAt({ resets_at: resetsAt, manual: Number(explicitlyReserved) })
  if ((limit && limit.turnId !== turnId) || this.aborts.get(sessionId)?.signal.aborted || (!explicitlyReserved && !this.settingOn("auto_resume_limits"))
    || (!manual && !rearm && limit?.reservation === "cancelled") || this.store.getSession(sessionId)?.archived) return
  if (!Number.isFinite(new Date(resetsAt).getTime())) return
  if (!explicitlyReserved && dueAt - Date.now() > this.autoResume.maxArmMs) {
    if (pending?.turn_id === turnId) this.cancelLimitResume(sessionId, true, "none")
    return
  }
  // A legacy failed turn may have only its original error card and no recovery metadata.
  if (!limit && !rearm) return
  if (pending?.turn_id === turnId && pending.resets_at === resetsAt && (!manual || pending.manual)) {
    if (!this.resumeTimers.has(sessionId)) this.armLimitResume(pending)
    return
  }
  const row = this.store.transaction(() => {
    const row = this.store.setLimitResume(sessionId, turnId, resetsAt, explicitlyReserved)
    this.store.writeTurnLimit(sessionId, turnId, { reservation: "armed", resetsAt })
    return row
  })
  this.emitRecoveryCard(sessionId)
  this.armLimitResume(row)
  this.notifySession(sessionId)
}

export function armLimitResume(this: SessionServiceHost, row: LimitResumeRow, minimumDelay = 0, retries = 0) {
  clearTimeout(this.resumeTimers.get(row.session_id))
  const delay = this.limitResumeDueAt(row) - Date.now()
  if (!Number.isFinite(new Date(row.resets_at).getTime()) || (!row.manual && delay > this.autoResume.maxArmMs)) {
    this.resumeTimers.delete(row.session_id)
    this.cancelLimitResume(row.session_id)
    return
  }
  // Each wake rechecks the persisted deadline before dispatch, including waits beyond the JS timer range.
  const timeout = Math.min(Math.max(minimumDelay, delay), 2_147_483_647)
  const timer = setTimeout(() => this.fireLimitResume(row.session_id, row.turn_id, retries), timeout)
  timer.unref?.()
  this.resumeTimers.set(row.session_id, timer)
}

/** Drops a waiting limit resume: the user acted on the session, or turned the setting off. */
export function cancelLimitResume(this: SessionServiceHost, sessionId: string, notify = true, reservation: "cancelled" | "none" = "cancelled"): boolean {
  clearTimeout(this.resumeTimers.get(sessionId))
  this.resumeTimers.delete(sessionId)
  const pending = this.store.getLimitResume(sessionId)
  const removed = this.store.transaction(() => {
    if (pending) this.store.writeTurnLimit(sessionId, pending.turn_id, { reservation })
    return this.store.deleteLimitResume(sessionId)
  })
  if (removed) this.emitRecoveryCard(sessionId)
  if (removed && notify) this.notifySession(sessionId)
  return removed
}

/** The turn may be continued only while nothing has happened to the session since it was cut short. */
export function canContinue(this: SessionServiceHost, sessionId: string, turnId: string, phase: TurnPhase): boolean {
  const session = this.store.getSession(sessionId)
  if (!session || session.archived === 1) return false
  const latest = this.latestTurns.get(sessionId)
  if (latest?.id !== turnId || latest.phase !== phase) return false
  if (this.generating.has(sessionId) || this.startingQueued.has(sessionId) || this.sessionMutations.has(sessionId)) return false
  if (this.pendingKind(sessionId)) return false
  return !this.handoff?.heldElsewhere(sessionId)
}

export function emitRecoveryCard(this: SessionServiceHost, sessionId: string) {
  const turn = this.store.latestVisibleTurn(sessionId)
  if (turn && this.latestTurns.get(sessionId)?.id === turn.id) this.latestTurns.set(sessionId, turn)
  const card = turn?.limit_message_id && this.store.getMessage(turn.limit_message_id)
  if (card) this.broadcast(eventFrame("message.append", messagePublic(card)))
}

export async function fireLimitResume(this: SessionServiceHost, sessionId: string, turnId: string, retries = 0) {
  this.resumeTimers.delete(sessionId)
  if (this.shuttingDown) return
  const row = this.store.getLimitResume(sessionId)
  if (!row || row.turn_id !== turnId) return
  if (this.limitResumeDueAt(row) > Date.now()) {
    this.armLimitResume(row)
    return
  }
  if (this.drainLease || this.sessionMutations.has(sessionId)) {
    this.armLimitResume(row, this.drainLease ? 2_000 : SCHEDULE_RETRY_MS, retries)
    return
  }
  const current = this.store.getSession(sessionId)
  const latest = this.store.latestVisibleTurn(sessionId)
  const execution = latest?.execution ? JSON.parse(latest.execution) as TurnExecutionIdentity : undefined
  const reason = latest?.limit_message_id ? errorCode(this.store.getMessage(latest.limit_message_id)?.payload) : undefined
  if ((!row.manual && !this.settingOn("auto_resume_limits")) || !current || current.archived === 1 || latest?.id !== turnId
    || (execution && (!this.executionIsCurrent(execution) || (execution.nativeSessionId && current.native_id !== execution.nativeSessionId)))
    || latest.phase === "done" || latest.phase === "interrupted" || (latest.phase === "failed" && reason !== "usage_limit")) {
    this.cancelLimitResume(sessionId)
    return
  }
  if (!this.canContinue(sessionId, turnId, "failed") || this.backgroundOpen.has(sessionId)) {
    this.checkStuck(sessionId)
    this.armLimitResume(row, Math.min(60_000, SCHEDULE_RETRY_MS * 2 ** Math.min(retries, 6)), retries + 1)
    return
  }
  try {
    const limit = this.store.currentTurnLimit(sessionId)
    const original = limit?.action === "resend" ? this.store.getMessage(latest.user_message_id) : undefined
    if (limit?.action === "resend" && !original) throw new Error("The original message is unavailable")
    const text = original?.text ?? RESUME_PROMPT
    const ids = original ? messagePublic(original).attachments?.map(a => a.id) ?? [] : []
    const attachments = ids.length ? await this.loadSendAttachments(sessionId, ids, current.generation ?? 0) : []
    const pending = this.store.getLimitResume(sessionId)
    if (this.shuttingDown || pending?.turn_id !== turnId || pending.resets_at !== row.resets_at) return
    if (!this.canContinue(sessionId, turnId, "failed")) {
      this.armLimitResume(pending, SCHEDULE_RETRY_MS)
      return
    }
    const identity = recoveryIdentity(sessionId, turnId)
    this.sendMessage(sessionId, text, undefined, attachments, true, identity, undefined, "auto_resume")
  } catch (error) {
    console.warn(`rudderd: continuing ${sessionId} after a usage limit failed; keeping the resume: `, error)
    const pending = this.store.getLimitResume(sessionId)
    if (pending?.turn_id === turnId) {
      this.armLimitResume(pending, Math.min(60_000, 2_000 * 2 ** Math.min(retries, LIMIT_RESUME_RETRIES)), retries + 1)
    }
    return
  }
  const session = this.store.getSession(sessionId)
  if (session) {
    this.publishDomainEvent({
      type: "turn.limit_resumed",
      sessionId,
      title: session.title,
      machine: this.machine().name,
      ...this.agentLabel(sessionId),
    })
  }
}

/**
 * r73 B: continue turns this restart cut short. Only recent ones (`restartWindowMs`) and only where the agent keeps
 * its own session (a native id); a session without one would replay its whole transcript as a carry-over.
 */
export function planRestartResumes(this: SessionServiceHost, cutShort: Array<{ sessionId: string; turnId: string; at: number }>) {
  if (cutShort.length === 0 || !this.settingOn("continue_after_restart")) return
  const now = Date.now()
  const due = cutShort.filter((entry) => {
    const session = this.store.getSession(entry.sessionId)
    return session && session.archived !== 1 && session.native_id && now - entry.at <= this.autoResume.restartWindowMs
  })
  if (due.length === 0) return
  const timer = setTimeout(() => {
    if (this.shuttingDown || !this.settingOn("continue_after_restart")) return
    if (this.drainLease) {
      this.planRestartResumes(due)
      return
    }
    for (const entry of due) {
      if (!this.canContinue(entry.sessionId, entry.turnId, "interrupted")) continue
      const session = this.store.getSession(entry.sessionId)
      const row = this.store.getTurn(entry.turnId)
      if (!session || !row) continue
      // A continuation's buffered output died with the agent process: there is nothing to resume.
      if (row.limit_message_id || row.client_message_id?.startsWith("limit-recovery/") || promptOrigin(this.store.getMessage(row.user_message_id)) === "agent_continue") continue
      const execution = row.execution ? JSON.parse(row.execution) as TurnExecutionIdentity : undefined
      const generation = session.generation ?? 0
      if (execution && (execution.generation !== generation || execution.agentId !== session.agent
        || (execution.nativeSessionId && execution.nativeSessionId !== session.native_id))) continue
      const claim = this.store.claimRestartResume(row.id, generation)
      if (claim === "accepted" || claim === "obsolete") continue
      const identity: SendIdentity = { sessionId: entry.sessionId, deviceId: "daemon:restart",
        clientMessageId: restartMessageId(row.id, generation), requestHash: createHash("sha256").update(RESUME_PROMPT).digest("hex") }
      try {
        this.sendMessage(entry.sessionId, RESUME_PROMPT, undefined, [], true, identity, undefined, "restart_resume")
        this.store.completeRestartResume(row.id, generation)
      } catch (error) { console.warn(`rudderd: restart continuation for ${row.id} failed:`, error) }
    }
  }, this.autoResume.restartDelayMs)
  timer.unref?.()
}

export async function createSession(this: SessionServiceHost, params: Record<string, unknown>, deviceKey: string | undefined) {
  const clientRequestId = params.clientRequestId
  let receipt: SessionCreateReceipt | undefined
  if (clientRequestId !== undefined) {
    if (typeof clientRequestId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(clientRequestId)) {
      throw Object.assign(new Error("clientRequestId must be a UUID"), { code: "invalid" })
    }
    if (!deviceKey) throw Object.assign(new Error("a paired device is required for a session creation receipt"), { code: "forbidden" })
    const fields = ["title", "autoTitle", "cwd", "agent", "model", "contextWindow", "effort", "speed", "permissionMode"]
    if (params.modelDraftId !== undefined) fields.push("modelDraftId")
    const claims = fields.map((key) => {
      const value = params[key]
      return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null
    })
    receipt = {
      deviceHash: createHash("sha256").update(deviceKey).digest("hex"),
      requestId: clientRequestId.toLowerCase(),
      paramsHash: createHash("sha256").update(JSON.stringify(claims)).digest("hex"),
    }
    const previous = this.store.findCreatedSession(receipt)
    if (previous) return { session: this.publicSession(previous.id)!, steerControl: this.steerCache.get(previous.agent) }
  }
  const agent = typeof params.agent === "string" && params.agent ? params.agent : "claude"
  if (!this.adapters.get(agent)) throw Object.assign(new Error(`unknown agent ${agent}`), { code: "invalid" })
  const cwd = typeof params.cwd === "string" && params.cwd.trim() ? await resolveSafeAsync(params.cwd) : WORKSPACE_ROOT
  // r48: a folder that is gone (the phone pre-fills the last one) is refused here, not at the first turn.
  if (!(await isDirectory(cwd))) throw Object.assign(new Error(`folder not found: ${cwd}`), { code: "not_found" })
  const draftKey = params.modelDraftId === undefined ? undefined : this.modelDraftKey(params.modelDraftId, deviceKey, agent, cwd)
  if (draftKey) await this.modelDraftFlights.get(draftKey)
  const requested = params.permissionMode === undefined ? this.defaultPermissionMode() : params.permissionMode
  const permissionMode = this.choosePermissionMode(agent, requested)
  let model = typeof params.model === "string" ? params.model : ""
  let effort = typeof params.effort === "string" ? params.effort : ""
  const adapter = this.adapters.get(agent)
  if (model && adapter?.normalizeModelSelection) {
    const catalog = (await this.agentModels(agent).catch(() => undefined)) ?? this.savedModelCatalog(agent)
    const normalized = adapter.normalizeModelSelection(model, effort || undefined, catalog)
    if (normalized?.changed) {
      model = normalized.model
      if (!effort && normalized.effort !== undefined) effort = normalized.effort
    }
  }
  const contextWindow = typeof params.contextWindow === "number" ? params.contextWindow : undefined
  if (contextWindow !== undefined) await this.requireContextWindow(agent, model, contextWindow)
  const speed = typeof params.speed === "string" ? params.speed : ""
  if (speed) await this.requireSpeed(agent, model, speed)
  const steer = await this.ensureSteerProbe(agent)
  const title = typeof params.title === "string" ? params.title : undefined
  const { session, created } = this.store.transaction(() => {
    // Agent and filesystem validation can suspend, so confirm ownership of the key at the write.
    const previous = receipt ? this.store.findCreatedSession(receipt) : null
    if (previous) return { session: previous, created: false }
    const prepared = draftKey ? this.store.getMeta(draftKey) : null
    if (prepared === "pending" || prepared === "used") {
      throw Object.assign(new Error("The model draft has an unresolved or already used native session"), { code: "conflict" })
    }
    const native: { sessionId: string; nativeId: string } | undefined = prepared ? JSON.parse(prepared) : undefined
    const session = this.store.createSession({
      id: native?.sessionId,
      nativeId: native?.nativeId,
      title,
      autoTitle: params.autoTitle === true || !title?.trim() || DEFAULT_TITLES.has(title.trim()),
      agent,
      cwd,
      // Empty leaves the agent on its own configured default model.
      model,
      contextWindow,
      effort,
      speed,
      permissionMode,
    })
    if (draftKey) this.store.setMeta(draftKey, "used")
    if (native) this.store.setMeta(`prepared_native:${session.id}`, native.nativeId)
    if (receipt) this.store.saveSessionCreateReceipt(receipt, session.id)
    return { session, created: true }
  })
  const pub = this.publicSession(session.id)!
  if (created) {
    this.broadcast(eventFrame("session.upsert", pub))
    this.broadcast(eventFrame("machine.upsert", this.machine()))
  }
  return { session: pub, steerControl: steer }
}

// A busy session is stopped first so deleting it takes one action (owner, 2026-10-22).
function evictSessionRuntimeState(host: SessionServiceHost, id: string): void {
  clearTimeout(host.resumeTimers.get(id))
  host.resumeTimers.delete(id)
  host.clearRunningTurn(id)
  host.volatileAtVersion.delete(id)
  host.latestTurns.delete(id)
  host.leftRunning.delete(id)
  host.steps.delete(id)
  host.turnTools.delete(id)
  host.pendingSteer.delete(id)
  host.backgroundOpen.delete(id)
  host.backgroundTasks.delete(id)
  host.turnSteps.delete(id)
  host.replyDispositions.delete(id)
  host.backgroundPaused.delete(id)
  host.skippedQuestionTurns.delete(id)
  host.agentSpoke.delete(id)
  host.followUpDue.delete(id)
  host.stuckTurns.delete(id)
  clearActivityTimers(host.health.get(id))
  host.health.delete(id)
  host.replyDeliveries.delete(id)
  host.lastLiveTailAt.delete(id)
  for (const [toolId, entry] of host.reviewNotes) {
    if (entry.sessionId === id) host.reviewNotes.delete(toolId)
  }
}

export async function deleteSession(this: SessionServiceHost, id: string) {
  const session = this.store.getSession(id)
  if (!session) {
    if (!this.store.sessionWasDeleted(id)) throw Object.assign(new Error("session not found"), { code: "not_found" })
    await this.cleanupAttachmentJobs(id)
    return { ok: true }
  }
  if (this.generating.has(id)) await this.stopTurn(id, STOP_GRACE_MS, "session_removed")
  await this.turnSettled(id)
  this.requireIdle(id)
  this.cancelQueued(id)
  this.writeBatcher.discardSession(id)
  this.publishDomainEvent({ type: "session.deleted", sessionId: id })
  const attachmentRoots = this.attachmentRoots(session)
  const version = this.store.transaction(() => {
    for (const cwd of attachmentRoots) this.store.stageAttachmentCleanup(id, cwd)
    this.store.deleteSession(id)
    return this.store.sessionVersion()
  })
  this.broadcast(eventFrame("session.removed", { id, version }))
  evictSessionRuntimeState(this, id)
  this.handoff?.forget(id)
  this.preview.forgetSession(id)
  this.files.forgetSession(id)
  forgetTurnPreviewCacheForSession(id)
  for (let index = this.rules.length - 1; index >= 0; index -= 1) {
    if (this.rules[index]!.sessionId === id) this.rules.splice(index, 1)
  }
  this.forgetAgentSession(session)
  await Promise.all([
    this.store.purgeMessages(id).catch((error) => console.warn("rudderd: could not purge deleted session messages:", error)),
    this.cleanupAttachmentJobs(id),
    removeSnapshotArchives(this.store.path, id).catch((error) => console.warn("rudderd: could not remove turn archives:", error)),
  ])
  return { ok: true }
}

export async function deleteManySessions(this: SessionServiceHost, ids: string[]) {
  const uniqueIds = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))]
  if (uniqueIds.length === 0) return { ok: true, deleted: [] as string[] }

  // Acquire mutation locks in deterministic order so concurrent batch deletes cannot deadlock or half-lock.
  const lockOrder = [...uniqueIds].sort()
  for (const id of lockOrder) {
    this.requireMutationFree(id)
    if (this.startingQueued.has(id)) throw Object.assign(new Error("session is busy"), { code: "busy" })
  }
  const owner = Symbol()
  for (const id of lockOrder) this.sessionMutations.set(id, owner)

  const deletedSet = new Set<string>()
  try {
    for (const id of uniqueIds) {
      if (this.generating.has(id)) await this.stopTurn(id, STOP_GRACE_MS, "session_removed")
    }
    for (const id of uniqueIds) {
      await this.turnSettled(id)
      this.requireIdle(id)
    }

    type StoredSession = NonNullable<ReturnType<SessionServiceHost["store"]["getSession"]>>
    const existingSessions: StoredSession[] = []
    const alreadyDeletedIds: string[] = []
    const alreadyDeletedSet = new Set<string>()
    for (const id of uniqueIds) {
      const session = this.store.getSession(id)
      if (!session) {
        if (this.store.sessionWasDeleted(id)) {
          alreadyDeletedIds.push(id)
          alreadyDeletedSet.add(id)
          deletedSet.add(id)
        }
        continue
      }
      existingSessions.push(session)
    }

    const removed: Array<{ id: string; version: number; session: StoredSession }> = []
    if (existingSessions.length > 0) {
      this.store.transaction(() => {
        for (const session of existingSessions) {
          for (const cwd of this.attachmentRoots(session)) this.store.stageAttachmentCleanup(session.id, cwd)
          this.store.deleteSession(session.id)
          removed.push({ id: session.id, version: this.store.sessionVersion(), session })
        }
      })
    }

    for (const entry of removed) {
      this.cancelQueued(entry.id)
      this.writeBatcher.discardSession(entry.id)
      deletedSet.add(entry.id)
      this.publishDomainEvent({ type: "session.deleted", sessionId: entry.id })
      this.broadcast(eventFrame("session.removed", { id: entry.id, version: entry.version }))
      evictSessionRuntimeState(this, entry.id)
      this.handoff?.forget(entry.id)
      this.preview.forgetSession(entry.id)
      this.files.forgetSession(entry.id)
      forgetTurnPreviewCacheForSession(entry.id)
      this.forgetAgentSession(entry.session)
    }
    if (removed.length > 0) {
      for (let index = this.rules.length - 1; index >= 0; index -= 1) {
        if (deletedSet.has(this.rules[index]!.sessionId)) this.rules.splice(index, 1)
      }
    }

    const purgeIds = [...alreadyDeletedIds, ...removed.map((entry) => entry.id)]
    if (purgeIds.length > 0) {
      const limit = 4
      let next = 0
      const workers = Array.from({ length: Math.min(limit, purgeIds.length) }, async () => {
        while (next < purgeIds.length) {
          const id = purgeIds[next++]!
          if (alreadyDeletedSet.has(id)) {
            await this.cleanupAttachmentJobs(id)
          } else {
            await Promise.all([
              this.store.purgeMessages(id).catch((error) => console.warn("rudderd: could not purge deleted session messages:", error)),
              this.cleanupAttachmentJobs(id),
              removeSnapshotArchives(this.store.path, id).catch((error) => console.warn("rudderd: could not remove turn archives:", error)),
            ])
          }
        }
      })
      await Promise.all(workers)
    }

    return { ok: true, deleted: uniqueIds.filter((id) => deletedSet.has(id)) }
  } finally {
    for (const id of lockOrder) {
      if (this.sessionMutations.get(id) === owner) this.sessionMutations.delete(id)
      if (!deletedSet.has(id)) this.flushOutbound(id)
    }
  }
}

export async function cleanupAttachmentJobs(this: SessionServiceHost, sessionId?: string) {
  for (const job of this.store.attachmentCleanupJobs(sessionId)) {
    try {
      await removeAttachments(job.cwd, job.sessionId)
      this.store.finishAttachmentCleanup(job.sessionId, job.cwd)
    } catch (error) {
      console.warn(`rudderd: could not remove attachments for ${job.sessionId}; keeping the cleanup job:`, error)
    }
  }
}

export async function clearSession(this: SessionServiceHost, id: string) {
  const session = this.store.getSession(id)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  this.handoff?.gate(id)
  await this.yieldHeldTurn(id)
  this.requireIdle(id)
  await this.turnSettled(id)
  const files = await this.restoreRemovedTurns(session, 1, "clear")
  let clearPurge: { id?: number; afterSeq: number; maxRowid: number } = { afterSeq: 0, maxRowid: 0 }
  this.writeBatcher.discardSession(id)
  this.cancelQueued(id, () => {
    clearPurge = this.store.prepareClearMessages(id)
    this.store.deleteLimitResume(id)
    this.store.deleteSessionTurnChanges(id)
  })
  await this.store.finishPendingPurge(id, clearPurge.afterSeq, clearPurge.maxRowid, { id: clearPurge.id })
  this.cancelLimitResume(id, false)
  evictSessionRuntimeState(this, id)
  this.forgetAgentSession(session)
  await removeSnapshotArchives(this.store.path, id).catch((error) => console.warn("rudderd: could not remove turn archives:", error))
  const generation = this.store.getSession(id)?.generation ?? 0
  this.broadcast(eventFrame("message.invalidate", { sessionId: id, reason: "clear", generation }))
  this.pushTail(id)
  this.notifySession(id)
  return { ok: true, files, generation, eventId: this.hooks.eventCursor?.() }
}

/**
 * r73 A: `{id, cancel: true}` drops the session's waiting limit resume (the error card's 取消); `{id, cancel: false}`
 * arms it again (恢复) while the latest turn is still the one a usage limit stopped and its reset is ahead.
 */
export function patchAutoResume(this: SessionServiceHost, id: string, cancel: unknown, turnId?: unknown) {
  const session = this.store.getSession(id)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  if (typeof cancel !== "boolean") throw Object.assign(new Error("cancel must be true or false"), { code: "invalid" })
  if (turnId !== undefined) {
    const latest = this.latestTurns.get(id)
    const card = latest?.limit_message_id ? this.store.getMessage(latest.limit_message_id) : undefined
    const limit = actionableLimit(latest, card?.payload, session.archived)
    if (!limit || limit.turnId !== turnId) {
      return { ok: true, ...(cancel ? { cancelled: false } : { armed: false }), session: this.publicSession(id) }
    }
    if (!cancel) {
      if (limit.resetsAt !== undefined) this.scheduleLimitResume(id, limit.turnId, limit.resetsAt, true)
      return { ok: true, armed: !!this.store.getLimitResume(id), session: this.publicSession(id) }
    }
  }
  if (cancel === true) {
    const cancelled = this.cancelLimitResume(id)
    return { ok: true, cancelled, session: this.publicSession(id) }
  }
  return { ok: true, armed: this.rearmLimitResume(id), session: this.publicSession(id) }
}

export function rearmLimitResume(this: SessionServiceHost, sessionId: string): boolean {
  if (!this.settingOn("auto_resume_limits")) return false
  const latest = this.latestTurns.get(sessionId)
  if (!latest || latest.limit_superseded || latest.phase !== "failed") return false
  const pending = this.store.getLimitResume(sessionId)
  if (pending?.turn_id === latest.id) {
    if (!this.resumeTimers.has(sessionId)) this.armLimitResume(pending)
    return true
  }
  const resetsAt = this.limitResetAfterLastPrompt(sessionId)
  if (resetsAt === undefined || resetsAt <= Date.now()) return false
  this.scheduleLimitResume(sessionId, latest.id, resetsAt, false, true)
  return this.store.getLimitResume(sessionId) !== null
}

/** The `resetsAt` of a usage-limit error row written after the session's last prompt (`appendError`). */
export function limitResetAfterLastPrompt(this: SessionServiceHost, sessionId: string): number | undefined {
  for (const row of this.store.listMessages(sessionId, { limit: 20 }).reverse()) {
    if (row.role === "user" && row.kind !== "error") return undefined
    if (row.payload && messagePublic(row).agentSwitch) return undefined
    if (row.kind !== "error" || !row.payload) continue
    try {
      const info = (JSON.parse(row.payload) as { error?: { code?: unknown; resetsAt?: unknown } }).error
      if (info?.code === "usage_limit" && typeof info.resetsAt === "number") return info.resetsAt
    } catch {
      // An error row whose payload does not parse names no reset.
    }
    return undefined
  }
  return undefined
}

export function reopenSession(this: SessionServiceHost, id: string) {
  const session = this.store.getSession(id)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const updated = this.store.patchSession(id, { archived: false })
  this.releaseUnarchived(id)
  const pub = this.publicSession(updated?.id ?? id)!
  this.broadcast(eventFrame("session.upsert", pub))
  return { session: pub }
}

// The copy keeps the agent's memory: its first turn forks the source's agent-native session where the
// adapter can (`forks`), else carries the transcript over. `title` is the phone's localized name.
export async function forkSession(
  this: SessionServiceHost,
  id: string,
  title?: string,
  options: {
    parentMessageId?: string
    quote?: string
    quoteAt?: number
    subchat?: boolean
  } = {},
) {
  const isSubchat = options.subchat === true
  if (!isSubchat) {
    // A live turn has open requests and reasoning the copy could never resolve. One that only waits for background tasks
    // has neither, and goes on waiting.
    const tools = [...(this.turnTools.get(id)?.tools.values() ?? [])]
    if (!this.backgroundPaused.has(id) || this.pendingKind(id) || tools.some((tool) => !CLOSED_TOOL.has(tool.status))) this.requireIdle(id)
    // While a terminal writes the source, what the copy would fork is still changing.
    this.handoff?.gate(id)
  }
  const source = this.store.getSession(id)
  if (!source) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const lineage =
    isSubchat || options.parentMessageId || options.quote
      ? {
          parentSessionId: id,
          parentTitle: source.title,
          parentMessageId: options.parentMessageId?.slice(0, 128),
          quote: options.quote?.slice(0, 2000),
          quoteAt: options.quoteAt,
          subchat: isSubchat,
        }
      : undefined
  let stagedId: string | undefined
  const copy = await this.store.forkSession(id, title?.slice(0, 200), {
    lineage,
    prepareAttachments: async (destinationId, ids) => {
      stagedId = destinationId
      await mapConcurrent([...ids], 8, async (id) => {
        const found = await this.savedAttachment(source, id, { withSize: false })
        if (!found) return // Historical images may already have expired from the source.
        const { attachment, cwd } = found
        const data = await readPlainFile(attachment.path, ATTACHMENT_LIMIT_BYTES, undefined, true, attachment.access)
        this.store.stageAttachmentCleanup(destinationId, cwd)
        await saveAttachment(cwd, destinationId, attachment.name, data, undefined, undefined, id)
        this.store.rememberAttachmentRoot(destinationId, cwd)
      })
    },
  }).catch(async (error: unknown) => {
    if (stagedId) await this.cleanupAttachmentJobs(stagedId)
    throw error
  })
  if (!copy) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const pub = this.publicSession(copy.id)!
  this.broadcast(eventFrame("session.upsert", pub))
  return { session: pub }
}

// r72: same session, another agent. Its next turn starts a fresh agent-native session with the transcript carried
// in front (the copy / rewind path); a notice row in the timeline marks where the agent changed.
// `resume` (r72 App): the usage-limit card's 「换成 X 接着做」 in one call. The notice row carries `resume: true` from
// the start, so the phone draws the final continuation line before the continuation message itself arrives.
export async function switchAgent(this: SessionServiceHost, id: string, agentParam: unknown, modelParam: unknown, resume: boolean, owner: symbol, expectedTurnId?: unknown) {
  const session = this.store.getSession(id)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const agent = typeof agentParam === "string" ? agentParam : ""
  const model = typeof modelParam === "string" ? modelParam : ""
  if (expectedTurnId !== undefined && (!resume || typeof expectedTurnId !== "string" || !expectedTurnId)) {
    throw Object.assign(new Error("expectedTurnId requires a turn ID and resume: true"), { code: "invalid" })
  }
  const turnId = typeof expectedTurnId === "string" ? expectedTurnId : undefined
  const identity = turnId ? recoveryIdentity(id, turnId) : undefined
  if (turnId && identity) {
    const receipt = this.store.getSend(identity)
    if (receipt) {
      const recorded = JSON.parse(receipt.result)
      if (recorded.recovery?.agent === agent && recorded.recovery?.model === model && recorded.recovery.handoff) {
        return recorded.recovery.handoff
      }
      const original = this.store.getTurn(turnId)
      const winnerAgent = recorded.recovery?.agent ?? (original?.execution && JSON.parse(original.execution).agentId) ?? session.agent
      throw Object.assign(new Error(`${winnerAgent} already claimed this turn`), { code: "recovery_claimed", winnerAgent })
    }
    this.requireRecoveryTurn(id, turnId)
  }
  const wasArmed = turnId && this.store.getLimitResume(id)?.turn_id === turnId
  if (agent === session.agent) throw Object.assign(new Error(`session already runs ${agent}; change the model with session.patch`), { code: "invalid" })
  const adapter = this.adapters.get(agent)
  if (!adapter) throw Object.assign(new Error(`unknown agent ${agent}`), { code: "invalid" })
  this.handoff?.gate(id)
  if (this.pendingKind(id)) throw Object.assign(new Error("session is waiting for an answer"), { code: "busy" })
  await this.yieldHeldTurn(id)
  this.requireIdle(id)
  await this.settledAgentVersion(adapter)
  const availability = await this.availability(adapter)
  if (!availability.available) {
    throw Object.assign(new Error(`${agent} is not available: ${availability.reason ?? "unknown reason"}`), { code: "unavailable" })
  }
  if (model) {
    const models = await this.agentModels(agent)
    if (models && models.length > 0 && !models.some((entry) => entry.id === model)) {
      throw Object.assign(new Error(`model ${model} is not offered by ${agent}`), { code: "invalid" })
    }
  }
  if (resume) this.requireNotDraining()
  const to = { agent, model }
  const label = model ? `${adapter.spec.label} · ${model}` : adapter.spec.label
  const previous = this.latestTurns.get(id)
  const apply = () => {
    this.handoff?.gate(id)
    this.requireIdle(id)
    if (this.shuttingDown) throw Object.assign(new Error("The computer is shutting down"), { code: "busy" })
    if (turnId) {
      this.requireRecoveryTurn(id, turnId)
      if (wasArmed && this.store.getLimitResume(id)?.turn_id !== turnId) {
        throw Object.assign(new Error("The reservation was cancelled"), { code: "stale_turn" })
      }
    }
    const latestSession = this.store.getSession(id)
    if (!latestSession || latestSession.agent !== session.agent || latestSession.generation !== session.generation) {
      throw Object.assign(new Error("The source session changed during handoff"), { code: "conflict" })
    }
    const switched = this.store.switchSessionAgent(
      id,
      { agent, model, permissionMode: this.choosePermissionMode(agent, latestSession.permission_mode) },
      { id: crypto.randomUUID(), text: `Switched to ${label}`, payload: JSON.stringify({ notice: true, agentSwitch: { from: { agent: latestSession.agent, model: latestSession.model }, to, ...(resume ? { resume: true } : {}) } }) },
    )
    if (!switched) throw Object.assign(new Error("session not found"), { code: "not_found" })
    return switched
  }
  const afterCommit = () => {
    this.pendingSteer.delete(id)
    this.forgetAgentSession(session)
  }
  if (resume) {
    const limit = turnId && this.store.currentTurnLimit(id)
    const original = limit && limit.action === "resend" && previous ? this.store.getMessage(previous.user_message_id) : undefined
    if (limit && limit.action === "resend" && !original) throw new Error("The original message is unavailable")
    const ids = original ? messagePublic(original).attachments?.map(a => a.id) ?? [] : []
    const attachments = ids.length ? await this.loadSendAttachments(id, ids, session.generation ?? 0) : []
    this.sendMessage(id, original?.text ?? RESUME_PROMPT, undefined, attachments, true, identity, undefined, "fallback_resume", owner, false,
      { transfer: { agent, model, apply, afterCommit } })
    return identity ? JSON.parse(this.store.getSend(identity)!.result).recovery.handoff : { session: this.publicSession(id)!, resumed: true }
  }
  const { switched, expired, card } = this.store.transaction(() => {
    const switched = apply()
    const pending = this.store.getLimitResume(id)
    const card = pending && this.store.writeTurnLimit(id, pending.turn_id, { reservation: "cancelled" })
    this.store.deleteLimitResume(id)
    if (previous) this.store.supersedeTurnLimit(previous.id)
    return { switched, expired: previous ? this.store.expireReplyQuestions(previous) : [], card }
  })
  clearTimeout(this.resumeTimers.get(id))
  this.resumeTimers.delete(id)
  if (previous) this.latestTurns.set(id, this.store.getTurn(previous.id)!)
  afterCommit()
  for (const row of expired) this.broadcast(eventFrame("message.append", messagePublic(row)))
  if (card) this.broadcast(eventFrame("message.append", messagePublic(card)))
  const pub = this.publicSession(id)!
  this.broadcast(eventFrame("message.append", messagePublic(switched.notice)))
  this.broadcast(eventFrame("session.upsert", pub))
  return { session: pub }
}

export function requireRecoveryTurn(this: SessionServiceHost, id: string, turnId: string) {
  const latest = this.store.latestVisibleTurn(id)
  const session = this.store.getSession(id)
  const execution = latest?.execution && JSON.parse(latest.execution) as TurnExecutionIdentity
  const card = latest?.limit_message_id && this.store.getMessage(latest.limit_message_id)
  if (!session || latest?.id !== turnId || !card || !actionableLimit(latest, card.payload, session.archived)
    || (execution && !this.ownsLimitExecution(execution))) {
    throw Object.assign(new Error("This turn can no longer be continued"), { code: "stale_turn" })
  }
}

export async function rewindSession(this: SessionServiceHost, id: string, seq: unknown, outline = false, limit?: number) {
  const session = this.store.getSession(id)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  this.handoff?.gate(id)
  await this.yieldHeldTurn(id)
  this.requireIdle(id)
  // Keeps messages up to and including seq; a missing seq must never mean "drop everything".
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) {
    throw Object.assign(new Error("seq must be an integer >= 1"), { code: "invalid" })
  }
  // The kept prompt's own turn is included: its reply is past seq, so its file changes go too.
  await this.turnSettled(id)
  const files = await this.restoreRemovedTurns(session, seq, "rewind")
  const boundary = this.store.rewindBoundary(id, seq)
  const nativeId = session.native_id
  const nativeCut = nativeId && boundary && !boundary.compacted && boundary.kept.session === nativeId
    && boundary.removed.session === nativeId && this.adapters.get(session.agent)?.rewind ? boundary : null
  // Queued messages were written against the turns being removed.
  let rewindPurge: { id?: number; afterSeq: number; maxRowid: number } = { afterSeq: seq, maxRowid: 0 }
  this.writeBatcher.flush(id)
  const updated = this.cancelQueued(id, () => {
    // A crash during the native operation leaves an already committed cut with a safe transcript fallback.
    const res = this.store.prepareRewindSession(id, seq)
    rewindPurge = res.purge
    this.store.deleteLimitResume(id)
    if (nativeId && nativeCut) this.store.dropForksOf(nativeId)
    return res.session
  })
  await this.store.finishPendingPurge(id, rewindPurge.afterSeq, rewindPurge.maxRowid, { id: rewindPurge.id })
  const latest = this.store.latestVisibleTurn(id)
  if (latest) this.latestTurns.set(id, latest)
  else this.latestTurns.delete(id)
  this.cancelLimitResume(id, false)
  this.pendingSteer.delete(id)
  const generation = updated?.generation ?? 0
  try {
    const native = nativeId && nativeCut && await this.rewindNative(session, nativeCut)
    const resumeAt = this.agentFlags(session.agent)?.rewindTracksResumeAt ? nativeCut?.kept.lastMessageId : undefined
    if (!native || !nativeId || !this.store.bindRewoundNative(id, generation, nativeId, resumeAt)) {
      this.forgetAgentSession(session)
    }
  } finally {
    this.broadcast(eventFrame("message.invalidate", { sessionId: id, reason: "rewind", generation }))
    this.pushTail(id)
  }
  const pub = this.publicSession(id)!
  this.broadcast(eventFrame("session.upsert", pub))
  if (outline) {
    const window = this.outlineWindow(id, { maxMessages: limit })
    return { session: pub, messages: window.messages, hasMore: window.hasMore, eventId: this.hooks.eventCursor?.(), files }
  }
  return {
    session: pub,
    messages: this.store.listMessages(id, { limit: HISTORY_PAGE }).map(messagePublic),
    eventId: this.hooks.eventCursor?.(),
    files,
  }
}

/**
 * Asks the agent to cut its own session where the chat is cut (idea from T3 Code), so the next turn keeps the
 * agent's whole context of the kept turns (tool results, files read) instead of a replayed transcript. Only at a
 * turn boundary inside the current native session, and not across a compaction; otherwise false, and the caller
 * drops the native session and carries the transcript over as before.
 */
export async function rewindNative(this: SessionServiceHost, session: SessionRow, boundary: RewindBoundary): Promise<boolean> {
  const adapter = this.adapters.get(session.agent)
  const nativeId = session.native_id
  if (!adapter?.rewind || !nativeId) return false
  try {
    const cut = { nativeId, keepThrough: boundary.kept.lastMessageId, beforeTurnId: boundary.removed.turnId }
    if (!(await adapter.rewind(session.id, cut))) return false
  } catch (error) {
    console.warn(`rudderd: native rewind of ${session.id} failed:`, error instanceof Error ? error.message : error)
    return false
  }
  return true
}

export async function restoreRemovedTurns(this: SessionServiceHost, session: SessionRow, seq: number, operation: "clear" | "rewind"): Promise<"restored" | "kept"> {
  const changes = this.store
    .turnIdsFromSeq(session.id, seq)
    .map((turnId) => this.store.getTurnChanges(turnId))
    .filter((row): row is TurnChanges => row !== null)
  const cwd = session.cwd || WORKSPACE_ROOT
  const existing = this.store.getFileRestore(session.id)
  const target = { operation, generation: session.generation ?? 0, seq, cwd }
  const incomplete = (id: string, cause?: unknown) => Object.assign(
    new Error(`File restoration ${id} is unfinished. The conversation was kept; review the worktree and retry the same operation.`, { cause }),
    { code: "restore_incomplete" },
  )
  if (existing && (existing.operation !== operation || existing.seq !== seq || existing.cwd !== cwd || existing.generation !== target.generation)) {
    throw incomplete(existing.id)
  }
  let progress = existing ?? { id: crypto.randomUUID(), ...target, applied: [], next: null }
  try {
    const outcome = await restoreOwnedPaths(cwd, changes, this.hooks.workspaceRoot ?? WORKSPACE_ROOT, (path, phase) => {
      const updated = phase === "before" ? { ...progress, next: path } : {
        ...progress, next: null, applied: [...new Set([...progress.applied, path])],
      }
      this.store.putFileRestore(session.id, updated)
      progress = updated
    })
    if (outcome === "kept" && existing) throw incomplete(existing.id)
    return outcome
  } catch (error) {
    if (existing || progress.next !== null || progress.applied.length > 0 || (error as { code?: string }).code === "restore_incomplete") {
      throw incomplete(progress.id, error)
    }
    console.warn(`rudderd: file restore for ${session.id} failed:`, error instanceof Error ? error.message : error)
    return "kept"
  }
}

// What the next turn must carry for a copy or a rewound session (v48 B / C). Copies that would fork this
// session's agent-native session stop doing so now: this turn changes it.
/**
 * Starts the agent the next turn of `session` would start, with the same folder, model, effort and launch mode,
 * so the first message after opening a chat does not wait for the CLI (about 3 s for Claude, 1.3 s for a Grok
 * resume). Not while a turn runs, a terminal holds the session, or a copy still has to fork on its first turn.
 */
export function scheduleWarm(this: SessionServiceHost, sessionId: string, phone: string) {
  const pending = this.warmTimers.get(phone)
  if (pending) clearTimeout(pending)
  const timer = setTimeout(() => {
    if (this.warmTimers.get(phone) !== timer) return
    this.warmTimers.delete(phone)
    if (this.shuttingDown) return
    let session: SessionRow | null
    try {
      session = this.store.getSession(sessionId)
    } catch {
      return
    }
    if (session) void this.warm(session)
  }, this.hooks.warmDelayMs ?? WARM_DELAY_MS)
  timer.unref?.()
  this.warmTimers.set(phone, timer)
}

export async function warm(this: SessionServiceHost, session: SessionRow) {
  const adapter = this.adapters.get(session.agent)
  if (!adapter?.warm || this.turns.has(session.id) || this.sessionMutations.has(session.id) || this.handoff?.heldElsewhere(session.id)) return
  if (!session.native_id && (session.carry_seq ?? 0) > 0) return
  let cwd: string
  try {
    cwd = session.cwd ? await resolveSafeAsync(session.cwd, this.hooks.workspaceRoot ?? WORKSPACE_ROOT) : WORKSPACE_ROOT
  } catch {
    return
  }
  // The resolve yielded: a turn may have started, the terminal taken the session, or the daemon begun to stop.
  if (this.shuttingDown || this.turns.has(session.id) || this.sessionMutations.has(session.id) || this.handoff?.heldElsewhere(session.id)) return
  let current: SessionRow | null
  let fallbackModel: string | null
  try {
    current = this.store.getSession(session.id)
    if (!current || current.generation !== session.generation || current.native_id !== session.native_id) return
    fallbackModel = this.agentFlags(session.agent)?.usesLegacyDefaultModel ? this.store.getMeta("default_model") : null
  } catch {
    return
  }
  let model = session.model || fallbackModel || undefined
  let effort = session.effort || undefined
  const knownCatalog = this.modelCatalogs.get(session.agent)?.models ?? this.savedModelCatalog(session.agent)
  if (session.model && adapter.normalizeModelSelection) {
    const normalized = adapter.normalizeModelSelection(session.model, effort, knownCatalog)
    if (normalized?.changed) {
      model = normalized.model
      effort = normalized.effort
    }
  }
  if (model && effort) {
    const entry = knownCatalog.find((item) => item.id === model)
    if (entry && !entry.efforts.includes(effort)) effort = undefined
  }
  try {
    adapter.warm({
      executionIdentity: { sessionId: session.id, turnId: "", generation: session.generation ?? 0, agentId: session.agent,
        ...(session.native_id ? { nativeSessionId: session.native_id } : {}) },
      sessionId: session.id,
      cwd,
      model,
      contextWindow: session.context_window ?? undefined,
      effort: model && this.effortRefused(session.agent).has(model) ? undefined : effort,
      speed: session.speed || undefined,
      permissionMode: this.modeForLaunch(session.agent, session.permission_mode || "ask").mode,
      nativeId: session.native_id ?? undefined,
      nativeResumeAt: session.native_resume_at ?? undefined,
      requireNativeSession: !!session.native_id && (session.origin === "terminal" || this.store.getMeta(`prepared_native:${session.id}`) === session.native_id),
    })
  } catch (error) {
    console.warn(`rudderd: warming ${session.agent} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function carryOver(this: SessionServiceHost, session: SessionRow, forks: boolean, text: string): { text?: string; fork?: { forkFrom: string; carryOver?: string } } {
  if (session.native_id) {
    this.store.dropForksOf(session.native_id)
    return {}
  }
  const upTo = session.carry_seq ?? 0
  if (upTo <= 0) {
    if (!session.parent_session_id) return {}
    const quote = session.parent_quote?.trim()
    const quoteContext = quote
      ? `Assistant (quoted from parent "${session.parent_title || session.parent_session_id}"): ${quote}`
      : undefined
    if (forks && session.fork_native) {
      return { fork: { forkFrom: session.fork_native, ...(quoteContext ? { carryOver: quoteContext } : {}) } }
    }
    return quoteContext && (session.last_seq ?? 0) <= 1 ? { text: withCarryOver(text, quoteContext) } : {}
  }
  // Bounded read: the newest rows up to the cut; carryOverTranscript keeps the newest part of those anyway.
  const transcript = carryOverTranscript(this.store.listMessages(session.id, { beforeSeq: upTo + 1, limit: CARRY_OVER_ROWS }))
  if (forks && session.fork_native) return { fork: { forkFrom: session.fork_native, carryOver: transcript } }
  return transcript ? { text: withCarryOver(text, transcript) } : {}
}

// The stored native id is gone; the adapter drops whatever it keeps for the session (a live child, a thread).
export function forgetAgentSession(this: SessionServiceHost, session: { id: string; agent: string }) {
  this.adapters.get(session.agent)?.forget?.(session.id)
}

/** Markdown of the whole transcript, read in pages; past `EXPORT_LIMIT_BYTES` it stops at a whole message with `truncated`. */
export async function exportSession(this: SessionServiceHost, id: string, budget: ResultBudget) {
  const session = this.store.getSession(id)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const parts = [`# ${session.title}\n\n`]
  const turnEnds: Array<{ promptId: string; turnEnd: NonNullable<ReturnType<typeof turnEndOf>> }> = []
  let bytes = Buffer.byteLength(parts[0]!) + Buffer.byteLength(EXPORT_TRUNCATED_NOTE)
  let encoded = wireBytes(resultFrame(budget.id, { title: session.title, markdown: parts[0]! + EXPORT_TRUNCATED_NOTE, truncated: false, turnEnds: [] }))
  let truncated = false
  for await (const message of this.store.exportRowsInPages(id)) {
    const part = `## ${message.role}\n${message.text}\n\n`
    bytes += Buffer.byteLength(part)
    const end = message.role === "user" ? turnEndOf(message.payload) : undefined
    const entry = end ? { promptId: message.id, turnEnd: end } : undefined
    encoded += wireBytes(part) - 2 + (entry ? wireBytes(entry) + (turnEnds.length ? 1 : 0) : 0)
    if (bytes > EXPORT_LIMIT_BYTES || encoded > budget.bytes) {
      truncated = true
      break
    }
    parts.push(part)
    if (entry) turnEnds.push(entry)
  }
  if (truncated) parts.push(EXPORT_TRUNCATED_NOTE)
  // Same text as before for an untruncated export: blocks joined by one blank line, no trailing newline.
  return { title: session.title, markdown: parts.join("").replace(/\n$/, ""), truncated, turnEnds }
}
