import { describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { createFakeAdapter } from "./adapter/fake"
import { RESUME_PROMPT, SessionService } from "./session-service"
import { messagePublic, NOTICE_PAYLOAD, previewText, SchemaTooNewError, sessionPublic, Store, type MessageRow } from "./store"

function message(sessionId: string, overrides: Partial<MessageRow> = {}) {
  return {
    id: crypto.randomUUID(),
    session_id: sessionId,
    kind: "text",
    role: "assistant",
    text: "x",
    created_at: 1,
    ...overrides,
  }
}

// A database from before r64 sync had no triggers; they name every column, so a column cannot go while they exist.
function dropTriggers(db: Database) {
  for (const row of db.query("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>) {
    db.exec(`DROP TRIGGER ${row.name}`)
  }
}

test("lastPromptSeq seeks past a 100k assistant tail in an upgraded database", () => {
  const directory = mkdtempSync(join(tmpdir(), "rudder-prompt-index-"))
  const path = join(directory, "old.sqlite")
  let store = new Store(path)
  try {
    store.db.exec("DROP INDEX IF EXISTS messages_user_prompt_seq")
    const id = store.createSession().id
    const other = store.createSession().id
    store.insertMessage(message(id, { role: "user", text: "prompt" }))
    store.insertMessage(message(other, { role: "user", kind: "error" }))
    store.db.query(`WITH RECURSIVE tail(n) AS (SELECT 2 UNION ALL SELECT n + 1 FROM tail WHERE n <= 100000)
      INSERT INTO messages(id, session_id, seq, kind, role, text, created_at)
      SELECT 'tail-' || n, ?1, n, CASE WHEN n = 100001 THEN 'error' ELSE 'text' END,
        CASE WHEN n = 100001 THEN 'user' ELSE 'assistant' END, 'tail', 1 FROM tail`).run(id)
    store.db.close()
    store = new Store(path)
    expect(store.lastPromptSeq(id)).toBe(1)
    expect(store.lastPromptSeq(other)).toBeNull()
    const plan = store.db.query(`EXPLAIN QUERY PLAN SELECT MAX(seq) AS seq
      FROM messages WHERE session_id = ? AND role = 'user' AND kind != 'error'`).all(id)
    expect(JSON.stringify(plan)).toContain("messages_user_prompt_seq")
    store.rewindSession(id, 1)
    expect(store.lastPromptSeq(id)).toBe(1)
    store.clearMessages(id)
    expect(store.lastPromptSeq(id)).toBeNull()
  } finally {
    store.db.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)

describe("store writes", () => {
  test("the sample session's first message carries copy, and the session is named by its first message", () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const session = store.listSessions()[0]!
    expect(session.auto_title).toBe(1)
    const row = messagePublic(store.listMessages(session.id)[0]!) as { text: string; copy?: unknown }
    expect(row.text).toBe("Rudder 已就绪。发送一条消息即可开始。")
    expect(row.copy).toEqual({ code: "welcome", text: "Rudder 已就绪。发送一条消息即可开始。" })
    // Second review: the placeholder title rides as copy, so a non-Chinese phone does not open on 「示例会话」.
    expect(sessionPublic(session).titleCopy).toEqual({ code: "demo_title", text: "示例会话" })
    const renamed = store.patchSession(session.id, { title: "mine" })!
    expect(renamed.auto_title).toBe(0)
    expect(sessionPublic(renamed).titleCopy).toBeUndefined()
  })

  test("revoking a device also deletes the Live Activity rows that hold its key", () => {
    const store = new Store(":memory:")
    const keep = { id: "a", session_key: "k".repeat(64), name: "A", created_at: 1, push_token: null }
    const gone = { id: "b", session_key: "g".repeat(64), name: "B", created_at: 2, push_token: null }
    store.putDevice(keep)
    store.putDevice(gone)
    const live = (sessionId: string, deviceKey: string) => ({
      session_id: sessionId,
      activity_id: `act-${sessionId}`,
      push_token: "aa",
      device_key: deviceKey,
      keep_seconds: 0,
      locale: "zh",
      started_at: 1,
    })
    store.putLiveActivity(live("s1", gone.session_key))
    store.putLiveActivity(live("s2", keep.session_key))
    store.putLiveActivity(live("s3", gone.session_key))
    expect(store.deleteDevice("b")?.id).toBe("b")
    expect(store.listLiveActivities().map((row) => row.session_id)).toEqual(["s2"])
  })

  test("pragmas favour WAL throughput and wait on a locked database", () => {
    const store = new Store(":memory:")
    expect(store.db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 1 })
    expect(store.db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 2000 })
  })

  test("an upsert keeps the first created_at", () => {
    const store = new Store(":memory:")
    const row = message("s", { created_at: 100 })
    store.insertMessage(row)
    store.insertMessage({ ...row, text: "more", created_at: 200 })
    expect(store.getMessage(row.id)).toMatchObject({ text: "more", created_at: 100 })
  })

  test("re-upserting an existing message leaves the session row alone", () => {
    const store = new Store(":memory:")
    const session = store.createSession()
    const row = message(session.id)
    store.insertMessage(row)
    store.db.query("UPDATE sessions SET updated_at = 5 WHERE id = ?").run(session.id)
    store.insertMessage({ ...row, text: "patched" })
    expect(store.getSession(session.id)).toMatchObject({ updated_at: 5, last_seq: 1 })
  })

  test("pin and archive keep updated_at; a rename in the same patch still refreshes it", () => {
    const store = new Store(":memory:")
    const session = store.createSession({ title: "keep" })
    store.db.query("UPDATE sessions SET updated_at = 5 WHERE id = ?").run(session.id)
    expect(store.patchSession(session.id, { pinned: true })).toMatchObject({ updated_at: 5, pinned: 1 })
    expect(store.patchSession(session.id, { archived: true })).toMatchObject({ updated_at: 5, archived: 1 })
    expect(store.patchSession(session.id, { pinned: false, unread: true })).toMatchObject({ updated_at: 5, pinned: 0, marked_unread: 1 })
    const renamed = store.patchSession(session.id, { title: "renamed", archived: false })
    expect(renamed).toMatchObject({ title: "renamed", archived: 0 })
    expect(renamed!.updated_at).toBeGreaterThan(5)
    const other = store.createSession()
    store.db.query("UPDATE sessions SET updated_at = 5 WHERE id = ?").run(other.id)
    expect(store.patchSession(other.id)!.updated_at).toBeGreaterThan(5)
  })

  test("a message id cannot move to another session", () => {
    const store = new Store(":memory:")
    const row = message("a", { text: "mine" })
    store.insertMessage(row)
    expect(() => store.insertMessage({ ...row, session_id: "b", text: "stolen" })).toThrow()
    expect(store.getMessage(row.id)).toMatchObject({ session_id: "a", text: "mine" })
    expect(store.listMessages("b")).toHaveLength(0)
  })

  test("fork is all or nothing", async () => {
    const store = new Store(":memory:")
    const source = store.createSession({ title: "src" })
    for (let i = 0; i < 3; i++) store.insertMessage(message(source.id))
    const insert = store.insertMessage.bind(store)
    let calls = 0
    store.insertMessage = (row) => {
      calls += 1
      if (calls === 2) throw new Error("disk full")
      return insert(row)
    }
    await expect(store.forkSession(source.id)).rejects.toThrow("disk full")
    expect(store.listSessions()).toHaveLength(1)
    expect(store.db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 3 })
  })

  test("delete, clear and rewind run in one transaction each", () => {
    const store = new Store(":memory:")
    const session = store.createSession()
    for (let i = 0; i < 3; i++) store.insertMessage(message(session.id))
    const seen: boolean[] = []
    const original = store.db.query.bind(store.db)
    ;(store.db as { query: typeof store.db.query }).query = ((sql: string) => {
      if (/^\s*(DELETE|UPDATE)/i.test(sql)) seen.push(store.db.inTransaction)
      return original(sql)
    }) as typeof store.db.query
    store.rewindSession(session.id, 2)
    store.clearMessages(session.id)
    store.deleteSession(session.id)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every(Boolean)).toBe(true)
  })
})

describe("batched message removal", () => {
  function fill(store: Store, sessionId: string, rows: number) {
    store.transaction(() => {
      for (let i = 0; i < rows; i++) store.insertMessage(message(sessionId))
    })
  }
  const count = (store: Store, id: string) =>
    (store.db.query("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?").get(id) as { n: number }).n

  test("purgeMessagesYieldsBetweenBatches", async () => {
    const store = new Store(":memory:")
    const session = store.createSession()
    fill(store, session.id, 20_000)
    let yields = 0
    const deleted = await store.purgeMessages(session.id, 0, { yieldControl: async () => { yields++ } })
    expect(deleted).toBe(20_000)
    expect(yields).toBeGreaterThan(1)
    expect(count(store, session.id)).toBe(0)
  })

  test("purgeMessages with afterSeq keeps the head", async () => {
    const store = new Store(":memory:")
    const session = store.createSession()
    fill(store, session.id, 500)
    expect(await store.purgeMessages(session.id, 100)).toBe(400)
    expect(count(store, session.id)).toBe(100)
  })

  test("anInterruptedDeleteIsFinishedAtStartup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-purge-"))
    try {
      const path = join(dir, "db.sqlite")
      const first = new Store(path)
      const session = first.createSession()
      fill(first, session.id, 50)
      first.db.query("DELETE FROM sessions WHERE id = ?").run(session.id)
      first.db.close()
      const reopened = new Store(path)
      expect(count(reopened, session.id)).toBe(50)
      await reopened.purgeOrphanMessages()
      expect(count(reopened, session.id)).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("list and get queries", () => {
  test("scheduled counts come from one grouped query on an index", async () => {
    const store = new Store(":memory:")
    const a = store.createSession()
    const b = store.createSession()
    for (let i = 0; i < 2; i++) store.insertScheduled({ id: crypto.randomUUID(), session_id: a.id, text: "t", fire_at: Date.now() + 60_000 })
    const done = store.insertScheduled({ id: crypto.randomUUID(), session_id: b.id, text: "t", fire_at: Date.now() + 60_000 })
    store.claimScheduled(done.id, "cancelled")
    expect(store.pendingScheduledCounts()).toEqual(new Map([[a.id, 2]]))
    const plan = JSON.stringify(
      store.db.query("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM scheduled WHERE session_id = ? AND status = 'pending'").all("x"),
    )
    expect(plan).toContain("scheduled_session_status")

    const service = new SessionService(store, createFakeAdapter(), () => {})
    let perSession = 0
    const count = store.scheduledCount.bind(store)
    store.scheduledCount = (id) => {
      perSession += 1
      return count(id)
    }
    const listed = await service.invoke("session.list", {}, "l")
    const sessions = (listed.result as { sessions: Array<{ id: string; scheduledCount: number }> }).sessions
    expect(sessions.find((session) => session.id === a.id)?.scheduledCount).toBe(2)
    expect(sessions.find((session) => session.id === b.id)?.scheduledCount).toBe(0)
    expect(perSession).toBe(0)
  })

  test("session.get pages the newest 80 and probes for more without loading the rest", async () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const exact = store.createSession()
    const over = store.createSession()
    for (let i = 0; i < 80; i++) store.insertMessage(message(exact.id))
    for (let i = 0; i < 81; i++) store.insertMessage(message(over.id))
    const list = store.listMessages.bind(store)
    let unbounded = 0
    store.listMessages = (id, options = {}) => {
      if (options.limit === undefined) unbounded += 1
      return list(id, options)
    }
    const a = (await service.invoke("session.get", { id: exact.id }, "a")).result as { messages: unknown[]; hasMore: boolean }
    const b = (await service.invoke("session.get", { id: over.id }, "b")).result as { messages: unknown[]; hasMore: boolean }
    expect([a.messages.length, a.hasMore]).toEqual([80, false])
    expect([b.messages.length, b.hasMore]).toEqual([80, true])
    expect(unbounded).toBe(0)
  })
})

describe("list preview", () => {
  test("previewText strips Markdown marks into one capped line", () => {
    expect(previewText("## Plan\n\n**Bold** and `code`  here")).toBe("Plan Bold and code here")
    expect(previewText("- [x] done\n- second\n1. third\n> quoted")).toBe("done second third quoted")
    expect(previewText("| file | lines |\n| --- | ---: |\n| a.ts | 12 |")).toBe("file lines a.ts 12")
    expect(previewText("see [the docs](https://x.dev) and ![img](a.png)\n---\n```ts\nconst a = 1\n```")).toBe(
      "see the docs and img const a = 1",
    )
    expect(previewText("an *emphasis* in __init__ and snake_case_name, 2 * 3 * 4")).toBe(
      "an emphasis in __init__ and snake_case_name, 2 * 3 * 4",
    )
    expect(previewText("  \n```\n\n```\n  ")).toBe("")
    const long = "字".repeat(130)
    expect(previewText(long)).toBe(`${"字".repeat(120)}…`)
    expect(Array.from(previewText("😀".repeat(200)))).toHaveLength(121)
  })

  test("the newest user or assistant text row is the preview; other rows and older blocks leave it", () => {
    const store = new Store(":memory:")
    const session = store.createSession()
    const preview = () => sessionPublic(store.getSession(session.id)!).preview
    expect(preview()).toBeNull()

    store.insertMessage(message(session.id, { role: "user", text: "run **ls**", created_at: 10 }))
    expect(preview()).toEqual({ role: "user", text: "run ls", createdAt: 10 })

    const block = message(session.id, { text: "Here", created_at: 20 })
    store.insertMessage(block)
    store.insertMessage({ ...block, text: "Here are the files:" })
    expect(preview()).toEqual({ role: "assistant", text: "Here are the files:", createdAt: 20 })

    store.insertMessage(message(session.id, { kind: "tool", text: "Bash: ls" }))
    store.insertMessage(message(session.id, { kind: "error", text: "Error: boom" }))
    store.insertMessage(message(session.id, { text: "```\n```" }))
    expect(preview()?.text).toBe("Here are the files:")

    const later = message(session.id, { text: "Done.", created_at: 30 })
    store.insertMessage(later)
    store.insertMessage({ ...block, text: "Here are the files: a, b" })
    expect(preview()?.text).toBe("Done.")
  })

  test("a notice Rudder wrote itself (Cancelled.) never becomes the preview", () => {
    const store = new Store(":memory:")
    const session = store.createSession()
    store.insertMessage(message(session.id, { role: "user", text: "run ls" }))
    store.insertMessage(message(session.id, { text: "Cancelled.", payload: NOTICE_PAYLOAD }))
    expect(sessionPublic(store.getSession(session.id)!).preview).toMatchObject({ role: "user", text: "run ls" })
    store.rewindSession(session.id, 2)
    expect(sessionPublic(store.getSession(session.id)!).preview).toMatchObject({ role: "user", text: "run ls" })
  })

  test("rewind and clear recompute the preview, fork copies it", async () => {
    const store = new Store(":memory:")
    const session = store.createSession()
    store.insertMessage(message(session.id, { role: "user", text: "first" }))
    store.insertMessage(message(session.id, { text: "reply one" }))
    store.insertMessage(message(session.id, { kind: "tool", text: "Bash: ls" }))
    store.insertMessage(message(session.id, { role: "user", text: "second" }))
    const fork = (await store.forkSession(session.id))!
    expect(sessionPublic(fork).preview?.text).toBe("second")

    store.rewindSession(session.id, 3)
    expect(sessionPublic(store.getSession(session.id)!).preview).toMatchObject({ role: "assistant", text: "reply one" })
    store.clearMessages(session.id)
    expect(sessionPublic(store.getSession(session.id)!).preview).toBeNull()
  })

  test("a database from before the preview columns is backfilled once on open", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-preview-"))
    try {
      const path = join(dir, "rudder.db")
      const old = new Store(path)
      const session = old.createSession()
      old.insertMessage(message(session.id, { role: "user", text: "# hello" }))
      old.insertMessage(message(session.id, { kind: "tool", text: "Bash: ls" }))
      dropTriggers(old.db)
      for (const column of ["preview_role", "preview_text", "preview_at", "preview_seq"]) {
        old.db.exec(`ALTER TABLE sessions DROP COLUMN ${column}`)
      }
      old.db.close()
      const reopened = new Store(path)
      expect(sessionPublic(reopened.getSession(session.id)!).preview).toMatchObject({ role: "user", text: "hello" })
      reopened.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("session.list reads previews from the session rows, not the messages", async () => {
    const store = new Store(":memory:")
    for (let i = 0; i < 3; i++) {
      const session = store.createSession()
      store.insertMessage(message(session.id, { text: `reply ${i}` }))
    }
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const seen: string[] = []
    const original = store.db.query.bind(store.db)
    ;(store.db as { query: typeof store.db.query }).query = ((sql: string) => {
      seen.push(sql)
      return original(sql)
    }) as typeof store.db.query
    const listed = await service.invoke("session.list", {}, "l")
    const sessions = (listed.result as { sessions: Array<{ preview: { text: string } | null }> }).sessions
    expect(sessions.map((session) => session.preview?.text).sort()).toEqual(["reply 0", "reply 1", "reply 2"])
    expect(seen.some((sql) => /FROM messages/i.test(sql))).toBe(false)
  })
})

describe("send records", () => {
  const identity = (clientMessageId: string) => ({
    sessionId: "s", deviceId: "d", clientMessageId, requestHash: "h",
  })

  test("a start reads only queued records, through the partial index, and drops settled ones past 30 days", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-sends-"))
    const path = join(dir, "rudder.db")
    try {
      const store = new Store(path)
      store.putSend(identity("a"), { ok: true, queued: { id: "q1", sessionId: "s", text: "wait", attachmentIds: [] } })
      store.putSend(identity("b"), { ok: true, message: { id: "m" } })
      store.putSend(identity("c"), { ok: true, queued: { id: "q2", sessionId: "s", text: "then sent", attachmentIds: [] } })
      store.putSend(identity("c"), { ok: true, message: { id: "m2" } })
      store.putSend(identity("old-queued"), { ok: true, queued: { id: "q3", sessionId: "s", text: "old", attachmentIds: [] } })
      expect(store.listQueuedSends().map((row) => row.client_message_id)).toEqual(["a", "old-queued"])

      const db = new Database(path)
      const plan = db.query("EXPLAIN QUERY PLAN SELECT * FROM message_sends WHERE queued = 1 ORDER BY rowid").all() as Array<{ detail: string }>
      expect(plan.map((row) => row.detail).join(" ")).toContain("message_sends_queued")
      const old = Date.now() - 31 * 86_400_000
      db.query("UPDATE message_sends SET updated_at = ? WHERE client_message_id IN ('b', 'old-queued')").run(old)
      db.close()

      const reopened = new Store(path)
      expect(reopened.getSend(identity("b"))).toBeNull()
      expect(reopened.getSend(identity("c"))).not.toBeNull()
      // A queued record is kept whatever its age: the queue still holds it.
      expect(reopened.listQueuedSends().map((row) => row.client_message_id)).toEqual(["a", "old-queued"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("deleteUncertainSend removes only matching uncertain receipts", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-sends-"))
    const path = join(dir, "rudder.db")
    try {
      const store = new Store(path)
      const uncertain = identity("u")
      const settled = identity("m")
      store.putSend(uncertain, { ok: false, uncertain: true, clientMessageId: "u" })
      store.putSend(settled, { ok: true, message: { id: "m" } })

      expect(store.deleteUncertainSend({ ...uncertain, requestHash: "wrong" })).toBe(false)
      expect(store.getSend(uncertain)).not.toBeNull()

      expect(store.deleteUncertainSend(settled)).toBe(false)
      expect(store.getSend(settled)).not.toBeNull()

      expect(store.deleteUncertainSend(uncertain)).toBe(true)
      expect(store.getSend(uncertain)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("an older database gets the columns filled from its results", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-sends-"))
    const path = join(dir, "rudder.db")
    try {
      const db = new Database(path)
      db.exec(`CREATE TABLE message_sends (
        session_id TEXT NOT NULL, device_id TEXT NOT NULL, client_message_id TEXT NOT NULL,
        request_hash TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (session_id, device_id, client_message_id))`)
      const insert = db.query("INSERT INTO message_sends VALUES ('s', 'd', ?, 'h', ?)")
      insert.run("queued", JSON.stringify({ ok: true, queued: { id: "q" } }))
      insert.run("done", JSON.stringify({ ok: true }))
      db.close()
      const store = new Store(path)
      expect(store.listQueuedSends().map((row) => row.client_message_id)).toEqual(["queued"])
      expect(store.getSend(identity("done"))).not.toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("messagePublic", () => {
  const row = (kind: string, role: string, payload: string | null): MessageRow => ({
    id: "m1",
    session_id: "s1",
    seq: 1,
    kind,
    role,
    text: "hi",
    payload,
    created_at: 1,
  })

  test("parses a payload once and reads every field from it", () => {
    const parse = spyOn(JSON, "parse")
    try {
      const steered = messagePublic(
        row("text", "user", JSON.stringify({ clientMessageId: "c1", turnId: "t1", origin: "relay", steer: "read", readAt: 5, attachments: [{ id: "a", name: "x.png", bytes: 3 }] })),
      )
      expect(parse).toHaveBeenCalledTimes(1)
      expect(steered.clientMessageId).toBe("c1")
      expect(steered.turnId).toBe("t1")
      expect(steered.origin).toBe("relay")
      expect(steered.steer).toEqual({ state: "read", readAt: 5 })
      expect(steered.attachments).toEqual([{ id: "a", name: "x.png", bytes: 3 }])
      parse.mockClear()
      const tool = messagePublic(row("tool", "agent", JSON.stringify({ id: "t", tool: "Bash", status: "running", clientMessageId: "c2" })))
      expect(parse).toHaveBeenCalledTimes(1)
      expect(tool.tool?.tool).toBe("Bash")
      expect(tool.clientMessageId).toBe("c2")
      expect(tool.steer).toBeUndefined()
    } finally {
      parse.mockRestore()
    }
  })

  test("a broken payload reads as absent, except on rows rudderd writes itself", () => {
    const tool = messagePublic(row("tool", "agent", "{nope"))
    expect(tool.tool).toBeUndefined()
    expect(tool.clientMessageId).toBeUndefined()
    expect(messagePublic(row("text", "user", "null")).steer).toBeUndefined()
    expect(messagePublic(row("permission", "agent", null)).permission).toBeUndefined()
    expect(() => messagePublic(row("compaction", "system", "{nope"))).toThrow("invalid compaction message payload")
    expect(() => messagePublic(row("error", "agent", "{nope"))).toThrow("invalid error message payload")
    expect(messagePublic(row("error", "agent", JSON.stringify({ error: { code: "usage_limit" } }))).error).toEqual({ code: "usage_limit" })
  })
})


test("late inbox migrates task indexes and projection checkpoints idempotently", () => {
  const root = mkdtempSync(join(tmpdir(), "rudder-late-migration-"))
  const path = join(root, "store.sqlite")
  let store = new Store(path)
  try {
    // Build a pre-projection schema even when the test starts on the new implementation.
    for (const row of store.db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'late_agent_events'").all() as Array<{ name: string }>) {
      if (!row.name.startsWith("sqlite_autoindex")) store.db.exec(`DROP INDEX ${row.name}`)
    }
    for (const [table, names] of [["late_agent_events", ["task_id"]],
      ["turn_background_links", ["projected_count", "sequence_ordered", "last_sequence", "last_rowid"]]] as const) {
      const columns = store.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
      for (const name of names) if (columns.some(column => column.name === name)) store.db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`)
    }
    const body = JSON.stringify({ nativeTaskId: "old-task", text: "evidence" })
    store.db.query("INSERT INTO late_agent_events(agent_id,native_session_id,event_id,body,status) VALUES (?,?,?,?,?)")
      .run("grok", "native", "old-event", body, "patched")
    store.db.query("INSERT INTO turn_background_links(agent_id,native_session_id,task_id,identity,anchor_id) VALUES (?,?,?,?,?)")
      .run("grok", "native", "old-task", "{}", "anchor")
    store.db.close()
    store = new Store(path)
    expect(store.db.query("SELECT body, task_id, status FROM late_agent_events").get()).toEqual({ body, task_id: "old-task", status: "patched" })
    expect(store.db.query("SELECT projected_count, sequence_ordered, last_sequence, last_rowid FROM turn_background_links").get())
      .toEqual({ projected_count: 0, sequence_ordered: 1, last_sequence: null, last_rowid: 0 })
    store.db.exec("UPDATE turn_background_links SET projected_count = 7, last_rowid = 9")
    store.db.close()
    store = new Store(path)
    expect(store.db.query("SELECT projected_count, last_rowid FROM turn_background_links").get()).toEqual({ projected_count: 7, last_rowid: 9 })
    expect(store.db.query("SELECT body FROM late_agent_events").get()).toEqual({ body })
  } finally { store.db.close(); rmSync(root, { recursive: true, force: true }) }
})

// review2-1117: the open-time expiry of pending permissions and questions scanned the whole messages table, and
// deleting a session's turn changes scanned turn_changes.
describe("indexes for the startup expiry and turn-change cleanup (review2-1117)", () => {
  const db = (store: Store) => (store as unknown as { db: Database }).db
  const plan = (store: Store, sql: string, ...args: string[]) =>
    (db(store).query(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((row) => row.detail).join("; ")

  test("the pending expiry reads only permission and question rows through an index", () => {
    const store = new Store(":memory:")
    expect(plan(store, "SELECT * FROM messages WHERE kind IN ('permission', 'question')")).toContain("messages_pending_kind")
  })

  test("a session's turn changes are found through an index", () => {
    const store = new Store(":memory:")
    expect(plan(store, "DELETE FROM turn_changes WHERE session_id = ?", "s")).toContain("turn_changes_session")
  })

  test("reopening a database that already has the indexes is fine", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-index-"))
    try {
      const path = join(dir, "r.sqlite")
      db(new Store(path)).close()
      const again = new Store(path)
      expect(plan(again, "DELETE FROM turn_changes WHERE session_id = ?", "s")).toContain("turn_changes_session")
      db(again).close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// 11-19: titles named before then kept a raw slash command (「/superpowers:requesting-code-review」).
test("opening the db names a slash-command title after its first ordinary message, else reads the command", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-command-title-"))
  try {
    const path = join(dir, "rudder.db")
    const first = new Store(path)
    const later = first.createSession({ title: "/superpowers:requesting-code-review", agent: "claude" })
    const only = first.createSession({ title: "/compact", agent: "claude" })
    const typed = first.createSession({ title: "修复登录", agent: "claude" })
    const message = (session_id: string, id: string, text: string, role = "user") =>
      first.insertMessage({ id, session_id, kind: "text", role, text, payload: null, created_at: 1 })
    message(later.id, "m1", "/superpowers:requesting-code-review")
    message(later.id, "m2", "on it", "assistant")
    message(later.id, "m3", "review   the D10\nranking change please, it is long enough to clip")
    message(only.id, "m4", "/compact")
    const stamps = [later, only, typed].map((row) => first.getSession(row.id)!.updated_at)
    first.db.close()

    const reopened = new Store(path)
    expect(reopened.getSession(later.id)?.title).toBe("Review the D10")
    expect(reopened.getSession(later.id)?.auto_title).toBe(3)
    expect(reopened.getSession(only.id)?.title).toBe("压缩上下文")
    expect(reopened.getSession(only.id)?.auto_title).toBe(2)
    expect(reopened.getSession(only.id)?.title_command).toBe("compact")
    expect(reopened.getSession(typed.id)?.title).toBe("修复登录")
    // A rename, not new content: the list does not reorder.
    expect([later, only, typed].map((row) => reopened.getSession(row.id)!.updated_at)).toEqual(stamps)
    reopened.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("opening the db renames sessions named after an attachment, never the user's own names", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-attachment-title-"))
  try {
    const path = join(dir, "rudder.db")
    const first = new Store(path)
    const session = (title: string, autoTitle: number, texts: string[]) => {
      const row = first.createSession({ title: "x", agent: "codex" })
      first.setAutoTitle(row.id, title, autoTitle)
      for (const [index, text] of texts.entries()) first.insertMessage({ id: `${row.id}-${index}`, session_id: row.id, kind: "text", role: "user", text, payload: null, created_at: 1 })
      return row.id
    }
    const named = session("📎 photo-1.jpg", 3, ["📎 photo-1.jpg\n滑不到最后一行"])
    const old = session("📎 photo-1.jpg 三年级数学往后…", 0, ["📎 photo-1.jpg\n三年级数学往后再生成两章，开头不要了"])
    const own = session("📎 票据", 0, ["📎 photo-1.jpg\n整理一下"])
    const wordless = session("📎 photo-1.jpg", 3, ["📎 photo-1.jpg"])
    const resumed = session("📎 photo-1.jpg", 4, ["📎 photo-1.jpg", RESUME_PROMPT, "登录页点不动"])
    first.db.close()

    const reopened = new Store(path)
    expect(reopened.getSession(resumed)?.title).toBe("登录页点不动")
    expect(reopened.getSession(wordless)?.auto_title).toBe(1)
    const titles = [named, old, own, wordless].map((id) => reopened.getSession(id)?.title)
    expect(titles).toEqual(["滑不到最后一行", "三年级数学往后再生成两章", "📎 票据", "📎 photo-1.jpg"])
    reopened.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("oldDatabaseGainsTheColumn", () => {
  const directory = mkdtempSync(join(tmpdir(), "rudder-member-column-"))
  try {
    const file = join(directory, "old.sqlite")
    const old = new Database(file)
    old.exec("CREATE TABLE devices (id TEXT PRIMARY KEY, session_key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL)")
    old.exec("CREATE TABLE introduction_tokens (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)")
    old.close()
    const store = new Store(file)
    const columns = (table: string) => (store.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
    expect(columns("devices")).toContain("account_member_id")
    expect(columns("devices")).toContain("device_identity")
    expect((store.db.query("PRAGMA index_list(devices)").all() as Array<{ name: string }>).map((row) => row.name)).toContain("devices_identity")
    expect(columns("introduction_tokens")).toContain("member_id")
    store.db.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a database older than push_platform gains the column, null for paired phones", () => {
  const directory = mkdtempSync(join(tmpdir(), "rudder-platform-column-"))
  try {
    const file = join(directory, "old.sqlite")
    const old = new Database(file)
    old.exec("CREATE TABLE devices (id TEXT PRIMARY KEY, session_key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL)")
    old.exec("INSERT INTO devices VALUES ('d', 'k', 'iPhone', 1)")
    old.close()
    const store = new Store(file)
    expect(store.deviceByKey("k")?.push_platform).toBeNull()
    // Rows from before the identity column match no identity.
    expect(store.deviceByKey("k")?.device_identity).toBeNull()
    expect(store.devicesWithIdentity("3F2504E0-4F89-11D3-9A0C-0305E82C3301", "phone")).toEqual([])
    store.db.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a watch row keeps who invited it and only moves its relay counter forward", () => {
  const store = new Store(":memory:")
  store.putDevice({ id: "p1", session_key: "a".repeat(64), name: "iPhone", created_at: 1, push_token: null })
  store.putDevice({ id: "w1", session_key: "b".repeat(64), name: "Watch", created_at: 2, push_token: null, kind: "watch", invited_by: "p1" })
  expect(store.deviceById("w1")?.kind).toBe("watch")
  expect(store.watchesInvitedBy("p1").map((row) => row.id)).toEqual(["w1"])
  expect(store.acceptWatchCounter("w1", 5)).toBe(true)
  expect(store.acceptWatchCounter("w1", 5)).toBe(false)
  expect(store.acceptWatchCounter("w1", 4)).toBe(false)
  expect(store.acceptWatchCounter("w1", 6)).toBe(true)
  expect(store.acceptWatchCounter("p1", 99)).toBe(false)
  expect(store.deviceById("w1")?.watch_relay_n).toBe(6)
})

test("the relay counter survives reopening the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-watch-counter-"))
  try {
    const path = join(dir, "store.db")
    const first = new Store(path)
    first.putDevice({ id: "w1", session_key: "b".repeat(64), name: "Watch", created_at: 2, push_token: null, kind: "watch", invited_by: "p1" })
    expect(first.acceptWatchCounter("w1", 7)).toBe(true)
    first.db.close()
    const second = new Store(path)
    expect(second.acceptWatchCounter("w1", 7)).toBe(false)
    expect(second.acceptWatchCounter("w1", 8)).toBe(true)
    second.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("turn limit ownership and stable row survive a database reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "rudder-limit-"))
  const path = join(directory, "state.sqlite")
  let store = new Store(path)
  try {
    const id = store.createSession().id
    const prompt = store.insertMessage(message(id, { role: "user" }))
    const turn = store.createTurn(id, prompt.id)
    const first = store.writeTurnLimit(id, turn.id)!
    expect(store.writeTurnLimit(id, turn.id)).toBeNull()
    store.writeTurnLimit(id, turn.id, { reservation: "cancelled" })
    store.writeTurnLimit(id, turn.id, { resetsAt: 200 })
    store.db.close()
    store = new Store(path)
    expect(store.currentTurnLimit(id)).toEqual({ turnId: turn.id, resetsAt: 200, action: "continue", reservation: "cancelled" })
    expect(messagePublic(store.getMessage(first.id)!).limitRecovery).toEqual(store.currentTurnLimit(id))
    store.createTurn(id, store.insertMessage(message(id, { role: "user" })).id)
    expect(store.writeTurnLimit(id, turn.id, { resetsAt: 300 })).toBeNull()
    expect(store.currentTurnLimit(id)).toBeUndefined()
  } finally {
    store.db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test("migration attaches an existing reservation to its original terminal row once", () => {
  const directory = mkdtempSync(join(tmpdir(), "rudder-limit-migration-"))
  const path = join(directory, "legacy.sqlite")
  let store = new Store(path)
  try {
    const id = store.createSession().id
    const turn = store.createTurn(id, store.insertMessage(message(id, { role: "user" })).id)
    const plain = store.insertMessage(message(id, { text: "usage limit" }))
    const terminal = store.insertMessage(message(id, { kind: "error", text: "Blocked", payload: JSON.stringify({ error: { code: "usage_limit" } }) }))
    store.setLimitResume(id, turn.id, 900)
    store.db.exec("ALTER TABLE session_turns DROP COLUMN limit_message_id")
    store.db.close()
    store = new Store(path)
    expect(store.currentTurnLimit(id)).toEqual({ turnId: turn.id, resetsAt: 900, action: "continue", reservation: "armed" })
    expect(store.getTurn(turn.id)?.limit_message_id).toBe(terminal.id)
    expect(store.getMessage(terminal.id)?.seq).toBe(terminal.seq)
    expect(store.getMessage(plain.id)).toMatchObject({ text: "usage limit", payload: null })
    expect(store.listMessages(id)).toHaveLength(3)
  } finally {
    store.db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a recovery receipt survives retention and permits a single delivery of the committed turn", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-recovery-receipt-"))
  const path = join(dir, "store.db")
  const identity = { sessionId: "s", deviceId: "daemon:limit", clientMessageId: "limit-recovery/source", requestHash: "claim" }
  try {
    const store = new Store(path)
    store.putSend(identity, { turn: { id: "continued" }, recovery: { agent: "codex", delivery: "pending" } })
    store.db.exec("UPDATE message_sends SET updated_at = 0")
    store.db.close()
    const restored = new Store(path)
    try {
      expect(restored.beginRecoveryDelivery("s", identity.clientMessageId, "other")).toBe(false)
      expect(restored.beginRecoveryDelivery("s", identity.clientMessageId, "continued")).toBe(true)
      expect(restored.beginRecoveryDelivery("s", identity.clientMessageId, "continued")).toBe(false)
      expect(JSON.parse(restored.getSend(identity)!.result)).toMatchObject({ recovery: { agent: "codex", delivery: "started" } })
    } finally { restored.db.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a generation submission claim survives restart and can only advance once", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-generation-claim-"))
  try {
    const path = join(dir, "store.db")
    const first = new Store(path)
    const pending = first.createTurn("session", "prompt", "device-message", true)
    const legacy = first.createTurn("legacy", "prompt", undefined)
    expect(first.getTurn(pending.id)?.generation_delivery).toBe("pending")
    expect(first.getTurn(legacy.id)?.generation_delivery).toBeNull()
    first.db.close()
    const restored = new Store(path)
    try {
      expect(restored.claimGenerationSubmission(pending.id)).toBe(true)
      expect(restored.claimGenerationSubmission(pending.id)).toBe(false)
      expect(restored.claimGenerationSubmission(legacy.id)).toBe(false)
      expect(restored.getTurn(pending.id)?.generation_delivery).toBe("submitted")
    } finally { restored.db.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("the watch directory keeps old pending sessions and spends only the remaining slots on running and recent done", () => {
  const store = new Store(":memory:")
  try {
    store.db.exec(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i < 5000)
      INSERT INTO sessions(id, title, status, agent, updated_at, archived)
      SELECT 's'||i, 's'||i, CASE WHEN i < 3 THEN 'running' ELSE 'idle' END, 'fake', i, i = 5000 FROM rows`)
    expect(store.watchHomeRows(["s4", "s5000"], false, 4995, 20, 3).map(row => row.id))
      .toEqual(["s4", "s2", "s1", "s4999", "s4998", "s4997"])
    expect(store.watchHomeRows(["s4"], false, 4995, 2, 3).map(row => row.id)).toEqual(["s4", "s2"])
    expect(store.countOpenSessions(new Set(["s4", "s5000", "missing"]))).toBe(1)
  } finally {
    store.db.close()
  }
})

test("seen_account_letters persists across reopens and prunes expired hashes", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-seen-letters-"))
  try {
    const path = join(dir, "store.db")
    const first = new Store(path)
    first.markLetterSeen("hash-active", 1_000_000 + 600_000, 1_000_000)
    first.markLetterSeen("hash-short", 1_000_000 + 1_000, 1_000_000)
    expect(first.hasSeenLetter("hash-active", 1_000_500)).toBe(true)
    expect(first.hasSeenLetter("hash-short", 1_000_500)).toBe(true)
    expect(first.hasSeenLetter("hash-short", 1_001_000)).toBe(false)
    first.db.close()

    const reopened = new Store(path)
    try {
      expect(reopened.hasSeenLetter("hash-active", 1_001_000)).toBe(true)
      // Marking a new letter prunes rows whose expires_at <= now.
      reopened.markLetterSeen("hash-next", 1_001_000 + 600_000, 1_001_000)
      expect(reopened.db.query("SELECT hash FROM seen_account_letters ORDER BY hash").all()).toEqual([
        { hash: "hash-active" },
        { hash: "hash-next" },
      ])
    } finally {
      reopened.db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("listScheduled orders same-time jobs by created_at then id and claimScheduled isolates targets", () => {
  const store = new Store(":memory:")
  try {
    const a = store.createSession()
    const b = store.createSession()
    const fireAt = 1_900_000_000_000
    // Insert out of creation order to verify deterministic tie-break on created_at then id.
    store.insertScheduled({ id: "a3", session_id: a.id, text: "Continue refactor", fire_at: fireAt, created_at: fireAt - 10_000 })
    store.insertScheduled({ id: "a2", session_id: a.id, text: "Continue refactor", fire_at: fireAt, created_at: fireAt - 20_000 })
    store.insertScheduled({ id: "a1", session_id: a.id, text: "Continue refactor", fire_at: fireAt, created_at: fireAt - 30_000 })
    store.insertScheduled({ id: "b2", session_id: b.id, text: "Fix errors", fire_at: fireAt, created_at: fireAt - 15_000 })
    store.insertScheduled({ id: "b1", session_id: b.id, text: "Fix errors", fire_at: fireAt, created_at: fireAt - 25_000 })

    expect(store.listScheduled(a.id).map((row) => row.id)).toEqual(["a1", "a2", "a3"])
    expect(store.listScheduled(b.id).map((row) => row.id)).toEqual(["b1", "b2"])
    expect(store.listScheduled().map((row) => row.id)).toEqual(["a1", "b1", "a2", "b2", "a3"])

    const cancelled = store.claimScheduled("a2", "cancelled")
    expect(cancelled?.status).toBe("cancelled")
    expect(store.listScheduled(a.id).filter((row) => row.status === "pending").map((row) => row.id)).toEqual(["a1", "a3"])
    expect(store.listScheduled(b.id).filter((row) => row.status === "pending").map((row) => row.id)).toEqual(["b1", "b2"])
  } finally {
    store.db.close()
  }
})

describe("push_scope and push_endpoint deduplication", () => {
  test("pushScope creates once and persists across reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-push-scope-"))
    try {
      const path = join(dir, "store.db")
      const first = new Store(path)
      const scope = first.pushScope()
      expect(scope.length).toBeGreaterThanOrEqual(16)
      expect(scope).toMatch(/^[0-9a-f]{32}$/)
      expect(first.pushScope()).toBe(scope)
      first.db.close()

      const reopened = new Store(path)
      try {
        expect(reopened.pushScope()).toBe(scope)
      } finally {
        reopened.db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("pushScope rotates a persisted legacy base64url scope to hex and clears existing push_endpoint values", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-push-scope-migrate-"))
    try {
      const path = join(dir, "store.db")
      const store = new Store(path)
      store.putDevice({ id: "d1", session_key: "11".repeat(32), name: "iPhone", created_at: 100, push_token: "t-1" })
      store.setDevicePushEndpoint("d1", "t-1", "ep-legacy", "claim")
      store.db.query("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run("push_scope", "fGeHUWdW9pOfYrDydaTzXA")

      const rotated = store.pushScope()
      expect(rotated).toMatch(/^[0-9a-f]{32}$/)
      expect(rotated).not.toBe("fGeHUWdW9pOfYrDydaTzXA")
      expect(store.deviceById("d1")?.push_endpoint).toBeNull()
      expect(store.deviceById("d1")?.push_token).toBe("t-1")
      expect(store.deviceById("d1")?.session_key).toBe("11".repeat(32))
      store.db.close()

      const reopened = new Store(path)
      try {
        expect(reopened.pushScope()).toBe(rotated)
      } finally {
        reopened.db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("setDevicePushToken clears push_endpoint only when ticket changes; clearDevicePushToken clears push_endpoint", () => {
    const store = new Store(":memory:")
    try {
      store.putDevice({ id: "d1", session_key: "k1", name: "iPhone", created_at: 100, push_token: "ticket-1" })
      store.setDevicePushEndpoint("d1", "ticket-1", "ep-1", "claim")
      expect(store.deviceById("d1")?.push_endpoint).toBe("ep-1")

      // Re-registering the identical ticket keeps push_endpoint intact.
      store.setDevicePushToken("k1", "ticket-1")
      expect(store.deviceById("d1")?.push_endpoint).toBe("ep-1")

      // Rotating the ticket clears push_endpoint so it is re-resolved.
      store.setDevicePushToken("k1", "ticket-2")
      expect(store.deviceById("d1")?.push_endpoint).toBeNull()

      store.setDevicePushEndpoint("d1", "ticket-2", "ep-2", "claim")
      expect(store.clearDevicePushToken("d1", "wrong-ticket")).toBe(false)
      expect(store.deviceById("d1")?.push_endpoint).toBe("ep-2")
      expect(store.clearDevicePushToken("d1", "ticket-2")).toBe(true)
      expect(store.deviceById("d1")?.push_token).toBeNull()
      expect(store.deviceById("d1")?.push_endpoint).toBeNull()
    } finally {
      store.db.close()
    }
  })

  test("setDevicePushEndpoint claim preserves superseded device row and session_key while clearing its push state, and ignores stale tickets", () => {
    const store = new Store(":memory:")
    try {
      store.putDevice({ id: "old", session_key: "k-old", name: "Old", created_at: 100, push_token: "t-old", live_start: '{"token":"aa"}' })
      store.putDevice({ id: "new", session_key: "k-new", name: "New", created_at: 200, push_token: "t-new" })
      expect(store.setDevicePushEndpoint("old", "t-old", "ep-shared", "claim")).toEqual([])

      // Stale ticket mismatch does not claim or touch existing owner.
      expect(store.setDevicePushEndpoint("new", "t-wrong", "ep-shared", "claim")).toEqual([])
      expect(store.deviceById("old")?.push_endpoint).toBe("ep-shared")

      const superseded = store.setDevicePushEndpoint("new", "t-new", "ep-shared", "claim")
      expect(superseded.map((d) => ({ id: d.id, push_token: d.push_token }))).toEqual([{ id: "old", push_token: "t-old" }])

      const oldRow = store.deviceById("old")!
      expect(oldRow.session_key).toBe("k-old")
      expect(oldRow.push_token).toBeNull()
      expect(oldRow.live_start).toBeNull()
      expect(oldRow.push_endpoint).toBeNull()

      const newRow = store.deviceById("new")!
      expect(newRow.push_endpoint).toBe("ep-shared")
      expect(newRow.push_token).toBe("t-new")
    } finally {
      store.db.close()
    }
  })

  test("setDevicePushEndpoint backfill keeps the most recently active row regardless of backfill call order", () => {
    for (const order of [["old", "recent"], ["recent", "old"]] as const) {
      const store = new Store(":memory:")
      try {
        store.putDevice({ id: "old", session_key: "k-old", name: "Old", created_at: 100, last_seen_at: 500, push_token: "t-old" })
        store.putDevice({ id: "recent", session_key: "k-recent", name: "Recent", created_at: 200, last_seen_at: 900, push_token: "t-recent" })

        const firstId = order[0]
        const secondId = order[1]
        const firstToken = firstId === "old" ? "t-old" : "t-recent"
        const secondToken = secondId === "old" ? "t-old" : "t-recent"

        const sup1 = store.setDevicePushEndpoint(firstId, firstToken, "ep-same", "backfill")
        expect(sup1).toEqual([])
        const sup2 = store.setDevicePushEndpoint(secondId, secondToken, "ep-same", "backfill")
        expect(sup2.map((d) => d.id)).toEqual(["old"])

        expect(store.deviceById("recent")?.push_token).toBe("t-recent")
        expect(store.deviceById("recent")?.push_endpoint).toBe("ep-same")
        expect(store.deviceById("old")?.push_token).toBeNull()
        expect(store.deviceById("old")?.push_endpoint).toBeNull()
      } finally {
        store.db.close()
      }
    }
  })

  test("DeviceRepository in-memory cache tracks puts, renames, touches, watch counters, deletes, and manual invalidation", () => {
    const store = new Store(":memory:")
    try {
      const rev0 = store.devicesRevision
      store.putDevice({ id: "d1", session_key: "k1", name: "Phone", created_at: 100, push_token: null, kind: "phone" })
      store.putDevice({ id: "w1", session_key: "kw", name: "Watch", created_at: 200, push_token: null, kind: "watch", watch_relay_n: 1 })
      expect(store.devicesRevision).toBeGreaterThan(rev0)
      expect(store.deviceById("d1")?.name).toBe("Phone")
      expect(store.deviceByKey("k1")?.id).toBe("d1")
      expect(store.listDevices()).toHaveLength(2)

      store.renameDevice("d1", "New Phone")
      expect(store.deviceById("d1")?.name).toBe("New Phone")
      expect(store.deviceByKey("k1")?.name).toBe("New Phone")

      store.touchDevice("k1", 555)
      expect(store.deviceById("d1")?.last_seen_at).toBe(555)

      expect(store.acceptWatchCounter("w1", 2)).toBe(true)
      expect(store.acceptWatchCounter("w1", 2)).toBe(false)
      expect(store.deviceById("w1")?.watch_relay_n).toBe(2)

      store.db.query("UPDATE devices SET name = 'SQL Edited' WHERE id = 'd1'").run()
      expect(store.deviceById("d1")?.name).toBe("New Phone")
      store.invalidateDevicesCache()
      expect(store.deviceById("d1")?.name).toBe("SQL Edited")

      store.deleteDevice("d1")
      expect(store.deviceById("d1")).toBeNull()
      expect(store.deviceByKey("k1")).toBeNull()
      expect(store.listDevices().map((d) => d.id)).toEqual(["w1"])
    } finally {
      store.db.close()
    }
  })
})

test("store writes meta.schema_epoch = 0 once and refuses newer schema epochs", () => {
  const root = mkdtempSync(join(tmpdir(), "rudder-schema-epoch-"))
  const path = join(root, "store.sqlite")
  try {
    const store = new Store(path)
    expect(store.schemaEpoch()).toBe(0)
    store.setMeta("schema_epoch", "3")
    store.db.close()
    expect(() => new Store(path)).toThrow(SchemaTooNewError)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("switchSessionAgent clears context usage and updates context_changed_at", () => {
  const store = new Store(":memory:")
  try {
    const session = store.createSession({ title: "Switch", agent: "claude", model: "sonnet" })
    store.recordUsage(session.id, { turnId: "t1", agent: "claude", model: "sonnet" }, { inputTokens: 100, outputTokens: 20, contextObservedAt: Date.now(), contextUsed: 180_000, contextSize: 200_000 })
    const before = store.getSession(session.id)!
    expect(JSON.parse(before.usage!)).toMatchObject({ contextUsed: 180_000, contextSize: 200_000 })
    const switched = store.switchSessionAgent(
      session.id,
      { agent: "codex", model: "o3", permissionMode: "ask" },
      { id: crypto.randomUUID(), text: "Switched", payload: JSON.stringify({ notice: true }) },
    )!
    const afterUsage = JSON.parse(switched.session.usage!)
    expect(afterUsage.contextUsed).toBeUndefined()
    expect(afterUsage.contextSize).toBeUndefined()
    expect(afterUsage.contextObservedAt).toBeUndefined()
    expect(switched.session.context_changed_at).toBeGreaterThan(0)
    // Subsequent token-only usage update must not revive the prior agent's context gauge.
    store.recordUsage(session.id, { turnId: "t2", agent: "codex", model: "o3" }, { inputTokens: 50, outputTokens: 10 })
    const afterUsage2 = JSON.parse(store.getSession(session.id)!.usage!)
    expect(afterUsage2.contextUsed).toBeUndefined()
    expect(afterUsage2.contextSize).toBeUndefined()
  } finally {
    store.db.close()
  }
})

test("migrateSync rebuilds drifted sync triggers at user_version >= 1", () => {
  const root = mkdtempSync(join(tmpdir(), "rudder-sync-trigger-drift-"))
  const path = join(root, "store.sqlite")
  try {
    let store = new Store(path)
    // Simulate a legacy sync_session_update trigger missing newly added columns.
    store.db.exec("DROP TRIGGER sync_session_update")
    store.db.exec(`
      CREATE TRIGGER sync_session_update AFTER UPDATE ON sessions
        WHEN NEW.version IS OLD.version AND (NEW.title IS NOT OLD.title) BEGIN
          UPDATE sync_counters SET value = value + 1 WHERE name = 'session_version';
          UPDATE sessions SET version = (SELECT value FROM sync_counters WHERE name = 'session_version') WHERE id = NEW.id;
      END;
    `)
    store.db.close()
    store = new Store(path)
    const row = store.db.query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'sync_session_update'").get() as { sql: string }
    expect(row.sql).toContain("NEW.parent_session_id IS NOT OLD.parent_session_id")
    store.db.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("notification_audit records duplicates, enforces retention and 2000-row cap", () => {
  const store = new Store(":memory:")
  try {
    const base = 1_700_000_000_000
    const first = store.notificationAudit.record({
      createdAt: base,
      eventId: "ev-1",
      sessionId: "s-1",
      deviceId: "d-1",
      endpointKey: "ep-1",
      kind: "done",
      channel: "liveactivity",
      decision: "live_alert",
      reason: "200:liveactivity",
    })
    expect(first.duplicateAudible).toBe(false)
    const second = store.notificationAudit.record({
      createdAt: base + 10,
      eventId: "ev-1",
      sessionId: "s-1",
      deviceId: "d-1",
      endpointKey: "ep-1",
      kind: "done",
      channel: "push",
      decision: "push_alert",
      reason: "ordinary_banner",
    })
    expect(second.duplicateAudible).toBe(true)
    store.notificationAudit.updateGatewayStatus(first.id, "200:ok")
    expect(store.notificationAudit.listRecent(10).find((r) => r.id === first.id)?.gateway_status).toBe("200:ok")
    expect(store.notificationAudit.listDuplicateAudibles(10)).toHaveLength(1)

    for (let i = 0; i < 2050; i += 1) {
      store.notificationAudit.record({
        createdAt: base + 1000 + i,
        endpointKey: "ep-cap",
        kind: "done",
        channel: "liveactivity",
        decision: "absorbed_card_done",
        reason: "cap",
      })
    }
    store.notificationAudit.prune(base + 5000)
    const count = (store.db.query("SELECT COUNT(*) AS n FROM notification_audit").get() as { n: number }).n
    expect(count).toBe(2000)

    store.notificationAudit.prune(base + 8 * 24 * 60 * 60_000)
    const afterAge = (store.db.query("SELECT COUNT(*) AS n FROM notification_audit").get() as { n: number }).n
    expect(afterAge).toBe(0)
  } finally {
    store.close()
  }
})

test("claimDeviceIdentity clears conflicting phone rows across envs while preserving watches", () => {
  const store = new Store(":memory:")
  try {
    store.putDevice({ id: "old-phone", session_key: "k1", name: "Old", created_at: 1, push_token: "t1", kind: "phone", device_identity: "id-shared" })
    store.setDevicePushEndpoint("old-phone", "t1", "ep-sandbox", "claim")
    store.setDeviceLiveStart("k1", { token: "aa".repeat(32), accountId: "a", locale: "zh-Hans", keepSeconds: 900 })
    store.putDevice({ id: "new-phone", session_key: "k2", name: "New", created_at: 2, push_token: "t2", kind: "phone", device_identity: null })
    store.putDevice({ id: "watch", session_key: "k3", name: "Watch", created_at: 3, push_token: "tw", kind: "watch", device_identity: "id-shared" })

    const conflicts = store.claimDeviceIdentity("new-phone", "id-shared")
    expect(conflicts.map((d) => d.id)).toEqual(["old-phone"])
    expect(store.deviceById("old-phone")?.push_token).toBeNull()
    expect(store.deviceById("old-phone")?.live_start).toBeNull()
    expect(store.deviceById("old-phone")?.push_endpoint).toBeNull()
    expect(store.deviceById("new-phone")?.device_identity).toBe("id-shared")
    expect(store.deviceById("watch")?.push_token).toBe("tw")

    // Watch invited by old-phone is reparented to new-phone so Watch `done` suppression keeps working.
    store.putDevice({ id: "watch-inv", session_key: "k4", name: "WatchInv", created_at: 4, push_token: "tw2", kind: "watch", invited_by: "old-phone" })
    store.db.query("UPDATE devices SET push_token = 't1b' WHERE id = 'old-phone'").run()
    store.invalidateDevicesCache()
    store.claimDeviceIdentity("new-phone", "id-shared")
    expect(store.deviceById("watch-inv")?.invited_by).toBe("new-phone")
  } finally {
    store.close()
  }
})

test("store.ts migrations stay additive-only outside the legacy pending_session_purges rebuild", () => {
  const source = readFileSync(join(import.meta.dir, "store.ts"), "utf8")
  const destructive = /\b(?:DROP\s+TABLE|DROP\s+COLUMN|RENAME\s+TO)\b/gi
  const matches = source.match(destructive) ?? []
  // Only the shipped schema_epoch=0 pending_session_purges rebuild is allowlisted.
  expect(matches.map((m) => m.toUpperCase().replace(/\s+/g, " "))).toEqual(["DROP TABLE", "RENAME TO"])
  expect(source).toContain("DROP TABLE pending_session_purges;")
  expect(source).toContain("ALTER TABLE pending_session_purges_v2 RENAME TO pending_session_purges;")
})

test("directoryReadView enables busy_timeout=2000 and query_only=ON", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-dir-view-"))
  const store = new Store(join(dir, "rudder.sqlite"))
  try {
    const view = store.directoryReadView()
    try {
      const source = readFileSync(join(import.meta.dir, "store", "sessions.ts"), "utf8")
      const block = source.slice(source.indexOf("directoryReadView()"), source.indexOf('reader.exec("BEGIN")') + 25)
      expect(block).toContain('reader.exec("PRAGMA busy_timeout=2000")')
      expect(block).toContain('reader.exec("PRAGMA query_only=ON")')
      expect(view.epoch.length).toBeGreaterThan(0)
    } finally {
      view.close()
    }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
