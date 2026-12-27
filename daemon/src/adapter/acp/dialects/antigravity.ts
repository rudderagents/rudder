import { watch as fsWatch, type FSWatcher } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { antigravityCatalogueStamp, antigravityLocalCommands, type AntigravityPaths } from "../../../commands"
import { firstCommandLine } from "../../../session-title"
import { isWorkerPoolEnabled, sharedCpuPool } from "../../../worker-pool"
import { antigravitySchemaGrouper } from "../../elicitation"
import { arr, isObject, num, obj, str, type Json } from "../../json"
import { BackgroundListSkipped, type AdapterContext, type AgentCommand, type AgentModel, type AgentQuota, type NormalizedModelSelection, type QuotaWindow } from "../../types"
import { adoptCarried, carryOpen, dropCarried, pauseTurn } from "../background-hold"
import type { AcpDialect, AcpDialectHost } from "../dialect"
import { cachedQuota, clampPercent, classifyQuotaError, killSubprocessWithEscalation, mapQuotaPeriod, parseResetTimestamp, QUOTA_TIMEOUT_MS, QuotaReadError, resolveExecutableAsync } from "../quota"
import { breakBlocks, chunkText, closeCompaction, type Connection, isOpen, onText, resumeSpeech, toolOutput, type LiveSession, type Turn } from "../types"
import { type AntigravityCheckpointInfo, readAntigravityLogSummary } from "./antigravity-log"
import { AntigravityProcessLogReader } from "./antigravity-process-log"

const EFFORTS = ["low", "medium", "high", "xhigh", "max"]

/**
 * Parse `agy usage --json` output into quota windows, preserving peer model groups (`limit`).
 */
export function antigravityQuota(raw: unknown, now = Date.now()): AgentQuota | undefined {
  if (!isObject(raw)) return undefined
  const status = str(raw.status)
  if (status && status !== "SUCCESS") return undefined
  const groups = arr(obj(obj(raw.command).data).groups).filter(isObject)
  if (!groups.length) return undefined

  const multiGroup = groups.length > 1
  const windows: QuotaWindow[] = []
  for (const group of groups) {
    const groupName = str(group.name).trim()
    const limit = groupName && (multiGroup || groupName.toLowerCase() !== "default") ? groupName : undefined
    for (const bucket of arr(group.buckets)) {
      if (!isObject(bucket)) continue
      const remaining = num(bucket.remaining_fraction)
      if (remaining === undefined) continue
      const period = mapQuotaPeriod(str(bucket.window))
      const resetsAt = parseResetTimestamp(bucket.reset_time)
      windows.push({
        ...(limit ? { limit } : {}),
        ...period,
        usedPercent: clampPercent((1 - remaining) * 100),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      })
    }
  }
  return windows.length ? { windows, updatedAt: now } : undefined
}

const MAX_QUOTA_OUTPUT_BYTES = 1024 * 1024

async function readStreamCappedText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new QuotaReadError("transient", `antigravity usage output exceeded ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c)))
  return merged.toString("utf8")
}

async function readAntigravityQuota(command: readonly string[]): Promise<AgentQuota | undefined> {
  const bin = await resolveExecutableAsync(command)
  if (!bin) return undefined
  const proc = Bun.spawn([bin, "usage", "--json"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  let timedOut = false
  let exited = false
  void proc.exited.finally(() => {
    exited = true
  })
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill("SIGTERM")
    } catch {}
    killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL")
      } catch {}
    }, 500)
    killTimer.unref?.()
  }, QUOTA_TIMEOUT_MS)
  timer.unref?.()
  try {
    const [text, errText, code] = await Promise.all([
      readStreamCappedText(proc.stdout, MAX_QUOTA_OUTPUT_BYTES),
      readStreamCappedText(proc.stderr, MAX_QUOTA_OUTPUT_BYTES),
      proc.exited,
    ])
    if (timedOut) throw new QuotaReadError("transient", `antigravity usage timed out after ${QUOTA_TIMEOUT_MS} ms`)
    if (code !== 0) {
      const detail = `${errText}\n${text}`.trim()
      throw new QuotaReadError(
        classifyQuotaError(detail),
        `antigravity usage exited with code ${code}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      )
    }
    const jsonStart = text.indexOf("{")
    if (jsonStart < 0) {
      const detail = `${errText}\n${text}`.trim()
      throw new QuotaReadError(classifyQuotaError(detail), "antigravity usage returned no JSON payload")
    }
    const parsed = JSON.parse(text.slice(jsonStart)) as unknown
    if (isObject(parsed)) {
      const status = str(parsed.status)
      if (status && status !== "SUCCESS") {
        const msg = str(parsed.message) || str(parsed.error) || status
        throw new QuotaReadError(classifyQuotaError(msg), `antigravity usage failed (${status}): ${msg}`)
      }
    }
    return antigravityQuota(parsed)
  } finally {
    clearTimeout(timer)
    clearTimeout(killTimer)
    if (!exited) await killSubprocessWithEscalation(proc)
  }
}

// Antigravity 1.5.24 keeps session/prompt open while its subagents run, and says nothing on ACP when one starts or ends.
// Its own folder for the conversation does: `subagents/<id>.json` for each one, and `messages/<id>.json` for each report,
// written as the subagent stops. Read only while one is open.
const POLL_BACKOFF_MS = [1_000, 2_000, 5_000]
const WATCH_BACKOFF_MS = [1_000, 3_000, 10_000, 30_000]
const AGY_FILE_CACHE_MAX = 512
const AGY_DB_CACHE_MAX = 64
// Each model call ends with a usage_update, and the tool calls it wrote follow at once: usage and then nothing
// for this long mean the agent waits.
const SPOKEN_MS = 2_000
// A launch that left no file behind.
const LAUNCH_MS = 10_000

// Antigravity 1.5.28 can answer and then leave session/prompt open for good (2026-12-10: a turn its subagent's report
// had woken). Whether agy still owes work is in its own records, not in the last step: every model call ends on a
// finished planner response, also one that waits for a report. On 2026-12-13 a command agy had sent async ended while
// its model spoke; the report sat unread in its mailbox and its agent loop ran on, but the turn was ended on the log.
// agy is done when its latest agent loop has stopped and no report since the turn began waits unread. Read only once
// the agent has gone quiet after a usage_update with the prompt still open.
// Keeps Antigravity's silent retry indicator visible across a 5m stream idle timeout + 4-30s backoff + 30s poll
// without flickering (330s + 30s retryGraceMs = 360s); preserveQuietSince still escalates at thinkingMs/writingMs.
const LOG_RETRY_WINDOW_MS = 330_000
const LOG_SUMMARY_TIMEOUT_MS = 2_500
// The notice a stop leaves for the model; agy never reads it unless it runs again, and it asks for no work.
const STOP_NOTICE_PRIORITY = "MESSAGE_PRIORITY_LOW"
// A quiet answer whose agent still owes work is checked again this much later, each time.
const LOG_RECHECK_MS = [60_000, 120_000, 300_000, 600_000]
const NATIVE_ID = /^[\w-]+$/
// The system's letter to the parent about one subagent that stopped without a report of its own.
const STOPPED_SUBAGENT = /^(?:Subagent |The subagent [^"]* with id ")([\w-]+)"? (?:has gone idle|encountered an error)/
// The letter that every subagent was stopped, by a cancel or with the process.
const ALL_STOPPED = "[Notice] All your subagents"
// A subagent that wrote nothing this long is no longer counted as running.
const SUBAGENT_SILENT_MS = 2 * 60 * 60_000
/** With no turn open, agy gets this long after its last subagent stopped to read the report and begin its answer. */
const REPORT_ANSWER_MS = 10 * 60_000
/** If agy finishes in its SQLite log without emitting usage_update, rescue the turn after this quiet period. */
const SILENT_COMPLETE_MS = 60_000
const DEFAULT_SILENT_WATCH_MS: readonly number[] = [3_000, 5_000, 10_000, 15_000, 30_000]
let silentWatchMs: readonly number[] = DEFAULT_SILENT_WATCH_MS

export function _setSilentWatchMsForTest(schedule?: readonly number[]): void {
  silentWatchMs = schedule && schedule.length > 0 ? schedule : DEFAULT_SILENT_WATCH_MS
}

const logPath = (sessionId: string) => join(process.env.HOME || homedir(), ".gemini/antigravity-cli/conversations", `${sessionId}.db`)

type LogStatusSnapshot = {
  at: number
  mtimeKey: string
  lastStep: number
  loopLast: number
  loopStopped: boolean | undefined
  mark: string
  tailErrors: number
  lastErrorIdx: number
  checkpoint?: AntigravityCheckpointInfo
  activeStepRetryCount: number
  activeStepRetryIdx: number
  postCheckpointInputTokens?: number
  unreadable?: boolean
  lastPlannerDoneAfter: Map<number, boolean>
}
const logStatusCache = new Map<string, LogStatusSnapshot>()
const logLoadSeq = new Map<string, number>()
const logCommitSeq = new Map<string, number>()

async function readLogSummaryAsync(sessionId: string, start?: number) {
  if (!NATIVE_ID.test(sessionId)) return undefined
  const path = logPath(sessionId)
  if (isWorkerPoolEnabled()) {
    return sharedCpuPool()
      .antigravityLogSummary(path, start, { timeoutMs: LOG_SUMMARY_TIMEOUT_MS })
      .catch(() => undefined)
  }
  return readAntigravityLogSummary(path, start)
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

async function logMtimeKeyAsync(path: string): Promise<string> {
  const part = async (target: string) => {
    try {
      const info = await stat(target)
      return `${info.mtimeMs}:${info.size}`
    } catch {
      return ""
    }
  }
  const [a, b] = await Promise.all([part(path), part(`${path}-wal`)])
  return `${a}|${b}`
}

const AGY_UNREADABLE_RETRY_MS = 1_500

async function loadLogSnapshotAsync(sessionId: string, start: number | undefined, mtimeKey: string): Promise<LogStatusSnapshot | undefined> {
  const cached = logStatusCache.get(sessionId)
  if (cached && cached.mtimeKey === mtimeKey) {
    if (cached.unreadable) {
      if (Date.now() - cached.at < AGY_UNREADABLE_RETRY_MS) return undefined
    } else if (start === undefined || cached.loopStopped !== undefined || cached.lastPlannerDoneAfter.has(start)) {
      return cached
    }
  }
  const now = Date.now()
  const seq = (logLoadSeq.get(sessionId) ?? 0) + 1
  lruSet(logLoadSeq, sessionId, seq, AGY_DB_CACHE_MAX)
  const loaded = await readLogSummaryAsync(sessionId, start)
  if ((logCommitSeq.get(sessionId) ?? 0) > seq) {
    const current = logStatusCache.get(sessionId)
    return current?.unreadable ? undefined : current
  }
  if (!loaded) {
    const unreadable: LogStatusSnapshot = {
      at: now,
      mtimeKey,
      lastStep: -1,
      loopLast: -1,
      loopStopped: undefined,
      mark: "",
      tailErrors: 0,
      lastErrorIdx: -1,
      activeStepRetryCount: 0,
      activeStepRetryIdx: -1,
      unreadable: true,
      lastPlannerDoneAfter: new Map(),
    }
    lruSet(logCommitSeq, sessionId, seq, AGY_DB_CACHE_MAX)
    lruSet(logStatusCache, sessionId, unreadable, AGY_DB_CACHE_MAX)
    return undefined
  }
  const prev = cached && cached.mtimeKey === mtimeKey ? cached : undefined
  const answers = prev?.lastPlannerDoneAfter ?? new Map<number, boolean>()
  if (start !== undefined && loaded.answer !== undefined) answers.set(start, loaded.answer)
  const snapshot: LogStatusSnapshot = {
    at: now,
    mtimeKey,
    lastStep: loaded.lastStep,
    loopLast: loaded.loopLast,
    loopStopped: loaded.loopStopped,
    mark: loaded.mark,
    tailErrors: loaded.tailErrors,
    lastErrorIdx: loaded.lastErrorIdx,
    ...(loaded.checkpoint ? { checkpoint: loaded.checkpoint } : {}),
    activeStepRetryCount: loaded.activeStepRetryCount,
    activeStepRetryIdx: loaded.activeStepRetryIdx,
    ...(loaded.postCheckpointInputTokens !== undefined ? { postCheckpointInputTokens: loaded.postCheckpointInputTokens } : {}),
    lastPlannerDoneAfter: answers,
  }
  lruSet(logCommitSeq, sessionId, seq, AGY_DB_CACHE_MAX)
  lruSet(logStatusCache, sessionId, snapshot, AGY_DB_CACHE_MAX)
  return snapshot
}

async function queryLogLoopStateAsync(sessionId: string, start: number | undefined, mtimeKey: string): Promise<boolean | undefined> {
  const snapshot = await loadLogSnapshotAsync(sessionId, start, mtimeKey)
  if (!snapshot) return undefined
  if (start === undefined) return snapshot.loopStopped !== undefined
  return snapshot.loopStopped === undefined ? snapshot.lastPlannerDoneAfter.get(start) : snapshot.loopLast > start && snapshot.loopStopped
}

const MARKS_MAX = 64

// `start`: the log's last step before the prompt; `since`: when it began, so older unread reports (left by a stop) do not count.
type LogCheck = { start: number; since: number; attempt: number; timer?: ReturnType<typeof setTimeout> }

type Letter = { sender: string; at: number; stopped?: string }

type SubagentState = {
  // When this process took the conversation up: subagents started before it ended with the last process.
  since: number
  // Letters already read, by path: agy never rewrites one.
  letters: Map<string, Letter>
  // Its files could not be read at the last look (said once).
  unreadable?: boolean
  // With no turn open: when a subagent was last seen running, until agy has answered its report.
  owedAt?: number
  // Subagents past the silence limit at the last poll: a second look rules out a report written between two reads.
  overdue: Set<string>
  // Files already taken in.
  subagents: Set<string>
  messages: Set<string>
  launches: { role: string; toolId?: string; at: number }[]
  // Every subagent of the conversation, by id: a later turn can wake one again.
  roles: Map<string, string>
  // Backgrounded commands / standalone schedules tracked for this conversation.
  bgTools: Set<string>
  // Asynchronously hydrated directory snapshots and cached open-work verdict.
  hydrating?: Promise<void>
  openWork?: boolean
  openWorkRefresh?: Promise<void>
  lastStep?: number
  prePromptStep?: number
  exclusivePid?: number
  exclusiveConn?: Connection
  unreadMailSince?: { since: number; at: number; count: number }
  logRefreshing?: Promise<void>
  // `finished` once the latest model call's usage_update arrived, at `heardAt`.
  finished: boolean
  heardAt: number
  // When the latest prompt began: reports since then are the ones agy still owes an answer to.
  promptAt: number
}

function toolStillOpen(raw: Json): boolean {
  return isOpen(raw) && raw.status !== "cancelled"
}

function agyToolName(raw: Json, update?: Json): string {
  const explicit = str(update?.name) || str(raw.antigravityTool)
  if (explicit) return explicit
  const title = str(raw.title)
  if (title === "Run schedule") return "schedule"
  if (title === "Run invoke_subagent") return "invoke_subagent"
  if (title === "Run send_message") return "send_message"
  return ""
}

function isScheduleTool(raw: Json, update?: Json): boolean {
  return agyToolName(raw, update) === "schedule"
}

function isWatchdogTimer(raw: Json, update?: Json): boolean {
  if (!isScheduleTool(raw, update)) return false
  const input = obj(raw.rawInput)
  if (str(input.CronExpression)) return false
  const cond = str(input.TimerCondition)
  return Boolean(cond && cond !== "never")
}

function isBackgroundableCommand(raw: Json): boolean {
  const name = agyToolName(raw)
  return name === "run_command" || name === "run_workflow" || raw.kind === "execute"
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ""
}

function scheduleTitle(input: Json): string {
  const prompt = firstNonEmptyLine(str(input.Prompt))
  if (prompt) return prompt
  const cron = str(input.CronExpression).trim()
  if (cron) return `cron ${cron}`
  const secs = num(input.DurationSeconds)
  return secs !== undefined ? `${secs}s timer` : "Timer"
}

export function bgCommandTitle(raw: Json): string {
  const input = obj(raw.rawInput)
  return firstCommandLine(str(input.CommandLine)) || firstCommandLine(str(raw.title)) || firstNonEmptyLine(str(input.toolSummary)) || "Background command"
}

function commandExitCode(text: string): number | undefined {
  const match = /^Command exited with code (-?\d+)\.?$/i.exec(text.trimEnd().split("\n").at(-1)?.trim() ?? "")
  return match ? Number(match[1]) : undefined
}

function folderOf(conversationId: string, name: "subagents" | "messages") {
  return join(process.env.HOME || homedir(), ".gemini/antigravity-cli/brain", conversationId, ".system_generated", name)
}

const folder = (session: LiveSession, name: "subagents" | "messages") => folderOf(session.id, name)

async function namesAsync(path: string): Promise<string[]> {
  try {
    return await readdir(path)
  } catch {
    return []
  }
}

/** The folder's files not in `seen`, whole ones only: a file still being written is read at the next poll. */
async function unseen(path: string, seen: Set<string>): Promise<Json[]> {
  const found: Json[] = []
  for (const name of await readdir(path).catch(() => [])) {
    if (seen.has(name) || !name.endsWith(".json")) continue
    try {
      found.push(obj(JSON.parse(await readFile(join(path, name), "utf8"))))
      seen.add(name)
    } catch {
      // Not whole yet.
    }
  }
  return found
}

const readJsonCache = new Map<string, { mtimeMs: number; size: number; data: Json }>()
const mailMetaCache = new Map<string, { mtimeMs: number; size: number; id: string; priority: string; at: number }>()
const killedSubagentCache = new Map<string, { mtimeMs: number; size: number; killed: boolean }>()

async function readReceiptAsync(path: string): Promise<Json> {
  const file = join(path, "read.json")
  try {
    const info = await stat(file)
    const cached = readJsonCache.get(file)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.data
    const data = obj(JSON.parse(await readFile(file, "utf8")))
    lruSet(readJsonCache, file, { mtimeMs: info.mtimeMs, size: info.size, data }, AGY_DB_CACHE_MAX)
    return data
  } catch {
    return {}
  }
}

function parseMailSent(message: Json, mtimeMs: number): { id: string; priority: string; at: number } {
  const sent = Date.parse(str(message.timestamp))
  return {
    id: str(message.id),
    priority: str(message.priority),
    at: Number.isNaN(sent) ? mtimeMs : sent,
  }
}

/**
 * Reports in agy's mailbox, sent at or after `since`, that its model has not taken in yet. Each report is `<id>.json`;
 * read.json lists the ids the model has taken in. Older unread ones (a stop's notice nobody reads) do not count.
 */

async function unreadMailAsync(session: LiveSession, since: number): Promise<number> {
  const path = folder(session, "messages")
  let list: string[]
  try {
    list = await readdir(path)
  } catch {
    return 0
  }
  const read = await readReceiptAsync(path)
  let unread = 0
  for (const name of list) {
    if (name === "read.json" || !name.endsWith(".json") || read[name.slice(0, -5)] === true) continue
    const file = join(path, name)
    try {
      const info = await stat(file)
      let meta = mailMetaCache.get(file)
      if (!meta || meta.mtimeMs !== info.mtimeMs || meta.size !== info.size) {
        const parsed = parseMailSent(obj(JSON.parse(await readFile(file, "utf8"))), info.mtimeMs)
        meta = { mtimeMs: info.mtimeMs, size: info.size, ...parsed }
        lruSet(mailMetaCache, file, meta, AGY_FILE_CACHE_MAX)
      }
      if (read[meta.id] === true || meta.priority === STOP_NOTICE_PRIORITY) continue
      if (meta.at >= since) unread += 1
    } catch {
      unread += 1
    }
  }
  return unread
}

/** What a letter to the parent says has stopped: one subagent's id, or "*" for all of them. */
function stoppedBy(message: Json): string | undefined {
  if (str(message.sender) !== "system") return str(message.sender)
  const content = str(message.content)
  return content.startsWith(ALL_STOPPED) ? "*" : STOPPED_SUBAGENT.exec(content)?.[1]
}

/** The letters of a conversation's mailbox sent since this process took it up. Throws when the mailbox cannot be read. */
async function lettersOfAsync(conversationId: string, state: SubagentState): Promise<Letter[]> {
  const path = folderOf(conversationId, "messages")
  let list: string[]
  try {
    list = await readdir(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return []
    throw error
  }
  const found: Letter[] = []
  for (const name of list) {
    if (name === "read.json" || !name.endsWith(".json")) continue
    const file = join(path, name)
    let letter = state.letters.get(file)
    if (!letter) {
      const written = (await stat(file)).mtimeMs
      if (written < state.since) letter = { sender: "", at: written }
      else {
        try {
          const message = obj(JSON.parse(await readFile(file, "utf8")))
          const sent = Date.parse(str(message.timestamp))
          letter = { sender: str(message.sender), at: Number.isNaN(sent) ? written : sent, stopped: stoppedBy(message) }
        } catch {
          continue
        }
      }
      lruSet(state.letters, file, letter, AGY_FILE_CACHE_MAX)
    }
    if (letter.at >= state.since) found.push(letter)
  }
  return found
}

type SubagentsCacheEntry = { key: string; at: number; expiresAt: number; subIds: string[]; ids: string[] }
const runningSubagentsCache = new WeakMap<LiveSession, SubagentsCacheEntry>()

async function statMtimeMs(target: string): Promise<number> {
  try {
    return (await stat(target)).mtimeMs
  } catch {
    return 0
  }
}

async function isKilledSubagentAsync(file: string, sent: number): Promise<boolean> {
  const info = await stat(file)
  if (info.mtimeMs < sent) return false
  const cached = killedSubagentCache.get(file)
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.killed
  const killed = (await readFile(file, "utf8")).includes('"SUBAGENT_STATE_KILLED"')
  lruSet(killedSubagentCache, file, { mtimeMs: info.mtimeMs, size: info.size, killed }, AGY_FILE_CACHE_MAX)
  return killed
}

/**
 * The subagents agy's own files say are running: the parent's last letter to one (what starts it, and what wakes it) is
 * newer than its last report or stop. This holds whatever Rudder saw or forgot: a wake after a restart, or one no ACP
 * frame told of. Throws when the files cannot be read.
 */
async function runningSubagentsAsync(session: LiveSession, state: SubagentState): Promise<string[]> {
  const path = folder(session, "subagents")
  let subInfo: Awaited<ReturnType<typeof stat>>
  try {
    subInfo = await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return []
    throw error
  }
  const msgPath = folder(session, "messages")
  const prev = runningSubagentsCache.get(session)
  const subDirKey = `${subInfo.mtimeMs}`
  const list = prev && prev.key.startsWith(`${subDirKey}|`)
    ? prev.subIds
    : (await readdir(path)).filter((name) => name.endsWith(".json") && NATIVE_ID.test(name.slice(0, -5))).map((name) => name.slice(0, -5))
  const [msgMtime, subStamps] = await Promise.all([
    statMtimeMs(msgPath),
    Promise.all(
      list.map(async (id) => {
        const subBox = join(process.env.HOME || homedir(), ".gemini/antigravity-cli/brain", id, ".system_generated", "messages")
        const [boxMtime, fileMtime, logMtime] = await Promise.all([
          statMtimeMs(subBox),
          statMtimeMs(join(path, `${id}.json`)),
          statMtimeMs(logPath(id)),
        ])
        return `${id}:${boxMtime}:${fileMtime}:${logMtime}`
      }),
    ),
  ])
  const key = `${subDirKey}|${msgMtime}|${state.since}|${subStamps.join(",")}`
  const now = Date.now()
  if (prev && prev.key === key && now < prev.expiresAt) return prev.ids
  const inbox = await lettersOfAsync(session.id, state)
  const ids: string[] = []
  let expiresAt = Number.POSITIVE_INFINITY
  for (const id of list) {
    const sent = Math.max(0, ...(await lettersOfAsync(id, state)).filter((letter) => letter.sender === session.id).map((letter) => letter.at))
    if (sent === 0 || inbox.some((letter) => letter.at >= sent && (letter.stopped === id || letter.stopped === "*"))) continue
    const file = join(path, `${id}.json`)
    if (await isKilledSubagentAsync(file, sent)) continue
    const logMtime = await statMtimeMs(logPath(id))
    const heard = Math.max(sent, logMtime)
    if (now - heard < SUBAGENT_SILENT_MS) {
      ids.push(id)
      expiresAt = Math.min(expiresAt, heard + SUBAGENT_SILENT_MS)
    }
  }
  runningSubagentsCache.set(session, { key, at: now, expiresAt, subIds: list, ids })
  return ids
}

/**
 * agy's own record says it is done: its loop stopped after `start`, and no report since `since` waits unread. A log
 * without loop records keeps the 12-10 rule; one that cannot be read is never done.
 */
async function agyDoneAsync(session: LiveSession, start: number, since: number): Promise<boolean> {
  if (!NATIVE_ID.test(session.id)) return false
  const [record, unread] = await Promise.all([
    queryLogLoopStateAsync(session.id, start, await logMtimeKeyAsync(logPath(session.id))),
    unreadMailAsync(session, since),
  ])
  return record === true && unread === 0
}

function createAntigravitySubagents(host: AcpDialectHost) {
  const states = new WeakMap<LiveSession, SubagentState>()
  const liveSessions = new Map<string, LiveSession>()
  const marks = new Map<string, { mark: string; at: number | undefined }>()
  const probeSeqs = new Map<string, number>()
  const logChecks = new WeakMap<Turn, LogCheck>()
  const watches = new WeakMap<Turn, { timer?: ReturnType<typeof setTimeout>; attempt: number; watchers?: FSWatcher[]; poll?: () => Promise<void> }>()
  const pidLogs = new AntigravityProcessLogReader({
    logDir: () => join(process.env.HOME || homedir(), ".gemini/antigravity-cli/log"),
  })
  const turnPids = new WeakMap<Turn, { pid: number; conn: Connection }>()
  const compactions = new WeakMap<
    Turn,
    { stepIdx: number; id: string; startedAt: number; tokensBefore?: number; state: "running" | "done" }
  >()
  const silentWatches = new WeakMap<Turn, { timer?: ReturnType<typeof setTimeout>; attempt: number; inFlight: boolean }>()
  const reportedStepRetry = new WeakMap<Turn, { idx: number; count: number }>()
  const reportedPidRetry = new WeakMap<Turn, { generation: number; offset: number }>()
  const lastPidRetry = new WeakMap<Turn, { attempt: number; stepIdx: number }>()
  // A continuation turn: since when reports count (its session's latest prompt), the poll that ends it, and what agy's
  // record showed at the last deadline, so the deadline waits only while that record moves.
  const wakes = new WeakMap<Turn, { since: number; step: number; heardAt: number; attempt: number; timer?: ReturnType<typeof setTimeout> }>()
  // Sessions whose next continuation ends on agy's record: decided once, when the quiet timer is chosen.
  const ledgerWakes = new WeakSet<LiveSession>()
  const turnSessions = new WeakMap<Turn, LiveSession>()
  // In-band terminal errors emitted as text chunks instead of RPC errors; cleared in validateTurnResult (after cleanupTurn).
  const inBandErrors = new WeakMap<Turn, AntigravityInBandError & { rawText: string }>()
  const reportedErrorIdx = new WeakMap<Turn, number>()
  const flushHeldInBandError = (turn: Turn) => {
    const held = inBandErrors.get(turn)
    if (!held) return
    inBandErrors.delete(turn)
    onText(turn, held.rawText)
  }
  const hydrateState = (session: LiveSession, state: SubagentState): Promise<void> => {
    if (!state.hydrating) {
      state.hydrating = (async () => {
        const [subs, msgs] = await Promise.all([
          namesAsync(folder(session, "subagents")),
          namesAsync(folder(session, "messages")),
        ])
        for (const name of subs) state.subagents.add(name)
        for (const name of msgs) state.messages.add(name)
      })()
    }
    return state.hydrating
  }
  const stateOf = (session: LiveSession) => {
    let state = states.get(session)
    if (!state) {
      // What an earlier process left there is over; hydrate asynchronously so no sync readdir hits the event loop.
      state = {
        since: Date.now(), letters: new Map(),
        subagents: new Set(), messages: new Set(),
        launches: [], overdue: new Set(), roles: new Map(), bgTools: new Set(), finished: false, heardAt: 0, promptAt: Date.now(),
      }
      states.set(session, state)
      void hydrateState(session, state)
    }
    return state
  }
  const refreshOpenWork = (session: LiveSession, state: SubagentState): Promise<void> => {
    if (state.openWorkRefresh) return state.openWorkRefresh
    const run = (async () => {
      const alive = await runningAsync(session, state)
      if (alive === "unknown") {
        state.openWork = true
        return
      }
      // With no turn to poll for them, carried subagents that have reported since are let go here.
      for (const id of state.roles.keys()) if (!alive.includes(id)) dropCarried(session, id)
      if (session.turn) {
        state.openWork = alive.length > 0
        return
      }
      if (alive.length > 0) state.owedAt = Date.now()
      else if (state.owedAt !== undefined && (Date.now() - state.owedAt >= REPORT_ANSWER_MS || (await agyDoneAsync(session, -1, state.promptAt)))) {
        state.owedAt = undefined
      }
      state.openWork = state.owedAt !== undefined
    })().finally(() => {
      if (state.openWorkRefresh === run) state.openWorkRefresh = undefined
    })
    state.openWorkRefresh = run
    return run
  }

  function promoteBackgroundTools(session: LiveSession, state: SubagentState) {
    const turn = session.turn
    if (!turn) return
    for (const [callId, entry] of turn.tools) {
      if (state.bgTools.has(callId) || !toolStillOpen(entry.raw) || !isBackgroundableCommand(entry.raw)) continue
      state.bgTools.add(callId)
      turn.background.start(callId, { kind: "command", title: bgCommandTitle(entry.raw), toolId: entry.id })
      watch(session, turn)
    }
  }

  /** The subagents running by agy's files; unreadable files answer "unknown". */
  async function runningAsync(session: LiveSession, state: SubagentState): Promise<string[] | "unknown"> {
    try {
      const ids = await runningSubagentsAsync(session, state)
      state.unreadable = false
      return ids
    } catch (error) {
      if (!state.unreadable) console.warn(`rudderd: ${host.label} session ${session.id}: its subagent files cannot be read:`, error)
      state.unreadable = true
      return "unknown"
    }
  }

  /** The subagent's name; one an earlier process made is read from its file. */
  async function roleOfAsync(session: LiveSession, state: SubagentState, id: string): Promise<string | undefined> {
    const known = state.roles.get(id)
    if (known !== undefined || !NATIVE_ID.test(id)) return known
    try {
      const about = obj(obj(JSON.parse(await readFile(join(folder(session, "subagents"), `${id}.json`), "utf8"))).subagentDescriptor)
      const role = str(about.role) || str(about.typeName)
      state.roles.set(id, role)
      return role
    } catch {
      return undefined
    }
  }

  async function countAsync(session: LiveSession, turn: Turn, state: SubagentState, id: string) {
    const title = await roleOfAsync(session, state, id)
    if (title === undefined || turn.background.running().includes(id)) return
    if (!turn.background.reopen(id)) turn.background.start(id, { kind: "subagent", title })
    watch(session, turn)
  }

  /** Counts what agy's files say is running and no frame told of; true while the turn must stay open for it. */
  async function countRunningAsync(session: LiveSession, turn: Turn): Promise<boolean> {
    const state = stateOf(session)
    const ids = await runningAsync(session, state)
    if (ids === "unknown") return true
    for (const id of ids) await countAsync(session, turn, state, id)
    return turn.background.open > 0
  }

  async function take(session: LiveSession, turn: Turn, state: SubagentState): Promise<boolean> {
    await hydrateState(session, state)
    let changed = false
    for (const found of await unseen(folder(session, "subagents"), state.subagents)) {
      changed = true
      const about = obj(found.subagentDescriptor)
      const role = str(about.role)
      const at = Math.max(0, state.launches.findIndex((launch) => launch.role === role))
      const [launch] = state.launches.splice(at, 1)
      const id = str(found.conversationId)
      state.roles.set(id, role || str(about.typeName))
      turn.background.start(id, { kind: "subagent", title: state.roles.get(id)!, toolId: launch?.toolId })
    }
    const letters = await unseen(folder(session, "messages"), state.messages)
    if (letters.length > 0) changed = true
    const known = await runningAsync(session, state)
    const alive = known === "unknown" ? [] : known
    state.openWork = known === "unknown" || alive.length > 0
    if (known !== "unknown" && alive.length === 0) state.owedAt = undefined
    // read.json has no sender.
    for (const message of letters) {
      const id = stoppedBy(message)
      // Still in `alive`: woken again since that letter.
      if (!id || id === "*" || alive.includes(id)) continue
      // The turn may have handed its subagents on meanwhile.
      dropCarried(session, id)
      session.turn?.background.end(id, "done")
    }
    for (const id of alive) state.overdue.delete(id)
    const silentSince = Date.now() - SUBAGENT_SILENT_MS
    for (const { id, startedAt } of turn.background.openTasks()) {
      if (state.bgTools.has(id) || alive.includes(id)) continue
      if (known !== "unknown" && startedAt < silentSince) {
        // Nothing written for too long, and no letter said it ended.
        if (state.overdue.delete(id)) {
          turn.background.end(id, "cancelled")
          changed = true
        } else state.overdue.add(id)
        continue
      }
      if (await isKilledSubagentAsync(join(folder(session, "subagents"), `${id}.json`), 0).catch(() => false)) {
        turn.background.end(id, "cancelled")
        changed = true
      }
    }
    state.launches = state.launches.filter((launch) => Date.now() - launch.at < LAUNCH_MS)
    return changed
  }

  function closeWatchers(entry: { watchers?: FSWatcher[] } | undefined) {
    if (!entry?.watchers) return
    for (const watcher of entry.watchers) {
      try { watcher.close() } catch {}
    }
    entry.watchers = undefined
  }

  function scheduleWatchSoon(session: LiveSession, waitMs: number) {
    const turn = session.turn
    const entry = turn && watches.get(turn)
    if (!turn || !entry) return
    entry.attempt = 0
    clearTimeout(entry.timer)
    const timer = setTimeout(() => entry.poll?.(), waitMs)
    timer.unref?.()
    entry.timer = timer
  }

  function watch(session: LiveSession, turn: Turn) {
    turnSessions.set(turn, session)
    if (watches.has(turn)) return
    const entry: { attempt: number; timer?: ReturnType<typeof setTimeout>; watchers?: FSWatcher[]; poll?: () => Promise<void> } = { attempt: 0, watchers: [] }
    watches.set(turn, entry)
    const state = stateOf(session)
    const wakeNow = () => {
      if (session.turn !== turn || watches.get(turn) !== entry) return
      entry.attempt = 0
      clearTimeout(entry.timer)
      const timer = setTimeout(poll, 50)
      timer.unref?.()
      entry.timer = timer
    }
    for (const sub of ["subagents", "messages"] as const) {
      try {
        const w = fsWatch(folder(session, sub), wakeNow)
        w.on?.("error", () => {
          try { w.close() } catch {}
        })
        w.unref?.()
        entry.watchers!.push(w)
      } catch {
        // Folder may not exist yet; progressive backoff poll handles discovery.
      }
    }
    const poll = async () => {
      const changed = await take(session, turn, state)
      if (session.turn !== turn || watches.get(turn) !== entry) {
        closeWatchers(entry)
        return
      }
      if (turn.background.open === 0 && state.launches.length === 0) {
        closeWatchers(entry)
        watches.delete(turn)
        return
      }
      const hasBlockingTool = [...turn.tools.entries()].some(
        ([callId, toolEntry]) => toolStillOpen(toolEntry.raw) && !state.bgTools.has(callId) && !isScheduleTool(toolEntry.raw),
      )
      const quiet = state.finished && Date.now() - state.heardAt >= SPOKEN_MS
      if (quiet && turn.asking === 0 && !hasBlockingTool) {
        // The next session/prompt ends this one; the background work goes on and reports to it.
        turn.yieldHold = () => {
          for (const [callId, toolEntry] of turn.tools) {
            if (toolStillOpen(toolEntry.raw) && (state.bgTools.has(callId) || isScheduleTool(toolEntry.raw))) {
              toolEntry.raw.agyYielded = true
            }
          }
          carryOpen(session, turn)
          turn.yieldPrompt?.()
        }
        if (!turn.paused) breakBlocks(turn)
        pauseTurn(turn)
      }
      entry.attempt = changed || state.overdue.size > 0 ? 0 : Math.min(entry.attempt + 1, WATCH_BACKOFF_MS.length - 1)
      const timer = setTimeout(poll, WATCH_BACKOFF_MS[entry.attempt])
      timer.unref?.()
      entry.timer = timer
    }
    entry.poll = poll
    const timer = setTimeout(poll, 0)
    timer.unref?.()
    entry.timer = timer
  }

  const holdsTurn = (turn: Turn) => turn.asking > 0 || turn.background.open > 0 || [...turn.tools.values()].some((entry) => toolStillOpen(entry.raw))

  /** Ends a continuation once agy has gone quiet and its own record says the run is over. */
  function settleWake(session: LiveSession, turn: Turn) {
    const wake = wakes.get(turn)
    if (!wake || session.turn !== turn || turn.ctx.signal.aborted) return
    const run = async () => {
      const state = stateOf(session)
      const beforeHeard = state.heardAt
      // agy's stopped loop is the end; quiet only gives trailing frames time. A late frame after the last usage_update
      // (a backgrounded command's completion) clears `finished` for good, so quiet here is time alone.
      if (
        Date.now() - state.heardAt >= SPOKEN_MS &&
        !holdsTurn(turn) &&
        (await agyDoneAsync(session, -1, wake.since))
      ) {
        // Invalidate cached subagent list so a wake letter written to a subagent's own mailbox is never missed.
        runningSubagentsCache.delete(session)
        if (!(await countRunningAsync(session, turn))) {
          if (wakes.get(turn) === wake && session.turn === turn && !turn.ctx.signal.aborted) turn.releaseHold?.()
          return
        }
      }
      if (wakes.get(turn) !== wake || session.turn !== turn || turn.ctx.signal.aborted) return
      wake.attempt = state.heardAt !== beforeHeard ? 0 : Math.min(wake.attempt + 1, POLL_BACKOFF_MS.length - 1)
      wake.timer = setTimeout(() => void run(), POLL_BACKOFF_MS[wake.attempt])
      wake.timer.unref?.()
    }
    const delay = Date.now() - stateOf(session).heardAt >= SPOKEN_MS ? 0 : POLL_BACKOFF_MS[0]!
    if (delay === 0) {
      void run()
    } else {
      wake.timer = setTimeout(() => void run(), delay)
      wake.timer.unref?.()
    }
  }

  function armLogCheck(session: LiveSession, wait = host.unansweredPromptCheckMs) {
    const turn = session.turn
    const check = turn && logChecks.get(turn)
    if (!turn || !check) return
    clearTimeout(check.timer)
    check.timer = setTimeout(() => void checkLog(session, turn, check), wait)
    check.timer.unref?.()
  }

  async function checkLog(session: LiveSession, turn: Turn, check: LogCheck): Promise<void> {
    check.timer = undefined
    if (session.turn !== turn || turn.closed || turn.ctx.signal.aborted || !turn.yieldPrompt) return
    const state = stateOf(session)
    // Words since the usage_update arm a new check.
    if (!state.finished) return
    // Open background work holds the turn on its own terms; a report the poll has not taken in yet ends it soon.
    if (turn.background.open > 0) return armLogCheck(session)
    const blocked = turn.asking > 0 || state.launches.length > 0 || [...turn.tools.entries()].some(
      ([callId, entry]) => toolStillOpen(entry.raw) && !state.bgTools.has(callId) && !isScheduleTool(entry.raw),
    )
    if (!blocked && (await agyDoneAsync(session, check.start, check.since))) {
      if (session.turn !== turn || turn.closed || turn.ctx.signal.aborted || !turn.yieldPrompt) return
      // Invalidate cached subagent list so a wake letter written to a subagent's own mailbox is never missed.
      runningSubagentsCache.delete(session)
      // agy's loop stops while its subagents run on.
      if (await countRunningAsync(session, turn)) return armLogCheck(session)
      if (session.turn !== turn || turn.closed || turn.ctx.signal.aborted || !turn.yieldPrompt) return
      console.warn(
        `rudderd: ${host.label} session ${session.id} answered ${Date.now() - state.heardAt} ms ago with session/prompt still open; ended on its conversation log`,
      )
      turn.yieldPrompt()
      return
    }
    if (session.turn !== turn || turn.closed || turn.ctx.signal.aborted) return
    armLogCheck(session, LOG_RECHECK_MS[Math.min(check.attempt++, LOG_RECHECK_MS.length - 1)])
  }

  function hasBlockingOpenTool(turn: Turn, state: SubagentState): boolean {
    return [...turn.tools.entries()].some(
      ([callId, entry]) => toolStillOpen(entry.raw) && !state.bgTools.has(callId) && !isScheduleTool(entry.raw),
    )
  }

  function syncMarkBaseline(sessionId: string, mark: string): void {
    const prev = marks.get(sessionId)
    if (prev) lruSet(marks, sessionId, { mark, at: prev.at }, MARKS_MAX)
  }

  function closeRunningCompactionOnOutput(turn: Turn): void {
    const track = compactions.get(turn)
    if (track?.state !== "running") return
    const used = turn.context?.used
    const tokensAfter =
      used !== undefined && (track.tokensBefore === undefined || used < track.tokensBefore) ? used : undefined
    turn.ctx.emit({
      type: "compaction",
      id: track.id,
      state: "done",
      trigger: "auto",
      startedAt: track.startedAt,
      ...(track.tokensBefore !== undefined ? { tokensBefore: track.tokensBefore } : {}),
      ...(tokensAfter !== undefined ? { tokensAfter } : {}),
      ...(turn.context?.size !== undefined ? { contextSize: turn.context.size } : {}),
    })
    turn.compactionId = undefined
    turn.compactionTrigger = undefined
    track.state = "done"
  }

  function reconcileLogState(
    session: LiveSession,
    turn: Turn,
    snapshot: LogStatusSnapshot | undefined,
    options: { syncMarks: boolean },
  ): { emitted: boolean; suppressProgress: boolean } {
    if (!snapshot) return { emitted: false, suppressProgress: false }
    const state = stateOf(session)
    const startStep = logChecks.get(turn)?.start ?? state.lastStep
    if (startStep === undefined) return { emitted: false, suppressProgress: false }
    let emitted = false
    let suppressProgress = false

    const cp = snapshot.checkpoint
    if (cp && cp.idx > startStep) {
      const track = compactions.get(turn)
      if (cp.state === "running" && track?.stepIdx !== cp.idx) {
        if (track?.state === "running") closeCompaction(turn)
        const id = turn.compactionId ?? crypto.randomUUID()
        const startedAt = cp.startedAt ?? Date.now()
        const tokensBefore = cp.tokensBefore ?? turn.context?.used
        turn.compactionId = id
        turn.compactionTrigger = "auto"
        compactions.set(turn, { stepIdx: cp.idx, id, startedAt, tokensBefore, state: "running" })
        turn.ctx.emit({
          type: "compaction",
          id,
          state: "running",
          trigger: "auto",
          startedAt,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          ...(turn.context?.size !== undefined ? { contextSize: turn.context.size } : {}),
        })
        if (options.syncMarks) syncMarkBaseline(session.id, snapshot.mark)
        emitted = true
        suppressProgress = true
      } else if (cp.state === "done" && !(track?.stepIdx === cp.idx && track.state === "done")) {
        if (track?.state === "running" && track.stepIdx !== cp.idx) closeCompaction(turn)
        const id = (track?.stepIdx === cp.idx ? track.id : undefined) ?? turn.compactionId ?? crypto.randomUUID()
        const startedAt = track?.stepIdx === cp.idx ? track.startedAt : (cp.startedAt ?? Date.now())
        const tokensBefore = cp.tokensBefore ?? (track?.stepIdx === cp.idx ? track.tokensBefore : undefined) ?? turn.context?.used
        const tokensAfter = snapshot.postCheckpointInputTokens
        turn.ctx.emit({
          type: "compaction",
          id,
          state: "done",
          trigger: "auto",
          startedAt,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          ...(tokensAfter !== undefined ? { tokensAfter } : {}),
          ...(turn.context?.size !== undefined ? { contextSize: turn.context.size } : {}),
        })
        turn.compactionId = undefined
        turn.compactionTrigger = undefined
        lastPidRetry.delete(turn)
        compactions.set(turn, { stepIdx: cp.idx, id, startedAt, tokensBefore, state: "done" })
        if (options.syncMarks) syncMarkBaseline(session.id, snapshot.mark)
        emitted = true
      } else if (cp.state === "aborted" && track?.stepIdx === cp.idx && track.state === "running") {
        closeCompaction(turn)
        lastPidRetry.delete(turn)
        track.state = "done"
        if (options.syncMarks) syncMarkBaseline(session.id, snapshot.mark)
        emitted = true
        suppressProgress = true
      }
    }

    if (snapshot.tailErrors > 0) {
      const prevReported = reportedErrorIdx.get(turn) ?? -1
      if (snapshot.lastErrorIdx > startStep && snapshot.lastErrorIdx > prevReported) {
        reportedErrorIdx.set(turn, snapshot.lastErrorIdx)
        turn.ctx.emit({ type: "retry", attempt: snapshot.tailErrors, delayMs: LOG_RETRY_WINDOW_MS, preserveQuietSince: true })
        if (options.syncMarks) syncMarkBaseline(session.id, snapshot.mark)
        emitted = true
        suppressProgress = true
      }
    }

    if (snapshot.activeStepRetryCount > 0 && snapshot.activeStepRetryIdx > startStep) {
      const prev = reportedStepRetry.get(turn)
      const isNewer = !prev || snapshot.activeStepRetryIdx > prev.idx || snapshot.activeStepRetryCount > prev.count
      let pid = lastPidRetry.get(turn)
      if (pid && pid.stepIdx > 0 && snapshot.activeStepRetryIdx > pid.stepIdx) {
        lastPidRetry.delete(turn)
        pid = undefined
      } else if (pid && pid.stepIdx < 0) {
        pid = { attempt: pid.attempt, stepIdx: snapshot.activeStepRetryIdx }
        lastPidRetry.set(turn, pid)
      }
      const pidAttempt = pid?.attempt ?? 0
      if (isNewer && snapshot.activeStepRetryCount > pidAttempt) {
        reportedStepRetry.set(turn, { idx: snapshot.activeStepRetryIdx, count: snapshot.activeStepRetryCount })
        turn.ctx.emit({ type: "retry", attempt: snapshot.activeStepRetryCount, delayMs: LOG_RETRY_WINDOW_MS, preserveQuietSince: true })
        if (options.syncMarks) syncMarkBaseline(session.id, snapshot.mark)
        emitted = true
        suppressProgress = true
      }
    }

    return { emitted, suppressProgress }
  }

  async function reconcilePidLogRetry(turn: Turn, snapshot?: LogStatusSnapshot): Promise<boolean> {
    const binding = turnPids.get(turn)
    if (!binding || binding.conn.sessions.size > 1) return false
    const ev = await pidLogs.poll(binding.pid)
    if (!ev) return false
    if (turn.closed || turn.ctx.signal.aborted || turnPids.get(turn) !== binding || binding.conn.sessions.size > 1) {
      return false
    }
    const prev = reportedPidRetry.get(turn)
    if (prev && (ev.generation < prev.generation || (ev.generation === prev.generation && ev.offset <= prev.offset))) {
      return false
    }
    reportedPidRetry.set(turn, { generation: ev.generation, offset: ev.offset })
    const activeIdx =
      snapshot?.checkpoint?.state === "running"
        ? snapshot.checkpoint.idx
        : snapshot && snapshot.activeStepRetryIdx > 0
          ? snapshot.activeStepRetryIdx
          : -1
    const prevPid = lastPidRetry.get(turn)
    const nextAttempt =
      prevPid && (prevPid.stepIdx === activeIdx || prevPid.stepIdx < 0 || activeIdx < 0)
        ? Math.max(prevPid.attempt, ev.attempt)
        : ev.attempt
    const nextStepIdx = activeIdx > 0 ? activeIdx : (prevPid?.stepIdx ?? -1)
    lastPidRetry.set(turn, { attempt: nextAttempt, stepIdx: nextStepIdx })
    turn.ctx.emit({
      type: "retry",
      attempt: ev.attempt,
      delayMs: Math.max(ev.backoffMs, LOG_RETRY_WINDOW_MS),
      reason: ev.reason,
      preserveQuietSince: true,
    })
    return true
  }

  function scheduleSilentWatch(session: LiveSession, turn: Turn, entry: { timer?: ReturnType<typeof setTimeout>; attempt: number; inFlight: boolean }, delayMs: number): void {
    clearTimeout(entry.timer)
    if (session.turn !== turn || turn.closed || turn.ctx.signal.aborted) {
      silentWatches.delete(turn)
      return
    }
    const timer = setTimeout(() => {
      entry.timer = undefined
      if (session.turn !== turn || turn.closed || turn.ctx.signal.aborted) {
        silentWatches.delete(turn)
        return
      }
      if (entry.inFlight) {
        scheduleSilentWatch(session, turn, entry, silentWatchMs[Math.min(entry.attempt, silentWatchMs.length - 1)]!)
        return
      }
      const state = stateOf(session)
      const openCompaction = compactions.get(turn)?.state === "running"
      const quietMs = Date.now() - Math.max(state.heardAt, state.promptAt)
      const jitterSlack = Math.min(50, Math.floor(silentWatchMs[0]! / 4))
      if (!openCompaction && (quietMs < Math.max(0, silentWatchMs[0]! - jitterSlack) || turn.asking > 0 || turn.background.open > 0 || hasBlockingOpenTool(turn, state))) {
        scheduleSilentWatch(session, turn, entry, silentWatchMs[0]!)
        return
      }
      entry.inFlight = true
      void (async () => {
        let emitted = false
        try {
          let snapshot: LogStatusSnapshot | undefined
          if (NATIVE_ID.test(session.id)) {
            snapshot = await loadLogSnapshotAsync(session.id, undefined, await logMtimeKeyAsync(logPath(session.id)))
            if (session.turn === turn && !turn.closed && !turn.ctx.signal.aborted) {
              if (reconcileLogState(session, turn, snapshot, { syncMarks: true }).emitted) emitted = true
            }
          }
          if (session.turn === turn && !turn.closed && !turn.ctx.signal.aborted) {
            if (await reconcilePidLogRetry(turn, snapshot)) {
              if (snapshot) syncMarkBaseline(session.id, snapshot.mark)
              emitted = true
            }
          }
        } catch {
          // Non-fatal observability probe failure; next backoff tick retries.
        } finally {
          entry.inFlight = false
          if (session.turn === turn && !turn.closed && !turn.ctx.signal.aborted && silentWatches.get(turn) === entry) {
            entry.attempt = emitted ? 0 : Math.min(entry.attempt + 1, silentWatchMs.length - 1)
            scheduleSilentWatch(session, turn, entry, silentWatchMs[entry.attempt]!)
          }
        }
      })()
    }, delayMs)
    timer.unref?.()
    entry.timer = timer
  }

  function armSilentWatch(session: LiveSession, turn: Turn): void {
    if (silentWatches.has(turn)) return
    const entry = { attempt: 0, inFlight: false }
    silentWatches.set(turn, entry)
    scheduleSilentWatch(session, turn, entry, silentWatchMs[0]!)
  }

  return {
    async progressedAt(nativeId: string): Promise<number | undefined> {
      if (!NATIVE_ID.test(nativeId)) return undefined
      const seq = (probeSeqs.get(nativeId) ?? 0) + 1
      lruSet(probeSeqs, nativeId, seq, MARKS_MAX)
      const mtimeKey = await logMtimeKeyAsync(logPath(nativeId))
      const snapshot = await loadLogSnapshotAsync(nativeId, undefined, mtimeKey)
      if (probeSeqs.get(nativeId) !== seq) {
        return marks.get(nativeId)?.at
      }
      const mark = snapshot?.mark
      if (mark === undefined) return undefined
      const last = marks.get(nativeId)
      const moved = last !== undefined && last.mark !== mark
      const session = liveSessions.get(nativeId)
      const turn = session?.turn
      let suppressProgress = false
      if (session && turn && !turn.closed && !turn.ctx.signal.aborted) {
        const reconciled = reconcileLogState(session, turn, snapshot, { syncMarks: false })
        const pidRetried = await reconcilePidLogRetry(turn, snapshot)
        suppressProgress = reconciled.suppressProgress || pidRetried
        if (probeSeqs.get(nativeId) !== seq) {
          return marks.get(nativeId)?.at
        }
      }
      const at = moved && !suppressProgress ? Date.now() : last?.at
      marks.delete(nativeId)
      marks.set(nativeId, { mark, at })
      if (marks.size > MARKS_MAX) marks.delete(marks.keys().next().value!)
      if (session && turn && !turn.closed && !turn.ctx.signal.aborted) {
        if (!moved && !suppressProgress && session.turn === turn && !turn.closed && !turn.ctx.signal.aborted && turn.yieldPrompt) {
          const state = stateOf(session)
          const check = logChecks.get(turn)
          const quietMs = Date.now() - Math.max(state.heardAt, state.promptAt)
          const blocked = turn.background.open > 0 || turn.asking > 0 || state.launches.length > 0 || hasBlockingOpenTool(turn, state)
          if (quietMs >= SILENT_COMPLETE_MS && !blocked) {
            if (check && (await agyDoneAsync(session, check.start, state.promptAt))) {
              if (session.turn === turn && !turn.closed && !turn.ctx.signal.aborted && turn.yieldPrompt) {
                runningSubagentsCache.delete(session)
                if (!(await countRunningAsync(session, turn)) && session.turn === turn && !turn.closed && !turn.ctx.signal.aborted && turn.yieldPrompt) {
                  console.warn(`rudderd: ${host.label} session ${session.id} finished in conversation log without usage_update; ending turn`)
                  turn.yieldPrompt()
                  return last?.at
                }
              }
            }
          }
        }
      }
      return at
    },
    hasOpenWork(session: LiveSession): boolean {
      const state = states.get(session)
      if (!state) return false
      void refreshOpenWork(session, state)
      return state.openWork ?? state.owedAt !== undefined
    },
    onPoolClose() {
      const activePids = new Set<number>()
      for (const s of liveSessions.values()) {
        const binding = s.turn && turnPids.get(s.turn)
        if (binding) activePids.add(binding.pid)
      }
      pidLogs.retain(activePids)
    },
    async beforeTurn(conn: Connection, session: LiveSession, ctx: AdapterContext): Promise<void> {
      if (ctx.continuation) return
      const state = stateOf(session)
      const exclusivePid = conn.sessions.size <= 1 ? conn.rpc.pid : undefined
      state.exclusivePid = exclusivePid
      state.exclusiveConn = exclusivePid !== undefined ? conn : undefined
      await Promise.all([
        hydrateState(session, state),
        exclusivePid !== undefined ? pidLogs.seekToEnd(exclusivePid) : Promise.resolve(),
      ])
      state.prePromptStep = undefined
      if (!NATIVE_ID.test(session.id)) return
      const path = logPath(session.id)
      const mtimeKey = await logMtimeKeyAsync(path)
      let step: number | undefined
      if (mtimeKey === "|") {
        step = -1
        const seq = (probeSeqs.get(session.id) ?? 0) + 1
        lruSet(probeSeqs, session.id, seq, MARKS_MAX)
        marks.delete(session.id)
      } else {
        const snapshot = await loadLogSnapshotAsync(session.id, undefined, mtimeKey)
        step = snapshot ? snapshot.lastStep : undefined
        if (snapshot) {
          const seq = (probeSeqs.get(session.id) ?? 0) + 1
          lruSet(probeSeqs, session.id, seq, MARKS_MAX)
          const prev = marks.get(session.id)
          // Sync an existing mark to the pre-turn baseline so unpolled prior-turn steps cannot look like new-turn progress.
          if (prev) lruSet(marks, session.id, { mark: snapshot.mark, at: prev.at }, MARKS_MAX)
        }
      }
      state.prePromptStep = step
      if (step !== undefined && step >= 0) state.lastStep = step
    },
    onPromptStart(session: LiveSession) {
      const state = stateOf(session)
      state.finished = false
      state.promptAt = Date.now()
      state.owedAt = undefined
      runningSubagentsCache.delete(session)
      const turn = session.turn
      if (!turn) return
      turnSessions.set(turn, session)
      if (state.exclusivePid !== undefined && state.exclusiveConn) {
        turnPids.set(turn, { pid: state.exclusivePid, conn: state.exclusiveConn })
      }
      state.exclusivePid = undefined
      state.exclusiveConn = undefined
      if (NATIVE_ID.test(session.id)) {
        lruSet(liveSessions, session.id, session, MARKS_MAX)
      }
      adoptCarried(session, turn)
      if (turn.background.open > 0) watch(session, turn)
      const start = state.prePromptStep
      state.prePromptStep = undefined
      if (start !== undefined) {
        logChecks.set(turn, { start, since: state.promptAt, attempt: 0 })
      }
      armSilentWatch(session, turn)
    },
    onSessionUpdate(session: LiveSession, update: Json) {
      const kind = str(update.sessionUpdate)
      if (kind === "agent_message_chunk" && session.turn && !session.turn.ctx.signal.aborted) {
        const text = chunkText(update)
        const err = matchAntigravityInBandError(text)
        if (err) {
          const prev = inBandErrors.get(session.turn)
          if (prev) {
            // Never let a subsequent non-poison error downgrade a fatal executor-construction failure.
            if (prev.poison && !err.poison) return
            const rawText = prev.rawText.length + text.length <= INBAND_MAX_ERROR_CHARS * 2 ? prev.rawText + text : prev.rawText
            inBandErrors.set(session.turn, { ...(prev.poison ? prev : err), rawText })
          } else {
            inBandErrors.set(session.turn, { ...err, rawText: text })
          }
          return
        }
        if (text) {
          flushHeldInBandError(session.turn)
          closeRunningCompactionOnOutput(session.turn)
        }
      } else if (session.turn && !session.turn.ctx.signal.aborted) {
        if (
          kind === "agent_thought_chunk" ||
          kind === "tool_call" ||
          (kind === "tool_call_update" &&
            update.status !== "failed" &&
            update.status !== "cancelled" &&
            !states.get(session)?.bgTools.has(str(update.toolCallId)))
        ) {
          flushHeldInBandError(session.turn)
          if (kind === "agent_thought_chunk" || kind === "tool_call") {
            closeRunningCompactionOnOutput(session.turn)
          }
        }
      }
      if (kind === "usage_update") {
        const state = stateOf(session)
        promoteBackgroundTools(session, state)
        state.finished = true
        state.heardAt = Date.now()
        const check = session.turn && logChecks.get(session.turn)
        if (check) check.attempt = 0
        armLogCheck(session)
        scheduleWatchSoon(session, SPOKEN_MS + 50)
        return
      }
      if (!["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(kind)) return
      const state = stateOf(session)
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        promoteBackgroundTools(session, state)
      }
      state.finished = false
      state.heardAt = Date.now()
      if (session.turn && !session.turn.paused) session.turn.yieldHold = undefined
    },
    afterToolUpdate(session: LiveSession, turn: Turn, _kind: unknown, update: Json) {
      turnSessions.set(turn, session)
      const callId = str(update.toolCallId)
      const entry = turn.tools.get(callId)
      const raw = entry?.raw ?? update
      const state = stateOf(session)
      const name = agyToolName(raw, update)
      const input = obj(raw.rawInput)
      const isBgTool = state.bgTools.has(callId) || isScheduleTool(raw, update)
      const open = toolStillOpen(raw)
      if (!isBgTool || !open) resumeSpeech(turn)
      const hasScheduleInput = num(input.DurationSeconds) !== undefined || Boolean(str(input.CronExpression)) || Boolean(str(input.Prompt)) || Boolean(str(input.TimerCondition))
      if (open && name === "schedule" && hasScheduleInput && !isWatchdogTimer(raw, update) && !state.bgTools.has(callId)) {
        state.bgTools.add(callId)
        turn.background.start(callId, { kind: "command", title: scheduleTitle(input), toolId: entry?.id })
        watch(session, turn)
        return
      }
      if (!open) {
        if (state.bgTools.has(callId)) {
          state.bgTools.delete(callId)
          dropCarried(session, callId)
          const output = toolOutput(raw) ?? ""
          const exitCode = num(obj(raw.rawOutput).exitCode) ?? num(raw.exitCode) ?? commandExitCode(output)
          const status = raw.status === "failed" || (exitCode !== undefined && exitCode !== 0)
            ? "failed"
            : raw.status === "cancelled"
              ? "cancelled"
              : "done"
          turn.background.end(callId, status, exitCode)
        }
        if (raw.status !== "completed") return
        if (name === "send_message") void countAsync(session, turn, state, str(input.Recipient))
        if (name !== "invoke_subagent") return
        state.launches.push({ role: str(input.Role), toolId: entry?.id, at: Date.now() })
        watch(session, turn)
      }
    },
    async afterPromptReturn(conn: Connection, session: LiveSession, turn: Turn, result: Json | undefined) {
      const inBandErr = inBandErrors.get(turn)
      if (inBandErr?.poison && !turn.ctx.signal.aborted && !turn.closed) {
        host.poisonConnection?.(conn, inBandErr.detail)
        return
      }
      if (!result || turn.ctx.signal.aborted || turn.closed) return
      const state = stateOf(session)
      // A report as old as the answer may not have been polled yet.
      if (turn.background.open > 0) await take(session, turn, state)
      for (const callId of turn.background.running()) {
        if (!state.bgTools.has(callId)) continue
        state.bgTools.delete(callId)
        dropCarried(session, callId)
        turn.background.end(callId, "done")
      }
      if (NATIVE_ID.test(session.id)) {
        const snapshot = await loadLogSnapshotAsync(session.id, undefined, await logMtimeKeyAsync(logPath(session.id)))
        if (snapshot && snapshot.lastStep >= 0) state.lastStep = snapshot.lastStep
      }
      await refreshOpenWork(session, state)
    },
    // A log that keeps loop records ends a continuation on agy's own record, so a run with pauses stays one turn.
    useContinuationQuietTimer(session: LiveSession) {
      const cached = logStatusCache.get(session.id)
      const keepsLoops = cached?.loopStopped !== undefined
      if (keepsLoops) ledgerWakes.add(session)
      else ledgerWakes.delete(session)
      if (NATIVE_ID.test(session.id)) {
        void (async () => {
          const hasLoops = await queryLogLoopStateAsync(session.id, undefined, await logMtimeKeyAsync(logPath(session.id)))
          if (hasLoops) ledgerWakes.add(session)
          else ledgerWakes.delete(session)
        })()
      }
      return !keepsLoops
    },
    afterContinuationFold(session: LiveSession, turn: Turn) {
      if (!ledgerWakes.has(session)) return
      const state = stateOf(session)
      const step = state.lastStep ?? -1
      const wake = { since: state.promptAt, step, heardAt: state.heardAt, attempt: 0 }
      wakes.set(turn, wake)
      if (NATIVE_ID.test(session.id)) {
        void logMtimeKeyAsync(logPath(session.id))
          .then((mtimeKey) => loadLogSnapshotAsync(session.id, undefined, mtimeKey))
          .then((snapshot) => {
            if (snapshot && snapshot.lastStep >= 0 && wakes.get(turn) === wake) {
              wake.step = snapshot.lastStep
              state.lastStep = snapshot.lastStep
            }
          })
      }
      settleWake(session, turn)
    },
    continuationAtDeadline(session: LiveSession, turn: Turn) {
      const wake = wakes.get(turn)
      if (!wake) return undefined
      const state = stateOf(session)
      const cached = logStatusCache.get(session.id)
      const needsLog = NATIVE_ID.test(session.id) && (!cached || state.heardAt > cached.at)
      const needsMail = !state.unreadMailSince || state.unreadMailSince.since !== wake.since || state.heardAt > state.unreadMailSince.at
      const needsRefresh = needsLog || needsMail || state.openWork === undefined
      if (needsRefresh && !state.logRefreshing) {
        const run = (async () => {
          runningSubagentsCache.delete(session)
          await refreshOpenWork(session, state)
          if (NATIVE_ID.test(session.id)) {
            const snapshot = await loadLogSnapshotAsync(session.id, undefined, await logMtimeKeyAsync(logPath(session.id)))
            if (snapshot && snapshot.lastStep >= 0) state.lastStep = snapshot.lastStep
          }
          const count = await unreadMailAsync(session, wake.since)
          state.unreadMailSince = { since: wake.since, at: Date.now(), count }
        })().finally(() => {
          if (state.logRefreshing === run) state.logRefreshing = undefined
        })
        state.logRefreshing = run
      } else if (NATIVE_ID.test(session.id) && !state.logRefreshing) {
        void logMtimeKeyAsync(logPath(session.id))
          .then((mtimeKey) => loadLogSnapshotAsync(session.id, undefined, mtimeKey))
          .then((snapshot) => {
            if (snapshot && snapshot.lastStep >= 0) state.lastStep = snapshot.lastStep
          })
      }
      // Wait for an in-flight refresh triggered by newer output or missing snapshot before falling back to a "long" timeout.
      if (needsRefresh || state.logRefreshing) return "working"
      const quiet = Date.now() - state.heardAt >= SPOKEN_MS
      const cachedDone = cached?.unreadable !== true && cached?.loopStopped === true
      const noUnreadMail = state.unreadMailSince?.since === wake.since && state.unreadMailSince.count === 0
      if (!holdsTurn(turn) && cachedDone && noUnreadMail && state.openWork === false) return quiet ? "done" : "working"
      // What it waits for runs on. Ending the turn here sends session/cancel, which would stop all of it.
      const recent = Date.now() - SUBAGENT_SILENT_MS
      if (state.openWork !== false || turn.background.openTasks().some((task) => task.startedAt > recent)) return "working"
      const step = state.lastStep ?? wake.step
      const moved = step > wake.step || state.heardAt > wake.heardAt
      wake.step = step
      wake.heardAt = state.heardAt
      return moved ? "working" : undefined
    },
    validateTurnResult(_stopReason: string, turn: Turn, label: string) {
      const err = inBandErrors.get(turn)
      inBandErrors.delete(turn)
      if (!err || turn.ctx.signal.aborted) return
      if (err.poison) throw new Error(`${label} ${err.detail}. Check network connectivity and try again.`)
      throw new Error(`${label}: ${err.detail}`)
    },
    cleanupTurn(turn: Turn) {
      clearTimeout(wakes.get(turn)?.timer)
      wakes.delete(turn)
      clearTimeout(logChecks.get(turn)?.timer)
      clearTimeout(silentWatches.get(turn)?.timer)
      silentWatches.delete(turn)
      turnPids.delete(turn)
      compactions.delete(turn)
      reportedStepRetry.delete(turn)
      reportedPidRetry.delete(turn)
      lastPidRetry.delete(turn)
      reportedErrorIdx.delete(turn)
      const watchEntry = watches.get(turn)
      clearTimeout(watchEntry?.timer)
      closeWatchers(watchEntry)
      watches.delete(turn)
      const session = turnSessions.get(turn)
      if (session && liveSessions.get(session.id) === session) liveSessions.delete(session.id)
      if (!turn.ctx.signal.aborted) return
      const state = session ? states.get(session) : undefined
      if (!state) return
      for (const callId of [...turn.tools.keys(), ...turn.background.running()]) {
        state.bgTools.delete(callId)
        if (session) dropCarried(session, callId)
      }
      if (session) runningSubagentsCache.delete(session)
      state.launches.length = 0
    },
  }
}

export type AntigravityInBandError = {
  detail: string
  poison: boolean
}

const FLATTENED_MODEL_ID_RE = /-(?:low|medium|high|xhigh|max)$/
const FLATTENED_MODEL_LABEL_RE = / \((?:Low|Medium|High|XHigh|Max)\)$/
const EXECUTOR_CONSTRUCT_ERROR_RE = /^⚠\uFE0F?\s*(failed to construct executor:[^\n]+)$/i
const INBAND_WARNING_ENVELOPE_RE = /^\n⚠\uFE0F? ([\s\S]+?)\n$/
const INBAND_MAX_ERROR_CHARS = 2000
const INBAND_MAX_ERROR_LINES = 8
const INBAND_TERMINAL_ERROR_PATTERNS: readonly RegExp[] = [
  /^agent executor error:/i,
  /^(?:NOT_FOUND|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|FAILED_PRECONDITION|ABORTED|CANCELLED|UNKNOWN|DATA_LOSS|ALREADY_EXISTS|OUT_OF_RANGE|UNIMPLEMENTED)\s*\(code\s+\d{3}\):/i,
  /^Our servers are experiencing high traffic\b/i,
  /^There was a network issue connecting to the server\b/i,
  /^(?:Your\s+|Model\s+)?(?:(?:Individual|Third-party|5-hour|Daily|Weekly|Monthly)(?:\s+third-party)?\s+)?(?:quota|usage limit|rate limit)\s+(?:has been\s+)?(?:reached|exceeded)\b/i,
  /^(?:Authentication (?:required|failed)|You are not logged into Antigravity|Not (?:logged|signed) in|Unauthenticated|Unauthorized)\b/i,
]
const FLATTENED_MODEL_SPLIT_RE = /^(.+)-(low|medium|high|xhigh|max)$/

/** Matches Antigravity in-band terminal error chunks emitted as assistant text instead of RPC errors. */
export function matchAntigravityInBandError(text: string): AntigravityInBandError | undefined {
  if (text.length > INBAND_MAX_ERROR_CHARS + 64) return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const execMatch = EXECUTOR_CONSTRUCT_ERROR_RE.exec(trimmed)
  if (execMatch?.[1]) {
    const detail = execMatch[1].trim()
    return detail.length <= INBAND_MAX_ERROR_CHARS ? { detail, poison: true } : undefined
  }
  const envelope = INBAND_WARNING_ENVELOPE_RE.exec(text)
  const detail = envelope?.[1]?.trim()
  if (!detail || detail.length > INBAND_MAX_ERROR_CHARS || detail.split("\n").length > INBAND_MAX_ERROR_LINES) {
    return undefined
  }
  if (INBAND_TERMINAL_ERROR_PATTERNS.some((re) => re.test(detail))) {
    return { detail, poison: false }
  }
  return undefined
}

/** Matches Antigravity's in-band executor error emitted as an agent text chunk when its model table is empty. */
export function matchAntigravityExecutorError(text: string): string | undefined {
  const matched = matchAntigravityInBandError(text)
  return matched?.poison ? matched.detail : undefined
}

/** Rewrites legacy flattened `<model>-<effort>` Antigravity ids to `{ model, effort }` when the base model supports it. */
export function normalizeAntigravitySelection(
  model: string,
  effort: string | undefined,
  catalog: readonly AgentModel[],
): NormalizedModelSelection | undefined {
  if (!model || catalog.length === 0) return undefined
  // Keep exact catalog matches untouched (canonical ids and standalone fixed-effort models such as gpt-oss-120b-medium).
  if (catalog.some((entry) => entry.id === model)) return undefined
  const match = FLATTENED_MODEL_SPLIT_RE.exec(model)
  if (!match) return undefined
  const [, baseId, parsedEffort] = match
  const base = catalog.find((entry) => entry.id === baseId)
  if (!base || !parsedEffort || !base.efforts.includes(parsedEffort)) return undefined
  const nextEffort = effort && base.efforts.includes(effort) ? effort : parsedEffort
  return { model: baseId!, effort: nextEffort, changed: true }
}

function isFlattenedAntigravityModel(model: AgentModel): boolean {
  return (
    Array.isArray(model?.efforts) &&
    model.efforts.length === 0 &&
    typeof model.id === "string" &&
    typeof model.label === "string" &&
    FLATTENED_MODEL_ID_RE.test(model.id) &&
    FLATTENED_MODEL_LABEL_RE.test(model.label)
  )
}

function isPoisonedAntigravityCatalog(models: AgentModel[]): boolean {
  const ids = new Set(models.flatMap((model) => (typeof model?.id === "string" ? [model.id] : [])))
  const counts = new Map<string, number>()
  for (const model of models) {
    if (!isFlattenedAntigravityModel(model)) continue
    const baseId = model.id.replace(FLATTENED_MODEL_ID_RE, "")
    if (ids.has(baseId)) return true
    const next = (counts.get(baseId) ?? 0) + 1
    if (next >= 2) return true
    counts.set(baseId, next)
  }
  return false
}

const MAX_LOCAL_COMMANDS_CACHE = 64
const LOCAL_COMMANDS_TTL_MS = 5 * 60_000

/** Bounded LRU async reader for Antigravity local skills, invalidated by `antigravityCatalogueStamp`. */
export function createAntigravityLocalCommandReader(paths?: AntigravityPaths) {
  const cache = new Map<string, { at: number; promise: Promise<AgentCommand[] | undefined> }>()
  return {
    async listLocalCommands(cwd: string): Promise<AgentCommand[] | undefined> {
      const realCwd = await realpath(cwd).catch(() => resolve(cwd))
      const stamp = await antigravityCatalogueStamp(realCwd, paths)
      const now = Date.now()
      for (const [oldKey, entry] of cache) {
        if (now - entry.at >= LOCAL_COMMANDS_TTL_MS) cache.delete(oldKey)
      }
      const key = `${stamp}\0${realCwd}`
      const hit = cache.get(key)
      if (hit) {
        cache.delete(key)
        cache.set(key, hit)
        return hit.promise
      }
      const entry = {
        at: now,
        promise: antigravityLocalCommands(realCwd, paths)
          .then((list) => (list.length > 0 ? list : undefined))
          .catch((error: unknown) => {
            if (cache.get(key) === entry) cache.delete(key)
            throw error
          }),
      }
      lruSet(cache, key, entry, MAX_LOCAL_COMMANDS_CACHE)
      return entry.promise
    },
    clearLocalCommandCache() {
      cache.clear()
    },
  }
}

/** Antigravity ACP dialect: schema grouping, per-model efforts, native `agy usage --json` quota, and subagents from its own files. */
export const antigravityDialect: AcpDialect = {
  name: "antigravity",
  modelOptionsAuthoritative: true,
  schemaGrouper: antigravitySchemaGrouper,
  mergeToolExtra(raw, update) {
    if (typeof update.name === "string" && update.name) raw.antigravityTool = update.name
  },
  isToolOpen(raw) {
    return raw.agyYielded ? false : undefined
  },
  // thought_level only covers the current model and vanishes on Orchestrator; availableModels lists every
  // `<model>-<effort>` pair, and a model without levels under its plain id.
  enrichModel(model, _allModels, meta) {
    const efforts = EFFORTS.filter((effort) => meta.has(`${model.id}-${effort}`))
    return efforts.length || meta.has(model.id) ? { ...model, efforts } : model
  },
  // Reject flattened `<model>-<effort>` snapshots persisted before configOptions authority was enforced,
  // while keeping standalone fixed-effort models (e.g. agy 1.5.14 `gpt-oss-120b-medium`).
  sanitizeSavedCatalog(models) {
    return isPoisonedAntigravityCatalog(models) ? [] : models
  },
  normalizeModelSelection: normalizeAntigravitySelection,
  classifyMessageChunk(_update, text, ctx) {
    if (ctx?.turn && matchAntigravityInBandError(text)) {
      return "ignore"
    }
    return "normal"
  },
  createInstance(host: AcpDialectHost) {
    const localCommands = createAntigravityLocalCommandReader()
    return {
      ...createAntigravitySubagents(host),
      ...localCommands,
      limits: cachedQuota(host.label, (options) => {
        if (options?.noSpawn) return Promise.reject(new BackgroundListSkipped(`${host.label} has no warm quota cache`))
        return readAntigravityQuota(host.command)
      }, {
        credentialsChangedAt: host.credentialsChangedAt,
      }),
    }
  },
}
