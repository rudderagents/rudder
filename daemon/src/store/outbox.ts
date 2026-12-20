import type { StoreDbContext } from "./db"

export type PushOutboxStatus = "pending" | "delivered" | "cancelled" | "dead"

export type PushOutboxRow = {
  delivery_id: string
  device_id: string
  session_id: string | null
  kind: string
  payload_json: string
  collapse_id: string | null
  status: PushOutboxStatus
  attempts: number
  next_attempt_at: number
  expires_at: number
  created_at: number
  updated_at: number
  last_error: string | null
}

export type OutboxEnqueueInput = {
  deliveryId: string
  deviceId: string
  sessionId?: string | null
  kind: string
  payloadJson: string
  collapseId?: string | null
  nowMs?: number
  expiresAt?: number
  nextAttemptAt?: number
}

export type OutboxMetrics = {
  pending: number
  delivered: number
  cancelled: number
  dead: number
}

export const OUTBOX_DEFAULT_TTL_MS = 30 * 60_000
export const OUTBOX_SETTLED_RETENTION_MS = 7 * 24 * 60 * 60_000

/** Persistent outbox repository backing idempotent push delivery and restart recovery. */
export class OutboxRepository {
  constructor(private readonly ctx: Pick<StoreDbContext, "db" | "readHandle" | "transaction">) {}

  enqueue(input: OutboxEnqueueInput): boolean {
    const now = input.nowMs ?? Date.now()
    const nextAttemptAt = input.nextAttemptAt ?? now
    const expiresAt = input.expiresAt ?? now + OUTBOX_DEFAULT_TTL_MS
    const info = this.ctx.db
      .query(
        `INSERT OR IGNORE INTO push_outbox (
          delivery_id, device_id, session_id, kind, payload_json, collapse_id,
          status, attempts, next_attempt_at, expires_at, created_at, updated_at, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.deliveryId,
        input.deviceId,
        input.sessionId ?? null,
        input.kind,
        input.payloadJson,
        input.collapseId ?? null,
        nextAttemptAt,
        expiresAt,
        now,
        now,
      )
    return info.changes > 0
  }

  get(deliveryId: string): PushOutboxRow | null {
    return (
      (this.ctx.db.query("SELECT * FROM push_outbox WHERE delivery_id = ?").get(deliveryId) as PushOutboxRow | null) ?? null
    )
  }

  listDue(nowMs = Date.now(), limit = 50, options: { ignoreBackoff?: boolean } = {}): PushOutboxRow[] {
    const cap = Math.max(1, Math.min(500, Math.floor(limit)))
    if (options.ignoreBackoff) {
      return this.ctx
        .readHandle()
        .query(
          `SELECT * FROM push_outbox
           WHERE status = 'pending' AND expires_at > ?
           ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?`,
        )
        .all(nowMs, cap) as PushOutboxRow[]
    }
    return this.ctx
      .readHandle()
      .query(
        `SELECT * FROM push_outbox
         WHERE status = 'pending' AND next_attempt_at <= ? AND expires_at > ?
         ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?`,
      )
      .all(nowMs, nowMs, cap) as PushOutboxRow[]
  }

  nextDueAt(nowMs = Date.now(), excludeIds?: ReadonlyArray<string>): number | null {
    if (!excludeIds || excludeIds.length === 0) {
      const row = this.ctx
        .readHandle()
        .query(
          `SELECT MIN(next_attempt_at) AS at FROM push_outbox
           WHERE status = 'pending' AND expires_at > ?`,
        )
        .get(nowMs) as { at: number | null } | null
      return row?.at ?? null
    }
    const row = this.ctx
      .readHandle()
      .query(
        `SELECT MIN(next_attempt_at) AS at FROM push_outbox
         WHERE status = 'pending' AND expires_at > ?
           AND delivery_id NOT IN (SELECT value FROM json_each(?))`,
      )
      .get(nowMs, JSON.stringify(excludeIds)) as { at: number | null } | null
    return row?.at ?? null
  }

  markDelivered(deliveryId: string, nowMs = Date.now()): boolean {
    const info = this.ctx.db
      .query(
        `UPDATE push_outbox
         SET status = 'delivered', updated_at = ?, last_error = NULL
         WHERE delivery_id = ? AND status = 'pending'`,
      )
      .run(nowMs, deliveryId)
    return info.changes > 0
  }

  markFailed(
    deliveryId: string,
    nextAttemptAt: number,
    lastError: string,
    maxAttempts = 20,
    nowMs = Date.now(),
  ): PushOutboxStatus {
    return this.ctx.transaction(() => {
      const row = this.ctx.db
        .query("SELECT status, attempts FROM push_outbox WHERE delivery_id = ?")
        .get(deliveryId) as { status: PushOutboxStatus; attempts: number } | null
      if (!row) return "dead"
      if (row.status !== "pending") return row.status
      const attempts = row.attempts + 1
      const status: PushOutboxStatus = attempts >= Math.max(1, maxAttempts) ? "dead" : "pending"
      this.ctx.db
        .query(
          `UPDATE push_outbox
           SET status = ?, attempts = ?, next_attempt_at = ?, updated_at = ?, last_error = ?
           WHERE delivery_id = ? AND status = 'pending'`,
        )
        .run(status, attempts, nextAttemptAt, nowMs, lastError.slice(0, 512), deliveryId)
      return status
    })
  }

  cancelById(deliveryId: string, nowMs = Date.now()): boolean {
    const info = this.ctx.db
      .query(
        `UPDATE push_outbox
         SET status = 'cancelled', updated_at = ?
         WHERE delivery_id = ? AND status = 'pending'`,
      )
      .run(nowMs, deliveryId)
    return info.changes > 0
  }

  cancelForSession(sessionId: string, nowMs = Date.now()): number {
    const info = this.ctx.db
      .query(
        `UPDATE push_outbox
         SET status = 'cancelled', updated_at = ?
         WHERE session_id = ? AND status = 'pending'`,
      )
      .run(nowMs, sessionId)
    return info.changes
  }

  cancelForDevice(deviceId: string, nowMs = Date.now()): number {
    const info = this.ctx.db
      .query(
        `UPDATE push_outbox
         SET status = 'cancelled', updated_at = ?
         WHERE device_id = ? AND status = 'pending'`,
      )
      .run(nowMs, deviceId)
    return info.changes
  }

  pruneOld(nowMs = Date.now(), settledRetentionMs = OUTBOX_SETTLED_RETENTION_MS): number {
    return this.ctx.transaction(() => {
      this.ctx.db
        .query(
          `UPDATE push_outbox
           SET status = 'dead', updated_at = ?
           WHERE status = 'pending' AND expires_at <= ?`,
        )
        .run(nowMs, nowMs)
      const cutoff = nowMs - Math.max(0, settledRetentionMs)
      return this.ctx.db
        .query(
          `DELETE FROM push_outbox
           WHERE status IN ('delivered', 'cancelled', 'dead') AND updated_at <= ?`,
        )
        .run(cutoff).changes
    })
  }

  metrics(): OutboxMetrics {
    const rows = this.ctx
      .readHandle()
      .query("SELECT status, COUNT(*) AS n FROM push_outbox GROUP BY status")
      .all() as Array<{ status: PushOutboxStatus; n: number }>
    const out: OutboxMetrics = { pending: 0, delivered: 0, cancelled: 0, dead: 0 }
    for (const row of rows) {
      if (row.status in out) out[row.status] = row.n
    }
    return out
  }
}
