// 2026-11-28: records `agy acp --stdio` (Antigravity 1.5.14), FREE scenarios only: handshake and session/new (models, modes).
// 2026-12-02: added paid `elicit-zh` and `elicit-en` scenarios (owner-authorized elicitation/create captures).
// agy signs in through the owner's keyring, so HOME is left as is and its config is never written; free scenarios never send prompts.
import { acpFreeScenarios, type AcpSession, newSession, setElicitation } from "./acp"
import { type Frame, runRecorder, type Scenario } from "./lib"

// Antigravity's own built-in slash commands (seen in close.jsonl and 1.5.21); all user/plugin skills are elided.
const BUILTIN_AGY_COMMANDS = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
  "agy-customizations",
  "antigravity-guide",
  "run-workflow",
  "swarm",
])

export function elideAntigravity(frame: Frame): { frame: Frame; note: string } | undefined {
  const update = (frame.params as Frame | undefined)?.update as Frame | undefined
  if (update?.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) return undefined
  const kept: Frame[] = []
  let elidedCount = 0
  for (const entry of update.availableCommands as Frame[]) {
    const name = typeof entry?.name === "string" ? entry.name : ""
    const already = /^<elided:\s*(\d+)\s+user commands>$/.exec(name)
    if (already) {
      elidedCount += Number(already[1])
      continue
    }
    if (BUILTIN_AGY_COMMANDS.has(name)) kept.push(entry)
    else elidedCount += 1
  }
  if (elidedCount === 0) return undefined
  kept.push({ name: `<elided: ${elidedCount} user commands>`, description: "" })
  return {
    frame: { ...frame, params: { ...(frame.params as Frame), update: { ...update, availableCommands: kept } } },
    note: `available_commands_update ${elidedCount} user commands`,
  }
}

type AnswerStep = { kind: "preset"; index: number } | { kind: "custom"; text: string }

function schemaChoices(prop: Frame): { value: unknown; label: string }[] {
  const fromList = (raw: Frame): { value: unknown; label: string }[] => {
    if (Array.isArray(raw.enum)) {
      const names = Array.isArray(raw.enumNames) ? raw.enumNames : []
      return raw.enum.map((value, i) => ({ value, label: typeof names[i] === "string" ? String(names[i]) : String(value) }))
    }
    const entries = Array.isArray(raw.oneOf) ? raw.oneOf : Array.isArray(raw.anyOf) ? raw.anyOf : []
    return entries
      .filter((entry): entry is Frame => Boolean(entry && typeof entry === "object" && "const" in entry))
      .map((entry) => ({ value: entry.const, label: String(entry.title ?? entry.const) }))
  }
  if (prop.type === "array" && prop.items && typeof prop.items === "object") return fromList(prop.items as Frame)
  if (prop.type === "boolean") return [{ value: true, label: "Yes" }, { value: false, label: "No" }]
  return fromList(prop)
}

function buildElicitContent(requestedSchema: Frame, plan: AnswerStep[]): Record<string, unknown> {
  const props = (requestedSchema.properties ?? {}) as Record<string, Frame>
  const required = new Set(Array.isArray(requestedSchema.required) ? requestedSchema.required.filter((x): x is string => typeof x === "string") : [])
  type Slot = { choiceKey?: string; choices: { value: unknown; label: string }[]; isArray: boolean; textKey?: string }
  const slots: Slot[] = []
  for (const [key, prop] of Object.entries(props)) {
    const choices = schemaChoices(prop)
    if (choices.length > 0) {
      slots.push({ choiceKey: key, choices, isArray: prop.type === "array" })
    } else if (prop.type === "string") {
      const prev = slots.at(-1)
      if (prev && !prev.textKey) prev.textKey = key
      else slots.push({ choices: [], isArray: false, textKey: key })
    }
  }
  const content: Record<string, unknown> = {}
  slots.forEach((slot, index) => {
    const step = plan[index] ?? { kind: "preset", index: 0 }
    if (step.kind === "custom" && slot.textKey) {
      content[slot.textKey] = step.text
      if (slot.choiceKey) {
        const otherOpt = slot.choices.find((c) => /other|custom|其他|自定义/i.test(`${c.label} ${String(c.value)}`))
        if (otherOpt) content[slot.choiceKey] = slot.isArray ? [otherOpt.value] : otherOpt.value
        else if (required.has(slot.choiceKey)) {
          const fallback = slot.choices[0]?.value
          if (fallback !== undefined) content[slot.choiceKey] = slot.isArray ? [fallback] : fallback
        }
      }
      return
    }
    if (slot.choiceKey) {
      const nonOther = slot.choices.filter((c) => !/^(other|其他)$/i.test(c.label.trim()) && !/^(other|其他)$/i.test(String(c.value).trim()))
      const pool = nonOther.length > 0 ? nonOther : slot.choices
      const chosen = pool[Math.min(step.kind === "preset" ? step.index : 0, Math.max(0, pool.length - 1))]
      if (chosen) content[slot.choiceKey] = slot.isArray ? [chosen.value] : chosen.value
      return
    }
    if (slot.textKey && required.has(slot.textKey)) {
      content[slot.textKey] = step.kind === "custom" ? step.text : "ok"
    }
  })
  return content
}

async function runElicitScenario(
  session: AcpSession,
  prompts: string[],
  plan: AnswerStep[],
): Promise<void> {
  let sawElicitation = false
  session.rpc.onRequest = (method, params) => {
    if (method === "elicitation/create" || method === "session/elicitation" || method === "_session/elicitation") {
      sawElicitation = true
      const requestedSchema = (params.requestedSchema ?? {}) as Frame
      const answer = { action: "accept", content: buildElicitContent(requestedSchema, plan) }
      return method === "elicitation/create" ? answer : { action: answer }
    }
    if (method === "session/request_permission") {
      const options = Array.isArray(params.options) ? (params.options as Frame[]) : []
      const allow = options.find((entry) => entry.kind === "allow_once") ?? options.find((entry) => String(entry.kind).startsWith("allow"))
      return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } }
    }
    return undefined
  }
  for (const text of prompts) {
    await session.rpc.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text }] }, 180_000)
    if (sawElicitation) break
  }
  if (!sawElicitation) throw new Error("agy did not emit elicitation/create after prompt attempts")
  await Bun.sleep(1_000)
  await session.rpc.request("session/close", { sessionId: session.sessionId }, 15_000).catch(() => undefined)
}

type MixedAnswer = "preset" | "custom" | "omit" | "both"

async function runMixedElicitScenario(session: AcpSession, mode: MixedAnswer): Promise<void> {
  let captured = false
  session.rpc.onRequest = (method, params) => {
    if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } }
    if (method !== "elicitation/create") return undefined
    if (captured) return { action: "cancel" }
    const schema = params.requestedSchema as Frame | undefined
    const props = schema?.properties as Record<string, Frame> | undefined
    const q1 = props?.q1
    const q2 = props?.q2
    if (
      !q1 || !q2 || q1.type !== "string" || q2.type !== "array" ||
      ![q1, q2].every((question, index) => {
        const other = props?.[`q${index + 1}_other`]
        return typeof question.title === "string" && other?.type === "string" &&
          other.description === `Optional free-form answer to: ${question.title}`
      })
    ) return { action: "decline" }
    const one = schemaChoices(q1)
    const many = schemaChoices(q2)
    if (one.length < 2 || many.length < 3) return { action: "decline" }
    captured = true
    return {
      action: "accept",
      content: {
        q1: one[0]!.value,
        ...(mode === "preset" || mode === "both" ? { q2: [many[0]!.value, many[1]!.value] } : {}),
        ...(mode === "custom" || mode === "both" ? { q2_other: "Run an accessibility audit" } : {}),
      },
    }
  }
  const prompt = "Call ask_question now with exactly two questions in the same tool call. Q1 is single-select: choose a backup frequency, Daily or Weekly. Q2 must be multi-select (set its multiple selection flag): choose which checks to run, Lint, Unit tests, or Type check. Allow Other for both. Do not run any checks or change any files. Once the tool returns, report precisely which choices and custom text it returned for each question, and say if a question was unanswered."
  for (const text of [prompt, `${prompt} Use the structured tool with Q2 configured to accept more than one selected option.`]) {
    const result = await session.rpc.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text }],
    }, 120_000)
    if (captured) {
      if (result.stopReason !== "end_turn") throw new Error(`Mixed elicitation stopped with ${String(result.stopReason)}`)
      await session.rpc.request("session/close", { sessionId: session.sessionId }, 15_000)
      return
    }
  }
  throw new Error("agy did not emit the expected mixed single-select and multi-select elicitation")
}

const mixedScenarios = [
  ["elicit-mixed", "preset"],
  ["elicit-mixed-custom", "custom"],
  ["elicit-mixed-omit", "omit"],
  ["elicit-mixed-both", "both"],
] as const

setElicitation(true)

if (import.meta.main) await runRecorder({
  agent: "antigravity",
  cli: "agy",
  argv: ["agy", "acp", "--stdio"],
  elide: (frame) => elideAntigravity(frame),
  scenarios: [
    ...acpFreeScenarios({ session: true, keys: false }),
    ...mixedScenarios.map(([name, mode]): Scenario => ({
      name,
      free: false,
      cost: "owner's agy quota",
      summary: `ask_question with single and multiple selection (Q2: ${mode})`,
      async run({ start, cwd }) {
        await runMixedElicitScenario(await newSession(start(), cwd), mode)
      },
    })),
    {
      // 2026-12-05: the prompt stays open while a subagent runs; a second prompt shows whether one is taken meanwhile.
      name: "background-agent",
      free: false,
      cost: "owner's agy quota",
      summary: "one invoke_subagent that sleeps, a second session/prompt while it runs",
      async run({ start, cwd }) {
        const session = await newSession(start(), cwd)
        session.rpc.onRequest = (method, params) => {
          if (method !== "session/request_permission") return undefined
          const options = Array.isArray(params.options) ? (params.options as Frame[]) : []
          const allow = options.find((entry) => entry.kind === "allow_once")
          return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } }
        }
        const prompt = (text: string) =>
          session.rpc.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text }] }, 240_000)
        const first = prompt(
          "Call invoke_subagent once to start one subagent whose whole job is: run the shell command `sleep 60` in the foreground, then report exactly BETA. After starting it say only STARTED and wait for its report. When it reports, say only the word it reported. Do nothing else.",
        )
        await session.rpc.notification((_method, params) => {
          const update = (params.update ?? {}) as Frame
          return update.sessionUpdate === "agent_message_chunk" && JSON.stringify(update.content).includes("START")
        }, 180_000, "STARTED")
        await Bun.sleep(4_000)
        const second = prompt("Reply with exactly PING and nothing else.").catch((error: unknown) => console.log("second prompt:", String(error)))
        await Promise.all([first, second])
        await Bun.sleep(1_000)
        await session.rpc.request("session/close", { sessionId: session.sessionId }, 15_000).catch(() => undefined)
      },
    },
    {
      name: "close",
      free: true,
      summary: "initialize + session/new + session/close (no prompt)",
      async run({ start, cwd }) {
        const session = await newSession(start(), cwd)
        await Bun.sleep(1000)
        await session.rpc.request("session/close", { sessionId: session.sessionId }, 15_000).catch(() => undefined)
      },
    },
    {
      name: "elicit-zh",
      free: false,
      cost: "owner's agy quota",
      summary: "ask_question via elicitation/create: 2 Chinese questions with options (preset + custom/Other)",
      async run({ start, cwd }) {
        const session = await newSession(start(), cwd)
        await runElicitScenario(
          session,
          [
            "请立即调用 ask_question 工具向我提出 2 个中文选择题来确认架构方案（每题提供 3 个预设选项，例如第 1 题选存储方案，第 2 题选缓存策略）。不要用纯文本或 Markdown 列表提问，必须调用结构化提问工具等待我回答后再做简短总结。",
            "你刚才没有调用 ask_question 工具。请立刻调用 ask_question 工具一次同时提出这 2 个中文选择题（每题 3 个选项），不要输出纯文本选项。",
          ],
          [{ kind: "preset", index: 0 }, { kind: "custom", text: "使用本地 SQLite 文件存储" }],
        )
      },
    },
    {
      name: "elicit-en",
      free: false,
      cost: "owner's agy quota",
      summary: "ask_question via elicitation/create: 3 English questions with 2, 3, 4 options (preset + custom + third)",
      async run({ start, cwd }) {
        const session = await newSession(start(), cwd)
        await runElicitScenario(
          session,
          [
            "Call your ask_question tool right now (do not write plain markdown questions) to ask me 3 English multiple-choice questions about setting up a new web API service, with different option counts: question 1 with 2 options (e.g. runtime), question 2 with 3 options (e.g. database), and question 3 with 4 options (e.g. deployment target). Wait for my answers and then briefly summarize my choices.",
            "You did not invoke ask_question. You must call the ask_question tool immediately with 3 English multiple-choice questions (2 options, 3 options, and 4 options) rather than plain text.",
          ],
          [
            { kind: "preset", index: 0 },
            { kind: "custom", text: "PostgreSQL with local connection pooling" },
            { kind: "preset", index: 2 },
          ],
        )
      },
    },
  ],
})
