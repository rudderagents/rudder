import type { ReplyCard } from "../cards/reply-card"
import { decodePayload, isObject, isPreviewRow, messagePublic, previewText } from "./codec"
import {
  AGENT_IMAGE_ID,
  AGENT_IMAGE_ROW,
  COPY_BATCH_MS,
  COPY_BATCH_ROWS,
  NOT_NOTICE_SQL,
  NOT_PENDING_PURGE,
  notPendingPurge,
  PREVIEW_LOOKBACK,
  SEARCHABLE_BODY,
  type StoreDbContext,
  VISIBLE_MESSAGE,
} from "./db"
import type { MessageRow, QuestionPayload, StoredSearchRow, TurnRow } from "./types"

/** Repository managing message persistence, WAL read-lane queries, streaming quiet writes, purges, and outlines. */
export class MessageRepository {
  constructor(
    private readonly ctx: Pick<StoreDbContext, "db" | "readHandle" | "transaction" | "getSession">,
    private readonly runningTurnId: (sessionId: string) => string | null,
  ) {}

  /** The newest row, or null for an empty session. */
  lastMessage(sessionId: string): MessageRow | null {
    return (
      (this.ctx.db
        .query(`SELECT * FROM messages WHERE session_id = ? AND ${NOT_PENDING_PURGE} ORDER BY seq DESC LIMIT 1`)
        .get(sessionId) as MessageRow | null) ?? null
    )
  }

  /** Lowest seq in use, or null for an empty session. */
  firstSeq(sessionId: string): number | null {
    const row = this.ctx.db
      .query(`SELECT MIN(seq) AS seq FROM messages WHERE session_id = ? AND ${NOT_PENDING_PURGE}`)
      .get(sessionId) as { seq: number | null } | null
    return row?.seq ?? null
  }

  async purgeMessages(
    sessionId: string,
    afterSeq = 0,
    options: { yieldControl?: () => Promise<void>; batchRows?: number; maxRowid?: number } = {},
  ): Promise<number> {
    const yieldControl = options.yieldControl ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    let batchRows = Math.max(1, options.batchRows ?? COPY_BATCH_ROWS)
    const maxRowid = options.maxRowid
    let deleted = 0
    for (;;) {
      const started = performance.now()
      const limit = batchRows
      const count = this.ctx.transaction(() => {
        if (maxRowid !== undefined && maxRowid > 0) {
          return this.ctx.db
            .query(
              "DELETE FROM messages WHERE rowid IN (SELECT rowid FROM messages WHERE session_id = ? AND seq > ? AND rowid <= ? ORDER BY seq DESC LIMIT ?)",
            )
            .run(sessionId, afterSeq, maxRowid, limit).changes
        }
        return this.ctx.db
          .query("DELETE FROM messages WHERE rowid IN (SELECT rowid FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?)")
          .run(sessionId, afterSeq, limit).changes
      })
      deleted += count
      const elapsed = performance.now() - started
      if (elapsed > COPY_BATCH_MS) batchRows = Math.max(1, Math.floor((batchRows * COPY_BATCH_MS) / elapsed))
      if (count < limit) return deleted
      await yieldControl()
    }
  }

  // A crash between the session row's deletion (or clear/rewind metadata commit) and the end of its purge leaves messages nobody can reach.
  async purgeOrphanMessages(options: { yieldControl?: () => Promise<void> } = {}): Promise<number> {
    const orphans = this.ctx.db
      .query<{ session_id: string }, []>("SELECT DISTINCT session_id FROM messages WHERE session_id NOT IN (SELECT id FROM sessions)")
      .all()
    let deleted = 0
    for (const { session_id } of orphans) deleted += await this.purgeMessages(session_id, 0, options)
    const pending = this.ctx.db
      .query<{ id: number; session_id: string; after_seq: number; max_rowid: number }, []>(
        "SELECT id, session_id, after_seq, max_rowid FROM pending_session_purges ORDER BY id ASC",
      )
      .all()
    for (const row of pending) {
      deleted += await this.finishPendingPurge(row.session_id, row.after_seq, row.max_rowid, { ...options, id: row.id })
    }
    return deleted
  }

  stageSessionPurge(sessionId: string, afterSeq: number): { id?: number; afterSeq: number; maxRowid: number } {
    const maxRowid = (
      this.ctx.db
        .query(`SELECT COALESCE(MAX(rowid), 0) AS r FROM messages WHERE session_id = ? AND seq > ? AND ${NOT_PENDING_PURGE}`)
        .get(sessionId, afterSeq) as { r: number }
    ).r
    if (maxRowid > 0) {
      const info = this.ctx.db
        .query("INSERT INTO pending_session_purges(session_id, after_seq, max_rowid, created_at) VALUES (?, ?, ?, ?)")
        .run(sessionId, afterSeq, maxRowid, Date.now())
      this.ctx.db
        .query("DELETE FROM stream_quiet WHERE id IN (SELECT id FROM messages WHERE session_id = ? AND seq > ? AND rowid <= ?)")
        .run(sessionId, afterSeq, maxRowid)
      return { id: Number(info.lastInsertRowid), afterSeq, maxRowid }
    }
    return { afterSeq, maxRowid }
  }

  async finishPendingPurge(
    sessionId: string,
    afterSeq: number,
    maxRowid: number,
    options: { yieldControl?: () => Promise<void>; batchRows?: number; id?: number } = {},
  ): Promise<number> {
    if (maxRowid <= 0) return 0
    const deleted = await this.purgeMessages(sessionId, afterSeq, { ...options, maxRowid })
    if (options.id !== undefined) {
      this.ctx.db.query("DELETE FROM pending_session_purges WHERE id = ?").run(options.id)
    } else {
      this.ctx.db
        .query("DELETE FROM pending_session_purges WHERE session_id = ? AND after_seq = ? AND max_rowid = ?")
        .run(sessionId, afterSeq, maxRowid)
    }
    return deleted
  }

  listMessages(sessionId: string, options: { beforeSeq?: number; limit?: number } = {}): MessageRow[] {
    const db = this.ctx.readHandle()
    if (db.query("SELECT 1 FROM session_copy_jobs WHERE destination_id = ?").get(sessionId)) return []
    if (options.beforeSeq !== undefined) {
      const limit = options.limit ?? 40
      const rows = db
        .query(`SELECT * FROM messages WHERE session_id = ? AND seq < ? AND ${NOT_PENDING_PURGE} ORDER BY seq DESC LIMIT ?`)
        .all(sessionId, options.beforeSeq, limit) as MessageRow[]
      return rows.reverse()
    }
    if (options.limit !== undefined) {
      const rows = db
        .query(`SELECT * FROM messages WHERE session_id = ? AND ${NOT_PENDING_PURGE} ORDER BY seq DESC LIMIT ?`)
        .all(sessionId, options.limit) as MessageRow[]
      return rows.reverse()
    }
    return db.query(`SELECT * FROM messages WHERE session_id = ? AND ${NOT_PENDING_PURGE} ORDER BY seq ASC`).all(sessionId) as MessageRow[]
  }

  hasMessageBefore(sessionId: string, beforeSeq: number): boolean {
    const db = this.ctx.readHandle()
    return (
      db
        .query(
          `SELECT 1 FROM messages WHERE session_id = ? AND seq < ?
           AND ${VISIBLE_MESSAGE} LIMIT 1`,
        )
        .get(sessionId, beforeSeq) !== null
    )
  }

  /** Every message of a session oldest first, read `page` rows at a time so a long session is never in memory whole. */
  *messagesInPages(sessionId: string, page = 500): Generator<MessageRow> {
    const db = this.ctx.readHandle()
    if (db.query("SELECT 1 FROM session_copy_jobs WHERE destination_id = ?").get(sessionId)) return
    let after = 0
    for (;;) {
      const rows = db
        .query(`SELECT * FROM messages WHERE session_id = ? AND seq > ? AND ${NOT_PENDING_PURGE} ORDER BY seq ASC LIMIT ?`)
        .all(sessionId, after, page) as MessageRow[]
      yield* rows
      if (rows.length < page) return
      after = rows.at(-1)!.seq
    }
  }

  /**
   * `messagesInPages` for the export: only the columns it writes, and a user row's payload (for `turnEnd`) alone.
   * Yields to the event loop between pages so a long export never holds the loop for its whole read.
   */
  async *exportRowsInPages(
    sessionId: string,
    page = 500,
    yieldControl = () => Bun.sleep(0),
  ): AsyncGenerator<Pick<MessageRow, "id" | "role" | "text" | "payload">> {
    const snapshot = this.ctx.getSession(sessionId)
    if (!snapshot) return
    const validate = () => {
      const current = this.ctx.getSession(sessionId)
      if (!current || current.generation !== snapshot.generation) {
        throw Object.assign(new Error("Session history changed during export; retry the export"), { code: "conflict" })
      }
    }
    let after = 0
    try {
      while (after < snapshot.last_seq) {
        validate()
        const db = this.ctx.readHandle()
        const rows = db
          .query(
            `SELECT id, seq, role, text, CASE WHEN role = 'user' THEN payload END AS payload FROM messages WHERE session_id = ? AND seq > ? AND seq <= ? AND ${NOT_PENDING_PURGE} ORDER BY seq ASC LIMIT ?`,
          )
          .all(sessionId, after, snapshot.last_seq, page) as Array<
          Pick<MessageRow, "id" | "role" | "text" | "payload"> & { seq: number }
        >
        yield* rows
        if (rows.length < page) return
        after = rows.at(-1)!.seq
        if (after < snapshot.last_seq) await yieldControl()
      }
    } finally {
      validate()
    }
  }

  /**
   * One page of what `message.search` reads, oldest first, strictly between `afterSeq` and `beforeSeq`: user and
   * assistant bodies (never Rudder's notices) and tool cards. Only what is searched leaves SQLite: a tool row's
   * payload comes back as its id, tool, title and the first line of its detail.
   */
  searchPage(sessionId: string, afterSeq: number, beforeSeq: number, limit: number): StoredSearchRow[] {
    type Meta = Omit<StoredSearchRow, "readSlice"> & { rev: number | null; body: Uint8Array | null }
    const db = this.ctx.readHandle()
    const rows = db
      .query<Meta, [string, number, number, number]>(
        `SELECT id, seq, kind, role, rev,
                length(CAST((${SEARCHABLE_BODY}) AS BLOB)) AS bodyBytes,
                CASE WHEN length(CAST((${SEARCHABLE_BODY}) AS BLOB)) <= 65536 THEN CAST((${SEARCHABLE_BODY}) AS BLOB) END AS body
         FROM messages
         WHERE session_id = ? AND seq > ? AND seq < ?
           AND ${VISIBLE_MESSAGE}
           AND (kind = 'tool' OR (kind = 'text' AND role IN ('user', 'assistant') AND ${NOT_NOTICE_SQL}))
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(sessionId, afterSeq, beforeSeq, limit)
    return rows.map(({ rev, body, ...row }) => ({
      ...row,
      ...(body !== null ? { body } : {}),
      readSlice: (offset, length) => this.readSearchSlice(sessionId, row.id, rev, offset, length, row.kind === "tool"),
    }))
  }

  private readSearchSlice(sessionId: string, id: string, rev: number | null, offset: number, length: number, tool: boolean): Uint8Array {
    const body = tool ? SEARCHABLE_BODY : "text"
    const slice = this.ctx
      .readHandle()
      .query<{ body: Uint8Array }, [number, number, string, string, number | null]>(
        `SELECT substr(CAST((${body}) AS BLOB), ?, ?) AS body FROM messages WHERE session_id = ? AND id = ? AND rev IS ?`,
      )
      .get(offset + 1, length, sessionId, id, rev)
    if (!slice) throw Object.assign(new Error("A message changed while searching. Retry the search."), { code: "search_changed" })
    return slice.body
  }

  nextSeq(sessionId: string): number {
    const row = this.ctx.db
      .query(`SELECT MAX(seq) AS seq FROM messages WHERE session_id = ? AND ${NOT_PENDING_PURGE}`)
      .get(sessionId) as { seq: number | null }
    return (row.seq ?? 0) + 1
  }

  listAgentImageScopes(): { sessionId: string; cwd: string }[] {
    return this.ctx.db
      .query(
        `SELECT s.id AS sessionId, s.cwd AS cwd FROM sessions s
         WHERE EXISTS (SELECT 1 FROM messages WHERE session_id = s.id AND ${AGENT_IMAGE_ROW} AND ${NOT_PENDING_PURGE})
           AND NOT EXISTS (SELECT 1 FROM session_copy_jobs WHERE destination_id = s.id)`,
      )
      .all() as { sessionId: string; cwd: string }[]
  }

  stageAgentImage(attachmentId: string, sessionId: string, eventId: string, cwd: string): void {
    this.ctx.db
      .query("INSERT INTO pending_agent_images (attachment_id, session_id, event_id, cwd) VALUES (?, ?, ?, ?)")
      .run(attachmentId, sessionId, eventId, cwd)
  }

  pendingAgentImages(after = 0): Array<{ cursor: number; attachmentId: string; sessionId: string; eventId: string; cwd: string }> {
    return this.ctx.db
      .query<{ cursor: number; attachmentId: string; sessionId: string; eventId: string; cwd: string }, [number]>(
        "SELECT rowid AS cursor, attachment_id AS attachmentId, session_id AS sessionId, event_id AS eventId, cwd FROM pending_agent_images WHERE rowid > ? ORDER BY rowid LIMIT 128",
      )
      .all(after)
  }

  finishAgentImage(attachmentId: string): void {
    this.ctx.db.query("DELETE FROM pending_agent_images WHERE attachment_id = ?").run(attachmentId)
  }

  findAgentImageCreatedAt(sessionId: string, attachmentId: string): number | null {
    const row = this.ctx.db
      .query(
        `SELECT created_at AS createdAt FROM messages
         WHERE session_id = ? AND ${AGENT_IMAGE_ROW} AND (${AGENT_IMAGE_ID}) = ?
           AND ${VISIBLE_MESSAGE}
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(sessionId, attachmentId) as { createdAt: number } | null
    return row?.createdAt ?? null
  }

  /** The newest assistant prose (as `assistantTexts` picks it) with the pictures of that same turn, oldest first. */
  latestReplyWithImages(sessionId: string, imageLimit: number): { text: string; images: string[] } | undefined {
    const reply = this.ctx.db
      .query(
        `SELECT text, turn_id FROM messages
         WHERE session_id = ? AND kind = 'text' AND role = 'assistant' AND ${NOT_NOTICE_SQL} AND ${VISIBLE_MESSAGE}
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId) as { text: string; turn_id: string | null } | null
    if (!reply) return undefined
    if (!reply.turn_id) return { text: reply.text, images: [] }
    const rows = this.ctx.db
      .query(
        `SELECT payload FROM messages
         WHERE session_id = ? AND turn_id = ? AND ${AGENT_IMAGE_ROW} AND ${VISIBLE_MESSAGE}
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(sessionId, reply.turn_id, imageLimit) as { payload: string | null }[]
    return { text: reply.text, images: rows.flatMap((row) => (row.payload ? [row.payload] : [])) }
  }

  getMessage(id: string): MessageRow | null {
    return (this.ctx.db.query(`SELECT * FROM messages WHERE id = ? AND ${VISIBLE_MESSAGE}`).get(id) as MessageRow | null) ?? null
  }

  /** Absolute paths the turn's read and edit steps touched up to `seq`, in step order (`touchedPicturePlaces`). */
  turnTouchedPaths(sessionId: string, turnId: string, seq: number): string[] {
    const rows = this.ctx.db
      .query(`
      SELECT payload FROM messages WHERE session_id = ? AND turn_id = ? AND seq < ?
        -- From the turn's own prompt on: the (session_id, seq) index reads only this turn's rows.
        AND seq > COALESCE((SELECT m.seq FROM session_turns t JOIN messages m ON m.id = t.user_message_id WHERE t.id = ?), -1)
        AND kind = 'tool' AND ${VISIBLE_MESSAGE} AND json_valid(payload) AND json_extract(payload, '$.kind') IN ('read', 'edit')
      ORDER BY seq`)
      .all(sessionId, turnId, seq, turnId) as { payload: string }[]
    const out: string[] = []
    for (const { payload } of rows) {
      const step = JSON.parse(payload) as { detail?: unknown; diffs?: { path?: unknown }[] }
      if (typeof step.detail === "string") out.push(step.detail)
      for (const diff of step.diffs ?? []) if (typeof diff?.path === "string") out.push(diff.path)
    }
    return out
  }

  pendingReplyQuestions(turn: TurnRow): Array<{ row: MessageRow; question: QuestionPayload }> {
    const rows = this.ctx.db
      .query(`
      SELECT * FROM messages WHERE session_id = ? AND seq > (SELECT seq FROM messages WHERE id = ?)
        AND turn_id = ? AND kind = 'text' AND role = 'assistant' AND ${VISIBLE_MESSAGE}
        AND json_valid(payload) AND json_extract(payload, '$.replyQuestion.status') = 'pending'
        AND json_extract(payload, '$.replyQuestion.deliveryPending') IS NULL
    `)
      .all(turn.session_id, turn.user_message_id, turn.id) as MessageRow[]
    return rows.flatMap((row) => {
      const question = messagePublic(row).replyQuestion
      return question ? [{ row, question }] : []
    })
  }

  pendingReplyCards(turn: TurnRow): Array<{ row: MessageRow; card: ReplyCard }> {
    const rows = this.ctx.db
      .query(`
      SELECT * FROM messages WHERE session_id = ? AND seq > (SELECT seq FROM messages WHERE id = ?)
        AND turn_id = ? AND kind = 'text' AND role = 'assistant' AND ${VISIBLE_MESSAGE}
        AND json_valid(payload) AND json_extract(payload, '$.replyCard.status') = 'pending'
        AND json_extract(payload, '$.replyCard.deliveryPending') IS NULL
    `)
      .all(turn.session_id, turn.user_message_id, turn.id) as MessageRow[]
    return rows.flatMap((row) => {
      const card = messagePublic(row).replyCard
      return card ? [{ row, card }] : []
    })
  }

  latestPendingReplyCard(turn: TurnRow, origin?: ReplyCard["origin"]): { row: MessageRow; card: ReplyCard } | undefined {
    const originClause = origin ? "AND json_extract(payload, '$.replyCard.origin') = ?" : ""
    const args = origin ? [turn.session_id, turn.user_message_id, turn.id, origin] : [turn.session_id, turn.user_message_id, turn.id]
    const row = this.ctx.db
      .query(`
      SELECT * FROM messages WHERE session_id = ? AND seq > (SELECT seq FROM messages WHERE id = ?)
        AND turn_id = ? AND kind = 'text' AND role = 'assistant' AND ${VISIBLE_MESSAGE}
        AND json_valid(payload) AND json_extract(payload, '$.replyCard.status') = 'pending'
        AND json_extract(payload, '$.replyCard.deliveryPending') IS NULL
        ${originClause}
      ORDER BY seq DESC LIMIT 1
    `)
      .get(...args) as MessageRow | null
    if (!row) return undefined
    const card = messagePublic(row).replyCard
    return card ? { row, card } : undefined
  }

  /** Summarizes active-turn pending `replyCard` flags per session in a single query. */
  pendingReplyCardFlags(): Map<string, { protocolQuestion: boolean; inferredChoices: boolean }> {
    const rows = this.ctx.db
      .query(`
      SELECT messages.session_id AS session_id,
        MAX(CASE WHEN json_extract(messages.payload, '$.replyCard.origin') = 'protocol' AND json_extract(messages.payload, '$.replyCard.kind') = 'question' THEN 1 ELSE 0 END) AS protocol_question,
        MAX(CASE WHEN json_extract(messages.payload, '$.replyCard.origin') = 'inferred' THEN 1 ELSE 0 END) AS inferred_choices
      FROM messages INDEXED BY messages_pending_reply_card
      CROSS JOIN sessions s ON s.id = messages.session_id AND s.archived = 0
      JOIN session_turns t ON t.id = messages.turn_id AND t.id = (
        SELECT visible.id FROM session_turns visible
        JOIN messages u ON u.id = visible.user_message_id AND u.session_id = visible.session_id
        WHERE visible.session_id = s.id AND ${notPendingPurge("u")} ORDER BY visible.sequence DESC LIMIT 1
      )
      JOIN messages u ON u.id = t.user_message_id AND u.session_id = t.session_id
      WHERE messages.seq > u.seq AND messages.session_id = t.session_id
        AND NOT EXISTS (SELECT 1 FROM session_copy_jobs WHERE destination_id = s.id)
        AND ${NOT_PENDING_PURGE}
        AND messages.kind = 'text' AND messages.role = 'assistant'
        AND json_valid(messages.payload)
        AND json_extract(messages.payload, '$.replyCard.status') = 'pending'
        AND json_extract(messages.payload, '$.replyCard.deliveryPending') IS NULL
      GROUP BY messages.session_id
    `)
      .all() as Array<{ session_id: string; protocol_question: number; inferred_choices: number }>
    const map = new Map<string, { protocolQuestion: boolean; inferredChoices: boolean }>()
    for (const row of rows) {
      map.set(row.session_id, {
        protocolQuestion: row.protocol_question === 1,
        inferredChoices: row.inferred_choices === 1,
      })
    }
    return map
  }

  /** Finds the turn's final assistant prose row eligible for AST `replyCard` extraction. */
  turnTailTextForReplyCard(turn: TurnRow): MessageRow | undefined {
    const row = this.ctx.db
      .query(`
      SELECT * FROM messages
      WHERE session_id = ? AND seq > (SELECT seq FROM messages WHERE id = ?)
        AND turn_id = ? AND kind = 'text' AND role = 'assistant'
        AND ${VISIBLE_MESSAGE} AND ${NOT_NOTICE_SQL}
      ORDER BY seq DESC LIMIT 1
    `)
      .get(turn.session_id, turn.user_message_id, turn.id) as MessageRow | null
    if (!row?.text.trim()) return undefined
    const payload = decodePayload(row.payload)
    if (row.payload && !payload.ok) return undefined
    const fields = payload.ok && isObject(payload.value) ? payload.value : undefined
    if (fields?.trimmed === true || fields?.imported === true) return undefined
    if (fields?.replyCard !== undefined || fields?.replyQuestion !== undefined) return undefined
    if (Array.isArray(fields?.replyChoices) && fields.replyChoices.length > 0) return undefined
    const blocker = this.ctx.db
      .query(`
      SELECT 1 FROM messages
      WHERE session_id = ? AND turn_id = ? AND seq > ? AND ${VISIBLE_MESSAGE}
        AND kind IN ('question', 'permission', 'tool', 'error')
      LIMIT 1
    `)
      .get(turn.session_id, turn.id, row.seq)
    if (blocker) return undefined
    return row
  }

  expireReplyCards(turn: TurnRow, excludeMessageId?: string): MessageRow[] {
    const rows = this.ctx.db
      .query(`
      SELECT * FROM messages WHERE session_id = ? AND seq > (SELECT seq FROM messages WHERE id = ?)
        AND turn_id = ? AND kind = 'text' AND role = 'assistant' AND ${VISIBLE_MESSAGE}
        AND json_valid(payload) AND (
          (json_extract(payload, '$.replyQuestion.status') = 'pending' AND json_extract(payload, '$.replyQuestion.deliveryPending') IS NULL)
          OR (json_extract(payload, '$.replyCard.status') = 'pending' AND json_extract(payload, '$.replyCard.deliveryPending') IS NULL)
        )
    `)
      .all(turn.session_id, turn.user_message_id, turn.id) as MessageRow[]
    const updated: MessageRow[] = []
    for (const row of rows) {
      if (excludeMessageId && row.id === excludeMessageId) continue
      const payload = JSON.parse(row.payload!) as Record<string, unknown>
      const pub = messagePublic(row)
      const nextPayload: Record<string, unknown> = { ...payload }
      if (pub.replyQuestion?.status === "pending" && !pub.replyQuestion.deliveryPending) {
        nextPayload.replyQuestion = { ...pub.replyQuestion, status: "expired" }
      }
      if (pub.replyCard?.status === "pending" && !pub.replyCard.deliveryPending) {
        nextPayload.replyCard = { ...pub.replyCard, status: "expired" }
      }
      updated.push(this.insertMessage({ ...row, payload: JSON.stringify(nextPayload) }))
    }
    return updated
  }

  expireReplyQuestions(turn: TurnRow): MessageRow[] {
    return this.expireReplyCards(turn)
  }

  /** Latest user prompt. Messages after it are the live turn and stay full when outlined. */
  lastPromptSeq(sessionId: string): number | null {
    const row = this.ctx.db
      .query(`SELECT MAX(seq) AS seq FROM messages WHERE session_id = ? AND role = 'user' AND kind != 'error' AND ${VISIBLE_MESSAGE}`)
      .get(sessionId) as { seq: number | null }
    return row.seq
  }

  /** Seq of the newest visible message, or null for an empty session. */
  newestMessageSeq(sessionId: string): number | null {
    const row = this.ctx.db.query(`SELECT MAX(seq) AS seq FROM messages WHERE session_id = ? AND ${VISIBLE_MESSAGE}`).get(sessionId) as {
      seq: number | null
    }
    return row.seq
  }

  /** Seq of the newest visible tool message (optionally after `afterSeq`), or null when none exists. */
  newestToolSeq(sessionId: string, afterSeq: number | null): number | null {
    const row = (
      afterSeq !== null
        ? this.ctx.db
            .query(`SELECT seq FROM messages WHERE session_id = ? AND seq > ? AND kind = 'tool' AND ${VISIBLE_MESSAGE} ORDER BY seq DESC LIMIT 1`)
            .get(sessionId, afterSeq)
        : this.ctx.db
            .query(`SELECT seq FROM messages WHERE session_id = ? AND kind = 'tool' AND ${VISIBLE_MESSAGE} ORDER BY seq DESC LIMIT 1`)
            .get(sessionId)
    ) as { seq: number } | null
    return row?.seq ?? null
  }

  /** Newest user row still waiting to be marked read. One indexed row, not the transcript. */
  latestSentSteer(sessionId: string): string | null {
    const row = this.ctx.db
      .query(
        `SELECT id FROM messages
         WHERE session_id = ? AND role = 'user' AND json_extract(payload, '$.steer') = 'sent'
           AND ${NOT_PENDING_PURGE}
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId) as { id: string } | null
    return row?.id ?? null
  }

  /** Newest assistant prose, excluding Rudder's own notice rows. `beforeSeq` walks older batches. */
  assistantTexts(sessionId: string, beforeSeq: number | undefined, limit: number): { seq: number; text: string }[] {
    if (beforeSeq !== undefined) {
      return this.ctx.db
        .query(
          `SELECT seq, text FROM messages
           WHERE session_id = ? AND seq < ? AND kind = 'text' AND role = 'assistant'
             AND ${NOT_NOTICE_SQL} AND ${NOT_PENDING_PURGE}
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(sessionId, beforeSeq, limit) as { seq: number; text: string }[]
    }
    return this.ctx.db
      .query(
        `SELECT seq, text FROM messages
         WHERE session_id = ? AND kind = 'text' AND role = 'assistant'
           AND ${NOT_NOTICE_SQL} AND ${NOT_PENDING_PURGE}
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(sessionId, limit) as { seq: number; text: string }[]
  }

  // Upsert by id. An existing row keeps its session, seq and first created_at; only a new row
  // touches the session's last_seq / updated_at. `quiet` is a streaming block's in-flight write: the row keeps its rev
  // and the session row its version until the next plain write of the same id (or `settleMessage`) takes one rev for
  // everything written meanwhile. A daemon that dies in between settles at the next start.
  insertMessage(
    row: Omit<MessageRow, "seq" | "payload"> & { seq?: number; payload?: string | null },
    options: { quiet?: boolean; preview?: string } = {},
  ): MessageRow {
    return this.ctx.transaction(() => {
      let existing = this.ctx.db
        .query(
          `SELECT session_id, seq, created_at, rev, turn_id, NOT (${NOT_PENDING_PURGE}) AS pending_purge
           FROM messages WHERE id = ?`,
        )
        .get(row.id) as {
        session_id: string
        seq: number
        created_at: number
        rev: number
        turn_id: string | null
        pending_purge: number
      } | null
      if (existing?.pending_purge) {
        this.ctx.db.query("DELETE FROM messages WHERE id = ?").run(row.id)
        this.ctx.db.query("DELETE FROM stream_quiet WHERE id = ?").run(row.id)
        existing = null
      }
      if (existing && existing.session_id !== row.session_id) {
        throw Object.assign(new Error(`message ${row.id} belongs to another session`), { code: "conflict" })
      }
      let settling = false
      if (options.quiet) this.ctx.db.query("INSERT OR IGNORE INTO stream_quiet(id) VALUES (?)").run(row.id)
      else settling = this.ctx.db.query("DELETE FROM stream_quiet WHERE id = ?").run(row.id).changes > 0
      const seq = existing?.seq ?? row.seq ?? this.nextSeq(row.session_id)
      // An agent row belongs to the turn running when it is first written; a later write keeps that turn.
      const turnId = existing
        ? existing.turn_id
        : row.turn_id !== undefined
          ? row.turn_id
          : row.role === "user"
            ? null
            : this.runningTurnId(row.session_id)
      const full: MessageRow = {
        ...row,
        seq,
        payload: row.payload ?? null,
        created_at: existing?.created_at ?? row.created_at,
        turn_id: turnId,
      }
      const preview = isPreviewRow(full) ? (options.preview ?? previewText(full.text)) : ""
      if (!existing) {
        const ceiling =
          (this.ctx.db
            .query("SELECT MAX(max_rowid) AS m FROM pending_session_purges WHERE session_id = ?")
            .get(row.session_id) as { m: number | null } | null)?.m ?? 0
        if (ceiling > 0) {
          const maxRowid = (this.ctx.db.query("SELECT COALESCE(MAX(rowid), 0) AS m FROM messages").get() as { m: number }).m
          const nextRowid = Math.max(maxRowid, ceiling) + 1
          this.ctx.db
            .query(
              `INSERT INTO messages(rowid, id, session_id, seq, kind, role, text, payload, created_at, turn_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(nextRowid, full.id, full.session_id, full.seq, full.kind, full.role, full.text, full.payload, full.created_at, full.turn_id ?? null)
        } else {
          this.ctx.db
            .query(
              `INSERT INTO messages(id, session_id, seq, kind, role, text, payload, created_at, turn_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(full.id, full.session_id, full.seq, full.kind, full.role, full.text, full.payload, full.created_at, full.turn_id ?? null)
        }
        if (preview) {
          this.ctx.db
            .query(
              `UPDATE sessions
               SET updated_at = ?1,
                   last_seq = CASE WHEN last_seq > ?2 THEN last_seq ELSE ?2 END,
                   preview_role = CASE WHEN preview_seq <= ?2 AND NOT (preview_seq = ?2 AND preview_text IS ?4 AND preview_role IS ?3) THEN ?3 ELSE preview_role END,
                   preview_text = CASE WHEN preview_seq <= ?2 AND NOT (preview_seq = ?2 AND preview_text IS ?4 AND preview_role IS ?3) THEN ?4 ELSE preview_text END,
                   preview_at = CASE WHEN preview_seq <= ?2 AND NOT (preview_seq = ?2 AND preview_text IS ?4 AND preview_role IS ?3) THEN ?1 ELSE preview_at END,
                   preview_seq = CASE WHEN preview_seq <= ?2 AND NOT (preview_seq = ?2 AND preview_text IS ?4 AND preview_role IS ?3) THEN ?2 ELSE preview_seq END
               WHERE id = ?5`,
            )
            .run(full.created_at, full.seq, full.role, preview, full.session_id)
        } else {
          this.ctx.db
            .query("UPDATE sessions SET updated_at = ?, last_seq = CASE WHEN last_seq > ? THEN last_seq ELSE ? END WHERE id = ?")
            .run(full.created_at, full.seq, full.seq, full.session_id)
        }
      } else {
        this.ctx.db
          .query(
            `UPDATE messages SET text = ?, kind = ?, payload = ?
             WHERE id = ? AND session_id = ?`,
          )
          .run(full.text, full.kind, full.payload, full.id, full.session_id)
        if (preview) this.movePreview(full, preview)
      }
      let stored = this.ctx.db.query("SELECT rev FROM messages WHERE id = ?").get(full.id) as { rev: number } | null
      // The text matched the last quiet write, so the trigger saw no change; the block still owes its rev.
      if (settling && existing && stored?.rev === existing.rev) stored = { rev: this.takeRev(full.session_id, full.id) }
      return { ...full, rev: stored?.rev ?? 0 }
    })
  }

  /** Ends a streamed block's quiet writes without rewriting its text: one new rev when it had any, else null. */
  settleMessage(id: string): number | null {
    return this.ctx.transaction(() => {
      if (this.ctx.db.query("DELETE FROM stream_quiet WHERE id = ?").run(id).changes === 0) return null
      const row = this.ctx.db.query("SELECT session_id FROM messages WHERE id = ?").get(id) as { session_id: string } | null
      return row ? this.takeRev(row.session_id, id) : null
    })
  }

  // What the sync_message_update trigger does, for a row whose columns did not change.
  private takeRev(sessionId: string, id: string): number {
    this.ctx.db.query("UPDATE sessions SET rev_counter = rev_counter + 1 WHERE id = ?").run(sessionId)
    this.ctx.db
      .query("UPDATE messages SET rev = COALESCE((SELECT rev_counter FROM sessions WHERE id = ?), 0) WHERE id = ?")
      .run(sessionId, id)
    return (this.ctx.db.query("SELECT rev FROM messages WHERE id = ?").get(id) as { rev: number }).rev
  }

  /** `message.changes`: rows of this session changed after `sinceRev`, rev ascending; one extra row tells hasMore. */
  messageChanges(sessionId: string, sinceRev: number, limit: number): { rows: MessageRow[]; hasMore: boolean } {
    const rows = this.ctx.db
      .query(`SELECT * FROM messages WHERE session_id = ? AND rev > ? AND ${NOT_PENDING_PURGE} ORDER BY rev ASC LIMIT ?`)
      .all(sessionId, sinceRev, limit + 1) as MessageRow[]
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit }
  }

  // A text row at or after the current preview takes it over; an older row (an earlier block still streaming) or
  // one that strips to nothing leaves it alone, and an unchanged preview is not written again.
  private movePreview(row: MessageRow, precomputed?: string) {
    const text = precomputed ?? previewText(row.text)
    if (!text) return
    this.ctx.db
      .query(
        `UPDATE sessions SET preview_role = ?1, preview_text = ?2, preview_at = ?3, preview_seq = ?4
         WHERE id = ?5 AND preview_seq <= ?4 AND NOT (preview_seq = ?4 AND preview_text IS ?2 AND preview_role IS ?1)`,
      )
      .run(row.role, text, row.created_at, row.seq, row.session_id)
  }

  // Recomputes the preview from the stored rows: after a rewind or clear, and for rows written before it existed.
  resetPreview(sessionId: string) {
    this.ctx.db
      .query("UPDATE sessions SET preview_role = NULL, preview_text = NULL, preview_at = NULL, preview_seq = 0 WHERE id = ?")
      .run(sessionId)
    // Newest first; the first row with visible text wins.
    const rows = this.ctx.db
      .query(
        `SELECT * FROM messages WHERE session_id = ? AND kind = 'text' AND role IN ('user', 'assistant') AND ${NOT_PENDING_PURGE}
         ORDER BY seq DESC LIMIT ${PREVIEW_LOOKBACK}`,
      )
      .all(sessionId) as MessageRow[]
    const row = rows.find((candidate) => isPreviewRow(candidate) && previewText(candidate.text))
    if (row) this.movePreview(row)
  }
}
