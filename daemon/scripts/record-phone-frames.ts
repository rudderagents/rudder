/**
 * Capture HTTPS and WebSocket replies from a real daemon, using only its fake adapter.
 * Usage: bun rudderd/scripts/record-phone-frames.ts --daemon <source-dir> --out <fixture-dir>
 */
import { createHash, X509Certificate } from "node:crypto"
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import type { Frame } from "../src/protocol"

type JSONBody = Record<string, unknown>
type HTTPFrame = { method: string; path: string; status: number; body: JSONBody }
type Daemon = { origin: string; cert: string; socket: string }
type Phone = {
  frame: (match: (frame: Frame) => boolean, description: string) => Promise<Frame>
  invoke: (id: string, method: string, params?: JSONBody) => Promise<Frame>
  frames: Frame[]
}

const bind = "127.0.0.1"
const fixtureHost = "127.0.0.1:7749"
const fixtureHome = "/home/rudder"
const fixtureWorkspace = fixtureHome + "/workspace"
const fixtureDate = 1767225600000
const fixtureSessionKey = "0".repeat(64)
const features = ["sync", "chain"]
const timeoutMs = 10_000
const { values } = parseArgs({ options: { daemon: { type: "string" }, out: { type: "string" } } })
if (!values.daemon || !values.out) throw new Error("Usage: --daemon <source-dir> --out <fixture-dir>")

const entrypoint = resolve(values.daemon, "src/main.ts")
const out = resolve(values.out)
const scratch = mkdtempSync(join(tmpdir(), "phone-frames-"))
const recordings = new Map<string, (Frame | HTTPFrame)[]>()
const replacements = new Map<string, string>([[hostname(), "rudder-fixture"]])
let active: Bun.Subprocess | undefined
let nextId = 1

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.once(signal, async () => {
    const child = active
    child?.kill("SIGKILL")
    await child?.exited
    rmSync(scratch, { recursive: true, force: true })
    process.exit(code)
  })
}

function check(condition: unknown, description: string): asserts condition {
  if (!condition) throw new Error(description)
}

async function until<T>(description: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const result = await read()
    if (result !== undefined) return result
    check(Date.now() < deadline, "Timed out waiting for " + description)
    await Bun.sleep(10)
  }
}

function capture(name: string, ...frames: (Frame | HTTPFrame)[]) {
  check(!recordings.has(name), "Duplicate recording " + name)
  recordings.set(name, frames)
}

async function withDaemon<T>(phase: string, home: string, run: (daemon: Daemon) => Promise<T>): Promise<T> {
  const dataDir = join(home, "data")
  const workspace = join(home, "workspace")
  mkdirSync(workspace, { recursive: true, mode: 0o700 })
  replacements.set(home, fixtureHome)
  replacements.set(workspace, fixtureWorkspace)
  const logPath = join(scratch, phase + ".log")
  const logFD = openSync(logPath, "w", 0o600)
  const log = Bun.file(logPath)
  try {
    active = Bun.spawn([process.execPath, "--no-env-file", entrypoint], {
      cwd: workspace,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin",
        TMPDIR: home,
        ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
        RUDDER_HOME: dataDir,
        RUDDER_WORKSPACE: workspace,
        RUDDER_ADAPTER: "fake",
        RUDDER_HOST: bind,
        RUDDER_PORT: "0",
        RUDDER_TLS: "1",
        RUDDER_ACCOUNT_API: "http://127.0.0.1:1",
        RUDDER_BLOB_API: "http://127.0.0.1:1",
        RUDDER_PUSH_GATEWAY: "off",
        RUDDER_RELAY: "off",
        RUDDER_UPDATE_CHECK: "off",
      },
      stdin: "ignore",
      stdout: logFD,
      stderr: logFD,
    })
    const child = active
    const origin = await until(phase + " TLS listener", async () => {
      check(child.exitCode === null, "Daemon exited during " + phase)
      return /^rudderd (https:\/\/127\.0\.0\.1:[1-9]\d*)$/m.exec(await log.text())?.[1]
    })
    replacements.set(new URL(origin).host, fixtureHost)
    const cert = await Bun.file(join(dataDir, "rudderd-cert.pem")).text()
    return await run({ origin, cert, socket: join(dataDir, "rudder.sock") })
  } catch (error) {
    console.error(phase + " daemon output:\n" + (await log.text()).split("\n").slice(-18).join("\n"))
    throw error
  } finally {
    const child = active
    if (child) {
      child.kill("SIGTERM")
      const deadline = setTimeout(() => child.kill("SIGKILL"), 4000)
      try {
        await child.exited
      } finally {
        clearTimeout(deadline)
        active = undefined
      }
    }
    closeSync(logFD)
  }
}

async function http(daemon: Daemon, path: string, options: { method: string; body?: string }): Promise<HTTPFrame> {
  const response = await fetch(daemon.origin + path, {
    ...options,
    ...(options.body === undefined ? {} : { headers: { "Content-Type": "application/json" } }),
    redirect: "error",
    tls: { ca: daemon.cert },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = objectBody(await response.json(), path)
  return { path, method: options.method, status: response.status, body }
}

async function pair(daemon: Daemon): Promise<HTTPFrame & { body: { deviceId: string; sessionKey: string } }> {
  const local = await fetch("http://localhost/local/pair", {
    unix: daemon.socket,
    signal: AbortSignal.timeout(timeoutMs),
  })
  check(local.ok, "Could not read pairing link from the isolated owner socket")
  const { url } = await local.json() as { url: string }
  const link = new URL(url)
  const token = link.searchParams.get("token")
  const pin = createHash("sha256").update(new X509Certificate(daemon.cert).raw).digest("hex")
  check(token && /^[0-9a-f]{32}$/.test(token), "Invalid live pairing token")
  check(link.searchParams.get("fp") === pin, "Pair link does not pin the daemon certificate")
  const response = await http(daemon, "/v1/pair", {
    method: "POST",
    body: JSON.stringify({ token, name: "Contract Phone" }),
  })
  const { deviceId, sessionKey } = response.body
  check(response.status === 200 && typeof deviceId === "string" && typeof sessionKey === "string" && /^[0-9a-f]{64}$/.test(sessionKey),
    "Pair request did not return a device and session key")
  replacements.set(sessionKey, fixtureSessionKey)
  return { ...response, body: { ...response.body, deviceId, sessionKey } }
}

async function withPhone<T>(daemon: Daemon, key: string, run: (phone: Phone) => Promise<T>): Promise<T> {
  const socket = new WebSocket(daemon.origin.replace("https:", "wss:") + "/v1/ws", {
    tls: { ca: daemon.cert },
    headers: { Authorization: "Bearer " + key, "X-Rudder-Chunks": "1" },
  })
  const frames: Frame[] = []
  let failure: string | undefined
  socket.addEventListener("error", (event) => {
    failure = "message" in event && typeof event.message === "string" ? event.message : "WebSocket transport error"
  })
  socket.addEventListener("close", (event) => { failure = "WebSocket closed with code " + event.code })
  socket.addEventListener("message", (event) => {
    try {
      check(typeof event.data === "string", "Expected a text frame")
      const frame = JSON.parse(event.data) as Frame
      check(frame.v === 1 && typeof frame.id === "string", "Malformed WebSocket frame")
      frames.push(frame)
    } catch (error) {
      failure = String(error)
    }
  })

  try {
    await until("WebSocket open", () => {
      check(!failure, failure ?? "WebSocket open failed")
      return socket.readyState === WebSocket.OPEN ? true : undefined
    })
    const frame: Phone["frame"] = (match, description) => until(description, () => {
      check(!failure, failure ?? description)
      return frames.find(match)
    })
    const invoke: Phone["invoke"] = async (id, method, params = {}) => {
      socket.send(JSON.stringify({ v: 1, id, type: "invoke", method, params }))
      return frame((reply) => reply.id === id && (reply.type === "result" || reply.type === "error"), id)
    }
    return await run({ frame, invoke, frames })
  } finally {
    if (socket.readyState !== WebSocket.CLOSED) socket.close()
  }
}

function objectBody(value: unknown, label: string): JSONBody {
  check(value && typeof value === "object" && !Array.isArray(value), "Expected JSON object in " + label)
  return value as JSONBody
}

function payload(frame: Frame, type: "result" | "payload"): JSONBody {
  return objectBody(frame[type], type + " of " + (frame.name ?? frame.id))
}

function integer(value: unknown, label: string): number {
  check(typeof value === "number" && Number.isSafeInteger(value), "Expected integer " + label)
  return value
}

function normalize(value: unknown): unknown {
  if (typeof value === "string") {
    const replaced = replacements.get(value)
    if (replaced !== undefined) return replaced
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
      const normalized = "00000000-0000-4000-8000-" + String(nextId++).padStart(12, "0")
      replacements.set(value, normalized)
      return normalized
    }
  }
  if (typeof value === "number" && value >= 1e12 && value < 1e13) return fixtureDate
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalize(entry)]))
  }
  return value
}

const originalHome = join(scratch, "original")
const clearedHome = join(scratch, "cleared")
try {
  const { version, key, lastEventId, sinceVersion } = await withDaemon("initial", originalHome, async (daemon) => {
    const health = await http(daemon, "/health", { method: "GET" })
    const { version } = health.body
    check(health.status === 200 && health.body.ok === true && health.body.protocol === 1 && typeof version === "string",
      "Unexpected health reply")
    capture("health", health)
    const paired = await pair(daemon)
    capture("pair", paired)
    const key = paired.body.sessionKey
    const { cursor, end, sinceVersion } = await withPhone(daemon, key, async (phone) => {
      const hello = await phone.invoke("hello-fresh", "hello", { features })
      const state = payload(hello, "result")
      check(state.mode === "fake" && state.version === version && state.resync === false, "Expected a fresh fake-engine hello")
      capture("hello-fresh", hello)

      const create = await phone.invoke("create-discarded", "session.create", { title: "Discarded session" })
      const discardedId = objectBody(payload(create, "result").session, "created session").id
      check(typeof discardedId === "string", "Expected a newly created session")
      const priorMachine = await phone.frame((frame) => frame.name === "machine.upsert", "the first machine event")
      const cursor = integer(priorMachine.eventId, "prior event cursor")
      const full = await phone.invoke("session-list-full", "session.list")
      const baseline = integer(payload(full, "result").version, "full session-list version")
      capture("session-list-full", full)

      const kept = await phone.invoke("create-kept", "session.create", { title: "Kept session" })
      const keptId = objectBody(payload(kept, "result").session, "created session").id
      check(typeof keptId === "string", "Expected a second newly created session")
      const upsert = await phone.frame((frame) => frame.name === "session.upsert" && payload(frame, "payload").id === keptId, "session upsert")
      capture("session-upsert", upsert)

      const deleted = await phone.invoke("delete-discarded", "session.delete", { id: discardedId })
      payload(deleted, "result")
      const removed = await phone.frame((frame) => frame.name === "session.removed" && payload(frame, "payload").id === discardedId, "session removal")
      capture("session-removed", removed)

      const delta = await phone.invoke("session-list-delta", "session.list", { sinceVersion: baseline })
      const deltaBody = payload(delta, "result")
      const sinceVersion = integer(deltaBody.version, "delta session-list version")
      check(sinceVersion > baseline && Array.isArray(deltaBody.sessions) && Array.isArray(deltaBody.deleted) &&
        deltaBody.sessions.some((row) => objectBody(row, "delta session").id === keptId) && deltaBody.deleted.includes(discardedId),
      "Delta did not include the changed and deleted sessions")
      capture("session-list-delta", delta)

      const invalid = await phone.invoke("error-invalid", "session.list", { sinceVersion: -1 })
      check(invalid.error?.code === "invalid", "Expected an invalid cursor error")
      capture("error-invalid", invalid)
      return { cursor, end: integer(removed.eventId, "removal event cursor"), sinceVersion }
    })
    const lastEventId = await withPhone(daemon, key, async (phone) => {
      const hello = await phone.invoke("hello-resume", "hello", { features, lastEventId: cursor })
      const { resync, eventId } = payload(hello, "result")
      check(resync === false && eventId === end, "Expected a resumable event cursor at the recorded removal")
      const removed = await phone.frame((frame) => frame.eventId === end && frame.name === "session.removed", "replayed session removal")
      const replay = phone.frames.slice(phone.frames.indexOf(hello) + 1, phone.frames.indexOf(removed) + 1)
      check(replay.some((frame) => frame.name === "session.upsert"), "Resume did not replay the session upsert")
      capture("hello-resume", hello, ...replay)
      return integer(eventId, "resumed event cursor")
    })
    return { version, key, lastEventId, sinceVersion }
  })

  await withDaemon("restarted", originalHome, (daemon) => withPhone(daemon, key, async (phone) => {
    const hello = await phone.invoke("hello-resync", "hello", { features, lastEventId })
    const body = payload(hello, "result")
    check(body.resync === true && integer(body.eventId, "restart event cursor") > lastEventId, "Restart did not force event resync")
    capture("hello-resync", hello)
  }))

  await withDaemon("cleared-store", clearedHome, async (daemon) => {
    const paired = await pair(daemon)
    await withPhone(daemon, paired.body.sessionKey, async (phone) => {
      const hello = await phone.invoke("hello-cleared-store", "hello", { features })
      check(payload(hello, "result").mode === "fake", "Expected a fake engine on the cleared store")
      const reset = await phone.invoke("session-list-reset", "session.list", { sinceVersion })
      const body = payload(reset, "result")
      check(body.reset === true && integer(body.version, "new store version") < sinceVersion, "Cleared store did not reset the session list")
      capture("session-list-reset", reset)
    })
  })

  for (const [name, frames] of recordings) {
    const json = JSON.stringify({ direction: "out", frames: normalize(frames) }, null, 2) + "\n"
    await Bun.write(join(out, name + ".json"), json, { createPath: true })
  }
  console.log(`Recorded ${recordings.size} fixtures from rudderd ${version} over loopback TLS (live, restarted, cleared store)`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
