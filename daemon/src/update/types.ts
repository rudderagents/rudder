export type UpdateLevel = "normal" | "important" | "critical"
export type ChannelKind = "homebrew" | "app-managed" | "launcher" | "unmanaged"
export type Phase =
  | "idle"
  | "available"
  | "waitingIdle"
  | "draining"
  | "applying"
  | "restarting"
  | "verifying"
  | "done"
  | "failed"
export type BlockReason =
  | "control"
  | "halted"
  | "autoOff"
  | "unmanaged"
  | "notInRollout"
  | "failedTwice"
  | "schemaEpoch"
  | "windowsOff"
/** Sticky copy of manifest.control. */
export type ControlState = { autoUpdateEnabled: boolean }
export type FailureRecord = { version: string; attempts: number; reason: string; at: number; crashTimes?: number[] }
export type RolledBack = { from: string; at: number }
export type LastUpdate = { from: string; to: string; at: number }
/** Newest version this machine has seen and its level; `rudder status` reads it without asking the network. */
export type AvailableUpdate = { version: string; level: UpdateLevel }
export type PushRecord = { version: string; sent: number; firstAt: number }
export type UpdateState = {
  installId: string
  maxSerial: number
  control: ControlState
  halted: Record<string, boolean>
  auto: boolean
  failures: FailureRecord[]
  pushes: PushRecord[]
  lastUpdate: LastUpdate | null
  /** Set when a launcher rollback put this older version back; cleared once an update lands. */
  rolledBack: RolledBack | null
  available: AvailableUpdate | null
  lastCheckAt: number
  lastCheckOk: boolean
  backoffStep: number
}
export type JournalEntry = {
  target: string
  from: string
  stage: "applying" | "restarting"
  startedAt: number
  attempt: number
  crashes: number[]
}
export type UpdateStatus = {
  current: string
  channel: ChannelKind
  phase: Phase
  target: string | null
  level: UpdateLevel | null
  summary: Record<string, string> | null
  auto: boolean
  blockedBy: BlockReason | null
  canApply: boolean
  cannotApplyReason: string | null
  manualCommand: string | null
  waitingFor: "idle" | "quiet" | null
  manualPending: boolean
  lastUpdate: LastUpdate | null
  lastFailure: FailureRecord | null
  rolledBackFrom?: string | null
}
