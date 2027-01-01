// The CLI's channel to the running daemon (r59 F-02 / F-03 / F-07): HTTP over a unix socket in RUDDER_HOME.
// RUDDER_HOME is 0700 and the socket 0600, so the kernel only lets this user connect; nothing about pairing or
// paired devices is reachable over TCP. Bun does not expose the peer's credentials (getpeereid), so the file
// modes are the check, and the client verifies the socket and its directory belong to it before trusting the answer.
// Windows has no owner-only unix socket: there the channel is 127.0.0.1 plus a token in an owner-only file
// (platform/token-channel.ts, the Windows notes), with the same handler and the same promise.
import type { PairEvents } from "./pair-events"
import { isPairOpener, type PairWindow } from "./pair-window"
import type { Server } from "bun"
import { chmodSync, lstatSync, type Stats, unlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { approvalRequired, writeApprovalRequired } from "./account/approval"
import { readBodyCapped } from "./body"
import { cleanDeviceName } from "./pair"
import { isWindows } from "./platform"
import { ChannelProofError, isTimeoutOrAbortError, LocalChannelError, readJsonResponse, startTokenChannel, TOKEN_FILE, tokenRequest } from "./platform/token-channel"
import { AclError, checkOwnerOnly, currentUserSid, restrictToUser } from "./platform/win32-acl"
import type { RelayLinkReport } from "./relay/link"
import type { DeviceRow, Store } from "./store"

export const LOCAL_SOCKET_FILE = "rudder.sock"

/** The unix socket, or on Windows the token channel's file; both in RUDDER_HOME. */
export function localSocketPath(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir, isWindows(platform) ? TOKEN_FILE : LOCAL_SOCKET_FILE)
}

export type LocalPairLink = { url: string; expiresAt: number; machine: string }
export type LocalDevice = {
  id: string
  name: string
  kind: string
  origin: "account" | "paired"
  createdAt: number
  lastSeenAt: number | null
  connected: boolean
  pushRegistered?: boolean
  hasLiveCard?: boolean
  pushPlatform?: string | null
}
/** What `/local/pair/self` hands the Mac app: its device key and how to reach this daemon on loopback. */
export type LocalSelfPair = { deviceId: string; sessionKey: string; port: number; fingerprint: string | null; machine: string }
/** What `GET /local/account` reports for this computer's account membership and pending offline leave state. */
export type LocalAccountStatus = {
  account?: { accountId: string; maskedEmail: string | null } | null
  localAccountId: string | null
  pendingLeaveAccountId: string | null
}

export type LocalControlOptions = {
  path: string
  store: Store
  machine: () => string
  pairLink: () => { url: string; expiresAt: number }
  rotatePairing: () => { url: string; expiresAt: number }
  /** The Mac app on this computer: a device key without the QR token (pair.ts `selfPair`). Absent: 501. */
  selfPair?: (name: string) => Omit<LocalSelfPair, "machine">
  /** True while the device with this session key has an open socket. */
  isConnected: (sessionKey: string) => boolean
  /** Deletes the device and closes its sockets with 4001; null when there is no such id. */
  revoke: (id: string) => DeviceRow | null
  /** `rudder attach` (session handoff): claim a session for a terminal Claude, and give it back. */
  attach?: (body: Record<string, unknown>) => Promise<unknown>
  attachDone?: (body: Record<string, unknown>) => unknown
  /** `rudder relay on|off` while this daemon is running. Absent in tests that never toggle the relay. */
  setRelayMode?: (mode: "on" | "off") => { mode: "on" | "off"; bases: string[] }
  relayStatus?: () => RelayStatus
  /** Running turns and owed answers, so Rudder.app restarts the service only when no turn runs. Absent: 501. */
  activity?: () => { runningTurns: number; pendingApprovals: number } & Record<string, unknown>
  updateDrainLease?: (action: "prepare" | "status" | "release", id: string) => { runningTurns: number; pendingApprovals: number } | null
  /** `rudder login`: ask for an account claim and hand back the pair link carrying it. Absent: 501. */
  /** `eventsAfter`: the pair-event seq before this login, so `rudder login` reads only its own events. */
  login?: () => Promise<{ url: string; expiresAt: number; claimId: string; eventsAfter: number }>
  /** `rudder login` Ctrl-C: abort the active claim poll (matching `claimId` when provided). Absent: 501. */
  loginCancel?: (claimId?: string) => boolean
  /** `GET /local/account`: reports verified account membership (or local-only state when `localOnly` is true). Absent: 501. */
  account?: (options?: { localOnly?: boolean }) => Promise<LocalAccountStatus>
  /** `rudder logout`: leave the account and drop the devices that connected through it; `left: false` when this computer was in none. Throws when the account service fails (nothing is deleted then). Absent: 501. */
  logout?: (options?: { local?: boolean; pendingLeaveAccountId?: string }) => Promise<{ left: boolean; revoked: number }>
  /** What happens to the pair code while a terminal watches (`pair-events.ts`). */
  events?: PairEvents
  /** `/local/pair/window`: who may pair, and until when. Absent: 501. */
  pairWindow?: PairWindow
}

/** How long one `GET /local/pair/events` waits for something to happen. */
const EVENTS_WAIT_MS = 25_000
/** A client's timeout for those polls: longer than the longest wait, or the poll is cut off mid-wait. */
export const EVENTS_REQUEST_TIMEOUT_MS = 30_000
/** Seconds a local connection may sit silent: Bun's default 10 s would cut an events poll off mid-wait. */
export const LOCAL_IDLE_TIMEOUT_S = 60

/** `GET /local/relay`: the mode, the relay list, and each node's live link. */
export type RelayStatus = { mode: "on" | "off"; bases: string[]; links: RelayLinkReport[] }

const ATTACH_STATUS: Record<string, number> = { not_found: 404, ambiguous: 409, held_elsewhere: 409, busy: 409, unsupported: 400, unknown_method: 501 }

export class DeviceMatchError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "ambiguous",
  ) {
    super(message)
  }
}

/** Accepts the full id, a unique id prefix of at least 4 characters (as `rudder devices` prints 8), or a unique name. */
export function matchDevice(devices: DeviceRow[], target: string): DeviceRow {
  const wanted = target.trim()
  if (!wanted) throw new DeviceMatchError("name or id of the device to revoke is missing", "not_found")
  const exact = devices.find((device) => device.id === wanted)
  if (exact) return exact
  const lower = wanted.toLowerCase()
  const byName = devices.filter((device) => device.name.toLowerCase() === lower)
  const byPrefix = wanted.length >= 4 ? devices.filter((device) => device.id.startsWith(lower)) : []
  const hits = [...new Set([...byName, ...byPrefix])]
  if (hits.length === 1) return hits[0]!
  if (hits.length === 0) throw new DeviceMatchError(`no paired device is named or has the id "${wanted}"`, "not_found")
  const list = hits.map((device) => `${device.id.slice(0, 8)} (${cleanDeviceName(device.name, "unnamed")})`).join(", ")
  throw new DeviceMatchError(`"${wanted}" matches ${hits.length} devices: ${list}; use the id`, "ambiguous")
}

export function describeDevices(store: Store, isConnected: (key: string) => boolean = () => false): LocalDevice[] {
  const liveCardKeys = new Set(store.listLiveCards().map((card) => card.device_key))
  return store.listDevices().map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind ?? "phone",
    origin: row.account_member_id != null ? "account" : "paired",
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at ?? null,
    connected: isConnected(row.session_key),
    pushRegistered: Boolean(row.push_token),
    hasLiveCard: liveCardKeys.has(row.session_key),
    pushPlatform: row.push_platform ?? null,
  }))
}

/**
 * True when a daemon is accepting on this unix socket. A missing file, a refused connection (a socket left by a
 * killed daemon) or no answer within 300 ms is false. Windows has no unix socket to probe: the port bind is the guard.
 */
export async function socketIsLive(path: string): Promise<boolean> {
  if (isWindows()) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    const connect = Bun.connect({ unix: path, socket: { data() {}, open() {}, error() {} } }).then(
      (socket) => {
        socket.end()
        return !timedOut
      },
      () => false,
    )
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve(false)
      }, 300)
      timer.unref?.()
    })
    return await Promise.race([connect, timeout])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export class DaemonAlreadyRunningError extends Error {}

/** Startup guard: a second daemon on one RUDDER_HOME would delete the first one's socket as "stale". */
export async function refuseIfDaemonRunning(dataDir: string): Promise<void> {
  const path = localSocketPath(dataDir)
  if (await socketIsLive(path)) {
    throw new DaemonAlreadyRunningError(`rudder is already running for ${dataDir} (socket ${path}). Stop it first, or use \`rudder status\`.`)
  }
}

/** Removes a dead socket left by a crashed daemon; anything else at the path is an error, never deleted. */
function clearStaleSocket(path: string) {
  let stat: Stats
  try {
    stat = lstatSync(path) // hotpath-lint: allow(no-sync-fs-hotpath) startup-only stale socket cleanup before serving
  } catch {
    return
  }
  if (!stat.isSocket()) throw new Error(`${path} exists and is not a socket; move it away so rudder can listen there`)
  unlinkSync(path) // hotpath-lint: allow(no-sync-fs-hotpath) startup-only stale socket cleanup before serving
}

async function readOptionalJsonObject(request: Request): Promise<Record<string, unknown> | Response> {
  const text = await readBodyCapped(request, 4096).catch(() => undefined)
  if (text === undefined) return Response.json({ error: "request too large" }, { status: 413 })
  if (text.trim().length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400 })
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return Response.json({ error: "body must be a JSON object" }, { status: 400 })
  }
  return parsed as Record<string, unknown>
}

function localHandler(options: LocalControlOptions): (request: Request) => Promise<Response> {
  const { store } = options
  return async (request) => {
    const url = new URL(request.url)
    const link = (made: { url: string; expiresAt: number }): LocalPairLink => ({ ...made, machine: options.machine() })
    if (url.pathname === "/local/activity" && request.method === "GET") {
      return options.activity ? Response.json(options.activity()) : new Response("no activity source", { status: 501 })
    }
    const drainAction = url.pathname.slice("/local/drain/".length)
    if (request.method === "POST" && url.pathname.startsWith("/local/drain/")
      && (drainAction === "prepare" || drainAction === "status" || drainAction === "release")) {
      if (!options.updateDrainLease) return new Response(null, { status: 501 })
      const text = await readBodyCapped(request, 4096).catch(() => undefined)
      if (text === undefined) return Response.json({ error: "request too large" }, { status: 413 })
      let id: unknown
      try {
        id = JSON.parse(text)?.id
      } catch {
        return Response.json({ error: "body must be JSON" }, { status: 400 })
      }
      if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
        return Response.json({ error: "invalid drain lease id" }, { status: 400 })
      }
      const activity = options.updateDrainLease(drainAction, id.toLowerCase())
      return activity ? Response.json(activity) : Response.json({ error: "drain lease unavailable" }, { status: 409 })
    }
    if (url.pathname === "/local/pair" && request.method === "GET") return Response.json(link(options.pairLink()))
    // `rudder pair`: invalidate the current code and hand back the new one.
    if (url.pathname === "/local/pair" && request.method === "POST") return Response.json(link(options.rotatePairing()))
    if (url.pathname === "/local/login" && request.method === "POST") {
      if (!options.login) return Response.json({ error: "this rudder has no account service configured" }, { status: 501 })
      try {
        return Response.json({ ...(await options.login()), machine: options.machine() })
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502 })
      }
    }
    if (url.pathname === "/local/login/cancel" && request.method === "POST") {
      if (!options.loginCancel) return Response.json({ error: "this rudder has no account service configured" }, { status: 501 })
      const body = await readOptionalJsonObject(request)
      if (body instanceof Response) return body
      if (body.claimId !== undefined && typeof body.claimId !== "string") {
        return Response.json({ error: "claimId must be a string" }, { status: 400 })
      }
      return Response.json({ cancelled: options.loginCancel(body.claimId) })
    }
    if (url.pathname === "/local/account" && request.method === "GET") {
      if (!options.account) return Response.json({ error: "this rudder has no account service configured" }, { status: 501 })
      const localOnly = url.searchParams.get("source") === "local"
      try {
        return Response.json(await options.account(localOnly ? { localOnly: true } : undefined))
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502 })
      }
    }
    if (url.pathname === "/local/logout" && request.method === "POST") {
      if (!options.logout) return Response.json({ error: "this rudder has no account service configured" }, { status: 501 })
      const body = await readOptionalJsonObject(request)
      if (body instanceof Response) return body
      if (body.local !== undefined && typeof body.local !== "boolean") {
        return Response.json({ error: "local must be a boolean" }, { status: 400 })
      }
      if (body.pendingLeaveAccountId !== undefined && typeof body.pendingLeaveAccountId !== "string") {
        return Response.json({ error: "pendingLeaveAccountId must be a string" }, { status: 400 })
      }
      const pendingLeaveAccountId = typeof body.pendingLeaveAccountId === "string" && body.pendingLeaveAccountId.length > 0
        ? body.pendingLeaveAccountId
        : undefined
      try {
        return Response.json(await options.logout({
          local: body.local === true,
          ...(pendingLeaveAccountId !== undefined ? { pendingLeaveAccountId } : {}),
        }))
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502 })
      }
    }
    if (url.pathname === "/local/approval" && request.method === "GET") {
      return Response.json({ required: approvalRequired(store) })
    }
    if (url.pathname === "/local/approval" && request.method === "POST") {
      const text = await readBodyCapped(request, 4096).catch(() => undefined)
      if (text === undefined) return Response.json({ error: "request too large" }, { status: 413 })
      let parsed: unknown
      try {
        parsed = JSON.parse(text || "{}")
      } catch {
        return Response.json({ error: "body must be JSON" }, { status: 400 })
      }
      const required = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as { required?: unknown }).required : undefined
      if (typeof required !== "boolean") return Response.json({ error: "required must be true or false" }, { status: 400 })
      writeApprovalRequired(store, required)
      console.log(`rudderd: device approval ${required ? "required" : "off"} (local control)`)
      return Response.json({ required })
    }
    if (url.pathname === "/local/pair/window" && (request.method === "GET" || request.method === "POST")) {
      const window = options.pairWindow
      if (!window) return Response.json({ error: "pairing window is not available" }, { status: 501 })
      if (request.method === "GET") return Response.json(window.state())
      const text = await readBodyCapped(request, 4096).catch(() => undefined)
      if (text === undefined) return Response.json({ error: "request too large" }, { status: 413 })
      let body: { open?: unknown; opener?: unknown; fresh?: unknown }
      try {
        body = JSON.parse(text || "{}") as typeof body
      } catch {
        return Response.json({ error: "body must be JSON" }, { status: 400 })
      }
      if (body.open === false) {
        window.close("manual")
        return Response.json(window.state())
      }
      if (!isPairOpener(body.opener)) return Response.json({ error: "opener must be terminal, menubar or onboarding" }, { status: 400 })
      if (body.fresh !== undefined && typeof body.fresh !== "boolean") return Response.json({ error: "fresh must be a boolean" }, { status: 400 })
      return Response.json(window.open(body.opener, { fresh: body.fresh === true }))
    }
    if (url.pathname === "/local/pair/events" && request.method === "GET") {
      if (!options.events) return Response.json({ events: [], latest: 0 })
      const after = Number(url.searchParams.get("after") ?? options.events.latest)
      const wait = url.searchParams.has("wait") ? Math.min(Number(url.searchParams.get("wait")), EVENTS_WAIT_MS) : EVENTS_WAIT_MS
      const events = await options.events.wait(Number.isFinite(after) ? after : options.events.latest, Number.isFinite(wait) ? wait : EVENTS_WAIT_MS)
      return Response.json({ events, latest: options.events.latest })
    }
    if (url.pathname === "/local/pair/self" && request.method === "POST") {
      const text = await readBodyCapped(request, 4096).catch(() => undefined)
      if (text === undefined) return Response.json({ error: "request too large" }, { status: 413 })
      let name = ""
      try {
        const parsed = JSON.parse(text || "{}") as { name?: unknown }
        if (typeof parsed.name === "string") name = parsed.name
      } catch {
        return Response.json({ error: "body must be JSON" }, { status: 400 })
      }
      if (!options.selfPair) return Response.json({ error: "self pairing is not available" }, { status: 501 })
      const paired: LocalSelfPair = { ...options.selfPair(name), machine: options.machine() }
      return Response.json(paired)
    }
    if (url.pathname === "/local/relay" && request.method === "GET") {
      return Response.json(options.relayStatus?.() ?? { mode: "off", bases: [], links: [] })
    }
    if (url.pathname === "/local/relay" && request.method === "POST") {
      const text = await readBodyCapped(request, 4096).catch(() => undefined)
      if (text === undefined) return Response.json({ error: "request too large" }, { status: 413 })
      const body = (() => {
        try {
          return JSON.parse(text) as { mode?: unknown }
        } catch {
          return {}
        }
      })()
      if (body.mode !== "on" && body.mode !== "off") return Response.json({ error: "mode must be on or off" }, { status: 400 })
      if (!options.setRelayMode) return Response.json({ error: "relay control is not available" }, { status: 501 })
      return Response.json(options.setRelayMode(body.mode))
    }
    if (url.pathname === "/local/devices" && request.method === "GET") {
      return Response.json({ machine: options.machine(), devices: describeDevices(store, options.isConnected) })
    }
    if (url.pathname === "/local/pushes" && request.method === "GET") {
      const rawParam = url.searchParams.get("limit")
      const rawLimit = rawParam === null || rawParam.trim() === "" ? 30 : Number(rawParam)
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 30
      return Response.json({
        machine: options.machine(),
        entries: store.notificationAudit.listRecent(limit),
        duplicates: store.notificationAudit.listDuplicateAudibles(limit),
      })
    }
    if (url.pathname === "/local/devices/revoke" && request.method === "POST") {
      const text = await readBodyCapped(request, 4096).catch(() => undefined)
      if (text === undefined) return Response.json({ error: "request too large" }, { status: 413 })
      const body = (() => {
        try {
          return JSON.parse(text) as { target?: unknown }
        } catch {
          return {}
        }
      })()
      try {
        const device = matchDevice(store.listDevices(), String(body.target ?? ""))
        options.revoke(device.id)
        console.log(`rudderd: device ${JSON.stringify(cleanDeviceName(device.name, "unnamed"))} revoked from this computer (rudder devices revoke)`)
        return Response.json({ device: { id: device.id, name: device.name } })
      } catch (error) {
        if (!(error instanceof DeviceMatchError)) throw error
        return Response.json({ error: error.message, code: error.code }, { status: error.code === "ambiguous" ? 409 : 404 })
      }
    }
    if ((url.pathname === "/local/attach" || url.pathname === "/local/attach/done") && request.method === "POST") {
      const text = await readBodyCapped(request, 4096).catch(() => undefined)
      if (text === undefined) return Response.json({ error: "request too large" }, { status: 413 })
      let body: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(text)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
      } catch {
        // An empty body is the same as {}.
      }
      const run = url.pathname === "/local/attach" ? options.attach : options.attachDone
      if (!run) return Response.json({ error: "session handoff is not available", code: "unknown_method" }, { status: 501 })
      try {
        return Response.json(await run(body))
      } catch (error) {
        const code = (error as { code?: string }).code ?? "failed"
        const message = error instanceof Error ? error.message : String(error)
        return Response.json({ error: message, code }, { status: ATTACH_STATUS[code] ?? 500 })
      }
    }
    return new Response("not found", { status: 404 })
  }
}

export function startLocalControl(options: LocalControlOptions): { path: string; server: Server<undefined>; stop: () => void } {
  const { path } = options
  if (isWindows()) {
    const userSid = currentUserSid()
    return startTokenChannel({ path, handle: localHandler(options), idleTimeoutS: LOCAL_IDLE_TIMEOUT_S, protect: (file) => restrictToUser(file, { directory: false, userSid }) })
  }
  clearStaleSocket(path)
  // Created owner-only from the start (no window at the default umask), then pinned to 0600 in case the umask is odd.
  const umask = process.umask(0o077)
  let server: Server<undefined>
  try {
    // bun-types lists idleTimeout for host:port only; the runtime applies it to unix sockets too (local-live.test.ts).
    const idle: object = { idleTimeout: LOCAL_IDLE_TIMEOUT_S }
    server = Bun.serve<undefined, never>({ unix: path, fetch: localHandler(options), ...idle })
  } finally {
    process.umask(umask)
  }
  chmodSync(path, 0o600) // hotpath-lint: allow(no-sync-fs-hotpath) startup-only socket permission pin
  return {
    path,
    server,
    stop: () => {
      server.stop(true)
      try {
        unlinkSync(path) // hotpath-lint: allow(no-sync-fs-hotpath) shutdown-only socket cleanup
      } catch {
        // Already gone.
      }
    },
  }
}

export { LocalChannelError }

/**
 * Refuses a socket (or its directory) that another user owns or could have replaced: with `rudder` down, nobody else
 * gets to answer `rudder pair` with their own QR code. Returns false when there is no socket.
 */
export function checkLocalSocket(path: string, uid = process.getuid?.() ?? 0): boolean {
  const dir = dirname(path)
  let dirStat: Stats
  try {
    dirStat = lstatSync(dir) // hotpath-lint: allow(no-sync-fs-hotpath) CLI-client local socket ownership check
  } catch {
    return false
  }
  if (!dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077) !== 0) {
    throw new LocalChannelError(`refusing ${dir}: it must be a directory, must belong to you (uid ${uid}) and not be writable by others or group/world accessible`)
  }
  let stat: Stats
  try {
    stat = lstatSync(path) // hotpath-lint: allow(no-sync-fs-hotpath) CLI-client local socket ownership check
  } catch {
    return false
  }
  if (!stat.isSocket() || stat.uid !== uid) {
    throw new LocalChannelError(`refusing ${path}: it is not a socket owned by you (uid ${uid})`)
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new LocalChannelError(`refusing ${path}: socket must be owner-only (0600)`)
  }
  return true
}

export type LocalAnswer = { status: number; body: unknown }

/** One request to the daemon on `path`; null when no daemon listens there (no socket, or a dead one). */
export async function localRequest(
  path: string,
  method: "GET" | "POST",
  route: string,
  body?: unknown,
  timeoutMs = 3000,
): Promise<LocalAnswer | null> {
  if (isWindows()) return windowsRequest(path, method, route, body, timeoutMs)
  if (!checkLocalSocket(path)) return null
  const payload = body === undefined ? undefined : JSON.stringify(body)
  let response: Response
  try {
    response = await fetch(`http://rudder${route}`, {
      unix: path,
      method,
      headers: payload === undefined ? undefined : { "content-type": "application/json" },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (isTimeoutOrAbortError(error)) {
      throw new LocalChannelError(`rudder timed out on ${method} ${route} after ${timeoutMs} ms`, { cause: error })
    }
    // Refused or reset: the socket file outlived its daemon.
    return null
  }
  return { status: response.status, body: await readJsonResponse(response, method, route, timeoutMs) }
}

/**
 * Windows: the file and RUDDER_HOME must be readable and writable by this user only (the counterpart of the socket's
 * uid check), then the token channel's own proof tells this user's daemon from anything else on the port.
 */
async function windowsRequest(
  path: string,
  method: "GET" | "POST",
  route: string,
  body: unknown,
  timeoutMs: number,
): Promise<LocalAnswer | null> {
  try {
    lstatSync(path) // hotpath-lint: allow(no-sync-fs-hotpath) CLI-client Windows token file presence check
  } catch {
    return null
  }
  try {
    const userSid = currentUserSid()
    checkOwnerOnly(dirname(path), userSid)
    checkOwnerOnly(path, userSid)
    return await tokenRequest(path, method, route, body, timeoutMs)
  } catch (error) {
    if (error instanceof AclError || error instanceof ChannelProofError) throw new LocalChannelError(error.message)
    throw error
  }
}
