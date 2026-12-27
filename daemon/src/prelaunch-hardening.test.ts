import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileService } from "./file-service"
import { parseFrame, PROTOCOL_MIN, PROTOCOL_VERSION, UnsupportedProtocolError } from "./protocol"
import { createRelayLinkFsmState, MIN_STABLE_OPEN_MS, stepRelayLinkFsm } from "./relay/link-fsm"
import { SchemaTooNewError, Store } from "./store"

describe("rudderd pre-launch hardening", () => {
  test("new DB uses auto_vacuum=INCREMENTAL, writes immutable db_id, and refuses higher schema_epoch before DDL", () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-prelaunch-"))
    const path = join(root, "rudder.sqlite")
    try {
      const store = new Store(path)
      const vacuum = store.db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number }
      expect(vacuum.auto_vacuum).toBe(2)
      const dbId = store.getMeta("db_id")
      expect(dbId).toBeTruthy()
      store.setMeta("schema_epoch", "9")
      store.db.close()

      expect(() => new Store(path)).toThrow(SchemaTooNewError)

      const store2 = new Database(path)
      const keptId = (store2.query("SELECT value FROM meta WHERE key = 'db_id'").get() as { value: string }).value
      expect(keptId).toBe(dbId!)
      store2.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("user_version > 1 skips trigger rewrite and does not downgrade user_version", () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-future-uv-"))
    const path = join(root, "rudder.sqlite")
    try {
      let store = new Store(path)
      store.db.exec("DROP TRIGGER sync_session_update")
      store.db.exec(`
        CREATE TRIGGER sync_session_update AFTER UPDATE ON sessions
          WHEN NEW.version IS OLD.version AND (NEW.title IS NOT OLD.title) BEGIN
            UPDATE sync_counters SET value = value + 1 WHERE name = 'session_version';
        END;
      `)
      store.db.exec("PRAGMA user_version = 5")
      store.db.close()

      store = new Store(path)
      const uv = (store.db.query("PRAGMA user_version").get() as { user_version: number }).user_version
      expect(uv).toBe(5)
      const trigger = store.db
        .query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'sync_session_update'")
        .get() as { sql: string }
      expect(trigger.sql).not.toContain("NEW.parent_session_id")
      store.db.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("deleteSession, clearMessages, rewindSession, and runMaintenance clean orphaned rows", () => {
    const store = new Store(":memory:")
    try {
      const s = store.createSession({ title: "T", agent: "claude", model: "sonnet" })
      const m1 = store.insertMessage({ id: "m1", session_id: s.id, kind: "text", role: "user", text: "hi", created_at: 100 })
      const m2 = store.insertMessage({ id: "m2", session_id: s.id, kind: "text", role: "user", text: "later", created_at: 200 })
      store.db.query("INSERT INTO session_turns (id, session_id, user_message_id, sequence, revision, phase, updated_at) VALUES ('t1', ?, ?, 1, 1, 'done', 100), ('t2', ?, ?, 2, 1, 'done', 200)").run(s.id, m1.id, s.id, m2.id)
      store.db.query("INSERT INTO turn_changes (turn_id, session_id, body) VALUES ('t1', ?, '{}'), ('t2', ?, '{}')").run(s.id, s.id)
      store.db.query("INSERT INTO restart_resumes (turn_id, generation, status) VALUES ('t1', 0, 'done'), ('t2', 0, 'done')").run()
      store.db.query("INSERT INTO pending_agent_images (attachment_id, session_id, event_id, cwd) VALUES ('img1', ?, 'e1', '/tmp')").run(s.id)
      const oldAt = Date.now() - 40 * 86_400_000
      store.db.query("INSERT INTO message_sends (session_id, device_id, client_message_id, request_hash, result, queued, updated_at) VALUES (?, 'd1', 'c1', 'h', '{}', 0, ?)").run(s.id, oldAt)
      store.db.query("INSERT INTO scheduled (id, session_id, text, fire_at, status, created_at) VALUES ('sch1', ?, 'go', ?, 'sent', ?)").run(s.id, oldAt, oldAt)

      store.rewindSession(s.id, m1.seq)
      expect(store.db.query("SELECT id FROM session_turns ORDER BY id").all()).toEqual([{ id: "t1" }])
      expect(store.db.query("SELECT turn_id FROM turn_changes ORDER BY turn_id").all()).toEqual([{ turn_id: "t1" }])
      expect(store.db.query("SELECT turn_id FROM restart_resumes ORDER BY turn_id").all()).toEqual([{ turn_id: "t1" }])

      const maint = store.runMaintenance()
      expect(maint.sendsDeleted).toBe(1)
      expect(maint.scheduledDeleted).toBe(1)

      store.clearMessages(s.id)
      expect(store.db.query("SELECT COUNT(*) AS n FROM session_turns WHERE session_id = ?").get(s.id)).toEqual({ n: 0 })
      expect(store.db.query("SELECT COUNT(*) AS n FROM turn_changes WHERE session_id = ?").get(s.id)).toEqual({ n: 0 })

      store.deleteSession(s.id)
      expect(store.db.query("SELECT COUNT(*) AS n FROM pending_agent_images WHERE session_id = ?").get(s.id)).toEqual({ n: 0 })
    } finally {
      store.db.close()
    }
  })

  test("parseFrame throws UnsupportedProtocolError preserving bounded id", () => {
    try {
      parseFrame(JSON.stringify({ v: 99, id: "req-42", type: "invoke", method: "hello" }))
      throw new Error("expected throw")
    } catch (err) {
      expect(err).toBeInstanceOf(UnsupportedProtocolError)
      const typed = err as UnsupportedProtocolError
      expect(typed.id).toBe("req-42")
      expect(typed.version).toBe(99)
      expect(PROTOCOL_MIN).toBe(1)
      expect(PROTOCOL_VERSION).toBe(1)
    }
  })

  test("FileService.setAllowedBlobBases preserves default origins and replaces dynamic origins", () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-blob-allow-"))
    try {
      const files = new FileService({
        cacheDir: root,
        blobBase: "https://api.rudderagents.com",
        allowedBlobBases: ["https://static.rudderagents.com"],
      })
      const resolve = (raw: string) => (files as unknown as { resolveBlobBase(v: unknown): string }).resolveBlobBase(raw)
      files.setAllowedBlobBases(["https://relay-sg.rudderagents.com"])
      expect(resolve("https://api.rudderagents.com")).toBe("https://api.rudderagents.com")
      expect(resolve("https://static.rudderagents.com")).toBe("https://static.rudderagents.com")
      expect(resolve("https://relay-sg.rudderagents.com")).toBe("https://relay-sg.rudderagents.com")
      expect(() => resolve("https://evil.example")).toThrow(/not allowed/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("RelayLink FSM does not reset backoff on short-lived activity and stops on 4026", () => {
    const cfg = { minBackoffMs: 1_000, maxBackoffMs: 60_000, connectTimeoutMs: 15_000, pingIntervalMs: 6_000, silenceMs: 15_000 }
    const fsm = createRelayLinkFsmState(cfg)
    fsm.backoffMs = 8_000
    stepRelayLinkFsm(fsm, cfg, { type: "start", nowMs: 0 })
    stepRelayLinkFsm(fsm, cfg, { type: "socketOpen", nowMs: 100, gen: fsm.generation })
    stepRelayLinkFsm(fsm, cfg, { type: "socketActivity", nowMs: 100 + MIN_STABLE_OPEN_MS - 1, gen: fsm.generation })
    expect(fsm.backoffMs).toBe(8_000)
    stepRelayLinkFsm(fsm, cfg, { type: "socketActivity", nowMs: 100 + MIN_STABLE_OPEN_MS, gen: fsm.generation })
    expect(fsm.backoffMs).toBe(1_000)

    const effects = stepRelayLinkFsm(fsm, cfg, { type: "socketClosed", nowMs: 40_000, gen: fsm.generation, code: 4026, reason: "upgrade_required" })
    expect(fsm.state).toBe("stopped")
    expect(effects.some((e) => e.type === "scheduleRetry")).toBe(false)
  })
})
