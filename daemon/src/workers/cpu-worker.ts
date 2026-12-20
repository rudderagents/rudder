import { createHash } from "node:crypto"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readDeepSeekJournalInline } from "../adapter/deepseek-session-store"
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
