import { distinctTexts, elicitForm, FormValidationError, formQuestions } from "./elicitation"
import { flattenAnswers, isObject, type Json } from "./json"
import type { AdapterContext, PermissionOption, QuestionItem, QuestionRequest } from "./types"

export type UpstreamAttachContext = {
  agentId: string
  sessionId: string
  cwd: string
}

export type UpstreamAttachment = {
  /** Single MCP server config placed under `--mcp-config {"mcpServers":{[provider.id]: ...}}`. */
  claudeMcpServer?: Record<string, unknown>
  /** Single ACP `McpServer` entry appended to `session/new` / `session/load` / `session/resume` / `session/fork` `mcpServers`. */
  acpMcpServer?: Record<string, unknown>
  dispose(): Promise<void> | void
}

export type UpstreamToolCall = {
  name: string
  args: unknown
}

export type UpstreamToolResult = {
  ok: boolean
  outcome: "accepted" | "declined" | "cancelled" | "invalid"
  content?: unknown
}

export type UpstreamInteractionContext = Pick<AdapterContext, "askQuestion" | "askPermission">

/** Opt-in, zero-resource in-process slot for routing upstream structured interaction tools to Rudder cards. */
export type UpstreamInteractionProvider = {
  readonly id: string
  attach(ctx: UpstreamAttachContext): Promise<UpstreamAttachment> | UpstreamAttachment
  handleToolCall(call: UpstreamToolCall, ctx: UpstreamInteractionContext, signal: AbortSignal): Promise<UpstreamToolResult>
}

export const NOOP_UPSTREAM_INTERACTION_PROVIDER: UpstreamInteractionProvider = {
  id: "noop",
  attach() {
    return {
      dispose() {},
    }
  },
  async handleToolCall() {
    return { ok: false, outcome: "invalid" }
  },
}

const CONFIRM_OPTIONS: PermissionOption[] = [
  { id: "accept", label: "批准", kind: "allow_once" },
  { id: "decline", label: "拒绝", kind: "reject_once" },
]

const ABORTED = Symbol("aborted")

function awaitWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) {
    work.catch(() => {})
    return Promise.resolve(ABORTED)
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED)
    signal.addEventListener("abort", onAbort, { once: true })
    work
      .then(resolve, (error: unknown) => (signal.aborted ? resolve(ABORTED) : reject(error)))
      .finally(() => signal.removeEventListener("abort", onAbort))
  })
}

function parseStructuredQuestions(raw: unknown): QuestionItem[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const items: QuestionItem[] = []
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry.question !== "string" || entry.question.trim().length === 0) return undefined
    if (entry.header !== undefined && typeof entry.header !== "string") return undefined
    if (entry.nativeId !== undefined && typeof entry.nativeId !== "string") return undefined
    if (entry.multiSelect !== undefined && typeof entry.multiSelect !== "boolean") return undefined
    if (entry.allowsOther !== undefined && typeof entry.allowsOther !== "boolean") return undefined
    if (entry.options !== undefined && !Array.isArray(entry.options)) return undefined
    const options: QuestionItem["options"] = []
    for (const option of entry.options ?? []) {
      if (!isObject(option) || typeof option.label !== "string" || option.label.trim().length === 0) return undefined
      if (option.description !== undefined && typeof option.description !== "string") return undefined
      options.push({
        label: option.label,
        ...(option.description !== undefined ? { description: option.description } : {}),
      })
    }
    const allowsOther = typeof entry.allowsOther === "boolean" ? entry.allowsOther : true
    if (!allowsOther && options.length === 0) return undefined
    items.push({
      ...(typeof entry.nativeId === "string" && entry.nativeId ? { nativeId: entry.nativeId } : {}),
      question: entry.question,
      ...(entry.header !== undefined ? { header: entry.header } : {}),
      options,
      multiSelect: entry.multiSelect === true,
      allowsOther,
    })
  }
  distinctTexts(items)
  return items
}

function extractFormSchema(args: Json): { message: string; schema: Json } | undefined {
  if (args.mode !== undefined && args.mode !== "form") return undefined
  if (args.message !== undefined && typeof args.message !== "string") return undefined
  if (args.message === undefined && args.prompt !== undefined && typeof args.prompt !== "string") return undefined
  const message = typeof args.message === "string" ? args.message : typeof args.prompt === "string" ? args.prompt : ""
  const explicitSchema = args.requestedSchema ?? args.requested_schema ?? args.schema
  if (explicitSchema !== undefined) {
    if (!isObject(explicitSchema) || (explicitSchema.type !== "object" && !isObject(explicitSchema.properties))) {
      return undefined
    }
    return { message, schema: explicitSchema }
  }
  if (args.type === "object") {
    return { message, schema: args }
  }
  return undefined
}

/**
 * Routes an upstream structured interaction tool call through Rudder's standard `askQuestion` / `formQuestions`
 * (or `askPermission` for empty-schema confirmations), respecting `signal` and rejecting malformed payloads cleanly.
 */
export async function routeUpstreamInteraction(
  call: UpstreamToolCall,
  ctx: UpstreamInteractionContext,
  signal: AbortSignal,
): Promise<UpstreamToolResult> {
  if (signal.aborted) return { ok: false, outcome: "cancelled" }
  if (!isObject(call) || typeof call.name !== "string" || !call.name.trim() || !isObject(call.args)) {
    return { ok: false, outcome: "invalid" }
  }
  const args = call.args
  const hasQuestions = args.questions !== undefined
  const hasSchemaHint =
    args.requestedSchema !== undefined ||
    args.requested_schema !== undefined ||
    args.schema !== undefined ||
    args.type !== undefined
  if (hasQuestions && hasSchemaHint) {
    return { ok: false, outcome: "invalid" }
  }

  if (hasQuestions) {
    const questions = parseStructuredQuestions(args.questions)
    if (!questions) return { ok: false, outcome: "invalid" }
    try {
      const answers = await awaitWithAbort(ctx.askQuestion({ questions, origin: "rudder_mcp" }, signal), signal)
      if (answers === ABORTED || signal.aborted || !answers) return { ok: false, outcome: "cancelled" }
      return { ok: true, outcome: "accepted", content: { answers: flattenAnswers(answers) } }
    } catch (error) {
      if (signal.aborted) return { ok: false, outcome: "cancelled" }
      if (error instanceof FormValidationError) return { ok: false, outcome: "invalid" }
      return { ok: false, outcome: "declined" }
    }
  }

  const extracted = extractFormSchema(args)
  if (!extracted) return { ok: false, outcome: "invalid" }
  const form = formQuestions(extracted.message, extracted.schema)
  if (!form) return { ok: false, outcome: "invalid" }

  if (form.request.questions.length === 0) {
    const toolName = call.name.trim()
    try {
      const choice = await awaitWithAbort(
        ctx.askPermission(
          {
            tool: `mcp__${toolName}`,
            title: extracted.message.trim() || toolName,
            detail: "",
            kind: "other",
            options: CONFIRM_OPTIONS,
          },
          signal,
        ),
        signal,
      )
      if (choice === ABORTED || signal.aborted || choice === null) return { ok: false, outcome: "cancelled" }
      return choice === "accept" ? { ok: true, outcome: "accepted", content: {} } : { ok: false, outcome: "declined" }
    } catch {
      return signal.aborted ? { ok: false, outcome: "cancelled" } : { ok: false, outcome: "declined" }
    }
  }

  const askWithOrigin = async (request: QuestionRequest, askSignal?: AbortSignal) => {
    const effectiveSignal = askSignal ?? signal
    const result = await awaitWithAbort(ctx.askQuestion({ ...request, origin: "rudder_mcp" }, effectiveSignal), effectiveSignal)
    return result === ABORTED ? null : result
  }

  try {
    const outcome = await elicitForm(form, askWithOrigin, signal)
    if (signal.aborted || outcome.action === "cancel") return { ok: false, outcome: "cancelled" }
    return { ok: true, outcome: "accepted", content: outcome.content }
  } catch (error) {
    if (signal.aborted) return { ok: false, outcome: "cancelled" }
    if (error instanceof FormValidationError) return { ok: false, outcome: "invalid" }
    return { ok: false, outcome: "declined" }
  }
}
