import { randomBytes } from "node:crypto"
import { cleanDeviceName } from "../pair"
import type { StoreDbContext } from "./db"
import type { OutboxRepository } from "./outbox"
import { type DeviceRow, isMoreRecentDevice, type LiveStart, type RemovedDevice } from "./types"

const HEX_PUSH_SCOPE = /^[0-9a-fA-F]{16,64}$/

/** Repository managing paired devices, push endpoints/tokens, introduction tokens, and replay letters. */
export class DeviceRepository {
  private deviceWrites = 0
  private cachedPushScope: string | null = null
  private cachedAll: DeviceRow[] | null = null
  private cachedById: Map<string, DeviceRow> | null = null
  private cachedByKey: Map<string, DeviceRow> | null = null
  private readonly unusedWatchListeners = new Set<() => void>()

  constructor(
    private readonly ctx: Pick<StoreDbContext, "db" | "transaction" | "getMeta">,
    private readonly outbox: OutboxRepository,
  ) {}

  invalidateCache(): void {
    this.cachedAll = null
    this.cachedById = null
    this.cachedByKey = null
  }

  private ensureCache(): { all: DeviceRow[]; byId: Map<string, DeviceRow>; byKey: Map<string, DeviceRow> } {
    if (this.cachedAll && this.cachedById && this.cachedByKey) {
      return { all: this.cachedAll, byId: this.cachedById, byKey: this.cachedByKey }
    }
    const all = this.ctx.db.query("SELECT * FROM devices ORDER BY created_at ASC, rowid ASC").all() as DeviceRow[]
    const byId = new Map<string, DeviceRow>()
    const byKey = new Map<string, DeviceRow>()
    for (const row of all) {
      byId.set(row.id, row)
      byKey.set(row.session_key, row)
    }
    this.cachedAll = all
    this.cachedById = byId
    this.cachedByKey = byKey
    return { all, byId, byKey }
  }

  onUnusedWatchChange(listener: () => void): () => void {
    this.unusedWatchListeners.add(listener)
    return () => {
      this.unusedWatchListeners.delete(listener)
    }
  }

  private notifyUnusedWatchChange() {
    for (const listener of this.unusedWatchListeners) queueMicrotask(listener)
  }

  /** Moves on every write that adds or removes a device or changes its push ticket, so a reader can keep a cached list. */
  get devicesRevision(): number {
    return this.deviceWrites
  }

  putDevice(row: DeviceRow) {
    this.deviceWrites += 1
    this.invalidateCache()
    this.ctx.db
      .query(
        "INSERT INTO devices(id, session_key, name, created_at, push_token, kind, account_member_id, invited_by, device_identity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.id,
        row.session_key,
        row.name,
        row.created_at,
        row.push_token ?? null,
        row.kind ?? "phone",
        row.account_member_id ?? null,
        row.invited_by ?? null,
        row.device_identity ?? null,
      )
    if ((row.kind ?? "phone") === "watch" && row.invited_by != null && row.last_seen_at == null) {
      this.notifyUnusedWatchChange()
    }
  }

  watchesInvitedBy(phoneId: string): DeviceRow[] {
    return this.ensureCache().all.filter((row) => row.kind === "watch" && row.invited_by === phoneId)
  }

  /** Re-parents locally invited watches from a superseded phone row to its replacement before deleting the old row. */
  reparentWatchInvites(fromPhoneId: string, toPhoneId: string): number {
    const result = this.ctx.db
      .query("UPDATE devices SET invited_by = ? WHERE kind = 'watch' AND invited_by = ?")
      .run(toPhoneId, fromPhoneId)
    if (result.changes > 0) {
      this.deviceWrites += 1
      this.invalidateCache()
    }
    return result.changes
  }

  // One conditional UPDATE, so the check and the advance cannot be split by another caller.
  acceptWatchCounter(deviceId: string, n: number): boolean {
    const result = this.ctx.db
      .query("UPDATE devices SET watch_relay_n = ? WHERE id = ? AND kind = 'watch' AND watch_relay_n < ?")
      .run(n, deviceId, n)
    if (result.changes > 0) {
      const cached = this.cachedById?.get(deviceId)
      if (cached) cached.watch_relay_n = n
      return true
    }
    return false
  }

  /** Rows of `kind` that paired with `identity`: the same install-independent phone paired before. */
  devicesWithIdentity(identity: string, kind: string): DeviceRow[] {
    return this.ensureCache().all.filter((row) => row.device_identity === identity && (row.kind ?? "phone") === kind)
  }

  devicesWithAccountMember(): DeviceRow[] {
    return this.ensureCache().all.filter((row) => row.account_member_id != null)
  }

  pushWatches(): DeviceRow[] {
    return this.ensureCache().all.filter((row) => row.kind === "watch" && Boolean(row.push_token))
  }

  listDevices(): DeviceRow[] {
    return this.ensureCache().all.slice()
  }

  deviceByKind(kind: string): DeviceRow | null {
    const all = this.ensureCache().all
    for (let i = all.length - 1; i >= 0; i -= 1) {
      if (all[i]!.kind === kind) return all[i]!
    }
    return null
  }

  renameDevice(id: string, name: string) {
    const cleaned = cleanDeviceName(name, "iPhone")
    this.ctx.db.query("UPDATE devices SET name = ? WHERE id = ?").run(cleaned, id)
    const cached = this.cachedById?.get(id)
    if (cached) cached.name = cleaned
  }

  /**
   * Returns the removed row so the caller can close that device's sockets. Removing a phone removes the watches it
   * invited in the same transaction; they come back in `cascaded` so the caller closes their keys too.
   */
  deleteDevice(id: string): RemovedDevice | null {
    return this.ctx.transaction(() => {
      const row = this.deleteOneDevice(id)
      if (!row) return null
      const cascaded: DeviceRow[] = []
      if ((row.kind ?? "phone") === "phone") {
        for (const watch of this.watchesInvitedBy(row.id)) {
          const gone = this.deleteOneDevice(watch.id)
          if (gone) cascaded.push(gone)
        }
      }
      return { ...row, cascaded }
    })
  }

  private deleteOneDevice(id: string): DeviceRow | null {
    const row = (this.ctx.db.query("SELECT * FROM devices WHERE id = ?").get(id) as DeviceRow | null) ?? null
    if (row) {
      this.deviceWrites += 1
      this.invalidateCache()
      this.ctx.db.query("DELETE FROM devices WHERE id = ?").run(id)
      // Live Activity rows keep the device's session key to seal lock-screen text; nothing on disk keeps it after revoke.
      this.ctx.db.query("DELETE FROM live_activities WHERE device_key = ?").run(row.session_key)
      this.ctx.db.query("DELETE FROM live_cards WHERE device_key = ?").run(row.session_key)
      this.outbox.cancelForDevice(id)
    }
    return row
  }

  /** Invited watches never seen (no request of its own, none carried by its phone) since before `cutoff`; removed. */
  expireUnusedWatches(cutoff: number): DeviceRow[] {
    return this.ctx.transaction(() => {
      const stale = this.ctx.db
        .query("SELECT id FROM devices WHERE kind = 'watch' AND invited_by IS NOT NULL AND last_seen_at IS NULL AND created_at < ?")
        .all(cutoff) as Array<{ id: string }>
      const removed: DeviceRow[] = []
      for (const { id } of stale) {
        const row = this.deleteOneDevice(id)
        if (row) removed.push(row)
      }
      return removed
    })
  }

  nextUnusedWatchCreatedAt(): number | null {
    const row = this.ctx.db
      .query("SELECT MIN(created_at) AS min_created_at FROM devices WHERE kind = 'watch' AND invited_by IS NOT NULL AND last_seen_at IS NULL")
      .get() as { min_created_at: number | null } | null
    return row?.min_created_at ?? null
  }

  deviceById(id: string): DeviceRow | null {
    return this.ensureCache().byId.get(id) ?? null
  }

  deviceByKey(sessionKey: string): DeviceRow | null {
    return this.ensureCache().byKey.get(sessionKey) ?? null
  }

  /** Per-daemon random scope for gateway endpoint hashing so endpoints are unlinkable across computers. */
  pushScope(): string {
    if (this.cachedPushScope && HEX_PUSH_SCOPE.test(this.cachedPushScope)) return this.cachedPushScope
    const existing = this.ctx.getMeta("push_scope")
    if (existing && HEX_PUSH_SCOPE.test(existing)) {
      this.cachedPushScope = existing
      return existing
    }
    const resolved = this.ctx.transaction(() => {
      const current = this.ctx.getMeta("push_scope")
      if (current && HEX_PUSH_SCOPE.test(current)) return current
      const created = randomBytes(16).toString("hex")
      this.ctx.db
        .query("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run("push_scope", created)
      // Rotating away from a legacy non-hex scope invalidates any cached endpoints derived under it.
      if (current !== null) {
        const cleared = this.ctx.db.query("UPDATE devices SET push_endpoint = NULL WHERE push_endpoint IS NOT NULL").run()
        if (cleared.changes > 0) {
          this.deviceWrites += 1
          this.invalidateCache()
        }
      }
      return created
    })
    this.cachedPushScope = resolved
    return resolved
  }

  setDevicePushToken(sessionKey: string, token: string): DeviceRow | null {
    const changed = this.ctx.db
      .query("UPDATE devices SET push_token = ?1, push_endpoint = NULL WHERE session_key = ?2 AND push_token IS NOT ?1")
      .run(token, sessionKey)
    if (changed.changes) {
      this.deviceWrites += 1
      this.invalidateCache()
    }
    return this.deviceByKey(sessionKey)
  }

  setDevicePushPrefs(sessionKey: string, prefs: string | null) {
    const changed = this.ctx.db.query("UPDATE devices SET push_prefs = ? WHERE session_key = ?").run(prefs, sessionKey)
    if (changed.changes) this.invalidateCache()
  }

  setDeviceLiveStart(sessionKey: string, start: LiveStart | null) {
    const encoded = start ? JSON.stringify(start) : null
    const changed = this.ctx.db
      .query("UPDATE devices SET live_start = ?1 WHERE session_key = ?2 AND live_start IS NOT ?1")
      .run(encoded, sessionKey)
    if (changed.changes) {
      this.deviceWrites += 1
      this.invalidateCache()
    }
  }

  setDeviceLocale(sessionKey: string, locale: string) {
    const changed = this.ctx.db
      .query("UPDATE devices SET locale = ?1 WHERE session_key = ?2 AND locale IS NOT ?1")
      .run(locale, sessionKey)
    if (changed.changes) {
      this.deviceWrites += 1
      this.invalidateCache()
    }
  }

  setDevicePushPlatform(sessionKey: string, platform: string) {
    const changed = this.ctx.db
      .query("UPDATE devices SET push_platform = ?1 WHERE session_key = ?2 AND push_platform IS NOT ?1")
      .run(platform, sessionKey)
    if (changed.changes) {
      this.deviceWrites += 1
      this.invalidateCache()
    }
  }

  touchDevice(sessionKey: string, at = Date.now()) {
    this.ctx.db.query("UPDATE devices SET last_seen_at = ? WHERE session_key = ?").run(at, sessionKey)
    const cached = this.cachedByKey?.get(sessionKey)
    if (cached) cached.last_seen_at = at
  }

  /** Only while the row still holds `ticket`: a ticket the app registered meanwhile stays. */
  clearDevicePushToken(id: string, ticket: string): boolean {
    const cleared = this.ctx.db.query("UPDATE devices SET push_token = NULL, push_endpoint = NULL WHERE id = ? AND push_token = ?").run(id, ticket).changes > 0
    if (cleared) {
      this.deviceWrites += 1
      this.invalidateCache()
      this.outbox.cancelForDevice(id)
    }
    return cleared
  }

  /**
   * Binds `endpoint` to `deviceId` (only if it still holds `ticket`) and clears push state on any other pairing rows
   * sharing the same physical device endpoint. In `"claim"` mode `deviceId` always wins; in `"backfill"` mode the row
   * with the most recent `COALESCE(last_seen_at, created_at)` wins so startup reconciliation is order-independent.
   * Returns every superseded `DeviceRow` (still carrying its pre-clear `session_key` and `push_token`) for cleanup.
   */
  setDevicePushEndpoint(deviceId: string, ticket: string, endpoint: string, mode: "claim" | "backfill"): DeviceRow[] {
    return this.ctx.transaction(() => {
      const target = this.ctx.db
        .query("SELECT * FROM devices WHERE id = ? AND push_token = ?")
        .get(deviceId, ticket) as DeviceRow | null
      if (!target) return []

      const conflicts = this.ctx.db
        .query("SELECT * FROM devices WHERE id != ? AND push_endpoint = ?")
        .all(deviceId, endpoint) as DeviceRow[]

      if (mode === "backfill" && conflicts.length > 0) {
        const newerConflict = conflicts.some((other) => isMoreRecentDevice(other, target))
        if (newerConflict) {
          this.ctx.db
            .query("UPDATE devices SET push_token = NULL, live_start = NULL, push_endpoint = NULL WHERE id = ? AND push_token = ?")
            .run(deviceId, ticket)
          this.outbox.cancelForDevice(target.id)
          this.deviceWrites += 1
          this.invalidateCache()
          return [target]
        }
      }

      if (conflicts.length > 0) {
        this.ctx.db
          .query("UPDATE devices SET push_token = NULL, live_start = NULL, push_endpoint = NULL WHERE id != ? AND push_endpoint = ?")
          .run(deviceId, endpoint)
        for (const other of conflicts) this.outbox.cancelForDevice(other.id)
        this.deviceWrites += 1
        this.invalidateCache()
      }

      if (target.push_endpoint !== endpoint) {
        this.ctx.db
          .query("UPDATE devices SET push_endpoint = ? WHERE id = ? AND push_token = ?")
          .run(endpoint, deviceId, ticket)
        this.deviceWrites += 1
        this.invalidateCache()
      }

      return conflicts
    })
  }

  /**
   * Binds `deviceIdentity` to phone `deviceId` and clears push state on any other phone row sharing the same
   * physical identity across APNs environments. Returns superseded rows carrying pre-clear push state for cleanup.
   */
  claimDeviceIdentity(deviceId: string, deviceIdentity: string): DeviceRow[] {
    return this.ctx.transaction(() => {
      const target = this.ctx.db
        .query("SELECT * FROM devices WHERE id = ?")
        .get(deviceId) as DeviceRow | null
      if (!target || (target.kind ?? "phone") !== "phone") return []

      const conflicts = this.ctx.db
        .query(
          `SELECT * FROM devices
           WHERE id != ? AND COALESCE(kind, 'phone') = 'phone' AND device_identity = ?
             AND (push_token IS NOT NULL OR live_start IS NOT NULL OR push_endpoint IS NOT NULL)`,
        )
        .all(deviceId, deviceIdentity) as DeviceRow[]

      let changed = false
      if (target.device_identity !== deviceIdentity) {
        this.ctx.db.query("UPDATE devices SET device_identity = ? WHERE id = ?").run(deviceIdentity, deviceId)
        changed = true
      }
      if (conflicts.length > 0) {
        this.ctx.db
          .query(
            `UPDATE devices SET push_token = NULL, live_start = NULL, push_endpoint = NULL
             WHERE id != ? AND COALESCE(kind, 'phone') = 'phone' AND device_identity = ?`,
          )
          .run(deviceId, deviceIdentity)
        for (const other of conflicts) {
          this.outbox.cancelForDevice(other.id)
          this.ctx.db
            .query("UPDATE devices SET invited_by = ? WHERE kind = 'watch' AND invited_by = ?")
            .run(deviceId, other.id)
        }
        changed = true
      }
      if (changed) {
        this.deviceWrites += 1
        this.invalidateCache()
      }
      return conflicts
    })
  }

  /** Drops every pending introduction token (used on logout or account switch). */
  deleteAllIntroductionTokens(): number {
    return this.ctx.db.query("DELETE FROM introduction_tokens").run().changes
  }

  /** Drops any pending introduction tokens issued for `memberId` (used when that member is removed). */
  deleteIntroductionTokensForMember(memberId: string): number {
    return this.ctx.db.query("DELETE FROM introduction_tokens WHERE member_id = ?").run(memberId).changes
  }

  /** Whether a connect/join letter or nonce digest is still inside its replay window at `now`. */
  hasSeenLetter(hash: string, now = Date.now()): boolean {
    return this.ctx.db.query("SELECT 1 FROM seen_account_letters WHERE hash = ? AND expires_at > ?").get(hash, now) !== null
  }

  /** Persists a seen connect/join letter or nonce digest until `expiresAt`, pruning entries expired by `now`. */
  markLetterSeen(hash: string, expiresAt: number, now = Date.now()): void {
    this.ctx.transaction(() => {
      this.ctx.db.query("DELETE FROM seen_account_letters WHERE expires_at <= ?").run(now)
      if (expiresAt <= now) return
      this.ctx.db
        .query(
          `INSERT INTO seen_account_letters (hash, expires_at) VALUES (?, ?)
           ON CONFLICT(hash) DO UPDATE SET expires_at = MAX(seen_account_letters.expires_at, excluded.expires_at)`,
        )
        .run(hash, expiresAt)
    })
  }
}
