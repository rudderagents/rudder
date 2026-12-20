import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store } from "../store"

const tempDirs: string[] = []

function makeDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "rudder-storage-lane-"))
  tempDirs.push(dir)
  return join(dir, "rudder.sqlite")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function seedMessages(store: Store, sessionId: string, count: number) {
  store.transaction(() => {
    for (let i = 1; i <= count; i++) {
      store.insertMessage({
        id: `${sessionId}-m-${i}`,
        session_id: sessionId,
        kind: "text",
        role: i % 2 === 1 ? "user" : "assistant",
        text: `message number ${i} with searchable token_${i % 10}`,
        created_at: 1_000 + i,
      })
    }
  })
}

describe("Store WAL read-only lane", () => {
  test("lazily opens reusable WAL reader for scans, falls back during write tx, and closes cleanly", async () => {
    const dbPath = makeDbPath()
    const store = new Store(dbPath)
    const session = store.createSession({ title: "WAL Test", agent: "claude" })
    seedMessages(store, session.id, 12)

    expect(store.readLaneActive()).toBe(false)

    // listMessages activates reusable readerDb.
    const listed = store.listMessages(session.id)
    expect(listed).toHaveLength(12)
    expect(store.readLaneActive()).toBe(true)

    // exportRowsInPages and searchPage reuse the WAL reader and see committed writes.
    const exported: string[] = []
    for await (const row of store.exportRowsInPages(session.id, 5)) exported.push(row.id)
    expect(exported).toHaveLength(12)
    expect(store.searchPage(session.id, 0, Number.MAX_SAFE_INTEGER, 20)).toHaveLength(12)
    expect(store.readLaneActive()).toBe(true)

    // Uncommitted writes inside store.transaction() are visible to listMessages via main handle fallback.
    const seenInsideTx = store.transaction(() => {
      store.insertMessage({
        id: `${session.id}-tx-row`,
        session_id: session.id,
        kind: "text",
        role: "user",
        text: "uncommitted inside tx",
        created_at: 99_999,
      })
      return store.listMessages(session.id)
    })
    expect(seenInsideTx).toHaveLength(13)
    expect(seenInsideTx.at(-1)?.id).toBe(`${session.id}-tx-row`)

    // Committed row is immediately visible on WAL reader after transaction ends.
    expect(store.listMessages(session.id)).toHaveLength(13)

    store.close()
    expect(store.readLaneActive()).toBe(false)
  })

  test(":memory: store does not open disk readerDb", () => {
    const store = new Store(":memory:")
    const session = store.createSession({ title: "Memory", agent: "claude" })
    seedMessages(store, session.id, 3)
    expect(store.listMessages(session.id)).toHaveLength(3)
    expect(store.readLaneActive()).toBe(false)
    store.close()
  })
})

describe("Crash-safe chunked clearMessagesChunked and rewindSessionChunked", () => {
  test("rewinds 4,200 rows in bounded chunks yielding to the event loop and leaves clean state", async () => {
    const dbPath = makeDbPath()
    const store = new Store(dbPath)
    const session = store.createSession({ title: "Chunk Rewind", agent: "claude" })
    seedMessages(store, session.id, 4_200)

    let yields = 0
    const updated = await store.rewindSessionChunked(session.id, 100, false, {
      batchRows: 250,
      yieldControl: async () => {
        yields += 1
        await Bun.sleep(0)
      },
    })

    expect(yields).toBeGreaterThanOrEqual(10)
    expect(updated?.last_seq).toBe(100)
    expect(store.listMessages(session.id)).toHaveLength(100)
    const pendingCount = (store.db.query("SELECT COUNT(*) AS n FROM pending_session_purges").get() as { n: number }).n
    expect(pendingCount).toBe(0)
    store.close()
  })

  test("crash after prepareClearMessages hides purged rows immediately and survives restart without deleting newer messages", async () => {
    const dbPath = makeDbPath()
    const store = new Store(dbPath)
    const session = store.createSession({ title: "Crash Safe Clear", agent: "claude" })
    seedMessages(store, session.id, 600)

    // Crash right after metadata update + purge marker (before physical chunked delete runs).
    const { afterSeq, maxRowid } = store.prepareClearMessages(session.id)
    expect(afterSeq).toBe(0)
    expect(maxRowid).toBeGreaterThan(0)

    // Immediately invisible across all readers and nextSeq restarts at 1!
    expect(store.listMessages(session.id)).toEqual([])
    expect(store.searchPage(session.id, 0, Number.MAX_SAFE_INTEGER, 50)).toEqual([])
    const exported: string[] = []
    for await (const row of store.exportRowsInPages(session.id)) exported.push(row.id)
    expect(exported).toEqual([])
    expect(store.nextSeq(session.id)).toBe(1)

    // Even if a new message is inserted on restart BEFORE background purge finishes,
    // its rowid > maxRowid protects it when purgeOrphanMessages() completes the cleanup.
    store.insertMessage({
      id: `${session.id}-after-clear`,
      session_id: session.id,
      kind: "text",
      role: "user",
      text: "fresh post-clear message",
      created_at: 50_000,
    })
    store.close()

    const reopened = new Store(dbPath)
    expect(reopened.getSession(session.id)!.last_seq).toBe(1)
    expect(reopened.lastMessage(session.id)?.id).toBe(`${session.id}-after-clear`)
    expect(reopened.messageChanges(session.id, 0, 50).rows.map((r) => r.id)).toEqual([`${session.id}-after-clear`])

    const deleted = await reopened.purgeOrphanMessages()
    expect(deleted).toBe(600)
    const surviving = reopened.listMessages(session.id)
    expect(surviving.map((m) => m.id)).toEqual([`${session.id}-after-clear`])
    expect(surviving[0]!.seq).toBe(1)
    expect(reopened.getSession(session.id)!.last_seq).toBe(1)
    expect((reopened.db.query("SELECT COUNT(*) AS n FROM pending_session_purges").get() as { n: number }).n).toBe(0)
    reopened.close()
  })

  test("double crash-safe rewind preserves newly inserted kept rows and survives closeReadLane during export", async () => {
    const dbPath = makeDbPath()
    const store = new Store(dbPath)
    const session = store.createSession({ title: "Double Rewind", agent: "claude" })
    seedMessages(store, session.id, 40)

    // Crash after first rewind to seq 20 (stages pending purge 1: after_seq=20, max_rowid<=40).
    const first = store.prepareRewindSession(session.id, 20)
    expect(first.session?.last_seq).toBe(20)
    store.close()

    const reopened = new Store(dbPath)
    expect(reopened.getSession(session.id)!.last_seq).toBe(20)
    expect(reopened.listMessages(session.id)).toHaveLength(20)

    // Before background purge finishes, insert 10 new messages (seq 21..30, rowid 41..50),
    // then rewind to seq 25 (keeping seq 21..25 at rowid 41..45).
    for (let seq = 21; seq <= 30; seq++) {
      reopened.insertMessage({
        id: `${session.id}-new-${seq}`,
        session_id: session.id,
        kind: "text",
        role: "user",
        text: `new post-crash row ${seq}`,
        created_at: 20_000 + seq,
      })
    }
    const second = reopened.prepareRewindSession(session.id, 25)
    expect(second.session?.last_seq).toBe(25)

    // Export survives closeReadLane() between yielded pages.
    const exported: number[] = []
    for await (const row of reopened.exportRowsInPages(session.id, 10, async () => {
      reopened.closeReadLane()
      await Bun.sleep(0)
    })) {
      exported.push(reopened.listMessages(session.id).find((m) => m.id === row.id)!.seq)
    }
    expect(exported).toHaveLength(25)
    expect(reopened.readLaneActive()).toBe(true)

    const deleted = await reopened.purgeOrphanMessages()
    expect(deleted).toBe(25)
    const remaining = reopened.listMessages(session.id)
    expect(remaining).toHaveLength(25)
    expect(remaining.slice(20).map((m) => m.id)).toEqual([
      `${session.id}-new-21`,
      `${session.id}-new-22`,
      `${session.id}-new-23`,
      `${session.id}-new-24`,
      `${session.id}-new-25`,
    ])
    expect((reopened.db.query("SELECT COUNT(*) AS n FROM pending_session_purges").get() as { n: number }).n).toBe(0)
    reopened.close()
  })

  test("insertMessage replaces a pending-purge row of the same id with fresh rowid and updates last_seq", async () => {
    const dbPath = makeDbPath()
    const store = new Store(dbPath)
    const session = store.createSession({ title: "Reuse Pending Purge ID", agent: "claude" })
    seedMessages(store, session.id, 5)

    // 1. After prepareClearMessages, m-1..m-5 remain physically in messages under pending_session_purges.
    const cleared = store.prepareClearMessages(session.id)
    expect(store.getSession(session.id)!.last_seq).toBe(0)

    const reusedAfterClear = store.insertMessage({
      id: `${session.id}-m-1`,
      session_id: session.id,
      kind: "text",
      role: "user",
      text: "reused id after clear",
      created_at: 60_000,
    })
    expect(reusedAfterClear.seq).toBe(1)
    expect(store.getSession(session.id)!.last_seq).toBe(1)
    const clearRowid = (store.db.query("SELECT rowid FROM messages WHERE id = ?").get(`${session.id}-m-1`) as { rowid: number }).rowid
    expect(clearRowid).toBeGreaterThan(cleared.maxRowid)

    expect(await store.purgeOrphanMessages()).toBe(4)
    expect(store.listMessages(session.id).map((m) => ({ id: m.id, seq: m.seq, text: m.text }))).toEqual([
      { id: `${session.id}-m-1`, seq: 1, text: "reused id after clear" },
    ])

    // 2. Also after prepareRewindSession: re-inserting a truncated row's id assigns fresh rowid > maxRowid and updates last_seq.
    for (let i = 2; i <= 4; i++) {
      store.insertMessage({
        id: `${session.id}-r-${i}`,
        session_id: session.id,
        kind: "text",
        role: "assistant",
        text: `msg ${i}`,
        created_at: 60_000 + i,
      })
    }
    const { purge } = store.prepareRewindSession(session.id, 2)
    expect(store.getSession(session.id)!.last_seq).toBe(2)

    const reusedAfterRewind = store.insertMessage({
      id: `${session.id}-r-4`,
      session_id: session.id,
      kind: "text",
      role: "user",
      text: "reused id after rewind",
      created_at: 70_000,
    })
    expect(reusedAfterRewind.seq).toBe(3)
    expect(store.getSession(session.id)!.last_seq).toBe(3)
    const rewindRowid = (store.db.query("SELECT rowid FROM messages WHERE id = ?").get(`${session.id}-r-4`) as { rowid: number }).rowid
    expect(rewindRowid).toBeGreaterThan(purge.maxRowid)

    await store.purgeOrphanMessages()
    expect(store.listMessages(session.id).map((m) => m.id)).toEqual([`${session.id}-m-1`, `${session.id}-r-2`, `${session.id}-r-4`])
    store.close()
  })
})
