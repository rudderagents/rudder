import type { BackgroundTask } from "../types"
import { breakBlocks, isOpen, type LiveSession, type Turn } from "./types"

/** A hold that hears nothing at all this long lets the turn close. Kimi Code's own limit for a background agent is 2 h. */
const HOLD_QUIET_MS = 2 * 60 * 60_000

const carried = new WeakMap<LiveSession, BackgroundTask[]>()
const carriedAt = new WeakMap<LiveSession, number>()

/** The turn ends before its tasks (a new message, a stop): the next one keeps the count. */
export function carryOpen(session: LiveSession, turn: Turn) {
  carried.set(session, turn.background.openTasks())
  carriedAt.set(session, Date.now())
}

/** The tasks an earlier turn left running belong to this one now. */
export function adoptCarried(session: LiveSession, turn: Turn) {
  for (const task of carried.get(session) ?? []) turn.background.start(task.id, task)
  carried.delete(session)
}

/** Tasks an earlier turn left running, with no turn to count them now. */
export function hasCarried(session: LiveSession): boolean {
  return (carried.get(session)?.length ?? 0) > 0
}

/** The same, but a task nobody reported the end of stops counting `HOLD_QUIET_MS` after its turn. */
export function hasRecentCarried(session: LiveSession): boolean {
  return hasCarried(session) && Date.now() - (carriedAt.get(session) ?? 0) < HOLD_QUIET_MS
}

/** A task ended while no turn was there to hear it. */
export function dropCarried(session: LiveSession, id: string) {
  const left = carried.get(session)?.filter((task) => task.id !== id)
  if (left) carried.set(session, left)
}

/**
 * Keeps an answered turn open on its background work until `turn.releaseHold()`, a stop, the process exit or
 * too long without an update: `HOLD_QUIET_MS` with a task open, `followupQuietMs` when the agent owes only its own words
 * about them, never with a card or a tool open. `turn.yieldHold()` closes it early for the user's next message.
 */
export function holdTurn(session: LiveSession, turn: Turn, followupQuietMs: number): Promise<void> {
  const signal = turn.ctx.signal
  // What the answered prompt left open never closes (Kimi's Agent calls).
  const before = new Set(turn.tools.keys())
  // What the agent says from here on is a new message.
  breakBlocks(turn)
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      turn.activity = undefined
      turn.yieldHold = undefined
      resolve()
    }
    turn.releaseHold = finish
    turn.yieldHold = () => {
      carryOpen(session, turn)
      finish()
    }
    turn.activity = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (turn.asking > 0 || [...turn.tools].some(([id, { raw }]) => !before.has(id) && isOpen(raw))) return turn.activity?.()
        turn.inferred = { trigger: "long" }
        finish()
      }, turn.background.open > 0 ? HOLD_QUIET_MS : followupQuietMs)
    }
    turn.activity()
    signal.addEventListener("abort", finish, { once: true })
  })
}

/** The agent has stopped speaking and only its background work is left. */
export function pauseTurn(turn: Turn) {
  if (turn.paused || turn.background.open === 0) return
  turn.paused = true
  turn.background.publish()
}
