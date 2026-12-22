// Session handoff between a terminal Claude and the phone (the session handoff notes, P1: Claude), and
// computer → phone import of Codex threads (P2a) and ACP sessions (P3) through their adapters (listExternal /
// readExternal). Holder, takeover, release and attach stay Claude-only.
// One writer per Claude session at any time: the daemon's adapter, a terminal `claude`, or nobody. The holder is
// computed from the daemon's own state plus Claude's live registry each time it is needed; only `rudder attach`
// leases live in memory. Ending a terminal process is the one place Rudder stops a process it did not start, and only
// the registry's pid whose start time still matches, after the phone confirmed, with SIGTERM and never SIGKILL.
import { AUTO_TITLE_AGENT, shortTitle } from "../session-title"
import { createHash, randomBytes } from "node:crypto"
import { homedir } from "node:os"
import { basename, dirname } from "node:path"
import { watch, type FSWatcher } from "node:fs"
import { open, readFile, realpath, stat } from "node:fs/promises"
import { BackgroundListSkipped, HandoffUnsupported, type AgentAdapter, type ExternalSession, type ExternalSessionSettings, type RudderPermissionMode } from "../adapter/types"
import { BUILTIN_AGENT_META } from "../adapter/core/builtin-metadata"
import type { Broadcaster } from "../session-service"
import { eventFrame, type Frame } from "../protocol"
import { MAX_FRAME_BYTES } from "../relay/frame"
import { takeResultRows, type ResultBudget, wireBytes } from "../rpc-response"
import { messagePublic, type MessageRow, type SessionRow, type Store, truncateUtf8 } from "../store"
import { existsWithin, listDir } from "../workspace"
import { type BackgroundAgents, type BackgroundTracker, readBackgroundAgentsIncremental } from "./claude-background"
import { readRegistryAsync, systemProbe, terminalEntries, type ProcessProbe, type RegistryEntry } from "./claude-registry"
import { findTranscriptAsync, invalidateTranscriptPathCache, SCAN_DAYS, SCAN_LIMIT, TranscriptScanner, type ScannedTranscript } from "./claude-scan"
import {
  ClaudeMapper,
  dividerRow,
  type HandoffSide,
  type ImportedRow,
  parseRecords,
  readTranscriptAsync,
  recentStart,
  splitLines,
  type TranscriptRead,
} from "./claude-transcript"
import { historyRows } from "./history"
import { sanitizeHandoffTitle } from "./title"
import { hasReplyPicture } from "../reply-files"
import { isWorkerPoolEnabled, sharedCpuPool } from "../worker-pool"

export type HolderKind = "rudder" | "terminal" | "none"

/** `session.holder` (§5). No pid: the phone never needs one. */
export type Holder = {
  kind: HolderKind
  status?: "busy" | "idle"
  since: number
  /** `handoff.takeover {when: "afterTurn"}` is waiting for the terminal's turn to end. */
  pendingTakeover?: true
  /** The terminal did not quit within the wait; cleared by a retry or cancelTakeover. */
  takeoverFailed?: true
  /** Rudder is running a turn while the terminal opened the same session. */
  conflict?: true
  /** Claimed by `rudder attach`. */
  via?: "attach"
  /** The idle terminal still has this many background subagents running; a takeover now would end them. */
  backgroundAgents?: number
}

/** What SessionService lends the handoff module. */
export type HandoffHost = {
  store: Store
  broadcast: Broadcaster
  publicSession(id: string): unknown
  isGenerating(id: string): boolean
  isMutating(id: string): boolean
  /** Pids of agent processes the daemon started; their registry entries are the daemon's own. */
  daemonPids(): Set<number>
  /** Sessions with a process or an in-flight turn, for discovering holders without scanning history. */
  activeSessions(): Iterable<string>
  /** The adapter keeps a process for this session (idle or running). */
  hasAgentProcess(id: string): boolean
  /** Stops the adapter's process for this session and keeps its native id (`AgentAdapter.release`). */
  releaseAgent(session: SessionRow): void
  stopTurn(id: string): Promise<void>
  /** The terminal gave the session back: queued sends and scheduled ones may go now. */
  holderReleased(id: string): void
  /** Whether a turn may run in `cwd`: inside the workspace and no hidden folder on the way (`resolveSafe`, v57 C). */
  writable(cwd: string): Promise<boolean>
  /** Cached answer for synchronous callers (`publicFields`): the lexical verdict until the real check lands. */
  writableNow(cwd: string): boolean
  workspaceRoot: string
  /** The adapter that runs `agent`: P2a / P3 list and read that agent's own sessions through it. */
  adapter(agent: string): AgentAdapter | undefined
  /** Every agent id the daemon runs. */
  agents(): string[]
  /** Resolves an imported permission mode against the agent's supported modes and default. */
  permissionMode(agent: string, mode?: RudderPermissionMode): RudderPermissionMode
  /**
   * Copies the pictures the assistant text rows among `rows` name, as a phone turn attaches its pictures. Each copy
   * stays staged until `settle` runs in the transaction that stores its rows; `discard` removes the copies instead.
   */
  replyImages(sessionId: string, cwd: string, rows: ImportedRow[]): Promise<ReplyImages>
}

/** Image rows for the text rows that named pictures, keyed by the text row's id. */
export type ReplyImages = { rows: Map<string, ImportedRow[]>; settle(): void; discard(): Promise<void> }

const NO_REPLY_IMAGES: ReplyImages = { rows: new Map(), settle: () => {}, discard: async () => {} }

/** Assistant replies that name a picture; checked without touching the filesystem. */
const namesPictures = (rows: ImportedRow[]) =>
  rows.some((row) => row.kind === "text" && row.role === "assistant" && hasReplyPicture(row.text))

/** Each row followed by the image rows its pictures became. */
const withImages = (rows: ImportedRow[], images: Map<string, ImportedRow[]>) =>
  images.size === 0 ? rows : rows.flatMap((row) => [row, ...(images.get(row.id) ?? [])])

export type HandoffOptions = {
  /** ~/.claude/sessions */
  registryDir: string
  /** ~/.claude/projects */
  projectsDir: string
  probe?: ProcessProbe
  /** Only ever called with a registry pid whose start time was just checked. */
  kill?: (pid: number, signal: NodeJS.Signals) => void
  pollMs?: number
  /** How long a SIGTERM'd terminal Claude gets to quit (§3.2: 5 s). */
  exitWaitMs?: number
  /** argv[0] for the commands `handoff.release` and `rudder attach` print and run. */
  claudeCommand?: string
  /** Most bytes one `follow` pass reads and commits at a time. */
  followChunkBytes?: number
  /** Largest Claude transcript `inspect` / `import` read; default `TRANSCRIPT_MAX_BYTES`. */
  maxTranscriptBytes?: number
  /** Timeout per non-Claude external session list RPC; defaults to `LIST_TIMEOUT_MS` (20 s). */
  listTimeoutMs?: number
  /** Reads a transcript file; tests count reads through it. */
  readText?: (path: string) => Promise<string>
}

type Cursor = { path?: string; offset?: number; earlier?: number; title?: string; skippingOversize?: boolean }
type ExternalList = NonNullable<AgentAdapter["listExternal"]>

/** What a `handoff.list` ref stands for. Claude refs carry the transcript path; the others what the agent listed. */
type RefTarget = { agent: string; nativeId: string; path?: string; cwd?: string; title?: string; updatedAt?: number; inUse?: boolean; hasHistory?: boolean; readSettings?: ExternalSession["readSettings"] }
type ExternalSnapshot = { rows: ImportedRow[]; settings?: ExternalSessionSettings }

const DAY_MS = 24 * 60 * 60 * 1000
/** One agent's listExternal may take this long before handoff.list answers without it (`unavailable`). */
const LIST_TIMEOUT_MS = 20_000
/** History read for the inspect → import pair, kept this long. */
const HISTORY_TTL_MS = 10 * 60_000
/** `closing`: attachDone is reading the terminal's last lines; the lease still holds the session until it finishes. */
type Lease = {
  id: string; sessionId: string; ready: boolean; pid: number; since: number; added: number
  closing?: Promise<unknown>
  rewind?: { nativeId: string; messageId: string; path: string; offset: number }
}

const REGISTRY_TTL_MS = 1000
// Imported rows start at this seq: 1 is the 「更早的」 marker, 2 the first divider.
const ROW_SEQ = 3
/** Parsed transcripts kept for the inspect → import pair; each can hold a long session's rows. */
const TRANSCRIPT_CACHE_FILES = 2
/** A Claude transcript above this is not imported; the read would hold it all in memory. */
export const TRANSCRIPT_MAX_BYTES = 256 * 1024 * 1024

/** 「更早的 N 条留在电脑上 · 点按取一页」 as a timeline row; count 0 once every page has come over (the phone hides it). */
// created_at 0: the phone draws no day chip above it (the chip belongs to the divider under it).
function earlierRow(sessionId: string, count: number) {
  return {
    id: `handoff:earlier:${sessionId}`,
    kind: "handoff",
    role: "assistant",
    text: `更早的 ${count} 条留在电脑上`,
    payload: JSON.stringify({ handoff: "earlier", count }),
    createdAt: 0,
  }
}
const FOLLOW_CHUNK_BYTES = 512 * 1024
const FOLLOW_LINE_MAX_BYTES = 8 * 1024 * 1024
const FOLLOW_PASS_BYTES = 16 * 1024 * 1024

const OBSERVE_CURSOR_PREFIX = "rudder-page:"
const observeRowKey = (id: string) => createHash("sha256").update(id).digest("base64url")

function makeObserveCursor(source: string | undefined, before: string): string {
  return OBSERVE_CURSOR_PREFIX + Buffer.from(JSON.stringify([source ?? null, before])).toString("base64url")
}

function readObserveCursor(value: unknown): { source?: string; before?: string } {
  if (value === undefined) return {}
  const invalid = () => new HandoffError("olderCursor must be a history cursor", "invalid")
  if (typeof value !== "string" || !value) throw invalid()
  if (!value.startsWith(OBSERVE_CURSOR_PREFIX)) {
    if (Buffer.byteLength(value) > 2048) throw invalid()
    return { source: value }
  }
  // A legacy source cursor can take six bytes per escaped character in its JSON representation.
  if (Buffer.byteLength(value) > 17 * 1024) throw invalid()
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(value.slice(OBSERVE_CURSOR_PREFIX.length), "base64url").toString())
  } catch {
    throw invalid()
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw invalid()
  const [source, before] = parsed
  if ((source !== null && (typeof source !== "string" || !source || Buffer.byteLength(source) > 2048))
    || typeof before !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(before)) throw invalid()
  return { source: source ?? undefined, before }
}

export class HandoffError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
  }
}

const parseCursor = (raw: string | null | undefined): Cursor => {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw) as Cursor
    return typeof value === "object" && value ? value : {}
  } catch {
    return {}
  }
}

async function readFollowChunk(path: string, offset: number, target: number, chunkBytes: number, skipping: boolean) {
  const handle = await open(path, "r")
  try {
    const read = async (at: number, max: number) => {
      const length = Math.max(0, Math.min(max, target - at))
      const buffer = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(buffer, 0, length, at)
      return buffer.subarray(0, bytesRead)
    }
    const first = await read(offset, chunkBytes)
    if (skipping) {
      const newline = first.indexOf(10)
      return { lines: [], consumed: newline < 0 ? first.length : newline + 1, skipping: newline < 0 }
    }
    const split = (data: Buffer, end: number) => ({
      lines: splitLines(data.subarray(0, end).toString("utf8")).lines, consumed: end, skipping: false,
    })
    const boundary = first.lastIndexOf(10)
    if (boundary >= 0) return split(first, boundary + 1)
    const parts = [first]
    let scanned = first.length
    while (scanned < FOLLOW_LINE_MAX_BYTES && offset + scanned < target) {
      const more = await read(offset + scanned, Math.min(chunkBytes, FOLLOW_LINE_MAX_BYTES - scanned))
      if (!more.length) break
      const newline = more.indexOf(10)
      if (newline >= 0) {
        parts.push(more.subarray(0, newline + 1))
        return split(Buffer.concat(parts), scanned + newline + 1)
      }
      parts.push(more)
      scanned += more.length
    }
    if (scanned >= FOLLOW_LINE_MAX_BYTES) return { lines: [], consumed: scanned, skipping: true }
    return { lines: [], consumed: 0, skipping: false }
  } finally {
    await handle.close()
  }
}

const isImported = (row: MessageRow | null) => {
  if (!row?.payload) return false
  if (row.kind === "handoff") return row.payload.includes('"terminal"')
  return row.payload.includes('"imported":true')
}

export const MAX_HANDOFF_REFS = 2_000
const MAX_EXTERNAL_CACHE = 64

const WATCH_QUIET_SAFETY_POLL_MS = 5 * 60_000
const IDLE_TERMINAL_POLL_MS = 20_000
const QUIET_POLL_MS = 15_000
const ACTIVE_POLL_MS = 2_000
const MISSING_DIR_POLL_MS = 60_000
const READS_TTL_MS = 3 * 60_000
const READS_WORKER_THRESHOLD_BYTES = 1024 * 1024
const WATCH_DEBOUNCE_MS = 180
const WORKSPACE_SCAN_CONCURRENCY = 4

export class Handoff {
  private readonly probe: ProcessProbe
  private readonly kill: (pid: number, signal: NodeJS.Signals) => void
  private readonly scanner: TranscriptScanner
  // Kept in the db so a ref survives a restart: the phone remembers dismissed tips by it.
  private readonly secret: string
  private readonly refs = new Map<string, RefTarget>()
  private readonly histories = new Map<string, { at: number; snapshot: ExternalSnapshot }>()
  private readonly externalLists = new Map<string, Promise<ExternalSession[]>>()
  private readonly externalCache = new Map<string, ExternalSession[]>()
  private readonly externalReads = new Map<string, { fresh: boolean; read: Promise<ExternalSnapshot> }>()
  private readonly leases = new Map<string, Lease>()
  private readonly pending = new Map<string, number>()
  private readonly failed = new Set<string>()
  private readonly running = new Set<string>()
  private readonly following = new Map<string, Promise<number>>()
  private readonly turnEndings = new Map<string, Promise<void>>()
  private readonly mappers = new Map<string, ClaudeMapper>()
  /** Background subagents of the terminal's Claude, counted from its transcript while it sits idle. */
  private readonly background = new Map<string, { pid: number; size: number; mtimeMs: number; tracker: BackgroundTracker; agents: BackgroundAgents }>()
  private readonly published = new Map<string, string>()
  private readonly reads = new Map<string, { at: number; size: number; mtime: number; read: TranscriptRead & { consumed: number } }>()
  private readonly readsInFlight = new Map<string, Promise<TranscriptRead & { consumed: number }>>()
  private readonly activeInspects = new Map<string, number>()
  private readonly pendingDeleteReads = new Set<string>()
  private readsSweepTimer: ReturnType<typeof setTimeout> | undefined
  private snapshot: { at: number; byNative: Map<string, RegistryEntry> } | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private timerMs: number | undefined
  private watcher: FSWatcher | undefined
  private parentWatcher: FSWatcher | undefined
  private watchDebounceTimer: ReturnType<typeof setTimeout> | undefined
  private watchRetryAt = 0
  private watchRetryBackoffMs = 15_000
  private registryDirMissing = false
  private stopped = false
  private ticking: Promise<void> | undefined
  private bgRefresh: Promise<Map<string, RegistryEntry>> | undefined
  private lastLiveSignature: string | null = null

  constructor(
    private readonly host: HandoffHost,
    private readonly options: HandoffOptions,
  ) {
    this.probe = options.probe ?? systemProbe()
    this.kill = options.kill ?? ((pid, signal) => process.kill(pid, signal))
    this.scanner = new TranscriptScanner(options.projectsDir)
    const stored = host.store.getMeta("handoff_ref_secret")
    this.secret = stored ?? randomBytes(16).toString("hex")
    if (!stored) host.store.setMeta("handoff_ref_secret", this.secret)
  }

  get claudeCommand(): string {
    return this.options.claudeCommand ?? process.env.RUDDER_CLAUDE_BIN ?? "claude"
  }

  private hasBoundTerminal(): boolean {
    if (!this.snapshot?.byNative.size) return false
    for (const nativeId of this.snapshot.byNative.keys()) {
      const row = this.host.store.findByNative("claude", nativeId)
      if (row && !row.archived) return true
    }
    return false
  }

  private hasActiveHandoffWork(): boolean {
    return (
      this.leases.size > 0 ||
      this.pending.size > 0 ||
      this.following.size > 0 ||
      this.hasBoundTerminal()
    )
  }

  private isQuiet(): boolean {
    return !this.hasActiveHandoffWork()
  }

  private hasBusyBoundTerminal(): boolean {
    if (!this.snapshot?.byNative.size) return false
    for (const [nativeId, entry] of this.snapshot.byNative) {
      const row = this.host.store.findByNative("claude", nativeId)
      if (!row || row.archived) continue
      if (entry.status !== "idle" || this.runningAgents(row.id, entry) > 0) return true
    }
    return false
  }

  private desiredPollMs(): number {
    if (this.options.pollMs !== undefined) return this.options.pollMs
    if (this.leases.size > 0 || this.pending.size > 0 || this.following.size > 0 || this.hasBusyBoundTerminal()) {
      return ACTIVE_POLL_MS
    }
    if (this.hasBoundTerminal()) return IDLE_TERMINAL_POLL_MS
    if (this.watcher) return WATCH_QUIET_SAFETY_POLL_MS
    return this.registryDirMissing ? MISSING_DIR_POLL_MS : QUIET_POLL_MS
  }

  private armPollTimer() {
    if (this.stopped) return
    const desiredMs = this.desiredPollMs()
    if (this.timer && this.timerMs === desiredMs) return
    if (this.timer) clearInterval(this.timer)
    this.timerMs = desiredMs
    this.timer = setInterval(() => void this.tick(), desiredMs)
    this.timer.unref?.()
  }

  private scheduleWatchTick() {
    if (this.stopped) return
    clearTimeout(this.watchDebounceTimer)
    this.watchDebounceTimer = setTimeout(() => {
      this.watchDebounceTimer = undefined
      if (!this.stopped) void this.tick()
    }, WATCH_DEBOUNCE_MS)
    this.watchDebounceTimer.unref?.()
  }

  private closeWatchers() {
    try {
      this.watcher?.close()
    } catch {}
    this.watcher = undefined
    try {
      this.parentWatcher?.close()
    } catch {}
    this.parentWatcher = undefined
  }

  private setupWatcher() {
    if (this.stopped) return
    this.closeWatchers()
    try {
      this.watcher = watch(this.options.registryDir, () => this.scheduleWatchTick())
      this.registryDirMissing = false
      this.watchRetryBackoffMs = 15_000
      this.watchRetryAt = 0
      this.watcher.on?.("error", () => {
        this.closeWatchers()
        this.watchRetryAt = Date.now() + this.watchRetryBackoffMs
        this.armPollTimer()
      })
      this.watcher.unref?.()
    } catch (error) {
      this.watcher = undefined
      const code = (error as NodeJS.ErrnoException | null)?.code
      this.registryDirMissing = code === "ENOENT" || code === "ENOTDIR"
      if (this.registryDirMissing) {
        const parentDir = dirname(this.options.registryDir)
        const targetName = basename(this.options.registryDir)
        try {
          this.parentWatcher = watch(parentDir, (_event, filename) => {
            if (this.stopped) return
            if (filename !== null && String(filename) !== targetName) return
            this.setupWatcher()
            this.armPollTimer()
            if (this.watcher) this.scheduleWatchTick()
          })
          this.parentWatcher.on?.("error", () => {
            try {
              this.parentWatcher?.close()
            } catch {}
            this.parentWatcher = undefined
          })
          this.parentWatcher.unref?.()
        } catch {
          this.parentWatcher = undefined
        }
      }
      this.watchRetryAt = Date.now() + this.watchRetryBackoffMs
      this.watchRetryBackoffMs = Math.min(300_000, this.watchRetryBackoffMs * 2)
    }
  }

  start() {
    if (this.timer) return
    this.stopped = false
    this.setupWatcher()
    this.armPollTimer()
    // A `ps` miss drops a live terminal from the registry; probe now, not one interval later, so the gate sees it.
    void this.tick()
  }

  /** Stops polling; resolves once the tick and the follows already running have finished. */
  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    this.timer = undefined
    this.timerMs = undefined
    clearTimeout(this.watchDebounceTimer)
    this.watchDebounceTimer = undefined
    clearTimeout(this.readsSweepTimer)
    this.readsSweepTimer = undefined
    this.reads.clear()
    this.closeWatchers()
    await Promise.allSettled([this.ticking, this.bgRefresh, ...this.following.values(), ...this.turnEndings.values()])
  }

  /** Drops per-session in-memory state when a session is permanently deleted. */
  forget(sessionId: string): void {
    this.leases.delete(sessionId)
    this.pending.delete(sessionId)
    this.failed.delete(sessionId)
    this.mappers.delete(sessionId)
    this.background.delete(sessionId)
    this.published.delete(sessionId)
  }

  // ---------- holder ----------

  /** Watcher-maintained terminal Claude snapshot; never performs synchronous filesystem reads. */
  private registry(refreshIfStale = false): Map<string, RegistryEntry> {
    if (refreshIfStale && !this.stopped && !this.bgRefresh && (!this.snapshot || Date.now() - this.snapshot.at >= REGISTRY_TTL_MS)) {
      const pending = this.refreshRegistry()
      this.bgRefresh = pending
      const clear = () => {
        if (this.bgRefresh === pending) this.bgRefresh = undefined
      }
      pending.then(clear, clear)
    }
    return this.snapshot?.byNative ?? new Map()
  }

  private terminalOf(row: SessionRow, refreshIfStale = false): RegistryEntry | undefined {
    return row.agent === "claude" && row.native_id ? this.registry(refreshIfStale).get(row.native_id) : undefined
  }

  holder(row: SessionRow, fresh = false): Holder {
    const lease = this.leases.get(row.id)
    const entry = this.terminalOf(row, fresh)
    const now = Date.now()
    if (this.host.isGenerating(row.id)) return { kind: "rudder", since: now, ...(entry || lease ? { conflict: true as const } : {}) }
    if (lease || entry) {
      return {
        kind: "terminal",
        status: entry?.status ?? "idle",
        since: entry?.since ?? lease?.since ?? now,
        ...(this.pending.has(row.id) ? { pendingTakeover: true as const } : {}),
        ...(this.failed.has(row.id) ? { takeoverFailed: true as const } : {}),
        ...(lease ? { via: "attach" as const } : {}),
        ...(entry?.status === "idle" && this.runningAgents(row.id, entry) > 0 ? { backgroundAgents: this.runningAgents(row.id, entry) } : {}),
      }
    }
    if (this.host.hasAgentProcess(row.id)) return { kind: "rudder", since: now }
    return { kind: "none", since: now }
  }

  private runningAgents(sessionId: string, entry: RegistryEntry): number {
    const counted = this.background.get(sessionId)
    return counted?.pid === entry.pid ? counted.agents.running : 0
  }

  /** Explicitly awaits a fresh async registry scan before a turn starts or recovery ownership is checked. */
  async refreshRegistryNow(): Promise<void> {
    if (this.stopped) return
    await this.refreshRegistry()
  }

  /** Single async registry refresh shared by ticks, handoff.list, inspect and attach. */
  private async refreshRegistry(): Promise<Map<string, RegistryEntry>> {
    const now = Date.now()
    const entries = terminalEntries(await readRegistryAsync(this.options.registryDir, this.probe, () => this.host.daemonPids()))
    if (entries.length === 0 || this.registryDirMissing) {
      let missingNow = false
      try {
        missingNow = !(await stat(this.options.registryDir)).isDirectory()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        missingNow = code === "ENOENT" || code === "ENOTDIR"
      }
      if (missingNow !== this.registryDirMissing) {
        this.registryDirMissing = missingNow
        if (missingNow || !this.watcher) this.setupWatcher()
        if (this.timer && !this.stopped) this.armPollTimer()
      }
    }
    const byNative = new Map(entries.map((entry) => [entry.sessionId, entry]))
    this.snapshot = { at: now, byNative }
    return byNative
  }

  /** Recounts when the transcript changed since the last count for this Claude process. */
  private async refreshBackground(row: SessionRow, entry: RegistryEntry) {
    const path = await this.transcriptPath(row, parseCursor(row.import_cursor))
    if (!path) return
    const { size, mtimeMs } = await stat(path)
    const counted = this.background.get(row.id)
    if (counted?.pid === entry.pid && counted.size === size && counted.mtimeMs === mtimeMs) return
    const prevTracker = counted?.pid === entry.pid ? counted.tracker : undefined
    const { agents, tracker } = await readBackgroundAgentsIncremental(path, entry.startedAt, prevTracker)
    this.background.set(row.id, { pid: entry.pid, size, mtimeMs, tracker, agents })
  }

  /** A takeover after the turn also waits for the subagents and for the turn that reads the last one's result. */
  private agentsSettled(sessionId: string, entry: RegistryEntry | undefined): boolean {
    const counted = this.background.get(sessionId)
    if (!entry || counted?.pid !== entry.pid) return true
    return counted.agents.running === 0 && counted.agents.lastNotifiedAt <= entry.since
  }

  /** Sessions with an active holder or recently announced holder state, for volatile directory delta capture. */
  trackedSessionIds(): Set<string> {
    const active = new Set<string>([
      ...this.host.activeSessions(),
      ...this.leases.keys(),
      ...this.pending.keys(),
      ...this.failed.keys(),
      ...this.published.keys(),
    ])
    for (const native of this.registry().keys()) {
      const row = this.host.store.findByNative("claude", native)
      if (row) active.add(row.id)
    }
    return active
  }

  /** Only live holders need entries; idle directory rows share the capture timestamp. */
  frozenPublicFields(writable: (cwd: string) => boolean) {
    const since = Date.now()
    const holders = new Map<string, Holder>()
    const active = new Set([...this.host.activeSessions(), ...this.leases.keys()])
    for (const native of this.registry().keys()) {
      const row = this.host.store.findByNative("claude", native)
      if (row) active.add(row.id)
    }
    for (const id of active) {
      const row = this.host.store.getSession(id)
      if (row) holders.set(id, this.holder(row))
    }
    return (row: SessionRow) => this.publicFields(row, holders.get(row.id) ?? { kind: "none", since }, writable)
  }

  publicFields(row: SessionRow, holder = this.holder(row), writable = this.host.writableNow): Record<string, unknown> {
    const cursor = parseCursor(row.import_cursor)
    return {
      holder,
      ...(cursor.earlier ? { importedEarlier: cursor.earlier } : {}),
      // a session brought over from a folder Rudder cannot write to is view-only on the phone.
      ...(row.origin === "terminal" ? { writable: writable(row.cwd) } : {}),
    }
  }

  /** Reads the registry afresh: a write must not slip through a cached "nobody". */
  heldElsewhere(sessionId: string): boolean {
    const row = this.host.store.getSession(sessionId)
    return row ? this.holder(row, true).kind === "terminal" : false
  }

  /** Throws `held_elsewhere` while a terminal holds the session (§2 rule 2). */
  gate(sessionId: string) {
    if (this.heldElsewhere(sessionId)) {
      throw Object.assign(new Error("this session is in use in a terminal on this computer"), { code: "held_elsewhere" })
    }
  }

  // ---------- list / inspect / import ----------

  private refKey(agent: string, nativeId: string): string {
    return createHash("sha256").update(`${this.secret}:${agent}:${nativeId}`).digest("hex").slice(0, 32)
  }

  private setRef(ref: string, target: RefTarget) {
    if (this.refs.has(ref)) this.refs.delete(ref)
    this.refs.set(ref, target)
    while (this.refs.size > MAX_HANDOFF_REFS) {
      const oldest = this.refs.keys().next().value
      if (oldest === undefined) break
      this.refs.delete(oldest)
    }
  }

  private setExternalCache(key: string, sessions: ExternalSession[]) {
    if (this.externalCache.has(key)) this.externalCache.delete(key)
    this.externalCache.set(key, sessions)
    while (this.externalCache.size > MAX_EXTERNAL_CACHE) {
      const oldest = this.externalCache.keys().next().value
      if (oldest === undefined) break
      this.externalCache.delete(oldest)
    }
  }

  private refFor(nativeId: string, path: string): string {
    const ref = this.refKey("claude", nativeId)
    this.setRef(ref, { agent: "claude", nativeId, path })
    return ref
  }

  /**
   * Old phones send nothing and get exactly the 1.0 Claude list (their screens say Claude everywhere). New phones send
   * `agents: "all"`, or name one agent in `agent`, and get every agent's sessions (P2a / P3).
   */
  async list(params: Record<string, unknown>) {
    const named = typeof params.agent === "string" ? params.agent : undefined
    if (params.agents === "all" || (named !== undefined && named !== "claude")) return this.listAll(params, named)
    return this.listClaude(params)
  }

  private async listClaude(params: Record<string, unknown>) {
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(50, Math.floor(params.limit)) : undefined
    if (params.agent !== undefined && params.agent !== "claude") return { entries: [], unsupported: [{ agent: String(params.agent), reason: "later" }] }
    if (!(await this.scanner.available())) return { entries: [], unsupported: [{ agent: "claude", reason: "not_installed" }] }
    const live = await this.refreshRegistry()
    const scanned = await this.scanner.scan({ limit, include: new Set(live.keys()) })
    const seen = new Set(scanned.map((entry) => entry.nativeId))
    // A running terminal session whose file is older than the window (or past the limit) still belongs on top.
    for (const nativeId of live.keys()) {
      if (seen.has(nativeId)) continue
      const path = await findTranscriptAsync(this.options.projectsDir, nativeId)
      if (!path) continue
      try {
        scanned.unshift(await this.scanner.inspect(path))
      } catch {
        // Removed meanwhile.
      }
    }
    const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : undefined
    const newestById = new Map<string, ScannedTranscript>()
    for (const item of scanned) {
      if (cwd && item.cwd !== cwd) continue
      const prev = newestById.get(item.nativeId)
      if (!prev || item.mtime > prev.mtime) newestById.set(item.nativeId, item)
    }
    const entries = await Promise.all([...newestById.values()].map((entry) => this.entry(entry, live.get(entry.nativeId))))
    return { entries, unsupported: [] }
  }

  private async entry(scanned: ScannedTranscript, live: RegistryEntry | undefined) {
    const existing = this.host.store.findByNative("claude", scanned.nativeId)
    return {
      ref: this.refFor(scanned.nativeId, scanned.path),
      agent: "claude",
      title: scanned.title,
      cwd: scanned.cwd,
      updatedAt: Math.round(scanned.mtime),
      ...(scanned.preview ? { preview: scanned.preview } : {}),
      live: live ? { status: live.status, since: live.since } : null,
      ...(existing ? { sessionId: existing.id } : {}),
      importable: scanned.importable,
      writable: await this.host.writable(scanned.cwd),
      ...(scanned.reason ? { reason: scanned.reason } : {}),
      ...(scanned.version ? { version: scanned.version } : {}),
    }
  }

  private async listAll(params: Record<string, unknown>, only: string | undefined) {
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(SCAN_LIMIT, Math.floor(params.limit)) : SCAN_LIMIT
    const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : undefined
    const background = params.background === true
    const known = this.host.agents()
    const agents = only ? [only] : known
    const found = await Promise.all(
      agents.map(async (agent): Promise<{ entries: Array<Record<string, unknown>>; unsupported: Array<{ agent: string; reason: string }> }> => {
        if (agent === "claude") {
          const result = await this.listClaude({ ...params, agent: undefined })
          return result.entries.length === 0 && params.explainMissing === true
            ? { ...result, unsupported: [{ agent, reason: "no_recent_history" }] }
            : result
        }
        const adapter = known.includes(agent) ? this.host.adapter(agent) : undefined
        if (!adapter) return { entries: [], unsupported: [{ agent, reason: "not_installed" }] }
        if (!adapter.listExternal) return { entries: [], unsupported: [{ agent, reason: "no_session_list" }] }
        try {
          const cacheKey = JSON.stringify([agent, cwd, limit])
          const canPollInBackground =
            adapter.listExternalIsFileBacked === true ||
            adapter.canListExternalWithoutProcess?.() === true ||
            adapter.hasLiveProcess?.() === true
          let sessions: ExternalSession[]
          if (background && !canPollInBackground) {
            const cached = this.externalCache.get(cacheKey)
            if (!cached) return { entries: [], unsupported: [] }
            sessions = cached
          } else {
            try {
              sessions = await this.sharedExternalList(agent, adapter, adapter.listExternal.bind(adapter), cwd, limit, background)
            } catch (error) {
              if (!(error instanceof BackgroundListSkipped)) throw error
              const cached = this.externalCache.get(cacheKey)
              if (!cached) return { entries: [], unsupported: [] }
              sessions = cached
            }
          }
          const listed = (await Promise.all(sessions.map((session) => this.externalEntry(agent, adapter, session)))).flat()
          const entries = cwd ? listed.filter((entry) => entry.cwd === cwd) : listed
          return {
            entries,
            unsupported: entries.length === 0 && params.explainMissing === true ? [{ agent, reason: "no_recent_history" }] : [],
          }
        } catch (error) {
          if (error instanceof HandoffUnsupported) return { entries: [], unsupported: [{ agent, reason: error.reason }] }
          console.warn(`rudderd: handoff.list for ${agent} failed:`, error instanceof Error ? error.message : error)
          return { entries: [], unsupported: [{ agent, reason: "unavailable" }] }
        }
      }),
    )
    const entries = found.flatMap((part) => part.entries)
    // A running terminal Claude first (as in the Claude list), then newest first across agents.
    const order = (entry: Record<string, unknown>) => (entry.live ? 1 : 0)
    entries.sort((a, b) => order(b) - order(a) || Number(b.updatedAt) - Number(a.updatedAt))
    return { entries, unsupported: found.flatMap((part) => part.unsupported) }
  }

  private sharedExternalList(
    agent: string,
    adapter: AgentAdapter,
    list: ExternalList,
    cwd: string | undefined,
    limit: number,
    background = false,
  ) {
    const cacheKey = JSON.stringify([agent, cwd, limit])
    const key = JSON.stringify([agent, cwd, limit, background])
    const pending = this.externalLists.get(key)
    if (pending) return pending
    const controller = new AbortController()
    const timeoutMs = this.options.listTimeoutMs ?? LIST_TIMEOUT_MS
    const query = { since: Date.now() - SCAN_DAYS * DAY_MS, limit, cwd, signal: controller.signal, ...(background ? { background: true } : {}) }
    const result = withTimeout(
      this.listExternal(list, adapter, query),
      timeoutMs,
      () => controller.abort(new Error(`no answer within ${timeoutMs} ms`)),
    )
      .then((sessions) => {
        this.setExternalCache(cacheKey, sessions)
        return sessions
      })
      .finally(() => this.externalLists.delete(key))
    this.externalLists.set(key, result)
    return result
  }

  private async listExternal(list: ExternalList, adapter: AgentAdapter, query: Parameters<ExternalList>[0]): Promise<ExternalSession[]> {
    const needsWorkspaceScan =
      adapter.manifest?.externalListNeedsWorkspaceScan ?? BUILTIN_AGENT_META[adapter.spec.id]?.externalListNeedsWorkspaceScan === true
    if (query.cwd || !needsWorkspaceScan) return list(query)

    const root = this.host.workspaceRoot
    const workspace = await listDir(".", root)
    const recentSessionCwds = [...this.host.store.listSessions()]
      .sort((a, b) => b.updated_at - a.updated_at)
      .map((session) => session.cwd)
    const rawDirs = [
      ...recentSessionCwds,
      ...workspace.entries.filter((entry) => entry.directory).map((entry) => entry.path),
      root,
    ].filter(Boolean)
    // Deduplicate raw paths first, then stop resolving once SCAN_LIMIT unique writable directories are collected.
    const seenRaw = new Set<string>()
    const candidates: string[] = []
    for (const dir of rawDirs) {
      if (seenRaw.has(dir)) continue
      seenRaw.add(dir)
      candidates.push(dir)
    }
    const seenReal = new Set<string>()
    const directories: string[] = []
    for (const dir of candidates) {
      if (directories.length >= SCAN_LIMIT) break
      let canonical = dir
      try {
        canonical = await realpath(dir)
      } catch {
        continue
      }
      if (seenReal.has(canonical)) continue
      seenReal.add(canonical)
      if (await this.host.writable(dir)) directories.push(dir)
    }

    const results: PromiseSettledResult<ExternalSession[]>[] = []
    const newest = new Map<string, ExternalSession>()
    const recordSessions = (items: ExternalSession[]) => {
      for (const session of items) {
        const prev = newest.get(session.nativeId)
        if (!prev || session.updatedAt > prev.updatedAt) newest.set(session.nativeId, session)
      }
    }

    const unscoped = await Promise.allSettled([list(query)])
    results.push(unscoped[0]!)
    if (unscoped[0]!.status === "fulfilled") recordSessions(unscoped[0]!.value)

    let nextIndex = 0
    const recentEnoughCount = () => {
      let count = 0
      for (const session of newest.values()) if (session.updatedAt >= query.since) count += 1
      return count
    }
    const workerCount = Math.min(WORKSPACE_SCAN_CONCURRENCY, directories.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < directories.length) {
          if (recentEnoughCount() >= query.limit) break
          const idx = nextIndex++
          const cwd = directories[idx]!
          const settled = await Promise.allSettled([list({ ...query, cwd })])
          const res = settled[0]!
          results.push(res)
          if (res.status === "fulfilled") recordSessions(res.value)
        }
      }),
    )

    if (results.every((result) => result.status === "rejected")) throw unscoped[0]!.status === "rejected" ? unscoped[0]!.reason : results[0]!.reason
    // A partial background answer would replace the cached list with fewer sessions than the folders really have.
    if (query.background && results.some((result) => result.status === "rejected" && result.reason instanceof BackgroundListSkipped)) {
      throw new BackgroundListSkipped(`${adapter.spec.id} has folders no warm process can list`)
    }
    return [...newest.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, query.limit)
  }

  /** A Codex thread or ACP session as a list entry; none for one that started in Rudder (it is a Rudder session). */
  private async externalEntry(agent: string, adapter: AgentAdapter, session: ExternalSession): Promise<Array<Record<string, unknown>>> {
    const existing = this.host.store.findByNative(agent, session.nativeId)
    if (existing && existing.origin !== "terminal") return []
    const ref = this.refKey(agent, session.nativeId)
    const title = sanitizeHandoffTitle(session.title ?? "") || sanitizeHandoffTitle(session.preview ?? "") || basename(session.cwd) || session.nativeId
    this.setRef(ref, { agent, nativeId: session.nativeId, cwd: session.cwd, title, updatedAt: session.updatedAt, ...(session.inUse ? { inUse: true } : {}), ...(session.hasHistory ? { hasHistory: true } : {}), readSettings: session.readSettings })
    return [
      {
        ref,
        agent,
        title,
        cwd: session.cwd,
        updatedAt: Math.round(session.updatedAt),
        ...(session.preview ? { preview: session.preview } : {}),
        live: null,
        ...(existing ? { sessionId: existing.id } : {}),
        importable: !session.inUse,
        writable: await this.host.writable(session.cwd),
        ...(session.inUse ? { reason: "in_use", ...(adapter.observeExternal ? { observable: true } : {}) } : {}),
        // ACP says nothing about who has a session open: the phone asks to close it on the computer first.
        ...(this.wholeHistory(agent) ? { closeFirst: true } : {}),
      },
    ]
  }

  private target(ref: unknown): RefTarget & { ref: string } {
    const found = typeof ref === "string" ? this.refs.get(ref) : undefined
    if (!found) throw new HandoffError("unknown or expired ref; list again", "not_found")
    return { ...found, ref: ref as string }
  }

  private async resolveRef(ref: unknown): Promise<{ nativeId: string; path: string }> {
    const found = typeof ref === "string" ? this.refs.get(ref) : undefined
    if (!found?.path || !(await existsWithin(found.path))) throw new HandoffError("unknown or expired ref; list again", "not_found")
    return { nativeId: found.nativeId, path: found.path }
  }

  /** A non-Claude session's history as rows, read through its adapter; kept briefly for the inspect → import pair. */
  private async externalSnapshot(target: RefTarget & { ref: string }, fresh = false): Promise<ExternalSnapshot> {
    const now = Date.now()
    for (const [key, cached] of this.histories) if (now - cached.at > HISTORY_TTL_MS) this.histories.delete(key)
    const cached = fresh ? undefined : this.histories.get(target.ref)
    const snapshot = cached?.snapshot ?? await this.pendingExternalRead(target, now, fresh)
    if (target.hasHistory && !snapshot.rows.some((row) => row.kind === "text")) {
      this.histories.delete(target.ref)
      throw new HandoffError("The agent listed history but did not return any conversation messages", "unavailable")
    }
    return snapshot
  }

  private async pendingExternalRead(target: RefTarget & { ref: string }, now: number, fresh: boolean): Promise<ExternalSnapshot> {
    const pending = this.externalReads.get(target.ref)
    if (pending) {
      if (!fresh || pending.fresh) return pending.read
      // Wait for a preview process to close before opening the post-confirmation history.
      await Promise.allSettled([pending.read])
      return this.pendingExternalRead(target, now, fresh)
    }
    const read = this.readExternalSnapshot(target, now).finally(() => this.externalReads.delete(target.ref))
    this.externalReads.set(target.ref, { fresh, read })
    return read
  }

  private async readExternalSnapshot(target: RefTarget & { ref: string }, now: number): Promise<ExternalSnapshot> {
    const adapter = this.host.adapter(target.agent)
    if (!adapter?.readExternal) throw new HandoffError(`${target.agent} sessions cannot be brought over`, "unsupported")
    const cwd = target.cwd ?? ""
    if (adapter.externalReadInWorkspace && !await this.host.writable(cwd)) {
      throw new HandoffError("the session's folder is outside what Rudder can access", "read_only")
    }
    let snapshot: ExternalSnapshot
    try {
      const history = await adapter.readExternal(target.nativeId, cwd)
      snapshot = { rows: historyRows(history.entries), settings: history.settings }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if ((error as { code?: unknown }).code === "in_use") throw new HandoffError(message, "in_use")
      throw new HandoffError(`${adapter.spec.label} could not read the session: ${message}`, "unavailable")
    }
    this.histories.delete(target.ref)
    this.histories.set(target.ref, { at: now, snapshot })
    for (const key of this.histories.keys()) {
      if (this.histories.size <= TRANSCRIPT_CACHE_FILES) break
      this.histories.delete(key)
    }
    return snapshot
  }

  /**
   * ACP imports the whole replay at once: reading an earlier page again would mean a second session/load of a session
   * Rudder now runs. Codex reads its thread again for each earlier page, like a Claude transcript; so do the native
   * opencode (GET /session/{id}/message) and pi (the session file), whose reads touch nothing.
   */
  private wholeHistory(agent: string): boolean {
    const spec = this.host.adapter(agent)?.spec
    if (spec?.capabilities.historyPaging) return spec.capabilities.historyPaging === "whole"
    return spec?.transport === "acp" || spec?.transport === "zcode"
  }

  private async inspectExternal(target: RefTarget & { ref: string }) {
    const existing = this.host.store.findByNative(target.agent, target.nativeId)
    const closeFirst = this.wholeHistory(target.agent) ? { closeFirst: true as const } : {}
    const base = {
      title: target.title ?? "",
      cwd: target.cwd ?? "",
      updatedAt: Math.round(target.updatedAt ?? 0),
      writable: await this.host.writable(target.cwd ?? ""),
      live: null,
      ...closeFirst,
    }
    if (existing) return { ...base, messages: 0, earlier: 0, sessionId: existing.id }
    if (target.inUse) throw new HandoffError("the session is open in another program on this computer", "in_use")
    const { rows } = await this.externalSnapshot(target)
    const start = this.wholeHistory(target.agent) ? 0 : recentStart(rows)
    const messages = (list: ImportedRow[]) => list.filter((row) => row.kind === "text").length
    return { ...base, messages: messages(rows), earlier: messages(rows.slice(0, start)) }
  }

  /** P2a / P3: a Rudder session bound to the agent's own session, its history as read-only rows. */
  private async importExternal(target: RefTarget & { ref: string }, observed: boolean, inheritSettings: boolean) {
    const store = this.host.store
    const imported = () => store.findByNative(target.agent, target.nativeId)
    const adapter = this.host.adapter(target.agent)
    const verifyReleased = async () => {
      let inUse = target.inUse
      try {
        if (adapter?.externalInUse) inUse = await adapter.externalInUse(target.nativeId)
      } catch (error) {
        throw new HandoffError(`Could not confirm the original thread is available: ${error instanceof Error ? error.message : String(error)}`, "unavailable")
      }
      if (inUse) throw new HandoffError("the session is open in another program on this computer", "in_use")
    }
    await verifyReleased()
    const existing = imported()
    const readsSavedOutput = adapter?.observeExternal !== undefined
    const refresh = readsSavedOutput && (observed || !!existing)
    if (existing && !refresh) return { session: this.host.publicSession(existing.id) }
    const { rows, settings: historySettings } = await this.externalSnapshot(target, readsSavedOutput || this.wholeHistory(target.agent))
    const settings = inheritSettings && !existing ? historySettings ?? await target.readSettings?.() : undefined
    const start = this.wholeHistory(target.agent) ? 0 : recentStart(rows)
    const id = crypto.randomUUID()
    const images = existing ? NO_REPLY_IMAGES : await this.importImages(id, target.cwd ?? "", rows, start)
    if (adapter?.externalInUse) await verifyReleased().catch(async (error) => {
      await images.discard()
      throw error
    })
    const raced = imported()
    if (raced) {
      await images.discard()
      if (refresh) await this.appendSavedExternalTail(raced, rows, verifyReleased)
      return { session: this.host.publicSession(raced.id) }
    }
    const title = target.title ?? ""
    const session = await this.storeImport(id, images, () => {
      const session = store.createSession({
        id,
        title,
        agent: target.agent,
        cwd: target.cwd ?? "",
        ...settings,
        permissionMode: this.host.permissionMode(target.agent, settings?.permissionMode),
        origin: "terminal",
        nativeId: target.nativeId,
      })
      this.insertImported(session.id, withImages(rows, images.rows), start)
      store.setImportCursor(session.id, JSON.stringify({ earlier: start, title } satisfies Cursor))
      store.markRead(session.id)
      return session
    })
    this.histories.delete(target.ref)
    console.log(`rudderd: imported ${target.agent} session into ${session.id} (${rows.length - start} rows, ${start} left on the computer)`)
    this.host.broadcast(eventFrame("session.upsert", this.host.publicSession(session.id)))
    this.host.broadcast(eventFrame("message.invalidate", { sessionId: session.id }))
    return { session: this.host.publicSession(session.id) }
  }

  /** An observed thread can already have a Rudder binding from an earlier handoff. */
  private async appendSavedExternalTail(session: SessionRow, rows: ImportedRow[], verifyReleased: () => Promise<void>) {
    const store = this.host.store
    if (session.status === "running" || session.status === "waiting") {
      throw new HandoffError("the Rudder session is running; wait for it to finish before handing it over", "in_use")
    }
    const shared = rows.findLastIndex((row) => store.getMessage(row.id)?.session_id === session.id)
    const last = store.lastMessage(session.id)
    const tail = rows.slice(shared + 1).filter((row) => !store.getMessage(row.id))
    const anchor = rows[shared]
    if (last && last.id !== anchor?.id && (shared < 0 || tail.length > 0)) {
      const after = anchor ? store.getMessage(anchor.id)?.seq ?? 0 : 0
      const localTail = store.listMessages(session.id).filter((row) => {
        if (row.seq <= after || row.kind === "handoff") return false
        // The native transcript has no row for a picture Rudder copied from the shared reply.
        return !(anchor && row.kind === "image" && isImported(row) && row.id.startsWith(`${anchor.id}-img-`))
      })
      if (!this.onlyRefusedNativeTurns(localTail)) {
        const reason = anchor ? "the last Rudder message could not be matched to the original transcript" : "the original transcript no longer overlaps the imported history"
        throw new HandoffError(reason, "unavailable")
      }
    }
    if (tail.length === 0) return
    const images = await this.importImages(session.id, session.cwd, tail, 0)
    try {
      if (images !== NO_REPLY_IMAGES) await verifyReleased()
      const current = store.getSession(session.id)
      if (!current || current.generation !== session.generation || current.native_id !== session.native_id || current.cwd !== session.cwd
        || current.status === "running" || current.status === "waiting") {
        throw new HandoffError("the session changed during import; retry when it is idle", "busy")
      }
      if (store.lastMessage(session.id)?.id !== last?.id) {
        if (tail.every(row => store.getMessage(row.id)?.session_id === session.id)) {
          await images.discard()
          return
        }
        throw new HandoffError("the session advanced during import; refresh and retry", "busy")
      }
      store.transaction(() => {
        if (last?.kind !== "handoff") this.divider(session.id, "terminal", [])
        for (const row of withImages(tail, images.rows)) {
          store.insertMessage({ id: row.id, session_id: session.id, kind: row.kind, role: row.role,
            text: row.text, payload: row.payload, created_at: row.createdAt })
        }
        images.settle()
      })
    } catch (error) {
      await images.discard()
      throw error
    }
    this.host.broadcast(eventFrame("message.invalidate", { sessionId: session.id }))
  }

  /**
   * seq 1: 「更早的 N 条留在电脑上」 when rows stay behind; seq 2: the divider; row i keeps seq i + ROW_SEQ whether or not
   * it comes over now, so older pages slot in under the divider later.
   */
  /** A writer refusal never reached Codex. Its local prompt/error pair cannot duplicate saved native history. */
  private onlyRefusedNativeTurns(rows: MessageRow[]): boolean {
    if (rows.length % 2 !== 0) return false
    return rows.every((row, index) => {
      if (index % 2 === 0) return row.role === "user" && row.kind === "text"
      if (row.kind !== "error" || !row.payload) return false
      try {
        const payload: { copy?: { code?: string } } | null = JSON.parse(row.payload)
        return payload?.copy?.code === "native_writer_busy"
      } catch {
        return false
      }
    })
  }

  /** The pictures the imported replies name (rows from `start`), copied under the session about to be created as `id`. */
  private importImages(id: string, cwd: string, rows: ImportedRow[], start: number): Promise<ReplyImages> {
    const recent = rows.slice(start)
    return namesPictures(recent) ? this.host.replyImages(id, cwd, recent) : Promise.resolve(NO_REPLY_IMAGES)
  }

  /** Runs an import's transaction; its picture copies are kept when it commits and stay staged for recovery if not. */
  private async storeImport(id: string, images: ReplyImages, body: () => SessionRow): Promise<SessionRow> {
    try {
      const session = this.host.store.transaction(() => {
        const session = body()
        if (session.id === id) images.settle()
        return session
      })
      if (session.id !== id) await images.discard()
      return session
    } catch (error) {
      await images.discard()
      throw error
    }
  }

  private insertImported(sessionId: string, rows: ImportedRow[], start: number) {
    const store = this.host.store
    const first = rows[start]?.createdAt ?? Date.now()
    if (start > 0) {
      const marker = earlierRow(sessionId, start)
      store.insertMessage({ ...marker, session_id: sessionId, seq: 1, created_at: marker.createdAt })
    }
    const divider = dividerRow(crypto.randomUUID(), "terminal", rows[0]?.createdAt ?? first)
    store.insertMessage({ id: divider.id, session_id: sessionId, seq: 2, kind: divider.kind, role: divider.role, text: divider.text, payload: divider.payload, created_at: divider.createdAt })
    rows.forEach((row, index) => {
      if (index < start) return
      store.insertMessage({ id: row.id, session_id: sessionId, seq: index + ROW_SEQ, kind: row.kind, role: row.role, text: row.text, payload: row.payload, created_at: row.createdAt })
    })
  }

  /**
   * The whole transcript, mapped; cached by size and mtime (the import sheet and the import read it back to back). Read
   * off the event loop; only the last few files stay cached. The stat comes first, so a write during the read only
   * makes the next call read again.
   */
  private armReadsSweepTimer() {
    if (this.stopped || this.reads.size === 0 || this.readsSweepTimer) return
    this.readsSweepTimer = setTimeout(() => {
      this.readsSweepTimer = undefined
      const cutoff = Date.now() - READS_TTL_MS
      for (const [path, entry] of this.reads) {
        if (entry.at <= cutoff) this.reads.delete(path)
      }
      if (this.reads.size > 0) this.armReadsSweepTimer()
    }, READS_TTL_MS)
    this.readsSweepTimer.unref?.()
  }

  private deleteRead(path: string) {
    if ((this.activeInspects.get(path) ?? 0) > 0) {
      this.pendingDeleteReads.add(path)
      return
    }
    this.pendingDeleteReads.delete(path)
    this.reads.delete(path)
    if (this.reads.size === 0 && this.readsSweepTimer) {
      clearTimeout(this.readsSweepTimer)
      this.readsSweepTimer = undefined
    }
  }

  private async transcript(path: string): Promise<TranscriptRead & { consumed: number }> {
    const info = await stat(path)
    if (info.size > (this.options.maxTranscriptBytes ?? TRANSCRIPT_MAX_BYTES)) {
      throw new HandoffError("this Claude transcript is larger than 256 MB; Rudder does not import it", "too_large")
    }
    const cached = this.reads.get(path)
    if (cached && cached.size === info.size && cached.mtime === info.mtimeMs) {
      cached.at = Date.now()
      return cached.read
    }
    const key = `${path}\0${info.size}\0${info.mtimeMs}`
    const shared = this.readsInFlight.get(key)
    if (shared) return shared
    const pending = (async () => {
      const text = await (this.options.readText ?? ((file: string) => readFile(file, "utf8")))(path)
      const end = text.lastIndexOf("\n")
      const complete = end < 0 ? "" : text.slice(0, end + 1)
      const consumed = Buffer.byteLength(complete)
      const parsed = info.size > READS_WORKER_THRESHOLD_BYTES && isWorkerPoolEnabled()
        ? await sharedCpuPool().parseClaudeTranscript(complete)
        : await readTranscriptAsync(complete)
      const read = { ...parsed, consumed }
      this.reads.delete(path)
      this.reads.set(path, { at: Date.now(), size: info.size, mtime: info.mtimeMs, read })
      for (const name of this.reads.keys()) {
        if (this.reads.size <= TRANSCRIPT_CACHE_FILES) break
        this.reads.delete(name)
      }
      this.armReadsSweepTimer()
      return read
    })().finally(() => this.readsInFlight.delete(key))
    this.readsInFlight.set(key, pending)
    return pending
  }

  /** For the import sheet: how much comes over and how much stays. */
  async inspect(params: Record<string, unknown>) {
    const target = this.target(params.ref)
    if (target.agent !== "claude") return this.inspectExternal(target)
    const { nativeId, path } = await this.resolveRef(params.ref)
    this.activeInspects.set(path, (this.activeInspects.get(path) ?? 0) + 1)
    let read: TranscriptRead & { consumed: number }
    let liveRegistry: Map<string, RegistryEntry>
    try {
      liveRegistry = await this.refreshRegistry()
      read = await this.transcript(path)
    } finally {
      const next = (this.activeInspects.get(path) ?? 1) - 1
      if (next <= 0) {
        this.activeInspects.delete(path)
        if (this.pendingDeleteReads.has(path)) this.deleteRead(path)
      } else {
        this.activeInspects.set(path, next)
      }
    }
    if (!read.recognized) throw new HandoffError(`unrecognized Claude transcript format (Claude ${read.version ?? "?"})`, "unsupported_format")
    const start = recentStart(read.rows)
    const live = liveRegistry.get(nativeId)
    const messages = (rows: ImportedRow[]) => rows.filter((row) => row.kind === "text").length
    return {
      title: read.title ?? (await this.scanner.inspect(path)).title,
      cwd: read.cwd ?? "",
      updatedAt: Math.round((await stat(path)).mtimeMs),
      messages: messages(read.rows),
      earlier: messages(read.rows.slice(0, start)),
      writable: await this.host.writable(read.cwd ?? ""),
      live: live ? { status: live.status, since: live.since } : null,
      ...(this.host.store.findByNative("claude", nativeId) ? { sessionId: this.host.store.findByNative("claude", nativeId)!.id } : {}),
    }
  }

  /** §3.2: a Rudder session bound to the terminal one, its last 200 turns as read-only history. */
  async observe(params: Record<string, unknown>, budget: ResultBudget = { id: "observe", bytes: MAX_FRAME_BYTES }) {
    const target = this.target(params.ref)
    const adapter = this.host.adapter(target.agent)
    if (!adapter?.observeExternal) throw new HandoffError("this agent does not expose saved history for observation", "unsupported")
    const cursor = readObserveCursor(params.olderCursor)
    try {
      const page = await withTimeout(adapter.observeExternal(target.nativeId, cursor.source), LIST_TIMEOUT_MS)
      let rows = historyRows(page.entries, target.updatedAt ?? 0).map((row, index) => messagePublic({
        id: row.id,
        session_id: target.ref,
        seq: index + 1,
        kind: row.kind,
        role: row.role,
        text: truncateUtf8(row.text, 128 * 1024),
        payload: row.payload,
        created_at: row.createdAt,
      }))
      if (cursor.before) {
        const boundary = rows.findIndex((row) => observeRowKey(row.id) === cursor.before)
        if (boundary < 0) throw new HandoffError("The imported thread changed. Reopen it to read the earlier messages.", "unavailable")
        rows = rows.slice(0, boundary)
      }
      const current = this.refs.get(target.ref)
      if (params.olderCursor === undefined && current?.nativeId === target.nativeId && current.agent === target.agent) {
        this.setRef(target.ref, { ...current, inUse: page.inUse })
      }
      const meta = { inUse: page.inUse, writable: await this.host.writable(target.cwd ?? "") }
      const reserved = makeObserveCursor(cursor.source, "a".repeat(43))
      const adapterCursor = page.olderCursor
      const reservedCursor = wireBytes(adapterCursor ?? "") > wireBytes(reserved) ? adapterCursor : reserved
      // Reserve the full reply's fixed-length digest and flags before trimming any rows.
      const result = takeResultRows(budget, { ...meta, rows: [], olderCursor: reservedCursor, revision: "a".repeat(43), unchanged: false }, rows, true)
      const olderCursor = result.omitted ? makeObserveCursor(cursor.source, observeRowKey(result.rows[0]!.id)) : adapterCursor
      const revision = createHash("sha256").update(JSON.stringify({ rows: result.rows, olderCursor })).digest("base64url")
      if (params.olderCursor === undefined && params.ifRevision === revision) {
        return { ...meta, olderCursor, revision, unchanged: true }
      }
      return { ...meta, rows: result.rows, olderCursor, revision, unchanged: false }
    } catch (error) {
      if (error instanceof HandoffError || (error as { code?: string })?.code === "response_too_large") throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new HandoffError(`${adapter.spec.label} could not read the original thread: ${message}`, "unavailable")
    }
  }

  async import(params: Record<string, unknown>) {
    const target = this.target(params.ref)
    const inheritSettings = params.inheritSettings === true
    if (target.agent !== "claude") return this.importExternal(target, params.observed === true, inheritSettings)
    const { nativeId, path } = await this.resolveRef(params.ref)
    const store = this.host.store
    const imported = () => store.findByNative("claude", nativeId)
    const existing = imported()
    if (existing) return { session: this.host.publicSession(existing.id) }
    const read = await this.transcript(path)
    if (!read.recognized) throw new HandoffError(`unrecognized Claude transcript format (Claude ${read.version ?? "?"})`, "unsupported_format")
    const title = read.title || (await this.scanner.inspect(path)).title
    // A second import of the same session may have finished during the read or the title scan.
    const raced = imported()
    if (raced) return { session: this.host.publicSession(raced.id) }
    const start = recentStart(read.rows)
    const settings = inheritSettings ? read.settings : undefined
    const id = crypto.randomUUID()
    const images = await this.importImages(id, read.cwd ?? "", read.rows, start)
    const session = await this.storeImport(id, images, () => {
      const already = imported()
      if (already) return already
      const session = store.createSession({
        id,
        title,
        agent: "claude",
        cwd: read.cwd ?? "",
        ...settings,
        permissionMode: this.host.permissionMode("claude", settings?.permissionMode),
        origin: "terminal",
        nativeId,
      })
      this.insertImported(session.id, withImages(read.rows, images.rows), start)
      store.setImportCursor(session.id, JSON.stringify({ path, offset: read.consumed, earlier: start, title } satisfies Cursor))
      store.markRead(session.id)
      return session
    })
    if (session.id !== id) return { session: this.host.publicSession(session.id) }
    this.deleteRead(path)
    console.log(`rudderd: imported terminal Claude session into ${session.id} (${read.rows.length - start} rows, ${start} left on the computer)`)
    this.host.broadcast(eventFrame("session.upsert", this.host.publicSession(session.id)))
    this.host.broadcast(eventFrame("message.invalidate", { sessionId: session.id }))
    return { session: this.host.publicSession(session.id) }
  }

  /** 「更早的 N 条留在电脑上 · 点按取一页」: the next 200 turns into their reserved seqs. */
  async importEarlier(params: Record<string, unknown>) {
    const id = String(params.id ?? "")
    const store = this.host.store
    const row = store.getSession(id)
    if (!row) throw new HandoffError("session not found", "not_found")
    const cursor = parseCursor(row.import_cursor)
    const earlier = cursor.earlier ?? 0
    if (earlier > 0) {
      if (!row.native_id) throw new HandoffError("the session is no longer bound to the computer's", "not_found")
      let rows: ImportedRow[]
      let path: string | null = null
      if (row.agent === "claude") {
        path = cursor.path && (await existsWithin(cursor.path)) ? cursor.path : await findTranscriptAsync(this.options.projectsDir, row.native_id)
        if (!path) throw new HandoffError("the transcript is no longer on this computer", "not_found")
        rows = (await this.transcript(path)).rows.slice(0, earlier)
      } else {
        // P2a: Codex reads its thread again (thread/items/list works on a thread this process has loaded).
        const target = { ref: this.refKey(row.agent, row.native_id), agent: row.agent, nativeId: row.native_id, cwd: row.cwd }
        rows = (await this.externalSnapshot(target)).rows.slice(0, earlier)
      }
      const start = recentStart(rows)
      // Another page request may have moved the cursor during the read; that one already wrote this page.
      const current = store.getSession(id)
      const fresh = parseCursor(current?.import_cursor)
      if (!current || current.generation !== row.generation || current.native_id !== row.native_id
        || current.agent !== row.agent || fresh.earlier !== earlier) {
        return { session: this.host.publicSession(id) }
      }
      store.transaction(() => {
        rows.forEach((imported, index) => {
          if (index < start) return
          store.insertMessage({ id: imported.id, session_id: id, seq: index + ROW_SEQ, kind: imported.kind, role: imported.role, text: imported.text, payload: imported.payload, created_at: imported.createdAt })
        })
        const marker = earlierRow(id, start)
        store.insertMessage({ ...marker, session_id: id, seq: 1, created_at: marker.createdAt })
        // A follow may have advanced the offset during the read: keep its fields, change only this page's.
        store.setImportCursor(id, JSON.stringify({ ...fresh, path: fresh.path ?? path ?? undefined, earlier: start }))
        store.markRead(id)
      })
      this.host.broadcast(eventFrame("message.invalidate", { sessionId: id }))
      this.host.broadcast(eventFrame("session.upsert", this.host.publicSession(id)))
    }
    return { session: this.host.publicSession(id) }
  }

  // ---------- follow ----------

  private async transcriptPath(row: SessionRow, cursor: Cursor): Promise<string | null> {
    if (cursor.path && (await existsWithin(cursor.path))) return cursor.path
    return row.native_id ? findTranscriptAsync(this.options.projectsDir, row.native_id) : null
  }

  /** Inserts the divider when the timeline switches sides (§3.3: 「以下在电脑终端里」/「以下在手机上」). */
  private divider(sessionId: string, side: HandoffSide, out?: Frame[]) {
    const last = this.host.store.lastMessage(sessionId)
    const onTerminal = isImported(last)
    if (side === "terminal" ? onTerminal : !last || !onTerminal) return
    const row = dividerRow(crypto.randomUUID(), side, Date.now())
    const stored = this.host.store.insertMessage({ id: row.id, session_id: sessionId, kind: row.kind, role: row.role, text: row.text, payload: row.payload, created_at: row.createdAt })
    const frame = eventFrame("message.append", messagePublic(stored))
    if (out) out.push(frame)
    else this.host.broadcast(frame)
  }

  /** Before a phone turn of a session whose last stretch came from the terminal. */
  phoneTurn(sessionId: string, frames?: Frame[]) {
    const row = this.host.store.getSession(sessionId)
    // Claude as before; P2a / P3: any session brought over from the computer.
    if (row?.agent === "claude" || row?.origin === "terminal") this.divider(sessionId, "phone", frames)
  }

  /**
   * Reads what the terminal appended since the cursor. Only `cli` records count: the daemon's own `claude -p` writes
   * the same file as `sdk-cli`, and those rows are already in the timeline under the daemon's ids.
   */
  follow(sessionId: string, drain = false): Promise<number> {
    // One follow per session at a time: a call made meanwhile reads again after the running one, so no line is
    // read twice and the cursor never moves backwards.
    const previous = this.following.get(sessionId)
    const pendingTurnEnd = this.turnEndings.get(sessionId)
    const wait = Promise.allSettled([previous, pendingTurnEnd])
    const run: Promise<number> = wait.then(() => this.followOnce(sessionId, drain))
    this.following.set(sessionId, run)
    const clear = () => {
      if (this.following.get(sessionId) === run) this.following.delete(sessionId)
    }
    run.then(clear, clear)
    return run
  }

  private canFollow(row: SessionRow): boolean {
    if (!row.native_resume_at) return true
    // An independent terminal can open the uncut native history. Only an attach we gave the
    // cut argument and an EOF baseline can append messages before the daemon confirms the cut.
    const lease = this.leases.get(row.id)
    const rewind = lease?.rewind
    const cursor = parseCursor(row.import_cursor)
    return lease?.ready === true && rewind?.nativeId === row.native_id && rewind.messageId === row.native_resume_at
      && cursor.path === rewind.path && (cursor.offset ?? 0) >= rewind.offset
  }

  private async followOnce(sessionId: string, drain: boolean): Promise<number> {
    const store = this.host.store
    const first = store.getSession(sessionId)
    if (first?.agent !== "claude" || !first.native_id || !this.canFollow(first)) return 0
    const firstCursor = parseCursor(first.import_cursor)
    const path = await this.transcriptPath(first, firstCursor)
    if (!path) return 0
    const target = (await stat(path)).size
    const chunkBytes = Math.min(this.options.followChunkBytes ?? FOLLOW_CHUNK_BYTES, FOLLOW_LINE_MAX_BYTES)
    let total = 0
    let consumedThisPass = 0
    while (drain || consumedThisPass < FOLLOW_PASS_BYTES) {
      const row = store.getSession(sessionId)
      if (row?.agent !== "claude" || row.generation !== first.generation || row.native_id !== first.native_id || !this.canFollow(row)) return total
      const cursor = parseCursor(row.import_cursor)
      const startOffset = cursor.offset ?? 0
      let offset = startOffset
      if (row.native_resume_at && (cursor.path !== path || offset > target)) return total
      if (offset > target) offset = 0
      if (offset >= target) return total
      const { lines, consumed, skipping } = await readFollowChunk(path, offset, target, chunkBytes, cursor.skippingOversize === true && offset === startOffset)
      // If turnEnded fired while this chunk was being read, wait for it so the stale chunk is dropped cleanly.
      const pendingTurnEnd = this.turnEndings.get(sessionId)
      if (pendingTurnEnd) {
        await pendingTurnEnd
        continue
      }
      // The reads yielded: if turnEnded (or anything else) moved the cursor meanwhile, this chunk is stale.
      const after = store.getSession(sessionId)
      if (!after || after.generation !== first.generation || after.native_id !== first.native_id || !this.canFollow(after)) return total
      // Something rewrote the cursor under the read (turnEnded, an earlier page): read again from what it says now.
      // Giving up here would lose the tail for good when this is the last follow before the holder is released.
      if (after.import_cursor !== row.import_cursor) continue
      if (consumed === 0) return total
      if (skipping && !cursor.skippingOversize) {
        console.warn(`rudderd: skipping an oversized Claude transcript line in ${sessionId} at byte ${offset}`)
      }
      const added = await this.commitChunk(sessionId, after, cursor, path, offset, lines, consumed, skipping)
      if (added === null) continue
      total += added
      consumedThisPass += consumed
      if (offset + consumed >= target) return total
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return total
  }

  /**
   * Maps one chunk of lines and stores it with its cursor in one transaction; the frames go out once it commits. Each
   * new reply that names pictures is followed by their image rows. Null when copying them yielded and the cursor moved
   * meanwhile: the chunk is stale, and the mapper starts over from the stored rows.
   */
  private async commitChunk(sessionId: string, row: SessionRow, cursor: Cursor, path: string, offset: number, lines: string[], consumed: number, skipping: boolean): Promise<number | null> {
    const store = this.host.store
    const { records } = parseRecords(lines)
    let mapper = this.mappers.get(sessionId)
    if (!mapper) {
      mapper = new ClaudeMapper((id) => {
        const known = store.getMessage(id)
        return known && known.session_id === sessionId
          ? { id: known.id, kind: known.kind, role: known.role as "user" | "assistant", text: known.text, payload: known.payload ?? "{}", createdAt: known.created_at }
          : undefined
      })
      this.mappers.set(sessionId, mapper)
    }
    const titleBefore = mapper.title
    // One frame per row per read: a tool_use and its result in the same read go out as the finished card.
    const batch = new Map<string, ImportedRow>()
    for (const record of records) {
      if (record.type === "ai-title") {
        mapper.map(record)
        continue
      }
      if (record.entrypoint !== "cli") continue
      for (const imported of mapper.map(record)) batch.set(imported.id, imported)
    }
    const fresh = [...batch.values()].filter((imported) => !store.getMessage(imported.id))
    let images = NO_REPLY_IMAGES
    if (namesPictures(fresh)) {
      images = await this.host.replyImages(sessionId, row.cwd, fresh)
      const current = store.getSession(sessionId)
      if (!current || current.import_cursor !== row.import_cursor || current.generation !== row.generation
        || current.native_id !== row.native_id || !this.canFollow(current)) {
        await images.discard()
        this.mappers.delete(sessionId)
        return null
      }
    }
    const frames: Frame[] = []
    let added = 0
    const next: Cursor = { ...cursor, path, offset: offset + consumed, skippingOversize: skipping || undefined }
    try {
      store.transaction(() => {
        for (const imported of withImages([...batch.values()], images.rows)) {
          const existing = store.getMessage(imported.id)
          if (existing && existing.session_id !== sessionId) continue
          if (!existing) {
            this.divider(sessionId, "terminal", frames)
            added += 1
          }
          const stored = store.insertMessage({ id: imported.id, session_id: sessionId, kind: imported.kind, role: imported.role, text: imported.text, payload: imported.payload, created_at: imported.createdAt })
          frames.push(eventFrame("message.append", messagePublic(stored)))
        }
        images.settle()
        // The terminal's new title (Claude's ai-title, v112 ①) replaces the session's only while nobody renamed it in
        // Rudder; v112's short form, as every title.
        if (mapper.title && mapper.title !== titleBefore && (row.title === cursor.title || cursor.title === undefined)) {
          const title = shortTitle(mapper.title)
          store.patchSession(sessionId, { title, autoTitle: AUTO_TITLE_AGENT })
          next.title = title
        }
        store.setImportCursor(sessionId, JSON.stringify(next))
      })
    } catch (error) {
      await images.discard()
      throw error
    }
    for (const frame of frames) this.host.broadcast(frame)
    if (added > 0) {
      const lease = this.leases.get(sessionId)
      if (lease) lease.added += added
    }
    if (added > 0 || next.title !== cursor.title) this.publish(sessionId, true)
    return added
  }

  /** After a phone turn: the file up to here is the daemon's own writing. Kept while a terminal also has it open. */
  turnEnded(sessionId: string) {
    const row = this.host.store.getSession(sessionId)
    if (row?.agent !== "claude" || !row.native_id) return
    const cursor = parseCursor(row.import_cursor)
    const run = this.recordTurnEnded(sessionId, row, cursor)
    this.turnEndings.set(sessionId, run)
    const clear = () => {
      if (this.turnEndings.get(sessionId) === run) this.turnEndings.delete(sessionId)
    }
    run.then(clear, clear)
  }

  private async recordTurnEnded(sessionId: string, row: SessionRow, cursor: Cursor): Promise<void> {
    try {
      const [live, path] = await Promise.all([
        this.refreshRegistry(),
        this.transcriptPath(row, cursor),
      ])
      const current = this.host.store.getSession(sessionId)
      if (!current || current.agent !== "claude" || current.generation !== row.generation || current.native_id !== row.native_id) return
      if (current.native_id && live.has(current.native_id)) {
        // §2 rule 4: the turn that overlapped the terminal is over; the daemon lets go now.
        this.host.releaseAgent(current)
        this.publish(sessionId, true)
        return
      }
      if (!path) return
      const size = (await stat(path)).size
      const latest = this.host.store.getSession(sessionId)
      if (!latest || latest.agent !== "claude" || latest.generation !== row.generation || latest.native_id !== row.native_id) return
      this.host.store.setImportCursor(sessionId, JSON.stringify({ ...cursor, path, offset: size, skippingOversize: undefined }))
    } catch (error) {
      console.warn(`rudderd: updating transcript cursor for ${sessionId} failed:`, error)
    }
  }

  // ---------- takeover ----------

  private requireClaude(id: unknown): SessionRow {
    const row = this.host.store.getSession(String(id ?? ""))
    if (!row) throw new HandoffError("session not found", "not_found")
    if (row.agent !== "claude") throw new HandoffError(`${row.agent} sessions cannot be handed over yet`, "unsupported")
    return row
  }

  /** SIGTERM to the registry's pid, then wait for it to go. True when it is gone. */
  private async terminate(entry: RegistryEntry, sessionId: string): Promise<boolean> {
    // The entry is up to a second old: verify uncached startTime right before signalling so a recycled PID is never touched.
    if (!this.probe.alive(entry.pid)) return true
    const startTime = this.probe.freshStartTime ? await this.probe.freshStartTime(entry.pid) : this.probe.startTime(entry.pid)
    if (!this.probe.alive(entry.pid) || startTime !== entry.procStart) return true
    console.log(`rudderd: handoff takeover: SIGTERM to terminal Claude pid ${entry.pid} (session ${sessionId}, confirmed on the phone)`)
    try {
      this.kill(entry.pid, "SIGTERM")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true
      throw error
    }
    const deadline = Date.now() + (this.options.exitWaitMs ?? 5000)
    while (Date.now() < deadline) {
      if (!this.probe.alive(entry.pid)) return true
      await Bun.sleep(100)
    }
    console.warn(`rudderd: handoff takeover: Claude pid ${entry.pid} did not quit; not escalating`)
    return false
  }

  private async takeNow(row: SessionRow): Promise<void> {
    // The terminal already exited and attachDone is importing its tail: the session is going back to the phone anyway.
    const closing = this.leases.get(row.id)?.closing
    if (closing) {
      await closing.catch(() => undefined)
      this.pending.delete(row.id)
      return
    }
    await this.refreshRegistry()
    if (this.running.has(row.id)) throw new HandoffError("a takeover is already running", "busy")
    const entry = this.terminalOf(row)
    if (entry?.status === "busy") throw new HandoffError("the terminal is running a turn", "takeover_busy")
    this.running.add(row.id)
    try {
      const gone = entry ? await this.terminate(entry, row.id) : !this.leases.has(row.id)
      if (!gone) {
        this.failed.add(row.id)
        this.pending.delete(row.id)
        this.publish(row.id, true)
        throw new HandoffError("Claude in the terminal did not quit", "takeover_failed")
      }
      this.snapshot = undefined
      await this.follow(row.id, true)
      this.leases.delete(row.id)
      this.pending.delete(row.id)
      this.failed.delete(row.id)
      this.mappers.delete(row.id)
      this.background.delete(row.id)
      this.divider(row.id, "phone")
      this.publish(row.id, true)
      this.host.holderReleased(row.id)
    } finally {
      this.running.delete(row.id)
    }
  }

  async takeover(params: Record<string, unknown>) {
    const row = this.requireClaude(params.id)
    // taking it over would not let the phone send anything either.
    if (!await this.host.writable(row.cwd)) throw new HandoffError("the session's folder is outside what Rudder can write to", "read_only")
    const holder = this.holder(row, true)
    if (holder.kind !== "terminal") throw new HandoffError("the session is not held by a terminal", "conflict")
    if (params.when === "afterTurn") {
      this.pending.set(row.id, Date.now())
      this.failed.delete(row.id)
      this.publish(row.id, true)
      if (holder.status === "idle") void this.tick()
      return { session: this.host.publicSession(row.id) }
    }
    if (params.when !== undefined && params.when !== "now") throw new HandoffError("when must be now or afterTurn", "invalid")
    this.failed.delete(row.id)
    await this.takeNow(row)
    return { session: this.host.publicSession(row.id) }
  }

  cancelTakeover(params: Record<string, unknown>) {
    const row = this.requireClaude(params.id)
    this.pending.delete(row.id)
    this.failed.delete(row.id)
    this.publish(row.id, true)
    return { session: this.host.publicSession(row.id) }
  }

  // ---------- back to the computer ----------

  /** Shortest unique id prefix of at least 4 characters: what `rudder attach` takes. */
  shortId(id: string): string {
    const others = this.host.store.listSessions().map((row) => row.id).filter((other) => other !== id)
    for (let length = 4; length < id.length; length += 1) {
      const prefix = id.slice(0, length)
      if (!others.some((other) => other.startsWith(prefix))) return prefix
    }
    return id
  }

  /** Opening the sheet hands nothing over; that happens when the command runs on the computer. */
  release(params: Record<string, unknown>) {
    const row = this.requireClaude(params.id)
    const short = this.shortId(row.id)
    const home = homedir()
    let quotedCwd = ""
    if (row.cwd) {
      if (row.cwd === home) quotedCwd = "~"
      else if (row.cwd.startsWith(`${home}/`)) {
        const suffix = row.cwd.slice(home.length + 1)
        quotedCwd = suffix ? `~/${shellQuote(suffix)}` : "~/"
      } else {
        quotedCwd = shellQuote(row.cwd)
      }
    }
    const quoted = quotedCwd ? `cd ${quotedCwd} && ` : ""
    return {
      short,
      command: `rudder attach ${short}`,
      native: row.native_id ? `${quoted}${this.claudeCommand} --resume ${shellQuote(row.native_id)}${row.native_resume_at ? ` --resume-session-at ${shellQuote(row.native_resume_at)}` : ""}` : null,
      running: this.host.isGenerating(row.id),
    }
  }

  findForAttach(target: string): SessionRow {
    const wanted = target.trim().toLowerCase()
    if (wanted.length < 4) throw new HandoffError(`no session ${target}`, "not_found")
    const hits = this.host.store.listSessions().filter((row) => row.id.startsWith(wanted))
    if (hits.length === 0) throw new HandoffError(`no session ${target}`, "not_found")
    if (hits.length > 1) throw new HandoffError(`${target} matches ${hits.length} sessions; use more characters`, "ambiguous")
    return hits[0]!
  }

  /**
   * `rudder attach`: `waiting` while the phone's turn runs (the CLI asks again), then the lease and the argv to run.
   * `now` stops that turn first (like 停止 on the phone).
   */
  async attach(body: { target?: unknown; now?: unknown; pid?: unknown }) {
    const row = this.findForAttach(String(body.target ?? ""))
    if (row.agent !== "claude") throw new HandoffError(`${row.agent} sessions cannot be opened in a terminal yet`, "unsupported")
    const sessionInfo = { id: row.id, title: row.title, agent: row.agent, cwd: row.cwd }
    if (this.leases.has(row.id)) throw new HandoffError("already open in another terminal", "held_elsewhere")
    if (this.host.isMutating(row.id)) throw new HandoffError("the session is busy", "busy")
    const pid = typeof body.pid === "number" && Number.isSafeInteger(body.pid) ? body.pid : 0
    const lease: Lease = { id: crypto.randomUUID(), sessionId: row.id, ready: false, pid, since: Date.now(), added: 0 }
    this.leases.set(row.id, lease)
    try {
      await this.refreshRegistry()
      if (this.terminalOf(row)) throw new HandoffError("already open in another terminal", "held_elsewhere")
      if (this.host.isGenerating(row.id)) {
        if (body.now !== true) return { state: "waiting", session: sessionInfo }
        await this.host.stopTurn(row.id)
        if (this.host.isGenerating(row.id)) return { state: "waiting", session: sessionInfo }
      }
      const store = this.host.store
      const current = this.requireClaude(row.id)
      if (this.terminalOf(current, true)) throw new HandoffError("already open in another terminal", "held_elsewhere")
      this.host.releaseAgent(current)
      const fresh = !current.native_id
      const nativeId = current.native_id ?? crypto.randomUUID()
      const cursor = parseCursor(current.import_cursor)
      const path = await this.transcriptPath({ ...current, native_id: nativeId }, cursor)
      const updated = this.requireClaude(row.id)
      if (this.leases.get(row.id) !== lease || updated.generation !== current.generation || updated.native_id !== current.native_id
        || updated.native_resume_at !== current.native_resume_at) {
        throw new HandoffError("the session changed while opening it", "busy")
      }
      if (this.terminalOf(updated, true)) throw new HandoffError("already open in another terminal", "held_elsewhere")
      const offset = path ? (await stat(path)).size : 0
      invalidateTranscriptPathCache(this.options.projectsDir, nativeId)
      store.transaction(() => {
        if (fresh) store.patchSession(current.id, { nativeId })
        store.setImportCursor(current.id, JSON.stringify({ ...cursor, skippingOversize: undefined, ...(path ? { path } : {}), offset }))
      })
      if (path && updated.native_resume_at) lease.rewind = { nativeId, messageId: updated.native_resume_at, path, offset }
      lease.ready = true
      this.mappers.delete(current.id)
      console.log(`rudderd: session ${current.id} handed to a terminal (rudder attach, pid ${pid})`)
      this.publish(current.id, true)
      const argv = [this.claudeCommand, fresh ? "--session-id" : "--resume", nativeId]
      if (updated.native_resume_at) argv.push("--resume-session-at", updated.native_resume_at)
      if (updated.permission_mode !== "native") argv.push("--permission-mode", attachMode(updated.permission_mode))
      if (updated.model) argv.push("--model", updated.model)
      return { state: "ready", session: sessionInfo, argv, cwd: updated.cwd, leaseId: lease.id }
    } finally {
      if (!lease.ready && this.leases.get(row.id) === lease) {
        this.leases.delete(row.id)
        this.host.holderReleased(row.id)
      }
    }
  }

  /** The terminal Claude exited: read in what it wrote and give the session back to the phone. */
  async attachDone(body: { sessionId?: unknown; leaseId?: unknown }): Promise<{ added: number }> {
    const id = String(body.sessionId ?? "")
    const lease = this.leases.get(id)
    // A call already closing this lease does the whole release; this one has nothing left to do.
    if (!lease?.ready || lease.id !== body.leaseId || lease.closing) return { added: 0 }
    const closing = (async () => {
      this.snapshot = undefined
      const row = this.host.store.getSession(id)
      // Claude may still be writing its last lines while it exits; what is not in yet comes in on the next follow.
      if (row) await this.follow(id, true)
      if (this.leases.get(id) !== lease) return
      this.leases.delete(id)
      this.mappers.delete(id)
      // An afterTurn takeover queued meanwhile has nothing left to take: the terminal is gone.
      this.pending.delete(id)
      this.publish(id, true)
      this.host.holderReleased(id)
    })()
    // The lease stays in the table (the phone stays gated) until the last lines are in; a failure leaves it for the next tick.
    lease.closing = closing
    try {
      await closing
    } finally {
      delete lease.closing
    }
    return { added: lease.added }
  }

  // ---------- poll ----------

  private publish(sessionId: string, force = false) {
    const pub = this.host.publicSession(sessionId) as { holder?: Holder } | null
    if (!pub) return
    const key = holderKey(pub.holder)
    if (!force && this.published.get(sessionId) === key) return
    this.published.set(sessionId, key)
    this.host.broadcast(eventFrame("session.upsert", pub))
  }

  tick(): Promise<void> {
    this.ticking ??= this.runTick().finally(() => {
      this.ticking = undefined
    })
    return this.ticking
  }

  private async runTick() {
    try {
      const store = this.host.store
      if (!this.watcher && this.watchRetryAt > 0 && Date.now() >= this.watchRetryAt) {
        this.setupWatcher()
      }
      await this.refreshRegistry()
      const liveEntries: string[] = []
      let readyCount = 0
      for (const [nativeId, entry] of this.registry()) {
        if (!store.findByNative("claude", nativeId)) {
          readyCount += 1
          liveEntries.push(`${nativeId}:${entry.status}`)
        }
      }
      liveEntries.sort()
      const signature = liveEntries.join(",")
      if (this.lastLiveSignature !== null && signature !== this.lastLiveSignature) {
        this.host.broadcast(eventFrame("handoff.list.updated", { readyCount }))
      }
      this.lastLiveSignature = signature
    for (const lease of [...this.leases.values()]) {
      const row = store.getSession(lease.sessionId)
      if (!row) {
        this.leases.delete(lease.sessionId)
        continue
      }
      // The CLI was killed before it could say done: its pid and Claude's are both gone.
      const cliGone = lease.pid > 0 && !this.probe.alive(lease.pid)
      if (cliGone && lease.ready && !lease.closing && !this.terminalOf(row)) {
        try {
          await this.attachDone({ sessionId: lease.sessionId, leaseId: lease.id })
        } catch (error) {
          console.warn(`rudderd: closing the attach of ${lease.sessionId} failed:`, error)
        }
      }
    }
    // The registry discovers a terminal even for an archived session. Previously held rows are visited once
    // more to publish a release after the terminal or an idle Rudder process goes away.
    const rows: SessionRow[] = []
    const listed = new Set<string>()
    const add = (row: SessionRow | null) => {
      if (!row || listed.has(row.id)) return
      listed.add(row.id)
      rows.push(row)
    }
    for (const id of this.leases.keys()) add(store.getSession(id))
    for (const id of this.host.activeSessions()) add(store.getSession(id))
    for (const nativeId of this.registry().keys()) add(store.findByNative("claude", nativeId))
    for (const [id, key] of this.published) {
      const row = shownHeld(key) ? store.getSession(id) : null
      if (row) add(row)
      else this.published.delete(id)
    }
    for (const id of [...this.mappers.keys(), ...this.background.keys(), ...this.pending.keys(), ...this.failed.keys()]) {
      if (!store.getSession(id)) this.forget(id)
    }
    for (const row of rows) {
      if (this.leases.get(row.id)?.ready === false) continue
      if (row.agent !== "claude" || (!row.native_id && !this.leases.has(row.id))) continue
      const entry = this.terminalOf(row)
      if (entry?.status === "idle") {
        await this.refreshBackground(row, entry).catch((error: unknown) => console.warn(`rudderd: counting background agents of ${row.id} failed:`, error))
      }
      const holder = this.holder(row)
      const before = this.published.get(row.id)
      const wasTerminal = before?.includes('"kind":"terminal"') === true
      if (holder.kind === "terminal") {
        // §2 rule 4: a terminal opened a session whose daemon process sits idle.
        if (this.host.hasAgentProcess(row.id) && !this.host.isGenerating(row.id)) this.host.releaseAgent(row)
        try {
          await this.follow(row.id)
        } catch (error) {
          console.warn(`rudderd: following ${row.id} failed:`, error)
        }
        // Product decision (2026-11-19): the terminal's turn starting (idle → busy) or ending (busy → idle) moves the
        // home list, as a phone turn does; the rows it streams do not. The changed holder key publishes the row below.
        const was = wasTerminal ? terminalStatus(before) : undefined
        if (was && holder.status && was !== holder.status) store.touchActive(row.id)
        if (this.pending.has(row.id) && holder.status === "idle" && !this.running.has(row.id) && this.agentsSettled(row.id, entry)) {
          await this.takeNow(row).catch((error: unknown) => console.warn(`rudderd: takeover after the turn for ${row.id}:`, error))
          continue
        }
      } else if (wasTerminal) {
        try {
          await this.follow(row.id, true)
        } catch (error) {
          console.warn(`rudderd: final read of ${row.id} failed:`, error)
        }
        this.pending.delete(row.id)
        this.failed.delete(row.id)
        this.mappers.delete(row.id)
        this.background.delete(row.id)
        this.publish(row.id)
        this.host.holderReleased(row.id)
        continue
      }
      if (before === undefined && holder.kind !== "terminal" && !holder.conflict) {
        this.published.set(row.id, holderKey(holder))
        continue
      }
      // Unchanged: skip building the whole public session only to find the same key.
      if (before === holderKey(holder)) continue
      this.publish(row.id)
    }
    } finally {
      if (this.timer && !this.stopped) this.armPollTimer()
    }
  }
}

/** The terminal's busy / idle in a published holder key, if it recorded one. */
function terminalStatus(key: string | undefined): string | undefined {
  if (!key) return undefined
  const parsed = JSON.parse(key) as { kind?: string; status?: string } | null
  return parsed?.kind === "terminal" ? parsed.status : undefined
}

/** A published holder key (`holderKey`) that shows the session held by someone. */
function shownHeld(key: string): boolean {
  return key !== "null" && !key.includes('"kind":"none"')
}

// `since` moves on every read for rudder / none; a change is anything else.
function holderKey(holder: Holder | undefined): string {
  if (!holder) return "null"
  const { since: _since, ...rest } = holder
  return JSON.stringify(holder.kind === "terminal" ? holder : rest)
}

// ask is Claude's "default" (the design's CLI copy shows it that way); the rest are Claude's own mode names.
function attachMode(mode: string): string {
  return mode === "ask" || mode === "autoApproval" ? "default" : mode
}

function shellQuote(text: string): string {
  return /^[\w./+-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`
}

/** Rejects after `ms`, signalling `onTimeout` first so the caller can abort and poison stuck transports. */
function withTimeout<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error(`no answer within ${ms} ms`))
    }, ms)
    timer.unref?.()
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}
