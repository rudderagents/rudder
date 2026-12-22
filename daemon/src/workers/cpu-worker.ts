import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readDeepSeekJournalInline } from "../adapter/deepseek-session-store"
import { readTranscript } from "../handoff/claude-transcript"
import { INLINE_MATCH_UNITS, type MatchSummary, matchLongRow, matchSummary } from "../message-search"
import { RustFfiError, rustImageEncodeJpeg, rustImageEncodeJpegLadder, RustStatus } from "../native/rust-bridge"

export type SearchBatchItem = {
  id: string
  text: string
}

export type ImageLadderRung = readonly [edge: number, quality: number]

export type CpuWorkerTask =
  | {
      id: number
      kind: "parseDeepSeekJournal"
      nativeId: string
      cwd: string
      root?: string
    }
  | {
      id: number
      kind: "matchSearchBatch"
      needle: string
      rangeLimit: number
      items: SearchBatchItem[]
    }
  | {
      id: number
      kind: "imageEncodeJpegFile"
      sourcePath: string
      outPath: string
      maxEdge: number
      quality: number
    }
  | {
      id: number
      kind: "imageEncodeJpegLadder"
      sourcePath: string
      outPath: string
      ladder: ReadonlyArray<ImageLadderRung>
      maxBytes: number
    }
  | {
      id: number
      kind: "imageEncodeJpegBytes"
      data: Uint8Array
      maxEdge: number
      quality: number
    }
  | {
      id: number
      kind: "sha256Hex"
      data: Uint8Array
    }
  | {
      id: number
      kind: "screenPrepare"
      data: Uint8Array
      cacheKey: string
      cacheDir: string
      maxEdge: number
      quality: number
      encode: boolean
    }
  | {
      id: number
      kind: "base64Decode"
      value: string
      emptyAllowed: boolean
    }
  | {
      id: number
      kind: "antigravityLogSummary"
      dbPath: string
      start?: number
      loopLastStepField: number
      plannerResponseStep: number
      stepDone: number
    }
  | {
      id: number
      kind: "parseClaudeTranscript"
      text: string
    }

export type CpuWorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string; code?: string }

export type SearchBatchMatch = { id: string } & MatchSummary

function encodeRequired(bytes: Uint8Array, maxEdge: number, quality: number): Buffer {
  const encoded = rustImageEncodeJpeg(bytes, maxEdge, quality)
  if (!encoded) {
    throw Object.assign(new Error("native image encoder unavailable"), { code: "unsupported" })
  }
  return encoded
}

async function runImageEncodeJpegFile(
  task: Extract<CpuWorkerTask, { kind: "imageEncodeJpegFile" }>,
): Promise<{ bytes: number }> {
  const source = await readFile(task.sourcePath)
  const encoded = encodeRequired(source, task.maxEdge, task.quality)
  await writeFile(task.outPath, encoded, { mode: 0o600 })
  return { bytes: encoded.byteLength }
}

async function runImageEncodeJpegLadder(
  task: Extract<CpuWorkerTask, { kind: "imageEncodeJpegLadder" }>,
): Promise<{ bytes: number }> {
  const source = await readFile(task.sourcePath)
  try {
    const encoded = rustImageEncodeJpegLadder(source, task.ladder, task.maxBytes)
    if (!encoded) {
      throw Object.assign(new Error("native image encoder unavailable"), { code: "unsupported" })
    }
    await writeFile(task.outPath, encoded, { mode: 0o600 })
    return { bytes: encoded.byteLength }
  } catch (error) {
    if (error instanceof RustFfiError && error.code === RustStatus.ERR_FRAME_TOO_LARGE) {
      throw Object.assign(new Error(`thumbnail stayed over ${Math.round(task.maxBytes / 1024)} KB`), { code: "unsupported" })
    }
    throw error
  }
}

async function runImageEncodeJpegBytes(
  task: Extract<CpuWorkerTask, { kind: "imageEncodeJpegBytes" }>,
): Promise<{ data: Uint8Array }> {
  const encoded = encodeRequired(task.data, task.maxEdge, task.quality)
  return { data: encoded }
}

async function runScreenPrepare(
  task: Extract<CpuWorkerTask, { kind: "screenPrepare" }>,
): Promise<{ key: string; encoded?: Uint8Array }> {
  const contentHash = createHash("sha256").update(task.data).digest("hex")
  const key = createHash("sha256").update(JSON.stringify(["turn-preview-screen", task.cacheKey, contentHash])).digest("hex")
  const file = join(task.cacheDir, `${key}.jpg`)
  const hit = await stat(file).catch(() => null)
  if (hit?.isFile() || !task.encode) return { key }
  try {
    const encoded = rustImageEncodeJpeg(task.data, task.maxEdge, task.quality)
    return encoded ? { key, encoded } : { key }
  } catch {
    return { key }
  }
}

function base64Sextet(code: number): number {
  if (code >= 65 && code <= 90) return code - 65
  if (code >= 97 && code <= 122) return code - 71
  if (code >= 48 && code <= 57) return code + 4
  return code === 43 ? 62 : 63
}

function isBase64DataChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 43
    || code === 47
  )
}

function decodeBase64StrictWorker(value: string, emptyAllowed: boolean): Uint8Array {
  const len = value.length
  if (len === 0) {
    if (!emptyAllowed) throw Object.assign(new Error("data must be base64"), { code: "invalid" })
    return new Uint8Array()
  }
  if (len % 4 !== 0) throw Object.assign(new Error("data must be base64"), { code: "invalid" })
  let pad = 0
  if (value.charCodeAt(len - 1) === 61) {
    pad = 1
    if (value.charCodeAt(len - 2) === 61) pad = 2
  }
  const bodyEnd = len - pad
  for (let i = 0; i < bodyEnd; i += 1) {
    if (!isBase64DataChar(value.charCodeAt(i))) {
      throw Object.assign(new Error("data must be base64"), { code: "invalid" })
    }
  }
  if (pad === 2 && (base64Sextet(value.charCodeAt(len - 3)) & 0x0f) !== 0) {
    throw Object.assign(new Error("data must be base64"), { code: "invalid" })
  }
  if (pad === 1 && (base64Sextet(value.charCodeAt(len - 2)) & 0x03) !== 0) {
    throw Object.assign(new Error("data must be base64"), { code: "invalid" })
  }
  return Buffer.from(value, "base64")
}

export type AntigravityLogSummaryResult = {
  lastStep: number
  loopLast: number
  loopStopped: boolean | undefined
  mark: string
  answer?: boolean
}

function workerProtoVarint(bytes: Uint8Array, field: number): number | undefined {
  let at = 0
  const varint = () => {
    let value = 0
    for (let shift = 0; shift < 49; shift += 7) {
      if (at >= bytes.length) return undefined
      const byte = bytes[at++]!
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
    return undefined
  }
  while (at < bytes.length) {
    const key = varint()
    if (key === undefined) return undefined
    const wire = key % 8
    if (wire === 0) {
      const value = varint()
      if (value === undefined) return undefined
      if (Math.floor(key / 8) === field) return value
    } else if (wire === 2) {
      const length = varint()
      if (length === undefined) return undefined
      at += length
    } else if (wire === 1) at += 8
    else if (wire === 5) at += 4
    else return undefined
  }
  return undefined
}

async function runAntigravityLogSummary(
  task: Extract<CpuWorkerTask, { kind: "antigravityLogSummary" }>,
): Promise<AntigravityLogSummaryResult | undefined> {
  for (const target of [task.dbPath, `file:${task.dbPath}?immutable=1`]) {
    let db: Database | undefined
    try {
      db = new Database(target, { readonly: true })
      if (!db.query("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get()) return undefined
      const lastRow = db.query("SELECT max(idx) AS idx FROM steps").get() as { idx?: unknown } | null
      const last = typeof lastRow?.idx === "number" && Number.isFinite(lastRow.idx) ? lastRow.idx : -1
      const hasLoopTable = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'executor_metadata'").get())
      let loopStopped: boolean | undefined
      if (hasLoopTable) {
        const metaRow = db.query("SELECT data FROM executor_metadata ORDER BY idx DESC LIMIT 1").get() as { data?: unknown } | null
        if (!(metaRow?.data instanceof Uint8Array)) loopStopped = false
        else {
          const covered = workerProtoVarint(metaRow.data, task.loopLastStepField) ?? 0
          loopStopped = covered >= last
        }
      }
      const mark = JSON.stringify(
        db.query("SELECT idx, status, length(step_payload), length(metadata) FROM steps ORDER BY idx DESC LIMIT 3").values(),
      )
      let answer: boolean | undefined
      if (task.start !== undefined && loopStopped === undefined) {
        const step = db.query("SELECT step_type AS type, status FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1").get(task.start) as {
          type?: unknown
          status?: unknown
        } | null
        answer = step?.type === task.plannerResponseStep && step?.status === task.stepDone
      }
      return { lastStep: last, loopLast: last, loopStopped, mark, answer }
    } catch {
      const walExists = await stat(`${task.dbPath}-wal`).then(() => true, () => false)
      if (target !== task.dbPath || walExists) return undefined
    } finally {
      db?.close()
    }
  }
  return undefined
}

export async function handleCpuTask(task: CpuWorkerTask): Promise<unknown> {
  switch (task.kind) {
    case "parseDeepSeekJournal":
      return readDeepSeekJournalInline(task.nativeId, task.cwd, task.root)
    case "matchSearchBatch": {
      const results: SearchBatchMatch[] = []
      for (const item of task.items) {
        results.push({ id: item.id, ...matchSummary(item.text, task.needle, task.rangeLimit) })
      }
      return results
    }
    case "imageEncodeJpegFile":
      return runImageEncodeJpegFile(task)
    case "imageEncodeJpegLadder":
      return runImageEncodeJpegLadder(task)
    case "imageEncodeJpegBytes":
      return runImageEncodeJpegBytes(task)
    case "sha256Hex":
      return createHash("sha256").update(task.data).digest("hex")
    case "screenPrepare":
      return runScreenPrepare(task)
    case "base64Decode":
      return decodeBase64StrictWorker(task.value, task.emptyAllowed)
    case "antigravityLogSummary":
      return runAntigravityLogSummary(task)
    case "parseClaudeTranscript":
      return readTranscript(task.text)
  }
}

export async function handleCpuTaskInline(task: CpuWorkerTask): Promise<unknown> {
  switch (task.kind) {
    case "parseDeepSeekJournal":
      return readDeepSeekJournalInline(task.nativeId, task.cwd, task.root)
    case "matchSearchBatch": {
      const results: SearchBatchMatch[] = []
      for (let i = 0; i < task.items.length; i += 1) {
        const item = task.items[i]!
        if (i > 0) await new Promise<void>((resolve) => setImmediate(resolve))
        const summary = item.text.length > INLINE_MATCH_UNITS
          ? await matchLongRow(item.text, task.needle, task.rangeLimit)
          : matchSummary(item.text, task.needle, task.rangeLimit)
        results.push({ id: item.id, ...summary })
      }
      return results
    }
    case "imageEncodeJpegFile":
      return runImageEncodeJpegFile(task)
    case "imageEncodeJpegLadder":
      return runImageEncodeJpegLadder(task)
    case "imageEncodeJpegBytes":
      return runImageEncodeJpegBytes(task)
    case "sha256Hex":
      return createHash("sha256").update(task.data).digest("hex")
    case "screenPrepare":
      return runScreenPrepare(task)
    case "base64Decode":
      return decodeBase64StrictWorker(task.value, task.emptyAllowed)
    case "antigravityLogSummary":
      return runAntigravityLogSummary(task)
    case "parseClaudeTranscript":
      return readTranscript(task.text)
  }
}

function sendIpc(payload: CpuWorkerResponse) {
  const proc = process as unknown as { send?: (msg: CpuWorkerResponse) => void }
  proc.send?.(payload)
}

export function runCpuWorkerMain(): Promise<void> {
  return new Promise((resolve) => {
    process.on("message", async (raw: unknown) => {
      const task = raw as CpuWorkerTask | null
      if (!task || typeof task !== "object" || typeof task.id !== "number") return
      try {
        const result = await handleCpuTask(task)
        sendIpc({ id: task.id, ok: true, result })
      } catch (error) {
        const err = error as { code?: unknown }
        sendIpc({
          id: task.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(typeof err.code === "string" ? { code: err.code } : {}),
        })
      }
    })

    process.once("disconnect", () => {
      resolve()
      process.exit(0)
    })
  })
}

if (import.meta.main) {
  void runCpuWorkerMain()
}
