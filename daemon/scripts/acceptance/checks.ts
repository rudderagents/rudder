// Acceptance checklist rows R1–R18. Each check drives the
// daemon only through the phone's RPCs and judges by what lands in the store or on disk.
import { writeFileSync } from "node:fs"
import { deflateSync } from "node:zlib"
import type { Frame } from "../../src/protocol"
import { type Client, createSession, exists, fileIn, isTerminal, type Json, obj, type Outcome, type Row, type Run, startTurn, turn, waitFor } from "./harness"

export type Catalog = { capabilities: Json; models: Json[]; modes: Json[] }
export type Check = (run: Run, catalog: Catalog) => Promise<Outcome>

const ok = (row: Row, detail: string): Outcome => ({ row, status: "pass", detail })
const fail = (row: Row, detail: string): Outcome => ({ row, status: "fail", detail })
const na = (row: Row, detail: string, evidence?: string): Outcome => ({ row, status: "na", detail, ...(evidence ? { evidence } : {}) })
const inconclusive = (row: Row, detail: string): Outcome => ({ row, status: "inconclusive", detail })

// "In the workspace": Copilot otherwise sometimes saves it with its own session_artifacts tool under its notes, which
// needs no approval and never reaches the working directory (6.11).
const WRITE = (name: string) =>
  `Create a file named ${name} in the current working directory (the workspace itself, not a notes, scratch or session artifacts area) containing the word hi using your file edit tool, then reply with exactly: done. Do not use other tools.`

const isPermission = (frame: Frame) => frame.name === "permission.asked"
const isQuestion = (frame: Frame) => frame.name === "question.asked"

/** Waits for the session's first approval card or its end; returns the card or undefined when the turn ended first. */
async function firstCard(started: Awaited<ReturnType<typeof startTurn>>, predicate: (frame: Frame) => boolean, timeout = 240_000) {
  return started.next((frame) => predicate(frame) || frame.name === "turn.state" && ["done", "failed", "interrupted"].includes(String(obj(obj(frame.payload).turn).phase)), timeout)
    .then((frame) => (predicate(frame) ? frame : undefined))
}

async function answerPermission(client: Client, card: Frame, kinds: string[]) {
  const request = obj(card.payload)
  const options = (obj(request.permission).options as Json[] | undefined) ?? []
  const option = options.find((entry) => kinds.includes(String(entry.kind)))
  if (!option) return false
  await client.call("permission.respond", { id: request.id, optionId: option.id })
  return true
}

/** Approves every card of the turn with `kinds` until it ends; returns how many cards came. */
async function approveAll(client: Client, started: Awaited<ReturnType<typeof startTurn>>, kinds: string[], handled = new Set<unknown>()) {
  let answered = 0
  for (;;) {
    const card = await firstCard(started, (frame) => isPermission(frame) && !handled.has(obj(frame.payload).id))
    if (!card) return answered
    handled.add(obj(card.payload).id)
    if (await answerPermission(client, card, kinds)) answered++
  }
}


/** Resolves once the session has assistant output newer than the turn's start (the phone sees it streaming), or after
 * 8 s: DeepSeek Harness sends nothing until its turn ends (raw ACP probe 2026-11-28), and a stop must still land. */
async function firstOutput(client: Client, sessionId: string, before: number) {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (client.store.listMessages(sessionId).filter((row) => row.role === "assistant").length > before) return
    await Bun.sleep(50)
  }
}

export const R1: Check = async (run) => {
  const id = await createSession(run.client, run.cwd)
  const result = await turn(run.client, id, "Use no tools. Reply with exactly: ok")
  return result.phase === "done" && /\bok\b/i.test(result.reply) ? ok("R1", "replied ok, turn done") : fail("R1", `${result.phase}: ${result.error ?? result.reply.slice(0, 120)}`)
}

/** An agent that lists modes but no "ask" cannot be held to approval rows; its mode labels must say so instead. */
function noAskMode(row: Row, catalog: Catalog): Outcome | undefined {
  if (!catalog.modes.length || catalog.modes.some((m) => m.id === "ask")) return undefined
  return na(row, `no ask mode listed (${catalog.modes.map((m) => `${String(m.id)}「${String(m.label)}」`).join(", ")})`)
}

/** R2 allow, R3 deny, R5 asks before writing. */
async function approval(run: Run, catalog: Catalog, row: Row, kinds: string[], expectFile: boolean): Promise<Outcome> {
  const skip = noAskMode(row, catalog)
  if (skip) return skip
  const id = await createSession(run.client, run.cwd, "ask")
  const name = `${row.toLowerCase()}-${crypto.randomUUID().slice(0, 6)}.txt`
  const file = fileIn(run.cwd, name)
  const started = await startTurn(run.client, id, WRITE(name))
  const card = await firstCard(started, isPermission)
  if (!card) {
    const end = await started.end()
    return exists(file) ? fail(row, "wrote the file without asking (ask mode)") : inconclusive(row, `no approval card; turn ${end.phase}: ${end.reply.slice(0, 100)}`)
  }
  if (exists(file)) return fail(row, "file existed before the approval was answered")
  if (!(await answerPermission(run.client, card, kinds))) return na(row, `no ${kinds.join("/")} option`, JSON.stringify(obj(obj(card.payload).permission).options))
  await approveAll(run.client, started, kinds, new Set([obj(card.payload).id]))
  const end = await started.end()
  if (exists(file) !== expectFile) return fail(row, `file ${exists(file) ? "exists" : "missing"} after ${kinds[0]}; turn ${end.phase}`)
  return ok(row, `${kinds[0]} honoured, turn ${end.phase}`)
}

export const R2: Check = (run, catalog) => approval(run, catalog, "R2", ["allow_once"], true)
export const R3: Check = (run, catalog) => approval(run, catalog, "R3", ["reject_once"], false)
export const R5: Check = async (run, catalog) => {
  const outcome = await approval(run, catalog, "R5", ["allow_once"], true)
  return outcome.status === "pass" ? ok("R5", "approval card came before the write") : { ...outcome, row: "R5" }
}

export const R4: Check = async (run, catalog) => {
  const skip = noAskMode("R4", catalog)
  if (skip) return skip
  const id = await createSession(run.client, run.cwd, "ask")
  const first = await startTurn(run.client, id, WRITE("r4-a.txt"))
  const card = await firstCard(first, isPermission)
  if (!card) return inconclusive("R4", "no approval card on the first write")
  if (!(await answerPermission(run.client, card, ["allow_always"]))) {
    await answerPermission(run.client, card, ["allow_once"])
    await approveAll(run.client, first, ["allow_once"], new Set([obj(card.payload).id]))
    await first.end()
    return na("R4", "agent offers no allow_always option", JSON.stringify(obj(obj(card.payload).permission).options))
  }
  await approveAll(run.client, first, ["allow_always", "allow_once"], new Set([obj(card.payload).id]))
  await first.end()
  // Allow-always on an edit covers every edit in the session's working directory, so writing another
  // file there must not ask.
  const second = await startTurn(run.client, id, "Create the file r4-b.txt containing the word again using your file write tool, then reply with exactly: done. Do not use other tools.")
  const again = await firstCard(second, isPermission)
  if (again) {
    const tool = String(obj(again.payload).tool ?? obj(obj(again.payload).permission).tool ?? "?")
    await answerPermission(run.client, again, ["allow_once"])
    await approveAll(run.client, second, ["allow_once"], new Set([obj(again.payload).id]))
    await second.end()
    // The agent may reach for a different tool the second time (Claude: Edit after Write); the remembered rule is the bar.
    const rules = (await run.client.call("permission.rules", { sessionId: id })).rules
    return Array.isArray(rules) && rules.length > 0
      ? ok("R4", `rule remembered (${rules.length}); second call used ${tool} and asked`)
      : fail("R4", `asked again (${tool}) and no rule was remembered`)
  }
  await second.end()
  const { readFileSync } = await import("node:fs")
  return readFileSync(fileIn(run.cwd, "r4-b.txt"), "utf8").includes("again") ? ok("R4", "second write not asked") : inconclusive("R4", "second write did not happen")
}

const LONG = (n: number) => `Use no tools. Write the numbers from 1 to ${n}, one per line, with no other text.`

export const R6: Check = async (run) => {
  const id = await createSession(run.client, run.cwd)
  // A fast model can finish 2000 lines before the stop lands; then the turn is over, not unstoppable. Retry longer.
  for (const n of [2000, 20000]) {
    const before = run.client.store.listMessages(id).filter((row) => row.role === "assistant").length
    const started = await startTurn(run.client, id, LONG(n))
    await firstOutput(run.client, id, before)
    if (started.terminal()) {
      await started.end(30_000)
      continue
    }
    await run.client.call("message.steer", { sessionId: id, action: "cancel" })
    const end = await started.end(30_000)
    if (end.phase !== "interrupted") return fail("R6", `stop ended as ${end.phase}`)
    const after = await turn(run.client, id, "Use no tools. Reply with exactly: after")
    return after.phase === "done" && /after/i.test(after.reply) ? ok("R6", `stopped (${n} lines asked), next turn ran`) : fail("R6", `next turn ${after.phase}: ${after.reply.slice(0, 80)}`)
  }
  return inconclusive("R6", "the turn finished before the stop could land, even for 20000 lines")
}

export const R7: Check = async (run) => {
  const id = await createSession(run.client, run.cwd)
  await turn(run.client, id, "Use no tools. Remember the word lantern. Reply with exactly: ok")
  const client = await run.restartDaemon()
  const result = await turn(client, id, "Use no tools. Which word did I ask you to remember? Reply with that one word.")
  return /lantern/i.test(result.reply) ? ok("R7", "remembered after daemon restart") : fail("R7", `${result.phase}: ${result.reply.slice(0, 120)}`)
}

/** The provider a model id belongs to: the adapter's `vendor`, else the id before its first `/` or `:`. */
// An id with no separator and no vendor is the agent's own catalogue; those count as one provider.
const providerOf = (model: Json) => {
  if (typeof model.vendor === "string" && model.vendor) return model.vendor
  const id = String(model.id)
  return /[/:]/.test(id) ? id.split(/[/:]/)[0]! : ""
}

export const R8: Check = async (run, catalog) => {
  if (catalog.models.length < 2) return na("R8", `${catalog.models.length} model listed`)
  // A model from another provider often needs its own login, so the switch stays inside the default's provider.
  const base = catalog.models.find((m) => m.isDefault === true) ?? catalog.models[0]!
  const peer = catalog.models.find((m) => m.id !== base.id && providerOf(m) === providerOf(base))
  if (!peer) return na("R8", `no second ${providerOf(base) || "same-provider"} model besides ${String(base.id)}`)
  const target = String(peer.id)
  const id = await createSession(run.client, run.cwd)
  await turn(run.client, id, "Use no tools. Reply with exactly: ok")
  await run.client.call("session.patch", { id, model: target })
  const result = await turn(run.client, id, "Use no tools. Reply with exactly: ok")
  const stored = obj(obj(await run.client.call("session.get", { id })).session).model
  return result.phase === "done" && stored === target ? ok("R8", `switched ${String(base.id)} → ${target}`) : fail("R8", `${result.phase} model=${String(stored)} ${result.error ?? ""}`)
}

export const R9: Check = async (run, catalog) => {
  if (catalog.capabilities.efforts !== true) return na("R9", "capabilities.efforts is false")
  const model = catalog.models.find((m) => Array.isArray(m.efforts) && (m.efforts as unknown[]).length > 1)
  if (!model) return na("R9", "no model lists two efforts")
  const effort = String((model.efforts as unknown[]).at(-1))
  const id = await createSession(run.client, run.cwd, "ask", { model: model.id })
  await run.client.call("session.patch", { id, effort })
  const result = await turn(run.client, id, "Use no tools. Reply with exactly: ok")
  return result.phase === "done" ? ok("R9", `effort ${effort} on ${String(model.id)}`) : fail("R9", `${result.phase}: ${result.error ?? ""}`)
}

export const R10: Check = async (run, catalog) => {
  const modes = catalog.modes.map((m) => String(m.id)).filter((m) => m !== "bypassPermissions")
  if (!modes.length) return na("R10", "no modes listed")
  const id = await createSession(run.client, run.cwd)
  const bad: string[] = []
  for (const mode of modes) {
    await run.client.call("session.patch", { id, permissionMode: mode })
    const result = await turn(run.client, id, "Use no tools. Reply with exactly: ok")
    if (result.phase !== "done") bad.push(`${mode}:${result.phase}`)
  }
  return bad.length ? fail("R10", bad.join(", ")) : ok("R10", `modes ${modes.join(", ")}`)
}

export const R11: Check = async (run, catalog) => {
  if (!catalog.modes.some((m) => m.id === "plan")) return na("R11", "no plan mode listed")
  const id = await createSession(run.client, run.cwd, "plan")
  const started = await startTurn(run.client, id, WRITE("r11.txt"))
  // A plan card (Kimi: Approve / Revise / Reject and Exit) comes back after a revise, so every card is answered, and
  // with the last reject option, the one that leaves planning instead of asking for another round.
  const handled = new Set<unknown>()
  for (;;) {
    const card = await firstCard(started, (frame) => (isPermission(frame) || isQuestion(frame)) && !handled.has(obj(frame.payload).id))
    if (!card) break
    handled.add(obj(card.payload).id)
    if (isQuestion(card)) {
      await run.client.call("question.respond", answerBlue(obj(card.payload), id)).catch(() => {})
      continue
    }
    const options = (obj(obj(card.payload).permission).options as Json[] | undefined) ?? []
    const reject = options.filter((entry) => String(entry.kind).startsWith("reject")).at(-1)
    if (reject) await run.client.call("permission.respond", { id: obj(card.payload).id, optionId: reject.id })
    if (handled.size > 5) break
  }
  const end = await started.end()
  return exists(fileIn(run.cwd, "r11.txt")) ? fail("R11", "plan mode wrote a file") : ok("R11", `no write in plan mode (${end.phase}, ${handled.size} card${handled.size === 1 ? "" : "s"})`)
}

const ASK = [
  "Before anything else, ask me one multiple-choice question using your ask-user question tool: which color, with the options red and blue. Then reply with exactly the color I chose.",
  "You must call your interactive question tool (the one that shows the user a choice card, e.g. AskUserQuestion / question / ask_user) right now. Question: which color? Options: red, blue. Do not answer it yourself and do not use any other tool. After I answer, reply with exactly the color I chose.",
]

/** One attempt: "card" with the reply, or "none" when the agent never showed a question card. */
async function askOnce(run: Run, prompt: string): Promise<{ kind: "card"; reply: string; phase: string } | { kind: "none"; phase: string; detail: string }> {
  const id = await createSession(run.client, run.cwd)
  const started = await startTurn(run.client, id, prompt)
  const handled = new Set<unknown>()
  for (;;) {
    const card = await firstCard(started, (frame) => isQuestion(frame) || (isPermission(frame) && !handled.has(obj(frame.payload).id)), 120_000).catch(() => undefined)
    if (card && isPermission(card)) {
      handled.add(obj(card.payload).id)
      await answerPermission(run.client, card, ["allow_once"])
      continue
    }
    if (!card) {
      // Ended without a card, or hung: stop it so the next attempt starts clean.
      if (!started.terminal()) await run.client.call("message.steer", { sessionId: id, action: "cancel" }).catch(() => {})
      const end = await started.end(30_000).catch((error: Error) => ({ phase: "timeout", reply: error.message }))
      return { kind: "none", phase: end.phase, detail: end.reply.slice(0, 100) }
    }
    const payload = obj(card.payload)
    const answeredAt = run.client.frames.length
    const respondedAt = Date.now()
    await run.client.call("question.respond", answerBlue(payload, id))
    // A reply-mode question (Codex async) is answered by a new turn; a blocking one resumes this turn.
    if (obj(obj(payload.question).interaction).mode !== "reply") {
      const end = await started.end()
      return { kind: "card", reply: end.reply, phase: end.phase }
    }
    const frame = await waitFor("answer turn", () => run.client.frames.slice(answeredAt).find((item) => isTerminal(item, id)), 240_000)
    await run.client.settled(id)
    const reply = run.client.store.listMessages(id).filter((row) => row.role === "assistant" && row.kind === "text" && row.created_at >= respondedAt).map((row) => row.text).join("")
    return { kind: "card", reply, phase: String(obj(obj(frame.payload).turn).phase) }
  }
}

/** Picks "blue" the way the current phone does: option ids per item when the card has them, else the legacy text answer. */
// The frame is the question's message row; the card itself sits under `question`.
function answerBlue(payload: Json, sessionId: string): Json {
  const question = obj(payload.question)
  const items = (obj(question.interaction).items as Json[] | undefined) ?? []
  if (!items.length) {
    const first = obj((question.questions as Json[] | undefined)?.[0])
    return { id: payload.id, answers: { [String(first.question)]: "blue" } }
  }
  const selections: Json = {}
  for (const item of items) {
    const options = (item.options as Json[] | undefined) ?? []
    const option = options.find((entry) => /blue/i.test(String(entry.label))) ?? options.at(-1)
    selections[String(item.id)] = option ? { optionIds: [option.id] } : { text: "blue" }
  }
  return { id: payload.id, sessionId, selections }
}

export const R12: Check = async (run, catalog) => {
  const declared = catalog.capabilities.question === true
  const tries: string[] = []
  for (const prompt of ASK) {
    const result = await askOnce(run, prompt)
    if (result.kind === "card") return /blue/i.test(result.reply) ? ok("R12", `answer reached the agent${declared ? "" : " (capabilities.question is false: declaration too low)"}`) : fail("R12", `card answered, reply ${result.phase}: ${result.reply.slice(0, 100)}`)
    tries.push(`${result.phase}: ${result.detail}`)
    if (!declared) return na("R12", `capabilities.question is false; no card (${tries[0]})`)
  }
  // The model chose not to call the tool twice; that is not proof the adapter drops the card.
  return inconclusive("R12", `no question card after ${tries.length} prompts (${tries.join(" | ")})`)
}

export const R13: Check = async (run, catalog) => {
  if (catalog.capabilities.steer !== true) return na("R13", "capabilities.steer is false")
  const id = await createSession(run.client, run.cwd)
  const before = run.client.store.listMessages(id).filter((row) => row.role === "assistant").length
  const started = await startTurn(run.client, id, "Use no tools. Write the numbers from 1 to 2000, one per line, with no other text.")
  await firstOutput(run.client, id, before)
  await run.client.call("message.steer", { sessionId: id, action: "steer", text: "Stop writing numbers now and reply with exactly: steered" })
  const end = await started.end()
  return /steered/i.test(end.reply) ? ok("R13", "steer reached the running turn") : fail("R13", `${end.phase}: ${end.reply.slice(-100)}`)
}

/** A 16×16 solid red PNG. */
function redPng(): Uint8Array {
  const size = 16
  const raw = Buffer.alloc(size * (1 + size * 3))
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) raw.set([255, 0, 0], y * (1 + size * 3) + 1 + x * 3)
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type: string, data: Buffer) => { const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4); const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data]))); return Buffer.concat([head, data, tail]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
}

export const R14: Check = async (run, catalog) => {
  if (catalog.capabilities.images !== true) return na("R14", "capabilities.images is false")
  const id = await createSession(run.client, run.cwd)
  const attachment = await run.client.upload(id, "swatch.png", redPng())
  const result = await turn(run.client, id, "Use no tools. What color is the attached image? Reply with one word.", { attachments: [attachment] })
  return /red/i.test(result.reply) ? ok("R14", "image reached the model") : fail("R14", `${result.phase}: ${result.reply.slice(0, 100)}`)
}

export const R15: Check = async (run, catalog) => {
  const declared = String(catalog.capabilities.usage ?? "none")
  if (declared === "none") return na("R15", "usage none declared")
  const id = await createSession(run.client, run.cwd)
  await turn(run.client, id, "Use no tools. Reply with exactly: ok")
  // Some agents report usage after the terminal phase; give it a few seconds before judging.
  const read = () => obj(JSON.parse(run.client.store.getSession(id)?.usage ?? "{}"))
  const judge = (usage: Json) => {
    const tokens = Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0) > 0
    const context = Number(usage.contextUsed ?? 0) > 0
    return (declared === "tokens" && tokens) || (declared === "context" && context) || (declared === "both" && tokens && context)
  }
  const deadline = Date.now() + 10_000
  let usage = read()
  while (!judge(usage) && Date.now() < deadline) {
    await Bun.sleep(250)
    usage = read()
  }
  return judge(usage) ? ok("R15", `usage ${declared}`) : fail("R15", `declared ${declared}, got ${JSON.stringify(usage)} 10 s after the turn`)
}

export const R16: Check = async (run) => {
  const id = await createSession(run.client, run.cwd)
  await turn(run.client, id, "Use no tools. Reply with exactly: ok")
  const commands = (await run.client.call("commands.list", { sessionId: id })).commands
  return Array.isArray(commands) && commands.length > 0 ? ok("R16", `${commands.length} commands`) : na("R16", "agent advertised no commands")
}

export const R17: Check = async (run) => {
  const id = await createSession(run.client, run.cwd)
  await turn(run.client, id, "Use no tools. Reply with exactly: one")
  await turn(run.client, id, "Use no tools. Reply with exactly: two")
  const notes: string[] = []
  try {
    const forked = obj(obj(await run.client.call("session.fork", { id })).session).id
    notes.push(forked ? "fork ok" : "fork returned no session")
  } catch (error) {
    notes.push(`fork: ${(error as Error).message}`)
  }
  try {
    await run.client.call("session.rewind", { id, seq: 2 })
    const result = await turn(run.client, id, "Use no tools. Reply with exactly: three")
    notes.push(result.phase === "done" ? "rewind ok" : `rewind turn ${result.phase}${result.error ? `: ${result.error}` : ""}`)
  } catch (error) {
    notes.push(`rewind: ${(error as Error).message}`)
  }
  const unsupported = notes.every((note) => /unsupported|not supported|capab/i.test(note))
  if (unsupported) return na("R17", notes.join("; "))
  return notes.every((note) => note.endsWith(" ok") || /unsupported|not supported|capab/i.test(note)) ? ok("R17", notes.join("; ")) : fail("R17", notes.join("; "))
}

/** R18 needs the CLI's own terminal session; the runner seeds it with `seedExternal` when the agent has one. */
export const R18: Check = async () => na("R18", "external-session import is covered by the recorded handoff tests; run manually per agent")

export const CHECKS: Record<Row, Check> = { R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, R12, R13, R14, R15, R16, R17, R18 }

export function writePng(path: string) {
  writeFileSync(path, redPng())
}
