import type { DomainEvent, TurnFinishedPushData } from "../events/domain-bus"
import type { LiveTurnEnd } from "../live-activity"
import type { LiveCardNotifier } from "../live-card"
import type { NotifyPolicy } from "../notify-policy"
import type { PushPayload } from "../push"
import type { Store } from "../store"
import type { CoverageLedger } from "./coverage"
import { isEligibleDoneDevice, type PushSender, sealFallbackNotice, sendTurnFinishedForDevice } from "./push-helpers"

export type LiveCardProjectionDeps = {
  card: LiveCardNotifier
  store: Store
  coverage: CoverageLedger
  notifyPolicy: NotifyPolicy
  push?: PushSender
}

export function buildTurnEndPushPayload(sessionId: string, data: TurnFinishedPushData): PushPayload {
  return {
    v: 1,
    kind: "done",
    sessionId,
    eventId: data.eventId,
    title: data.sessionTitle,
    body: data.body,
    machine: data.machine,
    ...(data.agent ? { agent: data.agent } : {}),
    outcome: data.outcome,
    ...(data.firstPrompt ? { firstPrompt: data.firstPrompt } : {}),
    changes: data.changes,
    ...(data.reason ? { reason: data.reason } : {}),
    ...(data.copy ? { copy: data.copy } : {}),
  }
}

export function createLiveCardProjection(deps: LiveCardProjectionDeps): (event: DomainEvent) => void {
  const { card, store, coverage, notifyPolicy, push } = deps
  const hasPush = push !== undefined

  return (event) => {
    switch (event.type) {
      case "session.deleted":
        card.forget(event.sessionId)
        return
      case "turn.started":
        card.turnStarted(event.sessionId, event.promptText, ...(event.continuation ? [{ continuation: true }] : []))
        return
      case "turn.status":
        card.status(event.sessionId, event.status, event.end && event.changes ? { ...event.end, changes: event.changes } : event.end)
        return
      case "turn.tool":
        card.tool(event.sessionId, event.tool)
        return
      case "turn.plan":
        card.plan(event.sessionId, event.entries)
        return
      case "turn.background":
        card.background(event.sessionId, event.open)
        return
      case "turn.stalled":
        card.stalled(event.sessionId, event.stalled)
        return
      case "interaction.settled":
        card.settle(event.sessionId, event.requestId)
        return
      case "permission.requested": {
        const send = (deviceKey: string) => push?.(event.pushPayload, { includeDevice: (key) => key === deviceKey })
        const covered = card.armPermission(
          event.sessionId,
          { id: event.requestId, tool: event.tool, detail: event.detail, kind: event.kind },
          send,
          event.cardMayCarry
            ? hasPush
              ? { fallback: { prepare: (deviceKey) => sealFallbackNotice(store, deviceKey, event.pushPayload, event.requestId) } }
              : {}
            : { viewOnly: true },
        )
        coverage.record(event.seq, covered)
        return
      }
      case "question.requested": {
        const covered = card.armQuestion(
          event.sessionId,
          { id: event.requestId, questions: event.questions },
          (deviceKey) => push?.(event.pushPayload, { includeDevice: (key) => key === deviceKey }),
          hasPush ? { prepare: (deviceKey) => sealFallbackNotice(store, deviceKey, event.pushPayload, event.requestId) } : undefined,
        )
        coverage.record(event.seq, covered)
        return
      }
      case "turn.finished": {
        if (event.emitLiveIdle) {
          const cardEnd: LiveTurnEnd | undefined = event.cardEnd
            ? hasPush
              ? { ...event.cardEnd, atomicFallback: true }
              : event.cardEnd
            : undefined
          card.status(event.sessionId, "idle", cardEnd && event.changes ? { ...cardEnd, changes: event.changes } : cardEnd)
        }
        if (!hasPush || !event.push || !event.ownsCard) return
        const payload = buildTurnEndPushPayload(event.sessionId, event.push)
        const send = (deviceKey?: string) => sendTurnFinishedForDevice(store, notifyPolicy, push, payload, deviceKey)
        const preparedWindowIds = new Map<string, string>()
        const covered = card.takeResult(event.sessionId, send, {
          prepare: (deviceKey) => {
            if (!isEligibleDoneDevice(store, deviceKey)) return null
            const candidateWindowId = preparedWindowIds.get(deviceKey) ?? notifyPolicy.nextWindowId()
            const planned = notifyPolicy.previewTurnEnded(payload, { stoppedByUser: false, deviceKey, windowId: candidateWindowId })
            if (!planned) return null
            if (planned.windowId) preparedWindowIds.set(deviceKey, planned.windowId)
            return sealFallbackNotice(store, deviceKey, planned.payload, planned.collapseId)
          },
          onDelivered: (deviceKey) => {
            const windowId = preparedWindowIds.get(deviceKey)
            preparedWindowIds.delete(deviceKey)
            notifyPolicy.turnEnded(payload, { stoppedByUser: false, deviceKey, windowId })
          },
        })
        coverage.record(event.seq, covered)
      }
    }
  }
}
