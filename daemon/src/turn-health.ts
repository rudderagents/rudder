import type { TurnActivity } from "./turn-activity"
import type { TurnExecutionIdentity } from "./turn-termination"
export type TurnHealthSnapshot = {
  identity: TurnExecutionIdentity
  lastCheckAt: number
  waiting: boolean
  openTools: number
  openBackground: number
  pendingFinalization: boolean
  terminalStatus?: "completed" | "interrupted" | "failed"
  failedTerminalAt?: number
  transport: "open" | "closed" | "unknown"
  // The agent's own words for the closed transport (its exit line), for the failed turn's reason.
  closeDetail?: string
}
export type TurnHealth = TurnHealthSnapshot & {
  activity: TurnActivity
  worked?: boolean
  resendOnLimit?: boolean
  confirmedResult?: boolean
}
/** Only evidence ends a turn. Silence never does: it is judged apart, in turn-activity.ts, and only shown. */
export function decideTurnHealth(s: TurnHealthSnapshot): "continue" | "finish_terminal" | "fail_transport" {
  if (s.terminalStatus) return s.pendingFinalization ? "continue" : "finish_terminal"
  return s.transport === "closed" ? "fail_transport" : "continue"
}
