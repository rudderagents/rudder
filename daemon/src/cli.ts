import { dirname, join, resolve } from "node:path"
import { collectAgentDiagnostics, collectProcessHealth } from "./adapter/diagnostics"
import { createAdapterRegistry } from "./adapter"
import { existsSync, lstatSync, rmSync } from "node:fs"
import { approvalRequired, writeApprovalRequired } from "./account/approval"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, readAccountId } from "./account/claim"
import { CACHE_KEY } from "./account/device-list"
import { AccountClaimError, currentMembership, leaveAccount, type Membership } from "./account/computer-claim"
import { ACCOUNT_API, APP_VERSION, DAEMON_HOST, DAEMON_PORT, DATA_DIR, DB_PATH, relayBases, relaySetting, TLS_ENABLED } from "./config"
import { readRelayMode, writeRelayMode } from "./relay/mode"
import {
  commandName,
  currentProgram,
  DEFAULT_LABEL,
  daemonOrigin,
  parseServiceArgs,
  probeHealth,
  runService,
  type ServiceCommand,
  UsageError,
} from "./launchd"
import {
  DeviceMatchError,
  describeDevices,
  type LocalAnswer,
  LocalChannelError,
  type LocalDevice,
  EVENTS_REQUEST_TIMEOUT_MS,
  localRequest,
  localSocketPath,
  matchDevice,
} from "./local"
import { isWindows } from "./platform"
import { defaultTaskContext, runTaskCommand } from "./platform/win32-service"
import { needsQrImage, qrImageLine, showQrImage } from "./platform/win32-qr-image"
import { attach, terminalRun } from "./handoff/attach-cli"
import { type PairEvent, printableName } from "./pair-events"
import { cleanDeviceName } from "./pair"
import { clockTime, loginBanner, PairEventPrinter, pairBanner, style, supportsServiceCommands, type TerminalLocale, terminalLocale } from "./qr"
import { Store, type DuplicateAudibleRow, type NotificationAuditRow } from "./store"
import { SUPPORTED_LAUNCHER_ABI } from "./update/launcher-env"

const serviceFallback = {
  en: "For background operation on Linux, configure your own systemd service.",
  zh: "如果要在 Linux 后台运行，请自行配置 systemd 服务。",
  "zh-Hant": "若要在 Linux 背景執行，請自行設定 systemd 服務。",
} satisfies Record<TerminalLocale, string>

function serviceUsage(platform: NodeJS.Platform, locale: TerminalLocale): string {
  if (!supportsServiceCommands(platform)) return ""
  const windows = isWindows(platform)
  const service = windows ? 'Scheduled Task "Rudder"' : "LaunchAgent"
  const file = windows ? "task" : "plist"
  const statusCommand = windows ? "status              " : "status [--json]     "
  const jsonHelp = {
    en: "                      --json prints one line: running, version, owner (none, cli or app), dataDir, port",
    zh: "                      --json 输出单行：running、version、owner（none、cli 或 app）、dataDir、port",
    "zh-Hant": "                      --json 輸出單行：running、version、owner（none、cli 或 app）、dataDir、port",
  }
  const lines = {
    en: [
      `  install             run as a ${service}: starts at login, restarts after a crash`,
      `  uninstall           stop it and remove the ${file}; --purge also deletes the data dir and logs`,
      `  ${statusCommand}${windows ? "task state, pid, last result and log files" : "loaded or not, pid, last exit, PATH and log files"}`,
    ],
    zh: [
      `  install             注册为 ${service}，登录时启动，崩溃后重启`,
      `  uninstall           停止服务并移除 ${windows ? "计划任务" : "plist"}；--purge 还会删除数据目录和日志`,
      `  ${statusCommand}查看服务状态、进程 ID、上次退出结果和日志`,
    ],
    "zh-Hant": [
      `  install             註冊為 ${service}，登入時啟動，當機後重新啟動`,
      `  uninstall           停止服務並移除 ${windows ? "排程工作" : "plist"}；--purge 也會刪除資料目錄與記錄`,
      `  ${statusCommand}查看服務狀態、程序 ID、上次結束結果與記錄`,
    ],
  }
  const help = lines[locale]
  if (!windows) help.push(jsonHelp[locale])
  return `${help.join("\n")}\n`
}

export function usageFor(platform: NodeJS.Platform = process.platform, locale: TerminalLocale = "en"): string {
  const service = serviceUsage(platform, locale)
  const channel = isWindows(platform) ? "RUDDER_HOME\\rudder-local.json" : "RUDDER_HOME/rudder.sock"
  const platformOptions = platform === "darwin"
    ? { en: `RUDDER_LAUNCHD_LABEL overrides the label ${DEFAULT_LABEL}.`,
        zh: `RUDDER_LAUNCHD_LABEL 覆盖服务标签 ${DEFAULT_LABEL}。`,
        "zh-Hant": `RUDDER_LAUNCHD_LABEL 覆寫服務標籤 ${DEFAULT_LABEL}。` }
    : isWindows(platform)
      ? { en: "RUDDER_TASK_NAME overrides the task name Rudder.", zh: "RUDDER_TASK_NAME 覆盖默认任务名 Rudder。", "zh-Hant": "RUDDER_TASK_NAME 覆寫預設工作名稱 Rudder。" }
      : serviceFallback
  const help = {
    en: `usage: rudder [command]
  (none)              run rudder in this terminal and show its pairing QR code
  pair [--json]       open pairing for 10 minutes and show a fresh QR code. Nearby phones can use a 6-digit code.
                      --json prints one line {url, expiresAt, machine} without opening a window
  devices             list paired devices: id, name, when paired, last seen
  devices revoke X    revoke the device with name or id X; it must pair again
  pushes [--last N]   show recent push routing decisions and duplicate-audible alerts (default 30)
  attach ID [--now]   continue the phone session ID here with claude (macOS and Linux); returns to the phone on exit
                      --now stops the current phone turn first
  relay on|off|status save or inspect the official relay mode. The default is on.
                      RUDDER_RELAY overrides the saved mode at daemon startup.
  approval on|off|status require or inspect paired-device approval for account devices
  diagnose [DIR]      inspect native agent MCP and hook configuration without a model task
  login [-y|--yes]    add this computer to your Rudder account using a signed-in device
                      starts rudder in this terminal if needed; --yes skips the account-transfer confirmation
  logout [-y|--yes] [--local]
                      remove the computer from its Rudder account; QR- and code-paired devices stay connected
                      --local skips the account service and clears only local account state
${service}  --version           print the version
  help                show this help
From a source checkout, run bun run src/main.ts [command] in rudderd/.
RUDDER_PORT, RUDDER_HOST, RUDDER_HOME and RUDDER_TLS=0 configure the daemon.
Pairing and device commands use ${channel}; run them with the same user and RUDDER_HOME.
RUDDER_PUSH_GATEWAY=off disables lock-screen pushes.
RUDDER_UPDATE_CHECK=off disables update checks.
${platformOptions.en}`,
    zh: `用法：rudder [command]
  (none)              在当前终端运行 rudder 并显示配对二维码
  pair [--json]       打开配对窗口 10 分钟并显示新二维码，附近手机可用 6 位配对码连接
                      --json 单行输出 {url, expiresAt, machine}，不打开配对窗口
  devices             列出已配对设备的 ID、名称、配对时间和最近连接时间
  devices revoke X    移除名称或 ID 为 X 的设备，该设备需要重新配对
  pushes [--last N]   查看最近的推送决策审计与重复响铃告警（默认 30 条）
  attach ID [--now]   用 claude 在终端继续手机会话 ID（macOS 和 Linux），退出后交回手机
                      --now 先停止手机上当前轮次
  relay on|off|status 保存或查看官方中继设置。默认开启。
                      守护进程启动时，RUDDER_RELAY 会覆盖已保存的设置。
  approval on|off|status 开启、关闭或查看账号设备连接的审批要求
  diagnose [DIR]      检查原生 Agent 的 MCP 和 hook 配置，无需运行模型任务
  login [-y|--yes]    用已登录的设备将此电脑加入 Rudder 账号
                      如有需要会在当前终端启动 rudder；--yes 跳过换绑确认
  logout [-y|--yes] [--local]
                      将电脑移出 Rudder 账号；扫码或输入配对码的设备仍可连接
                      --local 不联系账号服务，仅清理本地账号状态
${service}  --version           显示版本
  help                显示帮助
从源码运行时，在 rudderd/ 执行 bun run src/main.ts [command]。
RUDDER_PORT、RUDDER_HOST、RUDDER_HOME 和 RUDDER_TLS=0 用于配置守护进程。
配对和设备命令使用 ${channel}，请用相同用户及相同 RUDDER_HOME 运行。
RUDDER_PUSH_GATEWAY=off 关闭锁屏推送。
RUDDER_UPDATE_CHECK=off 关闭更新检查。
${platformOptions.zh}`,
    "zh-Hant": `用法：rudder [command]
  (none)              在目前的終端機執行 rudder 並顯示配對 QR Code
  pair [--json]       開啟配對視窗 10 分鐘並顯示新 QR Code，附近手機可用 6 位配對碼連線
                      --json 單行輸出 {url, expiresAt, machine}，不開啟配對視窗
  devices             列出已配對裝置的 ID、名稱、配對時間和最近連線時間
  devices revoke X    移除名稱或 ID 為 X 的裝置，該裝置需要重新配對
  pushes [--last N]   查看最近的推播決策稽核與重複響鈴警示（預設 30 筆）
  attach ID [--now]   用 claude 在終端機繼續手機對話 ID（macOS 與 Linux），結束後交回手機
                      --now 先停止手機上的目前輪次
  relay on|off|status 儲存或查看官方中繼設定。預設開啟。
                      常駐程序啟動時，RUDDER_RELAY 會覆寫已儲存的設定。
  approval on|off|status 開啟、關閉或查看帳號裝置連線的核准要求
  diagnose [DIR]      檢查原生 Agent 的 MCP 和 hook 設定，無需執行模型任務
  login [-y|--yes]    用已登入的裝置將這部電腦加入 Rudder 帳號
                      如有需要會在目前的終端機啟動 rudder；--yes 略過變更帳號的確認
  logout [-y|--yes] [--local]
                      將電腦移出 Rudder 帳號；掃描 QR Code 或輸入配對碼的裝置仍可連線
                      --local 略過帳號服務，僅清除本機帳號狀態
${service}  --version           顯示版本
  help                顯示說明
從原始碼執行時，在 rudderd/ 執行 bun run src/main.ts [command]。
RUDDER_PORT、RUDDER_HOST、RUDDER_HOME 和 RUDDER_TLS=0 用於設定常駐程序。
配對及裝置指令使用 ${channel}，請使用相同使用者及相同 RUDDER_HOME 執行。
RUDDER_PUSH_GATEWAY=off 關閉鎖定畫面的推播。
RUDDER_UPDATE_CHECK=off 關閉更新檢查。
${platformOptions["zh-Hant"]}`,
  }
  return help[locale]
}

export const USAGE = usageFor("darwin")

export type CliCommand =
  | ServiceCommand
  | { kind: "run" }
  | { kind: "diagnose"; cwd?: string }
  | { kind: "login"; yes: boolean }
  | { kind: "logout"; yes: boolean; local: boolean }
  | { kind: "pair"; json: boolean }
  | { kind: "devices" }
  | { kind: "revoke"; target: string }
  | { kind: "pushes"; limit: number }
  | { kind: "attach"; target: string; now: boolean }
  | { kind: "relay"; mode: "on" | "off" | "status" }
  | { kind: "approval"; mode: "on" | "off" | "status" }
  | { kind: "version"; json?: true }
  | { kind: "help" }

export function parseCli(argv: string[]): CliCommand {
  const [command, ...rest] = argv
  const bare = (parsed: CliCommand): CliCommand => {
    if (rest.length > 0) throw new UsageError(`unknown option for ${command}: ${rest.join(" ")}`)
    return parsed
  }
  switch (command) {
    case undefined:
      return { kind: "run" }
    case "diagnose":
      if (rest.length > 1 || rest[0]?.startsWith("-")) throw new UsageError("diagnose takes one optional project directory")
      return { kind: "diagnose", cwd: rest[0] }
    case "login": {
      const yes = rest.includes("--yes") || rest.includes("-y")
      const extra = rest.filter((arg) => arg !== "--yes" && arg !== "-y")
      if (extra.length > 0) throw new UsageError(`unknown option for login: ${extra.join(" ")}`)
      return { kind: "login", yes }
    }
    case "logout": {
      const yes = rest.includes("--yes") || rest.includes("-y")
      const local = rest.includes("--local")
      const extra = rest.filter((arg) => arg !== "--yes" && arg !== "-y" && arg !== "--local")
      if (extra.length > 0) throw new UsageError(`unknown option for logout: ${extra.join(" ")}`)
      return { kind: "logout", yes, local }
    }
    case "pair": {
      const json = rest.includes("--json")
      const extra = rest.filter((arg) => arg !== "--json")
      if (extra.length > 0) throw new UsageError(`unknown option for pair: ${extra.join(" ")}`)
      return { kind: "pair", json }
    }
    case "devices": {
      if (rest.length === 0) return { kind: "devices" }
      const [sub, target, ...extra] = rest
      if (sub !== "revoke") throw new UsageError(`unknown devices command: ${sub}`)
      if (!target || extra.length > 0) throw new UsageError("devices revoke takes one name or id")
      return { kind: "revoke", target }
    }
    case "pushes": {
      let limit = 30
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!
        if (arg === "--last") {
          const raw = rest[i + 1]
          const parsed = Number(raw)
          if (!raw || !Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
            throw new UsageError("pushes --last requires an integer between 1 and 200")
          }
          limit = parsed
          i += 1
          continue
        }
        throw new UsageError(`unknown option for pushes: ${arg}`)
      }
      return { kind: "pushes", limit }
    }
    case "attach": {
      const now = rest.includes("--now")
      const ids = rest.filter((arg) => arg !== "--now")
      if (ids.length !== 1 || ids[0]!.startsWith("-")) throw new UsageError("attach takes one session id (the short id from the phone)")
      return { kind: "attach", target: ids[0]!, now }
    }
    case "relay": {
      const [sub, ...extra] = rest
      if (extra.length > 0) throw new UsageError("relay takes only on, off, or status")
      if (sub === undefined || sub === "status") return { kind: "relay", mode: "status" }
      if (sub === "on" || sub === "off") return { kind: "relay", mode: sub }
      throw new UsageError(`unknown relay command: ${sub}`)
    }
    case "approval": {
      const [sub, ...extra] = rest
      if (extra.length > 0) throw new UsageError("approval takes only on, off, or status")
      if (sub === undefined || sub === "status") return { kind: "approval", mode: "status" }
      if (sub === "on" || sub === "off") return { kind: "approval", mode: sub }
      throw new UsageError(`unknown approval command: ${sub}`)
    }
    case "--version":
    case "-v":
    case "version":
      if (command === "version" && rest.length === 1 && rest[0] === "--json") return { kind: "version", json: true }
      return bare({ kind: "version" })
    case "help":
    case "--help":
    case "-h":
      return { kind: "help" }
    default:
      return parseServiceArgs(argv)
  }
}

export type PairInfo = { url: string; expiresAt: number; machine: string }

export type LocalDeps = {
  /** The daemon's unix socket in RUDDER_HOME (`local.ts`). */
  socket: string
  /** null when no daemon listens on the socket. */
  request: (method: "GET" | "POST", route: string, body?: unknown, timeoutMs?: number) => Promise<LocalAnswer | null>
  /** An origin where something answers /health on the configured port although the socket is silent, else null. */
  portAnswers: () => Promise<string | null>
  tty: boolean
  out: (line: string) => void
  err: (line: string) => void
  command: string
  locale: TerminalLocale
  platform?: NodeJS.Platform
  /** Classic Windows console only: writes and opens the code as a picture, returns the file (win32-qr-image.ts). */
  showQrImage?: (url: string) => string
  /** Optional SIGINT subscription for interactive long-lived CLI commands (`rudder login`). */
  onInterrupt?: (handler: () => void) => () => void
}

export type PairDeps = LocalDeps

export type DevicesDeps = LocalDeps & {
  /** The db at RUDDER_HOME for when no daemon runs; null when there is none yet. */
  openStore: () => Store | null
  /** Where `rudder relay on|off` writes. Defaults to RUDDER_HOME. */
  dataDir?: string
  /** This process's RUDDER_RELAY, which overrides the saved mode for a daemon started from it. */
  envRelay?: string
}

class CliError extends Error {}

/** The account as the terminal names it: the service's masked email (or id), stripped of control characters. */
function accountName(membership: Membership): string {
  return printableName(membership.maskedEmail ?? membership.accountId, membership.accountId.replace(/[\p{Cc}\p{Cf}]/gu, ""))
}

function readPairInfo(body: unknown): PairInfo {
  const info = (body ?? {}) as Record<string, unknown>
  if (typeof info.url !== "string" || typeof info.expiresAt !== "number") throw new CliError("the daemon did not return a pair link")
  return { url: info.url, expiresAt: info.expiresAt, machine: typeof info.machine === "string" ? info.machine : "" }
}

async function notRunning(deps: LocalDeps): Promise<CliError> {
  const endpoint = await deps.portAnswers()
  const { command, locale, socket } = deps
  const start = endpoint ? {
    en: `Rudder responded at ${endpoint}, but not at ${socket}.`,
    zh: `Rudder 在 ${endpoint} 有响应，但无法通过 ${socket} 连接。`,
    "zh-Hant": `Rudder 在 ${endpoint} 有回應，但無法透過 ${socket} 連線。`,
  } : {
    en: `No Rudder service responded at ${socket}.`,
    zh: `未能通过 ${socket} 连接 Rudder。`,
    "zh-Hant": `無法透過 ${socket} 連線至 Rudder。`,
  }
  const launch = supportsServiceCommands(deps.platform ?? process.platform)
  const advice = endpoint && launch ? {
    en: `This may be another user's service, a different RUDDER_HOME, or an older version. If it is yours, restart it with \`${command} install\`, or quit and rerun \`${command}\` in its terminal.`,
    zh: `请检查运行用户、RUDDER_HOME 和版本。确认是自己的服务后，重新运行 \`${command} install\`，或退出终端里的服务并重新运行 \`${command}\`。`,
    "zh-Hant": `請檢查執行服務的使用者、RUDDER_HOME 和版本。確認是自己的服務後，重新執行 \`${command} install\`，或結束終端機裡的服務後重新執行 \`${command}\`。`,
  } : {
    en: `Run \`${command}\` in a terminal or set RUDDER_HOME to the service’s data directory. ${launch ? `For background operation, run \`${command} install\`.` : serviceFallback.en}`,
    zh: `请在终端运行 \`${command}\`，或将 RUDDER_HOME 设为服务的数据目录。${launch ? `后台运行请使用 \`${command} install\`。` : serviceFallback.zh}`,
    "zh-Hant": `請在終端機執行 \`${command}\`，或將 RUDDER_HOME 設為服務的資料目錄。${launch ? `若要在背景執行，請使用 \`${command} install\`。` : serviceFallback["zh-Hant"]}`,
  }
  return new CliError(start[locale] + (locale === "en" ? " " : "") + advice[locale])
}

export type AccountDeps = LocalDeps & {
  /** The account this computer is in now, asked of the account service with proof of its key. */
  membership: () => Promise<Membership | null>
  /** A yes / no question on the terminal; no is the default. */
  ask: (question: string) => Promise<boolean>
}

/**
 * `rudder login` (contract C8): asks the running daemon for an https join link, shows it with a QR, then follows what
 * happens to it until a device accepted it (`joined`; accepting does not pair) or the link ran out. Moving from another account is asked first; `--yes` skips the question.
 * With no daemon and a terminal (D-terminal-3 `t-nodaemon`, option A) it answers "start": the caller runs the daemon
 * in this process and calls back with `startedHere` once it listens.
 */
export async function login(deps: AccountDeps, options: { yes: boolean; startedHere?: boolean }): Promise<number | "start"> {
  const zh = deps.locale === "zh"
  const hant = deps.locale === "zh-Hant"
  try {
    const current = await deps.membership()
    if (current && !options.yes) {
      const who = accountName(current)
      if (!deps.tty) {
        const hint = hant
          ? `這部電腦目前在 ${who} 的帳號中；非互動模式下請加上 --yes 確認變更帳號。`
          : zh
            ? `此电脑当前已加入 ${who} 的账号；非交互模式下请加上 --yes 确认更换账号。`
            : `This computer is in ${who}’s account; pass --yes to confirm switching accounts without a terminal.`
        throw new CliError(hint)
      }
      const question = hant ? `這部電腦目前在 ${who} 的帳號中。要加入新帳號嗎？ (y/N)` : zh ? `此电脑当前已加入 ${who} 的账号。是否改加入新账号？(y/N)` : `This computer is in ${who}’s account.\nJoin a new account instead? (y/N)`
      if (!(await deps.ask(style.yellow(question)))) {
        deps.out(style.dim(hant ? `設定維持原樣。這部電腦仍在 ${who} 的帳號中。` : zh ? `未做更改，此电脑仍留在 ${who} 的账号中。` : `No change. This computer stays in ${who}’s account.`))
        return 1
      }
    }
    const answer = await deps.request("POST", "/local/login", undefined, LOGIN_REQUEST_TIMEOUT_MS)
    if (answer === null) {
      if (options.startedHere || (await deps.portAnswers())) throw await notRunning(deps)
      if (deps.tty) {
        deps.out(style.dim(hant ? "rudder 尚未執行，將在目前的終端機啟動。" : zh ? "rudder 未运行，将在当前终端启动。" : "rudder isn’t running. Starting it in this terminal."))
        return "start"
      }
      const run = style.bold("rudder")
      const install = style.bold("rudder install")
      const again = style.bold("rudder login")
      const service = supportsServiceCommands(deps.platform ?? process.platform)
      const message = {
        en: `✗ rudder isn’t running. Run ${run} first${service ? ` (or ${install})` : ""},`,
        zh: `✗ rudder 未运行。请先运行 ${run}${service ? `（或使用 ${install} 后台运行）` : ""}，`,
        "zh-Hant": `✗ rudder 尚未執行。請先執行 ${run}${service ? `（或用 ${install} 在背景執行）` : ""}，`,
      }
      deps.out(style.yellow(message[deps.locale]))
      deps.out(style.yellow(hant ? `  再執行 ${again}。` : zh ? `  再运行 ${again}。` : `  then run ${again}.`))
      return 1
    }
    if (answer.status !== 200) {
      const message = (answer.body as { error?: unknown } | null)?.error
      throw new CliError(typeof message === "string" ? message : `the daemon answered ${answer.status} for a login code`)
    }
    const link = readPairInfo(answer.body)
    const rawClaimId = (answer.body as { claimId?: unknown } | null)?.claimId
    const claimId = typeof rawClaimId === "string" && rawClaimId.length > 0 ? rawClaimId : undefined
    for (const line of loginBanner(link, deps.locale, { startedHere: options.startedHere, platform: deps.platform })) deps.out(line)
    if (deps.showQrImage) {
      try {
        deps.out(qrImageLine(deps.showQrImage(link.url), deps.locale))
      } catch (error) {
        deps.err(`rudder login: could not open the code as a picture: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // Only this login's events: an earlier login's `expired` / `joined` still sits in the daemon's ring.
    const since = (answer.body as { eventsAfter?: unknown }).eventsAfter
    let after = typeof since === "number" ? since : 0
    let cancelled = false
    const interrupt = Promise.withResolvers<"interrupted">()
    const stopInterrupt = deps.onInterrupt?.(() => {
      if (cancelled) return
      cancelled = true
      interrupt.resolve("interrupted")
    })
    try {
      for (;;) {
        const poll = pollPairEvents(deps, `/local/pair/events?after=${after}`)
        const next = await Promise.race([poll, interrupt.promise])
        if (next === "interrupted") {
          void poll.catch(() => null)
          await deps.request("POST", "/local/login/cancel", claimId ? { claimId } : {}).catch(() => null)
          return 130
        }
        const polled = next
        if (polled === null) throw await notRunning(deps)
        const { events, latest } = (polled.body ?? {}) as { events?: PairEvent[]; latest?: number }
        if (!events || events.length === 0) continue
        after = typeof latest === "number" ? latest : after
        for (const event of events) {
          if (claimId && event.claimId && event.claimId !== claimId) continue
          if (event.kind === "joined") {
            // Network-sourced: printable only, empty means "your account".
            const who = event.maskedEmail ? printableName(event.maskedEmail, "") : ""
            const first = hant ? (who ? `✓ 已加入 ${who} 的帳號。` : "✓ 已加入你的帳號。") : zh ? (who ? `✓ 已加入 ${who} 的账号。` : "✓ 已加入你的账号。") : who ? `✓ Joined ${who}’s account.` : "✓ Joined your account."
            deps.out(style.green(first))
            deps.out(style.green(hant ? "  登入此帳號的裝置會自動看到這部電腦。" : zh ? "  登录此账号的设备将自动显示此电脑。" : "  Devices signed in to it see this computer automatically."))
            return 0
          }
          if (event.kind === "expired") {
            const again = style.bold("rudder login")
            deps.out(style.yellow(hant ? `✗ 連結已過期，沒有裝置確認。若要重試：${again}` : zh ? `✗ 链接已过期，没有设备确认。如需重试：${again}` : `✗ The link expired before anyone confirmed. Try again: ${again}`))
            return 1
          }
          if (event.kind === "replaced") {
            const again = style.bold("rudder login")
            deps.out(style.yellow(hant ? `✗ 這次登入已被新的登入請求取代。若要重試：${again}` : zh ? `✗ 本次登录已被新的登录请求替换。如需重试：${again}` : `✗ This login was replaced by a newer one. Try again: ${again}`))
            return 1
          }
          if (event.kind === "failed") {
            const again = style.bold("rudder login")
            const reason = event.reason ? event.reason.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : ""
            const detail = reason ? (hant || zh ? `（${reason}）` : ` (${reason})`) : ""
            deps.out(style.yellow(hant ? `✗ 登入失敗${detail}。若要重試：${again}` : zh ? `✗ 登录失败${detail}。如需重试：${again}` : `✗ Login failed${detail}. Try again: ${again}`))
            return 1
          }
        }
      }
    } finally {
      stopInterrupt?.()
    }
  } catch (error) {
    if (error instanceof AccountClaimError) return failed(deps, "login", new CliError(error.message))
    return failed(deps, "login", error)
  }
}

/**
 * `rudder` with a daemon already running (spec 2026-11-24 §5.1): after the fresh code, says when a phone previews it,
 * asks for a code or connects, and returns once one connected or the window closed. Without a terminal it returns at
 * once. Ctrl-C ends it early, as always.
 */
export async function followPairing(deps: LocalDeps, windowExpiresAt: number | null = null): Promise<number> {
  if (!deps.tty) return 0
  const printer = new PairEventPrinter(deps.locale, { windowExpiresAt })
  let after: number | null = null
  for (;;) {
    const polled = await pollPairEvents(deps, after === null ? "/local/pair/events" : `/local/pair/events?after=${after}`)
    if (polled === null) return 0
    const { events, latest } = (polled.body ?? {}) as { events?: PairEvent[]; latest?: number }
    if (typeof latest === "number") after = latest
    const { lines, ended } = printer.print(events ?? [])
    for (const line of lines) deps.out(line)
    if (ended) return 0
  }
}

/**
 * One events long poll. A dropped poll (an older daemon cuts a silent socket at 10 s) is not a stopped daemon: when
 * the daemon still answers, it reads as "nothing yet" and the caller asks again. null only once the daemon is gone.
 */
async function pollPairEvents(deps: LocalDeps, route: string): Promise<LocalAnswer | null> {
  const polled = await deps.request("GET", route, undefined, EVENTS_REQUEST_TIMEOUT_MS)
  if (polled !== null) return polled
  return (await deps.request("GET", "/local/pair/window")) === null ? null : { status: 200, body: { events: [] } }
}

/** Only a daemon started from a terminal opens the pairing window itself; LaunchAgent, pipes and scheduled tasks wait to be asked. */
export function shouldOpenWindowAtStart(stdoutIsTTY: boolean): boolean {
  return stdoutIsTTY
}

/** The daemon asks the account service once (`POST /v1/computer-claims`, 15 s timeout) before answering `/local/login`. */
const LOGIN_REQUEST_TIMEOUT_MS = 20_000
/** The daemon asks the account service twice (challenge, leave; 15 s each) before answering `/local/logout`. */
const LOGOUT_REQUEST_TIMEOUT_MS = 35_000

/**
 * `rudder logout`: takes this computer out of its account after asking. The running daemon does it (it also disconnects
 * the devices that connected through the account); with no daemon, the account service and the database are handled here.
 * Devices paired by scan or code keep working.
 */
export async function logout(
  deps: AccountDeps & DevicesDeps & { leave: () => Promise<unknown> },
  options: { yes?: boolean; local?: boolean } = {},
): Promise<number> {
  const zh = deps.locale === "zh"
  const hant = deps.locale === "zh-Hant"
  const yes = options.yes === true
  const localOnly = options.local === true
  const nothingToRemove = () => {
    deps.out(style.dim(hant ? "這部電腦目前未加入任何帳號。" : zh ? "此电脑当前未加入任何账号。" : "This computer isn’t in an account. Nothing to remove."))
    return 0
  }
  try {
    const dataDir = deps.dataDir
    const hasKey = dataDir ? existsSync(join(dataDir, ACCOUNT_KEY_FILE)) : true
    const hasAccount = dataDir ? existsSync(join(dataDir, ACCOUNT_FILE)) : false
    if (!localOnly && dataDir && !hasKey && !hasAccount) {
      return nothingToRemove()
    }
    let current: Membership | null = null
    let forceLocal = localOnly
    const accountOnDisk = (): Membership | null => {
      const accountId = dataDir ? readAccountId(dataDir) : null
      return accountId ? { accountId, maskedEmail: null } : null
    }
    if (!localOnly) {
      if (dataDir && !hasKey && hasAccount) {
        forceLocal = true
        current = accountOnDisk()
      } else {
        current = await deps.membership()
        if (!current) {
          if (!hasAccount) return nothingToRemove()
          forceLocal = true
          current = accountOnDisk()
        }
      }
    } else if (hasAccount) {
      current = accountOnDisk()
    }
    const who = current ? accountName(current) : null
    if (!yes) {
      if (!deps.tty) {
        const hint = hant
          ? "非互動模式下請加上 --yes 確認將這部電腦移出帳號。"
          : zh
            ? "非交互模式下请加上 --yes 确认将这台电脑移出账号。"
            : "Pass --yes to confirm removing this computer from its account without a terminal."
        throw new CliError(hint)
      }
      const question = who
        ? hant
          ? `要將這部電腦移出 ${who} 的帳號嗎？ (y/N)\n  透過帳號連線的裝置會中斷，掃描 QR Code 或輸入配對碼的裝置仍可連線。`
          : zh
            ? `确定将此电脑移出 ${who} 的账号？(y/N)\n  通过账号连接的设备将断开；扫码或输入配对码的设备仍可连接。`
            : `Remove this computer from ${who}’s account? (y/N)\n  Devices that connected through the account disconnect;\n  devices that scanned a code or entered one stay connected.`
        : hant
          ? "要清除這部電腦上的本機帳號狀態嗎？ (y/N)\n  透過帳號連線的裝置會中斷，掃描 QR Code 或輸入配對碼的裝置仍可連線。"
          : zh
            ? "确定清除此电脑上的本地账号状态？(y/N)\n  通过账号连接的设备将断开；扫码或输入配对码的设备仍可连接。"
            : "Remove local Rudder account state from this computer? (y/N)\n  Devices that connected through the account disconnect;\n  devices that scanned a code or entered one stay connected."
      if (!(await deps.ask(style.yellow(question)))) return 1
    }
    await leaveAndDropDevices(deps, { local: forceLocal })
    if (who) {
      if (hant) deps.out(style.green(`✓ 已移出 ${who} 的帳號。掃描 QR Code 或輸入配對碼的裝置仍可連線。`))
      else if (zh) deps.out(style.green(`✓ 已移出 ${who} 的账号。扫码或输入配对码的设备仍可连接。`))
      else for (const line of [`✓ Removed from ${who}’s account.`, "  Scanned and code-paired devices stay."]) deps.out(style.green(line))
    } else {
      if (hant) deps.out(style.green("✓ 已清除本機帳號狀態。掃描 QR Code 或輸入配對碼的裝置仍可連線。"))
      else if (zh) deps.out(style.green("✓ 已清除本地账号状态。扫码或输入配对码的设备仍可连接。"))
      else for (const line of ["✓ Removed local account state.", "  Scanned and code-paired devices stay."]) deps.out(style.green(line))
    }
    return 0
  } catch (error) {
    if (error instanceof AccountClaimError) return failed(deps, "logout", new CliError(error.message))
    return failed(deps, "logout", error)
  }
}

async function leaveAndDropDevices(deps: DevicesDeps & { leave: () => Promise<unknown> }, options: { local?: boolean } = {}): Promise<number> {
  const answer = await deps.request("POST", "/local/logout", options.local ? { local: true } : undefined, LOGOUT_REQUEST_TIMEOUT_MS)
  if (answer !== null) {
    const body = (answer.body ?? {}) as { revoked?: unknown; error?: unknown }
    if (answer.status !== 200) throw new CliError(typeof body.error === "string" ? body.error : `the daemon answered ${answer.status} for leaving the account`)
    return typeof body.revoked === "number" ? body.revoked : 0
  }
  if (await deps.portAnswers()) throw await notRunning(deps)
  // No daemon holds the database: the account service first (an error leaves everything as it was), unless --local was requested.
  if (!options.local) {
    await deps.leave()
  } else if (deps.dataDir) {
    rmSync(join(deps.dataDir, ACCOUNT_FILE), { force: true })
  }
  const store = deps.openStore()
  if (!store) return 0
  try {
    const members = store.devicesWithAccountMember()
    for (const device of members) store.deleteDevice(device.id)
    store.deleteMeta(CACHE_KEY)
    store.deleteAllIntroductionTokens()
    return members.length
  } finally {
    store.db.close()
  }
}

/** Something already listens on this RUDDER_HOME's socket. */
export async function daemonAnswers(deps: LocalDeps): Promise<boolean> {
  return (await deps.request("GET", "/local/pair")) !== null
}

function failed(deps: LocalDeps, name: string, error: unknown): number {
  if (!(error instanceof CliError || error instanceof LocalChannelError)) throw error
  deps.err(`rudder ${name}: ${error.message}`)
  return 1
}

type RelayReport = { mode?: unknown; bases?: unknown; links?: unknown }

const NEAR_APAC_COUNTRIES = new Set(["CN", "HK", "MO", "TW", "JP", "KR", "SG", "MY", "TH", "VN", "PH"])

/** One status line per relay node: `host  state  96 ms`, with egress country and detour hint when applicable. */
function relayLinkLines(links: unknown): string[] {
  if (!Array.isArray(links)) return []
  const lines: string[] = []
  for (const item of links as Array<Record<string, unknown>>) {
    if (typeof item?.base !== "string" || typeof item.state !== "string") continue
    const host = item.base.replace(/^wss?:\/\//, "").replace(/\/+$/, "")
    const close = item.lastClose as { code?: unknown; reason?: unknown } | null | undefined
    const rtt = typeof item.rttMs === "number" ? Math.round(item.rttMs) : null
    const country = typeof item.peerCountry === "string" && /^[A-Z]{2}$/.test(item.peerCountry) ? item.peerCountry : null
    const region = typeof item.nodeRegion === "string" ? item.nodeRegion.toUpperCase() : null
    const detail =
      rtt !== null
        ? `${rtt} ms${country ? ` (egress ${country})` : ""}`
        : close && typeof close.code === "number"
          ? `last close ${close.code}${typeof close.reason === "string" && close.reason ? ` ${close.reason}` : ""}`
          : country
            ? `egress ${country}`
            : ""
    lines.push(`${host}  ${item.state}${detail ? `  ${detail}` : ""}`)
    if (
      rtt !== null &&
      rtt >= 180 &&
      country &&
      (region === "HK" || region === "APAC") &&
      !NEAR_APAC_COUNTRIES.has(country)
    ) {
      lines.push(`  hint: detour via ${country} detected; bypass ${host} in proxy/VPN: DOMAIN,${host},DIRECT`)
    }
  }
  return lines
}

/** Toggles or inspects `require_device_approval` over the local socket, or directly in SQLite when stopped. */
export async function setApproval(deps: DevicesDeps, mode: "on" | "off" | "status"): Promise<number> {
  try {
    if (mode === "status") {
      const answer = await deps.request("GET", "/local/approval")
      if (answer !== null) {
        if (answer.status !== 200) throw new CliError(`the daemon answered ${answer.status} for approval status`)
        const required = (answer.body as { required?: unknown } | null)?.required
        if (typeof required !== "boolean") throw new CliError("the daemon did not return an approval status")
        deps.out(`approval: ${required ? "on" : "off"}`)
        return 0
      }
      if (await deps.portAnswers()) throw await notRunning(deps)
      const store = deps.openStore()
      if (!store) {
        deps.out({
          en: "approval: off (rudder has not run with this RUDDER_HOME)",
          zh: "approval: off（Rudder 尚未使用此 RUDDER_HOME 运行过）",
          "zh-Hant": "approval: off（Rudder 尚未使用此 RUDDER_HOME 執行過）",
        }[deps.locale])
        return 0
      }
      try {
        const state = approvalRequired(store) ? "on" : "off"
        deps.out({
          en: `approval: ${state} (rudder is not running; read from its database)`,
          zh: `approval: ${state}（Rudder 未运行；已从本地数据库读取）`,
          "zh-Hant": `approval: ${state}（Rudder 未執行；已從本機資料庫讀取）`,
        }[deps.locale])
        return 0
      } finally {
        store.db.close()
      }
    }
    const required = mode === "on"
    const answer = await deps.request("POST", "/local/approval", { required })
    if (answer !== null) {
      const message = (answer.body as { error?: unknown } | null)?.error
      if (answer.status !== 200) throw new CliError(typeof message === "string" ? message : `the daemon answered ${answer.status} for approval ${mode}`)
      deps.out(`approval ${mode}`)
      return 0
    }
    if (await deps.portAnswers()) throw await notRunning(deps)
    const store = deps.openStore()
    if (!store) throw new CliError({
      en: "rudder has not run with this RUDDER_HOME",
      zh: "Rudder 尚未使用此 RUDDER_HOME 运行过。",
      "zh-Hant": "Rudder 尚未使用此 RUDDER_HOME 執行過。",
    }[deps.locale])
    try {
      writeApprovalRequired(store, required)
    } finally {
      store.db.close()
    }
    deps.out({
      en: `approval ${mode} (rudder is not running; saved to its database)`,
      zh: `approval ${mode}（Rudder 未运行；已写入本地数据库）`,
      "zh-Hant": `approval ${mode}（Rudder 未執行；已寫入本機資料庫）`,
    }[deps.locale])
    return 0
  } catch (error) {
    return failed(deps, "approval", error)
  }
}

/** Saves `on` or `off` and asks the running daemon to apply it. A stopped daemon picks the file up next start. */
export async function setRelay(deps: LocalDeps & { dataDir?: string; envRelay?: string }, mode: "on" | "off" | "status"): Promise<number> {
  const dataDir = deps.dataDir ?? DATA_DIR
  try {
    if (mode === "status") {
      const saved = readRelayMode(dataDir)
      const answer = await deps.request("GET", "/local/relay")
      if (answer === null) {
        const bases = relayBases(relaySetting(deps.envRelay, saved) ?? "")
        deps.out({
          en: `Daemon offline. Configured relay: ${bases.length ? `on via ${bases.join(", ")}` : "off"}`,
          zh: `Rudder 未运行。已保存的中继设置：${bases.length ? `开启（${bases.join(", ")}）` : "关闭"}`,
          "zh-Hant": `Rudder 未執行。已儲存的中繼設定：${bases.length ? `開啟（${bases.join(", ")}）` : "關閉"}`,
        }[deps.locale])
        return 0
      }
      if (answer.status !== 200) throw new CliError(`the daemon answered ${answer.status} for relay status`)
      const live = answer.body as RelayReport
      const liveMode = live?.mode === "on" || live?.mode === "off" ? live.mode : null
      const bases = Array.isArray(live?.bases) ? live.bases.filter((base): base is string => typeof base === "string") : []
      deps.out(`relay: ${liveMode ?? saved ?? "off"}${bases.length > 0 ? ` via ${bases.join(", ")}` : ""}`)
      if (deps.envRelay !== undefined && deps.envRelay.trim() !== "") deps.out({
        en: `RUDDER_RELAY=${deps.envRelay} overrides the saved mode when a daemon starts from this environment`,
        zh: `从当前环境启动守护进程时，RUDDER_RELAY=${deps.envRelay} 会覆盖已保存的中继设置。`,
        "zh-Hant": `從目前環境啟動常駐程序時，RUDDER_RELAY=${deps.envRelay} 會覆寫已儲存的中繼設定。`,
      }[deps.locale])
      for (const line of relayLinkLines(live?.links)) deps.out(line)
      return 0
    }
    writeRelayMode(dataDir, mode)
    if (deps.envRelay !== undefined && deps.envRelay.trim() !== "") {
      deps.out({
        en: `saved relay ${mode}. RUDDER_RELAY=${deps.envRelay} still overrides it for a daemon started from this environment`,
        zh: `已保存中继设置 ${mode}。从当前环境启动守护进程时，RUDDER_RELAY=${deps.envRelay} 仍会覆盖它。`,
        "zh-Hant": `已儲存中繼設定 ${mode}。從目前環境啟動常駐程序時，RUDDER_RELAY=${deps.envRelay} 仍會覆寫此設定。`,
      }[deps.locale])
    }
    const answer = await deps.request("POST", "/local/relay", { mode })
    if (answer === null) {
      deps.out({
        en: `relay ${mode}: saved. It takes effect the next time rudder starts.`,
        zh: `中继设置 ${mode} 已保存，将在 rudder 下次启动时生效。`,
        "zh-Hant": `中繼設定 ${mode} 已儲存，會在 rudder 下次啟動時生效。`,
      }[deps.locale])
      return 0
    }
    if (answer.status !== 200) throw new CliError(`the daemon answered ${answer.status} for relay ${mode}`)
    const body = answer.body as RelayReport
    const bases = Array.isArray(body.bases) ? body.bases.filter((base): base is string => typeof base === "string") : []
    deps.out(mode === "on" ? `relay on${bases.length > 0 ? `: ${bases.join(", ")}` : ""}` : "relay off")
    return 0
  } catch (error) {
    return failed(deps, "relay", error)
  }
}

/**
 * Asks the running daemon, over its own socket, to invalidate the current code, open the pairing window, then shows
 * both. `style: "run"` is bare `rudder` finding one already running (D-terminal-1); the default is `rudder pair` (D-terminal-4).
 */
export async function pair(deps: PairDeps, options: { json: boolean; style?: "run" | "pair" }): Promise<number> {
  try {
    const answer = await deps.request("POST", "/local/pair")
    if (answer === null) throw await notRunning(deps)
    if (answer.status !== 200) throw new CliError(`the daemon answered ${answer.status} for a fresh code`)
    const fresh = readPairInfo(answer.body)
    if (options.json) {
      deps.out(JSON.stringify({ url: fresh.url, expiresAt: fresh.expiresAt, machine: fresh.machine }))
      return 0
    }
    const opened = await deps.request("POST", "/local/pair/window", { opener: "terminal", fresh: true })
    if (opened === null) throw await notRunning(deps)
    if (opened.status !== 200) throw new CliError(`the daemon answered ${opened.status} for opening the pairing window`)
    const windowAt = (opened.body as { expiresAt?: unknown } | null)?.expiresAt
    const windowExpiresAt = typeof windowAt === "number" ? windowAt : null
    if (deps.tty) {
      for (const line of pairBanner(fresh, fresh.machine, deps.locale, { windowExpiresAt, style: options.style ?? "pair" })) deps.out(line)
      if (deps.showQrImage) {
        try {
          deps.out(qrImageLine(deps.showQrImage(fresh.url), deps.locale))
        } catch (error) {
          deps.err(`rudder pair: could not open the code as a picture: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } else {
      deps.out(fresh.url)
      deps.out(`single use, valid until ${clockTime(fresh.expiresAt)}`)
    }
    return followPairing(deps, windowExpiresAt)
  } catch (error) {
    return failed(deps, "pair", error)
  }
}

function dateTime(epochMs: number): string {
  const at = new Date(epochMs)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** One line per phone: short id, name, origin and time, last seen, plus optional push/island flags. */
export function deviceLines(devices: LocalDevice[], locale: TerminalLocale = "en"): string[] {
  const labels = {
    en: { unnamed: "unnamed", connected: "connected now", last: "last seen", unknown: "last seen unknown", paired: "paired", account: "account", push: "push", island: "island" },
    zh: { unnamed: "未命名", connected: "当前已连接", last: "最近连接", unknown: "最近连接时间未知", paired: "配对时间", account: "账号接入", push: "推送", island: "灵动岛" },
    "zh-Hant": { unnamed: "未命名", connected: "目前已連線", last: "最近連線", unknown: "最近連線時間未知", paired: "配對時間", account: "帳號加入", push: "推播", island: "動態島" },
  }[locale]
  const names = devices.map((device) => cleanDeviceName(device.name, labels.unnamed))
  const width = Math.max(4, ...names.map((name) => name.length))
  return devices.map((device, index) => {
    const origin = device.origin === "account" ? labels.account : labels.paired
    const seen = device.connected ? labels.connected : device.lastSeenAt ? `${labels.last} ${dateTime(device.lastSeenAt)}` : labels.unknown
    const pushTags = device.pushRegistered
      ? [device.pushPlatform ? `${labels.push}:${device.pushPlatform}` : labels.push, ...(device.hasLiveCard ? [labels.island] : [])]
      : []
    const suffix = pushTags.length > 0 ? `  [${pushTags.join(", ")}]` : ""
    return `  ${device.id.slice(0, 8)}  ${names[index]!.padEnd(width)}  ${origin} ${dateTime(device.createdAt)}  ${seen}${suffix}`
  })
}

function readDevices(body: unknown): LocalDevice[] {
  const devices = (body as { devices?: unknown } | null)?.devices
  if (!Array.isArray(devices)) throw new CliError("the daemon did not return a device list")
  return devices as LocalDevice[]
}

/** `rudder devices`: from the running daemon, or straight from the db when none runs. */
export async function listDevices(deps: DevicesDeps): Promise<number> {
  try {
    const answer = await deps.request("GET", "/local/devices")
    let devices: LocalDevice[]
    let snapshot = ""
    if (answer !== null) {
      if (answer.status !== 200) throw new CliError(`the daemon answered ${answer.status}`)
      devices = readDevices(answer.body)
    } else {
      // Something on the port but not on the socket may be an old daemon with this db open: do not guess.
      if (await deps.portAnswers()) throw await notRunning(deps)
      const store = deps.openStore()
      devices = store ? describeDevices(store) : []
      store?.db.close()
      snapshot = { en: " (offline database)", zh: "（离线记录）", "zh-Hant": "（離線記錄）" }[deps.locale]
    }
    if (devices.length === 0) {
      deps.out({
        en: `No paired devices${snapshot}. Run \`${deps.command} pair\` to pair one.`,
        zh: `尚无配对设备${snapshot}。运行 \`${deps.command} pair\` 开始配对。`,
        "zh-Hant": `尚無配對裝置${snapshot}。執行 \`${deps.command} pair\` 開始配對。`,
      }[deps.locale])
      return 0
    }
    deps.out({
      en: `${devices.length} paired ${devices.length === 1 ? "device" : "devices"}${snapshot}:`,
      zh: `${devices.length} 台配对设备${snapshot}：`,
      "zh-Hant": `${devices.length} 部配對裝置${snapshot}：`,
    }[deps.locale])
    for (const line of deviceLines(devices, deps.locale)) deps.out(line)
    deps.out({
      en: `To revoke access, run \`${deps.command} devices revoke <name or id>\`.`,
      zh: `撤销配对请运行 \`${deps.command} devices revoke <名称或 ID>\`。`,
      "zh-Hant": `若要撤銷配對，請執行 \`${deps.command} devices revoke <名稱或 ID>\`。`,
    }[deps.locale])
    return 0
  } catch (error) {
    return failed(deps, "devices", error)
  }
}

export function pushAuditLines(entries: NotificationAuditRow[]): string[] {
  return entries.map((entry) => {
    const at = new Date(entry.created_at).toISOString().replace("T", " ").slice(0, 19)
    const dev = entry.device_id ? entry.device_id.slice(0, 8) : "-"
    const sess = entry.session_id ? entry.session_id.slice(0, 8) : "-"
    const evt = entry.event_id ? entry.event_id.slice(0, 16) : "-"
    const gw = entry.gateway_status ? ` gw=${entry.gateway_status}` : ""
    return `  ${at}  ${entry.kind.padEnd(10)}  ${entry.channel.padEnd(16)}  ${entry.decision.padEnd(28)}  dev=${dev} ep=${entry.endpoint_hash} s=${sess} ev=${evt} (${entry.reason})${gw}`
  })
}

/** `rudder pushes [--last N]`: from the running daemon, or straight from the db when none runs. */
export async function listPushes(deps: DevicesDeps, limit = 30): Promise<number> {
  const cap = Math.max(1, Math.min(200, Math.floor(limit)))
  try {
    const answer = await deps.request("GET", `/local/pushes?limit=${cap}`)
    let entries: NotificationAuditRow[]
    let duplicates: DuplicateAudibleRow[]
    let snapshot = ""
    if (answer !== null) {
      if (answer.status !== 200) throw new CliError(`the daemon answered ${answer.status}`)
      const body = (answer.body ?? {}) as { entries?: unknown; duplicates?: unknown }
      if (!Array.isArray(body.entries)) throw new CliError("the daemon did not return a push audit list")
      entries = body.entries as NotificationAuditRow[]
      duplicates = Array.isArray(body.duplicates) ? (body.duplicates as DuplicateAudibleRow[]) : []
    } else {
      if (await deps.portAnswers()) throw await notRunning(deps)
      const store = deps.openStore()
      try {
        entries = store ? store.notificationAudit.listRecent(cap) : []
        duplicates = store ? store.notificationAudit.listDuplicateAudibles(cap) : []
      } finally {
        store?.close()
      }
      snapshot = { en: " (offline database)", zh: "（离线记录）", "zh-Hant": "（離線記錄）" }[deps.locale]
    }
    if (entries.length === 0) {
      deps.out({
        en: `No push audit entries${snapshot}.`,
        zh: `暂无推送审计记录${snapshot}。`,
        "zh-Hant": `尚無推播稽核記錄${snapshot}。`,
      }[deps.locale])
      return 0
    }
    deps.out({
      en: `Recent ${entries.length} push audit ${entries.length === 1 ? "entry" : "entries"}${snapshot}:`,
      zh: `最近 ${entries.length} 条推送审计记录${snapshot}：`,
      "zh-Hant": `最近 ${entries.length} 筆推播稽核記錄${snapshot}：`,
    }[deps.locale])
    for (const line of pushAuditLines(entries)) deps.out(line)
    if (duplicates.length > 0) {
      deps.out({
        en: `Warning: ${duplicates.length} duplicate audible event(s) detected: ${duplicates.map((d) => `${d.event_id}@${d.endpoint_hash}x${d.audible_count}`).join(", ")}`,
        zh: `警告：检测到 ${duplicates.length} 起重复响铃事件：${duplicates.map((d) => `${d.event_id}@${d.endpoint_hash}x${d.audible_count}`).join(", ")}`,
        "zh-Hant": `警告：偵測到 ${duplicates.length} 起重複響鈴事件：${duplicates.map((d) => `${d.event_id}@${d.endpoint_hash}x${d.audible_count}`).join(", ")}`,
      }[deps.locale])
    } else {
      deps.out({
        en: "No duplicate audible events detected.",
        zh: "未检测到重复响铃事件。",
        "zh-Hant": "未偵測到重複響鈴事件。",
      }[deps.locale])
    }
    return 0
  } catch (error) {
    return failed(deps, "pushes", error)
  }
}

/** `rudder devices revoke <name|id>`: the daemon closes its sockets with 4001 and deletes its key. */
export async function revokeDevice(deps: DevicesDeps, target: string): Promise<number> {
  try {
    const answer = await deps.request("POST", "/local/devices/revoke", { target })
    let revoked: { id: string; name: string }
    if (answer !== null) {
      const body = (answer.body ?? {}) as { device?: { id: string; name: string }; error?: string }
      if (answer.status !== 200 || !body.device) throw new CliError(body.error ?? `the daemon answered ${answer.status}`)
      revoked = body.device
    } else {
      if (await deps.portAnswers()) throw await notRunning(deps)
      const store = deps.openStore()
      if (!store) throw new CliError({
        en: "No paired devices. Rudder has not run with this RUDDER_HOME.",
        zh: "尚无配对设备。Rudder 未使用此 RUDDER_HOME 运行过。",
        "zh-Hant": "尚無配對裝置。Rudder 尚未使用此 RUDDER_HOME 執行過。",
      }[deps.locale])
      try {
        const device = matchDevice(store.listDevices(), target)
        const removed = store.deleteDevice(device.id)
        if (removed?.account_member_id) store.deleteIntroductionTokensForMember(removed.account_member_id)
        revoked = device
      } catch (error) {
        if (error instanceof DeviceMatchError) throw new CliError(error.message)
        throw error
      } finally {
        store.db.close()
      }
    }
    const name = cleanDeviceName(revoked.name, deps.locale === "en" ? "unnamed" : "未命名")
    const id = revoked.id.slice(0, 8)
    deps.out({
      en: `Pairing revoked for ${name} (${id}). Pair the device again to reconnect.`,
      zh: `已撤销 ${name}（${id}）的配对密钥。此设备需重新配对。`,
      "zh-Hant": `已撤銷 ${name}（${id}）的配對金鑰。此裝置需重新配對。`,
    }[deps.locale])
    return 0
  } catch (error) {
    return failed(deps, "devices revoke", error)
  }
}

function defaultDevicesDeps(platform: NodeJS.Platform = process.platform): DevicesDeps {
  const socket = localSocketPath(DATA_DIR)
  const daemon = { host: DAEMON_HOST, port: DAEMON_PORT }
  const origins = [daemonOrigin({ ...daemon, tls: TLS_ENABLED }), daemonOrigin({ ...daemon, tls: !TLS_ENABLED })]
  return {
    socket,
    request: (method, route, body, timeoutMs) => localRequest(socket, method, route, body, timeoutMs),
    portAnswers: async () => {
      for (const origin of origins) if (await probeHealth(`${origin}/health`)) return origin
      return null
    },
    openStore: () => (existsSync(DB_PATH) ? new Store(DB_PATH) : null),
    tty: process.stdout.isTTY === true,
    out: console.log,
    err: console.error,
    command: commandName(currentProgram()),
    locale: terminalLocale(process.env, platform),
    platform,
    dataDir: DATA_DIR,
    envRelay: process.env.RUDDER_RELAY,
    showQrImage: needsQrImage() ? (url) => showQrImage(url, DATA_DIR) : undefined,
  }
}

/** What main.ts does once the daemon listens: `rudder login` found none running and starts one here first. */
export type DaemonStart = { loginAfterStart: true }

function accountDeps(platform?: NodeJS.Platform): AccountDeps & DevicesDeps {
  return {
    ...defaultDevicesDeps(platform),
    membership: () => currentMembership({ api: ACCOUNT_API, dataDir: DATA_DIR }),
    ask: askOnTerminal,
    onInterrupt: (handler) => {
      process.on("SIGINT", handler)
      return () => process.off("SIGINT", handler)
    },
  }
}

/** `rudder login` in the daemon it just started (D-terminal-3 `t-nodaemon`); the question about another account was asked before. */
export async function loginInThisProcess(deps: AccountDeps = { ...accountDeps(), onInterrupt: undefined }): Promise<number> {
  try {
    const result = await login(deps, { yes: true, startedHere: true })
    return result === "start" ? 1 : result
  } catch (error) {
    deps.err(`rudder login: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

function missingSocketInOwnedDir(socketPath: string, uid = process.getuid?.() ?? 0): boolean {
  try {
    lstatSync(socketPath)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false
  }
  try {
    const dirStat = lstatSync(dirname(socketPath))
    return dirStat.isDirectory() && dirStat.uid === uid && (dirStat.mode & 0o022) === 0
  } catch {
    return false
  }
}

/** Every command except running the daemon; null means run it, a DaemonStart runs it and then the rest of a command. */
export async function runCli(argv: string[], platform: NodeJS.Platform = process.platform): Promise<number | null | DaemonStart> {
  const locale = terminalLocale(process.env, platform)
  let command: CliCommand
  try {
    command = parseCli(argv)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    console.error(`rudder: ${error.message}\n${usageFor(platform, locale)}`)
    return 2
  }
  switch (command.kind) {
    case "run": {
      // A second daemon would only fail on the taken port: show the running one's pairing code instead.
      const deps = defaultDevicesDeps(platform)
      let running = false
      if (isWindows(platform) || !missingSocketInOwnedDir(deps.socket)) {
        try {
          running = await daemonAnswers(deps)
        } catch (error) {
          return failed(deps, "run", error)
        }
      }
      if (!running) return null
      deps.out({
        en: "Rudder is already running (as a background service or in another terminal). Showing a fresh pairing QR code.",
        zh: "Rudder 已在运行（可能已安装为后台服务或在其他终端运行），以下为新的配对二维码。",
        "zh-Hant": "Rudder 已在執行（可能已安裝為背景服務或在其他終端機執行），以下為新的配對 QR Code。",
      }[locale])
      return pair(deps, { json: false, style: "run" })
    }
    case "help":
      console.log(usageFor(platform, locale))
      return 0
    case "version":
      console.log(command.json ? JSON.stringify({ version: APP_VERSION, launcherAbi: SUPPORTED_LAUNCHER_ABI }) : `rudder ${APP_VERSION}`)
      return 0
    case "diagnose": {
      const cwd = resolve(command.cwd || process.cwd())
      const registry = createAdapterRegistry("real")
      try {
        const agents = await collectAgentDiagnostics(["claude", "codex"].map(id => registry.get(id)!), cwd)
        const processHealth = collectProcessHealth(registry.list(), registry.lifecycleLog)
        console.log(JSON.stringify({ cwd, behavioralVerification: "not-run", agents, processHealth }, null, 2))
        return agents.some(agent => agent.state === "failed") ? 1 : 0
      } finally {
        const cleanup = await Promise.allSettled(registry.list().map(adapter => adapter.dispose?.()))
        if (cleanup.some(result => result.status === "rejected")) console.error("Native diagnostic cleanup failed; inspect the native CLI processes")
      }
    }
    case "login": {
      const result = await login(accountDeps(platform), { yes: command.yes })
      return result === "start" ? { loginAfterStart: true } : result
    }
    case "logout":
      return logout(
        { ...accountDeps(platform), leave: () => leaveAccount({ api: ACCOUNT_API, dataDir: DATA_DIR }) },
        { yes: command.yes, local: command.local },
      )
    case "pair":
      return pair(defaultDevicesDeps(platform), { json: command.json })
    case "devices":
      return listDevices(defaultDevicesDeps(platform))
    case "pushes":
      return listPushes(defaultDevicesDeps(platform), command.limit)
    case "revoke":
      return revokeDevice(defaultDevicesDeps(platform), command.target)
    case "relay":
      return setRelay(defaultDevicesDeps(platform), command.mode)
    case "approval":
      return setApproval(defaultDevicesDeps(platform), command.mode)
    case "attach": {
      const deps = defaultDevicesDeps(platform)
      return attach(
        {
          request: deps.request,
          run: terminalRun,
          which: (name) => Bun.which(name),
          out: deps.out,
          err: deps.err,
          locale: deps.locale,
          platform,
          tty: deps.tty,
          pid: process.pid,
          sleep: (ms) => Bun.sleep(ms),
          onInterrupt: (handler) => {
            process.on("SIGINT", handler)
            return () => process.off("SIGINT", handler)
          },
          claude: process.env.RUDDER_CLAUDE_BIN ?? "claude",
        },
        command.target,
        command.now,
      )
    }
    default:
      // Windows: a logon Scheduled Task instead of a LaunchAgent (platform/win32-service.ts).
      if (!supportsServiceCommands(platform)) {
        console.error(`rudder ${command.kind}: ${serviceFallback[locale]}`)
        return 1
      }
      return isWindows(platform) ? runTaskCommand(command, defaultTaskContext) : runService(command)
  }
}

async function askOnTerminal(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  process.stdout.write(`${question} `)
  for await (const line of console) return /^y(es)?$/i.test(line.trim())
  return false
}
