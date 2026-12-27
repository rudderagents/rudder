import { activityField, isStalled } from "./activity"
import {
  STATIC_MODELS, type RunningTurnChangesSummary, type SessionServiceHost, actionableLimit, leftRunningExtras, parseImageRef, readUsageQuery,
} from "./service-types"
import {
  DONE_RECENT_MAX,
  DONE_WINDOW_MS,
  HOME_MAX,
  IMAGES_MAX,
  projectWatchHome,
  projectWatchSession,
  type WatchImageRef,
  type WatchSessionInput,
  type WatchSessionView,
} from "../cards/projector"
import { classifyRisk } from "../permission-risk"
import { homedir, hostname } from "node:os"
import { APP_VERSION } from "../config"
import {
  DEMO_SESSION_ID,
  messagePublic,
  parsePermission,
  parseQuestion,
  sessionPublic,
  type PendingKind,
  type DirectorySessionRow,
  type SessionRow,
  lastTurnPublic,
  turnPublic,
} from "../store"
import { SKILLS, WORKSPACE_ROOT } from "../workspace"
import { sessionResolved } from "./effective-settings"

export async function hello(this: SessionServiceHost, deviceKey?: string) {
  const agents = await this.agentList("prefer-cache")
  this.publishedAgents = JSON.stringify(agents)
  void this.refreshAgents()
  const device = deviceKey ? this.store.deviceByKey(deviceKey) : null
  return {
    ok: true,
    agent: "claude",
    mode: agents.length > 0 && agents.every((agent) => agent.transport === "fake") ? "fake" : "live",
    permissionMode: this.configPermissionMode(),
    machine: this.machine(),
    models: STATIC_MODELS,
    agents,
    skills: SKILLS,
    version: APP_VERSION,
    // effectiveSettings: session rows carry `resolved` and models.list carries `effective` (#3, 2026-12-13).
    features: ["compaction", "contextWindow", "lastTurn", "turnChanges", "modelDraft", "effectiveSettings", "localPreview", "gitActions", "guideTour"],
    cards: { answerSpec: 1, replyCard: 1 },
    questionAnswerSpec: 1,
    sendEpoch: this.sendEpoch,
    senderId: this.senderId(deviceKey),
    // r68 0-2: whether this machine still holds the phone's push ticket and push-to-start token.
    push: {
      registered: Boolean(device?.push_token),
      liveStartRegistered: Boolean(device?.live_start),
    },
    // takes `liveActivity.register {scope: "computer"}`. An older rudderd omits it and the phone keeps one card
    // per session.
    ...(this.hooks.card ? { liveCard: true } : {}),
  }
}

export async function usageSummary(this: SessionServiceHost, params: Record<string, unknown>) {
  const query = readUsageQuery(params)
  const summary = this.store.usageSummary(query)
  const label = (agent: string) => this.adapters.get(agent)?.spec.label ?? agent
  const limits = this.cachedQuotaSnapshot()
  this.refreshQuotaInBackground()
  return {
    machine: { name: this.machine().name },
    generatedAt: Date.now(),
    range: { from: query.from ?? null, to: query.to ?? null },
    totals: summary.totals,
    byDay: summary.byDay,
    byAgent: summary.byAgent.map(({ agent, ...totals }) => ({ agent, label: label(agent), ...totals })),
    byModel: summary.byModel,
    ...(summary.byHour ? { byHour: summary.byHour } : {}),
    limits,
  }
}

export function machineName(this: SessionServiceHost) {
  return this.store.getMeta("machine_name") || hostname()
}

export function machine(this: SessionServiceHost) {
  const identity = this.hooks.machineIdentity?.()
  return {
    name: this.machineName(),
    cwd: WORKSPACE_ROOT,
    home: homedir(),
    platform: this.hooks.platform ?? process.platform,
    ...(identity?.model ? { model: identity.model } : {}),
    ...(identity?.osVersion ? { osVersion: identity.osVersion } : {}),
    turnLimitHandoff: true,
    autoResumeLimits: this.settingOn("auto_resume_limits"),
    continueAfterRestart: this.settingOn("continue_after_restart"),
    localPreviewEnabled: this.preview.isEnabled(),
  }
}

export function publicSession(this: SessionServiceHost, id: string) {
  const row = this.store.getSession(id)
  if (!row) return null
  return this.presentRow(row, {
    scheduledCount: this.store.scheduledCount(id), pending: this.pendingKind(id), step: this.steps.get(id)?.step,
    backgroundOpen: this.backgroundOpen.get(id), backgroundTasks: this.backgroundTasks.get(id), ...leftRunningExtras(row, this.leftRunning.get(id)),
    autoResumeAt: this.store.getLimitResume(id)?.resets_at,
  })
}

export function directoryProjection(this: SessionServiceHost) {
  const turns = new Map(this.latestTurns)
  const steps = new Map(this.steps)
  const kinds = this.pendingKinds()
  const backgroundOpen = new Map(this.backgroundOpen)
  const backgroundTasks = new Map(this.backgroundTasks)
  const leftRunning = new Map(this.leftRunning)
  const writable = new Map(this.writableCache)
  const runningSummaries = new Map<string, RunningTurnChangesSummary>()
  for (const [id, running] of this.runningTurns) {
    if (running.summary) runningSummaries.set(id, running.summary)
  }
  const capturedAt = Date.now()
  const handoff = this.handoff?.frozenPublicFields(cwd => this.writableNow(cwd, writable, capturedAt))
  const activeVolatile = new Set<string>([
    ...this.generating,
    ...this.startingQueued,
    ...this.runningTurns.keys(),
    ...steps.keys(),
    ...kinds.keys(),
    ...backgroundOpen.keys(),
    ...backgroundTasks.keys(),
    ...leftRunning.keys(),
    ...(this.handoff?.trackedSessionIds() ?? []),
  ])
  const volatileSnapshot = new Map(this.volatileAtVersion)
  const prunedVersion = this.volatilePrunedVersion
  return {
    eventWatermark: this.hooks.eventCursor?.() ?? 0,
    canDelta: (since: number) => since > prunedVersion,
    extraDeltaIds: (since: number) => {
      const ids = new Set(activeVolatile)
      for (const [id, ver] of volatileSnapshot) if (ver >= since) ids.add(id)
      return ids
    },
    present: (row: DirectorySessionRow) => this.presentRow(row, {
      scheduledCount: row.scheduled_count, pending: kinds.get(row.id) ?? null, step: steps.get(row.id)?.step,
      backgroundOpen: backgroundOpen.get(row.id), backgroundTasks: backgroundTasks.get(row.id), ...leftRunningExtras(row, leftRunning.get(row.id)),
      autoResumeAt: row.auto_resume_at,
      limitRecovery: actionableLimit(turns.get(row.id), row.limit_payload, row.archived),
    }, turns, handoff, runningSummaries),
  }
}

export function presentRow(this: SessionServiceHost, row: SessionRow, extras: NonNullable<Parameters<typeof sessionPublic>[1]>,
  turns = this.latestTurns, handoff = this.handoff?.publicFields.bind(this.handoff),
  runningSummaries?: Map<string, RunningTurnChangesSummary>) {
  const turn = turns.get(row.id)
  const outcome = lastTurnPublic(turn)
  // The failure as phone copy rides beside `lastTurn`, so the list words it in the phone's language.
  const { reasonCopy, ...lastTurn } = outcome ?? {}
  // What the session really runs with; omitted while nothing is known, so older rows and apps stay as they were.
  const resolved = sessionResolved(this, row)
  const runningSummary = runningSummaries ? runningSummaries.get(row.id) : this.runningTurns.get(row.id)?.summary
  const pub = {
    ...sessionPublic(row, turn?.limit_message_id && !("limitRecovery" in extras)
      ? { ...extras, limitRecovery: actionableLimit(turn, this.store.getMessage(turn.limit_message_id)?.payload, row.archived) } : extras),
    turn: turn ? { ...turnPublic(turn), ...(turn.id === this.latestTurns.get(row.id)?.id ? activityField(this, row.id) : {}) } : undefined,
    ...(outcome ? { lastTurn } : {}),
    ...(outcome && reasonCopy ? { lastResultCopy: reasonCopy } : {}),
    ...(runningSummary && (!turn || turn.id === runningSummary.turnId) ? { runningChanges: runningSummary } : {}),
    ...(resolved ? { resolved } : {}),
    ...handoff?.(row),
  }
  // Rows written before autoApproval existed still say "ask". The phone should see the same mode as the banner.
  if (pub.permissionMode === "ask" && this.adapters.get(row.agent)?.spec.capabilities.autoApproval) {
    return { ...pub, permissionMode: "autoApproval" }
  }
  return pub
}

// A pending approval outranks a pending question: it blocks a tool the agent is about to run.
export function pendingKind(this: SessionServiceHost, sessionId: string): PendingKind | null {
  if (this.pendingPermissions.hasSession(sessionId)) return "permission"
  if (this.pendingQuestions.hasSession(sessionId)) return "question"
  return null
}

/** One pass over the open requests for a whole list; a permission is never overwritten by a question. */
export function pendingKinds(this: SessionServiceHost): Map<string, PendingKind> {
  const kinds = new Map<string, PendingKind>()
  for (const id of this.pendingQuestions.sessions()) kinds.set(id, "question")
  for (const id of this.pendingPermissions.sessions()) kinds.set(id, "permission")
  return kinds
}

/** How many open sessions wait on an approval or an answer; reads only the sessions that have one open. */
export function needsYouCount(this: SessionServiceHost): number {
  const ids = new Set<string>(this.pendingKinds().keys())
  for (const [id, flags] of this.store.pendingReplyCardFlags()) {
    if (flags.protocolQuestion) ids.add(id)
  }
  return this.store.countOpenSessions(ids)
}

export function watchHome(this: SessionServiceHost) {
  const now = Date.now()
  const kinds = this.pendingKinds()
  const flags = this.store.pendingReplyCardFlags()
  for (const [id, card] of flags) if (card.protocolQuestion && !kinds.has(id)) kinds.set(id, "question")
  const rows = this.store.watchHomeRows([...kinds.keys()], !!flags.get(DEMO_SESSION_ID)?.inferredChoices,
    now - DONE_WINDOW_MS, HOME_MAX, DONE_RECENT_MAX).map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    archived: false,
    pending: kinds.get(row.id) ?? null,
    hasInferredChoices: flags.get(row.id)?.inferredChoices,
    updatedAt: row.updated_at,
    activeAt: row.active_at ?? row.updated_at,
  }))
  return { version: this.store.sessionVersion(), items: projectWatchHome(rows, this.machineName(), now).map((item) =>
    item.state === "running" && isStalled(this, item.sessionId) ? { ...item, stalled: true as const } : item) }
}

export function watchSession(this: SessionServiceHost, sessionId: string, receiptId?: string): WatchSessionView {
  const row = this.store.getSession(sessionId)
  if (!row) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const reply = this.store.latestReplyWithImages(sessionId, IMAGES_MAX)
  let latestReply: WatchSessionInput["latestReply"]
  if (reply) {
    const images: WatchImageRef[] = []
    for (const raw of reply.images) {
      const image = parseImageRef(raw)
      if (image && typeof image.id === "string" && typeof image.width === "number" && typeof image.height === "number") {
        images.push({ id: image.id, width: image.width, height: image.height })
      }
    }
    latestReply = { text: reply.text, images }
  }
  let pendingPermission: WatchSessionInput["pendingPermission"]
  for (const id of this.pendingPermissions.idsForSession(sessionId)) {
    const payload = parsePermission(this.store.getMessage(id)?.payload ?? null)
    if (!payload) continue
    pendingPermission = {
      payload,
      risk: payload.risk ?? classifyRisk({ tool: payload.tool, kind: payload.kind ?? "other", title: payload.title, detail: payload.detail, command: this.pendingPermissions.get(id)?.command }),
    }
    break
  }
  let pendingQuestion: WatchSessionInput["pendingQuestion"]
  for (const id of this.pendingQuestions.idsForSession(sessionId)) {
    const payload = parseQuestion(this.store.getMessage(id)?.payload ?? null)
    if (!payload) continue
    pendingQuestion = payload
    break
  }
  let pendingReplyCard: WatchSessionInput["pendingReplyCard"]
  if (!pendingPermission && !pendingQuestion) {
    const turn = this.latestTurns.get(sessionId) ?? this.store.latestVisibleTurn(sessionId)
    const pendingCard = turn
      ? (this.store.latestPendingReplyCard(turn, "protocol") ?? this.store.latestPendingReplyCard(turn, "inferred"))
      : undefined
    pendingReplyCard = pendingCard?.card
  }
  let receipt: WatchSessionInput["receipt"]
  if (receiptId && receiptId.length <= 128) {
    const saved = this.store.getMessage(receiptId)
    if (saved?.session_id === sessionId && saved.kind === "permission") {
      const card = parsePermission(saved.payload)
      if (card) receipt = { kind: "permission", card }
    } else if (saved?.session_id === sessionId && (saved.kind === "question" || (saved.kind === "text" && saved.turn_id))) {
      const pub = messagePublic(saved)
      receipt = saved.kind === "question"
        ? { kind: "question", card: parseQuestion(saved.payload) ?? undefined }
        : { kind: "reply", card: pub.replyQuestion, replyCard: pub.replyCard }
    }
  }
  return projectWatchSession({
    status: row.status,
    pending: this.pendingKind(sessionId),
    latestReply,
    pendingPermission,
    pendingQuestion,
    pendingReplyCard,
    receiptId,
    receipt,
  })
}

export function syncCursor(this: SessionServiceHost, sessionId: string): { generation: number; lastRev: number } {
  const row = this.store.getSession(sessionId)
  return { generation: row?.generation ?? 0, lastRev: row?.rev_counter ?? 0 }
}

/** Without `sinceVersion` the whole list (plus the cursor); with it only what changed and what was deleted since. */
export function listSessions(this: SessionServiceHost, sinceVersion: unknown) {
  const counts = this.store.pendingScheduledCounts()
  const kinds = this.pendingKinds()
  // Product decision (2026-11-19): the step rides along, so a cold list does not fill that line row by row.
  const present = (row: SessionRow) =>
    this.presentRow(row, { scheduledCount: counts.get(row.id) ?? 0, pending: kinds.get(row.id) ?? null, step: this.steps.get(row.id)?.step })
  if (sinceVersion === undefined || sinceVersion === null) {
    const version = this.store.sessionVersion()
    return { sessions: this.store.listSessions().map(present), version }
  }
  if (typeof sinceVersion !== "number" || !Number.isSafeInteger(sinceVersion) || sinceVersion < 0) {
    throw Object.assign(new Error("sinceVersion must be a nonnegative integer"), { code: "invalid" })
  }
  const changes = this.store.sessionChanges(sinceVersion)
  if (changes.reset) return { reset: true, version: changes.version }
  return { sessions: changes.sessions.map(present), deleted: changes.deleted, version: changes.version }
}
