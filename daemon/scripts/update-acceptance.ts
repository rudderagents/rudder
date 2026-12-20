/**
 * End-to-end acceptance of the auto update path on this machine, with nothing real touched.
 * Usage: cd rudderd && bun scripts/update-acceptance.ts
 *
 * Everything lives in /tmp/rudder-update-acceptance/ and is deleted at the end:
 *   - a compiled rudderd copied into a Cellar-shaped tree (Cellar/rudder/1.1.0/bin/rudder) behind a bin/rudder symlink,
 *   - a fake `brew` (logs argv, swaps the Cellar directory to 1.2.0 and repoints the symlink),
 *   - a local signed-manifest site (`Bun.serve`) and a throwaway signing key,
 *   - this script plays launchd KeepAlive (restart on exit) and a fake LaunchAgent plist under a temp HOME.
 * The fake agent holds a turn open (RUDDER_FAKE_EDIT_HOLD_MS) so "a turn is running" is a real running turn.
 *
 * `--only homebrew|launcher` runs one group. The launcher group (L1-L5) lives in /tmp/rudder-update-acceptance/launcher/:
 * the real Rust launcher in front of three ad-hoc signed runtimes (1.1.0 seed, 1.2.0, 1.3.0) that bake their version in with
 * `bun build --define RUDDER_BAKED_TEST_VERSION`, a loopback site serving tar.gz archives plus the signed manifest.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync, chmodSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

const ROOT = "/tmp/rudder-update-acceptance"
const REPO = resolve(import.meta.dir, "../..")
const DAEMON_DIR = resolve(import.meta.dir, "..")
const LABEL = "com.zysuccess.rudderd-acceptance"
const HOLD_MS = 8000
const DOWNTIME_LIMIT_MS = 3000
const FORMULA = "rudderagents/tap/rudder"

const onlyIndex = process.argv.indexOf("--only")
const ONLY = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined
if (ONLY !== undefined && ONLY !== "homebrew" && ONLY !== "launcher") {
  console.error("usage: bun scripts/update-acceptance.ts [--only launcher|homebrew]")
  process.exit(2)
}
const RUN_HOMEBREW = ONLY !== "launcher"
const RUN_LAUNCHER = ONLY !== "homebrew"
const HOMEBREW_CHECKS = 6
const LAUNCHER_CHECKS = 7

const results: { name: string; pass: boolean; detail: string }[] = []
function record(name: string, pass: boolean, detail: string) {
  results.push({ name, pass, detail })
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${detail}`)
}
const ts = () => new Date().toISOString().slice(11, 23)
const note = (line: string) => console.log(`[${ts()}] ${line}`)

async function until<T>(what: string, timeoutMs: number, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await Bun.sleep(50)
  }
}

async function run(argv: string[], cwd = DAEMON_DIR): Promise<string> {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code !== 0) throw new Error(`${argv.join(" ")} failed (${code}): ${err.trim() || out.trim()}`)
  return out
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") })
  const port = probe.port as number
  await probe.stop(true)
  return port
}

// --- signed site ---------------------------------------------------------------------------------------------------

function releaseToml(version: string, halted: boolean): string {
  return `[rudderd]
version = "${version}"
protocol = 1
schema_epoch = 0
level = "normal"
percent = 100
halted = ${halted}

[rudderd.summary]
zh-Hans = "修复配对后偶尔连不上"
en = "Fixes occasional reconnect failure"

[mac]
latest = "${version}"
minimum = "1.0.0"
blocked = []

[ios]
latest = "${version}"
minimum = "1.0.0"
blocked = []

[android]
latest = "${version}"
minimum = "1.0.0"
blocked = []

[control]
auto_update = true
`
}

async function makeManifest(name: string, version: string, halted: boolean, previous: string | null, key: string): Promise<string> {
  const dir = join(ROOT, "site", name)
  mkdirSync(dir, { recursive: true })
  const input = join(ROOT, "site", `${name}.toml`)
  writeFileSync(input, releaseToml(version, halted))
  const argv = ["python3", join(REPO, "tools/release_manifest.py"), "generate", "--input", input, "--out", dir, "--key", key]
  if (previous) argv.push("--previous", join(previous, "manifest.json"))
  await run(argv, REPO)
  return dir
}

type Site = { port: number; serve: (dir: string | null) => void; down: () => Promise<void>; up: () => void; files: Map<string, string> }
function startSite(port: number, formulaVersion: string): Site {
  let current: string | null = null
  const files = new Map<string, string>() // url path -> file on disk (release archives)
  let server: ReturnType<typeof Bun.serve> | null = null
  const up = () => {
    server = Bun.serve({
      port,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname
        if (current === null) return new Response("no release", { status: 404 })
        // Plain bytes, no ETag: Bun.file derives one from mtime + size, which collides between manifests generated within a
        // second with equal length (1.3.0 vs 1.3.1), so the client would take the new one for "304 unchanged".
        if (path === "/releases/manifest.json") return new Response(readFileSync(join(current, "manifest.json")))
        if (path === "/releases/manifest.json.sig") return new Response(readFileSync(join(current, "manifest.json.sig")))
        const file = files.get(path)
        if (file) return new Response(Bun.file(file))
        if (path === "/formula.rb") return new Response(`class Rudder < Formula\n  version "${formulaVersion}"\nend\n`)
        return new Response("not found", { status: 404 })
      },
    })
  }
  up()
  return {
    port,
    files,
    serve: (dir) => {
      current = dir
    },
    down: async () => {
      await server?.stop(true)
      server = null
    },
    up,
  }
}

// --- fake Homebrew + Cellar -------------------------------------------------------------------------------------------

const BIN = join(ROOT, "bin")
const CELLAR = join(ROOT, "Cellar/rudder")
const BREW_LOG = join(ROOT, "brew.log")

function setupCellar(binary: string) {
  mkdirSync(join(CELLAR, "1.1.0/bin"), { recursive: true })
  mkdirSync(BIN, { recursive: true })
  mkdirSync(join(ROOT, "fakebin"), { recursive: true })
  Bun.spawnSync(["/bin/cp", binary, join(CELLAR, "1.1.0/bin/rudder")])
  Bun.spawnSync(["/bin/ln", "-sfn", join(CELLAR, "1.1.0/bin/rudder"), join(BIN, "rudder")])
  const brew = `#!/bin/sh
echo "$*" >> "${BREW_LOG}"
echo "env HOMEBREW_NO_AUTO_UPDATE=$HOMEBREW_NO_AUTO_UPDATE HOMEBREW_NO_INSTALL_CLEANUP=$HOMEBREW_NO_INSTALL_CLEANUP HOMEBREW_NO_ENV_HINTS=$HOMEBREW_NO_ENV_HINTS" >> "${BREW_LOG}"
if [ "$1" = "upgrade" ] && [ "$2" = "${FORMULA}" ]; then
  mkdir -p "${CELLAR}/1.2.0/bin"
  cp "${CELLAR}/1.1.0/bin/rudder" "${CELLAR}/1.2.0/bin/rudder"
  ln -sfn "${CELLAR}/1.2.0/bin/rudder" "${BIN}/rudder"
  rm -rf "${CELLAR}/1.1.0"
fi
exit 0
`
  writeFileSync(join(ROOT, "fakebin/brew"), brew)
  chmodSync(join(ROOT, "fakebin/brew"), 0o755)
}

function writePlist() {
  const dir = join(ROOT, "home/Library/LaunchAgents")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${LABEL}.plist`),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${LABEL}</string><key>ProgramArguments</key><array><string>${join(BIN, "rudder")}</string></array></dict></plist>
`,
  )
}

// --- KeepAlive: this script plays launchd -----------------------------------------------------------------------------

type Launcher = { stop: () => Promise<void>; kill: () => void; starts: () => number; exits: number[]; log: () => string; pid: () => number | null }
function startLauncher(env: Record<string, string>, opts: { bin?: string; logPath?: string } = {}): Launcher {
  const logPath = opts.logPath ?? join(ROOT, "rudderd.log")
  writeFileSync(logPath, "")
  let child: Bun.Subprocess | null = null
  let stopping = false
  let starts = 0
  const exits: number[] = []
  const loop = (async () => {
    while (!stopping) {
      // The version the binary reports follows the Cellar keg bin/rudder points at, like a real upgrade.
      // With `opts.bin` (the launcher group) the runtimes bake their own version in, so nothing is injected.
      const keg = opts.bin ? null : basename(dirname(dirname(realpathSync(join(BIN, "rudder")))))
      starts++
      child = Bun.spawn([opts.bin ?? join(BIN, "rudder")], {
        env: keg ? { ...env, RUDDER_TEST_VERSION: keg } : env,
        stdout: Bun.file(logPath),
        stderr: Bun.file(logPath),
        stdin: "ignore",
      })
      await child.exited
      exits.push(Date.now())
      child = null
      if (!stopping) await Bun.sleep(20)
    }
  })()
  return {
    starts: () => starts,
    pid: () => child?.pid ?? null,
    exits,
    kill: () => child?.kill("SIGTERM"),
    log: () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : ""),
    stop: async () => {
      stopping = true
      child?.kill("SIGTERM")
      const timer = setTimeout(() => child?.kill("SIGKILL"), 4000)
      await loop
      clearTimeout(timer)
    },
  }
}

// --- clients ------------------------------------------------------------------------------------------------------------

type Json = Record<string, any>

async function health(origin: string): Promise<Json | null> {
  try {
    const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(400) })
    return res.ok ? ((await res.json()) as Json) : null
  } catch {
    return null
  }
}

async function pair(origin: string, socket: string): Promise<string> {
  const local = await fetch("http://localhost/local/pair", { unix: socket, signal: AbortSignal.timeout(5000) })
  const { url } = (await local.json()) as { url: string }
  const token = new URL(url).searchParams.get("token")
  const res = await fetch(`${origin}/v1/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, name: "Acceptance Phone" }),
  })
  const body = (await res.json()) as Json
  if (!res.ok || typeof body.sessionKey !== "string") throw new Error(`pair failed: ${res.status} ${JSON.stringify(body)}`)
  return body.sessionKey
}

type Socket = { invoke: (v: number, method: string, params?: Json) => Promise<Json>; close: () => void }
async function openSocket(origin: string, key: string): Promise<Socket> {
  const ws = new WebSocket(`${origin.replace("http:", "ws:")}/v1/ws`, { headers: { Authorization: `Bearer ${key}` } } as never)
  const waiting = new Map<string, (frame: Json) => void>()
  ws.addEventListener("message", (event) => {
    try {
      const frame = JSON.parse(String(event.data)) as Json
      if (typeof frame.id === "string" && (frame.type === "result" || frame.type === "error")) waiting.get(frame.id)?.(frame)
    } catch {
      // Event frames are not what these tests wait for.
    }
  })
  await until("websocket open", 5000, () => (ws.readyState === WebSocket.OPEN ? true : undefined))
  let next = 1
  return {
    invoke: (v, method, params = {}) =>
      new Promise<Json>((resolveFrame, reject) => {
        const id = `acc-${next++}`
        const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 10_000)
        waiting.set(id, (frame) => {
          clearTimeout(timer)
          resolveFrame(frame)
        })
        ws.send(JSON.stringify({ v, id, type: "invoke", method, params }))
      }),
    close: () => ws.close(),
  }
}

async function updateStatus(origin: string, key: string): Promise<Json> {
  const res = await fetch(`${origin}/v1/update`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(3000) })
  if (!res.ok) throw new Error(`GET /v1/update -> ${res.status}`)
  return (await res.json()) as Json
}

// --- the run --------------------------------------------------------------------------------------------------------------

let launcher: Launcher | null = null
let site: Site | null = null
let sockets: Socket[] = []

async function teardown() {
  // Debug aid: RUDDER_ACCEPTANCE_LOG_COPY=<prefix> keeps each daemon log before it is deleted.
  if (process.env.RUDDER_ACCEPTANCE_LOG_COPY && launcher) writeFileSync(`${process.env.RUDDER_ACCEPTANCE_LOG_COPY}.${Date.now()}`, launcher.log())
  for (const socket of sockets) {
    try {
      socket.close()
    } catch {
      // Already closed.
    }
  }
  sockets = []
  await launcher?.stop().catch(() => {})
  launcher = null
  await site?.down().catch(() => {})
  site = null
}
async function cleanup() {
  await teardown()
  rmSync(ROOT, { recursive: true, force: true })
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(130))
  })
}

let signing: { pubkey: string; key: string } | null = null
async function ensureKey() {
  if (signing) return signing
  const keyOut = await run(["python3", join(REPO, "tools/release_manifest.py"), "keygen", "--out", join(ROOT, "keys")], REPO)
  const pubkey = /^pubkey:\s*(\S+)/m.exec(keyOut)?.[1]
  if (!pubkey) throw new Error("keygen printed no pubkey")
  signing = { pubkey, key: join(ROOT, "keys/release-ed25519.pem") }
  return signing
}

async function homebrewMain() {
  note("compiling a rudderd binary")
  const binary = join(ROOT, "build/rudder")
  await run([process.execPath, "build", "src/main.ts", "--compile", "--outfile", binary])

  note("making a throwaway signing key and the first manifest")
  const { pubkey, key } = await ensureKey()
  const m1 = await makeManifest("m1", "1.2.0", false, null, key)

  const sitePort = await freePort()
  site = startSite(sitePort, "1.2.0")
  site.serve(m1)

  setupCellar(binary)
  writePlist()
  mkdirSync(join(ROOT, "ws"), { recursive: true })
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const env: Record<string, string> = {
    HOME: join(ROOT, "home"),
    PATH: `${join(ROOT, "fakebin")}:/usr/bin:/bin`,
    RUDDER_HOME: join(ROOT, "data"),
    RUDDER_PORT: String(port),
    RUDDER_TLS: "0",
    RUDDER_RELAY: "off",
    RUDDER_PUSH_GATEWAY: "off",
    RUDDER_ADAPTER: "fake",
    RUDDER_WORKSPACE: join(ROOT, "ws"),
    RUDDER_FAKE_EDIT_HOLD_MS: String(HOLD_MS),
    RUDDER_LAUNCHD_LABEL: LABEL,
    RUDDER_ACCOUNT_API: "http://127.0.0.1:1",
    RUDDER_BLOB_API: "http://127.0.0.1:1",
    RUDDER_UPDATE_MANIFEST_URL: `http://127.0.0.1:${sitePort}/releases/manifest.json`,
    RUDDER_UPDATE_PUBKEYS: pubkey,
    RUDDER_UPDATE_FORMULA_URL: `http://127.0.0.1:${sitePort}/formula.rb`,
  }
  launcher = startLauncher(env)
  const first = await until("rudderd 1.1.0 health", 30_000, async () => {
    const h = await health(origin)
    return h ? h : undefined
  })
  note(`rudderd up, version ${first.version}`)
  if (first.version !== "1.1.0") throw new Error(`expected 1.1.0 at start, got ${first.version}`)

  const deviceKey = await pair(origin, join(ROOT, "data/rudder.sock"))

  // Health sampler: the restart gap is the span between the last answer of the old process and the first of the new one.
  const samples: { at: number; ok: boolean; version?: string }[] = []
  let sampling = true
  const sampler = (async () => {
    while (sampling) {
      const h = await health(origin)
      samples.push({ at: Date.now(), ok: h !== null, version: h?.version })
      await Bun.sleep(20)
    }
  })()

  // A real running turn: the fake agent edits a file and then holds the turn open for HOLD_MS.
  const phone = await openSocket(origin, deviceKey)
  sockets.push(phone)
  await phone.invoke(1, "hello", { features: ["sync", "chain"] })
  const created = await phone.invoke(1, "session.create", { title: "update acceptance" })
  const sessionId = created.result?.session?.id as string
  if (!sessionId) throw new Error(`session.create gave no id: ${JSON.stringify(created)}`)
  const sentAt = Date.now()
  void phone.invoke(1, "message.send", { sessionId, text: "edit-files: held.txt" }).catch(() => {})
  await Bun.sleep(500)
  note("a fake turn is running")

  // (c) update.* with a v=2 frame and no hello on a fresh socket.
  const control = await openSocket(origin, deviceKey)
  sockets.push(control)
  const checked = await control.invoke(2, "update.check")
  const checkedPhase = checked.result?.phase
  const applied = await control.invoke(2, "update.apply")
  record("(c) update.apply with v=2, no hello", applied.type === "result" && applied.result?.accepted === true && checked.type === "result", `check phase=${checkedPhase} apply=${JSON.stringify(applied.result ?? applied.error)}`)

  // (a) while the turn runs the coordinator may wait, never drain / apply / restart.
  const busyPhases = new Set(["draining", "applying", "restarting"])
  let leaked: string | null = null
  let waited = 0
  const turnEnds = sentAt + HOLD_MS
  while (Date.now() < turnEnds - 800) {
    const status = await updateStatus(origin, deviceKey)
    if (busyPhases.has(status.phase)) leaked = status.phase
    waited++
    await Bun.sleep(250)
  }
  const midStatus = await updateStatus(origin, deviceKey)
  const brewBefore = existsSync(BREW_LOG) ? readFileSync(BREW_LOG, "utf8") : ""
  record(
    "(a) no applying while a turn is running",
    leaked === null && midStatus.phase === "waitingIdle" && midStatus.manualPending === true && brewBefore === "",
    `${waited} status reads, phase=${midStatus.phase}, brew calls before turn end: ${brewBefore === "" ? 0 : brewBefore.split("\n").length - 1}`,
  )

  // (b) the turn ends -> drain -> fake brew -> restart -> lastUpdate.to === 1.2.0.
  note("waiting for the turn to end, then drain, brew and restart")
  const startsBefore = launcher.starts()
  await until("the daemon to restart", 90_000, () => (launcher!.starts() > startsBefore ? true : undefined))
  const second = await until("rudderd 1.2.0 health", 30_000, async () => {
    const h = await health(origin)
    return h?.version === "1.2.0" ? h : undefined
  })
  const afterRestart = await until("lastUpdate in update.status", 15_000, async () => {
    const s = await updateStatus(origin, deviceKey).catch(() => null)
    return s?.lastUpdate?.to === "1.2.0" ? s : undefined
  })
  const lastOldOk = [...samples].reverse().find((s) => s.ok && s.version === "1.1.0")
  const firstNewOk = samples.find((s) => s.ok && s.version === "1.2.0")
  const downtime = lastOldOk && firstNewOk ? firstNewOk.at - lastOldOk.at : Number.POSITIVE_INFINITY
  const brewLines = readFileSync(BREW_LOG, "utf8").trim().split("\n")
  const argvOk =
    brewLines[0] === "update --quiet" &&
    brewLines[2] === `upgrade ${FORMULA}` &&
    brewLines[1] === "env HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1" &&
    brewLines.length === 4
  const afterTurn = !!lastOldOk && lastOldOk.at >= turnEnds - 500
  record(
    "(b) idle -> drain -> brew -> restart -> lastUpdate.to 1.2.0",
    argvOk && afterTurn && afterRestart.lastUpdate.to === "1.2.0" && afterRestart.lastUpdate.from === "1.1.0" && second.version === "1.2.0",
    `brew argv=${JSON.stringify(brewLines.filter((_, i) => i % 2 === 0))}, old process answered until +${lastOldOk ? lastOldOk.at - sentAt : "?"} ms (turn end +${HOLD_MS} ms), lastUpdate=${JSON.stringify(afterRestart.lastUpdate)}`,
  )
  console.log(`restart downtime: ${downtime} ms (limit ${DOWNTIME_LIMIT_MS} ms)`)
  record("(b) restart downtime <= 3 s", downtime <= DOWNTIME_LIMIT_MS, `${downtime} ms`)
  sampling = false
  await sampler
  phone.close()
  control.close()
  sockets = []

  // (d) the site flips to halted, then goes away; a halted build is never offered, before or after a restart.
  note("publishing a halted 1.3.0 manifest, then taking the site down")
  const m2 = await makeManifest("m2", "1.3.0", true, m1, key)
  site.serve(m2)
  let control2 = await openSocket(origin, deviceKey)
  sockets.push(control2)
  const haltedStatus = (await control2.invoke(2, "update.check")).result as Json
  control2.close()
  sockets = []
  // state.json remembers the halt a moment after the reply; a person restarting later always finds it there.
  await until("state.json to remember the halt of 1.3.0", 5000, () => {
    const saved = JSON.parse(readFileSync(join(ROOT, "data/update/state.json"), "utf8")) as Json
    return saved.halted?.["1.3.0"] === true ? true : undefined
  })
  await site.down()
  const startsAtHalt = launcher.starts()
  launcher.kill()
  await until("rudderd to restart after the site went down", 30_000, () => (launcher!.starts() > startsAtHalt ? true : undefined))
  await until("health after restart", 30_000, async () => ((await health(origin)) ? true : undefined))
  const kept = await updateStatus(origin, deviceKey)
  record(
    "(d) a halted build is not offered, also after the site goes down and rudderd restarts",
    haltedStatus.target === null && haltedStatus.phase === "idle" && kept.target === null && kept.phase === "idle",
    `before restart target=${haltedStatus.target} phase=${haltedStatus.phase}, after restart target=${kept.target} phase=${kept.phase}`,
  )

  // (e) a validly signed manifest with a lower serial is refused.
  note("replaying the older signed manifest (lower serial)")
  const stateBefore = JSON.parse(readFileSync(join(ROOT, "data/update/state.json"), "utf8")) as Json
  site.serve(m1)
  site.up()
  control2 = await openSocket(origin, deviceKey)
  sockets.push(control2)
  const replayed = (await control2.invoke(2, "update.check")).result as Json
  const stateAfter = JSON.parse(readFileSync(join(ROOT, "data/update/state.json"), "utf8")) as Json
  const logText = launcher.log()
  record(
    "(e) a replayed lower-serial manifest is rejected",
    /replayed manifest serial 1 < 2/.test(logText) && stateAfter.maxSerial === stateBefore.maxSerial && stateAfter.maxSerial === 2 && replayed.target === null,
    `maxSerial ${stateBefore.maxSerial} -> ${stateAfter.maxSerial}, target=${replayed.target}, log has the replay line: ${/replayed manifest serial 1 < 2/.test(logText)}`,
  )
  control2.close()
  sockets = []
  await teardown()
}

// --- launcher group (L1-L5) ------------------------------------------------------------------------------------------------

const LROOT = join(ROOT, "launcher")
const LHOME_DATA = join(LROOT, "data")
const RUNTIMES = join(LHOME_DATA, "runtimes")

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim()
  } catch {
    return null
  }
}

async function buildRuntime(version: string): Promise<string> {
  const out = join(LROOT, "build", `rudder-${version}`)
  await run([process.execPath, "build", "src/main.ts", "--compile", "--define", `RUDDER_BAKED_TEST_VERSION="${version}"`, "--outfile", out])
  await run(["/usr/bin/codesign", "-s", "-", "-f", out])
  return out
}

const HOST_KEY = `darwin-${process.arch === "arm64" ? "arm64" : "x64"}`
const archiveName = (version: string) => `rudder-${version}-${HOST_KEY}.tar.gz`

/** A release archive in the Unix layout (bin/rudder, libexec/rudder-runtime, libexec/rudder-runtime.version), no directory entries. */
async function packArchive(version: string, runtime: string, launcherBin: string, distDir: string): Promise<string> {
  const stage = join(LROOT, "stage", version)
  mkdirSync(join(stage, "bin"), { recursive: true })
  mkdirSync(join(stage, "libexec"), { recursive: true })
  await run(["/bin/cp", launcherBin, join(stage, "bin/rudder")])
  await run(["/bin/cp", runtime, join(stage, "libexec/rudder-runtime")])
  writeFileSync(join(stage, "libexec/rudder-runtime.version"), `${version}\n`)
  const archive = join(distDir, archiveName(version))
  mkdirSync(distDir, { recursive: true })
  const proc = Bun.spawn(["/usr/bin/tar", "-czf", archive, "-C", stage, "bin/rudder", "libexec/rudder-runtime", "libexec/rudder-runtime.version"], {
    env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" },
    stdout: "ignore",
    stderr: "pipe",
    stdin: "ignore",
  })
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  if (code !== 0) throw new Error(`tar failed: ${err}`)
  return archive
}

async function launcherManifest(name: string, version: string, previous: string | null, baseUrl: string, dist: string): Promise<string> {
  const { key } = await ensureKey()
  const dir = join(ROOT, "site", name)
  mkdirSync(dir, { recursive: true })
  const input = join(ROOT, "site", `${name}.toml`)
  writeFileSync(input, releaseToml(version, false))
  // `verify` demands https artifact URLs; the loopback site is http, so this group signs with generate only (like phase 1).
  const argv = ["python3", join(REPO, "tools/release_manifest.py"), "generate", "--input", input, "--out", dir, "--key", key, "--dist", dist, "--base-url", baseUrl]
  if (previous) argv.push("--previous", join(previous, "manifest.json"))
  await run(argv, REPO)
  return dir
}

/** One short-lived control socket (v=2 frames need no hello). */
async function ctl(origin: string, key: string, method: string): Promise<Json> {
  const socket = await openSocket(origin, key)
  sockets.push(socket)
  try {
    return ((await socket.invoke(2, method)).result ?? {}) as Json
  } finally {
    socket.close()
    sockets = sockets.filter((s) => s !== socket)
  }
}

async function launcherMain() {
  const { pubkey } = await ensureKey()
  mkdirSync(LROOT, { recursive: true })

  note("launcher: building the Rust launcher and three runtimes (1.1.0 seed, 1.2.0, 1.3.0)")
  const cargoPath = `${process.env.HOME}/.cargo/bin:${process.env.PATH ?? "/usr/bin:/bin"}`
  const cargo = Bun.spawn(["cargo", "build", "--release", "-p", "rudder-launcher"], {
    cwd: join(REPO, "crates"),
    env: { ...process.env, PATH: cargoPath } as Record<string, string>,
    stdout: "ignore",
    stderr: "pipe",
    stdin: "ignore",
  })
  const [cargoErr, cargoCode] = await Promise.all([new Response(cargo.stderr).text(), cargo.exited])
  if (cargoCode !== 0) throw new Error(`cargo build rudder-launcher failed: ${cargoErr.slice(-800)}`)
  const launcherBin = join(REPO, "crates/target/release/rudder-launcher")
  const [r110, r120, r130] = await Promise.all([buildRuntime("1.1.0"), buildRuntime("1.2.0"), buildRuntime("1.3.0")])

  // Seed layout like a Homebrew Cellar: pkg/bin/rudder (launcher) + pkg/libexec/rudder-runtime (1.1.0) + .version.
  const pkg = join(LROOT, "pkg")
  mkdirSync(join(pkg, "bin"), { recursive: true })
  mkdirSync(join(pkg, "libexec"), { recursive: true })
  await run(["/bin/cp", launcherBin, join(pkg, "bin/rudder")])
  await run(["/bin/cp", r110, join(pkg, "libexec/rudder-runtime")])
  writeFileSync(join(pkg, "libexec/rudder-runtime.version"), "1.1.0\n")

  const dist = join(LROOT, "dist")
  const a120 = await packArchive("1.2.0", r120, launcherBin, dist)
  const a130 = await packArchive("1.3.0", r130, launcherBin, dist)
  // 1.3.1: the manifest is made from a good archive, the site then serves one with a flipped byte (same size).
  const dist131 = join(LROOT, "dist131")
  const good131 = await packArchive("1.3.1", r130, launcherBin, dist131)
  const bad131 = join(LROOT, "tampered-1.3.1.tar.gz")
  const bytes = new Uint8Array(readFileSync(good131))
  bytes[Math.floor(bytes.length / 2)] ^= 0x01
  writeFileSync(bad131, bytes)

  const sitePort = await freePort()
  const baseUrl = `http://127.0.0.1:${sitePort}/dl`
  site = startSite(sitePort, "0.0.0")
  site.files.set(`/dl/${archiveName("1.2.0")}`, a120)
  site.files.set(`/dl/${archiveName("1.3.0")}`, a130)
  site.files.set(`/dl/${archiveName("1.3.1")}`, bad131)
  const m1 = await launcherManifest("l1", "1.2.0", null, baseUrl, dist)
  const m2 = await launcherManifest("l2", "1.3.0", m1, baseUrl, dist)
  const m3 = await launcherManifest("l3", "1.3.1", m2, baseUrl, dist131)
  site.serve(m1)

  // The fake LaunchAgent plist runs the launcher, so the launcher channel sees "this process is the service".
  const home = join(LROOT, "home")
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true })
  writeFileSync(
    join(home, "Library/LaunchAgents", `${LABEL}.plist`),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${LABEL}</string><key>ProgramArguments</key><array><string>${join(pkg, "bin/rudder")}</string></array></dict></plist>
`,
  )
  mkdirSync(join(LROOT, "ws"), { recursive: true })
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const env: Record<string, string> = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    RUDDER_HOME: LHOME_DATA,
    RUDDER_PORT: String(port),
    RUDDER_TLS: "0",
    RUDDER_RELAY: "off",
    RUDDER_PUSH_GATEWAY: "off",
    RUDDER_ADAPTER: "fake",
    RUDDER_WORKSPACE: join(LROOT, "ws"),
    RUDDER_LAUNCHD_LABEL: LABEL,
    RUDDER_ACCOUNT_API: "http://127.0.0.1:1",
    RUDDER_BLOB_API: "http://127.0.0.1:1",
    RUDDER_UPDATE_MANIFEST_URL: `http://127.0.0.1:${sitePort}/releases/manifest.json`,
    RUDDER_UPDATE_PUBKEYS: pubkey,
    RUDDER_UPDATE_TEAM_ID: "-",
    RUDDER_TEST_HEALTHY_MS: "2000",
    RUDDER_TEST_CRASH_ON_START: "1.3.0",
  }
  const logPath = join(LROOT, "rudderd.log")
  launcher = startLauncher(env, { bin: join(pkg, "bin/rudder"), logPath })
  const first = await until("launcher: rudderd 1.1.0 health", 30_000, async () => (await health(origin)) ?? undefined)
  note(`launcher: rudderd up, version ${first.version}`)
  if (first.version !== "1.1.0") throw new Error(`expected seed 1.1.0 at start, got ${first.version}`)
  const deviceKey = await pair(origin, join(LHOME_DATA, "rudder.sock"))

  // Starts a check, then falls back to a manual apply when the coordinator has not begun by itself within 8 s.
  async function checkAndApply(tag: string) {
    const before = launcher!.starts()
    const checked = await ctl(origin, deviceKey, "update.check")
    note(`${tag}: update.check -> phase=${checked.phase} target=${checked.target}`)
    const deadline = Date.now() + 8000
    while (launcher!.starts() === before && Date.now() < deadline) await Bun.sleep(100)
    if (launcher!.starts() === before) {
      const applied = await ctl(origin, deviceKey, "update.apply")
      note(`${tag}: nothing started within 8 s, manual update.apply -> ${JSON.stringify(applied)}`)
    }
    return before
  }

  // --- L1 upgrade --------------------------------------------------------------------------------------------------------
  const samples: { at: number; ok: boolean; version?: string }[] = []
  let sampling = true
  const sampler = (async () => {
    while (sampling) {
      const h = await health(origin)
      samples.push({ at: Date.now(), ok: h !== null, version: h?.version })
      await Bun.sleep(20)
    }
  })()
  note("L1: publishing 1.2.0")
  const startsBeforeL1 = await checkAndApply("L1")
  await until("L1: rudderd to restart", 90_000, () => (launcher!.starts() > startsBeforeL1 ? true : undefined))
  await until("L1: rudderd 1.2.0 health", 30_000, async () => {
    const h = await health(origin)
    return h?.version === "1.2.0" ? h : undefined
  })
  await until("L1: runtimes/1.2.0/.healthy", 30_000, () => (existsSync(join(RUNTIMES, "1.2.0/.healthy")) ? true : undefined))
  sampling = false
  await sampler
  const lastOld = [...samples].reverse().find((s) => s.ok && s.version === "1.1.0")
  const firstNew = samples.find((s) => s.ok && s.version === "1.2.0")
  const downtime = lastOld && firstNew ? firstNew.at - lastOld.at : Number.POSITIVE_INFINITY
  const current = readText(join(RUNTIMES, "current"))
  const previous = readText(join(RUNTIMES, "previous"))
  const healthy = existsSync(join(RUNTIMES, "1.2.0/.healthy"))
  record("L1 upgrade 1.1.0 -> 1.2.0 through the launcher", !!lastOld && current === "1.2.0" && previous === "1.1.0" && healthy, `saw 1.1.0 first=${!!lastOld}, current=${current}, previous=${previous}, .healthy=${healthy}`)
  console.log(`launcher restart downtime: ${downtime} ms (limit ${DOWNTIME_LIMIT_MS} ms)`)
  record("L1 restart downtime <= 3 s", downtime <= DOWNTIME_LIMIT_MS, `${downtime} ms`)

  // --- L2 crash rollback -------------------------------------------------------------------------------------------------
  note("L2: publishing 1.3.0, which exits 70 right after it starts")
  site.serve(m2)
  const startsBeforeL2 = await checkAndApply("L2")
  // The launcher counts starts of 1.3.0: the third start falls back to 1.2.0.
  const back = await until("L2: health back on 1.2.0", 60_000, async () => {
    if (!existsSync(join(RUNTIMES, "1.3.0/.bad"))) return undefined
    const h = await health(origin)
    return h?.version === "1.2.0" ? h : undefined
  })
  const startsToRollback = launcher.starts() - startsBeforeL2
  // Right after the rollback boot update.status must already show the failed card (D4), without an update.check first.
  const status = await until("L2: update.status with the rollback", 20_000, async () => {
    const s = await ctl(origin, deviceKey, "update.status").catch(() => null)
    return s?.rolledBackFrom ? s : undefined
  })
  const phaseBeforeCheck = status.phase
  const settled = await ctl(origin, deviceKey, "update.check")
  const bad = existsSync(join(RUNTIMES, "1.3.0/.bad"))
  record(
    "L2 crash loop rolls back to 1.2.0",
    back.version === "1.2.0" && startsToRollback <= 4 && bad && readText(join(RUNTIMES, "current")) === "1.2.0" && status.rolledBackFrom === "1.3.0" && status.lastFailure?.reason === "rolledBack" && status.phase === "failed" && settled.phase === "failed" && settled.lastFailure?.reason === "rolledBack",
    `launcher starts since apply=${startsToRollback}, .bad=${bad}, current=${readText(join(RUNTIMES, "current"))}, status={phase:${phaseBeforeCheck}, rolledBackFrom:${status.rolledBackFrom}, lastFailure:${JSON.stringify(status.lastFailure)}}, after update.check phase=${settled.phase}`,
  )
  note("L2: watching 60 s for a retry of the bad build")
  const watchUntil = Date.now() + 60_000
  let retried = false
  while (Date.now() < watchUntil) {
    if (readText(join(RUNTIMES, "current")) !== "1.2.0") retried = true
    await Bun.sleep(500)
  }
  const afterWatch = await health(origin)
  record("L2 the rolled-back build is not tried again for 60 s", !retried && afterWatch?.version === "1.2.0", `current stayed 1.2.0=${!retried}, health=${afterWatch?.version}`)

  // --- L3 tampered package -----------------------------------------------------------------------------------------------
  note("L3: publishing 1.3.1 whose archive has one byte flipped")
  site.serve(m3)
  // update.check answers from a manifest cached for 10 minutes (CACHE_MS); a fresh process has none, so restart the daemon first.
  const startsAtKill = launcher.starts()
  launcher.kill()
  await until("L3: rudderd to restart", 30_000, () => (launcher!.starts() > startsAtKill ? true : undefined))
  await until("L3: health after restart", 30_000, async () => ((await health(origin)) ? true : undefined))
  const startsBeforeL3 = await checkAndApply("L3")
  let lastNote = 0
  const l3 = await until("L3: lastFailure reason hash", 30_000, async () => {
    const s = await ctl(origin, deviceKey, "update.status").catch(() => null)
    if (Date.now() - lastNote > 4000) {
      lastNote = Date.now()
      note(`L3: waiting, phase=${s?.phase} target=${s?.target} lastFailure=${JSON.stringify(s?.lastFailure)} canApply=${s?.canApply} reason=${s?.cannotApplyReason}`)
    }
    return s?.lastFailure?.reason === "hash" ? s : undefined
  })
  const leftovers = existsSync(RUNTIMES) ? readdirSync(RUNTIMES).filter((n) => n.startsWith(".staging-")) : []
  record(
    "L3 a tampered package is refused (hash)",
    l3.lastFailure.reason === "hash" && readText(join(RUNTIMES, "current")) === "1.2.0" && leftovers.length === 0 && launcher.starts() === startsBeforeL3,
    `reason=${l3.lastFailure.reason}, current=${readText(join(RUNTIMES, "current"))}, staging leftovers=${leftovers.length}, restarts=${launcher.starts() - startsBeforeL3}`,
  )

  // --- L5 protocol window: the pure client rules are T3's unit tests; here the live daemon must advertise the window --------
  const live = await health(origin)
  record(
    "L5 /health advertises protocolMin",
    typeof live?.protocolMin === "number" && typeof live?.protocol === "number" && live.protocolMin <= live.protocol,
    `protocol=${live?.protocol} protocolMin=${live?.protocolMin}; client rules are covered by rudderd/src/server.test.ts "GET /health and hello advertise protocol and protocolMin" and rudderd/src/update/policy.test.ts`,
  )

  // --- L4 missing pointer ------------------------------------------------------------------------------------------------
  note("L4: stopping, deleting runtimes/current, restarting")
  await site.down()
  await launcher.stop()
  launcher = null
  rmSync(join(RUNTIMES, "current"), { force: true })
  launcher = startLauncher(env, { bin: join(pkg, "bin/rudder"), logPath })
  const seeded = await until("L4: health after restart", 30_000, async () => (await health(origin)) ?? undefined)
  // The launcher exports RUDDER_RUNTIME_SOURCE; the runtime logs nothing about it, so read it from the live process.
  const pid = launcher.pid()
  let source = "unknown"
  if (pid) {
    const ps = Bun.spawnSync(["/bin/ps", "eww", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" })
    source = /RUDDER_RUNTIME_SOURCE=(\w+)/.exec(ps.stdout.toString())?.[1] ?? "unknown"
  }
  record("L4 a missing current pointer falls back to the seed", seeded.version === "1.1.0" && source === "seed", `health.version=${seeded.version}, RUDDER_RUNTIME_SOURCE=${source}`)
  await teardown()
}

async function main() {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })
  if (RUN_HOMEBREW) await homebrewMain()
  if (RUN_LAUNCHER) await launcherMain()
}

let failed = false
try {
  await main()
} catch (error) {
  failed = true
  console.error(`acceptance aborted: ${error instanceof Error ? error.stack : String(error)}`)
  if (launcher) console.error(`rudderd log tail:\n${launcher.log().split("\n").slice(-25).join("\n")}`)
} finally {
  await cleanup()
}
const bad = results.filter((r) => !r.pass)
const expected = (RUN_HOMEBREW ? HOMEBREW_CHECKS : 0) + (RUN_LAUNCHER ? LAUNCHER_CHECKS : 0)
console.log(`\n${results.length - bad.length}/${results.length} checks passed${results.length < expected ? " (run incomplete)" : ""}; /tmp/rudder-update-acceptance ${existsSync(ROOT) ? "STILL PRESENT" : "removed"}`)
process.exit(failed || bad.length > 0 || results.length < expected ? 1 : 0)
