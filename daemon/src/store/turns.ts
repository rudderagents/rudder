import type { TurnLimitRecovery } from "../protocol"
import type { TurnChanges } from "../turn-changes"
import { recordTermination, restartMessageId, type TurnExecutionIdentity, type TurnTermination } from "../turn-termination"
import { decodePayload, isObject, recoveryFromPayload } from "./codec"
import { NOT_PENDING_PURGE, notPendingPurge, type StoreDbContext } from "./db"
import type {
  FileRestoreProgress,
  LimitResumeRow,
  MessageRow,
  RewindBoundary,
  SendIdentity,
  SendRequestRow,
  TurnLimitUpdate,
  TurnNative,
  TurnOutcome,
  TurnPhase,
  TurnRow,
} from "./types"

/** Repository managing turns, queued/deduped message sends, limit resumes, file restore progress, and turn diffs. */
export class TurnRepository {
  constructor(
    private readonly ctx: Pick<StoreDbContext, "db" | "transaction" | "getSession" | "getMessage" | "insertMessage" | "touchSession">,
  ) {}

  getSend(identity: SendIdentity): SendRequestRow | null {
    return this.ctx.db
      .query("SELECT * FROM message_sends WHERE session_id = ? AND device_id = ? AND client_message_id = ?")
      .get(identity.sessionId, identity.deviceId, identity.clientMessageId) as SendRequestRow | null
  }

  deleteUncertainSend(identity: SendIdentity): boolean {
    return (
      this.ctx.db
        .query(
          `DELETE FROM message_sends
           WHERE session_id = ? AND device_id = ? AND client_message_id = ?
             AND request_hash = ?
             AND json_valid(result)
             AND json_extract(result, '$.uncertain') IS 1`,
        )
        .run(identity.sessionId, identity.deviceId, identity.clientMessageId, identity.requestHash).changes > 0
    )
  }

  /** Mark the uncertain delivery boundary before entering the external adapter. */
  beginRecoveryDelivery(sessionId: string, clientMessageId: string, turnId: string): boolean {
    return (
      this.ctx.db
        .query(
          `UPDATE message_sends SET result = json_set(result, '$.recovery.delivery', 'started')
           WHERE session_id = ? AND device_id = 'daemon:limit' AND client_message_id = ?
             AND json_extract(result, '$.turn.id') = ? AND json_extract(result, '$.recovery.delivery') = 'pending'`,
        )
        .run(sessionId, clientMessageId, turnId).changes === 1
    )
  }

  listQueuedSends(): SendRequestRow[] {
    return this.ctx.db
      .query("SELECT * FROM message_sends WHERE queued = 1 ORDER BY session_id, queue_position NULLS FIRST, rowid")
      .all() as SendRequestRow[]
  }

  putQueueOrder(sessionId: string, items: readonly { id: string; clientMessageId?: string; clientDeviceId?: string }[]) {
    const update = this.ctx.db.query(
      `UPDATE message_sends SET queue_position = ?
       WHERE session_id = ? AND device_id = ? AND client_message_id = ? AND queued = 1`,
    )
    for (const [position, item] of items.entries()) {
      if (item.clientMessageId && item.clientDeviceId) {
        update.run(position, sessionId, item.clientDeviceId, item.clientMessageId)
      }
    }
  }

  findSendByQueue(sessionId: string, deviceId: string, queueId: string): SendRequestRow | null {
    return this.ctx.db
      .query(
        "SELECT * FROM message_sends WHERE session_id = ? AND device_id = ? AND json_extract(result, '$.queueId') = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionId, deviceId, queueId) as SendRequestRow | null
  }

  createTurn(sessionId: string, userMessageId: string, clientMessageId?: string, trackGeneration = false): TurnRow {
    const last = this.ctx.db
      .query("SELECT MAX(sequence) AS sequence FROM session_turns WHERE session_id = ?")
      .get(sessionId) as { sequence: number | null }
    const row: TurnRow = {
      id: crypto.randomUUID(),
      session_id: sessionId,
      user_message_id: userMessageId,
      client_message_id: clientMessageId ?? null,
      sequence: (last.sequence ?? 0) + 1,
      revision: 1,
      phase: "preparing",
      updated_at: Date.now(),
      generation_delivery: trackGeneration ? "pending" : null,
    }
    this.ctx.db
      .query(
        "INSERT INTO session_turns(id, session_id, user_message_id, client_message_id, sequence, revision, phase, updated_at, generation_delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.id,
        row.session_id,
        row.user_message_id,
        row.client_message_id,
        row.sequence,
        row.revision,
        row.phase,
        row.updated_at,
        row.generation_delivery ?? null,
      )
    return row
  }

  /**
   * The session's newest turn while it has not ended: the turn an agent row written now belongs to.
   * An older turn left open (a crash) is not walked back to.
   */
  runningTurnId(sessionId: string): string | null {
    const row = this.ctx.db
      .query("SELECT id, phase FROM session_turns WHERE session_id = ? ORDER BY sequence DESC LIMIT 1")
      .get(sessionId) as { id: string; phase: string } | null
    return row && !["done", "failed", "interrupted"].includes(row.phase) ? row.id : null
  }

  reopenUnsubmittedTurnAfterShutdown(turnId: string): TurnRow | null {
    return this.ctx.transaction(() => {
      const changed = this.ctx.db
        .query(
          `UPDATE session_turns SET phase = 'preparing', revision = revision + 1,
             updated_at = ?, outcome = NULL, termination = NULL
           WHERE id = ? AND phase = 'interrupted' AND generation_delivery = 'pending'
             AND json_extract(termination, '$.cause') = 'daemon_shutdown'`,
        )
        .run(Date.now(), turnId).changes
      if (!changed) return null
      const turn = this.getTurn(turnId)!
      const prompt = this.ctx.getMessage(turn.user_message_id)
      if (prompt?.payload) {
        const { turnEnd: _previous, ...payload } = JSON.parse(prompt.payload)
        this.ctx.insertMessage({ ...prompt, payload: JSON.stringify(payload) })
      }
      return turn
    })
  }

  claimGenerationSubmission(turnId: string): boolean {
    return (
      this.ctx.db
        .query(
          `UPDATE session_turns SET generation_delivery = 'submitted'
           WHERE id = ? AND generation_delivery = 'pending' AND phase IN ('preparing', 'running', 'waiting')`,
        )
        .run(turnId).changes === 1
    )
  }

  getTurn(id: string): TurnRow | null {
    return this.ctx.db.query("SELECT * FROM session_turns WHERE id = ?").get(id) as TurnRow | null
  }

  latestVisibleTurn(sessionId: string): TurnRow | null {
    return this.ctx.db
      .query(
        `SELECT t.* FROM session_turns t JOIN messages m ON m.id = t.user_message_id AND m.session_id = t.session_id
         WHERE t.session_id = ? AND ${notPendingPurge("m")} ORDER BY t.sequence DESC LIMIT 1`,
      )
      .get(sessionId) as TurnRow | null
  }

  listLatestTurns(): TurnRow[] {
    return this.ctx.db
      .query(
        `SELECT t.* FROM sessions s JOIN session_turns t ON t.id = (
           SELECT visible.id FROM session_turns visible JOIN messages m ON m.id = visible.user_message_id AND m.session_id = visible.session_id
           WHERE visible.session_id = s.id AND ${notPendingPurge("m")} ORDER BY visible.sequence DESC LIMIT 1
         ) WHERE NOT EXISTS (SELECT 1 FROM session_copy_jobs WHERE destination_id = s.id)`,
      )
      .all() as TurnRow[]
  }

  advanceTurn(id: string, phase: TurnPhase): TurnRow | null {
    const current = this.getTurn(id)
    if (!current || current.phase === phase || ["done", "failed", "interrupted"].includes(current.phase)) return current
    const next = { ...current, phase, revision: current.revision + 1, updated_at: Date.now() }
    this.ctx.db
      .query("UPDATE session_turns SET phase = ?, revision = ?, updated_at = ? WHERE id = ?")
      .run(next.phase, next.revision, next.updated_at, id)
    return next
  }

  setTurnOutcome(id: string, outcome: TurnOutcome): MessageRow | null {
    return this.ctx.transaction(() => {
      const turn = this.getTurn(id)
      if (!turn) return null
      this.ctx.db.query("UPDATE session_turns SET outcome = ? WHERE id = ?").run(JSON.stringify(outcome), id)
      const prompt = this.ctx.getMessage(turn.user_message_id)
      if (!prompt || prompt.session_id !== turn.session_id) return null
      const payload: unknown = prompt.payload ? JSON.parse(prompt.payload) : {}
      if (!isObject(payload)) throw new Error(`Prompt ${prompt.id} has invalid turn payload`)
      const previous = isObject(payload.turnEnd) ? payload.turnEnd : undefined
      if (previous?.id === id && JSON.stringify(previous.outcome) === JSON.stringify(outcome)) return null
      const revision = typeof previous?.revision === "number" ? previous.revision + 1 : 1
      return this.ctx.insertMessage({ ...prompt, payload: JSON.stringify({ ...payload, turnEnd: { id, revision, outcome } }) })
    })
  }

  backfillTurnOutcomes() {
    let cursor = 0
    for (;;) {
      const rows = this.ctx.db
        .query(
          `SELECT t.*, t.rowid AS cursor FROM session_turns t JOIN messages m ON m.id = t.user_message_id
           WHERE t.rowid > ? AND t.phase IN ('done', 'failed', 'interrupted')
             AND ${notPendingPurge("m")}
             AND (m.payload IS NULL OR (json_valid(m.payload) AND json_extract(m.payload, '$.turnEnd') IS NULL))
           ORDER BY t.rowid LIMIT 128`,
        )
        .all(cursor) as Array<TurnRow & { cursor: number }>
      if (!rows.length) return
      for (const row of rows) {
        cursor = row.cursor
        const decoded = decodePayload(row.outcome ?? null)
        const prior = decoded.ok && isObject(decoded.value) ? decoded.value : {}
        const phase = ["done", "failed", "interrupted"].includes(String(prior.phase)) ? prior.phase : row.phase
        const outcome = {
          ...prior,
          phase,
          endedAt: typeof prior.endedAt === "number" ? prior.endedAt : row.updated_at,
          ...(!prior.termination && phase !== "done" ? { termination: { cause: "unknown", requestedAt: row.updated_at } } : {}),
        } as TurnOutcome
        this.setTurnOutcome(row.id, outcome)
      }
    }
  }

  claimRestartResume(turnId: string, generation: number): "new" | "pending" | "accepted" | "obsolete" {
    return this.ctx.transaction(() => {
      const turn = this.getTurn(turnId)
      if (!turn || (this.ctx.getSession(turn.session_id)?.generation ?? -1) !== generation) return "obsolete"
      const accepted = this.ctx.db
        .query("SELECT 1 FROM message_sends WHERE session_id = ? AND device_id = ? AND client_message_id = ?")
        .get(turn.session_id, "daemon:restart", restartMessageId(turnId, generation))
      if (accepted) {
        this.completeRestartResume(turnId, generation)
        return "accepted"
      }
      const row = this.ctx.db
        .query("SELECT status FROM restart_resumes WHERE turn_id = ? AND generation = ?")
        .get(turnId, generation) as { status: "pending" | "accepted" } | null
      if (row) return row.status
      this.ctx.db.query("INSERT INTO restart_resumes(turn_id, generation, status) VALUES (?, ?, 'pending')").run(turnId, generation)
      return "new"
    })
  }

  completeRestartResume(turnId: string, generation: number) {
    this.ctx.db
      .query("INSERT OR REPLACE INTO restart_resumes(turn_id, generation, status) VALUES (?, ?, 'accepted')")
      .run(turnId, generation)
  }

  setTurnExecution(id: string, execution: TurnExecutionIdentity) {
    this.ctx.db.query("UPDATE session_turns SET execution = ? WHERE id = ?").run(JSON.stringify(execution), id)
  }

  setTurnTermination(id: string, incoming: TurnTermination): TurnTermination {
    return this.ctx.transaction(() => {
      const row = this.getTurn(id)
      const current = row?.termination ? (JSON.parse(row.termination) as TurnTermination) : undefined
      const next = recordTermination(current, incoming)
      this.ctx.db.query("UPDATE session_turns SET termination = ? WHERE id = ?").run(JSON.stringify(next), id)
      return next
    })
  }

  setTurnNative(id: string, native: TurnNative) {
    this.ctx.db.query("UPDATE session_turns SET native = ? WHERE id = ?").run(JSON.stringify(native), id)
  }

  /**
   * The native positions around a rewind that keeps messages up to `seq`, when the first removed message is a
   * turn's prompt and both that turn and the last kept one recorded where they sit. Null otherwise: a cut inside
   * a turn, or turns from before native positions were recorded.
   */
  rewindBoundary(sessionId: string, seq: number): RewindBoundary | null {
    const first = this.ctx.db
      .query(`SELECT id FROM messages WHERE session_id = ? AND seq > ? AND ${NOT_PENDING_PURGE} ORDER BY seq ASC LIMIT 1`)
      .get(sessionId, seq) as { id: string } | null
    if (!first) return null
    const removed = this.ctx.db
      .query("SELECT native FROM session_turns WHERE session_id = ? AND user_message_id = ?")
      .get(sessionId, first.id) as { native: string | null } | null
    const kept = this.ctx.db
      .query(
        `SELECT st.native AS native FROM session_turns st
         JOIN messages m ON m.id = st.user_message_id AND m.session_id = st.session_id
         WHERE st.session_id = ? AND m.seq <= ? AND ${notPendingPurge("m")}
         ORDER BY m.seq DESC LIMIT 1`,
      )
      .get(sessionId, seq) as { native: string | null } | null
    if (!removed?.native || !kept?.native) return null
    const compacted =
      this.ctx.db
        .query(`SELECT 1 AS hit FROM messages WHERE session_id = ? AND seq > ? AND kind = 'compaction' AND ${NOT_PENDING_PURGE} LIMIT 1`)
        .get(sessionId, seq) !== null
    return { kept: JSON.parse(kept.native) as TurnNative, removed: JSON.parse(removed.native) as TurnNative, compacted }
  }

  /** Turns whose user message is at or after `seq`, oldest first. The message must still be stored. */
  turnIdsFromSeq(sessionId: string, seq: number): string[] {
    const rows = this.ctx.db
      .query(
        `SELECT st.id AS id FROM session_turns st
         JOIN messages m ON m.id = st.user_message_id AND m.session_id = st.session_id
         WHERE st.session_id = ? AND m.seq >= ? AND ${notPendingPurge("m")}
         ORDER BY m.seq ASC`,
      )
      .all(sessionId, seq) as { id: string }[]
    return rows.map((row) => row.id)
  }

  getFileRestore(sessionId: string): FileRestoreProgress | null {
    const row = this.ctx.db.query("SELECT body FROM file_restore_progress WHERE session_id = ?").get(sessionId) as { body: string } | null
    return row ? (JSON.parse(row.body) as FileRestoreProgress) : null
  }

  putFileRestore(sessionId: string, progress: FileRestoreProgress): void {
    this.ctx.db.query("INSERT OR REPLACE INTO file_restore_progress(session_id, body) VALUES (?, ?)").run(sessionId, JSON.stringify(progress))
  }

  putTurnChanges(changes: TurnChanges) {
    this.ctx.db
      .query("INSERT OR REPLACE INTO turn_changes(turn_id, session_id, body) VALUES (?, ?, ?)")
      .run(changes.turnId, changes.sessionId, JSON.stringify(changes))
  }

  getTurnChanges(turnId: string): TurnChanges | null {
    const row = this.ctx.db.query("SELECT body FROM turn_changes WHERE turn_id = ?").get(turnId) as { body: string } | null
    return row ? (JSON.parse(row.body) as TurnChanges) : null
  }

  deleteSessionTurnChanges(sessionId: string): number {
    return this.ctx.db.query("DELETE FROM turn_changes WHERE session_id = ?").run(sessionId).changes
  }

  putSend(identity: SendIdentity, result: unknown) {
    const item = (result as { queued?: unknown } | null)?.queued
    const queued = typeof item === "object" && item !== null
    this.ctx.db
      .query(
        `INSERT INTO message_sends(session_id, device_id, client_message_id, request_hash, result, queued, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, device_id, client_message_id) DO UPDATE SET
           result = excluded.result, queued = excluded.queued, updated_at = excluded.updated_at
         WHERE message_sends.request_hash = excluded.request_hash`,
      )
      .run(
        identity.sessionId,
        identity.deviceId,
        identity.clientMessageId,
        identity.requestHash,
        JSON.stringify(identity.queueId ? { ...(result as Record<string, unknown>), queueId: identity.queueId } : result),
        queued ? 1 : 0,
        Date.now(),
      )
  }

  /** Keep the historical card while revoking stale observations and actions for its source turn. */
  supersedeTurnLimit(turnId: string) {
    this.ctx.db.query("UPDATE session_turns SET limit_superseded = 1 WHERE id = ?").run(turnId)
  }

  currentTurnLimit(sessionId: string): TurnLimitRecovery | undefined {
    const turn = this.latestVisibleTurn(sessionId)
    const id = !turn?.limit_superseded && turn?.limit_message_id
    return id ? recoveryFromPayload(this.ctx.getMessage(id)?.payload) : undefined
  }

  writeTurnLimit(sessionId: string, turnId: string, update: TurnLimitUpdate = {}): MessageRow | null {
    return this.ctx.transaction(() => {
      const turn = this.latestVisibleTurn(sessionId)
      if (!turn || turn.id !== turnId || turn.limit_superseded) return null
      if (
        !update.terminal &&
        !update.reservation &&
        (turn.phase === "done" || turn.phase === "interrupted" || (turn.phase === "failed" && !turn.limit_message_id))
      ) {
        return null
      }
      const previous = turn.limit_message_id
        ? this.ctx.getMessage(turn.limit_message_id)
        : update.reservation === "armed" && turn.phase === "failed"
          ? this.legacyLimitCard(turn)
          : null
      return this.saveTurnLimit(turn, update, previous)
    })
  }

  legacyLimitCard(turn: TurnRow) {
    return this.ctx.db
      .query<MessageRow, [string, string, string]>(
        `SELECT card.* FROM messages card JOIN messages prompt ON prompt.id = ? AND ${notPendingPurge("prompt")}
         WHERE card.session_id = ? AND card.kind = 'error' AND ${notPendingPurge("card")}
         AND (card.turn_id = ? OR (card.turn_id IS NULL AND card.seq > prompt.seq AND NOT EXISTS
           (SELECT 1 FROM messages newer WHERE newer.session_id = card.session_id AND newer.role = 'user'
            AND newer.seq > prompt.seq AND newer.seq < card.seq AND ${notPendingPurge("newer")})))
         AND CASE WHEN json_valid(card.payload) THEN json_extract(card.payload, '$.error.code') END = 'usage_limit'
         ORDER BY card.seq DESC LIMIT 1`,
      )
      .get(turn.user_message_id, turn.session_id, turn.id)
  }

  saveTurnLimit(turn: TurnRow, update: TurnLimitUpdate, previous: MessageRow | null) {
    const old = recoveryFromPayload(previous?.payload)
    const resetsAt = update.resetsAt ?? old?.resetsAt
    const recovery: TurnLimitRecovery = {
      turnId: turn.id,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      action: update.execution === "executed" ? "continue" : old?.action ?? (update.execution === "rejected_before_send" ? "resend" : "continue"),
      reservation: update.reservation ?? old?.reservation ?? "none",
    }
    const kind = update.terminal ? "error" : previous?.kind ?? "text"
    const text = update.terminal?.text ?? previous?.text ?? "Usage limit reached."
    const payload = JSON.stringify({
      ...(previous?.payload ? JSON.parse(previous.payload) : {}),
      ...(kind === "error" ? { error: { code: "usage_limit", ...(resetsAt !== undefined ? { resetsAt } : {}) } } : { notice: true }),
      ...(update.terminal?.copy ? { copy: update.terminal.copy } : {}),
      limitRecovery: recovery,
    })
    if (previous?.payload === payload && previous.text === text && previous.kind === kind) return null
    const stored = this.ctx.insertMessage({
      id: previous?.id ?? crypto.randomUUID(),
      session_id: turn.session_id,
      turn_id: turn.id,
      role: "assistant",
      kind,
      text,
      payload,
      created_at: Date.now(),
    })
    if (!turn.limit_message_id) this.ctx.db.query("UPDATE session_turns SET limit_message_id = ? WHERE id = ?").run(stored.id, turn.id)
    this.ctx.touchSession(turn.session_id)
    return stored
  }

  setLimitResume(sessionId: string, turnId: string, resetsAt: number, manual = false): LimitResumeRow {
    const row: LimitResumeRow = { manual: Number(manual), session_id: sessionId, turn_id: turnId, resets_at: resetsAt, created_at: Date.now() }
    this.ctx.db
      .query(
        "INSERT INTO limit_resumes(session_id, turn_id, resets_at, created_at, manual) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET manual = excluded.manual, turn_id = excluded.turn_id, resets_at = excluded.resets_at, created_at = excluded.created_at",
      )
      .run(row.session_id, row.turn_id, row.resets_at, row.created_at, row.manual)
    return row
  }

  getLimitResume(sessionId: string): LimitResumeRow | null {
    return (this.ctx.db.query("SELECT * FROM limit_resumes WHERE session_id = ?").get(sessionId) as LimitResumeRow | null) ?? null
  }

  listLimitResumes(): LimitResumeRow[] {
    return this.ctx.db.query("SELECT * FROM limit_resumes").all() as LimitResumeRow[]
  }

  deleteLimitResume(sessionId: string): boolean {
    return this.ctx.db.query("DELETE FROM limit_resumes WHERE session_id = ?").run(sessionId).changes > 0
  }
}
