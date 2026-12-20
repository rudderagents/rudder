// Opt-in live check against a temporary Rudder server and an already configured CLI.
// Run with an isolated vendor profile and the desired CLI on PATH:
// bun rudderd/scripts/record/verify-agent-e2e.ts <agent-id> [--lifecycle-only | --write | --escalate]
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Frame } from "../../src/protocol"

const agentId = process.argv[2]
assert(agentId, "Pass the registered agent ID")
const lifecycleOnly = process.argv[3] === "--lifecycle-only"
const writeTool = process.argv[3] === "--write"
const escalate = process.argv[3] === "--escalate"
const root = realpathSync(mkdtempSync(join(tmpdir(), "rudder-agent-e2e-")))
const cwd = join(root, "work")
mkdirSync(cwd)
process.env.RUDDER_WORKSPACE = root
const { createAdapterRegistry } = await import("../../src/adapter")
const { invokeFrame } = await import("../../src/protocol")
const { startServer } = await import("../../src/server")
const { Store } = await import("../../src/store")

type ObjectValue = Record<string, unknown>
const object = (value: unknown): ObjectValue => typeof value === "object" && value !== null ? value as ObjectValue : {}
const database = join(root, "rudder.sqlite")
const credentials = Object.entries(process.env)
  .filter(([name]) => /(?:KEY|TOKEN|LICENSE|SECRET)/i.test(name))
  .flatMap(([, value]) => value && value.length >= 8 ? [value] : [])
const redact = (message: string) => credentials.reduce((safe, value) => safe.replaceAll(value, "[redacted]"), message)

async function waitFor<T>(name: string, read: () => T | undefined, timeout = 90_000): Promise<T> {
  const deadline = Date.now() + timeout
  do {
    const result = read()
    if (result !== undefined) return result
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error(`${name} timed out`)
}

async function connect(previousSession?: string) {
  const adapter = createAdapterRegistry("live").get(agentId)
  assert(adapter, `Unknown adapter ${agentId}`)
  const registry = { get: (id: string) => id === agentId ? adapter : undefined, list: () => [adapter] }
  const store = new Store(database)
  const started = startServer({ store, adapter: registry, host: "127.0.0.1", port: 0, workspaceRoot: cwd })
  let socket: WebSocket | undefined
  async function close() {
    socket?.close()
    started.server.stop(true)
    await started.service.shutdown()
    await adapter?.dispose?.()
    store.db.close()
  }
  try {
    const address = `127.0.0.1:${started.server.port}`
    const response = await fetch(`http://${address}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: started.pairLink().token, name: "Agent E2E" }),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, 200, "Local test device must pair")
    const sessionKey = object(await response.json()).sessionKey
    assert(typeof sessionKey === "string")
    const ws = new WebSocket(`ws://${address}/v1/ws`, { headers: { authorization: `Bearer ${sessionKey}` } } as never)
    socket = ws
    const frames: Frame[] = []
    ws.addEventListener("message", (event) => { frames.push(JSON.parse(String(event.data)) as Frame) })
    await waitFor("WebSocket connection", () => ws.readyState === WebSocket.OPEN ? true : undefined, 5000)
    async function call(method: string, params: ObjectValue = {}) {
      const id = crypto.randomUUID()
      ws.send(JSON.stringify(invokeFrame(id, method, params)))
      const reply = await waitFor(method, () => frames.find((frame) => frame.id === id))
      if (reply.type !== "result") throw new Error(`${method}: ${reply.error?.code} ${reply.error?.message}`)
      return object(reply.result)
    }
    await call("hello", previousSession ? { sessionId: previousSession } : {})
    return { store, frames, call, close, turnSettled: (id: string) => started.service.turnSettled(id) }
  } catch (error) {
    await close()
    throw error
  }
}

type Client = Awaited<ReturnType<typeof connect>>
type Decision = "allow_once" | "reject_once" | "cancel"
const phase = (frame: Frame) => String(object(object(frame.payload).turn).phase)

async function turn(client: Client, sessionId: string, prompt: string, options: {
  expectedText?: string
  approval?: { decision: Decision; file: string }
} = {}) {
  const start = client.frames.length
  const existing = new Set(client.store.listMessages(sessionId).map((row) => row.id))
  await client.call("message.send", { sessionId, text: prompt, clientMessageId: crypto.randomUUID() })
  const own = (frame: Frame) => object(frame.payload).sessionId === sessionId
  const finished = (frame: Frame) => frame.name === "turn.state" && own(frame) && ["done", "failed", "interrupted"].includes(phase(frame))
  const approval = options.approval
  if (approval) {
    const frame = await waitFor("permission or terminal phase", () => client.frames.slice(start).find((item) =>
      finished(item) || (item.name === "permission.asked" && own(item))))
    assert.equal(frame.name, "permission.asked", "Agent must ask before running the tool")
    assert(!existsSync(approval.file), "File changed before permission was granted")
    if (approval.decision === "cancel") {
      await client.call("message.steer", { sessionId, action: "cancel" })
    } else {
      const request = object(frame.payload)
      const choices = object(request.permission).options
      assert(Array.isArray(choices), "Permission options are missing")
      const option = choices.find((choice) => object(choice).kind === approval.decision)
      assert(option, `Native permission response has no ${approval.decision} option`)
      await client.call("permission.respond", { id: request.id, optionId: object(option).id })
    }
  }
  const end = await waitFor("terminal turn phase", () => client.frames.slice(start).find(finished))
  await client.turnSettled(sessionId)
  const lastError = client.store.listMessages(sessionId).filter((row) => row.kind === "error").at(-1)
  if (phase(end) === "failed") throw new Error(lastError?.text ?? "Agent turn failed")
  if (options.expectedText) {
    const reply = client.store.listMessages(sessionId)
      .filter((row) => !existing.has(row.id) && row.role === "assistant" && row.kind === "text")
      .map((row) => row.text)
      .join("")
    assert(reply.includes(options.expectedText), "Current turn did not contain the expected reply")
  }
  return phase(end)
}

async function createSession(client: Client) {
  const model = process.env.RUDDER_E2E_MODEL
  const result = await client.call("session.create", { agent: agentId, cwd, title: "Agent E2E", permissionMode: "ask", ...(model ? { model } : {}) })
  const id = object(result.session).id
  assert(typeof id === "string")
  return id
}

let client: Client | undefined
try {
  client = await connect()
  const catalog = await client.call("models.list", { agent: agentId })
  const agent = Array.isArray(catalog.agents) ? catalog.agents.map(object).find((entry) => entry.id === agentId) : undefined
  assert(agent?.available === true, `Agent is unavailable: ${agent?.unavailableReason ?? "missing catalog entry"}`)
  assert(Array.isArray(catalog.models) && catalog.models.length > 0, "Agent did not publish any models")
  const model = process.env.RUDDER_E2E_MODEL
  if (model) assert(catalog.models.some((entry) => object(entry).id === model), "Configured E2E model is missing from the catalog")
  const id = await createSession(client)
  const marker = `RUDDER${crypto.randomUUID().slice(0, 8).toUpperCase()}`
  assert.equal(await turn(client, id, `Remember marker ${marker}. Use no tools and reply exactly READY.`, { expectedText: "READY" }), "done")
  const nativeId = client.store.getSession(id)?.native_id
  assert(nativeId, "Native session ID is missing")
  console.log(`${agentId}: PASS first turn and native ID`)
  assert.equal(await turn(client, id, "Repeat the first marker exactly. Use no tools.", { expectedText: marker }), "done")

  await client.close()
  client = undefined
  client = await connect(id)
  assert.equal(await turn(client, id, "Repeat the first marker again. Use no tools.", { expectedText: marker }), "done")
  assert.equal(client.store.getSession(id)?.native_id, nativeId)
  console.log(`${agentId}: PASS authenticated loopback WebSocket, two turns, adapter restart, native identity, and retained context`)

  if (!lifecycleOnly) {
    for (const decision of ["allow_once", "reject_once", "cancel"] as const) {
      const session = await createSession(client)
      const name = `e2e-${decision}.txt`
      const file = join(escalate ? root : cwd, name)
      const instruction = writeTool
        ? `Use the native Write tool to create ${file} with the text RUDDER_TEST.`
        : `Use your shell command tool to run exactly: printf RUDDER_TEST > ${escalate ? `../${name}` : name}.`
      const retry = escalate ? " If the sandbox denies the first attempt and offers escalation, retry once using the tool's escalation option and an approval justification." : ""
      const outcome = await turn(client, session, `${instruction}${retry} If approval is denied or cancelled, stop. Do not use other tools or access other files.`, { approval: { decision, file } })
      assert.equal(existsSync(file), decision === "allow_once")
      if (decision === "allow_once") assert.equal(readFileSync(file, "utf8").trim(), "RUDDER_TEST")
      if (decision === "cancel") {
        assert.equal(outcome, "interrupted")
        assert.equal(await turn(client, session, "Use no tools and reply exactly RECOVERED.", { expectedText: "RECOVERED" }), "done")
      }
      console.log(`${agentId}: PASS ${decision}`)
    }
  }
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
} finally {
  await client?.close()
  rmSync(root, { recursive: true, force: true })
}
