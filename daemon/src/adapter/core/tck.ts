import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PsRow } from "../../perf"
import { ProcessLifecycleLog, ProcessWatchdog } from "../process-supervisor"
import {
  AGENT_BRAND_COLOR_HINTS,
  type AdapterContext,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  type PermissionRequest,
  type ProcessRuntimePolicy,
  type QuestionRequest,
} from "../types"
import type { AgentManifest } from "./manifest"

const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "declined", "cancelled"])
const VALID_AGENT_ID = /^[a-z0-9][a-z0-9-]*$/
const GiB = 1024 ** 3

/** Validate a single-point `AgentManifest` against structural and capability invariants. */
export function validateManifest(manifest: AgentManifest): string[] {
  const issues: string[] = []
  const { spec, command, upgradeRules, dialect } = manifest

  if (!VALID_AGENT_ID.test(spec.id)) issues.push(`invalid spec.id "${spec.id}"`)
  if (!spec.label.trim()) issues.push(`empty spec.label for "${spec.id}"`)
  if (!command.length || !command[0]?.trim()) issues.push(`missing launch command[0] for "${spec.id}"`)
  if (spec.brandColorHint && !AGENT_BRAND_COLOR_HINTS.includes(spec.brandColorHint)) {
    issues.push(`invalid brandColorHint "${spec.brandColorHint}" for "${spec.id}"`)
  }
  const { historyPaging, modesNamedByAgent, modes, permissionModes } = spec.capabilities
  if (historyPaging !== undefined && historyPaging !== "paged" && historyPaging !== "whole") {
    issues.push(`invalid historyPaging "${String(historyPaging)}" for "${spec.id}"`)
  }
  if (modesNamedByAgent !== undefined && typeof modesNamedByAgent !== "boolean") {
    issues.push(`non-boolean modesNamedByAgent for "${spec.id}"`)
  }
  const modeIds = new Set(modes.map((m) => m.id))
  if (permissionModes.length !== modes.length || permissionModes.some((id) => !modeIds.has(id))) {
    issues.push(`permissionModes and modes mismatch for "${spec.id}"`)
  }
  if (upgradeRules) {
    for (const [marker, cmd] of upgradeRules) {
      if (!marker.trim() || !cmd.trim()) issues.push(`empty upgrade rule entry for "${spec.id}"`)
    }
  }
  if (spec.transport === "acp") {
    if (!dialect) issues.push(`missing ACP dialect on manifest "${spec.id}"`)
    if (dialect?.name === "pi-acp-legacy") issues.push(`retired pi-acp-legacy dialect attached to "${spec.id}"`)
  }
  return issues
}

export type TurnRunOptions = Partial<AdapterContext> & {
  permission?: (request: PermissionRequest) => string | null
  question?: (request: QuestionRequest) => Record<string, string> | null
  onEvent?: (event: AgentEvent, act: { abort: () => void; adapter: AgentAdapter }) => void
  timeoutMs?: number
}

export type TurnResult = {
  events: AgentEvent[]
  error?: Error
  ms: number
  nativeId?: string
  texts: string[]
}

/** Run one adapter turn with a bounded wait and extract reply identity + final text blocks. */
export async function runAdapterTurn(
  adapter: AgentAdapter,
  text: string,
  options: TurnRunOptions = {},
): Promise<TurnResult> {
  const { permission, question, onEvent, timeoutMs = 15_000, ...overrides } = options
  const events: AgentEvent[] = []
  const controller = new AbortController()
  const ctx: AdapterContext = {
    sessionId: "tck-session",
    cwd: tmpdir(),
    permissionMode: "ask",
    signal: controller.signal,
    emit: (event) => {
      events.push(event)
      onEvent?.(event, { abort: () => controller.abort(), adapter })
    },
    askPermission: async (request) => permission?.(request) ?? null,
    askQuestion: async (request) => question?.(request) ?? null,
    ...overrides,
  }
  const started = Date.now()
  let error: Error | undefined
  const reply = adapter.reply(text, ctx).catch((caught: Error) => {
    error = caught
  })
  const settled = await Promise.race([reply.then(() => true), Bun.sleep(timeoutMs).then(() => false)])
  if (!settled) throw new Error(`TCK turn timed out after ${timeoutMs}ms; last events: ${JSON.stringify(events.slice(-3))}`)

  const nativeId = events.find((e): e is Extract<AgentEvent, { type: "native" }> => e.type === "native")?.nativeId
  const byId = new Map<string, string>()
  for (const event of events) {
    if (event.type === "text" && !event.notice) byId.set(event.id, event.text)
  }
  return {
    events,
    error,
    ms: Date.now() - started,
    nativeId,
    texts: [...byId.values()].filter((value) => value.trim() !== ""),
  }
}

/** Verify standard turn lifecycle & terminal settlement invariants. */
export function assertTurnSettled(events: AgentEvent[]) {
  const statuses = events.filter((e): e is Extract<AgentEvent, { type: "status" }> => e.type === "status").map((e) => e.status)
  expect(statuses[0]).toBe("running")
  expect(statuses.at(-1)).toBe("idle")

  const tools = new Map<string, string>()
  for (const event of events) if (event.type === "tool") tools.set(event.id, event.status)
  for (const [id, status] of tools) {
    expect({ id, status, settled: TERMINAL_TOOL_STATUSES.has(status) }).toMatchObject({ settled: true })
  }
  const background = events.filter((e): e is Extract<AgentEvent, { type: "background" }> => e.type === "background").at(-1)
  if (background) {
    expect(background.open).toBe(0)
    for (const task of background.tasks) expect(task.status).not.toBe("running")
  }
}

/** Verify follow-up turn reuses session cleanly with zero leaked event IDs from turn 1. */
export async function assertFollowupTurnClean(adapter: AgentAdapter, first: TurnResult, text = "follow-up") {
  const second = await runAdapterTurn(adapter, text, { nativeId: first.nativeId })
  expect(second.error).toBeUndefined()
  expect(second.texts.length).toBeGreaterThan(0)
  const seenFirst = new Set(first.events.flatMap((e) => ("id" in e && typeof e.id === "string" ? [e.id] : [])))
  const leaked = second.events.flatMap((e) => ("id" in e && typeof e.id === "string" && seenFirst.has(e.id) ? [e.id] : []))
  expect(leaked).toEqual([])
  assertTurnSettled(second.events)
  return second
}

/** Verify emitted usage events respect declared `capabilities.usage`. */
export function assertUsageMatchesCapability(usageMode: AgentCapabilities["usage"], events: AgentEvent[]) {
  const usages = events.flatMap((e) => (e.type === "usage" ? [e.usage] : []))
  if (usageMode === "none") {
    expect(usages).toEqual([])
    return
  }
  expect(usages.length).toBeGreaterThan(0)
  const last = usages.at(-1)!
  if (usageMode === "tokens" || usageMode === "both") {
    expect(typeof last.inputTokens === "number" || typeof last.outputTokens === "number").toBe(true)
  }
  if (usageMode === "context" || usageMode === "both") {
    expect(typeof last.contextUsed === "number" && typeof last.contextSize === "number").toBe(true)
  }
}

export type SupervisionAdapterVariant = "v1" | "v2" | "hang_control"

export type SupervisionTckContext = {
  createAdapter(options: {
    variant: SupervisionAdapterVariant
    lifecycleLog: ProcessLifecycleLog
    diskVersion: () => string
    runtimePolicy?: Partial<ProcessRuntimePolicy>
    requestTimeoutMs?: number
  }): AgentAdapter
  upgradeBinary(nextVersion: string): void
  busyTurnPrompt: string
  approveChoice: string
  helloPrompt?: string
  /** If provided (shared pools), runs an out-of-band check after upgrade to trigger drain + fresh spawn. */
  triggerUpgradeCheck?: (adapter: AgentAdapter, cwd: string) => Promise<void>
  warmupControl?: (adapter: AgentAdapter, cwd: string) => Promise<void>
  triggerControlTimeout: (adapter: AgentAdapter, cwd: string) => Promise<void>
  /** True when the transport transparently retries an idempotent control RPC once on a fresh process. */
  controlTimeoutRetriesAutomatically?: boolean
  dispose?: () => Promise<void> | void
}

export type SupervisionTckFactory = (dir: string) => SupervisionTckContext

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`TCK waitUntil timed out after ${timeoutMs}ms`)
    await Bun.sleep(10)
  }
}

/**
 * Capability-driven Process Supervision TCK: executes all 5 Phase 0 runtime supervision invariants against any adapter:
 *   S1. Idle CLI upgrade replacement
 *   S2. Busy CLI upgrade graceful drain without interrupting active turn
 *   S3. Control-plane timeout poisoning (+ bounded 1x auto-retry where supported)
 *   S4. ProcessWatchdog soft/hard RSS policy (never kills active non-stalled turn; reaps idle hard breach)
 *   S5. Idle pool retirement (`processIdleMs`) & zero-leak `dispose()`
 */
export function defineProcessSupervisionTck(name: string, factory: SupervisionTckFactory) {
  describe(`Supervision TCK · ${name}`, () => {
    const withHarness = async (fn: (ctx: SupervisionTckContext, dir: string) => Promise<void>) => {
      const dir = mkdtempSync(join(tmpdir(), `rudder-tck-${name.replace(/[^a-z0-9]/gi, "-").toLowerCase()}-`))
      const ctx = factory(dir)
      const adapters: AgentAdapter[] = []
      const wrapped: SupervisionTckContext = {
        ...ctx,
        createAdapter(opts) {
          const adapter = ctx.createAdapter(opts)
          adapters.push(adapter)
          return adapter
        },
      }
      try {
        await fn(wrapped, dir)
      } finally {
        await Promise.all(adapters.map((adapter) => adapter.dispose?.()))
        await ctx.dispose?.()
        rmSync(dir, { recursive: true, force: true })
      }
    }

    test("S1: replaces an idle process when CLI binary or disk version upgrades", async () => {
      await withHarness(async (h, dir) => {
        let diskVer = "1.0.0"
        const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
        const adapter = h.createAdapter({ variant: "v1", lifecycleLog, diskVersion: () => diskVer })

        const r1 = await runAdapterTurn(adapter, h.helloPrompt ?? "hello", { cwd: dir })
        expect(r1.error).toBeUndefined()
        const pid1 = adapter.processes!()[0]!.pid
        expect(adapter.processStats!().find((p) => p.pid === pid1)?.lastTurnProgress).toMatchObject({ kind: "text", elapsedMs: expect.any(Number) })

        diskVer = "2.0.0"
        h.upgradeBinary(diskVer)

        const r2 = await runAdapterTurn(adapter, h.helloPrompt ?? "hello", { cwd: dir, nativeId: r1.nativeId })
        expect(r2.error).toBeUndefined()
        const pid2 = adapter.processes!()[0]!.pid
        expect(pid2).not.toBe(pid1)
        expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "cli_upgraded" && e.action === "closed")).toBe(true)
      })
    })

    test("S2: drains a busy process on upgrade without interrupting the active turn, then closes when idle", async () => {
      await withHarness(async (h, dir) => {
        let diskVer = "1.0.0"
        const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
        const adapter = h.createAdapter({ variant: "v1", lifecycleLog, diskVersion: () => diskVer })

        let releasePerm!: (choice: string | null) => void
        let busyTurn!: Promise<TurnResult>
        await new Promise<void>((resolve) => {
          busyTurn = runAdapterTurn(adapter, h.busyTurnPrompt, {
            cwd: dir,
            permission: () => {
              resolve()
              return new Promise<string | null>((r) => {
                releasePerm = r
              }) as unknown as string | null
            },
          })
        })
        const pid1 = adapter.processes!()[0]!.pid

        diskVer = "2.0.0"
        h.upgradeBinary(diskVer)

        if (h.triggerUpgradeCheck) {
          await h.triggerUpgradeCheck(adapter, dir)
          const statsDuring = adapter.processStats!()
          expect(statsDuring.some((p) => p.pid !== pid1)).toBe(true)
          expect(statsDuring.find((p) => p.pid === pid1)).toMatchObject({ busy: true, draining: true })
        } else {
          expect(await adapter.recycleProcess!(pid1, "cli_upgraded")).toBe("draining")
          expect(adapter.processStats!().find((p) => p.pid === pid1)).toMatchObject({ busy: true, draining: true })
        }

        releasePerm(h.approveChoice)
        const result = await busyTurn
        expect(result.error).toBeUndefined()
        await waitUntil(() => !adapter.processStats!().some((p) => p.pid === pid1))
        expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "cli_upgraded" && e.action === "closed")).toBe(true)
      })
    })

    test("S3: poisons wedged connection on control timeout and recovers cleanly", async () => {
      await withHarness(async (h, dir) => {
        const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
        const adapter = h.createAdapter({
          variant: "hang_control",
          lifecycleLog,
          diskVersion: () => "1.0.0",
          requestTimeoutMs: 120,
          runtimePolicy: { listTimeoutMs: 120 },
        })

        if (h.warmupControl) await h.warmupControl(adapter, dir)
        else {
          const r1 = await runAdapterTurn(adapter, h.helloPrompt ?? "hello", { cwd: dir })
          expect(r1.error).toBeUndefined()
        }
        const pid1 = adapter.processes!()[0]!.pid

        if (h.controlTimeoutRetriesAutomatically) {
          await h.triggerControlTimeout(adapter, dir)
          const pid2 = adapter.processes!()[0]!.pid
          expect(pid2).not.toBe(pid1)
          expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "control_timeout")).toBe(true)
        } else {
          await expect(h.triggerControlTimeout(adapter, dir)).rejects.toThrow()
          expect(lifecycleLog.recent().some((e) => e.reason === "control_timeout" && e.action === "poisoned")).toBe(true)
          const recovery = await runAdapterTurn(adapter, h.helloPrompt ?? "hello", { cwd: dir })
          expect(recovery.error).toBeUndefined()
        }
      })
    })

    test("S4: ProcessWatchdog soft-drains busy processes without killing active turns and protects quiet over-limit turns", async () => {
      await withHarness(async (h, dir) => {
        const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
        const policy: Partial<ProcessRuntimePolicy> = {
          memorySoftBytes: 2 * GiB,
          memoryHardBytes: 6 * GiB,
          hardBreachSamples: 2,
          silentStallMs: 60_000,
        }
        const adapter = h.createAdapter({
          variant: "v1",
          lifecycleLog,
          diskVersion: () => "1.0.0",
          runtimePolicy: policy,
        })

        let sampledRss = 8 * GiB
        let currentNow = () => Date.now()
        let releasePerm!: (choice: string | null) => void
        let busyTurn!: Promise<TurnResult>
        await new Promise<void>((resolve) => {
          busyTurn = runAdapterTurn(adapter, h.busyTurnPrompt, {
            cwd: dir,
            permission: () => {
              resolve()
              return new Promise<string | null>((r) => {
                releasePerm = r
              }) as unknown as string | null
            },
          })
        })
        const busyPid = adapter.processes!()[0]!.pid

        const sampleFor = (pid: number): PsRow[] => [
          { pid, ppid: 1, rssBytes: sampledRss, cpuPercent: 0, elapsedSec: 10, cpuSec: 0 },
        ]
        const watchdog = new ProcessWatchdog({
          adapters: () => [adapter],
          log: lifecycleLog,
          now: () => currentNow(),
          samplePs: async () => {
            const current = adapter.processes!()[0]?.pid
            return current ? sampleFor(current) : []
          },
        })

        try {
          // 1. Busy & active above hard limit (3 ticks): must drain gently, never force-kill the live turn.
          await watchdog.tick()
          await watchdog.tick()
          await watchdog.tick()
          expect(adapter.processStats!().find((p) => p.pid === busyPid)).toMatchObject({ busy: true, draining: true })
          expect(lifecycleLog.recent().some((e) => e.pid === busyPid && e.reason === "high_memory_soft" && e.action === "draining")).toBe(true)

          releasePerm(h.approveChoice)
          const busyResult = await busyTurn
          expect(busyResult.error).toBeUndefined()
          await waitUntil(() => !adapter.processes!().some((p) => p.pid === busyPid))

          // 2. Idle process exceeding soft RSS limit is closed cleanly on a single tick.
          const idleTurn = await runAdapterTurn(adapter, h.helloPrompt ?? "hello", { cwd: dir })
          expect(idleTurn.error).toBeUndefined()
          const idlePid = adapter.processes!()[0]!.pid
          sampledRss = 3 * GiB
          await watchdog.tick()
          await waitUntil(() => adapter.processes!().length === 0)
          expect(lifecycleLog.recent().some((e) => e.pid === idlePid && e.reason === "high_memory_soft" && e.action === "closed")).toBe(true)

          // 3. A silent approval wait is still active above the hard limit.
          let stalledTurn!: Promise<TurnResult>
          await new Promise<void>((resolve) => {
            stalledTurn = runAdapterTurn(adapter, h.busyTurnPrompt, {
              cwd: dir,
              permission: () => {
                resolve()
                return new Promise<string | null>((r) => { releasePerm = r }) as unknown as string | null
              },
            })
          })
          const stalledPid = adapter.processes!()[0]!.pid
          sampledRss = 8 * GiB
          currentNow = () => Date.now() + 120_000
          await watchdog.tick()
          await watchdog.tick()
          expect(adapter.processStats!().find((p) => p.pid === stalledPid)).toMatchObject({ busy: true, draining: true })
          releasePerm(h.approveChoice)
          expect((await stalledTurn).error).toBeUndefined()
          await waitUntil(() => !adapter.processes!().some((p) => p.pid === stalledPid))
        } finally {
          watchdog.stop()
        }
      })
    })

    test("S5: retires idle processes after processIdleMs and leaks zero processes on dispose()", async () => {
      await withHarness(async (h, dir) => {
        const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
        const adapter = h.createAdapter({
          variant: "v1",
          lifecycleLog,
          diskVersion: () => "1.0.0",
          runtimePolicy: { processIdleMs: 60 },
        })

        const first = await runAdapterTurn(adapter, h.helloPrompt ?? "hello", { cwd: dir })
        expect(first.error).toBeUndefined()
        const pid1 = adapter.processes!()[0]!.pid
        await waitUntil(() => adapter.processes!().length === 0)
        expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "idle_retired" && e.action === "closed")).toBe(true)

        const second = await runAdapterTurn(adapter, h.helloPrompt ?? "hello", { cwd: dir })
        expect(second.error).toBeUndefined()
        expect(adapter.processes!().length).toBeGreaterThan(0)
        await adapter.dispose?.()
        expect(adapter.processes!()).toEqual([])
      })
    })
  })
}
