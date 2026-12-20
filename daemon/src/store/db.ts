import type { Database } from "bun:sqlite"
import type { MessageRow, SessionRow } from "./types"

/** Shared SQLite connection and cross-domain hooks injected into repositories (no circular `Store` import). */
export interface StoreDbContext {
  readonly db: Database
  readonly path: string
  readHandle(): Database
  transaction<T>(fn: () => T): T
  getMeta(key: string): string | null
  setMeta(key: string, value: string): void
  deleteMeta(key: string): void
  getSession(id: string): SessionRow | null
  getMessage(id: string): MessageRow | null
  insertMessage(
    row: Omit<MessageRow, "seq" | "payload"> & { seq?: number; payload?: string | null },
    options?: { quiet?: boolean; preview?: string },
  ): MessageRow
  touchSession(id: string): number | null
  resetPreview(sessionId: string): void
  directoryEpoch(): string
}

export const COPY_BATCH_ROWS = 200
export const COPY_BATCH_MS = 8

export const notPendingPurge = (alias = "messages") =>
  `NOT EXISTS (SELECT 1 FROM pending_session_purges psp WHERE psp.session_id = ${alias}.session_id AND ${alias}.seq > psp.after_seq AND ${alias}.rowid <= psp.max_rowid)`

export const NOT_PENDING_PURGE = notPendingPurge("messages")

export const PENDING_REPLY_CARD = `kind = 'text' AND role = 'assistant' AND json_valid(payload)
  AND json_extract(payload, '$.replyCard.status') = 'pending'
  AND json_extract(payload, '$.replyCard.deliveryPending') IS NULL`

export const VISIBLE_SESSION = "NOT EXISTS (SELECT 1 FROM session_copy_jobs WHERE destination_id = sessions.id)"
export const VISIBLE_MESSAGE = `NOT EXISTS (SELECT 1 FROM session_copy_jobs WHERE destination_id = messages.session_id) AND ${NOT_PENDING_PURGE}`
export const DIRECTORY_EPOCH_KEY = "directory_epoch"

export const AGENT_IMAGE_ROW = "kind = 'image' AND role = 'assistant'"
export const AGENT_IMAGE_ID = "CASE WHEN json_valid(payload) THEN json_extract(payload, '$.id') END"
export const NOT_NOTICE_SQL = "(payload IS NULL OR NOT (json_valid(payload) AND json_extract(payload, '$.notice') IS 1))"

// Match ECMAScript trim when deciding which tool fields to display, keeping their original whitespace for offsets.
export const SEARCH_TRIM_CHARS =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)"
const nonBlankSearchPart = (sql: string) =>
  `CASE WHEN typeof(${sql}) = 'text' AND length(CAST(trim(${sql}, ${SEARCH_TRIM_CHARS}) AS BLOB)) > 0 THEN ${sql} END`
const SEARCH_TOOL_DETAIL = "json_extract(payload, '$.detail')"
const SEARCH_TOOL_COMMAND = `CASE WHEN instr(${SEARCH_TOOL_DETAIL}, char(10)) > 0 THEN substr(${SEARCH_TOOL_DETAIL}, 1, instr(${SEARCH_TOOL_DETAIL}, char(10)) - 1) ELSE ${SEARCH_TOOL_DETAIL} END`
export const SEARCHABLE_BODY = `CASE WHEN kind = 'text' THEN text
  WHEN kind = 'tool' AND json_valid(payload) THEN CASE
    WHEN json_extract(payload, '$.id') NOT IN ('', 0) AND json_extract(payload, '$.tool') NOT IN ('', 0) THEN
      concat_ws(char(10), ${nonBlankSearchPart("json_extract(payload, '$.tool')")},
        ${nonBlankSearchPart("json_extract(payload, '$.title')")}, ${nonBlankSearchPart(SEARCH_TOOL_COMMAND)})
    ELSE '' END
  ELSE '' END`

export const PREVIEW_LOOKBACK = 20

/** A settled send record is kept this long, for a phone retrying the same clientMessageId. */
export const SEND_RECORD_DAYS = 30
/** A deleted session's tombstone is kept this long for `session.list {sinceVersion}`. */
export const TOMBSTONE_DAYS = 30
export const SYNC_TRIGGERS = [
  "sync_session_insert",
  "sync_session_update",
  "sync_session_delete",
  "sync_message_insert",
  "sync_message_update",
]
