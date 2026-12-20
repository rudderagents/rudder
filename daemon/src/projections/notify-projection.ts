import type { DomainEvent } from "../events/domain-bus"
import type { NotifyPolicy } from "../notify-policy"
import { SELF_DEVICE_KIND } from "../pair"
import { dedupDevicesByEndpoint } from "../push"
import type { Store } from "../store"
import type { CoverageLedger } from "./coverage"
import { buildTurnEndPushPayload } from "./live-card-projection"
import { coveredEndpoints, type PushSender, pushUncovered, sendTurnFinishedForDevice } from "./push-helpers"

export type NotifyProjectionDeps = {
  push: PushSender
  notifyPolicy: NotifyPolicy
  store: Store
  coverage: CoverageLedger
}

export function createNotifyProjection(deps: NotifyProjectionDeps): (event: DomainEvent) => void {
  const { push, notifyPolicy, store, coverage } = deps

  return (event) => {
    switch (event.type) {
      case "permission.requested": {
        const covered = coverage.take(event.seq)
        pushUncovered(store, push, event.pushPayload, covered)
        return
      }
      case "question.requested": {
        const covered = coverage.take(event.seq)
        pushUncovered(store, push, event.pushPayload, covered)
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
        const send = (deviceKey?: string) => sendTurnFinishedForDevice(store, notifyPolicy, push, payload, deviceKey)
        const coveredEps = coveredEndpoints(store, covered)
        const eligible = store.listDevices().filter((device) => device.push_token && device.kind !== SELF_DEVICE_KIND)
        const phones = dedupDevicesByEndpoint(eligible)
        // Keep emitting a logical notice when there is no phone to deliver it to.
        if (eligible.length === 0 && !covered?.size) send()
        for (const phone of phones) {
          if (covered?.has(phone.session_key)) continue
          if (phone.push_endpoint && coveredEps.has(phone.push_endpoint)) continue
          send(phone.session_key)
        }
      }
    }
  }
}
