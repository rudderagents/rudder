import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { AgentError } from "./agent-error"
import { INLINE_IMAGE_LIMIT_BYTES } from "./images"
import { createOpencodeAdapter, opencodeChildRules, opencodeMessageId, opencodeRules } from "./opencode"
import { ProcessLifecycleLog, ProcessWatchdog } from "./process-supervisor"
import type { AdapterContext, AgentAdapter, AgentEvent, AgentSpec, PermissionRequest, QuestionRequest } from "./types"

const FAKE = join(import.meta.dir, "fixtures/opencode/fake-server.ts")
const RECORDED = join(import.meta.dir, "fixtures/opencode/recorded")
type Line = { dir: string; method?: string; path?: string; status?: number; body?: unknown }

const spec: AgentSpec = {
  id: "opencode",
  label: "opencode",
  transport: "zcode",
  experimental: true,
  capabilities: {
    reasoning: true, steer: false, interrupt: true, plan: true, question: false, usage: "both", models: "dynamic",
    efforts: true, permissionModes: [], modes: [],
  },
}

const dirs: string[] = []
const adapters: AgentAdapter[] = []
const scripts = new Map<AgentAdapter, string>()

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((a) => a.dispose?.()))
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oc-adapter-"))
  dirs.push(dir)
  return dir
}

function recording(name: string): Line[] {
  return readFileSync(join(RECORDED, `${name}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Line)
}

function adapterFor(lines: Line[], options: { fakeArgs?: string[]; statusGiveUpMs?: number } = {}) {
  const file = join(tempDir(), "script.jsonl")
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"))
  const adapter = createOpencodeAdapter({
    spec, command: [process.execPath, FAKE, `--replay=${file}`, ...(options.fakeArgs ?? [])],
    ...(options.statusGiveUpMs !== undefined ? { statusGiveUpMs: options.statusGiveUpMs } : {}),
  })
  adapters.push(adapter)
  scripts.set(adapter, file)
  return adapter
}

async function requests(adapter: AgentAdapter): Promise<{ method: string; path: string; body: unknown }[]> {
  const url = readFileSync(`${scripts.get(adapter)}.url`, "utf8")
  return (await fetch(`${url}/__requests`)).json() as Promise<{ method: string; path: string; body: unknown }[]>
}

function context(overrides: Partial<AdapterContext> & { answers?: string[] } = {}) {
  const events: AgentEvent[] = []
  const asked: PermissionRequest[] = []
  const answers = [...(overrides.answers ?? [])]
  const controller = new AbortController()
  const ctx: AdapterContext = {
    sessionId: "s1",
    cwd: tempDir(),
    permissionMode: "ask",
    model: "deepseek/deepseek-flash",
    signal: controller.signal,
    emit: (event) => {
      events.push(event)
    },
    askPermission: async (request) => {
      asked.push(request)
      return answers.shift() ?? null
    },
    askQuestion: async () => null,
    ...overrides,
  }
  return { ctx, events, asked, controller }
}

const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type)

const terminal = (events: AgentEvent[]) => ofType(events, "lifecycle").find((e) => e.phase === "terminal")

const event = (type: string, properties: Record<string, unknown>): Line => ({ dir: "event", body: { type, properties } })

describe("opencodeMessageId", () => {
  test("msg_ + 12 hex of time*0x1000+counter + 28 base62, ascending", () => {
    const a = opencodeMessageId()
    const b = opencodeMessageId()
    expect(a).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{28}$/)
    expect(b.slice(0, 16) > a.slice(0, 16)).toBe(true)
    const now = BigInt.asUintN(48, BigInt(Date.now()) * 0x1000n)
    const stamp = BigInt(`0x${a.slice(4, 16)}`)
    expect(Number(now - stamp) / 0x1000).toBeLessThan(5_000)
    // The recorder's ids (made by the same rule) have the same shape.
    expect("msg_21e65925d001hBlZgXw8aerIsPXEohfykKGAKg9L").toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{28}$/)
  })
})

describe("opencode adapter turns", () => {
  test("text streams, the turn ends on idle, native id and usage are reported", async () => {
    const adapter = adapterFor(recording("turn-ok"))
    const { ctx, events } = context()
    await adapter.reply("Reply with exactly the word: pong", ctx)
    expect(ofType(events, "native")[0]?.nativeId).toBe("ses_de19a6da4ffe8ty23WbYFrfSRE")
    const texts = ofType(events, "text")
    expect(texts.map((e) => e.text)).toEqual(["p", "pong"])
    expect(texts.every((e) => e.id === "prt_21e659651001tf5K13i6ato1Qr")).toBe(true)
    expect(texts.some((e) => e.text.startsWith("Reply with"))).toBe(false)
    expect(terminal(events)?.terminalStatus).toBe("completed")
    const usage = ofType(events, "usage").at(-1)?.usage
    expect(usage).toMatchObject({ inputTokens: 7731, outputTokens: 3, cacheReadTokens: 0 })
    const sent = await requests(adapter)
    const prompt = sent.find((r) => r.path.endsWith("/prompt_async"))?.body as Record<string, unknown>
    expect(prompt).toMatchObject({ model: { providerID: "deepseek", modelID: "deepseek-flash" }, agent: "build", parts: [{ type: "text", text: "Reply with exactly the word: pong" }] })
    expect(String(prompt.messageID)).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{28}$/)
    const created = sent.find((r) => r.method === "POST" && r.path === "/session")?.body as { permission: unknown[]; title?: string }
    expect(created.permission).toEqual(opencodeRules("ask"))
    expect(created.title).toBeUndefined()
  })

  test("reasoning streams from deltas (field is always text) and is done at the end", async () => {
    const adapter = adapterFor(recording("think"))
    const { ctx, events } = context({ effort: "high" })
    await adapter.reply("17*23?", ctx)
    const reasoning = ofType(events, "reasoning")
    expect(reasoning.length).toBeGreaterThan(5)
    expect(reasoning[0]).toMatchObject({ text: "We", done: false })
    expect(reasoning.at(-1)?.done).toBe(true)
    expect(reasoning.at(-1)?.text.startsWith("We need answer. 17*23=391")).toBe(true)
    expect(ofType(events, "text").at(-1)?.text).toContain("391")
    const prompt = (await requests(adapter)).find((r) => r.path.endsWith("/prompt_async"))?.body
    expect(prompt).toMatchObject({ variant: "high" })
  })

  test("tool card lifecycle and permission once / always / reject replies (always is sent as once, ruling F-R1)", async () => {
    const adapter = adapterFor(recording("permission"))
    const cwd = tempDir()
    const first = context({ cwd, answers: ["always", "once"] })
    await adapter.reply("Create a file named note.txt", first.ctx)
    expect(first.asked.map((r) => r.tool)).toEqual(["edit", "bash"])
    expect(first.asked[0]?.options.map((o) => [o.id, o.kind])).toEqual([["once", "allow_once"], ["always", "allow_always"], ["reject", "reject_once"]])
    expect(first.asked[0]).toMatchObject({ kind: "edit", toolId: "call_00_ET_2mxpO02vbZ7jPEV1Fb3p3004" })
    expect(first.asked[0]?.diffs?.[0]?.patch).toContain("+hello")
    expect(first.asked[1]).toMatchObject({ kind: "execute", detail: "ls", toolId: "call_00_y5jkzm6Ypty76KIJRsI76280" })
    const bash = ofType(first.events, "tool").filter((e) => e.id === "call_00_y5jkzm6Ypty76KIJRsI76280")
    expect(bash.map((e) => e.status).filter((s, i, all) => s !== all[i - 1])).toEqual(["pending", "running", "completed"])
    expect(bash.at(-1)).toMatchObject({ tool: "bash", kind: "execute", detail: "ls", output: "note.txt\n", exitCode: 0 })
    expect(terminal(first.events)?.terminalStatus).toBe("completed")

    const second = context({ cwd, sessionId: "s2", answers: ["reject"] })
    await adapter.reply("Create a file named other.txt", second.ctx)
    const write = ofType(second.events, "tool").filter((e) => e.tool === "write")
    expect(write.at(-1)?.status).toBe("declined")
    expect(terminal(second.events)?.terminalStatus).toBe("completed")

    expect(adapter.processes?.()).toHaveLength(1)
    const replies = (await requests(adapter)).filter((r) => r.path.startsWith("/permission/")).map((r) => r.body)
    // F-R1: opencode 1.x scopes "always" to the whole server instance (unverified), so the phone's Always allow goes as once.
    expect(replies).toEqual([{ reply: "once" }, { reply: "once" }, { reply: "reject" }])
  })

  test("a permission the phone withdraws (null) is rejected", async () => {
    const adapter = adapterFor(recording("permission"))
    const { ctx } = context({ answers: [] })
    await adapter.reply("Create a file named note.txt", ctx)
    const replies = (await requests(adapter)).filter((r) => r.path.startsWith("/permission/")).map((r) => r.body)
    expect(replies[0]).toEqual({ reply: "reject" })
  })

  test("an abort posts /abort and the MessageAbortedError turn ends interrupted", async () => {
    // Task 3 aborts only the root; the recorder's child walk and status polls are dropped from the script.
    const lines = recording("interrupt").filter((l) => !(l.dir === "send" && /children|\/session\/status|ses_de1997de1ffeUGSuKS77vPmByd\/abort/.test(l.path ?? "")))
    const adapter = adapterFor(lines)
    const { ctx, events, controller } = context()
    let aborted = false
    ctx.emit = (e) => {
      events.push(e)
      if (!aborted && e.type === "tool" && e.tool === "task" && e.status === "running") {
        aborted = true
        controller.abort()
      }
    }
    await adapter.reply("Use your task tool", ctx)
    expect(aborted).toBe(true)
    expect(terminal(events)?.terminalStatus).toBe("interrupted")
    const sent = await requests(adapter)
    expect(sent.some((r) => r.method === "POST" && r.path === "/session/ses_de19982cdffeRe5n2ZLadpyAi6/abort")).toBe(true)
  })

  test("MessageAbortedError on the assistant message ends interrupted without our own abort", async () => {
    const lines = recording("interrupt").filter((l) => !(l.dir === "send" && /children|\/session\/status|\/abort$/.test(l.path ?? "")))
    const adapter = adapterFor(lines)
    const { ctx, events } = context()
    await adapter.reply("Use your task tool", ctx)
    expect(terminal(events)?.terminalStatus).toBe("interrupted")
    expect(ofType(events, "tool").filter((e) => e.tool === "task").at(-1)?.status).toBe("failed")
    // The child session's own text and tools are not this turn's cards.
    expect(ofType(events, "tool").some((e) => e.tool === "bash")).toBe(false)
  })

  test("APIError 429 fails the turn as a usage limit", async () => {
    const lines = recording("turn-ok")
    const at = lines.findIndex((l) => l.dir === "event" && (l.body as { type: string }).type === "session.status" && JSON.stringify(l.body).includes("busy"))
    lines.splice(at + 1, 0, event("session.error", {
      sessionID: "ses_de19a6da4ffe8ty23WbYFrfSRE",
      error: { name: "APIError", data: { message: "Rate limit exceeded", statusCode: 429, isRetryable: false } },
    }))
    const adapter = adapterFor(lines)
    const { ctx, events } = context()
    const error = await adapter.reply("hi", ctx).catch((e) => e)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).info.code).toBe("usage_limit")
    expect(terminal(events)?.terminalStatus).toBe("failed")
  })
})

describe("opencode usage", () => {
  test("sums each step-finish part once, only this turn's messages, context from limit.context", async () => {
    const lines = recording("permission")
    const cut = lines.findIndex((l, i) => i > 0 && l.dir === "send" && l.method === "POST" && l.path === "/session" && lines.slice(0, i).some((p) => p.dir === "send" && p.path === "/session"))
    const first = lines.slice(0, cut)
    const steps = first.filter((l) => l.dir === "event" && (l.body as { properties: { part?: { type?: string } } }).properties.part?.type === "step-finish")
    expect(steps).toHaveLength(3)
    const idle = first.findIndex((l) => l.dir === "event" && (l.body as { type: string }).type === "session.idle")
    const sid = "ses_de199fe7bffeqMJDfBYfjfLZrq"
    first.splice(idle - 2, 0,
      // The same step-finish part again: counted once.
      steps[0] as Line,
      // Another session's assistant message and step: ignored.
      event("message.updated", { sessionID: "ses_other", info: { id: "msg_other", role: "assistant", parentID: "msg_foreign", sessionID: "ses_other", providerID: "deepseek", modelID: "deepseek-flash" } }),
      event("message.part.updated", { sessionID: "ses_other", part: { id: "prt_other", type: "step-finish", messageID: "msg_other", sessionID: "ses_other", tokens: { input: 1000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 5 } }),
      // A step of this session whose message answers some other user message: ignored.
      event("message.updated", { sessionID: sid, info: { id: "msg_stray", role: "assistant", parentID: "msg_foreign", sessionID: sid, providerID: "deepseek", modelID: "deepseek-flash" } }),
      event("message.part.updated", { sessionID: sid, part: { id: "prt_stray", type: "step-finish", messageID: "msg_stray", sessionID: sid, tokens: { input: 1000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 5 } }),
    )
    const models = recording("models").find((l) => l.dir === "recv" && l.path === "/provider") as Line
    first.push({ dir: "send", method: "GET", path: "/provider" }, models)
    const adapter = adapterFor(first)
    const { ctx, events } = context({ answers: ["once", "once"] })
    await adapter.reply("Create a file", ctx)
    type Tokens = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
    const parts = steps.map((l) => (l.body as { properties: { part: { tokens: Tokens; cost: number } } }).properties.part)
    const sum = (f: (p: (typeof parts)[number]) => number) => parts.reduce((n, p) => n + f(p), 0)
    const usage = ofType(events, "usage").at(-1)?.usage
    expect(usage).toMatchObject({
      inputTokens: sum((p) => p.tokens.input + p.tokens.cache.read + p.tokens.cache.write),
      cacheReadTokens: sum((p) => p.tokens.cache.read),
      outputTokens: sum((p) => p.tokens.output + p.tokens.reasoning),
      contextSize: 128000,
    })
    expect(usage?.costUsd).toBeCloseTo(sum((p) => p.cost), 10)
    expect(usage?.contextUsed).toBeGreaterThan(0)
    const samples = ofType(events, "contextSnapshot")
    expect(samples.at(-1)?.used).toBe(usage?.contextUsed)
    const finalSamples = samples.filter(sample => sample.used === usage?.contextUsed)
    expect(new Set(finalSamples.map(sample => sample.observedAt)).size).toBe(1)
  })
})

describe("opencode models and modes", () => {
  test("models only from connected providers, variants as efforts, provider/model ids", async () => {
    const models = recording("models")
    const reply = structuredClone(models.find((l) => l.dir === "recv" && l.path === "/provider") as Line)
    const body = reply.body as { all: { id: string; name: string; models: Record<string, unknown> }[] }
    body.all.push({ id: "anthropic", name: "Anthropic", models: { "claude-x": { id: "claude-x", providerID: "anthropic", name: "Claude X", limit: { context: 1 }, variants: {} } } })
    const adapter = adapterFor([...models.filter((l) => l.path !== "/provider"), { dir: "send", method: "GET", path: "/provider" }, reply])
    const list = await adapter.listModels?.()
    expect(list?.some((m) => m.id.startsWith("anthropic/"))).toBe(false)
    const flash = list?.find((m) => m.id === "deepseek/deepseek-flash")
    expect(flash).toMatchObject({ label: "DeepSeek Flash", efforts: ["low", "high", "max"], contextWindows: [128000] })
    expect(list?.find((m) => m.id === "opencode/flint-40b-free")?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"])
  })

  test("the model opencode's config names (GET /config model) is the default; none without it", async () => {
    const models = recording("models")
    const config = [{ dir: "send", method: "GET", path: "/config" }, { dir: "recv", method: "GET", path: "/config", status: 200, body: { model: "deepseek/deepseek-flash" } }] as Line[]
    const list = await adapterFor([...models, ...config]).listModels?.()
    expect(list?.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["deepseek/deepseek-flash"])
    expect(list?.[0]?.id).toBe("deepseek/deepseek-flash")
    const bare = await adapterFor(models).listModels?.()
    expect(bare?.some((m) => m.isDefault)).toBe(false)
  })

  test("permission modes: ask, acceptEdits, plan (plan agent), bypassPermissions", async () => {
    const adapter = adapterFor(recording("turn-ok"))
    expect(adapter.listPermissionModes?.()?.map((m) => m.id)).toEqual(["ask", "acceptEdits", "plan", "bypassPermissions"])
    const { ctx } = context({ permissionMode: "plan" })
    await adapter.reply("hi", ctx)
    const sent = await requests(adapter)
    expect(sent.find((r) => r.path.endsWith("/prompt_async"))?.body).toMatchObject({ agent: "plan" })
    expect(await adapter.setMode?.("s1", "acceptEdits")).toBe(false)
  })
})

describe("opencode history", () => {
  test("listExternal and readExternal map the recorded session list and messages", async () => {
    const lines = recording("resume")
    const adapter = adapterFor(lines.filter((l) => l.dir !== "send" || l.method === "GET"))
    const cwd = tempDir()
    const list = await adapter.listExternal?.({ since: 0, limit: 10 })
    expect(list?.map((s) => s.nativeId)).toEqual(["ses_de1995ac5ffeKy92dxh1Bebi0H"])
    const history = await adapter.readExternal?.("ses_de1995ac5ffeKy92dxh1Bebi0H", cwd)
    expect(history?.entries[0]).toMatchObject({ type: "user", text: "Remember the code word: banana. Reply with ok." })
    expect(history?.entries[1]).toMatchObject({ type: "text", text: "ok" })
  })
})

const isEvent = (l: Line, type: string) => l.dir === "event" && (l.body as { type: string }).type === type
const isIdle = (l: Line) => isEvent(l, "session.idle") || (isEvent(l, "session.status") && JSON.stringify(l.body).includes('"idle"'))

describe("opencode rulesets (ruling P3-R7)", () => {
  const ask = ["edit", "bash", "webfetch", "websearch", "codesearch", "external_directory", "doom_loop"].map((permission) => ({ permission, pattern: "*", action: "ask" as const }))
  test("only bypassPermissions allows everything; plan ends with an edit deny", () => {
    expect(opencodeRules("ask")).toEqual(ask)
    expect(opencodeRules("acceptEdits")).toEqual(ask.filter((r) => r.permission !== "edit"))
    expect(opencodeRules("plan")).toEqual([...ask, { permission: "edit", pattern: "*", action: "deny" }])
    expect(opencodeRules("bypassPermissions")).toEqual([{ permission: "*", pattern: "*", action: "allow" }])
  })
})

describe("opencode turn edges", () => {
  test("a reply right after a stop waits for the stopped turn, then runs", async () => {
    const lines = recording("turn-ok")
    const firstIdle = lines.findIndex(isIdle)
    const idleEnd = lines.findIndex((l) => isEvent(l, "session.idle")) + 1
    const prompt = lines.findIndex((l) => l.dir === "send" && (l.path ?? "").endsWith("/prompt_async"))
    const sid = "ses_de19a6da4ffe8ty23WbYFrfSRE"
    const script = [
      ...lines.slice(0, firstIdle),
      { dir: "send", method: "POST", path: `/session/${sid}/abort` },
      ...lines.slice(firstIdle, idleEnd),
      ...lines.slice(prompt, idleEnd),
    ]
    const adapter = adapterFor(script)
    const cwd = tempDir()
    const first = context({ cwd })
    let texted!: () => void
    const firstText = new Promise<void>((resolve) => {
      texted = resolve
    })
    first.ctx.emit = (e) => {
      first.events.push(e)
      if (e.type === "text") texted()
    }
    const running = adapter.reply("one", first.ctx)
    await firstText
    first.controller.abort()
    const second = context({ cwd })
    await adapter.reply("two", second.ctx)
    await running
    expect(terminal(first.events)?.terminalStatus).toBe("interrupted")
    expect(terminal(second.events)?.terminalStatus).toBe("completed")
    expect(ofType(second.events, "text").at(-1)?.text).toBe("pong")
  })

  test("a failed open closes the server it started", async () => {
    const adapter = adapterFor(recording("turn-ok"))
    const { ctx } = context({ nativeId: "ses_missing", requireNativeSession: true })
    const error = await adapter.reply("hi", ctx).catch((e) => e)
    expect(String(error)).toContain("no longer exists")
    const url = readFileSync(`${scripts.get(adapter)}.url`, "utf8")
    expect(await fetch(`${url}/global/health`).then(() => "up", () => "down")).toBe("down")
  })

  test("closing the pool mid-turn ends the turn as a closed transport", async () => {
    const adapter = adapterFor(recording("turn-ok").filter((l) => !isIdle(l)))
    const { ctx, events } = context()
    ctx.emit = (e) => {
      events.push(e)
      if (e.type === "text") adapter.release?.("s1")
    }
    const error = await adapter.reply("hi", ctx).catch((e) => e)
    expect(String(error)).toContain("closed")
    expect(terminal(events)).toMatchObject({ terminalStatus: "failed", transport: "closed" })
  })

  test("an error before the prompt is admitted is ignored", async () => {
    const lines = recording("turn-ok")
    const prompt = lines.findIndex((l) => l.dir === "send" && (l.path ?? "").endsWith("/prompt_async"))
    lines.splice(prompt + 1, 0, event("session.error", { sessionID: "ses_de19a6da4ffe8ty23WbYFrfSRE", error: { name: "UnknownError", data: { message: "stale" } } }))
    const adapter = adapterFor(lines)
    const { ctx, events } = context()
    await adapter.reply("hi", ctx)
    expect(terminal(events)?.terminalStatus).toBe("completed")
  })
})

const isSend = (l: Line, pattern: RegExp) => l.dir === "send" && pattern.test(l.path ?? "")
const propsOf = (l: Line) => (l.body as { properties: Record<string, unknown> }).properties

describe("opencode steer and admission", () => {
  test("steer while busy keeps one turn", async () => {
    const adapter = adapterFor(recording("steer"))
    const { ctx, events } = context({ effort: "high" })
    let steered: Promise<boolean> | undefined
    ctx.emit = (e) => {
      events.push(e)
      if (!steered && e.type === "reasoning") steered = adapter.steer?.("s1", "Actually, stop the list and just say done")
    }
    await adapter.reply("Write a numbered list of 40 short facts about the ocean, one per line.", ctx)
    expect(await steered).toBe(true)
    expect(ofType(events, "lifecycle").filter((e) => e.phase === "terminal")).toHaveLength(1)
    expect(terminal(events)?.terminalStatus).toBe("completed")
    expect(ofType(events, "text").at(-1)?.text).toBe("done")
    // The steer's own user text is not an agent card.
    expect(ofType(events, "text").some((e) => e.text.startsWith("Actually"))).toBe(false)
    // Both assistant messages (the first answers the prompt, the second the steer) are counted.
    expect(ofType(events, "usage").at(-1)?.usage).toMatchObject({ inputTokens: 6075 + 1664 + 252 + 8064, outputTokens: 506 + 55 + 2, cacheReadTokens: 1664 + 8064 })
    const prompts = (await requests(adapter)).filter((r) => r.path.endsWith("/prompt_async")).map((r) => r.body as Record<string, unknown>)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toMatchObject({ model: { providerID: "deepseek", modelID: "deepseek-flash" }, agent: "build", variant: "high", parts: [{ type: "text", text: "Actually, stop the list and just say done" }] })
    expect(prompts[1]?.messageID).not.toBe(prompts[0]?.messageID)
    expect(await adapter.steer?.("s1", "too late")).toBe(false)
  })

  test("steer sends image attachments as file parts", async () => {
    const adapter = adapterFor(recording("steer"))
    const dir = tempDir()
    const shotPath = join(dir, "shot one.png")
    const { ctx, events } = context()
    let steered: Promise<boolean> | undefined
    ctx.emit = (e) => {
      events.push(e)
      if (!steered && e.type === "reasoning") {
        steered = adapter.steer?.("s1", "check this image", [{ path: shotPath, mediaType: "image/png", bytes: 10 }])
      }
    }
    await adapter.reply("Write a numbered list of 40 short facts about the ocean, one per line.", ctx)
    expect(await steered).toBe(true)
    const prompts = (await requests(adapter)).filter((r) => r.path.endsWith("/prompt_async")).map((r) => r.body as { parts: unknown[] })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.parts).toEqual([
      { type: "text", text: "check this image" },
      { type: "file", mime: "image/png", filename: "shot one.png", url: pathToFileURL(shotPath).href },
    ])
  })

  test("a steer still in flight when an idle arrives keeps the turn open for its reply", async () => {
    // The first loop's idle comes before the steer's user message: the turn waits and ends after the steer's answer.
    const lines = recording("steer")
    const sid = "ses_de199a908ffeMcriY9bOwktjZ3"
    const steerReply = lines.findLastIndex((l) => l.dir === "recv" && (l.path ?? "").endsWith("/prompt_async"))
    lines.splice(steerReply + 1, 0, event("session.status", { sessionID: sid, status: { type: "idle" } }), event("session.idle", { sessionID: sid }))
    const adapter = adapterFor(lines)
    const { ctx, events } = context()
    let steered: Promise<boolean> | undefined
    ctx.emit = (e) => {
      events.push(e)
      if (!steered && e.type === "reasoning") steered = adapter.steer?.("s1", "Actually, stop the list and just say done")
    }
    await adapter.reply("Write a numbered list of 40 short facts about the ocean, one per line.", ctx)
    expect(await steered).toBe(true)
    expect(ofType(events, "text").at(-1)?.text).toBe("done")
    expect(ofType(events, "usage").at(-1)?.usage).toMatchObject({ outputTokens: 506 + 55 + 2 })
    expect(terminal(events)?.terminalStatus).toBe("completed")
  })

  test("a previous turn's late steer neither ends nor feeds the next turn", async () => {
    const lines = recording("turn-ok")
    const idleEnd = lines.findIndex((l) => isEvent(l, "session.idle")) + 1
    const prompt = lines.findIndex((l) => isSend(l, /\/prompt_async$/))
    const sid = "ses_de19a6da4ffe8ty23WbYFrfSRE"
    const stale = [
      event("message.updated", { sessionID: sid, info: { id: "msg_stale", role: "user", sessionID: sid } }),
      event("session.status", { sessionID: sid, status: { type: "busy" } }),
      event("message.updated", { sessionID: sid, info: { id: "msg_stale_reply", role: "assistant", parentID: "msg_stale", sessionID: sid, providerID: "deepseek", modelID: "deepseek-flash" } }),
      event("message.part.updated", { sessionID: sid, part: { id: "prt_stale", type: "text", messageID: "msg_stale_reply", sessionID: sid, text: "stale" } }),
      event("message.part.updated", { sessionID: sid, part: { id: "prt_stale_step", type: "step-finish", messageID: "msg_stale_reply", sessionID: sid, tokens: { input: 1000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 5 } }),
      event("session.status", { sessionID: sid, status: { type: "idle" } }),
      event("session.idle", { sessionID: sid }),
    ]
    const adapter = adapterFor([...lines.slice(0, idleEnd), lines[prompt] as Line, ...stale, ...lines.slice(prompt + 1, idleEnd)])
    const cwd = tempDir()
    await adapter.reply("one", context({ cwd }).ctx)
    const second = context({ cwd })
    await adapter.reply("two", second.ctx)
    expect(ofType(second.events, "text").some((e) => e.text === "stale")).toBe(false)
    expect(ofType(second.events, "text").at(-1)?.text).toBe("pong")
    expect(ofType(second.events, "usage").at(-1)?.usage).toMatchObject({ inputTokens: 7731, outputTokens: 3 })
    expect(terminal(second.events)?.terminalStatus).toBe("completed")
  })

  test("after an early idle, a session not busy yet is asked again until our prompt is answered", async () => {
    const sid = "ses_de19a6da4ffe8ty23WbYFrfSRE"
    const lines = recording("turn-ok").filter((l) => !isIdle(l) && !isSend(l, /^\/session\/status$/))
    const prompt = lines.findIndex((l) => isSend(l, /\/prompt_async$/))
    const user = lines.findIndex((l, i) => i > prompt && isEvent(l, "message.updated"))
    const idleStatus = (): Line[] => [{ dir: "send", method: "GET", path: "/session/status" }, { dir: "recv", method: "GET", path: "/session/status", status: 200, body: {} }]
    lines.splice(user + 1, 0, ...idleStatus(), ...idleStatus())
    lines.splice(prompt + 1, 0, event("session.status", { sessionID: sid, status: { type: "idle" } }))
    const adapter = adapterFor(lines)
    const { ctx, events } = context()
    await adapter.reply("hi", ctx)
    expect(ofType(events, "text").at(-1)?.text).toBe("pong")
    expect(ofType(events, "usage").at(-1)?.usage).toMatchObject({ inputTokens: 7731 })
    expect((await requests(adapter)).filter((r) => r.path === "/session/status").length).toBeGreaterThanOrEqual(2)
  })

  test("idle before admission is ignored", async () => {
    // A stale idle arrives before our prompt is seen; /session/status (busy) says the session is still working.
    const sid = "ses_de19a6da4ffe8ty23WbYFrfSRE"
    const lines = recording("turn-ok").filter((l) => !isSend(l, /^\/session\/status$/))
    const prompt = lines.findIndex((l) => isSend(l, /\/prompt_async$/))
    const user = lines.findIndex((l, i) => i > prompt && isEvent(l, "message.updated"))
    lines.splice(user + 1, 0, { dir: "send", method: "GET", path: "/session/status" }, { dir: "recv", method: "GET", path: "/session/status", status: 200, body: { [sid]: { type: "busy" } } })
    lines.splice(prompt + 1, 0, event("session.status", { sessionID: sid, status: { type: "idle" } }), event("session.idle", { sessionID: sid }))
    const adapter = adapterFor(lines)
    const { ctx, events } = context()
    await adapter.reply("hi", ctx)
    expect(ofType(events, "text").at(-1)?.text).toBe("pong")
    expect(terminal(events)?.terminalStatus).toBe("completed")
    expect((await requests(adapter)).some((r) => r.method === "GET" && r.path === "/session/status")).toBe(true)
  })

  test("an idle before admission is reconciled with /session/status", async () => {
    // The only idle came before admission and opencode then reports the session idle: the turn ends there.
    const sid = "ses_de19a6da4ffe8ty23WbYFrfSRE"
    const lines = recording("turn-ok").filter((l) => !isIdle(l) && !isSend(l, /^\/session\/status$/))
    const prompt = lines.findIndex((l) => isSend(l, /\/prompt_async$/))
    lines.splice(prompt + 1, 0, event("session.status", { sessionID: sid, status: { type: "idle" } }))
    const adapter = adapterFor(lines)
    const { ctx, events } = context()
    await adapter.reply("hi", ctx)
    expect(ofType(events, "text").at(-1)?.text).toBe("pong")
    expect(terminal(events)?.terminalStatus).toBe("completed")
  })

  test("images go with the prompt as file parts; oversized ones fall back to paths", async () => {
    const adapter = adapterFor(recording("turn-ok"))
    const dir = tempDir()
    const hugePath = join(dir, "huge.jpg")
    const { ctx } = context({
      images: [
        { path: join(dir, "shot one.png"), mediaType: "image/png", bytes: 10 },
        { path: hugePath, mediaType: "image/jpeg", bytes: INLINE_IMAGE_LIMIT_BYTES + 1 },
      ],
    })
    await adapter.reply("what is this?", ctx)
    const prompt = (await requests(adapter)).find((r) => r.path.endsWith("/prompt_async"))?.body as { parts: unknown[] }
    expect(prompt.parts).toEqual([
      { type: "text", text: `what is this?\n\nAttached files (on this computer):\n- ${hugePath}` },
      { type: "file", mime: "image/png", filename: "shot one.png", url: pathToFileURL(join(dir, "shot one.png")).href },
    ])
  })
})

describe("opencode questions and todos", () => {
  const sid = "ses_de199e912ffe2eM4214GxsFLhH"
  const qid = "que_21e661ad2001efUMFV80EVxibB"

  test("question card round trip with multi-select", async () => {
    const lines = recording("question").map((l) => {
      if (!isEvent(l, "question.asked")) return l
      const copy = structuredClone(l)
      const props = propsOf(copy) as { questions: Record<string, unknown>[] }
      props.questions[0] = { ...props.questions[0], multiple: true }
      props.questions.push({ question: "", options: [] })
      props.questions.push({ question: "Which size?", header: "Size", options: [{ label: "S", description: "Small" }, { label: "M", description: "Medium" }], custom: false })
      return copy
    })
    const adapter = adapterFor(lines)
    const asked: QuestionRequest[] = []
    const { ctx, events } = context({
      askQuestion: async (request) => {
        asked.push(request)
        return { "Which color do you prefer?": ["Red", "Blue"], "Which size?": "M" }
      },
    })
    await adapter.reply("Ask me which color I prefer", ctx)
    expect(asked).toHaveLength(1)
    expect(asked[0]?.questions).toEqual([
      { nativeId: qid, question: "Which color do you prefer?", header: "Color", options: [{ label: "Red", description: "Prefer the color red" }, { label: "Blue", description: "Prefer the color blue" }], multiSelect: true, allowsOther: true },
      { nativeId: qid, question: "Which size?", header: "Size", options: [{ label: "S", description: "Small" }, { label: "M", description: "Medium" }], multiSelect: false, allowsOther: false },
    ])
    const replies = (await requests(adapter)).filter((r) => r.path.startsWith("/question/"))
    expect(replies).toEqual([{ method: "POST", path: `/question/${qid}/reply`, body: { answers: [["Red", "Blue"], [], ["M"]] } }])
    expect(terminal(events)?.terminalStatus).toBe("completed")
  })

  test("question.rejected withdraws the card", async () => {
    const lines = recording("question").filter((l) => !isSend(l, /^\/question/))
    const at = lines.findIndex((l) => isEvent(l, "question.asked"))
    lines.splice(at + 1, 0, event("question.rejected", { sessionID: sid, requestID: qid }))
    const adapter = adapterFor(lines)
    let withdrawn = false
    const { ctx, events } = context({
      askQuestion: (_request, withdraw) => new Promise((resolve) => {
        withdraw?.addEventListener("abort", () => {
          withdrawn = true
          resolve(null)
        })
      }),
    })
    await adapter.reply("Ask me which color I prefer", ctx)
    expect(withdrawn).toBe(true)
    expect((await requests(adapter)).some((r) => r.path.startsWith("/question/"))).toBe(false)
    expect(terminal(events)?.terminalStatus).toBe("completed")
  })

  test("todos become one plan card: in_progress, completed, cancelled dropped, the rest pending", async () => {
    const todos = recording("todos")
    const last = todos.findLastIndex((l) => isEvent(l, "todo.updated"))
    const copy = structuredClone(todos[last] as Line)
    ;(propsOf(copy).todos as unknown[]).push({ content: "Create d.txt", status: "cancelled", priority: "low" }, { content: "Tidy up", status: "blocked", priority: "low" })
    todos[last] = copy
    const adapter = adapterFor(todos)
    const { ctx, events } = context()
    await adapter.reply("Make a todo list and create three files", ctx)
    const plans = ofType(events, "plan")
    expect(plans).toHaveLength(4)
    expect(new Set(plans.map((p) => p.id)).size).toBe(1)
    expect(plans[0]?.entries).toEqual([
      { content: "Create a.txt", status: "in_progress" },
      { content: "Create b.txt", status: "pending" },
      { content: "Create c.txt", status: "pending" },
    ])
    expect(plans.at(-1)?.entries).toEqual([
      { content: "Create a.txt", status: "completed" },
      { content: "Create b.txt", status: "completed" },
      { content: "Create c.txt", status: "completed" },
      { content: "Tidy up", status: "pending" },
    ])
  })
})

describe("opencode abort and transport", () => {
  test("abort walks children", async () => {
    const root = "ses_de19982cdffeRe5n2ZLadpyAi6"
    const child = "ses_de1997de1ffeUGSuKS77vPmByd"
    const lines = recording("interrupt").filter((l) => !isSend(l, /^\/session\/status$/))
    // The root abort goes first, so the walk is answered by the listing recorded after it.
    const listed = lines.findLastIndex((l) => l.dir === "recv" && l.path === `/session/${root}/children`)
    lines.splice(listed + 1, 0,
      { dir: "send", method: "GET", path: `/session/${child}/children` },
      { dir: "recv", method: "GET", path: `/session/${child}/children`, status: 200, body: [{ id: "ses_grandchild", parentID: child }] },
      { dir: "send", method: "GET", path: "/session/ses_grandchild/children" },
      { dir: "recv", method: "GET", path: "/session/ses_grandchild/children", status: 200, body: [] },
    )
    const adapter = adapterFor(lines)
    const { ctx, events, controller } = context()
    ctx.emit = (e) => {
      events.push(e)
      if (!controller.signal.aborted && e.type === "tool" && e.tool === "task" && e.status === "running") controller.abort()
    }
    await adapter.reply("Use your task tool", ctx)
    expect(terminal(events)?.terminalStatus).toBe("interrupted")
    let sent: { method: string; path: string }[] = []
    for (let i = 0; i < 50; i++) {
      sent = (await requests(adapter)).filter((r) => /children|abort/.test(r.path))
      if (sent.filter((r) => r.path.endsWith("/abort")).length === 3) break
      await Bun.sleep(20)
    }
    expect(sent.filter((r) => r.method === "GET").map((r) => r.path)).toEqual([
      `/session/${root}/children`, `/session/${child}/children`, "/session/ses_grandchild/children",
    ])
    const aborts = sent.filter((r) => r.method === "POST").map((r) => r.path)
    expect(aborts[0]).toBe(`/session/${root}/abort`)
    expect(new Set(aborts)).toEqual(new Set([`/session/${root}/abort`, `/session/${child}/abort`, "/session/ses_grandchild/abort"]))
  })

  test("a failed root abort still aborts the children and ends the turn interrupted", async () => {
    const root = "ses_de19982cdffeRe5n2ZLadpyAi6"
    const child = "ses_de1997de1ffeUGSuKS77vPmByd"
    const lines = recording("interrupt").filter((l) => !isSend(l, /^\/session\/status$/))
      .map((l) => (l.dir === "recv" && l.path === `/session/${root}/abort` ? { ...l, status: 500, body: { error: "boom" } } : l))
    const adapter = adapterFor(lines)
    const { ctx, events, controller } = context()
    ctx.emit = (e) => {
      events.push(e)
      if (!controller.signal.aborted && e.type === "tool" && e.tool === "task" && e.status === "running") controller.abort()
    }
    await adapter.reply("Use your task tool", ctx)
    expect(terminal(events)?.terminalStatus).toBe("interrupted")
    // The walk outlives the turn (the root's idle is already out): wait for it.
    let childAborted = false
    for (let i = 0; i < 50 && !childAborted; i++) {
      childAborted = (await requests(adapter)).some((r) => r.method === "POST" && r.path === `/session/${child}/abort`)
      if (!childAborted) await Bun.sleep(20)
    }
    expect(childAborted).toBe(true)
  })

  test("stream end fails active turn", async () => {
    const lines = recording("turn-ok")
    const idle = lines.findIndex(isIdle)
    const script: Line[] = [...lines.slice(0, idle), { dir: "sse-end" }]
    const adapter = adapterFor(script)
    const { ctx, events } = context()
    const error = await adapter.reply("hi", ctx).catch((e) => e)
    expect(String(error)).toContain("opencode closed its event stream")
    expect(terminal(events)).toMatchObject({ terminalStatus: "failed", transport: "closed", detail: "opencode closed its event stream" })
    expect(adapter.processes?.()).toEqual([])
  })
})

describe("opencode final review fixes", () => {
  const sid = "ses_de19a6da4ffe8ty23WbYFrfSRE"
  // turn-ok up to and including our prompt's first user message.updated (admission).
  const admitted = () => {
    const lines = recording("turn-ok")
    const prompt = lines.findIndex((l) => isSend(l, /\/prompt_async$/))
    const user = lines.findIndex((l, i) => i > prompt && isEvent(l, "message.updated"))
    return lines.slice(0, user + 1)
  }

  test("a steer sent before the first reply: opencode answers only the steer, and the idle ends the turn at once", async () => {
    const steerId = "msg_ffffffffffffSteerRecordedIdxxxxxxxxxxxxxxx"
    const lines: Line[] = [
      ...admitted(),
      event("session.status", { sessionID: sid, status: { type: "busy" } }),
      // Something for the test to steer on before any assistant message exists.
      event("todo.updated", { sessionID: sid, todos: [{ content: "think", status: "in_progress", priority: "high" }] }),
      { dir: "send", method: "POST", path: `/session/${sid}/prompt_async`, body: { messageID: steerId } },
      { dir: "recv", method: "POST", path: `/session/${sid}/prompt_async`, status: 204 },
      event("message.updated", { sessionID: sid, info: { id: steerId, role: "user", sessionID: sid } }),
      event("message.updated", { sessionID: sid, info: { id: "msg_reply", role: "assistant", parentID: steerId, sessionID: sid, providerID: "deepseek", modelID: "deepseek-flash" } }),
      event("message.part.updated", { sessionID: sid, part: { id: "prt_done", type: "text", messageID: "msg_reply", sessionID: sid, text: "done" } }),
      event("session.status", { sessionID: sid, status: { type: "idle" } }),
      event("session.idle", { sessionID: sid }),
    ]
    const adapter = adapterFor(lines)
    const { ctx, events } = context()
    let steered: Promise<boolean> | undefined
    ctx.emit = (e) => {
      events.push(e)
      if (!steered && e.type === "plan") steered = adapter.steer?.("s1", "just say done")
    }
    const t0 = Date.now()
    await adapter.reply("Write a long list", ctx)
    expect(Date.now() - t0).toBeLessThan(3_000)
    // The replay pushes the steer's events before its 204, so the turn may end before steer() hears back.
    expect(await steered).toBe(true)
    expect((await requests(adapter)).filter((r) => r.path.endsWith("/prompt_async"))).toHaveLength(2)
    expect(ofType(events, "text").at(-1)?.text).toBe("done")
    expect(terminal(events)?.terminalStatus).toBe("completed")
  })

  test("an idle that /session/status keeps failing to confirm ends the turn with an error at the give-up", async () => {
    // Admitted, then idle with no answer: reconcile polls a status endpoint that always fails.
    const lines: Line[] = [...admitted(), event("session.status", { sessionID: sid, status: { type: "idle" } }), event("session.idle", { sessionID: sid })]
    const adapter = adapterFor(lines, { fakeArgs: ["--status-fail"], statusGiveUpMs: 600 })
    const { ctx, events } = context()
    const t0 = Date.now()
    const error = await adapter.reply("hi", ctx).catch((e) => e)
    expect(Date.now() - t0).toBeLessThan(3_000)
    expect(String(error)).toContain("/session/status failed")
    expect(terminal(events)?.terminalStatus).toBe("failed")
    expect((await requests(adapter)).filter((r) => r.path === "/session/status").length).toBeGreaterThanOrEqual(2)
  })

  test("a prompt that never lands (accepted, then error and idle) fails with the early error at the give-up", async () => {
    const lines = recording("turn-ok")
    const prompt = lines.findIndex((l) => isSend(l, /\/prompt_async$/))
    const reply = lines.findIndex((l, i) => i > prompt && l.dir === "recv" && (l.path ?? "").endsWith("/prompt_async"))
    const script: Line[] = [
      ...lines.slice(0, reply + 1),
      // prompt_async answered 204, then opencode fails before storing our user message.
      { dir: "send", method: "GET", path: "/session/status" },
      { dir: "recv", method: "GET", path: "/session/status", status: 200, body: {} },
    ]
    const at = script.findIndex((l) => isSend(l, /\/prompt_async$/))
    script.splice(at + 1, 0,
      event("session.error", { sessionID: sid, error: { name: "UnknownError", data: { message: "provider exploded" } } }),
      event("session.status", { sessionID: sid, status: { type: "idle" } }),
      event("session.idle", { sessionID: sid }),
    )
    const adapter = adapterFor(script, { statusGiveUpMs: 600 })
    const { ctx, events } = context()
    const t0 = Date.now()
    const error = await adapter.reply("hi", ctx).catch((e) => e)
    expect(Date.now() - t0).toBeLessThan(3_000)
    expect(String(error)).toContain("provider exploded")
    expect(terminal(events)?.terminalStatus).toBe("failed")
  })

  test("a subagent session of ours gets the root session's rules (plus its own) right away", async () => {
    const root = "ses_de19982cdffeRe5n2ZLadpyAi6"
    const child = "ses_de1997de1ffeUGSuKS77vPmByd"
    const lines = recording("interrupt").filter((l) => !(l.dir === "send" && /children|\/session\/status|\/abort$/.test(l.path ?? "")))
    const adapter = adapterFor(lines)
    const { ctx } = context()
    await adapter.reply("Use your task tool", ctx)
    let patch: { method: string; path: string; body: unknown } | undefined
    for (let i = 0; i < 50 && !patch; i++) {
      patch = (await requests(adapter)).find((r) => r.method === "PATCH" && r.path === `/session/${child}`)
      if (!patch) await Bun.sleep(20)
    }
    expect(patch?.body).toEqual({ permission: [...opencodeRules("ask"), { permission: "task", pattern: "*", action: "deny" }] })
    expect(opencodeChildRules("plan", [{ permission: "edit", pattern: "*", action: "deny" }])).toEqual(opencodeRules("plan"))
    expect((await requests(adapter)).some((r) => r.method === "PATCH" && r.path === `/session/${root}`)).toBe(false)
  })

  test("the global session listing runs in an empty temp folder, not the home folder", async () => {
    const lines = recording("resume")
    const adapter = adapterFor(lines.filter((l) => l.dir !== "send" || l.method === "GET"))
    await adapter.listExternal?.({ since: 0, limit: 10 })
    const cwd = readFileSync(`${scripts.get(adapter)}.cwd`, "utf8")
    expect(cwd).not.toBe(homedir())
    expect(cwd).toContain("rudder-opencode-")
  })
})

describe("opencode process supervision", () => {
  function writeOpencodeScript(dir: string, version: string, options: { hangSecondList?: boolean } = {}) {
    const file = join(dir, `oc-${version}.ts`)
    const spawnsFile = join(dir, "spawns.txt")
    writeFileSync(
      file,
      `import { appendFileSync, existsSync, readFileSync } from "node:fs";
if (process.argv[2] === "--version") {
  console.log(${JSON.stringify(version)});
  process.exit(0);
}
appendFileSync(${JSON.stringify(spawnsFile)}, process.pid + "\\n");
const spawnNo = readFileSync(${JSON.stringify(spawnsFile)}, "utf8").trim().split("\\n").length;
const port = Number((process.argv.find((a) => a.startsWith("--port=")) ?? "--port=0").slice(7));
let listCount = 0;
let created = 0;
let sseEnqueue;
const sendSse = (event) => {
  sseEnqueue?.("data: " + JSON.stringify(event) + "\\n\\n");
};
Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/global/health") {
      return Response.json({ healthy: true, version: ${JSON.stringify(version)} });
    }
    if (url.pathname === "/event") {
      const enc = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          sseEnqueue = (chunk) => controller.enqueue(enc.encode(chunk));
          sendSse({ type: "server.connected", properties: {} });
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (req.method === "POST" && url.pathname === "/session") {
      created += 1;
      return Response.json({ id: "ses_test_" + spawnNo + "_" + created });
    }
    if (req.method === "GET" && url.pathname === "/session") {
      listCount += 1;
      if (${JSON.stringify(Boolean(options.hangSecondList))} && spawnNo === 1 && listCount === 1) {
        await new Promise(() => {});
      }
      return Response.json([{ id: "ses_ext_" + spawnNo, title: "ok-" + ${JSON.stringify(version)}, directory: ${JSON.stringify(dir)}, time: { updated: Date.now() } }]);
    }
    if (req.method === "GET" && url.pathname.startsWith("/session/ses_")) {
      return Response.json({ id: url.pathname.split("/")[2] });
    }
    if (req.method === "PATCH" && url.pathname.startsWith("/session/ses_")) {
      return Response.json({});
    }
    if (req.method === "POST" && url.pathname.endsWith("/prompt_async")) {
      const body = await req.json();
      const sid = url.pathname.split("/")[2];
      setTimeout(async () => {
        while (body.parts?.[0]?.text === "hold" && !existsSync(${JSON.stringify(join(dir, "release"))})) await Bun.sleep(10);
        sendSse({ type: "message.updated", properties: { sessionID: sid, info: { id: body.messageID, sessionID: sid, role: "user" } } });
        sendSse({ type: "message.updated", properties: { sessionID: sid, info: { id: "a1", sessionID: sid, parentID: body.messageID, role: "assistant" } } });
        sendSse({ type: "message.part.updated", properties: { sessionID: sid, part: { id: "p1", sessionID: sid, messageID: "a1", type: "text", text: "ok-" + ${JSON.stringify(version)} } } });
        sendSse({ type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } });
        sendSse({ type: "session.idle", properties: { sessionID: sid } });
      }, 10);
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log("opencode server listening on http://127.0.0.1:" + port);
`,
    )
    return file
  }

  function writeWrapper(bin: string, scriptPath: string) {
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`, { mode: 0o755 })
    chmodSync(bin, 0o755)
  }

  test("replaces idle opencode pool on upgrade and poisons timed-out GET /session with bounded retry", async () => {
    const dir = realpathSync(tempDir())
    const bin = join(dir, "opencode")
    const s1 = writeOpencodeScript(dir, "1.19.6", { hangSecondList: true })
    const s2 = writeOpencodeScript(dir, "1.20.0")
    writeWrapper(bin, s1)
    utimesSync(bin, 1_000, 1_000)

    let diskVer = "1.19.6"
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createOpencodeAdapter({
      spec,
      command: [bin],
      diskVersion: () => diskVer,
      requestTimeoutMs: 150,
      listTimeoutMs: 150,
      lifecycleLog,
    })
    adapters.push(adapter)

    const t1 = context({ cwd: dir })
    await adapter.reply("hello", t1.ctx)
    const pid1 = adapter.processes!()[0]!.pid
    expect(t1.events.filter((e) => e.type === "text").map((e) => e.text)).toEqual(["ok-1.19.6"])

    // Reused pool hangs on GET /session (listExternal with cwd) -> poisons pid1 and retries once cleanly!
    const listed = await adapter.listExternal!({ since: 0, limit: 10, cwd: dir })
    expect(listed[0]?.nativeId).toBe("ses_ext_2")
    expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "control_timeout")).toBe(true)

    // Start new session on fresh pool, then upgrade binary + diskVersion -> replaces idle pool cleanly.
    const t2 = context({ cwd: dir, sessionId: "s2" })
    await adapter.reply("hello", t2.ctx)
    const pidBeforeUpgrade = adapter.processes!()[0]!.pid
    writeWrapper(bin, s2)
    utimesSync(bin, 1_000, 1_000)
    diskVer = "1.20.0"

    const t3 = context({ cwd: dir, sessionId: "s2" })
    await adapter.reply("after upgrade", t3.ctx)
    const pidAfterUpgrade = adapter.processes!()[0]!.pid
    expect(pidAfterUpgrade).not.toBe(pidBeforeUpgrade)
    expect(t3.events.filter((e) => e.type === "text").map((e) => e.text)).toEqual(["ok-1.20.0"])
    expect(lifecycleLog.recent().some((e) => e.pid === pidBeforeUpgrade && e.reason === "cli_upgraded")).toBe(true)
    expect(await adapter.recycleProcess!(pidAfterUpgrade, "high_memory_soft")).toBe("closed")
    expect(adapter.processStats!()).toEqual([])
  })

  test("keeps serving new sessions from a retiring server when two long turns hold every replacement slot", async () => {
    const dir = realpathSync(tempDir())
    const bin = join(dir, "opencode")
    writeWrapper(bin, writeOpencodeScript(dir, "1.20.0"))
    const adapter = createOpencodeAdapter({ spec, command: [bin] })
    adapters.push(adapter)
    const earlier = context({ cwd: dir, sessionId: "earlier" })
    await adapter.reply("hello", earlier.ctx)
    const pids: number[] = []
    const turns: Promise<void>[] = []
    try {
      for (const sessionId of ["long-1", "long-2"]) {
        turns.push(adapter.reply("hold", context({ cwd: dir, sessionId }).ctx))
        while (!adapter.processStats!().some((stat) => stat.busy && !pids.includes(stat.pid))) await Bun.sleep(10)
        const pid = adapter.processStats!().find((stat) => !pids.includes(stat.pid))!.pid
        pids.push(pid)
        expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
      }
      for (const sessionId of ["next", "earlier"]) {
        const next = context({ cwd: dir, sessionId })
        await adapter.reply("hello", next.ctx)
        expect(next.events.filter((event) => event.type === "text").map((event) => event.text)).toEqual(["ok-1.20.0"])
      }
      expect(adapter.processStats!().map((stat) => stat.pid).sort()).toEqual([...pids].sort())
    } finally {
      writeFileSync(join(dir, "release"), "")
      await Promise.allSettled(turns)
    }
  })
})


test("a quiet approval wait survives repeated hard-memory samples", async () => {
  const adapter = adapterFor(recording("permission"))
  const { ctx, events } = context({ cwd: tempDir() })
  const prompt = "Create a file named note.txt"
  const approved = "once"
  const asked = Promise.withResolvers<void>()
  const approval = Promise.withResolvers<string>()
  let first = true
  const active = adapter.reply(prompt, { ...ctx, askPermission: () => {
    if (!first) return Promise.resolve(approved)
    first = false
    asked.resolve()
    return approval.promise
  } })
  await asked.promise
  const pid = adapter.processes!()[0]!.pid
  const watchdog = new ProcessWatchdog({
    adapters: () => [adapter],
    log: new ProcessLifecycleLog({ quiet: true }),
    now: () => Date.now() + 20 * 60_000,
    samplePs: async () => [{ pid, ppid: 1, rssBytes: 8 * 1024 ** 3, cpuPercent: 0, elapsedSec: 10, cpuSec: 0 }],
  })
  try {
    await watchdog.tick()
    await watchdog.tick()
    expect(adapter.processStats!().find((stat) => stat.pid === pid)).toMatchObject({ busy: true, draining: true })
    expect(adapter.processStats!().find((stat) => stat.pid === pid)?.lastTurnProgress?.kind).toBe("tool")
  } finally {
    approval.resolve(approved)
    await active
    watchdog.stop()
  }
  expect(terminal(events)?.terminalStatus).toBe("completed")
})

describe("opencode catalog resilience", () => {
  test("malformed model id rejects with code invalid instead of silently dropping it", async () => {
    const adapter = adapterFor(recording("turn-ok"))
    const { ctx } = context({ model: "not-provider-slash-model" })
    await expect(adapter.reply("hi", ctx)).rejects.toMatchObject({ code: "invalid" })
  })

  test("GET /config failure preserves last known default model until forgetDetect clears it", async () => {
    const dir = tempDir()
    const stateFile = join(dir, "config-mode.txt")
    const providerHitsFile = join(dir, "provider-hits.txt")
    writeFileSync(stateFile, "ok")
    writeFileSync(providerHitsFile, "0")
    const serverScript = join(dir, "fake-opencode-cfg.ts")
    writeFileSync(
      serverScript,
      `import { readFileSync, writeFileSync } from "node:fs";
const stateFile = ${JSON.stringify(stateFile)};
const hitsFile = ${JSON.stringify(providerHitsFile)};
const portArg = process.argv.find((a) => a.startsWith("--port="));
const requestedPort = portArg ? Number(portArg.slice("--port=".length)) : 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: requestedPort,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/global/health") return Response.json({ healthy: true, version: "1.14.19" });
    if (url.pathname === "/event") {
      return new Response("data: " + JSON.stringify({ type: "server.connected", properties: {} }) + "\\n\\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.pathname === "/provider") {
      const hits = Number(readFileSync(hitsFile, "utf8")) + 1;
      writeFileSync(hitsFile, String(hits));
      return Response.json({
        connected: ["deepseek"],
        all: [{ id: "deepseek", models: {
          "deepseek-flash": { id: "deepseek-flash", name: "Flash", limit: { input: 128000 } },
          "deepseek-pro": { id: "deepseek-pro", name: "Pro", limit: { input: 128000 } },
        } }],
      });
    }
    if (url.pathname === "/config") {
      if (readFileSync(stateFile, "utf8").trim() === "fail") return new Response("boom", { status: 500 });
      return Response.json({ model: "deepseek/deepseek-pro" });
    }
    if (url.pathname === "/session" && req.method === "POST") return Response.json({ id: "ses_1" });
    if (url.pathname.endsWith("/prompt_async")) return new Response(null, { status: 204 });
    return Response.json({});
  },
});
console.log("opencode server listening on http://127.0.0.1:" + server.port);
await new Promise(() => {});
`,
    )
    const adapter = createOpencodeAdapter({ spec, command: [process.execPath, serverScript] })
    adapters.push(adapter)

    const first = await adapter.listModels!()
    expect(first.find((m) => m.id === "deepseek/deepseek-pro")?.isDefault).toBe(true)

    writeFileSync(stateFile, "fail")
    const preserved = await adapter.listModels!()
    expect(preserved.find((m) => m.id === "deepseek/deepseek-pro")?.isDefault).toBe(true)

    // After forgetDetect, cached configured default is cleared.
    adapter.forgetDetect!()
    const cleared = await adapter.listModels!()
    expect(cleared.some((m) => m.isDefault)).toBe(false)
  })

  test("listCommands discovers project/user skills and commands, coalesces concurrent probes, reuses live pool, and executes slash commands", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rudder-oc-skills-")))
    dirs.push(dir)
    const projA = join(dir, "projA")
    const projB = join(dir, "projB")
    const fakeHome = join(dir, "home")
    mkdirSync(projB, { recursive: true })
    mkdirSync(join(projA, ".opencode", "commands"), { recursive: true })
    writeFileSync(join(projA, ".opencode", "commands", "mycmd.md"), "---\ndescription: My cmd\n---\nbody")
    mkdirSync(join(projA, ".opencode", "skills", "proj-sk"), { recursive: true })
    writeFileSync(join(projA, ".opencode", "skills", "proj-sk", "SKILL.md"), "---\nname: proj-sk\ndescription: Proj skill\n---\n")
    mkdirSync(join(fakeHome, ".config", "opencode", "commands"), { recursive: true })
    writeFileSync(join(fakeHome, ".config", "opencode", "commands", "ucmd.md"), "---\ndescription: User cmd\n---\nbody")
    const prevXdg = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = join(fakeHome, ".config")

    const spawnCountFile = join(dir, "spawns.txt")
    const reqLogFile = join(dir, "reqs.jsonl")
    const skillStatusFile = join(dir, "skill-status.txt")
    writeFileSync(spawnCountFile, "0")
    writeFileSync(reqLogFile, "")
    writeFileSync(skillStatusFile, "200")
    const serverScript = join(dir, "fake-oc-commands.ts")
    writeFileSync(
      serverScript,
      `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const spawnCountFile = ${JSON.stringify(spawnCountFile)};
const reqLogFile = ${JSON.stringify(reqLogFile)};
const skillStatusFile = ${JSON.stringify(skillStatusFile)};
const projA = ${JSON.stringify(projA)};
const fakeHome = ${JSON.stringify(fakeHome)};
writeFileSync(spawnCountFile, String(Number(readFileSync(spawnCountFile, "utf8")) + 1));
let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
const enc = new TextEncoder();
const emit = (type: string, properties: unknown) => {
  sseController?.enqueue(enc.encode("data: " + JSON.stringify({ type, properties }) + "\\n\\n"));
};
const portArg = process.argv.find((a) => a.startsWith("--port="));
const requestedPort = portArg ? Number(portArg.slice("--port=".length)) : 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: requestedPort,
  async fetch(req) {
    const url = new URL(req.url);
    const bodyText = req.method === "POST" || req.method === "PATCH" ? await req.text() : "";
    appendFileSync(reqLogFile, JSON.stringify({ method: req.method, path: url.pathname, search: url.search, dir: decodeURIComponent(req.headers.get("x-opencode-directory") ?? ""), body: bodyText ? JSON.parse(bodyText) : undefined }) + "\\n");
    if (url.pathname === "/global/health") return Response.json({ healthy: true, version: "1.14.19" });
    if (url.pathname === "/event") {
      return new Response(new ReadableStream({
        start(c) {
          sseController = c;
          c.enqueue(enc.encode("data: " + JSON.stringify({ type: "server.connected", properties: {} }) + "\\n\\n"));
        },
        cancel() { sseController = undefined; },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/command") {
      const target = url.searchParams.get("directory") ?? "";
      if (target.endsWith("projB")) return Response.json([{ name: "bcmd", source: "command", description: "B cmd" }]);
      await Bun.sleep(40);
      return Response.json([
        { name: "mycmd", source: "command", description: "My cmd" },
        { name: "ucmd", source: "command", description: "User cmd" },
        { name: "proj-sk", source: "skill", description: "Proj skill" },
        { name: "builtin-sk", source: "skill", description: "Builtin skill" },
        { name: "srv:tool", source: "mcp", description: "MCP cmd" },
        { name: "failcmd", source: "command", description: "Fail cmd" },
      ]);
    }
    if (url.pathname === "/skill") {
      if (readFileSync(skillStatusFile, "utf8").trim() === "404") return new Response("missing", { status: 404 });
      return Response.json([
        { name: "proj-sk", location: projA + "/.opencode/skills/proj-sk/SKILL.md" },
        { name: "builtin-sk", location: "<built-in>" },
      ]);
    }
    if (url.pathname === "/session" && req.method === "POST") return Response.json({ id: "ses_cmd" });
    if (url.pathname === "/session/ses_cmd" && req.method === "PATCH") return Response.json({});
    if (url.pathname === "/session/ses_cmd/prompt_async") {
      const parsed = JSON.parse(bodyText);
      queueMicrotask(() => {
        emit("message.updated", { sessionID: "ses_cmd", info: { id: parsed.messageID, role: "user", sessionID: "ses_cmd" } });
        emit("message.updated", { sessionID: "ses_cmd", info: { id: "ast_1", role: "assistant", parentID: parsed.messageID, sessionID: "ses_cmd" } });
        emit("session.status", { sessionID: "ses_cmd", status: { type: "idle" } });
      });
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/session/ses_cmd/command") {
      const parsed = JSON.parse(bodyText);
      if (parsed.command === "failcmd") return new Response("cmd boom", { status: 400 });
      queueMicrotask(() => {
        emit("message.updated", { sessionID: "ses_cmd", info: { id: parsed.messageID, role: "user", sessionID: "ses_cmd" } });
        emit("message.updated", { sessionID: "ses_cmd", info: { id: "ast_2", role: "assistant", parentID: parsed.messageID, sessionID: "ses_cmd" } });
        emit("session.status", { sessionID: "ses_cmd", status: { type: "idle" } });
      });
      return Response.json({ info: { id: "ast_2", role: "assistant", parentID: parsed.messageID }, parts: [] });
    }
    if (url.pathname === "/session/status") return Response.json({ ses_cmd: { type: "idle" } });
    return Response.json({});
  },
});
console.log("opencode server listening on http://127.0.0.1:" + server.port);
await new Promise(() => {});
`,
    )
    const adapter = createOpencodeAdapter({ spec, command: [process.execPath, serverScript] })
    adapters.push(adapter)
    try {
      // Concurrent cold calls coalesce onto 1 temp server.
      const [first, second] = await Promise.all([adapter.listCommands!(projA), adapter.listCommands!(projA)])
      expect(first).toEqual(second)
      expect(Number(readFileSync(spawnCountFile, "utf8"))).toBe(1)
      expect(first).toEqual([
        { name: "builtin-sk", insert: "/builtin-sk", kind: "skill", description: "Builtin skill", source: "agent" },
        { name: "failcmd", insert: "/failcmd", kind: "command", description: "Fail cmd", source: "agent" },
        { name: "mycmd", insert: "/mycmd", kind: "command", description: "My cmd", source: "project" },
        { name: "proj-sk", insert: "/proj-sk", kind: "skill", description: "Proj skill", source: "project" },
        { name: "srv:tool", insert: "/srv:tool", kind: "command", description: "MCP cmd", source: "plugin:srv" },
        { name: "ucmd", insert: "/ucmd", kind: "command", description: "User cmd", source: "user" },
      ])

      // HTTP 404 on /skill degrades gracefully.
      writeFileSync(skillStatusFile, "404")
      const fallback = (await adapter.listCommands!(projA))!
      expect(fallback.find((c) => c.name === "proj-sk")?.source).toBe("agent")
      expect(Number(readFileSync(spawnCountFile, "utf8"))).toBe(2)

      // Ordinary prompt sends zero GET /command requests.
      writeFileSync(reqLogFile, "")
      const events: AgentEvent[] = []
      const ctx: AdapterContext = {
        sessionId: "s-cmd",
        cwd: projA,
        model: "deepseek/flash",
        effort: "high",
        permissionMode: "ask",
        signal: new AbortController().signal,
        emit: (e) => {
          events.push(e)
        },
        askPermission: async () => null,
        askQuestion: async () => null,
      }
      await adapter.reply("hello world", ctx)
      const normalReqs = readFileSync(reqLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      expect(normalReqs.some((r) => r.path === "/command")).toBe(false)
      expect(normalReqs.some((r) => r.path.endsWith("/prompt_async"))).toBe(true)

      // Foreign directory uses an isolated temp server instead of risking poisoning projA's live pool.
      const beforeForeign = Number(readFileSync(spawnCountFile, "utf8"))
      const bList = (await adapter.listCommands!(projB))!
      expect(bList.map((c) => c.name)).toEqual(["bcmd"])
      expect(Number(readFileSync(spawnCountFile, "utf8"))).toBe(beforeForeign + 1)
      expect(adapter.hasLiveProcess!()).toBe(true)

      // Exact directory reuses the live pool without spawning another server.
      const beforeExact = Number(readFileSync(spawnCountFile, "utf8"))
      const aAgain = (await adapter.listCommands!(projA))!
      expect(aAgain.find((c) => c.name === "mycmd")?.source).toBe("project")
      expect(Number(readFileSync(spawnCountFile, "utf8"))).toBe(beforeExact)

      // Path starting with `/` does not query GET /command.
      writeFileSync(reqLogFile, "")
      await adapter.reply("/usr/local/bin/tool explain", { ...ctx, nativeId: "ses_cmd" })
      const pathReqs = readFileSync(reqLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      expect(pathReqs.some((r) => r.path === "/command")).toBe(false)
      expect(pathReqs.some((r) => r.path.endsWith("/prompt_async"))).toBe(true)

      // Unknown slash command hits pool.knownCommands primed by listCommands, then refreshes after TTL and falls back to prompt_async.
      writeFileSync(reqLogFile, "")
      await adapter.reply("/unknown arg", { ...ctx, nativeId: "ses_cmd" })
      const cachedUnknownReqs = readFileSync(reqLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      expect(cachedUnknownReqs.some((r) => r.path === "/command")).toBe(false)
      expect(cachedUnknownReqs.some((r) => r.path.endsWith("/prompt_async"))).toBe(true)

      writeFileSync(reqLogFile, "")
      const origNowUnknown = Date.now
      Date.now = () => origNowUnknown() + 31_000
      try {
        await adapter.reply("/unknown expired", { ...ctx, nativeId: "ses_cmd" })
      } finally {
        Date.now = origNowUnknown
      }
      const unknownReqs = readFileSync(reqLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      expect(unknownReqs.some((r) => r.path === "/command")).toBe(true)
      expect(unknownReqs.some((r) => r.path.endsWith("/prompt_async"))).toBe(true)

      // Known slash command runs POST /session/{id}/command with expected payload.
      writeFileSync(reqLogFile, "")
      await adapter.reply("/mycmd hello arg", { ...ctx, nativeId: "ses_cmd" })
      const cmdReqs = readFileSync(reqLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      const cmdPost = cmdReqs.find((r) => r.path === "/session/ses_cmd/command")
      expect(cmdPost?.body).toMatchObject({
        command: "mycmd",
        arguments: "hello arg",
        agent: "build",
        model: "deepseek/flash",
        variant: "high",
      })
      expect(cmdPost?.body?.messageID).toMatch(/^msg_/)

      // Command HTTP error fails the turn without poisoning the live pool.
      await expect(adapter.reply("/failcmd", { ...ctx, nativeId: "ses_cmd" })).rejects.toThrow("cmd boom")
      expect(adapter.hasLiveProcess!()).toBe(true)

      // Aborting before/during GET /command does not poison the pool or fall through to prompt_async.
      writeFileSync(reqLogFile, "")
      const abortCtl = new AbortController()
      abortCtl.abort()
      await expect(adapter.reply("/mycmd after-abort", { ...ctx, nativeId: "ses_cmd", signal: abortCtl.signal })).rejects.toThrow()
      const abortReqs = readFileSync(reqLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      expect(abortReqs.some((r) => r.path.endsWith("/prompt_async"))).toBe(false)
      expect(adapter.hasLiveProcess!()).toBe(true)

      // Mid-flight abort while GET /command is pending (after 30s TTL expires) ends interrupted without poisoning the pool or sending prompt_async.
      writeFileSync(reqLogFile, "")
      const midEvents: AgentEvent[] = []
      const origNow = Date.now
      Date.now = () => origNow() + 65_000
      try {
        const midAbort = new AbortController()
        const inflight = adapter.reply("/mycmd mid-flight", {
          ...ctx,
          nativeId: "ses_cmd",
          signal: midAbort.signal,
          emit: (e) => {
            midEvents.push(e)
          },
        })
        await Bun.sleep(10)
        midAbort.abort()
        await inflight
      } finally {
        Date.now = origNow
      }
      expect(midEvents.some((e) => e.type === "lifecycle" && e.phase === "terminal" && e.terminalStatus === "interrupted")).toBe(true)
      const midReqs = readFileSync(reqLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      expect(midReqs.some((r) => r.path === "/command")).toBe(true)
      expect(midReqs.some((r) => r.path.endsWith("/prompt_async"))).toBe(false)
      expect(adapter.hasLiveProcess!()).toBe(true)
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdg
    }
  })
})
