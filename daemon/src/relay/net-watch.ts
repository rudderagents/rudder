import { type NetworkInterfaceInfo, networkInterfaces } from "node:os"

/**
 * The computer's non-internal IPv4 addresses, sorted and joined. IPv6 (privacy addresses rotate on their own) and
 * link-local 169.254/16 / fe80::/10 churn without the route changing, so they stay out; tun/utun with routable
 * addresses stay in so VPN/proxy interfaces coming up or down trigger a real route change, while pure link-local
 * utun* churn is ignored. VM, Docker, and macOS peer-to-peer transient interfaces stay out too.
 */
const VIRTUAL_INTERFACE = /^(bridge|vmnet|docker|veth|awdl|llw|anpi)/
const LINK_LOCAL_V6 = /^fe[89ab][0-9a-f]:/i
const TUNNEL_INTERFACE = /^(utun|tun|tap|ppp|ipsec|wg)/i
const TAILSCALE_ULA_V6 = /^fd7a:115c:a1e0:/i

function isTailscaleIpv4(address: string): boolean {
  const parts = address.split(".")
  if (parts.length !== 4) return false
  const a = Number(parts[0])
  const b = Number(parts[1])
  return a === 100 && b >= 64 && b <= 127
}

/**
 * True when any non-internal tunnel interface carries a non-Tailscale routable address (or Fake-IP 198.18.0.0/15).
 * Called once at startup and inside the `net-watch` callback only — never on the RPC hot path.
 */
export function hasNonTailscaleTunnel(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): boolean {
  for (const [name, infos] of Object.entries(interfaces)) {
    if (!TUNNEL_INTERFACE.test(name)) continue
    for (const info of infos ?? []) {
      if (info.internal) continue
      if (info.family === "IPv4") {
        if (info.address.startsWith("169.254.")) continue
        if (isTailscaleIpv4(info.address)) continue
        return true
      }
      if (info.family === "IPv6") {
        if (LINK_LOCAL_V6.test(info.address)) continue
        if (TAILSCALE_ULA_V6.test(info.address)) continue
        return true
      }
    }
  }
  return false
}

export type NetWatchReason = "interface" | "wake"

/** Wall-vs-monotonic clock drift (ms) above which an unchanged-IP tick is treated as a macOS sleep/wake jump. */
export const DEFAULT_SLEEP_JUMP_MS = 15_000

export function interfaceSnapshot(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string {
  const addresses: string[] = []
  const ipv6Fallback: string[] = []
  for (const [name, infos] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE.test(name)) continue
    for (const info of infos ?? []) {
      if (info.internal) continue
      if (info.family === "IPv4" && !info.address.startsWith("169.254.")) {
        addresses.push(`${name}/${info.address}`)
      } else if (info.family === "IPv6" && !LINK_LOCAL_V6.test(info.address)) {
        ipv6Fallback.push(`${name}/${info.address}`)
      }
    }
  }
  return (addresses.length > 0 ? addresses : ipv6Fallback).sort().join(",")
}

export type NetWatchOptions = {
  intervalMs?: number
  read?: () => string
  sleepJumpMs?: number
  wallNow?: () => number
  monotonicNow?: () => number
}

export type NetWatchHandle = (() => void) & {
  setIntervalMs(intervalMs: number): void
}

/**
 * Polls the interface list and calls `onChange` when it differs from the last poll (Wi-Fi change, VPN or proxy
 * adapter up or down) or when wall-clock vs monotonic-clock drift indicates a system sleep/wake even if the IP
 * stayed the same. Relay links use it to probe or redial at once instead of waiting out the silence window.
 * Returns the stop function (with an optional `.setIntervalMs(...)` cadence adjuster).
 */
export function startNetWatch(
  onChange: (reason: NetWatchReason) => void,
  options: NetWatchOptions = {},
): NetWatchHandle {
  let intervalMs = Math.max(1, options.intervalMs ?? 5000)
  const sleepJumpMs = options.sleepJumpMs ?? DEFAULT_SLEEP_JUMP_MS
  const read = options.read ?? (() => interfaceSnapshot(networkInterfaces()))
  const wallNow = options.wallNow ?? (() => Date.now())
  const monotonicNow = options.monotonicNow ?? (() => Math.floor(performance.now()))
  // A failing read is treated as "no change" and keeps the previous baseline; it must never escape the timer.
  const safeRead = (): string | null => {
    try {
      return read()
    } catch {
      return null
    }
  }
  let last = safeRead()
  let lastWall = wallNow()
  let lastMono = monotonicNow()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let armedDelayMs = intervalMs

  const schedule = (delayMs: number) => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    armedDelayMs = Math.max(1, delayMs)
    timer = setTimeout(() => {
      timer = null
      if (stopped) return
      const expectedDelayMs = armedDelayMs
      const nowWall = wallNow()
      const nowMono = monotonicNow()
      const wallDelta = nowWall - lastWall
      const monoDelta = nowMono - lastMono
      lastWall = nowWall
      lastMono = nowMono
      const woke = Math.abs(wallDelta - monoDelta) > sleepJumpMs || monoDelta > expectedDelayMs + sleepJumpMs

      const now = safeRead()
      const interfaceChanged = now !== null && last !== null && now !== last
      if (now !== null) last = now

      if (woke) {
        onChange("wake")
      } else if (interfaceChanged) {
        onChange("interface")
      }
      schedule(intervalMs)
    }, armedDelayMs)
    timer.unref?.()
  }

  schedule(intervalMs)

  const stop = (() => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
  }) as NetWatchHandle
  stop.setIntervalMs = (nextMs: number) => {
    const normalized = Math.max(1, nextMs)
    if (stopped || normalized === intervalMs) return
    intervalMs = normalized
    const elapsed = Math.max(0, monotonicNow() - lastMono)
    schedule(Math.max(1, intervalMs - elapsed))
  }
  return stop
}
