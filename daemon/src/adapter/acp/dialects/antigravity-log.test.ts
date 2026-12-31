import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CHECKPOINT_STEP,
  ERROR_MESSAGE_STEP,
  PLANNER_RESPONSE_STEP,
  STEP_DONE,
  SYSTEM_MESSAGE_STEP,
  USER_INPUT_STEP,
  parseStepMetadata,
  protoLengthDelimited,
  protoVarint,
  readAntigravityLogSummary,
} from "./antigravity-log"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  let v = value
  while (v >= 0x80) {
    bytes.push((v % 128) | 0x80)
    v = Math.floor(v / 128)
  }
  bytes.push(v)
  return bytes
}

function pbVarint(field: number, value: number): Uint8Array {
  return new Uint8Array([...encodeVarint(field * 8), ...encodeVarint(value)])
}

function pbBytes(field: number, payload: Uint8Array | string): Uint8Array {
  const data = typeof payload === "string" ? new TextEncoder().encode(payload) : payload
  return new Uint8Array([...encodeVarint(field * 8 + 2), ...encodeVarint(data.length), ...data])
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

function makeMetadata(opts: { createdSec?: number; inputTokens?: number; errors?: string[]; extraOkAttempt?: boolean }): Uint8Array {
  const parts: Uint8Array[] = []
  if (opts.createdSec !== undefined) parts.push(pbBytes(1, pbVarint(1, opts.createdSec)))
  if (opts.inputTokens !== undefined) parts.push(pbBytes(9, pbVarint(2, opts.inputTokens)))
  for (const err of opts.errors ?? []) {
    parts.push(pbBytes(28, pbBytes(3, err)))
  }
  if (opts.extraOkAttempt) {
    parts.push(pbBytes(28, concatBytes(pbBytes(2, new Uint8Array([0x10, 0x01])), pbBytes(4, "trace123"))))
  }
  return concatBytes(...parts)
}

function createDb(opts: { withExecutorMetadata?: boolean; loopLastStep?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rudder-agy-log-"))
  dirs.push(dir)
  const dbPath = join(dir, "session.db")
  const db = new Database(dbPath)
  db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY AUTOINCREMENT, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB)")
  if (opts.withExecutorMetadata) {
    db.run("CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB)")
    if (opts.loopLastStep !== undefined) {
      db.run("INSERT INTO executor_metadata (data) VALUES (?)", [pbVarint(3, opts.loopLastStep)])
    }
  }
  const flush = () => {
    db.run("PRAGMA wal_checkpoint(TRUNCATE)")
    for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true })
  }
  const addStep = (stepType: number, status: number, metadata?: Uint8Array) => {
    db.run("INSERT INTO steps (step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?)", [
      stepType,
      status,
      new Uint8Array(12),
      metadata ?? null,
    ])
    const row = db.query("SELECT last_insert_rowid() AS id").get() as { id: number }
    return row.id
  }
  const setStatus = (idx: number, status: number, metadata?: Uint8Array) => {
    if (metadata !== undefined) {
      db.run("UPDATE steps SET status = ?, metadata = ? WHERE idx = ?", [status, metadata, idx])
    } else {
      db.run("UPDATE steps SET status = ? WHERE idx = ?", [status, idx])
    }
  }
  const close = () => {
    flush()
    db.close()
  }
  return { dbPath, db, addStep, setStatus, flush, close }
}

describe("antigravity-log", () => {
  test("protoVarint and protoLengthDelimited handle valid and truncated bytes safely", () => {
    const buf = concatBytes(pbVarint(3, 466), pbBytes(28, "err-a"), pbBytes(28, "err-b"))
    expect(protoVarint(buf, 3)).toBe(466)
    expect(protoVarint(buf, 9)).toBeUndefined()
    expect(protoLengthDelimited(buf, 28).map((b) => new TextDecoder().decode(b))).toEqual(["err-a", "err-b"])

    // Truncated length-delimited field claiming 999 bytes when only 2 remain.
    const corrupt = new Uint8Array([28 * 8 + 2, 0xe7, 0x07, 0x61, 0x62])
    expect(protoLengthDelimited(corrupt, 28)).toEqual([])
    expect(protoVarint(corrupt, 3)).toBeUndefined()
  })

  test("parseStepMetadata extracts created_at, input_tokens, and only error field 28 entries", () => {
    const meta = makeMetadata({
      createdSec: 1_798_186_587,
      inputTokens: 614_748,
      errors: ["write: broken pipe", "EOF"],
      extraOkAttempt: true,
    })
    expect(parseStepMetadata(meta)).toEqual({
      startedAt: 1_798_186_587_000,
      inputTokens: 614_748,
      failedAttempts: 2,
    })
    // Empty error string in field 28.3 is ignored.
    expect(parseStepMetadata(pbBytes(28, pbBytes(3, "")))).toEqual({ failedAttempts: 0 })
    // Out-of-range timestamp seconds are omitted.
    expect(parseStepMetadata(makeMetadata({ createdSec: 123, inputTokens: 0 }))).toEqual({
      inputTokens: 0,
      failedAttempts: 0,
    })
    // Null, empty, and truncated inputs never throw.
    expect(parseStepMetadata(null)).toEqual({ failedAttempts: 0 })
    expect(parseStepMetadata(undefined)).toEqual({ failedAttempts: 0 })
    expect(parseStepMetadata(new Uint8Array())).toEqual({ failedAttempts: 0 })
    expect(parseStepMetadata(new Uint8Array([0x0a, 0x99, 0x01]))).toEqual({ failedAttempts: 0 })
  })

  test("classifies CHECKPOINT statuses into running, done, and aborted", async () => {
    const runningStatuses = [1, 2, 8, 9, 11]
    const abortedStatuses = [4, 5, 6, 7, 10, 12]
    for (const status of runningStatuses) {
      const fixture = createDb()
      fixture.addStep(CHECKPOINT_STEP, status, makeMetadata({ createdSec: 1_798_186_587, inputTokens: 614_748 }))
      fixture.flush()
      const summary = await readAntigravityLogSummary(fixture.dbPath)
      expect(summary?.checkpoint).toMatchObject({
        status,
        state: "running",
        startedAt: 1_798_186_587_000,
        tokensBefore: 614_748,
        failedAttempts: 0,
      })
      fixture.close()
    }
    {
      const fixture = createDb()
      fixture.addStep(CHECKPOINT_STEP, STEP_DONE, makeMetadata({ inputTokens: 500_000 }))
      fixture.flush()
      const summary = await readAntigravityLogSummary(fixture.dbPath)
      expect(summary?.checkpoint?.state).toBe("done")
      expect(summary?.checkpoint?.tokensBefore).toBe(500_000)
      fixture.close()
    }
    for (const status of abortedStatuses) {
      const fixture = createDb()
      fixture.addStep(CHECKPOINT_STEP, status)
      fixture.flush()
      const summary = await readAntigravityLogSummary(fixture.dbPath)
      expect(summary?.checkpoint?.state).toBe("aborted")
      fixture.close()
    }
  })

  test("populates postCheckpointInputTokens only from a PLANNER_RESPONSE strictly after checkpoint.idx", async () => {
    const fixture = createDb()
    fixture.addStep(PLANNER_RESPONSE_STEP, STEP_DONE, makeMetadata({ inputTokens: 700_000 }))
    fixture.addStep(CHECKPOINT_STEP, STEP_DONE, makeMetadata({ inputTokens: 614_748 }))
    fixture.flush()
    const before = await readAntigravityLogSummary(fixture.dbPath)
    expect(before?.postCheckpointInputTokens).toBeUndefined()

    fixture.addStep(PLANNER_RESPONSE_STEP, STEP_DONE, makeMetadata({ inputTokens: 36_711 }))
    fixture.flush()
    const after = await readAntigravityLogSummary(fixture.dbPath)
    expect(after?.postCheckpointInputTokens).toBe(36_711)
    fixture.close()
  })

  test("reports activeStepRetryCount only while the step is active and clears it on DONE", async () => {
    const fixture = createDb()
    const cpIdx = fixture.addStep(CHECKPOINT_STEP, 2, makeMetadata({ errors: ["broken pipe", "timeout"], extraOkAttempt: true }))
    fixture.flush()
    const whileRunning = await readAntigravityLogSummary(fixture.dbPath)
    expect(whileRunning?.activeStepRetryCount).toBe(2)
    expect(whileRunning?.activeStepRetryIdx).toBe(cpIdx)

    fixture.setStatus(cpIdx, STEP_DONE)
    fixture.flush()
    const whileDone = await readAntigravityLogSummary(fixture.dbPath)
    expect(whileDone?.activeStepRetryCount).toBe(0)
    expect(whileDone?.activeStepRetryIdx).toBe(-1)

    // When both CHECKPOINT and a newer PLANNER_RESPONSE are active with errors, picks highest idx.
    const cp2 = fixture.addStep(CHECKPOINT_STEP, 2, makeMetadata({ errors: ["e1"] }))
    const pr2 = fixture.addStep(PLANNER_RESPONSE_STEP, 2, makeMetadata({ errors: ["e1", "e2", "e3"] }))
    expect(pr2).toBeGreaterThan(cp2)
    fixture.flush()
    const both = await readAntigravityLogSummary(fixture.dbPath)
    expect(both?.activeStepRetryIdx).toBe(pr2)
    expect(both?.activeStepRetryCount).toBe(3)
    fixture.close()
  })

  test("preserves mark exclusions, tailErrors boundary, WAL-less immutable read, and loop/answer fallback", async () => {
    const fixture = createDb({ withExecutorMetadata: true, loopLastStep: 2 })
    fixture.addStep(PLANNER_RESPONSE_STEP, STEP_DONE)
    const err1 = fixture.addStep(ERROR_MESSAGE_STEP, STEP_DONE)
    fixture.addStep(SYSTEM_MESSAGE_STEP, STEP_DONE)
    const err2 = fixture.addStep(ERROR_MESSAGE_STEP, STEP_DONE)
    fixture.close()

    const s1 = await readAntigravityLogSummary(fixture.dbPath)
    expect(s1).toBeDefined()
    expect(s1!.tailErrors).toBe(2)
    expect(s1!.lastErrorIdx).toBe(err2)
    expect(err2).toBeGreaterThan(err1)
    expect(s1!.loopStopped).toBe(false)
    expect(s1!.mark).toContain("[1,3,12,null]")

    // USER_INPUT breaks the trailing error streak.
    const db2 = new Database(fixture.dbPath)
    db2.run("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)", [USER_INPUT_STEP, STEP_DONE, new Uint8Array(12)])
    db2.run("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)", [ERROR_MESSAGE_STEP, STEP_DONE, new Uint8Array(12)])
    db2.run("PRAGMA wal_checkpoint(TRUNCATE)")
    db2.close()
    for (const suffix of ["-wal", "-shm"]) rmSync(`${fixture.dbPath}${suffix}`, { force: true })

    const s2 = await readAntigravityLogSummary(fixture.dbPath)
    expect(s2!.tailErrors).toBe(1)

    // Without executor_metadata table, `answer` checks last step after `start`.
    const noLoop = createDb()
    const uIdx = noLoop.addStep(USER_INPUT_STEP, STEP_DONE)
    noLoop.addStep(PLANNER_RESPONSE_STEP, STEP_DONE)
    noLoop.close()
    const s3 = await readAntigravityLogSummary(noLoop.dbPath, uIdx)
    expect(s3!.loopStopped).toBeUndefined()
    expect(s3!.answer).toBe(true)
  })

  test("sets busy_timeout=250 and query_only=ON when opening live WAL DB", async () => {
    const live = createDb()
    live.db.run("PRAGMA journal_mode=WAL")
    live.addStep(USER_INPUT_STEP, STEP_DONE)
    try {
      const summary = await readAntigravityLogSummary(live.dbPath)
      expect(summary).toBeDefined()
      const { readFileSync } = await import("node:fs")
      const src = readFileSync(join(import.meta.dir, "antigravity-log.ts"), "utf8")
      expect(src).toContain('db.exec("PRAGMA busy_timeout=250")')
      expect(src).toContain('db.exec("PRAGMA query_only=ON")')
    } finally {
      live.close()
    }
  })
})
