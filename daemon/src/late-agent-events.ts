import type { LateAgentEvent } from "./adapter/types"
import type { MessageRow, Store } from "./store"
import type { TurnExecutionIdentity } from "./turn-termination"

type Link = { projection_retired: number; identity: string; anchor_id: string; projected_count: number; sequence_ordered: number; last_sequence: number | null; last_rowid: number }

type Outcome = "patched" | "duplicate" | "quarantined"
type Batch = { timer: ReturnType<typeof setTimeout>; waiters: Array<{ eventKey: string; resolve: (outcome: Outcome) => void; reject: (error: unknown) => void }> }

export const LATE_EVENT_RETENTION_MS = 3 * 86_400_000

export class LateAgentEvents {
  private readonly pending = new Map<string, Batch>()
  private readonly flushMs: number
  private readonly now: () => number

  constructor(private readonly store: Store, private readonly publish: (row: MessageRow) => void, options: { flushMs?: number; now?: () => number } = {}) {
    this.flushMs = options.flushMs ?? 100
    this.now = options.now ?? Date.now
  }

  register(identity: TurnExecutionIdentity, taskId: string): MessageRow | null {
    const native = identity.nativeSessionId ?? ""
    return this.store.transaction(() => {
      const existing = this.store.db.query("SELECT * FROM turn_background_links WHERE agent_id = ? AND native_session_id = ? AND task_id = ?")
        .get(identity.agentId, native, taskId) as Link | null
      if (existing) {
        const anchor = this.store.getMessage(existing.anchor_id)
        return anchor
      }
      const anchor = this.store.insertMessage({ id: crypto.randomUUID(), session_id: identity.sessionId,
        role: "assistant", kind: "text", text: "", created_at: Date.now(),
        payload: JSON.stringify({ turnId: identity.turnId, nativeTaskId: taskId }) })
      this.store.db.query("INSERT INTO turn_background_links(agent_id, native_session_id, task_id, identity, anchor_id) VALUES (?, ?, ?, ?, ?)")
        .run(identity.agentId, native, taskId, JSON.stringify(identity), anchor.id)
      return anchor
    })
  }

  /** An earlier turn registered this task: its late output patches that turn's anchor. */
  knows(agentId: string, nativeSessionId: string, taskId: string): boolean {
    return this.store.db.query("SELECT 1 FROM turn_background_links WHERE agent_id = ? AND native_session_id = ? AND task_id = ?")
      .get(agentId, nativeSessionId, taskId) !== null
  }

  stage(event: LateAgentEvent): string {
    const key = event.eventId || `unidentified:${crypto.randomUUID()}`
    this.store.db.query("INSERT OR IGNORE INTO late_agent_events(agent_id, native_session_id, event_id, body, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(event.identity.agentId, event.identity.nativeSessionId ?? "", key, JSON.stringify(event), event.nativeTaskId ?? null, this.now())
    return key
  }

  accept(event: LateAgentEvent): Promise<Outcome> {
    const eventKey = this.stage(event)
    const agentId = event.identity.agentId
    const native = event.identity.nativeSessionId ?? ""
    const taskId = event.nativeTaskId ?? null
    const slot = JSON.stringify([agentId, native, taskId])
    return new Promise<Outcome>((resolve, reject) => {
      let batch = this.pending.get(slot)
      if (!batch) {
        const timer = setTimeout(() => this.flush(slot, agentId, native, taskId), this.flushMs)
        batch = { timer, waiters: [] }
        this.pending.set(slot, batch)
      }
      batch.waiters.push({ eventKey, resolve, reject })
    })
  }

  private flush(slot: string, agentId: string, native: string, taskId: string | null) {
    const batch = this.pending.get(slot)
    if (!batch) return
    this.pending.delete(slot)
    try {
      const results = this.applyBatch(agentId, native, taskId)
      for (const waiter of batch.waiters) waiter.resolve(results.get(waiter.eventKey) ?? "duplicate")
    } catch (error) {
      for (const waiter of batch.waiters) waiter.reject(error)
    }
  }

  /** One transaction folds every pending receipt of a task; the anchor is written and published once. */
  private applyBatch(agentId: string, native: string, taskId: string | null): Map<string, Outcome> {
    const results = new Map<string, Outcome>()
    let patched: MessageRow | undefined
    this.store.transaction(() => {
      const receipts = this.store.db.query(`SELECT body, rowid, event_id FROM late_agent_events WHERE agent_id = ? AND native_session_id = ?
        AND task_id IS ? AND status = 'pending' ORDER BY rowid`).all(agentId, native, taskId) as Array<{ body: string; rowid: number; event_id: string }>
      if (receipts.length === 0) return
      const link = this.store.db.query("SELECT * FROM turn_background_links WHERE agent_id = ? AND native_session_id = ? AND task_id = ?")
        .get(agentId, native, taskId ?? "") as Link | null
      const owner = link ? JSON.parse(link.identity) as TurnExecutionIdentity : undefined
      const session = owner && this.store.getSession(owner.sessionId)
      const turn = owner && this.store.getTurn(owner.turnId)
      const anchor = link && this.store.getMessage(link.anchor_id)
      let text = anchor?.text ?? ""
      let count = link?.projected_count ?? 0
      let sequenceOrdered = link?.sequence_ordered === 1
      let lastSequence = link?.last_sequence ?? null
      let lastRowid = link?.last_rowid ?? 0
      let changed = false
      for (const receipt of receipts) {
        const eventKey = receipt.event_id
        // Use the durable original body if a producer retries the event with changed data.
        const event = JSON.parse(receipt.body) as LateAgentEvent
        const reason = !event.eventId || !native ? "missing_native_identity"
          : !owner ? "unmapped_task"
          : owner.sessionId !== event.identity.sessionId || (event.identity.turnId && owner.turnId !== event.identity.turnId) ? "identity_mismatch"
          : !session || !turn || !anchor ? "removed_owner"
          : (session.generation ?? 0) !== owner.generation || event.identity.generation !== owner.generation ? "obsolete_generation"
          : link?.projection_retired ? "retention_expired"
          : undefined
        if (reason) {
          this.store.db.query("UPDATE late_agent_events SET status = 'quarantined', reason = ? WHERE agent_id = ? AND native_session_id = ? AND event_id = ?")
            .run(reason, agentId, native, eventKey)
          results.set(eventKey, "quarantined")
          continue
        }
        const sequenced = Number.isSafeInteger(event.sequence)
        const incremental = count > 0 && (sequenceOrdered
          ? sequenced && lastSequence !== null && event.sequence! > lastSequence
          : receipt.rowid > lastRowid)
        if (incremental) {
          text = event.mode === "delta" ? text + event.text : event.text
          count += 1
          lastSequence = sequenced ? event.sequence! : null
          lastRowid = Math.max(lastRowid, receipt.rowid)
        } else {
          // Only this task's receipts can affect its anchor. Rebuild on disorder or when switching ordering modes.
          const rows = this.store.db.query(`SELECT body, rowid FROM late_agent_events WHERE agent_id = ? AND native_session_id = ?
            AND task_id IS ? AND (status = 'patched' OR event_id = ?) ORDER BY rowid`)
            .all(agentId, native, taskId, eventKey) as Array<{ body: string; rowid: number }>
          const chunks = rows.map(row => JSON.parse(row.body) as LateAgentEvent)
          sequenceOrdered = chunks.every(chunk => Number.isSafeInteger(chunk.sequence))
          if (sequenceOrdered) chunks.sort((a, b) => a.sequence! - b.sequence!)
          text = chunks.reduce((body, chunk) => chunk.mode === "delta" ? body + chunk.text : chunk.text, "")
          count = chunks.length
          lastSequence = sequenceOrdered ? chunks.at(-1)!.sequence! : null
          lastRowid = rows.at(-1)!.rowid
        }
        this.store.db.query("UPDATE late_agent_events SET status = 'patched' WHERE agent_id = ? AND native_session_id = ? AND event_id = ?")
          .run(agentId, native, eventKey)
        results.set(eventKey, "patched")
        changed = true
      }
      if (!changed) return
      patched = this.store.insertMessage({ ...anchor!, text })
      this.store.db.query(`UPDATE turn_background_links SET projected_count = ?, sequence_ordered = ?, last_sequence = ?, last_rowid = ?
        WHERE agent_id = ? AND native_session_id = ? AND task_id = ?`)
        .run(count, sequenceOrdered ? 1 : 0, lastSequence, lastRowid, agentId, native, taskId ?? "")
    })
    if (patched) this.publish(patched)
    return results
  }

  async recover() {
    const tasks = this.store.db.query("SELECT DISTINCT agent_id, native_session_id, task_id FROM late_agent_events WHERE status = 'pending'")
      .all() as Array<{ agent_id: string; native_session_id: string; task_id: string | null }>
    for (const task of tasks) this.applyBatch(task.agent_id, task.native_session_id, task.task_id)
  }

  /** Settled rows go only when their whole task is idle: a rebuild needs every sibling chunk. */
  prune(now = this.now()): number {
    const cutoff = now - LATE_EVENT_RETENTION_MS
    const expired = `(SELECT MAX(t.created_at) FROM late_agent_events t
      WHERE t.agent_id = r.agent_id AND t.native_session_id = r.native_session_id AND t.task_id IS r.task_id) < ?
      AND NOT EXISTS (SELECT 1 FROM late_agent_events t
      WHERE t.agent_id = r.agent_id AND t.native_session_id = r.native_session_id AND t.task_id IS r.task_id AND t.status = 'pending')`
    return this.store.transaction(() => {
      this.store.db.query(`UPDATE turn_background_links SET projection_retired = 1
        WHERE (agent_id, native_session_id, task_id) IN (
          SELECT r.agent_id, r.native_session_id, r.task_id FROM late_agent_events r
          WHERE r.status = 'patched' AND ${expired}
        )`).run(cutoff)
      return this.store.db.query(`DELETE FROM late_agent_events AS r
        WHERE r.status IN ('patched', 'quarantined') AND ${expired}`).run(cutoff).changes
    })
  }
}
