import type { DomainEvent } from "../events/domain-bus"
import type { NotifyPolicy } from "../notify-policy"
import type { Store } from "../store"
import type { CoverageLedger } from "./coverage"
import { buildTurnEndPushPayload } from "./live-card-projection"
import type { NotificationArbiter } from "./notification-arbiter"
import { type PushSender, sendTurnFinishedForDevice } from "./push-helpers"

export type NotifyProjectionDeps = {
  push: PushSender
  notifyPolicy: NotifyPolicy
  store: Store
  coverage: CoverageLedger
  arbiter: NotificationArbiter
}

export function createNotifyProjection(deps: NotifyProjectionDeps): (event: DomainEvent) => void {
  const { push, notifyPolicy, store, coverage, arbiter } = deps

  return (event) => {
    switch (event.type) {
      case "permission.requested":
      case "question.requested": {
        const covered = coverage.take(event.seq)
        const targets = arbiter.resolveWaitTargets(covered)
        if (targets === "all") {
          push(event.pushPayload)
          return
        }
        if (targets.length === 0) return
        const allowedKeys = new Set(targets.map((device) => device.session_key))
        push(event.pushPayload, { includeDevice: (key) => allowedKeys.has(key) })
        for (const device of targets) {
          arbiter.audit({
            eventId: event.pushPayload.eventId ?? event.requestId,
            sessionId: event.sessionId,
            deviceId: device.id,
            endpointKey: device.push_endpoint ?? device.session_key,
            kind: event.pushPayload.kind,
            channel: "push",
            decision: "push_alert",
            reason: "uncovered_wait",
          })
        }
        return
      }
      case "turn.limit_resumed": {
        push(
          {
            v: 1,
            kind: "resumed",
            resume: "limit",
            sessionId: event.sessionId,
            title: event.title,
            body: "Usage limit reset; continuing where it left off.",
            machine: event.machine,
            ...(event.agent ? { agent: event.agent } : {}),
          },
          { collapseId: `done-${event.sessionId}` },
        )
        return
      }
      case "turn.finished": {
        const covered = coverage.take(event.seq)
        if (!event.push) return
        const payload = buildTurnEndPushPayload(event.sessionId, event.push)
        const targets = arbiter.resolveTurnFinishedTargets(payload, covered)
        for (const target of targets) {
          sendTurnFinishedForDevice(store, notifyPolicy, push, payload, target.deviceKey, {
            arbiter,
            endpointKey: target.endpointKey,
          })
        }
      }
    }
  }
}
