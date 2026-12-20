// Real-CLI acceptance harness: a temporary rudderd with the live (or fake) registry, paired over WebSocket like the
// phone. Checks drive it through `Client` only, so a row passes for the same reasons it would on the phone.
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Frame } from "../../src/protocol"

export type Json = Record<string, unknown>
export const obj = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {})

export type Row = `R${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18}`
export type Status = "pass" | "fail" | "na" | "blocked" | "inconclusive"
export type Outcome = { row: Row; status: Status; detail: string; evidence?: string }

const VENDOR_BLOCK = /quota|exhausted|rate.?limit|not eligible|unauthori[sz]ed|\b401\b|\b403\b|log ?in|sign ?in|credits?/i
/** A vendor refusing the account (quota, plan, region, login): the row is blocked, not failed. */
export function isVendorBlock(message: string): boolean {
  return VENDOR_BLOCK.test(message)
}

export class VendorBlock extends Error {}

export async function waitFor<T>(name: string, read: () => T | undefined, timeout = 120_000): Promise<T> {
  const deadline = Date.now() + timeout
  do {
    const value = read()
    if (value !== undefined) return value
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error(`${name} timed out after ${timeout} ms`)
}

export type Client = Awaited<ReturnType<typeof connectOnce>>

// rudderd reads its workspace root once at import, so every run in this process lives under one parent.
const PARENT = (() => {
  mkdirSync(join(tmpdir(), "rudder-accept"), { recursive: true })
  return realpathSync(join(tmpdir(), "rudder-accept"))
})()
process.env.RUDDER_WORKSPACE = PARENT

async function connectOnce(agent: string, root: string, cwd: string, mode: string | undefined) {
  const { createAdapterRegistry } = await import("../../src/adapter")
  const { invokeFrame } = await import("../../src/protocol")
  const { startServer } = await import("../../src/server")
  const { Store } = await import("../../src/store")
  const adapter = createAdapterRegistry(mode).get(agent)
  if (!adapter) throw new Error(`Unknown agent ${agent}`)
  const registry = { get: (id: string) => (id === agent ? adapter : undefined), list: () => [adapter] }
  const store = new Store(join(root, "rudder.sqlite"))
  const started = startServer({ store, adapter: registry, host: "127.0.0.1", port: 0, workspaceRoot: cwd })
  let socket: WebSocket | undefined
  const close = async () => {
    socket?.close()
    started.server.stop(true)
    await started.service.shutdown()
    await adapter.dispose?.()
    store.db.close()
  }
  try {
    const address = `127.0.0.1:${started.server.port}`
    const paired = await fetch(`http://${address}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: started.pairLink().token, name: "Acceptance" }),
      signal: AbortSignal.timeout(5000),
    })
    const sessionKey = obj(await paired.json()).sessionKey
    if (typeof sessionKey !== "string") throw new Error(`pairing failed (${paired.status})`)
    const ws = new WebSocket(`ws://${address}/v1/ws`, { headers: { authorization: `Bearer ${sessionKey}` } } as never)
    socket = ws
    const frames: Frame[] = []
    ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as Frame))
    await waitFor("socket", () => (ws.readyState === WebSocket.OPEN ? true : undefined), 5000)
    const call = async (method: string, params: Json = {}) => {
      const id = crypto.randomUUID()
      ws.send(JSON.stringify(invokeFrame(id, method, params)))
      const reply = await waitFor(method, () => frames.find((frame) => frame.id === id))
      if (reply.type !== "result") throw new Error(`${method}: ${reply.error?.code} ${reply.error?.message}`)
      return obj(reply.result)
    }
    await call("hello", {})
    /** `POST /v1/sessions/:id/attachments` like the phone; returns the attachment id for `message.send`. */
    const upload = async (sessionId: string, name: string, bytes: Uint8Array) => {
      const response = await fetch(`http://${address}/v1/sessions/${sessionId}/attachments?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { authorization: `Bearer ${sessionKey}` },
        body: bytes,
      })
      const body = obj(await response.json())
      const id = obj(body.attachment).id
      if (typeof id !== "string") throw new Error(`upload failed (${response.status}): ${JSON.stringify(body).slice(0, 160)}`)
      return id
    }
    return { agent, store, frames, call, close, upload, settled: (id: string) => started.service.turnSettled(id) }
  } catch (error) {
    await close()
    throw error
  }
}

/** One agent's run: a work folder, a daemon that can be restarted on the same database. */
export async function openRun(agent: string, mode?: string) {
  const root = realpathSync(mkdtempSync(join(PARENT, `${agent}-`)))
  const cwd = join(root, "work")
  mkdirSync(cwd)
  let client = await connectOnce(agent, root, cwd, mode)
  return {
    root,
    cwd,
    get client() {
      return client
    },
    async restartDaemon() {
      await client.close()
      client = await connectOnce(agent, root, cwd, mode)
      return client
    },
    close: () => client.close(),
  }
}

export type Run = Awaited<ReturnType<typeof openRun>>

const own = (frame: Frame, sessionId: string) => obj(frame.payload).sessionId === sessionId
const phaseOf = (frame: Frame) => String(obj(obj(frame.payload).turn).phase)
export const isTerminal = (frame: Frame, sessionId: string) =>
  frame.name === "turn.state" && own(frame, sessionId) && ["done", "failed", "interrupted"].includes(phaseOf(frame))

export type TurnResult = { phase: string; reply: string; error?: string; start: number }

/** Sends a prompt and waits for its terminal phase. */
export async function turn(client: Client, sessionId: string, text: string, extra: Json = {}, timeout = 240_000): Promise<TurnResult> {
  const started = await startTurn(client, sessionId, text, extra)
  return started.end(timeout)
}

/** Starts a turn without waiting; returns a waiter for its end. Approval and question checks answer live. */
export async function startTurn(client: Client, sessionId: string, text: string, extra: Json = {}) {
  const start = client.frames.length
  const before = new Set(client.store.listMessages(sessionId).map((row) => row.id))
  await client.call("message.send", { sessionId, text, clientMessageId: crypto.randomUUID(), ...extra })
  const next = (predicate: (frame: Frame) => boolean, timeout = 240_000) =>
    waitFor("frame", () => client.frames.slice(start).find((frame) => own(frame, sessionId) && predicate(frame)), timeout)
  const end = async (timeout = 240_000): Promise<TurnResult> => {
    const frame = await waitFor("terminal phase", () => client.frames.slice(start).find((item) => isTerminal(item, sessionId)), timeout)
    await client.settled(sessionId)
    const rows = client.store.listMessages(sessionId).filter((row) => !before.has(row.id))
    const reply = rows.filter((row) => row.role === "assistant" && row.kind === "text").map((row) => row.text).join("")
    const error = rows.filter((row) => row.kind === "error").map((row) => row.text).at(-1)
    if (error && isVendorBlock(error)) throw new VendorBlock(error)
    return { phase: phaseOf(frame), reply, ...(error ? { error } : {}), start }
  }
  const terminal = () => client.frames.slice(start).find((item) => isTerminal(item, sessionId))
  return { start, next, end, terminal }
}

export async function createSession(client: Client, cwd: string, permissionMode = "ask", extra: Json = {}): Promise<string> {
  const result = await client.call("session.create", { agent: client.agent, cwd, title: "Acceptance", permissionMode, ...extra })
  const id = obj(result.session).id
  if (typeof id !== "string") throw new Error("session.create returned no id")
  return id
}

export const fileIn = (cwd: string, name: string) => join(cwd, name)
export const exists = existsSync
