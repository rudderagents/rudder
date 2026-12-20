// CodeBuddy 2.185 advertises session/load but does not implement session/list.
import { open, readdir, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import { arr, obj, str } from "./json"
import type { ExternalSession } from "./types"

const SESSION_FILE = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i
const MAX_LINE_BYTES = 256 * 1024
const FAST_LINE_BYTES = 8_192
const SUMMARY_CACHE_MAX = 512
const summaryCache = new Map<string, { mtimeMs: number; size: number; session: ExternalSession | undefined }>()
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"

async function entries(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
}

// Journal discovery needs metadata and a short preview. Fast-slice ordinary short lines in C++,
// and only enter string-clipping when a line has giant strings (skipping excess quoted bytes via indexOf).
async function* previewRows(stream: AsyncIterable<Uint8Array>) {
  const line = Buffer.allocUnsafe(MAX_LINE_BYTES)
  let size = 0
  let quoted = false
  let escapeUnits = 0
  let stringBytes = 0
  let clipped = false
  for await (const raw of stream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
    let i = 0
    while (i < chunk.length) {
      if (size > line.length) {
        const nl = chunk.indexOf(10, i)
        if (nl < 0) break
        size = 0
        quoted = false
        escapeUnits = 0
        clipped = false
        i = nl + 1
        continue
      }
      if (!quoted && escapeUnits === 0 && size === 0) {
        const nl = chunk.indexOf(10, i)
        if (nl >= 0 && nl - i <= FAST_LINE_BYTES) {
          yield chunk.toString("utf8", i, nl)
          i = nl + 1
          continue
        }
      }
      if (quoted && clipped && escapeUnits === 0) {
        const q = chunk.indexOf(34, i)
        const b = chunk.indexOf(92, i)
        const nl = chunk.indexOf(10, i)
        let next = chunk.length
        if (q >= 0 && q < next) next = q
        if (b >= 0 && b < next) next = b
        if (nl >= 0 && nl < next) next = nl
        if (next >= chunk.length) break
        i = next
      }
      const byte = chunk[i++]!
      if (byte === 10) {
        if (size <= line.length) yield line.toString("utf8", 0, size)
        size = 0
        quoted = false
        escapeUnits = 0
        clipped = false
        continue
      }
      let keep = true
      if (!quoted) {
        if (byte === 34) { quoted = true; stringBytes = 0; clipped = false }
      } else if (!escapeUnits && byte === 34) {
        quoted = false
      } else {
        if (!escapeUnits && stringBytes >= FAST_LINE_BYTES) clipped = true
        keep = !clipped
        stringBytes++
        if (escapeUnits === -1) escapeUnits = byte === 117 ? 4 : 0
        else if (escapeUnits) escapeUnits--
        else if (byte === 92) escapeUnits = -1
      }
      if (keep) line[size++] = byte
    }
  }
  if (size && size <= line.length) yield line.toString("utf8", 0, size)
}

async function firstPrompt(path: string, id: string, since: number) {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch (error) {
    if (missing(error)) {
      summaryCache.delete(path)
      return undefined
    }
    throw error
  }
  if (!info.isFile() || info.mtimeMs < since) return undefined
  const cached = summaryCache.get(path)
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    summaryCache.delete(path)
    summaryCache.set(path, cached)
    return cached.session
  }
  const file = await open(path)
  try {
    let found: ExternalSession | undefined
    const stream = file.createReadStream({ autoClose: false })
    try {
      for await (const line of previewRows(stream)) {
        let row: Record<string, unknown>
        try {
          row = obj(JSON.parse(line))
        } catch {
          continue
        }
        const cwd = str(row.cwd)
        if (row.sessionId !== id || !isAbsolute(cwd)) continue
        found ??= { nativeId: id, cwd, updatedAt: info.mtimeMs, title: basename(cwd), hasHistory: true }
        if (row.type !== "message" || row.role !== "user") continue
        const text = arr(row.content).map((part) => str(obj(part).text)).join(" ").trim()
        if (text) {
          found = { nativeId: id, cwd, updatedAt: info.mtimeMs, title: text.slice(0, 160).split("\n", 1)[0] || basename(cwd), hasHistory: true }
          break
        }
      }
      summaryCache.delete(path)
      summaryCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, session: found })
      if (summaryCache.size > SUMMARY_CACHE_MAX) {
        const oldest = summaryCache.keys().next().value
        if (oldest !== undefined) summaryCache.delete(oldest)
      }
      return found
    } finally {
      stream.destroy()
    }
  } finally {
    await file.close()
  }
}

export async function listCodeBuddyJournals(
  { cwd, since, limit }: { cwd?: string; since: number; limit: number },
  root = join(Bun.env.CODEBUDDY_CONFIG_DIR || join(homedir(), ".codebuddy"), "projects"),
): Promise<ExternalSession[]> {
  const requested = cwd ? await realpath(cwd).catch((error: unknown) => {
    if (missing(error)) return undefined
    throw error
  }) : undefined
  if (cwd && !requested) return []

  const sessions = new Map<string, ExternalSession>()
  for (const project of await entries(root)) {
    if (!project.isDirectory()) continue
    const directory = join(root, project.name)
    for (const journal of await entries(directory)) {
      const id = journal.isFile() ? SESSION_FILE.exec(journal.name)?.[1] : undefined
      if (!id) continue
      try {
        const session = await firstPrompt(join(directory, journal.name), id, since)
        if (!session || !(await stat(session.cwd)).isDirectory()) continue
        if (requested && await realpath(session.cwd) !== requested) continue
        if ((sessions.get(id)?.updatedAt ?? 0) < session.updatedAt) sessions.set(id, { ...session, cwd: cwd ?? session.cwd })
      } catch (error) {
        if (!missing(error)) throw error
      }
    }
  }
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
}
