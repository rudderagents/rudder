import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { CodexConnection, createCodexAdapter } from "../adapter/codex"
import { BUILTIN_AGENTS } from "../adapter"

type Frame = {
  id?: number | string
  method?: string
  params?: { turn?: { status?: string } }
  result?: { thread?: { id: string } }
  error?: { message?: string }
}

test.skipIf(process.env.RUDDER_HANDOFF_SMOKE !== "1" || !Bun.which("codex"))(
  "a late Codex observer receives a pending approval but can leave it to the desktop",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-codex-approval-"))
    const path = join(home, "control.sock")
    const socketUrl = "ws+unix://" + path + ":/"
    let calls = 0
    const provider = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (!new URL(req.url).pathname.endsWith("/responses")) return new Response("{}", { status: 404 })
        const body = (await req.json()) as { model: string; tools?: Array<{ name?: string; tools?: Array<{ name?: string }> }> }
        const names = body.tools?.flatMap((x) => (x.name ? [x.name] : (x.tools ?? []).map((t) => t.name))) ?? []
        const tool = names.includes("exec_command") ? "exec_command" : names.includes("shell_command") ? "shell_command" : undefined
        const requestTool = ++calls === 1 && tool
        const item = requestTool
          ? {
              id: "item_tool",
              type: "function_call",
              name: tool,
              call_id: "call_tool",
              arguments: JSON.stringify({
                cmd: "printf approval-probe",
                command: "printf approval-probe",
                sandbox_permissions: "require_escalated",
                justification: "Synthetic request. Decline this probe.",
              }),
              status: "completed",
            }
          : {
              id: "msg_done",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Synthetic end", annotations: [] }],
            }
        const response = {
          id: "resp_" + calls,
          object: "response",
          status: "completed",
          created_at: 1,
          model: body.model,
          output: [item],
          parallel_tool_calls: false,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: 2,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }
        const frames = [
          { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, status: "in_progress", ...(requestTool ? { arguments: "" } : { content: [] }) },
          },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response },
        ]
        return new Response(
          frames.map((event, i) => "event: " + event.type + "\ndata: " + JSON.stringify({ ...event, sequence_number: i }) + "\n\n").join(""),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    writeFileSync(
      join(home, "config.toml"),
      `model = "gpt-5.4"
  model_provider = "local-probe"
  approval_policy = "on-request"
  sandbox_mode = "read-only"
  [model_providers.local-probe]
  name = "Local probe"
  base_url = "http://127.0.0.1:${provider.port}/v1"
  wire_api = "responses"
  requires_openai_auth = false
  `,
    )
    const server = Bun.spawn(["codex", "app-server", "--listen", "unix://" + path], {
      cwd: home,
      env: { ...process.env, CODEX_HOME: home },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    })
    const sockets: WebSocket[] = []
    async function client(name: string) {
      const ws = new WebSocket(socketUrl)
      sockets.push(ws)
      await new Promise<void>((ok, no) => {
        const timer = setTimeout(() => no(Error("connect timeout")), 4000)
        ws.onopen = () => {
          clearTimeout(timer)
          ok()
        }
        ws.onerror = () => {
          clearTimeout(timer)
          no(Error("connect error"))
        }
      })
      let id = 0
      const events: Frame[] = []
      const send = (msg: object) => ws.send(JSON.stringify({ jsonrpc: "2.0", ...msg }))
      ws.addEventListener("message", (e) => {
        const msg = JSON.parse(e.data as string) as Frame
        if (!msg.method) return
        events.push(msg)
      })
      const rpc = (method: string, params: object) =>
        new Promise<Frame["result"]>((ok, no) => {
          const key = ++id
          const timer = setTimeout(() => {
            ws.removeEventListener("message", read)
            no(Error(method + " timeout"))
          }, 4500)
          function read(e: MessageEvent) {
            const msg = JSON.parse(e.data as string) as Frame
            if (msg.id !== key || msg.method) return
            clearTimeout(timer)
            ws.removeEventListener("message", read)
            if (msg.error) no(Error(method + ": " + msg.error.message))
            else ok(msg.result)
          }
          ws.addEventListener("message", read)
          send({ id: key, method, params })
        })
      await rpc("initialize", { clientInfo: { name, version: "1" }, capabilities: { experimentalApi: true } })
      send({ method: "initialized" })
      return { rpc, events, send }
    }
    const persisted = createCodexAdapter({
      spec: BUILTIN_AGENTS.find((entry) => entry.spec.id === "codex")!.spec,
      command: ["env", `CODEX_HOME=${home}`, "codex", "app-server"],
      lockHolders: async (ids) => new Map(ids.map((id) => [id, [server.pid]])),
    })
    try {
      for (let n = 0; n < 80 && !existsSync(path); n += 1) await Bun.sleep(50)
      expect(existsSync(path)).toBe(true)
      const a = await client("desktop-probe")
      const b = await client("phone-observer")
      const started = await a.rpc("thread/start", {
        cwd: home,
        persistExtendedHistory: true,
        approvalPolicy: "on-request",
        sandbox: "read-only",
      })
      const threadId = started?.thread?.id
      if (!threadId) throw new Error("Codex did not return the fixture thread ID")
      await a.rpc("thread/inject_items", {
        threadId,
        items: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic setup" }] }],
      })
      await a.rpc("turn/start", { threadId, input: [{ type: "text", text: "local synthetic probe" }] })
      for (let n = 0; n < 35 && !a.events.some((x) => x.method?.endsWith("requestApproval")); n++) await Bun.sleep(100)
      const joined = await b.rpc("thread/resume", { threadId, excludeTurns: true })
      expect(joined?.thread?.id).toBe(threadId)
      const request = a.events.find((event) => event.method?.endsWith("requestApproval"))
      expect(request?.id).toBeDefined()
      const before = await persisted.observeExternal!(threadId)
      expect(before.inUse).toBe(true)
      expect(before.entries.some((entry) => entry.type === "text" && entry.text === "Synthetic end")).toBe(false)
      for (let n = 0; n < 30 && !b.events.some((event) => event.method === request?.method); n += 1) await Bun.sleep(50)
      expect(b.events.some((event) => event.method === request?.method)).toBe(true)
      await b.rpc("thread/unsubscribe", { threadId })
      a.send({ id: request?.id, result: { decision: "decline" } })
      for (let n = 0; n < 70 && !a.events.some((x) => x.method === "turn/completed"); n++) await Bun.sleep(100)
      expect(a.events.find((event) => event.method === "turn/completed")?.params?.turn?.status).toBe("completed")
      expect(calls).toBeGreaterThanOrEqual(2)
      const after = await persisted.observeExternal!(threadId)
      expect(after.inUse).toBe(true)
      expect(after.entries.some((entry) => entry.type === "text" && entry.text === "Synthetic end")).toBe(true)
    } finally {
      await persisted.dispose?.()
      for (const ws of sockets) ws.close()
      server.kill("SIGTERM")
      const timer = setTimeout(() => server.kill("SIGKILL"), 1500)
      await server.exited
      clearTimeout(timer)
      provider.stop(true)
      rmSync(home, { recursive: true, force: true })
    }
  },
  20_000,
)

test.skipIf(process.env.RUDDER_CODEX_WRITER_SMOKE !== "1" || !Bun.which("codex"))(
  "Codex resumes a native session only after its writer is released",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "rudder-codex-writer-"))
    const threadId = crypto.randomUUID()
    const stamp = new Date().toISOString()
    const directory = join(home, "sessions", ...stamp.slice(0, 10).split("-"))
    mkdirSync(directory, { recursive: true })
    const path = join(directory, "rollout-" + stamp.slice(0, 19).replaceAll(":", "-") + "-" + threadId + ".jsonl")
    writeFileSync(path, [
      { timestamp: stamp, type: "session_meta", payload: {
        id: threadId, timestamp: stamp, cwd: home, source: "cli", originator: "rudder-test", cli_version: "0.173.0", model_provider: "openai",
      } },
      { timestamp: stamp, type: "response_item", payload: {
        type: "message", role: "user", content: [{ type: "input_text", text: "Synthetic offline transcript" }],
      } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n")
    const command = ["env", "CODEX_HOME=" + home, "codex", "app-server"]
    const handlers = {
      notification() {},
      async request() { throw new Error("Unexpected request during offline writer probe") },
      exit() {},
    }
    const first = new CodexConnection(command, handlers)
    const second = new CodexConnection(command, handlers)
    const resume = (server: CodexConnection) => server.request<{ thread: { id: string } }>("thread/resume", { threadId, excludeTurns: true })
    try {
      await Promise.all([first.initialize(), second.initialize()])
      expect((await resume(first)).thread.id).toBe(threadId)
      await expect(resume(second)).rejects.toThrow("already has an active writer")
      const released = await first.request<{ status: string }>("thread/unsubscribe", { threadId })
      console.log("unsubscribe status:", released.status)
      let resumed: Awaited<ReturnType<typeof resume>> | undefined
      for (let attempt = 0; attempt < 3 && !resumed; attempt++) {
        try { resumed = await resume(second) } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("already has an active writer")) throw error
          await Bun.sleep(100)
        }
      }
      if (!resumed) {
        expect(first.closed).toBe(false)
        console.log("writer remained after unsubscribe; retrying only after old process exit")
        await first.dispose()
        resumed = await resume(second)
      }
      expect(resumed.thread.id).toBe(threadId)
    } finally {
      await Promise.all([first.dispose(), second.dispose()])
      rmSync(home, { recursive: true, force: true })
    }
  },
)
