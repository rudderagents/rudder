import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { assertProcessCardInvariants } from "../cards/process-invariants"
import type { Frame } from "../protocol"
import { SessionService } from "../session-service"
import { messagePublic, Store } from "../store"
import { createAcpAdapter } from "./acp"
import { createClaudeAdapter } from "./claude"
import { createCodexAdapter } from "./codex"
import { BUILTIN_AGENTS } from "./index"
import { createOpencodeAdapter } from "./opencode"
import { createPiAdapter } from "./pi-rpc"
import { piAcpLegacyDialect } from "./fixtures/pi-acp-legacy-dialect"
import { recordedSpawn } from "./fixtures/recorded"
import { createZCodeAdapter } from "./zcode"
import { FORM_CONTENT, type AdapterContext, type AgentAdapter, type AgentEvent, type PermissionRequest, type QuestionRequest } from "./types"

// r66: every recorded CLI scenario (fixtures/<agent>/recorded, made by scripts/record) replayed through the real adapter,
// each checked against the same invariants: the turn ends; the next message starts and gets its reply; nothing from the
// first turn shows up in the second; every tool card and background task ends settled.

const FIXTURES = join(import.meta.dir, "fixtures")
const TERMINAL = new Set(["completed", "failed", "declined", "cancelled"])
const spec = (id: string) => BUILTIN_AGENTS.find((entry) => entry.spec.id === id)!.spec

test("all production agents have an audited context reporting mode", () => {
  const modes = Object.fromEntries(BUILTIN_AGENTS.map(({ spec }) => [spec.id, spec.capabilities.usage]))
  expect(modes).toEqual({
    claude: "both", codex: "both", grok: "tokens", copilot: "both", cursor: "none", opencode: "both",
    kimi: "context", gemini: "none", antigravity: "context", goose: "both", qwen: "both", codebuddy: "context",
    "deepseek-harness": "context", "minimax-code": "tokens", "mimo-code": "both", zcode: "context", pi: "both",
  })
})

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

type Answers = {
  permission?: (request: PermissionRequest) => string | null
  question?: (request: QuestionRequest) => Record<string, string> | null
  /** Called on every event of the first turn, with what the test needs to act (abort, stop background). */
  onEvent?: (event: AgentEvent, act: { abort: () => void; adapter: AgentAdapter }) => void
}

type Turn = { events: AgentEvent[]; error?: Error; ms: number }

async function turn(adapter: AgentAdapter, text: string, answers: Answers = {}, overrides: Partial<AdapterContext> = {}): Promise<Turn> {
  const events: AgentEvent[] = []
  const controller = new AbortController()
  const ctx: AdapterContext = {
    sessionId: "s1",
    cwd: tmpdir(),
    permissionMode: "ask",
    signal: controller.signal,
    emit: (event) => {
      events.push(event)
      answers.onEvent?.(event, { abort: () => controller.abort(), adapter })
    },
    askPermission: async (request) => answers.permission?.(request) ?? null,
    askQuestion: async (request) => answers.question?.(request) ?? null,
    ...overrides,
  }
  const started = Date.now()
  let error: Error | undefined
  const reply = adapter.reply(text, ctx).catch((caught: Error) => {
    error = caught
  })
  // Invariant 1: the turn ends. A replay has no model to wait for, so 15 s is far past any real ending.
  const ended = await Promise.race([reply.then(() => true), Bun.sleep(15_000).then(() => false)])
  if (!ended) throw new Error(`turn did not end; last events: ${JSON.stringify(events.slice(-3))}`)
  return { events, error, ms: Date.now() - started }
}

function nativeOf(events: AgentEvent[]): string | undefined {
  return events.find((event): event is Extract<AgentEvent, { type: "native" }> => event.type === "native")?.nativeId
}

function ids(events: AgentEvent[]): Set<string> {
  const out = new Set<string>()
  for (const event of events) if ("id" in event && typeof event.id === "string") out.add(event.id)
  return out
}

function texts(events: AgentEvent[]): string[] {
  const byId = new Map<string, string>()
  for (const event of events) if (event.type === "text" && !event.notice) byId.set(event.id, event.text)
  return [...byId.values()].filter((text) => text.trim())
}

/** Invariant 4: tools and background work end settled, and emitted process cards obey Stage 3 invariants. */
function expectSettled(events: AgentEvent[]) {
  assertProcessCardInvariants(events, [])
  const tools = new Map<string, string>()
  for (const event of events) if (event.type === "tool") tools.set(event.id, event.status)
  for (const [id, status] of tools) expect({ id, status, settled: TERMINAL.has(status) }).toMatchObject({ settled: true })
  const background = events.filter((event): event is Extract<AgentEvent, { type: "background" }> => event.type === "background").at(-1)
  if (background) {
    expect(background.open).toBe(0)
    for (const task of background.tasks) expect(task.status).not.toBe("running")
  }
}

/** Invariants 2 and 3: a second message on the same session gets its own reply, with no event of the first turn. */
async function expectNextTurn(adapter: AgentAdapter, first: Turn) {
  // The daemon hands the agent's own session id back on the next turn, so the live process is reused.
  const second = await turn(adapter, "Reply with the single word: ok", {}, { nativeId: nativeOf(first.events) })
  expect(second.error).toBeUndefined()
  expect(texts(second.events).length).toBeGreaterThan(0)
  const before = ids(first.events)
  const leaked = [...ids(second.events)].filter((id) => before.has(id))
  expect(leaked).toEqual([])
  expectSettled(second.events)
}

// --- Claude: fake-claude replays the recording; the next turn is the recorded turn-ok on the same process.

function claude(scenario: string, extra: { spawns?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rudder-replay-claude-"))
  let spawn = 0
  const recorded = (name: string) => join(FIXTURES, "claude", "recorded", `${name}.jsonl`)
  const plan = extra.spawns ?? [`${recorded(scenario)}+${recorded("turn-ok")}`]
  const adapter = createClaudeAdapter({
    spec: spec("claude"),
    command: process.execPath,
    args: (base) => {
      const replay = plan[spawn] ?? plan.at(-1)!
      const log = join(dir, `stdin-${spawn}.jsonl`)
      spawn += 1
      return [join(FIXTURES, "claude", "fake-claude.ts"), replay, log, ...base]
    },
  })
  cleanups.push(async () => {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  })
  return adapter
}

const firstOption = (request: QuestionRequest) =>
  Object.fromEntries(request.questions.map((question) => [question.question, question.options[0]?.label ?? ""]))

test("Claude preserves independent replies when a background task wakes the same turn", async () => {
  const run = await turn(claude("background-done"), "background-done")
  const latest = new Map(run.events.flatMap((event) =>
    event.type === "text" && !event.notice && event.text.trim() ? [[event.id, event]] as const : []))
  expect(latest.size).toBeGreaterThan(1)
  const groups = [...latest.values()].map((event) => event.replyGroupId)
  expect(groups.every((id) => typeof id === "string" && id.startsWith("claude:"))).toBe(true)
  expect(new Set(groups).size).toBeGreaterThan(1)
}, 30_000)

test("Codex keeps the same reply identity from streaming through completion", async () => {
  const run = await turn(codex("tool-bash"), "tool-bash", { permission: pick("allow_once") })
  const events = run.events.filter((event): event is Extract<AgentEvent, { type: "text" }> => event.type === "text" && !event.notice)
  expect(events.length).toBeGreaterThan(1)
  expect(events.map((event) => event.replyGroupId)).toEqual(events.map((event) => event.id))
}, 30_000)

test("Grok text without a native reply ID has no asserted identity", async () => {
  const run = await turn(grok("tool-bash"), "tool-bash", { permission: pick("allow_once") })
  const events = run.events.filter((event): event is Extract<AgentEvent, { type: "text" }> => event.type === "text" && !event.notice)
  expect(events.length).toBeGreaterThan(1)
  expect(events.every((event) => event.replyGroupId === undefined)).toBe(true)
}, 30_000)

describe("recorded Claude Code 2.1.312", () => {
  const cases: [string, Answers][] = [
    ["turn-ok", {}],
    ["tool-bash", { permission: (request) => request.options.find((option) => option.kind === "allow_once")?.id ?? null }],
    ["perm-deny", { permission: (request) => request.options.find((option) => option.kind === "reject_once")?.id ?? null }],
    ["ask", { question: firstOption }],
    // Stopped once the CLI has taken the message (its init): the recording sent its interrupt as the reply began.
    ["interrupt", { onEvent: (event, act) => event.type === "native" && act.abort() }],
    ["background-done", {}],
    [
      "background-stop",
      { onEvent: (event, act) => event.type === "background" && event.paused && event.open > 0 && void act.adapter.stopBackground?.("s1") },
    ],
  ]
  for (const [scenario, answers] of cases) {
    test(`${scenario}: the turn ends settled and the next one answers`, async () => {
      const adapter = claude(scenario)
      const first = await turn(adapter, scenario, answers)
      if (scenario !== "interrupt") expect(first.error).toBeUndefined()
      expectSettled(first.events)
      await expectNextTurn(adapter, first)
    }, 30_000)
  }

  test("set-model and compaction: both recorded turns end, on one process", async () => {
    for (const scenario of ["set-model", "compaction"]) {
      const adapter = claude(scenario, { spawns: [join(FIXTURES, "claude", "recorded", `${scenario}.jsonl`)] })
      const first = await turn(adapter, "Reply ok.")
      expect(first.error).toBeUndefined()
      // The recording switched to haiku between the turns; the replay writes what followed once the adapter does too.
      const second = await turn(adapter, "again", {}, { nativeId: nativeOf(first.events), model: "haiku" })
      expect(second.error).toBeUndefined()
      expectSettled(second.events)
      expect([...ids(second.events)].filter((id) => ids(first.events).has(id))).toEqual([])
    }
  }, 30_000)

  // The real CLI says nothing after stop_task: the stopped task's notification, then silence (no text, no result).
  test("background-stop as recorded: after stop_task only the task's end arrives", async () => {
    const { recordedSpawn } = await import("./fixtures/recorded")
    const lines = recordedSpawn(join(FIXTURES, "claude", "recorded", "background-stop.jsonl"))
    const stop = lines.findIndex((line) => line.dir === "in" && "frame" in line && line.frame.request?.subtype === "stop_task")
    expect(stop).toBeGreaterThan(0)
    const after = lines.slice(stop + 1).flatMap((line) => (line.dir === "out" && "frame" in line ? [line.frame] : []))
    expect(after.map((frame) => frame.subtype ?? frame.type)).toEqual(["task_updated", "task_notification", "background_tasks_changed", "control_response"])
    expect(after.some((frame) => frame.type === "result" || frame.type === "assistant")).toBe(false)
  })
})

// --- Codex and Grok: replay-rpc.ts plays the recording; the next turn is the recorded turn-ok, rewritten onto the
// first recording's thread / session id.

function rpcCommand(agent: string, replay: string) {
  const dir = mkdtempSync(join(tmpdir(), `rudder-replay-${agent}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const recorded = join(FIXTURES, agent, "recorded")
  const bank = readdirSync(recorded).map((name) => join(recorded, name))
  return [process.execPath, join(FIXTURES, "replay-rpc.ts"), replay, join(dir, "launches"), ...bank]
}

function recordedPair(agent: string, scenario: string) {
  const recorded = (name: string) => join(FIXTURES, agent, "recorded", `${name}.jsonl`)
  return `${recorded(scenario)}+${recorded("turn-ok")}`
}

function codex(scenario: string) {
  const adapter = createCodexAdapter({ spec: spec("codex"), command: rpcCommand("codex", recordedPair("codex", scenario)) })
  cleanups.push(async () => {
    await adapter.dispose?.()
  })
  return adapter
}

function grok(scenario: string) {
  const adapter = createAcpAdapter({ spec: spec("grok"), command: rpcCommand("grok", recordedPair("grok", scenario)), cancelGraceMs: 300 })
  cleanups.push(async () => {
    await adapter.dispose?.()
  })
  return adapter
}

const pick = (kind: string) => (request: PermissionRequest) =>
  request.options.find((option) => option.kind === kind)?.id ?? request.options.find((option) => option.kind.startsWith(kind.split("_")[0]!))?.id ?? null

describe("recorded mainland ACP discovery", () => {
  const profiles = [
    { agent: "codebuddy", canCreateSession: false },
    { agent: "minimax-code", canCreateSession: false },
    { agent: "deepseek-harness", canCreateSession: true },
    { agent: "mimo-code", canCreateSession: true },
  ]
  for (const { agent, canCreateSession } of profiles) {
    test(`${agent}: real clean profile availability and capabilities`, async () => {
      const path = join(FIXTURES, agent, "recorded", "clean-profile.jsonl")
      const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === agent)!
      const adapter = entry.create(entry.spec, rpcCommand(agent, path))
      cleanups.push(async () => {
        await adapter.dispose?.()
      })
      const detected = await adapter.detect!()
      // sessionModelCatalog agents succeed on initialize before session/new runs in prepareModels.
      expect(detected).toEqual({ available: true })
      const prepare = () =>
        adapter.prepareModels
          ? adapter.prepareModels({ sessionId: `${agent}-discovery`, cwd: tmpdir(), permissionMode: "ask" })
          : adapter.listModels!()
      if (!canCreateSession) {
        await expect(prepare()).rejects.toThrow("Authentication required")
        return
      }
      const prepared = await prepare()
      const models = Array.isArray(prepared) ? prepared : prepared.models
      if (agent === "deepseek-harness") {
        expect(models[0]?.id).toBe(JSON.stringify(["deepseek-official", "deepseek-v4-flash"]))
        expect(models[0]?.efforts).toEqual(["off", "low", "high", "max"])
        expect(adapter.listPermissionModes?.()).toBeUndefined()
      } else {
        expect(models[0]?.id).toBe("xiaomi/mimo-v2.6-pro-ultraspeed")
        // MiMo's plan mode hangs on plan_exit over ACP (probe 2026-11-28), so Rudder does not offer it.
        expect(adapter.listPermissionModes?.()?.map(({ id }) => id)).toEqual(["build"])
      }
    })
  }
})

// 2026-11-17 questions: Codex 0.169 request_user_input and an MCP tool's approval + form (recorded on DeepSeek).
describe("recorded Codex questions", () => {
  test("request_user_input reaches askQuestion and the answer reaches Codex", async () => {
    const asked: QuestionRequest[] = []
    const run = await turn(codex("ask-default"), "ask", {
      question: (request) => {
      asked.push(request)
      return { [request.questions[0]!.question]: "Red" }
    },
    })
    expect(run.error).toBeUndefined()
    expect(asked[0]!.questions[0]).toMatchObject({ question: "Which color do you prefer: red or blue?", header: "Color", allowsOther: true })
    expect(texts(run.events).join("")).toContain("red")
  }, 30_000)

  test("an MCP tool's approval is a permission card and its form a question card", async () => {
    const permissions: PermissionRequest[] = []
    const asked: QuestionRequest[] = []
    const run = await turn(codex("elicit-form"), "order", {
      permission: (request) => {
      permissions.push(request)
      return "accept"
    },
      question: (request) => {
      asked.push(request)
      return null
    },
    })
    expect(run.error).toBeUndefined()
    expect(permissions[0]).toMatchObject({ tool: "mcp__probe__order_pizza" })
    expect(asked[0]!.questions.map((item) => item.header)).toEqual(["How many", "Crust", "Extra sauce", "Note for the kitchen", "Size", "Toppings"])
  }, 30_000)
})

// 2026-11-17 Grok 1.0.88: ask_user_question with multiSelect reaches the phone as a multi-select question.
describe("recorded Grok multi-select", () => {
  test("the question card is multi-select", async () => {
    const asked: QuestionRequest[] = []
    const run = await turn(grok("ask-multi"), "toppings", {
      question: (request) => {
        asked.push(request)
        return { [request.questions[0]!.question]: "Cheese (Recommended), Mushroom" }
      },
    })
    expect(run.error).toBeUndefined()
    expect(asked[0]!.questions[0]).toMatchObject({ question: "Which toppings do you want?", multiSelect: true })
  }, 30_000)
})

// 2026-11-17 Grok 1.0.88: an MCP form arrives as `_x.ai/mcp/elicit` and becomes a question card.
describe("recorded Grok MCP form", () => {
  test("the form reaches askQuestion with every field", async () => {
    const asked: QuestionRequest[] = []
    const run = await turn(grok("elicit-form"), "order", { permission: pick("allow_once"), question: (request) => {
      asked.push(request)
      return null
    } })
    expect(run.error).toBeUndefined()
    expect(asked[0]!.questions.map((item) => item.header)).toEqual(["Toppings", "Size", "Crust", "Extra sauce", "How many", "Note for the kitchen"])
    expect(asked[0]!.questions[0]).toMatchObject({ multiSelect: true })
  }, 30_000)
})

// 2026-11-17 continuation turns: the child thread ends after its parent's turn/completed (recorded on DeepSeek).
describe("recorded Codex wake-child", () => {
  // 2026-11-18: the recorded child asks to run its command after the parent's turn/completed. It is asked on a
  // continuation turn (it used to be answered cancel), and its end then offers the message_text continuation.
  test("a subagent's approval after its parent turn is asked on a buffered continuation; its end adds no extra prompt", async () => {
    const adapter = codex("wake-child")
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    const identity = { sessionId: "s1", turnId: "t1", generation: 0, agentId: "codex" }
    const first = await turn(adapter, "wake-child", { permission: pick("allow_once") }, { executionIdentity: identity })
    expect(first.error).toBeUndefined()
    const until = async (count: number) => {
      const deadline = Date.now() + 5000
      while (offers.length < count && Date.now() < deadline) await Bun.sleep(10)
    }
    await until(1)
    expect(offers).toHaveLength(1)
    // Read before any toMatchObject: both offers share one identity object.
    const nativeId = offers[0]!.identity.nativeSessionId
    expect(nativeId).toEqual(expect.any(String))
    expect(offers[0]).toMatchObject({ delivery: "buffered", identity })
    expect(offers[0]!.detail).toContain("sleep 20 && echo CHILD_DONE")
    const asked: PermissionRequest[] = []
    const approval = await turn(adapter, offers[0]!.detail, {
      permission: (request) => {
        asked.push(request)
        return pick("allow_once")(request)
      },
    }, {
      executionIdentity: { ...identity, turnId: "t2" },
      nativeId,
      continuation: { key: offers[0]!.key, delivery: "buffered" },
    })
    expect(approval.error).toBeUndefined()
    expect(asked.map((request) => request.tool)).toEqual(["Shell"])
    await Bun.sleep(300)
    expect(offers).toHaveLength(1)
  }, 30_000)

  test("a stop quiets the session: the finished subagent offers nothing", async () => {
    const adapter = codex("wake-child")
    const offers: unknown[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    let stopped = false
    const onEvent = () => {
      if (stopped) return
      stopped = true
      adapter.cancelContinuation!("s1")
    }
    await turn(adapter, "wake-child", { permission: pick("allow_once"), onEvent }, { executionIdentity: { sessionId: "s1", turnId: "t1", generation: 0, agentId: "codex" } })
    await Bun.sleep(300)
    expect(offers).toEqual([])
  }, 30_000)
})

describe("recorded Codex 0.165.0 (DeepSeek)", () => {
  const cases: [string, Answers][] = [
    ["turn-ok", {}],
    ["tool-bash", { permission: pick("allow_once") }],
    ["perm-deny", { permission: pick("reject_once") }],
    ["interrupt", { onEvent: (event, act) => (event.type === "reasoning" || event.type === "text") && act.abort() }],
  ]
  for (const [scenario, answers] of cases) {
    test(`${scenario}: the turn ends settled and the next one answers`, async () => {
      const adapter = codex(scenario)
      const first = await turn(adapter, scenario, answers)
      if (scenario !== "interrupt") expect(first.error).toBeUndefined()
      expectSettled(first.events)
      await expectNextTurn(adapter, first)
    }, 30_000)
  }

  test("auth-error: the 401 ends the turn as an error and the next one answers", async () => {
    const adapter = codex("auth-error")
    const first = await turn(adapter, "Reply ok.")
    expect(first.error?.message).toContain("401")
    // Codex's own "Reconnecting... n/5" back-offs reach the turn guard as retry events.
    const retries = first.events.filter((event) => event.type === "retry")
    expect(retries.map((event) => (event as { attempt: number }).attempt)).toEqual([1, 2, 3, 4, 5])
    expectSettled(first.events)
    await expectNextTurn(adapter, first)
  }, 30_000)
})

describe("recorded Grok 1.0.70", () => {
  const cases: [string, Answers][] = [
    ["turn-ok", {}],
    ["tool-bash", { permission: pick("allow_once") }],
    ["ask", { question: firstOption }],
    ["interrupt", { onEvent: (event, act) => (event.type === "reasoning" || event.type === "text") && act.abort() }],
    ["background-done", {}],
    // 2026-11-18: the held turn ends on Grok's queue report and the wake's own turn_completed.
    ["wake-subagent", {}],
  ]
  for (const [scenario, answers] of cases) {
    test(`${scenario}: the turn ends settled and the next one answers`, async () => {
      const adapter = grok(scenario)
      const first = await turn(adapter, scenario, answers)
      if (scenario !== "interrupt") expect(first.error).toBeUndefined()
      expectSettled(first.events)
      await expectNextTurn(adapter, first)
    }, 30_000)
  }
})

// r66 recorded these three with a DeepSeek key in a throwaway config (scripts/record); r70 0.8 replays them.
for (const [agent, version] of [
  ["qwen", "Qwen Code 0.26.3"],
  ["goose", "goose"],
  ["pi", "pi-acp 0.0.34"],
  // 2026-11-17: the owner's Copilot Free login.
  ["copilot", "Copilot CLI 1.0.112"],
] as const) {
  describe(`recorded ${version}`, () => {
    const acp = (scenario: string) => {
      const adapter = createAcpAdapter({
        spec: spec(agent),
        command: rpcCommand(agent, recordedPair(agent, scenario)),
        cancelGraceMs: 300,
        ...(agent === "pi" ? { dialect: piAcpLegacyDialect } : {}),
      })
      cleanups.push(async () => {
        await adapter.dispose?.()
      })
      return adapter
    }
    const recorded = new Set(readdirSync(join(FIXTURES, agent, "recorded")).map((name) => name.replace(/\.jsonl$/, "")))
    const cases: [string, Answers][] = [
      ["turn-ok", {}],
      ["tool-bash", { permission: pick("allow_once") }],
      ["perm-deny", { permission: pick("reject_once") }],
      ["interrupt", { onEvent: (event, act) => (event.type === "reasoning" || event.type === "text") && act.abort() }],
      // 2026-11-17: subagent, file edits, a three-step task and a long reasoned answer.
      ["subagent", { permission: pick("allow_once") }],
      ["edit-file", { permission: pick("allow_once") }],
      ["plan", { permission: pick("allow_once") }],
      ["think", {}],
    ]
    for (const [scenario, answers] of cases.filter(([name]) => recorded.has(name))) {
      test(`${scenario}: the turn ends settled and the next one answers`, async () => {
        const adapter = acp(scenario)
        const first = await turn(adapter, scenario, answers)
        if (scenario !== "interrupt") expect(first.error).toBeUndefined()
        expectSettled(first.events)
        await expectNextTurn(adapter, first)
      }, 30_000)
    }
  })
}

// 2026-11-17: what the phone gets from the Qwen Code / goose / pi recordings (DeepSeek, owner-approved).
describe("recorded ACP cards", () => {
  const replay = async (agent: "qwen" | "goose" | "pi" | "copilot", scenario: string, answers: Answers = { permission: pick("allow_once") }) => {
    const adapter = createAcpAdapter({
      spec: spec(agent),
      command: rpcCommand(agent, recordedPair(agent, scenario)),
      cancelGraceMs: 300,
      ...(agent === "qwen" ? { chunkUsage: true } : {}),
      ...(agent === "pi" ? { dialect: piAcpLegacyDialect } : {}),
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
    })
    const result = await turn(adapter, scenario, answers)
    const tools = new Map<string, Extract<AgentEvent, { type: "tool" }>>()
    const texts = new Map<string, string>()
    for (const event of result.events) {
      if (event.type === "tool") tools.set(event.id, event)
      if (event.type === "text") texts.set(event.id, event.text)
    }
    return { ...result, tools: [...tools.values()], texts: [...texts.values()] }
  }

  test("Qwen Code: the subagent's speech and calls stay on its Agent card", async () => {
    const run = await replay("qwen", "subagent")
    const agents = run.tools.filter((tool) => tool.tool === "Agent")
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({ status: "completed", output: "Count: 3\nFiles: alpha.txt, beta.txt, gamma.md" })
    expect(run.tools.some((tool) => tool.kind === "execute")).toBe(false)
    expect(run.texts.some((text) => text.startsWith("Count: 3"))).toBe(false)
    expect(run.texts.at(-1)).toContain("The subagent reported back")
  }, 30_000)

  // Copilot CLI 1.0.112 (owner's Copilot Free login): the subagent's chunks and calls carry
  // `_meta["github.com/copilot"].agentId`, linked to the task call by the opted-in `subagent.started` event.
  test("Copilot: task calls are Agent cards and the subagent's speech and calls stay on them", async () => {
    const run = await replay("copilot", "subagent")
    const agents = run.tools.filter((tool) => tool.tool === "Agent")
    expect(agents.map((tool) => tool.status)).toEqual(["failed", "failed", "completed"])
    expect(agents[2]?.output).toContain("alpha.txt")
    expect(run.tools.some((tool) => tool.kind === "execute")).toBe(false)
    expect(run.texts.some((text) => text.includes("Error: Execution failed"))).toBe(false)
    const reasoning = run.events.flatMap((event) => (event.type === "reasoning" ? [event.text] : [])).join("")
    expect(reasoning).not.toContain("Counting files non-recursively")
    expect(run.texts.at(-1)).toContain("3")
  }, 60_000)

  // Copilot keeps session/prompt open until a background subagent ends; its task call completes at launch.
  test("Copilot: a background subagent is a running background task until it ends with its own words", async () => {
    const run = await replay("copilot", "wake-subagent")
    const card = run.tools.find((tool) => tool.tool === "Agent")!
    const states = run.events.flatMap((event) => (event.type === "tool" && event.id === card.id ? [event] : []))
    expect(states.findIndex((event) => event.status === "completed")).toBe(states.length - 1)
    expect(card).toMatchObject({ status: "completed", output: "DONE" })
    const background = run.events.flatMap((event) => (event.type === "background" ? [event] : []))
    expect(background[0]).toMatchObject({ open: 1, tasks: [{ kind: "subagent", title: "Run delayed completion task", status: "running", toolId: card.id }] })
    expect(background.at(-1)).toMatchObject({ open: 0, tasks: [{ status: "done" }] })
    expect(run.texts.some((text) => text.includes("Agent started in background"))).toBe(false)
    expect(run.texts.some((text) => text.includes("Launched."))).toBe(true)
    expect(run.texts.at(-1)).toBe("DONE")
  }, 60_000)

  test("Copilot: a background subagent that fails shows its error on the card, not in the reply", async () => {
    const run = await replay("copilot", "wake-subagent-failed")
    const card = run.tools.find((tool) => tool.tool === "Agent")!
    expect(card).toMatchObject({ status: "failed", output: "400 The requested model is not supported." })
    const background = run.events.flatMap((event) => (event.type === "background" ? [event] : []))
    expect(background.at(-1)).toMatchObject({ open: 0, tasks: [{ status: "failed" }] })
    expect(run.texts.some((text) => text.includes("Error: Execution failed"))).toBe(false)
  }, 60_000)

  test("Copilot: todo bookkeeping (sql on todos) adds no cards; the plan list still arrives", async () => {
    const run = await replay("copilot", "plan")
    expect(run.tools.map((tool) => tool.kind)).toEqual(["execute", "execute", "execute"])
    const plans = run.events.flatMap((event) => (event.type === "plan" ? [event] : []))
    expect(plans.at(-1)?.entries).toHaveLength(3)
  }, 60_000)

  // Copilot's own status lines ("Info: Operation cancelled by user", "Info: … Retrying...") come as chunks without a
  // messageId; every model reply has one.
  test("Copilot: its Info status lines are not part of the reply", async () => {
    const run = await replay("copilot", "perm-deny", { permission: pick("reject_once") })
    expect(run.texts.some((text) => text.includes("Info: Operation cancelled by user"))).toBe(false)
  }, 60_000)

  test("Qwen Code: writes and edits carry their diffs", async () => {
    const run = await replay("qwen", "edit-file")
    expect(run.tools.map((tool) => [tool.kind, tool.diffs?.length ?? 0])).toEqual([["edit", 1], ["read", 0], ["edit", 1]])
  }, 30_000)

  test("qwen: edit-file reports tokens and context", async () => {
    const run = await replay("qwen", "edit-file")
    const usage = run.events.flatMap((event) => (event.type === "usage" ? [event.usage] : []))[0]
    expect(usage?.outputTokens).toBeGreaterThan(0)
    expect(usage?.contextUsed).toBeGreaterThan(0)
  }, 30_000)

  test("goose: kinds come from its tool names, delegate is an Agent card, write and edit carry diffs", async () => {
    const edit = await replay("goose", "edit-file")
    expect(edit.tools.map((tool) => [tool.kind, tool.diffs?.length ?? 0, tool.exitCode ?? null])).toEqual([
      ["edit", 1, null],
      ["execute", 0, 0],
      ["edit", 1, null],
      ["execute", 0, 0],
    ])
    expect(edit.tools[2]?.diffs?.[0]).toEqual({ path: "notes.txt", oldText: "hello", newText: "hello world" })
    const sub = await replay("goose", "subagent")
    expect(sub.tools.map((tool) => tool.tool)).toEqual(["Agent"])
  }, 30_000)

  test("pi: shell cards show the command, its streamed output and exit code; the startup banner is not a reply", async () => {
    const run = await replay("pi", "plan")
    // The model picks its own commands each recording (pi 1.5.2 also writes a todo file): check the card shape.
    const shells = run.tools.filter((tool) => tool.kind === "execute")
    expect(shells.length).toBeGreaterThan(0)
    for (const tool of shells) {
      expect(tool.detail).toBe(tool.title)
      expect(typeof tool.output).toBe("string")
      expect(tool.output!.length).toBeGreaterThan(0)
      expect(tool.exitCode).toBe(0)
    }
    expect(run.texts.some((text) => /^pi v\d/.test(text))).toBe(false)
  }, 30_000)

  test("pi: a refused key that ends the turn with nothing says so", async () => {
    const run = await replay("pi", "auth-error")
    expect((run.error as { copy?: { code?: string } } | undefined)?.copy?.code).toBe("agent_silent_turn")
  }, 30_000)
})

// 2026-11-28: CodeBuddy Code 2.185.0, DeepSeek Harness 0.2.2-rc.5, MiniMax Code 0.7.9 and MiMo Code 0.1.17 recorded on
// DeepSeek (scripts/record/record-<id>.ts, isolated homes), replayed through the registry's own adapter for each.
describe("recorded mainland ACP agents", () => {
  const MAINLAND = ["codebuddy", "deepseek-harness", "minimax-code", "mimo-code"] as const
  type Mainland = (typeof MAINLAND)[number]
  // DSH's recorder selected deepseek-flash after session/new (its default id is not served by api.deepseek.com).
  const DSH_MODEL = JSON.stringify(["deepseek-official", "deepseek-flash"])

  const mainland = (agent: Mainland, scenario: string) => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === agent)!
    const adapter = entry.create(entry.spec, rpcCommand(agent, recordedPair(agent, scenario)))
    cleanups.push(async () => {
      await adapter.dispose?.()
    })
    return adapter
  }

  const run = async (agent: Mainland, scenario: string, answers: Answers = {}, overrides: Partial<AdapterContext> = {}) => {
    const adapter = mainland(agent, scenario)
    const first = await turn(adapter, scenario, answers, { ...(agent === "deepseek-harness" ? { model: DSH_MODEL } : {}), ...overrides })
    const tools = new Map<string, Extract<AgentEvent, { type: "tool" }>>()
    for (const event of first.events) if (event.type === "tool") tools.set(event.id, event)
    return { adapter, first, tools: [...tools.values()] }
  }

  const usages = (events: AgentEvent[]) => events.flatMap((event) => (event.type === "usage" ? [event.usage] : []))
  const recorded = (agent: Mainland) => new Set(readdirSync(join(FIXTURES, agent, "recorded")).map((name) => name.replace(/\.jsonl$/, "")))

  const asking = (kind: string) => {
    const asked: PermissionRequest[] = []
    const answers: Answers = { permission: (request) => (asked.push(request), pick(kind)(request)) }
    return { asked, answers }
  }
  const kindsOf = (request: PermissionRequest) => request.options.map((option) => option.kind).sort()

  // A turn, then a new process: the second turn resumes the first one's native id (session/load or session/resume) and
  // the agent still has the first turn's word.
  const resumed = async (agent: Mainland) => {
    const command = rpcCommand(agent, join(FIXTURES, agent, "recorded", "resume.jsonl"))
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === agent)!
    const make = () => {
      const adapter = entry.create(entry.spec, command)
      cleanups.push(async () => {
        await adapter.dispose?.()
      })
      return adapter
    }
    const overrides = agent === "deepseek-harness" ? { model: DSH_MODEL } : {}
    const first = await turn(make(), "Remember the word lantern. Reply ok.", {}, overrides)
    const nativeId = nativeOf(first.events)
    expect(nativeId).toEqual(expect.any(String))
    // A fresh adapter on the same launch counter plays the recording's second process.
    const second = await turn(make(), "What word did I ask you to remember?", {}, { ...overrides, nativeId })
    return { first, second, nativeId }
  }

  for (const agent of MAINLAND) {
    test(`${agent}: resume keeps the native session id and the second turn remembers the first`, async () => {
      const { first, second, nativeId } = await resumed(agent)
      expect(first.error).toBeUndefined()
      expect(second.error).toBeUndefined()
      expect(nativeOf(second.events) ?? nativeId).toBe(nativeId)
      expect(texts(second.events).join("\n").toLowerCase()).toContain("lantern")
      expectSettled(second.events)
    }, 30_000)

    test(`${agent}: interrupt ends the turn with no tool left running`, async () => {
      const adapter = mainland(agent, "interrupt")
      const first = await turn(adapter, "interrupt", { onEvent: (event, act) => (event.type === "reasoning" || event.type === "text") && act.abort() }, agent === "deepseek-harness" ? { model: DSH_MODEL } : {})
      expectSettled(first.events)
      expect(first.events.some((event) => event.type === "text" || event.type === "reasoning")).toBe(true)
    }, 30_000)
  }

  test("mimo-code: the cost total session/load replays is the baseline, so the resumed turn costs only itself", async () => {
    const { first, second } = await resumed("mimo-code")
    // resume.jsonl: 0.003746994 after the first turn (replayed again while loading), 0.00387915 after the second.
    expect(usages(first.events).at(-1)?.costUsd).toBeCloseTo(0.003746994, 12)
    expect(usages(second.events).at(-1)?.costUsd).toBeCloseTo(0.00387915 - 0.003746994, 12)
  }, 30_000)

  // Usage: what each CLI really reports decides what the card can show.
  test("codebuddy: usage is the usage_update context (used / size); no token counts reach the adapter", async () => {
    const { first } = await run("codebuddy", "turn-ok")
    expect(usages(first.events).at(-1)).toEqual({ contextUsed: expect.any(Number), contextSize: 200000 })
    expect(usages(first.events).at(-1)!.contextUsed).toBeGreaterThan(0)
  }, 30_000)

  test("deepseek-harness: usage is the usage_update context (used / size); no token counts, no cost", async () => {
    const { first } = await run("deepseek-harness", "turn-ok")
    expect(usages(first.events).at(-1)).toEqual({ contextUsed: expect.any(Number), contextSize: 1048576 })
  }, 30_000)

  test("minimax-code: usage is PromptResponse.usage tokens; it sends no usage_update, so no context", async () => {
    const { first } = await run("minimax-code", "turn-ok")
    const usage = usages(first.events).at(-1)!
    expect(usage.inputTokens).toBeGreaterThan(0)
    expect(usage.cacheReadTokens).toBeGreaterThan(0)
    expect(usage.contextUsed).toBeUndefined()
    expect(usage.costUsd).toBeUndefined()
  }, 30_000)

  test("mimo-code: usage is both: PromptResponse.usage tokens and usage_update context with a USD cost", async () => {
    const { first } = await run("mimo-code", "turn-ok")
    const usage = usages(first.events).at(-1)!
    expect(usage).toMatchObject({ contextSize: 1048576 })
    expect(usage.inputTokens).toBeGreaterThan(0)
    expect(usage.contextUsed).toBeGreaterThan(0)
    expect(usage.costUsd).toBeGreaterThan(0)
  }, 30_000)

  // Permissions. CodeBuddy (`--permission-mode default`), DSH (read-only) and MiMo (bash: ask) ask natively; MiniMax's
  // new sessions are in `auto`, so a workspace command runs unasked and only its `default` mode (perm-ask) asks.
  for (const agent of ["codebuddy", "deepseek-harness", "mimo-code"] as const) {
    test(`${agent}: a shell command asks through session/request_permission; allow runs it`, async () => {
      const { asked, answers } = asking("allow_once")
      const { first, tools } = await run(agent, "tool-bash", answers)
      expect(first.error).toBeUndefined()
      expect(asked).toHaveLength(1)
      expect(kindsOf(asked[0]!)).toEqual(expect.arrayContaining(["allow_once", "reject_once"]))
      expect(tools.at(-1)?.status).toBe("completed")
      expectSettled(first.events)
    }, 30_000)

    test(`${agent}: reject ends the turn with the command not run`, async () => {
      const { asked, answers } = asking("reject_once")
      const { first, tools } = await run(agent, "perm-deny", answers)
      expect(first.error).toBeUndefined()
      expect(asked).toHaveLength(1)
      // CodeBuddy cancels the call (and its turn: stopReason cancelled); DSH and MiMo decline it.
      expect(tools.at(-1)?.status).toBe(agent === "codebuddy" ? "cancelled" : "declined")
      expectSettled(first.events)
    }, 30_000)
  }

  test("minimax-code: in auto mode a workspace command runs without asking", async () => {
    const { asked, answers } = asking("reject_once")
    const { first, tools } = await run("minimax-code", "perm-deny", answers)
    expect(first.error).toBeUndefined()
    expect(asked).toEqual([])
    expect(tools.at(-1)?.status).toBe("completed")
  }, 30_000)

  test("minimax-code: in default mode a download asks (allow_once / allow_always / reject_once); declining fails that call and the turn goes on", async () => {
    const { asked, answers } = asking("reject_once")
    const { first, tools } = await run("minimax-code", "perm-ask", answers)
    expect(first.error).toBeUndefined()
    expect(asked).toHaveLength(1)
    expect(kindsOf(asked[0]!)).toEqual(["allow_always", "allow_once", "reject_once"])
    expect(tools.map((tool) => tool.status)).toContain("failed")
    expect(texts(first.events).length).toBeGreaterThan(0)
    expectSettled(first.events)
  }, 30_000)

  // Wrong key. Only MiMo is silent: the turn ends with no text and no error.
  test("a refused key: CodeBuddy, DSH and MiniMax end the turn as an error; MiMo ends it empty", async () => {
    const message = async (agent: Mainland) => (await run(agent, "auth-error")).first
    expect((await message("codebuddy")).error?.message).toContain("refused to continue")
    expect((await message("deepseek-harness")).error?.message).toContain("Authentication Fails")
    expect((await message("minimax-code")).error?.message).toContain("401")
    const mimo = await message("mimo-code")
    expect(mimo.error).toBeUndefined()
    expect(texts(mimo.events)).toEqual([])
  }, 60_000)

  // What the handshake and session/new offered: capability declarations come from here.
  test("recorded handshakes: image input, modes, reasoning options and any elicitation", async () => {
    const frames = (agent: Mainland) => {
      const lines = recordedSpawn(join(FIXTURES, agent, "recorded", "models.jsonl"), 1)
      const result = (id: number) => lines.flatMap((line) => (line.dir === "out" && "frame" in line && line.frame.id === id ? [line.frame.result as Record<string, any>] : []))[0]!
      const init = lines.flatMap((line) => (line.dir === "in" && "frame" in line && line.frame.method === "initialize" ? [line.frame.params as Record<string, any>] : []))[0]!
      return { init, agent: result(1), created: result(2) }
    }
    const categories = (agent: Mainland) => (frames(agent).created.configOptions as { category?: string }[]).map((option) => option.category)
    for (const agent of MAINLAND) expect(frames(agent).init.clientCapabilities.elicitation).toEqual({ form: {} })
    expect([frames("codebuddy").agent.agentCapabilities.promptCapabilities.image, frames("deepseek-harness").agent.agentCapabilities.promptCapabilities.image]).toEqual([true, false])
    expect([frames("minimax-code").agent.agentCapabilities.promptCapabilities.image, frames("mimo-code").agent.agentCapabilities.promptCapabilities.image]).toEqual([true, true])
    // thought_level: CodeBuddy and DSH list it; MiniMax and MiMo carry the effort in the model id instead.
    expect(categories("codebuddy")).toContain("thought_level")
    expect(categories("deepseek-harness")).toContain("thought_level")
    expect(categories("minimax-code")).not.toContain("thought_level")
    expect(categories("mimo-code")).not.toContain("thought_level")
    expect((frames("codebuddy").created.modes.availableModes as { id: string }[]).map((mode) => mode.id)).toEqual(["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions", "fullAccess"])
    expect((frames("minimax-code").created.modes.availableModes as { id: string }[]).map((mode) => mode.id)).toEqual(["default", "plan"])
    expect((frames("mimo-code").created.modes.availableModes as { id: string }[]).map((mode) => mode.id)).toEqual(["build", "plan"])
    expect(frames("deepseek-harness").created.modes).toBeUndefined()
  })

  // No question or elicitation request reached the client in any recording: the only agent-to-client request is
  // session/request_permission (CodeBuddy's `_codebuddy.ai/*` extras are notifications).
  test("no recording holds an elicitation or question request from the agent", () => {
    for (const agent of MAINLAND) {
      for (const name of recorded(agent)) {
        const lines = recordedSpawn(join(FIXTURES, agent, "recorded", `${name}.jsonl`), 1)
        const methods = new Set(lines.flatMap((line) => (line.dir === "out" && "frame" in line && typeof line.frame.method === "string" && line.frame.id !== undefined ? [line.frame.method] : [])))
        for (const method of methods) expect({ agent, name, method: method === "session/request_permission" ? "ok" : method }).toEqual({ agent, name, method: "ok" })
      }
    }
  })

  for (const agent of MAINLAND) {
    test(`${agent}: turn-ok replies and the next turn answers`, async () => {
      const { adapter, first } = await run(agent, "turn-ok")
      expect(first.error).toBeUndefined()
      expect(texts(first.events).length).toBeGreaterThan(0)
      expect(nativeOf(first.events)).toEqual(expect.any(String))
      expectSettled(first.events)
      await expectNextTurn(adapter, first)
    }, 30_000)

    test(`${agent}: think, edit-file, plan and subagent turns end settled`, async () => {
      for (const scenario of ["think", "edit-file", "plan", "subagent"]) {
        const { first } = await run(agent, scenario, { permission: pick("allow_once") })
        expect({ scenario, error: first.error?.message }).toEqual({ scenario, error: undefined })
        expect(texts(first.events).length).toBeGreaterThan(0)
        expectSettled(first.events)
      }
    }, 60_000)
  }
})

// 2026-11-28 Kimi Code CLI 2.8.1 (recorded on DeepSeek), Gemini CLI 0.71.1 and Antigravity 1.5.14 (free scenarios only:
// no Gemini key, and no prompt is ever sent to the owner's Antigravity login).
describe("recorded Kimi, Gemini and Antigravity", () => {
  const replayed = (agent: string, scenario: string) => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === agent)!
    const adapter = entry.create(entry.spec, rpcCommand(agent, recordedPair(agent, scenario)))
    cleanups.push(async () => {
      await adapter.dispose?.()
    })
    return adapter
  }
  const usages = (events: AgentEvent[]) => events.flatMap((event) => (event.type === "usage" ? [event.usage] : []))
  const asking = (kind: string) => {
    const asked: PermissionRequest[] = []
    return { asked, answers: { permission: (request: PermissionRequest) => (asked.push(request), pick(kind)(request)) } as Answers }
  }
  const handshake = (agent: string, scenario = "models") => {
    const lines = recordedSpawn(join(FIXTURES, agent, "recorded", `${scenario}.jsonl`), 1)
    const result = (id: number) => lines.flatMap((line) => (line.dir === "out" && "frame" in line && line.frame.id === id ? [line.frame] : []))[0]!
    const init = lines.flatMap((line) => (line.dir === "in" && "frame" in line && line.frame.method === "initialize" ? [line.frame.params as Record<string, any>] : []))[0]!
    return { init, agent: result(1).result as Record<string, any>, created: result(2) }
  }
  const tools = (events: AgentEvent[]) => {
    const byId = new Map<string, Extract<AgentEvent, { type: "tool" }>>()
    for (const event of events) if (event.type === "tool") byId.set(event.id, event)
    return [...byId.values()]
  }

  test("kimi: turn-ok replies, ends settled and the next turn answers", async () => {
    const adapter = replayed("kimi", "turn-ok")
    const first = await turn(adapter, "turn-ok")
    expect(first.error).toBeUndefined()
    expect(texts(first.events).length).toBeGreaterThan(0)
    expect(nativeOf(first.events)).toEqual(expect.any(String))
    expectSettled(first.events)
    await expectNextTurn(adapter, first)
  }, 30_000)

  test("kimi: usage is the usage_update context (used / size); no PromptResponse.usage, no cost", async () => {
    const first = await turn(replayed("kimi", "turn-ok"), "turn-ok")
    expect(first.events).toContainEqual({ type: "contextSnapshot", used: expect.any(Number), size: 262144, observedAt: expect.any(Number) })
    expect(usages(first.events).at(-1)).toEqual({ contextUsed: expect.any(Number), contextSize: 262144 })
    expect(usages(first.events).at(-1)!.contextUsed).toBeGreaterThan(0)
  }, 30_000)

  test("kimi: a shell command asks natively (allow_once / allow_always / reject_once); allow runs it, reject fails the call", async () => {
    const allow = asking("allow_once")
    const allowed = await turn(replayed("kimi", "tool-bash"), "tool-bash", allow.answers)
    expect(allowed.error).toBeUndefined()
    expect(allow.asked).toHaveLength(1)
    expect(allow.asked[0]!.options.map((option) => option.kind).sort()).toEqual(["allow_always", "allow_once", "reject_once"])
    expect(tools(allowed.events).at(-1)?.status).toBe("completed")
    expectSettled(allowed.events)

    const deny = asking("reject_once")
    const denied = await turn(replayed("kimi", "perm-deny"), "perm-deny", deny.answers)
    expect(denied.error).toBeUndefined()
    expect(deny.asked).toHaveLength(1)
    expect(tools(denied.events).some((tool) => tool.status === "failed" || tool.status === "declined")).toBe(true)
    expectSettled(denied.events)
  }, 30_000)

  test("kimi: interrupt ends the turn with no tool left running", async () => {
    const first = await turn(replayed("kimi", "interrupt"), "interrupt", { onEvent: (event, act) => (event.type === "reasoning" || event.type === "text") && act.abort() })
    expectSettled(first.events)
    expect(first.events.some((event) => event.type === "text" || event.type === "reasoning")).toBe(true)
  }, 30_000)

  test("kimi: resume keeps the native session id and the second turn remembers the first", async () => {
    const command = rpcCommand("kimi", join(FIXTURES, "kimi", "recorded", "resume.jsonl"))
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "kimi")!
    const make = () => {
      const adapter = entry.create(entry.spec, command)
      cleanups.push(async () => {
        await adapter.dispose?.()
      })
      return adapter
    }
    const first = await turn(make(), "Remember the word lantern. Reply ok.")
    const nativeId = nativeOf(first.events)
    expect(nativeId).toEqual(expect.any(String))
    const second = await turn(make(), "What word did I ask you to remember?", {}, { nativeId })
    expect(second.error).toBeUndefined()
    expect(nativeOf(second.events) ?? nativeId).toBe(nativeId)
    expect(texts(second.events).join("\n").toLowerCase()).toContain("lantern")
    expectSettled(second.events)
  }, 30_000)

  test("kimi: think, edit-file, plan and subagent turns end settled", async () => {
    for (const scenario of ["think", "edit-file", "plan", "subagent"]) {
      const first = await turn(replayed("kimi", scenario), scenario, { permission: pick("allow_once") })
      expect({ scenario, error: first.error?.message }).toEqual({ scenario, error: undefined })
      expect(texts(first.events).length).toBeGreaterThan(0)
      expectSettled(first.events)
    }
  }, 60_000)

  test("kimi: a refused key ends the turn as an error naming the failed authentication", async () => {
    const first = await turn(replayed("kimi", "auth-error"), "auth-error")
    expect(first.error?.message).toContain("Authentication")
  }, 30_000)

  test("kimi: handshake advertises image input, no thought_level, four modes, and session/new lists the one model", () => {
    const { init, agent, created } = handshake("kimi")
    expect(init.clientCapabilities.elicitation).toEqual({ form: {} })
    expect(agent.agentInfo.name).toBe("Kimi Code CLI")
    expect(agent.agentCapabilities).toMatchObject({ loadSession: true, promptCapabilities: { image: true } })
    expect(agent.agentCapabilities.sessionCapabilities).toHaveProperty("fork")
    const result = created.result as Record<string, any>
    expect((result.configOptions as { category?: string; id: string }[]).map((option) => option.category ?? option.id)).toEqual(["model", "mode"])
    expect((result.modes.availableModes as { id: string }[]).map((mode) => mode.id)).toEqual(["default", "plan", "auto", "yolo"])
  })

  test("gemini: handshake offers Google / API key / Vertex / gateway login, image and audio; session/new without a key is refused", () => {
    const { init, agent, created } = handshake("gemini")
    expect(init.clientCapabilities.elicitation).toEqual({ form: {} })
    expect(agent.agentInfo).toMatchObject({ name: "gemini-cli", version: "0.71.1" })
    expect((agent.authMethods as { id: string }[]).map((method) => method.id)).toEqual(["oauth-personal", "gemini-api-key", "vertex-ai", "gateway"])
    expect(agent.agentCapabilities).toMatchObject({ loadSession: true, promptCapabilities: { image: true, audio: true, embeddedContext: true } })
    expect(created.error).toMatchObject({ code: -32000, message: expect.stringContaining("API key is missing") })
  })

  test("antigravity: session/new lists models, a thought_level effort option and ask / accept-edits / plan modes; usage_update starts at 0", () => {
    const { init, agent, created } = handshake("antigravity")
    expect(init.clientCapabilities.elicitation).toEqual({ form: {} })
    expect(agent.agentInfo.name).toBe("Antigravity ACP Server")
    expect(agent.agentCapabilities).toMatchObject({ loadSession: true, promptCapabilities: { image: true, audio: false } })
    const result = created.result as Record<string, any>
    expect((result.configOptions as { category?: string; id: string }[]).map((option) => option.category ?? option.id)).toEqual(["model", "thought_level", "mode"])
    expect((result.modes.availableModes as { id: string }[]).map((mode) => mode.id)).toEqual(["default", "accept-edits", "plan"])
    const efforts = (result.configOptions as { id: string; options: { value: string }[] }[]).find((option) => option.id === "thought_level")!
    expect(efforts.options.map((option) => option.value)).toEqual(["low", "medium", "high", "xhigh"])
    expect(result.models.availableModels.length).toBeGreaterThan(1)
    const lines = recordedSpawn(join(FIXTURES, "antigravity", "recorded", "models.jsonl"), 1)
    const usage = lines.flatMap((line) => (line.dir === "out" && "frame" in line && line.frame.method === "session/update" && (line.frame.params as any).update.sessionUpdate === "usage_update" ? [(line.frame.params as any).update] : []))[0]
    expect(usage).toMatchObject({ used: 0, size: 1048576 })
  })

  test("antigravity: session/close answers without a prompt having been sent", () => {
    const lines = recordedSpawn(join(FIXTURES, "antigravity", "recorded", "close.jsonl"), 1)
    const methods = lines.flatMap((line) => (line.dir === "in" && "frame" in line && typeof line.frame.method === "string" ? [line.frame.method] : []))
    expect(methods).toEqual(["initialize", "session/new", "session/close"])
  })

  test("antigravity: recorded Chinese and English elicitation/create forms collapse cleanly and decode exact upstream keys", async () => {
    const scenarios = [
      {
        name: "elicit-zh",
        expectedCount: 2,
        expectedOptions: [3, 3],
        expectedIntro: undefined,
        expectedContent: { q1: "1", q2_other: "使用本地 SQLite 文件存储" },
        select: (request: QuestionRequest) => {
          const [q1, q2] = request.form!.spec.items
          return request.form!.decode({
            [q1!.id]: { optionIds: [q1!.options[0]!.id] },
            [q2!.id]: { text: "使用本地 SQLite 文件存储" },
          })
        },
      },
      {
        name: "elicit-en",
        expectedCount: 3,
        expectedOptions: [2, 3, 4],
        expectedIntro: undefined,
        expectedContent: { q1: "1", q2_other: "PostgreSQL with local connection pooling", q3: "3" },
        select: (request: QuestionRequest) => {
          const [q1, q2, q3] = request.form!.spec.items
          return request.form!.decode({
            [q1!.id]: { optionIds: [q1!.options[0]!.id] },
            [q2!.id]: { text: "PostgreSQL with local connection pooling" },
            [q3!.id]: { optionIds: [q3!.options[2]!.id] },
          })
        },
      },
    ] as const

    for (const item of scenarios) {
      const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "antigravity")!
      const path = join(FIXTURES, "antigravity", "recorded", `${item.name}.jsonl`)
      const adapter = entry.create(entry.spec, rpcCommand("antigravity", path))
      cleanups.push(async () => {
        await adapter.dispose?.()
      })
      const asked: QuestionRequest[] = []
      let decoded: Record<string, unknown> | undefined
      const run = await turn(adapter, item.name, {
        question: (request) => {
          asked.push(request)
          decoded = item.select(request)
          return { [FORM_CONTENT]: decoded }
        },
      })
      expect(run.error).toBeUndefined()
      expectSettled(run.events)
      expect(asked).toHaveLength(1)
      const spec = asked[0]!.form!.spec
      expect(spec.intro).toBe(item.expectedIntro)
      expect("intro" in spec).toBe(false)
      expect(spec.items).toHaveLength(item.expectedCount)
      expect(spec.items.map((field) => field.options.length)).toEqual([...item.expectedOptions])
      expect(spec.items.every((field) => field.allowsOther && field.canOmit && field.input === "choice")).toBe(true)
      expect(decoded).toEqual(item.expectedContent)
      expect(texts(run.events).length).toBeGreaterThan(0)
    }
  }, 30_000)

  test("antigravity: mixed forms preserve both independent upstream answer fields", async () => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "antigravity")!
    const custom = "Run an accessibility audit"
    const variants = [
      { scenario: "elicit-mixed", options: true, text: false, expected: { q1: "1", q2: ["1", "2"] } },
      { scenario: "elicit-mixed-custom", options: false, text: true, expected: { q1: "1", q2_other: custom } },
      { scenario: "elicit-mixed-omit", options: false, text: false, expected: { q1: "1" } },
      { scenario: "elicit-mixed-both", options: true, text: true, expected: { q1: "1", q2: ["1", "2"], q2_other: custom } },
    ]
    for (const { scenario, options, text, expected } of variants) {
      const path = join(FIXTURES, "antigravity", "recorded", `${scenario}.jsonl`)
      const adapter = entry.create(entry.spec, rpcCommand("antigravity", path))
      cleanups.push(async () => { await adapter.dispose?.() })
      const decoded: Record<string, unknown>[] = []
      const run = await turn(adapter, scenario, {
        question: (request) => {
          const form = request.form!
          const [single, , multi, other] = form.spec.items
          expect(form.spec.items.map(({ input, multiSelect }) => [input, multiSelect]))
            .toEqual([["choice", false], ["text", false], ["choice", true], ["text", false]])
          expect(form.spec.items.map((item) => item.otherFieldId))
            .toEqual(["field-1", undefined, "field-3", undefined])
          const content = form.decode({
            [single!.id]: { optionIds: [single!.options[0]!.id] },
            ...(options ? { [multi!.id]: { optionIds: [multi!.options[0]!.id, multi!.options[1]!.id] } } : {}),
            ...(text ? { [other!.id]: { text: custom } } : {}),
          })
          decoded.push(content)
          return { [FORM_CONTENT]: content }
        },
      })
      expect(run.error).toBeUndefined()
      expectSettled(run.events)
      expect(decoded).toEqual([expected])
      expect(texts(run.events).length).toBeGreaterThan(0)
    }
  }, 30_000)

  test("no Kimi, Gemini or Antigravity recording holds an unexpected elicitation or question request from the agent", () => {
    const allowedElicitation = new Set(["elicit-zh", "elicit-en", "elicit-mixed", "elicit-mixed-custom", "elicit-mixed-omit", "elicit-mixed-both"])
    for (const agent of ["kimi", "gemini", "antigravity"]) {
      for (const name of readdirSync(join(FIXTURES, agent, "recorded")).map((file) => file.replace(/\.jsonl$/, ""))) {
        const lines = recordedSpawn(join(FIXTURES, agent, "recorded", `${name}.jsonl`), 1)
        const methods = new Set(lines.flatMap((line) => (line.dir === "out" && "frame" in line && typeof line.frame.method === "string" && line.frame.id !== undefined ? [line.frame.method] : [])))
        for (const method of methods) {
          const ok = method === "session/request_permission" || (agent === "antigravity" && allowedElicitation.has(name) && method === "elicitation/create")
          expect({ agent, name, method: ok ? "ok" : method }).toEqual({ agent, name, method: "ok" })
        }
      }
    }
  })
})

describe("17-agent process card invariants & subagent isolation", () => {
  async function runInSessionService(
    adapter: AgentAdapter,
    prompt: string,
    opts: {
      expectError?: boolean
      model?: string
      permissionMode?: string
    } = {},
  ) {
    const events: AgentEvent[] = []
    const store = new Store(":memory:")
    const frames: Frame[] = []
    const wrapped: AgentAdapter = {
      ...adapter,
      reply: (text, ctx) =>
        adapter.reply(text, {
          ...ctx,
          emit: (event) => {
            events.push(event)
            return ctx.emit(event)
          },
        }),
    }
    const registry = { get: (id: string) => (id === adapter.spec.id ? wrapped : undefined), list: () => [wrapped] }
    const service = new SessionService(store, registry, (frame) => {
      frames.push(frame)
      if (frame.name === "permission.asked") {
        const perm = (frame.payload as { permission?: { id: string; options?: { id: string; kind: string }[] } }).permission
        const optionId = perm?.options?.find((o) => o.kind === "allow_once")?.id ?? perm?.options?.[0]?.id
        if (perm && optionId) setTimeout(() => void service.invoke("permission.respond", { id: perm.id, optionId }, crypto.randomUUID()), 0)
      } else if (frame.name === "question.asked") {
        const q = (frame.payload as { question?: { id: string; questions?: { question: string; options: { label: string }[] }[]; answerSpec?: { version: number; items: { id: string; options: { id: string }[] }[] } } }).question
        if (q) {
          if (q.answerSpec) {
            const specSelections = Object.fromEntries(q.answerSpec.items.map((item) => [item.id, { optionIds: [item.options[0]!.id] }]))
            setTimeout(() => void service.invoke("question.respond", { id: q.id, answerSpecVersion: q.answerSpec!.version, specSelections }, crypto.randomUUID()), 0)
          } else {
            const answers: Record<string, string> = {}
            for (const item of q.questions ?? []) answers[item.question] = item.options[0]?.label ?? "ok"
            setTimeout(() => void service.invoke("question.respond", { id: q.id, answers }, crypto.randomUUID()), 0)
          }
        }
      }
    })
    cleanups.push(async () => {
      await service.shutdown?.()
      await adapter.dispose?.()
    })

    const created = await service.invoke("session.create", {
      title: `matrix-${adapter.spec.id}`,
      agent: adapter.spec.id,
      permissionMode: opts.permissionMode ?? "ask",
      ...(opts.model ? { model: opts.model } : {}),
    }, "c1")
    if (created.type !== "result") throw new Error(created.error?.message)
    const sessionId = (created.result as { session: { id: string } }).session.id
    const sent = await service.invoke("message.send", { sessionId, text: prompt }, "m1")
    if (sent.type !== "result") throw new Error(sent.error?.message)

    let done = false
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      if (frames.some((f) => f.name === "agent.status" && (f.payload as { sessionId?: string; status?: string })?.sessionId === sessionId && (f.payload as { status?: string })?.status === "idle")) {
        done = true
        break
      }
      await Bun.sleep(10)
    }
    expect(done).toBe(true)
    const publicMessages = store.listMessages(sessionId).map(messagePublic)
    if (!opts.expectError) {
      expect(publicMessages.some((m) => m.kind === "error")).toBe(false)
    }
    return { events, publicMessages, frames }
  }

  function fakeAcpAdapter(agentId: string, turns: Record<string, unknown[]>) {
    const dir = mkdtempSync(join(tmpdir(), `rudder-fake-acp-${agentId}-`))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const scenarioPath = join(dir, "scenario.json")
    const logPath = join(dir, "log.jsonl")
    writeFileSync(
      scenarioPath,
      JSON.stringify({
        initialize: { protocolVersion: 1, agentInfo: { name: agentId, version: "1.0.0" }, agentCapabilities: { loadSession: true } },
        newSession: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } },
        turns,
      }),
    )
    const adapter = createAcpAdapter({
      spec: spec(agentId),
      command: [process.execPath, join(FIXTURES, "acp", "fake-agent.ts"), scenarioPath, logPath],
      cancelGraceMs: 300,
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
    })
    return adapter
  }

  test("covers all 17 built-in agents through process card invariants", async () => {
    const verified = new Set<string>()
    const acpWithRecordings = [
      ["grok", "tool-bash"],
      ["copilot", "plan"],
      ["qwen", "plan"],
      ["goose", "plan"],
      ["kimi", "plan"],
      ["codebuddy", "plan"],
      ["deepseek-harness", "plan"],
      ["minimax-code", "plan"],
      ["mimo-code", "plan"],
      ["antigravity", "elicit-zh"],
    ] as const

    for (const [id, scenario] of acpWithRecordings) {
      const replay = id === "antigravity"
        ? join(FIXTURES, id, "recorded", `${scenario}.jsonl`)
        : recordedPair(id, scenario)
      const adapter = createAcpAdapter({
        spec: spec(id),
        command: rpcCommand(id, replay),
        cancelGraceMs: 300,
      })
      const { events, publicMessages } = await runInSessionService(
        adapter,
        scenario,
        id === "deepseek-harness" ? { model: JSON.stringify(["deepseek-official", "deepseek-flash"]) } : {},
      )
      assertProcessCardInvariants(events, publicMessages)
      verified.add(id)
    }

    // Claude (native CLI recording)
    {
      const { events, publicMessages } = await runInSessionService(claude("tool-bash"), "tool-bash")
      assertProcessCardInvariants(events, publicMessages)
      verified.add("claude")
    }

    // Codex (recorded tool-bash in SessionService + edge.jsonl plan/diff invariants)
    {
      const { events, publicMessages } = await runInSessionService(codex("tool-bash"), "tool-bash")
      assertProcessCardInvariants(events, publicMessages)

      const dir = mkdtempSync(join(tmpdir(), "rudder-matrix-codex-"))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const edgeAdapter = createCodexAdapter({
        spec: spec("codex"),
        command: [process.execPath, join(FIXTURES, "codex", "fake-app-server.ts"), join(FIXTURES, "codex", "edge.jsonl"), join(dir, "log.jsonl")],
      })
      cleanups.push(async () => {
        await edgeAdapter.dispose?.()
      })
      const edgeTurn = await turn(edgeAdapter, "go")
      assertProcessCardInvariants(edgeTurn.events, [])
      expect(edgeTurn.events.some((e) => e.type === "plan" && e.entries.length > 0)).toBe(true)
      verified.add("codex")
    }

    // OpenCode (recorded todos -> plan)
    {
      const dir = mkdtempSync(join(tmpdir(), "rudder-matrix-opencode-"))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const models = readFileSync(join(FIXTURES, "opencode", "recorded", "models.jsonl"), "utf8").trim().split("\n")
      const todos = readFileSync(join(FIXTURES, "opencode", "recorded", "todos.jsonl"), "utf8").trim().split("\n")
      const file = join(dir, "todos.jsonl")
      writeFileSync(file, [...models.filter((l) => l.includes("/provider") || l.includes("/global/health")), ...todos].join("\n"))
      const adapter = createOpencodeAdapter({
        spec: spec("opencode"),
        command: [process.execPath, join(FIXTURES, "opencode", "fake-server.ts"), `--replay=${file}`],
      })
      const { events, publicMessages } = await runInSessionService(adapter, "todos", { model: "deepseek/deepseek-flash" })
      assertProcessCardInvariants(events, publicMessages)
      expect(publicMessages.some((m) => m.kind === "plan" && (m.plan?.entries.length ?? 0) > 0)).toBe(true)
      verified.add("opencode")
    }

    // ZCode (v4 fake-zcode edit + toolCall)
    {
      const dir = mkdtempSync(join(tmpdir(), "rudder-matrix-zcode-"))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const login = join(dir, "login")
      writeFileSync(login, "ok")
      const adapter = createZCodeAdapter({
        spec: spec("zcode"),
        command: [process.execPath, join(FIXTURES, "zcode", "fake-zcode.ts"), join(dir, "log"), login, ""],
      })
      const { events, publicMessages } = await runInSessionService(adapter, "edit")
      assertProcessCardInvariants(events, publicMessages)
      expect(publicMessages.some((m) => m.kind === "tool")).toBe(true)
      verified.add("zcode")
    }

    // pi (native RPC tool + approval + diff)
    {
      const dir = mkdtempSync(join(tmpdir(), "rudder-matrix-pi-"))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const log = join(dir, "log")
      writeFileSync(log, "")
      const savedPiDir = process.env.PI_CODING_AGENT_DIR
      process.env.PI_CODING_AGENT_DIR = join(dir, "agent")
      cleanups.push(() => {
        if (savedPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR
        else process.env.PI_CODING_AGENT_DIR = savedPiDir
      })
      const adapter = createPiAdapter({
        spec: spec("pi"),
        command: [process.execPath, join(FIXTURES, "pi-rpc", "fake-pi.ts"), log],
      })
      const { events, publicMessages } = await runInSessionService(adapter, "script:parallel")
      assertProcessCardInvariants(events, publicMessages)
      expect(publicMessages.some((m) => m.kind === "tool")).toBe(true)
      verified.add("pi")
    }

    // Cursor & Gemini (generic ACP fallback normalization verification against unresolved tool_call + invalid plan)
    for (const id of ["cursor", "gemini"] as const) {
      const adapter = fakeAcpAdapter(id, {
        check: [
          { update: { sessionUpdate: "tool_call", toolCallId: "t-1", kind: "read", title: "ToolCall", status: "in_progress", _meta: { toolName: "tool_call" } } },
          { update: { sessionUpdate: "tool_call_update", toolCallId: "t-1", kind: "read", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] } },
          { update: { sessionUpdate: "plan", entries: [{ content: "Inspect workspace", status: "unknown" }, { content: "  ", status: "completed" }] } },
          { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Verified." } } },
          { result: { stopReason: "end_turn" } },
        ],
      })
      const { events, publicMessages } = await runInSessionService(adapter, "check")
      assertProcessCardInvariants(events, publicMessages)
      const tool = publicMessages.find((m) => m.kind === "tool")?.tool
      expect(tool?.title).toBe("Read file")
      const plan = publicMessages.find((m) => m.kind === "plan")?.plan
      expect(plan?.entries).toEqual([{ content: "Inspect workspace", status: "pending" }])
      verified.add(id)
    }

    expect([...verified].sort()).toEqual(BUILTIN_AGENTS.map((entry) => entry.spec.id).sort())
  }, 120_000)

  test("subagent recorded turns for Qwen, Copilot, Claude, and Goose isolate subagent speech from parent replyCard", async () => {
    for (const [id, scenario] of [
      ["qwen", "subagent"],
      ["copilot", "subagent"],
      ["goose", "subagent"],
    ] as const) {
      const adapter = createAcpAdapter({
        spec: spec(id),
        command: rpcCommand(id, recordedPair(id, scenario)),
        cancelGraceMs: 300,
      })
      const { events, publicMessages } = await runInSessionService(adapter, scenario)
      assertProcessCardInvariants(events, publicMessages, { forbidReplyCard: true })
    }

    const { events, publicMessages } = await runInSessionService(
      claude("wake-agent", { spawns: [join(FIXTURES, "claude", "recorded", "wake-agent.jsonl")] }),
      "wake-agent",
    )
    assertProcessCardInvariants(events, publicMessages, { forbidReplyCard: true })
  }, 60_000)

  test("pi silent auth-error end_turn emits agent_silent_turn with zero blank text bubbles", async () => {
    const adapter = createAcpAdapter({
      spec: spec("pi"),
      command: rpcCommand("pi", recordedPair("pi", "auth-error")),
      cancelGraceMs: 300,
      dialect: piAcpLegacyDialect,
    })
    const { events, publicMessages } = await runInSessionService(adapter, "auth-error", { expectError: true })
    assertProcessCardInvariants(events, publicMessages, { expectSilentTurn: true })
    expect(publicMessages.find((m) => m.kind === "error")?.copy?.code).toBe("agent_silent_turn")
  }, 30_000)
})
