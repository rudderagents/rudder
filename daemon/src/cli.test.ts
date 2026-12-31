import { describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeAdapter } from "./adapter/fake"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, loadComputerKey } from "./account/claim"
import { AccountClaimError } from "./account/computer-claim"
import { daemonAnswers, deviceLines, type DevicesDeps, followPairing, listDevices, listPushes, login, loginInThisProcess, logout, pair, parseCli, revokeDevice, runCli, setApproval, setRelay, usageFor } from "./cli"
import { checkLocalSocket, EVENTS_REQUEST_TIMEOUT_MS, type LocalAnswer, LocalChannelError, localRequest, localSocketPath, matchDevice } from "./local"
import { startServer } from "./server"
import { introductionTokens, mintIntroductionToken } from "./pair"
import { Store } from "./store"

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes is the point
const stripAnsi = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "")

describe("arguments", () => {
  test("diagnose accepts only an optional project directory", () => {
    expect(parseCli(["diagnose"])).toEqual({ kind: "diagnose", cwd: undefined })
    expect(parseCli(["diagnose", "/fixture/project"])).toEqual({ kind: "diagnose", cwd: "/fixture/project" })
    expect(() => parseCli(["diagnose", "--unknown"])).toThrow()
    expect(() => parseCli(["diagnose", "/one", "/two"])).toThrow()
  })
  test("no argument runs the daemon; the rest are commands", () => {
    expect(parseCli([])).toEqual({ kind: "run" })
    expect(parseCli(["pair"])).toEqual({ kind: "pair", json: false })
    expect(parseCli(["pair", "--json"])).toEqual({ kind: "pair", json: true })
    expect(() => parseCli(["pair", "--now"])).toThrow("unknown option for pair: --now")
    expect(parseCli(["--version"])).toEqual({ kind: "version" })
    expect(parseCli(["-v"])).toEqual({ kind: "version" })
    expect(parseCli(["version", "--json"])).toEqual({ kind: "version", json: true })
    expect(() => parseCli(["version", "--bogus"])).toThrow()
    expect(parseCli(["help"])).toEqual({ kind: "help" })
    expect(parseCli(["--help"])).toEqual({ kind: "help" })
    expect(parseCli(["install"])).toEqual({ kind: "install" })
    expect(parseCli(["uninstall", "--purge"])).toEqual({ kind: "uninstall", purge: true })
    expect(parseCli(["login"])).toEqual({ kind: "login", yes: false })
    expect(parseCli(["login", "--yes"])).toEqual({ kind: "login", yes: true })
    expect(parseCli(["login", "-y"])).toEqual({ kind: "login", yes: true })
    expect(() => parseCli(["login", "ABCD2345"])).toThrow("unknown option for login: ABCD2345")
    expect(parseCli(["logout"])).toEqual({ kind: "logout", yes: false, local: false })
    expect(parseCli(["logout", "--yes"])).toEqual({ kind: "logout", yes: true, local: false })
    expect(parseCli(["logout", "-y"])).toEqual({ kind: "logout", yes: true, local: false })
    expect(parseCli(["logout", "--local"])).toEqual({ kind: "logout", yes: false, local: true })
    expect(parseCli(["logout", "--yes", "--local"])).toEqual({ kind: "logout", yes: true, local: true })
    expect(() => parseCli(["logout", "--bogus"])).toThrow("unknown option for logout: --bogus")
    expect(parseCli(["status"])).toEqual({ kind: "status", json: false })
    expect(parseCli(["status", "--json"])).toEqual({ kind: "status", json: true })
    expect(parseCli(["relay"])).toEqual({ kind: "relay", mode: "status" })
    expect(parseCli(["relay", "on"])).toEqual({ kind: "relay", mode: "on" })
    expect(parseCli(["relay", "off"])).toEqual({ kind: "relay", mode: "off" })
    expect(parseCli(["approval"])).toEqual({ kind: "approval", mode: "status" })
    expect(parseCli(["approval", "status"])).toEqual({ kind: "approval", mode: "status" })
    expect(parseCli(["approval", "on"])).toEqual({ kind: "approval", mode: "on" })
    expect(parseCli(["approval", "off"])).toEqual({ kind: "approval", mode: "off" })
    expect(() => parseCli(["approval", "maybe"])).toThrow("unknown approval command: maybe")
    expect(() => parseCli(["approval", "on", "extra"])).toThrow("approval takes only on, off, or status")
    expect(parseCli(["pushes"])).toEqual({ kind: "pushes", limit: 30 })
    expect(parseCli(["pushes", "--last", "10"])).toEqual({ kind: "pushes", limit: 10 })
    expect(() => parseCli(["pushes", "--last", "0"])).toThrow("pushes --last requires an integer between 1 and 200")
    expect(() => parseCli(["pushes", "--last", "201"])).toThrow("pushes --last requires an integer between 1 and 200")
    expect(() => parseCli(["pushes", "--bogus"])).toThrow("unknown option for pushes: --bogus")
  })

  test("pushes lists recent audit entries from daemon and offline DB, highlighting duplicates", async () => {
    const store = new Store(":memory:")
    try {
      store.notificationAudit.record({
        createdAt: Date.UTC(2026, 11, 23, 12, 0, 0),
        eventId: "ev-dup",
        sessionId: "sess-1234",
        deviceId: "dev-12345678",
        endpointKey: "ep-1",
        kind: "done",
        channel: "liveactivity",
        decision: "live_alert",
        reason: "200:liveactivity",
        gatewayStatus: "200:liveactivity",
      })
      store.notificationAudit.record({
        createdAt: Date.UTC(2026, 11, 23, 12, 0, 1),
        eventId: "ev-dup",
        sessionId: "sess-1234",
        deviceId: "dev-12345678",
        endpointKey: "ep-1",
        kind: "done",
        channel: "push",
        decision: "push_alert",
        reason: "ordinary_banner",
      })
      const entries = store.notificationAudit.listRecent(10)
      const duplicates = store.notificationAudit.listDuplicateAudibles(10)
      const live = harness([{ status: 200, body: { machine: "m", entries, duplicates } }])
      live.deps.locale = "en"
      expect(await listPushes(live.deps, 10)).toBe(0)
      expect(live.out.join("\n")).toContain("Recent 2 push audit entries:")
      expect(live.out.join("\n")).toContain("Warning: 1 duplicate audible event(s) detected: ev-dup@")

      const offline = harness([null])
      offline.deps.locale = "zh"
      offline.deps.openStore = () => store
      expect(await listPushes(offline.deps, 10)).toBe(0)
      expect(offline.out.join("\n")).toContain("离线记录")
      expect(offline.out.join("\n")).toContain("重复响铃事件")
      expect(usageFor("darwin", "en")).toContain("pushes [--last N]")
      expect(usageFor("darwin", "zh")).toContain("pushes [--last N]")
      expect(usageFor("darwin", "zh-Hant")).toContain("pushes [--last N]")
    } finally {
      store.close()
    }
  })

  test("relay on saves the mode and tells a stopped daemon to use it next start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-relay-mode-"))
    try {
      const { deps, out } = harness([null])
      deps.dataDir = dir
      deps.locale = "en"
      expect(await setRelay(deps, "on")).toBe(0)
      expect(out.join("\n")).toContain("next time rudder starts")
      const { readRelayMode } = await import("./relay/mode")
      expect(readRelayMode(dir)).toBe("on")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("offline relay status shows the effective startup configuration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-relay-offline-"))
    try {
      const status = async (envRelay?: string) => {
        const { deps, out } = harness([null])
        expect(await setRelay({ ...deps, locale: "en", dataDir: dir, envRelay }, "status")).toBe(0)
        return out[0]
      }
      expect(await status()).toBe("Daemon offline. Configured relay: on via wss://relay.rudderagents.com")
      const { writeRelayMode } = await import("./relay/mode")
      writeRelayMode(dir, "off")
      expect(await status(" ")).toBe("Daemon offline. Configured relay: off")
      expect(await status("wss://example.test")).toBe("Daemon offline. Configured relay: on via wss://example.test")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("relay status lists each node", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-relay-status-"))
    try {
      const links = [
        { base: "wss://relay-hk.rudderagents.com", state: "connected", rttMs: 96, lastClose: null },
        { base: "wss://relay.rudderagents.com", state: "waiting", rttMs: null, lastClose: { code: 1006, reason: "Failed to connect", at: 0 } },
      ]
      const { deps, out } = harness([{ status: 200, body: { mode: "on", bases: links.map((link) => link.base), links } }])
      deps.dataDir = dir
      expect(await setRelay(deps, "status")).toBe(0)
      expect(out[0]).toContain("relay: on via")
      expect(out).toContain("relay-hk.rudderagents.com  connected  96 ms")
      expect(out).toContain("relay.rudderagents.com  waiting  last close 1006 Failed to connect")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("relay status prints egress country and detour hint for distant HK egress", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-relay-detour-"))
    try {
      const links = [
        { base: "wss://relay-hk.rudderagents.com", state: "connected", rttMs: 338, node: "hk", nodeRegion: "HK", peerCountry: "US", lastClose: null },
      ]
      const { deps, out } = harness([{ status: 200, body: { mode: "on", bases: [links[0]!.base], links } }])
      deps.dataDir = dir
      expect(await setRelay(deps, "status")).toBe(0)
      expect(out).toContain("relay-hk.rudderagents.com  connected  338 ms (egress US)")
      expect(out.some((line) => line.includes("DOMAIN,relay-hk.rudderagents.com,DIRECT"))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("help lists the platform's supported service commands in each language", () => {
    for (const locale of ["en", "zh", "zh-Hant"] as const) {
      const linux = usageFor("linux", locale)
      expect(linux).toContain("systemd")
      expect(linux).toContain("rudderd/")
      expect(linux).not.toMatch(/^ {2}(install|uninstall|status) /m)
      expect(usageFor("darwin", locale)).toContain("LaunchAgent")
      expect(usageFor("darwin", locale)).toContain("status [--json]")
      expect(usageFor("win32", locale)).not.toContain("status [--json]")
      expect(usageFor("win32", locale)).not.toContain("dataDir")
      expect(usageFor("win32", locale)).toMatch(/^  status +/m)
      expect(usageFor("win32", locale)).toContain("rudder-local.json")
      expect(usageFor("win32", locale)).not.toContain("LaunchAgent")
    }
    expect(usageFor("linux", "zh-Hant")).toContain("配對")
    expect(usageFor("linux", "zh")).toContain("配对")
  })

  test("Linux rejects service commands without touching a service or printing status JSON", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {})
    const out = spyOn(console, "log").mockImplementation(() => {})
    const spawn = spyOn(Bun, "spawnSync").mockImplementation(() => {
      throw new Error("Simulated Linux service commands must not launch host processes")
    })
    try {
      for (const argv of [["install"], ["status", "--json"], ["uninstall", "--purge"]]) {
        expect(await runCli(argv, "linux")).toBe(1)
      }
      expect(out).not.toHaveBeenCalled()
      expect(spawn).not.toHaveBeenCalled()
      expect(err.mock.calls.flat().join("\n")).toContain("systemd")
    } finally {
      spawn.mockRestore()
      out.mockRestore()
      err.mockRestore()
    }
  })

  test("unknown commands and flags are refused", () => {
    expect(() => parseCli(["start"])).toThrow("unknown command: start")
    expect(() => parseCli(["pair", "--now"])).toThrow("unknown option for pair: --now")
  })

  test("a usage error exits 2 without running anything", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {})
    try {
      expect(await runCli(["bogus"])).toBe(2)
    } finally {
      quiet.mockRestore()
    }
  })

  test("main.ts with an argument runs the CLI instead of the daemon", () => {
    const main = join(import.meta.dir, "main.ts")
    const help = Bun.spawnSync(["bun", "run", main, "help"], { env: { ...process.env, RUDDER_PORT: "1", LC_ALL: "C" } })
    expect(help.exitCode).toBe(0)
    expect(help.stdout.toString()).toContain("usage: rudder [command]")
    expect(help.stdout.toString()).not.toContain("rudderd http")
    const version = Bun.spawnSync(["bun", "run", main, "--version"])
    expect(version.stdout.toString()).toMatch(/^rudder \d+\.\d+\.\d+\n$/)
    const json = Bun.spawnSync(["bun", "run", main, "version", "--json"])
    expect(JSON.parse(json.stdout.toString())).toEqual({ version: expect.stringMatching(/^\d+\.\d+\.\d+$/), launcherAbi: [1] })
  })
})

type Answer = LocalAnswer | null

function harness(answers: Answer[], tty = true, port: string | null = null) {
  const out: string[] = []
  const err: string[] = []
  const requested: string[] = []
  const deps: DevicesDeps = {
    socket: "/Users/me/Library/Application Support/Rudder/rudder.sock",
    request: async (method, route) => {
      requested.push(`${method} ${route}`)
      return answers.length > 1 ? answers.shift()! : answers[0]!
    },
    portAnswers: async () => port,
    openStore: () => null,
    tty,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    command: "rudder",
    locale: "zh",
  }
  return { deps, out, err, requested }
}

const info = (token: string) => ({
  status: 200,
  body: { url: `rudder://pair?host=127.0.0.1:7749&token=${token}`, expiresAt: Date.now() + 600_000, machine: "Mac Studio" },
})

/** A real daemon with its local socket in a fresh RUDDER_HOME-like dir (0700, as main.ts makes it). */
function bootLocal(machine = "Test Mac") {
  const home = mkdtempSync(join(tmpdir(), "rudder-cli-"))
  chmodSync(home, 0o700)
  const store = new Store(":memory:")
  store.seedIfEmpty()
  store.setMeta("machine_name", machine)
  const socket = localSocketPath(home)
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket })
  const out: string[] = []
  const err: string[] = []
  const deps: DevicesDeps = {
    socket,
    request: (method, route, body) => localRequest(socket, method, route, body),
    portAnswers: async () => null,
    openStore: () => null,
    tty: false,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    command: "rudder",
    locale: "en",
  }
  const stop = () => {
    started.service.stopScheduler()
    started.perf.stop()
    started.local?.stop()
    started.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
  return { home, store, socket, started, deps, out, err, stop }
}

async function pairPhone(origin: string, token: string, name: string) {
  const response = await fetch(`${origin}/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, name }) })
  return (await response.json()) as { deviceId: string; sessionKey: string }
}

describe("rudder with no command", () => {
  test("a daemon answering on this RUDDER_HOME's socket counts as running, so no second one starts", async () => {
    expect(await daemonAnswers(harness([info("a")]).deps)).toBe(true)
    expect(await daemonAnswers(harness([{ status: 404, body: null }]).deps)).toBe(true)
    expect(await daemonAnswers(harness([null]).deps)).toBe(false)
  })
})

/** A tty pair run: fresh code, window opened, then a phone pairs so the follow ends. */
function pairHarness() {
  return harness([info("new"), { status: 200, body: { open: true, expiresAt: Date.now() + 600_000 } }, { status: 200, body: { events: [{ seq: 1, kind: "paired", device: "iPhone" }], latest: 1 } }])
}

describe("rudder pair", () => {
  test("asks the daemon on its socket for a fresh code and shows its QR code", async () => {
    const h = pairHarness()
    expect(await pair(h.deps, { json: false })).toBe(0)
    expect(h.requested.slice(0, 2)).toEqual(["POST /local/pair", "POST /local/pair/window"])
    const lines = h.out.map(stripAnsi)
    // D-terminal-4: the window and discovery first, the QR as the fallback, no header.
    expect(lines.slice(0, 2)).toEqual(["配对窗口已开启，剩余 10:00（连接一台设备后自动关闭）", "在手机上打开 Rudder，同一局域网下将自动发现此电脑"])
    expect(lines).toContain("或用 Rudder 扫码连接")
    expect(lines.some((line) => line.startsWith("配对码 new") || line.startsWith("⎈"))).toBe(false)
    expect(lines.filter((line) => line.startsWith("rudder://"))).toEqual(["rudder://pair?host=127.0.0.1:7749&token=new"])
  })

  test("a classic Windows console also gets the code as a picture", async () => {
    const h = pairHarness()
    const shown: string[] = []
    h.deps.showQrImage = (url) => {
      shown.push(url)
      return "C:\\R\\pair-qr.png"
    }
    expect(await pair(h.deps, { json: false })).toBe(0)
    expect(shown).toEqual(["rudder://pair?host=127.0.0.1:7749&token=new"])
    expect(h.out.some((line) => line.includes("已以图片形式打开：C:\\R\\pair-qr.png"))).toBe(true)
  })

  test("a picture that cannot be written is reported and the terminal code still stands", async () => {
    const h = pairHarness()
    h.deps.showQrImage = () => {
      throw new Error("EACCES: permission denied")
    }
    expect(await pair(h.deps, { json: false })).toBe(0)
    expect(h.err.join("\n")).toContain("could not open the code as a picture: EACCES")
  })

  test("an English locale prints the English banner", async () => {
    const h = pairHarness()
    h.deps.locale = "en"
    expect(await pair(h.deps, { json: false })).toBe(0)
    const lines = h.out.map(stripAnsi)
    expect(lines.slice(0, 2)).toEqual(["Pairing is open for 10:00 (closes after one device connects)", "Open Rudder on your phone. It finds your computer on the local network."])
    expect(lines).toContain("Or scan with Rudder to connect")
    expect(lines.some((line) => line.startsWith("Pairing code"))).toBe(false)
    expect(lines.some((line) => line.startsWith("Fingerprint"))).toBe(false)
    expect(lines.filter((line) => line.startsWith("rudder://"))).toEqual(["rudder://pair?host=127.0.0.1:7749&token=new"])
  })

  test("piped output gets the plain link: the person asked for it", async () => {
    const h = harness([info("new")], false)
    expect(await pair(h.deps, { json: false })).toBe(0)
    expect(h.out[0]).toBe("rudder://pair?host=127.0.0.1:7749&token=new")
    expect(h.out[1]).toMatch(/^single use, valid until \d\d:\d\d$/)
  })

  test("--json prints one JSON line with url, expiresAt and machine, even on a tty", async () => {
    const h = pairHarness()
    expect(await pair(h.deps, { json: true })).toBe(0)
    expect(h.out).toHaveLength(1)
    expect(JSON.parse(h.out[0]!)).toEqual({ url: "rudder://pair?host=127.0.0.1:7749&token=new", expiresAt: expect.any(Number), machine: expect.any(String) })
  })

  test("--json with no daemon exits 1, reason on stderr, nothing on stdout", async () => {
    const h = harness([null])
    expect(await pair(h.deps, { json: true })).toBe(1)
    expect(h.out).toEqual([])
    expect(h.err).toHaveLength(1)
  })

  test("with nothing running it says how to start one", async () => {
    const h = harness([null])
    expect(await pair({ ...h.deps, locale: "en" }, { json: false })).toBe(1)
    expect(h.err[0]).toBe(
      "rudder pair: No Rudder service responded at /Users/me/Library/Application Support/Rudder/rudder.sock. Run `rudder` in a terminal or set RUDDER_HOME to the service’s data directory. For background operation, run `rudder install`.",
    )
  })

  test("a daemon on the port without the socket is an older one (or another RUDDER_HOME), not trusted for a code", async () => {
    const h = harness([null], true, "https://127.0.0.1:7749")
    expect(await pair({ ...h.deps, locale: "en" }, { json: false })).toBe(1)
    expect(h.err[0]).toContain("Rudder responded at https://127.0.0.1:7749, but not at")
    // Another account's daemon on a shared PC reads the same way; telling that user to restart it misleads (NUC, 2026-11-19).
    expect(h.err[0]).toContain("another user's")
    expect(h.err[0]).toContain("If it is yours, restart it")
    expect(h.out).toEqual([])
  })

  test("an answer that is not a pair link is an error", async () => {
    const h = harness([{ status: 200, body: { hello: "world" } }])
    expect(await pair(h.deps, { json: false })).toBe(1)
    expect(h.err[0]).toBe("rudder pair: the daemon did not return a pair link")
  })

  test("against a real daemon: rotates over the socket and shows the new link", async () => {
    const d = bootLocal()
    try {
      const before = d.started.pairLink().url
      d.deps.tty = true
      d.deps.locale = "zh"
      setTimeout(() => d.started.pairWindow.close("manual"), 100)
      expect(await pair(d.deps, { json: false })).toBe(0)
      const lines = d.out.map(stripAnsi)
      expect(lines[0]).toBe("配对窗口已开启，剩余 10:00（连接一台设备后自动关闭）")
      expect(lines).toContain(d.started.pairLink().url)
      expect(lines).not.toContain(before)
      expect(lines.at(-1)).toBe("○ 配对窗口已关闭。如需连接新设备：rudder pair")
    } finally {
      d.stop()
    }
  })
})

describe("the local socket", () => {
  test("is a 0600 socket in RUDDER_HOME, and the pairing token is no longer served over TCP", async () => {
    const d = bootLocal()
    try {
      const stat = lstatSync(d.socket)
      expect(stat.isSocket()).toBe(true)
      expect(stat.mode & 0o777).toBe(0o600)
      const origin = `http://127.0.0.1:${d.started.server.port}`
      expect((await fetch(`${origin}/v1/pair-info`)).status).toBe(404)
      expect((await fetch(`${origin}/local/pair`)).status).toBe(404)
    } finally {
      d.stop()
    }
    expect(existsSync(d.socket)).toBe(false)
  })

  test("a stale socket from a crashed daemon is replaced; a regular file there is refused", () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-cli-"))
    try {
      const path = localSocketPath(home)
      const dead = Bun.serve({ unix: path, fetch: () => new Response("") })
      dead.stop(true)
      // Bun removes its socket on stop; recreate the leftover a crash leaves behind.
      const leftover = Bun.listen({ unix: path, socket: { data() {} } })
      leftover.stop(true)
      const store = new Store(":memory:")
      const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: path })
      started.local?.stop()
      started.server.stop(true)
      started.service.stopScheduler()
      started.perf.stop()
      writeFileSync(path, "not a socket")
      expect(() => startServer({ store, host: "127.0.0.1", port: 0, localSocket: path })).toThrow("is not a socket")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("the client refuses a socket in a directory others can write to (F-07: nobody else answers rudder pair)", () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-cli-"))
    try {
      chmodSync(home, 0o777)
      expect(() => checkLocalSocket(localSocketPath(home))).toThrow("not be writable by others")
      chmodSync(home, 0o700)
      expect(checkLocalSocket(localSocketPath(home))).toBe(false)
      writeFileSync(localSocketPath(home), "x")
      expect(() => checkLocalSocket(localSocketPath(home))).toThrow("is not a socket owned by you")
      expect(() => checkLocalSocket(localSocketPath(home), 4242)).toThrow("must belong to you (uid 4242)")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("rudder devices", () => {
  test("arguments: list, revoke one, and nothing else", () => {
    expect(parseCli(["devices"])).toEqual({ kind: "devices" })
    expect(parseCli(["devices", "revoke", "iPhone"])).toEqual({ kind: "revoke", target: "iPhone" })
    expect(() => parseCli(["devices", "revoke"])).toThrow("devices revoke takes one name or id")
    expect(() => parseCli(["devices", "rm", "x"])).toThrow("unknown devices command: rm")
  })

  test("matches a full id, a unique id prefix or a unique name; refuses ambiguity", () => {
    const row = (id: string, name: string) => ({ id, name, session_key: id, created_at: 0, push_token: null })
    const rows = [row("aaaa1111-0000", "iPhone"), row("aaaa2222-0000", "iPhone"), row("bbbb3333-0000", "iPad")]
    expect(matchDevice(rows, "bbbb3333-0000").name).toBe("iPad")
    expect(matchDevice(rows, "ipad").id).toBe("bbbb3333-0000")
    expect(matchDevice(rows, "aaaa2").id).toBe("aaaa2222-0000")
    expect(() => matchDevice(rows, "iPhone")).toThrow('"iPhone" matches 2 devices')
    expect(() => matchDevice(rows, "aaa")).toThrow("no paired device")
  })

  test("against a real daemon: lists phones with last seen, revoke closes its socket with 4001 and deletes its key", async () => {
    const d = bootLocal()
    try {
      const origin = `http://127.0.0.1:${d.started.server.port}`
      const lost = await pairPhone(origin, d.started.pairLink().token, "Lost iPhone")
      const kept = await pairPhone(origin, d.started.pairLink().token, "iPad")
      const ws = new WebSocket(`ws://127.0.0.1:${d.started.server.port}/v1/ws`, {
        headers: { authorization: `Bearer ${lost.sessionKey}` },
      } as never)
      await new Promise((resolve) => ws.addEventListener("open", resolve))
      const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)))

      expect(await listDevices(d.deps)).toBe(0)
      expect(d.out[0]).toBe("2 paired devices:")
      expect(d.out[1]).toMatch(new RegExp(`^  ${lost.deviceId.slice(0, 8)}  Lost iPhone  paired \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d  connected now$`))
      expect(d.out[2]).toContain("iPad")
      expect(d.out[2]).toEndWith("last seen unknown")

      d.out.length = 0
      expect(await revokeDevice(d.deps, "lost iphone")).toBe(0)
      expect(d.out[0]).toBe(`Pairing revoked for Lost iPhone (${lost.deviceId.slice(0, 8)}). Pair the device again to reconnect.`)
      expect(await closed).toBe(4001)
      expect(d.store.deviceByKey(lost.sessionKey)).toBeNull()
      expect(d.store.deviceByKey(kept.sessionKey)).not.toBeNull()
      const refused = await fetch(`${origin}/v1/sessions/x/attachments/y`, { headers: { authorization: `Bearer ${lost.sessionKey}` } })
      expect(refused.status).toBe(401)
      // The closed socket left a last-seen time behind for the next listing.
      d.out.length = 0
      await listDevices(d.deps)
      expect(d.out[0]).toBe("1 paired device:")

      expect(await revokeDevice(d.deps, "nobody")).toBe(1)
      expect(d.err[0]).toBe('rudder devices revoke: no paired device is named or has the id "nobody"')
    } finally {
      d.stop()
    }
  })

  test("with no daemon running, lists and revokes straight from the database", async () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-cli-"))
    chmodSync(home, 0o700)
    const dbPath = join(home, "rudder.sqlite")
    const seed = new Store(dbPath)
    seed.putDevice({ id: "cafe0000-1111", session_key: "k1", name: "Old iPhone", created_at: Date.now(), push_token: null })
    seed.db.close()
    const out: string[] = []
    const deps: DevicesDeps = {
      ...harness([null]).deps,
      socket: localSocketPath(home),
      request: (method, route, body) => localRequest(localSocketPath(home), method, route, body),
      openStore: () => new Store(dbPath),
      out: (line) => out.push(line),
    }
    try {
      expect(await listDevices(deps)).toBe(0)
      expect(out[0]).toBe("1 台配对设备（离线记录）：")
      expect(out[1]).toContain("最近连接时间未知")
      out.length = 0
      expect(await listDevices({ ...deps, locale: "zh-Hant" })).toBe(0)
      expect(out[0]).toBe("1 部配對裝置（離線記錄）：")
      expect(out[1]).toContain("最近連線時間未知")
      expect(await revokeDevice(deps, "cafe0000")).toBe(0)
      const check = new Store(dbPath)
      expect(check.listDevices()).toEqual([])
      check.db.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("rudder login", () => {
  const loginInfo = { status: 200, body: { url: "https://rudderagents.com/join#c=c-1&k=0011223344556677&n=TWFjIFN0dWRpbw", expiresAt: Date.now() + 600_000, machine: "Mac Studio", claimId: "c-1" } }
  const events = (list: Array<Record<string, unknown>>, latest: number) => ({ status: 200, body: { events: list, latest } })

  test("loginWithoutDaemonStartsItInThisTerminal", async () => {
    const h = harness([null])
    const code = await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: false })
    expect(code).toBe("start")
    expect(h.out.map(stripAnsi)).toEqual(["rudder 未运行，将在当前终端启动。"])
    expect(h.requested).toEqual(["POST /local/login"])
  })

  test("loginWithoutDaemonOrTerminalSaysToRunRudderFirst", async () => {
    const h = harness([null], false)
    h.deps.locale = "en"
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: false })).toBe(1)
    expect(h.out.map(stripAnsi)).toEqual(["✗ rudder isn’t running. Run rudder first (or rudder install),", "  then run rudder login."])
  })

  test("loginWithoutDaemonButOnThePortExplains", async () => {
    const h = harness([null], true, "http://127.0.0.1:7749")
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: false })).toBe(1)
    expect(h.err.join("\n")).toContain("Rudder 在 http://127.0.0.1:7749 有响应")
  })

  test("loginStartedHereNeverStartsAgainAndSaysClosingStopsIt", async () => {
    const h = harness([null])
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: true, startedHere: true })).toBe(1)
    const h2 = harness([loginInfo, events([{ seq: 1, kind: "joined", maskedEmail: null }], 1)])
    expect(await login({ ...h2.deps, membership: async () => null, ask: async () => true }, { yes: true, startedHere: true })).toBe(0)
    const lines = h2.out.map(stripAnsi)
    expect(lines.indexOf("关闭此终端将同时停止 rudder。如需后台运行：rudder install")).toBe(lines.findIndex((line) => line.startsWith("⠹ 等待确认…")) + 1)
    expect(lines).toContain("✓ 已加入你的账号。")
  })

  test("loginAsksBeforeSwitchingAccounts", async () => {
    const h = harness([loginInfo])
    const asked: string[] = []
    const code = await login({ ...h.deps, membership: async () => ({ accountId: "a", maskedEmail: "a•••@x.com" }), ask: async (q) => (asked.push(q), false) }, { yes: false })
    expect(code).toBe(1)
    expect(asked.map(stripAnsi)).toEqual(["此电脑当前已加入 a•••@x.com 的账号。是否改加入新账号？(y/N)"])
    expect(h.requested).toEqual([])
    expect(h.out.map(stripAnsi)).toContain("未做更改，此电脑仍留在 a•••@x.com 的账号中。")
  })

  test("accountNamesFromTheServiceAreMadePrintable", async () => {
    const evil = "z\u001b[2J•••@gmail.com\u0007"
    const h = harness([loginInfo, events([{ seq: 1, kind: "joined", maskedEmail: evil }], 1)])
    const asked: string[] = []
    expect(await login({ ...h.deps, membership: async () => ({ accountId: "a", maskedEmail: evil }), ask: async (q) => (asked.push(q), true) }, { yes: false })).toBe(0)
    const h2 = harness([{ status: 200, body: { left: true, revoked: 0 } }])
    expect(await logout({ ...h2.deps, membership: async () => ({ accountId: "a", maskedEmail: evil }), ask: async (q) => (asked.push(q), true), leave: async () => {} })).toBe(0)
    const printed = [...asked, ...h.out, ...h2.out].map(stripAnsi)
    expect(printed.some((line) => line.includes("\u001b") || line.includes("\u0007"))).toBe(false)
    expect(printed.filter((line) => line.includes("z[2J•••@gmail.com")).length).toBe(4)
  })

  test("loginSwitchQuestionInEnglishFoldsAt72Columns", async () => {
    const h = harness([loginInfo])
    h.deps.locale = "en"
    const asked: string[] = []
    await login({ ...h.deps, membership: async () => ({ accountId: "a", maskedEmail: "z•••@gmail.com" }), ask: async (q) => (asked.push(q), false) }, { yes: false })
    expect(asked.map(stripAnsi)).toEqual(["This computer is in z•••@gmail.com’s account.\nJoin a new account instead? (y/N)"])
  })

  test("loginPrintsTheJoinLinkAndEndsWhenJoined", async () => {
    const h = harness([
      loginInfo,
      events([{ seq: 1, kind: "scanned" }], 1),
      events([{ seq: 2, kind: "joined", maskedEmail: "z•••@gmail.com" }], 2),
    ])
    const code = await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: false })
    expect(code).toBe(0)
    const lines = h.out.map(stripAnsi)
    expect(lines).toContain("将此电脑加入你的 Rudder 账号")
    expect(lines).toContain("用手机相机扫码，或在装有 Rudder 的设备上打开链接。")
    expect(lines).toContain("未登录可在手机上登录后确认加入。")
    expect(lines).toContain("https://rudderagents.com/join#c=c-1&k=0011223344556677&n=TWFjIFN0dWRpbw")
    expect(lines).toContain("电脑指纹 0011 2233 4455 6677（确认页将显示相同数字）")
    expect(lines.some((line) => line.includes("手机已扫码"))).toBe(false)
    expect(lines.slice(-2)).toEqual(["✓ 已加入 z•••@gmail.com 的账号。", "  登录此账号的设备将自动显示此电脑。"])
    expect(lines).not.toContain("关闭此终端将同时停止 rudder。如需后台运行：rudder install")
    expect(h.requested.filter((r) => r.startsWith("GET"))).toHaveLength(2)
    expect(lines.some((line) => line.includes("已连接"))).toBe(false)
  })

  test("Traditional Chinese login keeps the fingerprint and account identity", async () => {
    const h = harness([
      loginInfo,
      events([{ seq: 1, kind: "scanned" }], 1),
      events([{ seq: 2, kind: "joined", maskedEmail: "z•••@gmail.com" }], 2),
    ])
    h.deps.locale = "zh-Hant"
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: false })).toBe(0)
    const lines = h.out.map(stripAnsi)
    expect(lines).toContain("電腦指紋 0011 2233 4455 6677（確認頁會顯示相同數字）")
    expect(lines.some((line) => line.includes("手機已掃描"))).toBe(false)
    expect(lines).toContain("✓ 已加入 z•••@gmail.com 的帳號。")
  })

  test("anExpiredClaimEndsLogin", async () => {
    const h = harness([loginInfo, events([{ seq: 1, kind: "expired" }], 1)])
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: false })).toBe(1)
    expect(h.out.map(stripAnsi).at(-1)).toBe("✗ 链接已过期，没有设备确认。如需重试：rudder login")
  })

  test("aFailedClaimEventEndsLoginAndSanitizesReason", async () => {
    const h = harness([loginInfo, events([{ seq: 1, kind: "failed", reason: "the account service answered 401\u001b[2J for the claim" }], 1), null])
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: false })).toBe(1)
    const last = h.out.map(stripAnsi).at(-1)!
    expect(last).toContain("登录失败")
    expect(last).toContain("the account service answered 401[2J for the claim")
    expect(last).not.toContain("\u001b")
  })

  test("aSecondLoginReadsOnlyEventsAfterItsOwnClaim", async () => {
    // The daemon's ring still holds the last login's expired event (seq 4): this login starts reading after it.
    const h = harness([
      { status: 200, body: { ...loginInfo.body, eventsAfter: 4 } },
      events([{ seq: 5, kind: "joined", maskedEmail: null }], 5),
    ])
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: true })).toBe(0)
    expect(h.requested.filter((r) => r.startsWith("GET"))[0]).toBe("GET /local/pair/events?after=4")
    expect(h.out.map(stripAnsi)).not.toContain("✗ 链接已过期，没有设备确认。要再试：rudder login")
  })

  test("aDroppedEventsPollIsAskedAgainWhileTheDaemonAnswers", async () => {
    // E2E-2 issue 1: an older daemon cuts a silent poll at 10 s; that is not a stopped daemon.
    const window = { status: 200, body: { open: false, expiresAt: null, opener: null } }
    const h = harness([loginInfo, null, window, events([{ seq: 1, kind: "joined", maskedEmail: null }], 1)])
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: true })).toBe(0)
    expect(h.requested.slice(1)).toEqual(["GET /local/pair/events?after=0", "GET /local/pair/window", "GET /local/pair/events?after=0"])
    expect(h.out.map(stripAnsi)).toContain("✓ 已加入你的账号。")
  })

  test("aDroppedEventsPollWithTheDaemonGoneStillEndsLogin", async () => {
    const h = harness([loginInfo, null])
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: true })).toBe(1)
    expect(h.requested.slice(1)).toEqual(["GET /local/pair/events?after=0", "GET /local/pair/window"])
  })

  const member = async () => ({ accountId: "a", maskedEmail: "a•••@x.com" })

  test("logoutGoesThroughTheDaemon", async () => {
    const h = harness([{ status: 200, body: { left: true, revoked: 1 } }])
    let left = 0
    const asked: string[] = []
    expect(await logout({ ...h.deps, membership: member, ask: async (q) => (asked.push(q), true), leave: async () => void left++ })).toBe(0)
    expect(asked.map(stripAnsi)).toEqual(["确定将此电脑移出 a•••@x.com 的账号？(y/N)\n  通过账号连接的设备将断开；扫码或输入配对码的设备仍可连接。"])
    expect(h.requested).toEqual(["POST /local/logout"])
    expect(left).toBe(0)
    expect(h.out.map(stripAnsi)).toEqual(["✓ 已移出 a•••@x.com 的账号。扫码或输入配对码的设备仍可连接。"])
  })

  test("logoutInEnglishNamesBothKindsOfDevice", async () => {
    const h = harness([{ status: 200, body: { left: true, revoked: 1 } }])
    h.deps.locale = "en"
    const asked: string[] = []
    expect(await logout({ ...h.deps, membership: async () => ({ accountId: "a", maskedEmail: "z•••@gmail.com" }), ask: async (q) => (asked.push(q), true), leave: async () => {} })).toBe(0)
    expect(asked.map(stripAnsi)).toEqual([
      "Remove this computer from z•••@gmail.com’s account? (y/N)\n  Devices that connected through the account disconnect;\n  devices that scanned a code or entered one stay connected.",
    ])
    expect(h.out.map(stripAnsi)).toEqual(["✓ Removed from z•••@gmail.com’s account.", "  Scanned and code-paired devices stay."])
  })

  test("logoutNotInAnAccountDoesNothing", async () => {
    const h = harness([])
    expect(await logout({ ...h.deps, membership: async () => null, ask: async () => true, leave: async () => {} })).toBe(0)
    expect(h.requested).toEqual([])
    expect(h.out.map(stripAnsi)).toContain("此电脑当前未加入任何账号。")
  })

  test("logoutDeclinedChangesNothing", async () => {
    const h = harness([])
    expect(await logout({ ...h.deps, membership: member, ask: async () => false, leave: async () => {} })).toBe(1)
    expect(h.requested).toEqual([])
  })

  test("logoutDaemonErrorFails", async () => {
    const h = harness([{ status: 502, body: { error: "the account service answered 500 for leaving the account" } }])
    expect(await logout({ ...h.deps, membership: member, ask: async () => true, leave: async () => {} })).toBe(1)
    expect(h.err.join("\n")).toContain("500")
  })

  test("logoutWithoutDaemonCleansTheDatabase", async () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-cli-"))
    const dbPath = join(home, "rudder.sqlite")
    const seed = new Store(dbPath)
    seed.putDevice({ id: "a0000000-1", session_key: "k1", name: "A", created_at: 1, push_token: null, account_member_id: "m-a" })
    seed.putDevice({ id: "c0000000-1", session_key: "k2", name: "C", created_at: 2, push_token: null })
    seed.setMeta("account_devices", "{}")
    mintIntroductionToken(seed, Date.now() + 60_000, Date.now(), "m-a")
    seed.db.close()
    const h = harness([null])
    let left = 0
    try {
      expect(await logout({ ...h.deps, openStore: () => new Store(dbPath), membership: member, ask: async () => true, leave: async () => void left++ })).toBe(0)
      expect(left).toBe(1)
      const check = new Store(dbPath)
      expect(check.listDevices().map((d) => d.id)).toEqual(["c0000000-1"])
      expect(check.getMeta("account_devices")).toBeFalsy()
      expect(introductionTokens(check)).toEqual([])
      check.db.close()
      expect(h.out.map(stripAnsi)).toContain("✓ 已移出 a•••@x.com 的账号。扫码或输入配对码的设备仍可连接。")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("logoutWithoutDaemonKeepsTheDatabaseWhenTheServiceFails", async () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-cli-"))
    const dbPath = join(home, "rudder.sqlite")
    const seed = new Store(dbPath)
    seed.putDevice({ id: "a0000000-1", session_key: "k1", name: "A", created_at: 1, push_token: null, account_member_id: "m-a" })
    seed.setMeta("account_devices", "{}")
    const tok = mintIntroductionToken(seed, Date.now() + 60_000, Date.now(), "m-a")
    seed.db.close()
    const h = harness([null])
    try {
      const failing = async () => {
        throw new AccountClaimError("the account service answered 404 for leaving the account")
      }
      expect(await logout({ ...h.deps, openStore: () => new Store(dbPath), membership: member, ask: async () => true, leave: failing })).toBe(1)
      const check = new Store(dbPath)
      expect(check.listDevices().map((d) => d.id)).toEqual(["a0000000-1"])
      expect(check.getMeta("account_devices")).toBeTruthy()
      expect(introductionTokens(check)).toEqual([tok.token])
      check.db.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("logoutWithoutDaemonButOnThePortRefuses", async () => {
    const h = harness([null], true, "http://127.0.0.1:7749")
    let left = 0
    expect(await logout({ ...h.deps, membership: member, ask: async () => true, leave: async () => void left++ })).toBe(1)
    expect(left).toBe(0)
  })
})

describe("rudder on a running daemon", () => {
  test("followsTheCodeUntilAPhoneConnects", async () => {
    const h = harness([
      { status: 200, body: { events: [{ seq: 4, kind: "scanned" }], latest: 4 } },
      { status: 200, body: { events: [{ seq: 5, kind: "paired", device: "zy 的 iPhone" }, { seq: 6, kind: "rotated", url: "rudder://pair?token=n" }], latest: 6 } },
    ])
    h.deps.tty = true
    expect(await followPairing(h.deps)).toBe(0)
    expect(h.out.map(stripAnsi)).toEqual(["● 手机已扫码，等待确认…", "✓ 「zy 的 iPhone」已连接", "○ 配对窗口已关闭。如需连接新设备：rudder pair"])
  })
})

describe("a dropped events poll", () => {
  test("followPairingAsksAgainWhileTheDaemonAnswers", async () => {
    const window = { status: 200, body: { open: true, expiresAt: null, opener: "terminal" } }
    const h = harness([
      { status: 200, body: { events: [{ seq: 4, kind: "scanned" }], latest: 4 } },
      null,
      window,
      { status: 200, body: { events: [{ seq: 5, kind: "paired", device: "zy 的 iPhone" }], latest: 5 } },
    ])
    h.deps.tty = true
    expect(await followPairing(h.deps)).toBe(0)
    expect(h.requested).toEqual(["GET /local/pair/events", "GET /local/pair/events?after=4", "GET /local/pair/window", "GET /local/pair/events?after=4"])
    expect(h.out.map(stripAnsi)).toContain("✓ 「zy 的 iPhone」已连接")
  })
})

describe("rudder pair opens the window", () => {
  type Call = { method: string; route: string; body?: unknown; timeoutMs?: number }
  function scripted(polls: Array<{ events: unknown[]; latest: number }>) {
    const calls: Call[] = []
    const h = harness([info("new")])
    h.deps.request = async (method, route, body, timeoutMs) => {
      calls.push({ method, route, body, timeoutMs })
      if (route === "/local/pair") return info("new")
      if (route === "/local/pair/window") return { status: 200, body: { open: true, expiresAt: Date.now() + 600_000 } }
      if (route.startsWith("/local/pair/events")) return { status: 200, body: polls.length > 1 ? polls.shift() : polls[0] }
      return null
    }
    return { h, calls }
  }

  test("pairOpensTheWindowAndPrintsTheCode", async () => {
    const at = Date.now() + 600_000
    const { h, calls } = scripted([
      { events: [{ seq: 1, kind: "code", digits: "048213", expiresAt: at, device: "zy 的 iPhone" }], latest: 1 },
      { events: [{ seq: 2, kind: "paired", device: "zy 的 iPhone" }], latest: 2 },
    ])
    expect(await pair(h.deps, { json: false })).toBe(0)
    expect(calls.map((call) => `${call.method} ${call.route}`).slice(0, 2)).toEqual(["POST /local/pair", "POST /local/pair/window"])
    expect(calls[1]?.body).toEqual({ opener: "terminal", fresh: true })
    const events = calls.filter((call) => call.route.startsWith("/local/pair/events"))
    expect(events.length).toBe(2)
    expect(events.every((call) => call.timeoutMs === EVENTS_REQUEST_TIMEOUT_MS)).toBe(true)
    const lines = h.out.map(stripAnsi)
    expect(lines[0]).toBe("配对窗口已开启，剩余 10:00（连接一台设备后自动关闭）")
    expect(lines).toContain("● 「zy 的 iPhone」请求连接此电脑")
    expect(lines).toContain("  配对码  048 213   请在手机上输入，2 分钟内有效")
    expect(lines.slice(-2)).toEqual(["✓ 「zy 的 iPhone」已连接", "○ 配对窗口已关闭。如需连接新设备：rudder pair"])
  })

  test("jsonPairOpensNoWindow", async () => {
    const { h, calls } = scripted([{ events: [], latest: 0 }])
    expect(await pair(h.deps, { json: true })).toBe(0)
    expect(calls.map((call) => call.route)).toEqual(["/local/pair"])
    expect(JSON.parse(h.out[0]!).machine).toBe("Mac Studio")
  })

  test("attachedRunPrintsTheCodeWhenAPhoneAsks", async () => {
    const at = Date.now() + 600_000
    const { h } = scripted([
      {
        events: [
          { seq: 1, kind: "code", digits: "482913", expiresAt: at, device: "iPhone" },
          { seq: 2, kind: "codeDone", ok: false, reason: "code_wrong", attemptsLeft: 2 },
        ],
        latest: 2,
      },
      { events: [{ seq: 3, kind: "paired", device: "iPhone" }], latest: 3 },
    ])
    expect(await pair(h.deps, { json: false, style: "run" })).toBe(0)
    const lines = h.out.map(stripAnsi)
    expect(lines[0]).toBe("⎈ rudder 正在运行 · Mac Studio")
    expect(lines).toContain("  配对码  482 913   请在手机上输入，2 分钟内有效")
    expect(lines).toContain("✗ 配对码错误（还可尝试 2 次）")
    expect(lines.slice(-2)).toEqual(["✓ 「iPhone」已连接", "○ 配对窗口已关闭。如需连接新设备：rudder pair"])
  })

  test("closedWindowEndsTheFollow", async () => {
    const { h } = scripted([{ events: [{ seq: 1, kind: "window", open: false, expiresAt: null }], latest: 1 }])
    h.deps.locale = "en"
    expect(await pair(h.deps, { json: false })).toBe(0)
    expect(h.out.map(stripAnsi).at(-1)).toBe("○ Pairing closed. To connect a new device: rudder pair")
  })
})

describe("D4 local timeouts and rudder approval", () => {
  test("login uses >= 20s timeout and surfaces LocalChannelError instead of starting another daemon", async () => {
    const seen: Array<{ method: string; route: string; timeoutMs?: number }> = []
    const h = harness([])
    h.deps.request = async (method, route, _body, timeoutMs) => {
      seen.push({ method, route, timeoutMs })
      throw new LocalChannelError("rudder timed out on POST /local/login after 20000 ms")
    }
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: true })).toBe(1)
    expect(seen).toEqual([{ method: "POST", route: "/local/login", timeoutMs: expect.any(Number) }])
    expect(seen[0]!.timeoutMs).toBeGreaterThanOrEqual(20_000)
    expect(h.err[0]).toContain("timed out")
  })

  test("logout uses >= 35s timeout and surfaces LocalChannelError without touching offline store", async () => {
    const seen: Array<{ method: string; route: string; timeoutMs?: number }> = []
    let left = 0
    let opened = 0
    const h = harness([])
    h.deps.request = async (method, route, _body, timeoutMs) => {
      seen.push({ method, route, timeoutMs })
      throw new LocalChannelError("rudder timed out on POST /local/logout after 35000 ms")
    }
    h.deps.openStore = () => {
      opened += 1
      return null
    }
    expect(
      await logout({
        ...h.deps,
        membership: async () => ({ accountId: "a", maskedEmail: "a•••@x.com" }),
        ask: async () => true,
        leave: async () => void left++,
      }),
    ).toBe(1)
    expect(seen[0]?.route).toBe("/local/logout")
    expect(seen[0]!.timeoutMs).toBeGreaterThanOrEqual(35_000)
    expect(left).toBe(0)
    expect(opened).toBe(0)
    expect(h.err[0]).toContain("timed out")
  })

  test("rudder approval toggles on/off via running daemon on day 0 and falls back to database offline", async () => {
    for (const locale of ["en", "zh", "zh-Hant"] as const) {
      expect(usageFor("darwin", locale)).toContain("approval on|off|status")
    }
    const d = bootLocal()
    try {
      expect(await setApproval(d.deps, "status")).toBe(0)
      expect(d.out.at(-1)).toBe("approval: off")
      expect(await setApproval(d.deps, "on")).toBe(0)
      expect(d.out.at(-1)).toBe("approval on")
      expect(d.store.getMeta("require_device_approval")).toBe("1")
      expect(await setApproval(d.deps, "status")).toBe(0)
      expect(d.out.at(-1)).toBe("approval: on")
      expect(await setApproval(d.deps, "off")).toBe(0)
      expect(d.out.at(-1)).toBe("approval off")
      expect(d.store.getMeta("require_device_approval")).toBeNull()
    } finally {
      d.stop()
    }

    const home = mkdtempSync(join(tmpdir(), "rudder-cli-approval-"))
    chmodSync(home, 0o700)
    const dbPath = join(home, "rudder.sqlite")
    const seed = new Store(dbPath)
    seed.db.close()
    const out: string[] = []
    const deps: DevicesDeps = {
      ...harness([null]).deps,
      socket: localSocketPath(home),
      request: (method, route, body, timeoutMs) => localRequest(localSocketPath(home), method, route, body, timeoutMs),
      openStore: () => new Store(dbPath),
      out: (line) => out.push(line),
    }
    try {
      expect(await setApproval(deps, "on")).toBe(0)
      expect(out.at(-1)).toContain("approval on")
      expect(await setApproval(deps, "status")).toBe(0)
      expect(out.at(-1)).toContain("approval: on")
      expect(await setApproval(deps, "off")).toBe(0)
      const check = new Store(dbPath)
      expect(check.getMeta("require_device_approval")).toBeNull()
      check.db.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }

    const portMismatch = harness([null], true, "http://127.0.0.1:7749")
    expect(await setApproval({ ...portMismatch.deps, locale: "en" }, "on")).toBe(1)
    expect(portMismatch.err[0]).toContain("Rudder responded at http://127.0.0.1:7749")

    const timedOut = harness([])
    timedOut.deps.request = async () => {
      throw new LocalChannelError("rudder timed out on POST /local/approval after 3000 ms")
    }
    expect(await setApproval(timedOut.deps, "on")).toBe(1)
    expect(timedOut.err[0]).toContain("timed out")
  })
})

describe("task D5 CLI polish, claimId filtering, logout --yes/--local, and device origins", () => {
  const loginInfo = { status: 200, body: { url: "https://rudderagents.com/join#c=c-1&k=0011223344556677&n=TWFjIFN0dWRpbw", expiresAt: Date.now() + 600_000, machine: "Mac Studio", claimId: "c-1" } }
  const events = (list: Array<Record<string, unknown>>, latest: number) => ({ status: 200, body: { events: list, latest } })

  test("login filters events by claimId, stops on replaced, and wires showQrImage", async () => {
    const shown: string[] = []
    const h = harness([
      loginInfo,
      events([{ seq: 1, kind: "joined", claimId: "c-other", maskedEmail: "wrong@x.com" }], 1),
      events([{ seq: 2, kind: "expired", claimId: "c-other" }], 2),
      events([{ seq: 3, kind: "joined", claimId: "c-1", maskedEmail: "right@x.com" }], 3),
    ])
    h.deps.showQrImage = (url) => {
      shown.push(url)
      return "C:\\R\\login-qr.png"
    }
    expect(await login({ ...h.deps, membership: async () => null, ask: async () => true }, { yes: false })).toBe(0)
    expect(shown).toEqual([loginInfo.body.url])
    expect(h.out.map(stripAnsi)).toContain("✓ 已加入 right@x.com 的账号。")
    expect(h.out.some((line) => line.includes("wrong@x.com"))).toBe(false)
    expect(h.out.some((line) => line.includes("C:\\R\\login-qr.png"))).toBe(true)

    const hReplaced = harness([loginInfo, events([{ seq: 1, kind: "replaced", claimId: "c-1" }], 1)])
    hReplaced.deps.locale = "en"
    expect(await login({ ...hReplaced.deps, membership: async () => null, ask: async () => true }, { yes: false })).toBe(1)
    expect(hReplaced.out.map(stripAnsi).at(-1)).toContain("rudder login")
  })

  test("login sends POST /local/login/cancel on SIGINT and exits 130", async () => {
    let fireInterrupt: (() => void) | undefined
    const requests: Array<{ method: string; route: string; body?: unknown }> = []
    const h = harness([])
    h.deps.request = async (method, route, body) => {
      requests.push({ method, route, body })
      if (route === "/local/login") return loginInfo
      if (route === "/local/login/cancel") return { status: 200, body: { cancelled: true } }
      // Never resolves unless cancelled.
      return new Promise(() => {})
    }
    const run = login(
      {
        ...h.deps,
        membership: async () => null,
        ask: async () => true,
        onInterrupt: (handler) => {
          fireInterrupt = handler
          return () => {}
        },
      },
      { yes: false },
    )
    const deadline = Date.now() + 1000
    while (!fireInterrupt && Date.now() < deadline) await Bun.sleep(5)
    expect(fireInterrupt).toBeDefined()
    fireInterrupt!()
    expect(await run).toBe(130)
    expect(requests).toContainEqual({ method: "POST", route: "/local/login/cancel", body: { claimId: "c-1" } })
  })

  test("login suppresses late rejection from an aborted poll after SIGINT returns 130", async () => {
    let fireInterrupt: (() => void) | undefined
    let rejectPoll: ((err: Error) => void) | undefined
    const h = harness([])
    h.deps.request = async (_method, route) => {
      if (route === "/local/login") return loginInfo
      if (route === "/local/login/cancel") return { status: 200, body: { cancelled: true } }
      return new Promise((_, reject) => {
        rejectPoll = reject
      })
    }
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    try {
      const run = login(
        {
          ...h.deps,
          membership: async () => null,
          ask: async () => true,
          onInterrupt: (handler) => {
            fireInterrupt = handler
            return () => {}
          },
        },
        { yes: false },
      )
      const deadline = Date.now() + 1000
      while ((!fireInterrupt || !rejectPoll) && Date.now() < deadline) await Bun.sleep(5)
      fireInterrupt!()
      expect(await run).toBe(130)
      rejectPoll!(new Error("socket closed after SIGINT"))
      await Bun.sleep(20)
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  test("bare rudder run refuses a symlinked or group/world-writable RUDDER_HOME", () => {
    const parent = mkdtempSync(join(tmpdir(), "rudder-sym-run-"))
    const realHome = join(parent, "real-home")
    const symHome = join(parent, "sym-home")
    try {
      mkdirSync(realHome, { mode: 0o700 })
      symlinkSync(realHome, symHome)
      const symRes = Bun.spawnSync(["bun", "run", join(import.meta.dir, "main.ts")], {
        env: { ...process.env, RUDDER_HOME: symHome, RUDDER_PORT: "0", RUDDER_TLS: "0", RUDDER_ADAPTER: "fake" },
      })
      expect(symRes.exitCode).toBe(1)
      expect(symRes.stderr.toString()).toContain("refusing")
      expect(symRes.stdout.toString()).not.toContain("pair:")

      chmodSync(realHome, 0o775)
      const writableRes = Bun.spawnSync(["bun", "run", join(import.meta.dir, "main.ts")], {
        env: { ...process.env, RUDDER_HOME: realHome, RUDDER_PORT: "0", RUDDER_TLS: "0", RUDDER_ADAPTER: "fake" },
      })
      expect(writableRes.exitCode).toBe(1)
      expect(writableRes.stderr.toString()).toContain("refusing")
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  test("rudder logout --yes and --local work without TTY, and missing TTY without --yes prints hint", async () => {
    // Non-TTY without --yes fails cleanly with a --yes hint (both normal and --local).
    for (const localOnly of [false, true]) {
      const h = harness([], false)
      h.deps.locale = "en"
      let asked = 0
      expect(
        await logout(
          {
            ...h.deps,
            membership: async () => ({ accountId: "acct-1", maskedEmail: "a•••@x.com" }),
            ask: async () => {
              asked += 1
              return false
            },
            leave: async () => {},
          },
          { yes: false, local: localOnly },
        ),
      ).toBe(1)
      expect(asked).toBe(0)
      expect(h.err.join("\n")).toContain("--yes")
    }

    // Non-TTY login account switch without --yes prints --yes hint too.
    const hLogin = harness([], false)
    hLogin.deps.locale = "en"
    expect(
      await login(
        {
          ...hLogin.deps,
          membership: async () => ({ accountId: "acct-1", maskedEmail: "a•••@x.com" }),
          ask: async () => false,
        },
        { yes: false },
      ),
    ).toBe(1)
    expect(hLogin.err.join("\n")).toContain("--yes")

    // Non-TTY logout --yes succeeds without calling ask().
    const hYes = harness([{ status: 200, body: { left: true, revoked: 1 } }], false)
    hYes.deps.locale = "en"
    let yesAsked = 0
    expect(
      await logout(
        {
          ...hYes.deps,
          membership: async () => ({ accountId: "acct-1", maskedEmail: "a•••@x.com" }),
          ask: async () => {
            yesAsked += 1
            return false
          },
          leave: async () => {},
        },
        { yes: true, local: false },
      ),
    ).toBe(0)
    expect(yesAsked).toBe(0)
    expect(hYes.requested).toEqual(["POST /local/logout"])

    // Non-TTY logout --local --yes skips remote membership() and leave(), cleaning local store & account.json.
    const home = mkdtempSync(join(tmpdir(), "rudder-cli-local-logout-"))
    const dbPath = join(home, "rudder.sqlite")
    const seed = new Store(dbPath)
    seed.putDevice({ id: "a0000000-1", session_key: "k1", name: "Account Phone", created_at: 1, push_token: null, account_member_id: "m-a" })
    seed.putDevice({ id: "c0000000-1", session_key: "k2", name: "QR Phone", created_at: 2, push_token: null })
    seed.setMeta("account_devices", "{}")
    mintIntroductionToken(seed, Date.now() + 60_000, Date.now(), "m-a")
    seed.db.close()
    writeFileSync(join(home, "account.json"), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
    const hLocal = harness([null], false)
    hLocal.deps.locale = "en"
    hLocal.deps.dataDir = home
    hLocal.deps.openStore = () => new Store(dbPath)
    let membershipCalls = 0
    let leaveCalls = 0
    try {
      expect(
        await logout(
          {
            ...hLocal.deps,
            membership: async () => {
              membershipCalls += 1
              throw new AccountClaimError("offline")
            },
            ask: async () => false,
            leave: async () => {
              leaveCalls += 1
              throw new AccountClaimError("offline")
            },
          },
          { yes: true, local: true },
        ),
      ).toBe(0)
      expect(membershipCalls).toBe(0)
      expect(leaveCalls).toBe(0)
      expect(existsSync(join(home, "account.json"))).toBe(false)
      const check = new Store(dbPath)
      expect(check.listDevices().map((d) => d.id)).toEqual(["c0000000-1"])
      expect(check.getMeta("account_devices")).toBeFalsy()
      expect(introductionTokens(check)).toEqual([])
      check.db.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("rudder logout checks account-key.json before creating RUDDER_HOME", () => {
    const parent = mkdtempSync(join(tmpdir(), "rudder-logout-nokey-"))
    const missingHome = join(parent, "fresh-home")
    try {
      const res = Bun.spawnSync(["bun", "run", join(import.meta.dir, "main.ts"), "logout", "--yes"], {
        env: { ...process.env, RUDDER_HOME: missingHome, RUDDER_PORT: "1", LC_ALL: "C" },
      })
      expect(res.exitCode).toBe(0)
      expect(res.stdout.toString()).toContain("Nothing to remove")
      expect(existsSync(missingHome)).toBe(false)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  test("rudder devices labels account vs paired origin", async () => {
    const lines = deviceLines([
      { id: "aaaa1111-0000", name: "Account iPad", kind: "phone", origin: "account", createdAt: Date.UTC(2026, 0, 2, 3, 4), lastSeenAt: null, connected: true },
      { id: "bbbb2222-0000", name: "QR iPhone", kind: "phone", origin: "paired", createdAt: Date.UTC(2026, 0, 2, 3, 4), lastSeenAt: null, connected: false },
    ])
    expect(lines[0]).toContain("  account ")
    expect(lines[1]).toContain("  paired ")

    const d = bootLocal()
    try {
      d.store.putDevice({ id: "acct0000-1111", session_key: "k-acct", name: "Account iPad", created_at: 1_700_000_000_000, push_token: null, account_member_id: "m-1" })
      d.store.putDevice({ id: "pair0000-2222", session_key: "k-pair", name: "QR iPhone", created_at: 1_700_000_000_000, push_token: null })
      expect(await listDevices(d.deps)).toBe(0)
      expect(d.out.find((line) => line.includes("Account iPad"))).toContain("  account ")
      expect(d.out.find((line) => line.includes("QR iPhone"))).toContain("  paired ")
    } finally {
      d.stop()
    }

    const pushLines = deviceLines([
      {
        id: "cccc3333-0000",
        name: "Push Phone",
        kind: "phone",
        origin: "paired",
        createdAt: Date.UTC(2026, 0, 2, 3, 4),
        lastSeenAt: null,
        connected: false,
        pushRegistered: true,
        hasLiveCard: true,
        pushPlatform: "ios",
      },
      {
        id: "dddd4444-0000",
        name: "Bare Push",
        kind: "phone",
        origin: "account",
        createdAt: Date.UTC(2026, 0, 2, 3, 4),
        lastSeenAt: null,
        connected: false,
        pushRegistered: true,
        hasLiveCard: false,
        pushPlatform: null,
      },
    ])
    expect(pushLines[0]).toContain("[push:ios, island]")
    expect(pushLines[1]).toContain("[push]")
  })

  test("loginInThisProcess prints clean failure output and returns 1 on error", async () => {
    const h = harness([null])
    expect(
      await loginInThisProcess({
        ...h.deps,
        membership: async () => {
          throw new Error("boom")
        },
        ask: async () => true,
      }),
    ).toBe(1)
    expect(h.err.join("\n")).toContain("rudder login: boom")

    const hClaim = harness([null])
    expect(
      await loginInThisProcess({
        ...hClaim.deps,
        membership: async () => {
          throw new AccountClaimError("invalid computer account key")
        },
        ask: async () => true,
      }),
    ).toBe(1)
    expect(hClaim.err).toEqual(["rudder login: invalid computer account key"])
  })

  test("login and logout surface AccountClaimError cleanly without raw stack trace", async () => {
    const hLogin = harness([])
    expect(
      await login(
        {
          ...hLogin.deps,
          membership: async () => {
            throw new AccountClaimError("the account service sent an unreadable answer for a challenge")
          },
          ask: async () => true,
        },
        { yes: false },
      ),
    ).toBe(1)
    expect(hLogin.err).toEqual(["rudder login: the account service sent an unreadable answer for a challenge"])

    const hLogout = harness([])
    expect(
      await logout(
        {
          ...hLogout.deps,
          membership: async () => {
            throw new AccountClaimError("invalid computer account key")
          },
          ask: async () => true,
          leave: async () => {},
        },
        { yes: true, local: false },
      ),
    ).toBe(1)
    expect(hLogout.err).toEqual(["rudder logout: invalid computer account key"])
  })

  test("rudder logout cleans stale local account state when account.json exists after server-side removal (offline)", async () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-cli-stale-logout-"))
    chmodSync(home, 0o700)
    const dbPath = join(home, "rudder.sqlite")
    const seed = new Store(dbPath)
    seed.putDevice({ id: "a0000000-1", session_key: "k1", name: "Account Phone", created_at: 1, push_token: null, account_member_id: "m-a" })
    seed.putDevice({ id: "c0000000-1", session_key: "k2", name: "QR Phone", created_at: 2, push_token: null })
    seed.setMeta("account_devices", "{}")
    mintIntroductionToken(seed, Date.now() + 60_000, Date.now(), "m-a")
    seed.db.close()
    await loadComputerKey(home)
    writeFileSync(join(home, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-stale", joinedAt: 1 }))

    let leaveCalls = 0
    const mkDeps = (tty: boolean) => {
      const h = harness([null], tty)
      h.deps.dataDir = home
      h.deps.openStore = () => new Store(dbPath)
      return h
    }

    try {
      // 1. Non-TTY without --yes fails with hint and leaves local state intact.
      const hNonTty = mkDeps(false)
      hNonTty.deps.locale = "en"
      expect(
        await logout(
          { ...hNonTty.deps, membership: async () => null, ask: async () => true, leave: async () => void leaveCalls++ },
          { yes: false },
        ),
      ).toBe(1)
      expect(hNonTty.err.join("\n")).toContain("--yes")
      expect(existsSync(join(home, ACCOUNT_FILE))).toBe(true)

      // 2. TTY declined leaves local state intact and never prints "Nothing to remove".
      const hDecline = mkDeps(true)
      const askedDecline: string[] = []
      expect(
        await logout(
          {
            ...hDecline.deps,
            membership: async () => null,
            ask: async (q) => {
              askedDecline.push(q)
              return false
            },
            leave: async () => void leaveCalls++,
          },
          { yes: false },
        ),
      ).toBe(1)
      expect(askedDecline.map(stripAnsi)[0]).toContain("acct-stale")
      expect(hDecline.out.map(stripAnsi).join("\n")).not.toContain("不在任何账号")
      expect(existsSync(join(home, ACCOUNT_FILE))).toBe(true)

      // 3. TTY accepted cleans account.json, account devices, cache, and introduction tokens without calling leave().
      const hAccept = mkDeps(true)
      const askedAccept: string[] = []
      expect(
        await logout(
          {
            ...hAccept.deps,
            membership: async () => null,
            ask: async (q) => {
              askedAccept.push(q)
              return true
            },
            leave: async () => void leaveCalls++,
          },
          { yes: false },
        ),
      ).toBe(0)
      expect(leaveCalls).toBe(0)
      expect(askedAccept.map(stripAnsi)[0]).toContain("acct-stale")
      expect(hAccept.out.map(stripAnsi)).toContain("✓ 已移出 acct-stale 的账号。扫码或输入配对码的设备仍可连接。")
      expect(hAccept.out.map(stripAnsi).join("\n")).not.toContain("未加入任何账号")
      expect(existsSync(join(home, ACCOUNT_FILE))).toBe(false)
      expect(existsSync(join(home, ACCOUNT_KEY_FILE))).toBe(true)
      const check = new Store(dbPath)
      expect(check.listDevices().map((d) => d.id)).toEqual(["c0000000-1"])
      expect(check.getMeta("account_devices")).toBeFalsy()
      expect(introductionTokens(check)).toEqual([])
      check.db.close()

      // 4. With account-key.json present and account.json removed, membership() === null reports nothing to remove.
      const hClean = mkDeps(true)
      expect(
        await logout(
          { ...hClean.deps, membership: async () => null, ask: async () => true, leave: async () => void leaveCalls++ },
          { yes: true },
        ),
      ).toBe(0)
      expect(hClean.out.map(stripAnsi)).toContain("此电脑当前未加入任何账号。")

      // 5. Corrupt account.json with membership() === null falls back to local-state wording and removes the file.
      writeFileSync(join(home, ACCOUNT_FILE), "{corrupt")
      const hCorrupt = mkDeps(true)
      hCorrupt.deps.locale = "en"
      expect(
        await logout(
          { ...hCorrupt.deps, membership: async () => null, ask: async () => true, leave: async () => void leaveCalls++ },
          { yes: true },
        ),
      ).toBe(0)
      expect(existsSync(join(home, ACCOUNT_FILE))).toBe(false)
      expect(hCorrupt.out.map(stripAnsi)).toContain("✓ Removed local account state.")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("rudder logout cleans stale local account state via live daemon when membership returns null", async () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-cli-stale-live-"))
    chmodSync(home, 0o700)
    await loadComputerKey(home)
    writeFileSync(join(home, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-stale", joinedAt: 1 }))
    let leaveCalls = 0
    const accountFetch = (async (url: string | URL) => {
      if (new URL(String(url)).pathname === "/v1/computers/self/leave") {
        leaveCalls += 1
        return new Response("should not be called", { status: 500 })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch
    const store = new Store(":memory:")
    store.putDevice({ id: "dev-a", session_key: "key-a", name: "Account Phone", created_at: 1, push_token: null, account_member_id: "m-a" })
    store.putDevice({ id: "dev-c", session_key: "key-c", name: "QR Phone", created_at: 2, push_token: null })
    store.setMeta("account_devices", JSON.stringify({ accountId: "acct-stale", revision: 1, fetchedAt: 1, devices: [] }))
    mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "m-a")
    const socket = localSocketPath(home)
    const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, adapter: createFakeAdapter(), account: { api: "https://api.example", dataDir: home, fetch: accountFetch } })
    const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: { authorization: "Bearer key-a" } } as never)
    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve())
        ws.addEventListener("error", () => reject(new Error("ws error")))
      })
      const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)))
      const out: string[] = []
      const err: string[] = []
      const deps: DevicesDeps = {
        socket,
        request: (method, route, body, timeoutMs) => localRequest(socket, method, route, body, timeoutMs),
        portAnswers: async () => null,
        openStore: () => null,
        tty: false,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        command: "rudder",
        locale: "en",
        dataDir: home,
      }
      expect(
        await logout(
          { ...deps, membership: async () => null, ask: async () => true, leave: async () => void leaveCalls++ },
          { yes: true },
        ),
      ).toBe(0)
      expect(leaveCalls).toBe(0)
      expect(await closed).toBe(4001)
      expect(existsSync(join(home, ACCOUNT_FILE))).toBe(false)
      expect(store.listDevices().map((d) => d.id)).toEqual(["dev-c"])
      expect(store.getMeta("account_devices")).toBeFalsy()
      expect(introductionTokens(store)).toEqual([])
      expect(out.map(stripAnsi)).toContain("✓ Removed from acct-stale’s account.")
      expect(err).toEqual([])
    } finally {
      ws.close()
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      started.service.stopScheduler()
      started.perf.stop()
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("revokeDevice purges pending introduction tokens for the revoked device's account_member_id online and offline", async () => {
    const d = bootLocal()
    try {
      d.store.putDevice({ id: "acct-live-1", session_key: "k-live", name: "Account iPhone", created_at: 1, push_token: null, account_member_id: "m-a" })
      mintIntroductionToken(d.store, Date.now() + 60_000, Date.now(), "m-a")
      const kept = mintIntroductionToken(d.store, Date.now() + 60_000, Date.now(), "m-b")
      expect(await revokeDevice(d.deps, "acct-live-1")).toBe(0)
      expect(introductionTokens(d.store)).toEqual([kept.token])
    } finally {
      d.stop()
    }

    const home = mkdtempSync(join(tmpdir(), "rudder-cli-revoke-intro-"))
    chmodSync(home, 0o700)
    const dbPath = join(home, "rudder.sqlite")
    const seed = new Store(dbPath)
    seed.putDevice({ id: "acct-off-1", session_key: "k-off", name: "Offline Account iPhone", created_at: 1, push_token: null, account_member_id: "m-a" })
    mintIntroductionToken(seed, Date.now() + 60_000, Date.now(), "m-a")
    const keptOffline = mintIntroductionToken(seed, Date.now() + 60_000, Date.now(), "m-b")
    seed.db.close()
    const deps: DevicesDeps = {
      ...harness([null]).deps,
      socket: localSocketPath(home),
      request: (method, route, body) => localRequest(localSocketPath(home), method, route, body),
      openStore: () => new Store(dbPath),
    }
    try {
      expect(await revokeDevice(deps, "acct-off-1")).toBe(0)
      const check = new Store(dbPath)
      expect(introductionTokens(check)).toEqual([keptOffline.token])
      check.db.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
