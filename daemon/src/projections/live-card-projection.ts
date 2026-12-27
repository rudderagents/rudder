import type { DomainEvent, TurnFinishedPushData } from "../events/domain-bus"
import type { LiveTurnEnd } from "../live-activity"
import type { LiveCardNotifier } from "../live-card"
import type { NotifyPolicy } from "../notify-policy"
import type { PushPayload } from "../push"
import type { Store } from "../store"
import type { CoverageLedger } from "./coverage"
import type { NotificationArbiter } from "./notification-arbiter"
import { isEligibleDoneDevice, type PushSender, sealFallbackNotice, sendTurnFinishedForDevice } from "./push-helpers"

export type LiveCardProjectionDeps = {
  card: LiveCardNotifier
  store: Store
  coverage: CoverageLedger
  notifyPolicy: NotifyPolicy
  arbiter: NotificationArbiter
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
  const { card, store, coverage, notifyPolicy, arbiter, push } = deps
  const hasPush = push !== undefined

  return (event) => {
    switch (event.type) {
      case "session.deleted":
        arbiter.forgetSession(event.sessionId)
        card.forget(event.sessionId)
        return
      case "turn.started":
        arbiter.clearDoneMeta(event.sessionId)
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
        arbiter.forgetWait(event.sessionId, event.requestId)
        card.settle(event.sessionId, event.requestId)
        return
      case "permission.requested": {
        const eventId = event.pushPayload.eventId ?? event.requestId
        arbiter.rememberWait(event.sessionId, event.requestId, eventId)
        const send = (deviceKey: string) => {
          push?.(event.pushPayload, { includeDevice: (key) => key === deviceKey })
          const device = store.deviceByKey(deviceKey)
          arbiter.audit({
            eventId,
            sessionId: event.sessionId,
            deviceId: device?.id ?? null,
            deviceKey,
            kind: event.pushPayload.kind,
            channel: "push",
            decision: "push_alert",
            reason: "card_fallback",
          })
        }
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
        const eventId = event.pushPayload.eventId ?? event.requestId
        arbiter.rememberWait(event.sessionId, event.requestId, eventId)
        const send = (deviceKey: string) => {
          push?.(event.pushPayload, { includeDevice: (key) => key === deviceKey })
          const device = store.deviceByKey(deviceKey)
          arbiter.audit({
            eventId,
            sessionId: event.sessionId,
            deviceId: device?.id ?? null,
            deviceKey,
            kind: event.pushPayload.kind,
            channel: "push",
            decision: "push_alert",
            reason: "card_fallback",
          })
        }
        const covered = card.armQuestion(
          event.sessionId,
          { id: event.requestId, questions: event.questions },
          send,
          hasPush ? { prepare: (deviceKey) => sealFallbackNotice(store, deviceKey, event.pushPayload, event.requestId) } : undefined,
        )
        coverage.record(event.seq, covered)
        return
      }
      case "turn.finished": {
        const isSuccessDone = event.push !== undefined && (event.push.outcome === undefined || event.push.outcome === "done")
        if (event.push) {
          arbiter.rememberDone(event.sessionId, {
            eventId: event.push.eventId,
            title: event.push.sessionTitle,
            changes: event.push.changes,
          })
        } else {
          arbiter.clearDoneMeta(event.sessionId)
        }
        if (event.emitLiveIdle) {
          const cardEnd: LiveTurnEnd | undefined = event.cardEnd
            ? hasPush && !isSuccessDone
              ? { ...event.cardEnd, atomicFallback: true }
              : event.cardEnd
            : undefined
          card.status(event.sessionId, "idle", cardEnd && event.changes ? { ...cardEnd, changes: event.changes } : cardEnd)
        }
        if (!hasPush || !event.push || !event.ownsCard) return
        if (isSuccessDone) {
          const covered = card.takeResult(event.sessionId, () => {})
          coverage.record(event.seq, covered)
          return
        }
        const payload = buildTurnEndPushPayload(event.sessionId, event.push)
        const send = (deviceKey?: string) => sendTurnFinishedForDevice(store, notifyPolicy, push, payload, deviceKey, { arbiter })
        const preparedWindowIds = new Map<string, string>()
        const covered = card.takeResult(event.sessionId, send, {
          prepare: (deviceKey) => {
            if (!isEligibleDoneDevice(store, deviceKey)) return null
            const epKey = arbiter.endpointKey(deviceKey)
            const candidateWindowId = preparedWindowIds.get(epKey) ?? notifyPolicy.nextWindowId()
            const planned = notifyPolicy.previewTurnEnded(payload, { stoppedByUser: false, deviceKey: epKey, windowId: candidateWindowId })
            if (!planned) return null
            if (planned.windowId) preparedWindowIds.set(epKey, planned.windowId)
            return sealFallbackNotice(store, deviceKey, planned.payload, planned.collapseId)
          },
          onDelivered: (deviceKey) => {
            const epKey = arbiter.endpointKey(deviceKey)
            const windowId = preparedWindowIds.get(epKey)
            preparedWindowIds.delete(epKey)
            notifyPolicy.turnEnded(payload, { stoppedByUser: false, deviceKey: epKey, windowId })
          },
        })
        coverage.record(event.seq, covered)
      }
    }
  }
}
