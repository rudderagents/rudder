import { createHash } from "node:crypto"
import type { ToolDiff } from "./adapter/types"
import { snapshotPatch, type TurnChanges } from "./turn-changes"
import { gitDiff, gitStatus, WORKSPACE_ROOT } from "./workspace"

const GUIDE_TOUR_SCHEMA_V1 = "gt-v1"
const MAX_CACHE_ENTRIES = 64
const MAX_CACHE_BYTES = 4 * 1024 * 1024
const MAX_INPUT_DIFF_BYTES = 512 * 1024
const MAX_STEPS = 8
const PREFERRED_STEPS = 6
const MAX_SNIPPET_LINES = 16

export type GuideTourIntent = "guard" | "behavior" | "api" | "state" | "ui" | "config" | "test" | "docs" | "refactor" | "other"

export interface GuideTourLine {
  kind: "ctx" | "add" | "del"
  oldLine?: number
  newLine?: number
  text: string
}

export interface GuideTourSnippet {
  path: string
  startLine: number
  endLine: number
  added: number
  removed: number
  lines: GuideTourLine[]
}

export interface GuideTourStep {
  id: string
  index: number
  total: number
  intent: GuideTourIntent
  shortTitle: string
  title: string
  summary: string
  files: string[]
  snippet: GuideTourSnippet
}

export interface GuideTour {
  fingerprint: string
  locale: "zh" | "en"
  cached: boolean
  steps: GuideTourStep[]
}

interface ParsedHunk {
  path: string
  oldStart: number
  newStart: number
  header: string
  lines: GuideTourLine[]
  added: number
  removed: number
  intent: GuideTourIntent
}

const cache = new Map<string, { tour: GuideTour; bytes: number }>()
let cacheBytes = 0

function cacheGet(key: string): GuideTour | undefined {
  const hit = cache.get(key)
  if (!hit) return undefined
  cache.delete(key)
  cache.set(key, hit)
  return { ...hit.tour, cached: true }
}

function cacheSet(key: string, tour: GuideTour): void {
  const bytes = JSON.stringify(tour).length * 2
  if (bytes > MAX_CACHE_BYTES / 2) return
  const existing = cache.get(key)
  if (existing) {
    cacheBytes -= existing.bytes
    cache.delete(key)
  }
  while (cache.size >= MAX_CACHE_ENTRIES || cacheBytes + bytes > MAX_CACHE_BYTES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    const dropped = cache.get(oldest)
    cache.delete(oldest)
    if (dropped) cacheBytes -= dropped.bytes
  }
  cache.set(key, { tour, bytes })
  cacheBytes += bytes
}

export function clearGuideTourCache(): void {
  cache.clear()
  cacheBytes = 0
}

function normalizeLocale(raw?: string): "zh" | "en" {
  return raw && raw.toLowerCase().startsWith("zh") ? "zh" : "en"
}

function classifyIntent(path: string, lines: GuideTourLine[]): GuideTourIntent {
  const p = path.toLowerCase()
  if (p.endsWith(".md") || p.startsWith("docs/")) return "docs"
  if (p.includes(".test.") || p.includes("_test.") || p.includes("spec.") || p.includes("/tests/") || p.includes("/test/") || p.startsWith("tests/")) return "test"
  if (p.endsWith(".json") || p.endsWith(".yml") || p.endsWith(".yaml") || p.endsWith(".toml") || p.endsWith(".xcstrings") || p.endsWith("build.gradle.kts")) return "config"
  if (p.includes("/views/") || p.includes("/screens/") || p.includes("/components/") || p.endsWith(".swiftui") || p.endsWith(".css") || p.endsWith(".html") || p.endsWith(".xml")) return "ui"
  const changed = lines.filter((l) => l.kind !== "ctx").map((l) => l.text).join("\n").toLowerCase()
  if (/\b(if\s*\(!|throw\b|guard\b|require\(|assert|validate|sanitize|startsWith|escapes|reject|forbidden|unsafe|status:\s*303|return\s+40[03])\b/.test(changed)) {
    return "guard"
  }
  if (/\b(route|router|endpoint|fetch\(|rpc|request|response|http|status|api|handler)\b/.test(changed)) return "api"
  if (/\b(state|store|cache|signal|observable|remember|mutex|lock|sqlite|meta)\b/.test(changed)) return "state"
  if (lines.some((l) => l.kind === "del") && lines.some((l) => l.kind === "add")) return "behavior"
  return "refactor"
}

const INTENT_ORDER: Record<GuideTourIntent, number> = {
  guard: 0,
  behavior: 1,
  api: 2,
  state: 3,
  ui: 4,
  refactor: 5,
  config: 6,
  test: 7,
  docs: 8,
  other: 9,
}

function parseUnifiedDiff(path: string, patch: string): ParsedHunk[] {
  const lines = patch.split("\n")
  const hunks: ParsedHunk[] = []
  let current: ParsedHunk | null = null
  let oldLine = 0
  let newLine = 0

  const flush = () => {
    if (!current || current.lines.length === 0) return
    current.intent = classifyIntent(path, current.lines)
    hunks.push(current)
    current = null
  }

  for (const raw of lines) {
    if (raw.startsWith("@@ ")) {
      flush()
      const m = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(raw)
      if (!m) continue
      oldLine = Number(m[1]) || 1
      newLine = Number(m[2]) || 1
      current = {
        path,
        oldStart: oldLine,
        newStart: newLine,
        header: (m[3] ?? "").trim(),
        lines: [],
        added: 0,
        removed: 0,
        intent: "other",
      }
      continue
    }
    if (!current) continue
    if (raw.startsWith("\\")) continue
    if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", newLine: newLine++, text: raw.slice(1) })
      current.added += 1
    } else if (raw.startsWith("-")) {
      current.lines.push({ kind: "del", oldLine: oldLine++, text: raw.slice(1) })
      current.removed += 1
    } else if (raw.startsWith(" ")) {
      current.lines.push({ kind: "ctx", oldLine: oldLine++, newLine: newLine++, text: raw.slice(1) })
    }
  }
  flush()
  return hunks
}

function toolDiffToPatch(diff: ToolDiff): string {
  const oldLines = (diff.oldText ?? "").split("\n")
  const newLines = (diff.newText ?? "").split("\n")
  const body = [
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...(diff.oldText !== undefined && diff.oldText.length > 0 ? oldLines.map((l) => `-${l}`) : []),
    ...(diff.newText !== undefined && diff.newText.length > 0 ? newLines.map((l) => `+${l}`) : []),
  ]
  return body.join("\n")
}

function trimSnippet(hunk: ParsedHunk): GuideTourSnippet {
  let slice = hunk.lines
  if (slice.length > MAX_SNIPPET_LINES) {
    const firstChanged = slice.findIndex((l) => l.kind !== "ctx")
    const start = Math.max(0, firstChanged - 2)
    slice = slice.slice(start, start + MAX_SNIPPET_LINES)
  }
  const lineNums = slice.map((l) => l.newLine ?? l.oldLine).filter((n): n is number => typeof n === "number")
  const startLine = lineNums.length > 0 ? Math.min(...lineNums) : hunk.newStart
  const endLine = lineNums.length > 0 ? Math.max(...lineNums) : startLine
  return {
    path: hunk.path,
    startLine,
    endLine,
    added: slice.filter((l) => l.kind === "add").length,
    removed: slice.filter((l) => l.kind === "del").length,
    lines: slice,
  }
}

function copyForIntent(intent: GuideTourIntent, files: string[], snippet: GuideTourSnippet, locale: "zh" | "en"): { shortTitle: string; title: string; summary: string } {
  const primary = files[0]?.split("/").pop() ?? "file"
  const extra = files.length > 1 ? (locale === "zh" ? ` 等 ${files.length} 个文件` : ` (+${files.length - 1})`) : ""
  if (locale === "zh") {
    const labels: Record<GuideTourIntent, [string, string, string]> = {
      guard: ["安全校验与边界", `收紧 ${primary} 的校验逻辑`, `优先确认 ${primary}${extra} 的拦截条件与错误回退，防止异常输入或越界操作进入主流程。`],
      behavior: ["核心逻辑调整", `调整 ${primary} 的运行行为`, `这段改动直接影响 ${primary}${extra} 的分支结果（+${snippet.added} −${snippet.removed}），建议重点核对边界条件。`],
      api: ["接口与路由变更", `更新 ${primary} 的调用契约`, `核对 ${primary}${extra} 的请求参数、状态码或返回字段是否与两端保持一致。`],
      state: ["状态与缓存更新", `调整 ${primary} 的状态管理`, `关注 ${primary}${extra} 的状态写入、重置与并发读取路径，避免脏数据残留。`],
      ui: ["界面与交互更新", `更新 ${primary} 的展示细节`, `检查 ${primary}${extra} 的布局、文案与可点击状态，确认没有引入额外层级或阻塞。`],
      refactor: ["结构精简重构", `整理 ${primary} 的实现结构`, `本步主要是 ${primary}${extra} 的模块整理或增量补充，确保行为保持等价。`],
      config: ["配置与文案变更", `更新 ${primary} 的配置项`, `核对 ${primary}${extra} 的键值、开关默认值与跨端同步情况。`],
      test: ["回归测试补齐", `补充 ${primary} 的验证用例`, `最后查看 ${primary}${extra} 是否覆盖关键成功路径与异常边界。`],
      docs: ["文档记录更新", `同步 ${primary} 的说明文档`, `确认 ${primary}${extra} 与实际代码行为及交付记录一致。`],
      other: ["其余文件变动", `检查 ${primary} 的相关修改`, `核对 ${primary}${extra} 的改动（+${snippet.added} −${snippet.removed}）是否符合本轮目标。`],
    }
    const [shortTitle, title, summary] = labels[intent]
    return { shortTitle, title, summary }
  }
  const labelsEn: Record<GuideTourIntent, [string, string, string]> = {
    guard: ["Safety guards", `Tighten checks in ${primary}`, `Verify the validation and fallback branches in ${primary}${extra} first to prevent invalid or unsafe input.`],
    behavior: ["Core behavior", `Update logic in ${primary}`, `Review the modified branch behavior in ${primary}${extra} (+${snippet.added} −${snippet.removed}) and confirm edge cases.`],
    api: ["API contract", `Adjust interface in ${primary}`, `Check request fields, status codes, and response shapes in ${primary}${extra} across client and daemon.`],
    state: ["State & cache", `Update state handling in ${primary}`, `Inspect state updates, resets, and concurrent reads in ${primary}${extra} for stale state.`],
    ui: ["UI & interaction", `Refine presentation in ${primary}`, `Verify layout, copy, and interactive states in ${primary}${extra} stay responsive and clean.`],
    refactor: ["Code structure", `Clean up ${primary}`, `Check structural changes in ${primary}${extra} to ensure behavior remains equivalent.`],
    config: ["Config & copy", `Update config in ${primary}`, `Verify keys, defaults, and cross-platform parity in ${primary}${extra}.`],
    test: ["Test coverage", `Verify tests in ${primary}`, `Confirm ${primary}${extra} covers the main success path and edge-case failures.`],
    docs: ["Documentation", `Sync docs in ${primary}`, `Ensure ${primary}${extra} matches the shipped behavior.`],
    other: ["Other changes", `Inspect edits in ${primary}`, `Review edits in ${primary}${extra} (+${snippet.added} −${snippet.removed}) against the goal.`],
  }
  const [shortTitle, title, summary] = labelsEn[intent]
  return { shortTitle, title, summary }
}

function buildStepsFromHunks(hunks: ParsedHunk[], locale: "zh" | "en"): GuideTourStep[] {
  const buckets = new Map<GuideTourIntent, ParsedHunk[]>()
  for (const hunk of hunks) {
    const list = buckets.get(hunk.intent) ?? []
    list.push(hunk)
    buckets.set(hunk.intent, list)
  }
  const sortedBuckets = [...buckets.entries()].sort((a, b) => INTENT_ORDER[a[0]] - INTENT_ORDER[b[0]])
  const groups: Array<{ intent: GuideTourIntent; hunks: ParsedHunk[] }> = []

  // Split large intent buckets across distinct files when we still have step headroom.
  for (const [intent, list] of sortedBuckets) {
    if (sortedBuckets.length <= 2 && list.length > 1 && groups.length + list.length <= PREFERRED_STEPS) {
      for (const hunk of list) groups.push({ intent, hunks: [hunk] })
    } else {
      groups.push({ intent, hunks: list })
    }
  }
  const capped = groups.slice(0, MAX_STEPS)
  const total = capped.length
  return capped.map((group, idx) => {
    const files = [...new Set(group.hunks.map((h) => h.path))]
    const lead = [...group.hunks].sort((a, b) => (b.added + b.removed) - (a.added + a.removed))[0]!
    const snippet = trimSnippet(lead)
    const copy = copyForIntent(group.intent, files, snippet, locale)
    return {
      id: `step-${idx + 1}-${group.intent}`,
      index: idx + 1,
      total,
      intent: group.intent,
      shortTitle: copy.shortTitle,
      title: copy.title,
      summary: copy.summary,
      files,
      snippet,
    }
  })
}

function fingerprintOf(parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)
}

export async function buildTurnGuideTour(
  changes: TurnChanges,
  options: { live?: boolean; locale?: string; workspaceRoot?: string } = {},
): Promise<GuideTour> {
  const locale = normalizeLocale(options.locale)
  const live = options.live === true
  const root = options.workspaceRoot ?? WORKSPACE_ROOT
  const fileSig = changes.files.map((f) => `${f.path}:${f.status}:${f.before ?? ""}:${f.after ?? ""}`).join("|")
  const fp = fingerprintOf([GUIDE_TOUR_SCHEMA_V1, "turn", changes.turnId, changes.base ?? "", changes.head ?? "", live ? "live" : "snap", locale, fileSig])
  if (!live) {
    const hit = cacheGet(fp)
    if (hit) return hit
  }

  const hunks: ParsedHunk[] = []
  let consumedBytes = 0
  for (const file of changes.files.slice(0, 24)) {
    if (file.binary || consumedBytes >= MAX_INPUT_DIFF_BYTES) continue
    if (changes.source === "tools") {
      const diffs = changes.diffs?.[file.path] ?? []
      for (const diff of diffs) {
        const patch = toolDiffToPatch(diff)
        consumedBytes += patch.length
        hunks.push(...parseUnifiedDiff(file.path, patch))
      }
      continue
    }
    const result = await snapshotPatch(changes, file.path, root, live).catch(() => null)
    if (!result || result.binary) continue
    for (const diff of result.diffs) {
      const patch = "patch" in diff && typeof diff.patch === "string"
        ? diff.patch
        : ("oldText" in diff || "newText" in diff ? toolDiffToPatch(diff) : "")
      consumedBytes += patch.length
      if (patch) hunks.push(...parseUnifiedDiff(file.path, patch))
    }
  }

  const steps = buildStepsFromHunks(hunks, locale)
  const tour: GuideTour = { fingerprint: fp, locale, cached: false, steps }
  if (!live && steps.length > 0) cacheSet(fp, tour)
  return tour
}

export async function buildGitGuideTour(
  input: { cwd: string; locale?: string },
  workspaceRoot = WORKSPACE_ROOT,
): Promise<GuideTour> {
  const locale = normalizeLocale(input.locale)
  const status = await gitStatus(input.cwd, workspaceRoot)
  const fileSig = status.files.map((f) => `${f.path}:${f.index}${f.worktree}:${f.added ?? 0}:${f.removed ?? 0}`).join("|")
  const fp = fingerprintOf([GUIDE_TOUR_SCHEMA_V1, "git", status.root, status.oid ?? "", locale, fileSig])
  const hit = cacheGet(fp)
  if (hit) return hit

  const hunks: ParsedHunk[] = []
  let consumedBytes = 0
  for (const file of status.files.slice(0, 24)) {
    if (file.binary || consumedBytes >= MAX_INPUT_DIFF_BYTES) continue
    const diff = await gitDiff(input.cwd, file.path, workspaceRoot).catch(() => null)
    if (!diff || diff.binary || !("patch" in diff) || !diff.patch) continue
    consumedBytes += diff.patch.length
    hunks.push(...parseUnifiedDiff(file.path, diff.patch))
  }

  const steps = buildStepsFromHunks(hunks, locale)
  const tour: GuideTour = { fingerprint: fp, locale, cached: false, steps }
  if (steps.length > 0) cacheSet(fp, tour)
  return tour
}
