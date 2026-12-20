// Gemini CLI 0.70 stores main conversations in a project-scoped JSONL journal.
import { lstat, open, readdir, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import { arr, obj, str } from "./json"
import { sanitizeHandoffTitle } from "../handoff/title"
import type { ExternalSession } from "./types"

const JOURNAL_PREFIX_BYTES = 64 * 1024
const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const GEMINI_CACHE_MAX = 512
const projectCwdCache = new Map<string, { mtimeMs: number; size: number; cwd: string | undefined }>()
const journalCache = new Map<string, { mtimeMs: number; size: number; entry: ExternalSession | undefined }>()

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT"

async function projectDirectories(root: string) {
  try {
    return await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
}

function lineObject(line: string) {
  try {
    return obj(JSON.parse(line))
  } catch {
    // The tail may end in the middle of a record while Gemini is writing.
    return {}
  }
}

async function projectCwd(directory: string): Promise<string | undefined> {
  try {
    const marker = join(directory, ".project_root")
    const info = await lstat(marker)
    if (!info.isFile() || info.size > 4096) return undefined
    const cached = projectCwdCache.get(marker)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      if (cached.cwd && !(await stat(cached.cwd).then((s) => s.isDirectory()).catch(() => false))) {
        projectCwdCache.delete(marker)
        return undefined
      }
      return cached.cwd
    }
    const cwd = (await Bun.file(marker).text()).trim()
    const valid = isAbsolute(cwd) && (await stat(cwd)).isDirectory() ? cwd : undefined
    projectCwdCache.delete(marker)
    projectCwdCache.set(marker, { mtimeMs: info.mtimeMs, size: info.size, cwd: valid })
    if (projectCwdCache.size > GEMINI_CACHE_MAX) {
      const oldest = projectCwdCache.keys().next().value
      if (oldest !== undefined) projectCwdCache.delete(oldest)
    }
    return valid
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
}

async function journalEntry(path: string, cwd: string, since: number): Promise<ExternalSession | undefined> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.mtimeMs < since) return undefined
    const cached = journalCache.get(path)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      journalCache.delete(path)
      journalCache.set(path, cached)
      return cached.entry ? { ...cached.entry, cwd } : undefined
    }
    const file = await open(path)
    try {
      const len = Math.min(info.size, JOURNAL_PREFIX_BYTES)
      const buffer = Buffer.allocUnsafe(len)
      const { bytesRead } = len > 0 ? await file.read(buffer, 0, len, 0) : { bytesRead: 0 }
      const [first = "", ...rows] = buffer.toString("utf8", 0, bytesRead).split("\n")
      const header = lineObject(first)
      const nativeId = str(header.sessionId)
      if (!SESSION_ID.test(nativeId) || header.kind !== "main") {
        journalCache.delete(path)
        journalCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, entry: undefined })
        return undefined
      }
      const userRows = rows.map(lineObject).filter((row) => row.type === "user")
      let cleanTitle = ""
      for (const row of userRows) {
        const content = row.content
        const text = typeof content === "string" ? content : arr(content).map((part) => str(obj(part).text)).join(" ")
        cleanTitle = sanitizeHandoffTitle(text)
        if (cleanTitle) break
      }
      const entry: ExternalSession = {
        nativeId, cwd, updatedAt: info.mtimeMs,
        title: cleanTitle || basename(cwd),
        ...(userRows.length > 0 ? { hasHistory: true } : {}),
      }
      journalCache.delete(path)
      journalCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, entry })
      if (journalCache.size > GEMINI_CACHE_MAX) {
        const oldest = journalCache.keys().next().value
        if (oldest !== undefined) journalCache.delete(oldest)
      }
      return entry
    } finally {
      await file.close()
    }
  } catch (error) {
    if (missing(error)) {
      journalCache.delete(path)
      return undefined
    }
    throw error
  }
}

/** Discovers ids only. The running Gemini ACP server still loads and validates the original conversation. */
export async function listGeminiJournals(
  { cwd, since, limit }: { cwd?: string; since: number; limit: number },
  root = join(Bun.env.GEMINI_CLI_HOME || homedir(), ".gemini", "tmp"),
): Promise<ExternalSession[]> {
  const requested = cwd ? await realpath(cwd).catch((error: unknown) => {
    if (missing(error)) return undefined
    throw error
  }) : undefined
  if (cwd && !requested) return []
  const sessions = new Map<string, ExternalSession>()
  for (const project of await projectDirectories(root)) {
    if (!project.isDirectory()) continue
    const directory = join(root, project.name)
    const projectDir = await projectCwd(directory)
    if (!projectDir || (requested && await realpath(projectDir) !== requested)) continue
    const chats = join(directory, "chats")
    for (const journal of await projectDirectories(chats)) {
      if (!journal.isFile() || !journal.name.startsWith("session-") || !journal.name.endsWith(".jsonl")) continue
      const entry = await journalEntry(join(chats, journal.name), cwd ?? projectDir, since)
      if (!entry) continue
      if ((sessions.get(entry.nativeId)?.updatedAt ?? 0) < entry.updatedAt) sessions.set(entry.nativeId, entry)
    }
  }
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
}
