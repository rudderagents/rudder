import { readFile } from "node:fs/promises"
import { totalmem } from "node:os"
import { parseMeminfo, parsePs, parseSysctl, pressureLevel, processTree, runCommand, type CommandResult, type PsRow } from "../perf"
import { RpcTimeoutError } from "./jsonrpc"
import { redactSecrets } from "./redact"
import type {
  AdapterContext,
  AgentAdapter,
  HostMemoryPressure,
  ManagedProcessStats,
  ProcessLifecycleEvent,
  ProcessRecycleReason,
  ProcessRuntimePolicy,
  TurnProgress,
} from "./types"
import { versionChanged } from "./version"

export const DEFAULT_RUNTIME_POLICY: ProcessRuntimePolicy = {
  processIdleMs: 30 * 60_000,
  maxAgeMs: 24 * 60 * 60_000,
  memorySoftBytes: 2 * 1024 ** 3,
  memoryHardBytes: 6 * 1024 ** 3,
  hardBreachSamples: 2,
  silentStallMs: 10 * 60_000,
  watchdogIntervalMs: 60_000,
  listTimeoutMs: 15_000,
}

export function resolveRuntimePolicy(override?: Partial<ProcessRuntimePolicy>): ProcessRuntimePolicy {
  return { ...DEFAULT_RUNTIME_POLICY, ...override }
}

const turnProgress = new WeakMap<object, { kind: TurnProgress["kind"]; at: number }>()

export function trackTurnProgress(owner: object, ctx: AdapterContext): AdapterContext {
  return {
    ...ctx,
    emit(event) {
      if ((event.type === "text" && !event.notice) || event.type === "reasoning" || event.type === "tool" || event.type === "background") {
        turnProgress.set(owner, { kind: event.type, at: performance.now() })
      }
      return ctx.emit(event)
    },
  }
}

export function lastTurnProgress(owner: object): TurnProgress | undefined {
  const progress = turnProgress.get(owner)
  return progress && { kind: progress.kind, elapsedMs: Math.round(performance.now() - progress.at) }
}

export type { HostMemoryPressure } from "./types"

export const HOST_PRESSURE_STALE_MS = DEFAULT_RUNTIME_POLICY.watchdogIntervalMs * 2 + 30_000

export function freshHostMemoryPressure(
  observed: { value: HostMemoryPressure; at: number } | undefined,
  now = Date.now(),
  maxAgeMs = HOST_PRESSURE_STALE_MS,
): HostMemoryPressure {
  if (!observed || now - observed.at > maxAgeMs) return "unknown"
  return observed.value
}

export function canStartReplacement(
  retiring: readonly { aboveHard?: boolean }[],
  pressure: HostMemoryPressure,
): boolean {
  // Nothing to wait for: refusing would only fail the message.
  if (retiring.length === 0) return true
  return pressure !== "emergency" && retiring.length < 2
    && (pressure === "normal" || !retiring.some((process) => process.aboveHard))
}

/**
 * Picks the retiring process that goes back into service when no replacement may start, so long turns on retiring
 * processes never lock every other session out. Undefined while one is closing: its slot frees on its own.
 */
export function reclaimableProcess<
  T extends { startedAt: number; draining?: ProcessRecycleReason; poisoned?: boolean; aboveHard?: boolean; closing?: Promise<void> },
>(retiring: readonly T[], credentialMtime = 0): T | undefined {
  if (retiring.some((process) => process.closing)) return undefined
  return retiring
    .filter((process) => process.draining && process.draining !== "credential_changed" && !process.poisoned && process.startedAt >= credentialMtime)
    .sort((a, b) => Number(a.aboveHard ?? false) - Number(b.aboveHard ?? false) || b.startedAt - a.startedAt)[0]
}

/**
 * True when retiring a busy process would only put it straight back in service, so it keeps serving as it is. A
 * sign-in newer than the process is never reclaimed, so with no room for a replacement the next message would fail;
 * the process keeps serving on the account it has and is replaced once idle.
 */
export function mustKeepServing(
  process: { startedAt: number; poisoned?: boolean; aboveHard?: boolean; closing?: Promise<void> },
  reason: ProcessRecycleReason,
  retiring: readonly { aboveHard?: boolean }[],
  pressure: HostMemoryPressure,
  credentialMtime = 0,
): boolean {
  if (canStartReplacement([...retiring, process], pressure)) return false
  if (reason === "credential_changed") return !process.poisoned && !process.closing
  return (
    (reason === "cli_upgraded" || reason === "max_age") &&
    reclaimableProcess([{ ...process, draining: reason }], credentialMtime) !== undefined
  )
}

export const SESSION_RELEASE_TIMEOUT_MESSAGE = "The previous agent process has not released the session. The message was not started."
export const REPLACEMENT_CAPACITY_TIMEOUT_MESSAGE = "The previous agent process is still retiring under memory limits. The message was not started."

export async function waitForProcessRelease(
  canProceed: () => boolean,
  signal?: AbortSignal,
  timeoutMessage = SESSION_RELEASE_TIMEOUT_MESSAGE,
): Promise<void> {
  const deadline = performance.now() + 60_000
  while (!canProceed()) {
    signal?.throwIfAborted()
    if (performance.now() >= deadline) throw new Error(timeoutMessage)
    await Bun.sleep(100)
  }
  signal?.throwIfAborted()
}

export type ProcessReuseSnapshot = {
  startedAt: number
  binaryFingerprint: string
  launchDiskVersion?: string
  runningVersion?: string
  draining?: ProcessRecycleReason
  poisoned?: boolean
}

export type ReuseCheckInput = {
  binaryFingerprint: string
  diskVersion?: string
  credentialMtime?: number
  now?: number
  maxAgeMs?: number
}

export type ReuseDecision =
  | "reuse"
  | {
      action: "drain_and_replace"
      reason: ProcessRecycleReason
      detail: string
    }

/** Decides synchronously whether an existing pooled process can serve another request or must drain and be replaced. */
export function evaluateProcessReuse(snapshot: ProcessReuseSnapshot, current: ReuseCheckInput): ReuseDecision {
  if (snapshot.poisoned) {
    return { action: "drain_and_replace", reason: "control_timeout", detail: "process was poisoned by a control timeout" }
  }
  if (snapshot.draining) {
    return { action: "drain_and_replace", reason: snapshot.draining, detail: `process is draining (${snapshot.draining})` }
  }
  if (snapshot.binaryFingerprint && current.binaryFingerprint && snapshot.binaryFingerprint !== current.binaryFingerprint) {
    return { action: "drain_and_replace", reason: "cli_upgraded", detail: "CLI binary fingerprint changed on disk" }
  }
  const baselineVersion = snapshot.launchDiskVersion ?? snapshot.runningVersion
  if (versionChanged(baselineVersion, current.diskVersion)) {
    return {
      action: "drain_and_replace",
      reason: "cli_upgraded",
      detail: `CLI version changed on disk (${baselineVersion} -> ${current.diskVersion})`,
    }
  }
  if (current.credentialMtime && current.credentialMtime > snapshot.startedAt) {
    return { action: "drain_and_replace", reason: "credential_changed", detail: "credential file updated after process launch" }
  }
  const now = current.now ?? Date.now()
  if (current.maxAgeMs && current.maxAgeMs > 0 && now - snapshot.startedAt >= current.maxAgeMs) {
    return { action: "drain_and_replace", reason: "max_age", detail: "process exceeded maxAgeMs" }
  }
  return "reuse"
}

/** True when a control-plane request failed via timeout on a reused connection and may safely retry once on a fresh process. */
export function shouldRetryControlTimeout(
  error: unknown,
  reused: boolean,
  callerSignal?: AbortSignal,
): error is RpcTimeoutError {
  const timeout = error instanceof RpcTimeoutError ? error : error instanceof Error && error.cause instanceof RpcTimeoutError ? error.cause : undefined
  if (!timeout) return false
  if (!reused || timeout.callerAborted || callerSignal?.aborted) return false
  return true
}

export type ProcessLifecycleLogOptions = {
  maxEntries?: number
  quiet?: boolean
  onEvent?: (event: ProcessLifecycleEvent) => void
}

/** Bounded ring buffer of process lifecycle events for logs and `diagnose`. */
export type ProcessHandoffEvent = {
  at: number
  agent: string
  session: string
  state: "waiting" | "released" | "submission_claimed"
  pid?: number
}

export class ProcessLifecycleLog {
  private readonly entries: ProcessLifecycleEvent[] = []
  private readonly handoffs: ProcessHandoffEvent[] = []
  private readonly maxEntries: number
  private readonly quiet: boolean
  private readonly onEvent?: (event: ProcessLifecycleEvent) => void
  private readonly listeners = new Set<(event: ProcessLifecycleEvent) => void>()

  constructor(options: ProcessLifecycleLogOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 200)
    this.quiet = options.quiet ?? false
    this.onEvent = options.onEvent
  }

  addListener(listener: (event: ProcessLifecycleEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  record(event: ProcessLifecycleEvent): ProcessLifecycleEvent {
    const entry: ProcessLifecycleEvent = {
      ...event,
      ...(event.detail ? { detail: redactSecrets(event.detail) } : {}),
    }
    this.entries.push(entry)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    if (!this.quiet) {
      const parts = [
        `[${entry.agent}]`,
        `pid=${entry.pid}`,
        `reason=${entry.reason}`,
        `action=${entry.action}`,
        entry.runningVersion ? `running=${entry.runningVersion}` : "",
        entry.diskVersion ? `disk=${entry.diskVersion}` : "",
        entry.rssBytes !== undefined ? `rssMiB=${Math.round(entry.rssBytes / (1024 * 1024))}` : "",
        entry.detail ? `detail=${JSON.stringify(entry.detail)}` : "",
      ].filter(Boolean)
      console.warn(`rudderd: process lifecycle ${parts.join(" ")}`)
    }
    this.onEvent?.(entry)
    for (const listener of this.listeners) {
      try {
        listener(entry)
      } catch {
        // Listener failures must never disrupt process supervision.
      }
    }
    return entry
  }

  recordHandoff(agent: string, sessionId: string, state: ProcessHandoffEvent["state"], pid?: number) {
    const session = new Bun.CryptoHasher("sha256").update(sessionId).digest("hex").slice(0, 16)
    const entry = { at: Date.now(), agent, session, state, ...(pid === undefined ? {} : { pid }) }
    this.handoffs.push(entry)
    if (this.handoffs.length > this.maxEntries) this.handoffs.shift()
  }

  recentHandoffs(limit: number, agent?: string): ProcessHandoffEvent[] {
    const filtered = agent ? this.handoffs.filter((entry) => entry.agent === agent) : this.handoffs
    return limit > 0 ? filtered.slice(-limit) : []
  }

  recent(limit = 50, agent?: string): ProcessLifecycleEvent[] {
    const filtered = agent ? this.entries.filter((entry) => entry.agent === agent) : this.entries
    return limit > 0 ? filtered.slice(-limit) : []
  }
}

export async function sampleSystemPs(
  platform: NodeJS.Platform = process.platform,
  run: (argv: string[]) => Promise<CommandResult> = runCommand,
): Promise<PsRow[] | null> {
  if (platform === "win32") return null
  const argv =
    platform === "darwin"
      ? ["/bin/ps", "-A", "-o", "pid=,ppid=,rss=,%cpu=,etime=,time=,pgid="]
      : ["ps", "-A", "-o", "pid=,ppid=,rss=,%cpu=,etime=,time="]
  try {
    const result = await run(argv)
    return parsePs(result.stdout)
  } catch {
    return null
  }
}

export async function sampleHostMemoryPressure(
  platform: NodeJS.Platform = process.platform,
  run: (argv: string[]) => Promise<CommandResult> = runCommand,
  readText: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<HostMemoryPressure> {
  if (platform === "darwin") {
    try {
      const result = await run(["/usr/sbin/sysctl", "kern.memorystatus_vm_pressure_level"])
      const level = pressureLevel(parseSysctl(result.stdout).get("kern.memorystatus_vm_pressure_level"))
      if (level === "normal") return "normal"
      if (level === "warn") return "warn"
      if (level === "critical") return "emergency"
      return "unknown"
    } catch {
      return "unknown"
    }
  }
  if (platform === "linux") {
    try {
      const mem = parseMeminfo(await readText("/proc/meminfo"))
      if (!(mem.totalBytes > 0)) return "unknown"
      const availableRatio = (mem.totalBytes - mem.usedBytes) / mem.totalBytes
      if (availableRatio < 0.05) return "emergency"
      if (availableRatio >= 0.15) return "normal"
      return "warn"
    } catch {
      return "unknown"
    }
  }
  return "unknown"
}

/** Active-session idle processes younger than this are spared from global RSS budget eviction under normal host pressure. */
export const DEFAULT_GLOBAL_IDLE_GRACE_MS = 5 * 60_000

export function globalIdleBudgetBytes(pressure: HostMemoryPressure, totalBytes = totalmem()): number {
  if (pressure === "emergency") return 0
  if (pressure === "warn") return 1024 ** 3
  return Math.min(4 * 1024 ** 3, Math.max(2 * 1024 ** 3, Math.floor(totalBytes * 0.25)))
}

export type ProcessWatchdogOptions = {
  adapters: () => readonly AgentAdapter[]
  log: ProcessLifecycleLog
  samplePs?: () => Promise<PsRow[] | null>
  sampleHostPressure?: () => Promise<HostMemoryPressure>
  totalMemoryBytes?: () => number
  globalIdleGraceMs?: number
  intervalMs?: number
  now?: () => number
  onTickError?: (error: unknown) => void
}

/**
 * Periodically inspects live root agent processes (and their descendant trees) when at least one child exists.
 * Marks high-RSS processes `draining` cleanly without interrupting active builds/turns unless stalled past threshold.
 */
export class ProcessWatchdog {
  private readonly adapters: () => readonly AgentAdapter[]
  private readonly samplePs: () => Promise<PsRow[] | null>
  private readonly sampleHostPressure: () => Promise<HostMemoryPressure>
  private readonly totalMemoryBytes: () => number
  private readonly globalIdleGraceMs: number
  private readonly intervalMs: number
  private readonly idleIntervalMs: number
  private readonly hasExplicitInterval: boolean
  private readonly now: () => number
  private readonly onTickError?: (error: unknown) => void
  private readonly hardBreaches = new Map<number, number>()
  private timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | undefined
  private timerDelayMs = 0
  private ticking = false
  private stopped = false

  constructor(options: ProcessWatchdogOptions) {
    this.adapters = options.adapters
    this.samplePs = options.samplePs ?? (() => sampleSystemPs())
    this.sampleHostPressure = options.sampleHostPressure ?? (() => sampleHostMemoryPressure())
    this.totalMemoryBytes = options.totalMemoryBytes ?? totalmem
    this.globalIdleGraceMs = Math.max(0, options.globalIdleGraceMs ?? DEFAULT_GLOBAL_IDLE_GRACE_MS)
    this.hasExplicitInterval = options.intervalMs !== undefined
    this.intervalMs = options.intervalMs ?? DEFAULT_RUNTIME_POLICY.watchdogIntervalMs
    this.idleIntervalMs = this.hasExplicitInterval ? this.intervalMs : 5 * 60_000
    this.now = options.now ?? Date.now
    this.onTickError = options.onTickError
  }

  private hasLiveProcesses(): boolean {
    for (const adapter of this.adapters()) {
      if ((adapter.processStats?.()?.length ?? 0) > 0) return true
      if ((adapter.processes?.()?.length ?? 0) > 0) return true
    }
    return false
  }

  private clearTimer() {
    if (!this.timer) return
    if (this.hasExplicitInterval) clearInterval(this.timer)
    else clearTimeout(this.timer)
    this.timer = undefined
    this.timerDelayMs = 0
  }

  private scheduleNext(delayMs: number) {
    if (this.stopped || this.hasExplicitInterval) return
    if (this.timer && this.timerDelayMs === delayMs) return
    this.clearTimer()
    this.timerDelayMs = delayMs
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.timerDelayMs = 0
      void this.tick().catch((error) => {
        this.onTickError?.(error)
      })
    }, delayMs)
    this.timer.unref?.()
  }

  /** Lazily wakes the watchdog when a live process starts or activity resumes. */
  wake() {
    if (this.stopped || this.hasExplicitInterval) return
    if (!this.timer || this.timerDelayMs > this.intervalMs) {
      this.scheduleNext(this.intervalMs)
    }
  }

  start() {
    if (this.timer || this.stopped) return
    if (this.hasExplicitInterval) {
      this.timer = setInterval(() => {
        void this.tick().catch((error) => {
          this.onTickError?.(error)
        })
      }, this.intervalMs)
      this.timerDelayMs = this.intervalMs
      this.timer.unref?.()
      return
    }
    // Production mode stays dormant until a live process exists (avoiding empty 60 s wakeups).
    if (this.hasLiveProcesses()) this.scheduleNext(this.intervalMs)
  }

  stop() {
    this.stopped = true
    this.clearTimer()
  }

  async tick(): Promise<void> {
    if (this.stopped || this.ticking) return
    this.ticking = true
    try {
      const currentTime = this.now()
      const entries: Array<{ adapter: AgentAdapter; stat: ManagedProcessStats }> = []
      const seenPids = new Set<number>()
      for (const adapter of this.adapters()) {
        const stats =
          adapter.processStats?.() ??
          (adapter.processes?.() ?? []).map((proc) => ({
            agent: proc.agent,
            pid: proc.pid,
            startedAt: currentTime,
            lastActivityAt: currentTime,
            busy: false,
            draining: false,
            poisoned: false,
            controlTimeouts: 0,
            activeSessions: proc.sessionIds.length,
          }))
        for (const stat of stats) {
          if (seenPids.has(stat.pid)) continue
          seenPids.add(stat.pid)
          entries.push({ adapter, stat })
        }
      }
      if (entries.length === 0) {
        this.hardBreaches.clear()
        if (!this.hasExplicitInterval) this.clearTimer()
        return
      }
      for (const pid of this.hardBreaches.keys()) {
        if (!seenPids.has(pid)) this.hardBreaches.delete(pid)
      }

      const [ps, hostPressure] = await Promise.all([this.samplePs(), this.sampleHostPressure()])
      if (!ps || this.stopped) return
      const rows = new Map(ps.map((row) => [row.pid, row]))
      const tree = processTree(ps)
      const tracked: Array<{ adapter: AgentAdapter; stat: ManagedProcessStats; rssBytes: number; recycled: boolean }> = []

      for (const { adapter, stat } of entries) {
        if (this.stopped) return
        const policy = resolveRuntimePolicy(adapter.runtimePolicy)
        const skip = new Set<number>()
        for (const pid of seenPids) if (pid !== stat.pid) skip.add(pid)
        const members = tree.collect(stat.pid, skip)
        if (members.length === 0) continue
        const rootRssBytes = rows.get(stat.pid)?.rssBytes ?? 0
        const rssBytes = members.reduce((sum, pid) => sum + (rows.get(pid)?.rssBytes ?? 0), 0)
        const item = { adapter, stat, rssBytes, recycled: false }
        tracked.push(item)

        adapter.observeProcessMemory?.(stat.pid, rssBytes >= policy.memoryHardBytes, hostPressure)

        // Work that runs on without a turn dies with the process, so memory alone does not end it short of an emergency.
        if (!stat.busy && stat.openWork && hostPressure !== "emergency") {
          this.hardBreaches.delete(stat.pid)
          continue
        }

        if (!stat.busy && !stat.draining && policy.maxAgeMs > 0 && currentTime - stat.startedAt >= policy.maxAgeMs) {
          const outcome = await adapter.recycleProcess?.(stat.pid, "max_age", {
            rssBytes,
            detail: "idle process exceeded maxAgeMs",
          })
          if (outcome === "closed" || outcome === "missing" || outcome === undefined) item.recycled = true
          continue
        }

        if (rssBytes >= policy.memoryHardBytes) {
          const count = (this.hardBreaches.get(stat.pid) ?? 0) + 1
          this.hardBreaches.set(stat.pid, count)
          if (count >= policy.hardBreachSamples) {
            if (!stat.busy) {
              this.hardBreaches.delete(stat.pid)
              const outcome = await adapter.recycleProcess?.(stat.pid, "high_memory_hard", {
                rssBytes,
                // The adapter rechecks work after the asynchronous process sample.
                force: false,
                detail: "idle process above hard RSS limit",
              })
              if (outcome === "closed" || outcome === "missing" || outcome === undefined) item.recycled = true
              continue
            }
            if (!stat.draining && (rootRssBytes >= policy.memorySoftBytes || hostPressure !== "normal")) {
              await adapter.recycleProcess?.(stat.pid, "high_memory_soft", {
                rssBytes,
                force: false,
                detail:
                  rootRssBytes >= policy.memorySoftBytes
                    ? "active busy root process above soft RSS limit; draining safely"
                    : "active busy process tree above hard RSS limit under non-normal host pressure; draining safely",
              })
            }
            continue
          }
        } else {
          this.hardBreaches.delete(stat.pid)
        }

        const softTriggerRss = stat.busy ? rootRssBytes : rssBytes
        if (softTriggerRss >= policy.memorySoftBytes && !stat.draining) {
          const outcome = await adapter.recycleProcess?.(stat.pid, "high_memory_soft", {
            rssBytes,
            force: false,
            detail: stat.busy
              ? "busy root process exceeded soft RSS limit"
              : "process tree exceeded soft RSS limit",
          })
          if (!stat.busy && (outcome === "closed" || outcome === "missing" || outcome === undefined)) item.recycled = true
        }
      }

      let totalRssBytes = 0
      const idleCandidates: Array<{ adapter: AgentAdapter; stat: ManagedProcessStats; rssBytes: number }> = []
      for (const item of tracked) {
        if (item.recycled) continue
        totalRssBytes += item.rssBytes
        const idleMs = currentTime - item.stat.lastActivityAt
        const recentlyActive =
          hostPressure === "normal" &&
          item.stat.activeSessions > 0 &&
          this.globalIdleGraceMs > 0 &&
          idleMs >= 0 &&
          idleMs < this.globalIdleGraceMs
        if (
          !item.stat.busy &&
          !item.stat.draining &&
          !recentlyActive &&
          (hostPressure === "emergency" || (item.stat.reopenable !== false && !item.stat.openWork))
        ) {
          idleCandidates.push({ adapter: item.adapter, stat: item.stat, rssBytes: item.rssBytes })
        }
      }
      const budgetBytes = globalIdleBudgetBytes(hostPressure, this.totalMemoryBytes())
      if (totalRssBytes > budgetBytes && idleCandidates.length > 0) {
        idleCandidates.sort((a, b) => a.stat.lastActivityAt - b.stat.lastActivityAt)
        for (const candidate of idleCandidates) {
          if (this.stopped || totalRssBytes <= budgetBytes) break
          const outcome = await candidate.adapter.recycleProcess?.(
            candidate.stat.pid,
            hostPressure === "emergency" ? "high_memory_hard" : "idle_retired",
            {
              rssBytes: candidate.rssBytes,
              force: false,
              detail: `global RSS exceeded ${hostPressure} idle budget`,
            },
          )
          if (outcome === "closed" || outcome === "missing" || outcome === undefined) {
            totalRssBytes = Math.max(0, totalRssBytes - candidate.rssBytes)
          }
        }
      }
      if (!this.hasExplicitInterval && !this.stopped) {
        const allIdle = tracked.length > 0 && tracked.every((item) => item.recycled || (!item.stat.busy && !item.stat.draining))
        const remainingLive = tracked.some((item) => !item.recycled)
        if (!remainingLive && entries.every((e) => tracked.some((t) => t.stat.pid === e.stat.pid && t.recycled))) {
          this.clearTimer()
        } else {
          this.scheduleNext(allIdle && hostPressure === "normal" && this.hardBreaches.size === 0 ? this.idleIntervalMs : this.intervalMs)
        }
      }
    } finally {
      this.ticking = false
    }
  }
}
