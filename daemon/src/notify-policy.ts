import {
  createNotifyPolicyFsmState,
  DONE_WINDOW_MS,
  hasRecentOtherDoneInWindow,
  type NotifyPolicyFsmState,
  type PlannedPush,
  previewNotifyPolicyTurnEnded,
  recordNotifyPolicyAudibleDone,
  stepNotifyPolicyTurnEnded,
} from "./notify-policy-fsm"
import type { PushChanges, PushPayload } from "./push"

export { DONE_WINDOW_MS, type PlannedPush }

/**
 * When rudderd notifies and how many. Permission and question
 * notices are not planned here: they always go out, or go to a Live Activity that can carry them.
 *
 * Finished turns: the first `done` of a window goes out as it is, with sound, under `done-w-<window>`. Every later
 * one in the same window becomes a `doneBatch` under the same collapse id, replacing the notice, so the phone rings
 * once. The window starts at the first and does not slide. A failure is never folded in: it needs its reason.
 */
export class NotifyPolicy {
  private readonly fsm: NotifyPolicyFsmState = createNotifyPolicyFsmState()
  private readonly windowMs: number
  private readonly now: () => number
  private readonly newId: () => string

  constructor(options: { windowMs?: number; now?: () => number; newId?: () => string } = {}) {
    this.windowMs = options.windowMs ?? DONE_WINDOW_MS
    this.now = options.now ?? Date.now
    this.newId = options.newId ?? (() => crypto.randomUUID().slice(0, 8))
  }

  nextWindowId(): string {
    return this.newId()
  }

  /**
   * A turn ended with `payload` (kind `done`). Null: no notice — the user stopped it on the phone. An agent that
   * exited or went silent is not the user's stop and arrives here as `failed`.
   */
  turnEnded(payload: PushPayload, how: { stoppedByUser: boolean; deviceKey?: string; windowId?: string }): PlannedPush | null {
    return stepNotifyPolicyTurnEnded(
      this.fsm,
      this.windowMs,
      { payload, stoppedByUser: how.stoppedByUser, deviceKey: how.deviceKey, windowId: how.windowId, nowMs: this.now() },
      this.newId,
    )
  }

  /**
   * Computes the push payload and collapseId for `turnEnded` without mutating any batch window.
   * Used when pre-sealing an atomic Live Activity fallback so an un-triggered fallback does not pollute future batches.
   */
  previewTurnEnded(payload: PushPayload, how: { stoppedByUser: boolean; deviceKey?: string; windowId?: string }): PlannedPush | null {
    return previewNotifyPolicyTurnEnded(this.fsm, this.windowMs, {
      payload,
      stoppedByUser: how.stoppedByUser,
      deviceKey: how.deviceKey,
      windowId: how.windowId,
      nowMs: this.now(),
    })
  }

  /** Records an audible `done` delivered via Live Card into the shared endpoint window. */
  recordAudibleDone(endpointKey: string, sessionId: string, title = "", changes?: PushChanges): void {
    recordNotifyPolicyAudibleDone(
      this.fsm,
      this.windowMs,
      { endpointKey, sessionId, title, changes, nowMs: this.now() },
      this.newId,
    )
  }

  /** Whether another session already rang a `done` on `endpointKey` inside the active 2-minute window. */
  hasRecentOtherDone(endpointKey: string, sessionId: string): boolean {
    return hasRecentOtherDoneInWindow(this.fsm, this.windowMs, endpointKey, sessionId, this.now())
  }
}
