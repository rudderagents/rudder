import { Database } from "bun:sqlite"
import { stat } from "node:fs/promises"

// Each stopped loop leaves an executor_metadata row; its protobuf field 3 is the loop's last step (agy 1.5.30).
export const LOOP_LAST_STEP_FIELD = 3
// A log without loop records (agy before 1.5.30) falls back to its last step being a finished planner response.
export const USER_INPUT_STEP = 14
export const PLANNER_RESPONSE_STEP = 15
export const ERROR_MESSAGE_STEP = 17
export const CHECKPOINT_STEP = 23
export const SYSTEM_MESSAGE_STEP = 101
export const STEP_DONE = 3
// CortexStepStatus active states: PENDING(1), RUNNING(2), GENERATING(8), WAITING(9), QUEUED(11).
export const ACTIVE_STEP_STATUSES: ReadonlySet<number> = new Set([1, 2, 8, 9, 11])

const TAIL_ERROR_SCAN_LIMIT = 64
const MIN_REASONABLE_EPOCH_SEC = 1_000_000_000
const MAX_REASONABLE_EPOCH_SEC = 10_000_000_000

export type AntigravityCheckpointInfo = {
  idx: number
  status: number
  state: "running" | "done" | "aborted"
  startedAt?: number
  tokensBefore?: number
  failedAttempts: number
}

export type AntigravityLogSummaryResult = {
  lastStep: number
  loopLast: number
  loopStopped: boolean | undefined
  mark: string
  tailErrors: number
  lastErrorIdx: number
  checkpoint?: AntigravityCheckpointInfo
  /** Active in-flight step (CHECKPOINT or PLANNER_RESPONSE) retry count from metadata field 28; 0 for DONE/terminal steps. */
  activeStepRetryCount: number
  activeStepRetryIdx: number
  /** input_tokens of the newest PLANNER_RESPONSE strictly after checkpoint.idx when available. */
  postCheckpointInputTokens?: number
  answer?: boolean
}

function readVarintAt(bytes: Uint8Array, start: number): { value: number; next: number } | undefined {
  let at = start
  let value = 0
  for (let shift = 0; shift < 49; shift += 7) {
    if (at >= bytes.length) return undefined
    const byte = bytes[at++]!
    value += (byte & 0x7f) * 2 ** shift
    if (byte < 0x80) return { value, next: at }
  }
  return undefined
}

/** A top-level varint field of a protobuf message; undefined when absent or the bytes do not parse. */
export function protoVarint(bytes: Uint8Array, field: number): number | undefined {
  let at = 0
  while (at < bytes.length) {
    const key = readVarintAt(bytes, at)
    if (!key) return undefined
    at = key.next
    const wire = key.value % 8
    const tag = Math.floor(key.value / 8)
    if (wire === 0) {
      const value = readVarintAt(bytes, at)
      if (!value) return undefined
      at = value.next
      if (tag === field) return value.value
    } else if (wire === 2) {
      const length = readVarintAt(bytes, at)
      if (!length || length.value < 0 || length.next + length.value > bytes.length) return undefined
      at = length.next + length.value
    } else if (wire === 1) {
      if (at + 8 > bytes.length) return undefined
      at += 8
    } else if (wire === 5) {
      if (at + 4 > bytes.length) return undefined
      at += 4
    } else {
      return undefined
    }
  }
  return undefined
}

/** All top-level length-delimited slices matching `field`; stops cleanly on malformed or truncated wire data. */
export function protoLengthDelimited(bytes: Uint8Array, field: number): Uint8Array[] {
  const out: Uint8Array[] = []
  let at = 0
  while (at < bytes.length) {
    const key = readVarintAt(bytes, at)
    if (!key) break
    at = key.next
    const wire = key.value % 8
    const tag = Math.floor(key.value / 8)
    if (wire === 0) {
      const value = readVarintAt(bytes, at)
      if (!value) break
      at = value.next
    } else if (wire === 2) {
      const length = readVarintAt(bytes, at)
      if (!length || length.value < 0 || length.next + length.value > bytes.length) break
      const end = length.next + length.value
      if (tag === field) out.push(bytes.subarray(length.next, end))
      at = end
    } else if (wire === 1) {
      if (at + 8 > bytes.length) break
      at += 8
    } else if (wire === 5) {
      if (at + 4 > bytes.length) break
      at += 4
    } else {
      break
    }
  }
  return out
}

export function parseStepMetadata(metadata: Uint8Array | null | undefined): {
  startedAt?: number
  inputTokens?: number
  failedAttempts: number
} {
  if (!(metadata instanceof Uint8Array) || metadata.byteLength === 0) {
    return { failedAttempts: 0 }
  }
  let startedAt: number | undefined
  const created = protoLengthDelimited(metadata, 1)[0]
  if (created) {
    const sec = protoVarint(created, 1)
    if (sec !== undefined && sec >= MIN_REASONABLE_EPOCH_SEC && sec < MAX_REASONABLE_EPOCH_SEC) {
      startedAt = sec * 1000
    }
  }
  let inputTokens: number | undefined
  const usage = protoLengthDelimited(metadata, 9)[0]
  if (usage) {
    const count = protoVarint(usage, 2)
    if (count !== undefined && count >= 0) inputTokens = count
  }
  let failedAttempts = 0
  for (const entry of protoLengthDelimited(metadata, 28)) {
    if (protoLengthDelimited(entry, 3).some((err) => err.byteLength > 0)) {
      failedAttempts += 1
    }
  }
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    failedAttempts,
  }
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function classifyCheckpointState(status: number): AntigravityCheckpointInfo["state"] {
  if (ACTIVE_STEP_STATUSES.has(status)) return "running"
  if (status === STEP_DONE) return "done"
  return "aborted"
}

/**
 * Read Antigravity's conversation SQLite DB without mutating it. agy keeps it in WAL mode and removes
 * -wal/-shm on close, so a closed file falls back to `?immutable=1` only when no -wal exists.
 */
export async function readAntigravityLogSummary(
  dbPath: string,
  start?: number,
): Promise<AntigravityLogSummaryResult | undefined> {
  for (const target of [dbPath, `file:${dbPath}?immutable=1`]) {
    let db: Database | undefined
    try {
      db = new Database(target, { readonly: true })
      if (target === dbPath) {
        db.exec("PRAGMA busy_timeout=250")
        db.exec("PRAGMA query_only=ON")
      }
      if (!db.query("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get()) return undefined
      const lastRow = db.query("SELECT max(idx) AS idx FROM steps").get() as { idx?: unknown } | null
      const last = asFiniteNumber(lastRow?.idx) ?? -1
      const hasLoopTable = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'executor_metadata'").get())
      let loopStopped: boolean | undefined
      if (hasLoopTable) {
        const metaRow = db.query("SELECT data FROM executor_metadata ORDER BY idx DESC LIMIT 1").get() as { data?: unknown } | null
        if (!(metaRow?.data instanceof Uint8Array)) loopStopped = false
        else {
          const covered = protoVarint(metaRow.data, LOOP_LAST_STEP_FIELD) ?? 0
          loopStopped = covered >= last
        }
      }
      const mark = JSON.stringify(
        db
          .query(
            "SELECT idx, status, length(step_payload), length(metadata) FROM steps WHERE COALESCE(step_type, 0) NOT IN (?, ?, ?) ORDER BY idx DESC LIMIT 3",
          )
          .values(USER_INPUT_STEP, ERROR_MESSAGE_STEP, SYSTEM_MESSAGE_STEP),
      )
      const tailRows = db
        .query("SELECT idx, step_type FROM steps ORDER BY idx DESC LIMIT ?")
        .all(TAIL_ERROR_SCAN_LIMIT) as { idx?: unknown; step_type?: unknown }[]
      let tailErrors = 0
      let lastErrorIdx = -1
      for (const row of tailRows) {
        const type = asFiniteNumber(row.step_type)
        if (type === ERROR_MESSAGE_STEP) {
          tailErrors += 1
          const idx = asFiniteNumber(row.idx)
          if (idx !== undefined && idx > lastErrorIdx) lastErrorIdx = idx
        } else if (type !== SYSTEM_MESSAGE_STEP) {
          break
        }
      }
      const cpRow = db
        .query("SELECT idx, status, metadata FROM steps WHERE step_type = ? ORDER BY idx DESC LIMIT 1")
        .get(CHECKPOINT_STEP) as { idx?: unknown; status?: unknown; metadata?: unknown } | null
      let checkpoint: AntigravityCheckpointInfo | undefined
      if (cpRow) {
        const cpIdx = asFiniteNumber(cpRow.idx)
        const cpStatus = asFiniteNumber(cpRow.status) ?? 0
        if (cpIdx !== undefined) {
          const meta = parseStepMetadata(cpRow.metadata instanceof Uint8Array ? cpRow.metadata : undefined)
          checkpoint = {
            idx: cpIdx,
            status: cpStatus,
            state: classifyCheckpointState(cpStatus),
            ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
            ...(meta.inputTokens !== undefined ? { tokensBefore: meta.inputTokens } : {}),
            failedAttempts: meta.failedAttempts,
          }
        }
      }
      const prRow = db
        .query("SELECT idx, status, metadata FROM steps WHERE step_type = ? ORDER BY idx DESC LIMIT 1")
        .get(PLANNER_RESPONSE_STEP) as { idx?: unknown; status?: unknown; metadata?: unknown } | null
      let postCheckpointInputTokens: number | undefined
      let plannerCandidate: { idx: number; status: number; failedAttempts: number } | undefined
      if (prRow) {
        const prIdx = asFiniteNumber(prRow.idx)
        const prStatus = asFiniteNumber(prRow.status) ?? 0
        if (prIdx !== undefined) {
          const prMeta = parseStepMetadata(prRow.metadata instanceof Uint8Array ? prRow.metadata : undefined)
          plannerCandidate = { idx: prIdx, status: prStatus, failedAttempts: prMeta.failedAttempts }
          if (checkpoint && prIdx > checkpoint.idx && prMeta.inputTokens !== undefined) {
            postCheckpointInputTokens = prMeta.inputTokens
          }
        }
      }
      let activeStepRetryIdx = -1
      let activeStepRetryCount = 0
      const candidates = [
        ...(checkpoint ? [{ idx: checkpoint.idx, status: checkpoint.status, failedAttempts: checkpoint.failedAttempts }] : []),
        ...(plannerCandidate ? [plannerCandidate] : []),
      ]
      for (const candidate of candidates) {
        if (!ACTIVE_STEP_STATUSES.has(candidate.status) || candidate.failedAttempts <= 0) continue
        if (candidate.idx > activeStepRetryIdx) {
          activeStepRetryIdx = candidate.idx
          activeStepRetryCount = candidate.failedAttempts
        }
      }
      let answer: boolean | undefined
      if (start !== undefined && loopStopped === undefined) {
        const step = db.query("SELECT step_type AS type, status FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1").get(start) as {
          type?: unknown
          status?: unknown
        } | null
        answer = step?.type === PLANNER_RESPONSE_STEP && step?.status === STEP_DONE
      }
      return {
        lastStep: last,
        loopLast: last,
        loopStopped,
        mark,
        tailErrors,
        lastErrorIdx,
        ...(checkpoint ? { checkpoint } : {}),
        activeStepRetryCount,
        activeStepRetryIdx,
        ...(postCheckpointInputTokens !== undefined ? { postCheckpointInputTokens } : {}),
        answer,
      }
    } catch {
      const walExists = await stat(`${dbPath}-wal`).then(() => true, () => false)
      if (target !== dbPath || walExists) return undefined
    } finally {
      db?.close()
    }
  }
  return undefined
}
