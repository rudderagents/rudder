import { describe, expect, test } from "bun:test"
import jsQR from "jsqr"
import { pairUrl } from "./pair"
import type { PairEvent } from "./pair-events"
import { clockTime, codeDoneLine, codeLines, loginBanner, PairEventPrinter, pairBanner, QUIET_ZONE, qrMatrix, renderQr, terminalLocale, windowClosedLine, windowLine } from "./qr"

const FINGERPRINT = "a".repeat(64)
const EXPIRES = new Date(2026, 9, 22, 9, 5).getTime()
const TOKEN = "0123456789abcdef0123456789abcdef"
const LINK = pairUrl("192.168.31.20", 7749, TOKEN, FINGERPRINT, EXPIRES)

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes is the point
const stripAnsi = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")

/**
 * Reads the half-block text back into module rows: what a camera sees on screen. A cell's top half shows the
 * background colour unless the glyph is █; its bottom half shows the foreground unless the glyph is a space.
 */
function modulesFromText(lines: string[]): boolean[][] {
  const rows: boolean[][] = []
  for (const line of lines) {
    const top: boolean[] = []
    const bottom: boolean[] = []
    let fg = 16
    let bg = 231
    // biome-ignore lint/suspicious/noControlCharactersInRegex: walking ANSI escapes is the point
    for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
      if (part.startsWith("\x1b[")) {
        const codes = part.slice(2, -1).split(";").map(Number)
        for (let i = 0; i < codes.length; i++) {
          if (codes[i + 1] !== 5) continue
          if (codes[i] === 38) fg = codes[i + 2]!
          if (codes[i] === 48) bg = codes[i + 2]!
        }
        continue
      }
      for (const cell of part) {
        top.push((cell === "█" ? fg : bg) === 16)
        bottom.push((cell === " " ? bg : fg) === 16)
      }
    }
    rows.push(top, bottom)
  }
  return rows
}

/** Paints modules as `scale`-pixel squares (dark = 0, light = 255) for the decoder. */
function decode(modules: boolean[][], scale = 6): string | null {
  const height = modules.length * scale
  const width = modules[0].length * scale
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255)
  for (const [y, row] of modules.entries()) {
    for (const [x, dark] of row.entries()) {
      if (!dark) continue
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const at = ((y * scale + dy) * width + x * scale + dx) * 4
          pixels[at] = pixels[at + 1] = pixels[at + 2] = 0
        }
      }
    }
  }
  return jsQR(pixels, width, height, { inversionAttempts: "dontInvert" })?.data ?? null
}

describe("terminal QR", () => {
  test("the rendered half blocks decode back to the pair link", () => {
    const lines = renderQr(LINK)
    const modules = modulesFromText(lines)
    const matrix = qrMatrix(LINK)
    // An odd module count leaves one light padding row under the code.
    expect(modules.slice(0, matrix.length)).toEqual(matrix)
    expect(modules.slice(matrix.length).flat().every((dark) => !dark)).toBe(true)
    expect(decode(modules)).toBe(LINK)
  })

  test("draws with █ ▄ and spaces only: the Chinese Windows console font has no ▀", () => {
    // On the NUC (code page 936, NSimSun) every ▀ came out as a hollow box and the code would not scan (2026-11-19).
    const glyphs = new Set(renderQr(LINK).flatMap((line) => [...stripAnsi(line)]))
    expect([...glyphs].sort()).toEqual([" ", "▄", "█"])
  })

  test("keeps a two-module quiet zone on every side", () => {
    const matrix = qrMatrix(LINK)
    const edge = [...matrix.slice(0, QUIET_ZONE), ...matrix.slice(-QUIET_ZONE)].flat()
    const sides = matrix.flatMap((row) => [...row.slice(0, QUIET_ZONE), ...row.slice(-QUIET_ZONE)])
    expect(QUIET_ZONE).toBe(2)
    expect([...edge, ...sides].every((dark) => !dark)).toBe(true)
    // The finder pattern's dark corner sits right inside the zone.
    expect(matrix[QUIET_ZONE][QUIET_ZONE]).toBe(true)
  })

  test("every line sets black on white explicitly and resets, so the terminal theme cannot invert it", () => {
    for (const line of renderQr(LINK)) {
      expect(line.startsWith("\x1b[38;5;16;48;5;231m")).toBe(true)
      expect(line.endsWith("\x1b[0m")).toBe(true)
    }
  })

  test("a typical link fits an 80-column terminal", () => {
    const width = [...stripAnsi(renderQr(LINK)[0])].length
    expect(width).toBeLessThanOrEqual(80)
  })

  test("a LAN + MagicDNS link still fits 80 columns and scans back whole", () => {
    const hosts = ["192.168.31.20", "mac-studio-of-someone.tail1234ab.ts.net"]
    const link = pairUrl(hosts, 7749, TOKEN, FINGERPRINT, EXPIRES, null, null, "darwin")
    const lines = renderQr(link)
    expect([...stripAnsi(lines[0])].length).toBeLessThanOrEqual(80)
    expect(decode(modulesFromText(lines))).toBe(link)
  })

  const NOW = new Date(2026, 10, 26, 9, 0).getTime()
  const opts = { windowExpiresAt: NOW + 598_000, now: () => NOW }

  test("the foreground banner follows v159 D-terminal-1 in Chinese and English", () => {
    const zh = pairBanner({ url: LINK, expiresAt: EXPIRES }, "Mac Studio", "zh", opts).map(stripAnsi)
    expect(zh.slice(0, 5)).toEqual(["⎈ rudder 正在运行 · Mac Studio", "", "配对窗口已开启，剩余 9:58（连接一台设备后自动关闭）", "在手机上打开 Rudder，同一局域网下将自动发现此电脑", ""])
    expect(zh.slice(-4)).toEqual(["或用 Rudder 扫码连接", LINK, "", "如需将此电脑加入账号：rudder login"])
    expect(zh.some((line) => line.startsWith("单次有效") || line.startsWith("配对码") || line.startsWith("指纹"))).toBe(false)

    const en = pairBanner({ url: LINK, expiresAt: EXPIRES }, "Mac Studio", "en", opts).map(stripAnsi)
    expect(en.slice(0, 5)).toEqual([
      "⎈ rudder is running · Mac Studio",
      "",
      "Pairing is open for 9:58 (closes after one device connects)",
      "Open Rudder on your phone. It finds your computer on the local network.",
      "",
    ])
    expect(en.slice(-4)).toEqual(["Or scan with Rudder to connect", LINK, "", "To keep this computer with your account: rudder login"])
    expect(en.some((line) => line.startsWith("Single use") || line.startsWith("Pairing code") || line.startsWith("Fingerprint"))).toBe(false)
    expect(clockTime(new Date(2026, 9, 22, 23, 59).getTime())).toBe("23:59")
  })

  test("the scan line is bold, the link and the account hint dim, the countdown bold", () => {
    const raw = pairBanner({ url: LINK, expiresAt: EXPIRES }, "Mac Studio", "zh", opts)
    expect(raw).toContain("\x1b[1m或用 Rudder 扫码连接\x1b[0m")
    expect(raw).toContain(`\x1b[2m${LINK}\x1b[0m`)
    expect(raw).toContain("\x1b[2m如需将此电脑加入账号：rudder login\x1b[0m")
    expect(raw).toContain("配对窗口已开启，剩余 \x1b[1m9:58\x1b[0m（连接一台设备后自动关闭）")
  })

  test("rudder pair (D-terminal-4) is the window, discovery, QR, scan and link only", () => {
    const lines = pairBanner({ url: LINK, expiresAt: EXPIRES }, "Mac Studio", "en", { ...opts, style: "pair" }).map(stripAnsi)
    expect(lines[0]).toBe("Pairing is open for 9:58 (closes after one device connects)")
    expect(lines.slice(-2)).toEqual(["Or scan with Rudder to connect", LINK])
    expect(lines.some((line) => line.startsWith("Fingerprint") || line.startsWith("指纹"))).toBe(false)
    expect(lines.some((line) => line.includes("rudder login") || line.startsWith("⎈"))).toBe(false)
  })

  test("with the window shut the banner drops the countdown and the discovery line and scan is the only way", () => {
    const url = pairUrl("192.168.31.20", 7749, TOKEN, null, EXPIRES)
    const lines = pairBanner({ url, expiresAt: EXPIRES }, "Mac Studio", "zh").map(stripAnsi)
    expect(lines.some((line) => line.startsWith("配对窗口") || line.startsWith("在手机上打开"))).toBe(false)
    expect(lines).toContain("用 Rudder 扫码连接")
    expect(lines.some((line) => line.startsWith("Fingerprint") || line.startsWith("指纹"))).toBe(false)
  })

  test("the countdown reads m:ss and never goes below zero", () => {
    expect(stripAnsi(windowLine(600_000, "zh"))).toBe("配对窗口已开启，剩余 10:00（连接一台设备后自动关闭）")
    expect(stripAnsi(windowLine(340_000, "en"))).toBe("Pairing is open for 5:40 (closes after one device connects)")
    expect(stripAnsi(windowLine(-5, "en"))).toBe("Pairing is open for 0:00 (closes after one device connects)")
  })

  test("terminalLocale prefers LC_ALL, then LC_MESSAGES, then LANG", () => {
    expect(terminalLocale({ LANG: "zh_CN.UTF-8" })).toBe("zh")
    expect(terminalLocale({ LANG: "en_US.UTF-8" })).toBe("en")
    expect(terminalLocale({ LC_ALL: "zh_TW.UTF-8", LANG: "en_US" })).toBe("zh-Hant")
    for (const alias of ["zh-Hant", "zh_HK.UTF-8", "zh-MO", "zh-Hant-HK", "ZH_hant_TW"]) {
      expect(terminalLocale({ LC_MESSAGES: alias, LANG: "en_US" })).toBe("zh-Hant")
    }
    expect(terminalLocale({}, "win32", () => "zh-TW")).toBe("zh-Hant")
    expect(terminalLocale({ LANG: "zh-Hans-TW" })).toBe("zh")
    expect(terminalLocale({ LANG: "zho" })).toBe("en")
    expect(terminalLocale({ LANG: "C" })).toBe("en")
    expect(terminalLocale({})).toBe("en")
  })
})

describe("pairing code lines", () => {
  const done = (ok: boolean, reason?: string, attemptsLeft?: number) => ({ seq: 1, kind: "codeDone" as const, ok, reason, attemptsLeft })

  test("the code block follows D-terminal-2", () => {
    const en = codeLines({ digits: "482913", device: "zy’s iPhone" }, "en").map(stripAnsi)
    expect(en).toEqual(["", "● “zy’s iPhone” wants to connect", "", "  Code  482 913   Enter it on your phone within 2 minutes", ""])
    const zh = codeLines({ digits: "048213", device: "zy 的 iPhone" }, "zh")
    expect(zh.map(stripAnsi)).toEqual(["", "● 「zy 的 iPhone」请求连接此电脑", "", "  配对码  048 213   请在手机上输入，2 分钟内有效", ""])
    const hant = codeLines({ digits: "048213", device: "zy 的 iPhone" }, "zh-Hant").map(stripAnsi)
    expect(hant).toEqual(["", "● 「zy 的 iPhone」要求連線至這部電腦", "", "  配對碼  048 213   請在手機輸入，2 分鐘內有效", ""])
    // 配对码 green, the digits bold, the explanation dim.
    expect(zh[3]).toBe("  \x1b[32m配对码\x1b[0m  \x1b[1m048 213\x1b[0m   \x1b[2m请在手机上输入，2 分钟内有效\x1b[0m")
    expect(zh[1]).toBe("\x1b[32m●\x1b[0m 「zy 的 iPhone」请求连接此电脑")
  })

  test("each way a code ends has its v159 line; success stays quiet", () => {
    expect(codeDoneLine(done(false, "code_wrong", 2), "zh")).toContain("✗ 配对码错误（还可尝试 2 次）")
    expect(stripAnsi(codeDoneLine(done(false, "code_wrong", 2), "en")!)).toBe("✗ Wrong code (2 tries left)")
    expect(stripAnsi(codeDoneLine(done(false, "used_up", 0), "zh")!)).toBe("✗ 配对码错误（还可尝试 0 次）")
    expect(stripAnsi(codeDoneLine(done(false, "code_expired"), "zh")!)).toBe("✗ 配对码已过期。请在手机上轻点「重新获取配对码」。")
    expect(stripAnsi(codeDoneLine(done(false, "code_expired"), "en")!)).toBe("✗ The code expired. Tap Get a New Code on your phone.")
    expect(stripAnsi(codeDoneLine(done(false, "cancelled"), "zh")!)).toBe("○ 手机已取消本次配对")
    expect(stripAnsi(codeDoneLine(done(false, "cancelled"), "en")!)).toBe("○ The phone cancelled this pairing")
    expect(codeDoneLine(done(true), "en")).toBeNull()
    expect(codeDoneLine(done(false, "failed"), "en")).toBeNull()
  })

  test("a closed window says why: run out or too many tries", () => {
    expect(stripAnsi(windowClosedLine("zh", "expired"))).toBe("○ 配对窗口已关闭。如需连接新设备：rudder pair")
    expect(stripAnsi(windowClosedLine("en", "manual"))).toBe("○ Pairing closed. To connect a new device: rudder pair")
    expect(stripAnsi(windowClosedLine("zh", "attempts"))).toBe("○ 尝试次数已达上限，配对窗口已关闭。如需重试：rudder pair")
    expect(stripAnsi(windowClosedLine("en", "attempts"))).toBe("○ Too many tries, pairing closed. To try again: rudder pair")
  })
})

describe("pair event printer", () => {
  const NOW = new Date(2026, 10, 26, 9, 0).getTime()
  const ev = (event: Record<string, unknown>) => ({ seq: 1, ...event }) as PairEvent

  test("an expired code is followed by what is left of the open window", () => {
    const printer = new PairEventPrinter("zh", { windowExpiresAt: NOW + 340_000, now: () => NOW })
    const { lines, ended } = printer.print([ev({ kind: "codeDone", ok: false, reason: "code_expired" })])
    expect(lines.map(stripAnsi)).toEqual(["✗ 配对码已过期。请在手机上轻点「重新获取配对码」。", "配对窗口已开启，剩余 5:40（连接一台设备后自动关闭）"])
    expect(ended).toBe(false)
  })

  test("a refusal on this computer (manual close) is not blamed on the phone and does not claim the window is open", () => {
    const printer = new PairEventPrinter("en", { windowExpiresAt: NOW + 340_000, now: () => NOW })
    const { lines, ended } = printer.print([
      ev({ kind: "codeDone", ok: false, reason: "cancelled" }),
      ev({ kind: "window", open: false, expiresAt: null, reason: "manual" }),
    ])
    expect(lines.map(stripAnsi)).toEqual(["○ Pairing closed. To connect a new device: rudder pair"])
    expect(ended).toBe(true)
  })

  test("a cancel on the phone keeps the window open and says so", () => {
    const printer = new PairEventPrinter("zh", { windowExpiresAt: NOW + 340_000, now: () => NOW })
    const { lines, ended } = printer.print([ev({ kind: "codeDone", ok: false, reason: "cancelled" })])
    expect(lines.map(stripAnsi)).toEqual(["○ 手机已取消本次配对", "配对窗口已开启，剩余 5:40（连接一台设备后自动关闭）"])
    expect(ended).toBe(false)
  })

  test("a connected phone prints the result and the closed window once", () => {
    const printer = new PairEventPrinter("zh", { windowExpiresAt: NOW + 340_000, now: () => NOW })
    const first = printer.print([ev({ kind: "paired", device: "zy 的 iPhone" })])
    expect(first.lines.map(stripAnsi)).toEqual(["✓ 「zy 的 iPhone」已连接", "○ 配对窗口已关闭。如需连接新设备：rudder pair"])
    expect(first.ended).toBe(true)
    expect(printer.print([ev({ kind: "window", open: false, expiresAt: null, reason: "paired" })]).lines).toEqual([])
    expect(stripAnsi(printer.print([ev({ kind: "scanned" })]).lines[0]!)).toBe("● 手机已扫码，等待确认…")
  })

  test("too many tries closes the window with its own line", () => {
    const printer = new PairEventPrinter("zh", {})
    const { lines } = printer.print([ev({ kind: "window", open: false, expiresAt: null, reason: "attempts" })])
    expect(lines.map(stripAnsi)).toEqual(["○ 尝试次数已达上限，配对窗口已关闭。如需重试：rudder pair"])
  })
})

describe("rudder login banner (D-terminal-3)", () => {
  const JOIN = "https://rudderagents.com/join#c=c-1&k=a1b2c3d4e5f60718&n=YnVpbGQtYm94"
  const until = new Date(2026, 10, 26, 10, 20).getTime()

  test("Chinese", () => {
    const lines = loginBanner({ url: JOIN, expiresAt: until }, "zh").map(stripAnsi)
    expect(lines[0]).toBe("将此电脑加入你的 Rudder 账号")
    expect(lines[1]).toBe("")
    expect(lines.slice(-6)).toEqual([
      "用手机相机扫码，或在装有 Rudder 的设备上打开链接。",
      "未登录可在手机上登录后确认加入。",
      JOIN,
      "电脑指纹 a1b2 c3d4 e5f6 0718（确认页将显示相同数字）",
      "",
      "⠹ 等待确认…（有效期至 10:20）",
    ])
  })

  test("Traditional Chinese", () => {
    const lines = loginBanner({ url: JOIN, expiresAt: 0 }, "zh-Hant").map(stripAnsi)
    expect(lines).toContain("用手機相機掃描，或在裝有 Rudder 的裝置上開啟連結。")
    expect(lines).toContain("尚未登入時，可在手機登入後確認加入。")
  })

  test("English, started in this terminal", () => {
    const raw = loginBanner({ url: JOIN, expiresAt: until }, "en", { startedHere: true })
    const lines = raw.map(stripAnsi)
    expect(lines.slice(-7)).toEqual([
      "Scan with your phone’s camera, or open this link in Rudder.",
      "If signed out, sign in on your phone and then confirm.",
      JOIN,
      "Computer fingerprint a1b2 c3d4 e5f6 0718 (same on the confirm page)",
      "",
      "⠹ Waiting for confirmation… (valid until 10:20)",
      "Closing this terminal stops rudder. To keep it running: rudder install",
    ])
    expect(raw).toContain(`\x1b[32m${JOIN}\x1b[0m`)
  })
})

describe("72 columns", () => {
  // wcwidth: CJK, CJK punctuation and full-width forms take two columns.
  const columns = (line: string) =>
    [...stripAnsi(line)].reduce((sum, ch) => sum + (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1), 0)

  test("every copy line but the QR and the links fits 72 columns", () => {
    const NOW = Date.now()
    const JOIN = "https://rudderagents.com/join#c=c-1&k=a1b2c3d4e5f60718&n=YnVpbGQtYm94"
    for (const locale of ["zh", "en"] as const) {
      const lines = [
        ...pairBanner({ url: LINK, expiresAt: EXPIRES }, "mac-studio", locale, { windowExpiresAt: NOW + 600_000, now: () => NOW }),
        ...loginBanner({ url: JOIN, expiresAt: EXPIRES }, locale, { startedHere: true }),
        ...codeLines({ digits: "482913", device: locale === "zh" ? "zy-的-iPhone-17-Pro-Max-出差用" : "Zhang-Wei’s-iPhone-17-Pro-Max-Travel" }, locale),
        ...["code_wrong", "code_expired", "cancelled"].map((reason) => codeDoneLine({ seq: 1, kind: "codeDone", ok: false, reason, attemptsLeft: 2 }, locale)!),
        windowClosedLine(locale, "expired"),
        windowClosedLine(locale, "attempts"),
      ].filter((line) => !line.includes("\x1b[38;5;") && !stripAnsi(line).includes("://"))
      for (const line of lines) expect([stripAnsi(line), columns(line)]).toEqual([stripAnsi(line), Math.min(columns(line), 72)])
    }
  })
})
