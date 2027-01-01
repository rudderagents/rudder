import { Database } from "bun:sqlite"
import { stat } from "node:fs/promises"
import type { RudderPermissionMode, TurnUsage } from "../adapter/types"
import { parseReplyCard } from "../cards/reply-card"
import { phoneCopy } from "../phone-copy"
import type { SessionRule } from "../v32"
import {
  accumulateUsage,
  attachmentsFrom,
  decodePayload,
  imageFrom,
  isObject,
  orderMoves,
  parseUsage,
  questionFrom,
  tokenCount,
  usageTotals,
} from "./codec"
import {
  COPY_BATCH_MS,
  COPY_BATCH_ROWS,
  DIRECTORY_EPOCH_KEY,
  NOT_PENDING_PURGE,
  notPendingPurge,
  type StoreDbContext,
  VISIBLE_MESSAGE,
  VISIBLE_SESSION,
} from "./db"
import type { MessageRepository } from "./messages"
import type { OutboxRepository } from "./outbox"
import {
  DEMO_SESSION_ID,
  type ForkLineage,
  type DirectorySessionRow,
  type DraftRow,
  type MarkReadBounds,
  type MessageRow,
  type ScheduledRow,
  type SessionCreateReceipt,
  type SessionPatch,
  type SessionRow,
  USAGE_CACHE_RANGES,
  type UsageGroupRow,
  type UsageQuery,
  type UsageSummary,
  type UsageTotalsRow,
  type UsageTurn,
  WAIT_SETTLE_KEEP_MS,
} from "./types"

/** Removes prior context occupancy fields when agent, model, window, or native session changes. */
function stripContextUsage(raw: string | null): string | null {
  if (!raw) return raw
  const usage = parseUsage(raw)
  delete usage.contextUsed
  delete usage.contextSize
  delete usage.contextObservedAt
  return JSON.stringify(usage)
}

/** Repository managing sessions, metadata, directory sync, scheduled turns, drafts, rules, and usage stats. */
export class SessionRepository {
  // usageSummary answers by range, until the next usage event.
  private readonly usageCache = new Map<string, UsageSummary>()

  constructor(
    private readonly ctx: Pick<StoreDbContext, "db" | "path" | "transaction" | "getSession" | "insertMessage" | "touchSession" | "resetPreview">,
    private readonly outbox: OutboxRepository,
    private readonly messages: MessageRepository,
  ) {}

  getMeta(key: string): string | null {
    const row = this.ctx.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null
    return row?.value ?? null
  }

  setMeta(key: string, value: string) {
    this.ctx.db
      .query("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value)
  }

  deleteMeta(key: string) {
    this.ctx.db.query("DELETE FROM meta WHERE key = ?").run(key)
  }

  /**
   * A title rudderd chose (session-title.ts `auto_title`), with the command it was read off. A rename by rudderd is
   * not new content: updated_at stays and the list does not reorder.
   */
  setAutoTitle(id: string, title: string, autoTitle: number, titleCommand: string | null = null): SessionRow | null {
    this.ctx.db.query("UPDATE sessions SET title = ?, auto_title = ?, title_command = ? WHERE id = ?").run(title, autoTitle, titleCommand, id)
    return this.ctx.getSession(id)
  }

  seedIfEmpty() {
    const count = (this.ctx.db.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n
    if (count > 0) return
    const now = Date.now()
    const demoId = DEMO_SESSION_ID
    // auto_title: the first message names it, so the placeholder title does not stay in one language.
    this.ctx.db
      .query(
        "INSERT INTO sessions(id, title, agent, status, pinned, archived, last_read_seq, last_seq, cwd, model, updated_at, auto_title, active_at) VALUES (?, ?, ?, ?, 0, 0, 1, 1, '', '', ?, 1, ?)",
      )
      .run(demoId, phoneCopy.demoTitle().text, "claude", "idle", now, now)
    const welcome = phoneCopy.welcome()
    this.ctx.db
      .query("INSERT INTO messages(id, session_id, seq, kind, role, text, payload, created_at) VALUES (?, ?, 1, 'text', 'assistant', ?, ?, ?)")
      .run(crypto.randomUUID(), demoId, welcome.text, JSON.stringify({ notice: true, copy: welcome }), now)
    this.ctx.resetPreview(demoId)
  }

  listSessions(): SessionRow[] {
    return this.ctx.db
      .query(`SELECT * FROM sessions WHERE ${VISIBLE_SESSION} ORDER BY pinned DESC, updated_at DESC`)
      .all() as SessionRow[]
  }

  listActiveSessionCwds(): string[] {
    return this.ctx.db
      .query<{ cwd: string }, []>(`SELECT DISTINCT cwd FROM sessions WHERE archived = 0 AND cwd != '' AND ${VISIBLE_SESSION}`)
      .all()
      .map((row) => row.cwd)
  }

  /** Return only the leading rows in each watch section, including a pending idle session of any age. */
  watchHomeRows(pending: string[], demoHasChoices: boolean, since: number, limit: number, doneLimit: number) {
    type Row = Pick<SessionRow, "id" | "title" | "status" | "updated_at" | "active_at">
    const select = `SELECT id, title, status, active_at, updated_at FROM sessions
      WHERE archived = 0 AND ${VISIBLE_SESSION}`
    const order = "ORDER BY COALESCE(active_at, updated_at) DESC, pinned DESC, updated_at DESC, rowid"
    const pendingIds = JSON.stringify(pending)
    const active = pending.length
      ? this.ctx.db.query<Row, [string, number]>(`${select} AND id IN (SELECT value FROM json_each(?)) ${order} LIMIT ?`).all(pendingIds, limit)
      : []
    const other = `${select} AND id NOT IN (SELECT value FROM json_each(?))
      AND (id != ? OR auto_title IS NOT 1 OR last_seq > 1 OR ?)`
    const args = [pendingIds, DEMO_SESSION_ID, Number(demoHasChoices)] as const
    if (active.length < limit) {
      const running = this.ctx.db.query<Row, [string, string, number, number]>(
        `${other} AND (status = 'idle') = 0 ${order} LIMIT ?`,
      )
      active.push(...running.all(...args, limit - active.length))
    }
    if (active.length < limit) {
      const done = this.ctx.db.query<Row, [string, string, number, number, number]>(
        `${other} AND (status = 'idle') = 1 AND COALESCE(active_at, updated_at) >= ? ${order} LIMIT ?`,
      )
      active.push(...done.all(...args, since, Math.min(doneLimit, limit - active.length)))
    }
    return active
  }

  countOpenSessions(ids: Set<string>): number {
    if (!ids.size) return 0
    const row = this.ctx.db
      .query<{ n: number }, [string]>(
        `SELECT COUNT(*) AS n FROM sessions WHERE id IN (SELECT value FROM json_each(?)) AND archived = 0 AND ${VISIBLE_SESSION}`,
      )
      .get(JSON.stringify([...ids]))
    return row!.n
  }

  getSession(id: string): SessionRow | null {
    return (this.ctx.db.query(`SELECT * FROM sessions WHERE id = ? AND ${VISIBLE_SESSION}`).get(id) as SessionRow | null) ?? null
  }

  findCreatedSession(receipt: SessionCreateReceipt): SessionRow | null {
    const match = this.ctx.db
      .query("SELECT params_hash, session_id FROM session_create_receipts WHERE device_hash = ? AND request_id = ?")
      .get(receipt.deviceHash, receipt.requestId) as { params_hash: string; session_id: string } | null
    if (!match) return null
    if (match.params_hash !== receipt.paramsHash) {
      throw Object.assign(new Error("session creation request was already used for different inputs"), { code: "conflict" })
    }
    const row = this.ctx.getSession(match.session_id)
    if (!row) throw Object.assign(new Error("the session created by this request has since been deleted"), { code: "not_found" })
    return row
  }

  saveSessionCreateReceipt(receipt: SessionCreateReceipt, sessionId: string, now = Date.now()) {
    this.ctx.db.query("DELETE FROM session_create_receipts WHERE created_at < ?").run(now - 7 * 24 * 60 * 60 * 1000)
    this.ctx.db
      .query("INSERT INTO session_create_receipts(device_hash, request_id, params_hash, session_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(receipt.deviceHash, receipt.requestId, receipt.paramsHash, sessionId, now)
  }

  /** One moment an agent stopped waiting for a person (an approval, a question, a message after a finished turn). Prunes rows older than 30 days. */
  recordWaitSettle(row: { at: number; kind: "permission" | "question" | "message"; actorKind: string; waitedMs: number }) {
    this.ctx.db.query("DELETE FROM wait_settles WHERE at < ?").run(row.at - WAIT_SETTLE_KEEP_MS)
    this.ctx.db
      .query("INSERT INTO wait_settles(at, kind, actor_kind, waited_ms) VALUES (?, ?, ?, ?)")
      .run(row.at, row.kind, row.actorKind, Math.max(0, Math.round(row.waitedMs)))
  }

  waitSettlesSince(from: number, to: number): { at: number; kind: string; actor_kind: string; waited_ms: number }[] {
    return this.ctx.db
      .query("SELECT at, kind, actor_kind, waited_ms FROM wait_settles WHERE at >= ? AND at <= ? ORDER BY at")
      .all(from, to) as { at: number; kind: string; actor_kind: string; waited_ms: number }[]
  }

  watchWaitStats(since: number, now: number, minSamples: number, fallback: number, cap: number) {
    return this.ctx.db
      .query<{ handled: number; savedMs: number }, [number, number, number, number, number, number]>(`
      WITH samples AS MATERIALIZED (
        SELECT waited_ms FROM wait_settles WHERE at BETWEEN ?1 AND ?2 AND actor_kind != 'watch'
      ), size AS (SELECT COUNT(*) AS n FROM samples),
      middle AS (
        SELECT waited_ms FROM samples ORDER BY waited_ms
        LIMIT (SELECT 2 - n % 2 FROM size) OFFSET (SELECT MAX(0, (n - 1) / 2) FROM size)
      ), baseline AS (
        SELECT CASE WHEN n < ?3 THEN ?4 ELSE MIN(?5, (SELECT AVG(waited_ms) FROM middle)) END AS ms FROM size
      )
      SELECT COUNT(*) AS handled, ROUND(COALESCE(SUM(MAX(0, (SELECT ms FROM baseline) - waited_ms)), 0)) AS savedMs
      FROM wait_settles WHERE at BETWEEN ?6 AND ?2 AND actor_kind = 'watch'
    `)
      .get(now - WAIT_SETTLE_KEEP_MS, now, minSamples, fallback, cap, since)!
  }

  /** Persists per-turn quiet-spell calibration data and retains at most the newest 500 rows. */
  recordTurnActivity(row: { at: number; agent: string; writingMs: number; thinkingMs: number; stalled: number; recovered: number; endedBy: string }) {
    this.ctx.db
      .query("INSERT INTO turn_activity_stats(at, agent, writing_ms, thinking_ms, stalled, recovered, ended_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        row.at,
        row.agent,
        Math.max(0, Math.round(row.writingMs)),
        Math.max(0, Math.round(row.thinkingMs)),
        Math.max(0, Math.round(row.stalled)),
        Math.max(0, Math.round(row.recovered)),
        row.endedBy,
      )
    this.ctx.db
      .query("DELETE FROM turn_activity_stats WHERE id < (SELECT id FROM turn_activity_stats ORDER BY id DESC LIMIT 1 OFFSET 499)")
      .run()
  }

  turnActivitySummary(limit = 500): Array<{
    agent: string
    turns: number
    stalledTurns: number
    recoveredTurns: number
    recoveryRate: number
    writingP95Ms: number
    thinkingP95Ms: number
  }> {
    const capped = Math.max(1, Math.min(500, Math.floor(limit)))
    const rows = this.ctx.db
      .query<{ agent: string; writing_ms: number; thinking_ms: number; stalled: number; recovered: number }, [number]>(
        "SELECT agent, writing_ms, thinking_ms, stalled, recovered FROM turn_activity_stats ORDER BY id DESC LIMIT ?",
      )
      .all(capped)
    const buckets = new Map<string, { turns: number; stalledTurns: number; recoveredTurns: number; writing: number[]; thinking: number[] }>()
    for (const row of rows) {
      let bucket = buckets.get(row.agent)
      if (!bucket) {
        bucket = { turns: 0, stalledTurns: 0, recoveredTurns: 0, writing: [], thinking: [] }
        buckets.set(row.agent, bucket)
      }
      bucket.turns += 1
      if (row.stalled > 0) {
        bucket.stalledTurns += 1
        if (row.recovered > 0) bucket.recoveredTurns += 1
      }
      bucket.writing.push(row.writing_ms)
      bucket.thinking.push(row.thinking_ms)
    }
    const p95 = (values: number[]) => {
      if (values.length === 0) return 0
      values.sort((a, b) => a - b)
      return values[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * 0.95) - 1))]!
    }
    return [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([agent, bucket]) => ({
        agent,
        turns: bucket.turns,
        stalledTurns: bucket.stalledTurns,
        recoveredTurns: bucket.recoveredTurns,
        recoveryRate: bucket.stalledTurns > 0 ? Number((bucket.recoveredTurns / bucket.stalledTurns).toFixed(3)) : 0,
        writingP95Ms: p95(bucket.writing),
        thinkingP95Ms: p95(bucket.thinking),
      }))
  }

  createSession(
    input: {
      title?: string
      agent?: string
      cwd?: string
      model?: string
      permissionMode?: RudderPermissionMode
      effort?: string
      speed?: string
      contextWindow?: number
      origin?: "rudder" | "terminal"
      nativeId?: string
      autoTitle?: boolean
      /** A caller that saved files under the session before creating it (handoff reply pictures). */
      id?: string
    } = {},
  ): SessionRow {
    const row: SessionRow = {
      id: input.id ?? crypto.randomUUID(),
      title: input.title?.trim() || "新会话",
      agent: input.agent ?? "claude",
      status: "idle",
      pinned: 0,
      archived: 0,
      last_read_seq: 0,
      last_seq: 0,
      cwd: input.cwd ?? "",
      model: input.model ?? "",
      updated_at: Date.now(),
      native_id: input.nativeId ?? null,
      usage: null,
      permission_mode: input.permissionMode ?? "ask",
      effort: input.effort ?? "",
      speed: input.speed ?? "",
      context_window: input.contextWindow ?? null,
      compaction_count: 0,
      preview_role: null,
      preview_text: null,
      preview_at: null,
      preview_seq: 0,
      marked_unread: 0,
      origin: input.origin ?? "rudder",
      import_cursor: null,
      auto_title: input.autoTitle ? 1 : 0,
    }
    this.ctx.db
      .query(
        "INSERT INTO sessions(id, title, agent, status, pinned, archived, last_read_seq, last_seq, cwd, model, updated_at, native_id, usage, permission_mode, effort, speed, context_window, compaction_count, origin, auto_title, active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.id,
        row.title,
        row.agent,
        row.status,
        row.pinned,
        row.archived,
        row.last_read_seq,
        row.last_seq,
        row.cwd,
        row.model,
        row.updated_at,
        row.native_id,
        row.usage,
        row.permission_mode,
        row.effort,
        row.speed,
        row.context_window,
        row.compaction_count,
        row.origin ?? "rudder",
        row.auto_title ?? 0,
        row.updated_at,
      )
    return this.ctx.getSession(row.id) ?? row
  }

  /** Published sessions of `agent` bound to an agent-native id. Include archived sessions only on request. */
  listByAgentWithNative(agent: string, options: { archived?: boolean } = {}): SessionRow[] {
    const archived = options.archived === true ? "" : " AND archived = 0"
    return this.ctx.db
      .query(`SELECT * FROM sessions WHERE agent = ? AND native_id IS NOT NULL AND native_id != '' AND ${VISIBLE_SESSION}${archived}`)
      .all(agent) as SessionRow[]
  }

  findByNative(agent: string, nativeId: string): SessionRow | null {
    return (
      (this.ctx.db.query(`SELECT * FROM sessions WHERE agent = ? AND native_id = ? AND ${VISIBLE_SESSION}`).get(agent, nativeId) as SessionRow | null) ??
      null
    )
  }

  /**
   * Product decision (2026-11-19): an order event the sessions row does not see, e.g. a terminal holding the session
   * starting or ending a turn (its status column stays put). Moves only the list order key.
   */
  touchActive(id: string) {
    this.ctx.db.query("UPDATE sessions SET active_at = ? WHERE id = ?").run(Date.now(), id)
  }

  setEffectiveSettings(id: string, value: string | null): boolean {
    return this.ctx.db.query("UPDATE sessions SET effective_settings = ? WHERE id = ? AND effective_settings IS NOT ?").run(value, id, value).changes > 0
  }

  setImportCursor(id: string, cursor: string | null) {
    this.ctx.db.query("UPDATE sessions SET import_cursor = ? WHERE id = ?").run(cursor, id)
  }

  patchSession(id: string, patch: SessionPatch = {}): SessionRow | null {
    const current = this.ctx.getSession(id)
    if (!current) return null
    const nextTitle = patch.title ?? current.title
    const nextPinned = patch.pinned === undefined ? current.pinned : patch.pinned ? 1 : 0
    const nextArchived = patch.archived === undefined ? current.archived : patch.archived ? 1 : 0
    const nextStatus = patch.status ?? current.status
    const nextRead = patch.lastReadSeq === undefined ? current.last_read_seq : patch.lastReadSeq
    const nextCwd = patch.cwd ?? current.cwd
    const nextModel = patch.model ?? current.model
    const nextAgent = patch.agent ?? current.agent
    const nextNative = patch.nativeId === undefined ? current.native_id : patch.nativeId
    let nextUsage = patch.usage === undefined ? current.usage : JSON.stringify(patch.usage)
    const nextMode = patch.permissionMode ?? current.permission_mode
    const nextEffort = patch.effort ?? current.effort
    const nextSpeed = patch.speed ?? current.speed
    const nextContextWindow = patch.contextWindow === undefined ? current.context_window : patch.contextWindow
    const windowChanged =
      current.model !== nextModel ||
      current.agent !== nextAgent ||
      current.context_window !== nextContextWindow ||
      (current.native_id !== null && current.native_id !== nextNative)
    if (nextUsage && windowChanged) {
      nextUsage = stripContextUsage(nextUsage)
    }
    const nextCompactionCount = patch.compactionCount ?? current.compaction_count
    const nextUnread = patch.unread === undefined ? current.marked_unread : patch.unread ? 1 : 0
    const nextAutoTitle = patch.autoTitle ?? (patch.title === undefined ? (current.auto_title ?? 0) : 0)
    // Read cursors, the manual unread dot, pin and archive are markers. Moving them must not reorder the list.
    // A content field in the same patch still refreshes updated_at. An empty patch still does.
    const contentChange =
      patch.title !== undefined ||
      patch.status !== undefined ||
      patch.cwd !== undefined ||
      patch.model !== undefined ||
      patch.agent !== undefined ||
      patch.nativeId !== undefined ||
      patch.usage !== undefined ||
      patch.permissionMode !== undefined ||
      patch.effort !== undefined ||
      patch.speed !== undefined ||
      patch.contextWindow !== undefined ||
      patch.compactionCount !== undefined
    const markerChange =
      patch.lastReadSeq !== undefined || patch.unread !== undefined || patch.pinned !== undefined || patch.archived !== undefined
    const updatedAt = markerChange && !contentChange ? current.updated_at : Date.now()
    const activeAt = orderMoves(current.status, nextStatus) ? updatedAt : (current.active_at ?? current.updated_at)
    const update = () =>
      this.ctx.db
        .query(
          "UPDATE sessions SET title = ?, pinned = ?, archived = ?, status = ?, last_read_seq = ?, cwd = ?, model = ?, agent = ?, native_id = ?, native_resume_at = ?, import_cursor = ?, usage = ?, permission_mode = ?, effort = ?, speed = ?, context_window = ?, context_changed_at = ?, compaction_count = ?, marked_unread = ?, auto_title = ?, updated_at = ?, active_at = ? WHERE id = ?",
        )
        .run(
          nextTitle,
          nextPinned,
          nextArchived,
          nextStatus,
          nextRead,
          nextCwd,
          nextModel,
          nextAgent,
          nextNative,
          nextNative === current.native_id && nextAgent === current.agent ? (current.native_resume_at ?? null) : null,
          nextNative === current.native_id && nextAgent === current.agent ? (current.import_cursor ?? null) : null,
          nextUsage,
          nextMode,
          nextEffort,
          nextSpeed,
          nextContextWindow,
          windowChanged ? updatedAt : (current.context_changed_at ?? 0),
          nextCompactionCount,
          nextUnread,
          nextAutoTitle,
          updatedAt,
          activeAt,
          id,
        )
    if (nextCwd === current.cwd) {
      update()
    } else {
      this.ctx.transaction(() => {
        this.rememberAttachmentRoot(id, current.cwd ?? "")
        update()
      })
    }
    return this.ctx.getSession(id)
  }

  patchContextUsage(id: string, used: number, size?: number, observedAt = Date.now()): SessionRow | null {
    const session = this.ctx.getSession(id)
    if (!session) return null
    const usage = parseUsage(session.usage)
    const capacity = size ?? session.context_window ?? usage.contextSize
    if (
      !Number.isSafeInteger(used) ||
      used < 0 ||
      capacity === undefined ||
      !Number.isSafeInteger(capacity) ||
      capacity <= 0 ||
      !Number.isSafeInteger(observedAt) ||
      observedAt < (session.context_changed_at ?? 0) ||
      observedAt < (usage.contextObservedAt ?? 0)
    ) {
      return null
    }
    if (usage.contextObservedAt === observedAt && usage.contextUsed === used && usage.contextSize === capacity) return null
    usage.contextUsed = used
    usage.contextSize = capacity
    usage.contextObservedAt = observedAt
    return this.patchSession(id, { usage })
  }

  markRead(id: string, bounds?: MarkReadBounds): SessionRow | null {
    const current = this.ctx.getSession(id)
    if (!current) return null
    const hasBounds =
      bounds !== undefined &&
      (bounds.generation !== undefined ||
        bounds.upToSeq !== undefined ||
        bounds.upToRev !== undefined ||
        bounds.clearMarkedUnread !== undefined)
    if (!hasBounds) {
      if (current.last_read_seq === current.last_seq && current.marked_unread === 0) return current
      return this.patchSession(id, { lastReadSeq: current.last_seq, unread: false })
    }
    if (bounds.generation !== undefined && bounds.generation !== (current.generation ?? 0)) {
      return current
    }
    let nextRead = current.last_read_seq
    if (bounds.upToSeq !== undefined || bounds.upToRev !== undefined) {
      let target = current.last_seq
      if (bounds.upToSeq !== undefined) target = Math.min(target, bounds.upToSeq)
      if (bounds.upToRev !== undefined && bounds.upToRev < (current.rev_counter ?? 0)) {
        const revRow = this.ctx.db
          .query(`SELECT COALESCE(MAX(seq), 0) AS s FROM messages WHERE session_id = ? AND rev <= ? AND ${NOT_PENDING_PURGE}`)
          .get(id, bounds.upToRev) as { s: number }
        target = Math.min(target, revRow.s)
      }
      nextRead = Math.max(current.last_read_seq, target)
    }
    const clearMarked = bounds.clearMarkedUnread !== false
    const nextUnread = clearMarked ? 0 : current.marked_unread
    if (nextRead === current.last_read_seq && nextUnread === current.marked_unread) {
      return current
    }
    return this.patchSession(id, {
      lastReadSeq: nextRead,
      unread: clearMarked ? false : undefined,
    })
  }

  /** Marks read only the sessions that had something unread and returns just those rows. */
  markAllRead(): SessionRow[] {
    return this.ctx.transaction(() => {
      const ids = this.ctx.db
        .query<{ id: string }, []>(`SELECT id FROM sessions WHERE (last_read_seq != last_seq OR marked_unread != 0) AND ${VISIBLE_SESSION}`)
        .all()
        .map(({ id }) => id)
      if (!ids.length) return []
      this.ctx.db
        .query(`UPDATE sessions SET last_read_seq = last_seq, marked_unread = 0 WHERE (last_read_seq != last_seq OR marked_unread != 0) AND ${VISIBLE_SESSION}`)
        .run()
      return ids.map((id) => this.ctx.getSession(id)).filter((row): row is SessionRow => row !== null)
    })
  }

  rememberAttachmentRoot(sessionId: string, cwd: string): void {
    this.ctx.db.query("INSERT OR IGNORE INTO session_attachment_roots (session_id, cwd) VALUES (?, ?)").run(sessionId, cwd)
  }

  attachmentRoots(sessionId: string): string[] {
    return this.ctx.db
      .query<{ cwd: string }, [string]>("SELECT cwd FROM session_attachment_roots WHERE session_id = ?")
      .all(sessionId)
      .map(({ cwd }) => cwd)
  }

  stageAttachmentCleanup(sessionId: string, cwd: string): void {
    this.ctx.db.query("INSERT OR IGNORE INTO attachment_cleanup_jobs (session_id, cwd) VALUES (?, ?)").run(sessionId, cwd)
  }

  attachmentCleanupJobs(sessionId?: string): Array<{ sessionId: string; cwd: string }> {
    return this.ctx.db
      .query<{ sessionId: string; cwd: string }, [string | null]>(
        `SELECT session_id AS sessionId, cwd FROM attachment_cleanup_jobs AS job
         WHERE (?1 IS NULL OR session_id = ?1) AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = job.session_id)`,
      )
      .all(sessionId ?? null)
  }

  finishAttachmentCleanup(sessionId: string, cwd: string): void {
    this.ctx.db.query("DELETE FROM attachment_cleanup_jobs WHERE session_id = ? AND cwd = ?").run(sessionId, cwd)
  }

  sessionWasDeleted(id: string): boolean {
    return this.ctx.db.query("SELECT 1 FROM session_tombstones WHERE id = ?").get(id) !== null
  }

  // Messages are left for purgeMessages: the session row goes first so readers see nothing, and a crash
  // before the purge ends is finished by purgeOrphanMessages at startup.
  deleteSession(id: string): boolean {
    return this.ctx.transaction(() => {
      if (!this.ctx.getSession(id)) return false
      this.ctx.db
        .query(
          `DELETE FROM late_agent_events WHERE (agent_id, native_session_id, task_id) IN
           (SELECT agent_id, native_session_id, task_id FROM turn_background_links WHERE json_extract(identity, '$.sessionId') = ?)`,
        )
        .run(id)
      this.ctx.db.query("DELETE FROM turn_background_links WHERE json_extract(identity, '$.sessionId') = ?").run(id)
      this.ctx.db.query("DELETE FROM scheduled WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM drafts WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM limit_resumes WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM permission_rules WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM message_sends WHERE session_id = ?").run(id)
      this.ctx.db
        .query("DELETE FROM restart_resumes WHERE turn_id IN (SELECT id FROM session_turns WHERE session_id = ?)")
        .run(id)
      this.ctx.db.query("DELETE FROM pending_agent_images WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM session_turns WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM turn_changes WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM file_restore_progress WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM live_activities WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM session_attachment_roots WHERE session_id = ?").run(id)
      this.ctx.db.query("DELETE FROM pending_session_purges WHERE session_id = ?").run(id)
      this.outbox.cancelForSession(id)
      this.ctx.db.query("DELETE FROM sessions WHERE id = ?").run(id)
      return true
    })
  }

  private invalidateContext(sessionId: string) {
    // Recovery receipts contain the original prompt and session preview. Their authority ends with this generation.
    this.ctx.db.query("DELETE FROM message_sends WHERE session_id = ? AND device_id = 'daemon:limit'").run(sessionId)
    this.ctx.db
      .query(
        "UPDATE sessions SET context_changed_at = ?, usage = json_remove(usage, '$.contextUsed', '$.contextSize', '$.contextObservedAt') WHERE id = ?",
      )
      .run(Date.now(), sessionId)
  }

  private pruneSessionBackgroundLinks(sessionId: string) {
    if (this.ctx.db.query("SELECT 1 FROM turn_background_links LIMIT 1").get()) {
      this.ctx.db
        .query(
          `DELETE FROM late_agent_events WHERE (agent_id, native_session_id, task_id) IN
           (SELECT agent_id, native_session_id, task_id FROM turn_background_links WHERE json_extract(identity, '$.sessionId') = ?)`,
        )
        .run(sessionId)
      this.ctx.db.query("DELETE FROM turn_background_links WHERE json_extract(identity, '$.sessionId') = ?").run(sessionId)
    }
    if (this.ctx.db.query("SELECT 1 FROM session_turns WHERE session_id = ? LIMIT 1").get(sessionId)) {
      this.ctx.db
        .query("DELETE FROM restart_resumes WHERE turn_id IN (SELECT id FROM session_turns WHERE session_id = ?)")
        .run(sessionId)
      this.ctx.db.query("DELETE FROM session_turns WHERE session_id = ?").run(sessionId)
    }
    if (this.ctx.db.query("SELECT 1 FROM turn_changes WHERE session_id = ? LIMIT 1").get(sessionId)) {
      this.ctx.db.query("DELETE FROM turn_changes WHERE session_id = ?").run(sessionId)
    }
  }

  private pruneOrphanedTurnsAfterRewind(sessionId: string, maxSeq?: number) {
    // Drive the probe from session_turns with PK lookup on messages.id so large rewinds stay O(turns).
    const orphaned = (
      maxSeq === undefined
        ? this.ctx.db
            .query(
              `SELECT st.id FROM session_turns st
               WHERE st.session_id = ?
                 AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = st.user_message_id AND m.session_id = ?)`,
            )
            .all(sessionId, sessionId)
        : this.ctx.db
            .query(
              `SELECT st.id FROM session_turns st
               WHERE st.session_id = ?
                 AND NOT EXISTS (
                   SELECT 1 FROM messages m
                   WHERE m.id = st.user_message_id AND m.session_id = ? AND m.seq <= ? AND ${notPendingPurge("m")}
                 )`,
            )
            .all(sessionId, sessionId, maxSeq)
    ) as { id: string }[]
    if (orphaned.length > 0) {
      const turnIdsJson = JSON.stringify(orphaned.map((row) => row.id))
      if (this.ctx.db.query("SELECT 1 FROM turn_background_links LIMIT 1").get()) {
        this.ctx.db
          .query(
            `DELETE FROM late_agent_events WHERE (agent_id, native_session_id, task_id) IN
             (SELECT agent_id, native_session_id, task_id FROM turn_background_links
              WHERE json_extract(identity, '$.sessionId') = ?
                AND json_extract(identity, '$.turnId') IN (SELECT value FROM json_each(?)))`,
          )
          .run(sessionId, turnIdsJson)
        this.ctx.db
          .query(
            `DELETE FROM turn_background_links
             WHERE json_extract(identity, '$.sessionId') = ?
               AND json_extract(identity, '$.turnId') IN (SELECT value FROM json_each(?))`,
          )
          .run(sessionId, turnIdsJson)
      }
      this.ctx.db
        .query("DELETE FROM restart_resumes WHERE turn_id IN (SELECT value FROM json_each(?))")
        .run(turnIdsJson)
      this.ctx.db
        .query("DELETE FROM session_turns WHERE session_id = ? AND id IN (SELECT value FROM json_each(?))")
        .run(sessionId, turnIdsJson)
    }
    if (this.ctx.db.query("SELECT 1 FROM turn_changes WHERE session_id = ? LIMIT 1").get(sessionId)) {
      this.ctx.db
        .query("DELETE FROM turn_changes WHERE session_id = ? AND turn_id NOT IN (SELECT id FROM session_turns WHERE session_id = ?)")
        .run(sessionId, sessionId)
    }
  }

  // Also drops the agent-native session: the next turn starts a fresh agent conversation.
  clearMessages(sessionId: string) {
    this.ctx.transaction(() => {
      this.invalidateContext(sessionId)
      this.ctx.db.query("DELETE FROM messages WHERE session_id = ?").run(sessionId)
      this.ctx.db.query("DELETE FROM pending_session_purges WHERE session_id = ?").run(sessionId)
      this.ctx.db
        .query(
          "UPDATE sessions SET last_seq = 0, last_read_seq = 0, native_id = NULL, native_resume_at = NULL, import_cursor = NULL, fork_native = NULL, carry_seq = 0, generation = generation + 1, updated_at = ? WHERE id = ?",
        )
        .run(Date.now(), sessionId)
      this.pruneSessionBackgroundLinks(sessionId)
      this.ctx.db.query("DELETE FROM file_restore_progress WHERE session_id = ?").run(sessionId)
      this.outbox.cancelForSession(sessionId)
      this.ctx.resetPreview(sessionId)
    })
  }

  prepareClearMessages(sessionId: string): { id?: number; afterSeq: number; maxRowid: number } {
    return this.ctx.transaction(() => {
      this.invalidateContext(sessionId)
      const purge = this.messages.stageSessionPurge(sessionId, 0)
      this.pruneSessionBackgroundLinks(sessionId)
      this.ctx.db
        .query(
          "UPDATE sessions SET last_seq = 0, last_read_seq = 0, native_id = NULL, native_resume_at = NULL, import_cursor = NULL, fork_native = NULL, carry_seq = 0, generation = generation + 1, updated_at = ? WHERE id = ?",
        )
        .run(Date.now(), sessionId)
      this.ctx.db.query("DELETE FROM file_restore_progress WHERE session_id = ?").run(sessionId)
      this.outbox.cancelForSession(sessionId)
      this.ctx.resetPreview(sessionId)
      return purge
    })
  }

  async clearMessagesChunked(sessionId: string, options: { yieldControl?: () => Promise<void>; batchRows?: number } = {}): Promise<void> {
    const purge = this.prepareClearMessages(sessionId)
    await this.messages.finishPendingPurge(sessionId, purge.afterSeq, purge.maxRowid, { ...options, id: purge.id })
  }

  // Like clearMessages, drops the agent-native session: the agent would otherwise still remember
  // the turns removed from the transcript. The turns that stay are carried over to the next one.
  // `native`: the agent already cut its own session at the same place, so it stays and nothing is carried.
  rewindSession(sessionId: string, seq: number, native = false): SessionRow | null {
    return this.ctx.transaction(() => {
      this.invalidateContext(sessionId)
      this.ctx.db.query("DELETE FROM messages WHERE session_id = ? AND seq > ?").run(sessionId, seq)
      this.ctx.db.query("DELETE FROM pending_session_purges WHERE session_id = ? AND after_seq >= ?").run(sessionId, seq)
      const last = this.ctx.db
        .query(`SELECT MAX(seq) AS seq FROM messages WHERE session_id = ? AND ${NOT_PENDING_PURGE}`)
        .get(sessionId) as { seq: number | null }
      const lastSeq = last.seq ?? 0
      if (native) {
        this.ctx.db
          .query("UPDATE sessions SET last_seq = ?, last_read_seq = MIN(last_read_seq, ?), generation = generation + 1, updated_at = ? WHERE id = ?")
          .run(lastSeq, lastSeq, Date.now(), sessionId)
      } else {
        this.ctx.db
          .query(
            "UPDATE sessions SET last_seq = ?, last_read_seq = MIN(last_read_seq, ?), native_id = NULL, native_resume_at = NULL, import_cursor = NULL, fork_native = NULL, carry_seq = ?, generation = generation + 1, updated_at = ? WHERE id = ?",
          )
          .run(lastSeq, lastSeq, lastSeq, Date.now(), sessionId)
      }
      this.pruneOrphanedTurnsAfterRewind(sessionId)
      this.ctx.db.query("DELETE FROM file_restore_progress WHERE session_id = ?").run(sessionId)
      this.outbox.cancelForSession(sessionId)
      this.ctx.resetPreview(sessionId)
      return this.ctx.getSession(sessionId)
    })
  }

  prepareRewindSession(
    sessionId: string,
    seq: number,
    native = false,
  ): { session: SessionRow | null; purge: { id?: number; afterSeq: number; maxRowid: number } } {
    return this.ctx.transaction(() => {
      this.invalidateContext(sessionId)
      const purge = this.messages.stageSessionPurge(sessionId, seq)
      const last = this.ctx.db
        .query(`SELECT MAX(seq) AS seq FROM messages WHERE session_id = ? AND seq <= ? AND ${NOT_PENDING_PURGE}`)
        .get(sessionId, seq) as { seq: number | null }
      this.pruneOrphanedTurnsAfterRewind(sessionId, seq)
      const lastSeq = last.seq ?? 0
      if (native) {
        this.ctx.db
          .query("UPDATE sessions SET last_seq = ?, last_read_seq = MIN(last_read_seq, ?), generation = generation + 1, updated_at = ? WHERE id = ?")
          .run(lastSeq, lastSeq, Date.now(), sessionId)
      } else {
        this.ctx.db
          .query(
            "UPDATE sessions SET last_seq = ?, last_read_seq = MIN(last_read_seq, ?), native_id = NULL, native_resume_at = NULL, import_cursor = NULL, fork_native = NULL, carry_seq = ?, generation = generation + 1, updated_at = ? WHERE id = ?",
          )
          .run(lastSeq, lastSeq, lastSeq, Date.now(), sessionId)
      }
      this.ctx.db.query("DELETE FROM file_restore_progress WHERE session_id = ?").run(sessionId)
      this.outbox.cancelForSession(sessionId)
      this.ctx.resetPreview(sessionId)
      return { session: this.ctx.getSession(sessionId), purge }
    })
  }

  async rewindSessionChunked(
    sessionId: string,
    seq: number,
    native = false,
    options: { yieldControl?: () => Promise<void>; batchRows?: number } = {},
  ): Promise<SessionRow | null> {
    const { purge } = this.prepareRewindSession(sessionId, seq, native)
    await this.messages.finishPendingPurge(sessionId, purge.afterSeq, purge.maxRowid, { ...options, id: purge.id })
    return this.ctx.getSession(sessionId)
  }

  bindRewoundNative(sessionId: string, generation: number, nativeId: string, resumeAt?: string): boolean {
    return (
      this.ctx.db
        .query(
          `UPDATE OR IGNORE sessions SET native_id = ?, native_resume_at = ?, carry_seq = 0
           WHERE id = ? AND generation = ? AND native_id IS NULL RETURNING id`,
        )
        .get(nativeId, resumeAt ?? null, sessionId, generation) !== null
    )
  }

  clearNativeResumeAt(sessionId: string, nativeId: string, rewind: { cut: string; cursor: { path: string; offset: number } }): void {
    this.ctx.db
      .query("UPDATE sessions SET native_resume_at = NULL, import_cursor = ? WHERE id = ? AND native_id = ? AND native_resume_at = ?")
      .run(JSON.stringify(rewind.cursor), sessionId, nativeId, rewind.cut)
  }

  async forkSession(
    id: string,
    title?: string,
    options: {
      signal?: AbortSignal
      yieldControl?: () => Promise<void>
      prepareAttachments?: (copyId: string, ids: ReadonlySet<string>) => Promise<void>
      lineage?: ForkLineage
    } = {},
  ): Promise<SessionRow | null> {
    options.signal?.throwIfAborted()
    const source = this.ctx.getSession(id)
    if (!source) return null
    const lineage = options.lineage
    const writeLineage = (sessionId: string, data: ForkLineage) => {
      this.ctx.db
        .query("UPDATE sessions SET parent_session_id = ?, parent_title = ?, parent_message_id = ?, parent_quote = ?, parent_quote_at = ? WHERE id = ?")
        .run(
          data.parentSessionId,
          data.parentTitle,
          data.parentMessageId ?? null,
          data.quote ?? null,
          data.quoteAt ?? null,
          sessionId,
        )
    }
    if (lineage?.subchat) {
      return this.ctx.transaction(() => {
        const subchatRow = this.createSession({
          title: title?.trim() || `${source.title} · 副对话`,
          agent: source.agent,
          cwd: source.cwd,
          model: source.model,
          permissionMode: source.permission_mode,
          effort: source.effort,
          speed: source.speed,
          contextWindow: source.context_window ?? undefined,
        })
        const forkNative = source.native_resume_at ? null : (source.native_id ?? source.fork_native ?? null)
        this.ctx.db.query("UPDATE sessions SET fork_native = ?, carry_seq = 0 WHERE id = ?").run(forkNative, subchatRow.id)
        writeLineage(subchatRow.id, lineage)
        this.ctx.touchSession(subchatRow.id)
        return this.ctx.getSession(subchatRow.id)
      })
    }
    // The copy starts without a native id: the agent cannot share one native session between two.
    // Its first turn forks the source's native session where the agent can, else carries the transcript over.
    const copy = this.ctx.transaction(() => {
      const pending = this.createSession({
        title: title?.trim() || `${source.title} 副本`,
        agent: source.agent,
        cwd: source.cwd,
        model: source.model,
        permissionMode: source.permission_mode,
        effort: source.effort,
        speed: source.speed,
        contextWindow: source.context_window ?? undefined,
      })
      if (lineage) writeLineage(pending.id, lineage)
      this.ctx.db
        .query("INSERT INTO session_copy_jobs VALUES (?, ?, ?, ?, ?)")
        .run(pending.id, id, source.generation ?? 0, source.rev_counter ?? 0, source.last_seq)
      return pending
    })
    const validate = () => {
      options.signal?.throwIfAborted()
      const current = this.ctx.getSession(id)
      if (
        !current ||
        current.generation !== source.generation ||
        current.rev_counter !== source.rev_counter ||
        current.last_seq !== source.last_seq ||
        current.status !== source.status ||
        current.native_id !== source.native_id ||
        current.fork_native !== source.fork_native ||
        current.native_resume_at !== source.native_resume_at
      ) {
        throw Object.assign(new Error(`source session ${id} changed during copy`), { code: "source_changed" })
      }
    }
    const yieldControl = options.yieldControl ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    let after = 0
    let batchRows = COPY_BATCH_ROWS
    const attachmentIds = options.prepareAttachments ? new Set<string>() : undefined
    try {
      for (;;) {
        const started = performance.now()
        const usedBatchRows = batchRows
        const count = this.ctx.transaction(() => {
          validate()
          const rows = this.ctx.db
            .query(`SELECT * FROM messages WHERE session_id = ? AND seq > ? AND ${NOT_PENDING_PURGE} ORDER BY seq LIMIT ?`)
            .all(id, after, usedBatchRows) as MessageRow[]
          for (const message of rows) {
            // The copy has none of the source's turn records: its rows name no turn.
            const messageId = crypto.randomUUID()
            const hasReply =
              message.kind === "text" &&
              message.role === "assistant" &&
              (message.payload?.includes('"replyQuestion"') || message.payload?.includes('"replyCard"'))
            const payload = hasReply ? decodePayload(message.payload) : undefined
            const fields = payload?.ok && isObject(payload.value) ? payload.value : undefined
            const question = questionFrom(fields?.replyQuestion)
            const replyCard = parseReplyCard(fields?.replyCard)
            const copied =
              question || replyCard
                ? JSON.stringify({
                    ...fields,
                    ...(question
                      ? {
                          replyQuestion: {
                            ...question,
                            id: messageId,
                            status: question.status === "pending" ? "expired" : question.status,
                            deliveryPending: undefined,
                          },
                        }
                      : {}),
                    ...(replyCard
                      ? {
                          replyCard: {
                            ...replyCard,
                            id: messageId,
                            status: replyCard.status === "pending" ? "expired" : replyCard.status,
                            deliveryPending: undefined,
                          },
                        }
                      : {}),
                  })
                : message.payload
            this.ctx.insertMessage({ ...message, id: messageId, payload: copied, session_id: copy.id, rev: undefined, turn_id: null })
            if (attachmentIds && message.payload && (message.kind === "image" || (message.kind === "text" && message.role === "user"))) {
              const decoded = decodePayload(message.payload)
              if (decoded.ok) {
                const image = message.kind === "image" ? imageFrom(decoded.value) : undefined
                if (image) attachmentIds.add(image.id)
                for (const attachment of attachmentsFrom(decoded.value) ?? []) attachmentIds.add(attachment.id)
              }
            }
            after = message.seq
          }
          return rows.length
        })
        const elapsed = performance.now() - started
        if (elapsed > COPY_BATCH_MS) batchRows = Math.max(1, Math.floor((batchRows * COPY_BATCH_MS) / elapsed))
        if (count < usedBatchRows) break
        await yieldControl()
      }
      if (attachmentIds?.size) await options.prepareAttachments?.(copy.id, attachmentIds)
      return this.ctx.transaction(() => {
        validate()
        // An unrun copy continues from the same original native parent.
        this.ctx.db
          .query("UPDATE sessions SET fork_native = ?, carry_seq = ? WHERE id = ?")
          .run(source.native_resume_at ? null : (source.native_id ?? source.fork_native ?? null), after, copy.id)
        this.ctx.db.query("DELETE FROM session_copy_jobs WHERE destination_id = ?").run(copy.id)
        this.ctx.db.query("DELETE FROM attachment_cleanup_jobs WHERE session_id = ?").run(copy.id)
        this.ctx.touchSession(copy.id)
        return this.ctx.getSession(copy.id)
      })
    } catch (error) {
      try {
        this.discardIncompleteCopy(copy.id)
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], `copy ${copy.id} failed and staging cleanup could not complete`)
      }
      throw error
    }
  }

  /** Only the daemon owner recovers jobs; a CLI opening the same live database must not delete active copies. */
  recoverIncompleteCopies(): void {
    const jobs = this.ctx.db.query("SELECT destination_id FROM session_copy_jobs").all() as Array<{ destination_id: string }>
    for (const job of jobs) this.discardIncompleteCopy(job.destination_id)
  }

  private discardIncompleteCopy(id: string): void {
    this.ctx.transaction(() => {
      if (!this.ctx.db.query("SELECT 1 FROM session_copy_jobs WHERE destination_id = ?").get(id)) return
      this.ctx.db.query("DELETE FROM session_copy_jobs WHERE destination_id = ?").run(id)
      this.deleteSession(id)
      this.ctx.db.query("DELETE FROM messages WHERE session_id = ?").run(id)
      // This identity was never published, so an aborted copy needs no public tombstone.
      this.ctx.db.query("DELETE FROM session_tombstones WHERE id = ?").run(id)
    })
  }

  // The source's agent-native session is about to take another turn: copies that have not forked it yet
  // would otherwise inherit that turn too, so they carry the transcript over instead.
  dropForksOf(nativeId: string) {
    this.ctx.db.query("UPDATE sessions SET fork_native = NULL WHERE fork_native = ?").run(nativeId)
  }

  // The agent-native session took over (its first turn ran): nothing is left to fork or carry over.
  settleCarryOver(sessionId: string) {
    this.ctx.db
      .query("UPDATE sessions SET fork_native = NULL, carry_seq = 0 WHERE id = ? AND (fork_native IS NOT NULL OR carry_seq > 0)")
      .run(sessionId)
  }

  // r72: the session goes on with another agent. The old agent-native session cannot follow, so the whole
  // transcript so far is carried in front of the next message, and a notice row marks the switch.
  switchSessionAgent(
    sessionId: string,
    to: { agent: string; model: string; permissionMode: RudderPermissionMode },
    notice: { id: string; text: string; payload: string },
  ): { session: SessionRow; notice: MessageRow } | null {
    return this.ctx.transaction(() => {
      const session = this.ctx.getSession(sessionId)
      if (!session) return null
      const carry = Math.max(session.carry_seq ?? 0, session.last_seq)
      const now = Date.now()
      const nextUsage = stripContextUsage(session.usage)
      this.ctx.db
        .query(
          "UPDATE sessions SET agent = ?, model = ?, effort = '', speed = '', usage = ?, context_window = NULL, context_changed_at = ?, permission_mode = ?, native_id = NULL, native_resume_at = NULL, import_cursor = NULL, fork_native = NULL, carry_seq = ? WHERE id = ?",
        )
        .run(to.agent, to.model, nextUsage, now, to.permissionMode, carry, sessionId)
      const row = this.ctx.insertMessage({ ...notice, session_id: sessionId, kind: "text", role: "assistant", created_at: now })
      const updated = this.ctx.getSession(sessionId)
      return updated ? { session: updated, notice: row } : null
    })
  }

  directoryEpoch(): string {
    const epoch = this.getMeta(DIRECTORY_EPOCH_KEY)
    if (!epoch) throw new Error(`Missing directory epoch in ${this.ctx.path}`)
    return epoch
  }

  /** Pin a WAL read transaction without holding the writer while the directory is serialized. */
  directoryReadView() {
    const reader = new Database(this.ctx.path, { readonly: true })
    try {
      reader.exec("PRAGMA busy_timeout=2000")
      reader.exec("PRAGMA query_only=ON")
      reader.exec("BEGIN")
      const epoch = reader.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(DIRECTORY_EPOCH_KEY)?.value
      if (!epoch) throw new Error(`Missing directory epoch in ${this.ctx.path}`)
      const counter = reader.query<{ value: number }, [string]>("SELECT value FROM sync_counters WHERE name = ?")
      const version = counter.get("session_version")!.value
      const horizon = counter.get("tombstone_horizon")!.value
      const baseSelect = `SELECT sessions.*, (SELECT COUNT(*) FROM scheduled WHERE session_id = sessions.id AND status = 'pending') AS scheduled_count,
                limit_resumes.resets_at AS auto_resume_at,
                (SELECT card.payload FROM session_turns t JOIN messages prompt ON prompt.id = t.user_message_id AND ${notPendingPurge("prompt")}
                 LEFT JOIN messages card ON card.id = t.limit_message_id AND ${notPendingPurge("card")}
                 WHERE t.session_id = sessions.id ORDER BY t.sequence DESC LIMIT 1) AS limit_payload
         FROM sessions LEFT JOIN limit_resumes ON limit_resumes.session_id = sessions.id`
      const rows = reader.query<DirectorySessionRow, [number]>(
        `${baseSelect} WHERE sessions.version > ? AND ${VISIBLE_SESSION} ORDER BY sessions.version, sessions.rowid`,
      )
      const rowById = reader.query<DirectorySessionRow, [string]>(
        `${baseSelect} WHERE sessions.id = ? AND ${VISIBLE_SESSION}`,
      )
      const deleted = reader.query<{ id: string }, [number]>(
        `SELECT id FROM session_tombstones WHERE version > ?
         AND NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.id = session_tombstones.id AND ${VISIBLE_SESSION})
         ORDER BY version, rowid`,
      )
      return { epoch, version, horizon, rows, rowById, deleted, close: () => reader.close() }
    } catch (error) {
      reader.close()
      throw error
    }
  }

  /** Current global session version: the cursor `session.list` hands out. */
  sessionVersion(): number {
    return (this.ctx.db.query("SELECT value FROM sync_counters WHERE name = 'session_version'").get() as { value: number }).value
  }

  /**
   * Bumps a session's version for a change that lives outside its row (holder, lastTurn, pending, step).
   * Null when the session is gone.
   */
  touchSession(id: string): number | null {
    return this.ctx.transaction(() => {
      if (!this.ctx.db.query("SELECT 1 FROM sessions WHERE id = ?").get(id)) return null
      this.ctx.db.query("UPDATE sync_counters SET value = value + 1 WHERE name = 'session_version'").run()
      const version = this.sessionVersion()
      this.ctx.db.query("UPDATE sessions SET version = ? WHERE id = ?").run(version, id)
      return version
    })
  }

  /**
   * `session.list {sinceVersion}`: sessions changed after the cursor and ids deleted after it. `reset` when the
   * cursor is ahead of this store (another database) or behind a pruned tombstone.
   */
  sessionChanges(sinceVersion: number): { reset: true; version: number } | { reset: false; sessions: SessionRow[]; deleted: string[]; version: number }
  sessionChanges(sinceVersion: number, idsOnly: true): { reset: true; version: number } | { reset: false; sessions: { id: string }[]; deleted: string[]; version: number }
  sessionChanges(sinceVersion: number, idsOnly = false) {
    return this.ctx.transaction(() => {
      const version = this.sessionVersion()
      const horizon = (this.ctx.db.query("SELECT value FROM sync_counters WHERE name = 'tombstone_horizon'").get() as { value: number }).value
      if (sinceVersion > version || sinceVersion < horizon) return { reset: true as const, version }
      if (sinceVersion === version) return { reset: false as const, sessions: [], deleted: [], version }
      const sessions = this.ctx.db
        .query(`SELECT ${idsOnly ? "id" : "*"} FROM sessions WHERE version > ? AND ${VISIBLE_SESSION} ORDER BY pinned DESC, updated_at DESC`)
        .all(sinceVersion) as SessionRow[]
      const deleted = (this.ctx.db.query("SELECT id FROM session_tombstones WHERE version > ? ORDER BY version").all(sinceVersion) as Array<{ id: string }>)
        .map((row) => row.id)
      return { reset: false as const, sessions, deleted, version }
    })
  }

  pendingScheduledCounts(): Map<string, number> {
    const rows = this.ctx.db
      .query("SELECT session_id, COUNT(*) AS n FROM scheduled WHERE status = 'pending' GROUP BY session_id")
      .all() as Array<{ session_id: string; n: number }>
    return new Map(rows.map((row) => [row.session_id, row.n]))
  }

  scheduledCount(sessionId: string): number {
    const row = this.ctx.db
      .query("SELECT COUNT(*) AS n FROM scheduled WHERE session_id = ? AND status = 'pending'")
      .get(sessionId) as { n: number }
    return row.n
  }

  /** v48 E 本会话总是允许, kept across restarts (§627), oldest first. */
  listRules(): SessionRule[] {
    const rows = this.ctx.db
      .query("SELECT id, session_id, tool, command, enabled, created_at, match, scope FROM permission_rules ORDER BY created_at, id")
      .all() as Array<{ id: string; session_id: string; tool: string; command: string; enabled: number; created_at: number; match: string | null; scope: string | null }>
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      tool: row.tool,
      command: row.command,
      enabled: row.enabled !== 0,
      createdAt: row.created_at,
      ...(row.match ? { match: row.match } : {}),
      ...(row.scope === "prefix" || row.scope === "directory" ? { scope: row.scope } : {}),
    }))
  }

  saveRule(rule: SessionRule) {
    this.ctx.db
      .query(
        `INSERT INTO permission_rules (id, session_id, tool, command, enabled, created_at, match, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, created_at = excluded.created_at, match = excluded.match, scope = excluded.scope`,
      )
      .run(rule.id, rule.sessionId, rule.tool, rule.command, rule.enabled ? 1 : 0, rule.createdAt, rule.match ?? null, rule.scope ?? null)
  }

  deleteRule(id: string) {
    this.ctx.db.query("DELETE FROM permission_rules WHERE id = ?").run(id)
  }

  listScheduled(sessionId?: string): ScheduledRow[] {
    if (sessionId) {
      return this.ctx.db
        .query("SELECT * FROM scheduled WHERE session_id = ? ORDER BY fire_at ASC, created_at ASC, id ASC")
        .all(sessionId) as ScheduledRow[]
    }
    return this.ctx.db.query("SELECT * FROM scheduled ORDER BY fire_at ASC, created_at ASC, id ASC").all() as ScheduledRow[]
  }

  insertScheduled(row: Pick<ScheduledRow, "id" | "session_id" | "text" | "fire_at"> & Partial<ScheduledRow>): ScheduledRow {
    const full: ScheduledRow = {
      ...row,
      status: row.status ?? "pending",
      created_at: row.created_at ?? Date.now(),
      payload: row.payload ?? null,
      failure: null,
    }
    this.ctx.db
      .query("INSERT INTO scheduled(id, session_id, text, fire_at, status, created_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(full.id, full.session_id, full.text, full.fire_at, full.status, full.created_at, full.payload)
    this.ctx.db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(Date.now(), full.session_id)
    return full
  }

  /** The earliest fire_at of a pending job, or null when none is pending. */
  nextScheduledAt(): number | null {
    const row = this.ctx.db.query("SELECT MIN(fire_at) AS at FROM scheduled WHERE status = 'pending'").get() as { at: number | null } | null
    return row?.at ?? null
  }

  dueScheduled(now = Date.now()): ScheduledRow[] {
    return this.ctx.db.query("SELECT * FROM scheduled WHERE status = 'pending' AND fire_at <= ? ORDER BY fire_at ASC").all(now) as ScheduledRow[]
  }

  getScheduled(id: string): ScheduledRow | null {
    return (this.ctx.db.query("SELECT * FROM scheduled WHERE id = ?").get(id) as ScheduledRow | null) ?? null
  }

  // Compare-and-set: only a pending job moves, so a fire and a cancel cannot both win.
  claimScheduled(id: string, status: "sent" | "cancelled" | "failed", failure: string | null = null): ScheduledRow | null {
    const result = this.ctx.db.query("UPDATE scheduled SET status = ?, failure = ? WHERE id = ? AND status = 'pending'").run(status, failure, id)
    return result.changes === 1 ? this.getScheduled(id) : null
  }

  getDraft(sessionId: string): DraftRow | null {
    return (this.ctx.db.query("SELECT * FROM drafts WHERE session_id = ?").get(sessionId) as DraftRow | null) ?? null
  }

  listDrafts(): DraftRow[] {
    return this.ctx.db.query("SELECT * FROM drafts WHERE text != '' ORDER BY updated_at DESC").all() as DraftRow[]
  }

  setDraft(sessionId: string, text: string): DraftRow {
    const row: DraftRow = { session_id: sessionId, text, updated_at: Date.now() }
    this.ctx.db
      .query("INSERT INTO drafts(session_id, text, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at")
      .run(row.session_id, row.text, row.updated_at)
    return row
  }

  // Adds one usage event to the session total and to its turn's row, atomically.
  recordUsage(sessionId: string, turn: UsageTurn, usage: TurnUsage, now = Date.now()): SessionRow | null {
    return this.ctx.transaction(() => {
      const session = this.ctx.getSession(sessionId)
      if (!session) return null
      this.upsertUsageEvent(session, turn, usage, now)
      const previous = parseUsage(session.usage)
      const next = accumulateUsage(previous, usage)
      if (
        previous.contextObservedAt !== undefined ||
        session.context_changed_at ||
        usage.contextUsed === undefined ||
        !Number.isSafeInteger(usage.contextUsed) ||
        usage.contextUsed < 0 ||
        usage.contextSize === undefined ||
        !Number.isSafeInteger(usage.contextSize) ||
        usage.contextSize <= 0
      ) {
        next.contextUsed = previous.contextUsed
        next.contextSize = previous.contextSize
      }
      return this.patchSession(sessionId, { usage: next })
    })
  }

  // A second event for the same turn adds its counters; context fields keep the latest reported value.
  upsertUsageEvent(session: SessionRow, turn: UsageTurn, usage: TurnUsage, createdAt: number) {
    this.usageCache.clear()
    this.ctx.db
      .query(
        `INSERT INTO usage_events(id, session_id, session_title, agent, model, turn_id, created_at, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, context_used, context_size)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, turn_id) DO UPDATE SET
           session_title = excluded.session_title,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
           cost_usd = CASE WHEN cost_usd IS NULL AND excluded.cost_usd IS NULL THEN NULL
                           ELSE COALESCE(cost_usd, 0) + COALESCE(excluded.cost_usd, 0) END,
           context_used = COALESCE(excluded.context_used, context_used),
           context_size = COALESCE(excluded.context_size, context_size)`,
      )
      .run(
        crypto.randomUUID(),
        session.id,
        session.title,
        turn.agent,
        turn.model,
        turn.turnId,
        createdAt,
        tokenCount(usage.inputTokens) ?? 0,
        tokenCount(usage.outputTokens) ?? 0,
        tokenCount(usage.cacheReadTokens) ?? 0,
        tokenCount(usage.cacheWriteTokens) ?? 0,
        tokenCount(usage.reasoningTokens) ?? 0,
        typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) ? usage.costUsd : null,
        tokenCount(usage.contextUsed),
        tokenCount(usage.contextSize),
      )
  }

  // The base summary first collapses rows to one per (local day, agent, model, session), which keeps distinct
  // session counts exact; that much smaller set is then rolled up four ways (total, day, agent, agent+model).
  usageSummary(query: UsageQuery): UsageSummary {
    const key = JSON.stringify([query.bucket, query.tz, query.from ?? null, query.to ?? null, query.hours])
    const cached = this.usageCache.get(key)
    if (cached) return cached
    const summary = this.readUsageSummary(query)
    this.usageCache.set(key, summary)
    if (this.usageCache.size > USAGE_CACHE_RANGES) this.usageCache.delete(this.usageCache.keys().next().value!)
    return summary
  }

  private readUsageSummary(query: UsageQuery): UsageSummary {
    const where: string[] = []
    const bounds: number[] = []
    if (query.from !== undefined) {
      where.push("created_at >= ?")
      bounds.push(query.from)
    }
    if (query.to !== undefined) {
      where.push("created_at < ?")
      bounds.push(query.to)
    }
    const filter = where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""
    const totals = `COALESCE(SUM(input), 0) AS inputTokens, COALESCE(SUM(output), 0) AS outputTokens,
      COALESCE(SUM(cache_read), 0) AS cacheReadTokens, COALESCE(SUM(cache_write), 0) AS cacheWriteTokens,
      COALESCE(SUM(reasoning), 0) AS reasoningTokens, SUM(cost) AS costUsd,
      COALESCE(SUM(costed) > 0 AND SUM(costed) < SUM(rows), 0) AS costPartial,
      COALESCE(SUM(turns), 0) AS turns, COUNT(DISTINCT session_id) AS sessions,
      COALESCE(SUM(input + output + cache_read + cache_write), 0) AS weight
      FROM fine`
    const branches = [
      `SELECT 0 AS grp, NULL AS day, NULL AS agent, NULL AS model, ${totals}`,
      ...(query.bucket === "day" ? [`SELECT 1, date(day * 86400, 'unixepoch'), NULL, NULL, ${totals} GROUP BY day`] : []),
      `SELECT 2, NULL, agent, NULL, ${totals} GROUP BY agent`,
      `SELECT 3, NULL, agent, model, ${totals} GROUP BY agent, model`,
    ]
    const rows = this.ctx.db
      .query(
        `WITH fine AS (
           SELECT (created_at + ?) / 86400000 AS day, agent, model, session_id,
             SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read_tokens) AS cache_read,
             SUM(cache_write_tokens) AS cache_write, SUM(reasoning_tokens) AS reasoning, SUM(cost_usd) AS cost,
             COUNT(cost_usd) AS costed, COUNT(*) AS rows, SUM(turn_id != 'backfill') AS turns
           FROM usage_events
           ${filter}
           GROUP BY day, agent, model, session_id
         )
         ${branches.join("\n UNION ALL ")}
         ORDER BY grp, day, weight DESC, agent, model`,
      )
      .all(query.tz * 60_000, ...bounds) as Array<UsageGroupRow>
    const summary: UsageSummary = { totals: usageTotals(rows[0]!), byDay: [], byAgent: [], byModel: [] }
    for (const row of rows) {
      if (row.grp === 1) summary.byDay.push({ day: row.day!, ...usageTotals(row) })
      if (row.grp === 2) summary.byAgent.push({ agent: row.agent!, ...usageTotals(row) })
      if (row.grp === 3) summary.byModel.push({ agent: row.agent!, model: row.model!, ...usageTotals(row) })
    }
    if (query.hours) {
      // Normalize the milliseconds within the local day before dividing, including times before the Unix epoch.
      const hours = this.ctx.db
        .query(
          `SELECT (((created_at + ?) % 86400000 + 86400000) % 86400000) / 3600000 AS hour,
             SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
             SUM(cache_read_tokens) AS cacheReadTokens, SUM(cache_write_tokens) AS cacheWriteTokens,
             SUM(reasoning_tokens) AS reasoningTokens, SUM(cost_usd) AS costUsd,
             COUNT(cost_usd) > 0 AND COUNT(cost_usd) < COUNT(*) AS costPartial,
             SUM(turn_id != 'backfill') AS turns, COUNT(DISTINCT session_id) AS sessions
           FROM usage_events
           ${filter}
           GROUP BY hour
           ORDER BY hour`,
        )
        .all(query.tz * 60_000, ...bounds) as Array<UsageTotalsRow & { hour: number }>
      summary.byHour = hours.map((row) => ({ hour: row.hour, ...usageTotals(row) }))
    }
    return summary
  }

  private usageCounts() {
    const hasCopyJobs = this.ctx.db.query("SELECT 1 FROM session_copy_jobs LIMIT 1").get() !== null
    const hasPurges = this.ctx.db.query("SELECT 1 FROM pending_session_purges LIMIT 1").get() !== null
    const sessions = (
      this.ctx.db
        .query(hasCopyJobs ? `SELECT COUNT(*) AS n FROM sessions WHERE ${VISIBLE_SESSION}` : "SELECT COUNT(*) AS n FROM sessions")
        .get() as { n: number }
    ).n
    const messages = (
      this.ctx.db
        .query(
          hasCopyJobs
            ? `SELECT COUNT(*) AS n FROM messages WHERE ${VISIBLE_MESSAGE}`
            : hasPurges
              ? `SELECT COUNT(*) AS n FROM messages WHERE ${NOT_PENDING_PURGE}`
              : "SELECT COUNT(*) AS n FROM messages",
        )
        .get() as { n: number }
    ).n
    const scheduled = (this.ctx.db.query("SELECT COUNT(*) AS n FROM scheduled WHERE status = 'pending'").get() as { n: number }).n
    return { sessions, messages, scheduled }
  }

  /** Async database usage metrics for RPC paths so file size checks never block the event loop. */
  async usageAsync() {
    const counts = this.usageCounts()
    let bytes = 0
    if (this.ctx.path !== ":memory:") {
      try {
        bytes = (await stat(this.ctx.path)).size
      } catch {
        bytes = 0
      }
    }
    return { ...counts, bytes }
  }
}
