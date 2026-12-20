import type { StoreDbContext } from "./db"
import type { LiveActivityRow, LiveCardRow } from "./types"

/** Repository managing persisted Live Activity and per-computer Live Card state. */
export class LiveCardRepository {
  constructor(private readonly ctx: Pick<StoreDbContext, "db">) {}

  putLiveActivity(row: LiveActivityRow) {
    this.ctx.db
      .query(
        `INSERT INTO live_activities(session_id, activity_id, push_token, device_key, keep_seconds, locale, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           activity_id = excluded.activity_id,
           push_token = excluded.push_token,
           device_key = excluded.device_key,
           keep_seconds = excluded.keep_seconds,
           locale = excluded.locale,
           started_at = excluded.started_at`,
      )
      .run(row.session_id, row.activity_id, row.push_token, row.device_key, row.keep_seconds, row.locale, row.started_at)
  }

  liveActivity(sessionId: string): LiveActivityRow | null {
    return (this.ctx.db.query("SELECT * FROM live_activities WHERE session_id = ?").get(sessionId) as LiveActivityRow | null) ?? null
  }

  liveActivityByActivity(activityId: string): LiveActivityRow | null {
    return (this.ctx.db.query("SELECT * FROM live_activities WHERE activity_id = ?").get(activityId) as LiveActivityRow | null) ?? null
  }

  deleteLiveActivity(row: Pick<LiveActivityRow, "session_id" | "activity_id" | "push_token" | "device_key">): boolean {
    return (
      this.ctx.db
        .query("DELETE FROM live_activities WHERE session_id = ? AND activity_id = ? AND push_token = ? AND device_key = ?")
        .run(row.session_id, row.activity_id, row.push_token, row.device_key).changes === 1
    )
  }

  deleteLiveActivityByKeys(sessionId: string, activityId: string) {
    this.ctx.db.query("DELETE FROM live_activities WHERE session_id = ? OR activity_id = ?").run(sessionId, activityId)
  }

  deleteAllLiveActivities() {
    this.ctx.db.query("DELETE FROM live_activities").run()
  }

  listLiveActivities(): LiveActivityRow[] {
    return this.ctx.db.query("SELECT * FROM live_activities").all() as LiveActivityRow[]
  }

  putLiveCard(row: LiveCardRow) {
    this.ctx.db
      .query(
        `INSERT INTO live_cards(device_key, activity_id, push_token, keep_seconds, locale, started_at, focus_session, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_key) DO UPDATE SET
           activity_id = excluded.activity_id,
           push_token = excluded.push_token,
           keep_seconds = excluded.keep_seconds,
           locale = excluded.locale,
           started_at = excluded.started_at,
           focus_session = excluded.focus_session,
           state = excluded.state`,
      )
      .run(
        row.device_key,
        row.activity_id,
        row.push_token,
        row.keep_seconds,
        row.locale,
        row.started_at,
        row.focus_session,
        row.state,
      )
  }

  liveCard(deviceKey: string): LiveCardRow | null {
    return (this.ctx.db.query("SELECT * FROM live_cards WHERE device_key = ?").get(deviceKey) as LiveCardRow | null) ?? null
  }

  liveCardByActivity(activityId: string): LiveCardRow | null {
    return (this.ctx.db.query("SELECT * FROM live_cards WHERE activity_id = ?").get(activityId) as LiveCardRow | null) ?? null
  }

  /** Only while the row still holds `token`: a card the phone registered meanwhile stays. */
  noteLiveCard(deviceKey: string, token: string, focus: string | null, state: string | null) {
    this.ctx.db
      .query("UPDATE live_cards SET focus_session = ?, state = ? WHERE device_key = ? AND push_token = ?")
      .run(focus, state, deviceKey, token)
  }

  deleteLiveCard(deviceKey: string, token?: string) {
    if (token === undefined) this.ctx.db.query("DELETE FROM live_cards WHERE device_key = ?").run(deviceKey)
    else this.ctx.db.query("DELETE FROM live_cards WHERE device_key = ? AND push_token = ?").run(deviceKey, token)
  }

  listLiveCards(): LiveCardRow[] {
    return this.ctx.db.query("SELECT * FROM live_cards").all() as LiveCardRow[]
  }
}
