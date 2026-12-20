// Two ways Windows hides rudder from the phone without saying so: the network profile is Public, or
// a dismissed firewall prompt left an inbound Block rule for rudder.exe that outranks every Allow rule. One PowerShell
// call reads both; the result only adds lines to the banner and `rudder status`, so a slow or failed check never stops
// the daemon.
import type { TerminalLocale } from "../qr"
import { describeFailure, powershellArgv, runSync, type SyncRunner } from "./run"

export type BlockRule = { name: string; displayName: string }
export type Reachability = { publicNetworks: string[]; blockRules: BlockRule[] }
export type ReachabilityCheck = { ok: Reachability } | { skipped: string }

const TIMEOUT_MS = 8_000

/** The running exe comes in through `$env:RUDDER_EXE`, so a path with quotes never becomes script text. */
export const REACHABILITY_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$ErrorActionPreference = 'Stop'",
  // The NetSecurity module's first load writes progress records (CLIXML on stderr over SSH and in the task log).
  "$ProgressPreference = 'SilentlyContinue'",
  "$exe = $env:RUDDER_EXE",
  "$public = @(Get-NetConnectionProfile | Where-Object NetworkCategory -eq 'Public' | ForEach-Object InterfaceAlias)",
  "$block = @(Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True -ErrorAction SilentlyContinue | Where-Object {",
  "  $p = ($_ | Get-NetFirewallApplicationFilter).Program",
  "  $p -and ($p -like '*\\rudder.exe' -or $p -eq $exe)",
  "} | ForEach-Object { [pscustomobject]@{ name = $_.Name; displayName = $_.DisplayName } })",
  "[pscustomobject]@{ public = $public; block = $block } | ConvertTo-Json -Compress -Depth 3",
].join("\n")

/** ConvertTo-Json writes a lone match as a bare value and no match as null; both become arrays here. */
function list<T>(value: unknown): T[] {
  if (value === null || value === undefined) return []
  return (Array.isArray(value) ? value : [value]) as T[]
}

export function parseReachability(stdout: string): Reachability | null {
  let raw: unknown
  try {
    raw = JSON.parse(stdout.trim())
  } catch {
    return null
  }
  if (typeof raw !== "object" || raw === null) return null
  const record = raw as { public?: unknown; block?: unknown }
  const publicNetworks = list<unknown>(record.public).filter((alias): alias is string => typeof alias === "string")
  const blockRules = list<unknown>(record.block).flatMap((rule) => {
    const { name, displayName } = (rule ?? {}) as { name?: unknown; displayName?: unknown }
    return typeof name === "string" ? [{ name, displayName: typeof displayName === "string" ? displayName : name }] : []
  })
  return { publicNetworks, blockRules }
}

export function checkReachability(exePath: string, run: SyncRunner = runSync): ReachabilityCheck {
  const argv = powershellArgv(REACHABILITY_SCRIPT)
  const result = run(argv, { timeoutMs: TIMEOUT_MS, env: { ...process.env, RUDDER_EXE: exePath } })
  if (result.timedOut || result.exitCode !== 0) return { skipped: describeFailure(argv, result) }
  const parsed = parseReachability(result.stdout)
  return parsed ? { ok: parsed } : { skipped: `unreadable answer: ${result.stdout.trim().slice(0, 200) || "no output"}` }
}

/** A PowerShell single-quoted literal: only `'` needs escaping, by doubling it. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/** Empty when nothing is wrong. The caller selects English for logs. */
export function reachabilityLines(check: ReachabilityCheck, locale: TerminalLocale): string[] {
  if ("skipped" in check) {
    if (locale === "zh-Hant") return [`已略過防火牆檢查：${check.skipped}`]
    if (locale === "zh") return [`已跳过防火墙检查：${check.skipped}`]
    return [`firewall check skipped: ${check.skipped}`]
  }
  const zh = locale === "zh"
  const hant = locale === "zh-Hant"
  const lines = check.ok.publicNetworks.map((alias) =>
    hant
      ? `這部電腦的網路「${alias}」目前是公用網路，手機無法連線。請在「設定 › 網路和網際網路」選取此網路，將網路設定檔類型改為「私人網路」。`
      : zh
      ? `此电脑的网络「${alias}」当前为公用网络，手机无法连接。请在「设置 › 网络和 Internet」中选择此网络，将网络配置文件类型更改为「专用网络」。`
      : `Network "${alias}" is Public, so the phone cannot reach this PC: Settings › Network & internet › this network › Network profile type › Private.`,
  )
  if (check.ok.blockRules.length > 0) {
    lines.push(
      hant
        ? "Windows 防火牆有規則封鎖 rudder。請在以系統管理員身分開啟的 PowerShell 執行："
        : zh
        ? "Windows 防火墙中存在阻止 rudder 的规则。请以管理员身份打开 PowerShell 并运行："
        : "A Windows Firewall rule is blocking rudder. In an Administrator PowerShell, run:",
    )
    for (const rule of check.ok.blockRules) lines.push(`  Remove-NetFirewallRule -Name ${quoted(rule.name)}`)
  }
  return lines
}
