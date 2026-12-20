// pi's tool mapping and its own session files: `<agent dir>/sessions/--<cwd>--/<time>_<uuid>.jsonl`, a `session`
// header line, then one entry a line (`message`, `compaction`, `model_change`, …) linked by `parentId` into branches.
import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { arr, num, obj, str, type Json } from "./json"
import type { HistoryEntry, ToolDiff, ToolKind } from "./types"

export function toolKind(tool: string): ToolKind {
  if (/write|edit/i.test(tool)) return "edit"
  if (/bash|shell/i.test(tool)) return "execute"
  if (/^(read|ls)$/i.test(tool)) return "read"
  if (/grep|find|search/i.test(tool)) return "search"
  if (/fetch/i.test(tool)) return "fetch"
  return "other"
}

export function toolDetail(args: Json): string {
  const named = str(args.command) || str(args.path) || str(args.file_path) || str(args.pattern) || str(args.url)
  if (named) return named
  return Object.keys(args).length ? JSON.stringify(args) : ""
}

export function resultText(result: unknown): string {
  return arr(obj(result).content).map(obj).filter((part) => part.type === "text").map((part) => str(part.text)).join("")
}

export function toolDiffs(tool: string, args: Json, details: Json): ToolDiff[] | undefined {
  const path = str(args.path) || str(args.file_path)
  if (!path) return undefined
  const patch = str(details.patch)
  if (patch) return [{ path, patch }]
  if (tool === "edit") {
    const edits = arr(args.edits).map(obj).map((edit) => ({ path, oldText: str(edit.oldText), newText: str(edit.newText) }))
    return edits.length ? edits : undefined
  }
  if (tool === "write" && typeof args.content === "string") return [{ path, newText: args.content }]
  return undefined
}


export function sessionsRoot(): string {
  const dir = process.env.PI_CODING_AGENT_DIR?.trim()
  return dir ? join(dir, "sessions") : join(homedir(), ".pi", "agent", "sessions")
}

function parseLines(text: string): Json[] {
  const entries: Json[] = []
  let start = 0
  while (start < text.length) {
    const nl = text.indexOf("\n", start)
    const end = nl < 0 ? text.length : nl
    const line = text.slice(start, end)
    start = end + 1
    if (!line.trim()) continue
    try {
      entries.push(obj(JSON.parse(line)))
    } catch {}
  }
  return entries
}

async function parseLinesAsync(text: string, budgetMs = 4): Promise<Json[]> {
  const entries: Json[] = []
  let start = 0
  let sliceStart = Date.now()
  while (start < text.length) {
    const nl = text.indexOf("\n", start)
    const end = nl < 0 ? text.length : nl
    const line = text.slice(start, end)
    start = end + 1
    if (line.trim()) {
      try {
        entries.push(obj(JSON.parse(line)))
      } catch {}
    }
    if (Date.now() - sliceStart >= budgetMs && start < text.length) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      sliceStart = Date.now()
    }
  }
  return entries
}

function userText(content: unknown): string {
  if (typeof content === "string") return content
  return arr(content).map(obj).filter((part) => part.type === "text").map((part) => str(part.text)).join("\n")
}

/** The entries of the session's current branch (leaf = last entry written), oldest first. */
function activeBranch(entries: Json[]): Json[] {
  const byId = new Map<string, Json>()
  for (const entry of entries) if (str(entry.id) && entry.type !== "session") byId.set(str(entry.id), entry)
  const leaf = [...entries].reverse().find((entry) => entry.type !== "session" && str(entry.id))
  const branch: Json[] = []
  const seen = new Set<string>()
  for (let entry = leaf; entry && !seen.has(str(entry.id)); entry = byId.get(str(entry.parentId))) {
    seen.add(str(entry.id))
    branch.push(entry)
  }
  return branch.reverse()
}

function mapBranchEntries(branch: Json[]): HistoryEntry[] {
  const entries: HistoryEntry[] = []
  const tools = new Map<string, { card: Extract<HistoryEntry, { type: "tool" }>; args: Json }>()
  for (const entry of branch) {
    const parsed = Date.parse(str(entry.timestamp))
    const at = Number.isFinite(parsed) ? { at: parsed } : {}
    const base = `pi:${str(entry.id)}`
    if (entry.type === "compaction") {
      const tokensBefore = num(entry.tokensBefore)
      entries.push({ type: "compaction", id: base, state: "done", trigger: "auto", ...(tokensBefore !== undefined ? { tokensBefore } : {}), ...at })
      continue
    }
    if (entry.type !== "message") continue
    const message = obj(entry.message)
    if (message.role === "user") {
      const text = userText(message.content)
      if (text) entries.push({ type: "user", id: base, text, ...at })
    } else if (message.role === "assistant") {
      for (const [index, part] of arr(message.content).map(obj).entries()) {
        const id = `${base}:${index}`
        if (part.type === "text" && str(part.text)) entries.push({ type: "text", id, text: str(part.text), ...at })
        else if (part.type === "thinking" && str(part.thinking)) entries.push({ type: "reasoning", id, text: str(part.thinking), done: true, ...at })
        else if (part.type === "toolCall" && str(part.name)) {
          const tool = str(part.name)
          const card: Extract<HistoryEntry, { type: "tool" }> = { type: "tool", id: str(part.id) || id, tool, title: tool, kind: toolKind(tool),
            status: "cancelled", detail: toolDetail(obj(part.arguments)), ...at }
          tools.set(str(part.id), { card, args: obj(part.arguments) })
          entries.push(card)
        }
      }
    } else if (message.role === "toolResult") {
      const call = tools.get(str(message.toolCallId))
      if (!call) continue
      const { card, args } = call
      card.status = message.isError === true ? "failed" : "completed"
      const output = userText(message.content)
      if (output) card.output = output
      const diffs = message.isError === true ? undefined : toolDiffs(card.tool, args, obj(message.details))
      if (diffs) card.diffs = diffs
    }
  }
  return entries
}

export function piHistory(text: string): HistoryEntry[] {
  return mapBranchEntries(activeBranch(parseLines(text)))
}

export async function piHistoryAsync(text: string): Promise<HistoryEntry[]> {
  if (text.length <= 256 * 1024) return piHistory(text)
  return mapBranchEntries(activeBranch(await parseLinesAsync(text)))
}

const SUMMARY_CACHE_MAX = 512
const summaryCache = new Map<string, { mtimeMs: number; size: number; summary: { header: Json; firstUser?: string } | undefined }>()

/**
 * The header and the first user message's text, reading lines only until that message (at most `maxBytes`): files
 * carry the system prompt's `sections` and grow large, and listing needs only the start.
 */
export async function sessionSummary(path: string, maxBytes = 8 * 1024 * 1024): Promise<{ header: Json; firstUser?: string } | undefined> {
  const decoder = new TextDecoder()
  let buffer = ""
  let read = 0
  let header: Json | undefined
  const take = (line: string): boolean => {
    if (!line.trim()) return false
    let entry: Json
    try {
      entry = obj(JSON.parse(line))
    } catch {
      return !header
    }
    if (!header) {
      if (entry.type !== "session") return true
      header = entry
      return false
    }
    const message = obj(entry.message)
    if (entry.type !== "message" || message.role !== "user") return false
    const text = userText(message.content)
    if (!text) return false
    firstUser = text
    return true
  }
  let firstUser: string | undefined
  const stream = Bun.file(path).stream()
  try {
    for await (const chunk of stream) {
      read += chunk.byteLength
      buffer += decoder.decode(chunk, { stream: true })
      let start = 0
      let index = buffer.indexOf("\n", start)
      while (index >= 0) {
        const line = buffer.slice(start, index)
        start = index + 1
        if (take(line)) return header ? { header, firstUser } : undefined
        index = buffer.indexOf("\n", start)
      }
      if (start > 0) buffer = buffer.slice(start)
      if (read > maxBytes) break
    }
    buffer += decoder.decode()
    if (read <= maxBytes) take(buffer)
  } catch {
    return undefined
  }
  return header ? { header, firstUser } : undefined
}

export async function sessionSummaryCached(path: string, maxBytes = 8 * 1024 * 1024): Promise<{ header: Json; firstUser?: string } | undefined> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch {
    summaryCache.delete(path)
    return undefined
  }
  const hit = summaryCache.get(path)
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) {
    summaryCache.delete(path)
    summaryCache.set(path, hit)
    return hit.summary
  }
  const summary = await sessionSummary(path, maxBytes)
  summaryCache.delete(path)
  summaryCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, summary })
  if (summaryCache.size > SUMMARY_CACHE_MAX) {
    const oldest = summaryCache.keys().next().value
    if (oldest !== undefined) summaryCache.delete(oldest)
  }
  return summary
}

export async function realOrUndefined(path: string): Promise<string | undefined> {
  return realpath(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  })
}
