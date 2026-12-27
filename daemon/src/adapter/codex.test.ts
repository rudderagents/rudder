import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { CODEX_PERMISSION_OPTIONS, codexHistoryEntries, codexPermissionOptions, createCodexAdapter, type CodexAdapterOptions } from "./codex"
import { BUILTIN_AGENTS } from "./index"
import { ProcessLifecycleLog } from "./process-supervisor"
import { BackgroundListSkipped, type AdapterContext, type AgentAdapter, type AgentEvent, type PermissionRequest, type QuestionRequest } from "./types"
import { callMatch } from "../v32"
import { historyRows } from "../handoff/history"
import { scaled } from "../test-support/wait"
import { mergeDefault } from "../session/effective-settings"

const FIXTURES = join(import.meta.dir, "fixtures", "codex")
const FAKE_SERVER = join(FIXTURES, "fake-app-server.ts")
const SPEC = BUILTIN_AGENTS.find((entry) => entry.spec.id === "codex")!.spec
const WORKSPACE_WRITE = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }

type Wire = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } }
type LogEntry = { dir?: string; msg?: Wire; spawn?: number; exit?: number }
type ToolEvent = Extract<AgentEvent, { type: "tool" }>

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step()
})

function replay(script: string, options: Partial<CodexAdapterOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rudder-codex-"))
  const logPath = join(dir, "log.jsonl")
  const adapter = createCodexAdapter({ spec: SPEC, command: [process.execPath, FAKE_SERVER, join(FIXTURES, `${script}.jsonl`), logPath], ...options })
  cleanup.push(async () => {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const log = (): LogEntry[] =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as LogEntry)
      : []
  return { adapter, log }
}

function requests(log: LogEntry[], method: string) {
  return log.filter((entry) => entry.msg?.method === method).map((entry) => entry.msg!.params)
}

function answerTo(log: LogEntry[], id: number) {
  return log.find((entry) => entry.dir === "c2s" && entry.msg?.method === undefined && entry.msg?.id === id)?.msg
}

function context(overrides: Partial<AdapterContext> = {}, onEvent?: (event: AgentEvent) => void) {
  const events: AgentEvent[] = []
  const asked: PermissionRequest[] = []
  const abort = new AbortController()
  const ctx: AdapterContext = {
    sessionId: "s1",
    emit: (event) => {
      events.push(event)
      onEvent?.(event)
    },
    askPermission: async (request) => {
      asked.push(request)
      return null
    },
    askQuestion: async () => null,
    cwd: "/tmp/ws",
    permissionMode: "ask",
    signal: abort.signal,
    ...overrides,
  }
  return { ctx, events, asked, abort }
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4z8AAAAADAAEABf4C/tzMWecAAAAASUVORK5CYII=",
  "base64",
)

const of = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) => events.filter((event) => event.type === type) as Extract<AgentEvent, { type: T }>[]
const toolStates = (events: AgentEvent[], id: string) => of(events, "tool").filter((event) => event.id === id)
const lastTool = (events: AgentEvent[], id: string) => toolStates(events, id).at(-1) as ToolEvent

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(10)
  }
}

describe("codex adapter (offline replay)", () => {
  test.each(["final-snapshot", "final-dedup"])("authoritative final items recover and deduplicate: %s", async script => {
    const { adapter } = replay(script)
    const { ctx, events } = context()
    await adapter.reply("merge", ctx)
    expect(of(events, "text").filter(event => event.text === "MERGED_FINAL")).toHaveLength(1)
    expect(of(events, "replyDisposition")).toEqual([{ type: "replyDisposition", value: "present", nativeMessageIds: ["final"] }])
    expect(events.at(-1)).toMatchObject({ type: "lifecycle", phase: "terminal", pendingFinalization: false })
  })

  test("commentary alone stays absent instead of becoming a final action result", async () => {
    const { adapter } = replay("final-absent")
    const { ctx, events } = context()
    await adapter.reply("merge", ctx)
    expect(of(events, "replyDisposition")).toEqual([{ type: "replyDisposition", value: "absent", nativeMessageIds: [] }])
    expect(of(events, "text").map(event => event.text)).toEqual(["I will merge"])
  })

  test("notLoaded completion retains routing through the authoritative item read", async () => {
    const { adapter, log } = replay("final-read-drain")
    const { ctx, events } = context()
    await adapter.reply("merge", ctx)
    expect(of(events, "text").filter(event => event.text === "MERGED_FINAL")).toHaveLength(1)
    expect(requests(log(), "thread/items/list")).toEqual([{ threadId: "thr-compact", turnId: "turn-c1", limit: 100, sortDirection: "asc" }])
  })

  test("pipe close preserves a known terminal while local image storage drains", async () => {
    const { adapter } = replay("final-image-close")
    const events: AgentEvent[] = []
    const { ctx } = context({ emit: async event => {
      if (event.type === "image") await Bun.sleep(80)
      events.push(event)
    } })
    await adapter.reply("image", ctx)
    expect(of(events, "image")).toHaveLength(1)
    const closed = of(events, "lifecycle").find(event => event.transport === "closed")
    expect(closed).toMatchObject({ phase: "terminal", terminalStatus: "completed", pendingFinalization: true })
    expect(events.at(-1)).toMatchObject({ phase: "terminal", terminalStatus: "completed", pendingFinalization: false })
  })

  test("contextCompaction items become completed compaction events without token estimates", async () => {
    const { adapter } = replay("compaction")
    const first = context()
    await adapter.reply("Continue", first.ctx)
    expect(of(first.events, "compaction")).toEqual([
      { type: "compaction", id: "codex:thr-compact:compact-c1", state: "done", trigger: "auto" },
    ])
  })

  test("streams text, finalizes a failed command from aggregatedOutput, hides empty reasoning, sums usage per turn", async () => {
    const { adapter, log } = replay("basic")
    const first = context()
    await adapter.reply("Read hello.txt", first.ctx)

    expect(of(first.events, "native")).toEqual([{ type: "native", nativeId: "thr-basic" }])
    expect(of(first.events, "text").map((event) => [event.id, event.text, event.phase])).toEqual([
      ["codex:thr-basic:msg_b1", "Reading ", undefined],
      ["codex:thr-basic:msg_b1", "Reading the file.", undefined],
      ["codex:thr-basic:msg_b1", "Reading the file.", "commentary"],
      ["codex:thr-basic:msg_b2", "pelican", undefined],
      ["codex:thr-basic:msg_b2", "pelican-42", undefined],
      ["codex:thr-basic:msg_b2", "pelican-42", "final"],
    ])
    expect(of(first.events, "reasoning")).toEqual([])
    const command = "codex:thr-basic:exec-b1"
    expect(toolStates(first.events, command).map((event) => event.status)).toEqual(["running", "failed"])
    expect(lastTool(first.events, command)).toMatchObject({
      tool: "Shell",
      kind: "execute",
      detail: "cat hello.txt; ls /missing",
      output: "The secret word is: pelican-42\nls: /missing: No such file or directory\n",
      exitCode: 1,
    })
    expect(of(first.events, "contextSnapshot").map((event) => event.used)).toEqual([27757, 34058, 34154])
    // 3 model requests, last re-reported once: input excludes cached (95710 - 61312).
    expect(of(first.events, "usage")).toEqual([
      {
        type: "usage",
        usage: { inputTokens: 34398, outputTokens: 259, cacheReadTokens: 61312, cacheWriteTokens: 0, reasoningTokens: 88, contextUsed: 34154, contextSize: 258400 },
      },
    ])

    const second = context({ nativeId: "thr-basic" })
    await adapter.reply("Again", second.ctx)
    expect(of(second.events, "native")).toEqual([])
    expect(of(second.events, "text").at(-1)).toMatchObject({ id: "codex:thr-basic:msg_b3", text: "pelican-42" })
    expect(of(second.events, "usage")[0]?.usage).toEqual({
      inputTokens: 7062,
      outputTokens: 8,
      cacheReadTokens: 33920,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      contextUsed: 40990,
      contextSize: 258400,
    })

    const wire = log()
    expect(wire.filter((entry) => entry.spawn !== undefined)).toHaveLength(1)
    expect(requests(wire, "initialize")[0]).toMatchObject({
      clientInfo: { name: "rudder" },
      capabilities: {
        experimentalApi: true,
        optOutNotificationMethods: expect.arrayContaining([
          "mcpServer/startupStatus/updated",
          "hook/started",
          "turn/diff/updated",
          "item/commandExecution/outputDelta",
          "item/fileChange/outputDelta",
        ]),
      },
    })
    expect(requests(wire, "thread/start")).toEqual([{ cwd: "/tmp/ws", approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "workspace-write" }])
    expect(requests(wire, "thread/resume")).toEqual([])
    const turns = requests(wire, "turn/start")
    expect(turns).toHaveLength(2)
    expect(turns[0]).toEqual({
      collaborationMode: { mode: "default", settings: { model: "gpt-6-luna", reasoning_effort: "low", developer_instructions: null } },
      threadId: "thr-basic",
      input: [{ type: "text", text: "Read hello.txt", text_elements: [] }],
      cwd: "/tmp/ws",
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandboxPolicy: WORKSPACE_WRITE,
    })
    expect(turns[0]).not.toHaveProperty("summary")
    // Unknown server request: answered with a JSON-RPC error so the turn does not hang.
    expect(answerTo(wire, 0)?.error).toMatchObject({ code: -32601, message: expect.stringContaining("item/tool/call") })
  })

  test("an image is a localImage next to the text", async () => {
    const { adapter, log } = replay("basic")
    const { ctx } = context({ images: [{ path: "/tmp/shot.png", mediaType: "image/png", bytes: 4 }] })
    await adapter.reply("look", ctx)
    expect(requests(log(), "turn/start")[0]?.input).toEqual([
      { type: "text", text: "look", text_elements: [] },
      { type: "localImage", path: "/tmp/shot.png" },
    ])
  })

  async function imageReplay(prepare: (dir: string) => { png: string; cwd?: string }) {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-img-"))
    const { png, cwd } = prepare(dir)
    const textPath = join(dir, "note.txt")
    const hugePath = join(dir, "huge.bin")
    writeFileSync(textPath, "hello")
    writeFileSync(hugePath, "")
    const scriptPath = join(dir, "image.jsonl")
    const logPath = join(dir, "log.jsonl")
    writeFileSync(
      scriptPath,
      readFileSync(join(FIXTURES, "image.jsonl"), "utf8").replaceAll("SAVED_PNG", png).replaceAll("SAVED_TEXT", textPath).replaceAll("SAVED_HUGE", hugePath),
    )
    const adapter = createCodexAdapter({ spec: SPEC, command: [process.execPath, FAKE_SERVER, scriptPath, logPath] })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const { ctx, events } = context({ cwd: cwd ?? dir })
    await adapter.reply("做一张海报", ctx)
    return of(events, "image").map((event) => event.id)
  }

  test("a savedPath that is a symlink, or outside the session and Codex image folders, is not read", async () => {
    const secret = mkdtempSync(join(tmpdir(), "rudder-codex-secret-"))
    cleanup.push(() => rmSync(secret, { recursive: true, force: true }))
    const target = join(secret, "id_rsa.png")
    writeFileSync(target, PNG_1X1)
    // A symlink inside the session folder: refused, and it does not fall back to `result`.
    expect(
      await imageReplay((dir) => {
        symlinkSync(target, join(dir, "poster.png"))
        return { png: join(dir, "poster.png") }
      }),
    ).toEqual(["codex:thr-img:img-b64"])
    // A real image in another folder: never opened.
    expect(await imageReplay(() => ({ png: target }))).toEqual(["codex:thr-img:img-b64"])
  })

  test("imageGeneration emits only real png or jpeg bytes, in completion order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-img-"))
    const pngPath = join(dir, "launch-poster.png")
    const textPath = join(dir, "note.txt")
    const hugePath = join(dir, "huge.bin")
    writeFileSync(pngPath, PNG_1X1)
    writeFileSync(textPath, "hello")
    const huge = openSync(hugePath, "w")
    ftruncateSync(huge, 50 * 1024 * 1024 + 1)
    closeSync(huge)
    const scriptPath = join(dir, "image.jsonl")
    const logPath = join(dir, "log.jsonl")
    writeFileSync(
      scriptPath,
      readFileSync(join(FIXTURES, "image.jsonl"), "utf8").replaceAll("SAVED_PNG", pngPath).replaceAll("SAVED_TEXT", textPath).replaceAll("SAVED_HUGE", hugePath),
    )
    const adapter = createCodexAdapter({ spec: SPEC, command: [process.execPath, FAKE_SERVER, scriptPath, logPath] })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const { ctx, events } = context({ cwd: dir })
    await adapter.reply("做一张海报", ctx)
    const images = of(events, "image")
    expect(images.map((event) => event.id)).toEqual(["codex:thr-img:img-file", "codex:thr-img:img-b64"])
    expect(images[0]).toMatchObject({ name: "launch-poster.png", mediaType: "image/png", width: 1, height: 1 })
    expect(images[0]?.bytes).toEqual(new Uint8Array(PNG_1X1))
    expect(images[1]).toMatchObject({ name: "image.png", mediaType: "image/png", width: 1, height: 1 })
    expect(of(events, "text").at(-1)?.text).toBe("做好了。")
    expect(of(events, "tool")).toEqual([])
  })

  test("reasoning summary parts stream and close; model and effort pass through", async () => {
    const { adapter, log } = replay("reasoning")
    const { ctx, events } = context({ model: "gpt-6.1-sol", effort: "high" })
    const before = Date.now()
    await adapter.reply("Solve it", ctx)
    const reasoning = of(events, "reasoning")
    // item/started is the start signal; summaries arrive later but keep that moment.
    const startedAt = reasoning[0]!.startedAt!
    expect(startedAt).toBeGreaterThanOrEqual(before)
    expect(reasoning.every((event) => event.startedAt === startedAt)).toBe(true)
    expect(reasoning.map((event) => [event.text, event.done])).toEqual([
      ["**Calculating**\n\nI", false],
      ["**Calculating**\n\nI solve n mod 7.", false],
      ["**Calculating**\n\nI solve n mod 7.\n\nThen n = 269.", false],
      ["**Calculating**\n\nI solve n mod 7.\n\nThen n = 269.", true],
    ])
    expect(new Set(reasoning.map((event) => event.id))).toEqual(new Set(["codex:thr-reason:rs_r1"]))
    expect(of(events, "usage")[0]?.usage).toMatchObject({ reasoningTokens: 70, contextSize: 475000 })
    expect(requests(log(), "thread/start")[0]).toMatchObject({ model: "gpt-6.1-sol" })
    expect(requests(log(), "turn/start")[0]).toMatchObject({ model: "gpt-6.1-sol", effort: "high" })
    expect(requests(log(), "turn/start")[0]).not.toHaveProperty("summary")
    expect(requests(log(), "turn/start")[0]).not.toHaveProperty("serviceTier")
  })

  test("a catalog window replaces the 95% modelContextWindow", async () => {
    const { adapter } = replay("reasoning", { catalogWindow: (model) => (model === "gpt-6.1-sol" ? 500_000 : undefined) })
    const { ctx, events } = context({ model: "gpt-6.1-sol" })
    await adapter.reply("Solve it", ctx)
    expect(of(events, "usage")[0]?.usage.contextSize).toBe(500_000)
  })

  test("a chosen service tier is sent on every turn/start", async () => {
    const { adapter, log } = replay("reasoning")
    const { ctx } = context({ model: "gpt-6.1-sol", speed: "priority" })
    await adapter.reply("Solve it", ctx)
    expect(requests(log(), "turn/start")[0]).toMatchObject({ serviceTier: "priority" })
  })

  test("keeps structured options from an async Codex message after its text delta", async () => {
    const { adapter } = replay("async-question")
    const run = context()
    await adapter.reply("Choose a record", run.ctx)
    const texts = of(run.events, "text")
    expect(texts.filter((event) => event.id.endsWith(":ask-1")).at(-1)).toMatchObject({
      id: "codex:thr-async-question:ask-1",
      replyChoices: ["Keep both (Recommended)", "Keep one"],
    })
    expect(texts.at(-1)).toMatchObject({ id: "codex:thr-async-question:follow-up", text: "I am ready to continue.", phase: "final" })
  })

  test("emits replyQuestions for multi-question Codex async messages while keeping legacy single-question fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-multi-"))
    const scriptPath = join(dir, "multi.jsonl")
    const logPath = join(dir, "log.jsonl")
    const lines = [
      { expect: "initialize", result: { userAgent: "rudder/0.168.0" } },
      { expect: "initialized" },
      { expect: "thread/start", result: { thread: { id: "thr-async-multi", turns: [] } } },
      { expect: "turn/start", result: { turn: { id: "turn-async-multi", status: "inProgress" } } },
      { send: { method: "item/started", params: { threadId: "thr-async-multi", turnId: "turn-async-multi", item: { type: "agentMessage", id: "ask-2", text: "" } } } },
      { send: { method: "item/agentMessage/delta", params: { threadId: "thr-async-multi", turnId: "turn-async-multi", itemId: "ask-2", delta: "Answer both:" } } },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-async-multi",
            turnId: "turn-async-multi",
            item: {
              type: "agentMessage",
              id: "ask-2",
              text: "Answer both:",
              delivery: "async",
              questions: [
                { title: "Scope?", options: ["Same", "Full"] },
                { title: "Verify?", options: ["Same", "Manual"] },
              ],
            },
          },
        },
      },
      { send: { method: "turn/completed", params: { threadId: "thr-async-multi", turn: { id: "turn-async-multi", status: "completed" } } } },
    ]
    writeFileSync(scriptPath, lines.map((entry) => JSON.stringify(entry)).join("\n"))
    const adapter = createCodexAdapter({ spec: SPEC, command: [process.execPath, FAKE_SERVER, scriptPath, logPath] })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const run = context()
    await adapter.reply("Need answers", run.ctx)
    const askEvent = of(run.events, "text").filter((event) => event.id.endsWith(":ask-2")).at(-1)
    expect(askEvent).toBeDefined()
    expect(askEvent!.replyChoices).toBeUndefined()
    expect(askEvent!.replyQuestion).toBeUndefined()
    expect(askEvent!.replyQuestions).toHaveLength(2)
    expect(askEvent!.replyQuestions![0]!.options.map((o) => o.label)).toEqual(["Same", "Full"])
    expect(askEvent!.replyQuestions![1]!.options.map((o) => o.label)).toEqual(["Same", "Manual"])

    const entries = codexHistoryEntries("thr-async-multi", {
      id: "ask-2",
      type: "agentMessage",
      text: "Answer both:",
      delivery: "async",
      questions: [
        { title: "Scope?", options: ["Same", "Full"] },
        { title: "Verify?", options: ["Same", "Manual"] },
      ],
    })
    const rows = historyRows(entries)
    const payload = JSON.parse(rows[0]!.payload)
    expect(payload.replyChoices).toBeUndefined()
    expect(payload.replyQuestion).toBeUndefined()
    expect(payload.replyCard).toMatchObject({
      version: 1,
      id: "codex:thr-async-multi:ask-2",
      origin: "protocol",
      kind: "question",
      status: "expired",
    })
    expect(payload.replyCard.items).toHaveLength(2)
  })

  test("restores structured options and reply identity from Codex history", () => {
    const entries = codexHistoryEntries("thread", {
      id: "question", type: "agentMessage", text: "Which?", delivery: "async",
      questions: [{ title: "Which?", options: ["Both", "One"] }],
    })
    const rows = historyRows(entries)
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({
      replyGroupId: "codex:thread:question", replyChoices: ["Both", "One"],
    })
  })

  // Plan 2026-11-17-agent-questions Task 2 (shapes from recorded/ask-default.jsonl and recorded/elicit-form.jsonl).
  test("request_user_input asks the option question; a secret one is never shown and answered empty", async () => {
    const { adapter, log } = replay("user-input")
    const asked: QuestionRequest[] = []
    const run = context({
      askQuestion: async (request) => {
        asked.push(request)
        return { [request.questions[0]!.question]: "Red" }
      },
    })
    await adapter.reply("ask", run.ctx)
    expect(asked).toHaveLength(1)
    expect(asked[0]!.questions).toEqual([
      { question: "Which color do you prefer: red or blue?", nativeId: "color_choice",
        header: "Color", multiSelect: false, allowsOther: true,
        options: [{ label: "Red", description: "Choose red." }, { label: "Blue", description: "Choose blue." }] },
    ])
    expect(answerTo(log(), 0)?.result).toEqual({ answers: { color_choice: { answers: ["Red"] }, token: { answers: [] } } })
    expect(of(run.events, "text").some((event) => event.notice && event.text.includes("Paste your deploy token"))).toBe(true)
  })

  test("request_user_input with no answer (a stop) answers every question empty", async () => {
    const { adapter, log } = replay("user-input")
    await adapter.reply("ask", context({ askQuestion: async () => null }).ctx)
    expect(answerTo(log(), 0)?.result).toEqual({ answers: { color_choice: { answers: [] }, token: { answers: [] } } })
  })

  test("an MCP tool approval is a permission card; the form after it is a question card", async () => {
    const { adapter, log } = replay("mcp-elicit")
    const permissions: PermissionRequest[] = []
    const run = context({
      askPermission: async (request) => {
        permissions.push(request)
        return "accept"
      },
      askQuestion: async (request) => ({ [request.questions[0]!.question]: ["cheese", "olive"], [request.questions[1]!.question]: "Large" }),
    })
    await adapter.reply("order", run.ctx)
    expect(permissions[0]).toMatchObject({ tool: "mcp__probe__order_pizza", title: "Allow the probe MCP server to run tool \"order_pizza\"?" })
    expect(answerTo(log(), 0)?.result).toEqual({ action: "accept", content: {}, _meta: null })
    expect(answerTo(log(), 1)?.result).toEqual({ action: "accept", content: { toppings: ["cheese", "olive"], size: "l" }, _meta: null })
  })

  test("a declined MCP approval and an unanswered form decline and cancel", async () => {
    const { adapter, log } = replay("mcp-elicit")
    await adapter.reply("order", context({ askPermission: async () => "decline", askQuestion: async () => null }).ctx)
    expect(answerTo(log(), 0)?.result).toEqual({ action: "decline", content: null, _meta: null })
    expect(answerTo(log(), 1)?.result).toEqual({ action: "cancel", content: null, _meta: null })
  })

  test("an unsupported form is declined while unanswered URL consent is cancelled", async () => {
    const { adapter, log } = replay("mcp-elicit-odd")
    const asked: QuestionRequest[] = []
    const run = context({ askQuestion: async (request) => {
      asked.push(request)
      return null
    } })
    await adapter.reply("odd", run.ctx)
    expect(asked).toHaveLength(1)
    expect(asked[0]?.questions[0]?.question).toContain("https://example.com/auth")
    expect(answerTo(log(), 0)?.result).toEqual({ action: "decline", content: null, _meta: null })
    expect(answerTo(log(), 1)?.result).toEqual({ action: "cancel", content: null, _meta: null })
    expect(of(run.events, "text").filter((event) => event.notice && event.text.includes("probe"))).toHaveLength(1)
  })

  // Final review fixes (plan 2026-11-17-agent-questions).
  test("questions with the same text stay apart; a question with no options can always be typed", async () => {
    const { adapter, log } = replay("user-input-edge")
    const asked: QuestionRequest[] = []
    await adapter.reply("edge", context({
      askQuestion: async (request) => {
        asked.push(request)
        return { [request.questions[0]!.question]: "typed", [request.questions[1]!.question]: "A" }
      },
    }).ctx)
    const [first, second] = asked[0]!.questions
    expect(first!.question).not.toBe(second!.question)
    expect(first!.allowsOther).toBe(true)
    expect(answerTo(log(), 0)?.result).toEqual({ answers: { first: { answers: ["typed"] }, second: { answers: ["A"] } } })
  })

  test("an empty form that is not an MCP tool approval is a plain yes / no with no session rule", async () => {
    const { adapter, log } = replay("mcp-confirm")
    const permissions: PermissionRequest[] = []
    await adapter.reply("confirm", context({
      askPermission: async (request) => {
        permissions.push(request)
        return "accept"
      },
    }).ctx)
    expect(permissions[0]).toMatchObject({ title: "Proceed with the deploy?" })
    expect(permissions[0]!.match).toBeUndefined()
    expect(permissions[0]!.options.map((option) => option.kind)).toEqual(["allow_once", "reject_once"])
    expect(answerTo(log(), 0)?.result).toEqual({ action: "accept", content: {}, _meta: null })
  })

  test("Rudder's notices about questions it cannot show carry phone copy", async () => {
    const odd = replay("mcp-elicit-odd")
    const run = context({ askQuestion: async () => null })
    await odd.adapter.reply("odd", run.ctx)
    const secret = replay("user-input")
    const asked = context({ askQuestion: async () => null })
    await secret.adapter.reply("ask", asked.ctx)
    const codes = [...of(run.events, "text"), ...of(asked.events, "text")].filter((event) => event.notice).map((event) => event.copy?.code)
    expect(codes).toEqual(["mcp_form_unsupported", "question_secret_skipped"])
  })

  test("the built-in Codex command follows the CLI's own config without extra feature flags", () => {
    expect(BUILTIN_AGENTS.find((entry) => entry.spec.id === "codex")!.command).toEqual(["codex", "app-server"])
  })

  test.each([
    ["acceptEdits", "on-request", "workspace-write", WORKSPACE_WRITE],
    ["plan", "untrusted", "read-only", { type: "readOnly", networkAccess: false }],
    ["fullAccess", "never", "danger-full-access", { type: "dangerFullAccess" }],
    // An id Codex does not have falls back to asking, never to more access.
    ["bypassPermissions", "untrusted", "workspace-write", WORKSPACE_WRITE],
  ] as const)("permission mode %s is sent explicitly on thread and turn", async (mode, approvalPolicy, sandbox, sandboxPolicy) => {
    const { adapter, log } = replay("reasoning")
    await adapter.reply("x", context({ permissionMode: mode }).ctx)
    expect(requests(log(), "thread/start")[0]).toMatchObject({ approvalPolicy, sandbox, approvalsReviewer: "user" })
    expect(requests(log(), "turn/start")[0]).toMatchObject({ approvalPolicy, sandboxPolicy, approvalsReviewer: "user" })
  })

  test("a subagent thread's approval is asked on the turn that spawned it", async () => {
    const { adapter, log } = replay("subagent-approval")
    const run = context({
      askPermission: async (request) => {
        run.asked.push(request)
        return "accept"
      },
    })
    await adapter.reply("Check with a subagent", run.ctx)
    expect(run.asked).toHaveLength(1)
    expect(run.asked[0]).toMatchObject({ tool: "Shell", kind: "execute", detail: "bun test", title: "Run the tests" })
    // The child's item ids are not cards on this thread.
    expect(run.asked[0]!.toolId).toBeUndefined()
    expect(answerTo(log(), 0)).toEqual({ jsonrpc: "2.0", id: 0, result: { decision: "accept" } })
  })

  test("after the parent turn, a finished subagent does not start an unsolicited extra turn", async () => {
    const { adapter } = replay("subagent-late")
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    await adapter.reply("Check with a subagent", context({ executionIdentity: { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "codex" } }).ctx)
    await Bun.sleep(80)
    expect(offers).toEqual([])
  })

  test("a subagent that ends during a later turn of its parent's thread does not start an extra continuation turn", async () => {
    // Frame shapes from recorded/wake-child.jsonl (codex 0.169): the child's end only reaches its own thread; the
    // parent thread gets no item or turn for it.
    const { adapter } = replay("subagent-other-turn")
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const identity = (turnId: string) => ({ sessionId: "rudder-1", turnId, generation: 0, agentId: "codex" })
    await adapter.reply("Spawn and end", context({ executionIdentity: identity("t1") }).ctx)
    expect(offers).toEqual([])
    const second = context({ nativeId: "thr-other", executionIdentity: identity("t2") })
    await adapter.reply("Something else", second.ctx)
    await Bun.sleep(80)
    expect(offers).toEqual([])
    // The child's words are not the second turn's reply, and it draws no card of its own there.
    expect(of(second.events, "text").map((event) => event.text)).toEqual(["Second answer."])
    expect(second.events.filter((event) => event.type === "tool")).toEqual([])
  })

  test("a subagent that ends inside its parent's turn fills the card and offers nothing", async () => {
    const { adapter } = replay("subagent-result")
    const offers: unknown[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    await adapter.reply("Check with a subagent", context({ executionIdentity: { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "codex" } }).ctx)
    await Bun.sleep(50)
    expect(offers).toEqual([])
  })

  test("a spawned subagent shows as an Agent card that ends with the subagent's own final message", async () => {
    const { adapter } = replay("subagent-result")
    const run = context()
    await adapter.reply("Check with a subagent", run.ctx)
    const cards = run.events.filter((event) => event.type === "tool" && event.tool === "Agent")
    expect(cards.length).toBeGreaterThan(0)
    expect(cards[0]).toMatchObject({ title: "check the tests", detail: "check the tests\nthoroughly", kind: "other" })
    expect(cards.at(-1)).toMatchObject({ status: "completed", output: "CHILD REPORT: 3 failures" })
    // The child's message is the card's, not a second reply on the parent thread.
    expect(run.events.filter((event) => event.type === "text").map((event) => event.text)).toEqual(["Parent summary"])
  })

  test.each([
    ["accept", "accept", "completed"],
    ["acceptForSession", "acceptForSession", "completed"],
    ["decline", "decline", "declined"],
    ["cancel", "cancel", "declined"],
    [null, "cancel", "declined"],
  ] as const)("command approval choice %p answers decision %p", async (choice, decision, finalStatus) => {
    const { adapter, log } = replay("approval")
    const statusAtAsk: string[] = []
    const run = context({
      askPermission: async (request) => {
        run.asked.push(request)
        statusAtAsk.push(lastTool(run.events, "codex:thr-approve:exec-a1").status)
        return choice
      },
    })
    await adapter.reply("Run echo hi", run.ctx)

    expect(run.asked).toHaveLength(1)
    expect(run.asked[0]).toMatchObject({ tool: "Shell", kind: "execute", detail: "echo hi", title: "Run command" })
    // An always-allow rule covers this command in this directory only.
    expect(run.asked[0]!.match).toBe(callMatch("Shell", { command: "/bin/zsh -lc 'echo hi'", cwd: "/tmp/ws" }))
    expect(run.asked[0]!.match).not.toBe(callMatch("Shell", { command: "/bin/zsh -lc 'echo hi'", cwd: "/elsewhere" }))
    // toolId is the id of the command's tool card (namespaced by thread).
    expect(run.asked[0]!.toolId).toBe("codex:thr-approve:exec-a1")
    expect(run.asked[0]!.options).toEqual(CODEX_PERMISSION_OPTIONS)
    // acceptForSession covers this command only, and the label says so.
    expect(run.asked[0]!.options.find((option) => option.id === "acceptForSession")?.label).toBe("本会话允许这条命令")
    expect(statusAtAsk).toEqual(["pending"])
    expect(answerTo(log(), 0)).toEqual({ jsonrpc: "2.0", id: 0, result: { decision } })
    const tool = lastTool(run.events, "codex:thr-approve:exec-a1")
    expect(tool.status).toBe(finalStatus)
    if (finalStatus === "completed") expect(tool).toMatchObject({ output: "hi\n", exitCode: 0 })
    const texts = of(run.events, "text").map((event) => event.text)
    expect(texts).toEqual(decision === "cancel" ? ["Cancelled."] : ["Output: hi"])
  })

  test("serverRequest/resolved withdraws the card and the request is not answered", async () => {
    const { adapter, log } = replay("withdraw")
    let finished = false
    let withdrawnWhileRunning = false
    const run = context({
      askPermission: (_request, withdraw) =>
        new Promise((resolve) =>
          withdraw?.addEventListener("abort", () => {
            withdrawnWhileRunning = !finished
            resolve(null)
          }),
        ),
    })
    await adapter.reply("Run echo hi", run.ctx)
    finished = true
    await Bun.sleep(50)
    expect(withdrawnWhileRunning).toBe(true)
    expect(answerTo(log(), 0)).toBeUndefined()
    expect(lastTool(run.events, "codex:thr-withdraw:exec-w1").status).toBe("cancelled")
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["Cancelled."])
  })

  test.each([
    ["accept", "completed"],
    ["decline", "declined"],
  ] as const)("file change approval %s carries the diffs of the earlier fileChange item", async (decision, finalStatus) => {
    const { adapter, log } = replay("filechange")
    const run = context({
      permissionMode: "acceptEdits",
      askPermission: async (request) => {
        run.asked.push(request)
        return decision
      },
    })
    await adapter.reply("Create note.txt", run.ctx)
    const diffs = [
      { path: "/tmp/ws/note.txt", newText: "hello from codex.\n" },
      { path: "/tmp/ws/old.txt", patch: "@@ -1 +1,2 @@\n hello\n+second line\n" },
    ]
    expect(run.asked[0]).toMatchObject({ tool: "Edit", kind: "edit", detail: "/tmp/ws/note.txt\n/tmp/ws/old.txt", diffs })
    expect(run.asked[0]!.options.map((option) => option.id)).toEqual(["accept", "acceptForSession", "decline", "cancel"])
    // On a file change it covers the same files.
    expect(run.asked[0]!.options.find((option) => option.id === "acceptForSession")?.label).toBe("本会话允许改这些文件")
    expect(answerTo(log(), 0)).toEqual({ jsonrpc: "2.0", id: 0, result: { decision } })
    expect(lastTool(run.events, "codex:thr-edit:exec-f1")).toMatchObject({ status: finalStatus, diffs })
  })

  test("interrupt sends turn/interrupt, cancels the running tool and keeps partial text", async () => {
    const { adapter, log } = replay("interrupt")
    const run = context({}, (event) => {
      if (event.type === "tool" && event.status === "running") run.abort.abort()
    })
    await adapter.reply("sleep 30", run.ctx)
    expect(requests(log(), "turn/interrupt")).toEqual([{ threadId: "thr-int", turnId: "turn-i1" }])
    expect(lastTool(run.events, "codex:thr-int:exec-i1").status).toBe("cancelled")
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["Running sleep 30"])
    expect(of(run.events, "usage")).toHaveLength(1)
  })

  test("an unanswered interrupt asks thread/read; an idle thread ends the turn as interrupted", async () => {
    const { adapter, log } = replay("interrupt-silent", { interruptGraceMs: 100 })
    const run = context({}, (event) => {
      if (event.type === "tool" && event.status === "running") run.abort.abort()
    })
    const started = Date.now()
    await adapter.reply("sleep 30", run.ctx)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(requests(log(), "thread/read")).toEqual([{ threadId: "thr-silent" }])
    expect(lastTool(run.events, "codex:thr-silent:exec-q1").status).toBe("cancelled")
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["Cancelled."])
  })

  test("an unanswered interrupt on a thread thread/read reports active waits for the thread's idle", async () => {
    // The fixture sends idle 400 ms after thread/read. A synthesized end at the grace would let the next turn/start
    // steer the still-running turn.
    const { adapter, log } = replay("interrupt-active", { interruptGraceMs: 100 })
    const run = context({}, (event) => {
      if (event.type === "tool" && event.status === "running") run.abort.abort()
    })
    const started = Date.now()
    await adapter.reply("sleep 30", run.ctx)
    expect(Date.now() - started).toBeGreaterThanOrEqual(450)
    expect(requests(log(), "thread/read")).toEqual([{ threadId: "thr-busy" }])
    expect(lastTool(run.events, "codex:thr-busy:exec-q1").status).toBe("cancelled")
  })

  test("turn/completed while the thread is still active waits for its idle", async () => {
    const { adapter, log } = replay("completed-active")
    const run = context()
    const started = Date.now()
    await adapter.reply("go", run.ctx)
    expect(Date.now() - started).toBeGreaterThanOrEqual(350)
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["done"])
    expect(requests(log(), "thread/read")).toEqual([])
    expect(run.events.at(-1)).toMatchObject({ type: "lifecycle", phase: "terminal", terminalStatus: "completed", pendingFinalization: false })
  })

  test("a completed Codex turn reconciles idle when the status notification was missed", async () => {
    const { adapter, log } = replay("completed-stale-active")
    const run = context()
    await Promise.race([
      adapter.reply("go", run.ctx),
      Bun.sleep(8_000).then(() => { throw new Error("the completed turn remained active") }),
    ])
    expect(requests(log(), "thread/read")).toEqual([{ threadId: "thr-busy" }, { threadId: "thr-busy" }])
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["done"])
    expect(run.events.at(-1)).toMatchObject({ type: "lifecycle", phase: "terminal", terminalStatus: "completed", pendingFinalization: false })
  }, 9_000)

  test("a turn whose turn/completed is in refuses a steer", async () => {
    const { adapter, log } = replay("completed-active")
    let steered: Promise<boolean> | undefined
    const run = context({}, (event) => {
      if (event.type === "lifecycle" && event.phase === "terminal" && !steered) steered = adapter.steer!("s1", "one more")
    })
    await adapter.reply("go", run.ctx)
    expect(await Promise.race([steered!, Bun.sleep(1000).then(() => "hung" as const)])).toBe(false)
    expect(requests(log(), "turn/steer")).toEqual([])
  })

  test("a turn Codex starts on the thread before going idle is adopted, not dropped", async () => {
    const { adapter } = replay("continue-adopt")
    const run = context()
    await adapter.reply("go", run.ctx)
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["first", "second"])
    expect(of(run.events, "nativeTurn").map((event) => event.turnId)).toEqual(["turn-c1", "turn-c2"])
    expect(of(run.events, "replyDisposition")).toEqual([{ type: "replyDisposition", value: "present", nativeMessageIds: ["msg_c1", "msg_c2"] }])
    expect(run.events.at(-1)).toMatchObject({ type: "lifecycle", phase: "terminal", terminalStatus: "completed", pendingFinalization: false })
  })

  test("a subagent's approval after its parent's turn opens a continuation and is asked, not cancelled", async () => {
    const { adapter, log } = replay("subagent-late-approval")
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "codex" }
    await adapter.reply("Check with a subagent", context({ executionIdentity: identity }).ctx)
    await waitFor(() => offers.length === 1)
    expect(offers[0]).toMatchObject({ key: "approval:thr-child:0", delivery: "buffered", detail: "Subagent asks to run: sleep 20 && echo CHILD_DONE" })
    expect(answerTo(log(), 0)).toBeUndefined()
    const asked: PermissionRequest[] = []
    const later = context({
      executionIdentity: { ...identity, turnId: "t2" },
      nativeId: "thr-sub",
      continuation: { key: offers[0]!.key, delivery: "buffered" },
      askPermission: async (request) => {
        asked.push(request)
        return "accept"
      },
    })
    await adapter.reply(offers[0]!.detail, later.ctx)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ tool: "Shell", kind: "execute", detail: "sleep 20 && echo CHILD_DONE" })
    expect(asked[0]!.toolId).toBeUndefined()
    await waitFor(() => answerTo(log(), 0) !== undefined)
    expect(answerTo(log(), 0)).toEqual({ jsonrpc: "2.0", id: 0, result: { decision: "accept" } })
    // Nothing was sent to Codex for the continuation itself, and the child's completion does not open an extra turn.
    expect(requests(log(), "turn/start")).toHaveLength(1)
    expect(of(later.events, "replyDisposition")).toEqual([{ type: "replyDisposition", value: "not_applicable", nativeMessageIds: [] }])
    await Bun.sleep(80)
    expect(offers).toHaveLength(1)
  })

  test("a subagent's card still open when its parent's turn ends moves to a continuation instead of going unanswered", async () => {
    const { adapter, log } = replay("subagent-orphan-approval")
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "codex" }
    const first = context({
      executionIdentity: identity,
      // The daemon withdraws an open card when its turn ends.
      askPermission: (request, withdraw) => {
        first.asked.push(request)
        return new Promise((resolve) => withdraw?.addEventListener("abort", () => resolve(null)))
      },
    })
    await adapter.reply("Check with a subagent", first.ctx)
    expect(first.asked).toHaveLength(1)
    await waitFor(() => offers.length === 1)
    expect(offers[0]).toMatchObject({ key: "approval:thr-child:0", delivery: "buffered" })
    expect(answerTo(log(), 0)).toBeUndefined()
    const later = context({
      nativeId: "thr-sub",
      continuation: { key: offers[0]!.key, delivery: "buffered" },
      askPermission: async () => "accept",
    })
    await adapter.reply(offers[0]!.detail, later.ctx)
    await waitFor(() => answerTo(log(), 0) !== undefined)
    expect(answerTo(log(), 0)).toEqual({ jsonrpc: "2.0", id: 0, result: { decision: "accept" } })
  })

  test("a stop answers a held subagent approval with cancel", async () => {
    const { adapter, log } = replay("subagent-late-approval")
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    await adapter.reply("Check with a subagent", context({ executionIdentity: { sessionId: "s1", turnId: "t1", generation: 0, agentId: "codex" } }).ctx)
    await waitFor(() => offers.length === 1)
    adapter.cancelContinuation!("s1")
    await waitFor(() => answerTo(log(), 0) !== undefined)
    expect(answerTo(log(), 0)).toEqual({ jsonrpc: "2.0", id: 0, result: { decision: "cancel" } })
  })

  test("steer goes to the active turn with expectedTurnId; no turn means false", async () => {
    const { adapter, log } = replay("steer")
    let steered: Promise<boolean> | undefined
    const run = context({}, (event) => {
      if (event.type === "tool" && event.status === "running" && !steered) steered = adapter.steer!("s1", "Also say CHERRY.")
    })
    await adapter.reply("sleep 6", run.ctx)
    expect(await steered).toBe(true)
    expect(requests(log(), "turn/steer")).toEqual([
      {
        threadId: "thr-steer",
        expectedTurnId: "turn-s1",
        clientUserMessageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        input: [{ type: "text", text: "Also say CHERRY.", text_elements: [] }],
      },
    ])
    expect(of(run.events, "text").at(-1)?.text).toBe("done CHERRY")
    expect(await adapter.steer!("s1", "late")).toBe(false)
    expect(await adapter.steer!("other", "none")).toBe(false)
  })

  test("steer sends image attachments as localImage entries", async () => {
    const { adapter, log } = replay("steer")
    let steered: Promise<boolean> | undefined
    const run = context({}, (event) => {
      if (event.type === "tool" && event.status === "running" && !steered) {
        steered = adapter.steer!("s1", "Also inspect this.", [{ path: "/tmp/shot.png", mediaType: "image/png", bytes: 4 }])
      }
    })
    await adapter.reply("sleep 6", run.ctx)
    expect(await steered).toBe(true)
    expect(requests(log(), "turn/steer")).toEqual([
      {
        threadId: "thr-steer",
        expectedTurnId: "turn-s1",
        clientUserMessageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        input: [
          { type: "text", text: "Also inspect this.", text_elements: [] },
          { type: "localImage", path: "/tmp/shot.png" },
        ],
      },
    ])
  })

  test("after an app-server crash the next turn respawns and resumes the thread", async () => {
    const { adapter, log } = replay("resume")
    const first = context()
    await adapter.reply("first", first.ctx)
    expect(of(first.events, "native")).toEqual([{ type: "native", nativeId: "thr-resume" }])
    await waitFor(() => log().some((entry) => entry.exit !== undefined))
    await Bun.sleep(100)

    const second = context({ nativeId: "thr-resume" })
    await adapter.reply("second", second.ctx)
    const wire = log()
    const relaunch = wire.slice(wire.findIndex((entry) => entry.spawn === 2))
    expect(requests(relaunch, "thread/resume")).toEqual([
      { threadId: "thr-resume", excludeTurns: true, cwd: "/tmp/ws", approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "workspace-write" },
    ])
    expect(requests(relaunch, "thread/start")).toEqual([])
    expect(of(second.events, "native")).toEqual([])
    expect(of(second.events, "text").map((event) => event.text)).toEqual(["second, still remembering first"])
    // The replayed update belongs to turn-x1 and is not counted again.
    expect(of(second.events, "usage")[0]?.usage).toEqual({
      inputTokens: 590,
      outputTokens: 10,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      contextUsed: 1500,
      contextSize: 258400,
    })
  })

  test("an app-server exit during turn/start fails that turn without an unhandled rejection", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    cleanup.push(() => void process.off("unhandledRejection", onUnhandled))
    const { adapter, log } = replay("exit-on-turn-start")
    const run = context()
    await expect(adapter.reply("hi", run.ctx)).rejects.toThrow(/exited/)
    expect(requests(log(), "turn/start")).toHaveLength(1)
    await Bun.sleep(50)
    expect(unhandled).toEqual([])
  })

  test("a vanished thread falls back to a fresh thread", async () => {
    const { adapter, log } = replay("resume-missing")
    const run = context({ nativeId: "thr-gone" })
    await adapter.reply("hi", run.ctx)
    expect(requests(log(), "thread/resume")[0]).toMatchObject({ threadId: "thr-gone" })
    expect(of(run.events, "native")).toEqual([{ type: "native", nativeId: "thr-new" }])
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["fresh start"])
  })

  test("a copy forks its source thread with thread/fork and sends the plain text (v48 B)", async () => {
    const { adapter, log } = replay("fork")
    const run = context({ forkFrom: "thr-source", carryOver: "User: remember PINEAPPLE" })
    await adapter.reply("which word", run.ctx)
    expect(requests(log(), "thread/fork")[0]).toMatchObject({ threadId: "thr-source", excludeTurns: true, cwd: "/tmp/ws" })
    expect(requests(log(), "thread/start")).toEqual([])
    expect(of(run.events, "native")).toEqual([{ type: "native", nativeId: "thr-fork" }])
    expect(requests(log(), "turn/start")[0]).toMatchObject({ threadId: "thr-fork", input: [{ type: "text", text: "which word" }] })
  })

  test("a copy whose source thread is gone starts a thread and carries the transcript in the text", async () => {
    const { adapter, log } = replay("fork-missing")
    const run = context({ forkFrom: "thr-gone", carryOver: "User: remember PINEAPPLE" })
    await adapter.reply("which word", run.ctx)
    expect(of(run.events, "native")).toEqual([{ type: "native", nativeId: "thr-new" }])
    const text = (requests(log(), "turn/start")[0] as { input: Array<{ text: string }> }).input[0]!.text
    expect(text).toContain("User: remember PINEAPPLE")
    expect(text.endsWith("which word")).toBe(true)
  })

  test("detect reads the account and listModels pages through model/list on the shared app-server", async () => {
    const { adapter, log } = replay("handshake")
    expect(await adapter.detect!()).toEqual({ available: true })
    expect(await adapter.listModels!()).toEqual([
      {
        id: "gpt-6.1-sol",
        label: "GPT-6.1-Sol",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "low",
        isDefault: true,
        speeds: [
          { id: "default", label: "Standard", description: "Standard speed" },
          { id: "priority", label: "Fast", description: "2x speed, increased usage" },
        ],
        defaultSpeed: "default",
      },
      { id: "gpt-6-luna", label: "GPT-6-Luna", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
      { id: "gpt-5.6-luna", label: "GPT-5.6-Luna", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
    ])
    expect(requests(log(), "model/list")).toEqual([{}, { cursor: "page-2" }])
    expect(log().filter((entry) => entry.spawn !== undefined)).toHaveLength(1)
  })

  test("a newer auth.json replaces the idle app-server before the next read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-auth-"))
    const auth = join(dir, "auth.json")
    writeFileSync(auth, "{}")
    const stale = new Date(Date.now() - 60_000)
    utimesSync(auth, stale, stale)
    const { adapter, log } = replay("auth-refresh", { credentialFile: auth })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    expect(await adapter.detect!()).toEqual({ available: true })
    const first = adapter.processes!()[0]!.pid
    expect(await adapter.detect!()).toEqual({ available: true })
    expect(adapter.processes!()[0]!.pid).toBe(first)
    writeFileSync(auth, "{\"account\":\"refreshed\"}\n")
    expect(await adapter.detect!()).toEqual({ available: true })
    const started = Date.now()
    while (adapter.processes!().some((entry) => entry.pid === first)) {
      if (Date.now() - started > 3000) throw new Error("old app-server still running")
      await Bun.sleep(10)
    }
    expect(adapter.processes!()).toHaveLength(1)
    expect(adapter.processes!()[0]!.pid).not.toBe(first)
    expect(log().filter((entry) => entry.spawn !== undefined)).toHaveLength(2)
  })

  test("detect during thread/start keeps the app-server when auth.json is newer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-auth-"))
    const auth = join(dir, "auth.json")
    writeFileSync(auth, "{}")
    utimesSync(auth, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const { adapter, log } = replay("auth-hold", { credentialFile: auth })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const reply = adapter.reply("hi", context().ctx)
    await waitFor(() => requests(log(), "thread/start").length === 1)
    utimesSync(auth, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    const pid = adapter.processes!()[0]!.pid
    expect(await adapter.detect!()).toEqual({ available: true })
    expect(adapter.processes!()[0]!.pid).toBe(pid)
    expect(log().filter((entry) => entry.spawn !== undefined)).toHaveLength(1)
    await reply
  }, 10_000)

  test("a second reply during thread/start does not replace the app-server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-auth-"))
    const auth = join(dir, "auth.json")
    writeFileSync(auth, "{}")
    utimesSync(auth, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const { adapter, log } = replay("auth-hold", { credentialFile: auth })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const first = adapter.reply("hi", context().ctx)
    await waitFor(() => requests(log(), "thread/start").length === 1)
    utimesSync(auth, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    const second = adapter.reply("hi", context({ sessionId: "s2" }).ctx)
    await waitFor(() => requests(log(), "thread/start").length === 2)
    expect(log().filter((entry) => entry.spawn !== undefined)).toHaveLength(1)
    expect(adapter.processes!()).toHaveLength(1)
    // The hold script answers account/read before either thread/start, so the turns can finish.
    expect(await adapter.detect!()).toEqual({ available: true })
    expect(log().filter((entry) => entry.spawn !== undefined)).toHaveLength(1)
    await first
    await second
  }, 10_000)

  test("a newer auth.json does not spawn until the old app-server has exited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-term-"))
    const auth = join(dir, "auth.json")
    const logPath = join(dir, "order")
    writeFileSync(auth, "{}")
    utimesSync(auth, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const script = `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(logPath)}, "spawn " + process.pid + "\\n");
process.on("SIGTERM", () => { setTimeout(() => { fs.appendFileSync(${JSON.stringify(logPath)}, "term " + process.pid + "\\n"); process.exit(0); }, 400); });
for await (const line of console) { const m = JSON.parse(line); if (m.id === undefined) continue;
if (m.method === "initialize" || m.method === "account/read") console.log(JSON.stringify({ id: m.id, result: m.method === "account/read" ? { account: { type: "chatgpt" }, requiresOpenaiAuth: true } : {} })); }`
    const adapter = createCodexAdapter({ spec: SPEC, command: [process.execPath, "-e", script], credentialFile: auth })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    expect(await adapter.detect!()).toEqual({ available: true })
    const firstPid = adapter.processes!()[0]!.pid
    utimesSync(auth, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    expect(await adapter.detect!()).toEqual({ available: true })
    const text = readFileSync(logPath, "utf8")
    const termAt = text.indexOf(`term ${firstPid}`)
    const secondSpawn = text.indexOf("spawn ", text.indexOf("spawn ") + 1)
    expect(termAt).toBeGreaterThanOrEqual(0)
    expect(termAt).toBeLessThan(secondSpawn)
  }, 10_000)

  test("dispose during auth recycle does not start a replacement app-server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-term-"))
    const auth = join(dir, "auth.json")
    const logPath = join(dir, "order")
    writeFileSync(auth, "{}")
    utimesSync(auth, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const script = `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(logPath)}, "spawn " + process.pid + "\\n");
process.on("SIGTERM", () => { setTimeout(() => { fs.appendFileSync(${JSON.stringify(logPath)}, "term " + process.pid + "\\n"); process.exit(0); }, 400); });
for await (const line of console) { const m = JSON.parse(line); if (m.id === undefined) continue;
if (m.method === "initialize" || m.method === "account/read") console.log(JSON.stringify({ id: m.id, result: m.method === "account/read" ? { account: { type: "chatgpt" }, requiresOpenaiAuth: true } : {} })); }`
    const adapter = createCodexAdapter({ spec: SPEC, command: [process.execPath, "-e", script], credentialFile: auth })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    expect(await adapter.detect!()).toEqual({ available: true })
    const firstPid = adapter.processes!()[0]!.pid
    utimesSync(auth, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    const recycle = adapter.detect!()
    const disposed = adapter.dispose!()
    await expect(recycle).rejects.toThrow("codex adapter is stopped")
    await disposed
    const text = readFileSync(logPath, "utf8")
    expect(text.match(/spawn /g)).toHaveLength(1)
    expect(text).toContain(`term ${firstPid}`)
    expect(adapter.processes!()).toHaveLength(0)
    await expect(adapter.detect!()).rejects.toThrow("codex adapter is stopped")
    expect(readFileSync(logPath, "utf8").match(/spawn /g)).toHaveLength(1)
  }, 10_000)

  test("detect reports a logged-out account and a missing binary", async () => {
    const { adapter } = replay("logged-out")
    expect(await adapter.detect!()).toEqual({
      available: false,
      reason: "Codex 未登录。请在电脑上运行 codex login。",
      reasonCopy: { code: "agent_signed_out", args: { agent: "Codex", command: "codex login" }, text: "Codex 未登录。请在电脑上运行 codex login。" },
    })
    const missing: AgentAdapter = createCodexAdapter({ spec: SPEC, command: ["rudder-no-such-codex", "app-server"] })
    expect(await missing.detect!()).toEqual({ available: false, reason: "未找到命令 rudder-no-such-codex", reasonCopy: { code: "command_missing", args: { command: "rudder-no-such-codex" }, text: "未找到命令 rudder-no-such-codex" } })
  })

  test("limits reads every bucket, main first, then merges account/rateLimits/updated", async () => {
    const { adapter, log } = replay("rate-limits")
    const first = await adapter.limits!()
    expect(first).toMatchObject({
      plan: "pro",
      credits: "12.40",
      windows: [
        { minutes: 300, usedPercent: 34, resetsAt: 1793400000_000 },
        { minutes: 10080, usedPercent: 61, resetsAt: 1793700000_000 },
        { limit: "GPT-6.1-Codex-Spark", minutes: 300, usedPercent: 8, resetsAt: 1793400000_000 },
        { limit: "GPT-6.1-Codex-Spark", minutes: 10080, usedPercent: 22, resetsAt: 1793700000_000 },
      ],
    })
    expect(requests(log(), "initialize")[0]).toMatchObject({
      capabilities: { optOutNotificationMethods: expect.not.arrayContaining(["account/rateLimits/updated"]) },
    })
    await Bun.sleep(400)
    // The sparse update carries only primary; plan, credits and the weekly window stay as read.
    const merged = await adapter.limits!()
    expect(merged?.plan).toBe("pro")
    expect(merged?.windows.slice(0, 2)).toEqual([
      { minutes: 300, usedPercent: 86, resetsAt: 1793400000_000 },
      { minutes: 10080, usedPercent: 61, resetsAt: 1793700000_000 },
    ])
    // Within the TTL the cache answers with the latest observation time.
    expect(merged?.updatedAt).toBeGreaterThan(first?.updatedAt ?? 0)
    await Bun.sleep(10)
    expect((await adapter.limits!())?.updatedAt).toBe(merged?.updatedAt)
    expect(requests(log(), "account/rateLimits/read")).toHaveLength(1)
  })

  test("limits is undefined when the account cannot read rate limits or the binary is missing", async () => {
    const { adapter } = replay("rate-limits-apikey")
    expect(await adapter.limits!()).toBeUndefined()
    const missing = createCodexAdapter({ spec: SPEC, command: ["rudder-no-such-codex", "app-server"] })
    expect(await missing.limits!()).toBeUndefined()
  })

  // Owner 2026-12-05: Codex dropped off the stats page whenever a read was slow, then popped back in.
  test("a read that times out is a failure to retry, not an account without limits", async () => {
    const { adapter } = replay("rate-limits-silent", { rateLimitsTimeoutMs: 50 })
    await expect(adapter.limits!()).rejects.toThrow("account/rateLimits/read")
  })

  test("a transient spawn or transport crash throws when rateLimits is unset so persisted quota survives restart", async () => {
    const crashing = createCodexAdapter({ spec: SPEC, command: ["sh", "-c", "exit 1"] })
    cleanup.push(() => crashing.dispose?.())
    await expect(crashing.limits!()).rejects.toThrow()
  })

  test("a malformed item does not stop the reader; plan updates become plan events", async () => {
    const { adapter } = replay("edge")
    const run = context()
    const outcome = adapter.reply("go", run.ctx).then(() => "done")
    expect(await Promise.race([outcome, Bun.sleep(3000).then(() => "stuck")])).toBe("done")
    expect(lastTool(run.events, "codex:thr-edge:fc-e1")).toMatchObject({ kind: "edit", diffs: [{ path: "/tmp/ws/a.txt", patch: "hello\n" }] })
    expect(of(run.events, "plan")).toEqual([
      {
        type: "plan",
        id: "codex:thr-edge:turn-e1:plan",
        entries: [
          { content: "Read", status: "completed" },
          { content: "Write", status: "in_progress" },
          { content: "Test", status: "pending" },
        ],
      },
    ])
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["done"])
    expect(SPEC.capabilities.plan).toBe(true)
  })

  test("abort while the app-server is still starting ends the turn at once", async () => {
    const adapter = createCodexAdapter({ spec: SPEC, command: ["sh", "-c", "while read line; do :; done"] })
    cleanup.push(() => adapter.dispose?.())
    const run = context()
    setTimeout(() => run.abort.abort(), 100)
    const outcome = adapter.reply("hi", run.ctx).then(() => "done")
    expect(await Promise.race([outcome, Bun.sleep(3000).then(() => "stuck")])).toBe("done")
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["Cancelled."])
  })

  test("dispose kills an app-server that ignores SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-term-"))
    const pidFile = join(dir, "pid")
    const script = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on("SIGTERM", () => {});
for await (const line of console) { const m = JSON.parse(line); if (m.id !== undefined) console.log(JSON.stringify({ id: m.id, result: { data: [], nextCursor: null } })) }
await Bun.sleep(1e9)`
    const adapter = createCodexAdapter({ spec: SPEC, command: [process.execPath, "-e", script] })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    expect(await adapter.listModels!()).toEqual([])
    await adapter.dispose!()
    const pid = Number(readFileSync(pidFile, "utf8"))
    expect(() => process.kill(pid, 0)).toThrow()
  }, 10_000)

  test("forget drops the loaded thread, so the next turn resumes it", async () => {
    const { adapter, log } = replay("forget")
    const first = context()
    await adapter.reply("one", first.ctx)
    adapter.forget!("s1")
    await adapter.reply("two", context({ nativeId: "thr-forget" }).ctx)
    expect(requests(log(), "thread/resume")).toEqual([
      { threadId: "thr-forget", excludeTurns: true, cwd: "/tmp/ws", approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "workspace-write" },
    ])
  })

  test("rewind reverts the thread before the first removed turn and unloads it; a refused revert says false", async () => {
    const { adapter, log } = replay("revert")
    const first = context()
    await adapter.reply("one", first.ctx)
    expect(first.events.filter((event) => event.type === "nativeTurn")).toEqual([{ type: "nativeTurn", nativeId: "thr-rv", turnId: "turn-r1" }])
    expect(await adapter.rewind!("s1", { nativeId: "thr-rv", beforeTurnId: "turn-r1" })).toBe(true)
    expect(requests(log(), "thread/revert")).toEqual([{ threadId: "thr-rv", beforeTurnId: "turn-r1" }])
    expect(requests(log(), "thread/unsubscribe")).toEqual([{ threadId: "thr-rv" }])
    // Unloaded: the next turn resumes with its own settings.
    await adapter.reply("two", context({ nativeId: "thr-rv" }).ctx)
    expect(requests(log(), "thread/resume")).toHaveLength(1)
    adapter.forget!("s1")
    expect(await adapter.rewind!("s1", { nativeId: "thr-rv" })).toBe(false)
    // Not loaded any more: resumed bare first, since thread/revert only sees loaded threads.
    expect(await adapter.rewind!("s1", { nativeId: "thr-rv", beforeTurnId: "turn-gone" })).toBe(false)
    expect(requests(log(), "thread/resume").at(-1)).toEqual({ threadId: "thr-rv", excludeTurns: true })
    expect(requests(log(), "thread/unsubscribe")).toEqual([{ threadId: "thr-rv" }, { threadId: "thr-rv" }, { threadId: "thr-rv" }])
  })

  test("thread/closed unloads the thread and drops the session from processes until it resumes", async () => {
    const { adapter, log } = replay("closed")
    await adapter.reply("one", context().ctx)
    await waitFor(() => adapter.processes!()[0]?.sessionIds.length === 0)
    await adapter.reply("two", context({ nativeId: "thr-closed" }).ctx)
    expect(requests(log(), "thread/resume")).toHaveLength(1)
    expect(adapter.processes!()[0]?.sessionIds).toEqual(["s1"])
  })

  // perf-1112 round two (R6): loaded threads stayed in app-server memory for as long as rudderd ran.
  test("a thread idle past threadIdleMs is unsubscribed like thread/closed; the next turn resumes it", async () => {
    const { adapter, log } = replay("unsubscribe", { threadIdleMs: 50 })
    await adapter.reply("one", context().ctx)
    expect(adapter.processes!()[0]?.sessionIds).toEqual(["s1"])
    await waitFor(() => requests(log(), "thread/unsubscribe").length === 1)
    expect(requests(log(), "thread/unsubscribe")).toEqual([{ threadId: "thr-idle" }])
    expect(adapter.processes!()[0]?.sessionIds).toEqual([])
    await adapter.reply("two", context({ nativeId: "thr-idle" }).ctx)
    expect(requests(log(), "thread/resume")).toHaveLength(1)
    expect(adapter.processes!()[0]?.sessionIds).toEqual(["s1"])
  })

  test("release(sessionId) unsubscribes an idle thread while keeping resume identity", async () => {
    const { adapter, log } = replay("unsubscribe", { threadIdleMs: 60_000 })
    await adapter.reply("one", context().ctx)
    expect(adapter.processes!()[0]?.sessionIds).toEqual(["s1"])
    adapter.release?.("s1")
    await waitFor(() => requests(log(), "thread/unsubscribe").length === 1)
    expect(requests(log(), "thread/unsubscribe")).toEqual([{ threadId: "thr-idle" }])
    expect(adapter.processes!()[0]?.sessionIds).toEqual([])
    await adapter.reply("two", context({ nativeId: "thr-idle" }).ctx)
    expect(requests(log(), "thread/resume")).toHaveLength(1)
    expect(adapter.processes!()[0]?.sessionIds).toEqual(["s1"])
  })

  test("lateResumeDuringUnsubscribeIsReleasedAfterThePendingAcknowledgement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-pending-"))
    const logPath = join(dir, "requests.jsonl")
    const script = `let first,release,loaded=false,count=0;const fs=require("fs");
for await(const line of console){const m=JSON.parse(line);const log=x=>fs.appendFileSync(${JSON.stringify(logPath)},JSON.stringify(x)+"\\n");log(m);const answer=(id,result)=>console.log(JSON.stringify({id,result}));
 if(m.method==="thread/resume"){if(first===undefined){first=m.id;continue}loaded=true;answer(m.id,{thread:{id:"thr-same"}});continue}
 if(m.method==="thread/unsubscribe"){loaded=false;if(release===undefined)release=m.id;else{answer(m.id,{status:"unsubscribed"});log({remoteLoaded:loaded})}continue}
 if(m.method==="model/list"){count++;if(count===1){loaded=true;answer(first,{thread:{id:"thr-same"}})}else if(count===2)answer(release,{status:"unsubscribed"});answer(m.id,{data:[],nextCursor:null});continue}
 if(m.method==="turn/start"){answer(m.id,{turn:{id:"turn-new",status:"inProgress",error:null}});console.log(JSON.stringify({method:"turn/completed",params:{threadId:"thr-same",turn:{id:"turn-new",status:"completed",error:null}}}));continue}
 if(m.id!==undefined)answer(m.id,{})
}`
    const { adapter } = replay("unsubscribe", { command: [process.execPath, "-e", script], threadIdleMs: 60_000 })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const entries = (): Array<{ method?: string; remoteLoaded?: boolean }> => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : []
    const run = context({ nativeId: "thr-same" })
    const old = adapter.reply("old", run.ctx)
    await waitFor(() => entries().some(entry => entry.method === "thread/resume"))
    run.abort.abort()
    await old
    await adapter.reply("new", context({ nativeId: "thr-same" }).ctx)
    adapter.forget!("s1")
    await waitFor(() => entries().some(entry => entry.method === "thread/unsubscribe"))
    await adapter.listModels!()
    await adapter.listModels!()
    await waitFor(() => entries().some(entry => entry.remoteLoaded === false))
    expect(entries().filter(entry => entry.method === "thread/unsubscribe")).toHaveLength(2)
    expect(adapter.processes!()[0]?.sessionIds).toEqual([])
  })

  test.each(["failed", "forgotten"])("lateSetupReleasesAfterReplacementIsGone: %s", async replacement => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-owner-"))
    const logPath = join(dir, "requests.jsonl")
    const script = `let first; const fs=require("fs");
for await (const line of console) {
 const m=JSON.parse(line); fs.appendFileSync(${JSON.stringify(logPath)}, line+"\\n");
 const answer=(id,result)=>console.log(JSON.stringify({id,result}));
 if(m.method==="thread/resume") { if(first===undefined) { first=m.id; continue }; if(${JSON.stringify(replacement)}==="failed") console.log(JSON.stringify({id:m.id,error:{code:-32000,message:"temporary resume failure"}})); else answer(m.id,{thread:{id:"thr-same"}}); continue }
 if(m.method==="model/list") { answer(first,{thread:{id:"thr-same"}}); answer(m.id,{data:[],nextCursor:null}); continue }
 if(m.method==="turn/start") { answer(m.id,{turn:{id:"turn-new",status:"inProgress",error:null}}); console.log(JSON.stringify({method:"turn/completed",params:{threadId:"thr-same",turn:{id:"turn-new",status:"completed",error:null}}})); continue }
 if(m.id!==undefined) answer(m.id,{})
}`
    const { adapter } = replay("unsubscribe", { command: [process.execPath, "-e", script], threadIdleMs: 60_000 })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const methods = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line).method as string) : []
    const run = context({ nativeId: "thr-same" })
    const old = adapter.reply("old", run.ctx)
    await waitFor(() => methods().includes("thread/resume"))
    run.abort.abort()
    await old
    const next = adapter.reply("new", context({ nativeId: "thr-same" }).ctx)
    if (replacement === "failed") await expect(next).rejects.toThrow("temporary resume failure")
    else await next
    adapter.forget!("s1")
    const before = methods().filter(method => method === "thread/unsubscribe").length
    await adapter.listModels!()
    await waitFor(() => methods().filter(method => method === "thread/unsubscribe").length > before)
    expect(adapter.processes!()[0]?.sessionIds).toEqual([])
  })

  test("staleSetupCannotUnsubscribeTheThreadClaimedByItsReplacement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-claim-"))
    const logPath = join(dir, "requests.jsonl")
    const script = `let first; const fs=require("fs");
for await (const line of console) {
 const m=JSON.parse(line); fs.appendFileSync(${JSON.stringify(logPath)}, line+"\\n");
 const answer=(id,result)=>console.log(JSON.stringify({id,result}));
 if(m.method==="thread/resume") { if(first===undefined) { first=m.id; continue }; answer(m.id,{thread:{id:"thr-same"}}); answer(first,{thread:{id:"thr-same"}}); continue }
 if(m.method==="turn/start") { answer(m.id,{turn:{id:"turn-new",status:"inProgress",error:null}}); console.log(JSON.stringify({method:"turn/completed",params:{threadId:"thr-same",turn:{id:"turn-new",status:"completed",error:null}}})); continue }
 if(m.id!==undefined) answer(m.id,{})
}`
    const { adapter } = replay("unsubscribe", { command: [process.execPath, "-e", script], threadIdleMs: 60_000 })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const methods = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line).method as string) : []
    const run = context({ nativeId: "thr-same" })
    const old = adapter.reply("old", run.ctx)
    await waitFor(() => methods().includes("thread/resume"))
    run.abort.abort()
    await old
    await adapter.reply("new", context({ nativeId: "thr-same" }).ctx)
    expect(methods()).not.toContain("thread/unsubscribe")
    expect(adapter.processes!()[0]?.sessionIds).toEqual(["s1"])
  })

  test("forgetDuringAbortedSetupUnsubscribesTheLateThread", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-late-"))
    const logPath = join(dir, "requests.jsonl")
    const script = `let start; const fs=require("fs");
for await (const line of console) {
 const m=JSON.parse(line); fs.appendFileSync(${JSON.stringify(logPath)}, line+"\\n");
 const answer=(id,result)=>console.log(JSON.stringify({id,result}));
 if(m.method==="thread/start") { start=m.id; continue }
 if(m.method==="model/list") { answer(start,{thread:{id:"thr-late"}}); answer(m.id,{data:[],nextCursor:null}); continue }
 if(m.id!==undefined) answer(m.id,m.method==="thread/unsubscribe"?{status:"unsubscribed"}:{})
}`
    const { adapter } = replay("unsubscribe", { command: [process.execPath, "-e", script], threadIdleMs: 60_000 })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const methods = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line).method as string) : []
    const run = context()
    const reply = adapter.reply("one", run.ctx)
    await waitFor(() => methods().includes("thread/start"))
    run.abort.abort()
    await reply
    adapter.forget!("s1")
    await adapter.listModels!()
    await waitFor(() => methods().includes("thread/unsubscribe"))
    expect(methods().filter(method => method === "thread/unsubscribe")).toHaveLength(1)
    expect(methods()).not.toContain("turn/start")
    expect(adapter.processes!()[0]?.sessionIds).toEqual([])
  })

  test("forgetUnsubscribesBeforeIdleExpires", async () => {
    const { adapter, log } = replay("unsubscribe", { threadIdleMs: 60_000 })
    await adapter.reply("one", context().ctx)
    adapter.forget!("s1")
    await waitFor(() => requests(log(), "thread/unsubscribe").length === 1)
    expect(requests(log(), "thread/unsubscribe")).toEqual([{ threadId: "thr-idle" }])
    await adapter.reply("two", context({ nativeId: "thr-idle" }).ctx)
    expect(log().filter(entry => entry.spawn !== undefined)).toHaveLength(1)
  })

  test("idleThenForgetUnsubscribesOnce", async () => {
    const { adapter, log } = replay("unsubscribe", { threadIdleMs: 30 })
    await adapter.reply("one", context().ctx)
    await waitFor(() => requests(log(), "thread/unsubscribe").length === 1)
    adapter.forget!("s1")
    await adapter.reply("two", context({ nativeId: "thr-idle" }).ctx)
    expect(requests(log(), "thread/unsubscribe")).toHaveLength(1)
  })

  test("forgetPreservesOtherLoadedThreads", async () => {
    const { adapter, log } = replay("forget-multiple", { threadIdleMs: 60_000 })
    await adapter.reply("one", context().ctx)
    await adapter.reply("two", context({ sessionId: "s2" }).ctx)
    const pid = adapter.processes!()[0]!.pid
    adapter.forget!("s1")
    adapter.forget!("s1")
    await waitFor(() => requests(log(), "thread/unsubscribe").length === 1)
    expect(requests(log(), "thread/unsubscribe")).toEqual([{ threadId: "thr-one" }])
    expect(adapter.processes!()).toEqual([{ agent: "codex", pid, sessionIds: ["s2"], shared: true }])
    expect(log().filter(entry => entry.spawn !== undefined)).toHaveLength(1)
  })

  test("forgetSupportsServersWithoutUnsubscribe", async () => {
    const { adapter, log } = replay("forget-legacy", { threadIdleMs: 60_000 })
    await adapter.reply("one", context().ctx)
    adapter.forget!("s1")
    await waitFor(() => requests(log(), "thread/unsubscribe").length === 1)
    await adapter.reply("two", context({ nativeId: "thr-idle" }).ctx)
    adapter.forget!("s1")
    expect(adapter.processes!()[0]?.sessionIds).toEqual([])
    expect(requests(log(), "thread/unsubscribe")).toHaveLength(1)
    expect(log().filter(entry => entry.spawn !== undefined)).toHaveLength(1)
  })

  test("availableDecisions only reorders the decisions it names", () => {
    expect(codexPermissionOptions(["accept", { acceptWithExecpolicyAmendment: {} }, "cancel"])).toEqual(CODEX_PERMISSION_OPTIONS)
    expect(codexPermissionOptions(["cancel", "accept"]).map((option) => option.id)).toEqual(["cancel", "acceptForSession", "decline", "accept"])
    expect(codexPermissionOptions(undefined)).toEqual(CODEX_PERMISSION_OPTIONS)
  })
})

describe("codex adapter · processes", () => {
  test("one shared app-server; sessions are the ones with a loaded thread", async () => {
    const { adapter } = replay("forget")
    expect(adapter.processes!()).toEqual([])
    await adapter.reply("one", context().ctx)
    const [entry, ...rest] = adapter.processes!()
    expect(rest).toEqual([])
    expect(entry).toMatchObject({ agent: "codex", sessionIds: ["s1"], shared: true })
    expect(() => process.kill(entry!.pid, 0)).not.toThrow()
    adapter.forget!("s1")
    expect(adapter.processes!()).toEqual([{ agent: "codex", pid: entry!.pid, sessionIds: [], shared: true }])
    await adapter.dispose!()
    expect(adapter.processes!()).toEqual([])
  })
})

describe("Codex skill discovery", () => {
  test("lists enabled plugin and project skills for the session directory", async () => {
    const { adapter, log } = replay("skills")
    expect(await adapter.listCommands?.("/tmp/ws")).toEqual([
      { name: "local", insert: "$local", kind: "skill", description: "Project", source: "project" },
      { name: "superpowers:brainstorming", insert: "$superpowers:brainstorming", kind: "skill", description: "Brainstorm", source: "plugin:superpowers" },
    ])
    expect(requests(log(), "skills/list")).toEqual([{ cwds: ["/tmp/ws"], forceReload: true }])
  })
  test("surfaces discovery errors rather than returning a partial local list", async () => {
    const { adapter } = replay("skills-error")
    await expect(adapter.listCommands?.("/tmp/ws")).rejects.toThrow("skills unavailable")
  })
  test("falls back for older app-servers without skills/list and includes cwd project skills", async () => {
    const { adapter } = replay("skills-legacy")
    const { codexCommands } = await import("../commands")
    const ws = mkdtempSync(join(tmpdir(), "rudder-codex-legacy-"))
    try {
      mkdirSync(join(ws, ".agents", "skills", "proj-sk"), { recursive: true })
      writeFileSync(join(ws, ".agents", "skills", "proj-sk", "SKILL.md"), "---\nname: proj-sk\ndescription: Legacy project skill\n---\n")
      const list = await adapter.listCommands?.(ws)
      expect(list).toEqual(await codexCommands(undefined, ws, "/tmp/codex-home"))
      expect(list).toContainEqual({
        name: "proj-sk",
        insert: "$proj-sk",
        kind: "skill",
        description: "Legacy project skill",
        source: "project",
      })
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })
  test("rejects malformed skill metadata", async () => {
    const { adapter } = replay("skills-invalid")
    await expect(adapter.listCommands?.("/tmp/ws")).rejects.toThrow("skills/list")
  })
})


describe("native CLI permission inheritance", () => {
  test("does not override configured thread or turn policy", async () => {
    const { adapter, log } = replay("reasoning")
    await adapter.reply("fixture", context({ permissionMode: "native" }).ctx)
    const thread = requests(log(), "thread/start")[0]
    const turn = requests(log(), "turn/start")[0]
    expect(thread).not.toHaveProperty("approvalPolicy")
    expect(thread).not.toHaveProperty("sandbox")
    expect(thread).not.toHaveProperty("approvalsReviewer")
    expect(turn).not.toHaveProperty("sandboxPolicy")
    expect(turn).not.toHaveProperty("approvalsReviewer")
  })

  test("reloads effective native policy after a previous explicit override", async () => {
    const { adapter, log } = replay("native-policy")
    await adapter.reply("fixture", context().ctx)
    await adapter.reply("fixture", context({ permissionMode: "native", nativeId: "thr-native" }).ctx)
    expect(requests(log(), "thread/unsubscribe")).toEqual([{ threadId: "thr-native" }])
    expect(requests(log(), "thread/resume")[0]).toMatchObject({
      threadId: "thr-native", approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user",
    })
    expect(requests(log(), "turn/start")[1]).not.toHaveProperty("sandboxPolicy")
  })
})


describe("native Plan collaboration", () => {
  test("plan enables native instructions and resets after leaving plan", async () => {
    const { adapter, log } = replay("basic")
    await adapter.reply("fixture", context({ permissionMode: "plan" }).ctx)
    await adapter.reply("fixture", context({ permissionMode: "ask", nativeId: "thr-basic" }).ctx)
    const turns = requests(log(), "turn/start")
    expect(turns[0]?.collaborationMode).toMatchObject({ mode: "plan", settings: { model: "gpt-6-luna", reasoning_effort: "low", developer_instructions: null } })
    expect(turns[1]?.collaborationMode).toMatchObject({ mode: "default", settings: { developer_instructions: null } })
    expect(requests(log(), "initialize")[0]).toMatchObject({ capabilities: { experimentalApi: true } })
  })

  test("plan preserves a selected model and effort", async () => {
    const { adapter, log } = replay("reasoning")
    await adapter.reply("fixture", context({ permissionMode: "plan", model: "selected-model", effort: "high" }).ctx)
    expect(requests(log(), "turn/start")[0]?.collaborationMode).toEqual({
      mode: "plan", settings: { model: "selected-model", reasoning_effort: "high", developer_instructions: null },
    })
  })
})


test("MCP URL consent reaches the computer browser through Codex", async () => {
  const opened: string[] = []
  const { adapter, log } = replay("mcp-elicit-odd", { openUrl: async url => { opened.push(url) } })
  await adapter.reply("fixture", context({ askQuestion: async request => ({ [request.questions[0]!.question]: request.questions[0]!.options[0]!.label }) }).ctx)
  expect(opened).toEqual(["https://example.com/auth"])
  expect(answerTo(log(), 1)?.result).toEqual({ action: "accept", content: null, _meta: null })
})

test("invalid MCP form answers stay in the form until corrected", async () => {
  let attempts = 0
  const { adapter, log } = replay("mcp-elicit")
  await adapter.reply("fixture", context({
    askPermission: async () => "accept",
    askQuestion: async request => {
      attempts++
      const [toppings, size] = request.questions
      return { [toppings!.question]: ["cheese"], [size!.question]: attempts === 1 ? "invalid-size" : "Large" }
    },
  }).ctx)
  expect(attempts).toBe(2)
  expect(answerTo(log(), 1)?.result).toEqual({ action: "accept", content: { toppings: ["cheese"], size: "l" }, _meta: null })
})


test("native diagnostics reads inventories without starting a model turn", async () => {
  const { adapter, log } = replay("diagnostics")
  const result = await adapter.diagnostics!("/tmp/ws")
  expect(result.configRoot).toBe("/fixture/codex")
  expect(result.mcp.state).toBe("ready")
  expect(result.hooks.events).toEqual(["sessionStart"])
  expect(requests(log(), "thread/start")).toEqual([])
  expect(requests(log(), "turn/start")).toEqual([])
})

test("native default policy resolves through an ephemeral thread and releases it before resuming", async () => {
  const { adapter, log } = replay("native-default-policy")
  await adapter.reply("fixture", context({ permissionMode: "native", nativeId: "thr-native" }).ctx)
  expect(requests(log(), "thread/start")).toEqual([{ cwd: "/tmp/ws", ephemeral: true }])
  expect(requests(log(), "thread/unsubscribe")).toEqual([{ threadId: "thr-policy-probe" }])
  expect(requests(log(), "thread/resume")[0]).toMatchObject({ threadId: "thr-native", approvalPolicy: "on-request", sandbox: "read-only", approvalsReviewer: "user" })
  expect(requests(log(), "turn/start")).toHaveLength(1)
})

test("subagent notifications before turn/start response retain their original parent ordering", async () => {
  const {adapter}=replay("subagent-early")
  const offers:unknown[]=[]
  adapter.setContinuationSink!(offer => {offers.push(offer);return true})
  const run=context({executionIdentity:{sessionId:"rudder-1",turnId:"t1",generation:0,agentId:"codex"}})
  await adapter.reply("fixture",run.ctx)
  expect(offers).toEqual([])
  expect(run.events.filter(event => event.type === "tool" && event.tool === "Agent").at(-1)).toMatchObject({status:"completed",output:"CHILD REPORT: 3 failures"})
})

describe("Codex process supervision", () => {
  function writeCodexScript(dir: string, version: string, releasesWriter = true) {
    const file = join(dir, `codex-${version}.ts`)
    writeFileSync(
      file,
      `import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
const lock = ${JSON.stringify(join(dir, "thr-b.writer"))};
const mode = ${JSON.stringify(join(dir, "writer-mode"))};
const held = () => {
  if (!existsSync(lock)) return false;
  const pid = Number(readFileSync(lock, "utf8"));
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const dec = new TextDecoder();
let buf = "";
let turnCount = 0;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "codex/" + ${JSON.stringify(version)}, version: ${JSON.stringify(version)}, codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "thr-1", cwd: ${JSON.stringify(dir)}, status: { type: "idle" }, turns: [] } } });
      send({ method: "thread/started", params: { thread: { id: "thr-1" } } });
    } else if (msg.method === "thread/resume") {
      const threadId = msg.params.threadId;
      if (threadId === "thr-b") {
        if (held()) {
          send({ id: msg.id, error: { code: -32000, message: "thread thr-b already has an active writer" } });
          continue;
        }
        writeFileSync(lock, String(process.pid));
      }
      if (threadId === "thr-b" && existsSync(mode) && readFileSync(mode, "utf8") === "defer") {
        writeFileSync(mode, "waiting");
        while (readFileSync(mode, "utf8") === "waiting") await Bun.sleep(10);
      }
      const resumedId = threadId === "thr-b" && existsSync(mode) && readFileSync(mode, "utf8") === "wrong" ? "other-thread" : threadId;
      send({ id: msg.id, result: { thread: { id: resumedId } } });
    } else if (msg.method === "thread/unsubscribe") {
      if (${releasesWriter} && msg.params.threadId === "thr-b" && existsSync(lock) && readFileSync(lock, "utf8") === String(process.pid)) unlinkSync(lock);
      send({ id: msg.id, result: {} });
    } else if (msg.method === "turn/start") {
      turnCount += 1;
      const turnId = "turn-" + turnCount;
      send({ id: msg.id, result: { turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      send({ method: "turn/started", params: { threadId: msg.params.threadId, turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      if (msg.params.input?.[0]?.text === "askOnce") {
        send({ id: 900 + turnCount, method: "item/commandExecution/requestApproval", params: { threadId: msg.params.threadId, turnId, itemId: "cmd-1", command: "echo hi" } });
      } else {
        send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId, item: { type: "agentMessage", id: "msg-" + turnCount, text: "ok-" + ${JSON.stringify(version)} } } });
        send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "completed", error: null } } });
      }
    } else if (typeof msg.id === "number" && msg.id > 900 && msg.result && turnCount > 0) {
      send({ method: "item/completed", params: { threadId: "thr-1", turnId: "turn-" + (msg.id - 900), item: { type: "agentMessage", id: "msg-1", text: "approved-" + ${JSON.stringify(version)} } } });
      send({ method: "turn/completed", params: { threadId: "thr-1", turn: { id: "turn-" + (msg.id - 900), status: "completed", error: null } } });
    } else if (msg.method === "thread/list") {
      send({ id: msg.id, result: { data: [{ id: "ext-1", cwd: ${JSON.stringify(dir)}, name: "from-" + ${JSON.stringify(version)}, updatedAt: Math.floor(Date.now() / 1000) }], nextCursor: null } });
    }
  }
}
`,
    )
    return file
  }

  function writeWrapper(bin: string, scriptPath: string) {
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`, { mode: 0o755 })
    chmodSync(bin, 0o755)
  }

  test("hands an idle thread off while a different thread keeps the retiring writer alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-writer-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const lock = join(dir, "thr-b.writer")
    const adapter = createCodexAdapter({
      spec: SPEC, command: [process.execPath, writeCodexScript(dir, "0.173.0")],
      lockHolders: async () => existsSync(lock) ? new Map([["thr-b", [Number(readFileSync(lock, "utf8"))]]]) : new Map(),
    })
    cleanup.push(() => adapter.dispose?.())
    await adapter.reply("hello", context({ cwd: dir, sessionId: "b", nativeId: "thr-b" }).ctx)
    const oldPid = adapter.processes!()[0]!.pid
    let allow!: (choice: string) => void
    let ready!: () => void
    const asked = new Promise<void>(resolve => { ready = resolve })
    const a = adapter.reply("askOnce", context({
      cwd: dir, sessionId: "a",
      askPermission: () => new Promise(resolve => { allow = resolve; ready() }),
    }).ctx)
    await asked
    try {
      expect(await adapter.recycleProcess!(oldPid, "high_memory_soft")).toBe("draining")
      const b = context({ cwd: dir, sessionId: "b", nativeId: "thr-b" })
      await adapter.reply("hello again", b.ctx)
      expect(of(b.events, "text").map(event => event.text)).toEqual(["ok-0.173.0"])
      expect(Number(readFileSync(lock, "utf8"))).not.toBe(oldPid)
      expect(adapter.processStats!().find(p => p.pid === oldPid)).toMatchObject({ busy: true, draining: true })
    } finally {
      allow("accept")
      await a
    }
  })

  test.each([false, true])("a hard-breach replacement waits for the writer and preserves identity (wrong identity=%s)", async (wrongIdentity) => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-hard-replacement-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const lock = join(dir, "thr-b.writer")
    const adapter = createCodexAdapter({
      spec: SPEC, command: [process.execPath, writeCodexScript(dir, "0.173.0", false)],
      lockHolders: async () => {
        if (!existsSync(lock)) return new Map()
        const pid = Number(readFileSync(lock, "utf8"))
        try { process.kill(pid, 0); return new Map([["thr-b", [pid]]]) } catch { return new Map() }
      },
    })
    cleanup.push(() => adapter.dispose?.())
    await adapter.reply("hello", context({ cwd: dir, sessionId: "b", nativeId: "thr-b" }).ctx)
    const oldPid = adapter.processes!()[0]!.pid
    const ready = Promise.withResolvers<void>()
    const approval = Promise.withResolvers<string>()
    const a = adapter.reply("askOnce", context({
      cwd: dir, sessionId: "a", askPermission: () => { ready.resolve(); return approval.promise },
    }).ctx)
    await ready.promise
    try {
      adapter.observeProcessMemory!(oldPid, true, "normal")
      expect(await adapter.recycleProcess!(oldPid, "high_memory_soft")).toBe("draining")
      if (wrongIdentity) writeFileSync(join(dir, "writer-mode"), "wrong")
      const next = context({ cwd: dir, sessionId: "b", nativeId: "thr-b" })
      const resumed = adapter.reply("continue once", next.ctx)
      await waitFor(() => adapter.processes!().length === 2)
      expect(of(next.events, "text")).toEqual([])
      approval.resolve("accept")
      await a
      if (wrongIdentity) {
        await expect(resumed).rejects.toThrow("did not confirm the original thread")
        expect(of(next.events, "text")).toEqual([])
      } else {
        await resumed
        expect(of(next.events, "text").map((event) => event.text)).toEqual(["ok-0.173.0"])
      }
    } finally {
      approval.resolve("accept")
      await a
    }
  })

  test("retirement during native resume does not cancel the accepted send", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-preparing-retirement-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const marker = join(dir, "writer-mode")
    writeFileSync(marker, "defer")
    const adapter = createCodexAdapter({
      spec: SPEC, command: [process.execPath, writeCodexScript(dir, "0.173.0")],
    })
    cleanup.push(() => adapter.dispose?.())
    const run = context({ cwd: dir, sessionId: "b", nativeId: "thr-b" })
    const reply = adapter.reply("continue once", run.ctx)
    try {
      await waitFor(() => readFileSync(marker, "utf8") === "waiting")
      const pid = adapter.processes!()[0]!.pid
      expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
    } finally {
      writeFileSync(marker, "released")
      await reply
    }
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["ok-0.173.0"])
    await waitFor(() => adapter.processes!().length === 0)
  })

  test("replaces an idle codex app-server when binary or diskVersion upgrades", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-upgrade-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const bin = join(dir, "codex")
    const s1 = writeCodexScript(dir, "0.163.0")
    const s2 = writeCodexScript(dir, "0.165.0")
    writeWrapper(bin, s1)
    utimesSync(bin, 1_000, 1_000)

    let diskVer = "0.163.0"
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [bin, "app-server"],
      diskVersion: () => diskVer,
      lifecycleLog,
      lockHolders: async () => new Map(),
    })
    cleanup.push(() => adapter.dispose?.())

    const r1 = context({ cwd: dir })
    await adapter.reply("hello", r1.ctx)
    const pid1 = adapter.processes!()[0]!.pid
    expect(of(r1.events, "text").map((e) => e.text)).toEqual(["ok-0.163.0"])

    // Replace binary on disk with preserved mtime + bumped diskVersion.
    writeWrapper(bin, s2)
    utimesSync(bin, 1_000, 1_000)
    diskVer = "0.165.0"

    const r2 = context({ cwd: dir, nativeId: "thr-1" })
    await adapter.reply("hello", r2.ctx)
    const pid2 = adapter.processes!()[0]!.pid
    expect(pid2).not.toBe(pid1)
    expect(of(r2.events, "text").map((e) => e.text)).toEqual(["ok-0.165.0"])

    // Only diskVersion bumps (wrapper unchanged).
    diskVer = "0.166.0"
    const listed = await adapter.listExternal!({ since: 0, limit: 10 })
    expect(listed).toHaveLength(1)
    const pid3 = adapter.processes!()[0]!.pid
    expect(pid3).not.toBe(pid2)
    expect(lifecycleLog.recent().filter((e) => e.reason === "cli_upgraded" && e.action === "closed").length).toBeGreaterThanOrEqual(2)
  })

  test("drains a busy codex app-server on upgrade without killing active turn, and closes once idle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-drain-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const bin = join(dir, "codex")
    const s1 = writeCodexScript(dir, "0.163.0")
    const s2 = writeCodexScript(dir, "0.165.0")
    writeWrapper(bin, s1)

    let diskVer = "0.163.0"
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [bin, "app-server"],
      diskVersion: () => diskVer,
      lifecycleLog,
      lockHolders: async () => new Map(),
    })
    cleanup.push(() => adapter.dispose?.())

    let releasePermission!: (choice: string | null) => void
    let turnPromise!: Promise<void>
    const asked = new Promise<void>((resolve) => {
      const turnCtx = context({
        cwd: dir,
        askPermission: () => {
          resolve()
          return new Promise<string | null>((r) => {
            releasePermission = r
          })
        },
      })
      turnPromise = adapter.reply("askOnce", turnCtx.ctx)
    })
    await asked
    const pid1 = adapter.processes!()[0]!.pid

    writeWrapper(bin, s2)
    diskVer = "0.165.0"

    const listed = await adapter.listExternal!({ since: 0, limit: 10 })
    expect(listed[0]?.title).toBe("from-0.165.0")
    const stats = adapter.processStats!()
    const pid2 = stats.find((p) => p.pid !== pid1)?.pid
    expect(pid2).toBeDefined()
    expect(stats.find((p) => p.pid === pid1)).toMatchObject({ busy: true, draining: true })

    releasePermission("accept")
    await turnPromise
    await waitFor(() => !adapter.processStats!().some((p) => p.pid === pid1))
    expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "cli_upgraded" && e.action === "closed")).toBe(true)
  })

  test("poisons a reused connection on thread/list timeout and retries once, without retrying cold timeouts or aborts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-timeout-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const spawnsFile = join(dir, "spawns.txt")
    const script = join(dir, "hang-list.ts")
    writeFileSync(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnsFile)}, process.pid + "\\n");
const spawnNo = readFileSync(${JSON.stringify(spawnsFile)}, "utf8").trim().split("\\n").length;
let listCount = 0;
const dec = new TextDecoder();
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { version: "0.165.0", codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "thread/list") {
      listCount += 1;
      if (spawnNo === 1 && listCount === 2) continue;
      if (spawnNo >= 3) continue;
      send({ id: msg.id, result: { data: [{ id: "ext-" + spawnNo, cwd: ${JSON.stringify(dir)}, name: "ok-" + spawnNo, updatedAt: Math.floor(Date.now() / 1000) }], nextCursor: null } });
    }
  }
}
`,
    )
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, script],
      requestTimeoutMs: 120,
      listTimeoutMs: 120,
      lifecycleLog,
      lockHolders: async () => new Map(),
    })
    cleanup.push(() => adapter.dispose?.())

    // Spawn #1 warm call succeeds.
    const first = await adapter.listExternal!({ since: 0, limit: 10 })
    expect(first[0]?.nativeId).toBe("ext-1")
    const pid1 = adapter.processes!()[0]!.pid

    // Reused call on #1 hangs -> poisons pid1, retries once on #2 and succeeds!
    const second = await adapter.listExternal!({ since: 0, limit: 10 })
    expect(second[0]?.nativeId).toBe("ext-2")
    const pid2 = adapter.processes!()[0]!.pid
    expect(pid2).not.toBe(pid1)
    expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "control_timeout")).toBe(true)

    // Caller AbortSignal aborts on reused #2 -> poisons #2 without retrying onto #3.
    const ctrl = new AbortController()
    const listPromise = adapter.listExternal!({ since: 0, limit: 10, signal: ctrl.signal })
    ctrl.abort(new Error("caller gave up"))
    await expect(listPromise).rejects.toThrow()
    await waitFor(() => adapter.processes!().length === 0)

    // Cold spawn #3 hangs -> throws cleanly with no retry loop.
    await expect(adapter.listExternal!({ since: 0, limit: 10 })).rejects.toThrow(/did not answer thread\/list/)
    expect(readFileSync(spawnsFile, "utf8").trim().split("\n")).toHaveLength(3)
  })

  test("retires an idle codex app-server after processIdleMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-idle-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const script = writeCodexScript(dir, "0.165.0")
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, script],
      runtimePolicy: { processIdleMs: 60 },
      lifecycleLog,
      lockHolders: async () => new Map(),
    })
    cleanup.push(() => adapter.dispose?.())

    await adapter.reply("hello", context({ cwd: dir }).ctx)
    const pid1 = adapter.processes!()[0]!.pid
    await waitFor(() => adapter.processes!().length === 0)
    expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "idle_retired" && e.action === "closed")).toBe(true)
  })

  test("allows hard-breach replacement under normal host pressure and keeps the retiring process under emergency", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-host-pressure-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, writeCodexScript(dir, "0.173.0")],
      lockHolders: async () => new Map(),
    })
    cleanup.push(() => adapter.dispose?.())

    await adapter.reply("hello", context({ cwd: dir, sessionId: "b", nativeId: "thr-b" }).ctx)
    const pid1 = adapter.processes!()[0]!.pid

    const ready1 = Promise.withResolvers<void>()
    const approval1 = Promise.withResolvers<string>()
    const turn1 = adapter.reply(
      "askOnce",
      context({
        cwd: dir,
        sessionId: "a",
        askPermission: () => {
          ready1.resolve()
          return approval1.promise
        },
      }).ctx,
    )
    await ready1.promise
    try {
      adapter.observeProcessMemory!(pid1, true, "normal")
      expect(await adapter.recycleProcess!(pid1, "high_memory_soft")).toBe("draining")

      const b = context({ cwd: dir, sessionId: "b", nativeId: "thr-b" })
      await adapter.reply("hello again", b.ctx)
      expect(of(b.events, "text").map((event) => event.text)).toEqual(["ok-0.173.0"])
      expect(adapter.processes!()).toHaveLength(2)
    } finally {
      approval1.resolve("accept")
      await turn1
    }
    await waitFor(() => adapter.processes!().length === 1)

    const pid2 = adapter.processes!()[0]!.pid
    const ready2 = Promise.withResolvers<void>()
    const approval2 = Promise.withResolvers<string>()
    const turn2 = adapter.reply(
      "askOnce",
      context({
        cwd: dir,
        sessionId: "a2",
        askPermission: () => {
          ready2.resolve()
          return approval2.promise
        },
      }).ctx,
    )
    await ready2.promise
    try {
      adapter.observeProcessMemory!(pid2, true, "emergency")
      expect(await adapter.recycleProcess!(pid2, "high_memory_soft")).toBe("draining")

      const c = context({ cwd: dir, sessionId: "c", nativeId: "thr-c" })
      await adapter.reply("hello", c.ctx)
      expect(of(c.events, "text").map((event) => event.text)).toEqual(["ok-0.173.0"])
      expect(adapter.processes!().map((process) => process.pid)).toEqual([pid2])
    } finally {
      approval2.resolve("accept")
      await turn2
    }
  })

  function writeGraceCodexScript(
    dir: string,
    opts: {
      version?: string
      releasesWriter?: boolean
      unsubscribeDelayMs?: number
      unsubscribeUnsupported?: boolean
      unsubscribeLog?: string
    } = {},
  ) {
    const version = opts.version ?? "0.173.0"
    const file = join(dir, `codex-grace-${crypto.randomUUID()}.ts`)
    writeFileSync(
      file,
      `import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
const lockFor = (threadId) => ${JSON.stringify(dir)} + "/" + threadId + ".writer";
const mode = ${JSON.stringify(join(dir, "writer-mode"))};
const held = (threadId) => {
  const lock = lockFor(threadId);
  if (!existsSync(lock)) return false;
  const pid = Number(readFileSync(lock, "utf8"));
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const dec = new TextDecoder();
let buf = "";
let turnCount = 0;
let startCount = 0;
const asks = new Map();
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "codex/" + ${JSON.stringify(version)}, version: ${JSON.stringify(version)}, codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "thread/start") {
      startCount += 1;
      const threadId = "thr-start-" + startCount;
      send({ id: msg.id, result: { thread: { id: threadId, cwd: ${JSON.stringify(dir)}, status: { type: "idle" }, turns: [] } } });
      send({ method: "thread/started", params: { thread: { id: threadId } } });
    } else if (msg.method === "thread/resume") {
      const threadId = msg.params.threadId;
      if (held(threadId)) {
        send({ id: msg.id, error: { code: -32000, message: "thread " + threadId + " already has an active writer" } });
        continue;
      }
      writeFileSync(lockFor(threadId), String(process.pid));
      const resumedId = threadId === "thr-b" && existsSync(mode) && readFileSync(mode, "utf8") === "wrong" ? "other-thread" : threadId;
      send({ id: msg.id, result: { thread: { id: resumedId } } });
    } else if (msg.method === "thread/unsubscribe") {
      ${opts.unsubscribeLog ? `appendFileSync(${JSON.stringify(opts.unsubscribeLog)}, JSON.stringify({ pid: process.pid, threadId: msg.params.threadId }) + "\\n");` : ""}
      if (${Boolean(opts.unsubscribeUnsupported)}) {
        send({ id: msg.id, error: { code: -32601, message: "unknown variant thread/unsubscribe" } });
        continue;
      }
      const threadId = msg.params.threadId;
      if (${opts.releasesWriter !== false}) {
        const dropLock = () => {
          const lock = lockFor(threadId);
          if (existsSync(lock) && readFileSync(lock, "utf8") === String(process.pid)) unlinkSync(lock);
        };
        const delay = ${opts.unsubscribeDelayMs ?? 0};
        if (delay > 0) setTimeout(dropLock, delay);
        else dropLock();
      }
      send({ id: msg.id, result: { status: "unsubscribed" } });
    } else if (msg.method === "turn/start") {
      turnCount += 1;
      const turnId = "turn-" + turnCount;
      const threadId = msg.params.threadId;
      send({ id: msg.id, result: { turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      if (msg.params.input?.[0]?.text === "askOnce") {
        const reqId = 900 + turnCount;
        asks.set(reqId, { threadId, turnId });
        send({ id: reqId, method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "cmd-" + turnCount, command: "echo hi" } });
      } else {
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "msg-" + turnCount, text: "ok-" + ${JSON.stringify(version)} } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } });
      }
    } else if (typeof msg.id === "number" && asks.has(msg.id) && msg.result) {
      const { threadId, turnId } = asks.get(msg.id);
      asks.delete(msg.id);
      send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "msg-" + turnId, text: "approved-" + ${JSON.stringify(version)} } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } });
    }
  }
}
`,
    )
    return file
  }

  function lockHoldersInDir(dir: string) {
    return async (threadIds: string[]) => {
      const result = new Map<string, number[]>()
      for (const threadId of threadIds) {
        const lock = join(dir, `${threadId}.writer`)
        if (!existsSync(lock)) continue
        const pid = Number(readFileSync(lock, "utf8"))
        try {
          process.kill(pid, 0)
          result.set(threadId, [pid])
        } catch {
          // Stale lock from an exited process.
        }
      }
      return result
    }
  }

  test("proactively unsubscribes idle threads on draining and when turns finish while draining", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-proactive-unload-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const unsubLog = join(dir, "unsub.jsonl")
    const readUnsub = () =>
      existsSync(unsubLog)
        ? readFileSync(unsubLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { pid: number; threadId: string })
        : []

    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, writeGraceCodexScript(dir, { unsubscribeLog: unsubLog })],
      lockHolders: lockHoldersInDir(dir),
    })
    cleanup.push(() => adapter.dispose?.())

    await adapter.reply("hello b", context({ cwd: dir, sessionId: "b", nativeId: "thr-b" }).ctx)
    const oldPid = adapter.processes!()[0]!.pid

    const readyA = Promise.withResolvers<void>()
    const approvalA = Promise.withResolvers<string>()
    const turnA = adapter.reply(
      "askOnce",
      context({
        cwd: dir,
        sessionId: "a",
        nativeId: "thr-a",
        askPermission: () => {
          readyA.resolve()
          return approvalA.promise
        },
      }).ctx,
    )
    const readyC = Promise.withResolvers<void>()
    const approvalC = Promise.withResolvers<string>()
    const turnC = adapter.reply(
      "askOnce",
      context({
        cwd: dir,
        sessionId: "c",
        nativeId: "thr-c",
        askPermission: () => {
          readyC.resolve()
          return approvalC.promise
        },
      }).ctx,
    )
    await Promise.all([readyA.promise, readyC.promise])

    try {
      expect(await adapter.recycleProcess!(oldPid, "high_memory_soft")).toBe("draining")
      await waitFor(() => readUnsub().some((entry) => entry.pid === oldPid && entry.threadId === "thr-b"))
      expect(readUnsub().some((entry) => entry.pid === oldPid && entry.threadId === "thr-a")).toBe(false)
      expect(readUnsub().some((entry) => entry.pid === oldPid && entry.threadId === "thr-c")).toBe(false)

      approvalC.resolve("accept")
      await turnC
      await waitFor(() => readUnsub().some((entry) => entry.pid === oldPid && entry.threadId === "thr-c"))
      expect(readUnsub().some((entry) => entry.pid === oldPid && entry.threadId === "thr-a")).toBe(false)
    } finally {
      approvalA.resolve("accept")
      approvalC.resolve("accept")
      await Promise.all([turnA, turnC])
    }
    await waitFor(() => adapter.processes!().length === 0)
  })

  test.each([false, true])("waits through unsubscribe grace window for delayed writer release and preserves identity (wrongIdentity=%s)", async (wrongIdentity) => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-grace-release-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, writeGraceCodexScript(dir, { unsubscribeDelayMs: 220 })],
      lockHolders: lockHoldersInDir(dir),
      writerReleaseTimeoutMs: 120,
      unsubscribeGraceTimeoutMs: 600,
      writerReleasePollMs: 20,
    })
    cleanup.push(() => adapter.dispose?.())

    await adapter.reply("hello", context({ cwd: dir, sessionId: "b", nativeId: "thr-b" }).ctx)
    const oldPid = adapter.processes!()[0]!.pid

    const readyA = Promise.withResolvers<void>()
    const approvalA = Promise.withResolvers<string>()
    const turnA = adapter.reply(
      "askOnce",
      context({
        cwd: dir,
        sessionId: "a",
        nativeId: "thr-a",
        askPermission: () => {
          readyA.resolve()
          return approvalA.promise
        },
      }).ctx,
    )
    await readyA.promise
    try {
      if (wrongIdentity) writeFileSync(join(dir, "writer-mode"), "wrong")
      expect(await adapter.recycleProcess!(oldPid, "high_memory_soft")).toBe("draining")

      const b = context({ cwd: dir, sessionId: "b", nativeId: "thr-b" })
      if (wrongIdentity) {
        await expect(adapter.reply("hello again", b.ctx)).rejects.toThrow("did not confirm the original thread")
        expect(of(b.events, "text")).toEqual([])
      } else {
        await adapter.reply("hello again", b.ctx)
        expect(of(b.events, "text").map((event) => event.text)).toEqual(["ok-0.173.0"])
        expect(Number(readFileSync(join(dir, "thr-b.writer"), "utf8"))).not.toBe(oldPid)
      }
    } finally {
      approvalA.resolve("accept")
      await turnA
    }
  })

  test("times out cleanly at grace or base deadline when lock stays stuck and cancels immediately on abort", async () => {
    // 1. Accepted unsubscribe whose lock never releases waits up to unsubscribeGraceTimeoutMs and throws.
    const dirGrace = mkdtempSync(join(tmpdir(), "rudder-codex-stuck-grace-"))
    cleanup.push(() => rmSync(dirGrace, { recursive: true, force: true }))
    const adapterGrace = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, writeGraceCodexScript(dirGrace, { releasesWriter: false })],
      lockHolders: lockHoldersInDir(dirGrace),
      writerReleaseTimeoutMs: 60,
      unsubscribeGraceTimeoutMs: 220,
      writerReleasePollMs: 20,
    })
    cleanup.push(() => adapterGrace.dispose?.())

    await adapterGrace.reply("hello", context({ cwd: dirGrace, sessionId: "b", nativeId: "thr-b" }).ctx)
    const pidGrace = adapterGrace.processes!()[0]!.pid
    const readyGrace = Promise.withResolvers<void>()
    const approvalGrace = Promise.withResolvers<string>()
    const turnGrace = adapterGrace.reply(
      "askOnce",
      context({
        cwd: dirGrace,
        sessionId: "a",
        nativeId: "thr-a",
        askPermission: () => {
          readyGrace.resolve()
          return approvalGrace.promise
        },
      }).ctx,
    )
    await readyGrace.promise
    try {
      expect(await adapterGrace.recycleProcess!(pidGrace, "high_memory_soft")).toBe("draining")
      const started = performance.now()
      await expect(adapterGrace.reply("stuck", context({ cwd: dirGrace, sessionId: "b", nativeId: "thr-b" }).ctx)).rejects.toThrow(
        "The retiring Codex process is still writing this session. The message was not started.",
      )
      expect(performance.now() - started).toBeGreaterThanOrEqual(180)

      // Abort cancels immediately without waiting for release timeout.
      const abortCtrl = new AbortController()
      const aborted = context({ cwd: dirGrace, sessionId: "b", nativeId: "thr-b", signal: abortCtrl.signal })
      const abortStarted = performance.now()
      const abortPromise = adapterGrace.reply("abort me", aborted.ctx)
      setTimeout(() => abortCtrl.abort(), 30)
      await abortPromise
      expect(performance.now() - abortStarted).toBeLessThan(180)
      expect(of(aborted.events, "text").map((event) => event.text)).toEqual(["Cancelled."])
    } finally {
      approvalGrace.resolve("accept")
      await turnGrace
    }

    // 2. Unsupported unsubscribe (-32601) does NOT extend deadline past base writerReleaseTimeoutMs.
    const dirBase = mkdtempSync(join(tmpdir(), "rudder-codex-stuck-base-"))
    cleanup.push(() => rmSync(dirBase, { recursive: true, force: true }))
    const adapterBase = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, writeGraceCodexScript(dirBase, { releasesWriter: false, unsubscribeUnsupported: true })],
      lockHolders: lockHoldersInDir(dirBase),
      writerReleaseTimeoutMs: 100,
      unsubscribeGraceTimeoutMs: 1_500,
      writerReleasePollMs: 20,
    })
    cleanup.push(() => adapterBase.dispose?.())

    await adapterBase.reply("hello", context({ cwd: dirBase, sessionId: "b", nativeId: "thr-b" }).ctx)
    const pidBase = adapterBase.processes!()[0]!.pid
    const readyBase = Promise.withResolvers<void>()
    const approvalBase = Promise.withResolvers<string>()
    const turnBase = adapterBase.reply(
      "askOnce",
      context({
        cwd: dirBase,
        sessionId: "a",
        nativeId: "thr-a",
        askPermission: () => {
          readyBase.resolve()
          return approvalBase.promise
        },
      }).ctx,
    )
    await readyBase.promise
    try {
      expect(await adapterBase.recycleProcess!(pidBase, "high_memory_soft")).toBe("draining")
      const started = performance.now()
      await expect(adapterBase.reply("stuck", context({ cwd: dirBase, sessionId: "b", nativeId: "thr-b" }).ctx)).rejects.toThrow(
        "The retiring Codex process is still writing this session. The message was not started.",
      )
      expect(performance.now() - started).toBeLessThan(800)
    } finally {
      approvalBase.resolve("accept")
      await turnBase
    }
  })

  test("releaseRetiringWriter skips lockHolders while retiring connection still holds thread unloading in memory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-skip-lsof-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, "slow-unsub-codex.ts")
    writeFileSync(
      script,
      `const dec = new TextDecoder();
let buf = "";
let turnCount = 0;
const asks = new Map();
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "codex/0.173.0", version: "0.173.0", codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "thread/resume") {
      send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    } else if (msg.method === "thread/unsubscribe") {
      setTimeout(() => send({ id: msg.id, result: { status: "unsubscribed" } }), 140);
    } else if (msg.method === "turn/start") {
      turnCount += 1;
      const turnId = "turn-" + turnCount;
      const threadId = msg.params.threadId;
      send({ id: msg.id, result: { turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      if (msg.params.input?.[0]?.text === "askOnce") {
        const reqId = 900 + turnCount;
        asks.set(reqId, { threadId, turnId });
        send({ id: reqId, method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "cmd-" + turnCount, command: "echo hi" } });
      } else {
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "msg-" + turnCount, text: "ok" } } });
        send({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", error: null } } });
      }
    } else if (typeof msg.id === "number" && asks.has(msg.id) && msg.result) {
      const { threadId, turnId } = asks.get(msg.id);
      asks.delete(msg.id);
      send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "msg-" + turnId, text: "approved" } } });
      send({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", error: null } } });
    }
  }
}`,
    )
    const lockCalls: number[] = []
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, script],
      writerReleasePollMs: 20,
      lockHolders: async () => {
        lockCalls.push(Date.now())
        return new Map()
      },
    })
    cleanup.push(() => adapter.dispose?.())

    await adapter.reply("hello b", context({ cwd: dir, sessionId: "b", nativeId: "thr-b" }).ctx)
    const oldPid = adapter.processes!()[0]!.pid

    const readyA = Promise.withResolvers<void>()
    const approvalA = Promise.withResolvers<string>()
    const turnA = adapter.reply(
      "askOnce",
      context({
        cwd: dir,
        sessionId: "a",
        nativeId: "thr-a",
        askPermission: () => {
          readyA.resolve()
          return approvalA.promise
        },
      }).ctx,
    )
    await readyA.promise

    // While thread/unsubscribe response is still pending in memory (140ms), lockHolders must NOT be polled.
    expect(await adapter.recycleProcess!(oldPid, "high_memory_soft")).toBe("draining")
    const startedAt = Date.now()
    const replyB = adapter.reply("two b", context({ cwd: dir, sessionId: "b", nativeId: "thr-b" }).ctx)
    await Bun.sleep(60)
    expect(lockCalls).toEqual([])
    await replyB
    approvalA.resolve("accept")
    await turnA
    expect(lockCalls.every((ts) => ts - startedAt >= 100)).toBe(true)
  })

  test.each(["completed", "interrupted"])("tracks Codex 0.174 subAgentActivity with %s child status", async (status) => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-subagent-activity-"))
    const scriptPath = join(dir, "activity.jsonl")
    const logPath = join(dir, "log.jsonl")
    const lines = [
      { expect: "initialize", result: { userAgent: "rudder/0.174.0" } },
      { expect: "initialized" },
      { expect: "thread/start", result: { thread: { id: "thr-p", turns: [] } } },
      { expect: "turn/start", result: { turn: { id: "turn-p1", status: "inProgress" } } },
      { send: { method: "turn/started", params: { threadId: "thr-p", turn: { id: "turn-p1", status: "inProgress" } } } },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-p",
            turnId: "turn-p1",
            item: { type: "subAgentActivity", id: "sa-1", kind: "started", agentThreadId: "thr-c1", agentPath: "/root/review" },
          },
        },
      },
      { send: { method: "turn/started", params: { threadId: "thr-c1", turn: { id: "turn-c1", status: "inProgress" } } } },
      {
        send: {
          id: 0,
          method: "item/commandExecution/requestApproval",
          params: {
            kind: "command",
            threadId: "thr-c1",
            turnId: "turn-c1",
            itemId: "exec-c1",
            command: "/bin/zsh -lc 'bun test'",
            commandActions: [{ type: "unknown", command: "bun test" }],
            reason: "Run the tests",
          },
        },
      },
      { reply: 0 },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-p",
            turnId: "turn-p1",
            item: { type: "subAgentActivity", id: "sa-2", kind: "interacted", agentThreadId: "thr-c1", agentPath: "/root/review" },
          },
        },
      },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-c1",
            turnId: "turn-c1",
            item: { type: "agentMessage", id: "msg_c1", text: status === "completed" ? "CHILD REVIEW: ok" : "", phase: "final_answer" },
          },
        },
      },
      ...(status === "interrupted" ? [{ send: { method: "item/completed", params: { threadId: "thr-p", turnId: "turn-p1",
        item: { type: "subAgentActivity", id: "interrupt", kind: "interrupted", agentThreadId: "thr-c1" } } } }] : []),
      { send: { method: "turn/completed", params: { threadId: "thr-c1", turn: { id: "turn-c1", itemsView: "full", status } } } },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-p",
            turnId: "turn-p1",
            item: { type: "subAgentActivity", id: "sa-3", kind: "completed", agentThreadId: "thr-c1", agentPath: "/root/review" },
          },
        },
      },
      {
        send: {
          method: "item/completed",
          params: {
            threadId: "thr-p",
            turnId: "turn-p1",
            item: { type: "agentMessage", id: "msg_p1", text: "Parent done", phase: "final_answer" },
          },
        },
      },
      { send: { method: "turn/completed", params: { threadId: "thr-p", turn: { id: "turn-p1", itemsView: "full", status: "completed" } } } },
      { send: { method: "thread/status/changed", params: { threadId: "thr-p", status: { type: "idle" } } } },
    ]
    writeFileSync(scriptPath, lines.map((entry) => JSON.stringify(entry)).join("\n"))
    const adapter = createCodexAdapter({ spec: SPEC, command: [process.execPath, FAKE_SERVER, scriptPath, logPath] })
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    cleanup.push(async () => {
      warn.mockRestore()
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const run = context({
      askPermission: async (request) => {
        run.asked.push(request)
        return "accept"
      },
    })
    await adapter.reply("Check with subagent", run.ctx)
    expect(warn.mock.calls.some((args) => String(args[0]).includes("with no Rudder turn"))).toBe(false)
    expect(run.asked).toHaveLength(1)
    expect(run.asked[0]).toMatchObject({ tool: "Shell", kind: "execute", detail: "bun test", title: "Run the tests" })
    expect(answerTo(readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry), 0)).toEqual({
      jsonrpc: "2.0",
      id: 0,
      result: { decision: "accept" },
    })
    const cards = of(run.events, "tool")
    expect(new Set(cards.map((card) => card.id))).toEqual(new Set(["codex:thr-p:sa-1"]))
    expect(cards[0]).toMatchObject({ tool: "Agent", title: "review", detail: "/root/review", kind: "other", status: "running" })
    expect(cards.at(-1)).toMatchObject({ id: "codex:thr-p:sa-1", ...(status === "interrupted"
      ? { status: "cancelled" } : { status: "completed", output: "CHILD REVIEW: ok" }) })
    expect(of(run.events, "text").map((event) => event.text)).toEqual(["Parent done"])
  })

  test("codexHistoryEntries restores subAgentActivity started once and skips non-start kinds", () => {
    expect(
      codexHistoryEntries("thr-h", {
        id: "sa-1",
        type: "subAgentActivity",
        kind: "started",
        agentThreadId: "thr-c1",
        agentPath: "/root/review",
      }),
    ).toEqual([
      {
        type: "tool",
        id: "codex:thr-h:sa-1",
        status: "completed",
        tool: "Agent",
        title: "review",
        kind: "other",
        detail: "/root/review",
      },
    ])
    for (const kind of ["interacted", "completed", "interrupted"] as const) {
      expect(
        codexHistoryEntries("thr-h", {
          id: `sa-${kind}`,
          type: "subAgentActivity",
          kind,
          agentThreadId: "thr-c1",
          agentPath: "/root/review",
        }),
      ).toEqual([])
    }
  })

  test("rewind unloads freshly resumed thread and schedules process idle retirement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-rewind-idle-"))
    const logPath = join(dir, "requests.jsonl")
    const script = `const fs = require("fs");
for await (const line of console) {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(m) + "\\n");
  if (m.id === undefined) continue;
  if (m.method === "thread/resume") console.log(JSON.stringify({ id: m.id, result: { thread: { id: m.params.threadId } } }));
  else if (m.method === "thread/revert") console.log(JSON.stringify({ id: m.id, result: { thread: { id: m.params.threadId, turns: [] } } }));
  else if (m.method === "thread/unsubscribe") console.log(JSON.stringify({ id: m.id, result: { status: "unsubscribed" } }));
  else console.log(JSON.stringify({ id: m.id, result: {} }));
}`
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, "-e", script],
      runtimePolicy: { processIdleMs: 40 },
      lifecycleLog,
    })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    expect(await adapter.rewind!("s-idle", { nativeId: "thr-idle-rw", beforeTurnId: "turn-1" })).toBe(true)
    const sent = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> })
    expect(sent.filter((m) => m.method === "thread/unsubscribe").map((m) => m.params)).toEqual([{ threadId: "thr-idle-rw" }])
    await waitFor(() => adapter.processes!().length === 0)
    expect(lifecycleLog.recent().some((entry) => entry.reason === "idle_retired" && entry.action === "closed")).toBe(true)
  })
})

describe("Codex effective settings (#3)", () => {
  test("config/read beats model/list's isDefault; thread/start and turn overrides report what the thread runs", async () => {
    const { adapter, log } = replay("effective")
    const models = await adapter.listModels!()
    expect(models.find((model) => model.isDefault)?.id).toBe("gpt-6.3-astra")
    const report = await adapter.effectiveSettings!({ cwd: "/tmp/ws" })
    expect(report).toEqual({ model: "gpt-6-sol", effort: "high", source: "config" })
    expect(requests(log(), "config/read")).toEqual([{ cwd: "/tmp/ws", includeLayers: false }])
    expect(mergeDefault(report, models, "catalog")).toEqual({ model: { id: "gpt-6-sol", label: "GPT-6-Sol" }, effort: "high", source: "config" })

    const first = context()
    await adapter.reply("one", first.ctx)
    expect(of(first.events, "effective")).toEqual([{ type: "effective", model: "gpt-6-sol", effort: "high" }])
    const second = context({ nativeId: "thr-eff", effort: "low" })
    await adapter.reply("two", second.ctx)
    expect(of(second.events, "effective")).toEqual([{ type: "effective", model: "gpt-6-sol", effort: "low" }])
    // Back to following: turn/start overrides persist in the thread, so the config default is sent explicitly.
    const third = context({ nativeId: "thr-eff" })
    await adapter.reply("three", third.ctx)
    expect(of(third.events, "effective")).toEqual([{ type: "effective", model: "gpt-6-sol", effort: "high" }])
    const turnStarts = () => requests(log(), "turn/start") as Array<{ model?: string; effort?: string }>
    expect(turnStarts()[1]).toMatchObject({ effort: "low" })
    expect(turnStarts()[2]).toMatchObject({ effort: "high" })
    expect(turnStarts()[2]).not.toHaveProperty("model")
    expect(requests(log(), "config/read")).toHaveLength(2)

    // The same for the model; a config naming none follows the last model/list's isDefault (no new catalog read).
    const fourth = context({ nativeId: "thr-eff", model: "gpt-6.3-astra" })
    await adapter.reply("four", fourth.ctx)
    expect(of(fourth.events, "effective")).toEqual([{ type: "effective", model: "gpt-6.3-astra", effort: "high" }])
    const fifth = context({ nativeId: "thr-eff", cwd: "/tmp/ws2" })
    await adapter.reply("five", fifth.ctx)
    expect(turnStarts()[4]).toMatchObject({ model: "gpt-6.3-astra" })
    expect(turnStarts()[4]).not.toHaveProperty("effort")
    expect(of(fifth.events, "effective")).toEqual([{ type: "effective", model: "gpt-6.3-astra", effort: "high" }])
    expect(requests(log(), "config/read")).toHaveLength(3)
    expect(requests(log(), "model/list")).toHaveLength(1)
  })

  test("going back to follow when no default can be read: one attempt, the override stays and is reported (N1, N4)", async () => {
    const { adapter, log } = replay("effective-follow-fails")
    const first = context({ model: "gpt-6-sol" })
    await adapter.reply("one", first.ctx)
    const second = context({ nativeId: "thr-ff" })
    await adapter.reply("two", second.ctx)
    const third = context({ nativeId: "thr-ff" })
    await adapter.reply("three", third.ctx)
    const turnStarts = requests(log(), "turn/start") as Array<{ model?: string }>
    expect(turnStarts[0]).toMatchObject({ model: "gpt-6-sol" })
    expect(turnStarts[1]).not.toHaveProperty("model")
    expect(turnStarts[2]).not.toHaveProperty("model")
    // config/read failed once; the revert was given up, so the next turn does not ask again.
    expect(requests(log(), "config/read")).toHaveLength(1)
    expect(requests(log(), "model/list")).toEqual([])
    expect(of(second.events, "effective")).toEqual([{ type: "effective", model: "gpt-6-sol" }])
    expect(adapter.processStats!().every((stat) => !stat.poisoned)).toBe(true)
  })

  test("a config/read that times out fails the display read only; the app-server is not recycled", async () => {
    const { adapter, log } = replay("effective-slow", { effectiveReadTimeoutMs: 50 })
    await expect(adapter.effectiveSettings!({ cwd: "/tmp/ws" })).rejects.toThrow(/config\/read/)
    expect((await adapter.listModels!()).map((model) => model.id)).toEqual(["gpt-6.3-astra", "gpt-6-sol"])
    expect(log().filter((entry) => entry.spawn !== undefined)).toHaveLength(1)
    expect(adapter.processStats!().every((stat) => !stat.poisoned)).toBe(true)
  })

  test("a session that never overrode sends nothing extra when it follows", async () => {
    const { adapter, log } = replay("basic")
    await adapter.reply("hi", context().ctx)
    expect(requests(log(), "config/read")).toEqual([])
  })

  test("abort while awaiting turn/start settles immediately and interrupts if turn/start answers later", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-abort-turn-start-"))
    const logPath = join(dir, "requests.jsonl")
    const script = `const fs=require("fs");
for await(const line of console){const m=JSON.parse(line);fs.appendFileSync(${JSON.stringify(logPath)},JSON.stringify(m)+"\\n");
 if(m.method==="thread/start"){console.log(JSON.stringify({id:m.id,result:{thread:{id:"thr-ab"}}}));continue}
 if(m.method==="turn/start"){setTimeout(()=>console.log(JSON.stringify({id:m.id,result:{turn:{id:"turn-late",status:"inProgress",error:null}}})),80);continue}
 if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:{}}))
}`
    const { adapter } = replay("basic", { command: [process.execPath, "-e", script], threadIdleMs: 60_000 })
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const readEntries = (): Array<{ method?: string; params?: { turnId?: string } }> =>
      existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []

    const run = context()
    const t0 = Date.now()
    const reply = adapter.reply("hi", run.ctx)
    await waitFor(() => readEntries().some((entry) => entry.method === "turn/start"))
    run.abort.abort()
    await reply
    expect(Date.now() - t0).toBeLessThan(60)
    expect(run.events.some((event) => event.type === "text" && event.text === "Cancelled.")).toBe(true)
    await waitFor(() => readEntries().some((entry) => entry.method === "turn/interrupt" && entry.params?.turnId === "turn-late"))
  })

  test("limits({ noSpawn: true }) skips cold spawns, and detect/limits retire on processIdleMs", async () => {
    const { adapter: coldAdapter, log: coldLog } = replay("rate-limits", { runtimePolicy: { processIdleMs: 60 } })
    await expect(coldAdapter.limits!({ noSpawn: true })).rejects.toBeInstanceOf(BackgroundListSkipped)
    expect(coldLog()).toEqual([])

    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-detect-limits-idle-"))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, "control-server.ts")
    let spawns = 0
    writeFileSync(
      script,
      `const dec = new TextDecoder();
let buf = "";
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "codex/0.173.0", version: "0.173.0", codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "account/read") {
      send({ id: msg.id, result: { account: { email: "u@example.com" }, requiresOpenaiAuth: true } });
    } else if (msg.method === "account/rateLimits/read") {
      send({ id: msg.id, result: { rateLimits: { limitId: "codex", limitName: null, planType: "pro", credits: null, primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1793400000 }, secondary: null }, rateLimitsByLimitId: null } });
    }
  }
}`,
    )
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, script],
      runtimePolicy: { processIdleMs: 60 },
      lockHolders: async () => new Map(),
    })
    cleanup.push(() => adapter.dispose?.())
    expect(spawns).toBe(0)

    expect((await adapter.detect!()).available).toBe(true)
    expect((await adapter.limits!())?.plan).toBe("pro")
    expect((await adapter.limits!({ noSpawn: true }))?.plan).toBe("pro")
    expect(adapter.processes!()).toHaveLength(1)

    await waitFor(() => adapter.processes!().length === 0)
    expect(adapter.processes!()).toEqual([])
  })

  test("empty model/list does not wipe lastCatalog and forgetDetect clears lastCatalog and followCache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-catalog-resilience-"))
    const script = join(dir, "fake-codex-catalog.ts")
    const stateFile = join(dir, "state.json")
    writeFileSync(stateFile, JSON.stringify({ phase: 1, configReads: 0 }))
    writeFileSync(
      script,
      `import { readFileSync, writeFileSync } from "node:fs";
const statePath = ${JSON.stringify(stateFile)};
const readState = () => JSON.parse(readFileSync(statePath, "utf8"));
const writeState = (s: unknown) => writeFileSync(statePath, JSON.stringify(s));
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "codex/0.173.0", version: "0.173.0", codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "model/list") {
      const s = readState();
      const data = s.phase === 2 ? [] : [{ id: "gpt-a", displayName: "GPT A", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }];
      send({ id: msg.id, result: { data, nextCursor: null } });
    } else if (msg.method === "config/read") {
      const s = readState();
      s.configReads += 1;
      writeState(s);
      send({ id: msg.id, result: { config: {} } });
    } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
      send({ id: msg.id, result: { thread: { id: "thr-cat" } } });
    } else if (msg.method === "turn/start") {
      send({ id: msg.id, result: { turn: { id: "t1", status: "inProgress", error: null } } });
      send({ method: "turn/completed", params: { threadId: "thr-cat", turn: { id: "t1", status: "completed", error: null } } });
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, script],
      lockHolders: async () => new Map(),
    })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    expect((await adapter.listModels!()).map((m) => m.id)).toEqual(["gpt-a"])

    // Empty model/list returns [] without wiping lastCatalog used to revert overrides.
    writeFileSync(stateFile, JSON.stringify({ phase: 2, configReads: 0 }))
    expect(await adapter.listModels!()).toEqual([])
    const first = context({ model: "gpt-a" })
    await adapter.reply("one", first.ctx)
    const revert = context({ nativeId: "thr-cat" })
    await adapter.reply("two", revert.ctx)
    expect(JSON.parse(readFileSync(stateFile, "utf8")).configReads).toBe(1)

    // forgetDetect clears both lastCatalog and followCache so the next revert reads config again.
    adapter.forgetDetect!()
    const overrideAgain = context({ nativeId: "thr-cat", model: "gpt-a" })
    await adapter.reply("three", overrideAgain.ctx)
    const revertAfterForget = context({ nativeId: "thr-cat" })
    await adapter.reply("four", revertAfterForget.ctx)
    expect(JSON.parse(readFileSync(stateFile, "utf8")).configReads).toBe(2)
  })

  test("stale in-flight model/list resolving after forgetDetect does not restore lastCatalog", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-codex-catalog-race-"))
    const script = join(dir, "fake-codex-race.ts")
    const gateFile = join(dir, "gate.txt")
    const requestedFile = join(dir, "requested.txt")
    const readsFile = join(dir, "reads.txt")
    writeFileSync(readsFile, "0")
    writeFileSync(
      script,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const gateFile = ${JSON.stringify(gateFile)};
const requestedFile = ${JSON.stringify(requestedFile)};
const readsFile = ${JSON.stringify(readsFile)};
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "codex/0.173.0", version: "0.173.0", codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "model/list") {
      writeFileSync(requestedFile, "1");
      (async () => {
        while (!existsSync(gateFile)) await Bun.sleep(5);
        send({ id: msg.id, result: { data: [{ id: "gpt-stale", displayName: "Stale", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }], nextCursor: null } });
      })();
    } else if (msg.method === "config/read") {
      writeFileSync(readsFile, String(Number(readFileSync(readsFile, "utf8")) + 1));
      send({ id: msg.id, result: { config: {} } });
    } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
      send({ id: msg.id, result: { thread: { id: "thr-race" } } });
    } else if (msg.method === "turn/start") {
      send({ id: msg.id, result: { turn: { id: "t1", status: "inProgress", error: null } } });
      send({ method: "turn/completed", params: { threadId: "thr-race", turn: { id: "t1", status: "completed", error: null } } });
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const adapter = createCodexAdapter({
      spec: SPEC,
      command: [process.execPath, script],
      lockHolders: async () => new Map(),
    })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const stale = adapter.listModels!()
    while (!existsSync(requestedFile)) await Bun.sleep(5)
    adapter.forgetDetect!()
    writeFileSync(gateFile, "go")
    await stale

    // If stale model/list had poisoned lastCatalog, reverting would switch to "gpt-stale"; instead effective stays "gpt-other".
    const override = context({ model: "gpt-other" })
    await adapter.reply("one", override.ctx)
    const revert = context({ nativeId: "thr-race" })
    await adapter.reply("two", revert.ctx)
    expect(Number(readFileSync(readsFile, "utf8"))).toBe(1)
    expect(of(revert.events, "effective")).toEqual([{ type: "effective", model: "gpt-other" }])
  })
})
