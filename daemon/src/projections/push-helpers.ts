import type { NotifyPolicy } from "../notify-policy"
import { SELF_DEVICE_KIND } from "../pair"
import { devicePushPrefs, fitPushPayload, localizeFallbackPayload, type PushDispatch, type PushPayload, sealPushPlaintext } from "../push"
import type { Store } from "../store"
import type { NotificationArbiter } from "./notification-arbiter"

export type PushSender = (payload: PushPayload, options?: PushDispatch) => void

export function isEligibleDoneDevice(store: Store, deviceKey: string): boolean {
  const device = store.deviceByKey(deviceKey)
  return Boolean(device?.push_token && device.kind !== SELF_DEVICE_KIND && devicePushPrefs(device).done !== false)
}

export function sendTurnFinishedForDevice(
  store: Store,
  notifyPolicy: NotifyPolicy,
  push: PushSender,
  payload: PushPayload,
  deviceKey?: string,
  options?: { arbiter?: NotificationArbiter; endpointKey?: string },
): void {
  if (deviceKey !== undefined && !isEligibleDoneDevice(store, deviceKey)) return
  const epKey = options?.endpointKey ?? (deviceKey !== undefined ? (options?.arbiter?.endpointKey(deviceKey) ?? deviceKey) : undefined)
  const planned = notifyPolicy.turnEnded(payload, { stoppedByUser: false, deviceKey: epKey })
  if (!planned) return
  push(planned.payload, {
    collapseId: planned.collapseId,
    ...(deviceKey !== undefined ? { includeDevice: (key) => key === deviceKey } : {}),
  })
  if (options?.arbiter) {
    const device = deviceKey !== undefined ? store.deviceByKey(deviceKey) : null
    options.arbiter.audit({
      eventId: planned.payload.eventId ?? payload.eventId ?? null,
      sessionId: payload.sessionId,
      deviceId: device?.id ?? null,
      endpointKey: epKey ?? "none",
      kind: planned.payload.kind,
      channel: "push",
      decision: planned.sound ? "push_alert" : "push_batch_silent",
      reason: planned.sound ? "ordinary_banner" : "done_window_batch",
    })
  }
}

export function coveredEndpoints(store: Store, covered?: ReadonlySet<string>): Set<string> {
  const endpoints = new Set<string>()
  if (!covered?.size) return endpoints
  for (const key of covered) {
    const endpoint = store.deviceByKey(key)?.push_endpoint
    if (endpoint) endpoints.add(endpoint)
  }
  return endpoints
}

export function sealFallbackNotice(
  store: Store,
  deviceKey: string,
  payload: PushPayload,
  collapseId?: string,
): { ciphertext: string; collapseId?: string } | null {
  const device = store.deviceByKey(deviceKey)
  if (!device?.push_token || device.kind === SELF_DEVICE_KIND) return null
  try {
    const localized = localizeFallbackPayload(payload, device)
    const stamped: PushPayload = { ...localized, sentAt: localized.sentAt ?? Date.now() }
    const ciphertext = sealPushPlaintext(deviceKey, fitPushPayload(stamped))
    const resolvedCollapse =
      collapseId ??
      stamped.permissionId ??
      stamped.questionId ??
      (stamped.kind === "done" ? `done-${stamped.sessionId}` : undefined)
    return resolvedCollapse ? { ciphertext, collapseId: resolvedCollapse } : { ciphertext }
  } catch {
    return null
  }
}

export function pushUncovered(store: Store, push: PushSender, payload: PushPayload, covered?: ReadonlySet<string>): void {
  if (!covered?.size) {
    push(payload)
    return
  }
  const coveredEps = coveredEndpoints(store, covered)
  const includeDevice = (key: string) => {
    if (covered.has(key)) return false
    if (coveredEps.size > 0) {
      const endpoint = store.deviceByKey(key)?.push_endpoint
      if (endpoint && coveredEps.has(endpoint)) return false
    }
    return true
  }
  if (store.listDevices().some((device) => device.push_token && device.kind !== SELF_DEVICE_KIND && includeDevice(device.session_key))) {
    push(payload, { includeDevice })
  }
}
