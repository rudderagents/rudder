// What a session really runs with (#3, 2026-12-13). The protocol carries the user's choice in `model` / `effort`
// ('' = follow the agent's default); this module is the one place that turns the agent's own reports, its config and
// its model list into `resolved` on session rows and `effective` on models.list. Priority per field:
// the agent's report (fresh for the current choice) > the user's choice > the agent's config > the model list.
import { stat } from "node:fs/promises"
import type { AgentAdapter, AgentEvent, AgentModel, EffectiveReport } from "../adapter/types"
import type { SessionRow } from "../store"
import type { SessionServiceHost } from "./service-types"

export type EffectiveSource = "session" | "agent" | "config" | "catalog"
export type ResolvedModel = { id: string; label: string }
/** `source`: the weakest source among the fields present, so "catalog" means at least one field is the list's guess. */
export type ResolvedSettings = { model?: ResolvedModel; effort?: string; source: EffectiveSource; at: number }
/** models.list `effective`: what a new session in that folder runs with when model and effort are left unset. */
export type EffectiveDefault = { model?: ResolvedModel; effort?: string; source: Exclude<EffectiveSource, "session"> }

/** sessions.effective_settings: the agent's last report, valid only while agent and choice are still the same. */
export type StoredEffective = {
  agent: string
  choice: { model: string; effort: string }
  model?: string
  label?: string
  effort?: string
  at: number
}

const STRENGTH: readonly EffectiveSource[] = ["agent", "session", "config", "catalog"]
/** models.list waits this long for a first config read (a Claude probe starts a CLI); a slower one lands in the cache. */
export const EFFECTIVE_WAIT_MS = 300
/** A cached config answer is read again after this long even when no config file changed (env, CLI upgrade). */
const EFFECTIVE_TTL_MS = 10 * 60_000
const EFFECTIVE_EMPTY_TTL_MS = 60_000

function weakest(sources: EffectiveSource[]): EffectiveSource {
  return sources.reduce((worst, source) => (STRENGTH.indexOf(source) > STRENGTH.indexOf(worst) ? source : worst), sources[0] ?? "catalog")
}

export function catalogLabel(catalog: AgentModel[] | undefined, id: string): string | undefined {
  return catalog?.find((model) => model.id === id)?.label
}

export function parseStored(raw: string | null | undefined): StoredEffective | undefined {
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as StoredEffective
    if (typeof value?.agent !== "string" || typeof value.choice?.model !== "string" || typeof value.choice.effort !== "string") return undefined
    return value
  } catch {
    return undefined
  }
}

/** The single resolution rule. Pure: the same inputs always give the same answer. */
export function resolveEffective(input: {
  agent: string
  choice: { model: string; effort: string }
  observed?: StoredEffective
  fallback?: EffectiveDefault
  catalog?: AgentModel[]
  at: number
}): ResolvedSettings | undefined {
  const { agent, choice, observed, fallback, catalog } = input
  const fresh = observed && observed.agent === agent && observed.choice.model === choice.model && observed.choice.effort === choice.effort
    ? observed : undefined
  let model: ResolvedModel | undefined
  let modelSource: EffectiveSource | undefined
  if (fresh?.model) {
    model = { id: fresh.model, label: fresh.label ?? catalogLabel(catalog, fresh.model) ?? fresh.model }
    modelSource = "agent"
  } else if (choice.model) {
    model = { id: choice.model, label: catalogLabel(catalog, choice.model) ?? choice.model }
    modelSource = "session"
  } else if (fallback?.model) {
    model = fallback.model
    modelSource = fallback.source
  }
  let effort: string | undefined
  let effortSource: EffectiveSource | undefined
  if (fresh?.effort) {
    effort = fresh.effort
    effortSource = "agent"
  } else if (choice.effort) {
    effort = choice.effort
    effortSource = "session"
  } else if (fallback?.effort && modelSource === fallback.source && model?.id === fallback.model?.id) {
    effort = fallback.effort
    effortSource = fallback.source
  } else if (model) {
    const listed = catalog?.find((entry) => entry.id === model.id)?.defaultEffort
    if (listed) {
      effort = listed
      effortSource = "catalog"
    }
  }
  if (!model && !effort) return undefined
  const sources = [modelSource, effortSource].filter((source): source is EffectiveSource => source !== undefined)
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), source: weakest(sources), at: fresh?.at ?? input.at }
}

/** The list's own default: the model marked isDefault and its defaultEffort. */
export function catalogDefault(models: AgentModel[] | undefined, source: EffectiveDefault["source"]): EffectiveDefault | undefined {
  const model = models?.find((entry) => entry.isDefault)
  if (!model) return undefined
  return { model: { id: model.id, label: model.label }, ...(model.defaultEffort ? { effort: model.defaultEffort } : {}), source }
}

/** A config report filled in from the list where it is silent. The config wins every field it names. */
export function mergeDefault(report: EffectiveReport | undefined, listed: AgentModel[] | undefined, listSource: EffectiveDefault["source"]): EffectiveDefault | undefined {
  const fromList = catalogDefault(listed, listSource)
  if (!report || (!report.model && !report.effort)) return fromList
  const sources: EffectiveSource[] = []
  let model: ResolvedModel | undefined
  if (report.model) {
    model = { id: report.model, label: report.modelLabel ?? catalogLabel(listed, report.model) ?? report.model }
    sources.push(report.source)
  } else if (fromList?.model) {
    model = fromList.model
    sources.push(fromList.source)
  }
  let effort = report.effort
  if (effort) sources.push(report.source)
  else if (model) {
    effort = report.model ? listed?.find((entry) => entry.id === model.id)?.defaultEffort : fromList?.effort
    if (effort) sources.push(report.model ? "catalog" : (fromList?.source ?? "catalog"))
  }
  if (!model && !effort) return undefined
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), source: weakest(sources) as EffectiveDefault["source"] }
}

// Stale-while-revalidate (review M2): a known answer is returned at once and re-read in the background when its
// config changed or it aged out; only a folder never read waits, and at most EFFECTIVE_WAIT_MS.
type CacheEntry = {
  stamp: string
  at: number
  settled: boolean
  value: EffectiveReport | undefined
  pending?: Promise<EffectiveReport | undefined>
  // The last read failed (a Claude probe that never answered can take 20 s): not tried again for a minute (review N2).
  failedAt?: number
}
const MAX_CONFIG_CACHE_ENTRIES = 256
const configCache = new WeakMap<AgentAdapter, Map<string, CacheEntry>>()
const inFlightStamps = new Map<string, Promise<string>>()

function touchConfigEntry(byCwd: Map<string, CacheEntry>, cwd: string, entry: CacheEntry) {
  byCwd.delete(cwd)
  byCwd.set(cwd, entry)
  if (byCwd.size > MAX_CONFIG_CACHE_ENTRIES) {
    const oldest = byCwd.keys().next().value
    if (oldest !== undefined) byCwd.delete(oldest)
  }
}

function configStamp(paths: string[]): Promise<string> {
  if (paths.length === 0) return Promise.resolve("")
  const key = paths.join("\0")
  const pending = inFlightStamps.get(key)
  if (pending) return pending
  const work = Promise.all(
    paths.map((path) => stat(path).then((s) => String(s.mtimeMs), () => "-")),
  )
    .then((parts) => parts.join("|"))
    .finally(() => {
      if (inFlightStamps.get(key) === work) inFlightStamps.delete(key)
    })
  inFlightStamps.set(key, work)
  return work
}

function fresh(entry: CacheEntry, stamp: string, now: number): boolean {
  if (entry.failedAt !== undefined && entry.stamp === stamp && now - entry.failedAt < EFFECTIVE_EMPTY_TTL_MS) return true
  // Nothing to say (CLI missing, older CLI, no config) is asked again sooner than a real answer.
  const ttl = entry.value ? EFFECTIVE_TTL_MS : EFFECTIVE_EMPTY_TTL_MS
  return entry.settled && entry.stamp === stamp && now - entry.at < ttl
}

/** Starts (or joins) a read of adapter.effectiveSettings for `cwd`. A failed read keeps the previous answer. */
function refresh(adapter: AgentAdapter, byCwd: Map<string, CacheEntry>, cwd: string, stamp: string, now: number): Promise<EffectiveReport | undefined> {
  const entry = byCwd.get(cwd) ?? { stamp, at: now, settled: false, value: undefined }
  touchConfigEntry(byCwd, cwd, entry)
  if (entry.pending) return entry.pending
  const read = adapter.effectiveSettings!({ cwd }).then(
    (value) => {
      Object.assign(entry, { stamp, at: Date.now(), settled: true, value, failedAt: undefined })
      return value
    },
    (error: unknown) => {
      console.warn(`rudderd: ${adapter.spec.id} effective settings for ${cwd} unavailable: ${error instanceof Error ? error.message : String(error)}`)
      // The previous answer (if any) stays; nothing is read again for a minute.
      Object.assign(entry, { stamp, settled: true, failedAt: Date.now() })
      return entry.value
    },
  ).finally(() => {
    entry.pending = undefined
  })
  entry.pending = read
  return read
}

/** Evicts cached `effectiveSettings` entries for `adapter` (e.g. after its CLI upgrades). */
export function invalidateEffectiveCache(adapter: AgentAdapter) {
  configCache.delete(adapter)
}

/** adapter.effectiveSettings for `cwd`: the cached answer when fresh, else a new read (joined when one runs). */
export async function configuredDefault(adapter: AgentAdapter, cwd: string, now = Date.now()): Promise<EffectiveReport | undefined> {
  if (!adapter.effectiveSettings) return undefined
  const stamp = await configStamp(adapter.effectiveConfigPaths?.(cwd) ?? [])
  const byCwd = configCache.get(adapter) ?? new Map<string, CacheEntry>()
  configCache.set(adapter, byCwd)
  const hit = byCwd.get(cwd)
  if (hit && fresh(hit, stamp, now)) {
    touchConfigEntry(byCwd, cwd, hit)
    return hit.value
  }
  return refresh(adapter, byCwd, cwd, stamp, now)
}

/** models.list `effective` for (agent, cwd): a known answer at once (refreshed behind), a first read for at most waitMs. */
export async function effectiveDefault(adapter: AgentAdapter, cwd: string, listed: AgentModel[] | undefined, waitMs = EFFECTIVE_WAIT_MS): Promise<EffectiveDefault | undefined> {
  const listSource = adapter.catalogDefaultSource ?? "catalog"
  if (!adapter.effectiveSettings) return mergeDefault(undefined, listed, listSource)
  const now = Date.now()
  const stamp = await configStamp(adapter.effectiveConfigPaths?.(cwd) ?? [])
  const byCwd = configCache.get(adapter) ?? new Map<string, CacheEntry>()
  configCache.set(adapter, byCwd)
  const hit = byCwd.get(cwd)
  if (hit?.settled) {
    touchConfigEntry(byCwd, cwd, hit)
    if (!fresh(hit, stamp, now)) void refresh(adapter, byCwd, cwd, stamp, now)
    return mergeDefault(hit.value, listed, listSource)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const report = await Promise.race([
    refresh(adapter, byCwd, cwd, stamp, now),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), waitMs)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
  return mergeDefault(report, listed, listSource)
}

/** An adapter's `effective` event: kept with the choice it was heard under, published with the session row. */
export function recordEffective(host: SessionServiceHost, sessionId: string, event: Extract<AgentEvent, { type: "effective" }>) {
  const session = host.store.getSession(sessionId)
  if (!session || (!event.model && !event.effort)) return
  // The turn's own choice when the daemon stamped it (review L1); a report heard under an older choice is then stale.
  const agent = event.choice?.agent ?? session.agent
  const choice = event.choice ? { model: event.choice.model, effort: event.choice.effort } : { model: session.model, effort: session.effort }
  const prior = parseStored(session.effective_settings)
  const same = prior && prior.agent === agent && prior.choice.model === choice.model && prior.choice.effort === choice.effort
    ? prior : undefined
  const model = event.model ?? same?.model
  const label = event.model
    ? (event.modelLabel ?? catalogLabel(host.modelCatalogs.get(agent)?.models, event.model))
    : same?.label
  const effort = event.effort ?? same?.effort
  const next: StoredEffective = {
    agent,
    choice,
    ...(model ? { model } : {}),
    ...(label && label !== model ? { label } : {}),
    ...(effort ? { effort } : {}),
    at: Date.now(),
  }
  if (same && same.model === next.model && same.label === next.label && same.effort === next.effort) return
  if (host.store.setEffectiveSettings(sessionId, JSON.stringify(next))) host.notifySession(sessionId)
}

/** `resolved` for a session row. Uses only what this row and the in-memory list know, so presenting stays cheap. */
export function sessionResolved(host: Pick<SessionServiceHost, "modelCatalogs">, row: SessionRow): ResolvedSettings | undefined {
  const observed = parseStored(row.effective_settings)
  return resolveEffective({
    agent: row.agent,
    choice: { model: row.model, effort: row.effort },
    observed,
    catalog: host.modelCatalogs.get(row.agent)?.models,
    at: row.updated_at,
  })
}
