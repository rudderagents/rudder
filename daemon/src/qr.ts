import { encode } from "uqr"
import type { PairEvent } from "./pair-events"

/** Light modules around the code; two is enough for phone scanners and keeps an 80-column terminal wide enough. */
export const QUIET_ZONE = 2

// 256-color cube entries 16 (#000000) and 231 (#ffffff) are fixed, unlike the 16 theme colors a dark scheme remaps.
const COLORS = "\x1b[38;5;16;48;5;231m"
// A dark top over a light bottom: ▄ in white on black. ▀ would be simpler, but the Chinese Windows console font
// (NSimSun, code page 936) has no ▀ and draws a hollow box instead; █ and ▄ it has.
const DARK_TOP = "\x1b[38;5;231;48;5;16m▄"
const RESET = "\x1b[0m"
const BOLD = "\x1b[1m"
const DIM = "\x1b[2m"

/** `true` is a dark module; the quiet zone is included. */
export function qrMatrix(text: string): boolean[][] {
  return encode(text, { ecc: "L", border: QUIET_ZONE }).data
}

/** Two module rows per text line (█ ▄ space), black on an explicit white background, so it scans in light and dark terminals. */
export function renderQr(text: string): string[] {
  const matrix = qrMatrix(text)
  const lines: string[] = []
  for (let y = 0; y < matrix.length; y += 2) {
    const top = matrix[y]
    const bottom = matrix[y + 1] ?? top.map(() => false)
    const cells = top.map((dark, x) => {
      if (dark && bottom[x]) return "█"
      if (dark) return `${DARK_TOP}${COLORS}`
      if (bottom[x]) return "▄"
      return " "
    })
    lines.push(`${COLORS}${cells.join("")}${RESET}`)
  }
  return lines
}

/** Local wall-clock HH:mm, the way the phone shows times. */
export function clockTime(epochMs: number): string {
  const at = new Date(epochMs)
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`
}

export type TerminalLocale = "zh" | "zh-Hant" | "en"

/**
 * First non-empty of LC_ALL, LC_MESSAGES, LANG. Windows usually sets none of them,
 * so there the user's display language (what Intl reports) decides when they are unset.
 */
export function terminalLocale(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  systemLocale: () => string = () => Intl.DateTimeFormat().resolvedOptions().locale,
): TerminalLocale {
  const raw = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find((value) => value && value.length > 0) ?? (platform === "win32" ? systemLocale() : "")
  const [language, scriptOrRegion] = raw.toLowerCase().split(/[.@]/, 1)[0].split(/[-_]/)
  if (language !== "zh") return "en"
  return ["hant", "tw", "hk", "mo"].includes(scriptOrRegion) ? "zh-Hant" : "zh"
}

export function supportsServiceCommands(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32"
}

/** "7f3a9c2e…" → "7f3a 9c2e …" (4-character groups, any length). */
export function groupPairingCode(token: string): string {
  return token.match(/.{1,4}/g)?.join(" ") ?? token
}

const paint = (code: string) => (text: string) => `${code}${text}${RESET}`
/** ANSI 16-colour styles the terminal copy uses (design v159): green = success / prompt, yellow = a question or a failure. */
export const style = { bold: paint(BOLD), dim: paint(DIM), green: paint("\x1b[32m"), yellow: paint("\x1b[33m") }

/** "⎈ rudder 正在运行 · mac-studio": the first line of a foreground rudder (D-terminal-1 / D-terminal-3). */
export function runningLine(machine: string, locale: TerminalLocale): string {
  return style.bold(locale === "zh-Hant" ? `⎈ rudder 正在執行 · ${machine}` : locale === "zh" ? `⎈ rudder 正在运行 · ${machine}` : `⎈ rudder is running · ${machine}`)
}

/** The open pairing window with what is left of it as m:ss (D-terminal-1). */
export function windowLine(remainingMs: number, locale: TerminalLocale): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const left = style.bold(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`)
  return locale === "zh-Hant" ? `配對視窗已開啟，剩餘 ${left}（連線一部裝置後自動關閉）` : locale === "zh" ? `配对窗口已开启，剩余 ${left}（连接一台设备后自动关闭）` : `Pairing is open for ${left} (closes after one device connects)`
}

/** `rudder login`'s join link (contract C8, D-terminal-3): opens the account confirmation in Rudder, with sign-in first if needed. */
export function loginBanner(link: { url: string; expiresAt: number }, locale: TerminalLocale, { startedHere = false, platform = process.platform }: { startedHere?: boolean; platform?: NodeJS.Platform } = {}): string[] {
  const zh = locale === "zh"
  // The fingerprint is the link's `k` in groups of four: the confirm page on the phone shows the same digits.
  const k = new URLSearchParams(new URL(link.url).hash.slice(1)).get("k")
  const lines = [
    style.bold(locale === "zh-Hant" ? "將這部電腦加入你的 Rudder 帳號" : zh ? "将此电脑加入你的 Rudder 账号" : "Add this computer to your Rudder account"),
    "",
    ...renderQr(link.url),
    ...(locale === "zh-Hant" ? ["用手機相機掃描，或在裝有 Rudder 的裝置上開啟連結。", "尚未登入時，可在手機登入後確認加入。"] : zh ? ["用手机相机扫码，或在装有 Rudder 的设备上打开链接。", "未登录可在手机上登录后确认加入。"] : ["Scan with your phone’s camera, or open this link in Rudder.", "If signed out, sign in on your phone and then confirm."]),
    style.green(link.url),
  ]
  if (k) {
    const digits = style.bold(groupPairingCode(k))
    lines.push(locale === "zh-Hant" ? `電腦指紋 ${digits}（確認頁會顯示相同數字）` : zh ? `电脑指纹 ${digits}（确认页将显示相同数字）` : `Computer fingerprint ${digits} (same on the confirm page)`)
  }
  const until = clockTime(link.expiresAt)
  lines.push("", style.dim(locale === "zh-Hant" ? `⠹ 等待確認…（有效至 ${until}）` : zh ? `⠹ 等待确认…（有效期至 ${until}）` : `⠹ Waiting for confirmation… (valid until ${until})`))
  if (startedHere) {
    if (supportsServiceCommands(platform)) {
      const install = style.bold("rudder install")
      lines.push(style.dim(locale === "zh-Hant" ? `關閉這個終端機後，rudder 也會停止。若要在背景執行：${install}` : zh ? `关闭此终端将同时停止 rudder。如需后台运行：${install}` : `Closing this terminal stops rudder. To keep it running: ${install}`))
    } else {
      lines.push(style.dim(locale === "zh-Hant" ? "關閉這個終端機後，rudder 也會停止。若要在背景執行，請設定 systemd 服務。" : zh ? "关闭此终端将同时停止 rudder。如需后台运行，请配置 systemd 服务。" : "Closing this terminal stops rudder. For background operation on Linux, configure a systemd service."))
    }
  }
  return lines
}

/**
 * The pairing banner (D-terminal-1 for `rudder`, D-terminal-4 for `rudder pair`). With the window open, discovery
 * leads and the QR is the fallback. The QR and the link carry the certificate fingerprint.
 */
export function pairBanner(
  link: { url: string; expiresAt: number },
  machine: string,
  locale: TerminalLocale,
  {
    notice,
    windowExpiresAt = null,
    style: kind = "run",
    now = Date.now,
  }: { notice?: string | null; windowExpiresAt?: number | null; style?: "run" | "pair"; now?: () => number } = {},
): string[] {
  const zh = locale === "zh"
  const open = windowExpiresAt !== null
  const lines: string[] = kind === "run" ? [runningLine(machine, locale), ""] : []
  if (open) {
    lines.push(windowLine(windowExpiresAt - now(), locale))
    lines.push(locale === "zh-Hant" ? "在手機開啟 Rudder，同一區域網路下會自動發現這部電腦" : zh ? "在手机上打开 Rudder，同一局域网下将自动发现此电脑" : "Open Rudder on your phone. It finds your computer on the local network.")
    lines.push("")
  }
  lines.push(...renderQr(link.url))
  // Without an open window nothing discovers this computer, so scanning is the only way (v152 wording).
  const scan = open ? (locale === "zh-Hant" ? "或用 Rudder 掃描 QR Code 連線" : zh ? "或用 Rudder 扫码连接" : "Or scan with Rudder to connect") : locale === "zh-Hant" ? "用 Rudder 掃描 QR Code 連線" : zh ? "用 Rudder 扫码连接" : "Scan with Rudder to connect"
  lines.push(style.bold(scan))
  lines.push(style.dim(link.url))
  if (kind === "run") lines.push("", style.dim(locale === "zh-Hant" ? "若要將這部電腦加入帳號：rudder login" : zh ? "如需将此电脑加入账号：rudder login" : "To keep this computer with your account: rudder login"))
  if (notice) lines.push("", notice)
  return lines
}

/** The 6-digit code a phone asked for (D-terminal-2): who wants in, then the code, valid for the two minutes of `CODE_TTL_MS`. */
export function codeLines(event: { digits: string; device?: string }, locale: TerminalLocale): string[] {
  const zh = locale === "zh"
  const spaced = style.bold(`${event.digits.slice(0, 3)} ${event.digits.slice(3)}`)
  const device = event.device ?? "iPhone"
  const dot = style.green("●")
  if (locale === "zh-Hant") {
    return ["", `${dot} 「${device}」要求連線至這部電腦`, "", `  ${style.green("配對碼")}  ${spaced}   ${style.dim("請在手機輸入，2 分鐘內有效")}`, ""]
  }
  return zh
    ? ["", `${dot} 「${device}」请求连接此电脑`, "", `  ${style.green("配对码")}  ${spaced}   ${style.dim("请在手机上输入，2 分钟内有效")}`, ""]
    : ["", `${dot} “${device}” wants to connect`, "", `  ${style.green("Code")}  ${spaced}   ${style.dim("Enter it on your phone within 2 minutes")}`, ""]
}

/**
 * Why a typed code did not pair. Success is null (the `paired` line follows); a device write failure has no line of its
 * own. A wrong code shows up as a second or third CPace exchange on one attempt (the phone retries after the
 * computer's tag did not match) or as a wrong phone tag at `finish`.
 */
export function codeDoneLine(event: PairEvent, locale: TerminalLocale): string | null {
  if (event.ok) return null
  const zh = locale === "zh"
  switch (event.reason) {
    case "code_wrong":
    case "used_up": {
      const left = event.attemptsLeft ?? 0
      return style.yellow(locale === "zh-Hant" ? `✗ 配對碼錯誤（還可試 ${left} 次）` : zh ? `✗ 配对码错误（还可尝试 ${left} 次）` : `✗ Wrong code (${left} ${left === 1 ? "try" : "tries"} left)`)
    }
    case "code_expired":
      return style.yellow(locale === "zh-Hant" ? "✗ 配對碼已過期。請在手機上點按「重新取得配對碼」。" : zh ? "✗ 配对码已过期。请在手机上轻点「重新获取配对码」。" : "✗ The code expired. Tap Get a New Code on your phone.")
    case "cancelled":
      return style.dim(locale === "zh-Hant" ? "○ 手機已取消本次配對" : zh ? "○ 手机已取消本次配对" : "○ The phone cancelled this pairing")
    default:
      return null
  }
}

/** Printed when the pairing window shuts: ran out, closed by hand or by a pairing, or too many tries. */
export function windowClosedLine(locale: TerminalLocale, reason?: string): string {
  const zh = locale === "zh"
  if (reason === "attempts") return style.yellow(locale === "zh-Hant" ? "○ 嘗試次數已達上限，配對視窗已關閉。若要重試：rudder pair" : zh ? "○ 尝试次数已达上限，配对窗口已关闭。如需重试：rudder pair" : "○ Too many tries, pairing closed. To try again: rudder pair")
  return style.dim(locale === "zh-Hant" ? "○ 配對視窗已關閉。若要連線新裝置：rudder pair" : zh ? "○ 配对窗口已关闭。如需连接新设备：rudder pair" : "○ Pairing closed. To connect a new device: rudder pair")
}

/**
 * Turns pair events into terminal lines, for the foreground `rudder` and for `rudder` / `rudder pair` attached to a
 * running daemon. One `print` call takes the events that arrived together: a failed code is followed by what is left of
 * the window only when the window is still open after them all.
 */
export class PairEventPrinter {
  private windowExpiresAt: number | null
  private justPaired = false
  private readonly locale: TerminalLocale
  private readonly now: () => number

  constructor(locale: TerminalLocale, { windowExpiresAt = null, now = Date.now }: { windowExpiresAt?: number | null; now?: () => number }) {
    this.locale = locale
    this.windowExpiresAt = windowExpiresAt
    this.now = now
  }

  /** `ended`: a phone connected or the window closed, so a terminal that only follows this pairing can stop. */
  print(events: PairEvent[]): { lines: string[]; ended: boolean } {
    const locale = this.locale
    const zh = locale === "zh"
    const lines: string[] = []
    let ended = false
    let remindWindow = false
    // Where a cancel's line went: a refusal on this computer also cancels the code, then closes the window by hand.
    let cancelledAt = -1
    for (const event of events) {
      if (event.kind === "window") {
        if (event.open) {
          this.justPaired = false
          this.windowExpiresAt = typeof event.expiresAt === "number" ? event.expiresAt : null
        } else {
          this.windowExpiresAt = null
          // The closed line covers it; "the phone cancelled" would blame the phone for this computer's refusal.
          if (event.reason === "manual" && cancelledAt >= 0) lines.splice(cancelledAt, 1)
          cancelledAt = -1
          if (!this.justPaired) lines.push(windowClosedLine(this.locale, event.reason))
          ended = true
        }
      } else if (event.kind === "scanned") {
        lines.push(style.dim(locale === "zh-Hant" ? "● 手機已掃描 QR Code，等待確認…" : zh ? "● 手机已扫码，等待确认…" : "● Phone scanned the code, waiting for confirmation…"))
      } else if (event.kind === "code" && typeof event.digits === "string") {
        lines.push(...codeLines({ digits: event.digits, device: event.device }, this.locale))
      } else if (event.kind === "codeDone") {
        const line = codeDoneLine(event, this.locale)
        if (event.reason === "cancelled" && line) cancelledAt = lines.length
        if (line) lines.push(line)
        if (event.reason === "code_expired" || event.reason === "cancelled") remindWindow = true
      } else if (event.kind === "paired") {
        const device = event.device ?? "iPhone"
        lines.push(style.green(locale === "zh-Hant" ? `✓ 「${device}」已連線` : zh ? `✓ 「${device}」已连接` : `✓ “${device}” connected`), windowClosedLine(this.locale, "paired"))
        // Its own window-closed event (if the window was open) follows; the line above already said so.
        this.justPaired = true
        ended = true
      }
    }
    if (remindWindow && this.windowExpiresAt !== null) lines.push(windowLine(this.windowExpiresAt - this.now(), this.locale))
    return { lines, ended }
  }
}
