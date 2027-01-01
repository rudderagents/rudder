import { continueTurn } from "../session/activity"
import {
  type FileAccess, type SessionServiceHost, fileVariant, liveOutlineParam, minCardsParam, outlineLimit, reportedLanguage, rulePublic,
} from "../session/service-types"
import { cardPageSummary } from "../session/history-rpc"
import { watchStats } from "../watch/stats"
import { takeResultRows } from "../rpc-response"
import {
  approvalRequired,
  assertCanApproveJoin,
  assertCanRevokeDevice,
  setApprovalRequired,
} from "../account/approval"
import { collectProcessHealth } from "../adapter/diagnostics"
import { APP_VERSION } from "../config"
import {
  type DaemonDiagnosticsSnapshot,
  sanitizeDiagnosticText,
  sanitizeProcessHealth,
  summarizeSessionAgentDiagnostics,
} from "../diagnostics-log"
import { type DictationPolishFormat, type DictationPolishPatch, isRestrictedRemotePolishBaseUrl } from "../dictation-polish"
import type { Actor } from "../watch/api"
import { SELF_DEVICE_KIND } from "../pair"
import { eventFrame } from "../protocol"
import { MAX_FRAME_BYTES } from "../relay/frame"
import { scheduledPublic, type MarkReadBounds, type OutlineMessage, type PublicMessage } from "../store"
import {
  gitDiff,
  gitStatus,
  listDir,
  readWorkspaceFile,
  resolveSafeAsync,
  searchFiles,
  SKILLS,
} from "../workspace"
import { gitWorktreeCreate, gitWorktreeList, gitWorktreeRemove } from "../git-worktree"
import {
  gitBranchSwitch,
  gitCommit,
  gitPrChecks,
  gitPrCreate,
  gitPush,
  gitStage,
  gitSuggestCommit,
} from "../git-actions"
import { buildGitGuideTour, buildTurnGuideTour } from "../guide-tour"

export async function dispatchRpc(
  this: SessionServiceHost,
  method: string,
  params: Record<string, unknown>,
  context: { deviceKey?: string; actor?: Actor; fileAccess?: FileAccess; frameBytes?: number; binaryPayload?: Uint8Array; preferBinary?: boolean; lan?: boolean },
  requestId: string,
): Promise<unknown> {
  context.fileAccess?.check()
  const budget = { id: requestId, bytes: context.frameBytes ?? MAX_FRAME_BYTES }
  const workspaceRoot = this.workspaceRoot()
  switch (method) {
    case "hello":
      return this.hello(context.deviceKey)
    case "session.list":
      return this.listSessions(params.sinceVersion)
    case "message.changes":
      return this.messageChanges(params, budget)
    case "session.get":
      return this.snapshotRead(String(params.id ?? ""), { markRead: params.markRead !== false }, context, (read) => {
        const minCards = minCardsParam(params)
        const window = this.snapshotWindow(read.session.id, params.outline === true, params.limit, liveOutlineParam(params), read.session.status === "idle", minCards)
        const meta = { session: read.session, eventId: this.hooks.eventCursor?.(), steerControl: read.steer, ...read.sync }
        const page = takeResultRows<OutlineMessage | PublicMessage>(budget, { ...meta, messages: [], hasMore: false }, window.messages, true)
        const hasMore = window.hasMore || page.omitted
        const cardPage = cardPageSummary(page.rows, window.cardMeta, hasMore, page.omitted)
        return { ...meta, messages: page.rows, hasMore, ...(cardPage ? { cardPage } : {}) }
      })
    case "session.open":
      return this.openSession(params, context, budget)
    case "session.ack": {
      const id = String(params.id ?? "")
      const generation = optionalNonNegInt(params.generation, "generation")
      const upToSeq = optionalNonNegInt(params.upToSeq, "upToSeq")
      const upToRev = optionalNonNegInt(params.upToRev, "upToRev")
      let clearMarkedUnread: boolean | undefined
      if (params.clearMarkedUnread !== undefined) {
        if (typeof params.clearMarkedUnread !== "boolean") {
          throw Object.assign(new Error("invalid clearMarkedUnread"), { code: "invalid" })
        }
        clearMarkedUnread = params.clearMarkedUnread
      }
      const bounds: MarkReadBounds | undefined =
        generation !== undefined || upToSeq !== undefined || upToRev !== undefined || clearMarkedUnread !== undefined
          ? { generation, upToSeq, upToRev, clearMarkedUnread }
          : undefined
      return this.withSessionActor(id, () => {
        const current = this.store.getSession(id)
        if (!current) throw Object.assign(new Error("session not found"), { code: "not_found" })
        // perf-1112 round two (R6): as in session.get, only an ack that reads something goes out to every phone.
        const session = this.store.markRead(current.id, bounds) ?? current
        const reads = session.last_read_seq !== current.last_read_seq || session.marked_unread !== current.marked_unread
        const pub = this.publicSession(session.id)!
        if (reads) this.broadcast(eventFrame("session.upsert", pub))
        return { session: pub }
      })
    }
    case "session.ackAll": {
      const sessions = this.store.markAllRead().map((row) => this.publicSession(row.id)!)
      for (const session of sessions) this.broadcast(eventFrame("session.upsert", session))
      return { sessions }
    }
    case "session.patch": {
      const id = String(params.id ?? "")
      const current = this.store.getSession(id)
      if (!current) throw Object.assign(new Error("session not found"), { code: "not_found" })
      const adapter = this.adapters.get(current.agent)
      let catalogLoaded = false
      let catalog: Awaited<ReturnType<SessionServiceHost["agentModels"]>>
      const loadCatalog = async () => {
        if (!catalogLoaded) {
          catalogLoaded = true
          catalog = (await this.agentModels(current.agent).catch(() => undefined)) ?? this.savedModelCatalog(current.agent)
        }
        return catalog ?? []
      }
      let patchedModel = typeof params.model === "string" ? params.model : undefined
      let patchedEffort = typeof params.effort === "string" ? params.effort : undefined
      let patchedContextWindow =
        typeof params.contextWindow === "number" || params.contextWindow === null ? params.contextWindow : undefined
      if (patchedModel && adapter?.normalizeModelSelection) {
        const normalized = adapter.normalizeModelSelection(patchedModel, patchedEffort, await loadCatalog())
        if (normalized?.changed) {
          patchedModel = normalized.model
          if (patchedEffort === undefined && normalized.effort !== undefined) patchedEffort = normalized.effort
        }
      }
      const nextModel = patchedModel ?? current.model
      if (params.contextWindow !== undefined && params.contextWindow !== null) {
        await this.requireContextWindow(current.agent, nextModel, params.contextWindow)
      }
      if (patchedModel !== undefined && patchedModel !== current.model && patchedModel !== "") {
        const target = (await loadCatalog()).find((entry) => entry.id === patchedModel)
        if (target) {
          if (patchedEffort === undefined && current.effort && !target.efforts.includes(current.effort)) {
            patchedEffort = ""
          }
          if (
            patchedContextWindow === undefined &&
            current.context_window != null &&
            !(target.contextWindows ?? []).includes(current.context_window)
          ) {
            patchedContextWindow = null
          }
        }
      }
      let speed = typeof params.speed === "string" ? params.speed : undefined
      if (patchedModel !== undefined && speed === undefined && current.speed) {
        const offered = (await loadCatalog()).find((entry) => entry.id === nextModel)?.speeds ?? []
        if (!offered.some((choice) => choice.id === current.speed)) speed = ""
      }
      if (speed) await this.requireSpeed(current.agent, nextModel, speed)
      const cwd = typeof params.cwd === "string" ? await resolveSafeAsync(params.cwd, workspaceRoot) : undefined
      return this.withSessionActor(id, async () => {
        this.requireMutationFree(id, undefined, { allowSwitch: true })
        const latest = this.store.getSession(id)
        if (!latest) throw Object.assign(new Error("session not found"), { code: "not_found" })
        if (latest.agent !== current.agent || latest.generation !== current.generation || latest.model !== current.model
          || ((patchedModel !== undefined || patchedEffort !== undefined) && latest.effort !== current.effort)
          || latest.speed !== current.speed || latest.context_window !== current.context_window) {
          throw Object.assign(new Error("session capabilities changed while applying settings; retry the update"), { code: "conflict" })
        }
        const permissionMode = params.permissionMode === undefined ? undefined : this.requirePermissionMode(id, params.permissionMode)
        const session = this.store.patchSession(id, {
          title: typeof params.title === "string" ? params.title : undefined,
          pinned: typeof params.pinned === "boolean" ? params.pinned : undefined,
          archived: typeof params.archived === "boolean" ? params.archived : undefined,
          cwd,
          model: patchedModel,
          contextWindow: patchedContextWindow,
          effort: patchedEffort,
          speed,
          permissionMode,
          unread: typeof params.unread === "boolean" ? params.unread : undefined,
        })
        if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
        if (session.archived) {
          this.cancelLimitResume(id)
          if (params.archived === true && !this.generating.has(id) && !this.startingQueued.has(id)) {
            this.adapters.get(session.agent)?.release?.(id)
          }
        } else if (params.archived === false) this.releaseUnarchived(id)
        if (permissionMode) {
          await this.releaseForMode(session.id)
          this.adapters
            .get(session.agent)
            ?.setMode?.(session.id, permissionMode)
            .catch((error: unknown) => console.warn(`rudderd: live mode switch for ${session.id} failed; it applies next turn:`, error))
        }
        const pub = this.publicSession(session.id)!
        this.broadcast(eventFrame("session.upsert", pub))
        return { session: pub }
      })
    }
    case "session.create":
      return this.createSession(params, context.deviceKey)
    case "session.delete": {
      const id = String(params.id ?? "")
      return this.withSessionMutation(id, () => this.deleteSession(id))
    }
    case "session.deleteMany": {
      if (!Array.isArray(params.ids) || params.ids.some((v) => typeof v !== "string")) {
        throw Object.assign(new Error("ids must be an array of strings"), { code: "invalid" })
      }
      return this.deleteManySessions(params.ids as string[])
    }
    case "session.clear": {
      const id = String(params.id ?? "")
      return this.withSessionMutation(id, () => this.clearSession(id))
    }
    case "session.reopen": {
      const id = String(params.id ?? "")
      return this.withSessionActor(id, () => {
        this.requireMutationFree(id)
        return this.reopenSession(id)
      })
    }
    case "session.fork": {
      const id = String(params.id ?? "")
      const title = typeof params.title === "string" ? params.title : undefined
      const parentMessageId = typeof params.parentMessageId === "string" && params.parentMessageId ? params.parentMessageId : undefined
      const quote = typeof params.quote === "string" && params.quote ? params.quote : undefined
      const quoteAt = typeof params.quoteAt === "number" && Number.isFinite(params.quoteAt) ? params.quoteAt : undefined
      const subchat = params.subchat === true
      return this.withSessionMutation(id, () =>
        this.forkSession(id, title, { parentMessageId, quote, quoteAt, subchat }),
      )
    }
    case "session.rewind": {
      const id = String(params.id ?? "")
      return this.withSessionMutation(id, () => this.rewindSession(id, params.seq, params.outline === true, outlineLimit(params.limit)))
    }
    case "session.switchAgent": {
      const id = String(params.id ?? "")
      const run = () => this.withSessionMutation(id, owner =>
        this.switchAgent(id, params.agent, params.model, params.resume === true, owner, params.expectedTurnId),
      { allowSwitchReads: true })
      if (params.expectedTurnId === undefined) return run()
      // Two devices may retry before the first detection or attachment read finishes.
      const previous = this.handoffRequests.get(id)
      const key = JSON.stringify([params.expectedTurnId, params.agent, params.model ?? "", params.resume])
      if (previous?.key === key) return previous.task
      const task = previous ? previous.task.then(run, run) : run()
      this.handoffRequests.set(id, { key, task })
      try { return await task } finally {
        if (this.handoffRequests.get(id)?.task === task) this.handoffRequests.delete(id)
      }
    }
    case "session.export":
      return this.exportSession(String(params.id ?? ""), budget)
    case "session.autoResume": {
      const id = String(params.id ?? "")
      return this.withSessionActor(id, () => {
        this.requireMutationFree(id, undefined, { allowSwitch: true })
        return this.patchAutoResume(id, params.cancel, params.turnId)
      })
    }
    case "message.send":
      return this.sendRecordingWait(params, context)
    case "message.status": {
      const identity = this.identifySend(params, context.deviceKey)
      const record = this.store.getSend(identity)
      return record ? { found: true, ...this.sendResult(record.result) } : { found: false, clientMessageId: identity.clientMessageId }
    }
    case "message.steer": {
      const sessionId = String(params.sessionId ?? "")
      const action = String(params.action ?? "cancel")
      const text = String(params.text ?? "")
      if (action === "cancel") {
        return this.withSessionActor(sessionId, () => this.steerMessage(sessionId, action, text, params.expectedTurnId))
      }
      if (action === "steer") this.requireUnarchived(sessionId)
      return this.steerMessage(sessionId, action, text, params.expectedTurnId)
    }
    case "turn.continue":
      return continueTurn(this, String(params.sessionId ?? ""), params.expectedTurnId)
    case "queue.list": {
      const sessionId = String(params.sessionId ?? "")
      return this.withSessionActor(sessionId, () => this.queueList(sessionId))
    }
    case "queue.resume": {
      const sessionId = String(params.sessionId ?? "")
      return this.withSessionActor(sessionId, () => {
        this.requireMutationFree(sessionId)
        this.requireUnarchived(sessionId)
        return this.resumeQueue(sessionId)
      })
    }
    case "queue.remove": {
      const sessionId = String(params.sessionId ?? "")
      const itemId = String(params.id ?? "")
      return this.withSessionActor(sessionId, () => {
        this.requireMutationFree(sessionId)
        return this.removeQueued(sessionId, itemId)
      })
    }
    case "queue.steer": {
      const sessionId = String(params.sessionId ?? "")
      this.requireUnarchived(sessionId)
      return this.steerQueued(sessionId, String(params.id ?? ""))
    }
    case "queue.send":
      this.requireUnarchived(String(params.sessionId ?? ""))
      return this.sendQueued(String(params.sessionId ?? ""), String(params.id ?? ""), context.deviceKey)
    case "queue.edit": {
      const sessionId = String(params.sessionId ?? "")
      return this.withSessionActor(sessionId, () => this.editQueued(params, context.deviceKey))
    }
    case "queue.insert":
      if (typeof params.index !== "number" || !Number.isSafeInteger(params.index) || params.index < 0) {
        throw Object.assign(new Error("queue index must be a nonnegative integer"), { code: "invalid" })
      }
      return this.sendOnce(params, context.deviceKey, params.index, this.actorOf(context))
    case "permission.rules":
      return { rules: this.rules.filter((rule) => rule.sessionId === String(params.sessionId ?? "")).map(rulePublic) }
    case "permission.revoke":
      return this.revokeRule(String(params.id ?? ""))
    case "permission.restore":
      return this.restoreRule(String(params.id ?? ""))
    case "background.stop":
      return this.stopBackground(String(params.sessionId ?? ""))
    case "permission.remove":
      return this.removeRule(String(params.id ?? ""))
    case "message.search":
      return this.searchSession(String(params.sessionId ?? ""), params)
    case "history.page":
      return this.historyPage(String(params.sessionId ?? ""), Number(params.beforeSeq ?? 0), params.limit, params.outline === true, budget, liveOutlineParam(params), minCardsParam(params))
    case "message.bodies": {
      const paged = params.paged === true
      if (paged && params.offset !== undefined && (typeof params.offset !== "number" || !Number.isInteger(params.offset))) {
        throw Object.assign(new Error("body offset must be an integer array index"), { code: "invalid" })
      }
      return this.messageBodies(String(params.sessionId ?? ""), params.ids, {
        paged, offset: typeof params.offset === "number" ? params.offset : 0, requestId, frameBytes: budget.bytes,
      })
    }
    case "attachment.put":
      return this.putAttachment(params, context.deviceKey, context.fileAccess, context.binaryPayload)
    case "attachment.get":
      return this.getAttachment(params, Boolean(context.preferBinary))
    case "turn.preview":
      return this.previewTurnSlice(params, context.fileAccess?.signal, Boolean(context.preferBinary))
    case "file.stat": {
      const unlimited = Boolean(context.lan)
      return this.fileCall(params, (located) => this.files.stat(located, fileVariant(params.variant), { unlimited }), { unlimited })
    }
    case "file.thumb": {
      const unlimited = Boolean(context.lan)
      return this.fileCall(params, (located) => this.files.thumb(located, typeof params.maxEdge === "number" ? params.maxEdge : undefined, Boolean(context.preferBinary), { unlimited }), { unlimited })
    }
    case "file.get": {
      const unlimited = Boolean(context.lan)
      return this.fileCall(params, (located) => this.files.slice(located, fileVariant(params.variant), params.offset, params.length, params.version, Boolean(context.preferBinary), { unlimited }), { unlimited })
    }
    case "file.ship":
      return this.fileCall(params, (located) => this.files.ship(located, fileVariant(params.variant), params.blob, context.fileAccess?.signal))
    case "attachment.fetch":
      return this.fetchAttachment(params, context.deviceKey, context.fileAccess)
    case "permission.respond": {
      const id = String(params.id ?? "")
      const actor = this.actorOf(context)
      const sessionId = this.pendingPermissions.get(id)?.sessionId ?? this.store.getMessage(id)?.session_id ?? ""
      return this.withSessionActor(sessionId, () => this.respondPermission(id, params, actor))
    }
    case "question.respond": {
      const id = String(params.id ?? "")
      const actor = this.actorOf(context)
      const sessionId =
        this.pendingQuestions.get(id)?.sessionId ??
        (typeof params.sessionId === "string" && params.sessionId ? params.sessionId : (this.store.getMessage(id)?.session_id ?? ""))
      return this.withSessionActor(sessionId, () => this.respondQuestion(id, params, actor))
    }
    case "config.set":
      return this.setConfig(params)
    case "machine.get":
      return { machine: this.machine() }
    case "machine.patch":
      return this.patchMachine(params)
    case "fs.list":
      return listDir(String(params.path ?? "."), workspaceRoot)
    case "fs.read":
      return readWorkspaceFile(String(params.path ?? ""), undefined, workspaceRoot)
    case "fs.search":
      return searchFiles(String(params.query ?? ""), String(params.path ?? "."), undefined, workspaceRoot)
    case "git.status":
      return gitStatus(String(params.cwd ?? params.path ?? "."), workspaceRoot)
    case "turn.changes":
      return this.turnChanges(String(params.sessionId ?? ""), String(params.turnId ?? ""), params.summaryOnly === true, params.offset, budget, params.provisional === true)
    case "turn.diff":
      return this.turnDiff(String(params.sessionId ?? ""), String(params.turnId ?? ""), String(params.path ?? ""), params.live === true, params.provisional === true)
    case "turn.guideTour": {
      const sessionId = String(params.sessionId ?? "")
      const turnId = String(params.turnId ?? "")
      await this.turnSettled(sessionId, turnId)
      const changes = this.store.getTurnChanges(turnId)
      if (!changes || changes.sessionId !== sessionId) {
        if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
        return { fingerprint: `${turnId}:empty`, locale: typeof params.locale === "string" && params.locale.toLowerCase().startsWith("zh") ? "zh" : "en", cached: false, steps: [] }
      }
      return buildTurnGuideTour(changes, {
        live: params.live === true,
        locale: typeof params.locale === "string" ? params.locale : undefined,
        workspaceRoot: workspaceRoot,
      })
    }
    case "git.diff":
      return gitDiff(
        String(params.cwd ?? params.path ?? "."),
        typeof params.file === "string" && params.file ? params.file : undefined,
        workspaceRoot,
      )
    case "git.stage":
      return gitStage(
        {
          cwd: String(params.cwd ?? params.path ?? "."),
          paths: Array.isArray(params.paths) ? params.paths.filter((p): p is string => typeof p === "string") : undefined,
          all: params.all === true,
          staged: params.staged !== false,
        },
        workspaceRoot,
      )
    case "git.commitMessage":
      return gitSuggestCommit(
        {
          cwd: String(params.cwd ?? params.path ?? "."),
          regenerate: params.regenerate === true,
          styleSeed: typeof params.styleSeed === "number" && Number.isFinite(params.styleSeed) ? Math.trunc(params.styleSeed) : undefined,
        },
        workspaceRoot,
      )
    case "git.commit":
      return gitCommit(
        {
          cwd: String(params.cwd ?? params.path ?? "."),
          message: typeof params.message === "string" ? params.message : "",
          paths: Array.isArray(params.paths) ? params.paths.filter((p): p is string => typeof p === "string") : undefined,
          stageAll: params.stageAll === true,
          allowDefaultBranch: params.allowDefaultBranch === true,
        },
        workspaceRoot,
      )
    case "git.push":
      return gitPush(
        {
          cwd: String(params.cwd ?? params.path ?? "."),
          remote: typeof params.remote === "string" ? params.remote : undefined,
          setUpstream: params.setUpstream === true,
          allowDefaultBranch: params.allowDefaultBranch === true,
        },
        workspaceRoot,
      )
    case "git.branch.switch":
      return gitBranchSwitch(
        {
          cwd: String(params.cwd ?? params.path ?? "."),
          branch: typeof params.branch === "string" ? params.branch : "",
        },
        workspaceRoot,
      )
    case "git.pr.checks":
      return gitPrChecks(
        {
          cwd: String(params.cwd ?? params.path ?? "."),
          branch: typeof params.branch === "string" ? params.branch : undefined,
        },
        workspaceRoot,
        this.hooks.gitPrRunner,
      )
    case "git.pr.create":
      return gitPrCreate(
        {
          cwd: String(params.cwd ?? params.path ?? "."),
          title: typeof params.title === "string" ? params.title : undefined,
          body: typeof params.body === "string" ? params.body : undefined,
          base: typeof params.base === "string" ? params.base : undefined,
          draft: params.draft === true,
          pushIfNeeded: params.pushIfNeeded !== false,
        },
        workspaceRoot,
        this.hooks.gitPrRunner,
      )
    case "git.guideTour":
      return buildGitGuideTour(
        {
          cwd: String(params.cwd ?? params.path ?? "."),
          locale: typeof params.locale === "string" ? params.locale : undefined,
        },
        workspaceRoot,
      )
    case "git.worktree.list":
      return gitWorktreeList(String(params.cwd ?? params.path ?? "."), workspaceRoot)
    case "git.worktree.create":
      return gitWorktreeCreate(
        {
          cwd: String(params.cwd ?? "."),
          branch: typeof params.branch === "string" ? params.branch : "",
          prompt: typeof params.prompt === "string" ? params.prompt : undefined,
          baseBranch: typeof params.baseBranch === "string" ? params.baseBranch : undefined,
          path: typeof params.path === "string" ? params.path : undefined,
        },
        workspaceRoot,
      )
    case "git.worktree.remove":
      return gitWorktreeRemove(
        {
          cwd: String(params.cwd ?? "."),
          path: typeof params.path === "string" ? params.path : "",
        },
        workspaceRoot,
      )
    case "skills.list":
      return { skills: SKILLS }
    case "agent.diagnostics": {
      const session = this.store.getSession(String(params.sessionId ?? ""))
      if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
      const adapter = this.adapters.get(session.agent)
      if (!adapter?.diagnostics) throw Object.assign(new Error("native diagnostics are not supported by this agent"), { code: "unsupported" })
      const snapshot = await adapter.diagnostics(session.cwd || workspaceRoot, session.native_id ?? undefined)
      const processHealth = collectProcessHealth([adapter], this.adapters.lifecycleLog, session.agent)
      return {
        diagnostics: {
          ...snapshot,
          processHealth,
          ...(session.native_id ? { nativeId: session.native_id } : {}),
          permissionSource: session.permission_mode === "native" ? snapshot.permissionSource : "override",
        },
      }
    }
    case "diagnostics.snapshot": {
      const sessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : undefined
      const maxEvents = typeof params.maxEvents === "number" && Number.isFinite(params.maxEvents)
        ? Math.min(Math.max(1, Math.floor(params.maxEvents)), 200)
        : 120
      const agents = this.adapters.list().map((adapter) => {
        const id = adapter.spec.id
        const rawAvail = this.knownAvailability.get(id) ?? adapter.initialAvailability?.()
        const avail = rawAvail ? this.versionGate(adapter, rawAvail) : undefined
        const available = avail ? avail.available : !adapter.detect
        const version = this.agentVersions.get(id)
        const reason = !available && avail?.reason ? sanitizeDiagnosticText(avail.reason, 120) : undefined
        return {
          id,
          available,
          ...(version ? { version } : {}),
          ...(reason ? { reason } : {}),
        }
      })
      const processHealth = sanitizeProcessHealth(collectProcessHealth(this.adapters.list(), this.adapters.lifecycleLog))
      const session = sessionId ? this.store.getSession(sessionId) : undefined
      const agentSession = session
        ? await summarizeSessionAgentDiagnostics(
            this.adapters.get(session.agent),
            session.agent,
            session.cwd || workspaceRoot,
            session.permission_mode,
            session.native_id ?? undefined,
            this.hooks.diagnostics?.probeTimeoutMs ?? 3000,
          )
        : undefined
      const activity = this.activity()
      const snapshot: DaemonDiagnosticsSnapshot = {
        schemaVersion: 1,
        rudderdVersion: APP_VERSION,
        platform: this.hooks.platform ?? process.platform,
        arch: process.arch,
        uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
        memoryRssMiB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        connectedClients: this.hooks.diagnostics?.connectedClients?.() ?? 0,
        runningTurns: activity.runningTurns,
        pendingApprovals: activity.pendingApprovals,
        agents,
        processHealth,
        ...(agentSession ? { agentSession } : {}),
        turnActivity: this.store.turnActivitySummary(),
        events: this.diagnosticLog.recent(maxEvents),
      }
      return { snapshot }
    }
    case "commands.list":
      return this.listCommands(
        String(params.sessionId ?? ""),
        !params.sessionId && typeof params.agent === "string" && params.agent
          ? { agent: params.agent, cwd: typeof params.cwd === "string" ? params.cwd : "" }
          : undefined,
      )
    case "models.list":
      return this.listModels(params, context.deviceKey)
    case "dictation.polish.get":
      return { config: this.dictationPolish.getConfig() }
    case "dictation.polish.set": {
      if (typeof params.baseUrl === "string" && params.baseUrl.trim() && isRestrictedRemotePolishBaseUrl(params.baseUrl)) {
        const caller = context.deviceKey ? this.store.deviceByKey(context.deviceKey) : null
        if (caller && caller.kind !== SELF_DEVICE_KIND) {
          throw Object.assign(new Error("only this computer may target local or private endpoints"), { code: "forbidden" })
        }
      }
      const patch: DictationPolishPatch = {
        ...(params.enabled !== undefined ? { enabled: params.enabled === true } : {}),
        ...(params.includeProjectTerms !== undefined ? { includeProjectTerms: params.includeProjectTerms === true } : {}),
        ...(params.apiFormat !== undefined ? { apiFormat: params.apiFormat as DictationPolishFormat } : {}),
        ...(typeof params.baseUrl === "string" ? { baseUrl: params.baseUrl } : {}),
        ...(typeof params.apiKey === "string" ? { apiKey: params.apiKey } : {}),
        ...(params.clearApiKey === true ? { clearApiKey: true } : {}),
        ...(typeof params.model === "string" ? { model: params.model } : {}),
      }
      const config = await this.dictationPolish.setConfig(patch)
      this.broadcast(eventFrame("dictation.polish.changed", { config }))
      return { config }
    }
    case "dictation.polish.models":
      if (typeof params.baseUrl === "string" && params.baseUrl.trim() && isRestrictedRemotePolishBaseUrl(params.baseUrl)) {
        const caller = context.deviceKey ? this.store.deviceByKey(context.deviceKey) : null
        if (caller && caller.kind !== SELF_DEVICE_KIND) {
          throw Object.assign(new Error("only this computer may target local or private endpoints"), { code: "forbidden" })
        }
      }
      return this.dictationPolish.listModels({
        ...(params.apiFormat !== undefined ? { apiFormat: params.apiFormat as DictationPolishFormat } : {}),
        ...(typeof params.baseUrl === "string" ? { baseUrl: params.baseUrl } : {}),
        ...(typeof params.apiKey === "string" ? { apiKey: params.apiKey } : {}),
      })
    case "dictation.polish.test":
      if (typeof params.baseUrl === "string" && params.baseUrl.trim() && isRestrictedRemotePolishBaseUrl(params.baseUrl)) {
        const caller = context.deviceKey ? this.store.deviceByKey(context.deviceKey) : null
        if (caller && caller.kind !== SELF_DEVICE_KIND) {
          throw Object.assign(new Error("only this computer may target local or private endpoints"), { code: "forbidden" })
        }
      }
      return this.dictationPolish.testConnection({
        ...(params.apiFormat !== undefined ? { apiFormat: params.apiFormat as DictationPolishFormat } : {}),
        ...(typeof params.baseUrl === "string" ? { baseUrl: params.baseUrl } : {}),
        ...(typeof params.apiKey === "string" ? { apiKey: params.apiKey } : {}),
        ...(typeof params.model === "string" ? { model: params.model } : {}),
      })
    case "dictation.polish.run":
      return this.dictationPolish.polish({
        text: String(params.text ?? ""),
        terms: Array.isArray(params.terms) ? (params.terms as string[]) : undefined,
        locale: typeof params.locale === "string" ? params.locale : undefined,
      })
    case "scheduled.list":
      return {
        scheduled: this.store.listScheduled(typeof params.sessionId === "string" ? params.sessionId : undefined).map(scheduledPublic),
      }
    case "scheduled.cancel":
      return this.cancelScheduled(String(params.id ?? ""))
    case "draft.set": {
      const sessionId = String(params.sessionId ?? "")
      const text = String(params.text ?? "")
      const ifText = typeof params.ifText === "string" ? params.ifText : undefined
      return this.withSessionActor(sessionId, () => {
        this.requireMutationFree(sessionId)
        return this.setDraft(sessionId, text, ifText)
      })
    }
    case "draft.get": {
      const sessionId = String(params.sessionId ?? "")
      return this.withSessionActor(sessionId, () => this.getDraft(sessionId))
    }
    case "draft.list":
      return { drafts: this.store.listDrafts().map((row) => ({ sessionId: row.session_id, text: row.text, updatedAt: row.updated_at })) }
    case "device.registerPush":
      return this.registerPush(
        context.deviceKey,
        String(params.ticket ?? ""),
        params.prefs,
        params.liveStart,
        params.platform,
        params.deviceIdentity,
        params.locale,
      )
    case "device.list":
      return {
        devices: this.store.listDevices().map((row) => ({
          id: row.id,
          name: row.name,
          createdAt: row.created_at,
          kind: row.kind ?? "phone",
          origin: row.account_member_id != null ? "account" : "paired",
          lastSeenAt: row.last_seen_at ?? null,
          current: context.deviceKey !== undefined && row.session_key === context.deviceKey,
        })),
      }
    case "device.revoke": {
      const caller = this.requirePairedCaller(context.deviceKey, "only a paired device may revoke devices")
      const targetId = String(params.id ?? "")
      assertCanRevokeDevice(this.store, caller, targetId)
      return this.revokeDevice(targetId)
    }
    case "device.joinRequests":
      return { requests: this.hooks.introductions?.pending() ?? [] }
    case "device.joinAnswer": {
      const caller = this.requirePairedCaller(context.deviceKey, "only a paired device may answer device join requests")
      assertCanApproveJoin(caller)
      if (!this.hooks.introductions) throw Object.assign(new Error("this computer is not in an account"), { code: "not_found" })
      await this.hooks.introductions.answer(String(params.id ?? ""), params.approve === true)
      return { ok: true }
    }
    case "computer.approval.get":
      return { required: approvalRequired(this.store) }
    case "computer.approval.set": {
      if (typeof params.required !== "boolean") throw Object.assign(new Error("required must be true or false"), { code: "invalid" })
      const caller = this.requirePairedCaller(context.deviceKey, "only a paired device may change device approval")
      setApprovalRequired(this.store, caller, params.required)
      return { required: params.required }
    }
    case "preview.ports":
      return this.preview.listPorts()
    case "preview.session.targets": {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
      if (!sessionId) throw Object.assign(new Error("sessionId is required"), { code: "invalid" })
      return this.preview.listSessionTargets(sessionId, {
        ...(params.refresh === true ? { refresh: true } : {}),
      })
    }
    case "preview.dismiss": {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
      if (!sessionId) throw Object.assign(new Error("sessionId is required"), { code: "invalid" })
      return this.preview.dismissSessionTarget(sessionId, params.port as number)
    }
    case "preview.config.set": {
      const caller = context.deviceKey ? this.store.deviceByKey(context.deviceKey) : null
      if (!caller || caller.kind !== SELF_DEVICE_KIND) {
        throw Object.assign(new Error("only this computer may change preview settings"), { code: "forbidden" })
      }
      return this.preview.setConfig({
        ...(params.enabled !== undefined ? { enabled: params.enabled as boolean } : {}),
        ...(params.port !== undefined ? { port: params.port as number } : {}),
        ...(params.shared !== undefined ? { shared: params.shared as boolean } : {}),
      })
    }
    case "preview.push": {
      const caller = context.deviceKey ? this.store.deviceByKey(context.deviceKey) : null
      if (!caller || caller.kind !== SELF_DEVICE_KIND) {
        throw Object.assign(new Error("only this computer may push previews"), { code: "forbidden" })
      }
      return this.preview.pushToPhones({
        ...(typeof params.sessionId === "string" ? { sessionId: params.sessionId } : {}),
        ...(typeof params.scheme === "string" ? { scheme: params.scheme } : {}),
        port: params.port as number,
        ...(typeof params.path === "string" ? { path: params.path } : {}),
        ...(typeof params.label === "string" ? { label: params.label } : {}),
      })
    }
    case "preview.fetch": {
      const headers: Record<string, string> = {}
      if (params.headers && typeof params.headers === "object" && !Array.isArray(params.headers)) {
        for (const [key, value] of Object.entries(params.headers as Record<string, unknown>)) {
          if (typeof value === "string") headers[key] = value
        }
      }
      const body = context.binaryPayload
        ?? (typeof params.body === "string" && params.body.length > 0 ? Buffer.from(params.body, "base64") : null)
      return this.preview.fetch({
        ...(typeof params.host === "string" ? { host: params.host } : {}),
        ...(typeof params.scheme === "string" ? { scheme: params.scheme } : {}),
        port: params.port as number,
        ...(typeof params.method === "string" ? { method: params.method } : {}),
        ...(typeof params.path === "string" ? { path: params.path } : {}),
        headers,
        body,
        preferBinary: Boolean(context.preferBinary),
        allowChunked: params.allowChunked === true,
        ownerKey: context.deviceKey ?? "",
      })
    }
    case "preview.fetch.chunk": {
      return this.preview.fetchChunk({
        streamId: typeof params.streamId === "string" ? params.streamId : "",
        ...(typeof params.offset === "number" ? { offset: params.offset } : {}),
        ownerKey: context.deviceKey ?? "",
        preferBinary: Boolean(context.preferBinary),
        cancel: params.cancel === true,
      })
    }
    case "watch.stats": {
      const since = params.since
      if (typeof since !== "number" || !Number.isFinite(since) || since < 0) throw Object.assign(new Error("since must be a nonnegative number of milliseconds"), { code: "invalid" })
      return watchStats(this.store, since, Date.now())
    }
    case "watch.home":
      return this.watchHome()
    case "watch.session":
      return this.watchSession(String(params.sessionId ?? ""), typeof params.receiptId === "string" ? params.receiptId : undefined)
    case "usage.get":
      return { usage: await this.store.usageAsync(), machine: this.machine() }
    case "usage.summary":
      return this.usageSummary(params)
    case "usage.limits":
      return this.quotaLimits({ force: Boolean(params.force) })
    case "liveActivity.register": {
      if (params.scope === "computer") {
        if (!this.hooks.card) throw Object.assign(new Error("live activities are off"), { code: "failed" })
        return this.hooks.card.register({
          activityId: String(params.activityId ?? ""),
          pushToken: String(params.pushToken ?? ""),
          keepSeconds: typeof params.keepSeconds === "number" ? params.keepSeconds : Number(params.keepSeconds ?? 900),
          locale: reportedLanguage(params),
          deviceKey: context.deviceKey,
          ...(typeof params.startedAt === "number" && Number.isFinite(params.startedAt) ? { startedAt: params.startedAt } : {}),
        })
      }
      const sessionId = String(params.sessionId ?? "")
      return this.withSessionActor(sessionId, () =>
        this.requireLive().register({
          sessionId,
          activityId: String(params.activityId ?? ""),
          pushToken: String(params.pushToken ?? ""),
          keepSeconds: typeof params.keepSeconds === "number" ? params.keepSeconds : Number(params.keepSeconds ?? 900),
          locale: reportedLanguage(params),
          deviceKey: context.deviceKey,
        }),
      )
    }
    case "liveActivity.sync":
      if (!this.hooks.card) throw Object.assign(new Error("live activities are off"), { code: "failed" })
      return this.hooks.card.sync({
        deviceKey: context.deviceKey,
        activityId: typeof params.activityId === "string" && params.activityId.length > 0 ? params.activityId : null,
        stale: params.stale === true,
        ...(typeof params.startedAt === "number" && Number.isFinite(params.startedAt) ? { startedAt: params.startedAt } : {}),
      })
    case "liveActivity.end": {
      const activityId = String(params.activityId ?? "")
      if (!this.hooks.card && !this.hooks.live) throw Object.assign(new Error("live activities are off"), { code: "failed" })
      const deviceKey = context.deviceKey ?? ""
      if (this.hooks.card) await this.hooks.card.end(activityId, deviceKey)
      if (this.hooks.live) return this.hooks.live.end(activityId, deviceKey)
      return { ok: true }
    }
    case "handoff.list":
      return this.requireHandoff().list(params)
    case "handoff.observe":
      return this.requireHandoff().observe(params, budget)
    case "handoff.inspect":
      return this.requireHandoff().inspect(params)
    case "handoff.import":
      return this.requireHandoff().import(params)
    case "handoff.importEarlier":
      return this.withSessionMutation(String(params.id ?? ""), () => this.requireHandoff().importEarlier(params))
    case "handoff.takeover":
      return this.requireHandoff().takeover(params)
    case "handoff.cancelTakeover":
      return this.requireHandoff().cancelTakeover(params)
    case "handoff.release":
      return this.requireHandoff().release(params)
    default:
      throw Object.assign(new Error(`unknown method ${method}`), { code: "unknown_method" })
  }
}

function optionalNonNegInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value
  throw Object.assign(new Error(`invalid ${field}`), { code: "invalid" })
}
