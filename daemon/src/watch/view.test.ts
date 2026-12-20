import { expect, test } from "bun:test"
import { FAKE_PERMISSION_OPTIONS } from "../adapter/fake"
import type { QuestionAnswerSpec } from "../adapter/types"
import type { ReplyCard } from "../cards/reply-card"
import { CODE_MARKER, DONE_WINDOW_MS, foldReply, homeItems, isWatchInteractiveForm, protocolReplyCardQuestion, REPLY_MAX_CHARS, WATCH_TEXT_MAX, watchPermission, watchQuestion, watchReplyCard } from "./view"

test("home: needs-you first, then running, then at most three recent done; archived and stale done left out", () => {
  const now = 10 * DONE_WINDOW_MS
  const row = (id: string, status: "idle" | "running" | "waiting", pending: "permission" | "question" | null, activeAt: number, archived = false) =>
    ({ id, title: id, status, archived, pending, updatedAt: activeAt, activeAt })
  const items = homeItems([
    row("d1", "idle", null, now - 1), row("r1", "running", null, now - 5), row("q1", "waiting", "question", now - 9),
    row("p1", "waiting", "permission", now - 2), row("old", "idle", null, now - DONE_WINDOW_MS - 1), row("arch", "running", null, now, true),
    ...Array.from({ length: 6 }, (_, i) => row(`d${i + 2}`, "idle", null, now - 10 - i)),
  ], "Studio", now)
  expect(items.map((item) => item.sessionId)).toEqual(["p1", "q1", "r1", "d1", "d2", "d3"])
  expect(items[0]).toMatchObject({ state: "needsYou", needs: "permission", machine: "Studio" })
  expect(items[2]).not.toHaveProperty("needs")
})

test("foldReply folds fenced blocks into markers and keeps the tail of a long reply", () => {
  const folded = foldReply("Done.\n```ts\na\nb\nc\n```\nTests pass.")
  expect(folded).toEqual({ text: `Done.\n${CODE_MARKER}3\nTests pass.`, truncated: false, codeBlocks: 1 })
  const long = foldReply(`${"x".repeat(5000)}\n\nFinal paragraph.`)
  expect(long.truncated).toBe(true)
  expect(long.text.endsWith("Final paragraph.")).toBe(true)
  expect(long.text.length).toBeLessThanOrEqual(REPLY_MAX_CHARS)
})

test("watchPermission drops always options and diffs, keeps a file summary", () => {
  const view = watchPermission({ id: "p", tool: "Edit", title: "Edit", detail: "a.ts", status: "pending", options: FAKE_PERMISSION_OPTIONS,
    diffs: [{ path: "a.ts", patch: "@@\n-old\n+new\n+more" }, { path: "a.ts", patch: "+x" }] }, "modifies")
  expect(view.options?.map((option) => option.kind)).toEqual(["allow_once", "reject_once"])
  expect(view).not.toHaveProperty("diffs")
  expect(view.fileChanges).toEqual({ files: ["a.ts"], added: 3, removed: 1 })
  expect(view.risk).toBe("modifies")
})

test("watchPermission counts lines from oldText/newText when there is no patch", () => {
  const view = watchPermission({ id: "p", tool: "Edit", title: "Edit", detail: "b.ts", status: "pending",
    diffs: [{ path: "b.ts", oldText: "a\nb\nc", newText: "a\nB\nc\nd" }, { path: "c.ts", newText: "x\ny" }] }, "modifies")
  expect(view.fileChanges).toEqual({ files: ["b.ts", "c.ts"], added: 4, removed: 1 })
})

test("foldReply folds an unterminated fence to the end", () => {
  expect(foldReply("Hi\n```\na\nb")).toEqual({ text: `Hi\n${CODE_MARKER}2`, truncated: false, codeBlocks: 1 })
})

test("home: a session with no pending request has no needs and idle reads as done", () => {
  const now = 1000
  const [item] = homeItems([{ id: "s", title: "s", status: "idle", archived: false, pending: null, updatedAt: now, activeAt: now }], "M", now)
  expect(item).toMatchObject({ state: "done" })
  expect(item).not.toHaveProperty("needs")
})

test("watchPermission cuts a long title and detail and says so", () => {
  const long = "y".repeat(10_000)
  const view = watchPermission({ id: "p", tool: "Bash", title: long, detail: long, status: "pending", options: FAKE_PERMISSION_OPTIONS }, "modifies")
  expect(view.truncated).toBe(true)
  expect(view.title.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
  expect(view.detail.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
  expect(view.options?.map((option) => option.id)).toEqual(["allow_once", "reject_once"])
  const short = watchPermission({ id: "p", tool: "Bash", title: "Run", detail: "ls", status: "pending" }, "normal")
  expect(short).not.toHaveProperty("truncated")
})

test("watchQuestion cuts prompt, question and option text but keeps every id", () => {
  const long = "z".repeat(10_000)
  const item = { question: long, header: long, options: [{ label: long, description: long }, { label: "B" }], multiSelect: false, allowsOther: false }
  const view = watchQuestion({
    id: "q",
    prompt: long,
    options: [long, "B"],
    status: "pending",
    questions: [item],
    interaction: { mode: "blocking", items: [{ ...item, id: "i1", options: [{ label: long, description: long, id: "o1" }, { label: "B", id: "o2" }] }] },
  })
  expect(view.truncated).toBe(true)
  const lengths = [
    view.prompt, ...view.options, view.questions![0]!.question, view.questions![0]!.header!, view.questions![0]!.options[0]!.label,
    view.questions![0]!.options[0]!.description!, view.interaction!.items[0]!.question, view.interaction!.items[0]!.options[0]!.label,
  ].map((text) => text.length)
  for (const length of lengths) expect(length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
  expect(view.interaction!.items[0]!.id).toBe("i1")
  expect(view.interaction!.items[0]!.options.map((option) => option.id)).toEqual(["o1", "o2"])
  expect(view.options[1]).toBe("B")
  expect(watchQuestion({ id: "q", prompt: "Pick", options: ["A"], status: "pending" })).not.toHaveProperty("truncated")
})

test("home: only running rows carry startedAt, the turn start, not the last output", () => {
  const now = 100_000
  const rows = [
    { id: "r", title: "r", status: "running" as const, archived: false, pending: null, updatedAt: now - 1_000, activeAt: now - 252_000 },
    { id: "p", title: "p", status: "waiting" as const, archived: false, pending: "permission" as const, updatedAt: now, activeAt: now - 5_000 },
    { id: "d", title: "d", status: "idle" as const, archived: false, pending: null, updatedAt: now, activeAt: now - 9_000 },
  ]
  const items = homeItems(rows, "M", now)
  expect(items.find((item) => item.sessionId === "r")).toMatchObject({ state: "running", startedAt: now - 252_000, updatedAt: now - 1_000 })
  expect(items.find((item) => item.sessionId === "p")).not.toHaveProperty("startedAt")
  expect(items.find((item) => item.sessionId === "d")).not.toHaveProperty("startedAt")
})

test("watchQuestion keeps pure-choice answerSpec interactive and clips text with TextCutter", () => {
  const long = "a".repeat(10_000)
  const spec: QuestionAnswerSpec = {
    version: 1,
    kind: "form",
    items: [
      {
        id: "field-0",
        question: long,
        header: long,
        multiSelect: false,
        allowsOther: false,
        input: "choice",
        canOmit: false,
        hasDefault: false,
        options: [
          { id: "option-0", label: long, description: long },
          { id: "option-1", label: "B" },
        ],
      },
    ],
  }
  expect(isWatchInteractiveForm(spec)).toBe(true)
  expect(isWatchInteractiveForm({
    version: 1,
    kind: "questions",
    intro: "Note",
    items: [{ ...spec.items[0]!, input: "text", canOmit: true, hasDefault: true }],
  })).toBe(true)

  const view = watchQuestion({ id: "q", prompt: "Pick", options: ["A", "B"], status: "pending", answerSpec: spec })
  expect(view).not.toHaveProperty("phoneOnly")
  expect(view.truncated).toBe(true)
  const item = view.answerSpec!.items[0]!
  for (const text of [item.question, item.header!, item.options[0]!.label, item.options[0]!.description!]) {
    expect(text.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
    expect(text.endsWith("…")).toBe(true)
  }
  expect(item.id).toBe("field-0")
  expect(item.options.map((option) => option.id)).toEqual(["option-0", "option-1"])
  expect(item.options[1]!.label).toBe("B")

  const shortSpec: QuestionAnswerSpec = {
    version: 1,
    kind: "form",
    items: [{ ...spec.items[0]!, question: "Pick", header: "Color", options: [{ id: "option-0", label: "Red" }] }],
  }
  const shortView = watchQuestion({ id: "q", prompt: "Pick", options: ["Red"], status: "pending", answerSpec: shortSpec })
  expect(shortView).not.toHaveProperty("phoneOnly")
  expect(shortView).not.toHaveProperty("truncated")
})

test("watchQuestion marks forms with intro, canOmit, hasDefault, or text/number/integer as phoneOnly: true", () => {
  const baseItem = {
    id: "field-0",
    question: "Color",
    header: "Color",
    multiSelect: false,
    allowsOther: false,
    input: "choice" as const,
    canOmit: false,
    hasDefault: false,
    options: [{ id: "option-0", label: "Red" }],
  }
  const long = "b".repeat(10_000)
  const nonInteractive: QuestionAnswerSpec[] = [
    { version: 1, kind: "form", intro: "Pick carefully", items: [baseItem] },
    { version: 1, kind: "form", items: [{ ...baseItem, canOmit: true }] },
    { version: 1, kind: "form", items: [{ ...baseItem, hasDefault: true }] },
    { version: 1, kind: "form", items: [{ ...baseItem, input: "text", options: [] }] },
    { version: 1, kind: "form", items: [{ ...baseItem, input: "number", options: [] }] },
    { version: 1, kind: "form", items: [{ ...baseItem, input: "integer", options: [] }] },
    { version: 1, kind: "form", items: [baseItem, { ...baseItem, id: "field-1", canOmit: true }] },
  ]
  for (const spec of nonInteractive) {
    expect(isWatchInteractiveForm(spec)).toBe(false)
    const view = watchQuestion({ id: "q", prompt: "Color", options: [], status: "pending", answerSpec: spec })
    expect(view.phoneOnly).toBe(true)
    expect(view).not.toHaveProperty("truncated")
  }

  const longIntroView = watchQuestion({
    id: "q",
    prompt: "Color",
    options: ["Red"],
    status: "pending",
    answerSpec: { version: 1, kind: "form", intro: long, items: [baseItem] },
  })
  expect(longIntroView.phoneOnly).toBe(true)
  expect(longIntroView.truncated).toBe(true)
  expect(longIntroView.answerSpec!.intro!.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
  expect(longIntroView.answerSpec!.intro!.endsWith("…")).toBe(true)
})

test("homeItems promotes pending protocol replyCard to needsYou and marks inferred pending replyCard with hasChoices on done", () => {
  const now = 10 * DONE_WINDOW_MS
  const items = homeItems([
    { id: "s-proto", title: "Proto", status: "running", archived: false, pending: null, pendingProtocolQuestion: true, updatedAt: now - 10, activeAt: now - 10 },
    { id: "s-choice", title: "DoneChoice", status: "idle", archived: false, pending: null, hasInferredChoices: true, updatedAt: now - 5, activeAt: now - 5 },
    { id: "s-run", title: "Running", status: "running", archived: false, pending: null, hasInferredChoices: true, updatedAt: now - 1, activeAt: now - 1 },
  ], "Studio", now)
  expect(items.map((item) => item.sessionId)).toEqual(["s-proto", "s-run", "s-choice"])
  expect(items[0]).toMatchObject({ state: "needsYou", needs: "question" })
  expect(items[0]).not.toHaveProperty("hasChoices")
  expect(items[1]).toMatchObject({ state: "running" })
  expect(items[1]).not.toHaveProperty("hasChoices")
  expect(items[2]).toMatchObject({ state: "done", hasChoices: true })
})

test("watchReplyCard truncates long option labels via TextCutter while preserving ids and sendText", () => {
  const long = "z".repeat(10_000)
  const card: ReplyCard = {
    version: 1,
    id: "card-1",
    origin: "inferred",
    kind: "choice",
    status: "pending",
    items: [
      {
        id: "item-1",
        question: long,
        options: [
          { id: "opt-1", label: long, detail: long, recommended: true, sendText: "Full sendText preserved beyond cap" },
        ],
      },
    ],
    answerTexts: { "item-1": long },
  }
  const view = watchReplyCard(card)
  expect(view.truncated).toBe(true)
  expect(view.items[0]!.question!.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
  expect(view.items[0]!.options[0]!.id).toBe("opt-1")
  expect(view.items[0]!.options[0]!.recommended).toBe(true)
  expect(view.items[0]!.options[0]!.label.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
  expect(view.items[0]!.options[0]!.label.endsWith("…")).toBe(true)
  expect(view.items[0]!.options[0]!.detail!.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
  expect(view.items[0]!.options[0]!.sendText).toBe("Full sendText preserved beyond cap")
  expect(view.answerTexts!["item-1"]!.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)

  const protoQuestion = protocolReplyCardQuestion({
    version: 1,
    id: "proto-q",
    origin: "protocol",
    kind: "question",
    status: "pending",
    items: [{ id: "1", question: "Continue?", options: [{ id: "1", label: "Yes" }, { id: "2", label: "No" }] }],
  })
  expect(protoQuestion.prompt).toBe("Continue?")
  expect(protoQuestion.interaction?.mode).toBe("reply")
  expect(protoQuestion.interaction?.items).toHaveLength(1)
})
