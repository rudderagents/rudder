import {
  AUTO_RESUME, type Broadcaster, type FileAccess, PAUSING_ERRORS, type PendingPermission, type PendingQuestion, PendingRequests, type QueuePause, type RunningTurn, type ServiceHooks, type SessionServiceHost, type SessionStream, TURN_GUARD, type TurnToolTrack, errorCode, isAdapter, transcriptReader,
} from "./session/service-types"
import { dispatchRpc as _dispatch } from "./rpc/router"
import { DaemonDiagnosticLog } from "./diagnostics-log"
import {
  refreshAgents as _refreshAgents,
  agentList as _agentList,
  noteAgentVersion as _noteAgentVersion,
  settledAgentVersion as _settledAgentVersion,
  versionGate as _versionGate,
  forgetAvailability as _forgetAvailability,
  availability as _availability,
  listCommands as _listCommands,
  saveCommandCatalog as _saveCommandCatalog,
  savedCommandCatalog as _savedCommandCatalog,
  agentModels as _agentModels,
  saveModelCatalog as _saveModelCatalog,
  savedModelCatalog as _savedModelCatalog,
  modelDraftKey as _modelDraftKey,
  adoptIdleDraft as _adoptIdleDraft,
  prepareDraftModels as _prepareDraftModels,
  listModels as _listModels,
  effortRefusals as _effortRefusals,
  effortRefused as _effortRefused,
  rememberEffortRefused as _rememberEffortRefused,
  permissionModes as _permissionModes,
  publishedModeInfos as _publishedModeInfos,
  supportedModes as _supportedModes,
  agentMayEnterMode as _agentMayEnterMode,
  requirePermissionMode as _requirePermissionMode,
  choosePermissionMode as _choosePermissionMode,
  modeForLaunch as _modeForLaunch,
  loadLastQuota as _loadLastQuota,
  cachedQuotaSnapshot as _cachedQuotaSnapshot,
  refreshQuotaInBackground as _refreshQuotaInBackground,
  readQuota as _readQuota,
  quotaLimits as _quotaLimits,
  warmQuota as _warmQuota,
} from "./session/agent-catalog"
import {
  hello as _hello,
  usageSummary as _usageSummary,
  machineName as _machineName,
  machine as _machine,
  publicSession as _publicSession,
  directoryProjection as _directoryProjection,
  presentRow as _presentRow,
  pendingKind as _pendingKind,
  pendingKinds as _pendingKinds,
  needsYouCount as _needsYouCount,
  watchHome as _watchHome,
  watchSession as _watchSession,
  syncCursor as _syncCursor,
  listSessions as _listSessions,
} from "./session/session-views"
import {
  settingOn as _settingOn,
  limitResumeDueAt as _limitResumeDueAt,
  scheduleLimitResume as _scheduleLimitResume,
  armLimitResume as _armLimitResume,
  cancelLimitResume as _cancelLimitResume,
  canContinue as _canContinue,
  emitRecoveryCard as _emitRecoveryCard,
  fireLimitResume as _fireLimitResume,
  planRestartResumes as _planRestartResumes,
  createSession as _createSession,
  deleteSession as _deleteSession,
  deleteManySessions as _deleteManySessions,
  cleanupAttachmentJobs as _cleanupAttachmentJobs,
  clearSession as _clearSession,
  patchAutoResume as _patchAutoResume,
  rearmLimitResume as _rearmLimitResume,
  limitResetAfterLastPrompt as _limitResetAfterLastPrompt,
  reopenSession as _reopenSession,
  forkSession as _forkSession,
  switchAgent as _switchAgent,
  requireRecoveryTurn as _requireRecoveryTurn,
  rewindSession as _rewindSession,
  rewindNative as _rewindNative,
  restoreRemovedTurns as _restoreRemovedTurns,
  scheduleWarm as _scheduleWarm,
  warm as _warm,
  carryOver as _carryOver,
  forgetAgentSession as _forgetAgentSession,
  exportSession as _exportSession,
} from "./session/lifecycle"
import {
  snapshotRead as _snapshotRead,
  snapshotWindow as _snapshotWindow,
  recentFullMessages as _recentFullMessages,
  openSession as _openSession,
  queueList as _queueList,
  outlineWindow as _outlineWindow,
  tailFrame as _tailFrame,
  pushTail as _pushTail,
  messageChanges as _messageChanges,
  changesPage as _changesPage,
  historyPage as _historyPage,
  messageBodies as _messageBodies,
  fileRoot as _fileRoot,
  writableFolder as _writableFolder,
  writableNow as _writableNow,
  attachmentRoots as _attachmentRoots,
  savedAttachment as _savedAttachment,
  saveSessionAttachment as _saveSessionAttachment,
  uploadAttachment as _uploadAttachment,
  putAttachment as _putAttachment,
  getAttachment as _getAttachment,
  fileCall as _fileCall,
  fetchAttachment as _fetchAttachment,
  previewTurnSlice as _previewTurnSlice,
  searchSession as _searchSession,
  openLanFile as _openLanFile,
  readAttachment as _readAttachment,
  readTurnPreview as _readTurnPreview,
  resetTurnPreviewCacheForTests as _resetTurnPreviewCache,
} from "./session/history-rpc"
import {
  startScheduler as _startScheduler,
  stopScheduler as _stopScheduler,
  armScheduler as _armScheduler,
  tickScheduled as _tickScheduled,
  fireDueScheduled as _fireDueScheduled,
  ensureSteerProbe as _ensureSteerProbe,
  requireSpeed as _requireSpeed,
  requireContextWindow as _requireContextWindow,
  sendRecordingWait as _sendRecordingWait,
  sendOnce as _sendOnce,
  identifySend as _identifySend,
  senderId as _senderId,
  sendResult as _sendResult,
  sendWithAttachments as _sendWithAttachments,
  requireSendGeneration as _requireSendGeneration,
  loadSendAttachments as _loadSendAttachments,
  sendMessage as _sendMessage,
  restoreAcceptedDelivery as _restoreAcceptedDelivery,
  startAcceptedTurn as _startAcceptedTurn,
  requireMutationFree as _requireMutationFree,
  withSessionMutation as _withSessionMutation,
  requireUnarchived as _requireUnarchived,
  releaseUnarchived as _releaseUnarchived,
  requireIdle as _requireIdle,
  enqueueSend as _enqueueSend,
  removeQueued as _removeQueued,
  sendQueued as _sendQueued,
  editQueued as _editQueued,
  steerQueued as _steerQueued,
  resumeQueue as _resumeQueue,
  flushOutbound as _flushOutbound,
  continueFromAgent as _continueFromAgent,
  staleOffer as _staleOffer,
  startContinuation as _startContinuation,
  dropContinuation as _dropContinuation,
  queueFrame as _queueFrame,
  finishQueued as _finishQueued,
  cancelQueued as _cancelQueued,
  waitForLimitBackground as _waitForLimitBackground,
  noteBackground as _noteBackground,
  yieldHeldTurn as _yieldHeldTurn,
  dropPendingForks as _dropPendingForks,
  yieldToQueue as _yieldToQueue,
  closeBackground as _closeBackground,
  stopBackground as _stopBackground,
  checkStuck as _checkStuck,
  recordStop as _recordStop,
  stopTurn as _stopTurn,
  steerMessage as _steerMessage,
  configPermissionMode as _configPermissionMode,
  defaultPermissionMode as _defaultPermissionMode,
  setConfig as _setConfig,
  patchMachine as _patchMachine,
  cancelScheduled as _cancelScheduled,
  setDraft as _setDraft,
  getDraft as _getDraft,
} from "./session/turn-intake"
import {
  findRule as _findRule,
  revokeRule as _revokeRule,
  restoreRule as _restoreRule,
  removeRule as _removeRule,
  revokeFileTransfers as _revokeFileTransfers,
  requirePairedCaller as _requirePairedCaller,
  revokeDevice as _revokeDevice,
  registerPush as _registerPush,
  actorOf as _actorOf,
  awaitsAnswer as _awaitsAnswer,
  respondPermission as _respondPermission,
  deliverReview as _deliverReview,
  respondQuestion as _respondQuestion,
  respondFormQuestion as _respondFormQuestion,
  replyQuestionFor as _replyQuestionFor,
  replyCardFor as _replyCardFor,
  updateReplyState as _updateReplyState,
  respondReplyCardQuestion as _respondReplyCardQuestion,
  askPermission as _askPermission,
  modeAllows as _modeAllows,
  ruleAllows as _ruleAllows,
  sessionCwd as _sessionCwd,
  releaseForMode as _releaseForMode,
  askQuestion as _askQuestion,
  settlePermission as _settlePermission,
  settleQuestion as _settleQuestion,
  cancelPermission as _cancelPermission,
  asksBlocking as _asksBlocking,
  supersedeQuestions as _supersedeQuestions,
  cancelQuestion as _cancelQuestion,
  resumeStatus as _resumeStatus,
  rejectPendingFor as _rejectPendingFor,
} from "./session/interaction-rpc"
import {
  generate as _generate,
  trackTool as _trackTool,
  claimsOf as _claimsOf,
  toolOwnership as _toolOwnership,
  keepToolClaims as _keepToolClaims,
  replyImages as _replyImages,
  attachTurnImages as _attachTurnImages,
  recordTurnOutcome as _recordTurnOutcome,
  setTurnOutcome as _setTurnOutcome,
  finishTurnChanges as _finishTurnChanges,
  countTurnChanges as _countTurnChanges,
  provisionalChanges as _provisionalChanges,
  warmProvisionalForOpen as _warmProvisionalForOpen,
  clearRunningTurn as _clearRunningTurn,
  turnSettled as _turnSettled,
  queueSnapshot as _queueSnapshot,
  turnChanges as _turnChanges,
  turnDiff as _turnDiff,
  buildTurnEndPushData as _buildTurnEndPushData,
  agentLabel as _agentLabel,
  handleEvent as _handleEvent,
  agentFlags as _agentFlags,
  ownsLimitExecution as _ownsLimitExecution,
  executionIsCurrent as _executionIsCurrent,
  storeImage as _storeImage,
  writeAgentImage as _writeAgentImage,
  recoverAgentImage as _recoverAgentImage,
  pruneAgentImages as _pruneAgentImages,
  scheduleImagePrune as _scheduleImagePrune,
} from "./session/turn-orchestrator"
import {
  stream as _stream,
  requireStreamBudget as _requireStreamBudget,
  streamText as _streamText,
  streamReasoning as _streamReasoning,
  scheduleFlush as _scheduleFlush,
  persistStreams as _persistStreams,
  persistStream as _persistStream,
  isPreTouchedSessionUpsert,
  flushStream as _flushStream,
  broadcastBlock as _broadcastBlock,
  timedStreamFlush as _timedStreamFlush,
  retryStream as _retryStream,
  armStreamRetry as _armStreamRetry,
  dropStream as _dropStream,
  publishDomainEvent as _publishDomainEvent,
  discardStream as _discardStream,
  appendMessage as _appendMessage,
  markSteerRead as _markSteerRead,
  observeTurnLimit as _observeTurnLimit,
  publishTurnLimit as _publishTurnLimit,
  appendError as _appendError,
  agentErrorInfo as _agentErrorInfo,
  nameFromMessage as _nameFromMessage,
  nameFromSteer as _nameFromSteer,
  nameFromReply as _nameFromReply,
  retitleFromAgent as _retitleFromAgent,
  toolStep as _toolStep,
  setStep as _setStep,
  endStep as _endStep,
  emitStatus as _emitStatus,
  liveStatus as _liveStatus,
  emitTurn as _emitTurn,
  requireLive as _requireLive,
  assistantSentence as _assistantSentence,
  noteVolatile as _noteVolatile,
  notifySession as _notifySession,
} from "./session/stream-writer"
import { DirectorySync } from "./directory-sync"
import { SessionActorPool, type SessionActorMetrics } from "./session/actor"
import { LateAgentEvents } from "./late-agent-events"
import type { TurnHealth } from "./turn-health"
import { restartCandidate, type TurnExecutionIdentity } from "./turn-termination"
import { dirname } from "node:path"
import { singleAdapterRegistry, type AdapterRegistry } from "./adapter"
import { copyOf } from "./phone-copy"
import { enqueueItem, type DaemonQueueItem, type SteerControl } from "./v32"
import { BLOB_API, blobBaseFromRelay, defaultAllowedBlobBases, THUMBS_DIR } from "./config"
import { DictationPolishService } from "./dictation-polish"
import { FileService } from "./file-service"
import type { Actor } from "./watch/api"
import type {
  AgentAdapter,
  AgentEvent,
  AgentModel,
  BackgroundTask,
  ContinuationOffer,
  LeftRunningReport,
  AgentQuota,
  Availability,
} from "./adapter/types"
import {
  eventFrame,
  errorFrame,
  resultFrame,
  type Frame,
} from "./protocol"
import { Handoff, type HandoffOptions } from "./handoff"
import { PreviewService } from "./preview"
import { NotifyPolicy } from "./notify-policy"
import { DomainBus, type DomainBusMetrics } from "./events/domain-bus"
import { attachProjections, type ProjectionAttachments } from "./projections"
import {
  messagePublic,
  type QuestionPayload,
  type SessionStep,
  type Store,
  type SendIdentity,
  type TurnRow,
  type TurnOutcome,
} from "./store"
import { AGENT_IMAGE_RETENTION, } from "./agent-image-retention"
import type { ReplyCard } from "./cards/reply-card"
import { RelayUploadBoard } from "./relay-attachment"
import { WriteBatcher, type WriteBatcherMetrics } from "./storage/write-batcher"
import { closePools } from "./worker-pool"
import { WORKSPACE_ROOT } from "./workspace"

export {
  type AutoResumeTimings,
  type Broadcaster,
  EXPORT_LIMIT_BYTES,
  type FileAccess,
  persistInterval,
  pickPermissionOption,
  RESUME_PROMPT,
  type ServiceHooks,
  stepFor,
  TAIL_BYTES,
  TAIL_ROWS,
  type TurnGuardTimings,
} from "./session/service-types"

import { SCHEDULE_LOOKAHEAD_MS, type IdleSnapshot } from "./update/idle"

export class SessionService {
  private lastInterestAt: number | null = null
  readonly directorySync?: DirectorySync
  readonly projectionEpoch = crypto.randomUUID()
  private readonly pendingPermissions = new PendingRequests<PendingPermission>()
  private readonly pendingQuestions = new PendingRequests<PendingQuestion>()
  private readonly outbound = new Map<string, DaemonQueueItem[]>()
  private scheduler: { timer: ReturnType<typeof setTimeout> | null } | null = null
  private readonly writeBatcher: WriteBatcher
  private readonly sessionActors = new SessionActorPool()
  private readonly domainBus: DomainBus
  private readonly ownsDomainBus: boolean
  private readonly projectionAttachments?: ProjectionAttachments
  readonly handoff: Handoff | undefined
  private readonly ctx: SessionServiceHost

  // A single adapter answers for every agent id (tests, demos).
  constructor(
    private readonly store: Store,
    adapters: AdapterRegistry | AgentAdapter,
    broadcast: Broadcaster,
    private readonly hooks: ServiceHooks = {},
  ) {
    this.writeBatcher = new WriteBatcher(store)
    const self = this
    const ctx: SessionServiceHost = {
      store,
      hooks,
      projectionEpoch: this.projectionEpoch,
      handoff: undefined,
      broadcast: broadcast,
      dictationPolish: undefined as unknown as DictationPolishService,
      preview: undefined as unknown as PreviewService,
      writeBatcher: this.writeBatcher,
      sessionActors: this.sessionActors,
      domainBus: undefined as unknown as DomainBus,
      ownsDomainBus: false,
      diagnosticLog: hooks.diagnostics?.log ?? new DaemonDiagnosticLog(),
      startedAt: hooks.diagnostics?.startedAt ?? Date.now(),
      pendingPermissions: this.pendingPermissions,
      pendingQuestions: this.pendingQuestions,
      sendEpoch: "",
      lastQuota: new Map(),
      notifyPolicy: undefined as unknown as NotifyPolicy,
      guard: { ...TURN_GUARD, ...hooks.turnGuard },
      autoResume: { ...AUTO_RESUME, ...hooks.autoResume },
      imageRetention: { ...AGENT_IMAGE_RETENTION, ...hooks.imageRetention },
      files: undefined as unknown as FileService,
      adapters: undefined as unknown as AdapterRegistry,
      lateEvents: undefined as unknown as LateAgentEvents,
      requireHandoff: () => this.requireHandoff(),
      workspaceRoot: () => this.hooks.workspaceRoot ?? WORKSPACE_ROOT,
      invoke: (...args) => this.invoke(...args),
      activity: () => this.activity(),
      requireNotDraining: () => this.requireNotDraining(),
      releaseDrainLease: () => this.releaseDrainLease(),
      withSessionActor: (sessionId, fn) => this.withSessionActor(sessionId, fn),
      domainBusMetrics: () => this.domainBusMetrics(),
      writeBatcherMetrics: () => this.writeBatcherMetrics(),
      actorMetrics: () => this.actorMetrics(),
      shutdown: (graceMs) => this.shutdown(graceMs),
      sendRequests: new Map<string, { hash: string; expectedGeneration?: number; task: Promise<unknown> }>(),
      handoffRequests: new Map<string, { key: string; task: Promise<unknown> }>(),
      queuedIdentities: new Map<string, SendIdentity>(),
      shuttingDown: false,
      drainLease: null,
      latestTurns: new Map<string, TurnRow>(),
      continuations: new Map<string, ContinuationOffer[]>(),
      continuationTurns: new Map<string, ContinuationOffer>(),
      startingQueued: new Set<string>(),
      sessionMutations: new Map<string, symbol>(),
      switchMutationOwners: new Set<symbol>(),
      generating: new Set<string>(),
      backgroundOpen: new Map<string, number>(),
      backgroundTasks: new Map<string, BackgroundTask[]>(),
      turnSteps: new Map<string, Set<string>>(),
      leftRunning: new Map<string, LeftRunningReport>(),
      backgroundPaused: new Set<string>(),
      quotaReads: new Map<string, Promise<AgentQuota | undefined>>(),
      quotaRefreshedAt: new Map<string, number>(),
      quotaBackoffUntil: new Map<string, { until: number; failedAt: number; kind: "auth" | "transient" }>(),
      quotaWarmupTimers: new Map<string, ReturnType<typeof setTimeout>>(),
      quotaLastBroadcast: undefined,
      quotaRefreshAnnounced: false,
      quotaColdWaiters: 0,
      agentSpoke: new Set<string>(),
      followUpDue: new Set<string>(),
      stuckTurns: new Map<string, string>(),
      health: new Map<string, TurnHealth>(),
      backgroundDrained: new Map<string, () => void>(),
      terminalReceipts: new Map<string, { resolve: () => void; reject: (error: Error) => void }>(),
      outbound: this.outbound,
      pausedQueues: new Map<string, QueuePause>(),
      resumeTimers: new Map<string, ReturnType<typeof setTimeout>>(),
      get scheduler() { return self.scheduler },
      set scheduler(value) { self.scheduler = value },
      scheduledTick: null,
      warmTimers: new Map<string, ReturnType<typeof setTimeout>>(),
      imagePruneTimer: null,
      handoffImageCopies: new Set<string>(),
      imageWrites: new Map<string, Promise<void>>(),
      imagePrune: Promise.resolve(),
      rules: [],
      steerCache: new Map<string, SteerControl>(),
      aborts: new Map<string, AbortController>(),
      turns: new Map<string, Promise<void>>(),
      streams: new Map<string, SessionStream>(),
      turnEnds: new Map<string, Map<string, Promise<void>>>(),
      snapshotQueue: new Map<string, Promise<unknown>>(),
      reviewNotes: new Map<string, { sessionId: string; turnId?: string; note: string }>(),
      relayUploads: new RelayUploadBoard(),
      turnTools: new Map<string, TurnToolTrack>(),
      runningTurns: new Map<string, RunningTurn>(),
      lastLiveTailAt: new Map<string, number>(),
      toolClaims: [],
      writeClaims: [],
      steps: new Map<string, { id: string; step: SessionStep }>(),
      replyDispositions: new Map<string, Extract<AgentEvent, { type: "replyDisposition" }>>(),
      lateWrites: new Set<Promise<void>>(),
      agentVersions: new Map<string, string>(),
      versionProbes: new Map<string, Promise<string | undefined>>(),
      knownAvailability: new Map<string, Availability>(),
      modelCatalogs: new Map<string, { at: number; models: AgentModel[] }>(),
      modelCatalogFlights: new Map<string, Promise<AgentModel[]>>(),
      publishedAgents: undefined,
      agentRefresh: undefined,
      pendingSteer: new Map<string, string | null>(),
      openAsks: new Set<string>(),
      skippedQuestionTurns: new Map<string, string>(),
      replyDeliveries: new Map<string, { sourceTurnId: string; messageId: string; question?: QuestionPayload; replyCard?: ReplyCard }>(),
      volatileAtVersion: new Map<string, number>(),
      volatilePrunedVersion: -1,
      modelDraftFlights: new Map(),
      writableCache: new Map(),
      writableChecks: new Map(),
      dispatch: _dispatch,
      refreshAgents: _refreshAgents,
      agentList: _agentList,
      noteAgentVersion: _noteAgentVersion,
      settledAgentVersion: _settledAgentVersion,
      versionGate: _versionGate,
      forgetAvailability: _forgetAvailability,
      availability: _availability,
      listCommands: _listCommands,
      saveCommandCatalog: _saveCommandCatalog,
      savedCommandCatalog: _savedCommandCatalog,
      agentModels: _agentModels,
      saveModelCatalog: _saveModelCatalog,
      savedModelCatalog: _savedModelCatalog,
      modelDraftKey: _modelDraftKey,
      adoptIdleDraft: _adoptIdleDraft,
      prepareDraftModels: _prepareDraftModels,
      listModels: _listModels,
      effortRefusals: _effortRefusals,
      effortRefused: _effortRefused,
      rememberEffortRefused: _rememberEffortRefused,
      permissionModes: _permissionModes,
      publishedModeInfos: _publishedModeInfos,
      supportedModes: _supportedModes,
      agentMayEnterMode: _agentMayEnterMode,
      requirePermissionMode: _requirePermissionMode,
      choosePermissionMode: _choosePermissionMode,
      modeForLaunch: _modeForLaunch,
      loadLastQuota: _loadLastQuota,
      cachedQuotaSnapshot: _cachedQuotaSnapshot,
      refreshQuotaInBackground: _refreshQuotaInBackground,
      readQuota: _readQuota,
      quotaLimits: _quotaLimits,
      warmQuota: _warmQuota,
      hello: _hello,
      usageSummary: _usageSummary,
      machineName: _machineName,
      machine: _machine,
      publicSession: (id) => this.publicSession(id),
      directoryProjection: _directoryProjection,
      presentRow: _presentRow,
      pendingKind: (sessionId) => this.pendingKind(sessionId),
      pendingKinds: _pendingKinds,
      needsYouCount: _needsYouCount,
      watchHome: _watchHome,
      watchSession: _watchSession,
      syncCursor: _syncCursor,
      listSessions: _listSessions,
      settingOn: _settingOn,
      limitResumeDueAt: _limitResumeDueAt,
      scheduleLimitResume: _scheduleLimitResume,
      armLimitResume: _armLimitResume,
      cancelLimitResume: _cancelLimitResume,
      canContinue: _canContinue,
      emitRecoveryCard: _emitRecoveryCard,
      fireLimitResume: (sessionId, turnId, retries) => this.fireLimitResume(sessionId, turnId, retries),
      planRestartResumes: _planRestartResumes,
      createSession: _createSession,
      deleteSession: _deleteSession,
      deleteManySessions: _deleteManySessions,
      cleanupAttachmentJobs: (sessionId) => this.cleanupAttachmentJobs(sessionId),
      clearSession: _clearSession,
      patchAutoResume: _patchAutoResume,
      rearmLimitResume: _rearmLimitResume,
      limitResetAfterLastPrompt: _limitResetAfterLastPrompt,
      reopenSession: _reopenSession,
      forkSession: _forkSession,
      switchAgent: _switchAgent,
      requireRecoveryTurn: _requireRecoveryTurn,
      rewindSession: _rewindSession,
      rewindNative: _rewindNative,
      restoreRemovedTurns: _restoreRemovedTurns,
      scheduleWarm: _scheduleWarm,
      warm: _warm,
      carryOver: _carryOver,
      forgetAgentSession: _forgetAgentSession,
      exportSession: _exportSession,
      snapshotRead: _snapshotRead,
      snapshotWindow: _snapshotWindow,
      recentFullMessages: _recentFullMessages,
      openSession: _openSession,
      queueList: _queueList,
      outlineWindow: _outlineWindow,
      tailFrame: _tailFrame,
      pushTail: _pushTail,
      messageChanges: _messageChanges,
      changesPage: _changesPage,
      historyPage: _historyPage,
      messageBodies: _messageBodies,
      fileRoot: _fileRoot,
      writableFolder: _writableFolder,
      writableNow: _writableNow,
      attachmentRoots: _attachmentRoots,
      savedAttachment: _savedAttachment,
      saveSessionAttachment: _saveSessionAttachment,
      uploadAttachment: (sessionId, name, data, access) => this.uploadAttachment(sessionId, name, data, access),
      putAttachment: _putAttachment,
      getAttachment: _getAttachment,
      fileCall: _fileCall,
      fetchAttachment: _fetchAttachment,
      previewTurnSlice: _previewTurnSlice,
      searchSession: _searchSession,
      openLanFile: _openLanFile,
      readAttachment: _readAttachment,
      readTurnPreview: _readTurnPreview,
      startScheduler: _startScheduler,
      stopScheduler: _stopScheduler,
      armScheduler: _armScheduler,
      tickScheduled: () => this.tickScheduled(),
      fireDueScheduled: _fireDueScheduled,
      ensureSteerProbe: _ensureSteerProbe,
      requireSpeed: _requireSpeed,
      requireContextWindow: _requireContextWindow,
      sendRecordingWait: _sendRecordingWait,
      sendOnce: _sendOnce,
      identifySend: _identifySend,
      senderId: _senderId,
      sendResult: _sendResult,
      sendWithAttachments: _sendWithAttachments,
      requireSendGeneration: _requireSendGeneration,
      loadSendAttachments: (sessionId, raw, expectedGeneration) => this.loadSendAttachments(sessionId, raw, expectedGeneration),
      sendMessage: _sendMessage,
      restoreAcceptedDelivery: _restoreAcceptedDelivery,
      startAcceptedTurn: _startAcceptedTurn,
      requireMutationFree: _requireMutationFree,
      withSessionMutation: _withSessionMutation,
      requireUnarchived: _requireUnarchived,
      releaseUnarchived: _releaseUnarchived,
      requireIdle: _requireIdle,
      enqueueSend: _enqueueSend,
      removeQueued: _removeQueued,
      sendQueued: _sendQueued,
      editQueued: _editQueued,
      steerQueued: _steerQueued,
      resumeQueue: _resumeQueue,
      flushOutbound: (sessionId) => this.flushOutbound(sessionId),
      continueFromAgent: _continueFromAgent,
      staleOffer: _staleOffer,
      startContinuation: _startContinuation,
      dropContinuation: _dropContinuation,
      queueFrame: _queueFrame,
      finishQueued: _finishQueued,
      cancelQueued: _cancelQueued,
      waitForLimitBackground: _waitForLimitBackground,
      noteBackground: _noteBackground,
      yieldHeldTurn: _yieldHeldTurn,
      dropPendingForks: _dropPendingForks,
      yieldToQueue: _yieldToQueue,
      closeBackground: _closeBackground,
      stopBackground: _stopBackground,
      checkStuck: _checkStuck,
      recordStop: _recordStop,
      stopTurn: _stopTurn,
      steerMessage: _steerMessage,
      configPermissionMode: _configPermissionMode,
      defaultPermissionMode: _defaultPermissionMode,
      setConfig: _setConfig,
      patchMachine: _patchMachine,
      cancelScheduled: _cancelScheduled,
      setDraft: _setDraft,
      getDraft: _getDraft,
      findRule: _findRule,
      revokeRule: _revokeRule,
      restoreRule: _restoreRule,
      removeRule: _removeRule,
      revokeFileTransfers: _revokeFileTransfers,
      requirePairedCaller: _requirePairedCaller,
      revokeDevice: _revokeDevice,
      registerPush: _registerPush,
      actorOf: _actorOf,
      awaitsAnswer: _awaitsAnswer,
      respondPermission: _respondPermission,
      deliverReview: _deliverReview,
      respondQuestion: _respondQuestion,
      respondFormQuestion: _respondFormQuestion,
      replyQuestionFor: _replyQuestionFor,
      replyCardFor: _replyCardFor,
      updateReplyState: _updateReplyState,
      respondReplyCardQuestion: _respondReplyCardQuestion,
      askPermission: _askPermission,
      modeAllows: _modeAllows,
      ruleAllows: _ruleAllows,
      sessionCwd: _sessionCwd,
      releaseForMode: _releaseForMode,
      askQuestion: _askQuestion,
      settlePermission: _settlePermission,
      settleQuestion: _settleQuestion,
      cancelPermission: _cancelPermission,
      asksBlocking: _asksBlocking,
      supersedeQuestions: _supersedeQuestions,
      cancelQuestion: _cancelQuestion,
      resumeStatus: _resumeStatus,
      rejectPendingFor: _rejectPendingFor,
      generate: _generate,
      trackTool: _trackTool,
      claimsOf: _claimsOf,
      toolOwnership: _toolOwnership,
      keepToolClaims: _keepToolClaims,
      replyImages: _replyImages,
      attachTurnImages: _attachTurnImages,
      recordTurnOutcome: _recordTurnOutcome,
      setTurnOutcome: _setTurnOutcome,
      finishTurnChanges: _finishTurnChanges,
      countTurnChanges: _countTurnChanges,
      provisionalChanges: _provisionalChanges,
      warmProvisionalForOpen: _warmProvisionalForOpen,
      clearRunningTurn: _clearRunningTurn,
      turnSettled: (sessionId, turnId) => this.turnSettled(sessionId, turnId),
      queueSnapshot: (cwd) => this.queueSnapshot(cwd),
      turnChanges: _turnChanges,
      turnDiff: _turnDiff,
      buildTurnEndPushData: _buildTurnEndPushData,
      agentLabel: _agentLabel,
      handleEvent: _handleEvent,
      agentFlags: _agentFlags,
      ownsLimitExecution: _ownsLimitExecution,
      executionIsCurrent: _executionIsCurrent,
      storeImage: (sessionId, event, identity) => this.storeImage(sessionId, event, identity),
      writeAgentImage: _writeAgentImage,
      recoverAgentImage: _recoverAgentImage,
      pruneAgentImages: _pruneAgentImages,
      scheduleImagePrune: _scheduleImagePrune,
      stream: _stream,
      requireStreamBudget: _requireStreamBudget,
      streamText: (...args) => this.streamText(...args),
      streamReasoning: _streamReasoning,
      scheduleFlush: _scheduleFlush,
      persistStreams: _persistStreams,
      persistStream: _persistStream,
      flushStream: _flushStream,
      broadcastBlock: _broadcastBlock,
      timedStreamFlush: _timedStreamFlush,
      retryStream: _retryStream,
      armStreamRetry: _armStreamRetry,
      dropStream: _dropStream,
      publishDomainEvent: _publishDomainEvent,
      discardStream: _discardStream,
      appendMessage: _appendMessage,
      markSteerRead: _markSteerRead,
      observeTurnLimit: _observeTurnLimit,
      publishTurnLimit: _publishTurnLimit,
      appendError: _appendError,
      agentErrorInfo: _agentErrorInfo,
      nameFromMessage: _nameFromMessage,
      nameFromSteer: (sessionId, text) => this.nameFromSteer(sessionId, text),
      nameFromReply: _nameFromReply,
      retitleFromAgent: (sessionId, title) => this.retitleFromAgent(sessionId, title),
      toolStep: _toolStep,
      setStep: _setStep,
      endStep: _endStep,
      emitStatus: _emitStatus,
      liveStatus: _liveStatus,
      emitTurn: _emitTurn,
      requireLive: _requireLive,
      assistantSentence: _assistantSentence,
      noteVolatile: _noteVolatile,
      notifySession: _notifySession,
    }
    this.ctx = ctx
    this.ctx.lastQuota = this.ctx.loadLastQuota()
    // Every session.upsert also moves the session's list version: holder, lastTurn, pending and step live outside the
    // row, and this is how the phone hears of them (r64 sync). The frame carries the version it was given.
    this.ctx.broadcast = (frame, delta) => {
      if (frame.name === "session.upsert") {
        const pub = frame.payload as { id?: unknown; version?: number } | null
        if (pub && typeof pub.id === "string" && !isPreTouchedSessionUpsert(frame)) {
          const version = store.touchSession(pub.id)
          if (version !== null) frame.payload = { ...pub, version }
          this.ctx.noteVolatile(pub.id, version ?? undefined)
        }
      }
      broadcast(frame, delta)
    }
    this.ctx.notifyPolicy = hooks.notifyPolicy ?? new NotifyPolicy()
    this.ownsDomainBus = hooks.domainBus === undefined
    this.domainBus = hooks.domainBus ?? new DomainBus()
    ctx.ownsDomainBus = this.ownsDomainBus
    ctx.domainBus = this.domainBus
    const shouldAttachProjections = hooks.attachDefaultProjections ?? this.ownsDomainBus
    if (shouldAttachProjections && (hooks.card || hooks.push)) {
      this.projectionAttachments = attachProjections({
        bus: this.domainBus,
        store,
        notifyPolicy: this.ctx.notifyPolicy,
        card: hooks.card,
        push: hooks.push,
      })
      ctx.projectionAttachments = this.projectionAttachments
    }
    this.ctx.adapters = isAdapter(adapters) ? singleAdapterRegistry(adapters) : adapters
    this.ctx.lateEvents = new LateAgentEvents(store, row => {
      this.ctx.broadcast(eventFrame("message.append", messagePublic(row)))
      this.ctx.notifySession(row.session_id)
    })
    for (const adapter of this.ctx.adapters.list()) {
      adapter.setCommandsSink?.((commands, cwd) => {
        if (!this.ctx.shuttingDown) this.ctx.saveCommandCatalog(adapter.spec.id, commands, cwd)
      })
      adapter.setLateEventSink?.(event => {
        if (this.ctx.shuttingDown) return Promise.resolve()
        const write = this.ctx.lateEvents.accept(event).then(() => {})
        this.ctx.lateWrites.add(write)
        void write.finally(() => this.ctx.lateWrites.delete(write)).catch(() => {})
        return write
      })
    }
    try { this.ctx.lateEvents.prune() } catch (error) { console.warn("Late reply pruning failed", error) }
    void this.ctx.lateEvents.recover().catch(error => console.warn("Late reply recovery failed", error))
    for (const adapter of this.ctx.adapters.list()) {
      adapter.setTrailingContextSink?.((owner, used, size) => {
        const row = this.store.getSession(owner.sessionId)
        if (this.ctx.shuttingDown || !row || row.native_id !== owner.nativeSessionId || !this.ctx.executionIsCurrent(owner)) return
        const latest = this.ctx.latestTurns.get(owner.sessionId)
        if (!latest || (row.context_changed_at ?? 0) > latest.updated_at) return
        if (this.store.patchContextUsage(row.id, used, size)) this.ctx.notifySession(row.id)
      })
      adapter.setLateTaskLookup?.((agentId, nativeSessionId, taskId) => this.ctx.lateEvents.knows(agentId, nativeSessionId, taskId))
      adapter.setContinuationSink?.(offer => this.ctx.continueFromAgent(offer))
      adapter.setLeftRunningSink?.(report => {
        if (this.ctx.shuttingDown) return
        this.ctx.leftRunning.set(report.identity.sessionId, report)
        this.ctx.notifySession(report.identity.sessionId)
      })
    }
    this.ctx.guard = { ...TURN_GUARD, ...hooks.turnGuard }
    this.ctx.autoResume = { ...AUTO_RESUME, ...hooks.autoResume }
    this.ctx.imageRetention = { ...AGENT_IMAGE_RETENTION, ...hooks.imageRetention }
    if (store.path !== ":memory:" && hooks.eventCursor) this.directorySync = new DirectorySync(store, () => this.ctx.directoryProjection())
    ctx.directorySync = this.directorySync
    this.handoff = hooks.handoff ? this.createHandoff(hooks.handoff) : undefined
    ctx.handoff = this.handoff
    this.ctx.files = hooks.files ?? new FileService({
      cacheDir: THUMBS_DIR,
      blobBase: BLOB_API,
      allowedBlobBases: defaultAllowedBlobBases(),
      platform: hooks.platform,
    })
    const polishDir =
      hooks.dictationPolishDir !== undefined ? hooks.dictationPolishDir : store.path === ":memory:" ? null : dirname(store.path)
    this.ctx.dictationPolish = new DictationPolishService({
      dataDir: polishDir,
      fetchImpl: hooks.dictationPolishFetch,
      selfPorts: hooks.previewSelfPorts,
    })
    this.ctx.preview = new PreviewService(store, (frame) => broadcast(frame), {
      selfPorts: hooks.previewSelfPorts,
      emitMachineUpsert: () => broadcast(eventFrame("machine.upsert", this.ctx.machine())),
    })
    this.ctx.sendEpoch = store.getMeta("send_epoch") ?? crypto.randomUUID()
    store.setMeta("send_epoch", this.ctx.sendEpoch)
    this.ctx.rules.push(...store.listRules())
    // r73 B: turns this start cut short, with when they last showed life.
    const cutShort: Array<{ sessionId: string; turnId: string; at: number }> = []
    for (const row of store.listLatestTurns()) {
      const active = ["preparing", "running", "waiting"].includes(row.phase)
      if (active && row.client_message_id?.startsWith("limit-recovery/")) {
        const receipt = store.getSend({ sessionId: row.session_id, deviceId: "daemon:limit", clientMessageId: row.client_message_id, requestHash: "" })
        if (receipt && JSON.parse(receipt.result).recovery?.delivery === "pending") {
          this.ctx.latestTurns.set(row.session_id, row)
          this.ctx.startingQueued.add(row.session_id)
          queueMicrotask(() => void this.ctx.restoreAcceptedDelivery(row))
          continue
        }
      }
      if (row.generation_delivery === "pending") {
        const ready = active ? row : store.reopenUnsubmittedTurnAfterShutdown(row.id)
        if (ready) {
          this.ctx.latestTurns.set(row.session_id, ready)
          this.ctx.startingQueued.add(row.session_id)
          queueMicrotask(() => void this.ctx.restoreAcceptedDelivery(ready))
          continue
        }
      }
      const restored = active ? store.advanceTurn(row.id, "interrupted") ?? row : row
      let outcome = row.outcome ? JSON.parse(row.outcome) as TurnOutcome : undefined
      if (active) {
        const termination = store.setTurnTermination(row.id, { cause: "restart_recovery", requestedAt: Date.now() })
        outcome = { phase: "interrupted", endedAt: restored.updated_at, termination,
          ...(row.generation_delivery === "submitted" || row.client_message_id?.startsWith("limit-recovery/") ? { reason: "Recovery delivery unconfirmed. Check the agent session before sending again." } : {}) }
        store.setTurnOutcome(row.id, outcome)
        restored.outcome = JSON.stringify(outcome)
      }
      if (row.generation_delivery !== "submitted" && restartCandidate({ id: row.id, phase: restored.phase, updatedAt: row.updated_at, outcome }, Date.now(), true, this.ctx.autoResume.restartWindowMs)) {
        const last = store.listMessages(row.session_id, { limit: 1 })[0]
        cutShort.push({ sessionId: row.session_id, turnId: row.id, at: Math.max(row.updated_at, last?.created_at ?? 0) })
      }
      if (restored.phase === "interrupted" || restored.phase === "failed") store.expireReplyQuestions(restored)
      if (restored.phase === "interrupted") store.patchSession(row.session_id, { status: "idle" })
      if (store.getMessage(restored.user_message_id)) this.ctx.latestTurns.set(row.session_id, restored)
    }
    for (const row of store.listQueuedSends()) {
      const result = JSON.parse(row.result) as { queued: DaemonQueueItem }
      const item = result.queued
      if (!store.getSession(row.session_id) || item.sessionId !== row.session_id) continue
      this.ctx.outbound.set(item.sessionId, enqueueItem(this.ctx.outbound.get(item.sessionId) ?? [], item))
      this.ctx.queuedIdentities.set(item.id, {
        sessionId: row.session_id, deviceId: row.device_id, clientMessageId: row.client_message_id, requestHash: row.request_hash, queueId: item.id,
      })
    }
    // A queue left behind a turn this restart cut short waits for the session's next turn; so does one a usage
    // limit or sign-in had already paused (the pause itself is not stored, the failed turn's error card is).
    for (const sessionId of this.ctx.outbound.keys()) {
      const latest = this.ctx.latestTurns.get(sessionId)
      if (latest?.phase === "interrupted") this.ctx.pausedQueues.set(sessionId, "restart")
      else if (latest?.phase === "failed") {
        const last = store.listMessages(sessionId, { limit: 1 })[0]
        const code = last?.kind === "error" ? errorCode(last.payload) : undefined
        if (code && PAUSING_ERRORS.has(code)) this.ctx.pausedQueues.set(sessionId, code as QueuePause)
      }
    }
    queueMicrotask(() => {
      for (const sessionId of this.ctx.outbound.keys()) this.ctx.flushOutbound(sessionId)
    })
    for (const row of store.listLimitResumes()) this.ctx.armLimitResume(row)
    this.ctx.planRestartResumes(cutShort)
  }

  private createHandoff(options: HandoffOptions): Handoff {
    const agentProcesses = () => this.ctx.adapters.list().flatMap((adapter) => adapter.processes?.() ?? [])
    const handoff = new Handoff(
      {
        store: this.store,
        broadcast: this.ctx.broadcast,
        publicSession: (id) => this.ctx.publicSession(id),
        isGenerating: (id) => this.ctx.generating.has(id) || this.ctx.startingQueued.has(id),
        isMutating: (id) => this.ctx.sessionMutations.has(id),
        daemonPids: () => new Set(agentProcesses().map((entry) => entry.pid)),
        activeSessions: () => new Set([...this.ctx.generating, ...this.ctx.startingQueued, ...agentProcesses().flatMap((entry) => entry.sessionIds)]),
        hasAgentProcess: (id) => agentProcesses().some((entry) => entry.sessionIds.includes(id)),
        releaseAgent: (session) => this.ctx.adapters.get(session.agent)?.release?.(session.id),
        stopTurn: (id) => this.ctx.stopTurn(id),
        holderReleased: (id) => this.ctx.flushOutbound(id),
        adapter: (agent) => this.ctx.adapters.get(agent),
        agents: () => [...new Set(this.ctx.adapters.list().map((adapter) => adapter.spec.id))],
        permissionMode: (agent, mode) => this.ctx.choosePermissionMode(agent, mode ?? "ask"),
        workspaceRoot: this.ctx.workspaceRoot(),
        writable: (cwd) => this.ctx.writableFolder(cwd),
        writableNow: (cwd) => this.ctx.writableNow(cwd),
        replyImages: (sessionId, cwd, rows) => this.ctx.replyImages(sessionId, cwd, rows),
      },
      options,
    )
    handoff.start()
    return handoff
  }
  private requireHandoff(): Handoff {
    if (!this.handoff) throw Object.assign(new Error("session handoff is not available on this computer"), { code: "unknown_method" })
    return this.handoff
  }
  /** `rudder attach` over the local channel (local.ts). */
  attachLocal(body: Record<string, unknown>) {
    this.requireNotDraining()
    return this.requireHandoff().attach(body)
  }
  attachLocalDone(body: Record<string, unknown>): Promise<{ added: number }> {
    return this.requireHandoff().attachDone(body)
  }
  async invoke(
    method: string,
    params: Record<string, unknown> | undefined,
    id: string,
    context: { deviceKey?: string; actor?: Actor; fileAccess?: FileAccess; frameBytes?: number; binaryPayload?: Uint8Array; preferBinary?: boolean; lan?: boolean } = {},
  ): Promise<Frame> {
    const started = Date.now()
    try {
      // A method that reads a session's rows sees what the sockets were already sent. Only that session, and only for
      // those methods: every request settling every stream rewrote a 1 MB reply 527 times with a phone polling drafts.
      const reads = transcriptReader(method, params)
      if (reads) this.ctx.persistStream(reads)
      const result = await this.ctx.dispatch(method, params ?? {}, context, id)
      // The settings sheet sometimes stays empty on an older chat: say how each model list went (count and time).
      if (method === "models.list") {
        const count = Array.isArray((result as { models?: unknown[] }).models) ? (result as { models: unknown[] }).models.length : -1
        console.log(`rudderd: models.list ${String(params?.agent ?? "")} -> ${count} in ${Date.now() - started} ms`)
      }
      context.fileAccess?.check()
      return resultFrame(id, result)
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error"
      const code = (error as { code?: string }).code ?? "failed"
      const elapsedMs = Date.now() - started
      console.warn(`rudderd: ${method} failed after ${elapsedMs} ms (${code}): ${message}`)
      this.ctx.diagnosticLog.record("rpc", "warn", `${method} failed (${code}) in ${elapsedMs}ms: ${message}`)
      return errorFrame(id, code, message, copyOf(error), (error as { winnerAgent?: string }).winnerAgent)
    }
  }
  // `platform` lets the phone pick the path separator and the OS label before the first perf sample.
  /** Turns still running and answers still owed: Rudder.app waits for no running turn before it restarts the service. */
  activity(): { runningTurns: number; pendingApprovals: number } {
    let runningTurns = 0
    for (const turn of this.ctx.latestTurns.values()) if (["preparing", "running", "waiting"].includes(turn.phase)) runningTurns++
    return { runningTurns, pendingApprovals: this.pendingPermissions.size + this.pendingQuestions.size }
  }
  /** Counts the update coordinator reads before it restarts rudderd; never carries content. */
  idleSnapshot(now = Date.now()): IdleSnapshot {
    let backgroundTasks = 0
    for (const tasks of this.ctx.backgroundTasks.values()) for (const task of tasks) if (task.status === "running") backgroundTasks++
    let next: number | null = null
    try {
      next = this.store.nextScheduledAt()
    } catch (error) {
      // An unreadable schedule must read as busy, not idle.
      console.warn("rudderd: could not read the next scheduled send:", error)
      next = now
    }
    return {
      ...this.activity(),
      backgroundTasks,
      scheduledWithin10Min: next !== null && next <= now + SCHEDULE_LOOKAHEAD_MS ? 1 : 0,
      lastInterestAt: this.lastInterestAt,
    }
  }
  /** Server calls this after the hub applied an `interest.set`. */
  noteInterest(at: number): void {
    this.lastInterestAt = at
  }
  /** Acquires or renews a local service handover lease. It expires if the coordinator stops polling. */
  updateDrainLease(action: "prepare" | "status" | "release", id: string): ReturnType<SessionService["activity"]> | null {
    const previous = this.ctx.drainLease
    if ((previous && previous.id !== id) || (!previous && action !== "prepare")) return null
    if (action === "release") {
      this.releaseDrainLease()
      return this.activity()
    }
    if (previous) clearTimeout(previous.timer)
    const timer = setTimeout(() => {
      if (this.ctx.drainLease?.timer === timer) this.releaseDrainLease()
    }, 60_000)
    timer.unref?.()
    this.ctx.drainLease = { id, timer }
    this.ctx.armScheduler()
    const running = new Set([...this.ctx.generating, ...this.ctx.turns.keys(), ...this.ctx.turnEnds.keys(), ...this.ctx.startingQueued])
    const activity = this.activity()
    return { ...activity, runningTurns: Math.max(running.size, activity.runningTurns) }
  }
  private requireNotDraining() {
    if (this.ctx.drainLease) throw Object.assign(new Error("service handover is waiting for active turns to finish"), { code: "busy" })
  }
  private releaseDrainLease() {
    if (this.ctx.drainLease) clearTimeout(this.ctx.drainLease.timer)
    this.ctx.drainLease = null
    this.ctx.armScheduler()
    for (const id of new Set([...this.ctx.outbound.keys(), ...this.ctx.continuations.keys()])) {
      this.ctx.yieldToQueue(id)
      this.ctx.flushOutbound(id)
    }
  }
  private withSessionActor<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
    return sessionId ? this.sessionActors.enqueue(sessionId, fn) : Promise.resolve().then(fn)
  }
  actorMetrics(): SessionActorMetrics {
    return this.sessionActors.metrics()
  }
  hasActiveWork(): boolean {
    return this.ctx.generating.size > 0 || this.ctx.startingQueued.size > 0 || this.ctx.turns.size > 0 || this.ctx.turnEnds.size > 0
  }
  hasPendingShutdownWork(): boolean {
    return this.ctx.turns.size > 0 || this.ctx.turnEnds.size > 0 || this.ctx.lateWrites.size > 0
  }
  // Interrupts every live turn and waits up to graceMs for them to write their last rows.
  async shutdown(graceMs = 2000) {
    this.ctx.shuttingDown = true
    this.ctx.relayUploads.close()
    this.ctx.preview.dispose()
    _resetTurnPreviewCache()
    if (this.ctx.drainLease) clearTimeout(this.ctx.drainLease.timer)
    const handoffStopped = this.handoff?.stop()
    const directoryStopped = this.directorySync?.close()
    if (this.ctx.imagePruneTimer) clearTimeout(this.ctx.imagePruneTimer)
    this.ctx.imagePruneTimer = null
    for (const timer of this.ctx.resumeTimers.values()) clearTimeout(timer)
    this.ctx.resumeTimers.clear()
    for (const timer of this.ctx.warmTimers.values()) clearTimeout(timer)
    this.ctx.warmTimers.clear()
    for (const timer of this.ctx.quotaWarmupTimers.values()) clearTimeout(timer)
    this.ctx.quotaWarmupTimers.clear()
    for (const running of this.ctx.runningTurns.values()) {
      if (running.summaryTimer) {
        clearTimeout(running.summaryTimer)
        running.summaryTimer = undefined
      }
    }
    this.ctx.stopScheduler()
    for (const [sessionId, abort] of this.ctx.aborts) {
      this.ctx.recordStop(sessionId, "daemon_shutdown")
      abort.abort()
    }
    const settled = Promise.allSettled([...this.ctx.turns.values()]).then(() =>
      Promise.allSettled([...this.ctx.turnEnds.values()].flatMap((session) => [...session.values()])))
    await Promise.race([settled, Bun.sleep(graceMs)])
    this.ctx.persistStreams()
    this.writeBatcher.close()
    await this.sessionActors.close()
    this.projectionAttachments?.detach()
    if (this.ownsDomainBus) this.domainBus.close()
    await Promise.allSettled([...this.ctx.lateWrites])
    await directoryStopped
    await handoffStopped
    closePools()
    this.store.closeReadLane()
  }
  domainBusMetrics(): DomainBusMetrics {
    return this.domainBus.metrics()
  }
  writeBatcherMetrics(): WriteBatcherMetrics {
    return this.writeBatcher.metrics()
  }

  awaitsAnswer(id: string): boolean { return this.ctx.awaitsAnswer(id) }
  cleanupAttachmentJobs(sessionId?: string): Promise<void> { return _cleanupAttachmentJobs.call(this.ctx, sessionId) }
  private fireLimitResume(sessionId: string, turnId: string, retries = 0) { return _fireLimitResume.call(this.ctx, sessionId, turnId, retries) }
  private flushOutbound(sessionId: string) { return _flushOutbound.call(this.ctx, sessionId) }
  private loadSendAttachments(sessionId: string, raw: unknown, expectedGeneration?: number) { return _loadSendAttachments.call(this.ctx, sessionId, raw, expectedGeneration) }
  machine() { return this.ctx.machine() }
  private nameFromSteer(sessionId: string, text: string) { _nameFromSteer.call(this.ctx, sessionId, text) }
  needsYouCount(): number { return this.ctx.needsYouCount() }
  observeTurnLimit(sessionId: string, turnId: string, resetsAt?: number, proof?: "rejected_before_send"): void { this.ctx.observeTurnLimit(sessionId, turnId, resetsAt, proof) }
  private pendingKind(sessionId: string) { return _pendingKind.call(this.ctx, sessionId) }
  pruneAgentImages(now?: number): Promise<{ removed: number; freedBytes: number; keptBytes: number } | null> { return this.ctx.pruneAgentImages(now) }
  private publicSession(id: string) { return _publicSession.call(this.ctx, id) }
  private queueSnapshot(cwd: string) { return _queueSnapshot.call(this.ctx, cwd) }
  openLanFile(sessionId: string, params: Record<string, unknown>) { return this.ctx.openLanFile(sessionId, params) }
  readAttachment(sessionId: string, attachmentId: string): Promise<{ data: Uint8Array; mediaType: string } | null> { return this.ctx.readAttachment(sessionId, attachmentId) }
  readTurnPreview(sessionId: string, turnId: string, path: string, side: string, signal?: AbortSignal): Promise<{ data: Uint8Array; mediaType: string } | null> { return this.ctx.readTurnPreview(sessionId, turnId, path, side, signal) }
  refreshAgents(): Promise<void> { return this.ctx.refreshAgents() }
  private retitleFromAgent(sessionId: string, title: string) { _retitleFromAgent.call(this.ctx, sessionId, title) }
  revokeFileTransfers(deviceKey: string): void { this.ctx.revokeFileTransfers(deviceKey) }
  setAllowedBlobBases(bases: readonly string[]): void {
    const mapped = bases.map((b) => blobBaseFromRelay(b)).filter((b): b is string => Boolean(b))
    this.ctx.files.setAllowedBlobBases(mapped)
  }
  revokePreviewOwner(deviceKey: string): void { this.ctx.preview.dropOwner(deviceKey) }
  startScheduler(): void { this.ctx.startScheduler() }
  stopScheduler(): void { this.ctx.stopScheduler() }
  private storeImage(sessionId: string, event: Extract<AgentEvent, { type: "image" }>, identity?: TurnExecutionIdentity) { return _storeImage.call(this.ctx, sessionId, event, identity) }
  private streamText(...args: Parameters<OmitThisParameter<typeof _streamText>>): void { _streamText.apply(this.ctx, args) }
  tailFrame(sessionId: string, options?: { compact?: boolean }): Frame | null { return this.ctx.tailFrame(sessionId, options) }
  tickScheduled(): Promise<void> { return _tickScheduled.call(this.ctx) }
  turnSettled(sessionId: string, turnId?: string): Promise<void> { return _turnSettled.call(this.ctx, sessionId, turnId) }
  uploadAttachment(sessionId: string, name: string, data: Uint8Array, access?: FileAccess) { return _uploadAttachment.call(this.ctx, sessionId, name, data, access) }
  refreshQuotaInBackground(options?: { force?: boolean; staggerMs?: number; agent?: string; noSpawn?: boolean }) { return this.ctx.refreshQuotaInBackground(options) }
  warmQuota(): Promise<void> { return this.ctx.warmQuota() }
}
