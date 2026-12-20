/** What the update coordinator may look at before it restarts rudderd: all counts, nothing about content. */
export type IdleSnapshot = {
  runningTurns: number
  /** Already includes pending questions. */
  pendingApprovals: number
  /** Background tasks still `running` across sessions. */
  backgroundTasks: number
  /** 1 when the next scheduled send is due within 10 minutes (overdue included), else 0. */
  scheduledWithin10Min: number
  /** Last accepted `interest.set`, ms epoch; null when no phone has ever declared interest. */
  lastInterestAt: number | null
}

export const SCHEDULE_LOOKAHEAD_MS = 10 * 60_000
export const INTEREST_QUIET_MS = 15 * 60_000

export function isIdle(s: IdleSnapshot): boolean {
  return s.runningTurns === 0 && s.pendingApprovals === 0 && s.backgroundTasks === 0 && s.scheduledWithin10Min === 0
}

/** Idle and nobody has had a chat in front of them for 15 minutes. */
export function isQuiet(s: IdleSnapshot, now: number): boolean {
  return isIdle(s) && (s.lastInterestAt === null || now - s.lastInterestAt >= INTEREST_QUIET_MS)
}
