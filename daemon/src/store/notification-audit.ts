import { createHash } from "node:crypto"
import type { StoreDbContext } from "./db"

export type AuditDecision =
  | "live_alert"
  | "live_silent"
  | "fallback_alert"
  | "push_alert"
  | "push_batch_silent"
  | "absorbed_card_done"
  | "absorbed_done_cooldown"
  | "absorbed_watch_done"
  | "suppressed_pref"
  | "suppressed_done_silent"
  | "suppressed_stopped"
  | "suppressed_dedup"
  | "fallback_resolved_live"
  | "fallback_resolved_alert"
  | "fallback_resolved_superseded"
  | "fallback_resolve_failed"
  | "live_timeout_delegated"

export const AUDIBLE_DECISIONS: ReadonlySet<AuditDecision> = new Set<AuditDecision>([
  "live_alert",
  "fallback_alert",
  "push_alert",
  "fallback_resolved_alert",
])

const AUDIBLE_SQL = [...AUDIBLE_DECISIONS].map((d) => `'${d}'`).join(", ")

export const NOTIFICATION_AUDIT_MAX_ROWS = 2000
export const NOTIFICATION_AUDIT_RETENTION_MS = 7 * 24 * 60 * 60_000
const PRUNE_EVERY_WRITES = 100

export type NotificationAuditRow = {
  id: number
  created_at: number
  event_id: string | null
  session_id: string | null
  device_id: string | null
  endpoint_hash: string
  kind: string
  channel: string
  decision: AuditDecision
  reason: string
  delivery_id: string | null
  gateway_status: string | null
}

export type NotificationAuditInput = {
  createdAt?: number
  eventId?: string | null
  sessionId?: string | null
  deviceId?: string | null
  endpointKey: string
  kind: string
  channel: string
  decision: AuditDecision
  reason: string
  deliveryId?: string | null
  gatewayStatus?: string | null
}

export type DuplicateAudibleRow = {
  event_id: string
  endpoint_hash: string
  audible_count: number
  latest_at: number
}

/** First 12 hex chars of SHA-256 over a canonical physical endpoint key (never logs raw tokens). */
export function hashEndpointKey(endpointKey: string): string {
  return createHash("sha256").update(endpointKey).digest("hex").slice(0, 12)
}

/** Bounded additive audit log of notification routing decisions and duplicate-audible detections. */
export class NotificationAuditRepository {
  private writesSincePrune = 0

  constructor(private readonly ctx: Pick<StoreDbContext, "db" | "readHandle" | "transaction">) {}

  record(input: NotificationAuditInput): { id: number; duplicateAudible: boolean } {
    const now = input.createdAt ?? Date.now()
    const endpointHash = hashEndpointKey(input.endpointKey)
    const eventId = input.eventId ?? null
    const info = this.ctx.db
      .query(
        `INSERT INTO notification_audit (
          created_at, event_id, session_id, device_id, endpoint_hash,
          kind, channel, decision, reason, delivery_id, gateway_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        now,
        eventId,
        input.sessionId ?? null,
        input.deviceId ?? null,
        endpointHash,
        input.kind,
        input.channel,
        input.decision,
        input.reason.slice(0, 256),
        input.deliveryId ?? null,
        input.gatewayStatus ?? null,
      )
    const id = Number(info.lastInsertRowid)
    let duplicateAudible = false
    if (eventId && AUDIBLE_DECISIONS.has(input.decision)) {
      const row = this.ctx.db
        .query(
          `SELECT COUNT(*) AS n FROM notification_audit
           WHERE event_id = ? AND endpoint_hash = ? AND decision IN (${AUDIBLE_SQL})`,
        )
        .get(eventId, endpointHash) as { n: number } | null
      duplicateAudible = (row?.n ?? 0) > 1
    }
    this.writesSincePrune += 1
    if (this.writesSincePrune >= PRUNE_EVERY_WRITES) {
      this.writesSincePrune = 0
      this.prune(now)
    }
    return { id, duplicateAudible }
  }

  updateGatewayStatus(id: number, status: string): void {
    this.ctx.db
      .query("UPDATE notification_audit SET gateway_status = ? WHERE id = ?")
      .run(status.slice(0, 128), id)
  }

  listRecent(limit = 30): NotificationAuditRow[] {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)))
    return this.ctx
      .readHandle()
      .query("SELECT * FROM notification_audit ORDER BY id DESC LIMIT ?")
      .all(cap) as NotificationAuditRow[]
  }

  listDuplicateAudibles(limit = 30): DuplicateAudibleRow[] {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)))
    return this.ctx
      .readHandle()
      .query(
        `SELECT event_id, endpoint_hash, COUNT(*) AS audible_count, MAX(created_at) AS latest_at
         FROM notification_audit
         WHERE event_id IS NOT NULL AND decision IN (${AUDIBLE_SQL})
         GROUP BY event_id, endpoint_hash
         HAVING COUNT(*) > 1
         ORDER BY latest_at DESC
         LIMIT ?`,
      )
      .all(cap) as DuplicateAudibleRow[]
  }

  prune(nowMs = Date.now()): number {
    const cutoff = nowMs - NOTIFICATION_AUDIT_RETENTION_MS
    return this.ctx.transaction(() => {
      const aged = this.ctx.db
        .query("DELETE FROM notification_audit WHERE created_at < ?")
        .run(cutoff).changes
      const capped = this.ctx.db
        .query(
          `DELETE FROM notification_audit
           WHERE id NOT IN (SELECT id FROM notification_audit ORDER BY id DESC LIMIT ?)`,
        )
        .run(NOTIFICATION_AUDIT_MAX_ROWS).changes
      return aged + capped
    })
  }
}
