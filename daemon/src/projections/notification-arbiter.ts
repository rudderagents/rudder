import type { AlertKind } from "../live-card/model"
import type { NotifyPolicy } from "../notify-policy"
import { SELF_DEVICE_KIND } from "../pair"
import { dedupDevicesByEndpoint, type PushChanges, type PushPayload } from "../push"
import { type AuditDecision, type DeviceRow, hashEndpointKey, type NotificationAuditInput, type Store } from "../store"
import { coveredEndpoints } from "./push-helpers"

const MAX_META_ENTRIES = 500

export type CardDeliveryNotice = {
  deviceKey: string
  sessionId: string
  requestId?: string
  eventId?: string
  kind: AlertKind
  deliveryId?: string
  via: "liveactivity" | "fallback" | "fallback_resolve"
  outcome: "alert" | "live_dedup" | "failed"
  gatewayStatus: string
  reason?: string
}

export type CardAbsorbNotice = {
  deviceKey: string
  sessionId: string
  requestId?: string
  eventId?: string
  kind: AlertKind
  reason: string
}

export type TurnFinishedTarget = {
  deviceKey?: string
  endpointKey: string
}

export type CardDeliverabilityView = {
  hasDeliverableCard(deviceKey: string): boolean
}

type DoneMeta = {
  eventId?: string
  title: string
  changes?: PushChanges
}

/**
 * Single routing and audit authority coordinating Live Card alerts, ordinary push banners,
 * shared per-endpoint 2-minute `done` cooldown windows, and Watch companion `done` suppression.
 */
export class NotificationArbiter {
  private readonly store: Store
  private readonly notifyPolicy: NotifyPolicy
  private readonly log: (line: string) => void
  private card: CardDeliverabilityView | undefined
  private readonly doneMetaBySession = new Map<string, DoneMeta>()
  private readonly waitEventByRequest = new Map<string, string>()

  constructor(options: {
    store: Store
    notifyPolicy: NotifyPolicy
    card?: CardDeliverabilityView
    log?: (line: string) => void
  }) {
    this.store = options.store
    this.notifyPolicy = options.notifyPolicy
    this.card = options.card
    this.log = options.log ?? ((line) => console.warn(`${new Date().toISOString()} ${line}`))
  }

  attachCard(card: CardDeliverabilityView): void {
    this.card = card
  }

  endpointKey(deviceKey: string): string {
    return this.store.deviceByKey(deviceKey)?.push_endpoint ?? deviceKey
  }

  private setBounded<V>(map: Map<string, V>, key: string, value: V): void {
    if (map.has(key)) map.delete(key)
    map.set(key, value)
    while (map.size > MAX_META_ENTRIES) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  rememberDone(sessionId: string, meta: DoneMeta): void {
    this.setBounded(this.doneMetaBySession, sessionId, meta)
  }

  clearDoneMeta(sessionId: string): void {
    this.doneMetaBySession.delete(sessionId)
  }

  rememberWait(sessionId: string, requestId: string, eventId: string): void {
    this.setBounded(this.waitEventByRequest, `${sessionId}:${requestId}`, eventId)
  }

  forgetWait(sessionId: string, requestId: string): void {
    this.waitEventByRequest.delete(`${sessionId}:${requestId}`)
  }

  forgetSession(sessionId: string): void {
    this.doneMetaBySession.delete(sessionId)
    const prefix = `${sessionId}:`
    for (const key of this.waitEventByRequest.keys()) {
      if (key.startsWith(prefix)) this.waitEventByRequest.delete(key)
    }
  }

  audit(input: Omit<NotificationAuditInput, "endpointKey"> & { endpointKey?: string; deviceKey?: string }): { id: number; duplicateAudible: boolean } {
    const endpointKey = input.endpointKey ?? (input.deviceKey ? this.endpointKey(input.deviceKey) : "none")
    const result = this.store.notificationAudit.record({
      ...input,
      endpointKey,
    })
    if (result.duplicateAudible) {
      this.log(
        `notification-arbiter: duplicate audible event=${input.eventId ?? "?"} endpoint=${hashEndpointKey(endpointKey)} kind=${input.kind} decision=${input.decision} channel=${input.channel}`,
      )
    }
    return result
  }

  shouldMuteDoneAlert(deviceKey: string, sessionId: string): boolean {
    return this.notifyPolicy.hasRecentOtherDone(this.endpointKey(deviceKey), sessionId)
  }

  private eventIdFor(sessionId: string, kind: AlertKind, requestId?: string): string | null {
    if (requestId) {
      const waitEvent = this.waitEventByRequest.get(`${sessionId}:${requestId}`)
      if (waitEvent) return waitEvent
    }
    if (kind === "done" || kind === "failed") {
      return this.doneMetaBySession.get(sessionId)?.eventId ?? null
    }
    return requestId ?? null
  }

  resolveEventId(info: { sessionId: string; requestId?: string; kind: AlertKind }): string | null {
    return this.eventIdFor(info.sessionId, info.kind, info.requestId)
  }

  recordCardNoticeAbsorbed(info: CardAbsorbNotice): void {
    const device = this.store.deviceByKey(info.deviceKey)
    const endpointKey = device?.push_endpoint ?? info.deviceKey
    const decision: AuditDecision =
      info.reason === "done_silent"
        ? "live_silent"
        : info.reason === "done_cooldown_active"
          ? "absorbed_done_cooldown"
          : "absorbed_card_done"
    this.audit({
      eventId: info.eventId ?? this.eventIdFor(info.sessionId, info.kind, info.requestId),
      sessionId: info.sessionId,
      deviceId: device?.id ?? null,
      endpointKey,
      kind: info.kind,
      channel: "liveactivity",
      decision,
      reason: info.reason,
    })
  }

  recordCardAlertDelivered(info: CardDeliveryNotice): void {
    const device = this.store.deviceByKey(info.deviceKey)
    const endpointKey = device?.push_endpoint ?? info.deviceKey
    if (
      info.kind === "done" &&
      info.via === "liveactivity" &&
      (info.outcome === "alert" || info.gatewayStatus === "timeout_delegated")
    ) {
      const meta = this.doneMetaBySession.get(info.sessionId)
      this.notifyPolicy.recordAudibleDone(endpointKey, info.sessionId, meta?.title ?? "", meta?.changes)
    }
    let decision: AuditDecision
    let channel: string
    if (info.via === "liveactivity") {
      decision =
        info.outcome === "alert"
          ? "live_alert"
          : info.gatewayStatus === "timeout_delegated"
            ? "live_timeout_delegated"
            : "live_silent"
      channel = "liveactivity"
    } else if (info.via === "fallback") {
      decision = info.outcome === "alert" ? "fallback_alert" : "fallback_resolve_failed"
      channel = "fallback"
    } else {
      channel = "fallback_resolve"
      decision =
        info.outcome === "alert"
          ? "fallback_resolved_alert"
          : info.outcome === "live_dedup"
            ? "fallback_resolved_live"
            : "fallback_resolve_failed"
    }
    this.audit({
      eventId: info.eventId ?? this.eventIdFor(info.sessionId, info.kind, info.requestId),
      sessionId: info.sessionId,
      deviceId: device?.id ?? null,
      endpointKey,
      kind: info.kind,
      channel,
      decision,
      reason: info.reason ?? info.gatewayStatus,
      deliveryId: info.deliveryId ?? null,
      gatewayStatus: info.gatewayStatus,
    })
  }

  /**
   * Resolves ordinary banner targets for `turn.finished`.
   * Successful `done` / `doneBatch` turns are silent on all devices; only `failed` turns produce banners.
   */
  resolveTurnFinishedTargets(payload: PushPayload, covered?: ReadonlySet<string>): TurnFinishedTarget[] {
    const coveredEps = coveredEndpoints(this.store, covered)
    const eligible = this.store.listDevices().filter((device) => device.push_token && device.kind !== SELF_DEVICE_KIND)
    const deduped = dedupDevicesByEndpoint(eligible)
    const isSuccessDone = payload.outcome === undefined || payload.outcome === "done"
    if (isSuccessDone) {
      for (const device of deduped) {
        const endpointKey = device.push_endpoint ?? device.session_key
        if (covered?.has(device.session_key)) continue
        if (device.push_endpoint && coveredEps.has(device.push_endpoint)) continue
        if (device.kind === "watch") {
          this.audit({
            eventId: payload.eventId ?? null,
            sessionId: payload.sessionId,
            deviceId: device.id,
            endpointKey,
            kind: payload.kind,
            channel: "push",
            decision: "absorbed_watch_done",
            reason: "done_silent",
          })
        } else if ((device.kind ?? "phone") === "phone" && this.card?.hasDeliverableCard(device.session_key) === true) {
          this.audit({
            eventId: payload.eventId ?? null,
            sessionId: payload.sessionId,
            deviceId: device.id,
            endpointKey,
            kind: payload.kind,
            channel: "liveactivity",
            decision: "absorbed_card_done",
            reason: "card_active_absorbs_done",
          })
        } else {
          this.audit({
            eventId: payload.eventId ?? null,
            sessionId: payload.sessionId,
            deviceId: device.id,
            endpointKey,
            kind: payload.kind,
            channel: "push",
            decision: "suppressed_done_silent",
            reason: "done_silent",
          })
        }
      }
      return []
    }
    if (eligible.length === 0 && !covered?.size) {
      return [{ deviceKey: undefined, endpointKey: "none" }]
    }
    const targets: TurnFinishedTarget[] = []
    for (const device of deduped) {
      const endpointKey = device.push_endpoint ?? device.session_key
      if (covered?.has(device.session_key)) continue
      if (device.push_endpoint && coveredEps.has(device.push_endpoint)) continue
      targets.push({ deviceKey: device.session_key, endpointKey })
    }
    return targets
  }

  /**
   * Resolves ordinary banner targets for `permission.requested` and `question.requested`.
   * Preserves Watch alerts and any concurrent wait not held by the phone's Live Card.
   */
  resolveWaitTargets(covered?: ReadonlySet<string>): "all" | DeviceRow[] {
    const eligible = this.store.listDevices().filter((device) => device.push_token && device.kind !== SELF_DEVICE_KIND)
    if (eligible.length === 0 && !covered?.size) return "all"
    const coveredEps = coveredEndpoints(this.store, covered)
    const deduped = dedupDevicesByEndpoint(eligible)
    if (!covered?.size) return deduped
    return deduped.filter((device) => {
      if (covered.has(device.session_key)) return false
      if (device.push_endpoint && coveredEps.has(device.push_endpoint)) return false
      return true
    })
  }
}
