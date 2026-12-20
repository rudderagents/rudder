import { resolve } from "node:path"
import type { AgentEvent, PlanEntry, ToolDiff, ToolKind, ToolStatus } from "../adapter/types"

const TOOL_KIND_TITLES: Record<ToolKind, string> = {
  read: "Read file",
  edit: "Edit file",
  execute: "Run command",
  search: "Search files",
  fetch: "Fetch URL",
  think: "Think",
  other: "Tool",
}

const VALID_TOOL_KINDS = new Set<ToolKind>(["read", "edit", "execute", "search", "fetch", "think", "other"])
const VALID_TOOL_STATUSES = new Set<ToolStatus>(["pending", "running", "completed", "failed", "declined", "cancelled"])
const PLACEHOLDER_TOOL_NAMES = new Set(["tool", "tool_call", "toolcall"])

export type RawToolEvent = Extract<AgentEvent, { type: "tool" }>
export type NormalizableToolEvent = RawToolEvent & { outputTruncated?: boolean }

export type ToolClaim = { sessionId: string; path: string; start: number; end: number }

export type ToolClaimTrack = {
  cwd?: string
  tools: Map<string, { status: string }>
  windows: Map<string, { start: number; end?: number }>
  named: Map<string, string[]>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Human-readable fallback title derived solely from a tool card's normalized kind. */
export function fallbackToolTitle(kind: ToolKind): string {
  return TOOL_KIND_TITLES[kind] ?? TOOL_KIND_TITLES.other
}

/** Coerces unknown runtime kinds to a valid `ToolKind`, defaulting to `"other"`. */
export function normalizeToolKind(kind: unknown): ToolKind {
  return typeof kind === "string" && VALID_TOOL_KINDS.has(kind as ToolKind) ? (kind as ToolKind) : "other"
}

/** Coerces unknown runtime tool statuses to a valid `ToolStatus`, defaulting to `"pending"`. */
export function normalizeToolStatus(status: unknown): ToolStatus {
  if (typeof status === "string" && VALID_TOOL_STATUSES.has(status as ToolStatus)) return status as ToolStatus
  if (status === "done") return "completed"
  return "pending"
}

/** Identifies empty or unresolved ACP placeholder names such as `"tool_call"` and `"ToolCall"`. */
export function isPlaceholderToolName(value: unknown): boolean {
  if (typeof value !== "string") return true
  const trimmed = value.trim()
  if (!trimmed) return true
  return PLACEHOLDER_TOOL_NAMES.has(trimmed.toLowerCase())
}

function normalizeDiffs(diffs: unknown): ToolDiff[] | undefined {
  if (!Array.isArray(diffs)) return undefined
  const valid: ToolDiff[] = []
  for (const item of diffs) {
    if (!isPlainRecord(item)) continue
    if (typeof item.path !== "string" || !item.path.trim()) continue
    const next: ToolDiff = { path: item.path }
    if (typeof item.oldText === "string") next.oldText = item.oldText
    if (typeof item.newText === "string") next.newText = item.newText
    if (typeof item.patch === "string") next.patch = item.patch
    if (item.truncated === true) next.truncated = true
    valid.push(next)
  }
  return valid.length > 0 ? valid : undefined
}

/** Normalizes a tool event so placeholder names, empty titles, invalid kinds/statuses, and corrupt diffs never escape adapters. */
export function normalizeToolEvent<T extends NormalizableToolEvent>(event: T): T {
  const kind = normalizeToolKind(event.kind)
  const fallback = fallbackToolTitle(kind)
  const tool = isPlaceholderToolName(event.tool) ? fallback : event.tool.trim()
  const title = isPlaceholderToolName(event.title) ? fallback : event.title.trim()
  const status = normalizeToolStatus(event.status)
  const detail = typeof event.detail === "string" ? event.detail : ""
  const diffs = normalizeDiffs(event.diffs)

  const out: NormalizableToolEvent = {
    type: "tool",
    id: event.id,
    tool,
    title,
    kind,
    status,
    detail,
  }
  if (typeof event.output === "string") out.output = event.output
  if (event.outputTruncated === true) out.outputTruncated = true
  if (typeof event.exitCode === "number" && Number.isFinite(event.exitCode)) out.exitCode = event.exitCode
  if (diffs) out.diffs = diffs
  return out as T
}

/** Drops malformed or blank plan items and coerces unknown plan statuses to `"pending"`. */
export function normalizePlanEntries(entries: unknown): PlanEntry[] {
  if (!Array.isArray(entries)) return []
  const normalized: PlanEntry[] = []
  for (const entry of entries) {
    if (!isPlainRecord(entry)) continue
    if (typeof entry.content !== "string" || !entry.content.trim()) continue
    const status = entry.status === "in_progress" || entry.status === "completed" ? entry.status : "pending"
    normalized.push({ content: entry.content, status })
  }
  return normalized
}

/** Resolves path ownership claims for a turn's tools, skipping tools whose edits were declined. */
export function collectToolClaims(
  sessionId: string,
  track: ToolClaimTrack,
  now: number,
  defaultRoot: string,
): ToolClaim[] {
  const root = track.cwd ?? defaultRoot
  const claims: ToolClaim[] = []
  for (const [toolId, paths] of track.named) {
    if (track.tools.get(toolId)?.status === "declined") continue
    const window = track.windows.get(toolId)
    if (!window) continue
    for (const filePath of paths) {
      claims.push({ sessionId, path: resolve(root, filePath), start: window.start, end: window.end ?? now })
    }
  }
  return claims
}
