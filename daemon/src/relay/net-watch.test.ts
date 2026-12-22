import { afterEach, describe, expect, jest, test } from "bun:test"
import { hasNonTailscaleTunnel, interfaceSnapshot, startNetWatch } from "./net-watch"

afterEach(() => jest.useRealTimers())

describe("net watch", () => {
  test("fires once per change of the interface list and never after stop", () => {
    jest.useFakeTimers()
    const reads = ["a", "a", "b", "b", "a", "c"]
    // The first read seeds the baseline; the rest are ticks.
    const read = () => reads.shift() ?? "c"
    let fired = 0
    const stop = startNetWatch(() => fired++, { intervalMs: 5000, read })
    jest.advanceTimersByTime(5000) // a
    jest.advanceTimersByTime(5000) // b
    jest.advanceTimersByTime(5000) // b
    jest.advanceTimersByTime(5000) // a
    expect(fired).toBe(2)
    stop()
    jest.advanceTimersByTime(20_000)
    expect(fired).toBe(2)
  })

  test("a read that throws leaves the baseline alone and never escapes", () => {
    jest.useFakeTimers()
    const reads: Array<string | Error> = ["a", new Error("boom"), "a", "b"]
    const read = () => {
      const next = reads.shift() ?? "b"
      if (next instanceof Error) throw next
      return next
    }
    let fired = 0
    const stop = startNetWatch(() => fired++, { intervalMs: 5000, read })
    jest.advanceTimersByTime(5000) // throws: unchanged
    jest.advanceTimersByTime(5000) // a: unchanged
    expect(fired).toBe(0)
    jest.advanceTimersByTime(5000) // b: changed
    expect(fired).toBe(1)
    stop()
  })

  test("a failing first read does not throw and the next good read becomes the baseline", () => {
    jest.useFakeTimers()
    const reads: Array<string | Error> = [new Error("boom"), "a", "b"]
    const read = () => {
      const next = reads.shift() ?? "b"
      if (next instanceof Error) throw next
      return next
    }
    let fired = 0
    const stop = startNetWatch(() => fired++, { intervalMs: 5000, read })
    jest.advanceTimersByTime(5000)
    expect(fired).toBe(0)
    jest.advanceTimersByTime(5000)
    expect(fired).toBe(1)
    stop()
  })
})

describe("interface snapshot", () => {
  const v4 = (address: string, internal = false) => ({ address, family: "IPv4", internal }) as never
  const v6 = (address: string) => ({ address, family: "IPv6", internal: false }) as never

  test("IPv6 and link-local churn leaves it unchanged, an IPv4 change alters it", () => {
    const base = { en0: [v4("192.168.1.5"), v6("fe80::1"), v6("2001:db8::1")], lo0: [v4("127.0.0.1", true)], utun4: [v4("198.18.0.1")] }
    const before = interfaceSnapshot(base)
    expect(before).toBe("en0/192.168.1.5,utun4/198.18.0.1")
    expect(interfaceSnapshot({ ...base, en0: [v4("192.168.1.5"), v6("fe80::2"), v6("2001:db8::2"), v4("169.254.7.7")] })).toBe(before)
    expect(interfaceSnapshot({ ...base, en0: [v4("192.168.1.9")] })).not.toBe(before)
    expect(interfaceSnapshot({ en0: base.en0 })).not.toBe(before)
  })

  test("VM, Docker, and macOS transient peer interfaces stay out of the snapshot, and link-local utun churn is ignored", () => {
    const base = { en0: [v4("192.168.1.5")] }
    const before = interfaceSnapshot(base)
    const withVirtualAndLinkLocal = {
      ...base,
      bridge100: [v4("192.168.64.1")],
      vmnet8: [v4("172.16.0.1")],
      docker0: [v4("172.17.0.1")],
      veth1a2b: [v4("172.18.0.1")],
      awdl0: [v4("192.168.99.1")],
      llw0: [v4("192.168.99.2")],
      anpi0: [v4("192.168.99.3")],
      utun9: [v6("fe80::1234:5678")],
    }
    expect(interfaceSnapshot(withVirtualAndLinkLocal)).toBe(before)
  })

  test("hasNonTailscaleTunnel ignores pure Tailscale and link-local tunnels, flags VPN/Fake-IP", () => {
    expect(hasNonTailscaleTunnel({ en0: [v4("192.168.1.5")] })).toBe(false)
    expect(hasNonTailscaleTunnel({ utun7: [v4("100.111.123.125"), v6("fe80::1"), v6("fd7a:115c:a1e0::1234")] })).toBe(false)
    expect(hasNonTailscaleTunnel({ utun4: [v4("198.18.0.1")] })).toBe(true)
    expect(hasNonTailscaleTunnel({ tun0: [v4("10.8.0.2")] })).toBe(true)
    expect(hasNonTailscaleTunnel({ utun9: [v6("fd00::1")] })).toBe(true)
  })
})
