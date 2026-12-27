import { describe, expect, test } from "bun:test"
import { open, type FileHandle } from "node:fs/promises"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import vectors from "./fixtures/vectors/directory-sync-vectors.json"
import { DirectorySync } from "./directory-sync"
import type { DirectorySyncPage } from "./directory-sync-contract"
import { resultFrame } from "./protocol"
import { encodeRawResultFrame, LEGACY_RESULT_BYTES, wireBytes } from "./rpc-response"
import { Store, sessionPublic } from "./store"

const direct = { id: "目錄", bytes: LEGACY_RESULT_BYTES }
const relay = { id: "relay", bytes: 2 * LEGACY_RESULT_BYTES }

async function serveNext(sync: DirectorySync, ...request: Parameters<DirectorySync["next"]>) {
  const result = await sync.next(...request)
  result.admit(() => true)
  return result.page
}

async function fixture(run: (store: Store, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "rudder-directory-test-"))
  const store = new Store(join(dir, "store.db"))
  try { await run(store, dir) } finally { store.db.close(); rmSync(dir, { force: true, recursive: true }) }
}

describe("sealed directory", () => {
  test("frozenViewSurvivesConcurrentWrites", () => fixture(async (store) => {
    const first = store.createSession({ agent: "codex" })
    const second = store.createSession({ agent: "codex" })
    const version = store.sessionVersion()
    let watermark = 12
    let pending = true
    const sync = new DirectorySync(store, () => {
      const held = pending
      return { eventWatermark: watermark, present: (row) => sessionPublic(row, { pending: held ? "permission" : null }) }
    }, { targetBytes: 512 })
    const opened = sync.open("phone", undefined, direct)
    watermark++
    pending = false
    store.deleteSession(second.id)
    store.createSession({ agent: "codex" })
    const page = await opened
    expect(page.targetVersion).toBe(version)
    expect(page.eventWatermark).toBe(12)
    const last = await serveNext(sync, "phone", page.nextCursor!, direct)
    const records = [...page.records, ...last.records]
    expect(records.flatMap(r => r.kind === "upsert" ? [r.session.id] : [])).toEqual([first.id, second.id])
    expect(records.every(r => r.kind === "upsert" && r.session.pending === "permission")).toBe(true)
    await sync.close()
  }))

  test("roundTripsOversizedDeltaAndSingleEntry", () => fixture(async (store) => {
    const deleted = store.createSession({ agent: "codex" })
    const base = { epoch: store.directoryEpoch(), version: store.sessionVersion() }
    store.deleteSession(deleted.id)
    for (let i = 0; i < 12; i++) store.createSession({ agent: "codex", title: "目".repeat(260_000) })
    const sync = new DirectorySync(store, () => ({ eventWatermark: 17, present: sessionPublic }))
    let page: DirectorySyncPage = await sync.open("phone", base, relay)
    let total = 0
    let peak = 0
    let relayPeak = 0
    const records = []
    for (;;) {
      const bytes = wireBytes(resultFrame(direct.id, page))
      expect(bytes).toBeLessThan(direct.bytes)
      if (page.records[0]?.kind === "upsert") expect(page.records.length).toBe(1)
      peak = Math.max(peak, bytes)
      relayPeak = Math.max(relayPeak, wireBytes(resultFrame(relay.id, page)))
      total += bytes
      records.push(...page.records)
      if (!page.nextCursor) break
      page = await serveNext(sync, "phone", page.nextCursor, direct)
    }
    console.info(`directory delta fixture directPeak=${peak} relayPeak=${relayPeak} total=${total}`)
    expect(total).toBeGreaterThan(direct.bytes)
    expect(records).toContainEqual({ kind: "delete", id: deleted.id })
    expect(records.length).toBe(13)
    store.createSession({ agent: "codex", title: "大".repeat(2_800_000) })
    await expect(sync.open("phone", base, relay)).rejects.toMatchObject({ code: "directory_entry_too_large" })
    await sync.close()
  }))

  test("a pruned deletion rebuilds a paged full directory from the same database epoch", () => fixture(async store => {
    const removed = store.createSession({ id: "removed", agent: "codex" })
    const base = { epoch: store.directoryEpoch(), version: store.sessionVersion() }
    store.deleteSession(removed.id)
    for (const id of ["東京", "蘭嶼"]) store.createSession({ id, agent: "codex" })
    store.db.query("UPDATE session_tombstones SET deleted_at = 0").run()
    const reopened = new Store(store.path)
    const sync = new DirectorySync(reopened, () => ({ eventWatermark: 45, present: sessionPublic }), { targetBytes: 512 })
    try {
      const first = await sync.open("phone", base, direct)
      const last = await serveNext(sync, "phone", first.nextCursor!, relay)
      for (const page of [first, last]) {
        expect(page).toMatchObject({ mode: "full", epoch: base.epoch, baseVersion: null, targetVersion: reopened.sessionVersion(), eventWatermark: 45 })
      }
      expect(last.nextCursor).toBeNull()
      expect([...first.records, ...last.records].map(row => row.kind === "upsert" && row.session.id)).toEqual(["東京", "蘭嶼"])
    } finally { await sync.close(); reopened.db.close() }
  }))

  test("cursorReplayAcrossRoutesIsStable", () => fixture(async (store) => {
    for (let i = 0; i < 2; i++) store.createSession({ agent: "codex" })
    let now = 1000
    const sync = new DirectorySync(store, () => ({ eventWatermark: 17, present: sessionPublic }), { targetBytes: 512, now: () => now })
    const page = await sync.open("phone", undefined, relay)
    const cursor = page.nextCursor!
    await expect(serveNext(sync, "other", cursor, direct)).rejects.toMatchObject({ code: "directory_snapshot_expired" })
    const last = await serveNext(sync, "phone", cursor, direct)
    const exact = wireBytes(resultFrame(direct.id, last))
    expect(await serveNext(sync, "phone", cursor, { ...direct, bytes: exact })).toEqual(last)
    await expect(serveNext(sync, "phone", cursor, { ...direct, bytes: exact - 1 })).rejects.toMatchObject({ code: "directory_entry_too_large" })
    for (const scenario of vectors.continuationCases) {
      for (const request of scenario.requests) {
        now = 1000 + request.elapsedSincePublishMs
        if ("expectedErrorCode" in request) {
          await expect(serveNext(sync, "phone", cursor, relay)).rejects.toMatchObject({ code: request.expectedErrorCode })
        } else expect(await serveNext(sync, "phone", cursor, relay)).toEqual(last)
      }
    }
    await sync.close()
  }))

  test("only newly served owner pages renew idle expiry up to the publication deadline", () => fixture(async store => {
    for (let i = 0; i < 8; i++) store.createSession({ agent: "codex" })
    let now = 0
    const sync = new DirectorySync(store, () => ({ eventWatermark: 0, present: sessionPublic }), { targetBytes: 512, now: () => now })
    const gone = { code: "directory_snapshot_expired" }
    try {
      const untouched = await sync.open("phone", undefined, direct)
      now += 300_000
      await expect(serveNext(sync, "phone", untouched.nextCursor!, direct)).rejects.toMatchObject(gone)

      const idle = await sync.open("phone", undefined, direct)
      now += 230_000
      const second = await serveNext(sync, "phone", idle.nextCursor!, direct)
      now += 299_999
      expect(await serveNext(sync, "phone", idle.nextCursor!, relay)).toEqual(second)
      await expect(serveNext(sync, "other", second.nextCursor!, direct)).rejects.toMatchObject(gone)
      await expect(serveNext(sync, "phone", second.nextCursor!, { ...direct, bytes: 1 })).rejects.toMatchObject({ code: "directory_entry_too_large" })
      now++
      await expect(serveNext(sync, "phone", second.nextCursor!, direct)).rejects.toMatchObject(gone)

      const published = now
      let page = await sync.open("phone", undefined, direct)
      for (const [i, elapsed] of [230_000, 460_000, 690_000, 899_999].entries()) {
        now = published + elapsed
        page = await serveNext(sync, "phone", page.nextCursor!, direct)
        expect(page.index).toBe(i + 1)
      }
      now = published + 900_000
      await expect(serveNext(sync, "phone", page.nextCursor!, direct)).rejects.toMatchObject(gone)
    } finally { await sync.close() }
  }))

  test("capture deadline and aggregate disk quota release the SQLite reader", () => fixture(async store => {
    for (let i = 0; i < 2; i++) store.createSession({ agent: "codex" })
    let now = 0
    let slow = true
    const sync = new DirectorySync(store, () => ({
      eventWatermark: 0,
      present(row) {
        if (slow) now += 31_000
        return sessionPublic(row)
      },
    }), { targetBytes: 512, now: () => now, hostBytes: 1800 })
    await expect(sync.open("phone", undefined, direct)).rejects.toMatchObject({ code: "directory_snapshot_limit" })
    slow = false
    const first = await sync.open("phone", undefined, direct)
    await expect(sync.open("phone", undefined, direct)).rejects.toMatchObject({ code: "directory_snapshot_limit" })
    const checkpoint = store.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()
    expect(checkpoint).toMatchObject({ busy: 0, log: 0 })
    now += 300_000
    await expect(serveNext(sync, "phone", first.nextCursor!, direct)).rejects.toMatchObject({ code: "directory_snapshot_expired" })
    expect((await sync.open("phone", undefined, direct)).records.length).toBe(1)
    await sync.close()
  }))

  test("scratch disk exhaustion releases both capture slots, bytes and descriptors", () => fixture(async (store, dir) => {
    for (let i = 0; i < 2; i++) store.createSession({ agent: "codex" })
    const createError = Object.assign(new Error("fixture create"), { code: "ENOSPC" })
    const writeError = Object.assign(new Error("fixture write"), { code: "EDQUOT" })
    let attempts = 0
    let failedFile: FileHandle | undefined
    const sync = new DirectorySync(store, () => ({ eventWatermark: 0, present: sessionPublic }), {
      targetBytes: 512, hostBytes: 2600, scratchDir: dir,
      async openScratch(path: string) {
        const attempt = ++attempts
        if (attempt === 1) throw createError
        const file = await open(path, "wx+", 0o600)
        if (attempt === 2) {
          failedFile = file
          const write = file.writeFile.bind(file)
          let written = false
          file.writeFile = async (...args) => {
            if (written) throw writeError
            written = true
            await write(...args)
          }
        }
        return file
      },
    })
    try {
      const [creation, write] = await Promise.allSettled([sync.open("a", undefined, direct), sync.open("b", undefined, direct)])
      expect(creation).toMatchObject({ status: "rejected", reason: { code: "directory_snapshot_limit", cause: createError } })
      expect(write).toMatchObject({ status: "rejected", reason: { code: "directory_snapshot_limit", cause: writeError } })
      expect(failedFile?.fd).toBe(-1)
      expect(store.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0, log: 0 })
      expect(readdirSync(dir).filter(name => !name.startsWith("store.db"))).toEqual([])
      const recovered = await Promise.all([sync.open("a", undefined, direct), sync.open("b", undefined, direct)])
      expect(recovered.every(page => !!page.nextCursor)).toBe(true)
    } finally { await sync.close() }
  }))

  test("releasesExpiredFailedAndOverQuotaSnapshots", () => fixture(async (store, dir) => {
    store.createSession({ agent: "codex" })
    let fail = true
    const sync = new DirectorySync(store, () => ({
      eventWatermark: 0,
      present(row) {
        if (fail) throw new Error("fixture projection failed")
        return sessionPublic(row)
      },
    }), { scratchDir: dir, snapshotBytes: 4096, hostBytes: 4096 })
    const first = sync.open("a", undefined, direct)
    const second = sync.open("b", undefined, direct)
    await Promise.all([
      expect(sync.open("c", undefined, direct)).rejects.toMatchObject({ code: "directory_snapshot_limit" }),
      expect(first).rejects.toThrow("fixture projection failed"),
      expect(second).rejects.toThrow("fixture projection failed"),
    ])
    fail = false
    expect((await sync.open("a", undefined, direct)).nextCursor).toBeNull()
    const row = store.createSession({ agent: "codex", title: "中".repeat(2000) })
    await expect(sync.open("b", undefined, direct)).rejects.toMatchObject({ code: "directory_snapshot_limit" })
    store.deleteSession(row.id)
    expect((await sync.open("a", undefined, direct)).records.length).toBe(1)
    expect(readdirSync(dir).filter(name => !name.startsWith("store.db"))).toEqual([])
    await sync.close()
  }))

  test("openRaw and nextRaw produce identical wire JSON frames without JSON.parse round-trip", () => fixture(async (store, dir) => {
    for (let i = 0; i < 6; i += 1) store.createSession({ agent: "codex", title: `raw-splice-${i}-${"x".repeat(120)}` })
    const sync = new DirectorySync(store, () => ({
      eventWatermark: 0,
      present: (row) => sessionPublic(row),
    }), { scratchDir: dir, targetBytes: 2_000 })
    try {
      const page0Parsed = await sync.open("owner-raw", undefined, direct)
      const page0RawJson = await sync.openRaw("owner-raw", undefined, direct)
      const rawFramed = encodeRawResultFrame(direct.id, page0RawJson, direct.bytes)
      expect(rawFramed.oversized).toBe(false)
      const parsedFromRaw = JSON.parse(rawFramed.raw) as { result: DirectorySyncPage }
      expect(parsedFromRaw.result.records).toEqual(page0Parsed.records)
      expect(page0Parsed.nextCursor).not.toBeNull()

      const nextRawRes = await sync.nextRaw("owner-raw", page0Parsed.nextCursor!, direct)
      nextRawRes.admit(() => true)
      const nextRawFramed = encodeRawResultFrame(direct.id, nextRawRes.pageJson, direct.bytes)
      expect(nextRawFramed.oversized).toBe(false)
      const page1FromNext = await serveNext(sync, "owner-raw", page0Parsed.nextCursor!, direct)
      expect((JSON.parse(nextRawFramed.raw) as { result: DirectorySyncPage }).result).toEqual(page1FromNext)
    } finally {
      await sync.close()
    }
  }))

  test("volatile-only extraDeltaIds row falls back to full snapshot without emitting stale delta version", () => fixture(async (store, dir) => {
    const session = store.createSession({ title: "Volatile", agent: "claude" })
    let volatileOnly = false
    const sync = new DirectorySync(
      store,
      () => ({
        eventWatermark: 1,
        present: (row) => sessionPublic(row, volatileOnly ? { backgroundOpen: 1 } : {}),
        extraDeltaIds: () => (volatileOnly ? [session.id] : []),
      }),
      { scratchDir: dir },
    )
    try {
      const initial = await sync.open("owner-v", undefined, direct)
      expect(initial.mode).toBe("full")
      const base = { epoch: initial.epoch, version: initial.targetVersion }
      volatileOnly = true
      const next = await sync.open("owner-v", base, direct)
      expect(next.mode).toBe("full")
      expect(next.records.some((record) => record.kind === "upsert" && record.session.id === session.id)).toBe(true)
    } finally {
      await sync.close()
    }
  }))
})
