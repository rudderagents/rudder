import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { antigravitySchemaGrouper, elicitForm, formQuestions } from "./adapter/elicitation"
import { FAKE_SPEC } from "./adapter/fake"
import type { AdapterContext, AgentAdapter, AgentSpec, QuestionAnswers } from "./adapter/types"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { Store } from "./store"
import { scaled } from "./test-support/wait"

function payload(frame: Frame): Record<string, unknown> {
  return (frame.payload ?? {}) as Record<string, unknown>
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out waiting for predicate")
    await Bun.sleep(5)
  }
}

function harness(adapter: AgentAdapter) {
  const dir = mkdtempSync(join(tmpdir(), "rudder-skip-send-"))
  const store = new Store(":memory:")
  const events: Frame[] = []
  const service = new SessionService(store, adapter, (frame) => events.push(frame), { workspaceRoot: "/" })
  return { dir, store, events, service }
}

function singleOptionalForm() {
  return formQuestions("The agent has a question.", {
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "Choose a method",
        oneOf: [{ const: "1", title: "Option A" }, { const: "2", title: "Option B" }],
      },
      q1_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Choose a method",
      },
    },
  }, antigravitySchemaGrouper)!
}

function twoFieldOptionalForm() {
  return formQuestions("The agent has 2 questions.", {
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "First choice",
        oneOf: [{ const: "1", title: "A1" }, { const: "2", title: "A2" }],
      },
      q1_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: First choice",
      },
      q2: {
        type: "string",
        title: "Second choice",
        oneOf: [{ const: "1", title: "B1" }, { const: "2", title: "B2" }],
      },
      q2_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Second choice",
      },
    },
  }, antigravitySchemaGrouper)!
}

async function waitForAbort(signal: AbortSignal) {
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true })
  })
}

const NON_STEER_SPEC: AgentSpec = {
  ...FAKE_SPEC,
  id: "antigravity",
  label: "Antigravity",
  capabilities: { ...FAKE_SPEC.capabilities, images: true, steer: false },
}

const STEER_SPEC: AgentSpec = {
  ...FAKE_SPEC,
  id: "claude",
  label: "Claude",
  capabilities: { ...FAKE_SPEC.capabilities, images: true, steer: true },
}

describe("post-skip and blocking-question direct send", () => {
  test("non-steerable agent: skipping all fields then sending text + image stops the post-skip turn and sends directly", async () => {
    const seen: Array<{ text: string; imageCount: number; aborted: boolean }> = []
    const formOutcomes: Array<unknown> = []
    let releaseSecond = () => {}
    let firstAborted = false
    const adapter: AgentAdapter = {
      spec: NON_STEER_SPEC,
      reply: async (text, ctx) => {
        const entry = { text, imageCount: ctx.images?.length ?? 0, aborted: false }
        seen.push(entry)
        if (seen.length === 1) {
          const outcome = await elicitForm(singleOptionalForm(), ctx.askQuestion, ctx.signal)
          formOutcomes.push(outcome)
          // Simulate agent continuing to spin after receiving User Skipped.
          await waitForAbort(ctx.signal)
          entry.aborted = ctx.signal.aborted
          firstAborted = ctx.signal.aborted
          return
        }
        await new Promise<void>((resolve) => {
          releaseSecond = resolve
          ctx.signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    }
    const h = harness(adapter)
    const id = h.store.createSession({ agent: "antigravity", cwd: h.dir }).id
    await h.service.invoke("message.send", { sessionId: id, text: "start" }, "s1")
    await waitFor(() => h.events.some((f) => f.name === "question.asked"))
    const q = payload(h.events.find((f) => f.name === "question.asked")!)
    const resp = await h.service.invoke("question.respond", {
      sessionId: id,
      id: q.id,
      answerSpecVersion: 1,
      specSelections: { "field-0": { action: "omit" } },
    }, "q1")
    expect(resp.type).toBe("result")
    await waitFor(() => formOutcomes.length === 1)
    expect(formOutcomes[0]).toEqual({ action: "accept", content: {} })

    const uploaded = await h.service.uploadAttachment(id, "shot.jpg", new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]))
    const sent = await h.service.invoke("message.send", {
      sessionId: id,
      text: "use these screenshots",
      attachments: [uploaded.id],
      clientMessageId: "11111111-1111-4111-8111-111111111111",
    }, "s2")
    expect(sent.type).toBe("result")
    const result = sent.result as Record<string, unknown>
    expect(result.queued).toBeUndefined()
    expect(result.message).toBeDefined()
    expect(result.turn).toBeDefined()
    expect(firstAborted).toBe(true)
    const queuedFrames = h.events.filter((f) => f.name === "queue.upsert" && Array.isArray(payload(f).items) && (payload(f).items as unknown[]).length > 0)
    expect(queuedFrames).toHaveLength(0)
    await waitFor(() => seen.length === 2)
    expect(seen[1]).toMatchObject({ text: "use these screenshots", imageCount: 1 })
    releaseSecond()
  })

  test("multi-field form: skipping all enables direct send; answering one and skipping another still queues", async () => {
    const scenario = { partial: false }
    let releaseTurn = () => {}
    const adapter: AgentAdapter = {
      spec: NON_STEER_SPEC,
      reply: async (_text, ctx) => {
        if (!ctx.signal.aborted) {
          await elicitForm(twoFieldOptionalForm(), ctx.askQuestion, ctx.signal)
          await new Promise<void>((resolve) => {
            releaseTurn = resolve
            ctx.signal.addEventListener("abort", () => resolve(), { once: true })
          })
        }
      },
    }
    const h = harness(adapter)
    // Case 1: partial answer (answer field-0, skip field-1) -> stays queued.
    scenario.partial = true
    const id1 = h.store.createSession({ agent: "antigravity", cwd: h.dir }).id
    await h.service.invoke("message.send", { sessionId: id1, text: "start1" }, "m1")
    await waitFor(() => h.events.some((f) => f.name === "question.asked" && payload(f).sessionId === id1))
    const q1 = payload(h.events.find((f) => f.name === "question.asked" && payload(f).sessionId === id1)!)
    await h.service.invoke("question.respond", {
      sessionId: id1,
      id: q1.id,
      answerSpecVersion: 1,
      specSelections: { "field-0": { optionIds: ["option-0"] }, "field-1": { action: "omit" } },
    }, "qr1")
    const queuedReply = await h.service.invoke("message.send", { sessionId: id1, text: "follow up" }, "m2")
    expect((queuedReply.result as Record<string, unknown>).queued).toBeDefined()
    releaseTurn()

    // Case 2: skip all fields -> stops turn and sends directly.
    scenario.partial = false
    const id2 = h.store.createSession({ agent: "antigravity", cwd: h.dir }).id
    await h.service.invoke("message.send", { sessionId: id2, text: "start2" }, "m3")
    await waitFor(() => h.events.some((f) => f.name === "question.asked" && payload(f).sessionId === id2))
    const q2 = payload(h.events.find((f) => f.name === "question.asked" && payload(f).sessionId === id2)!)
    await h.service.invoke("question.respond", {
      sessionId: id2,
      id: q2.id,
      answerSpecVersion: 1,
      specSelections: { "field-0": { action: "omit" }, "field-1": { action: "omit" } },
    }, "qr2")
    const directReply = await h.service.invoke("message.send", {
      sessionId: id2,
      text: "override",
      clientMessageId: "22222222-2222-4222-8222-222222222222",
    }, "m4")
    const directResult = directReply.result as Record<string, unknown>
    expect(directResult.queued).toBeUndefined()
    expect(directResult.message).toBeDefined()
    releaseTurn()
  })

  test("skipping all fields without sending lets agent finish, and subsequent turn queues normally", async () => {
    const outcomes: unknown[] = []
    let turnCount = 0
    let releaseSecond = () => {}
    const adapter: AgentAdapter = {
      spec: NON_STEER_SPEC,
      reply: async (_text, ctx) => {
        turnCount += 1
        if (turnCount === 1) {
          outcomes.push(await elicitForm(singleOptionalForm(), ctx.askQuestion, ctx.signal))
          return
        }
        await new Promise<void>((resolve) => {
          releaseSecond = resolve
          ctx.signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    }
    const h = harness(adapter)
    const id = h.store.createSession({ agent: "antigravity", cwd: h.dir }).id
    await h.service.invoke("message.send", { sessionId: id, text: "turn1" }, "t1")
    await waitFor(() => h.events.some((f) => f.name === "question.asked"))
    const q = payload(h.events.find((f) => f.name === "question.asked")!)
    await h.service.invoke("question.respond", {
      sessionId: id,
      id: q.id,
      answerSpecVersion: 1,
      specSelections: { "field-0": { action: "omit" } },
    }, "qr")
    await waitFor(() => h.events.some((f) => f.name === "session.upsert" && payload(f).id === id && payload(f).status === "idle"))
    expect(outcomes).toEqual([{ action: "accept", content: {} }])

    await h.service.invoke("message.send", { sessionId: id, text: "turn2" }, "t2")
    await waitFor(() => turnCount === 2)
    const later = await h.service.invoke("message.send", { sessionId: id, text: "queued-in-turn2" }, "t3")
    expect((later.result as Record<string, unknown>).queued).toBeDefined()
    releaseSecond()
  })

  test("non-steerable agent with still-pending blocking question supersedes card and sends directly", async () => {
    const seen: string[] = []
    let firstAborted = false
    let releaseSecond = () => {}
    const adapter: AgentAdapter = {
      spec: NON_STEER_SPEC,
      reply: async (text, ctx) => {
        seen.push(text)
        if (seen.length === 1) {
          await elicitForm(singleOptionalForm(), ctx.askQuestion, ctx.signal)
          firstAborted = ctx.signal.aborted
          return
        }
        await new Promise<void>((resolve) => {
          releaseSecond = resolve
          ctx.signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    }
    const h = harness(adapter)
    const id = h.store.createSession({ agent: "antigravity", cwd: h.dir }).id
    await h.service.invoke("message.send", { sessionId: id, text: "ask" }, "a1")
    await waitFor(() => h.events.some((f) => f.name === "question.asked"))
    const sent = await h.service.invoke("message.send", {
      sessionId: id,
      text: "answer in prose",
      clientMessageId: "33333333-3333-4333-8333-333333333333",
    }, "a2")
    const result = sent.result as Record<string, unknown>
    expect(result.queued).toBeUndefined()
    expect(result.message).toBeDefined()
    const resolved = h.events.find((f) => f.name === "question.resolved")
    expect(resolved).toBeDefined()
    expect(payload(resolved!)).toMatchObject({ status: "cancelled", cancelReason: "superseded" })
    expect(firstAborted).toBe(true)
    await waitFor(() => seen.length === 2)
    expect(seen[1]).toBe("answer in prose")
    releaseSecond()
  })

  test("running background task prevents auto-stop after skip", async () => {
    let aborted = false
    let release = () => {}
    const adapter: AgentAdapter = {
      spec: NON_STEER_SPEC,
      reply: async (_text, ctx) => {
        ctx.emit({
          type: "background",
          open: 1,
          paused: false,
          tasks: [{ id: "bg-1", kind: "command", title: "sleep 60", status: "running", startedAt: Date.now() }],
        })
        await elicitForm(singleOptionalForm(), ctx.askQuestion, ctx.signal)
        await new Promise<void>((resolve) => {
          release = resolve
          ctx.signal.addEventListener("abort", () => {
            aborted = true
            resolve()
          }, { once: true })
        })
      },
    }
    const h = harness(adapter)
    const id = h.store.createSession({ agent: "antigravity", cwd: h.dir }).id
    await h.service.invoke("message.send", { sessionId: id, text: "bg-turn" }, "b1")
    await waitFor(() => h.events.some((f) => f.name === "question.asked"))
    const q = payload(h.events.find((f) => f.name === "question.asked")!)
    await h.service.invoke("question.respond", {
      sessionId: id,
      id: q.id,
      answerSpecVersion: 1,
      specSelections: { "field-0": { action: "omit" } },
    }, "bq")
    const sent = await h.service.invoke("message.send", { sessionId: id, text: "dont kill bg" }, "b2")
    expect((sent.result as Record<string, unknown>).queued).toBeDefined()
    expect(aborted).toBe(false)
    release()
  })

  test("invalid send after skip fails preflight without aborting the active post-skip turn", async () => {
    let aborted = false
    let release = () => {}
    const adapter: AgentAdapter = {
      spec: { ...NON_STEER_SPEC, id: "grok", label: "Grok" },
      reply: async (_text, ctx) => {
        await elicitForm(singleOptionalForm(), ctx.askQuestion, ctx.signal)
        await new Promise<void>((resolve) => {
          release = resolve
          ctx.signal.addEventListener("abort", () => {
            aborted = true
            resolve()
          }, { once: true })
        })
      },
    }
    const h = harness(adapter)
    const id = h.store.createSession({ agent: "grok", model: "grok-code-fast-1", cwd: h.dir }).id
    await h.service.invoke("message.send", { sessionId: id, text: "ask" }, "g1")
    await waitFor(() => h.events.some((f) => f.name === "question.asked"))
    const q = payload(h.events.find((f) => f.name === "question.asked")!)
    await h.service.invoke("question.respond", {
      sessionId: id,
      id: q.id,
      answerSpecVersion: 1,
      specSelections: { "field-0": { action: "omit" } },
    }, "gq")
    const uploaded = await h.service.uploadAttachment(id, "shot.jpg", new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]))
    const invalid = await h.service.invoke("message.send", {
      sessionId: id,
      text: "look",
      attachments: [uploaded.id],
      agentReportsImages: true,
    }, "g2")
    expect(invalid.error?.code).toBe("invalid")
    expect(aborted).toBe(false)
    release()
  })

  test("steerable agent steers immediately after all-fields-omitted skip", async () => {
    const steered: string[] = []
    let release = () => {}
    let askDone = false
    const adapter: AgentAdapter = {
      spec: STEER_SPEC,
      reply: async (_text: string, ctx: AdapterContext) => {
        await elicitForm(singleOptionalForm(), (req, sig): Promise<QuestionAnswers | null> => ctx.askQuestion(req, sig), ctx.signal)
        askDone = true
        await new Promise<void>((resolve) => {
          release = resolve
          ctx.signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
      steer: async (_sessionId, text) => {
        steered.push(text)
        return true
      },
    }
    const h = harness(adapter)
    const id = h.store.createSession({ agent: "claude", cwd: h.dir }).id
    await h.service.invoke("message.send", { sessionId: id, text: "start" }, "c1")
    await waitFor(() => h.events.some((f) => f.name === "question.asked"))
    const q = payload(h.events.find((f) => f.name === "question.asked")!)
    await h.service.invoke("question.respond", {
      sessionId: id,
      id: q.id,
      answerSpecVersion: 1,
      specSelections: { "field-0": { action: "omit" } },
    }, "cq")
    await waitFor(() => askDone)
    const sent = await h.service.invoke("message.send", { sessionId: id, text: "steer after skip" }, "c2")
    expect(sent.type).toBe("result")
    await waitFor(() => steered.length === 1)
    expect(steered).toEqual(["steer after skip"])
    release()
  })
})
