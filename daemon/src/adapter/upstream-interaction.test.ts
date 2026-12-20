import { describe, expect, test } from "bun:test"
import { FORM_CONTENT, type PermissionRequest, type QuestionRequest } from "./types"
import {
  NOOP_UPSTREAM_INTERACTION_PROVIDER,
  routeUpstreamInteraction,
  type UpstreamInteractionContext,
} from "./upstream-interaction"

function makeContext(overrides: Partial<UpstreamInteractionContext> = {}): {
  ctx: UpstreamInteractionContext
  questions: QuestionRequest[]
  permissions: PermissionRequest[]
} {
  const questions: QuestionRequest[] = []
  const permissions: PermissionRequest[] = []
  const ctx: UpstreamInteractionContext = {
    askQuestion: async (request, withdraw) => {
      questions.push(request)
      if (overrides.askQuestion) return overrides.askQuestion(request, withdraw)
      return null
    },
    askPermission: async (request, withdraw) => {
      permissions.push(request)
      if (overrides.askPermission) return overrides.askPermission(request, withdraw)
      return null
    },
  }
  return { ctx, questions, permissions }
}

describe("UpstreamInteractionProvider contract", () => {
  test("NOOP provider attaches nothing and never mutates launch configs", async () => {
    const launchConfig = { mcpServers: {}, flags: ["--permission-prompt-tool", "stdio"] }
    const snapshot = structuredClone(launchConfig)
    const attachCtx = Object.freeze({
      agentId: "claude",
      sessionId: "sess-1",
      cwd: "/tmp/ws",
    })
    const attachment = await NOOP_UPSTREAM_INTERACTION_PROVIDER.attach(attachCtx)
    expect(attachment.claudeMcpServer).toBeUndefined()
    expect(attachment.acpMcpServer).toBeUndefined()
    expect(launchConfig).toEqual(snapshot)
    await attachment.dispose()

    const { ctx, questions, permissions } = makeContext({
      askQuestion: async () => ({ q: "a" }),
      askPermission: async () => "allow",
    })
    const controller = new AbortController()
    const result = await NOOP_UPSTREAM_INTERACTION_PROVIDER.handleToolCall(
      { name: "ask_user", args: { questions: [{ question: "Continue?", options: [{ label: "Yes" }] }] } },
      ctx,
      controller.signal,
    )
    expect(result).toEqual({ ok: false, outcome: "invalid" })
    expect(questions).toEqual([])
    expect(permissions).toEqual([])
  })

  test("routeUpstreamInteraction maps structured question and MCP schema to askQuestion and returns accepted answers", async () => {
    const { ctx: qCtx, questions: askedQuestions } = makeContext({
      askQuestion: async (request) => ({
        [request.questions[0]!.question]: "Blue",
        [request.questions[1]!.question]: ["Cheese", "Mushroom"],
      }),
    })
    const controller = new AbortController()
    const qResult = await routeUpstreamInteraction(
      {
        name: "ask_user_question",
        args: {
          questions: [
            {
              nativeId: "q-color",
              header: "Color",
              question: "Which color?",
              options: [{ label: "Red", description: "Warm" }, { label: "Blue" }],
              multiSelect: false,
              allowsOther: false,
            },
            {
              header: "Toppings",
              question: "Which toppings?",
              options: [{ label: "Cheese" }, { label: "Mushroom" }],
              multiSelect: true,
            },
          ],
        },
      },
      qCtx,
      controller.signal,
    )
    expect(qResult).toEqual({
      ok: true,
      outcome: "accepted",
      content: {
        answers: {
          "Which color?": "Blue",
          "Which toppings?": "Cheese, Mushroom",
        },
      },
    })
    expect(askedQuestions).toHaveLength(1)
    expect(askedQuestions[0]!.origin).toBe("rudder_mcp")
    expect(askedQuestions[0]!.questions[0]).toMatchObject({
      nativeId: "q-color",
      header: "Color",
      question: "Which color?",
      allowsOther: false,
      multiSelect: false,
    })

    const { ctx: formCtx, questions: formQuestions } = makeContext({
      askQuestion: async (request) => {
        const [branch, count] = request.questions.map((item) => item.question)
        return {
          [branch!]: "main",
          [count!]: "Leave blank (use default)",
        }
      },
    })
    const formResult = await routeUpstreamInteraction(
      {
        name: "elicit_form",
        args: {
          message: "Pick release options",
          requestedSchema: {
            type: "object",
            properties: {
              branch: { type: "string", title: "Branch", enum: ["main", "dev"] },
              count: { type: "integer", title: "Count", default: 2 },
            },
            required: ["branch"],
          },
        },
      },
      formCtx,
      controller.signal,
    )
    expect(formResult).toEqual({
      ok: true,
      outcome: "accepted",
      content: { branch: "main", count: 2 },
    })
    expect(formQuestions).toHaveLength(1)
    expect(formQuestions[0]!.origin).toBe("rudder_mcp")
    expect(formQuestions[0]!.form?.spec.kind).toBe("form")

    const { ctx: specCtx } = makeContext({
      askQuestion: async () => ({ [FORM_CONTENT]: { branch: "dev", count: 5 } }),
    })
    const specResult = await routeUpstreamInteraction(
      {
        name: "elicit_form_direct",
        args: {
          type: "object",
          properties: {
            branch: { type: "string", title: "Branch", enum: ["main", "dev"] },
            count: { type: "integer", title: "Count", default: 2 },
          },
          required: ["branch"],
        },
      },
      specCtx,
      controller.signal,
    )
    expect(specResult).toEqual({
      ok: true,
      outcome: "accepted",
      content: { branch: "dev", count: 5 },
    })
  })

  test("routeUpstreamInteraction routes empty-schema MCP confirmation to askPermission", async () => {
    const accepted = makeContext({ askPermission: async () => "accept" })
    const acceptResult = await routeUpstreamInteraction(
      {
        name: "confirm_deploy",
        args: {
          message: "Deploy now?",
          requestedSchema: { type: "object", properties: {} },
        },
      },
      accepted.ctx,
      new AbortController().signal,
    )
    expect(acceptResult).toEqual({ ok: true, outcome: "accepted", content: {} })
    expect(accepted.permissions).toHaveLength(1)
    expect(accepted.permissions[0]).toMatchObject({
      tool: "mcp__confirm_deploy",
      title: "Deploy now?",
      kind: "other",
    })

    const declined = makeContext({ askPermission: async () => "decline" })
    const declineResult = await routeUpstreamInteraction(
      {
        name: "confirm_deploy",
        args: { message: "Deploy now?", schema: { type: "object", properties: {} } },
      },
      declined.ctx,
      new AbortController().signal,
    )
    expect(declineResult).toEqual({ ok: false, outcome: "declined" })

    const cancelled = makeContext({ askPermission: async () => null })
    const cancelResult = await routeUpstreamInteraction(
      {
        name: "confirm_deploy",
        args: { message: "Deploy now?", schema: { type: "object", properties: {} } },
      },
      cancelled.ctx,
      new AbortController().signal,
    )
    expect(cancelResult).toEqual({ ok: false, outcome: "cancelled" })
  })

  test("aborts cleanly on withdraw/turn AbortSignal without hanging or leaking listeners", async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const { ctx: idleCtx, questions, permissions } = makeContext({
      askQuestion: async () => ({ q: "late" }),
    })
    expect(
      await routeUpstreamInteraction(
        { name: "ask_user", args: { questions: [{ question: "Proceed?" }] } },
        idleCtx,
        preAborted.signal,
      ),
    ).toEqual({ ok: false, outcome: "cancelled" })
    expect(questions).toEqual([])
    expect(permissions).toEqual([])

    const hangingQuestion = makeContext({
      askQuestion: () => new Promise(() => {}),
    })
    const qController = new AbortController()
    const qPending = routeUpstreamInteraction(
      { name: "ask_user", args: { questions: [{ question: "Wait?" }] } },
      hangingQuestion.ctx,
      qController.signal,
    )
    await Bun.sleep(10)
    qController.abort()
    expect(await qPending).toEqual({ ok: false, outcome: "cancelled" })

    const hangingForm = makeContext({
      askQuestion: () => new Promise(() => {}),
    })
    const fController = new AbortController()
    const fPending = routeUpstreamInteraction(
      {
        name: "elicit_form",
        args: {
          message: "Pick",
          requestedSchema: { type: "object", properties: { name: { type: "string" } } },
        },
      },
      hangingForm.ctx,
      fController.signal,
    )
    await Bun.sleep(10)
    fController.abort()
    expect(await fPending).toEqual({ ok: false, outcome: "cancelled" })

    const hangingPermission = makeContext({
      askPermission: () => new Promise(() => {}),
    })
    const pController = new AbortController()
    const pPending = routeUpstreamInteraction(
      {
        name: "confirm_action",
        args: { message: "Confirm?", requestedSchema: { type: "object", properties: {} } },
      },
      hangingPermission.ctx,
      pController.signal,
    )
    await Bun.sleep(10)
    pController.abort()
    expect(await pPending).toEqual({ ok: false, outcome: "cancelled" })

    // Listener cleanup check when completing normally.
    let activeListeners = 0
    const trackedSignal = new AbortController().signal
    const originalAdd = trackedSignal.addEventListener.bind(trackedSignal)
    const originalRemove = trackedSignal.removeEventListener.bind(trackedSignal)
    trackedSignal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      if (args[0] === "abort") activeListeners += 1
      return originalAdd(...args)
    }) as typeof trackedSignal.addEventListener
    trackedSignal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
      if (args[0] === "abort") activeListeners -= 1
      return originalRemove(...args)
    }) as typeof trackedSignal.removeEventListener

    const normal = makeContext({
      askQuestion: async (req) => ({ [req.questions[0]!.question]: "Yes" }),
    })
    const normalRes = await routeUpstreamInteraction(
      { name: "ask_user", args: { questions: [{ question: "Ok?", options: [{ label: "Yes" }] }] } },
      normal.ctx,
      trackedSignal,
    )
    expect(normalRes.outcome).toBe("accepted")
    expect(activeListeners).toBe(0)
  })

  test("rejects malformed args with outcome: invalid without throwing unhandled", async () => {
    const { ctx, questions, permissions } = makeContext({
      askQuestion: async () => ({ q: "a" }),
      askPermission: async () => "accept",
    })
    const signal = new AbortController().signal
    const badCalls = [
      { name: "", args: { questions: [{ question: "Q?" }] } },
      { name: "   ", args: { questions: [{ question: "Q?" }] } },
      { name: "ask_user", args: null },
      { name: "ask_user", args: "bad" },
      { name: "ask_user", args: [] },
      { name: "ask_user", args: {} },
      { name: "ask_user", args: { questions: [] } },
      { name: "ask_user", args: { questions: "not-array" } },
      { name: "ask_user", args: { questions: [{ question: "" }] } },
      { name: "ask_user", args: { questions: [{ question: "Pick", options: "bad" }] } },
      { name: "ask_user", args: { questions: [{ question: "Pick", options: [{ description: "no label" }] }] } },
      { name: "ask_user", args: { questions: [{ question: "Pick", options: [], allowsOther: false }] } },
      { name: "ask_user", args: { questions: [{ question: "Pick" }], requestedSchema: { type: "object", properties: {} } } },
      { name: "elicit", args: { mode: "url", url: "https://example.com" } },
      { name: "elicit", args: { message: 123, requestedSchema: { type: "object", properties: {} } } },
      { name: "elicit", args: { requestedSchema: { foo: "bar" } } },
      { name: "elicit", args: { requestedSchema: { type: "string" } } },
      { name: "elicit", args: { requestedSchema: { type: "object", properties: { nested: { type: "object" } } } } },
      { name: "elicit", args: { requestedSchema: { type: "object", properties: { a: { type: "string" } }, required: ["missing"] } } },
    ]
    for (const call of badCalls) {
      const result = await routeUpstreamInteraction(call, ctx, signal)
      expect(result).toEqual({ ok: false, outcome: "invalid" })
    }
    expect(questions).toEqual([])
    expect(permissions).toEqual([])
  })
})
