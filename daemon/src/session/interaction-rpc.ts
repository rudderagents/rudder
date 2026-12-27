import {
  type PendingPermission, type PendingQuestion, type SessionServiceHost, answersFitOptions, extractSelectionTexts, formatAnswer, formatReplyCardFirstAnswer, legacyFormSelections, oneTapRisk, pickPermissionOption, projectFormAnswers, readAnswers, readReview, readSelections, readSpecSelections, rulePublic, sameWatchAnswer, sameWatchReplyCardAnswer,
} from "./service-types"
import { projectPushQuestion } from "../cards/projector"
import { waitsForReader } from "./activity"
import { cleanDeviceIdentity, SELF_DEVICE_KIND } from "../pair"
import type { TurnExecutionIdentity } from "../turn-termination"
import { classifyRisk, gitHeadBranch } from "../permission-risk"
import { ruleMatches, type SessionRule } from "../v32"
import { FormValidationError } from "../adapter/elicitation"
import { FORM_CONTENT } from "../adapter/types"
import type { Actor } from "../watch/api"
import type {
  PermissionOption,
  PermissionRequest,
  QuestionAnswerSpec,
  QuestionAnswers,
  QuestionItem,
  QuestionRequest,
  QuestionSpecSelections,
} from "../adapter/types"
import { eventFrame } from "../protocol"
import { parseLiveStart } from "../live-card"
import { devicePushPrefs, isPushTicket, PUSH_PLATFORMS, type PushPayload } from "../push"
import {
  messagePublic,
  parsePermission,
  parseQuestion,
  truncateDiff,
  type CancelReason,
  type MessageRow,
  type PermissionPayload,
  questionInteraction,
  replyQuestionPayload,
  type QuestionPayload,
  type DeviceRow,
} from "../store"
import { protocolReplyCard, replyCardInteraction, type ReplyCard } from "../cards/reply-card"
import { scopeCovers, scopeFor } from "../allow-scope"
import { WORKSPACE_ROOT } from "../workspace"

export function findRule(this: SessionServiceHost, id: string): SessionRule {
  const rule = this.rules.find((entry) => entry.id === id)
  if (!rule) throw Object.assign(new Error("rule not found"), { code: "not_found" })
  return rule
}

export function revokeRule(this: SessionServiceHost, id: string) {
  const rule = this.findRule(id)
  rule.enabled = false
  this.store.saveRule(rule)
  return { ok: true, rule: rulePublic(rule) }
}

/** a rule turned off stays listed and can be turned back on. */
export function restoreRule(this: SessionServiceHost, id: string) {
  const rule = this.findRule(id)
  rule.enabled = true
  this.store.saveRule(rule)
  return { ok: true, rule: rulePublic(rule) }
}

/** Remove drops the rule; the next request for that command asks again. */
export function removeRule(this: SessionServiceHost, id: string) {
  const rule = this.findRule(id)
  this.rules.splice(this.rules.indexOf(rule), 1)
  this.store.deleteRule(id)
  return { ok: true, id }
}

export function revokeFileTransfers(this: SessionServiceHost, deviceKey: string) {
  this.relayUploads.revoke(deviceKey)
  this.preview.dropOwner(deviceKey)
}

export function requirePairedCaller(this: SessionServiceHost, deviceKey: string | undefined, message: string): DeviceRow {
  const caller = deviceKey ? this.store.deviceByKey(deviceKey) : null
  if (!caller) throw Object.assign(new Error(message), { code: "forbidden" })
  return caller
}

export function revokeDevice(this: SessionServiceHost, id: string) {
  const existing = this.store.deviceById(id)
  const liveCardRow = existing ? this.store.liveCard(existing.session_key) : null
  const removed = this.store.deleteDevice(id)
  if (!removed) throw Object.assign(new Error("device not found"), { code: "not_found" })
  if (removed.account_member_id) this.store.deleteIntroductionTokensForMember(removed.account_member_id)
  this.revokeFileTransfers(removed.session_key)
  this.hooks.card?.dropDeviceCard?.(removed.session_key, liveCardRow, removed.push_token ?? undefined)
  this.hooks.deviceRevoked?.(removed.session_key)
  for (const watch of removed.cascaded) {
    this.revokeFileTransfers(watch.session_key)
    this.hooks.deviceRevoked?.(watch.session_key)
  }
  return { ok: true }
}

// `remote: false` tells the app this machine has no push gateway, so it keeps posting local notifications.
// `prefs` (v67 A5, optional): `{done: false}` mutes done notices for this phone, `{daemonUpdate: false}` computer-update notices (keys merge); an app that sends none keeps the last.
// `liveStart` (r70 1.2a, optional): the phone's push-to-start token, so rudderd can start its card; null withdraws it.
// `platform` (optional): `PUSH_PLATFORMS`; an app that sends none keeps the last.
// `deviceIdentity` (optional): install-independent HMAC identity; backfills legacy rows and deduplicates across APNs envs.
export function registerPush(
  this: SessionServiceHost,
  deviceKey: string | undefined,
  ticket: string,
  prefs: unknown,
  liveStart: unknown,
  platform: unknown,
  deviceIdentity?: unknown,
  locale?: unknown,
) {
  if (!deviceKey) throw Object.assign(new Error("device unknown"), { code: "unauthorized" })
  if (!isPushTicket(ticket)) throw Object.assign(new Error("ticket must be the push gateway's base64url ticket"), { code: "invalid" })
  const given = prefs as { done?: unknown; daemonUpdate?: unknown } | undefined
  if (
    prefs !== undefined &&
    (typeof prefs !== "object" ||
      prefs === null ||
      (given?.done === undefined && given?.daemonUpdate === undefined) ||
      (given.done !== undefined && typeof given.done !== "boolean") ||
      (given.daemonUpdate !== undefined && typeof given.daemonUpdate !== "boolean"))
  ) {
    throw Object.assign(new Error("prefs must be {done?: boolean, daemonUpdate?: boolean} with at least one key"), { code: "invalid" })
  }
  const start = liveStart === undefined || liveStart === null ? liveStart : parseLiveStart(liveStart)
  if (platform !== undefined && (typeof platform !== "string" || !PUSH_PLATFORMS.has(platform))) {
    throw Object.assign(new Error(`platform must be one of ${[...PUSH_PLATFORMS].join(", ")}`), { code: "invalid" })
  }
  if (this.store.deviceByKey(deviceKey)?.kind === SELF_DEVICE_KIND) {
    throw Object.assign(new Error("the Mac app does not take pushes"), { code: "unsupported" })
  }
  if (liveStart !== undefined && this.store.deviceByKey(deviceKey)?.kind === "watch") {
    throw Object.assign(new Error("a watch does not take live activities"), { code: "unsupported" })
  }
  const device = this.store.setDevicePushToken(deviceKey, ticket)
  if (!device) throw Object.assign(new Error("device unknown"), { code: "unauthorized" })
  // Merge: a phone that sends only one key leaves the other as it was.
  if (prefs !== undefined) {
    const next = { ...devicePushPrefs(device), ...(typeof given?.done === "boolean" ? { done: given.done } : {}), ...(typeof given?.daemonUpdate === "boolean" ? { daemonUpdate: given.daemonUpdate } : {}) }
    this.store.setDevicePushPrefs(deviceKey, JSON.stringify(next))
  }
  if (start !== undefined) this.store.setDeviceLiveStart(deviceKey, start)
  const reportedLocale =
    typeof locale === "string" && locale.trim()
      ? locale.trim()
      : start && typeof start.locale === "string" && start.locale.trim()
        ? start.locale.trim()
        : undefined
  if (reportedLocale) this.store.setDeviceLocale(deviceKey, reportedLocale)
  if (platform !== undefined) this.store.setDevicePushPlatform(deviceKey, platform)
  const cleanId = cleanDeviceIdentity(deviceIdentity)
  if (cleanId && (device.kind ?? "phone") === "phone") {
    const conflicts = this.store.claimDeviceIdentity(device.id, cleanId)
    for (const old of conflicts) {
      this.hooks.card?.dropDeviceCard?.(old.session_key, undefined, old.push_token ?? undefined)
    }
  }
  this.hooks.onPushRegistered?.(this.store.deviceByKey(deviceKey) ?? device)
  return { ok: true, remote: this.hooks.push !== undefined }
}

/** The caller of a request: the actor it names, else the device row of its key. */
export function actorOf(this: SessionServiceHost, context: { deviceKey?: string; actor?: Actor }): Actor | undefined {
  if (context.actor) return context.actor
  const row = context.deviceKey ? this.store.deviceByKey(context.deviceKey) : null
  return row ? { deviceId: row.id, kind: row.kind ?? "phone" } : undefined
}

/** Whether an approval or question with this id still waits for the phone (a delayed push may still matter). */
export function awaitsAnswer(this: SessionServiceHost, id: string): boolean {
  return this.pendingPermissions.has(id) || this.pendingQuestions.has(id)
}

// params: { optionId } or legacy { allow } (first allow_* / reject_* option).
export async function respondPermission(this: SessionServiceHost, id: string, params: Record<string, unknown>, actor?: Actor) {
  const pending = this.pendingPermissions.get(id)
  if (!pending && actor?.kind === "watch") {
    const row = this.store.getMessage(id)
    const card = row?.kind === "permission" ? parsePermission(row.payload) : undefined
    if (card?.id === id && (card.status === "allowed" || card.status === "denied")) {
      const choice = card.options?.find((entry) => entry.id === params.optionId)
      if (card.answeredBy?.kind === "watch" && card.answeredBy.deviceId === actor.deviceId &&
          choice && !choice.kind.endsWith("_always") && card.decision === choice.id) {
        return { ok: true, optionId: choice.id, allow: card.status === "allowed" }
      }
      throw Object.assign(new Error("approval already settled"), { code: "conflict" })
    }
    throw Object.assign(new Error("optionId must match an option of a pending approval"), { code: "invalid" })
  }
  if (!pending) throw Object.assign(new Error("permission not pending"), { code: "not_found" })
  const option = pickPermissionOption(pending.options, params)
  if (!option) {
    throw Object.assign(new Error("optionId (or allow) must match an offered option"), { code: "invalid" })
  }
  if (actor?.kind === "watch" && (typeof params.optionId !== "string" || option.kind.endsWith("_always"))) {
    throw Object.assign(new Error("a watch must name a one-time option"), { code: "invalid" })
  }
  const allowed = option.kind === "allow_once" || option.kind === "allow_always"
  // v182 2304 defense in depth: the lock-screen card, the island and notification actions answer with the legacy
  // `{ allow }` (they have no option ids); the app's approval card, the Mac window and the watch name an option. An
  // allow by `{ allow }` for an irreversible or unknown-tier step is refused: those are approved in the app only.
  if (allowed && typeof params.optionId !== "string" && !oneTapRisk(pending.risk)) {
    console.warn(`rudderd: refused a bare allow for permission ${id} (risk ${pending.risk}); it is approved in the app`)
    throw Object.assign(new Error("this step can't be undone; approve it in the app"), { code: "forbidden" })
  }
  const review = readReview(params)
  // Comments ride only on a decline; an approval leaves them on the phone (they wait in 本轮改动).
  if (review && !allowed) this.deliverReview(pending, review)
  // A request with no command to show (some ACP tools) would make a rule nobody can read that covers every such
  // call of the tool: it is allowed this once. An agent that offers no allow-once option can only be told its own
  // allow-always, which outlives anything the phone revokes, so no rule is listed for it either.
  const once = pending.options.find((entry) => entry.kind === "allow_once")
  // An edit inside the working directory covers every edit there, and `npm test` covers every `npm test …`.
  const wide = option.kind === "allow_always" && once ? await scopeFor(pending, this.sessionCwd(pending.sessionId)) : undefined
  if (this.pendingPermissions.get(id) !== pending) {
    throw Object.assign(new Error("approval already settled"), { code: "conflict" })
  }
  if (option.kind === "allow_always" && once && (wide || pending.detail.trim())) {
    const command = wide?.command ?? pending.detail
    // Allowing a command that is already listed (turned off, or from before `match`) turns that rule back on for
    // this call instead of listing it twice.
    const existing = this.rules.find((rule) => rule.sessionId === pending.sessionId && rule.tool === pending.tool && rule.command === command)
    if (existing) {
      existing.enabled = true
      existing.createdAt = Date.now()
      if (wide) {
        existing.scope = wide.scope
        delete existing.match
      } else if (pending.match) existing.match = pending.match
      else delete existing.match
      this.store.saveRule(existing)
    } else {
      const rule: SessionRule = {
        id: crypto.randomUUID(),
        sessionId: pending.sessionId,
        tool: pending.tool,
        command,
        enabled: true,
        createdAt: Date.now(),
        ...(wide ? { scope: wide.scope } : pending.match ? { match: pending.match } : {}),
      }
      this.rules.push(rule)
      this.store.saveRule(rule)
    }
  }
  this.settlePermission(id, allowed ? "allowed" : "denied", option.id, undefined, actor)
  this.resumeStatus(pending.sessionId)
  // The rule above is the daemon's to apply and revoke (askPermission checks it). The agent hears allow-once, so it
  // keeps asking and a revoked rule takes effect; an agent's own allow-always would outlive the revoke.
  const forAgent = option.kind === "allow_always" ? (once ?? option) : option
  pending.resolve(forAgent.id)
  return { ok: true, optionId: option.id, allow: allowed }
}

/**
 * r47 line comments on a declined approval. Claude takes them as the deny message (the turn goes on); the other
 * agents have no field for it, so Rudder sends them as the next user message: steered into Codex's running turn,
 * or queued, which an ACP agent's reject turn end then sends as a new turn.
 */
export function deliverReview(this: SessionServiceHost, pending: PendingPermission, review: { note: string; count: number }) {
  const session = this.store.getSession(pending.sessionId)
  if (!session) return
  const adapter = this.adapters.get(session.agent)
  if (adapter?.spec.transport === "claude" && pending.toolId) {
    const turnId = this.runningTurns.get(pending.sessionId)?.turnId
    this.reviewNotes.set(pending.toolId, { sessionId: pending.sessionId, turnId, note: review.note })
    return
  }
  const queued = this.enqueueSend(pending.sessionId, review.note, [], undefined, undefined, "relay")
  if (!adapter?.steer || adapter.spec.capabilities.steer !== true) return
  // After the decline reaches the agent, so the comments land in the same turn.
  queueMicrotask(() => {
    void this.steerQueued(pending.sessionId, queued.queued.id).catch(() => undefined)
  })
}

// params: { answers } or legacy { answer } (answers the first question).
export function respondQuestion(this: SessionServiceHost, id: string, params: Record<string, unknown>, actor?: Actor) {
  const pending = this.pendingQuestions.get(id)
  const hasSpecAnswer = "answerSpecVersion" in params || "specSelections" in params
  if (!pending) {
    const row = this.store.getMessage(id)
    if (!row || (params.sessionId !== undefined && params.sessionId !== row.session_id)) {
      throw Object.assign(new Error("question not pending in this session"), { code: "not_found" })
    }
    const pub = messagePublic(row)
    const question = row.kind === "question" ? parseQuestion(row.payload) : pub.replyQuestion
    const replyCard = row.kind === "text" && pub.replyCard?.origin === "protocol" && pub.replyCard.kind === "question" ? pub.replyCard : undefined
    if (actor?.kind === "watch" && (question?.status === "answered" || replyCard?.status === "answered")) {
      // Forks copy reply-mode questions under a new id without the turn that accepted the answer.
      if (question?.status === "answered" && question.id === id && (row.kind === "question" || row.turn_id) && sameWatchAnswer(actor, question, params)) {
        return { ok: true, answer: question.answer, ...(row.kind === "question" ? { answers: question.answers } : {}) }
      }
      if (replyCard?.status === "answered" && replyCard.id === id && row.turn_id && sameWatchReplyCardAnswer(actor, replyCard, params)) {
        const answer = formatReplyCardFirstAnswer(replyCard)
        return { ok: true, ...(answer ? { answer } : {}) }
      }
      throw Object.assign(new Error("question already settled"), { code: "conflict" })
    }
    if (!hasSpecAnswer && row.kind === "text" && "selections" in params && (replyCard || question?.interaction?.mode === "reply")) {
      return this.respondReplyCardQuestion(row, replyCard, question, params.selections, actor)
    }
    throw Object.assign(new Error("question not pending"), { code: "not_found" })
  }
  if (params.sessionId !== undefined && params.sessionId !== pending.sessionId) {
    throw Object.assign(new Error("question not pending in this session"), { code: "not_found" })
  }
  if (hasSpecAnswer) {
    const spec = pending.form?.spec
    const selection = spec && params.answerSpecVersion === spec.version ? readSpecSelections(params.specSelections) : undefined
    if (!selection || "selections" in params || "answers" in params || "answer" in params) {
      throw Object.assign(new Error("invalid form answer or unsupported version"), { code: "invalid" })
    }
    return this.respondFormQuestion(id, pending, { selections: selection }, actor)
  }
  const selection = "selections" in params ? readSelections(params.selections, pending.interaction) : undefined
  const answers = "selections" in params ? selection?.answers : readAnswers(params, pending.firstKey)
  if (!answers) throw Object.assign(new Error("answers required"), { code: "invalid" })
  if (!answersFitOptions(pending.questions, answers)) {
    throw Object.assign(new Error("answer must be one of the options"), { code: "invalid" })
  }
  if (pending.form) {
    return this.respondFormQuestion(id, pending, selection
      ? { answers, selections: legacyFormSelections(pending, selection), optionIds: selection.selectedOptionIds }
      : { answers }, actor)
  }
  for (const item of pending.questions) {
    const value = Object.hasOwn(answers, item.question) ? answers[item.question] : undefined
    const entries = Array.isArray(value) ? value : [value]
    if (entries.length === 0 || entries.some(entry => !entry?.trim())) {
      throw Object.assign(new Error(`an answer is required for: ${item.question}`), { code: "invalid" })
    }
  }
  this.settleQuestion(id, "answered", answers, undefined, selection?.selectedOptionIds, actor)
  this.skippedQuestionTurns.delete(pending.sessionId)
  this.resumeStatus(pending.sessionId)
  pending.resolve(answers)
  return { ok: true, answers, answer: formatAnswer(answers[pending.firstKey]) }
}

function allFormFieldsOmitted(
  spec: QuestionAnswerSpec,
  response:
    | { selections: QuestionSpecSelections; answers?: QuestionAnswers; optionIds?: Record<string, string[]> }
    | { selections?: undefined; answers: QuestionAnswers; optionIds?: undefined },
  content: Record<string, unknown>,
): boolean {
  if (spec.items.length === 0 || Object.keys(content).length > 0) return false
  if (response.selections) {
    return spec.items.every((item) => {
      const sel = response.selections![item.id]
      return sel?.action === "omit" || (sel === undefined && item.canOmit && !item.hasDefault)
    })
  }
  return spec.items.every((item) => item.canOmit && !item.hasDefault)
}

export function respondFormQuestion(this: SessionServiceHost, 
  id: string,
  pending: PendingQuestion,
  response:
    | { selections: QuestionSpecSelections; answers?: QuestionAnswers; optionIds?: Record<string, string[]> }
    | { selections?: undefined; answers: QuestionAnswers; optionIds?: undefined },
  actor?: Actor,
) {
  const form = pending.form!
  let content: Record<string, unknown>
  try {
    content = response.selections ? form.decode(response.selections) : form.decodeLegacy(response.answers)
  } catch (error) {
    if (!(error instanceof FormValidationError)) throw error
    throw Object.assign(error, { code: "invalid" })
  }
  const summary = response.answers ? { answers: response.answers, optionIds: response.optionIds } : projectFormAnswers(pending, response.selections!)
  const { answers, optionIds } = summary
  this.settleQuestion(id, "answered", answers, undefined, optionIds, actor, response.selections)
  const turnId = this.latestTurns.get(pending.sessionId)?.id
  if (turnId && allFormFieldsOmitted(form.spec, response, content)) {
    this.skippedQuestionTurns.set(pending.sessionId, turnId)
  } else {
    this.skippedQuestionTurns.delete(pending.sessionId)
  }
  this.resumeStatus(pending.sessionId)
  pending.resolve({ ...answers, [FORM_CONTENT]: content })
  return { ok: true, answers, answer: formatAnswer(answers[pending.firstKey]) }
}

export function replyQuestionFor(this: SessionServiceHost, sessionId: string, id: string, item: QuestionItem): QuestionPayload {
  const row = this.store.getMessage(id)
  if (row?.session_id === sessionId) {
    const prior = messagePublic(row).replyQuestion
    if (prior) return prior
  }
  return replyQuestionPayload(id, item, "pending")
}

export function replyCardFor(this: SessionServiceHost, sessionId: string, id: string, items: QuestionItem[]): ReplyCard {
  const row = this.store.getMessage(id)
  if (row?.session_id === sessionId) {
    const prior = messagePublic(row).replyCard
    if (prior) return prior
  }
  return protocolReplyCard(id, items, "pending")
}

export function updateReplyState(this: SessionServiceHost, row: MessageRow, replyCard?: ReplyCard, question?: QuestionPayload) {
  const block = this.streams.get(row.session_id)?.blocks.get(row.id)
  const payload = row.payload ? JSON.parse(row.payload) : {}
  const saved = this.store.insertMessage({
    ...row,
    text: block?.text ?? row.text,
    payload: JSON.stringify({
      ...payload,
      ...(replyCard ? { replyCard } : {}),
      ...(question ? { replyQuestion: question } : {}),
    }),
  })
  if (block) {
    if (replyCard) block.replyCard = replyCard
    if (question) block.replyQuestion = question
    block.row = saved
    this.broadcastBlock(block, saved)
  } else {
    this.broadcast(eventFrame("message.append", messagePublic(saved)))
  }
  this.pushTail(row.session_id)
  this.notifySession(row.session_id)
}

export async function respondReplyCardQuestion(this: SessionServiceHost, 
  row: MessageRow,
  card: ReplyCard | undefined,
  question: QuestionPayload | undefined,
  selections: unknown,
  actor?: Actor,
) {
  const interaction = card ? replyCardInteraction(card) : question!.interaction!
  const selection = readSelections(selections, interaction)
  if (!selection) throw Object.assign(new Error("invalid selections"), { code: "invalid" })
  if ((card?.status ?? question?.status) === "answered") {
    return { ok: true, answer: question?.answer ?? formatReplyCardFirstAnswer(card!) }
  }
  const sessionId = row.session_id
  const turnId = row.turn_id
  if (!turnId) throw Object.assign(new Error("question is historical"), { code: "not_found" })
  const active = this.generating.has(sessionId)
  const storedTurn = this.store.getTurn(turnId)
  const execution = storedTurn?.execution ? JSON.parse(storedTurn.execution) as TurnExecutionIdentity : undefined
  const expired = () => Object.assign(new Error("question is no longer active"), { code: "not_found" })
  const claim = () => {
    const current = this.store.getMessage(row.id)
    const latest = this.latestTurns.get(sessionId)
    const pub = current ? messagePublic(current) : undefined
    const currentCard = pub?.replyCard?.origin === "protocol" && pub.replyCard.kind === "question" ? pub.replyCard : undefined
    const currentQuestion = pub?.replyQuestion
    const status = currentCard?.status ?? currentQuestion?.status
    const pendingDelivery = Boolean(currentCard?.deliveryPending ?? currentQuestion?.deliveryPending)
    const session = this.store.getSession(sessionId)
    if (!session || !execution || execution.agentId !== session.agent || execution.generation !== (session.generation ?? 0) || !current || status !== "pending" || latest?.id !== turnId ||
        this.aborts.get(sessionId)?.signal.aborted || (!this.generating.has(sessionId) && storedTurn?.phase !== "done")) throw expired()
    if (pendingDelivery) {
      throw Object.assign(new Error("question answer delivery is pending or uncertain"), { code: "busy" })
    }
    this.updateReplyState(
      current,
      currentCard ? { ...currentCard, deliveryPending: true } : undefined,
      currentQuestion ? { ...currentQuestion, deliveryPending: true } : undefined,
    )
  }
  const { answers, selectedOptionIds } = selection
  const answerTexts = extractSelectionTexts(selections, interaction)
  const answer = interaction.items.length === 1
    ? formatAnswer(answers[interaction.items[0]!.question])
    : interaction.items.map((item) => formatAnswer(answers[item.question])).join(" · ")
  const text = interaction.items.length === 1
    ? `${interaction.items[0]!.question}\n→ ${answer}`
    : interaction.items.map((item) => `${item.question}\n→ ${formatAnswer(answers[item.question])}`).join("\n\n")
  const settledCard: ReplyCard | undefined = card
    ? {
        ...card,
        status: "answered",
        deliveryPending: undefined,
        selectedOptionIds,
        ...(Object.keys(answerTexts).length > 0 ? { answerTexts } : {}),
        ...(actor ? { answeredBy: actor } : {}),
      }
    : undefined
  const settledQuestion: QuestionPayload | undefined = question
    ? { ...question, status: "answered", deliveryPending: undefined, answers, answer, selectedOptionIds, ...(actor ? { answeredBy: actor } : {}) }
    : undefined
  const recordAnswered = () => {
    if (actor) this.store.recordWaitSettle({ at: Date.now(), kind: "question", actorKind: actor.kind, waitedMs: Date.now() - row.created_at })
  }
  if (active) {
    await this.steerMessage(sessionId, "steer", text, turnId, {
      claim,
      refused: () => {
        const current = this.store.getMessage(row.id)
        if (current) this.updateReplyState(current, card, question)
      },
    })
  } else {
    this.requireMutationFree(sessionId)
    this.requireNotDraining()
    claim()
    this.replyDeliveries.set(sessionId, { sourceTurnId: turnId, messageId: row.id, replyCard: settledCard, question: settledQuestion })
    try {
      this.sendMessage(sessionId, text)
    } catch (error) {
      this.replyDeliveries.delete(sessionId)
      const current = this.store.getMessage(row.id)
      if (current && this.latestTurns.get(sessionId)?.id === turnId) this.updateReplyState(current, card, question)
      throw error
    }
    recordAnswered()
    return { ok: true, pending: true }
  }
  const current = this.store.getMessage(row.id)
  if (current) this.updateReplyState(current, settledCard, settledQuestion)
  recordAnswered()
  return { ok: true, answer }
}

// The agent enforces its own permission mode; the daemon only relays the request (except bypassPermissions
// chosen mid-turn and an agent locked to approve everything, which askPermission answers itself).
export async function askPermission(this: SessionServiceHost, 
  sessionId: string,
  request: PermissionRequest,
  withdraw: AbortSignal | undefined,
  turn: AbortSignal,
): Promise<string | null> {
  if (withdraw?.aborted || turn.aborted) return null
  const id = crypto.randomUUID()
  // Switched to a looser mode after the agent started this turn, or an enabled 本会话总是允许 rule names exactly this
  // tool and command: the agent still asks, so answer for it.
  const bypass = this.modeAllows(sessionId, request.tool, request.kind, request.options) ?? (await this.ruleAllows(sessionId, request))
  const risk = classifyRisk(request, {
    branch: /\bmerge\b/.test(request.command ?? request.detail) ? await gitHeadBranch(this.sessionCwd(sessionId)) : null,
  })
  if (withdraw?.aborted || turn.aborted) return null
  const permission: PermissionPayload = {
    id,
    tool: request.tool,
    title: request.title,
    detail: request.detail,
    kind: request.kind,
    options: request.options,
    status: bypass ? "allowed" : "pending",
    risk,
  }
  if (bypass) permission.decision = bypass.id
  if (request.toolId) permission.toolId = request.toolId
  if (request.diffs?.length) permission.diffs = request.diffs.map((diff) => truncateDiff(diff))
  const row = this.appendMessage({
    id,
    session_id: sessionId,
    kind: "permission",
    role: "assistant",
    text: `${request.tool}: ${request.detail}`,
    payload: JSON.stringify(permission),
    created_at: Date.now(),
  })
  if (bypass) {
    this.broadcast(eventFrame("permission.resolved", { ...permission, sessionId }))
    return Promise.resolve(bypass.id)
  }
  this.broadcast(eventFrame("permission.asked", messagePublic(row)))
  this.pushTail(sessionId)
  const notice: PushPayload = {
    v: 1,
    kind: "permission",
    sessionId,
    title: this.store.getSession(sessionId)?.title ?? "",
    body: `${request.tool}: ${request.title}`,
    permissionId: id,
    eventId: `perm:${id}`,
    machine: this.machine().name,
    ...this.agentLabel(sessionId),
    tool: request.tool,
    // The command itself, not the agent's description of it: 允许 on the lock screen approves what the notice shows.
    command: request.detail || request.title,
    risk,
  }
  this.publishDomainEvent({
    type: "permission.requested",
    sessionId,
    requestId: id,
    tool: request.tool,
    title: request.title,
    detail: request.detail,
    kind: request.kind,
    risk,
    cardMayCarry: oneTapRisk(risk),
    pushPayload: notice,
  })
  return new Promise<string | null>((resolve) => {
    const withdrawn = () => this.cancelPermission(id, "withdrawn")
    const interrupted = () => this.cancelPermission(id, "interrupted")
    withdraw?.addEventListener("abort", withdrawn, { once: true })
    turn.addEventListener("abort", interrupted, { once: true })
    this.pendingPermissions.set(id, {
      sessionId,
      tool: request.tool,
      detail: request.detail,
      ...(request.match ? { match: request.match } : {}),
      kind: request.kind,
      ...(request.command ? { command: request.command } : {}),
      ...(request.paths?.length ? { paths: request.paths } : {}),
      options: request.options,
      ...(request.toolId ? { toolId: request.toolId } : {}),
      risk,
      resolve: (optionId) => {
        withdraw?.removeEventListener("abort", withdrawn)
        turn.removeEventListener("abort", interrupted)
        resolve(optionId)
      },
    })
    waitsForReader(this, sessionId)
    this.emitStatus(sessionId, "waiting")
  })
}

/**
 * The allow-once option to answer with when the session's current mode would not have asked: everything in
 * bypassPermissions / fullAccess, file edits in acceptEdits. Never a plan approval. Modes the agent judges itself
 * (auto, autoApproval, dontAsk) and stricter modes still reach the phone and apply from the next turn.
 * An agent whose own settings approve everything (v71 lock) counts as bypassPermissions outside plan: the phone
 * already says commands run without asking, yet Grok 1.0.77 under autoApproval still asks for some (2026-11-07).
 */
export function modeAllows(this: SessionServiceHost, sessionId: string, tool: string, kind: string | undefined, options: PermissionOption[]): PermissionOption | undefined {
  const session = this.store.getSession(sessionId)
  const mode = session?.permission_mode
  if (/plan/i.test(tool)) return undefined
  const agent = session ? this.adapters.get(session.agent)?.spec.id : undefined
  const lock = mode !== "plan" && agent !== undefined ? this.knownAvailability.get(agent)?.permissionLock : undefined
  const locked = lock?.mode === "always-approve" && !lock.asksStill
  const allowed = locked || mode === "bypassPermissions" || mode === "fullAccess" || (mode === "acceptEdits" && kind === "edit")
  return allowed ? options.find((option) => option.kind === "allow_once") : undefined
}

/**
 * The allow-once option when an enabled session rule records this exact tool and call, or a wider rule covers it
 * (any edit tool inside the rule's directory, any command with the rule's prefix). Never a plan approval.
 */
export async function ruleAllows(this: SessionServiceHost, sessionId: string, request: PermissionRequest): Promise<PermissionOption | undefined> {
  if (/plan/i.test(request.tool)) return undefined
  const cwd = this.sessionCwd(sessionId)
  let covered = false
  for (const rule of this.rules) {
    if (rule.sessionId === sessionId && rule.enabled && rule.scope !== undefined && (await scopeCovers({ scope: rule.scope, command: rule.command }, request, cwd))) {
      covered = true
      break
    }
  }
  const exact = ruleMatches(this.rules.filter((rule) => rule.scope === undefined), sessionId, request.detail, request.tool, request.match)
  if (!covered && !exact) return undefined
  return request.options.find((option) => option.kind === "allow_once")
}

export function sessionCwd(this: SessionServiceHost, sessionId: string): string {
  return this.store.getSession(sessionId)?.cwd || WORKSPACE_ROOT
}

/** Loosening the mode mid-turn also lets through what this session is already waiting on. */
export async function releaseForMode(this: SessionServiceHost, sessionId: string): Promise<void> {
  for (const id of this.pendingPermissions.idsForSession(sessionId)) {
    const pending = this.pendingPermissions.get(id)
    if (!pending) continue
    const option = this.modeAllows(sessionId, pending.tool, pending.kind, pending.options)
    if (option) await this.respondPermission(id, { optionId: option.id })
  }
}

export function askQuestion(this: SessionServiceHost, 
  sessionId: string,
  request: QuestionRequest,
  withdraw: AbortSignal | undefined,
  turn: AbortSignal,
): Promise<QuestionAnswers | null> {
  if (withdraw?.aborted || turn.aborted) return Promise.resolve(null)
  const id = crypto.randomUUID()
  const first = request.questions[0]
  const interaction = questionInteraction("blocking", request.questions)
  const question: QuestionPayload = {
    id,
    prompt: first?.question ?? "",
    options: first?.options.map((option) => option.label) ?? [],
    status: "pending",
    questions: request.questions.map(({ nativeId: _, ...item }) => item),
    interaction,
    ...(request.form ? { answerSpec: request.form.spec } : {}),
  }
  const row = this.appendMessage({
    id,
    session_id: sessionId,
    kind: "question",
    role: "assistant",
    text: request.questions.map((item) => item.question).join("\n"),
    payload: JSON.stringify(question),
    created_at: Date.now(),
  })
  this.broadcast(eventFrame("question.asked", messagePublic(row)))
  this.pushTail(sessionId)
  const pushQuestion = projectPushQuestion(request.questions)
  // The per-computer card carries it instead (fA1: one channel), with this notice as its fallback.
  const questionNotice: PushPayload = {
    v: 1,
    kind: "question",
    sessionId,
    title: this.store.getSession(sessionId)?.title ?? "",
    body: row.text,
    questionId: id,
    eventId: `ask:${id}`,
    machine: this.machine().name,
    agent: this.adapters.get(this.store.getSession(sessionId)?.agent ?? "")?.spec.label,
    q: pushQuestion,
  }
  this.publishDomainEvent({
    type: "question.requested",
    sessionId,
    requestId: id,
    questions: request.questions,
    pushQuestion,
    pushPayload: questionNotice,
  })
  return new Promise<QuestionAnswers | null>((resolve) => {
    const withdrawn = () => this.cancelQuestion(id, "withdrawn")
    const interrupted = () => this.cancelQuestion(id, "interrupted")
    withdraw?.addEventListener("abort", withdrawn, { once: true })
    turn.addEventListener("abort", interrupted, { once: true })
    this.pendingQuestions.set(id, {
      sessionId,
      firstKey: question.prompt,
      interaction,
      questions: request.questions,
      form: request.form,
      resolve: (answers) => {
        withdraw?.removeEventListener("abort", withdrawn)
        turn.removeEventListener("abort", interrupted)
        resolve(answers)
      },
    })
    waitsForReader(this, sessionId)
    this.emitStatus(sessionId, "waiting")
  })
}

export function settlePermission(this: SessionServiceHost, id: string, status: "allowed" | "denied" | "cancelled", decision?: string, cancelReason?: CancelReason, actor?: Actor) {
  const pending = this.pendingPermissions.take(id)
  if (!pending) return undefined
  this.publishDomainEvent({ type: "interaction.settled", sessionId: pending.sessionId, requestId: id })
  const row = this.store.getMessage(id)
  if (row) {
    const permission: PermissionPayload = parsePermission(row.payload) ?? {
      id,
      tool: "tool",
      title: row.text,
      detail: row.text,
      status: "pending",
    }
    permission.status = status
    if (decision) permission.decision = decision
    if (cancelReason) permission.cancelReason = cancelReason
    if (actor && status !== "cancelled") {
      permission.answeredBy = actor
      this.store.recordWaitSettle({ at: Date.now(), kind: "permission", actorKind: actor.kind, waitedMs: Date.now() - row.created_at })
    }
    this.appendMessage({ ...row, payload: JSON.stringify(permission), created_at: Date.now() })
    this.broadcast(eventFrame("permission.resolved", { ...permission, sessionId: pending.sessionId }))
    // A watched chat stored the pending row from the asked tail: the settled row at its higher rev replaces it.
    this.pushTail(pending.sessionId)
  }
  return pending
}

export function settleQuestion(this: SessionServiceHost, id: string, status: "answered" | "cancelled", answers?: QuestionAnswers, cancelReason?: CancelReason, selectedOptionIds?: Record<string, string[]>, actor?: Actor, specSelections?: QuestionSpecSelections) {
  const pending = this.pendingQuestions.take(id)
  if (!pending) return undefined
  this.publishDomainEvent({ type: "interaction.settled", sessionId: pending.sessionId, requestId: id })
  const row = this.store.getMessage(id)
  if (row) {
    const question: QuestionPayload = parseQuestion(row.payload) ?? {
      id,
      prompt: row.text,
      options: [],
      status: "pending",
    }
    question.status = status
    if (cancelReason) question.cancelReason = cancelReason
    if (actor && status === "answered") {
      question.answeredBy = actor
      this.store.recordWaitSettle({ at: Date.now(), kind: "question", actorKind: actor.kind, waitedMs: Date.now() - row.created_at })
    }
    let text = row.text
    if (answers) {
      question.answers = answers
      question.selectedOptionIds = selectedOptionIds
      if (specSelections !== undefined) question.specSelections = specSelections
      question.answer = formatAnswer(answers[pending.firstKey])
      const asked = question.questions?.length ? question.questions.map((item) => item.question) : [question.prompt]
      text = asked.map((item) => `${item}\n→ ${formatAnswer(answers[item])}`).join("\n")
    }
    this.appendMessage({ ...row, text, payload: JSON.stringify(question), created_at: Date.now() })
    this.broadcast(eventFrame("question.resolved", { ...question, sessionId: pending.sessionId }))
    // A watched chat stored the pending row from the asked tail: the settled row at its higher rev replaces it.
    this.pushTail(pending.sessionId)
  }
  return pending
}

// withdrawn: the agent retracted the request; interrupted: the turn was aborted or ended first.
export function cancelPermission(this: SessionServiceHost, id: string, reason: CancelReason) {
  const pending = this.settlePermission(id, "cancelled", undefined, reason)
  if (!pending) return
  this.resumeStatus(pending.sessionId)
  pending.resolve(null)
}

export function asksBlocking(this: SessionServiceHost, sessionId: string) {
  return this.pendingQuestions.hasSession(sessionId)
}

/** A message the user sent while a question card waits takes its place: the card closes unanswered and the turn reads the message. */
export function supersedeQuestions(this: SessionServiceHost, sessionId: string) {
  const ids = [...this.pendingQuestions.idsForSession(sessionId)]
  for (const id of ids) this.cancelQuestion(id, "superseded")
  return ids.length > 0
}

export function cancelQuestion(this: SessionServiceHost, id: string, reason: CancelReason) {
  const pending = this.settleQuestion(id, "cancelled", undefined, reason)
  if (!pending) return
  this.resumeStatus(pending.sessionId)
  pending.resolve(null)
}

// Called after a request settles; the upsert also carries the new `pending`.
export function resumeStatus(this: SessionServiceHost, sessionId: string) {
  if (!this.generating.has(sessionId)) return this.notifySession(sessionId)
  const pending = this.pendingKind(sessionId)
  // A background subagent's request was answered. The turn and its live card run again; the agent itself still waits.
  if (!pending && this.backgroundPaused.has(sessionId)) {
    this.emitTurn(sessionId, "running")
    this.liveStatus(sessionId, "running")
    this.emitStatus(sessionId, "idle", { holdLive: true })
    this.yieldToQueue(sessionId)
    return
  }
  this.emitStatus(sessionId, pending ? "waiting" : "running")
}

// Turn end: settles without a status per request; the idle upsert that follows carries pending null.
export function rejectPendingFor(this: SessionServiceHost, sessionId: string) {
  for (const id of this.pendingPermissions.idsForSession(sessionId)) {
    this.settlePermission(id, "cancelled", undefined, "interrupted")?.resolve(null)
  }
  for (const id of this.pendingQuestions.idsForSession(sessionId)) {
    this.settleQuestion(id, "cancelled", undefined, "interrupted")?.resolve(null)
  }
}
