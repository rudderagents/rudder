import { Database } from "bun:sqlite"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs"
import { dirname } from "node:path"
import type { RudderPermissionMode, TurnUsage } from "./adapter/types"
import type { ReplyCard } from "./cards/reply-card"
import type { TurnLimitRecovery } from "./protocol"
import {
  AUTO_TITLE_AGENT,
  AUTO_TITLE_COMMAND,
  AUTO_TITLE_MESSAGE,
  AUTO_TITLE_PLACEHOLDER,
  commandName,
  commandTitle,
  isSlashCommand,
  RESUME_PROMPT,
  titleFromMessage,
  titleFromMessages,
  typedText,
} from "./session-title"
import { parsePermission, parseQuestion, parseUsage } from "./store/codec"
import {
  AGENT_IMAGE_ID,
  AGENT_IMAGE_ROW,
  DIRECTORY_EPOCH_KEY,
  NOT_PENDING_PURGE,
  notPendingPurge,
  PENDING_REPLY_CARD,
  SEND_RECORD_DAYS,
  type StoreDbContext,
  SYNC_TRIGGERS,
  TOMBSTONE_DAYS,
  VISIBLE_MESSAGE,
} from "./store/db"
import { DeviceRepository } from "./store/devices"
import { LiveCardRepository } from "./store/live-cards"
import { MessageRepository } from "./store/messages"
import { NotificationAuditRepository } from "./store/notification-audit"
import { OutboxRepository } from "./store/outbox"
import { SessionRepository } from "./store/sessions"
import { TurnRepository } from "./store/turns"
import type {
  DeviceRow,
  DraftRow,
  FileRestoreProgress,
  ForkLineage,
  LimitResumeRow,
  LiveActivityRow,
  LiveCardRow,
  LiveStart,
  MarkReadBounds,
  MessageRow,
  QuestionPayload,
  RemovedDevice,
  RewindBoundary,
  ScheduledRow,
  SendIdentity,
  SendRequestRow,
  SessionCreateReceipt,
  SessionPatch,
  SessionRow,
  StoredSearchRow,
  TurnLimitUpdate,
  TurnNative,
  TurnOutcome,
  TurnPhase,
  TurnRow,
  UsageQuery,
  UsageSummary,
  UsageTurn,
} from "./store/types"
import type { TurnChanges } from "./turn-changes"
import type { TurnExecutionIdentity, TurnTermination } from "./turn-termination"
import type { SessionRule } from "./v32"

export * from "./store/codec"
export { SEND_RECORD_DAYS, TOMBSTONE_DAYS } from "./store/db"
export { DeviceRepository } from "./store/devices"
export { LiveCardRepository } from "./store/live-cards"
export { MessageRepository } from "./store/messages"
export {
  AUDIBLE_DECISIONS,
  type AuditDecision,
  type DuplicateAudibleRow,
  hashEndpointKey,
  NOTIFICATION_AUDIT_MAX_ROWS,
  NOTIFICATION_AUDIT_RETENTION_MS,
  type NotificationAuditInput,
  NotificationAuditRepository,
  type NotificationAuditRow,
} from "./store/notification-audit"
export {
  OUTBOX_DEFAULT_TTL_MS,
  OUTBOX_SETTLED_RETENTION_MS,
  type OutboxEnqueueInput,
  type OutboxMetrics,
  OutboxRepository,
  type PushOutboxRow,
  type PushOutboxStatus,
} from "./store/outbox"
export { SessionRepository } from "./store/sessions"
export { TurnRepository } from "./store/turns"
export * from "./store/types"

// Existing installs may have world-readable files from before the db was created 0600.
function restrictToOwner(dbPath: string) {
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    // hotpath-lint: allow(no-sync-fs-hotpath) one-time Store constructor startup permission check
    if (existsSync(path) && (statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600)
  }
}

export const SUPPORTED_SCHEMA_EPOCH = 0
export const SCHEMA_USER_VERSION = 1

export class SchemaTooNewError extends Error {
  constructor(
    readonly dbEpoch: number,
    readonly supportedEpoch: number = SUPPORTED_SCHEMA_EPOCH,
  ) {
    super(`database schema epoch ${dbEpoch} is newer than supported epoch ${supportedEpoch}`)
    this.name = "SchemaTooNewError"
  }
}

export class Store {
  readonly db: Database
  readonly path: string
  readonly outbox: OutboxRepository
  readonly notificationAudit: NotificationAuditRepository
  readonly liveCards: LiveCardRepository
  readonly devices: DeviceRepository
  readonly turns: TurnRepository
  readonly messages: MessageRepository
  readonly sessions: SessionRepository
  private readerDb: Database | null = null
  private txDepth = 0
  private closed = false

  constructor(path: string) {
    this.path = path
    if (path !== ":memory:") {
      // The db holds device session keys and the pairing token. Only directories created here get 0700;
      // an existing parent may be shared and is left alone.
      // hotpath-lint: allow(no-sync-fs-hotpath) one-time Store constructor directory initialization
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      // Created 0600 before SQLite opens it; SQLite gives -wal and -shm the db file's mode.
      // hotpath-lint: allow(no-sync-fs-hotpath) one-time Store constructor database file initialization
      if (!existsSync(path)) closeSync(openSync(path, "a", 0o600))
    }
    this.db = new Database(path)
    const ctx: StoreDbContext = {
      db: this.db,
      path: this.path,
      readHandle: () => this.readHandle(),
      transaction: <T>(fn: () => T) => this.transaction(fn),
      getMeta: (key) => this.getMeta(key),
      setMeta: (key, value) => this.setMeta(key, value),
      deleteMeta: (key) => this.deleteMeta(key),
      getSession: (id) => this.getSession(id),
      getMessage: (id) => this.getMessage(id),
      insertMessage: (row, options) => this.insertMessage(row, options),
      touchSession: (id) => this.touchSession(id),
      resetPreview: (sessionId) => this.messages.resetPreview(sessionId),
      directoryEpoch: () => this.directoryEpoch(),
    }
    this.outbox = new OutboxRepository(ctx)
    this.notificationAudit = new NotificationAuditRepository(ctx)
    this.liveCards = new LiveCardRepository(ctx)
    this.turns = new TurnRepository(ctx)
    this.messages = new MessageRepository(ctx, (sessionId) => this.turns.runningTurnId(sessionId))
    this.devices = new DeviceRepository(ctx, this.outbox)
    this.sessions = new SessionRepository(ctx, this.outbox, this.messages)
    // Check meta.schema_epoch before any DDL or PRAGMA that writes pages so an older binary never mutates a newer DB.
    this.assertSupportedSchemaEpoch()
    const pageCount = (this.db.query("PRAGMA page_count").get() as { page_count: number }).page_count
    if (pageCount === 0) {
      this.db.exec("PRAGMA auto_vacuum=INCREMENTAL")
    }
    this.db.exec("PRAGMA journal_mode=WAL")
    if (path !== ":memory:") restrictToOwner(path)
    // NORMAL is durable under WAL except for the last commits on power loss; FULL fsyncs every write.
    this.db.exec("PRAGMA synchronous=NORMAL")
    this.db.exec("PRAGMA busy_timeout=2000")
    this.db.exec("PRAGMA journal_size_limit=67108864")
    // Raise auto-checkpoint threshold (16 MB vs 64 MB journal cap) so ptrmap writes under incremental
    // auto-vacuum do not trigger a synchronous WAL checkpoint mid-batch; runMaintenance checkpoints passively.
    this.db.exec("PRAGMA wal_autocheckpoint=4000")
    this.migrate()
    this.db.query("INSERT INTO meta(key, value) VALUES ('schema_epoch', '0') ON CONFLICT(key) DO NOTHING").run()
    this.db.query("INSERT INTO meta(key, value) VALUES ('db_id', ?) ON CONFLICT(key) DO NOTHING").run(crypto.randomUUID())
    this.readCommandTitles()
    this.readAttachmentTitles()
  }

  private assertSupportedSchemaEpoch() {
    const hasMeta = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== null
    if (!hasMeta) return
    const row = this.db.query("SELECT value FROM meta WHERE key = 'schema_epoch'").get() as { value: string } | null
    if (!row) return
    const dbEpoch = Number.parseInt(row.value, 10)
    if (Number.isFinite(dbEpoch) && dbEpoch > SUPPORTED_SCHEMA_EPOCH) {
      this.db.close()
      throw new SchemaTooNewError(dbEpoch, SUPPORTED_SCHEMA_EPOCH)
    }
  }

  private readCommandTitles() {
    const rows = this.db.query("SELECT id, title FROM sessions WHERE title LIKE '/%'").all() as { id: string; title: string }[]
    const commands = rows.filter((row) => isSlashCommand(row.title))
    if (commands.length === 0) return
    const texts = this.db.query(`SELECT text FROM messages WHERE session_id = ? AND role = 'user' AND kind = 'text' AND ${VISIBLE_MESSAGE} ORDER BY seq LIMIT 50`)
    this.transaction(() => {
      for (const row of commands) {
        const prompt = (texts.all(row.id) as { text: string }[]).map((message) => typedText(message.text)).find((text) => text !== "" && !isSlashCommand(text))
        const name = commandName(row.title)!
        if (prompt) this.setAutoTitle(row.id, titleFromMessage(prompt), AUTO_TITLE_MESSAGE)
        else this.setAutoTitle(row.id, commandTitle(name), AUTO_TITLE_COMMAND, name)
      }
    })
  }

  private readAttachmentTitles() {
    const rows = this.db.query("SELECT id, title, auto_title FROM sessions WHERE title LIKE '📎 %'").all() as { id: string; title: string; auto_title: number }[]
    if (rows.length === 0) return
    const texts = this.db.query(`SELECT text FROM messages WHERE session_id = ? AND role = 'user' AND kind = 'text' AND text <> ?
      AND ${VISIBLE_MESSAGE}
      AND COALESCE(json_extract(payload, '$.origin'), '') <> 'agent_continue' ORDER BY seq LIMIT 50`)
    this.transaction(() => {
      for (const row of rows) {
        const messages = (texts.all(row.id, RESUME_PROMPT) as { text: string }[]).map((message) => message.text)
        const raw = (messages[0] ?? "").replace(/\s+/g, " ").trim()
        if (row.auto_title !== AUTO_TITLE_MESSAGE && row.auto_title !== AUTO_TITLE_AGENT && !(row.auto_title === 0 && raw.startsWith(row.title.replace(/…$/, "").trim()))) continue
        const title = titleFromMessages(messages)
        this.setAutoTitle(row.id, title || row.title, title ? AUTO_TITLE_MESSAGE : AUTO_TITLE_PLACEHOLDER)
      }
    })
  }

  private migrate() {
    const userVersion = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        agent TEXT NOT NULL,
        status TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        payload TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_create_receipts (
        device_hash TEXT NOT NULL,
        request_id TEXT NOT NULL,
        params_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (device_hash, request_id)
      );
      CREATE INDEX IF NOT EXISTS session_create_receipts_age ON session_create_receipts(created_at);
      CREATE TABLE IF NOT EXISTS wait_settles (
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        waited_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wait_settles_at ON wait_settles(at);
      CREATE TABLE IF NOT EXISTS turn_activity_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        agent TEXT NOT NULL,
        writing_ms INTEGER NOT NULL,
        thinking_ms INTEGER NOT NULL,
        stalled INTEGER NOT NULL,
        recovered INTEGER NOT NULL,
        ended_by TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turn_activity_stats_agent_at ON turn_activity_stats(agent, at);
      CREATE TABLE IF NOT EXISTS session_copy_jobs (
        destination_id TEXT PRIMARY KEY NOT NULL,
        source_id TEXT NOT NULL,
        source_generation INTEGER NOT NULL,
        source_rev INTEGER NOT NULL,
        source_last_seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS message_sends (
        session_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (session_id, device_id, client_message_id)
      );
      CREATE TABLE IF NOT EXISTS session_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL,
        client_message_id TEXT,
        sequence INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        phase TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (session_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS turn_changes (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS file_restore_progress (
        session_id TEXT PRIMARY KEY,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_attachment_roots (
        session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        PRIMARY KEY (session_id, cwd)
      );
      CREATE TABLE IF NOT EXISTS pending_agent_images (
        attachment_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        cwd TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS introduction_tokens (
        token TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seen_account_letters (
        hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS seen_account_letters_expires ON seen_account_letters(expires_at);
      CREATE TABLE IF NOT EXISTS scheduled (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        text TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drafts (
        session_id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachment_cleanup_jobs (
        session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        PRIMARY KEY (session_id, cwd)
      );
      CREATE INDEX IF NOT EXISTS messages_session_seq ON messages(session_id, seq);
      CREATE INDEX IF NOT EXISTS messages_user_prompt_seq ON messages(session_id, seq) WHERE role = 'user' AND kind != 'error';
      CREATE INDEX IF NOT EXISTS messages_image_created ON messages(created_at) WHERE kind = 'image';
      CREATE INDEX IF NOT EXISTS messages_agent_image_attachment
        ON messages(session_id, ${AGENT_IMAGE_ID}, created_at) WHERE ${AGENT_IMAGE_ROW};
      CREATE INDEX IF NOT EXISTS messages_pending_kind ON messages(kind) WHERE kind IN ('permission', 'question');
      CREATE INDEX IF NOT EXISTS turn_changes_session ON turn_changes(session_id);
      CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled(status, fire_at);
      CREATE INDEX IF NOT EXISTS scheduled_session_status ON scheduled(session_id, status);
      CREATE TABLE IF NOT EXISTS live_activities (
        session_id TEXT PRIMARY KEY,
        activity_id TEXT NOT NULL,
        push_token TEXT NOT NULL,
        device_key TEXT NOT NULL,
        keep_seconds INTEGER NOT NULL,
        locale TEXT NOT NULL,
        started_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS live_activities_activity ON live_activities(activity_id);
      CREATE TABLE IF NOT EXISTS live_cards (
        device_key TEXT PRIMARY KEY,
        activity_id TEXT NOT NULL,
        push_token TEXT NOT NULL,
        keep_seconds INTEGER NOT NULL,
        locale TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        focus_session TEXT,
        state TEXT
      );
      CREATE TABLE IF NOT EXISTS permission_rules (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        command TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS limit_resumes (
        session_id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL,
        resets_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_session_purges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        after_seq INTEGER NOT NULL,
        max_rowid INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pending_session_purges_session ON pending_session_purges(session_id);
      CREATE TABLE IF NOT EXISTS push_outbox (
        delivery_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        session_id TEXT,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        collapse_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS push_outbox_due ON push_outbox(status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS push_outbox_status_updated ON push_outbox(status, updated_at);
      CREATE INDEX IF NOT EXISTS push_outbox_session ON push_outbox(session_id);
      CREATE TABLE IF NOT EXISTS notification_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        event_id TEXT,
        session_id TEXT,
        device_id TEXT,
        endpoint_hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        channel TEXT NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        delivery_id TEXT,
        gateway_status TEXT
      );
      CREATE INDEX IF NOT EXISTS notification_audit_created ON notification_audit(created_at DESC);
      CREATE INDEX IF NOT EXISTS notification_audit_event_endpoint ON notification_audit(event_id, endpoint_hash) WHERE event_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS notification_audit_delivery ON notification_audit(delivery_id) WHERE delivery_id IS NOT NULL;
    `)
    const purgeColumns = this.db.query("PRAGMA table_info(pending_session_purges)").all() as Array<{ name: string }>
    if (!purgeColumns.some((column) => column.name === "id")) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE pending_session_purges_v2 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            after_seq INTEGER NOT NULL,
            max_rowid INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          INSERT INTO pending_session_purges_v2(session_id, after_seq, max_rowid, created_at)
          SELECT session_id, after_seq, max_rowid, created_at FROM pending_session_purges;
          DROP TABLE pending_session_purges;
          ALTER TABLE pending_session_purges_v2 RENAME TO pending_session_purges;
          CREATE INDEX IF NOT EXISTS pending_session_purges_session ON pending_session_purges(session_id);
        `)
      })
    }
    this.ensureColumn("messages", "payload", "payload TEXT")
    this.ensureColumn("messages", "turn_id", "turn_id TEXT")
    this.ensureColumn("sessions", "archived", "archived INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("sessions", "last_read_seq", "last_read_seq INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("sessions", "last_seq", "last_seq INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("sessions", "cwd", "cwd TEXT NOT NULL DEFAULT ''")
    this.ensureColumn("sessions", "model", "model TEXT NOT NULL DEFAULT ''")
    this.ensureColumn("sessions", "native_id", "native_id TEXT")
    this.ensureColumn("sessions", "native_resume_at", "native_resume_at TEXT")
    this.ensureColumn("sessions", "usage", "usage TEXT")
    this.ensureColumn("sessions", "permission_mode", "permission_mode TEXT NOT NULL DEFAULT 'ask'")
    this.ensureColumn("sessions", "effort", "effort TEXT NOT NULL DEFAULT ''")
    this.ensureColumn("sessions", "speed", "speed TEXT NOT NULL DEFAULT ''")
    this.ensureColumn("sessions", "context_changed_at", "context_changed_at INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("sessions", "context_window", "context_window INTEGER")
    this.ensureColumn("sessions", "compaction_count", "compaction_count INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("devices", "push_token", "push_token TEXT")
    this.ensureColumn("devices", "last_seen_at", "last_seen_at INTEGER")
    this.ensureColumn("devices", "push_prefs", "push_prefs TEXT")
    this.ensureColumn("devices", "live_start", "live_start TEXT")
    this.ensureColumn("devices", "locale", "locale TEXT")
    this.ensureColumn("devices", "push_platform", "push_platform TEXT")
    this.ensureColumn("devices", "kind", "kind TEXT NOT NULL DEFAULT 'phone'")
    this.ensureColumn("devices", "account_member_id", "account_member_id TEXT")
    this.ensureColumn("devices", "device_identity", "device_identity TEXT")
    this.db.exec("CREATE INDEX IF NOT EXISTS devices_identity ON devices(device_identity) WHERE device_identity IS NOT NULL")
    this.ensureColumn("introduction_tokens", "member_id", "member_id TEXT")
    this.ensureColumn("devices", "invited_by", "invited_by TEXT")
    this.ensureColumn("devices", "watch_relay_n", "watch_relay_n INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("devices", "push_endpoint", "push_endpoint TEXT")
    this.db.exec("CREATE INDEX IF NOT EXISTS devices_push_endpoint ON devices(push_endpoint) WHERE push_endpoint IS NOT NULL")
    this.ensureColumn("introduction_tokens", "kind", "kind TEXT NOT NULL DEFAULT 'phone'")
    this.ensureColumn("sessions", "preview_role", "preview_role TEXT")
    this.ensureColumn("sessions", "preview_text", "preview_text TEXT")
    this.ensureColumn("sessions", "preview_at", "preview_at INTEGER")
    const previewAdded = this.ensureColumn("sessions", "preview_seq", "preview_seq INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("sessions", "marked_unread", "marked_unread INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("sessions", "fork_native", "fork_native TEXT")
    this.ensureColumn("sessions", "auto_title", "auto_title INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("sessions", "title_command", "title_command TEXT")
    this.ensureColumn("sessions", "carry_seq", "carry_seq INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("sessions", "parent_session_id", "parent_session_id TEXT")
    this.ensureColumn("sessions", "parent_title", "parent_title TEXT")
    this.ensureColumn("sessions", "parent_message_id", "parent_message_id TEXT")
    this.ensureColumn("sessions", "parent_quote", "parent_quote TEXT")
    this.ensureColumn("sessions", "parent_quote_at", "parent_quote_at INTEGER")
    this.ensureColumn("session_turns", "outcome", "outcome TEXT")
    this.ensureColumn("session_turns", "native", "native TEXT")
    this.db.exec(`CREATE TABLE IF NOT EXISTS late_agent_events (
        agent_id TEXT NOT NULL, native_session_id TEXT NOT NULL, event_id TEXT NOT NULL,
        body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', reason TEXT,
        PRIMARY KEY (agent_id, native_session_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS turn_background_links (
        agent_id TEXT NOT NULL, native_session_id TEXT NOT NULL, task_id TEXT NOT NULL,
        identity TEXT NOT NULL, anchor_id TEXT NOT NULL,
        PRIMARY KEY (agent_id, native_session_id, task_id)
      );
      CREATE TABLE IF NOT EXISTS restart_resumes (
      turn_id TEXT NOT NULL, generation INTEGER NOT NULL, status TEXT NOT NULL,
      PRIMARY KEY(turn_id, generation))`)
    try {
      this.transaction(() => {
        const tasksAdded = this.ensureColumn("late_agent_events", "task_id", "task_id TEXT")
        if (this.ensureColumn("late_agent_events", "created_at", "created_at INTEGER NOT NULL DEFAULT 0")) {
          this.db.query("UPDATE late_agent_events SET created_at = ?").run(Date.now())
        }
        this.ensureColumn("turn_background_links", "projected_count", "projected_count INTEGER NOT NULL DEFAULT 0")
        this.ensureColumn("turn_background_links", "sequence_ordered", "sequence_ordered INTEGER NOT NULL DEFAULT 1")
        this.ensureColumn("turn_background_links", "last_sequence", "last_sequence INTEGER")
        this.ensureColumn("turn_background_links", "last_rowid", "last_rowid INTEGER NOT NULL DEFAULT 0")
        if (tasksAdded) this.db.exec("UPDATE late_agent_events SET task_id = json_extract(body, '$.nativeTaskId')")
        this.db.exec(`CREATE INDEX IF NOT EXISTS late_agent_events_task
          ON late_agent_events(agent_id, native_session_id, task_id, status)`)
        if (this.ensureColumn("turn_background_links", "projection_retired", "projection_retired INTEGER NOT NULL DEFAULT 0")) {
          this.db.exec(`UPDATE turn_background_links AS l SET projection_retired = 1
            WHERE projected_count > (
              SELECT COUNT(*) FROM late_agent_events r
              WHERE r.agent_id = l.agent_id AND r.native_session_id = l.native_session_id
                AND r.task_id = l.task_id AND r.status = 'patched'
            )`)
        }
      })
    } catch (error) {
      throw new Error(`late inbox projection migration failed for ${this.path}`, { cause: error })
    }
    this.ensureColumn("session_turns", "limit_superseded", "limit_superseded INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("session_turns", "execution", "execution TEXT")
    this.ensureColumn("session_turns", "generation_delivery", "generation_delivery TEXT")
    this.ensureColumn("session_turns", "termination", "termination TEXT")
    this.ensureColumn("sessions", "origin", "origin TEXT NOT NULL DEFAULT 'rudder'")
    this.ensureColumn("sessions", "import_cursor", "import_cursor TEXT")
    this.ensureColumn("sessions", "active_at", "active_at INTEGER")
    // JSON StoredEffective (session/effective-settings.ts): what the agent last reported running with. Older rudderd ignores it.
    this.ensureColumn("sessions", "effective_settings", "effective_settings TEXT")
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS messages_pending_reply_card ON messages(session_id, turn_id, seq) WHERE ${PENDING_REPLY_CARD};
      CREATE INDEX IF NOT EXISTS messages_turn_image ON messages(session_id, turn_id, seq) WHERE ${AGENT_IMAGE_ROW};
      CREATE INDEX IF NOT EXISTS sessions_watch_home ON sessions((status = 'idle'), COALESCE(active_at, updated_at) DESC, pinned DESC, updated_at DESC)
        WHERE archived = 0;
    `)
    this.ensureColumn("scheduled", "payload", "payload TEXT")
    this.ensureColumn("scheduled", "failure", "failure TEXT")
    this.ensureColumn("permission_rules", "match", "match TEXT")
    this.ensureColumn("permission_rules", "scope", "scope TEXT")
    this.ensureColumn("limit_resumes", "manual", "manual INTEGER NOT NULL DEFAULT 0")
    this.migrateSendRecords()
    this.uniqueNativeIds()
    this.migrateUsageEvents()
    this.migrateSync(userVersion, SCHEMA_USER_VERSION)
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS messages_sent_steer
        ON messages(session_id, seq DESC)
        WHERE role = 'user' AND json_extract(payload, '$.steer') = 'sent';
      CREATE INDEX IF NOT EXISTS messages_session_rev_seq ON messages(session_id, rev, seq);
      CREATE INDEX IF NOT EXISTS permission_rules_session ON permission_rules(session_id);
      CREATE INDEX IF NOT EXISTS live_activities_session ON live_activities(session_id);
      CREATE INDEX IF NOT EXISTS push_outbox_device_status ON push_outbox(device_id, status);
      CREATE INDEX IF NOT EXISTS turn_background_links_session ON turn_background_links(json_extract(identity, '$.sessionId'));
    `)
    this.transaction(() => {
      if (!this.ensureColumn("session_turns", "limit_message_id", "limit_message_id TEXT")) return
      for (const pending of this.turns.listLimitResumes()) {
        const turn = this.turns.getTurn(pending.turn_id)
        if (turn?.session_id !== pending.session_id) continue
        const previous = this.turns.legacyLimitCard(turn)
        this.turns.saveTurnLimit(turn, { resetsAt: pending.resets_at, reservation: "armed", terminal: { text: previous?.text ?? "Usage limit reached." } }, previous)
      }
    })
    this.transaction(() => {
      this.db.exec(`DELETE FROM stream_quiet WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = stream_quiet.id AND ${notPendingPurge("m")})`)
      for (const row of this.db
        .query(`SELECT sq.id FROM stream_quiet sq JOIN messages m ON m.id = sq.id WHERE ${notPendingPurge("m")}`)
        .all() as Array<{ id: string }>) {
        this.messages.settleMessage(row.id)
      }
    })
    this.db.exec("UPDATE sessions SET archived = 1, status = 'idle' WHERE status = 'archived'")
    this.db.exec("UPDATE sessions SET status = 'idle' WHERE status IN ('running', 'waiting')")
    this.db.exec(`
      UPDATE sessions SET last_seq = COALESCE(
        (SELECT MAX(seq) FROM messages WHERE messages.session_id = sessions.id AND ${NOT_PENDING_PURGE}),
        0
      )
    `)
    if (userVersion < SCHEMA_USER_VERSION) {
      this.turns.backfillTurnOutcomes()
    }
    this.expirePendingPermissions()
    if (previewAdded) {
      this.transaction(() => {
        for (const row of this.db.query("SELECT id FROM sessions").all() as Array<{ id: string }>) this.messages.resetPreview(row.id)
      })
    }
    if (userVersion < SCHEMA_USER_VERSION) {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_USER_VERSION}`)
    }
    this.notificationAudit.prune()
  }

  private migrateSync(userVersion: number, targetVersion: number) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_tombstones (id TEXT PRIMARY KEY, version INTEGER NOT NULL, deleted_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS session_tombstones_version ON session_tombstones(version);
    `)
    const existingTriggers = () =>
      this.db
        .query(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (${SYNC_TRIGGERS.map((name) => `'${name}'`).join(",")})`)
        .all() as Array<{ name: string; sql: string | null }>
    const normalizeSql = (sql: string | null | undefined) => (sql ?? "").trim().replace(/;+$/, "").replace(/\s+/g, " ")
    const triggerCheck = userVersion >= targetVersion ? existingTriggers().length < SYNC_TRIGGERS.length : true
    this.transaction(() => {
      if (triggerCheck) {
        for (const name of SYNC_TRIGGERS) this.db.exec(`DROP TRIGGER IF EXISTS ${name}`)
      }
      const revAdded = this.ensureColumn("messages", "rev", "rev INTEGER NOT NULL DEFAULT 0")
      const counterAdded = this.ensureColumn("sessions", "rev_counter", "rev_counter INTEGER NOT NULL DEFAULT 0")
      this.ensureColumn("sessions", "generation", "generation INTEGER NOT NULL DEFAULT 0")
      const versionAdded = this.ensureColumn("sessions", "version", "version INTEGER NOT NULL DEFAULT 0")
      const expected = this.syncTriggerStatements()
      const current = !triggerCheck ? new Map(existingTriggers().map((row) => [row.name, normalizeSql(row.sql)])) : null
      const triggerDrifted =
        userVersion === targetVersion &&
        current !== null &&
        (["sync_session_update", "sync_message_update"] as const).some((name) => current.get(name) !== normalizeSql(expected[name]))
      const droppedForBackfill = !triggerCheck && (revAdded || counterAdded || versionAdded || triggerDrifted)
      if (droppedForBackfill) {
        for (const name of SYNC_TRIGGERS) this.db.exec(`DROP TRIGGER IF EXISTS ${name}`)
      }
      if (revAdded || counterAdded) {
        this.db.exec(`
          UPDATE messages SET rev = (
            SELECT ranked.n FROM (
              SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY seq, rowid) AS n FROM messages
            ) AS ranked WHERE ranked.id = messages.id
          );
          UPDATE sessions SET rev_counter = COALESCE((SELECT MAX(rev) FROM messages WHERE messages.session_id = sessions.id AND ${NOT_PENDING_PURGE}), 0);
        `)
      }
      if (versionAdded) {
        this.db.exec(`
          UPDATE sessions SET version = (
            SELECT ranked.n FROM (
              SELECT id, ROW_NUMBER() OVER (ORDER BY updated_at, rowid) AS n FROM sessions
            ) AS ranked WHERE ranked.id = sessions.id
          );
        `)
      }
      this.db.exec(`
        INSERT INTO sync_counters(name, value)
          SELECT 'session_version', COALESCE((SELECT MAX(version) FROM sessions), 0)
          WHERE NOT EXISTS (SELECT 1 FROM sync_counters WHERE name = 'session_version');
        INSERT OR IGNORE INTO sync_counters(name, value) VALUES ('tombstone_horizon', 0);
      `)
      this.db.query("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(DIRECTORY_EPOCH_KEY, crypto.randomUUID())
      this.db.exec("CREATE INDEX IF NOT EXISTS messages_session_rev ON messages(session_id, rev)")
      this.db.exec("CREATE TABLE IF NOT EXISTS stream_quiet (id TEXT PRIMARY KEY)")
      this.db.exec("CREATE INDEX IF NOT EXISTS sessions_version ON sessions(version)")
      if (triggerCheck || droppedForBackfill) this.installSyncTriggers()
      this.pruneTombstones()
    })
  }

  private changedClause(table: string, skip: string): string {
    const columns = (this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
      .map((entry) => entry.name)
      .filter((name) => name !== skip)
    return columns.map((name) => `NEW.${name} IS NOT OLD.${name}`).join(" OR ")
  }

  private syncTriggerStatements(): Record<(typeof SYNC_TRIGGERS)[number], string> {
    const bumpVersion = `
      UPDATE sync_counters SET value = value + 1 WHERE name = 'session_version';
      UPDATE sessions SET version = (SELECT value FROM sync_counters WHERE name = 'session_version') WHERE id = NEW.id;`
    const takeRev = `
      UPDATE sessions SET rev_counter = rev_counter + 1 WHERE id = NEW.session_id;
      UPDATE messages SET rev = COALESCE((SELECT rev_counter FROM sessions WHERE id = NEW.session_id), 0) WHERE id = NEW.id;`
    return {
      sync_session_insert: `CREATE TRIGGER sync_session_insert AFTER INSERT ON sessions BEGIN ${bumpVersion}
      END`,
      sync_session_update: `CREATE TRIGGER sync_session_update AFTER UPDATE ON sessions
        WHEN NEW.version IS OLD.version AND (${this.changedClause("sessions", "version")}) BEGIN ${bumpVersion}
      END`,
      sync_session_delete: `CREATE TRIGGER sync_session_delete AFTER DELETE ON sessions BEGIN
        UPDATE sync_counters SET value = value + 1 WHERE name = 'session_version';
        INSERT OR REPLACE INTO session_tombstones(id, version, deleted_at)
          VALUES (OLD.id, (SELECT value FROM sync_counters WHERE name = 'session_version'), CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
      END`,
      sync_message_insert: `CREATE TRIGGER sync_message_insert AFTER INSERT ON messages BEGIN ${takeRev}
      END`,
      sync_message_update: `CREATE TRIGGER sync_message_update AFTER UPDATE ON messages
        WHEN NEW.rev IS OLD.rev AND NOT EXISTS (SELECT 1 FROM stream_quiet WHERE id = NEW.id)
          AND (${this.changedClause("messages", "rev")}) BEGIN ${takeRev}
      END`,
    }
  }

  private installSyncTriggers() {
    const statements = this.syncTriggerStatements()
    this.db.exec(SYNC_TRIGGERS.map((name) => `${statements[name]};`).join("\n"))
  }

  private pruneTombstones() {
    const cutoff = Date.now() - TOMBSTONE_DAYS * 86_400_000
    const dropped = this.db.query("SELECT MAX(version) AS v FROM session_tombstones WHERE deleted_at < ?").get(cutoff) as { v: number | null }
    if (dropped.v === null) return
    this.db.query("UPDATE sync_counters SET value = MAX(value, ?) WHERE name = 'tombstone_horizon'").run(dropped.v)
    this.db.query("DELETE FROM session_tombstones WHERE deleted_at < ?").run(cutoff)
  }

  private migrateSendRecords() {
    const queuedAdded = this.ensureColumn("message_sends", "queued", "queued INTEGER NOT NULL DEFAULT 0")
    const datedAdded = this.ensureColumn("message_sends", "updated_at", "updated_at INTEGER NOT NULL DEFAULT 0")
    this.ensureColumn("message_sends", "queue_position", "queue_position INTEGER")
    if (queuedAdded) this.db.exec("UPDATE message_sends SET queued = 1 WHERE json_type(result, '$.queued') = 'object'")
    if (datedAdded) this.db.query("UPDATE message_sends SET updated_at = ?").run(Date.now())
    this.db.exec("CREATE INDEX IF NOT EXISTS message_sends_queued ON message_sends(queued) WHERE queued = 1")
    this.db.query("DELETE FROM message_sends WHERE queued = 0 AND device_id != 'daemon:limit' AND updated_at < ?").run(Date.now() - SEND_RECORD_DAYS * 86_400_000)
  }

  private uniqueNativeIds() {
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'sessions_agent_native'").get()) return
    this.transaction(() => {
      const dupes = this.db.query(
        `SELECT id, agent, native_id FROM sessions s WHERE native_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM sessions t WHERE t.agent = s.agent AND t.native_id = s.native_id
             AND (t.updated_at > s.updated_at OR (t.updated_at = s.updated_at AND t.id > s.id)))`,
      ).all() as Array<{ id: string; agent: string; native_id: string }>
      for (const row of dupes) {
        console.warn(`rudderd: session ${row.id} shared ${row.agent} session ${row.native_id} with a newer one; its binding is dropped`)
        this.db.query("UPDATE sessions SET native_id = NULL, native_resume_at = NULL, import_cursor = NULL WHERE id = ?").run(row.id)
      }
      this.db.exec("CREATE UNIQUE INDEX sessions_agent_native ON sessions(agent, native_id) WHERE native_id IS NOT NULL")
    })
  }

  private migrateUsageEvents() {
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_events'").get()) return
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE usage_events (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          session_title TEXT NOT NULL,
          agent TEXT NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          turn_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd REAL,
          context_used INTEGER,
          context_size INTEGER
        );
        CREATE UNIQUE INDEX usage_events_turn ON usage_events(session_id, turn_id);
        CREATE INDEX usage_events_created ON usage_events(created_at);
        CREATE INDEX usage_events_agent_created ON usage_events(agent, created_at);
      `)
      const sessions = this.db.query("SELECT * FROM sessions WHERE usage IS NOT NULL").all() as SessionRow[]
      for (const session of sessions) {
        const usage = parseUsage(session.usage)
        if (Object.keys(usage).length === 0) continue
        this.sessions.upsertUsageEvent(session, { turnId: "backfill", agent: session.agent, model: session.model }, usage, session.updated_at)
      }
    })
  }

  private ensureColumn(table: string, column: string, ddl: string): boolean {
    const columns = this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (columns.some((entry) => entry.name === column)) return false
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
    return true
  }

  private expirePendingPermissions() {
    const rows = this.db.query(
      `SELECT * FROM messages WHERE kind IN ('permission', 'question') AND ${VISIBLE_MESSAGE} AND payload IS NOT NULL AND json_valid(payload) AND json_extract(payload, '$.status') = 'pending'`,
    ).all() as MessageRow[]
    if (rows.length === 0) return
    const update = this.db.query("UPDATE messages SET payload = ? WHERE id = ?")
    this.transaction(() => {
      for (const row of rows) {
        if (row.kind === "permission") {
          const permission = parsePermission(row.payload)
          if (permission?.status !== "pending") continue
          permission.status = "expired"
          update.run(JSON.stringify(permission), row.id)
        }
        if (row.kind === "question") {
          const question = parseQuestion(row.payload)
          if (question?.status !== "pending") continue
          question.status = "expired"
          update.run(JSON.stringify(question), row.id)
        }
      }
    })
  }

  transaction<T>(fn: () => T): T {
    this.txDepth += 1
    try {
      return this.db.transaction(fn)()
    } finally {
      this.txDepth -= 1
    }
  }

  readLaneActive(): boolean {
    return this.readerDb !== null
  }

  private readHandle(): Database {
    if (this.closed || this.path === ":memory:" || this.txDepth > 0) return this.db
    if (!this.readerDb) {
      const reader = new Database(this.path, { readonly: true })
      reader.exec("PRAGMA busy_timeout=2000")
      reader.exec("PRAGMA query_only=ON")
      this.readerDb = reader
    }
    return this.readerDb
  }

  closeReadLane() {
    if (!this.readerDb) return
    try {
      this.readerDb.close()
    } catch {
      // Already closed.
    }
    this.readerDb = null
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.closeReadLane()
    try {
      this.db.close()
    } catch {
      // Already closed.
    }
  }

  // --- Facade delegations to domain repositories ---

  setAutoTitle(id: string, title: string, autoTitle: number, titleCommand: string | null = null): SessionRow | null {
    return this.sessions.setAutoTitle(id, title, autoTitle, titleCommand)
  }

  /** Monotonic data-format generation; a release with a higher schemaEpoch must not be rolled back past it. */
  schemaEpoch(): number {
    const value = Number.parseInt(this.getMeta("schema_epoch") ?? "0", 10)
    return Number.isFinite(value) ? value : 0
  }

  getMeta(key: string): string | null {
    return this.sessions.getMeta(key)
  }

  setMeta(key: string, value: string) {
    this.sessions.setMeta(key, value)
  }

  deleteMeta(key: string) {
    this.sessions.deleteMeta(key)
  }

  seedIfEmpty() {
    this.sessions.seedIfEmpty()
  }

  listSessions(): SessionRow[] {
    return this.sessions.listSessions()
  }

  listActiveSessionCwds(): string[] {
    return this.sessions.listActiveSessionCwds()
  }

  watchHomeRows(pending: string[], demoHasChoices: boolean, since: number, limit: number, doneLimit: number) {
    return this.sessions.watchHomeRows(pending, demoHasChoices, since, limit, doneLimit)
  }

  countOpenSessions(ids: Set<string>): number {
    return this.sessions.countOpenSessions(ids)
  }

  getSession(id: string): SessionRow | null {
    return this.sessions.getSession(id)
  }

  findCreatedSession(receipt: SessionCreateReceipt): SessionRow | null {
    return this.sessions.findCreatedSession(receipt)
  }

  saveSessionCreateReceipt(receipt: SessionCreateReceipt, sessionId: string, now = Date.now()) {
    this.sessions.saveSessionCreateReceipt(receipt, sessionId, now)
  }

  recordWaitSettle(row: { at: number; kind: "permission" | "question" | "message"; actorKind: string; waitedMs: number }) {
    this.sessions.recordWaitSettle(row)
  }

  waitSettlesSince(from: number, to: number): { at: number; kind: string; actor_kind: string; waited_ms: number }[] {
    return this.sessions.waitSettlesSince(from, to)
  }

  watchWaitStats(since: number, now: number, minSamples: number, fallback: number, cap: number) {
    return this.sessions.watchWaitStats(since, now, minSamples, fallback, cap)
  }

  recordTurnActivity(row: { at: number; agent: string; writingMs: number; thinkingMs: number; stalled: number; recovered: number; endedBy: string }) {
    this.sessions.recordTurnActivity(row)
  }

  turnActivitySummary(limit = 500) {
    return this.sessions.turnActivitySummary(limit)
  }

  createSession(input: Parameters<SessionRepository["createSession"]>[0] = {}): SessionRow {
    return this.sessions.createSession(input)
  }

  listByAgentWithNative(agent: string, options: { archived?: boolean } = {}): SessionRow[] {
    return this.sessions.listByAgentWithNative(agent, options)
  }

  findByNative(agent: string, nativeId: string): SessionRow | null {
    return this.sessions.findByNative(agent, nativeId)
  }

  touchActive(id: string) {
    this.sessions.touchActive(id)
  }

  setImportCursor(id: string, cursor: string | null) {
    this.sessions.setImportCursor(id, cursor)
  }

  lastMessage(sessionId: string): MessageRow | null {
    return this.messages.lastMessage(sessionId)
  }

  firstSeq(sessionId: string): number | null {
    return this.messages.firstSeq(sessionId)
  }

  patchSession(id: string, patch: SessionPatch = {}): SessionRow | null {
    return this.sessions.patchSession(id, patch)
  }

  /** Stores what the agent reported running with. Not a content change: updated_at and the list order stay. */
  setEffectiveSettings(id: string, value: string | null): boolean {
    return this.sessions.setEffectiveSettings(id, value)
  }

  patchContextUsage(id: string, used: number, size?: number, observedAt = Date.now()): SessionRow | null {
    return this.sessions.patchContextUsage(id, used, size, observedAt)
  }

  markRead(id: string, bounds?: MarkReadBounds): SessionRow | null {
    return this.sessions.markRead(id, bounds)
  }

  markAllRead(): SessionRow[] {
    return this.sessions.markAllRead()
  }

  rememberAttachmentRoot(sessionId: string, cwd: string): void {
    this.sessions.rememberAttachmentRoot(sessionId, cwd)
  }

  attachmentRoots(sessionId: string): string[] {
    return this.sessions.attachmentRoots(sessionId)
  }

  stageAttachmentCleanup(sessionId: string, cwd: string): void {
    this.sessions.stageAttachmentCleanup(sessionId, cwd)
  }

  attachmentCleanupJobs(sessionId?: string): Array<{ sessionId: string; cwd: string }> {
    return this.sessions.attachmentCleanupJobs(sessionId)
  }

  finishAttachmentCleanup(sessionId: string, cwd: string): void {
    this.sessions.finishAttachmentCleanup(sessionId, cwd)
  }

  sessionWasDeleted(id: string): boolean {
    return this.sessions.sessionWasDeleted(id)
  }

  deleteSession(id: string): boolean {
    return this.sessions.deleteSession(id)
  }

  purgeMessages(sessionId: string, afterSeq = 0, options: { yieldControl?: () => Promise<void>; batchRows?: number; maxRowid?: number } = {}): Promise<number> {
    return this.messages.purgeMessages(sessionId, afterSeq, options)
  }

  purgeOrphanMessages(options: { yieldControl?: () => Promise<void> } = {}): Promise<number> {
    return this.messages.purgeOrphanMessages(options)
  }

  finishPendingPurge(
    sessionId: string,
    afterSeq: number,
    maxRowid: number,
    options: { yieldControl?: () => Promise<void>; batchRows?: number; id?: number } = {},
  ): Promise<number> {
    return this.messages.finishPendingPurge(sessionId, afterSeq, maxRowid, options)
  }

  clearMessages(sessionId: string) {
    this.sessions.clearMessages(sessionId)
  }

  prepareClearMessages(sessionId: string): { id?: number; afterSeq: number; maxRowid: number } {
    return this.sessions.prepareClearMessages(sessionId)
  }

  clearMessagesChunked(sessionId: string, options: { yieldControl?: () => Promise<void>; batchRows?: number } = {}): Promise<void> {
    return this.sessions.clearMessagesChunked(sessionId, options)
  }

  rewindSession(sessionId: string, seq: number, native = false): SessionRow | null {
    return this.sessions.rewindSession(sessionId, seq, native)
  }

  prepareRewindSession(sessionId: string, seq: number, native = false): { session: SessionRow | null; purge: { id?: number; afterSeq: number; maxRowid: number } } {
    return this.sessions.prepareRewindSession(sessionId, seq, native)
  }

  rewindSessionChunked(
    sessionId: string,
    seq: number,
    native = false,
    options: { yieldControl?: () => Promise<void>; batchRows?: number } = {},
  ): Promise<SessionRow | null> {
    return this.sessions.rewindSessionChunked(sessionId, seq, native, options)
  }

  bindRewoundNative(sessionId: string, generation: number, nativeId: string, resumeAt?: string): boolean {
    return this.sessions.bindRewoundNative(sessionId, generation, nativeId, resumeAt)
  }

  clearNativeResumeAt(sessionId: string, nativeId: string, rewind: { cut: string; cursor: { path: string; offset: number } }): void {
    this.sessions.clearNativeResumeAt(sessionId, nativeId, rewind)
  }

  forkSession(
    id: string,
    title?: string,
    options: { signal?: AbortSignal; yieldControl?: () => Promise<void>; prepareAttachments?: (copyId: string, ids: ReadonlySet<string>) => Promise<void>; lineage?: ForkLineage } = {},
  ): Promise<SessionRow | null> {
    return this.sessions.forkSession(id, title, options)
  }

  recoverIncompleteCopies(): void {
    this.sessions.recoverIncompleteCopies()
  }

  dropForksOf(nativeId: string) {
    this.sessions.dropForksOf(nativeId)
  }

  settleCarryOver(sessionId: string) {
    this.sessions.settleCarryOver(sessionId)
  }

  switchSessionAgent(
    sessionId: string,
    to: { agent: string; model: string; permissionMode: RudderPermissionMode },
    notice: { id: string; text: string; payload: string },
  ): { session: SessionRow; notice: MessageRow } | null {
    return this.sessions.switchSessionAgent(sessionId, to, notice)
  }

  listMessages(sessionId: string, options: { beforeSeq?: number; limit?: number } = {}): MessageRow[] {
    return this.messages.listMessages(sessionId, options)
  }

  hasMessageBefore(sessionId: string, beforeSeq: number): boolean {
    return this.messages.hasMessageBefore(sessionId, beforeSeq)
  }

  messagesInPages(sessionId: string, page = 500): Generator<MessageRow> {
    return this.messages.messagesInPages(sessionId, page)
  }

  exportRowsInPages(
    sessionId: string,
    page = 500,
    yieldControl = () => Bun.sleep(0),
  ): AsyncGenerator<Pick<MessageRow, "id" | "role" | "text" | "payload">> {
    return this.messages.exportRowsInPages(sessionId, page, yieldControl)
  }

  searchPage(sessionId: string, afterSeq: number, beforeSeq: number, limit: number): StoredSearchRow[] {
    return this.messages.searchPage(sessionId, afterSeq, beforeSeq, limit)
  }

  nextSeq(sessionId: string): number {
    return this.messages.nextSeq(sessionId)
  }

  listAgentImageScopes(): { sessionId: string; cwd: string }[] {
    return this.messages.listAgentImageScopes()
  }

  stageAgentImage(attachmentId: string, sessionId: string, eventId: string, cwd: string): void {
    this.messages.stageAgentImage(attachmentId, sessionId, eventId, cwd)
  }

  pendingAgentImages(after = 0): Array<{ cursor: number; attachmentId: string; sessionId: string; eventId: string; cwd: string }> {
    return this.messages.pendingAgentImages(after)
  }

  finishAgentImage(attachmentId: string): void {
    this.messages.finishAgentImage(attachmentId)
  }

  findAgentImageCreatedAt(sessionId: string, attachmentId: string): number | null {
    return this.messages.findAgentImageCreatedAt(sessionId, attachmentId)
  }

  latestReplyWithImages(sessionId: string, imageLimit: number): { text: string; images: string[] } | undefined {
    return this.messages.latestReplyWithImages(sessionId, imageLimit)
  }

  getMessage(id: string): MessageRow | null {
    return this.messages.getMessage(id)
  }

  turnTouchedPaths(sessionId: string, turnId: string, seq: number): string[] {
    return this.messages.turnTouchedPaths(sessionId, turnId, seq)
  }

  pendingReplyQuestions(turn: TurnRow): Array<{ row: MessageRow; question: QuestionPayload }> {
    return this.messages.pendingReplyQuestions(turn)
  }

  pendingReplyCards(turn: TurnRow): Array<{ row: MessageRow; card: ReplyCard }> {
    return this.messages.pendingReplyCards(turn)
  }

  latestPendingReplyCard(turn: TurnRow, origin?: ReplyCard["origin"]): { row: MessageRow; card: ReplyCard } | undefined {
    return this.messages.latestPendingReplyCard(turn, origin)
  }

  pendingReplyCardFlags(): Map<string, { protocolQuestion: boolean; inferredChoices: boolean }> {
    return this.messages.pendingReplyCardFlags()
  }

  turnTailTextForReplyCard(turn: TurnRow): MessageRow | undefined {
    return this.messages.turnTailTextForReplyCard(turn)
  }

  expireReplyCards(turn: TurnRow, excludeMessageId?: string): MessageRow[] {
    return this.messages.expireReplyCards(turn, excludeMessageId)
  }

  expireReplyQuestions(turn: TurnRow): MessageRow[] {
    return this.messages.expireReplyQuestions(turn)
  }

  lastPromptSeq(sessionId: string): number | null {
    return this.messages.lastPromptSeq(sessionId)
  }

  newestMessageSeq(sessionId: string): number | null {
    return this.messages.newestMessageSeq(sessionId)
  }

  newestToolSeq(sessionId: string, afterSeq: number | null): number | null {
    return this.messages.newestToolSeq(sessionId, afterSeq)
  }

  latestSentSteer(sessionId: string): string | null {
    return this.messages.latestSentSteer(sessionId)
  }

  assistantTexts(sessionId: string, beforeSeq: number | undefined, limit: number): { seq: number; text: string }[] {
    return this.messages.assistantTexts(sessionId, beforeSeq, limit)
  }

  getSend(identity: SendIdentity): SendRequestRow | null {
    return this.turns.getSend(identity)
  }

  deleteUncertainSend(identity: SendIdentity): boolean {
    return this.turns.deleteUncertainSend(identity)
  }

  beginRecoveryDelivery(sessionId: string, clientMessageId: string, turnId: string): boolean {
    return this.turns.beginRecoveryDelivery(sessionId, clientMessageId, turnId)
  }

  listQueuedSends(): SendRequestRow[] {
    return this.turns.listQueuedSends()
  }

  putQueueOrder(sessionId: string, items: readonly { id: string; clientMessageId?: string; clientDeviceId?: string }[]) {
    this.turns.putQueueOrder(sessionId, items)
  }

  findSendByQueue(sessionId: string, deviceId: string, queueId: string): SendRequestRow | null {
    return this.turns.findSendByQueue(sessionId, deviceId, queueId)
  }

  createTurn(sessionId: string, userMessageId: string, clientMessageId?: string, trackGeneration = false): TurnRow {
    return this.turns.createTurn(sessionId, userMessageId, clientMessageId, trackGeneration)
  }

  reopenUnsubmittedTurnAfterShutdown(turnId: string): TurnRow | null {
    return this.turns.reopenUnsubmittedTurnAfterShutdown(turnId)
  }

  claimGenerationSubmission(turnId: string): boolean {
    return this.turns.claimGenerationSubmission(turnId)
  }

  getTurn(id: string): TurnRow | null {
    return this.turns.getTurn(id)
  }

  latestVisibleTurn(sessionId: string): TurnRow | null {
    return this.turns.latestVisibleTurn(sessionId)
  }

  listLatestTurns(): TurnRow[] {
    return this.turns.listLatestTurns()
  }

  advanceTurn(id: string, phase: TurnPhase): TurnRow | null {
    return this.turns.advanceTurn(id, phase)
  }

  setTurnOutcome(id: string, outcome: TurnOutcome): MessageRow | null {
    return this.turns.setTurnOutcome(id, outcome)
  }

  claimRestartResume(turnId: string, generation: number): "new" | "pending" | "accepted" | "obsolete" {
    return this.turns.claimRestartResume(turnId, generation)
  }

  completeRestartResume(turnId: string, generation: number) {
    this.turns.completeRestartResume(turnId, generation)
  }

  setTurnExecution(id: string, execution: TurnExecutionIdentity) {
    this.turns.setTurnExecution(id, execution)
  }

  setTurnTermination(id: string, incoming: TurnTermination): TurnTermination {
    return this.turns.setTurnTermination(id, incoming)
  }

  setTurnNative(id: string, native: TurnNative) {
    this.turns.setTurnNative(id, native)
  }

  rewindBoundary(sessionId: string, seq: number): RewindBoundary | null {
    return this.turns.rewindBoundary(sessionId, seq)
  }

  turnIdsFromSeq(sessionId: string, seq: number): string[] {
    return this.turns.turnIdsFromSeq(sessionId, seq)
  }

  getFileRestore(sessionId: string): FileRestoreProgress | null {
    return this.turns.getFileRestore(sessionId)
  }

  putFileRestore(sessionId: string, progress: FileRestoreProgress): void {
    this.turns.putFileRestore(sessionId, progress)
  }

  putTurnChanges(changes: TurnChanges) {
    this.turns.putTurnChanges(changes)
  }

  getTurnChanges(turnId: string): TurnChanges | null {
    return this.turns.getTurnChanges(turnId)
  }

  deleteSessionTurnChanges(sessionId: string): number {
    return this.turns.deleteSessionTurnChanges(sessionId)
  }

  putSend(identity: SendIdentity, result: unknown) {
    this.turns.putSend(identity, result)
  }

  insertMessage(row: Omit<MessageRow, "seq" | "payload"> & { seq?: number; payload?: string | null }, options: { quiet?: boolean; preview?: string } = {}): MessageRow {
    return this.messages.insertMessage(row, options)
  }

  settleMessage(id: string): number | null {
    return this.messages.settleMessage(id)
  }

  messageChanges(sessionId: string, sinceRev: number, limit: number): { rows: MessageRow[]; hasMore: boolean } {
    return this.messages.messageChanges(sessionId, sinceRev, limit)
  }

  directoryEpoch(): string {
    return this.sessions.directoryEpoch()
  }

  directoryReadView() {
    return this.sessions.directoryReadView()
  }

  sessionVersion(): number {
    return this.sessions.sessionVersion()
  }

  touchSession(id: string): number | null {
    return this.sessions.touchSession(id)
  }

  sessionChanges(sinceVersion: number): { reset: true; version: number } | { reset: false; sessions: SessionRow[]; deleted: string[]; version: number }
  sessionChanges(sinceVersion: number, idsOnly: true): { reset: true; version: number } | { reset: false; sessions: { id: string }[]; deleted: string[]; version: number }
  sessionChanges(sinceVersion: number, idsOnly = false) {
    return idsOnly ? this.sessions.sessionChanges(sinceVersion, true) : this.sessions.sessionChanges(sinceVersion)
  }

  get devicesRevision(): number {
    return this.devices.devicesRevision
  }

  invalidateDevicesCache(): void {
    this.devices.invalidateCache()
  }

  putDevice(row: DeviceRow) {
    this.devices.putDevice(row)
  }

  watchesInvitedBy(phoneId: string): DeviceRow[] {
    return this.devices.watchesInvitedBy(phoneId)
  }

  reparentWatchInvites(fromPhoneId: string, toPhoneId: string): number {
    return this.devices.reparentWatchInvites(fromPhoneId, toPhoneId)
  }

  acceptWatchCounter(deviceId: string, n: number): boolean {
    return this.devices.acceptWatchCounter(deviceId, n)
  }

  devicesWithIdentity(identity: string, kind: string): DeviceRow[] {
    return this.devices.devicesWithIdentity(identity, kind)
  }

  devicesWithAccountMember(): DeviceRow[] {
    return this.devices.devicesWithAccountMember()
  }

  pushWatches(): DeviceRow[] {
    return this.devices.pushWatches()
  }

  listDevices(): DeviceRow[] {
    return this.devices.listDevices()
  }

  deviceByKind(kind: string): DeviceRow | null {
    return this.devices.deviceByKind(kind)
  }

  renameDevice(id: string, name: string) {
    this.devices.renameDevice(id, name)
  }

  deleteDevice(id: string): RemovedDevice | null {
    return this.devices.deleteDevice(id)
  }

  expireUnusedWatches(cutoff: number): DeviceRow[] {
    return this.devices.expireUnusedWatches(cutoff)
  }

  nextUnusedWatchCreatedAt(): number | null {
    return this.devices.nextUnusedWatchCreatedAt()
  }

  onUnusedWatchChange(listener: () => void): () => void {
    return this.devices.onUnusedWatchChange(listener)
  }

  deviceById(id: string): DeviceRow | null {
    return this.devices.deviceById(id)
  }

  deviceByKey(sessionKey: string): DeviceRow | null {
    return this.devices.deviceByKey(sessionKey)
  }

  pushScope(): string {
    return this.devices.pushScope()
  }

  setDevicePushToken(sessionKey: string, token: string): DeviceRow | null {
    return this.devices.setDevicePushToken(sessionKey, token)
  }

  setDevicePushPrefs(sessionKey: string, prefs: string | null) {
    this.devices.setDevicePushPrefs(sessionKey, prefs)
  }

  setDeviceLiveStart(sessionKey: string, start: LiveStart | null) {
    this.devices.setDeviceLiveStart(sessionKey, start)
  }

  setDeviceLocale(sessionKey: string, locale: string) {
    this.devices.setDeviceLocale(sessionKey, locale)
  }

  setDevicePushPlatform(sessionKey: string, platform: string) {
    this.devices.setDevicePushPlatform(sessionKey, platform)
  }

  touchDevice(sessionKey: string, at = Date.now()) {
    this.devices.touchDevice(sessionKey, at)
  }

  clearDevicePushToken(id: string, ticket: string): boolean {
    return this.devices.clearDevicePushToken(id, ticket)
  }

  setDevicePushEndpoint(deviceId: string, ticket: string, endpoint: string, mode: "claim" | "backfill"): DeviceRow[] {
    return this.devices.setDevicePushEndpoint(deviceId, ticket, endpoint, mode)
  }

  claimDeviceIdentity(deviceId: string, deviceIdentity: string): DeviceRow[] {
    return this.devices.claimDeviceIdentity(deviceId, deviceIdentity)
  }

  deleteAllIntroductionTokens(): number {
    return this.devices.deleteAllIntroductionTokens()
  }

  deleteIntroductionTokensForMember(memberId: string): number {
    return this.devices.deleteIntroductionTokensForMember(memberId)
  }

  hasSeenLetter(hash: string, now = Date.now()): boolean {
    return this.devices.hasSeenLetter(hash, now)
  }

  markLetterSeen(hash: string, expiresAt: number, now = Date.now()): void {
    this.devices.markLetterSeen(hash, expiresAt, now)
  }

  putLiveActivity(row: LiveActivityRow) {
    this.liveCards.putLiveActivity(row)
  }

  liveActivity(sessionId: string): LiveActivityRow | null {
    return this.liveCards.liveActivity(sessionId)
  }

  liveActivityByActivity(activityId: string): LiveActivityRow | null {
    return this.liveCards.liveActivityByActivity(activityId)
  }

  deleteLiveActivity(row: Pick<LiveActivityRow, "session_id" | "activity_id" | "push_token" | "device_key">): boolean {
    return this.liveCards.deleteLiveActivity(row)
  }

  deleteLiveActivityByKeys(sessionId: string, activityId: string) {
    this.liveCards.deleteLiveActivityByKeys(sessionId, activityId)
  }

  deleteAllLiveActivities() {
    this.liveCards.deleteAllLiveActivities()
  }

  listLiveActivities(): LiveActivityRow[] {
    return this.liveCards.listLiveActivities()
  }

  putLiveCard(row: LiveCardRow) {
    this.liveCards.putLiveCard(row)
  }

  liveCard(deviceKey: string): LiveCardRow | null {
    return this.liveCards.liveCard(deviceKey)
  }

  liveCardByActivity(activityId: string): LiveCardRow | null {
    return this.liveCards.liveCardByActivity(activityId)
  }

  noteLiveCard(deviceKey: string, token: string, focus: string | null, state: string | null) {
    this.liveCards.noteLiveCard(deviceKey, token, focus, state)
  }

  deleteLiveCard(deviceKey: string, token?: string) {
    this.liveCards.deleteLiveCard(deviceKey, token)
  }

  listLiveCards(): LiveCardRow[] {
    return this.liveCards.listLiveCards()
  }

  pendingScheduledCounts(): Map<string, number> {
    return this.sessions.pendingScheduledCounts()
  }

  scheduledCount(sessionId: string): number {
    return this.sessions.scheduledCount(sessionId)
  }

  listRules(): SessionRule[] {
    return this.sessions.listRules()
  }

  saveRule(rule: SessionRule) {
    this.sessions.saveRule(rule)
  }

  deleteRule(id: string) {
    this.sessions.deleteRule(id)
  }

  listScheduled(sessionId?: string): ScheduledRow[] {
    return this.sessions.listScheduled(sessionId)
  }

  insertScheduled(row: Pick<ScheduledRow, "id" | "session_id" | "text" | "fire_at"> & Partial<ScheduledRow>): ScheduledRow {
    return this.sessions.insertScheduled(row)
  }

  nextScheduledAt(): number | null {
    return this.sessions.nextScheduledAt()
  }

  dueScheduled(now = Date.now()): ScheduledRow[] {
    return this.sessions.dueScheduled(now)
  }

  getScheduled(id: string): ScheduledRow | null {
    return this.sessions.getScheduled(id)
  }

  claimScheduled(id: string, status: "sent" | "cancelled" | "failed", failure: string | null = null): ScheduledRow | null {
    return this.sessions.claimScheduled(id, status, failure)
  }

  getDraft(sessionId: string): DraftRow | null {
    return this.sessions.getDraft(sessionId)
  }

  listDrafts(): DraftRow[] {
    return this.sessions.listDrafts()
  }

  setDraft(sessionId: string, text: string): DraftRow {
    return this.sessions.setDraft(sessionId, text)
  }

  supersedeTurnLimit(turnId: string) {
    this.turns.supersedeTurnLimit(turnId)
  }

  currentTurnLimit(sessionId: string): TurnLimitRecovery | undefined {
    return this.turns.currentTurnLimit(sessionId)
  }

  writeTurnLimit(sessionId: string, turnId: string, update: TurnLimitUpdate = {}): MessageRow | null {
    return this.turns.writeTurnLimit(sessionId, turnId, update)
  }

  setLimitResume(sessionId: string, turnId: string, resetsAt: number, manual = false): LimitResumeRow {
    return this.turns.setLimitResume(sessionId, turnId, resetsAt, manual)
  }

  getLimitResume(sessionId: string): LimitResumeRow | null {
    return this.turns.getLimitResume(sessionId)
  }

  listLimitResumes(): LimitResumeRow[] {
    return this.turns.listLimitResumes()
  }

  deleteLimitResume(sessionId: string): boolean {
    return this.turns.deleteLimitResume(sessionId)
  }

  recordUsage(sessionId: string, turn: UsageTurn, usage: TurnUsage, now = Date.now()): SessionRow | null {
    return this.sessions.recordUsage(sessionId, turn, usage, now)
  }

  usageSummary(query: UsageQuery): UsageSummary {
    return this.sessions.usageSummary(query)
  }

  usageAsync() {
    return this.sessions.usageAsync()
  }

  /** Periodic idle maintenance: prunes expired records and reclaims freelist pages without stalling hot paths. */
  runMaintenance(now = Date.now()): { sendsDeleted: number; scheduledDeleted: number } {
    const sendCutoff = now - SEND_RECORD_DAYS * 86_400_000
    const scheduledCutoff = now - 30 * 86_400_000
    const sendsDeleted = this.db
      .query("DELETE FROM message_sends WHERE queued = 0 AND device_id != 'daemon:limit' AND updated_at < ?")
      .run(sendCutoff).changes
    const scheduledDeleted = this.db
      .query("DELETE FROM scheduled WHERE status != 'pending' AND created_at < ?")
      .run(scheduledCutoff).changes
    this.pruneTombstones()
    this.notificationAudit.prune()
    this.db.exec("PRAGMA incremental_vacuum(200)")
    this.db.exec("PRAGMA wal_checkpoint(PASSIVE)")
    return { sendsDeleted, scheduledDeleted }
  }
}
