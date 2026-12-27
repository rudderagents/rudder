import type { SchemaGrouper } from "../elicitation"
import type { Json } from "../json"
import type { Rpc, RpcRequestOptions } from "../jsonrpc"
import type {
  AdapterContext,
  AgentCommand,
  AgentEvent,
  AgentModel,
  AgentQuota,
  AgentSpec,
  ExternalSession,
  HistoryEntry,
  NormalizedModelSelection,
  PermissionOption,
  QuotaReadOptions,
  RudderPermissionMode,
  ToolDiff,
  ToolKind,
  TurnUsage,
} from "../types"
import type { Connection, LiveSession, ModelMeta, PoolName, ToolEntry, Turn } from "./types"

/** Runtime host callbacks exposed by `core.ts` to stateful dialect instances. */
export type AcpDialectHost = {
  spec: AgentSpec
  label: string
  command: readonly string[]
  continuationDeadlineMs: number
  unansweredPromptCheckMs: number
  listTimeoutMs: number
  geminiProjectsDir?: string
  connect(name?: PoolName, cwd?: string, opts?: { touchIdle?: boolean; noSpawn?: boolean }): Promise<Connection>
  settleControl?(conn: Connection): void
  call<T = unknown>(rpc: Rpc, method: string, params: unknown, timeoutOrOptions?: number | RpcRequestOptions): Promise<T>
  setOption(conn: Connection, session: LiveSession, category: string, value: string | undefined): Promise<void>
  absorbModels(models: Json): void
  dispatchUpdate(sessions: Map<string, LiveSession>, params: Json, meta?: Json): void
  emitTool(turn: Turn, entry: ToolEntry, callId: string): void
  findLiveConnection(): Connection | undefined
  poisonConnection?(conn: Connection, detail: string): void
  credentialsChangedAt?: () => number
}

/** Per-adapter dialect instance holding stateful protocol extensions isolated from `core.ts`. */
export type AcpDialectInstance = {
  limits?: (options?: QuotaReadOptions) => Promise<AgentQuota | undefined>
  probeSteer?: () => Promise<"ok" | "missing" | "unavailable">
  beforeTurn?: (conn: Connection, session: LiveSession, ctx: AdapterContext) => Promise<void>
  onPoolClose?: (poolName: PoolName, runsTurns: boolean) => void
  onNotification?: (sessions: Map<string, LiveSession>, method: string, params: Json, meta: Json) => void
  onServerRequest?: (turn: Turn | undefined, method: string, params: Json) => Promise<{ handled: true; result: unknown } | { handled: false }>
  interceptPermission?: (turn: Turn, toolCall: Json, options: PermissionOption[]) => Promise<unknown | undefined>
  onSessionAbsorb?: (session: LiveSession, result: Json) => void
  applyModeExtras?: (conn: Connection, session: LiveSession, mode: RudderPermissionMode) => Promise<void>
  onSessionUpdate?: (session: LiveSession, update: Json, meta: Json) => void
  parseWakePrompt?: (meta: Json) => { taskId: string; key: string } | undefined
  onOwnWake?: (turn: Turn) => void
  onCollectWake?: (session: LiveSession) => void
  absorbSubagentUpdate?: (turn: Turn, update: Json) => boolean
  onTurnUpdate?: (session: LiveSession, turn: Turn, kind: unknown, update: Json) => boolean
  afterToolUpdate?: (session: LiveSession, turn: Turn, kind: unknown, update: Json) => void
  onPromptStart?: (session: LiveSession) => void
  /** The agent's own record: work runs on in this session, whether or not a turn counts it. */
  hasOpenWork?: (session: LiveSession) => boolean
  /** When the agent last wrote to its own record of this conversation (ms). */
  progressedAt?: (nativeId: string) => Promise<number | undefined>
  useContinuationQuietTimer?: (session: LiveSession) => boolean
  afterContinuationFold?: (session: LiveSession, turn: Turn) => void
  /** At the continuation deadline, the agent's own record: still working waits another round, done ends it as answered. */
  continuationAtDeadline?: (session: LiveSession, turn: Turn) => "working" | "done" | undefined
  onPromptError?: (conn: Connection, session: LiveSession, turn: Turn, error: unknown) => Promise<void>
  afterPromptReturn?: (conn: Connection, session: LiveSession, turn: Turn, result: Json | undefined, cancelGraceMs: number) => Promise<void>
  cleanupTurn?: (turn: Turn) => void
  listLocalCommands?: (cwd: string) => Promise<AgentCommand[] | undefined>
  clearLocalCommandCache?: () => void
  extraPromptUsage?: (result: Json | undefined) => TurnUsage | undefined
  validateTurnResult?: (stopReason: string, turn: Turn, label: string) => void
  listExternalFallback?: (
    conn: Connection,
    caps: Json,
    query: { since: number; limit: number; cwd?: string; signal?: AbortSignal },
  ) => Promise<ExternalSession[] | undefined>
  listExternalWithoutProcess?: (
    query: { since: number; limit: number; cwd?: string; signal?: AbortSignal },
  ) => Promise<ExternalSession[] | undefined>
  readExternalFallback?: (conn: Connection, caps: Json, nativeId: string, cwd: string) => Promise<{ entries: HistoryEntry[] } | undefined>
}

/** Optional per-vendor protocol extension hooks for the standard ACP v1 core engine. */
export type AcpDialect = {
  name: string
  isolateSessionProcess?: boolean
  defaultAskModeIds?: readonly string[]
  schemaGrouper?: SchemaGrouper
  emptyRestoresDefaultCategories?: readonly string[]
  keepDefaultModelInPlace?: boolean
  listPoolName?: "plain" | "discovery"
  nonPoisoningRpcMethods?: readonly string[]
  nativeToolKinds?: Readonly<Record<string, ToolKind>>
  subagentTools?: ReadonlySet<string>
  poolName?(mode: RudderPermissionMode | undefined): "plain" | "approve"
  commandForPool?(poolName: PoolName, command: string[]): string[]
  isDedicatedPool?(poolName: PoolName): boolean
  initializeParams?(): Json
  parseModelMeta?(model: Json): Partial<ModelMeta>
  enrichModel?(model: AgentModel, allModels: readonly { id: string }[], meta: Map<string, ModelMeta>): AgentModel
  /** True when `models.availableModels` uses a different id scheme (e.g. `<model>-<effort>`) and only `configOptions[category="model"]` lists selectable model ids. */
  modelOptionsAuthoritative?: boolean
  /** Rejects or cleans poisoned entries previously persisted in `model_catalog:<agent>`. */
  sanitizeSavedCatalog?(models: AgentModel[]): AgentModel[]
  /** Rewrites legacy/flattened model ids into canonical `{ model, effort }` using the active catalog. */
  normalizeModelSelection?(model: string, effort: string | undefined, catalog: readonly AgentModel[]): NormalizedModelSelection | undefined
  modelAcceptsImages?(model: string, agentReported: boolean): boolean
  isSubagentMeta?(meta: Json): boolean
  classifyMessageChunk?(update: Json, text: string, ctx?: { session?: LiveSession; turn?: Turn }): "normal" | "ignore" | "notice"
  isSilentBannerChunk?(session: LiveSession, text: string, update: Json): boolean
  shouldHideToolCall?(kind: unknown, update: Json): boolean
  nativeToolName?(meta: Json): string
  mergeToolExtra?(raw: Json, update: Json): void
  isToolOpen?(raw: Json): boolean | undefined
  resolveToolKind?(raw: Json, native: string, standardKind: ToolKind): ToolKind
  resolveToolName?(raw: Json, native: string, kind: ToolKind, standardName: string): string
  resolveToolDetail?(raw: Json, standardDetail: string): string
  resolveToolOutput?(raw: Json, standardOutput: string | undefined): string | undefined
  resolveToolExitCode?(raw: Json, standardExitCode: number | undefined): number | undefined
  resolveToolDiffs?(raw: Json, native: string, standardDiffs: ToolDiff[]): ToolDiff[]
  formatToolEvent?(entry: ToolEntry, event: Extract<AgentEvent, { type: "tool" }>, rejected: boolean): Extract<AgentEvent, { type: "tool" }>
  onCancelOpenTool?(turn: Turn, entry: ToolEntry): void
  availableCommand?: (value: unknown) => AgentCommand[]
  createInstance?(host: AcpDialectHost): AcpDialectInstance
}

/** Pure standard ACP v1 dialect with zero vendor quirks. */
export const DEFAULT_ACP_DIALECT: AcpDialect = {
  name: "default",
}
