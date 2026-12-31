import type { SessionActorMetrics, SessionActorPool } from "./actor"
import type { dispatchRpc as __dispatch } from "../rpc/router"
import type { refreshAgents as __refreshAgents, agentList as __agentList, noteAgentVersion as __noteAgentVersion, settledAgentVersion as __settledAgentVersion, versionGate as __versionGate, forgetAvailability as __forgetAvailability, availability as __availability, listCommands as __listCommands, saveCommandCatalog as __saveCommandCatalog, savedCommandCatalog as __savedCommandCatalog, agentModels as __agentModels, saveModelCatalog as __saveModelCatalog, savedModelCatalog as __savedModelCatalog, modelDraftKey as __modelDraftKey, adoptIdleDraft as __adoptIdleDraft, prepareDraftModels as __prepareDraftModels, listModels as __listModels, effortRefusals as __effortRefusals, effortRefused as __effortRefused, rememberEffortRefused as __rememberEffortRefused, permissionModes as __permissionModes, publishedModeInfos as __publishedModeInfos, supportedModes as __supportedModes, agentMayEnterMode as __agentMayEnterMode, requirePermissionMode as __requirePermissionMode, choosePermissionMode as __choosePermissionMode, modeForLaunch as __modeForLaunch, loadLastQuota as __loadLastQuota, cachedQuotaSnapshot as __cachedQuotaSnapshot, refreshQuotaInBackground as __refreshQuotaInBackground, readQuota as __readQuota, quotaLimits as __quotaLimits, warmQuota as __warmQuota } from "./agent-catalog"
import type { hello as __hello, usageSummary as __usageSummary, machineName as __machineName, machine as __machine, publicSession as __publicSession, directoryProjection as __directoryProjection, presentRow as __presentRow, pendingKind as __pendingKind, pendingKinds as __pendingKinds, needsYouCount as __needsYouCount, watchHome as __watchHome, watchSession as __watchSession, syncCursor as __syncCursor, listSessions as __listSessions } from "./session-views"
import type { settingOn as __settingOn, limitResumeDueAt as __limitResumeDueAt, scheduleLimitResume as __scheduleLimitResume, armLimitResume as __armLimitResume, cancelLimitResume as __cancelLimitResume, canContinue as __canContinue, emitRecoveryCard as __emitRecoveryCard, fireLimitResume as __fireLimitResume, planRestartResumes as __planRestartResumes, createSession as __createSession, deleteSession as __deleteSession, deleteManySessions as __deleteManySessions, cleanupAttachmentJobs as __cleanupAttachmentJobs, clearSession as __clearSession, patchAutoResume as __patchAutoResume, rearmLimitResume as __rearmLimitResume, limitResetAfterLastPrompt as __limitResetAfterLastPrompt, reopenSession as __reopenSession, forkSession as __forkSession, switchAgent as __switchAgent, requireRecoveryTurn as __requireRecoveryTurn, rewindSession as __rewindSession, rewindNative as __rewindNative, restoreRemovedTurns as __restoreRemovedTurns, scheduleWarm as __scheduleWarm, warm as __warm, carryOver as __carryOver, forgetAgentSession as __forgetAgentSession, exportSession as __exportSession } from "./lifecycle"
import type { snapshotRead as __snapshotRead, snapshotWindow as __snapshotWindow, recentFullMessages as __recentFullMessages, openSession as __openSession, queueList as __queueList, outlineWindow as __outlineWindow, tailFrame as __tailFrame, pushTail as __pushTail, messageChanges as __messageChanges, changesPage as __changesPage, historyPage as __historyPage, messageBodies as __messageBodies, fileRoot as __fileRoot, writableFolder as __writableFolder, writableNow as __writableNow, attachmentRoots as __attachmentRoots, savedAttachment as __savedAttachment, saveSessionAttachment as __saveSessionAttachment, uploadAttachment as __uploadAttachment, putAttachment as __putAttachment, getAttachment as __getAttachment, fileCall as __fileCall, fetchAttachment as __fetchAttachment, previewTurnSlice as __previewTurnSlice, searchSession as __searchSession, openLanFile as __openLanFile, readAttachment as __readAttachment, readTurnPreview as __readTurnPreview } from "./history-rpc"
import type { startScheduler as __startScheduler, stopScheduler as __stopScheduler, armScheduler as __armScheduler, tickScheduled as __tickScheduled, fireDueScheduled as __fireDueScheduled, ensureSteerProbe as __ensureSteerProbe, requireSpeed as __requireSpeed, requireContextWindow as __requireContextWindow, sendRecordingWait as __sendRecordingWait, sendOnce as __sendOnce, identifySend as __identifySend, senderId as __senderId, sendResult as __sendResult, sendWithAttachments as __sendWithAttachments, requireSendGeneration as __requireSendGeneration, loadSendAttachments as __loadSendAttachments, sendMessage as __sendMessage, restoreAcceptedDelivery as __restoreAcceptedDelivery, startAcceptedTurn as __startAcceptedTurn, requireMutationFree as __requireMutationFree, withSessionMutation as __withSessionMutation, requireUnarchived as __requireUnarchived, releaseUnarchived as __releaseUnarchived, requireIdle as __requireIdle, enqueueSend as __enqueueSend, removeQueued as __removeQueued, sendQueued as __sendQueued, editQueued as __editQueued, steerQueued as __steerQueued, resumeQueue as __resumeQueue, flushOutbound as __flushOutbound, continueFromAgent as __continueFromAgent, staleOffer as __staleOffer, startContinuation as __startContinuation, dropContinuation as __dropContinuation, queueFrame as __queueFrame, finishQueued as __finishQueued, cancelQueued as __cancelQueued, waitForLimitBackground as __waitForLimitBackground, noteBackground as __noteBackground, yieldHeldTurn as __yieldHeldTurn, dropPendingForks as __dropPendingForks, yieldToQueue as __yieldToQueue, closeBackground as __closeBackground, stopBackground as __stopBackground, checkStuck as __checkStuck, recordStop as __recordStop, stopTurn as __stopTurn, steerMessage as __steerMessage, configPermissionMode as __configPermissionMode, defaultPermissionMode as __defaultPermissionMode, setConfig as __setConfig, patchMachine as __patchMachine, cancelScheduled as __cancelScheduled, setDraft as __setDraft, getDraft as __getDraft } from "./turn-intake"
import type { findRule as __findRule, revokeRule as __revokeRule, restoreRule as __restoreRule, removeRule as __removeRule, revokeFileTransfers as __revokeFileTransfers, requirePairedCaller as __requirePairedCaller, revokeDevice as __revokeDevice, registerPush as __registerPush, actorOf as __actorOf, awaitsAnswer as __awaitsAnswer, respondPermission as __respondPermission, deliverReview as __deliverReview, respondQuestion as __respondQuestion, respondFormQuestion as __respondFormQuestion, replyQuestionFor as __replyQuestionFor, replyCardFor as __replyCardFor, updateReplyState as __updateReplyState, respondReplyCardQuestion as __respondReplyCardQuestion, askPermission as __askPermission, modeAllows as __modeAllows, ruleAllows as __ruleAllows, sessionCwd as __sessionCwd, releaseForMode as __releaseForMode, askQuestion as __askQuestion, settlePermission as __settlePermission, settleQuestion as __settleQuestion, cancelPermission as __cancelPermission, asksBlocking as __asksBlocking, supersedeQuestions as __supersedeQuestions, cancelQuestion as __cancelQuestion, resumeStatus as __resumeStatus, rejectPendingFor as __rejectPendingFor } from "./interaction-rpc"
import type { generate as __generate, trackTool as __trackTool, claimsOf as __claimsOf, toolOwnership as __toolOwnership, keepToolClaims as __keepToolClaims, replyImages as __replyImages, attachTurnImages as __attachTurnImages, recordTurnOutcome as __recordTurnOutcome, setTurnOutcome as __setTurnOutcome, finishTurnChanges as __finishTurnChanges, countTurnChanges as __countTurnChanges, provisionalChanges as __provisionalChanges, warmProvisionalForOpen as __warmProvisionalForOpen, clearRunningTurn as __clearRunningTurn, turnSettled as __turnSettled, queueSnapshot as __queueSnapshot, turnChanges as __turnChanges, turnDiff as __turnDiff, buildTurnEndPushData as __buildTurnEndPushData, agentLabel as __agentLabel, handleEvent as __handleEvent, agentFlags as __agentFlags, ownsLimitExecution as __ownsLimitExecution, executionIsCurrent as __executionIsCurrent, storeImage as __storeImage, writeAgentImage as __writeAgentImage, recoverAgentImage as __recoverAgentImage, pruneAgentImages as __pruneAgentImages, scheduleImagePrune as __scheduleImagePrune } from "./turn-orchestrator"
import type { stream as __stream, requireStreamBudget as __requireStreamBudget, streamText as __streamText, streamReasoning as __streamReasoning, scheduleFlush as __scheduleFlush, persistStreams as __persistStreams, persistStream as __persistStream, flushStream as __flushStream, broadcastBlock as __broadcastBlock, timedStreamFlush as __timedStreamFlush, retryStream as __retryStream, armStreamRetry as __armStreamRetry, dropStream as __dropStream, publishDomainEvent as __publishDomainEvent, discardStream as __discardStream, appendMessage as __appendMessage, markSteerRead as __markSteerRead, observeTurnLimit as __observeTurnLimit, publishTurnLimit as __publishTurnLimit, appendError as __appendError, agentErrorInfo as __agentErrorInfo, nameFromMessage as __nameFromMessage, nameFromSteer as __nameFromSteer, nameFromReply as __nameFromReply, retitleFromAgent as __retitleFromAgent, toolStep as __toolStep, setStep as __setStep, endStep as __endStep, emitStatus as __emitStatus, liveStatus as __liveStatus, emitTurn as __emitTurn, requireLive as __requireLive, assistantSentence as __assistantSentence, noteVolatile as __noteVolatile, notifySession as __notifySession } from "./stream-writer"
import type { DirectorySync } from "../directory-sync"
import type { GitPrRunner } from "../git-actions"
import type { PreviewService } from "../preview"
import type { ToolClaim } from "../cards/process-normalizer"
import { isObject } from "../adapter/json"
import type { LateAgentEvents } from "../late-agent-events"
import { ACTIVITY_LIMITS, type ActivityLimits } from "../turn-activity"
import type { TurnHealth } from "../turn-health"
import type { TurnTermination } from "../turn-termination"
import { stat } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import type { AdapterRegistry } from "../adapter"
import type { PhoneCopy } from "../phone-copy"
import { imageMediaType } from "../adapter/images"
import type {
  DaemonQueueItem,
  SessionRule,
  SteerControl,
} from "../v32"
import type { DictationPolishService, FetchLike } from "../dictation-polish"
import type { FileService, FileVariant } from "../file-service"
import type { Actor } from "../watch/api"
import type {
  AdapterImage,
  AgentAdapter,
  AgentEvent,
  AgentModel,
  BackgroundTask,
  ContinuationOffer,
  LeftRunningReport,
  AgentQuota,
  Availability,
  PermissionOption,
  QuestionAnswers,
  QuestionItem,
  QuestionRequest,
  QuestionSpecSelection,
  QuestionSpecSelections,
  ToolDiff,
  ToolKind,
} from "../adapter/types"
import type { Frame } from "../protocol"
import type { Handoff, HandoffOptions } from "../handoff"
import type { LiveActivityNotifier } from "../live-activity"
import type { LiveCardNotifier } from "../live-card"
import type { MachineIdentity } from "../perf"
import type { NotifyPolicy } from "../notify-policy"
import type { PushDispatch, PushPayload } from "../push"
import type { DomainBus, DomainBusMetrics } from "../events/domain-bus"
import type { DaemonDiagnosticLog } from "../diagnostics-log"
import type { ProjectionAttachments } from "../projections"
import { RESUME_PROMPT, firstCommandLine } from "../session-title"
import {
  type CardPageSummary,
  type messagePublic,
  OUTLINE_MAX_MESSAGES,
  NOTICE_PAYLOAD,
  type sessionPublic,
  type MessageRow,
  type OutlineMessage,
  type PublicMessage,
  type QuestionInteraction,
  type QuestionPayload,
  type ReasoningPayload,
  type SessionStep,
  type DeviceRow,
  type SessionRow,
  type Store,
  type SendIdentity,
  type TurnRow,
  recoveryFromPayload,
  type UsageQuery,
} from "../store"
import type { Attachment } from "../attachments"
import type { AgentImageRetention } from "../agent-image-retention"
import { replyCardInteraction, type ReplyCard } from "../cards/reply-card"
import type { RelayUploadBoard } from "../relay-attachment"
import type { TurnImageScan } from "../turn-images"
import type { WriteBatcher, WriteBatcherMetrics } from "../storage/write-batcher"
import { MODELS } from "../workspace"
import type {
  snapshotTree,
  ToolWindow,
  TurnChanges,
  TurnSnapshot,
} from "../turn-changes"

export type SessionServiceFacade = {
  invoke(
    method: string,
    params: Record<string, unknown> | undefined,
    id: string,
    context?: { deviceKey?: string; actor?: Actor; fileAccess?: FileAccess; frameBytes?: number; lan?: boolean },
  ): Promise<Frame>
}

export interface SessionServiceHost {
  directorySync?: DirectorySync
  readonly projectionEpoch: string
  store: Store
  hooks: ServiceHooks
  handoff: Handoff | undefined
  broadcast: Broadcaster
  dictationPolish: DictationPolishService
  preview: PreviewService
  writeBatcher: WriteBatcher
  sessionActors: SessionActorPool
  domainBus: DomainBus
  ownsDomainBus: boolean
  diagnosticLog: DaemonDiagnosticLog
  startedAt: number
  projectionAttachments?: ProjectionAttachments
  requireHandoff(): Handoff
  workspaceRoot(): string
  invoke: SessionServiceFacade["invoke"]
  activity(): { runningTurns: number; pendingApprovals: number }
  requireNotDraining(): void
  releaseDrainLease(): void
  withSessionActor<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T>
  domainBusMetrics(): DomainBusMetrics
  writeBatcherMetrics(): WriteBatcherMetrics
  actorMetrics(): SessionActorMetrics
  shutdown(graceMs?: number): Promise<void>
  sendRequests: Map<string, { hash: string; expectedGeneration?: number; task: Promise<unknown> }>
  handoffRequests: Map<string, { key: string; task: Promise<unknown> }>
  queuedIdentities: Map<string, SendIdentity>
  shuttingDown: boolean
  drainLease: { id: string; timer: ReturnType<typeof setTimeout> } | null
  latestTurns: Map<string, TurnRow>
  continuations: Map<string, ContinuationOffer[]>
  continuationTurns: Map<string, ContinuationOffer>
  startingQueued: Set<string>
  sessionMutations: Map<string, symbol>
  switchMutationOwners: Set<symbol>
  sendEpoch: string
  generating: Set<string>
  backgroundOpen: Map<string, number>
  backgroundTasks: Map<string, BackgroundTask[]>
  // Ids of the running turn's messages, thoughts and tool calls (session/background-handled.ts).
  turnSteps: Map<string, Set<string>>
  leftRunning: Map<string, LeftRunningReport>
  backgroundPaused: Set<string>
  lastQuota: Map<string, AgentQuota>
  quotaReads: Map<string, Promise<AgentQuota | undefined>>
  quotaRefreshedAt: Map<string, number>
  quotaBackoffUntil: Map<string, { until: number; failedAt: number; kind: "auth" | "transient" }>
  quotaWarmupTimers: Map<string, ReturnType<typeof setTimeout>>
  quotaLastBroadcast: string | undefined
  quotaRefreshAnnounced: boolean
  quotaColdWaiters: number
  agentSpoke: Set<string>
  followUpDue: Set<string>
  stuckTurns: Map<string, string>
  health: Map<string, TurnHealth>
  backgroundDrained: Map<string, () => void>
  terminalReceipts: Map<string, { resolve: () => void; reject: (error: Error) => void }>
  notifyPolicy: NotifyPolicy
  guard: TurnGuardTimings
  outbound: Map<string, DaemonQueueItem[]>
  pausedQueues: Map<string, QueuePause>
  resumeTimers: Map<string, ReturnType<typeof setTimeout>>
  scheduler: { timer: ReturnType<typeof setTimeout> | null } | null
  scheduledTick: Promise<void> | null
  warmTimers: Map<string, ReturnType<typeof setTimeout>>
  autoResume: AutoResumeTimings
  imageRetention: AgentImageRetention
  imagePruneTimer: ReturnType<typeof setTimeout> | null
  handoffImageCopies: Set<string>
  imageWrites: Map<string, Promise<void>>
  imagePrune: Promise<unknown>
  rules: SessionRule[]
  steerCache: Map<string, SteerControl>
  pendingPermissions: PendingRequests<PendingPermission>
  pendingQuestions: PendingRequests<PendingQuestion>
  aborts: Map<string, AbortController>
  turns: Map<string, Promise<void>>
  streams: Map<string, SessionStream>
  turnEnds: Map<string, Map<string, Promise<void>>>
  snapshotQueue: Map<string, Promise<unknown>>
  reviewNotes: Map<string, { sessionId: string; turnId?: string; note: string }>
  relayUploads: RelayUploadBoard
  files: FileService
  turnTools: Map<string, TurnToolTrack>
  runningTurns: Map<string, RunningTurn>
  lastLiveTailAt: Map<string, number>
  toolClaims: ToolClaim[]
  writeClaims: WriteWindowClaim[]
  steps: Map<string, { id: string; step: SessionStep }>
  replyDispositions: Map<string, Extract<AgentEvent, { type: "replyDisposition" }>>
  lateEvents: LateAgentEvents
  lateWrites: Set<Promise<void>>
  adapters: AdapterRegistry
  agentVersions: Map<string, string>
  versionProbes: Map<string, Promise<string | undefined>>
  knownAvailability: Map<string, Availability>
  modelCatalogs: Map<string, { at: number; models: AgentModel[] }>
  modelCatalogFlights: Map<string, Promise<AgentModel[]>>
  publishedAgents: string | undefined
  agentRefresh: Promise<void> | undefined
  pendingSteer: Map<string, string | null>
  openAsks: Set<string>
  skippedQuestionTurns: Map<string, string>
  replyDeliveries: Map<string, { sourceTurnId: string; messageId: string; question?: QuestionPayload; replyCard?: ReplyCard }>
  volatileAtVersion: Map<string, number>
  volatilePrunedVersion: number
  modelDraftFlights: Map<string, Promise<AgentModel[]>>
  writableCache: Map<string, { ok: boolean; at: number }>
  writableChecks: Map<string, Promise<boolean>>
  dispatch: typeof __dispatch
  refreshAgents: typeof __refreshAgents
  agentList: typeof __agentList
  noteAgentVersion: typeof __noteAgentVersion
  settledAgentVersion: typeof __settledAgentVersion
  versionGate: typeof __versionGate
  forgetAvailability: typeof __forgetAvailability
  availability: typeof __availability
  listCommands: typeof __listCommands
  saveCommandCatalog: typeof __saveCommandCatalog
  savedCommandCatalog: typeof __savedCommandCatalog
  agentModels: typeof __agentModels
  saveModelCatalog: typeof __saveModelCatalog
  savedModelCatalog: typeof __savedModelCatalog
  modelDraftKey: typeof __modelDraftKey
  adoptIdleDraft: typeof __adoptIdleDraft
  prepareDraftModels: typeof __prepareDraftModels
  listModels: typeof __listModels
  effortRefusals: typeof __effortRefusals
  effortRefused: typeof __effortRefused
  rememberEffortRefused: typeof __rememberEffortRefused
  permissionModes: typeof __permissionModes
  publishedModeInfos: typeof __publishedModeInfos
  supportedModes: typeof __supportedModes
  agentMayEnterMode: typeof __agentMayEnterMode
  requirePermissionMode: typeof __requirePermissionMode
  choosePermissionMode: typeof __choosePermissionMode
  modeForLaunch: typeof __modeForLaunch
  loadLastQuota: typeof __loadLastQuota
  cachedQuotaSnapshot: typeof __cachedQuotaSnapshot
  refreshQuotaInBackground: typeof __refreshQuotaInBackground
  readQuota: typeof __readQuota
  quotaLimits: typeof __quotaLimits
  warmQuota: typeof __warmQuota
  hello: typeof __hello
  usageSummary: typeof __usageSummary
  machineName: typeof __machineName
  machine: typeof __machine
  publicSession: typeof __publicSession
  directoryProjection: typeof __directoryProjection
  presentRow: typeof __presentRow
  pendingKind: typeof __pendingKind
  pendingKinds: typeof __pendingKinds
  needsYouCount: typeof __needsYouCount
  watchHome: typeof __watchHome
  watchSession: typeof __watchSession
  syncCursor: typeof __syncCursor
  listSessions: typeof __listSessions
  settingOn: typeof __settingOn
  limitResumeDueAt: typeof __limitResumeDueAt
  scheduleLimitResume: typeof __scheduleLimitResume
  armLimitResume: typeof __armLimitResume
  cancelLimitResume: typeof __cancelLimitResume
  canContinue: typeof __canContinue
  emitRecoveryCard: typeof __emitRecoveryCard
  fireLimitResume: typeof __fireLimitResume
  planRestartResumes: typeof __planRestartResumes
  createSession: typeof __createSession
  deleteSession: typeof __deleteSession
  deleteManySessions: typeof __deleteManySessions
  cleanupAttachmentJobs: typeof __cleanupAttachmentJobs
  clearSession: typeof __clearSession
  patchAutoResume: typeof __patchAutoResume
  rearmLimitResume: typeof __rearmLimitResume
  limitResetAfterLastPrompt: typeof __limitResetAfterLastPrompt
  reopenSession: typeof __reopenSession
  forkSession: typeof __forkSession
  switchAgent: typeof __switchAgent
  requireRecoveryTurn: typeof __requireRecoveryTurn
  rewindSession: typeof __rewindSession
  rewindNative: typeof __rewindNative
  restoreRemovedTurns: typeof __restoreRemovedTurns
  scheduleWarm: typeof __scheduleWarm
  warm: typeof __warm
  carryOver: typeof __carryOver
  forgetAgentSession: typeof __forgetAgentSession
  exportSession: typeof __exportSession
  snapshotRead: typeof __snapshotRead
  snapshotWindow: typeof __snapshotWindow
  recentFullMessages: typeof __recentFullMessages
  openSession: typeof __openSession
  queueList: typeof __queueList
  outlineWindow: typeof __outlineWindow
  tailFrame: typeof __tailFrame
  pushTail: typeof __pushTail
  messageChanges: typeof __messageChanges
  changesPage: typeof __changesPage
  historyPage: typeof __historyPage
  messageBodies: typeof __messageBodies
  fileRoot: typeof __fileRoot
  writableFolder: typeof __writableFolder
  writableNow: typeof __writableNow
  attachmentRoots: typeof __attachmentRoots
  savedAttachment: typeof __savedAttachment
  saveSessionAttachment: typeof __saveSessionAttachment
  uploadAttachment: typeof __uploadAttachment
  putAttachment: typeof __putAttachment
  getAttachment: typeof __getAttachment
  fileCall: typeof __fileCall
  fetchAttachment: typeof __fetchAttachment
  previewTurnSlice: typeof __previewTurnSlice
  searchSession: typeof __searchSession
  openLanFile: typeof __openLanFile
  readAttachment: typeof __readAttachment
  readTurnPreview: typeof __readTurnPreview
  startScheduler: typeof __startScheduler
  stopScheduler: typeof __stopScheduler
  armScheduler: typeof __armScheduler
  tickScheduled: typeof __tickScheduled
  fireDueScheduled: typeof __fireDueScheduled
  ensureSteerProbe: typeof __ensureSteerProbe
  requireSpeed: typeof __requireSpeed
  requireContextWindow: typeof __requireContextWindow
  sendRecordingWait: typeof __sendRecordingWait
  sendOnce: typeof __sendOnce
  identifySend: typeof __identifySend
  senderId: typeof __senderId
  sendResult: typeof __sendResult
  sendWithAttachments: typeof __sendWithAttachments
  requireSendGeneration: typeof __requireSendGeneration
  loadSendAttachments: typeof __loadSendAttachments
  sendMessage: typeof __sendMessage
  restoreAcceptedDelivery: typeof __restoreAcceptedDelivery
  startAcceptedTurn: typeof __startAcceptedTurn
  requireMutationFree: typeof __requireMutationFree
  withSessionMutation: typeof __withSessionMutation
  requireUnarchived: typeof __requireUnarchived
  releaseUnarchived: typeof __releaseUnarchived
  requireIdle: typeof __requireIdle
  enqueueSend: typeof __enqueueSend
  removeQueued: typeof __removeQueued
  sendQueued: typeof __sendQueued
  editQueued: typeof __editQueued
  steerQueued: typeof __steerQueued
  resumeQueue: typeof __resumeQueue
  flushOutbound: typeof __flushOutbound
  continueFromAgent: typeof __continueFromAgent
  staleOffer: typeof __staleOffer
  startContinuation: typeof __startContinuation
  dropContinuation: typeof __dropContinuation
  queueFrame: typeof __queueFrame
  finishQueued: typeof __finishQueued
  cancelQueued: typeof __cancelQueued
  waitForLimitBackground: typeof __waitForLimitBackground
  noteBackground: typeof __noteBackground
  yieldHeldTurn: typeof __yieldHeldTurn
  dropPendingForks: typeof __dropPendingForks
  yieldToQueue: typeof __yieldToQueue
  closeBackground: typeof __closeBackground
  stopBackground: typeof __stopBackground
  checkStuck: typeof __checkStuck
  recordStop: typeof __recordStop
  stopTurn: typeof __stopTurn
  steerMessage: typeof __steerMessage
  configPermissionMode: typeof __configPermissionMode
  defaultPermissionMode: typeof __defaultPermissionMode
  setConfig: typeof __setConfig
  patchMachine: typeof __patchMachine
  cancelScheduled: typeof __cancelScheduled
  setDraft: typeof __setDraft
  getDraft: typeof __getDraft
  findRule: typeof __findRule
  revokeRule: typeof __revokeRule
  restoreRule: typeof __restoreRule
  removeRule: typeof __removeRule
  revokeFileTransfers: typeof __revokeFileTransfers
  requirePairedCaller: typeof __requirePairedCaller
  revokeDevice: typeof __revokeDevice
  registerPush: typeof __registerPush
  actorOf: typeof __actorOf
  awaitsAnswer: typeof __awaitsAnswer
  respondPermission: typeof __respondPermission
  deliverReview: typeof __deliverReview
  respondQuestion: typeof __respondQuestion
  respondFormQuestion: typeof __respondFormQuestion
  replyQuestionFor: typeof __replyQuestionFor
  replyCardFor: typeof __replyCardFor
  updateReplyState: typeof __updateReplyState
  respondReplyCardQuestion: typeof __respondReplyCardQuestion
  askPermission: typeof __askPermission
  modeAllows: typeof __modeAllows
  ruleAllows: typeof __ruleAllows
  sessionCwd: typeof __sessionCwd
  releaseForMode: typeof __releaseForMode
  askQuestion: typeof __askQuestion
  settlePermission: typeof __settlePermission
  settleQuestion: typeof __settleQuestion
  cancelPermission: typeof __cancelPermission
  asksBlocking: typeof __asksBlocking
  supersedeQuestions: typeof __supersedeQuestions
  cancelQuestion: typeof __cancelQuestion
  resumeStatus: typeof __resumeStatus
  rejectPendingFor: typeof __rejectPendingFor
  generate: typeof __generate
  trackTool: typeof __trackTool
  claimsOf: typeof __claimsOf
  toolOwnership: typeof __toolOwnership
  keepToolClaims: typeof __keepToolClaims
  replyImages: typeof __replyImages
  attachTurnImages: typeof __attachTurnImages
  recordTurnOutcome: typeof __recordTurnOutcome
  setTurnOutcome: typeof __setTurnOutcome
  finishTurnChanges: typeof __finishTurnChanges
  countTurnChanges: typeof __countTurnChanges
  provisionalChanges: typeof __provisionalChanges
  warmProvisionalForOpen: typeof __warmProvisionalForOpen
  clearRunningTurn: typeof __clearRunningTurn
  turnSettled: typeof __turnSettled
  queueSnapshot: typeof __queueSnapshot
  turnChanges: typeof __turnChanges
  turnDiff: typeof __turnDiff
  buildTurnEndPushData: typeof __buildTurnEndPushData
  agentLabel: typeof __agentLabel
  handleEvent: typeof __handleEvent
  agentFlags: typeof __agentFlags
  ownsLimitExecution: typeof __ownsLimitExecution
  executionIsCurrent: typeof __executionIsCurrent
  storeImage: typeof __storeImage
  writeAgentImage: typeof __writeAgentImage
  recoverAgentImage: typeof __recoverAgentImage
  pruneAgentImages: typeof __pruneAgentImages
  scheduleImagePrune: typeof __scheduleImagePrune
  stream: typeof __stream
  requireStreamBudget: typeof __requireStreamBudget
  streamText: typeof __streamText
  streamReasoning: typeof __streamReasoning
  scheduleFlush: typeof __scheduleFlush
  persistStreams: typeof __persistStreams
  persistStream: typeof __persistStream
  flushStream: typeof __flushStream
  broadcastBlock: typeof __broadcastBlock
  timedStreamFlush: typeof __timedStreamFlush
  retryStream: typeof __retryStream
  armStreamRetry: typeof __armStreamRetry
  dropStream: typeof __dropStream
  publishDomainEvent: typeof __publishDomainEvent
  discardStream: typeof __discardStream
  appendMessage: typeof __appendMessage
  markSteerRead: typeof __markSteerRead
  observeTurnLimit: typeof __observeTurnLimit
  publishTurnLimit: typeof __publishTurnLimit
  appendError: typeof __appendError
  agentErrorInfo: typeof __agentErrorInfo
  nameFromMessage: typeof __nameFromMessage
  nameFromSteer: typeof __nameFromSteer
  nameFromReply: typeof __nameFromReply
  retitleFromAgent: typeof __retitleFromAgent
  toolStep: typeof __toolStep
  setStep: typeof __setStep
  endStep: typeof __endStep
  emitStatus: typeof __emitStatus
  liveStatus: typeof __liveStatus
  emitTurn: typeof __emitTurn
  requireLive: typeof __requireLive
  assistantSentence: typeof __assistantSentence
  noteVolatile: typeof __noteVolatile
  notifySession: typeof __notifySession
}

/** `delta`, when given, is what sockets that negotiated the delta feature get instead of `frame`. */
export type Broadcaster = (frame: Frame, delta?: Frame) => void

export type ServiceHooks = {
  /** Join requests for a computer in a Rudder account (account/introductions.ts). Absent outside an account. */
  introductions?: { pending: () => Array<{ id: string; name: string; fingerprint: string; computerFingerprint: string }>; answer: (id: string, approve: boolean) => Promise<void> }
  /** How long one agent's quota read may take before the answer goes out with its last numbers. Tests shorten it. */
  quotaTimeoutMs?: number
  /** How long cold-start `usage.limits` waits for fast providers before returning partial results + `refreshing: true`. */
  quotaColdWaitMs?: number
  /** Staleness window for cached quota snapshots before triggering a background refresh. */
  quotaStaleMs?: number
  /** Hard per-provider timeout backstop so wedged adapters cannot hold `quotaReads` indefinitely. */
  quotaHardTimeoutMs?: number
  // A revoked device's session key; the transport closes every socket opened with it.
  deviceRevoked?: (sessionKey: string) => void
  /** Id of the last broadcast event; session.get reports it so a client can skip events its snapshot holds. */
  eventCursor?: () => number
  /** Set when a push gateway is configured: hands a lock-screen notification to the selected registered phones. */
  push?: (payload: PushPayload, options?: PushDispatch) => void
  /** v67 A4's done window; tests shorten it or fix its clock. */
  notifyPolicy?: NotifyPolicy
  /** Optional external domain bus; when omitted, SessionService creates and owns its own instance. */
  domainBus?: DomainBus
  /** Attach default LiveCard and Notify projections onto the bus (defaults to true when owning domainBus). */
  attachDefaultProjections?: boolean
  /** Dynamic Island for the turn started from the phone. Absent in tests that do not exercise it. */
  live?: LiveActivityNotifier
  /** one card per phone for this computer (`liveActivity.register {scope: "computer"}`). */
  card?: LiveCardNotifier
  /** Root a session folder must stay inside when a turn starts (default WORKSPACE_ROOT; tests use their temp dir). */
  workspaceRoot?: string
  /** Model and OS version once the perf sampler has read them; `machine()` carries them when known. */
  machineIdentity?: () => MachineIdentity | undefined
  /** `process.platform` unless a test pretends to be another one. */
  platform?: string
  /** Session handoff with terminal Claude (handoff/index.ts). Absent: no `handoff.*` methods and no holder. */
  handoff?: HandoffOptions
  /** Turn guard timings (ms); tests shrink them. Defaults are TURN_GUARD below. */
  turnGuard?: Partial<TurnGuardTimings>
  /** r73 A/B timings (ms); tests shrink them. Defaults are AUTO_RESUME below. */
  autoResume?: Partial<AutoResumeTimings>
  /** r75 `file.*` and `attachment.fetch`; tests pass one with a temp cache, a fake fetch or fake tools. */
  files?: FileService
  /** Agent image budget, age limit and timings (agent-image-retention.ts); tests shrink them. */
  imageRetention?: Partial<AgentImageRetention>
  /** The working-tree snapshot a turn's changes are diffed between (turn-changes.ts); tests slow it down. */
  snapshotTree?: typeof snapshotTree
  /** How long an opened chat stays open before its agent is warmed (WARM_DELAY_MS); tests shorten it. */
  warmDelayMs?: number
  /** Optional test overrides for voice dictation BYOK polish storage and HTTP transport. */
  dictationPolishDir?: string | null
  dictationPolishFetch?: FetchLike
  /** Daemon ports excluded from local preview forwarding to prevent self-connect loops (v262). */
  previewSelfPorts?: ReadonlySet<number>
  /** Optional `gh` CLI runner override for unit tests exercising `git.pr.*` offline (v263). */
  gitPrRunner?: GitPrRunner
  /** Called when a phone registers or updates its push ticket so `push_endpoint` dedup resolves asynchronously. */
  onPushRegistered?: (device: DeviceRow) => void
  /** Optional predicate so running turns only build throttled compact tails when a socket is watching. */
  isWatched?: (sessionId: string) => boolean
  /**
   * A session's newest rows changed in a way a watching phone should see before it opens the chat: a turn ended, an
   * approval or question is waiting, or the transcript was cleared / rewound. The transport reads `tailFrame` and
   * sends it to the sockets watching that session.
   */
  tail?: (sessionId: string, options?: { compact?: boolean }) => void
  /** In-memory redacted diagnostic log and server telemetry hooks for `diagnostics.snapshot`. */
  diagnostics?: {
    log?: DaemonDiagnosticLog
    connectedClients?: () => number
    startedAt?: number
    probeTimeoutMs?: number
  }
}

/**
 * r73 A: an automatic-only reservation continues `jitterMs` after the limit resets, if that is at most `maxArmMs`
 * away. r73 B: a turn a restart cut short is continued `restartDelayMs` after startup (time for phones to reconnect)
 * when it was cut at most `restartWindowMs` ago.
 */
export type AutoResumeTimings = { jitterMs: number; maxArmMs: number; restartWindowMs: number; restartDelayMs: number }
export const AUTO_RESUME: AutoResumeTimings = { jitterMs: 60_000, maxArmMs: 24 * 60 * 60_000, restartWindowMs: 30 * 60_000, restartDelayMs: 5_000 }
/** What the agent is told when rudderd continues a cut-short turn on its own (r73 A, B, G). */
export { RESUME_PROMPT }

/**
 * r66 step 1: a turn must end. A live turn is checked every `checkMs`; it is stuck when nothing is waiting on the
 * phone, no tool or background task is open. Silence requests inspection; only an explicit engine terminal
 * or a closed transport settles a turn. Usage is not terminal evidence.
 */
export type TurnGuardTimings = { checkMs: number } & ActivityLimits
export const FAILED_TERMINAL_GRACE_MS = 1_000
export const TURN_GUARD: TurnGuardTimings = { checkMs: 30_000, ...ACTIVITY_LIMITS }

// Placeholders an app older than `autoTitle` sends; a newer one says so with the flag, in whatever language it shows.
export const DEFAULT_TITLES = new Set(["新会话", "New session"])
// Legacy ask/allow/deny plus the per-session names; the value is the default for new sessions.
export const CONFIG_PERMISSION_MODES = new Set(["ask", "allow", "deny", "acceptEdits", "plan"])
export const HISTORY_PAGE = 80
// r64 `message.changes` default and cap.
export const CHANGES_PAGE = 200
export const CHANGES_MAX = 500
// `session.open` catch-up page (`changesLimit`) default; clamped to [1, CHANGES_MAX] like `message.changes`.
export const OPEN_CHANGES_DEFAULT = 200
/** `session.tail`: at most this many outline rows, newest last, and at most this many JSON bytes (oldest dropped first). */
export const TAIL_ROWS = 40
export const TAIL_BYTES = 48 * 1024
/** Viewport-first `session.open { mode: "viewport" }` Stage 1 bounds (`viewportOpen`). */
export const VIEWPORT_OPEN_MAX_ROWS = 24
/** Backward scan cap in `viewport` mode so collapsed process runs still satisfy `minCards` within `VIEWPORT_OPEN_MAX_BYTES`. */
export const VIEWPORT_OPEN_SCAN_MAX_ROWS = 600
export const VIEWPORT_OPEN_MIN_CARDS = 6
export const VIEWPORT_OPEN_MAX_BYTES = 64 * 1024
export const VIEWPORT_INLINE_CHANGES_MAX_BYTES = 4 * 1024
/** Throttled compact tail pushes for watched running turns. */
export const LIVE_TAIL_THROTTLE_MS = 2_500
export const LIVE_TAIL_ROWS = 12
export const LIVE_TAIL_BYTES = 16 * 1024

export type OpenParams = {
  id: string
  outline: boolean
  limit: unknown
  minCards?: number
  mode?: "viewport"
  peek: boolean
  markRead: boolean
  generation?: number
  sinceRev?: number
  changesLimit: number
  draft: boolean
  queue: boolean
  liveOutline: boolean
  omitWindowWhenDeltaFits: boolean
}

export type SessionOpenResult = {
  session: ReturnType<typeof sessionPublic>
  messages: Array<OutlineMessage | PublicMessage>
  hasMore: boolean
  windowOmitted?: boolean
  cardPage?: CardPageSummary
  eventId?: number
  steerControl: SteerControl
  generation: number
  lastRev: number
  changes?: { rows: Array<OutlineMessage | PublicMessage>; lastRev: number; hasMore: boolean }
  reset?: true
  draft?: { draft: { sessionId: string; text: string; updatedAt: number | null } | null }
  queue?: { items: DaemonQueueItem[]; paused?: QueuePause }
}

export function cursorParam(params: Record<string, unknown>, name: "generation" | "sinceRev"): number | undefined {
  const value = params[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new Error(`${name} must be a nonnegative integer`), { code: "invalid" })
  }
  return value
}

/** `liveOutline: true` asks for finished live-turn tool output to be outlined; old phones never send it. */
export function liveOutlineParam(params: Record<string, unknown>): boolean {
  return params.liveOutline === true
}

/** `minCards` requests backward card-aware paging (`v229`), bounded cleanly to [1, 64]. */
export function minCardsParam(params: Record<string, unknown>): number | undefined {
  const value = params.minCards
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return undefined
  return Math.min(64, Math.floor(value))
}

/** Every `session.open` param, read and checked in one place (later reads, e.g. `liveOutline`, join here). */
export function readOpenParams(params: Record<string, unknown>): OpenParams {
  const peek = params.peek === true
  const requested = typeof params.changesLimit === "number" && Number.isFinite(params.changesLimit) ? Math.floor(params.changesLimit) : OPEN_CHANGES_DEFAULT
  return {
    id: String(params.id ?? ""),
    outline: params.outline === true,
    limit: params.limit,
    minCards: minCardsParam(params),
    mode: params.mode === "viewport" ? "viewport" : undefined,
    peek,
    // A peek implies no read mark (spec D8): it is a prefetch, not an open.
    markRead: !peek && params.markRead !== false,
    generation: cursorParam(params, "generation"),
    sinceRev: cursorParam(params, "sinceRev"),
    changesLimit: Math.min(Math.max(1, requested), CHANGES_MAX),
    draft: params.draft === true,
    queue: params.queue === true,
    liveOutline: liveOutlineParam(params),
    omitWindowWhenDeltaFits: params.omitWindowWhenDeltaFits === true,
  }
}

/** A session rule as the phone sees it: `match` and `scope` are the daemon's own (the command already reads `npm test *`). */
export function rulePublic({ match: _, scope: __, ...rule }: SessionRule): Omit<SessionRule, "match" | "scope"> {
  return rule
}

/**
 * `limit` on an outline `session.get` / `session.rewind`: the newest page only, older pages through `history.page`.
 * Without it (an older phone) the window stays the whole light history (`OUTLINE_MAX_MESSAGES`). A whole long session
 * over the relay took seconds to land on each reconnect (2026-11-02, 496 rows).
 */
export function outlineLimit(limit: unknown): number | undefined {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return undefined
  return Math.min(OUTLINE_MAX_MESSAGES, Math.max(1, Math.floor(limit)))
}

// perf-1112 round two (R4): the methods that read a session's message rows, and the param naming that session. Only
// these write the session's streamed blocks back before they run; everything else leaves the throttle alone.
export const TRANSCRIPT_READERS: Record<string, "id" | "sessionId"> = {
  "session.get": "id",
  "session.open": "id",
  "session.export": "id",
  "session.fork": "id",
  "session.rewind": "id",
  "history.page": "sessionId",
  "message.changes": "sessionId",
  "message.bodies": "sessionId",
  "message.search": "sessionId",
  "watch.session": "sessionId",
}

export function parseImageRef(raw: string): { id?: unknown; width?: unknown; height?: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    return isObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function transcriptReader(method: string, params: Record<string, unknown> | undefined): string | undefined {
  // A touch-down peek is a prefetch: it takes the rows as stored and leaves the stream alone.
  if (method === "session.open" && params?.peek === true) return undefined
  const key = Object.hasOwn(TRANSCRIPT_READERS, method) ? TRANSCRIPT_READERS[method] : undefined
  const id = key ? params?.[key] : undefined
  return typeof id === "string" && id ? id : undefined
}
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
// One slow agent (a cold `codex app-server`) must not hold usage.summary past the phone's 10 s budget.
export const QUOTA_TIMEOUT_MS = 6_000
export const QUOTA_COLD_WAIT_MS = 1_500
export const QUOTA_STALE_MS = 60_000
export const QUOTA_HARD_TIMEOUT_MS = 30_000
export const QUOTA_LATE: unique symbol = Symbol("quota read past its limit")
/** `meta` key: each agent's last quota, so a restart still has numbers while a slow agent is read again. */
export const LAST_QUOTA_KEY = "quota.last"
export type AgentQuotaEntry = AgentQuota & { agent: string; label: string }
export type QuotaLimitsResponse = { generatedAt: number; limits: AgentQuotaEntry[]; refreshing: boolean }
// Claude list; used when an agent cannot list its own models.
export const STATIC_MODELS: AgentModel[] = MODELS.map((model) => ({ ...model, efforts: [] }))
// The new-session sheet reads models.list, then session.create checks the window against the same list.
// A second listing (Codex model/list, a cold app-server) is what makes the first create wait.
export const MODEL_LIST_TTL_MS = 60_000
export const PLAN_MARKS = { pending: "[ ]", in_progress: "[~]", completed: "[x]" } as const
// Streamed text/reasoning is broadcast at most this often per session.
export const STREAM_FLUSH_MS = 100
// ...and written back to SQLite at most this often: each write is the whole block, so a long reply at the broadcast
// rate rewrites megabytes. A block's first write, a preview change, its end, the turn's end, any request and shutdown
// write at once, so nothing reads a row that is behind what was sent.
export const STREAM_PERSIST_MS = 2000
// Past this many UTF-16 units the interval grows with the block, so the bytes written per second stay level, up to
// STREAM_PERSIST_MAX_MS: the most text a crash can lose. These in-flight writes take no rev (see flushStream).
// 2026-11-12 (perf-1112 R4): 1 s / 64 K / 10 s rewrote a 1 MB reply 129 times, 37.8 MB; 2 s / 16 K / 30 s, 31 times
// and 11 MB (rudderd/src/stream-budget.test.ts).
export const STREAM_PERSIST_SCALE = 16 * 1024
export const STREAM_PERSIST_MAX_MS = 30_000
export const STREAM_RETRY_BUDGET_BYTES = 64 * 1024 * 1024
// 2026-11-12 (perf-1112 R6): scheduled sends wake the daemon when the next one is due, not every second. The wait is
// capped so a Mac that slept past fire_at (timers do not count sleep) still sends within a minute of waking; a job
// already due but held back (its session busy, a terminal holding it) is looked at again every second.
export const SCHEDULE_MAX_WAIT_MS = 60_000
export const SCHEDULE_RETRY_MS = 1000
export const LIMIT_RESUME_RETRIES = 6
// 2026-11-12 (perf-1112 R6): a chat opened and left again within this long (browsing the list) starts no agent.
export const WARM_DELAY_MS = 1500
// Long enough for an adapter to interrupt and, failing that, escalate to SIGKILL.
export const STOP_GRACE_MS = 8000
// Real UTC offsets run from -12:00 to +14:00.
export const MAX_TZ_MINUTES = 14 * 60

// Latest accumulated text of a streaming block, held in memory between flushes.
export type StreamBlock = {
  id: string
  kind: "text" | "reasoning"
  text: string
  replyChoices?: string[]
  replyQuestion?: QuestionPayload
  replyCard?: ReplyCard
  replyCardAnnounced?: boolean
  replyGroupId?: string
  phase?: "commentary" | "final"
  // A text block Rudder wrote itself (Cancelled.); stored with NOTICE_PAYLOAD, or beside its copy when it has one.
  notice?: boolean
  copy?: PhoneCopy
  createdAt: number
  startedAt?: number
  endedAt?: number
  // Changed since the last broadcast.
  dirty: boolean
  // Broadcast but not yet written back.
  unsaved?: boolean
  // Written back quietly (Store.insertMessage quiet): the stored text has not taken its rev yet.
  quiet?: boolean
  // The row as last broadcast; its seq and created_at come from the first write.
  row?: MessageRow
  // Set when the id belongs to another session; later deltas for it are ignored.
  dropped?: boolean
  // Text and metadata as last broadcast.
  sentText?: string
  sentPayload?: string | null
  // A text block's list preview as last announced; it stops changing once the block outgrows PREVIEW_CHARS.
  preview?: string
  // True once block.text reached PREVIEW_SOURCE_CHARS so subsequent append ticks skip previewText.
  previewSettled?: boolean
  // The list has been told this block exists, so later flushes do not bump unread again.
  counted?: boolean
  // Its first write has already marked the pending steer read; later flushes of the same block do not.
  steerChecked?: boolean
}

export function streamPayload(block: StreamBlock): string | null {
  if (block.kind !== "reasoning") {
    if (block.replyCard || block.replyQuestion || block.replyChoices || block.phase || block.replyGroupId) {
      return JSON.stringify({
        replyGroupId: block.replyGroupId,
        ...(block.replyCard ? { replyCard: block.replyCard } : {}),
        replyQuestion: block.replyQuestion,
        ...(block.replyChoices ? { replyChoices: block.replyChoices } : {}),
        ...(block.phase ? { phase: block.phase } : {}),
      })
    }
    if (!block.notice) return null
    return block.copy ? JSON.stringify({ notice: true, copy: block.copy }) : NOTICE_PAYLOAD
  }
  const reasoning: ReasoningPayload = { startedAt: block.startedAt ?? block.createdAt }
  if (block.endedAt !== undefined) reasoning.endedAt = block.endedAt
  return JSON.stringify(reasoning)
}

/** How long a stream waits between write-backs: a second, longer once its biggest unsaved block outgrows the scale. */
export function persistInterval(blocks: Iterable<Pick<StreamBlock, "text" | "dirty" | "unsaved" | "dropped">>): number {
  let size = 0
  for (const block of blocks) {
    if ((block.dirty || block.unsaved) && !block.dropped) size = Math.max(size, block.text.length)
  }
  return Math.min(STREAM_PERSIST_MAX_MS, Math.max(STREAM_PERSIST_MS, Math.round((STREAM_PERSIST_MS * size) / STREAM_PERSIST_SCALE)))
}

export type SessionStream = {
  generation: number
  closing?: boolean
  retryAt?: number
  retryCount?: number
  blocks: Map<string, StreamBlock>
  lastFlush: number
  lastPersist: number
  lastPreviewPersist?: number
  timer: ReturnType<typeof setTimeout> | null
  persistTimer: ReturnType<typeof setTimeout> | null
}

export class PendingRequests<T extends { sessionId: string }> {
  private readonly byId = new Map<string, T>()
  private readonly bySession = new Map<string, Set<string>>()

  get size() { return this.byId.size }
  has(id: string) { return this.byId.has(id) }
  get(id: string) { return this.byId.get(id) }
  hasSession(sessionId: string) { return this.bySession.has(sessionId) }
  sessions() { return this.bySession.keys() }
  idsForSession(sessionId: string): Iterable<string> { return this.bySession.get(sessionId) ?? [] }

  set(id: string, request: T) {
    this.take(id)
    this.byId.set(id, request)
    let ids = this.bySession.get(request.sessionId)
    if (!ids) {
      ids = new Set()
      this.bySession.set(request.sessionId, ids)
    }
    ids.add(id)
  }

  take(id: string): T | undefined {
    const entry = this.byId.get(id)
    if (!entry) return undefined
    this.byId.delete(id)
    const ids = this.bySession.get(entry.sessionId)
    ids?.delete(id)
    if (ids?.size === 0) this.bySession.delete(entry.sessionId)
    return entry
  }
}

export type PendingPermission = {
  sessionId: string
  tool: string
  detail: string
  match?: string
  kind?: string
  command?: string
  paths?: string[]
  options: PermissionOption[]
  toolId?: string
  /** `classifyRisk` at ask time; anything but normal / modifies is answered to allow only in the app (v182 2304). */
  risk: string
  resolve: (optionId: string | null) => void
}

export type PendingQuestion = {
  sessionId: string
  firstKey: string
  interaction: QuestionInteraction
  questions: QuestionItem[]
  form?: QuestionRequest["form"]
  resolve: (answers: QuestionAnswers | null) => void
}

/** Image attachments the adapter can show. Other files stay a path inside the text. */
// The device a continuation's send identity names: the daemon, on the agent's behalf.
export const CONTINUE_DEVICE = "daemon:agent"

export function promptOrigin(row: { payload: string | null } | null): string | undefined {
  if (!row?.payload) return undefined
  return (JSON.parse(row.payload) as { origin?: string }).origin
}

export function agentImages(attachments: Attachment[]): AdapterImage[] {
  const images: AdapterImage[] = []
  for (const attachment of attachments) {
    const mediaType = imageMediaType(attachment.name)
    if (mediaType) images.push({ path: attachment.path, mediaType, bytes: attachment.bytes })
  }
  return images
}

/**
 * `session.export` answers in one frame and the app's WebSocket buffer is 8 MiB (implementation.md, outline), so the
 * markdown stops before 4 MiB, leaving room for JSON escaping.
 */
export const EXPORT_LIMIT_BYTES = 4 * 1024 * 1024
export const EXPORT_TRUNCATED_NOTE = "_Export stopped here: the rest of this session is over the 4 MB export limit._\n"

// "fallback_resume" (r73 G): the phone switched agents from a usage-limit card and asked the new one to carry on.
export type RecoveryTransfer = {
  agent: string
  model: string
  apply: () => { session: SessionRow; notice: MessageRow }
  afterCommit: () => void
}

export function recoveryIdentity(sessionId: string, turnId: string): SendIdentity {
  const clientMessageId = `limit-recovery/${turnId}`
  return { sessionId, deviceId: "daemon:limit", clientMessageId, requestHash: clientMessageId }
}

export type MessageOrigin = "review" | "relay" | "auto_resume" | "restart_resume" | "fallback_resume" | "agent_continue" | "stall_resume"
/** Why a queue waits after its turn ended instead of starting the next turn (r64 W1). Cleared when a turn starts. */
export type QueuePause = "usage_limit" | "auth_required" | "restart"
export const PAUSING_ERRORS = new Set<string>(["usage_limit", "auth_required"])

export function errorCode(payload: string | null | undefined): string | undefined {
  try {
    const code = (JSON.parse(payload ?? "null") as { error?: { code?: unknown } } | null)?.error?.code
    return typeof code === "string" ? code : undefined
  } catch {
    return undefined
  }
}

/** A historical card remains readable after its turn stops accepting recovery actions. */
export function actionableLimit(turn: TurnRow | undefined, payload: string | null | undefined, archived: number) {
  if (!turn || turn.limit_superseded || archived || !payload || turn.phase === "done" || turn.phase === "interrupted") return undefined
  if (turn.phase === "failed" && errorCode(payload) !== "usage_limit") return undefined
  const cause = turn.termination ? (JSON.parse(turn.termination) as TurnTermination).cause : undefined
  if (cause && cause !== "usage_limit") return undefined
  const limit = recoveryFromPayload(payload)
  return limit?.turnId === turn.id ? limit : undefined
}

/** `permission.respond` comments or standalone decline note: `note` is the text in the app's language. */
export function readReview(params: Record<string, unknown>): { note: string; count: number } | undefined {
  if (params.comments === undefined && params.note === undefined) return undefined
  if (params.comments === undefined) {
    if (typeof params.note !== "string" || !params.note.trim() || Buffer.byteLength(params.note) > 64 * 1024) {
      throw Object.assign(new Error("note must be non-empty text, at most 64 KB"), { code: "invalid" })
    }
    return { note: params.note.trim(), count: 0 }
  }
  const comments = params.comments
  if (!Array.isArray(comments) || comments.length === 0 || comments.length > 100) {
    throw Object.assign(new Error("comments must be 1 to 100 entries"), { code: "invalid" })
  }
  for (const entry of comments) {
    const comment = entry as Record<string, unknown> | null
    if (typeof comment?.path !== "string" || typeof comment.text !== "string" || !comment.text.trim()) {
      throw Object.assign(new Error("each comment needs path and text"), { code: "invalid" })
    }
    if (comment.line !== undefined && (typeof comment.line !== "number" || !Number.isSafeInteger(comment.line) || comment.line < 1)) {
      throw Object.assign(new Error("comment line must be a positive integer"), { code: "invalid" })
    }
  }
  if (typeof params.note !== "string" || !params.note.trim() || Buffer.byteLength(params.note) > 64 * 1024) {
    throw Object.assign(new Error("note must be the comments' text, at most 64 KB"), { code: "invalid" })
  }
  return { note: params.note, count: comments.length }
}

export type WriteWindowClaim = { sessionId: string; cwd: string; start: number; end: number }
export const MAX_WRITE_CLAIMS = 512

export type TurnToolTrack = {

  tools: Map<string, { title: string; status: string; kind?: ToolKind; detail?: string; exitCode?: number }>
  diffs: Map<string, ToolDiff[]>
  // picture files the turn wrote or named.
  images: TurnImageScan
  // Which tree changes are this turn's (`ownFiles`): when each tool ran (from its first non-pending event to its
  // close), the file paths each tool named, whether a shell command ran, and the folder relative paths resolve in.
  startedAt: number
  cwd?: string
  repoTop?: string
  windows: Map<string, ToolWindow>
  named: Map<string, string[]>
  shell: boolean
}

export type RunningTurnChangesSummary = {
  turnId: string
  files: number
  added: number
  removed: number
  names?: string[]
  source?: "git" | "tools"
}

/**
 * A running turn, for `turn.changes {provisional: true}` (v165 2111: the Mac's card while the turn runs). `snapshot` is
 * the start snapshot (absent outside git), `late` says a tool event beat it (the turn then counts tool diffs, as its
 * end does). `epoch` moves with every tool event; `read` is the last provisional answer and the epoch it was taken at.
 */
export type RunningTurn = {
  turnId: string
  startedAt: number
  cwd: string | undefined
  snapshot: Promise<TurnSnapshot | null> | undefined
  late: () => boolean
  track: TurnToolTrack
  epoch: number
  read?: { epoch: number; at: number; pending: boolean; broadcast: boolean; value: Promise<TurnChanges | undefined> }
  summary?: RunningTurnChangesSummary
  summaryEpoch?: number
  summaryTimer?: ReturnType<typeof setTimeout>
}
/** Provisional reads are reused while no tool event came, up to this age (a shell's background job writes unseen). */
export const PROVISIONAL_REUSE_MS = 10_000
/** Two provisional snapshots of one turn are at least this far apart, however many tool events come. */
export const PROVISIONAL_MIN_INTERVAL_MS = 1000
/** Background debounce after a file-mutating tool completes before refreshing `runningChanges`. */
export const PROVISIONAL_BACKGROUND_DEBOUNCE_MS = 1200
/** Maximum time `session.open` waits for a cold provisional summary before returning immediately. */
export const OPEN_PROVISIONAL_BUDGET_MS = 250
/** First changed file base names embedded in `session.runningChanges` (matches client card display cap). */
export const RUNNING_SUMMARY_NAMES_LIMIT = 6

/** `ownFiles`'s view of a turn's tools, less the end time. */
export type ToolOwnership = {
  windows: ToolWindow[]
  otherWindows?: ToolWindow[]
  named: Set<string>
  others: Set<string>
  shell: boolean
  ranGitCommit?: boolean
  ranGitMerge?: boolean
}

export const CLOSED_TOOL = new Set(["completed", "failed", "declined", "cancelled"])

/** Subagents that outlived their turn, unless the session has since moved to another agent session. */
export function leftRunningExtras(row: SessionRow, report: LeftRunningReport | undefined) {
  if (!report || row.agent !== report.identity.agentId || row.native_id !== report.identity.nativeSessionId || (row.generation ?? 0) !== report.identity.generation) return undefined
  return { backgroundOpen: report.tasks.filter((task) => task.status === "running").length, backgroundTasks: report.tasks }
}

export function firstLine(text: string): string {
  const line = text.split("\n").find((entry) => entry.trim())?.trim() ?? ""
  return line.length > 200 ? `${line.slice(0, 200)}…` : line
}

export type BodyPage = { messages: ReturnType<typeof messagePublic>[]; nextOffset?: number }
export const BODY_PAGE_BYTES = 4_194_304

export type FileAccess = { signal: AbortSignal; check: () => void }

export const STEP_CHARS = 80

/** edit: the file's name; execute: the command's first line; any other kind has no step word. */
export function stepFor(event: { kind: ToolKind; detail: string; diffs?: ToolDiff[] }): SessionStep | null {
  const clip = (text: string) => {
    const chars = Array.from(text.trim())
    return chars.length <= STEP_CHARS ? chars.join("") : `${chars.slice(0, STEP_CHARS - 1).join("")}…`
  }
  if (event.kind === "edit") {
    const path = event.diffs?.[0]?.path || event.detail.split("\n")[0] || ""
    const name = path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? ""
    return name ? { kind: "edit", text: clip(name) } : { kind: "edit" }
  }
  if (event.kind === "execute") {
    const command = firstCommandLine(event.detail)
    return command ? { kind: "execute", text: clip(command) } : { kind: "execute" }
  }
  return null
}

export function endsInHighSurrogate(text: string): boolean {
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff
}

export function isAdapter(value: AdapterRegistry | AgentAdapter): value is AgentAdapter {
  return typeof (value as AgentAdapter).reply === "function"
}

/** Tiers a card, the island or a notification may approve in one tap; anything else (irreversible, unknown) may not. */
export function oneTapRisk(risk: string): boolean {
  return risk === "normal" || risk === "modifies"
}

export function pickPermissionOption(options: PermissionOption[], params: Record<string, unknown>): PermissionOption | undefined {
  if (typeof params.optionId === "string") return options.find((option) => option.id === params.optionId)
  // A bare allow / reject (lock screen, Live Activity, notification actions) means this time only. Grok lists
  // allow_always first, so a prefix match turned 「允许」 into a standing rule. No once option: no answer.
  if (typeof params.allow === "boolean") {
    const kind = params.allow ? "allow_once" : "reject_once"
    return options.find((option) => option.kind === kind)
  }
  return undefined
}

export function readSelections(raw: unknown, interaction: QuestionInteraction): { answers: QuestionAnswers; selectedOptionIds: Record<string, string[]> } | undefined {
  if (!isObject(raw)) return undefined
  const entries: Array<[string, string | string[]]> = []
  const picked: Array<[string, string[]]> = []
  for (const [id, selection] of Object.entries(raw)) {
    const item = interaction.items.find((candidate) => candidate.id === id)
    if (!item || !isObject(selection)) return undefined
    const text = selection.text
    if (text !== undefined && (!item.allowsOther || typeof text !== "string" || !text.trim())) return undefined
    const ids = selection.optionIds ?? []
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) return undefined
    const labels: string[] = []
    const optionIds: string[] = []
    for (const optionId of ids) {
      const option = item.options.find((candidate) => candidate.id === optionId)
      if (!option) return undefined
      labels.push(option.label)
      optionIds.push(option.id)
    }
    if (typeof text === "string") labels.push(text)
    if (!labels.length || (!item.multiSelect && labels.length !== 1)) return undefined
    entries.push([item.question, item.multiSelect ? labels : labels[0]!])
    picked.push([id, optionIds])
  }
  return entries.length === interaction.items.length ? { answers: Object.fromEntries(entries), selectedOptionIds: Object.fromEntries(picked) } : undefined
}

/** Match the durable selection and watch identity across a change of transport. Labels alone can collide. */
export function sameWatchAnswer(actor: Actor, question: QuestionPayload, params: Record<string, unknown>): boolean {
  if (question.answeredBy?.kind !== "watch" || question.answeredBy.deviceId !== actor.deviceId) return false
  if ("answerSpecVersion" in params || "specSelections" in params) {
    const selection = readSpecSelections(params.specSelections)
    return !!selection && question.answerSpec?.version === params.answerSpecVersion &&
      isDeepStrictEqual(question.specSelections, selection)
  }
  const selection = question.interaction && readSelections(params.selections, question.interaction)
  return !!selection && isDeepStrictEqual(question.selectedOptionIds, selection.selectedOptionIds) &&
    isDeepStrictEqual(question.answers, selection.answers)
}

export function extractSelectionTexts(raw: unknown, interaction: QuestionInteraction): Record<string, string> {
  const texts: Record<string, string> = {}
  if (!isObject(raw)) return texts
  for (const item of interaction.items) {
    const sel = raw[item.id]
    if (isObject(sel) && typeof sel.text === "string" && sel.text.trim()) {
      texts[item.id] = sel.text
    }
  }
  return texts
}

export function formatReplyCardFirstAnswer(card: ReplyCard): string | undefined {
  const parts: string[] = []
  for (const item of card.items) {
    const pickedIds = card.selectedOptionIds?.[item.id] ?? []
    const labels = pickedIds
      .map((optionId) => item.options.find((option) => option.id === optionId)?.label)
      .filter((label): label is string => Boolean(label))
    const custom = card.answerTexts?.[item.id]
    if (custom) labels.push(custom)
    if (labels.length > 0) parts.push(labels.join(", "))
  }
  return parts.length > 0 ? parts.join(" · ") : undefined
}

export function sameWatchReplyCardAnswer(actor: Actor, card: ReplyCard, params: Record<string, unknown>): boolean {
  if (card.answeredBy?.kind !== "watch" || card.answeredBy.deviceId !== actor.deviceId) return false
  const interaction = replyCardInteraction(card)
  const selection = readSelections(params.selections, interaction)
  if (!selection) return false
  const texts = extractSelectionTexts(params.selections, interaction)
  return isDeepStrictEqual(card.selectedOptionIds ?? {}, selection.selectedOptionIds) &&
    isDeepStrictEqual(card.answerTexts ?? {}, texts)
}

export function readSpecSelections(raw: unknown): QuestionSpecSelections | undefined {
  if (!isObject(raw)) return undefined
  const entries: [string, QuestionSpecSelection][] = []
  for (const [id, selection] of Object.entries(raw)) {
    if (!isObject(selection) || Object.keys(selection).some((key) => key !== "optionIds" && key !== "text" && key !== "action")) return undefined
    const { optionIds, text, action } = selection
    if (optionIds !== undefined && (!Array.isArray(optionIds) || !optionIds.every((entry) => typeof entry === "string"))) return undefined
    if (text !== undefined && typeof text !== "string") return undefined
    if (action !== undefined && action !== "omit" && action !== "default") return undefined
    entries.push([id, {
      ...(optionIds !== undefined ? { optionIds } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(action !== undefined ? { action } : {}),
    }])
  }
  return Object.fromEntries(entries)
}

export function legacyFormSelections(pending: PendingQuestion, selection: NonNullable<ReturnType<typeof readSelections>>): QuestionSpecSelections {
  return Object.fromEntries(pending.form!.spec.items.map<[string, QuestionSpecSelection]>((item, index) => {
    const legacy = pending.interaction.items[index]!
    const ids = selection.selectedOptionIds[legacy.id] ?? []
    if (!ids.length) return [item.id, { text: formatAnswer(selection.answers[legacy.question]) }]
    const indexes = ids.map((optionId) => legacy.options.findIndex((option) => option.id === optionId))
    if (indexes.length === 1 && indexes[0] === item.options.length) {
      return [item.id, { action: item.hasDefault ? "default" : "omit" }]
    }
    return [item.id, { optionIds: indexes.map((i) => item.options[i]?.id ?? "") }]
  }))
}

export function projectFormAnswers(pending: PendingQuestion, selections: QuestionSpecSelections): {
  answers: QuestionAnswers
  optionIds: Record<string, string[]>
} {
  const entries: [string, string | string[]][] = []
  const optionIds: [string, string[]][] = []
  for (const [index, item] of pending.form!.spec.items.entries()) {
    const selection = selections[item.id]
    if (!selection) continue
    const legacy = pending.interaction.items[index]!
    if (selection.text !== undefined) entries.push([legacy.question, selection.text])
    else if (selection.optionIds !== undefined) {
      const indexes = selection.optionIds.map((id) => item.options.findIndex((option) => option.id === id))
      const labels = indexes.map((i) => item.options[i]!.label)
      entries.push([legacy.question, item.multiSelect ? labels : labels[0]!])
      optionIds.push([legacy.id, indexes.map((i) => legacy.options[i]!.id)])
    }
  }
  return { answers: Object.fromEntries(entries), optionIds: Object.fromEntries(optionIds) }
}

export function readAnswers(params: Record<string, unknown>, firstKey: string): QuestionAnswers | undefined {
  const raw = params.answers
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const answers: QuestionAnswers = {}
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string") answers[key] = value
      else if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) answers[key] = value
      else return undefined
    }
    return answers
  }
  if (typeof params.answer === "string") return { [firstKey]: params.answer }
  return undefined
}

/** A question with allowsOther false takes only its option labels. Rows from older payloads (no field) allow anything. */
export function answersFitOptions(questions: QuestionItem[], answers: QuestionAnswers): boolean {
  return questions.every((item) => {
    if (item.allowsOther !== false) return true
    const value = answers[item.question]
    if (value === undefined) return true
    const labels = new Set(item.options.map((option) => option.label))
    return (Array.isArray(value) ? value : [value]).every((entry) => labels.has(entry))
  })
}

export function formatAnswer(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(", ") : value ?? ""
}

export function readUsageQuery(params: Record<string, unknown>): UsageQuery {
  const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid" })
  const time = (key: "from" | "to") => {
    const value = params[key]
    if (value === undefined || value === null) return undefined
    if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${key} must be a time in ms`)
    return value
  }
  const from = time("from")
  const to = time("to")
  if (from !== undefined && to !== undefined && from > to) throw invalid("from must not be after to")
  const bucket = params.bucket ?? "day"
  if (bucket !== "day" && bucket !== "none") throw invalid(`bucket must be "day" or "none"`)
  const tz = params.tz ?? 0
  if (typeof tz !== "number" || !Number.isInteger(tz) || Math.abs(tz) > MAX_TZ_MINUTES) {
    throw invalid(`tz must be whole minutes within ±${MAX_TZ_MINUTES}`)
  }
  const hours = params.hours ?? false
  if (typeof hours !== "boolean") throw invalid("hours must be a boolean")
  return { from, to, bucket, tz, hours }
}

/** r75: `variant` of `file.*`; anything but "screen" is the original. */
export function fileVariant(value: unknown): FileVariant {
  return value === "screen" ? "screen" : "original"
}

export function optionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** `liveActivity.register`: the app language a phone reports, the full tag (`language`) before the zh / en pair. */
export function reportedLanguage(params: Record<string, unknown>): string {
  if (typeof params.language === "string" && params.language) return params.language
  return typeof params.locale === "string" ? params.locale : "zh"
}
