import {
  LAST_QUOTA_KEY,
  MODEL_LIST_TTL_MS,
  QUOTA_COLD_WAIT_MS,
  QUOTA_HARD_TIMEOUT_MS,
  QUOTA_STALE_MS,
  STATIC_MODELS,
  type AgentQuotaEntry,
  type QuotaLimitsResponse,
  type SessionServiceHost,
  isDirectory,
} from "./service-types"
import { effectiveDefault, invalidateEffectiveCache } from "./effective-settings"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { mergeAgentCommands } from "../commands"
import { AgentError, unavailableCode } from "../adapter/agent-error"
import { AUTH_BACKOFF_MS, classifyQuotaError, QuotaReadError, TRANSIENT_BACKOFF_MS } from "../adapter/acp/quota"
import { compareVersions } from "../adapter/version"
import { phoneCopy } from "../phone-copy"
import { capabilityModes, modesForAutoApproval } from "../adapter/modes"
import {
  BackgroundListSkipped,
  type AgentAdapter,
  type AgentCommand,
  type AgentModel,
  type AgentQuota,
  type Availability,
  type PermissionModeInfo,
  type QuotaReadOptions,
  type RudderPermissionMode,
} from "../adapter/types"
import { eventFrame } from "../protocol"
import { resolveSafeAsync, WORKSPACE_ROOT } from "../workspace"

/**
 * Probes every agent again (each adapter caches its own answer, see `cachedDetect`) and broadcasts `agents.upsert`
 * when the list differs from what the last hello or upsert said. Concurrent calls share one run. Started at launch
 * so the first hello finds answers, and after each hello so a stale one corrects itself.
 */
export function refreshAgents(this: SessionServiceHost): Promise<void> {
  this.agentRefresh ??= (async () => {
    try {
      const agents = await this.agentList()
      const key = JSON.stringify(agents)
      if (this.publishedAgents !== undefined && key !== this.publishedAgents) {
        this.broadcast(eventFrame("agents.upsert", { agents }))
      }
      this.publishedAgents = key
    } catch (error) {
      console.warn(`rudderd: agent refresh failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.agentRefresh = undefined
    }
  })()
  return this.agentRefresh
}

/** Cached reads prefer the last probe or an explicitly provided fast presence check. */
export async function agentList(this: SessionServiceHost, cache?: "prefer-cache" | "cache-only") {
  const rows = await Promise.all(
    this.adapters.list().map(async (adapter) => {
      const version = this.noteAgentVersion(adapter)
      const known = cache
        ? (this.knownAvailability.get(adapter.spec.id) ?? adapter.initialAvailability?.())
        : undefined
      if (cache === "cache-only" && adapter.detect && !known) return undefined
      const availability = known ? this.versionGate(adapter, known) : await this.availability(adapter)
      const live = adapter.listPermissionModes?.()
      // A live list replaces the static one. Auto-approval also replaces it when there is no live list,
      // so a static "ask" is never published. Other agents keep the spec object untouched (hello equality).
      const replaceModes = Boolean(adapter.spec.capabilities.autoApproval) || Boolean(live?.length)
      return {
        id: adapter.spec.id,
        label: adapter.spec.label,
        transport: adapter.spec.transport,
        experimental: adapter.spec.experimental,
        available: availability.available,
        unavailableReason: availability.available ? undefined : availability.reason,
        // r48: lets the phone word the reason in its own language (not_installed · auth_required · failed).
        unavailableCode: availability.available ? undefined : (availability.code ?? unavailableCode(availability.reason)),
        // The reason as a code with its arguments, worded by the phone in its own language (phone-copy.ts).
        ...(!availability.available && availability.reasonCopy ? { unavailableCopy: availability.reasonCopy } : {}),
        // v83: the phone words 「需 x.y+」 and shows the upgrade command (only sent when the install is known).
        ...(adapter.spec.minimumVersion ? { minimumVersion: adapter.spec.minimumVersion } : {}),
        ...(availability.upgradeCommand ? { upgradeCommand: availability.upgradeCommand } : {}),
        // v71: the agent's own settings pin its permission mode (Grok always-approve); the phone shows it as such.
        ...(availability.permissionLock ? { permissionLock: availability.permissionLock } : {}),
        ...(adapter.spec.monogram ? { monogram: adapter.spec.monogram } : {}),
        ...(adapter.spec.brandColorHint ? { brandColorHint: adapter.spec.brandColorHint } : {}),
        capabilities: replaceModes
          ? { ...adapter.spec.capabilities, ...capabilityModes(this.publishedModeInfos(adapter)) }
          : adapter.spec.capabilities,
        ...(version ? { version } : {}),
      }
    }),
  )
  // A models reply must not replace the client's directory with a partial list.
  return rows.every((row) => row !== undefined) ? rows : []
}

const catalogEpochs = new WeakMap<SessionServiceHost, Map<string, number>>()

function currentCatalogEpoch(host: SessionServiceHost, agent: string): number {
  return catalogEpochs.get(host)?.get(agent) ?? 0
}

function bumpCatalogEpoch(host: SessionServiceHost, agent: string): number {
  let byAgent = catalogEpochs.get(host)
  if (!byAgent) {
    byAgent = new Map()
    catalogEpochs.set(host, byAgent)
  }
  const next = (byAgent.get(agent) ?? 0) + 1
  byAgent.set(agent, next)
  return next
}

// Starts adapter.version() and returns only a value that has already settled: the first hello does not wait for
// the probe. The registry probes again after an upgrade replaced the binary; a changed answer is published.
export function noteAgentVersion(this: SessionServiceHost, adapter: AgentAdapter): string | undefined {
  const id = adapter.spec.id
  const probe = adapter.version?.()
  if (probe && this.versionProbes.get(id) !== probe) {
    this.versionProbes.set(id, probe)
    probe.then(
      (value) => {
        if (this.versionProbes.get(id) !== probe) return
        const before = this.agentVersions.get(id)
        if (value) this.agentVersions.set(id, value)
        else this.agentVersions.delete(id)
        if (before !== undefined && value && before !== value) {
          // Keep persisted `model_catalog:<id>` as offline/empty fallback; drop live caches and adapter state so the upgraded CLI is re-read.
          bumpCatalogEpoch(this, id)
          this.modelCatalogs.delete(id)
          this.modelCatalogFlights.delete(id)
          invalidateEffectiveCache(adapter)
          clearEffortRefused(this, id)
          adapter.forgetDetect?.()
        }
        if (before !== value) void this.refreshAgents()
      },
      () => {},
    )
  }
  return this.agentVersions.get(id)
}

/** The version this turn is gated on: waits for the probe (cached per binary), unlike hello. */
export async function settledAgentVersion(this: SessionServiceHost, adapter: AgentAdapter): Promise<void> {
  // Only a version gate needs the answer; other agents start without an extra await.
  if (!adapter.spec.minimumVersion) return
  this.noteAgentVersion(adapter)
  await this.versionProbes.get(adapter.spec.id)?.catch(() => undefined)
}

// v83: installed and signed in but older than the spec's minimum counts as unavailable, with an upgrade command.
export function versionGate(this: SessionServiceHost, adapter: AgentAdapter, availability: Availability): Availability {
  const minimum = adapter.spec.minimumVersion
  const version = this.agentVersions.get(adapter.spec.id)
  if (!availability.available || !minimum || !version || compareVersions(version, minimum) >= 0) return availability
  const upgradeCommand = adapter.upgradeCommand?.()
  const reason = phoneCopy.agentOutdated(adapter.spec.label, version, minimum)
  return {
    available: false,
    reason: reason.text,
    reasonCopy: reason,
    code: "outdated",
    ...(upgradeCommand ? { upgradeCommand } : {}),
  }
}

/** Drops the session's agent's cached detect answer and probes again, so the list stops calling it available. */
export function forgetAvailability(this: SessionServiceHost, sessionId: string) {
  const agent = this.store.getSession(sessionId)?.agent
  const adapter = agent ? this.adapters.get(agent) : undefined
  if (!adapter?.forgetDetect) return
  adapter.forgetDetect()
  this.knownAvailability.delete(adapter.spec.id)
  void this.refreshAgents()
}

export async function availability(this: SessionServiceHost, adapter: AgentAdapter): Promise<Availability> {
  if (!adapter.detect) return this.versionGate(adapter, { available: true })
  let result: Availability
  try {
    result = await adapter.detect()
  } catch (error) {
    result = { available: false, reason: error instanceof Error ? error.message : String(error) }
  }
  this.knownAvailability.set(adapter.spec.id, result)
  return this.versionGate(adapter, result)
}

const COMMAND_CATALOG_MAX_ITEMS = 512
const COMMAND_CATALOG_MAX_DESC = 256
const COMMAND_CATALOG_MAX_BYTES = 256 * 1024

function sanitizeCatalogCommands(commands: readonly AgentCommand[]): AgentCommand[] {
  const seen = new Set<string>()
  const bounded: AgentCommand[] = []
  for (const command of commands) {
    if (bounded.length >= COMMAND_CATALOG_MAX_ITEMS) break
    if (!command || typeof command.name !== "string" || !command.name || typeof command.insert !== "string" || !command.insert) continue
    if (seen.has(command.name)) continue
    seen.add(command.name)
    const kind: AgentCommand["kind"] = command.kind === "skill" ? "skill" : "command"
    const rawSource = typeof command.source === "string" ? command.source : "agent"
    const source =
      rawSource === "project" || rawSource === "user" || (rawSource.startsWith("plugin:") && rawSource.length > "plugin:".length)
        ? rawSource
        : "agent"
    const description =
      typeof command.description === "string" && command.description
        ? command.description.slice(0, COMMAND_CATALOG_MAX_DESC)
        : undefined
    bounded.push({
      name: command.name,
      insert: command.insert,
      kind,
      source,
      ...(description ? { description } : {}),
    })
  }
  return bounded
}

function serializeCommandCatalog(commands: readonly AgentCommand[], cwd?: string): string | undefined {
  const normalizedCwd = cwd?.trim() ? resolve(cwd) : undefined
  const bounded = sanitizeCatalogCommands(commands)
  if (bounded.length === 0) return undefined
  const encode = (items: AgentCommand[]) =>
    JSON.stringify(normalizedCwd ? { cwd: normalizedCwd, commands: items } : { commands: items })
  let encoded = encode(bounded)
  if (Buffer.byteLength(encoded, "utf8") > COMMAND_CATALOG_MAX_BYTES) {
    const trimmed = bounded.map(({ description: _drop, ...rest }) => rest)
    while (trimmed.length > 0) {
      encoded = encode(trimmed)
      if (Buffer.byteLength(encoded, "utf8") <= COMMAND_CATALOG_MAX_BYTES) break
      trimmed.length = Math.floor(trimmed.length / 2)
    }
    if (trimmed.length === 0) return undefined
  }
  return encoded
}

/** Persists an ACP agent's latest `available_commands_update` snapshot so draft pickers work across restarts. */
export function saveCommandCatalog(this: SessionServiceHost, agent: string, commands: AgentCommand[], cwd?: string) {
  if (!commands.length) return
  const value = serializeCommandCatalog(commands, cwd)
  if (!value) return
  const key = `command_catalog:${agent}`
  if (this.store.getMeta(key) !== value) this.store.setMeta(key, value)
}

/** Restores the persisted ACP command snapshot for `agent`, stripping `project` entries when `cwd` differs. */
export function savedCommandCatalog(this: SessionServiceHost, agent: string, cwd?: string): AgentCommand[] | undefined {
  try {
    const raw = this.store.getMeta(`command_catalog:${agent}`)
    if (!raw) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const record = parsed as { cwd?: unknown; commands?: unknown }
    if (!Array.isArray(record.commands)) return undefined
    const requestedCwd = cwd?.trim() ? resolve(cwd) : undefined
    const storedCwd = typeof record.cwd === "string" && record.cwd.trim() ? resolve(record.cwd) : undefined
    const sameCwd = requestedCwd !== undefined && storedCwd !== undefined && requestedCwd === storedCwd
    const sanitized = sanitizeCatalogCommands(record.commands as AgentCommand[])
    const filtered = sameCwd ? sanitized : sanitized.filter((cmd) => cmd.source !== "project")
    return filtered.length > 0 ? filtered : undefined
  } catch {
    return undefined
  }
}

/** The composer's `/` list for a session: its agent's skills and commands in the session's folder. Without a session,
 *  `draft` names the agent and folder a phone's draft page will create in (v261 3161): the agent lists for that folder
 *  without a native session, falling back to persisted ACP command snapshots when no live session exists. */
export async function listCommands(this: SessionServiceHost, sessionId: string, draft?: { agent: string; cwd: string }) {
  if (!sessionId && draft) {
    const adapter = this.adapters.get(draft.agent)
    if (!adapter || adapter.spec.id !== draft.agent) throw Object.assign(new Error("agent not found"), { code: "not_found" })
    const workspaceRoot = this.hooks.workspaceRoot ?? WORKSPACE_ROOT
    const cwd = draft.cwd.trim() ? await resolveSafeAsync(draft.cwd, workspaceRoot) : workspaceRoot
    if (!(await isDirectory(cwd))) throw Object.assign(new Error(`folder not found: ${cwd}`), { code: "not_found" })
    const commands = await adapter.listCommands?.(cwd, undefined, {
      sessionId: "",
      permissionMode: this.modeForLaunch(draft.agent, "ask").mode,
    })
    if (adapter.spec.transport === "acp") {
      const saved = this.savedCommandCatalog(draft.agent, cwd)
      if (commands !== undefined) {
        return { commands: saved ? mergeAgentCommands(commands, saved, { dropSecondaryProject: true }) : commands }
      }
      if (saved !== undefined) return { commands: saved }
      return { commands: [], ready: false }
    }
    return { commands: commands ?? [] }
  }
  const session = this.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const adapter = this.adapters.get(session.agent)
  const cwd = session.cwd || WORKSPACE_ROOT
  const commands = await adapter?.listCommands?.(cwd, session.native_id ?? undefined, {
    sessionId,
    permissionMode: this.modeForLaunch(session.agent, session.permission_mode || "ask").mode,
  })
  if (adapter?.spec.transport === "acp" && commands === undefined) {
    const saved = this.savedCommandCatalog(session.agent, cwd)
    if (saved !== undefined) return { commands: saved }
    return { commands: [], ready: false }
  }
  return { commands: commands ?? [] }
}

// One listing per agent at a time. A non-empty answer is reused for a minute, so session.create's window check
// joins the sheet's models.list instead of starting another.
export function agentModels(this: SessionServiceHost, agent: string, force = false): Promise<AgentModel[] | undefined> {
  const adapter = this.adapters.get(agent)
  if (!adapter?.listModels) return Promise.resolve(undefined)
  if (!force) {
    const cached = this.modelCatalogs.get(agent)
    if (cached && Date.now() - cached.at < MODEL_LIST_TTL_MS) return Promise.resolve(cached.models)
    const flight = this.modelCatalogFlights.get(agent)
    if (flight) return flight
  }
  const epoch = force ? bumpCatalogEpoch(this, agent) : currentCatalogEpoch(this, agent)
  const fallback = (): AgentModel[] | undefined => {
    const stale = this.modelCatalogs.get(agent)?.models
    if (stale?.length) return stale
    const saved = this.savedModelCatalog(agent)
    return saved.length ? saved : undefined
  }
  const pending = adapter.listModels().then(
    (models) => {
      const clean = adapter.sanitizeSavedCatalog ? adapter.sanitizeSavedCatalog(models) : models
      if (clean.length > 0) {
        if (currentCatalogEpoch(this, agent) === epoch) {
          this.modelCatalogs.set(agent, { at: Date.now(), models: clean })
          this.saveModelCatalog(agent, clean)
        }
        return clean
      }
      // Keep authoritative empty results (e.g. zero connected providers) instead of serving stale SQLite snapshots.
      if (adapter.emptyCatalogIsAuthoritative && models.length === 0) return []
      return fallback() ?? []
    },
    (error: unknown) => {
      if (error instanceof AgentError && error.info.code === "auth_required") throw error
      const recovered = fallback()
      if (recovered) {
        console.warn(`rudderd: ${agent} listModels failed; serving cached catalog: ${error instanceof Error ? error.message : String(error)}`)
        return recovered
      }
      throw error
    },
  )
  this.modelCatalogFlights.set(agent, pending)
  // The caller awaits `pending`. This chain only drops the flight, and must not surface the same rejection again.
  void pending.finally(() => {
    if (this.modelCatalogFlights.get(agent) === pending) this.modelCatalogFlights.delete(agent)
  }).catch(() => undefined)
  return pending
}

// These agents name their models only when a session opens. The list real sessions got is kept across restarts, so
// showing it again needs no new session.
export function saveModelCatalog(this: SessionServiceHost, agent: string, models: AgentModel[]) {
  const adapter = this.adapters.get(agent)
  const clean = adapter?.sanitizeSavedCatalog ? adapter.sanitizeSavedCatalog(models) : models
  if (clean.length === 0) return
  const key = `model_catalog:${agent}`
  const value = JSON.stringify(clean)
  if (this.store.getMeta(key) !== value) this.store.setMeta(key, value)
}

export function savedModelCatalog(this: SessionServiceHost, agent: string): AgentModel[] {
  try {
    const saved: unknown = JSON.parse(this.store.getMeta(`model_catalog:${agent}`) ?? "[]")
    if (!Array.isArray(saved)) return []
    const models = saved as AgentModel[]
    const adapter = this.adapters.get(agent)
    return adapter?.sanitizeSavedCatalog ? adapter.sanitizeSavedCatalog(models) : models
  } catch {
    return []
  }
}

export function modelDraftKey(this: SessionServiceHost, draft: unknown, deviceKey: string | undefined, agent: string, cwd: string) {
  if (typeof draft !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(draft) || !deviceKey) {
    throw Object.assign(new Error("A model draft requires a UUID and a paired device"), { code: "invalid" })
  }
  return `model_draft:${createHash("sha256").update(JSON.stringify([deviceKey, draft.toLowerCase(), agent, cwd])).digest("hex")}`
}

/** Moves the native session of a draft nobody created from onto `key`, so an abandoned sheet leaves at most one behind. */
export function adoptIdleDraft(this: SessionServiceHost, key: string, idleKey: string): string | null {
  const idle = this.store.getMeta(idleKey)
  const saved = idle && idle !== key && !this.modelDraftFlights.has(idle) ? this.store.getMeta(idle) : null
  const adopted = saved?.startsWith("{") ? saved : null
  if (idle && adopted) {
    this.store.deleteMeta(idle)
    this.store.setMeta(key, adopted)
  }
  this.store.setMeta(idleKey, key)
  return adopted
}

export function prepareDraftModels(this: SessionServiceHost, key: string, idleKey: string, adapter: AgentAdapter, cwd: string, permissionMode: RudderPermissionMode) {
  const pending = this.modelDraftFlights.get(key)
  if (pending) return pending
  const own = this.store.getMeta(key)
  const adopted = own || !adapter.prepareModels ? null : this.adoptIdleDraft(key, idleKey)
  const saved = own ?? adopted
  if (saved === "pending" || saved === "used") {
    throw Object.assign(new Error("The model draft could not be reopened. Start a new draft."), { code: "conflict" })
  }
  if (!adapter.prepareModels) return this.agentModels(adapter.spec.id)
  let draft: { sessionId: string; nativeId?: string } = saved ? JSON.parse(saved) : { sessionId: crypto.randomUUID() }
  const prepare = adapter.prepareModels.bind(adapter)
  const result = (async () => {
    const epoch = currentCatalogEpoch(this, adapter.spec.id)
    if (!saved) this.store.setMeta(key, "pending")
    try {
      const open = () => prepare({ ...draft, cwd, permissionMode, requireNativeSession: !!draft.nativeId })
      const prepared = await open().catch((error) => {
        if (!adopted || (error instanceof AgentError && error.info.code === "auth_required")) throw error
        // The agent no longer has the left-over session: this draft gets its own.
        draft = { sessionId: crypto.randomUUID() }
        this.store.setMeta(key, "pending")
        return open()
      })
      this.store.setMeta(key, JSON.stringify({ sessionId: draft.sessionId, nativeId: prepared.nativeId }))
      const clean = adapter.sanitizeSavedCatalog ? adapter.sanitizeSavedCatalog(prepared.models) : prepared.models
      if (clean.length > 0) {
        if (currentCatalogEpoch(this, adapter.spec.id) === epoch) {
          this.modelCatalogs.set(adapter.spec.id, { at: Date.now(), models: clean })
          this.saveModelCatalog(adapter.spec.id, clean)
        }
        return clean
      }
      return this.savedModelCatalog(adapter.spec.id)
    } catch (error) {
      if (!saved && error instanceof AgentError && error.info.code === "auth_required") {
        this.store.deleteMeta(key)
        adapter.forgetDetect?.()
      }
      throw error
    }
  })().finally(() => this.modelDraftFlights.delete(key))
  this.modelDraftFlights.set(key, result)
  return result
}

export async function listModels(this: SessionServiceHost, params: Record<string, unknown>, deviceKey?: string) {
  const agentId = typeof params.agent === "string" && params.agent ? params.agent : undefined
  if (!agentId) return { models: STATIC_MODELS, agents: await this.agentList() }
  const adapter = this.adapters.get(agentId)
  if (!adapter) throw Object.assign(new Error(`unknown agent ${agentId}`), { code: "invalid" })
  let listed: AgentModel[] | undefined
  let cwd = WORKSPACE_ROOT
  if (params.modelDraftId !== undefined && adapter.prepareModels) {
    cwd = typeof params.cwd === "string" && params.cwd.trim() ? await resolveSafeAsync(params.cwd) : WORKSPACE_ROOT
    if (!(await isDirectory(cwd))) throw Object.assign(new Error(`folder not found: ${cwd}`), { code: "not_found" })
    const key = this.modelDraftKey(params.modelDraftId, deviceKey, agentId, cwd)
    const permissionMode = this.choosePermissionMode(agentId, params.permissionMode ?? this.defaultPermissionMode())
    const idleKey = `model_draft_idle:${createHash("sha256").update(JSON.stringify([deviceKey, agentId, cwd])).digest("hex")}`
    listed = await this.prepareDraftModels(key, idleKey, adapter, cwd, this.modeForLaunch(agentId, permissionMode).mode)
  } else {
    listed = await this.agentModels(agentId)
  }
  listed ??= STATIC_MODELS
  const refused = this.effortRefused(agentId)
  // a model that once refused a reasoning effort publishes none, so the phone greys the effort tab.
  const models = listed.map((model) => {
    if (!refused.has(model.id)) return model
    const { defaultEffort: _default, ...rest } = model
    return { ...rest, efforts: [] }
  })
  // The folder only picks the config to read; an unknown or unsafe one falls back to the workspace root.
  if (params.modelDraftId === undefined && typeof params.cwd === "string" && params.cwd.trim()) {
    const asked = await resolveSafeAsync(params.cwd).catch(() => undefined)
    if (asked && (await isDirectory(asked))) cwd = asked
  }
  const effective = await effectiveDefault(adapter, cwd, models)
  const agents = await this.agentList("cache-only")
  return { models, agents, modes: this.permissionModes(agentId), ...(effective ? { effective } : {}) }
}

/** Model ids per agent that refused a reasoning effort (`effortRefused`), kept in meta so a restart remembers them. */
export function effortRefusals(this: SessionServiceHost): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(this.store.getMeta("effort_refused") ?? "{}")
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).map(([agent, ids]) => [agent, Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []]),
    )
  } catch {
    return {}
  }
}

export function effortRefused(this: SessionServiceHost, agent: string): Set<string> {
  return new Set(this.effortRefusals()[agent] ?? [])
}

function clearEffortRefused(host: SessionServiceHost, agent: string) {
  const all = host.effortRefusals()
  if (!(agent in all)) return
  delete all[agent]
  host.store.setMeta("effort_refused", JSON.stringify(all))
}

export function rememberEffortRefused(this: SessionServiceHost, agent: string, model: string) {
  const all = this.effortRefusals()
  const ids = all[agent] ?? []
  if (ids.includes(model)) return
  all[agent] = [...ids, model]
  this.store.setMeta("effort_refused", JSON.stringify(all))
  console.log(`rudderd: ${agent} model ${model} takes no reasoning effort; models.list now publishes none for it`)
}

// The agent's permission-mode list: what a live session advertised (ACP) or else its static list. §6.
// Auto-approval agents drop "ask" here, including when the live list mapped default/agent back to ask.
export function permissionModes(this: SessionServiceHost, agentId: string): PermissionModeInfo[] {
  const adapter = this.adapters.get(agentId)
  return adapter ? this.publishedModeInfos(adapter) : []
}

export function publishedModeInfos(this: SessionServiceHost, adapter: AgentAdapter): PermissionModeInfo[] {
  const live = adapter.listPermissionModes?.()
  const modes = live?.length ? live : (adapter.spec.capabilities.modes ?? [])
  const published = adapter.spec.capabilities.autoApproval ? modesForAutoApproval(modes) : modes
  // A live ACP list replaces the static one and would hide a mode the agent never advertises as a mode
  // (Grok bypassPermissions is a launch flag, Copilot's is its allow_all option). Put those back from the static list.
  if (!live?.length) return published
  const have = new Set(published.map((mode) => mode.id))
  const restartOnly = (adapter.spec.capabilities.modes ?? []).filter(
    (mode) => (mode.restart || mode.id === "bypassPermissions") && !have.has(mode.id),
  )
  return restartOnly.length ? [...published, ...restartOnly] : published
}

// Ids a session may be switched to. Auto-approval agents publish only the filtered list, so a static
// "ask" is not unioned back in. Everyone else keeps the static ids plus anything a live session added.
export function supportedModes(this: SessionServiceHost, agentId: string): RudderPermissionMode[] {
  const adapter = this.adapters.get(agentId)
  if (!adapter) return ["ask"]
  if (adapter.spec.capabilities.autoApproval) {
    const ids = this.publishedModeInfos(adapter).map((mode) => mode.id)
    return ids.length ? ids : ["autoApproval"]
  }
  const ids = new Set<RudderPermissionMode>(adapter.spec.capabilities.permissionModes ?? ["ask"])
  for (const mode of adapter.listPermissionModes?.() ?? []) ids.add(mode.id)
  return [...ids]
}

// Permission policy for modes the agent reports on its own: only a mode this agent publishes, that is not danger
// and needs no restart. Danger modes (bypassPermissions, fullAccess) come only from a session.patch the phone confirmed.
export function agentMayEnterMode(this: SessionServiceHost, agentId: string, mode: RudderPermissionMode): boolean {
  const adapter = this.adapters.get(agentId)
  if (!adapter) return false
  // A live list may relabel an id the static list knows as danger; either list saying danger or restart refuses.
  const infos = [...this.publishedModeInfos(adapter), ...(adapter.spec.capabilities.modes ?? [])].filter((info) => info.id === mode)
  return infos.length > 0 && infos.every((info) => info.risk !== "danger" && info.restart !== true)
}

export function requirePermissionMode(this: SessionServiceHost, sessionId: string, value: unknown): RudderPermissionMode {
  const session = this.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  if (typeof value !== "string") {
    throw Object.assign(new Error(`permissionMode ${String(value)} is not supported by ${session.agent}`), { code: "invalid" })
  }
  const supported = this.supportedModes(session.agent)
  // An old app still sends "ask" for Grok. That agent cannot ask, so store the mode the phone now shows.
  const mode = value === "ask" && supported.includes("autoApproval") ? "autoApproval" : value
  if (!supported.includes(mode)) {
    throw Object.assign(new Error(`permissionMode ${String(value)} is not supported by ${session.agent}`), { code: "invalid" })
  }
  return mode
}

// Create accepts an unknown mode (falls back) instead of throwing. "ask" on an auto-approval agent becomes autoApproval.
export function choosePermissionMode(this: SessionServiceHost, agentId: string, requested: unknown): RudderPermissionMode {
  const supported = this.supportedModes(agentId)
  const asked = typeof requested === "string" ? requested : "ask"
  if (supported.includes(asked)) return asked
  if (asked === "ask" && supported.includes("autoApproval")) return "autoApproval"
  if (supported.includes("ask")) return "ask"
  return supported[0] ?? "ask"
}

// What this turn's CLI actually runs. An empty live list has not advertised yet, so a mode id that
// only a previous session reported is left stored. A list that is present and no longer contains the
// stored id is written back, so the phone's switch matches the process. Legacy "ask" on an
// auto-approval agent is sent as autoApproval and left in the row; presentRow already shows that.
export function modeForLaunch(this: SessionServiceHost, agentId: string, stored: string): { mode: RudderPermissionMode; persist: boolean } {
  const adapter = this.adapters.get(agentId)
  const mode = stored || "ask"
  if (!adapter) return { mode, persist: false }
  if (mode === "ask" && adapter.spec.capabilities.autoApproval) return { mode: "autoApproval", persist: false }
  const live = adapter.listPermissionModes?.() ?? []
  if (live.length === 0) return { mode, persist: false }
  const next = this.choosePermissionMode(agentId, mode)
  return { mode: next, persist: next !== mode }
}

export function loadLastQuota(this: SessionServiceHost): Map<string, AgentQuota> {
  try {
    const saved = JSON.parse(this.store.getMeta(LAST_QUOTA_KEY) ?? "{}") as Record<string, AgentQuota>
    return new Map(Object.entries(saved).filter(([, quota]) => Array.isArray(quota?.windows)))
  } catch {
    return new Map()
  }
}

function quotaStale(this: SessionServiceHost, adapter: AgentAdapter, now: number): boolean {
  const id = adapter.spec.id
  const backoff = this.quotaBackoffUntil.get(id)
  if (backoff) {
    if (backoff.kind === "auth" && (adapter.credentialsChangedAt?.() ?? 0) > backoff.failedAt) {
      this.quotaBackoffUntil.delete(id)
      return true
    }
    if (now < backoff.until) return false
    this.quotaBackoffUntil.delete(id)
  }
  const refreshedAt = this.quotaRefreshedAt.get(id)
  if (refreshedAt === undefined) return true
  const staleMs = this.hooks.quotaStaleMs ?? QUOTA_STALE_MS
  return now - refreshedAt >= staleMs
}

const pendingQuotaSince = new WeakMap<SessionServiceHost, Map<string, number>>()

function pendingQuotaTimestamps(host: SessionServiceHost): Map<string, number> {
  let map = pendingQuotaSince.get(host)
  if (!map) {
    map = new Map<string, number>()
    pendingQuotaSince.set(host, map)
  }
  return map
}

function broadcastQuotaUpdate(this: SessionServiceHost) {
  if (this.shuttingDown) return
  // Suppress premature broadcasts during cold-start wait only when no earlier caller already saw refreshing: true.
  if (this.quotaColdWaiters > 0 && !this.quotaRefreshAnnounced) return
  const limits = this.cachedQuotaSnapshot({ includePending: true })
  const key = JSON.stringify(limits)
  const refreshing = this.quotaReads.size > 0
  const changed = key !== this.quotaLastBroadcast
  if (changed) {
    this.quotaLastBroadcast = key
    this.quotaRefreshAnnounced = refreshing
    this.broadcast(eventFrame("usage.limits.updated", { generatedAt: Date.now(), limits, refreshing }))
    return
  }
  if (!refreshing && this.quotaRefreshAnnounced) {
    this.quotaRefreshAnnounced = false
    this.broadcast(eventFrame("usage.limits.updated", { generatedAt: Date.now(), limits, refreshing: false }))
  }
}

export function cachedQuotaSnapshot(
  this: SessionServiceHost,
  options?: { includePending?: boolean },
): AgentQuotaEntry[] {
  const includePending = options?.includePending === true
  const pendingSince = includePending ? pendingQuotaTimestamps(this) : undefined
  const entries: AgentQuotaEntry[] = []
  for (const adapter of this.adapters.list()) {
    if (!adapter.limits) continue
    const id = adapter.spec.id
    const quota = this.lastQuota.get(id)
    if (quota) {
      entries.push({ agent: id, label: adapter.spec.label, ...quota })
    } else if (includePending && this.quotaReads.has(id)) {
      // A late agent that has never answered still gets its row (empty windows = "can report, not yet") so a client
      // lays every reporting agent out from the first reply instead of inserting it when the read lands (v225).
      entries.push({
        agent: id,
        label: adapter.spec.label,
        windows: [],
        updatedAt: pendingSince?.get(id) ?? Date.now(),
      })
    }
  }
  return entries
}

export function readQuota(
  this: SessionServiceHost,
  id: string,
  limits: (options?: QuotaReadOptions) => Promise<AgentQuota | undefined>,
  options?: QuotaReadOptions,
): Promise<AgentQuota | undefined> {
  const pending = this.quotaReads.get(id)
  if (pending) return pending

  const queuedTimer = this.quotaWarmupTimers.get(id)
  if (queuedTimer) {
    clearTimeout(queuedTimer)
    this.quotaWarmupTimers.delete(id)
  }
  if (options?.force) this.quotaBackoffUntil.delete(id)

  const hardTimeoutMs = this.hooks.quotaHardTimeoutMs ?? QUOTA_HARD_TIMEOUT_MS
  let hardTimer: ReturnType<typeof setTimeout> | undefined
  const forwardOpts: QuotaReadOptions | undefined =
    options?.force || options?.noSpawn
      ? { ...(options.force ? { force: true } : {}), ...(options.noSpawn ? { noSpawn: true } : {}) }
      : undefined
  let call: Promise<AgentQuota | undefined>
  try {
    call = Promise.resolve(limits(forwardOpts))
  } catch (error) {
    call = Promise.reject(error)
  }

  const guarded =
    hardTimeoutMs > 0
      ? Promise.race([
          call,
          new Promise<never>((_, reject) => {
            hardTimer = setTimeout(() => reject(new Error(`${id} limits timed out after ${hardTimeoutMs} ms`)), hardTimeoutMs)
            hardTimer.unref?.()
          }),
        ])
      : call

  const reading = guarded
    .then((quota) => {
      if (this.shuttingDown) return quota
      if (quota === undefined && options?.noSpawn && this.lastQuota.has(id)) {
        return this.lastQuota.get(id)
      }
      const prev = this.lastQuota.get(id)
      const changed = !isDeepStrictEqual(prev, quota)
      if (quota) this.lastQuota.set(id, quota)
      else this.lastQuota.delete(id)
      this.quotaRefreshedAt.set(id, Date.now())
      this.quotaBackoffUntil.delete(id)
      if (changed) {
        this.store.setMeta(LAST_QUOTA_KEY, JSON.stringify(Object.fromEntries(this.lastQuota)))
      }
      return quota
    })
    .catch((error: unknown) => {
      if (error instanceof BackgroundListSkipped) {
        return this.lastQuota.get(id)
      }
      if (!this.shuttingDown) {
        const kind = error instanceof QuotaReadError ? error.kind : classifyQuotaError(error)
        const backoffMs = kind === "auth" ? AUTH_BACKOFF_MS : TRANSIENT_BACKOFF_MS
        const failedAt = Date.now()
        this.quotaBackoffUntil.set(id, { until: failedAt + backoffMs, failedAt, kind })
      }
      console.warn(`${id} limits failed: ${error instanceof Error ? error.message : String(error)}`)
      // Preserve lastQuota and SQLite quota.last on transient / auth errors — never delete.
      return this.lastQuota.get(id)
    })
    .finally(() => {
      if (hardTimer) clearTimeout(hardTimer)
      if (this.quotaReads.get(id) === reading) {
        this.quotaReads.delete(id)
        pendingQuotaTimestamps(this).delete(id)
      }
      broadcastQuotaUpdate.call(this)
    })

  pendingQuotaTimestamps(this).set(id, Date.now())
  this.quotaReads.set(id, reading)
  return reading
}

export function refreshQuotaInBackground(
  this: SessionServiceHost,
  options?: { force?: boolean; staggerMs?: number; agent?: string; noSpawn?: boolean },
): Promise<AgentQuota | undefined>[] {
  if (this.shuttingDown) return []
  const force = options?.force === true
  const noSpawn = options?.noSpawn === true
  const staggerMs = options?.staggerMs ?? 0
  const onlyAgent = options?.agent
  const now = Date.now()
  if (this.quotaLastBroadcast === undefined) {
    this.quotaLastBroadcast = JSON.stringify(this.cachedQuotaSnapshot({ includePending: true }))
  }
  const targets = this.adapters.list().filter((adapter) => {
    if (!adapter.limits) return false
    if (onlyAgent && adapter.spec.id !== onlyAgent) return false
    if (this.quotaReads.has(adapter.spec.id)) return true
    return force || quotaStale.call(this, adapter, now)
  })
  if (targets.length === 0) return []
  const readOpts: QuotaReadOptions | undefined =
    force || noSpawn ? { ...(force ? { force: true } : {}), ...(noSpawn ? { noSpawn: true } : {}) } : undefined
  if (staggerMs <= 0) {
    return targets.map((adapter) =>
      this.readQuota(adapter.spec.id, (opts) => adapter.limits!(opts), readOpts),
    )
  }
  const reads: Promise<AgentQuota | undefined>[] = []
  targets.forEach((adapter, index) => {
    const id = adapter.spec.id
    if (index === 0 || this.quotaReads.has(id)) {
      reads.push(this.readQuota(id, (opts) => adapter.limits!(opts), readOpts))
      return
    }
    const existing = this.quotaWarmupTimers.get(id)
    if (existing) {
      if (!force) return
      clearTimeout(existing)
      this.quotaWarmupTimers.delete(id)
    }
    const timer = setTimeout(() => {
      if (this.quotaWarmupTimers.get(id) === timer) this.quotaWarmupTimers.delete(id)
      if (this.shuttingDown) return
      if (!force && !quotaStale.call(this, adapter, Date.now())) return
      void this.readQuota(id, (opts) => adapter.limits!(opts), readOpts)
    }, index * staggerMs)
    timer.unref?.()
    this.quotaWarmupTimers.set(id, timer)
  })
  return reads
}

// SWR quotaLimits: warm cache answers immediately with refreshing flag while stale providers refresh in background
// and push incremental `usage.limits.updated` events; cold start waits briefly for fast providers and emits v225
// empty-windows placeholders for still-pending providers so clients keep row order stable.
export async function quotaLimits(this: SessionServiceHost, options?: QuotaReadOptions): Promise<QuotaLimitsResponse> {
  const force = options?.force === true
  const warmLimits = this.cachedQuotaSnapshot()
  if (warmLimits.length > 0) {
    this.refreshQuotaInBackground({ force })
    const limits = this.cachedQuotaSnapshot({ includePending: true })
    this.quotaLastBroadcast = JSON.stringify(limits)
    const refreshing = this.quotaReads.size > 0
    if (refreshing) this.quotaRefreshAnnounced = true
    return { generatedAt: Date.now(), limits, refreshing }
  }

  this.quotaColdWaiters += 1
  let coldTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const started = this.refreshQuotaInBackground({ force })
    if (started.length > 0) {
      const defaultCold =
        this.hooks.quotaTimeoutMs !== undefined
          ? Math.min(QUOTA_COLD_WAIT_MS, this.hooks.quotaTimeoutMs)
          : QUOTA_COLD_WAIT_MS
      const coldWaitMs = this.hooks.quotaColdWaitMs ?? defaultCold
      if (coldWaitMs > 0) {
        await Promise.race([
          Promise.allSettled(started),
          new Promise<void>((resolve) => {
            coldTimer = setTimeout(resolve, coldWaitMs)
            coldTimer.unref?.()
          }),
        ])
      }
    }
  } finally {
    if (coldTimer) clearTimeout(coldTimer)
    this.quotaColdWaiters -= 1
  }
  const limits = this.cachedQuotaSnapshot({ includePending: true })
  const refreshing = this.quotaReads.size > 0
  if (this.quotaColdWaiters === 0 && this.quotaRefreshAnnounced) {
    broadcastQuotaUpdate.call(this)
  }
  this.quotaLastBroadcast = JSON.stringify(limits)
  if (refreshing) this.quotaRefreshAnnounced = true
  return { generatedAt: Date.now(), limits, refreshing }
}

/** At start: each agent's quota is read once, unhurried, so the first ask from a phone has numbers to show. */
export async function warmQuota(this: SessionServiceHost) {
  await Promise.all(
    this.adapters.list().flatMap((adapter) =>
      adapter.limits ? [this.readQuota(adapter.spec.id, (opts) => adapter.limits!(opts))] : [],
    ),
  )
}
