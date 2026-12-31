import { chmodSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs"
import { ACCOUNT_API, APP_VERSION, crashOnStartRequested, DAEMON_HOST, DAEMON_PORT, DATA_DIR, DB_PATH, PUSH_GATEWAY, relayPlan, relaySetting, TLS_ENABLED } from "./config"
import { loginInThisProcess, runCli, shouldOpenWindowAtStart } from "./cli"
import { APP_BUNDLE_ID, currentProgram } from "./launchd"
import { DaemonAlreadyRunningError, localSocketPath, refuseIfDaemonRunning } from "./local"
import { claudeHandoffDirs } from "./handoff/dirs"
import { isWindows } from "./platform"
import { restrictToUser } from "./platform/win32-acl"
import { checkReachability, reachabilityLines } from "./platform/win32-firewall"
import { needsQrImage, qrImageLine, showQrImage } from "./platform/win32-qr-image"
import { SELF_DEVICE_KIND } from "./pair"
import { parseGateway, PushNotifier } from "./push"
import { eventFrame } from "./protocol"
import type { PairEvent } from "./pair-events"
import { PairEventPrinter, pairBanner, runningLine, terminalLocale } from "./qr"
import { RelayDirectory } from "./relay/directory"
import { loadRelayIdentity } from "./relay/identity"
import { applyRelayRuntimeMode, readRelayMode, writeRelayMode } from "./relay/mode"
import type { RelayLinkState } from "./relay/link"
import { flushRelayStates, writeRelayState } from "./relay/state"
import { startServer } from "./server"
import { SchemaTooNewError, Store } from "./store"
import { TailnetName } from "./tailnet"
import { createAdvertiser } from "./bonjour"
import { ensureTlsMaterial, hostCandidates } from "./tls"
import { newerVersion, updateCheckEnabled, updateLogLine, updateNotice } from "./update-check"
import { pickChannel, defaultSpawn } from "./update/channels"
import { launcherEnv } from "./update/launcher-env"
import { packagedLauncher, refreshLauncherCopy } from "./update/launcher-copy"
import { armHealthyMarker, RuntimeStore } from "./update/runtime-store"
import { requestAppUpdate as askApp } from "./update/app-request"
import { UpdateControl } from "./update/control"
import { UpdateCoordinator } from "./update/coordinator"
import { DrainGate } from "./update/drain-gate"
import { Journal } from "./update/journal"
import { manifestUrl, updateOverrideWarnings } from "./update/keys"
import { ReleaseSource } from "./update/release-source"
import { createIsServiceOwner, readLaunchAgentArguments } from "./update/service-owner"
import { UpdateReminderPush } from "./update/push"
import { UpdateStateStore } from "./update/state"
import type { UpdateLevel } from "./update/types"
import { autoUpdateEnvOff, verifyOnStart } from "./update/verifier"
import { closePools } from "./worker-pool"
import { startBundledAppWatchdog } from "./bundled-app-watchdog"

if (process.env.RUDDER_CPU_WORKER === "1") {
  const { runCpuWorkerMain } = await import("./workers/cpu-worker")
  await runCpuWorkerMain()
  process.exit(0)
}

// `rudder pair | devices | install | uninstall | status | help | --version`; with no argument this process is the daemon.
// `rudder login` with none running also becomes the daemon, then shows its join link here (D-terminal-3 `t-nodaemon`).
const cli = await runCli(process.argv.slice(2))
if (typeof cli === "number") process.exit(cli)
const loginAfterStart = cli !== null
if (crashOnStartRequested(process.env, APP_VERSION)) process.exit(70)

// Last resort: one stray promise or callback must not end every session and the phone's link. Log and keep serving.
process.on("unhandledRejection", (reason) => {
  console.error(`rudderd: ${new Date().toISOString()} unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`)
})
process.on("uncaughtException", (error, origin) => {
  console.error(`rudderd: ${new Date().toISOString()} uncaught exception (${origin}): ${error.stack ?? error.message}`)
})

// RUDDER_HOME holds the db, TLS key and pairing token: owner only, also for installs made before this.
mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
// Windows has no mode bits: an ACL for this user and SYSTEM only (platform/win32-acl.ts).
if (isWindows()) restrictToUser(DATA_DIR, { directory: true })
else chmodSync(DATA_DIR, statSync(DATA_DIR).mode & 0o700)
// Before the db, the certificate or the port: the socket cleanup in startLocalControl would unlink a live daemon's socket.
try {
  await refuseIfDaemonRunning(DATA_DIR)
} catch (error) {
  if (!(error instanceof DaemonAlreadyRunningError)) throw error
  console.error(error.message)
  process.exit(1)
}
function isCorruptSqliteError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") return true
  const msg = error instanceof Error ? error.message : String(error)
  return msg.includes("SQLITE_CORRUPT") || msg.includes("SQLITE_NOTADB") || msg.includes("file is not a database") || msg.includes("database disk image is malformed")
}

function openStoreWithCorruptRecovery(dbPath: string): Store {
  try {
    return new Store(dbPath)
  } catch (error) {
    if (error instanceof SchemaTooNewError) {
      console.error(`rudderd: refusing to open database: ${error.message}`)
      process.exit(1)
    }
    if (!isCorruptSqliteError(error) || dbPath === ":memory:") throw error
    const stamp = Date.now()
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      // hotpath-lint: allow(no-sync-fs-hotpath) one-time startup recovery after SQLITE_CORRUPT
      if (existsSync(file)) renameSync(file, `${file}.corrupt-${stamp}`)
    }
    console.warn(`rudderd: quarantined corrupt database to ${dbPath}.corrupt-${stamp} and recreating`)
    return new Store(dbPath)
  }
}

const store = openStoreWithCorruptRecovery(DB_PATH)
store.recoverIncompleteCopies()
void store.purgeOrphanMessages().catch((error) => console.warn("rudderd: could not purge orphan messages:", error))
store.seedIfEmpty()
// Resolved before the certificate so a first-run certificate names it; re-read because Tailscale comes and goes.
const tailnet = new TailnetName()
let stopTailnetWatch: (() => void) | null = null
if (TLS_ENABLED) {
  await tailnet.refresh()
  stopTailnetWatch = tailnet.watch(30 * 60 * 1000)
}
const tls = TLS_ENABLED ? ensureTlsMaterial(DATA_DIR, { sanNames: tailnet.current ? [tailnet.current] : [] }) : null
const push = PUSH_GATEWAY ? new PushNotifier(store, { gateway: parseGateway(PUSH_GATEWAY) }) : null
// RUDDER_RELAY=off: no relay key is made and nothing connects out (the relay design notes).
const plan = relayPlan(relaySetting(process.env.RUDDER_RELAY, readRelayMode(DATA_DIR)))
let relayIdentity = plan.bases.length > 0 ? loadRelayIdentity(DATA_DIR) : null
const relayStates = new Map<string, { state: RelayLinkState; since: number }>()
// `on` (or unset once the relay is on by default): the official relay list picks the bases; an
// explicit RUDDER_RELAY list is used as written. The list's onChange needs `started`, so it is wired after start.
let onRelayList: (bases: string[]) => void = () => {}
let relayDirectory =
  relayIdentity && plan.discover
    ? new RelayDirectory({ dataDir: DATA_DIR, onChange: (next) => onRelayList(next), log: (line) => console.log(`rudderd: ${new Date().toISOString()} ${line}`) })
    : null
let applyRelayMode: (mode: "on" | "off") => { mode: "on" | "off"; bases: string[] } = (mode) => ({ mode, bases: [] })
const bases = relayDirectory?.bases ?? plan.bases
const saveRelayState = () =>
  writeRelayState(DATA_DIR, {
    slotId: relayIdentity?.slotId ?? "",
    pid: process.pid,
    links: [...relayStates].map(([base, entry]) => ({ base, ...entry })),
  })
saveRelayState()
const advertise = createAdvertiser()
let onRelayUpgradeRequired: () => void = () => {}
const started = startServer({
  store,
  account: { api: ACCOUNT_API, dataDir: DATA_DIR },
  host: DAEMON_HOST,
  port: DAEMON_PORT,
  tls,
  advertise,
  push,
  tailnetName: () => tailnet.current,
  onNetworkChange: () => {
    if (TLS_ENABLED) void tailnet.refresh()
    relayDirectory?.nudge()
  },
  onPairingRotated: () => announcePair("next"),
  relay: relayIdentity
    ? {
        bases,
        discovered: relayDirectory !== null,
        identity: relayIdentity,
        onState: (base, state) => {
          relayStates.set(base, { state, since: Date.now() })
          saveRelayState()
        },
        onUpgradeRequired: () => onRelayUpgradeRequired(),
      }
    : null,
  localSocket: localSocketPath(DATA_DIR),
  setRelayMode: (mode) => applyRelayMode(mode),
  relayStatus: () => ({
    mode: relayIdentity ? "on" : "off",
    bases: relayDirectory?.bases ?? (relayIdentity ? bases : []),
    links: started.relayLinks().map((link) => link.report()),
  }),
  // Session handoff reads Claude's registry and transcripts (session-handoff.md); macOS and Linux only for now.
  handoff: isWindows() ? null : claudeHandoffDirs(),
})
const bundledAppWatchdog = startBundledAppWatchdog({
  onRemoved: (reason) => void shutdown(reason),
})
applyRelayMode = (mode) => {
  writeRelayMode(DATA_DIR, mode)
  if (mode === "off") {
    relayDirectory?.stop()
    relayDirectory = null
    relayIdentity = null
    applyRelayRuntimeMode("off", started, {
      onState: () => {},
      onUpgradeRequired: () => {},
    })
    relayStates.clear()
    saveRelayState()
    return { mode, bases: [] }
  }
  const identity = relayIdentity ?? loadRelayIdentity(DATA_DIR)
  relayIdentity = identity
  if (!relayDirectory) {
    relayDirectory = new RelayDirectory({
      dataDir: DATA_DIR,
      onChange: (next) => onRelayList(next),
      log: (line) => console.log(`rudderd: ${new Date().toISOString()} ${line}`),
    })
    relayDirectory.start()
  }
  const nextBases = applyRelayRuntimeMode("on", started, {
    identity,
    bases: relayDirectory.bases,
    onState: (base, state) => {
      relayStates.set(base, { state, since: Date.now() })
      saveRelayState()
    },
    onUpgradeRequired: () => onRelayUpgradeRequired(),
  })
  saveRelayState()
  console.log(`rudderd: relay on, slot ${identity.slotId} via ${nextBases.join(", ")}`)
  return { mode, bases: nextBases }
}
onRelayList = (next) => {
  const { added, removed } = started.setRelayBases(next)
  started.setAllowedBlobBases(next)
  for (const base of removed) relayStates.delete(base)
  saveRelayState()
  if (added.length || removed.length) console.log(`rudderd: relay list now ${next.join(", ")}`)
}
started.setAllowedBlobBases(bases)
relayDirectory?.start()
// Probe the agents now, so the first phone's hello answers from known results instead of waiting on each probe.
void started.service.refreshAgents()
// Agent images past their byte budget or age limit go now; later ones a while after each new image.
void started.service.pruneAgentImages()
void started.service.cleanupAttachmentJobs().catch((error) => console.warn("rudderd: could not recover attachment cleanup jobs:", error))

// The update coordinator (src/update/) checks the signed manifest, applies when idle and reminds when it may not.
// The terminal only shows what it reports: the newest version and level, from state.json until the first check.
const program = currentProgram()
const updateStore = await UpdateStateStore.open(DATA_DIR)
const updateJournal = new Journal(DATA_DIR)
// Set when the Rust launcher started this process; side-by-side runtimes only exist then.
const launcher = launcherEnv()
const runtimes = launcher ? new RuntimeStore(DATA_DIR) : null
if (runtimes) {
  // The launcher refuses to roll back onto a runtime whose schema is older than the database (D7 / Global Constraints).
  await runtimes.writeDbEpoch(store.schemaEpoch()).catch((error) => console.warn(`rudderd: could not record the db epoch: ${error instanceof Error ? error.message : String(error)}`))
}
const updateSource = new ReleaseSource({ state: updateStore, url: manifestUrl(), log: (line) => console.log(`rudderd: ${new Date().toISOString()} ${line}`) })
type Notice = { version: string; level: UpdateLevel }
const seen = updateStore.get().available
let newer: Notice | null = seen && newerVersion(seen.version, APP_VERSION) ? seen : null
const processStartedAt = Date.now()
const updateLog = (line: string) => console.log(`rudderd: ${new Date().toISOString()} ${line}`)
for (const warning of updateOverrideWarnings()) console.warn(`rudderd: update: ${warning}`)

function printUpdate(notice: Notice) {
  console.log(
    process.stdout.isTTY ? updateNotice(notice.version, APP_VERSION, terminalLocale(), undefined, notice.level) : updateLogLine(notice.version, APP_VERSION),
  )
}

/** update.state / update.restarting go straight to attached sockets; they are live state and stay out of the replay log. */
function publishUpdateEvent(name: "update.state" | "update.restarting", payload: unknown) {
  started.sendUpdateEvent(name, payload)
}
/** Mac App channel: Sparkle installs; the app is started in the background when it is not connected yet. */
const requestAppUpdate = () =>
  askApp({
    send: () => started.sendUpdateEventToKind(SELF_DEVICE_KIND, "update.requested", {}) > 0,
    launch: () => {
      if (process.platform !== "darwin") throw new Error("the Mac app only runs on macOS")
      Bun.spawn(["/usr/bin/open", "-g", "-b", APP_BUNDLE_ID], { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).unref()
    },
  })

let printedUpdate = ""
const reminders = new UpdateReminderPush({ notifier: push, state: updateStore, machine: () => started.service.machine().name })
const updates = new UpdateCoordinator({
  current: APP_VERSION,
  state: updateStore,
  journal: updateJournal,
  source: updateSource,
  channel: pickChannel({
    execPath: process.execPath,
    platform: process.platform,
    env: process.env,
    spawn: defaultSpawn,
    fetch,
    isServiceOwner: createIsServiceOwner({
      platform: process.platform,
      env: process.env,
      // Under the launcher the service runs the launcher, not this versioned runtime (D6).
      execPath: launcher?.launcher ?? process.execPath,
      readServiceArguments: () => readLaunchAgentArguments(process.env),
    }),
    requestAppUpdate,
    arch: process.arch,
    dataDir: DATA_DIR,
    current: APP_VERSION,
    release: () => updateSource.current()?.rudderd ?? null,
    launcher,
  }, runtimes ?? undefined),
  drain: new DrainGate((action, id) => started.service.updateDrainLease(action, id), () => started.service.idleSnapshot()),
  idle: () => started.service.idleSnapshot(),
  localSchemaEpoch: () => store.schemaEpoch(),
  envAutoOff: autoUpdateEnvOff(),
  // A source checkout is unmanaged: it answers update.status but never asks the network.
  checkEnabled: program.kind === "binary" && updateCheckEnabled(),
  locale: terminalLocale(),
  log: updateLog,
  onStatus: (status) => {
    publishUpdateEvent("update.state", status)
    const next = status.target && status.level ? { version: status.target, level: status.level } : null
    const known = updateStore.get().available
    // Until a check has succeeded in this process the coordinator may know nothing yet; that must not erase what state.json remembers.
    const checkedThisRun = updateStore.get().lastCheckOk && updateStore.get().lastCheckAt >= processStartedAt
    if (next === null && known !== null && !checkedThisRun) return
    if (next?.version !== known?.version || next?.level !== known?.level) {
      newer = next
      void updateStore
        .update((s) => {
          s.available = next
        })
        .catch((error) => updateLog(`update: could not save the available version: ${error instanceof Error ? error.message : String(error)}`))
    }
  },
  onRestarting: async (target) => {
    publishUpdateEvent("update.restarting", { target })
    // Let the frame leave the socket, then take the normal shutdown; launchd / systemd bring the new version up.
    await Bun.sleep(200)
    void shutdown("update", 0)
  },
  onRemind: (remind) => {
    // Called on every pass; the terminal line prints once per version and level, the phones' push keeps its own record.
    const key = `${remind.target}:${remind.level}`
    if (printedUpdate !== key) {
      printedUpdate = key
      newer = { version: remind.target, level: remind.level }
      printUpdate(newer)
    }
    void reminders.remind(remind).catch((error) => updateLog(`update: reminder push failed: ${error instanceof Error ? error.message : String(error)}`))
  },
})

started.setUpdateControl(new UpdateControl({ coordinator: updates, log: started.diagnosticLog }))
// What state.json remembers (the newest version seen) shows in update.status before the first check of this run.
if (seen) updates.seed(seen)

// The token pairs a device, so it is only printed to a terminal (as a QR code); logs and pipes get the link without it.
function announcePair(label: "pair" | "next") {
  const link = started.pairLink()
  if (process.stdout.isTTY) {
    // After a phone connects the terminal says the window closed and `rudder pair` adds the next device (v159
    // D-terminal-2), so the rotated code is not reprinted here.
    if (label === "next") return
    const locale = terminalLocale()
    const notice = newer ? updateNotice(newer.version, APP_VERSION, locale, undefined, newer.level) : null
    const windowExpiresAt = started.pairWindow.state().expiresAt
    console.log("")
    for (const line of pairBanner(link, started.service.machine().name, locale, { notice, windowExpiresAt })) console.log(line)
    // Only until the first phone pairs: later starts would open the viewer every time for nothing.
    if (needsQrImage() && store.listDevices().length === 0) {
      try {
        console.log(qrImageLine(showQrImage(link.url, DATA_DIR), locale))
      } catch (error) {
        console.warn(`rudderd: could not open the code as a picture: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  } else {
    console.log(`${label}: ${link.redacted} (token hidden: stdout is not a terminal)`)
    console.log("  full link: run `rudder pair` on this machine, as this user")
    if (newer && label === "pair") console.log(updateLogLine(newer.version, APP_VERSION))
  }
}

const scheme = tls ? "https" : "http"
console.log(`rudderd ${scheme}://${DAEMON_HOST}:${started.server.port}`)
if (tls) {
  console.log(`tls: ${tls.created ? "created" : "using"} ${tls.certPath}`)
  console.log(`fingerprint (sha256): ${tls.fingerprint}`)
} else {
  console.warn("rudderd: RUDDER_TLS=0, serving plain HTTP/WS with no certificate pin. Simulator/local dev only.")
}
if (DAEMON_HOST === "0.0.0.0" || DAEMON_HOST === "::") {
  const candidates = hostCandidates()
  const list = candidates.map((c) => `${c.address} (${c.iface}, ${c.kind})`).join(", ")
  console.log(`addresses: ${list || "none besides loopback"}; the pair link carries ${started.pairLink().hosts.join(", ")}`)
  if (tls && candidates.some((c) => c.kind === "tailscale")) {
    console.log(
      tailnet.current
        ? `tailnet: ${tailnet.current} (the phone falls back to it away from this network)`
        : "tailnet: Tailscale is up but MagicDNS did not name this machine; turn on MagicDNS so the phone can use the tailnet",
    )
  }
  if (!tls) console.warn("rudderd: plain HTTP on 0.0.0.0 exposes the session key to the network; unset RUDDER_TLS")
  // On Windows, a Public network profile or a leftover Block rule drops the phone's connection without a prompt.
  if (isWindows()) {
    const locale = process.stdout.isTTY ? terminalLocale() : "en"
    for (const line of reachabilityLines(checkReachability(process.execPath), locale)) console.warn(line)
  }
}
console.log(push ? `push: gateway ${push.gateway}` : "push: off (RUDDER_PUSH_GATEWAY=off)")
console.log(
  relayIdentity
    ? `relay: slot ${relayIdentity.slotId} via ${bases.join(", ")}${relayDirectory ? " (relay list, refreshed daily)" : ""}`
    : "relay: off (run `rudder relay on`, or set RUDDER_RELAY=on)",
)
const adapterMode = process.env.RUDDER_ADAPTER === "fake" ? "fake for every agent" : "per-agent registry"
console.log(`adapter: ${adapterMode} (set RUDDER_ADAPTER=fake for the demo adapter)`)
if (loginAfterStart) {
  // No pairing banner or window: this terminal is for the join link.
  console.log(runningLine(started.service.machine().name, terminalLocale()))
  console.log("")
  void loginInThisProcess()
    .then((code) => {
      if (code !== 0) void shutdown("login failed", 1)
    })
    .catch((error) => {
      console.error(`rudder login: ${error instanceof Error ? error.message : String(error)}`)
      void shutdown("login failed", 1)
    })
} else {
  // Started from a terminal: the owner is here, so the pairing window opens now and this terminal shows the codes phones ask for.
  if (shouldOpenWindowAtStart(process.stdout.isTTY === true)) {
    const printer = new PairEventPrinter(terminalLocale(), {})
    // Events emitted in one go (a cancel and the close that caused it) print as one batch.
    let batch: PairEvent[] = []
    started.pairLobby.events.listen((event) => {
      if (batch.push(event) > 1) return
      queueMicrotask(() => {
        const { lines } = printer.print(batch)
        batch = []
        for (const line of lines) console.log(line)
      })
    })
    started.pairWindow.open("terminal")
  }
  announcePair("pair")
}
// The server is listening and /health answers: settle what the last process left, then let the coordinator run.
let verified: Awaited<ReturnType<typeof verifyOnStart>> = { kind: "none" }
let cancelHealthy: () => void = () => {}
try {
  const rollback = runtimes ? await runtimes.peekRollback() : null
  verified = await verifyOnStart({ journal: updateJournal, state: updateStore, current: APP_VERSION, now: Date.now(), listening: true, rollback })
  // Only unlink rollback.json after verifyOnStart has durably persisted update/state.json.
  if (runtimes && rollback) await runtimes.clearRollback()
  if (verified.kind === "done") updateLog(`update: now running ${verified.to} (was ${verified.from})`)
  else if (verified.kind === "failed" && verified.reason === "rolledBack") updateLog(`update: rolled back from ${verified.from}; running ${APP_VERSION}`)
  else if (verified.kind === "failed") updateLog(`update: the last update did not take (${verified.reason}); running ${APP_VERSION}`)
} catch (error) {
  console.warn(`rudderd: update verification failed: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  // A failed verification must not leave the daemon without its update checks.
  updates.start()
}
onRelayUpgradeRequired = () => {
  void updates.checkNow()
}
// Armed even when verification threw: the marker only depends on this process staying up.
if (runtimes && launcher?.source === "current") {
  cancelHealthy = armHealthyMarker({
    store: runtimes,
    version: APP_VERSION,
    keep: async () => [APP_VERSION, await runtimes.previous(), await runtimes.current()].filter((v): v is string => Boolean(v)),
    log: updateLog,
    // Windows runs the task from a launcher copy in RUDDER_HOME\bin; bring it up to the packaged version once this runtime proved healthy.
    onHealthy:
      isWindows() && launcher.seed
        ? () => void refreshLauncherCopy({ copy: launcher.launcher, packaged: packagedLauncher(launcher.seed as string), spawn: defaultSpawn, log: updateLog })
        : undefined,
  })
}
if (verified.kind === "reapply") {
  try {
    updateLog(`update: an update to ${verified.target} was interrupted; trying again when idle`)
    await updates.resumeApply(verified.target)
  } catch (error) {
    console.warn(`rudderd: could not resume the interrupted update: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const maintenanceTimer = setInterval(() => {
  if (shuttingDown || started.service.hasActiveWork()) return
  try {
    store.runMaintenance()
  } catch (error) {
    console.warn(`rudderd: periodic maintenance failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 24 * 60 * 60_000)
maintenanceTimer.unref?.()

// Long-lived agent children (Claude per session, Codex app-server, ACP agents) go down with the daemon.
let shuttingDown = false
async function shutdown(signal: string, exitCode = 0) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`rudderd: ${signal}, stopping agents`)
  clearInterval(maintenanceTimer)
  bundledAppWatchdog.stop()
  stopTailnetWatch?.()
  stopTailnetWatch = null
  updates.stop()
  cancelHealthy()
  started.service.stopScheduler()
  started.perf.stop()
  started.processWatchdog.stop()
  relayDirectory?.stop()
  started.stopRelay()
  started.stopAccountDevices()
  started.hub.close()
  started.local?.stop()
  advertise.stop()
  started.server.stop()
  // Abort live turns first so each writes its final rows and idle status before the agents die.
  await started.service.shutdown(2000)
  await flushRelayStates()
  await Promise.allSettled(started.adapters.list().map((adapter) => adapter.dispose?.()))
  closePools()
  store.closeReadLane()
  process.exit(exitCode)
}
// Windows has no SIGUSR1 (`rudder pair` rotates the code over the local channel anyway). Ctrl+C arrives as SIGINT
// there too; Ctrl+Break is SIGBREAK and closing the console window SIGHUP, which leaves a few seconds to stop agents.
if (isWindows()) {
  process.once("SIGBREAK", () => void shutdown("SIGBREAK"))
  process.once("SIGHUP", () => void shutdown("SIGHUP"))
} else {
  process.on("SIGUSR1", () => {
    started.rotatePairing()
    announcePair("pair")
  })
}
process.once("SIGINT", () => void shutdown("SIGINT"))
process.once("SIGTERM", () => void shutdown("SIGTERM"))
