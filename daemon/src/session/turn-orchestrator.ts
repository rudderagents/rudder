import { beginActivity, isMidSentenceTail } from "../turn-activity"
import { logActivity, progressed, progressStage, retrying } from "./activity"
import { markHandled } from "./background-handled"
import {
  CLOSED_TOOL,
  FAILED_TERMINAL_GRACE_MS,
  OPEN_PROVISIONAL_BUDGET_MS,
  PLAN_MARKS,
  PROVISIONAL_BACKGROUND_DEBOUNCE_MS,
  PROVISIONAL_MIN_INTERVAL_MS,
  PROVISIONAL_REUSE_MS,
  RUNNING_SUMMARY_NAMES_LIMIT,
  type QueuePause,
  type RunningTurn,
  type RunningTurnChangesSummary,
  type SessionServiceHost,
  type ToolOwnership,
  type TurnToolTrack,
  type WriteWindowClaim,
  MAX_WRITE_CLAIMS,
  firstLine,
} from "./service-types"
import { recordEffective } from "./effective-settings"
import {
  collectToolClaims,
  normalizePlanEntries,
  normalizeToolEvent,
  type ToolClaim,
} from "../cards/process-normalizer"
import { takeResultRows, type ResultBudget } from "../rpc-response"
import type { TurnExecutionIdentity, TurnTermination } from "../turn-termination"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { BUILTIN_AGENT_META } from "../adapter/core/builtin-metadata"
import type { AgentBehaviorFlags } from "../adapter/core/manifest"
import {
  AgentError,
  type AgentErrorInfo,
  loginCommand,
  unavailableCode,
} from "../adapter/agent-error"
import {
  copyError,
  copyOf,
  phoneCopy,
  type PhoneCopy,
} from "../phone-copy"
import { ruleMatches, steerControl } from "../v32"
import {
  unlessAborted,
  type AdapterImage,
  type AgentAdapter,
  type AgentEvent,
  type Availability,
  type ToolDiff,
} from "../adapter/types"
import { eventFrame } from "../protocol"
import type { ReplyImages } from "../handoff"
import type { ImportedRow } from "../handoff/claude-transcript"
import type { LiveTurnEnd } from "../live-activity"
import { firstPromptLine, firstSentence, type PushReason } from "../push"
import {
  messagePublic,
  NOTICE_PAYLOAD,
  TOOL_OUTPUT_LIMIT,
  truncateDiff,
  truncateUtf8,
  type PlanPayload,
  type SessionRow,
  type TurnNative,
  type TurnOutcome,
  parseUsage,
  type ToolPayload,
  type UsageTurn,
} from "../store"
import { removeAttachmentCopy, saveAttachment } from "../attachments"
import { pruneAgentImages as pruneStoredAgentImages } from "../agent-image-retention"
import { extractReplyCard } from "../cards/reply-choice-extractor"
import { collectTurnImages, TurnImageScan } from "../turn-images"
import { imagePreview } from "../image-preview"
import { mapConcurrent } from "../worker-pool"
import { resolveSafe, WORKSPACE_ROOT } from "../workspace"
import {
  canonicalPath,
  changesPublic,
  changesNames,
  changesTotals,
  archiveTurnSnapshot,
  classifyShellCommand,
  countTreeEdits,
  currentStates,
  diffSnapshots,
  headTransitionExcludedPaths,
  IncompleteSnapshotDiff,
  discardSnapshotArchive,
  ownFiles,
  previewSides,
  snapshotAvailable,
  snapshotPatch,
  skippedChanged,
  SNAPSHOT_TIMEOUT_MS,
  snapshotTree,
  summarizeToolDiffs,
  type ToolWindow,
  type TurnChanges,
  TURN_FILE_LIMIT,
  type TurnSnapshot,
} from "../turn-changes"

export async function generate(this: SessionServiceHost, sessionId: string, text: string, abort: AbortController, images: AdapterImage[] = []) {
  const signal = abort.signal
  let failure: string | undefined
  // `failure` as phone copy, for the done notice: the extension words it in the phone's language.
  let failureCopy: PhoneCopy | undefined
  // Reasoning blocks still open when the turn ends get closed so clients stop the timer.
  const openReasoning = new Set<string>()
  // Adapters may call back after reply() settles (stray stdout, late requests); those are dropped.
  let live = true
  let outcome: LiveTurnEnd = { phase: "done" }
  let settled = false
  // Set when the turn ends on a usage limit or a missing sign-in: the queue would only fail the same way.
  let pause: QueuePause | undefined
  let failureInfo: AgentErrorInfo | undefined
  const turnRow = this.latestTurns.get(sessionId)
  const continuation = turnRow?.client_message_id ? this.continuationTurns.get(turnRow.client_message_id) : undefined
  // A continuation's text is the agent's own summary: the done notice's 「你：…」 title fallback must not quote it.
  const noticePrompt = continuation ? "" : text
  if (turnRow?.client_message_id) this.continuationTurns.delete(turnRow.client_message_id)
  const startedAt = Date.now()
  const generation = this.store.getSession(sessionId)?.generation ?? 0
  let turnCwd: string | undefined
  let turnAgent: string | undefined
  let snapshot: Promise<TurnSnapshot | null> | undefined
  let snapshotDone = false
  let snapshotLate = false
  // The probe started beside a turn begun on the agent's last answer.
  let recheck: { adapter: AgentAdapter; probe: Promise<Availability> } | undefined
  const failUnavailable = (adapter: AgentAdapter, availability: Availability) => {
    const copy = phoneCopy.agentUnavailable(adapter.spec.label, availability.reasonCopy ?? availability.reason)
    failure = copy.text
    failureCopy = copy
    const command = loginCommand(adapter.spec.id, availability.reason)
    const needsLogin = unavailableCode(availability.reason) === "auth_required"
    if (needsLogin) {
      pause = "auth_required"
      failureInfo = { code: "auth_required", ...(command ? { command } : {}) }
    }
    this.appendError(sessionId, failure, needsLogin ? { code: "auth_required", ...(command ? { command } : {}) } : undefined, copy)
    outcome = { phase: "failed", result: failure }
    settled = true
  }
  this.turnTools.set(sessionId, {
    tools: new Map(),
    diffs: new Map(),
    images: new TurnImageScan(),
    startedAt,
    windows: new Map(),
    named: new Map(),
    shell: false,
  })
  this.replyDispositions.delete(sessionId)
  this.agentSpoke.delete(sessionId)
  this.followUpDue.delete(sessionId)
  this.stuckTurns.delete(sessionId)
  if (turnRow) {
    const execution = this.store.getTurn(turnRow.id)?.execution
    if (execution) this.health.set(sessionId, { identity: JSON.parse(execution) as TurnExecutionIdentity,
      lastCheckAt: startedAt, activity: beginActivity(startedAt),
      waiting: false, openTools: 0, openBackground: 0, pendingFinalization: false, transport: "unknown" })
  }
  let receiveTerminal!: () => void
  let rejectTerminal!: (error: Error) => void
  const terminal = new Promise<void>((resolve, reject) => { receiveTerminal = resolve; rejectTerminal = reject })
  this.terminalReceipts.set(sessionId, { resolve: receiveTerminal, reject: rejectTerminal })
  const guard = setInterval(() => {
    if (this.checkStuck(sessionId)) clearInterval(guard)
  }, this.guard.checkMs)
  guard.unref?.()
  try {
    const preparing = this.store.getSession(sessionId)
    if (!preparing) {
      outcome = { phase: "failed" }
      settled = true
      return
    }
    const adapter = this.adapters.get(preparing.agent)
    if (!adapter) {
      const copy = phoneCopy.agentUnknown(preparing.agent)
      failure = copy.text
      failureCopy = copy
      this.appendError(sessionId, failure, undefined, copy)
      outcome = { phase: "failed", result: failure }
      settled = true
      return
    }
    if (adapter.spec.minimumVersion) {
      await unlessAborted(this.settledAgentVersion(adapter).then(() => ({ ok: true })), signal)
      signal.throwIfAborted()
    }
    // Stale-while-revalidate: an agent last seen available starts on that answer while the probe runs again beside
    // it (a probe past its TTL took up to seconds: Codex app-server, Copilot's probe session). If the agent is gone
    // the spawn fails, and the catch below reports what the fresh probe says, as an awaited probe would have.
    const known = this.knownAvailability.get(adapter.spec.id)
    if (known?.available) recheck = { adapter, probe: this.availability(adapter) }
    const availability = known?.available
      ? this.versionGate(adapter, known)
      : adapter.detect
        ? await unlessAborted(this.availability(adapter), signal)
        : this.versionGate(adapter, { available: true })
    signal.throwIfAborted()
    if (!availability?.available) {
      if (availability) failUnavailable(adapter, availability)
      return
    }
    const preSession = this.store.getSession(sessionId)
    if (this.handoff && preSession?.agent === "claude" && preSession.native_id) {
      await unlessAborted(this.handoff.refreshRegistryNow().then(() => ({ ok: true })), signal)
    }
    // Settings can change while probes run. From this read to adapter.reply there is no asynchronous gap.
    signal.throwIfAborted()
    let session = this.store.getSession(sessionId)
    if (!session || session.generation !== preparing.generation || session.agent !== preparing.agent) {
      throw new Error("Session changed while preparing the agent turn")
    }
    turnAgent = session.agent
    // The folder was checked at create / patch; it may since have been swapped for a symlink out of the
    // workspace or into a dot folder. Check again right before the agent is started in it.
    let cwd: string
    try {
      // No folder means the workspace root itself.
      // Stays synchronous: the turn's start (state, steer, stop) is ordered around this check, and the awaited form lets a
      // steer or stop land before the agent is running (agent-events steer tests).
      cwd = session.cwd ? resolveSafe(session.cwd, this.hooks.workspaceRoot ?? WORKSPACE_ROOT) : WORKSPACE_ROOT
    } catch (error) {
      const copy = phoneCopy.cwdUnavailable(session.cwd || WORKSPACE_ROOT, copyOf(error) ?? (error instanceof Error ? error.message : String(error)))
      failure = copy.text
      failureCopy = copy
      this.appendError(sessionId, failure, undefined, copy)
      outcome = { phase: "failed", result: failure }
      settled = true
      return
    }
    turnCwd = cwd
    const track = this.turnTools.get(sessionId)
    if (track) track.cwd = cwd
    // The snapshot runs beside the agent's start instead of before it (up to its 5 s timeout on a big checkout):
    // nothing is written before the agent's first model response. One still running when the first tool event
    // arrives may have caught that tool's writes, so the turn then counts its tools' diffs (finishTurnChanges).
    const done = (taken: TurnSnapshot | null) => {
      snapshotDone = true
      if (taken && track) track.repoTop = taken.top
      return taken
    }
    snapshot = this.queueSnapshot(cwd).then(done, () => done(null))
    const running = this.turnTools.get(sessionId)
    if (turnRow && running) {
      this.runningTurns.set(sessionId, { turnId: turnRow.id, startedAt, cwd, snapshot, late: () => snapshotLate, track: running, epoch: 0 })
    }
    const recoveryId = turnRow?.client_message_id?.startsWith("limit-recovery/") ? turnRow.client_message_id : undefined
    if (!recoveryId) {
      const liveCatalog = this.modelCatalogs.get(session.agent)?.models
      const normalizationCatalog = liveCatalog ?? this.savedModelCatalog(session.agent)
      let candidateModel = session.model
      let candidateEffort = session.effort
      if (candidateModel && adapter.normalizeModelSelection) {
        const normalized = adapter.normalizeModelSelection(candidateModel, candidateEffort || undefined, normalizationCatalog)
        if (normalized?.changed) {
          candidateModel = normalized.model
          if (normalized.effort !== undefined) candidateEffort = normalized.effort
        }
      }
      // Only strip cross-model efforts from a fresh in-memory catalog; never erase effort using stale SQLite snapshots.
      if (liveCatalog && candidateModel && candidateEffort) {
        const entry = liveCatalog.find((item) => item.id === candidateModel)
        if (entry && !entry.efforts.includes(candidateEffort)) candidateEffort = ""
      }
      if (candidateModel !== session.model || candidateEffort !== session.effort) {
        const patched = this.store.patchSession(sessionId, {
          ...(candidateModel !== session.model ? { model: candidateModel } : {}),
          ...(candidateEffort !== session.effort ? { effort: candidateEffort } : {}),
        })
        if (patched) {
          session = patched
          this.notifySession(sessionId)
        }
      }
    }
    let expectedModel = session.model
    let expectedEffort = session.effort
    // default_model is a Claude model id; other agents fall back to their own default.
    const fallbackModel = this.agentFlags(session.agent)?.usesLegacyDefaultModel ? this.store.getMeta("default_model") : null
    const model = session.model || fallbackModel || undefined
    // Usage rows are keyed by this turn; agent and model are what the turn was started with.
    const turn: UsageTurn = { turnId: crypto.randomUUID(), agent: session.agent, model: model ?? "" }
    // §2 rule 3: checked again right before the agent starts; a terminal may have opened it meanwhile.
    if (this.handoff?.heldElsewhere(sessionId)) {
      throw copyError(phoneCopy.terminalTookOver(), { code: "held_elsewhere" })
    }
    const carry = this.carryOver(session, adapter.forks === true, text)
    const launch = this.modeForLaunch(session.agent, session.permission_mode || "ask")
    if (launch.persist) {
      const updated = this.store.patchSession(sessionId, { permissionMode: launch.mode })
      if (updated) this.notifySession(sessionId)
    }
    const identity = turnRow ? JSON.parse(this.store.getTurn(turnRow.id)?.execution ?? "null") as TurnExecutionIdentity | null : null
    const ownsExecution = () => live && (!identity || this.executionIsCurrent(identity))
    const launchPermission = launch.persist ? launch.mode : session.permission_mode
    const receipt = recoveryId && this.store.getSend({ sessionId, deviceId: "daemon:limit", clientMessageId: recoveryId, requestHash: "" })
    const accepted = receipt ? JSON.parse(receipt.result).recovery as { agent: string; model: string } | undefined : undefined
    const requireRecoveryOwner = (current: SessionRow | null) => {
      if (!recoveryId) return
      if (!current || current.archived || !identity || !ownsExecution() || !accepted || current.agent !== accepted.agent
        || current.model !== accepted.model || (identity.nativeSessionId && identity.nativeSessionId !== current.native_id)) {
        throw Object.assign(new Error("The accepted recovery no longer owns the session"), { code: "conflict" })
      }
      // Preparing a queued recovery counts as running and can mask a terminal behind the holder's conflict flag.
      const holder = this.handoff?.holder(current, true)
      if (holder?.kind === "terminal" || holder?.conflict) throw copyError(phoneCopy.terminalTookOver(), { code: "held_elsewhere" })
    }
    if (recoveryId && turnRow) {
      requireRecoveryOwner(session)
      if (!this.store.beginRecoveryDelivery(sessionId, recoveryId, turnRow.id)) throw new Error("This recovery was already dispatched")
    }
    let generationClaimed = false
    await Promise.race([terminal, adapter.reply(carry.text ?? text, {
      sessionId,
      executionIdentity: identity ?? undefined,
      assertLaunchCurrent: () => {
        signal.throwIfAborted()
        const latest = this.store.getSession(sessionId)
        requireRecoveryOwner(latest)
        if (!latest || !ownsExecution() || latest.agent !== session.agent || latest.generation !== session.generation
          || latest.permission_mode !== launchPermission || latest.cwd !== session.cwd || latest.model !== expectedModel
          || latest.effort !== expectedEffort || latest.speed !== session.speed || latest.context_window !== session.context_window
          || (this.agentFlags(session.agent)?.usesLegacyDefaultModel && !expectedModel && this.store.getMeta("default_model") !== fallbackModel)) {
          throw Object.assign(new Error("Session settings changed while the agent was starting; resend with the current settings"), { code: "conflict" })
        }
        if (!generationClaimed && turnRow?.generation_delivery === "pending") {
          if (!this.store.claimGenerationSubmission(turnRow.id)) throw new Error("This message already has a generation submission")
          generationClaimed = true
          this.adapters.lifecycleLog?.recordHandoff(session.agent, sessionId, "submission_claimed")
        }
      },
      ...(continuation ? { continuation: { key: continuation.key, delivery: continuation.delivery } } : {}),
      emit: (event) => {
        if (!ownsExecution()) return undefined
        if (event.type === "selectionNormalized") {
          if (!recoveryId) {
            const latest = this.store.getSession(sessionId)
            if (latest && latest.model === expectedModel && latest.effort === expectedEffort) {
              const nextModel = event.model ?? expectedModel
              const nextEffort = event.effort ?? expectedEffort
              if (nextModel !== expectedModel || nextEffort !== expectedEffort) {
                const patched = this.store.patchSession(sessionId, {
                  ...(nextModel !== expectedModel ? { model: nextModel } : {}),
                  ...(nextEffort !== expectedEffort ? { effort: nextEffort } : {}),
                })
                if (patched) {
                  expectedModel = patched.model
                  expectedEffort = patched.effort
                  turn.model = patched.model || fallbackModel || ""
                  this.notifySession(sessionId)
                }
              }
            }
          }
          return undefined
        }
        if (event.type === "tool" && !snapshotDone) snapshotLate = true
        // A report arriving after the user changed model / effort belongs to the choice this turn started with.
        if (event.type === "effective") event = { ...event, choice: { agent: session.agent, model: expectedModel, effort: expectedEffort } }
        return this.handleEvent(sessionId, turn, event, openReasoning, identity ?? undefined)
      },
      askPermission: (request, withdraw) =>
        ownsExecution() ? this.askPermission(sessionId, request, withdraw, signal) : Promise.resolve(null),
      askQuestion: (request, withdraw) =>
        ownsExecution() ? this.askQuestion(sessionId, request, withdraw, signal) : Promise.resolve(null),
      cwd,
      model,
      contextWindow: session.context_window ?? undefined,
      // A model known to refuse an effort runs at its own default; the session keeps the choice for other models.
      effort: model && this.effortRefused(session.agent).has(model) ? undefined : session.effort || undefined,
      speed: session.speed || undefined,
      permissionMode: launch.mode,
      nativeId: session.native_id ?? undefined,
      nativeResumeAt: session.native_resume_at ?? undefined,
      requireNativeSession: !!session.native_id && (session.origin === "terminal" || this.store.getMeta(`prepared_native:${session.id}`) === session.native_id),
      ...carry.fork,
      images: images.length > 0 ? images : undefined,
      allowsCommand: (command) => ruleMatches(this.rules, sessionId, command),
      reviewNote: (toolId) => {
        const entry = this.reviewNotes.get(toolId)
        this.reviewNotes.delete(toolId)
        return entry?.note
      },
      signal,
    })])
    await this.waitForLimitBackground(sessionId, signal)
    const health = this.health.get(sessionId)
    if (turnRow && this.latestTurns.get(sessionId)?.limit_message_id && !signal.aborted) {
      if (!health?.confirmedResult && (!health?.terminalStatus || health.terminalStatus === "completed")) {
        // reply() returning without a result is not an acknowledgement from the owning process.
        signal.addEventListener("abort", receiveTerminal, { once: true })
        try {
          this.checkStuck(sessionId)
          await terminal
        } finally {
          signal.removeEventListener("abort", receiveTerminal)
        }
      }
      if (health?.confirmedResult) this.cancelLimitResume(sessionId)
    }
    const engineTerminal = health?.terminalStatus
    if (engineTerminal === "failed") throw new Error("Agent reported failed completion")
    if (engineTerminal === "interrupted") {
      this.cancelLimitResume(sessionId)
      outcome = { phase: "interrupted" }
      settled = true
    }
  } catch (error) {
    settled = true
    // Set outcome before any DB calls so a storage failure in catch never falls through to "done" in finally.
    const initialDetail = error instanceof Error ? error.message : "adapter failed"
    outcome = signal.aborted ? { phase: "interrupted" } : { phase: "failed", result: `Error: ${initialDetail}` }
    const persist = (label: string, step: () => void) => {
      try {
        step()
      } catch (persistError) {
        console.warn(`rudderd: handling ${sessionId}'s turn failure: ${label} failed:`, persistError)
      }
    }
    await this.waitForLimitBackground(sessionId, signal)
    if (signal.aborted) {
      persist("appending cancelled notice", () => {
        this.appendMessage({
          id: crypto.randomUUID(),
          session_id: sessionId,
          kind: "text",
          role: "assistant",
          text: "Cancelled.",
          payload: NOTICE_PAYLOAD,
          created_at: Date.now(),
        })
      })
      outcome = { phase: "interrupted" }
    } else if (recheck && !(await recheck.probe).available) {
      // `availability()` already applied the version gate to its answer.
      const availability = await recheck.probe
      const copy = phoneCopy.agentUnavailable(recheck.adapter.spec.label, availability.reasonCopy ?? availability.reason)
      failure = copy.text
      failureCopy = copy
      const command = loginCommand(recheck.adapter.spec.id, availability.reason)
      const needsLogin = unavailableCode(availability.reason) === "auth_required"
      if (needsLogin) {
        pause = "auth_required"
        failureInfo = { code: "auth_required", ...(command ? { command } : {}) }
      }
      outcome = { phase: "failed", result: failure }
      persist("appending unavailable error", () => {
        this.appendError(sessionId, failure!, needsLogin ? { code: "auth_required", ...(command ? { command } : {}) } : undefined, copy)
      })
    } else {
      const detail = initialDetail
      failure = `Error: ${detail}`
      outcome = { phase: "failed", result: failure }
      const observed = turnRow && this.store.currentTurnLimit(sessionId)
      const identity = this.health.get(sessionId)?.identity
      const exitedAtLimit = observed && observed.turnId === turnRow?.id && identity && this.ownsLimitExecution(identity) && error instanceof AgentError
        && error.info.code === "agent_exited" && !this.backgroundOpen.has(sessionId)
      const info = exitedAtLimit ? { code: "usage_limit" as const, resetsAt: observed.resetsAt } : await this.agentErrorInfo(sessionId, error, detail)
      if (observed && info?.code !== "usage_limit") persist("cancelling limit resume", () => this.cancelLimitResume(sessionId))
      failureInfo = info
      if (info?.code === "auth_required" || info?.code === "usage_limit") persist("recording stop", () => this.recordStop(sessionId, info.code))
      if (info?.code === "usage_limit" || info?.code === "auth_required") pause = info.code
      // A "yes" can be cached for long (Claude: 30 min); a sign-in failure says it no longer holds.
      if (info?.code === "auth_required") this.forgetAvailability(sessionId)
      failureCopy = copyOf(error)
      if (turnRow && info?.code === "usage_limit") {
        persist("publishing turn limit", () => {
          this.publishTurnLimit(sessionId, turnRow.id, { resetsAt: info.resetsAt, terminal: { text: failure!, copy: failureCopy } })
        })
      } else {
        persist("appending error", () => this.appendError(sessionId, failure!, info, failureCopy))
      }
    }
  } finally {
    live = false
    clearInterval(guard)
    // perf-1112 round two: the phone hears idle, and a queued message starts, before the turn's git work. Only the
    // end snapshot is taken in order (queued ahead of any next turn's start snapshot of the folder); the diff, the
    // counts and the stored changes follow in `finishTurnChanges`, which then sends the session again.
    const track = this.turnTools.get(sessionId)
    const endedAt = Date.now()
    const gitEnd = snapshot && turnCwd && !snapshotLate
      ? {
          before: snapshot,
          after: snapshot.then((before) => (before && turnCwd ? this.queueSnapshot(turnCwd).catch(() => null) : null)),
        }
      : undefined
    let ownership: Promise<ToolOwnership | undefined> | undefined
    let recorded: TurnOutcome | undefined
    try {
      if (gitEnd && track) ownership = this.toolOwnership(sessionId, track, endedAt, gitEnd.before).catch((error: unknown) => {
        console.warn(`rudderd: path ownership for ${sessionId} could not be resolved:`, error)
        return undefined
      })
      if (track) this.keepToolClaims(sessionId, track, endedAt)
      if (turnRow) {
        const phase = signal.aborted ? "interrupted" : settled ? outcome.phase : "done"
        recorded = this.recordTurnOutcome(sessionId, turnRow.id, phase, failure, endedAt, track, failureCopy)
      }
    } catch (error) {
      console.warn(`rudderd: recording turn ${turnRow?.id ?? "?"} failed:`, error)
    }
    const scan = track?.images
    this.turnTools.delete(sessionId)
    for (const [toolId, entry] of this.reviewNotes) {
      if (entry.sessionId === sessionId && (!entry.turnId || !turnRow?.id || entry.turnId === turnRow.id)) {
        this.reviewNotes.delete(toolId)
      }
    }
    // These write the db. A failed write (disk full, a locked file) is logged and the turn still ends: skipping the
    // rest would leave the session generating, busy to every send, until rudderd restarts.
    const survive = (label: string, step: () => void) => {
      try {
        step()
      } catch (error) {
        console.warn(`rudderd: ending ${sessionId}'s turn: ${label} failed:`, error)
      }
    }
    survive("closing reasoning", () => {
      for (const id of openReasoning) this.streamReasoning(sessionId, id, "", true)
    })
    survive("flushing the stream", () => this.flushStream(sessionId))
    survive("dropping the stream", () => this.dropStream(sessionId))
    this.preview.clearSessionScanOffsets(sessionId)
    if (scan && turnCwd && !scan.isEmpty) await this.attachTurnImages(sessionId, turnRow?.id ?? crypto.randomUUID(), scan, turnCwd)
    survive("cancelling open approvals", () => this.rejectPendingFor(sessionId))
    if (this.aborts.get(sessionId) === abort) {
      this.aborts.delete(sessionId)
      this.openAsks.delete(sessionId)
      this.skippedQuestionTurns.delete(sessionId)
    }
    this.generating.delete(sessionId)
    this.replyDeliveries.delete(sessionId)
    if (signal.aborted) outcome = { phase: "interrupted" }
    if (turnRow && (outcome.phase === "interrupted" || outcome.phase === "failed")) {
      survive("expiring reply cards", () => {
        for (const saved of this.store.expireReplyCards(turnRow)) {
          this.broadcast(eventFrame("message.append", messagePublic(saved)))
          this.pushTail(sessionId)
        }
      })
    }
    this.terminalReceipts.delete(sessionId)
    let endedBy: string = signal.aborted ? "interrupted" : settled ? outcome.phase : "done"
    if (turnRow) {
      try {
        const rawTerm = this.store.getTurn(turnRow.id)?.termination
        if (rawTerm) {
          const parsed = JSON.parse(rawTerm) as { cause?: string }
          if (parsed.cause) endedBy = parsed.cause
        }
      } catch {}
    }
    logActivity(this, sessionId, endedBy)
    this.health.delete(sessionId)
    if (!signal.aborted && !settled) outcome = { phase: "done", result: this.assistantSentence(sessionId) }
    if (turnRow && !signal.aborted && outcome.phase === "done") {
      survive("extracting reply card", () => {
        const candidate = this.store.turnTailTextForReplyCard(turnRow)
        if (!candidate) return
        const card = extractReplyCard(candidate.text, { messageId: candidate.id })
        if (!card) return
        const existingPayload = candidate.payload ? JSON.parse(candidate.payload) : {}
        const saved = this.store.insertMessage({
          ...candidate,
          payload: JSON.stringify({ ...existingPayload, replyCard: card }),
        })
        this.broadcast(eventFrame("message.append", messagePublic(saved)))
      })
    }
    // Drop the speech-pause count before the phone hears done, so the closing idle is a real close. The list stays,
    // with anything still marked running put down as cancelled: nobody reports on it after the turn.
    this.backgroundOpen.delete(sessionId)
    this.backgroundPaused.delete(sessionId)
    this.closeBackground(sessionId)
    const silent = signal.aborted && this.stuckTurns.has(sessionId)
    survive("recording the turn's phase", () => this.emitTurn(sessionId, outcome.phase))
    const end: LiveTurnEnd = {
      ...outcome,
      ...(failureInfo ? { reason: failureInfo } : {}),
      ...(silent ? { silent } : {}),
      ...(outcome.phase === "failed" && failureCopy ? { copy: failureCopy } : {}),
    }
    this.steps.delete(sessionId)
    // Clear the running turn before broadcasting idle so the closing upsert never carries stale runningChanges.
    // Nothing awaits before `turnEnds` is populated below, so change reads wait for the settled record.
    if (turnRow) this.clearRunningTurn(sessionId, turnRow.id)
    // The lock screen waits for the changes: the card and the notice both show them.
    this.emitStatus(sessionId, "idle", { holdLive: true })
    // The turn's rows are flushed; clear live-tail throttle so the final turn-end tail fires immediately.
    this.lastLiveTailAt.delete(sessionId)
    this.pushTail(sessionId)
    this.agentSpoke.delete(sessionId)
    this.followUpDue.delete(sessionId)
    this.stuckTurns.delete(sessionId)
    try {
      this.handoff?.turnEnded(sessionId)
    } catch (error) {
      console.warn(`rudderd: handoff bookkeeping after ${sessionId}'s turn failed:`, error)
    }
    // Read now: by the time the changes are counted a queued message may have started the next turn.
    const reply = failure === undefined && !silent && recorded?.phase !== "failed" ? this.assistantSentence(sessionId) : undefined
    // Before a queued message starts: its words win.
    if (!signal.aborted) survive("naming from the reply", () => this.nameFromReply(sessionId, reply))
    if (pause && !signal.aborted) {
      this.pausedQueues.set(sessionId, pause)
      if (this.outbound.get(sessionId)?.length) this.broadcast(this.queueFrame(sessionId, this.outbound.get(sessionId)))
      if (turnRow && failureInfo?.code === "usage_limit" && failureInfo.resetsAt !== undefined) {
        this.scheduleLimitResume(sessionId, turnRow.id, failureInfo.resetsAt)
        const pending = this.store.getLimitResume(sessionId)
        if (pending?.turn_id === turnRow.id && this.limitResumeDueAt(pending) <= Date.now()) this.armLimitResume(pending)
      }
    }
    // After this turn's idle: a queued message starts the next turn, and its running must be the last status the
    // phone hears (flushing first broadcast running, then this turn's idle over it).
    this.flushOutbound(sessionId)
    if (turnRow && recorded) {
      const turnId = turnRow.id
      const ended = this.finishTurnChanges({ sessionId, turnId, generation, startedAt, endedAt, cwd: turnCwd, git: gitEnd, track, ownership, outcome: recorded })
        .catch((error: unknown) => console.warn(`rudderd: recording turn ${turnId}'s changes failed:`, error))
        .then((changes) => {
          // A newer turn owns the card even after it has finished.
          const ownsCard = this.latestTurns.get(sessionId)?.id === turnId
            && (this.store.getSession(sessionId)?.generation ?? 0) === generation
          const emitLiveIdle = ownsCard && !this.generating.has(sessionId)
          const push = !signal.aborted || silent
            ? this.buildTurnEndPushData(sessionId, noticePrompt, failure, failureInfo, silent, failureCopy, { ...recorded, changes: changes ?? undefined }, reply, turnId)
            : undefined
          this.publishDomainEvent({
            type: "turn.finished",
            sessionId,
            turnId,
            agent: turnAgent,
            ownsCard,
            emitLiveIdle,
            cardEnd: end,
            changes: changes ?? undefined,
            push,
          })
        })
      const pending = this.turnEnds.get(sessionId) ?? new Map<string, Promise<void>>()
      this.turnEnds.set(sessionId, pending)
      pending.set(turnId, ended)
      const clear = () => {
        pending.delete(turnId)
        if (pending.size === 0) this.turnEnds.delete(sessionId)
      }
      void ended.then(clear, (error: unknown) => {
        clear()
        console.warn(`rudderd: finalizing turn ${turnId} failed:`, error)
      })
    } else {
      const emitLiveIdle = !this.generating.has(sessionId)
      const push = !signal.aborted || silent
        ? this.buildTurnEndPushData(sessionId, noticePrompt, failure, failureInfo, silent, failureCopy, recorded, reply, turnRow?.id)
        : undefined
      this.publishDomainEvent({
        type: "turn.finished",
        sessionId,
        turnId: turnRow?.id,
        agent: turnAgent,
        ownsCard: true,
        emitLiveIdle,
        cardEnd: end,
        push,
      })
    }
  }
}

function pathsOverlap(a: string, b: string): boolean {
  const normA = resolve(a)
  const normB = resolve(b)
  return normA === normB || normA.startsWith(`${normB}${sep}`) || normB.startsWith(`${normA}${sep}`)
}

function writeStatsOf(track: TurnToolTrack, repoTop?: string): {
  windows: ToolWindow[]
  shell: boolean
  ranGitCommit: boolean
  ranGitMerge: boolean
} {
  const windows: ToolWindow[] = []
  let shell = false
  let ranGitCommit = false
  let ranGitMerge = false
  for (const [toolId, entry] of track.tools.entries()) {
    if (entry.status === "declined") continue
    const window = track.windows.get(toolId)
    if (entry.kind === "edit") {
      if ((track.named.get(toolId)?.length ?? 0) === 0 && window) windows.push(window)
    } else if (entry.kind === "execute") {
      const command = entry.detail || entry.title
      const classified = classifyShellCommand(command, repoTop)
      if (classified.gitCommit) ranGitCommit = true
      if (classified.gitMerge) ranGitMerge = true
      if (classified.canMutate) {
        shell = true
        if (window) windows.push(window)
      }
    }
  }
  return { windows, shell, ranGitCommit, ranGitMerge }
}

export function trackTool(this: SessionServiceHost, sessionId: string, event: Extract<AgentEvent, { type: "tool" }>, diffs: ToolDiff[] | undefined) {
  const track = this.turnTools.get(sessionId)
  if (!track) return
  const running = this.runningTurns.get(sessionId)
  if (running?.track === track) running.epoch++
  const known = track.tools.get(event.id)
  // A new id goes to the end, so the last entry is the tool started last; an update keeps its place.
  const exitCode = event.exitCode ?? known?.exitCode
  const kind = event.kind !== "other" ? event.kind : (known?.kind ?? event.kind)
  const detail = event.detail || known?.detail || ""
  const title = event.title || known?.title || ""
  track.tools.set(event.id, { title, status: event.status, kind, detail, ...(exitCode !== undefined ? { exitCode } : {}) })
  if (diffs?.length) track.diffs.set(event.id, diffs)
  if (kind === "edit" || diffs?.length) track.images.notePaths((event.diffs ?? []).map((diff) => diff.path))
  // A tool waiting for approval is not running yet; its window opens with the first event past pending.
  const now = Date.now()
  const window = track.windows.get(event.id) ?? (event.status === "pending" ? undefined : { start: now })
  if (window) {
    if (window.end === undefined && CLOSED_TOOL.has(event.status)) window.end = now
    track.windows.set(event.id, window)
  }
  const canMutateShell = kind === "execute" && classifyShellCommand(detail || title, track.repoTop ?? track.cwd).canMutate
  if (canMutateShell) track.shell = true
  const paths = (event.diffs ?? []).map((diff) => diff.path)
  if (kind === "edit" && detail && !detail.includes("\n")) paths.push(detail)
  if (paths.length > 0) track.named.set(event.id, [...new Set([...(track.named.get(event.id) ?? []), ...paths])])
  if (
    running?.track === track &&
    ((Boolean(diffs?.length) && event.status !== "pending" && event.status !== "declined") ||
      (CLOSED_TOOL.has(event.status) && event.status !== "declined" && (kind === "edit" || canMutateShell)))
  ) {
    scheduleProvisionalSummary(this, sessionId, running)
  }
}

/** The paths a turn's tools named, with the window of the tool that named it. Declined tools wrote nothing. */
export function claimsOf(this: SessionServiceHost, sessionId: string, track: TurnToolTrack, now: number): ToolClaim[] {
  return collectToolClaims(sessionId, track, now, WORKSPACE_ROOT)
}

/** What `ownFiles` needs to cut a turn's diff to the files its tools account for, read as the turn ends. */
export async function toolOwnership(this: SessionServiceHost, sessionId: string, track: TurnToolTrack, endedAt: number, snapshot: Promise<TurnSnapshot | null>): Promise<ToolOwnership> {
  const own = this.claimsOf(sessionId, track, endedAt)
  const live: ToolClaim[] = []
  for (const [otherId, other] of this.turnTools) {
    if (otherId !== sessionId && other.startedAt <= endedAt) {
      live.push(...this.claimsOf(otherId, other, endedAt))
    }
  }
  const parallel = [...this.toolClaims, ...live]
    .filter((claim) => claim.sessionId !== sessionId && claim.start <= endedAt && claim.end >= track.startedAt)
  const before = await snapshot
  const ownWrite = writeStatsOf(track, before?.top)
  const otherWindows: ToolWindow[] = []
  for (const claim of this.writeClaims) {
    if (claim.sessionId === sessionId || claim.start > endedAt || claim.end < track.startedAt) continue
    if (before && !pathsOverlap(claim.cwd, before.top)) continue
    otherWindows.push({ start: claim.start, end: claim.end })
  }
  for (const [otherId, other] of this.turnTools) {
    if (otherId === sessionId || other.startedAt > endedAt) continue
    if (before && !pathsOverlap(other.cwd ?? WORKSPACE_ROOT, before.top)) continue
    for (const window of writeStatsOf(other, before?.top).windows) {
      // Only closed windows contribute tight slack suppression so an unrelated long-running shell command
      // cannot swallow a concurrent fast writer's file when event delivery lags past 50 ms.
      if (window.end === undefined) continue
      otherWindows.push({ start: window.start, end: window.end })
    }
  }
  const otherPaths = new Set(parallel.map((claim) => claim.path).filter((path) => {
    if (!before) return false
    const within = relative(before.top, path)
    return within !== ".." && !within.startsWith(`..${sep}`) && !isAbsolute(within)
  }))
  const ownPaths = new Set(own.map((claim) => claim.path))
  const paths = [...new Set([...ownPaths, ...otherPaths])]
  const canonical = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  // This runs after settlement. Bound the whole lookup; unresolved paths keep their lexical form.
  const resolvePaths = mapConcurrent(paths, 12, async (path) => {
    if (timedOut) return
    const result = await canonicalPath(path)
    if (!timedOut) canonical.set(path, result)
  })
  await Promise.race([
    resolvePaths,
    new Promise<void>((done) => {
      timer = setTimeout(() => {
        timedOut = true
        done()
      }, 1000)
    }),
  ])
  clearTimeout(timer)
  timedOut = true
  const resolved = (entries: ReadonlySet<string>) => new Set([...entries].map((path) => canonical.get(path) ?? path))
  return {
    windows: ownWrite.windows,
    otherWindows,
    named: resolved(ownPaths),
    others: resolved(otherPaths),
    shell: ownWrite.shell,
    ranGitCommit: ownWrite.ranGitCommit,
    ranGitMerge: ownWrite.ranGitMerge,
  }
}

/** Keeps this turn's named paths and write windows for the turns still running; drops claims no running turn overlaps. */
export function keepToolClaims(this: SessionServiceHost, sessionId: string, track: TurnToolTrack, endedAt: number) {
  const own = this.claimsOf(sessionId, track, endedAt)
  const running = [...this.turnTools].filter(([id]) => id !== sessionId).map(([, other]) => other.startedAt)
  const floor = running.length > 0 ? Math.min(...running) : Number.POSITIVE_INFINITY
  this.toolClaims = [...this.toolClaims, ...own].filter((claim) => claim.end >= floor)
  const addedWrites: WriteWindowClaim[] = writeStatsOf(track, track.repoTop ?? track.cwd).windows.map((window) => ({
    sessionId,
    cwd: track.repoTop ?? track.cwd ?? WORKSPACE_ROOT,
    start: window.start,
    end: window.end ?? endedAt,
  }))
  this.writeClaims = [...this.writeClaims, ...addedWrites]
    .filter((claim) => claim.end >= floor)
    .slice(-MAX_WRITE_CLAIMS)
}

/** the turn's picture files as `kind:"image"` rows after its reply. Row ids are per turn, so a replay adds none. */
/**
 * Handoff: the pictures terminal replies name, copied as a phone turn's (`attachTurnImages`) and returned as image
 * rows for the caller to store after their reply. Copies stay staged (`pending_agent_images`) until `settle`, so a
 * crash before the rows commit leaves nothing behind. Failures are logged and give no rows: the text still imports.
 */
export async function replyImages(this: SessionServiceHost, sessionId: string, cwd: string, rows: ImportedRow[]): Promise<ReplyImages> {
  const root = cwd || WORKSPACE_ROOT
  const images = new Map<string, ImportedRow[]>()
  const staged: string[] = []
  const discard = async () => {
    for (const attachmentId of staged) {
      await this.recoverAgentImage({ attachmentId, sessionId, cwd: root })
      this.handoffImageCopies.delete(attachmentId)
    }
  }
  try {
    for (const row of rows) {
      if (row.kind !== "text" || row.role !== "assistant" || row.payload.includes('"notice":true')) continue
      const scan = new TurnImageScan()
      scan.noteText(row.id, row.text)
      if (scan.isEmpty) continue
      const out: ImportedRow[] = []
      for (const [index, image] of (await collectTurnImages(await scan.pictures(), root)).entries()) {
        const id = `${row.id}-img-${index}`
        if (this.store.getMessage(id)) continue
        const preview = await imagePreview(image.bytes)
        const saved = await saveAttachment(root, sessionId, image.fileName, image.bytes, undefined, (attachmentId) => {
          this.store.stageAgentImage(attachmentId, sessionId, id, root)
          this.handoffImageCopies.add(attachmentId)
          staged.push(attachmentId)
        })
        out.push({
          id,
          kind: "image",
          role: "assistant",
          text: "",
          createdAt: row.createdAt,
          payload: JSON.stringify({
            imported: true,
            id: saved.id,
            name: saved.name,
            bytes: saved.bytes,
            mediaType: image.mediaType,
            width: image.width,
            height: image.height,
            fileName: image.fileName,
            ...(image.sourcePath ? { sourcePath: image.sourcePath } : {}),
            ...(image.mentions.length ? { mentions: image.mentions } : {}),
            ...(preview ? { preview } : {}),
          }),
        })
      }
      if (out.length) images.set(row.id, out)
    }
  } catch (error) {
    console.warn(`rudderd: copying the pictures ${sessionId}'s terminal replies name failed:`, error)
    await discard()
    return { rows: new Map(), settle: () => {}, discard: async () => {} }
  }
  return {
    rows: images,
    settle: () => {
      if (staged.length === 0) return
      this.store.rememberAttachmentRoot(sessionId, root)
      // Keep the ids for discard if the enclosing transaction rolls back after settling.
      for (const attachmentId of staged) this.store.finishAgentImage(attachmentId)
      for (const attachmentId of staged) this.handoffImageCopies.delete(attachmentId)
      this.scheduleImagePrune()
    },
    discard,
  }
}

export async function attachTurnImages(this: SessionServiceHost, sessionId: string, turnId: string, scan: TurnImageScan, cwd: string) {
  try {
    const images = await collectTurnImages(scan.pictures(), cwd)
    for (const [index, image] of images.entries()) {
      await this.storeImage(sessionId, {
        type: "image",
        id: `${turnId}-img-${index}`,
        name: image.fileName,
        mediaType: image.mediaType,
        width: image.width,
        height: image.height,
        bytes: image.bytes,
        fileName: image.fileName,
        sourcePath: image.sourcePath,
        mentions: image.mentions,
      })
    }
  } catch (error) {
    console.warn(`rudderd: attaching ${sessionId}'s turn images failed:`, error)
  }
}

/**
 * r47: writes the turn's `lastTurn` as the turn ends, before any git work. A turn fails when the agent errored, or
 * when its last tool failed (the one the fold keeps in view); the reason is that tool's title. `finishTurnChanges`
 * adds what it changed.
 */
export function recordTurnOutcome(this: SessionServiceHost, 
  sessionId: string,
  turnId: string,
  phase: LiveTurnEnd["phase"],
  failure: string | undefined,
  endedAt: number,
  track: TurnToolTrack | undefined,
  failureCopy?: PhoneCopy,
): TurnOutcome {
  const row = this.store.getTurn(turnId)
  const termination = row?.termination ? JSON.parse(row.termination) as TurnTermination : undefined
  const reply = this.replyDispositions.get(sessionId)
  const outcome: TurnOutcome = { phase, endedAt, replyDisposition: reply?.value ?? "unknown",
    ...(reply ? { finalMessageIds: reply.nativeMessageIds } : {}),
    ...(termination ? { termination } : phase === "interrupted" || phase === "failed"
      ? { termination: { cause: phase === "failed" ? "engine_error" : "unknown", requestedAt: endedAt } as TurnTermination } : {}) }
  const lastTool = track ? [...track.tools.entries()].at(-1) : undefined
  if (phase === "interrupted" && this.stuckTurns.has(sessionId)) {
    outcome.reason = "agent_silent"
  } else if (phase === "failed" && failure) {
    outcome.reason = firstLine(failure.replace(/^Error: /, ""))
    if (failureCopy) outcome.reasonCopy = failureCopy
  } else if (phase === "done" && lastTool?.[1].status === "failed") {
    outcome.phase = "failed"
    outcome.reason = firstLine(lastTool[1].title)
    outcome.toolId = lastTool[0]
    if (lastTool[1].exitCode !== undefined) outcome.exitCode = lastTool[1].exitCode
  }
  this.setTurnOutcome(sessionId, turnId, outcome)
  return outcome
}

export function setTurnOutcome(this: SessionServiceHost, sessionId: string, turnId: string, outcome: TurnOutcome) {
  const prompt = this.store.setTurnOutcome(turnId, outcome)
  if (prompt) this.broadcast(eventFrame("message.append", messagePublic(prompt)))
  const row = this.latestTurns.get(sessionId)
  if (row?.id === turnId) this.latestTurns.set(sessionId, { ...row, outcome: JSON.stringify(outcome) })
}

/**
 * r47: the turn's `turn.changes`, after its idle: between the two snapshots when both were taken, else from its
 * tools' diffs. When it changed files the totals join `lastTurn` and the session goes out again. Returns the totals.
 */
export async function finishTurnChanges(this: SessionServiceHost, end: {
  sessionId: string
  turnId: string
  generation: number
  startedAt: number
  endedAt: number
  cwd: string | undefined
  git: { before: Promise<TurnSnapshot | null>; after: Promise<TurnSnapshot | null> } | undefined
  track: TurnToolTrack | undefined
  ownership: Promise<ToolOwnership | undefined> | undefined
  outcome: TurnOutcome
}): Promise<TurnOutcome["changes"]> {
  const { sessionId, turnId, startedAt, endedAt, track } = end
  const before = end.git ? await end.git.before : null
  const after = before && end.git ? await end.git.after : null
  const changes = await this.countTurnChanges({ sessionId, turnId, startedAt, endedAt, cwd: end.cwd, before, after, track, ownership: await end.ownership, edits: true })
  if (changes?.source === "git" && before && this.store.path !== ":memory:") {
    const archive = await archiveTurnSnapshot(this.store.path, changes, before)
    if (archive) changes.archive = archive
    else changes.snapshotUnavailable = true
  }
  const session = this.store.getSession(sessionId)
  if (!changes || !session || (session.generation ?? 0) !== end.generation || this.store.getTurn(turnId)?.session_id !== sessionId) {
    await discardSnapshotArchive(changes?.archive)
    return undefined
  }
  try {
    this.store.putTurnChanges(changes)
  } catch (error) {
    await discardSnapshotArchive(changes.archive).catch(() => undefined)
    throw error
  }
  const totals = changesTotals(changes.files)
  this.setTurnOutcome(sessionId, turnId, { ...end.outcome, changes: { ...totals, names: changesNames(changes.files) } })
  this.notifySession(sessionId)
  return totals
}

/**
 * A turn's changes between two snapshots (kept to the files its tools account for, `ownFiles`), or summed from its
 * completed edit tools' diffs when there are no snapshots. Shared by the record at the end and the provisional reads
 * while it runs; `edits` (a full tree diff) is counted for the record only.
 */
export async function countTurnChanges(this: SessionServiceHost, input: {
  sessionId: string
  turnId: string
  startedAt: number
  endedAt: number
  cwd: string | undefined
  before: TurnSnapshot | null
  after: TurnSnapshot | null
  track: TurnToolTrack | undefined
  ownership: ToolOwnership | undefined
  edits: boolean
}): Promise<TurnChanges | undefined> {
  const { sessionId, turnId, startedAt, endedAt, track, before, after } = input
  let changes: TurnChanges | undefined
  const changed = before && after ? await diffSnapshots(before, after).catch((error: unknown) => {
    if (error instanceof IncompleteSnapshotDiff) return null
    throw error
  }) : undefined
  if (before && after && changed) {
    const headExcluded = input.ownership && changed.length > 0
      ? await headTransitionExcludedPaths(before, after, changed, {
          ranGitCommit: input.ownership.ranGitCommit,
          ranGitMerge: input.ownership.ranGitMerge,
        })
      : undefined
    const files = input.ownership && changed.length > 0
      ? await ownFiles(changed, after, { ...input.ownership, headExcluded, endedAt })
      : changed
    if (files.length > 0) {
      // Counted over the kept files only when some were left out (a long path list for a big turn is avoided).
      const paths = files.length < changed.length ? files.map((file) => (before.scope ? `${before.scope}/${file.path}` : file.path)) : undefined
      const edits = input.edits ? await countTreeEdits(before.top, before.tree, after.tree, files, paths) : undefined
      changes = { turnId, sessionId, source: "git", root: before.root, base: before.tree, head: after.tree, startedAt, endedAt, files, approx: skippedChanged(before, after), ...(edits === undefined ? {} : { edits }) }
    }
  } else if (track && track.diffs.size > 0) {
    const byPath = new Map<string, ToolDiff[]>()
    for (const [toolId, diffs] of track.diffs) {
      if (track.tools.get(toolId)?.status !== "completed") continue
      for (const diff of diffs) {
        const existing = byPath.get(diff.path)
        if (existing) existing.push(diff)
        else byPath.set(diff.path, [diff])
      }
    }
    const root = input.cwd ?? WORKSPACE_ROOT
    const summary = await summarizeToolDiffs(byPath, root)
    if (summary.files.length > 0) {
      const diffs: Record<string, ToolDiff[]> = {}
      for (const [path, list] of byPath) diffs[path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path] = list
      const edits = [...byPath.values()].reduce((sum, list) => sum + list.length, 0)
      changes = { turnId, sessionId, source: "tools", root, startedAt, endedAt, files: summary.files, approx: changed === null || summary.approx, diffs, edits }
    }
  }
  if (!changes && changed === null) return { turnId, sessionId, startedAt, endedAt, source: "tools", root: input.cwd ?? WORKSPACE_ROOT,
    files: [], approx: true, snapshotUnavailable: true }
  return changes
}

function runningSummaryFromChanges(turnId: string, changes: TurnChanges | undefined): RunningTurnChangesSummary | undefined {
  if (!changes || changes.approx || changes.files.length === 0) return undefined
  const totals = changesTotals(changes.files)
  return {
    turnId,
    files: totals.files,
    added: totals.added,
    removed: totals.removed,
    names: changesNames(changes.files, RUNNING_SUMMARY_NAMES_LIMIT),
    source: changes.source,
  }
}

function sameRunningSummary(a: RunningTurnChangesSummary | undefined, b: RunningTurnChangesSummary | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.turnId !== b.turnId || a.files !== b.files || a.added !== b.added || a.removed !== b.removed || a.source !== b.source) return false
  const namesA = a.names ?? []
  const namesB = b.names ?? []
  if (namesA.length !== namesB.length) return false
  for (let i = 0; i < namesA.length; i += 1) {
    if (namesA[i] !== namesB[i]) return false
  }
  return true
}

function applyRunningSummary(
  host: SessionServiceHost,
  sessionId: string,
  running: RunningTurn,
  changes: TurnChanges | undefined,
  epoch: number,
  broadcastOnChange: boolean,
): void {
  if (host.runningTurns.get(sessionId) !== running) return
  const next = runningSummaryFromChanges(running.turnId, changes)
  running.summaryEpoch = epoch
  if (sameRunningSummary(running.summary, next)) return
  running.summary = next
  if (broadcastOnChange && !host.shuttingDown) {
    host.notifySession(sessionId)
  }
}

function scheduleProvisionalSummary(host: SessionServiceHost, sessionId: string, running: RunningTurn): void {
  if (host.shuttingDown || host.runningTurns.get(sessionId) !== running) return
  if (!running.cwd && running.track.diffs.size === 0) return
  if (running.summaryTimer) clearTimeout(running.summaryTimer)
  running.summaryTimer = setTimeout(() => {
    running.summaryTimer = undefined
    if (host.shuttingDown || host.runningTurns.get(sessionId) !== running) return
    void host.provisionalChanges(sessionId, running).catch(() => undefined)
  }, PROVISIONAL_BACKGROUND_DEBOUNCE_MS)
  running.summaryTimer.unref?.()
}

export function clearRunningTurn(this: SessionServiceHost, sessionId: string, turnId?: string): void {
  const running = this.runningTurns.get(sessionId)
  if (!running) return
  if (turnId !== undefined && running.turnId !== turnId) return
  if (running.summaryTimer) {
    clearTimeout(running.summaryTimer)
    running.summaryTimer = undefined
  }
  this.runningTurns.delete(sessionId)
}

/**
 * The running turn's changes so far: its start snapshot against one taken now, through the same counting as its end
 * (`countTurnChanges`, without the edit count). Reused while no tool event came (up to `PROVISIONAL_REUSE_MS`);
 * concurrent reads share one; a new one waits until `PROVISIONAL_MIN_INTERVAL_MS` after the last. Taken beside the
 * folder's snapshot queue, not in it, so it never delays the turn's end snapshot or a next turn's start.
 */
export function provisionalChanges(
  this: SessionServiceHost,
  sessionId: string,
  running: RunningTurn,
  options?: { broadcastOnChange?: boolean },
): Promise<TurnChanges | undefined> {
  const wantsBroadcast = options?.broadcastOnChange ?? true
  const last = running.read
  const now = Date.now()
  if (last && (last.pending || (last.epoch === running.epoch && now - last.at < PROVISIONAL_REUSE_MS))) {
    if (last.pending && wantsBroadcast) last.broadcast = true
    return last.value
  }
  const wait = last ? Math.max(0, last.at + PROVISIONAL_MIN_INTERVAL_MS - now) : 0
  const read: NonNullable<RunningTurn["read"]> = {
    epoch: running.epoch,
    at: now,
    pending: true,
    broadcast: wantsBroadcast,
    value: Promise.resolve(undefined),
  }
  read.value = (async () => {
    try {
      const isStale = () => this.shuttingDown || this.runningTurns.get(sessionId) !== running
      if (wait > 0) await Bun.sleep(wait)
      if (isStale()) return undefined
      read.epoch = running.epoch
      const before = running.snapshot && !running.late() ? await running.snapshot : null
      if (isStale()) return undefined
      const take = this.hooks.snapshotTree ?? snapshotTree
      const after = before && running.cwd ? await take(running.cwd, this.hooks.workspaceRoot ?? WORKSPACE_ROOT, { signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS) }) : null
      if (isStale()) return undefined
      const endedAt = Date.now()
      const ownership = before && after ? await this.toolOwnership(sessionId, running.track, endedAt, Promise.resolve(before)) : undefined
      if (isStale()) return undefined
      const result = await this.countTurnChanges({
        sessionId, turnId: running.turnId, startedAt: running.startedAt, endedAt, cwd: running.cwd,
        before, after, track: running.track, ownership, edits: false,
      })
      applyRunningSummary(this, sessionId, running, result, read.epoch, read.broadcast)
      return result
    } finally {
      read.pending = false
      read.at = Date.now()
    }
  })()
  running.read = read
  return read.value
}

/**
 * Ensures `session.open` carries a fresh `runningChanges` summary when fast, while capping the wait at
 * `OPEN_PROVISIONAL_BUDGET_MS` so slow/giant repos never stall chat open. If the budget expires while the
 * snapshot is still running, the pending read switches to broadcasting a `session.upsert` when it lands.
 */
export async function warmProvisionalForOpen(this: SessionServiceHost, sessionId: string): Promise<void> {
  const running = this.runningTurns.get(sessionId)
  if (!running || this.shuttingDown) return
  if (
    running.summaryEpoch === running.epoch &&
    (running.summary !== undefined ||
      (running.read !== undefined && !running.read.pending && Date.now() - running.read.at < PROVISIONAL_REUSE_MS))
  ) {
    return
  }
  const hadTimer = Boolean(running.summaryTimer)
  if (running.summaryTimer) {
    clearTimeout(running.summaryTimer)
    running.summaryTimer = undefined
  }
  const task = this.provisionalChanges(sessionId, running, { broadcastOnChange: false }).catch(() => undefined)
  const read = running.read
  const rearmIfStale = () => {
    if (
      hadTimer &&
      !this.shuttingDown &&
      this.runningTurns.get(sessionId) === running &&
      !running.summaryTimer &&
      running.summaryEpoch !== running.epoch
    ) {
      scheduleProvisionalSummary(this, sessionId, running)
    }
  }
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      task.then(() => {
        settled = true
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, OPEN_PROVISIONAL_BUDGET_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (settled) {
    rearmIfStale()
  } else {
    if (read?.pending) read.broadcast = true
    void task.then(rearmIfStale)
  }
}

/** A change read waits for its turn. A session mutation waits for all accepted finalizers. */
export async function turnSettled(this: SessionServiceHost, sessionId: string, turnId?: string) {
  const pending = this.turnEnds.get(sessionId)
  if (!pending) return
  if (turnId !== undefined) {
    await pending.get(turnId)
    return
  }
  await Promise.all(pending.values())
}

/**
 * perf-1112 round two: snapshots of one folder run one after another, so a turn's end snapshot (queued as the turn
 * ends) is taken before the start snapshot of a next turn that a queued message begins at once.
 */
export function queueSnapshot(this: SessionServiceHost, cwd: string): Promise<TurnSnapshot | null> {
  const take = this.hooks.snapshotTree ?? snapshotTree
  const signal = AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS)
  const run = () => signal.aborted ? null : take(cwd, this.hooks.workspaceRoot ?? WORKSPACE_ROOT, { signal })
  const prior = this.snapshotQueue.get(cwd)
  // Started at once when nothing is ahead: a turn's start snapshot races the agent's first write.
  const next = prior ? prior.then(run, run) : Promise.resolve(run())
  this.snapshotQueue.set(cwd, next)
  const clear = () => {
    if (this.snapshotQueue.get(cwd) === next) this.snapshotQueue.delete(cwd)
  }
  void next.then(clear, clear)
  // Keep the direct snapshot's resolution order relative to the adapter's first tool event.
  if (!prior) return next
  return new Promise((resolve, reject) => {
    const expired = () => resolve(null)
    signal.addEventListener("abort", expired, { once: true })
    void next.then((snapshot) => {
      signal.removeEventListener("abort", expired)
      resolve(signal.aborted ? null : snapshot)
    }, (error: unknown) => {
      signal.removeEventListener("abort", expired)
      reject(error)
    })
  })
}

export async function turnChanges(this: SessionServiceHost, sessionId: string, turnId: string, summaryOnly: boolean, offset: unknown, budget: ResultBudget, provisional = false) {
  if (offset !== undefined && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)) {
    throw Object.assign(new Error("offset must be a nonnegative integer"), { code: "invalid" })
  }
  const start = typeof offset === "number" ? offset : 0
  const running = this.runningTurns.get(sessionId)
  if (provisional && running?.turnId === turnId) {
    // Not stored, so never the record: `running` tells the client not to keep it. Paths and counts only (no
    // `current` states, no previews: the snapshot trees are not archived until the end).
    const changes = await this.provisionalChanges(sessionId, running).catch((error: unknown) => {
      console.warn(`rudderd: provisional changes of turn ${turnId} failed:`, error)
      return undefined
    })
    const all = changes?.files ?? []
    const metadata = {
      turnId, sessionId, root: changes?.root ?? running.cwd ?? this.hooks.workspaceRoot ?? WORKSPACE_ROOT, running: true,
      startedAt: running.startedAt, endedAt: changes?.endedAt ?? Date.now(), approx: changes?.approx ?? false, edits: 0,
      totals: changesTotals(all),
    }
    const rows = all.slice(start, start + TURN_FILE_LIMIT).map(({ before, after, ...file }) => {
      const preview = !summaryOnly && changes?.source === "git" && !changes.snapshotUnavailable
        ? previewSides({ ...file, before, after })
        : undefined
      return { ...file, ...(preview ? { preview } : {}) }
    })
    const page = takeResultRows(budget, { ...metadata, files: [], filesTruncated: false, nextOffset: all.length }, rows)
    const nextOffset = start + page.rows.length
    const filesTruncated = nextOffset < all.length
    return { ...metadata, files: page.rows, filesTruncated, ...(filesTruncated ? { nextOffset } : {}) }
  }
  await this.turnSettled(sessionId, turnId)
  const changes = this.store.getTurnChanges(turnId)
  if (!changes || changes.sessionId !== sessionId) {
    if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
    // A turn that changed nothing (or ran before r47) has no record: an empty list, not an error.
    return { turnId, sessionId, files: [], totals: { files: 0, added: 0, removed: 0 }, approx: false, filesTruncated: false }
  }
  if (!(await snapshotAvailable(changes))) changes.snapshotUnavailable = true
  const { files, ...metadata } = changesPublic(changes, summaryOnly ? undefined : await currentStates(changes, start).catch(() => undefined), start)
  const page = takeResultRows(budget, { ...metadata, files: [], filesTruncated: false, nextOffset: changes.files.length }, files)
  const nextOffset = start + page.rows.length
  const filesTruncated = nextOffset < changes.files.length
  return { ...metadata, files: page.rows, filesTruncated, ...(filesTruncated ? { nextOffset } : {}) }
}

export async function turnDiff(this: SessionServiceHost, sessionId: string, turnId: string, path: string, live = false, provisional = false) {
  const running = this.runningTurns.get(sessionId)
  if (provisional && running?.turnId === turnId) {
    const changes = await this.provisionalChanges(sessionId, running).catch((error: unknown) => {
      console.warn(`rudderd: provisional diff of turn ${turnId} failed:`, error)
      return undefined
    })
    if (changes) {
      return { ...(await snapshotPatch(changes, path, this.hooks.workspaceRoot ?? WORKSPACE_ROOT, live)), running: true as const }
    }
    if (this.runningTurns.get(sessionId)?.turnId === turnId) {
      throw Object.assign(new Error("turn has no changes"), { code: "not_found" })
    }
  }
  await this.turnSettled(sessionId, turnId)
  const changes = this.store.getTurnChanges(turnId)
  if (!changes || changes.sessionId !== sessionId) throw Object.assign(new Error("turn has no changes"), { code: "not_found" })
  return snapshotPatch(changes, path, this.hooks.workspaceRoot ?? WORKSPACE_ROOT, live)
}

/**
 * Builds turn-end push metadata published to DomainBus for downstream notification/card projections.
 */
export function buildTurnEndPushData(this: SessionServiceHost, 
  sessionId: string,
  prompt: string,
  failure: string | undefined,
  info: AgentErrorInfo | undefined,
  silent: boolean,
  copy: PhoneCopy | undefined,
  recorded: TurnOutcome | undefined,
  reply: string | undefined,
  turnId?: string,
) {
  const session = this.store.getSession(sessionId)
  if (!session) return undefined
  const failed = silent || failure !== undefined || recorded?.phase === "failed"
  const reason: PushReason | undefined = silent ? { code: "agent_silent" } : info
  // A failed last tool fails the turn without an error: its title is the reason (the list's red line).
  const body = failure?.replace(/^Error: /, "") ?? (failed ? recorded?.reason ?? "" : reply ? firstSentence(reply) : "")
  const changes = recorded?.changes ?? { files: 0, added: 0, removed: 0 }
  const prompted = firstPromptLine(prompt)
  const eventId = turnId ? `t:${turnId}` : `d:${sessionId}:${recorded?.endedAt ?? Date.now()}`
  return {
    sessionTitle: session.title,
    body: silent ? "" : body,
    eventId,
    machine: this.machine().name,
    ...this.agentLabel(sessionId),
    outcome: failed ? ("failed" as const) : ("done" as const),
    ...(prompted ? { firstPrompt: prompted } : {}),
    changes: { added: changes.added, removed: changes.removed, files: changes.files },
    ...(reason ? { reason } : {}),
    ...(copy && failure !== undefined && !silent ? { copy } : {}),
  }
}

export function agentLabel(this: SessionServiceHost, sessionId: string): { agent?: string } {
  const label = this.adapters.get(this.store.getSession(sessionId)?.agent ?? "")?.spec.label
  return label ? { agent: label } : {}
}

export function handleEvent(this: SessionServiceHost, sessionId: string, turn: UsageTurn, event: AgentEvent, openReasoning: Set<string>, identity?: TurnExecutionIdentity) {
  if ((event.type === "text" && !event.notice) || event.type === "reasoning" || event.type === "tool" || (event.type === "status" && event.status === "running")) {
    this.followUpDue.delete(sessionId)
  }
  const seen = this.turnSteps.get(sessionId)
  const handled = seen && markHandled(this.backgroundTasks.get(sessionId), event, seen)
  // Quiet: the clients show no ended task while the agent works, and the turn's end sends the whole row.
  if (handled) this.backgroundTasks.set(sessionId, handled)
  const health = this.health.get(sessionId)
  const stage = progressStage(event)
  if (health && stage) {
    const midSentence = event.type === "text" && stage === "writing" ? isMidSentenceTail(event.text) : undefined
    progressed(this, sessionId, health, stage, midSentence)
  }
  if (health && (event.type === "text" || event.type === "reasoning" || event.type === "tool" || event.type === "plan")) {
    if (!health.pendingFinalization) {
      health.terminalStatus = undefined
      health.failedTerminalAt = undefined
    }
  }
  const foregroundWork = (event.type === "text" && !event.notice && event.text.length > 0)
    || event.type === "reasoning" || event.type === "tool" || event.type === "plan" || event.type === "image"
  if (foregroundWork) this.emitTurn(sessionId, "running")
  if (foregroundWork || (event.type === "background" && event.open > 0)) {
    if (health) health.worked = true
    if (identity && health?.resendOnLimit) this.publishTurnLimit(sessionId, identity.turnId, { execution: "executed" })
  }
  switch (event.type) {
    case "lifecycle":
      if (health) {
        health.pendingFinalization = event.pendingFinalization ?? false
        if (event.transport) health.transport = event.transport
        if (event.transport === "closed" && event.detail) health.closeDetail = event.detail
        // Plan 2026-11-18: an end the adapter inferred (no idle signal from the agent) is recorded as such.
        if (event.phase === "terminal" && event.inferred) this.recordStop(sessionId, "inferred_quiet", event.inferred)
        if (event.phase === "working") {
          health.terminalStatus = undefined
          health.failedTerminalAt = undefined
          progressed(this, sessionId, health, "thinking")
        }
        if (event.phase === "terminal") {
          health.confirmedResult = event.terminalStatus === "completed" && (event.confirmedResult ?? (health.identity.agentId !== "claude" && !event.inferred))
          health.terminalStatus = event.terminalStatus
          if (event.terminalStatus === "failed" && health.failedTerminalAt === undefined) {
            // The adapter may still be unwinding with a typed error after reporting its terminal state.
            health.failedTerminalAt = Date.now()
            setTimeout(() => {
              if (this.health.get(sessionId) === health) this.checkStuck(sessionId)
            }, FAILED_TERMINAL_GRACE_MS).unref?.()
          }
        }
        if (event.phase === "terminal" || event.transport === "closed") this.checkStuck(sessionId)
      }
      return
    // The daemon owns idle (turn end) and derives running vs waiting from open requests.
    case "status":
      if (event.status === "running" && this.backgroundPaused.delete(sessionId)) {
        this.dropPendingForks(sessionId)
        this.publishDomainEvent({ type: "turn.background", sessionId, open: 0 })
      }
      if (event.status === "waiting") this.emitStatus(sessionId, "waiting")
      else if (event.status === "running") this.resumeStatus(sessionId)
      return
    // Every change to the turn's background work. When the speech has paused with some still open, idle the phone
    // without the snapshot or the lock-screen done. A later status running (the follow-up sentence) does not clear
    // the count; reply() returning does.
    case "background":
      this.noteBackground(sessionId, event)
      return
    case "retry":
      if (health) retrying(this, sessionId, health, event.attempt, event.delayMs ?? 0, event.preserveQuietSince)
      return
    case "progress":
      return
    case "effortRefused": {
      const session = this.store.getSession(sessionId)
      if (session) this.rememberEffortRefused(session.agent, event.model)
      return
    }
    case "effective":
      recordEffective(this, sessionId, event)
      return
    case "selectionNormalized":
      return
    case "steer": {
      const session = this.store.getSession(sessionId)
      if (!session) return
      const adapter = this.adapters.get(session.agent)
      const control = steerControl(
        session.agent,
        adapter?.spec.capabilities.steer === true,
        typeof adapter?.steer === "function",
        event.result,
      )
      this.steerCache.set(session.agent, control)
      this.broadcast(eventFrame("steer.control", { sessionId, steerControl: control }))
      return
    }
    case "usage_limit_observed":
      if (identity) this.observeTurnLimit(sessionId, identity.turnId, event.resetsAt)
      return
    case "replyDisposition":
      this.replyDispositions.set(sessionId, event)
      return
    case "text":
      if (event.notice !== true) {
        this.turnTools.get(sessionId)?.images.noteText(event.id, event.text)
        this.preview.noteSessionOutput(sessionId, event.text, event.id)
      }
      this.streamText(sessionId, event.id, event.text, event.notice === true, event.copy, event.replyChoices, event.phase, event.replyGroupId, event.replyQuestion, event.replyQuestions)
      return
    case "reasoning": {
      const block = this.streamReasoning(sessionId, event.id, event.text, event.done, event.startedAt)
      if (!block) return
      if (block.endedAt === undefined) {
        if (!openReasoning.has(event.id)) this.setStep(sessionId, event.id, { kind: "think" })
        openReasoning.add(event.id)
      } else {
        openReasoning.delete(event.id)
        this.endStep(sessionId, event.id)
      }
      return
    }
    case "tool": {
      const normalized = normalizeToolEvent(event)
      const tool: ToolPayload = {
        id: normalized.id,
        tool: normalized.tool,
        title: normalized.title,
        detail: normalized.detail,
        kind: normalized.kind,
        status: normalized.status,
      }
      if (normalized.output !== undefined) {
        const previewSample = normalized.output.length > 32_768
          ? `${normalized.output.slice(0, 16_384)}\n${normalized.output.slice(-16_384)}`
          : normalized.output
        this.preview.noteSessionOutput(sessionId, previewSample)
        tool.output = truncateUtf8(normalized.output, TOOL_OUTPUT_LIMIT)
        if (tool.output !== normalized.output) tool.outputTruncated = true
      }
      this.preview.noteSessionOutput(sessionId, normalized.detail)
      if (normalized.exitCode !== undefined) tool.exitCode = normalized.exitCode
      if (normalized.diffs?.length) tool.diffs = normalized.diffs.map((diff) => truncateDiff(diff))
      this.trackTool(sessionId, normalized, tool.diffs)
      const payload = JSON.stringify(tool)
      const previous = this.store.getMessage(normalized.id)
      if (previous?.session_id === sessionId && previous.kind === "tool" && previous.payload === payload) {
        this.flushStream(sessionId)
        this.markSteerRead(sessionId)
      } else {
        this.appendMessage({
          id: normalized.id,
          session_id: sessionId,
          kind: "tool",
          role: "assistant",
          text: `${normalized.tool}: ${normalized.title}`,
          payload,
          created_at: Date.now(),
        })
      }
      this.publishDomainEvent({
        type: "turn.tool",
        sessionId,
        tool: { id: normalized.id, tool: normalized.tool, title: normalized.title, kind: normalized.kind, status: normalized.status },
      })
      this.toolStep(sessionId, normalized)
      return
    }
    case "title": {
      this.retitleFromAgent(sessionId, event.title)
      return
    }
    case "plan": {
      const entries = normalizePlanEntries(event.entries)
      if (entries.length === 0 && !this.store.getMessage(event.id)) return
      this.publishDomainEvent({ type: "turn.plan", sessionId, entries })
      const plan: PlanPayload = { entries }
      this.appendMessage({
        id: event.id,
        session_id: sessionId,
        kind: "plan",
        role: "assistant",
        text: entries.map((entry) => `${PLAN_MARKS[entry.status]} ${entry.content}`).join("\n"),
        payload: JSON.stringify(plan),
        created_at: Date.now(),
      })
      return
    }
    case "contextSnapshot": {
      if (this.store.patchContextUsage(sessionId, event.used, event.size, event.observedAt)) this.notifySession(sessionId)
      return
    }
    case "usage": {
      const { contextUsed, contextSize, contextObservedAt: _at, ...billing } = event.usage
      if (!Object.values(billing).some(value => typeof value === "number")) {
        // Adapters may repeat the last context pair in their terminal summary.
        const row = this.store.getSession(sessionId)
        if (contextUsed !== undefined && row && !parseUsage(row.usage).contextObservedAt &&
          !row.context_changed_at && this.store.patchContextUsage(sessionId, contextUsed, contextSize)) this.notifySession(sessionId)
        return
      }
      this.flushStream(sessionId)
      if (!this.store.recordUsage(sessionId, turn, event.usage)) return
      this.notifySession(sessionId)
      return
    }
    case "compaction": {
      const session = this.store.getSession(sessionId)
      if (!session) return
      const previous = this.store.getMessage(event.id)
      let prior: Record<string, unknown> = {}
      if (previous?.session_id === sessionId && previous.kind === "compaction" && previous.payload) {
        try {
          const parsed: unknown = JSON.parse(previous.payload)
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) prior = parsed as Record<string, unknown>
        } catch (error) {
          throw new Error(`compaction ${event.id} has invalid prior payload`, { cause: error })
        }
      }
      if (event.state === "done" && prior.state === "done") return
      const count = event.trigger === "auto" ? session.compaction_count + 1 : session.compaction_count
      const payload = {
        ...prior,
        state: event.state,
        trigger: event.trigger,
        count,
        ...(event.startedAt !== undefined || prior.startedAt !== undefined
          ? { startedAt: event.startedAt ?? prior.startedAt }
          : {}),
        ...(event.tokensBefore !== undefined ? { tokensBefore: event.tokensBefore } : {}),
        ...(event.tokensAfter !== undefined ? { tokensAfter: event.tokensAfter } : {}),
      }
      this.appendMessage({
        id: event.id,
        session_id: sessionId,
        kind: "compaction",
        role: "assistant",
        text: event.state === "running" ? "正在压缩上下文…" : "上下文已压缩",
        payload: JSON.stringify(payload),
        created_at: Date.now(),
      })
      if (event.state === "done") {
        if (event.trigger === "auto") this.store.patchSession(sessionId, { compactionCount: count })
        if (event.tokensAfter !== undefined && !this.agentFlags(session.agent)?.compactionTokensAfterIsEstimate) {
          this.store.patchContextUsage(sessionId, event.tokensAfter, event.contextSize)
        }
        this.notifySession(sessionId)
      }
      return
    }
    case "contextWindow": {
      const session = this.store.patchSession(sessionId, { contextWindow: event.value })
      if (session) this.notifySession(sessionId)
      return
    }
    case "nativeTurn": {
      const row = this.latestTurns.get(sessionId)
      if (!row) return
      const stored = row.native ? (JSON.parse(row.native) as TurnNative) : undefined
      const same = stored?.session === event.nativeId ? stored : undefined
      // Codex's first turn id of this turn stays (revert drops it and every later one); Claude's last record moves on.
      const native: TurnNative = {
        session: event.nativeId,
        ...((same?.turnId ?? event.turnId) ? { turnId: same?.turnId ?? event.turnId } : {}),
        ...((event.lastMessageId ?? same?.lastMessageId) ? { lastMessageId: event.lastMessageId ?? same?.lastMessageId } : {}),
      }
      row.native = JSON.stringify(native)
      this.store.setTurnNative(row.id, native)
      const delivery = this.replyDeliveries.get(sessionId)
      if (event.turnId && delivery && delivery.sourceTurnId !== row.id) {
        const questionRow = this.store.getMessage(delivery.messageId)
        if (questionRow) this.updateReplyState(questionRow, delivery.replyCard, delivery.question)
        this.replyDeliveries.delete(sessionId)
      }
      const executed = this.store.getTurn(row.id)
      if (executed?.execution) {
        const execution = JSON.parse(executed.execution) as TurnExecutionIdentity
        this.store.setTurnExecution(row.id, { ...execution, nativeSessionId: native.session,
          ...(native.turnId ? { nativeTurnId: native.turnId } : {}) })
      }
      return
    }
    case "native": {
      const current = this.latestTurns.get(sessionId)
      const executed = current && this.store.getTurn(current.id)
      if (executed?.execution) this.store.setTurnExecution(executed.id, {
        ...JSON.parse(executed.execution) as TurnExecutionIdentity, nativeSessionId: event.nativeId,
      })
      const session = this.store.getSession(sessionId)
      if (!session || !event.nativeId) return
      // The session that just opened named its models: keep them immediately (bypass 60s TTL).
      if (this.adapters.get(session.agent)?.prepareModels) void this.agentModels(session.agent, true).catch(() => undefined)
      if (session.native_id === event.nativeId) {
        if (event.rewindApplied) this.store.clearNativeResumeAt(sessionId, event.nativeId, event.rewindApplied)
        return
      }
      this.store.patchSession(sessionId, { nativeId: event.nativeId })
      this.store.settleCarryOver(sessionId)
      return
    }
    // The agent left the mode on its own (approved plan): the session follows, so the next turn does not undo it.
    case "mode": {
      const session = this.store.getSession(sessionId)
      if (!session || !event.mode || session.permission_mode === event.mode) return
      if (!this.agentMayEnterMode(session.agent, event.mode)) return
      this.store.patchSession(sessionId, { permissionMode: event.mode })
      this.notifySession(sessionId)
      return
    }
    case "image":
      return this.storeImage(sessionId, event, identity)
  }
}

export function agentFlags(this: SessionServiceHost, agentId: string): AgentBehaviorFlags | undefined {
  return this.adapters.get(agentId)?.manifest ?? BUILTIN_AGENT_META[agentId]
}

export function ownsLimitExecution(this: SessionServiceHost, identity: TurnExecutionIdentity): boolean {
  const session = this.store.getSession(identity.sessionId)
  return this.executionIsCurrent(identity) && (!identity.nativeSessionId || identity.nativeSessionId === session?.native_id)
    && !this.handoff?.heldElsewhere(identity.sessionId)
}

export function executionIsCurrent(this: SessionServiceHost, identity: TurnExecutionIdentity): boolean {
  if (this.latestTurns.get(identity.sessionId)?.id !== identity.turnId) return false
  const session = this.store.getSession(identity.sessionId)
  return session?.agent === identity.agentId && (session.generation ?? 0) === identity.generation
}

// A replayed event shares the same in-flight write, and an already committed row needs no new file.
export function storeImage(this: SessionServiceHost, sessionId: string, event: Extract<AgentEvent, { type: "image" }>, identity?: TurnExecutionIdentity): Promise<void> {
  const key = JSON.stringify([sessionId, event.id])
  const pending = this.imageWrites.get(key)
  if (pending) return pending
  const written = this.writeAgentImage(sessionId, event, identity).finally(() => { this.imageWrites.delete(key) })
  this.imageWrites.set(key, written)
  return written
}

export async function writeAgentImage(this: SessionServiceHost, sessionId: string, event: Extract<AgentEvent, { type: "image" }>, identity?: TurnExecutionIdentity) {
  const existing = this.store.getMessage(event.id)
  if (existing?.kind === "image" && existing.session_id === sessionId) return
  const session = this.store.getSession(sessionId)
  if (!session || (identity && !this.executionIsCurrent(identity))) return
  const cwd = session.cwd || WORKSPACE_ROOT
  const obsolete = new Error("turn was replaced before its image was published")
  const check = () => {
    if (identity && !this.executionIsCurrent(identity)) throw obsolete
  }
  let pendingId: string | undefined
  try {
    const preview = await imagePreview(event.bytes)
    check()
    const saved = await this.saveSessionAttachment(cwd, sessionId, event.name, event.bytes, check, (id) => {
      check()
      this.store.stageAgentImage(id, sessionId, event.id, cwd)
      pendingId = id
    })
    check()
    this.appendMessage({
      id: event.id,
      session_id: sessionId,
      kind: "image",
      role: "assistant",
      text: "",
      payload: JSON.stringify({
        id: saved.id,
        name: saved.name,
        bytes: saved.bytes,
        mediaType: event.mediaType,
        width: event.width,
        height: event.height,
        ...(event.fileName ? { fileName: event.fileName } : {}),
        ...(event.sourcePath ? { sourcePath: event.sourcePath } : {}),
        ...(event.mentions?.length ? { mentions: event.mentions } : {}),
        ...(preview ? { preview } : {}),
      }),
      created_at: Date.now(),
    })
    this.store.finishAgentImage(saved.id)
    pendingId = undefined
  } catch (error) {
    if (error !== obsolete) throw error
  } finally {
    if (pendingId) await this.recoverAgentImage({ attachmentId: pendingId, sessionId, cwd })
    this.scheduleImagePrune()
  }
}

export async function recoverAgentImage(this: SessionServiceHost, { attachmentId, sessionId, cwd }: { attachmentId: string; sessionId: string; cwd: string }) {
  try {
    if (this.store.findAgentImageCreatedAt(sessionId, attachmentId) === null) await removeAttachmentCopy(cwd, sessionId, attachmentId)
    this.store.finishAgentImage(attachmentId)
  } catch (error) {
    console.warn("rudderd: recovering an unfinished agent image failed:", error)
  }
}

/**
 * Removes agent images past the budget or age limit (agent-image-retention.ts). Run at startup and a while after
 * an image is saved; passes never overlap. Never throws.
 */
export function pruneAgentImages(this: SessionServiceHost, now = Date.now()): Promise<{ removed: number; freedBytes: number; keptBytes: number } | null> {
  const pass = this.imagePrune.then(async () => {
    try {
      let cursor = 0
      for (;;) {
        const batch = this.store.pendingAgentImages(cursor)
        if (!batch.length) break
        for (const pending of batch) {
          if (!this.handoffImageCopies.has(pending.attachmentId) && !this.imageWrites.has(JSON.stringify([pending.sessionId, pending.eventId]))) {
            await this.recoverAgentImage(pending)
          }
          cursor = pending.cursor
        }
      }
      const scopes = this.store.listAgentImageScopes().flatMap(({ sessionId, cwd }) =>
        this.attachmentRoots({ id: sessionId, cwd }).map((root) => ({ sessionId, cwd: root })))
      const result = await pruneStoredAgentImages(scopes, (sessionId, id) => this.store.findAgentImageCreatedAt(sessionId, id), now, this.imageRetention)
      if (result.removed > 0) {
        console.log(`rudderd: removed ${result.removed} old agent image(s), ${Math.round(result.freedBytes / 1024 / 1024)} MB; ${Math.round(result.keptBytes / 1024 / 1024)} MB kept`)
      }
      return result
    } catch (error) {
      console.warn("rudderd: pruning agent images failed:", error)
      return null
    }
  })
  this.imagePrune = pass
  return pass
}

export function scheduleImagePrune(this: SessionServiceHost) {
  if (this.imagePruneTimer || this.shuttingDown) return
  this.imagePruneTimer = setTimeout(() => {
    this.imagePruneTimer = null
    void this.pruneAgentImages()
  }, this.imageRetention.afterWriteDelayMs)
  this.imagePruneTimer.unref?.()
}
