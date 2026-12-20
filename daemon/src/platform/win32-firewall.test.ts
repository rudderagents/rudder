import { describe, expect, test } from "bun:test"
import type { SyncResult, SyncRunner } from "./run"
import { checkReachability, parseReachability, REACHABILITY_SCRIPT, reachabilityLines } from "./win32-firewall"

const EXE = "C:\\Users\\zysuc\\rudder-bin\\rudder.exe"
const ok = (stdout: string): SyncResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false })

function runner(result: SyncResult): { run: SyncRunner; calls: { argv: string[]; env?: Record<string, string | undefined> }[] } {
  const calls: { argv: string[]; env?: Record<string, string | undefined> }[] = []
  const run: SyncRunner = (argv, options) => {
    calls.push({ argv, env: options?.env })
    return result
  }
  return { calls, run }
}

describe("parseReachability", () => {
  test("clean machine prints nothing", () => {
    const parsed = parseReachability('{"public":[],"block":[]}')
    expect(parsed).toEqual({ publicNetworks: [], blockRules: [] })
    expect(reachabilityLines({ ok: parsed! }, "zh")).toEqual([])
  })

  test("one public profile is an object", () => {
    // ConvertTo-Json writes a lone match as a bare value, not a one-element array.
    const parsed = parseReachability('{"public":"Wi-Fi","block":{"name":"R1","displayName":"rudder.exe"}}')
    expect(parsed).toEqual({ publicNetworks: ["Wi-Fi"], blockRules: [{ name: "R1", displayName: "rudder.exe" }] })
  })

  test("null fields read as empty", () => {
    expect(parseReachability('{"public":null,"block":null}\r\n')).toEqual({ publicNetworks: [], blockRules: [] })
  })

  test("garbage is skipped", () => {
    expect(parseReachability("oops")).toBeNull()
    const { run } = runner(ok("oops"))
    expect(checkReachability(EXE, run)).toHaveProperty("skipped")
  })
})

describe("checkReachability", () => {
  test("passes the exe through env and waits at most 8 s", () => {
    const { run, calls } = runner(ok('{"public":[],"block":[]}'))
    expect(checkReachability(EXE, run)).toEqual({ ok: { publicNetworks: [], blockRules: [] } })
    expect(calls[0]!.argv[0]).toBe("powershell.exe")
    expect(calls[0]!.env?.RUDDER_EXE).toBe(EXE)
    expect(calls[0]!.argv.join(" ")).not.toContain(EXE)
  })

  test("skips on timeout", () => {
    const { run } = runner({ exitCode: null, stdout: "", stderr: "", timedOut: true })
    const result = checkReachability(EXE, run)
    expect(result).toHaveProperty("skipped")
    const lines = reachabilityLines(result, "en")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toStartWith("firewall check skipped")
  })

  test("writes UTF-8 so a localized network name survives", () => {
    // Windows PowerShell 5.1 writes the ANSI code page (GBK on Chinese Windows) to a pipe; 以太网 came back garbled.
    expect(REACHABILITY_SCRIPT).toStartWith("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8")
  })

  test("ignores other programs", () => {
    // Filtering happens in PowerShell; the script must match rudder.exe or the running exe only.
    expect(REACHABILITY_SCRIPT).toContain("\\rudder.exe")
    expect(REACHABILITY_SCRIPT).toContain("$env:RUDDER_EXE")
    expect(REACHABILITY_SCRIPT).toContain("-Action Block")
    expect(REACHABILITY_SCRIPT).toContain("-Direction Inbound")
  })
})

describe("reachabilityLines", () => {
  test("a public network names the network and the fix", () => {
    const zh = reachabilityLines({ ok: { publicNetworks: ["以太网"], blockRules: [] } }, "zh").join("\n")
    expect(zh).toContain("「以太网」")
    expect(zh).toContain("专用网络")
    const en = reachabilityLines({ ok: { publicNetworks: ["Wi-Fi"], blockRules: [] } }, "en").join("\n")
    expect(en).toContain('"Wi-Fi" is Public')
    expect(en).toContain("Private")
  })

  test("quotes rule names", () => {
    const name = "TCP Query User{0A1B}C:\\Users\\张 三's\\rudder.exe"
    const result = { ok: { publicNetworks: [], blockRules: [{ name, displayName: "rudder.exe" }] } }
    const en = reachabilityLines(result, "en").join("\n")
    expect(en).toContain("Administrator PowerShell")
    expect(en).toContain("Remove-NetFirewallRule -Name 'TCP Query User{0A1B}C:\\Users\\张 三''s\\rudder.exe'")
    expect(reachabilityLines(result, "zh").join("\n")).toContain("管理员")
  })

  test("log lines are plain", () => {
    const lines = reachabilityLines({ ok: { publicNetworks: ["Wi-Fi"], blockRules: [{ name: "R1", displayName: "x" }] } }, "en")
    for (const line of lines) expect(line).not.toContain("\x1b")
  })
})
