// DeepSeek Harness 0.2.2 lists and resumes ACP sessions but has no session/load.
import { readdir, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import { createReadStream } from "node:fs"
import { createZstdDecompress } from "node:zlib"
import { isWorkerPoolEnabled, sharedCpuPool } from "../worker-pool"
import { arr, obj, str } from "./json"
import type { ExternalSession, HistoryEntry } from "./types"

const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const MAX_JOURNAL_BYTES = 128 * 1024 * 1024
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"

function sessionsDir() {
  return join(Bun.env.DSH_HOME || join(homedir(), ".dsh"), "sessions")
}

async function directories(path: string) {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
}

async function journals(root: string, wanted: Set<string>) {
  const found = new Map<string, { path: string; updatedAt: number }>()
  for (const project of await directories(root)) {
    const directory = join(root, project.name)
    for (const session of await directories(directory)) {
      if (!wanted.has(session.name)) continue
      const path = join(directory, session.name, "session.v4.jsonl.zstd")
      const info = await stat(path).catch((error: unknown) => {
        if (missing(error)) return undefined
        throw error
      })
      if (info?.isFile() && (found.get(session.name)?.updatedAt ?? 0) < info.mtimeMs) {
        found.set(session.name, { path, updatedAt: info.mtimeMs })
      }
    }
  }
  return found
}

export async function listDeepSeekJournals(
  records: unknown[],
  { cwd, since, limit }: { cwd?: string; since: number; limit: number },
  root = sessionsDir(),
): Promise<ExternalSession[]> {
  const candidates = records.map(obj).filter((entry) => ID.test(str(entry.sessionId)) && isAbsolute(str(entry.cwd)) && (!cwd || cwd === entry.cwd))
  if (!candidates.length) return []
  const found = await journals(root, new Set(candidates.map((entry) => str(entry.sessionId))))
  const sessions: ExternalSession[] = []
  for (const entry of candidates) {
    const nativeId = str(entry.sessionId)
    const directory = str(entry.cwd)
    const journal = found.get(nativeId)
    if (!journal || journal.updatedAt < since) continue
    if (!(await stat(directory).catch((error: unknown) => {
      if (missing(error)) return undefined
      throw error
    }))?.isDirectory()) continue
    sessions.push({ nativeId, cwd: directory, title: str(entry.title) || basename(directory), updatedAt: journal.updatedAt })
  }
  return sessions.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
}

async function* journalLines(path: string): AsyncGenerator<string> {
  const input = createReadStream(path)
  const decoded = createZstdDecompress()
  input.on("error", (error) => decoded.destroy(error))
  input.pipe(decoded)
  const decoder = new TextDecoder()
  let pending: string[] = []
  let size = 0
  try {
    for await (const chunk of decoded) {
      size += chunk.length
      if (size > MAX_JOURNAL_BYTES) throw new Error("DeepSeek Harness session journal is too large to import")
      const lines = decoder.decode(chunk, { stream: true }).split("\n")
      const tail = lines.pop()!
      if (lines.length) {
        lines[0] = pending.join("") + lines[0]
        pending = []
        yield* lines
      }
      if (tail) pending.push(tail)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    yield pending.join("") + decoder.decode()
  } finally {
    input.destroy()
    decoded.destroy()
  }
}

export async function readDeepSeekJournalInline(nativeId: string, cwd: string, root = sessionsDir()): Promise<HistoryEntry[]> {
  if (!ID.test(nativeId)) throw new Error("Invalid DeepSeek Harness session ID")
  const journal = (await journals(root, new Set([nativeId]))).get(nativeId)
  if (!journal) throw new Error("DeepSeek Harness session journal is missing")
  const file = Bun.file(journal.path)
  if (file.size > MAX_JOURNAL_BYTES) throw new Error("DeepSeek Harness session journal is too large to import")
  const entries: HistoryEntry[] = []
  let first = true
  for await (const line of journalLines(journal.path)) {
    if (first) {
      first = false
      const header = obj(JSON.parse(line))
      if (header.type !== "session" || header.version !== 4 || header.id !== nativeId || !isAbsolute(str(header.cwd))
        || await realpath(str(header.cwd)) !== await realpath(cwd)) {
        throw new Error("DeepSeek Harness session journal did not match the original session and workspace")
      }
      continue
    }
    if (!line.trim()) continue
    const row = obj(JSON.parse(line))
    const data = obj(row.data)
    const user = row.type === "user/message" && obj(data.source).kind === "user"
    if (!user && row.type !== "assistant/message") continue
    const message = user ? data : obj(data.message)
    const text = arr(message.content).map(obj).filter((part) => part.type === "text").map((part) => str(part.text)).join("\n").trim()
    if (!text || typeof row.seq !== "number") continue
    entries.push({ type: user ? "user" : "text", id: `dsh:${nativeId}:${row.seq}`, text, at: typeof row.time === "number" ? row.time : undefined })
  }
  return entries
}

export async function readDeepSeekJournal(nativeId: string, cwd: string, root = sessionsDir()): Promise<HistoryEntry[]> {
  if (!isWorkerPoolEnabled()) return readDeepSeekJournalInline(nativeId, cwd, root)
  return sharedCpuPool().exec({ kind: "parseDeepSeekJournal", nativeId, cwd, root })
}
