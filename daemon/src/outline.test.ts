import { describe, expect, test } from "bun:test"
import { createFakeAdapter } from "./adapter/fake"
import { SessionService } from "./session-service"
import {
  CARD_PAGE_MAX_BYTES,
  CARD_PAGE_MAX_ROWS,
  countVisibleCards,
  messageOutline,
  messagePublic,
  OUTLINE_MAX_BYTES,
  OUTLINE_MAX_MESSAGES,
  outlineTranscript,
  readOutlineMessages,
  readOutlineMessagesCardAware,
  Store,
  type MessageRow,
} from "./store"

function row(overrides: Partial<MessageRow> & Pick<MessageRow, "seq" | "kind" | "text">): MessageRow {
  return {
    id: `m${overrides.seq}`,
    session_id: "s",
    role: "assistant",
    payload: null,
    created_at: overrides.seq,
    ...overrides,
  }
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

describe("messageOutline", () => {
  test("keeps the fields a fold summary reads and drops the heavy ones", () => {
    const tool = row({
      seq: 1,
      kind: "tool",
      role: "assistant",
      text: "bash: run",
      payload: JSON.stringify({
        id: "t1",
        tool: "bash",
        title: "run",
        detail: `d${"😀".repeat(200)}`,
        status: "failed",
        kind: "edit",
        output: "no such file\nrest",
        outputTruncated: true,
        exitCode: 1,
        diffs: [{ path: "src/a.ts", patch: "+line", oldText: "a", newText: "b", truncated: true }],
      }),
    })
    const outlined = messageOutline(tool, 99)
    expect(outlined.trimmed).toBe(true)
    const exactFullBytes = bytes(messagePublic(tool))
    expect(outlined.fullBytes).toBeGreaterThan(0)
    expect(Math.abs((outlined.fullBytes ?? 0) - exactFullBytes)).toBeLessThanOrEqual(64)
    expect(outlined.tool).toMatchObject({
      id: "t1",
      tool: "bash",
      title: "run",
      status: "failed",
      kind: "edit",
      exitCode: 1,
      error: "no such file",
      diffs: [{ path: "src/a.ts" }],
    })
    expect(Array.from(outlined.tool?.detail ?? "")).toHaveLength(200)
    expect(outlined.tool).not.toHaveProperty("output")
    expect(outlined.tool).not.toHaveProperty("outputTruncated")
    expect(outlined.tool?.diffs?.[0]).not.toHaveProperty("patch")

    const thought = row({
      seq: 2,
      kind: "reasoning",
      text: "想".repeat(100),
      payload: JSON.stringify({ startedAt: 1_000, endedAt: 11_500 }),
    })
    const lightThought = messageOutline(thought, 99)
    expect(lightThought.reasoning).toEqual({ startedAt: 1_000, endedAt: 11_500 })
    expect(lightThought.text).toBe("想".repeat(80))
    expect(lightThought.trimmed).toBe(true)

    const short = row({ seq: 3, kind: "reasoning", text: "短", payload: JSON.stringify({ startedAt: 1, endedAt: 2 }) })
    expect(messageOutline(short, 99)).toEqual(messagePublic(short))

    const live = row({
      seq: 100,
      kind: "tool",
      text: "bash: run",
      payload: JSON.stringify({ id: "t100", tool: "bash", title: "run", detail: "now", status: "running", output: "x".repeat(3000) }),
    })
    expect(messageOutline(live, 99)).toEqual(messagePublic(live))
  })

  test("a reply, an approval, a question, a plan, an error and an image stay whole", () => {
    const samples = [
      row({ seq: 1, kind: "text", role: "user", text: "hello" }),
      row({ seq: 2, kind: "text", text: "y".repeat(30_000) }),
      row({
        seq: 3,
        kind: "permission",
        text: "Bash: Run",
        payload: JSON.stringify({ id: "p", tool: "Bash", title: "Run", detail: "ls", status: "allowed" }),
      }),
      row({
        seq: 4,
        kind: "question",
        text: "Go?",
        payload: JSON.stringify({ id: "q", prompt: "Go?", options: ["是"], status: "answered", answer: "是" }),
      }),
      row({
        seq: 5,
        kind: "plan",
        text: "[x] step",
        payload: JSON.stringify({ entries: [{ status: "completed", content: "step" }] }),
      }),
      row({ seq: 6, kind: "error", text: "Error: boom" }),
      row({
        seq: 7,
        kind: "image",
        text: "",
        payload: JSON.stringify({ id: "img", name: "a.png", bytes: 10, mediaType: "image/png", width: 1, height: 1 }),
      }),
    ]
    for (const sample of samples) expect(messageOutline(sample, 99)).toEqual(messagePublic(sample))
  })

  test("the byte cap keeps the newest segment and the live turn", () => {
    const history = Array.from({ length: 80 }, (_, index) => row({ seq: index + 1, kind: "text", text: "y".repeat(30_000) }))
    const prompt = row({ seq: 81, kind: "text", role: "user", text: "hi" })
    const fitted = outlineTranscript([...history, prompt], 81)
    expect(bytes(fitted)).toBeLessThanOrEqual(OUTLINE_MAX_BYTES)
    expect(fitted.at(-1)?.id).toBe("m81")
    expect(fitted.length).toBeLessThan(81)
    expect(fitted[0]!.seq).toBeGreaterThan(1)
    const all = [...history, prompt].map((item) => messageOutline(item, 81))
    const dropped = all.slice(all.length - fitted.length - 1)
    expect(bytes(dropped)).toBeGreaterThan(OUTLINE_MAX_BYTES)
    expect(bytes(fitted)).toBe(bytes(all.slice(all.length - fitted.length)))

    const livePrompt = row({ seq: 2, kind: "text", role: "user", text: "hi" })
    const huge = row({ seq: 3, kind: "text", text: "z".repeat(OUTLINE_MAX_BYTES) })
    const tail = outlineTranscript([row({ seq: 1, kind: "text", text: "old" }), livePrompt, huge], 2)
    expect(tail.map((item) => item.seq)).toEqual([2, 3])
    expect(bytes(tail)).toBeGreaterThan(OUTLINE_MAX_BYTES)
    expect(tail[1]?.text.length).toBe(OUTLINE_MAX_BYTES)
  })

  test("the message cap keeps the newest rows", () => {
    const rows = Array.from({ length: OUTLINE_MAX_MESSAGES + 1 }, (_, index) =>
      row({ seq: index + 1, kind: "text", role: "user", text: "n" }),
    )
    const fitted = outlineTranscript(rows, rows.at(-1)!.seq)
    expect(fitted).toHaveLength(OUTLINE_MAX_MESSAGES)
    expect(fitted[0]?.seq).toBe(2)
    expect(fitted.at(-1)?.seq).toBe(OUTLINE_MAX_MESSAGES + 1)
  })
})

describe("outline session window", () => {
  test("an outline session.get with limit returns only the newest page, older pages through history.page", async () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const session = store.createSession()
    for (let seq = 1; seq <= 500; seq++) {
      store.insertMessage({ id: `m${seq}`, session_id: session.id, kind: "text", role: seq % 2 ? "user" : "assistant", text: `t ${seq}`, created_at: seq })
    }
    const page = (await service.invoke("session.get", { id: session.id, outline: true, limit: 120 }, "p")).result as {
      messages: { seq: number }[]
      hasMore: boolean
    }
    expect(page.messages).toHaveLength(120)
    expect(page.messages[0]?.seq).toBe(381)
    expect(page.messages.at(-1)?.seq).toBe(500)
    expect(page.hasMore).toBe(true)
    const older = (await service.invoke("history.page", { sessionId: session.id, beforeSeq: 381, limit: 120, outline: true }, "p"))
      .result as { messages: { seq: number }[]; hasMore: boolean }
    expect(older.messages[0]?.seq).toBe(261)
    expect(older.messages.at(-1)?.seq).toBe(380)
    // An older phone sends no limit and still gets the whole light history.
    const whole = (await service.invoke("session.get", { id: session.id, outline: true }, "p")).result as { messages: unknown[] }
    expect(whole.messages).toHaveLength(500)
  })

  test("session.get without outline still pages 80, and outline returns the light transcript", async () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const session = store.createSession()
    const patch = "+".repeat(400)
    for (let seq = 1; seq <= 2000; seq++) {
      const id = `m${seq}`
      if (seq % 60 === 1) {
        store.insertMessage({ id, session_id: session.id, kind: "text", role: "user", text: `ask ${seq}`, created_at: seq })
      } else if (seq % 60 === 2) {
        store.insertMessage({
          id,
          session_id: session.id,
          kind: "reasoning",
          role: "assistant",
          text: "想".repeat(120),
          payload: JSON.stringify({ startedAt: 1_000, endedAt: 11_500 }),
          created_at: seq,
        })
      } else if (seq % 60 === 0) {
        store.insertMessage({ id, session_id: session.id, kind: "text", role: "assistant", text: `reply ${seq}`, created_at: seq })
      } else if (seq === 3) {
        store.insertMessage({
          id,
          session_id: session.id,
          kind: "permission",
          role: "assistant",
          text: "Bash: Run",
          payload: JSON.stringify({ id: "p", tool: "Bash", title: "Run", detail: "ls", status: "allowed" }),
          created_at: seq,
        })
      } else if (seq === 4) {
        store.insertMessage({
          id,
          session_id: session.id,
          kind: "question",
          role: "assistant",
          text: "Go?",
          payload: JSON.stringify({ id: "q", prompt: "Go?", options: ["是"], status: "answered", answer: "是" }),
          created_at: seq,
        })
      } else if (seq === 5) {
        store.insertMessage({
          id,
          session_id: session.id,
          kind: "plan",
          role: "assistant",
          text: "[x] step",
          payload: JSON.stringify({ entries: [{ status: "completed", content: "step" }] }),
          created_at: seq,
        })
      } else if (seq === 6) {
        store.insertMessage({ id, session_id: session.id, kind: "error", role: "assistant", text: "Error: boom", created_at: seq })
      } else if (seq === 7) {
        store.insertMessage({
          id,
          session_id: session.id,
          kind: "image",
          role: "assistant",
          text: "",
          payload: JSON.stringify({ id: "img", name: "a.png", bytes: 10, mediaType: "image/png", width: 1, height: 1 }),
          created_at: seq,
        })
      } else {
        store.insertMessage({
          id,
          session_id: session.id,
          kind: "tool",
          role: "assistant",
          text: "bash: run",
          payload: JSON.stringify({
            id: `t${seq}`,
            tool: "bash",
            title: "run",
            detail: "d".repeat(240),
            status: seq === 9 ? "failed" : "completed",
            kind: "execute",
            output: seq === 9 ? `no such file\n${"e".repeat(2000)}` : "o".repeat(2048),
            exitCode: seq === 9 ? 1 : 0,
            diffs: [{ path: `src/${seq}.ts`, patch }],
          }),
          created_at: seq,
        })
      }
    }

    const list = store.listMessages.bind(store)
    let unbounded = 0
    store.listMessages = (id, options = {}) => {
      if (options.limit === undefined) unbounded += 1
      return list(id, options)
    }

    const paged = (await service.invoke("session.get", { id: session.id }, "old")).result as { messages: MessageRow[]; hasMore: boolean }
    expect(paged.messages).toHaveLength(80)
    expect(paged.hasMore).toBe(true)

    const opened = (await service.invoke("session.get", { id: session.id, outline: true }, "new")).result as {
      messages: Array<{ id: string; seq: number; kind: string; text: string; trimmed?: boolean; tool?: { output?: string; error?: string; diffs?: Array<{ path: string; patch?: string }> } }>
      hasMore: boolean
    }
    expect(unbounded).toBe(0)
    expect(opened.hasMore).toBe(false)
    expect(opened.messages).toHaveLength(2000)
    const full = list(session.id).map(messagePublic)
    const fullBytes = bytes(full)
    const lightBytes = bytes(opened.messages)
    expect(lightBytes).toBeLessThanOrEqual(fullBytes / 5)

    const historyTool = opened.messages.find((item) => item.id === "m9")
    expect(historyTool?.trimmed).toBe(true)
    expect(historyTool?.tool?.output).toBeUndefined()
    expect(historyTool?.tool?.error).toBe("no such file")
    expect(historyTool?.tool?.diffs).toEqual([{ path: "src/9.ts" }])
    expect(Array.from(historyTool?.tool && "detail" in historyTool.tool ? String((historyTool.tool as { detail: string }).detail) : "")).toHaveLength(200)

    const thought = opened.messages.find((item) => item.id === "m2")
    expect(thought?.text).toBe("想".repeat(80))
    expect(thought?.trimmed).toBe(true)

    const liveTool = opened.messages.find((item) => item.id === "m2000")
    expect(liveTool?.trimmed).toBeUndefined()
    expect(liveTool?.tool?.output).toHaveLength(2048)
    expect(liveTool?.tool?.diffs?.[0]?.patch).toBe(patch)

    for (const id of ["m3", "m4", "m5", "m6", "m7"]) {
      const wire = opened.messages.find((item) => item.id === id)
      const stored = list(session.id).find((item) => item.id === id)!
      expect(wire).toEqual(messagePublic(stored))
    }

    const bodies = (await service.invoke("message.bodies", { sessionId: session.id, ids: ["m9", "missing", "m2"] }, "b")).result as {
      messages: Array<{ id: string; tool?: { output?: string; diffs?: Array<{ patch?: string }> }; text: string }>
    }
    expect(bodies.messages.map((item) => item.id)).toEqual(["m9", "m2"])
    expect(bodies.messages[0]).toEqual(messagePublic(list(session.id).find((item) => item.id === "m9")!))
    expect(bodies.messages[0]?.tool?.output?.startsWith("no such file")).toBe(true)
    expect(bodies.messages[0]?.tool?.diffs?.[0]?.patch).toBe(patch)

    const empty = (await service.invoke("message.bodies", { sessionId: session.id, ids: [] }, "empty")).result as { messages: unknown[] }
    expect(empty.messages).toEqual([])
    expect((await service.invoke("message.bodies", { sessionId: session.id, ids: Array.from({ length: 201 }, (_, i) => `m${i}`) }, "over")).error?.code).toBe(
      "invalid",
    )
    expect((await service.invoke("message.bodies", { sessionId: session.id, ids: "m9" }, "bad")).error?.code).toBe("invalid")

    const other = store.createSession()
    const foreign = (await service.invoke("message.bodies", { sessionId: other.id, ids: ["m9"] }, "foreign")).result as { messages: unknown[] }
    expect(foreign.messages).toEqual([])
  })

  test("outline history pages are large and the old page stays capped at 100", async () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const session = store.createSession()
    for (let seq = 1; seq <= 2500; seq++) {
      store.insertMessage({ id: `p${seq}`, session_id: session.id, kind: "text", role: "user", text: "n", created_at: seq })
    }
    const outlined = (await service.invoke("history.page", { sessionId: session.id, beforeSeq: 2400, outline: true }, "o")).result as {
      messages: Array<{ seq: number }>
      hasMore: boolean
    }
    expect(outlined.messages).toHaveLength(2000)
    expect(outlined.messages[0]?.seq).toBe(400)
    expect(outlined.messages.at(-1)?.seq).toBe(2399)
    expect(outlined.hasMore).toBe(true)

    const capped = (await service.invoke("history.page", { sessionId: session.id, beforeSeq: 2400, outline: true, limit: 5000 }, "cap")).result as {
      messages: unknown[]
    }
    expect(capped.messages).toHaveLength(2000)

    const legacy = (await service.invoke("history.page", { sessionId: session.id, beforeSeq: 2400, limit: 500 }, "old")).result as {
      messages: unknown[]
    }
    expect(legacy.messages).toHaveLength(100)
  })

  test("a session past 5000 opens the newest window with hasMore", async () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const session = store.createSession()
    const total = OUTLINE_MAX_MESSAGES + 1
    for (let seq = 1; seq <= total; seq++) {
      store.insertMessage({ id: `n${seq}`, session_id: session.id, kind: "text", role: "user", text: "n", created_at: seq })
    }
    const list = store.listMessages.bind(store)
    let unbounded = 0
    store.listMessages = (id, options = {}) => {
      if (options.limit === undefined) unbounded += 1
      return list(id, options)
    }
    const opened = (await service.invoke("session.get", { id: session.id, outline: true }, "wide")).result as {
      messages: Array<{ seq: number; trimmed?: boolean }>
      hasMore: boolean
    }
    expect(unbounded).toBe(0)
    expect(opened.messages).toHaveLength(OUTLINE_MAX_MESSAGES)
    expect(opened.messages[0]?.seq).toBe(2)
    expect(opened.messages.at(-1)?.seq).toBe(total)
    expect(opened.messages.every((item) => item.trimmed === undefined)).toBe(true)
    expect(opened.hasMore).toBe(true)
  })

  test("rewind with outline returns the whole remaining transcript", async () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const session = store.createSession()
    for (let seq = 1; seq <= 100; seq++) {
      store.insertMessage({ id: `r${seq}`, session_id: session.id, kind: "text", role: "user", text: "n", created_at: seq })
    }
    const outlined = (await service.invoke("session.rewind", { id: session.id, seq: 100, outline: true }, "rw")).result as {
      messages: unknown[]
      hasMore: boolean
    }
    expect(outlined.messages).toHaveLength(100)
    expect(outlined.hasMore).toBe(false)
    const legacy = (await service.invoke("session.rewind", { id: session.id, seq: 100 }, "old")).result as { messages: unknown[]; hasMore?: boolean }
    expect(legacy.messages).toHaveLength(80)
    expect(legacy.hasMore).toBeUndefined()
  })
})

describe("batched outline reader", () => {
  function page(rows: MessageRow[]) {
    return (before: number | undefined, limit: number) => {
      const pool = before === undefined ? rows : rows.filter((item) => item.seq < before)
      return pool.slice(Math.max(0, pool.length - limit))
    }
  }

  function expectSame(rows: MessageRow[], lastPromptSeq: number | null, options: { maxMessages?: number; maxBytes?: number } = {}) {
    const limits: number[] = []
    const actual = readOutlineMessages(
      (before, limit) => {
        limits.push(limit)
        return page(rows)(before, limit)
      },
      lastPromptSeq,
      options,
    )
    expect(limits.every((limit) => limit > 0 && limit <= 128)).toBe(true)
    expect(actual).toEqual(outlineTranscript(rows, lastPromptSeq, options))
  }

  test("estimated-fit and exact-fit pages match with escaped characters and Unicode", () => {
    const rows = Array.from({ length: 260 }, (_, n) => row({
      seq: n + 1, kind: "text", text: `part ${n} ${"字😀\u0000\n\t\"".repeat(n % 31)}`,
    }))
    for (const maxBytes of [0, 10_000, 25_000, 80_000, 2_000_000]) {
      expectSame(rows, null, { maxBytes })
      expectSame(rows, 201, { maxBytes })
    }
  })

  test("heavy tool output, an over-budget live turn, emoji, and an exact byte boundary match", () => {
    const heavy = row({
      seq: 1,
      kind: "tool",
      role: "assistant",
      text: "bash: run",
      payload: JSON.stringify({
        id: "t1",
        tool: "bash",
        title: "run",
        detail: "d".repeat(400),
        status: "failed",
        output: `${"out".repeat(800)}\nboom`,
        diffs: [{ path: "src/a.ts", patch: "+".repeat(500), oldText: "a", newText: "b" }],
      }),
    })
    const prompt = row({ seq: 2, kind: "text", role: "user", text: "go" })
    const reply = row({ seq: 3, kind: "text", text: "done" })
    expectSame([heavy, prompt, reply], 2)

    const huge = row({ seq: 4, kind: "text", text: "字".repeat(900_000) })
    expectSame([heavy, prompt, reply, huge], 2)

    const thought = row({
      seq: 5,
      kind: "reasoning",
      text: `思路 ${"😀".repeat(40)} 结束`,
      payload: JSON.stringify({ startedAt: 1, endedAt: 2 }),
    })
    expectSame([thought, prompt, reply], 2)

    const plain = [1, 2, 3, 4].map((seq) => row({ seq, kind: "text", text: `item-${seq}-😀` }))
    const fitted = outlineTranscript(plain, null)
    const size = Buffer.byteLength(JSON.stringify(fitted))
    expectSame(plain, null, { maxBytes: size })
    const tighter = outlineTranscript(plain, null, { maxBytes: size - 1 })
    expect(tighter.length).toBeLessThan(fitted.length)
    expectSame(plain, null, { maxBytes: size - 1 })
  })
})

describe("live turn outline", () => {
  const toolRow = (seq: number, status: string, id: string) =>
    row({
      seq,
      kind: "tool",
      text: "bash: run",
      payload: JSON.stringify({ id, tool: "bash", title: "run", detail: "ls", status, output: "o".repeat(8192) }),
    })
  const live = () => [
    row({ seq: 1, kind: "text", role: "user", text: "go" }),
    toolRow(2, "completed", "t-done"),
    toolRow(3, "running", "t-run"),
    row({ seq: 4, kind: "text", text: "working" }),
  ]

  test("live turn tool output is trimmed only when asked", () => {
    const rows = live()
    const plain = rows.map((r) => messageOutline(r, 1))
    expect(plain.every((m) => m.trimmed === undefined)).toBe(true)
    const trimmed = rows.map((r) => messageOutline(r, 1, { liveOutline: true, newestSeq: 4 }))
    expect(trimmed[1]?.trimmed).toBe(true)
    expect(trimmed[1]?.fullBytes).toBeGreaterThan(8000)
    expect(trimmed[2]?.trimmed).toBeUndefined()
    expect(trimmed[3]?.trimmed).toBeUndefined()
    // The newest row stays full even when it is a finished tool.
    expect(messageOutline(toolRow(5, "completed", "t-new"), 1, { liveOutline: true, newestSeq: 5 }).trimmed).toBeUndefined()
    // A tool still waiting for approval is not finished either.
    expect(messageOutline(toolRow(5, "pending", "t-wait"), 1, { liveOutline: true, newestSeq: 6 }).trimmed).toBeUndefined()
  })

  test("the live turn outlines settled tools and keeps active or trailing-failure newest rows full", () => {
    const ask = { liveOutline: true, newestSeq: 9 }
    const tool = (status: string, extra: Record<string, unknown> = {}) =>
      row({
        seq: 5,
        kind: "tool",
        text: "bash: run",
        payload: JSON.stringify({ id: `t-${status}`, tool: "bash", title: "run", detail: "ls", status, output: "o".repeat(8192), ...extra }),
      })
    // All settled earlier tools in the live turn outline so folded process runs stay compact.
    for (const status of ["completed", "done", "failed", "cancelled", "declined"]) {
      expect(messageOutline(tool(status), 1, ask).trimmed, status).toBe(true)
    }
    const failed = messageOutline(tool("failed", { output: "boom\nmore" }), 1, ask)
    expect(failed.tool?.error).toBe("boom")
    expect(failed.tool).not.toHaveProperty("output")
    // In-flight and pending tools stay whole.
    for (const status of ["running", "pending"]) {
      expect(messageOutline(tool(status), 1, ask).trimmed, status).toBeUndefined()
    }
    // Earlier edit diffs and long details outline too; `diffs` keeps `{ path }` and `text` clips to 80 code points.
    const edit = row({
      seq: 5,
      kind: "tool",
      text: "edit: " + "a/".repeat(60) + "file.ts",
      payload: JSON.stringify({
        id: "t-edit",
        tool: "edit",
        title: "edit",
        detail: "a.ts",
        status: "completed",
        kind: "edit",
        diffs: [{ path: "a.ts", oldText: "a", newText: "b" }],
      }),
    })
    const outlinedEdit = messageOutline(edit, 1, ask)
    expect(outlinedEdit.trimmed).toBe(true)
    expect(outlinedEdit.tool?.diffs).toEqual([{ path: "a.ts" }])
    expect(Array.from(outlinedEdit.text)).toHaveLength(80)
    const longDetail = messageOutline(tool("completed", { detail: "x".repeat(201) }), 1, ask)
    expect(longDetail.trimmed).toBe(true)
    expect(Array.from(longDetail.tool?.detail ?? "")).toHaveLength(200)
    // Newest row stays full while active; once idle, completed/done outlines while trailing failure stays full.
    expect(messageOutline(tool("completed"), 1, { liveOutline: true, newestSeq: 5 }).trimmed).toBeUndefined()
    expect(messageOutline(tool("completed"), 1, { liveOutline: true, newestSeq: 5, sessionIdle: true }).trimmed).toBe(true)
    expect(messageOutline(tool("done"), 1, { liveOutline: true, newestSeq: 5, sessionIdle: true }).trimmed).toBe(true)
    for (const status of ["failed", "cancelled", "declined"]) {
      expect(messageOutline(tool(status), 1, { liveOutline: true, newestSeq: 5, sessionIdle: true }).trimmed, status).toBeUndefined()
    }
    // Older turns still outline every settled status.
    expect(messageOutline(tool("failed"), 9, ask).trimmed).toBe(true)
    expect(messageOutline(edit, 9, ask).trimmed).toBe(true)
  })

  test("the live turn keeps the trailing failed or cancelled tool full when followed by text or reasoning", () => {
    const tool = (seq: number, status: string, id: string, extra: Record<string, unknown> = {}) =>
      row({
        seq,
        kind: "tool",
        text: `bash: ${id}`,
        payload: JSON.stringify({ id, tool: "bash", title: "run", detail: "ls", status, output: "o".repeat(8192), ...extra }),
      })
    const reply = (seq: number, text = "interrupted") => row({ seq, kind: "text", role: "assistant", text })
    const reasoning = (seq: number) =>
      row({ seq, kind: "reasoning", role: "assistant", text: "思".repeat(200), payload: JSON.stringify({ startedAt: 1, endedAt: 2 }) })

    for (const sessionIdle of [false, true]) {
      for (const status of ["failed", "cancelled"]) {
        // Direct messageOutline with explicit newestToolSeq keeps the last tool full even below newestSeq.
        expect(
          messageOutline(tool(5, status, `t-${status}`), 1, { liveOutline: true, newestSeq: 9, newestToolSeq: 5, sessionIdle }).trimmed,
          `direct ${status} idle=${sessionIdle}`,
        ).toBeUndefined()
        // An earlier failed/cancelled tool before a later tool still outlines.
        expect(
          messageOutline(tool(4, status, `t-old-${status}`), 1, { liveOutline: true, newestSeq: 9, newestToolSeq: 5, sessionIdle }).trimmed,
          `earlier ${status} idle=${sessionIdle}`,
        ).toBe(true)
      }
      // Non-failure statuses before a trailing reply still outline.
      for (const status of ["completed", "done", "declined"]) {
        expect(
          messageOutline(tool(5, status, `t-${status}`), 1, { liveOutline: true, newestSeq: 9, newestToolSeq: 5, sessionIdle }).trimmed,
          `non-failure ${status} idle=${sessionIdle}`,
        ).toBe(true)
      }
      // outlineTranscript derives newestToolSeq in memory.
      const rows = [
        row({ seq: 1, kind: "text", role: "user", text: "go" }),
        tool(2, "failed", "t-first"),
        tool(3, "cancelled", "t-last"),
        reply(4, "stopped"),
        reasoning(5),
      ]
      const outlined = outlineTranscript(rows, 1, { liveOutline: true, sessionIdle })
      expect(outlined.find((m) => m.tool?.id === "t-first")?.trimmed, `transcript old idle=${sessionIdle}`).toBe(true)
      expect(outlined.find((m) => m.tool?.id === "t-last")?.trimmed, `transcript last idle=${sessionIdle}`).toBeUndefined()
    }
  })

  test("trailing failed or cancelled tool stays full across outlineWindow, tailFrame, and changesPage", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const session = store.listSessions()[0]!
    const service = new SessionService(store, createFakeAdapter(), () => {})
    try {
      const prompt = store.insertMessage({ id: "u-live", session_id: session.id, kind: "text", role: "user", text: "run", created_at: 1 })
      const earlier = store.insertMessage({
        id: "t-old",
        session_id: session.id,
        kind: "tool",
        role: "agent",
        text: "bash: old",
        payload: JSON.stringify({ id: "t-old", tool: "bash", title: "old", detail: "echo 1", status: "failed", output: "e".repeat(8192) }),
        created_at: 2,
      })
      const trailing = store.insertMessage({
        id: "t-last",
        session_id: session.id,
        kind: "tool",
        role: "agent",
        text: "bash: last",
        payload: JSON.stringify({ id: "t-last", tool: "bash", title: "last", detail: "swift test", status: "cancelled", output: "x".repeat(8192) }),
        created_at: 3,
      })
      store.insertMessage({ id: "r-after", session_id: session.id, kind: "text", role: "assistant", text: "stopped mid-run", created_at: 4 })
      expect(store.newestToolSeq(session.id, prompt.seq)).toBe(trailing.seq)
      expect(store.newestToolSeq(session.id, trailing.seq)).toBeNull()

      type OutlineRow = { id: string; trimmed?: boolean }
      type OutlineReply = { messages?: OutlineRow[]; rows?: OutlineRow[] }
      const ask = async (method: string, extra: Record<string, unknown>) => (await service.invoke(method, extra, "x")).result as OutlineReply
      const checkRows = (rows: OutlineRow[], label: string) => {
        expect(rows.find((m) => m.id === earlier.id)?.trimmed, `${label} earlier`).toBe(true)
        expect(rows.find((m) => m.id === trailing.id)?.trimmed, `${label} trailing`).toBeUndefined()
      }

      const base = { id: session.id, outline: true, liveOutline: true }
      checkRows((await ask("session.get", base)).messages ?? [], "session.get")
      checkRows((await ask("session.open", base)).messages ?? [], "session.open")
      checkRows((await ask("message.changes", { sessionId: session.id, generation: 0, sinceRev: 0, outline: true, liveOutline: true })).rows ?? [], "message.changes")
      const tail = (service as unknown as { tailFrame: (id: string) => { payload?: { rows?: OutlineRow[] } } | null }).tailFrame(session.id)
      checkRows(tail?.payload?.rows ?? [], "tailFrame")
    } finally {
      service.shutdown()
    }
  })

  test("liveOutline reaches every outline caller and old clients see today's bytes", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const session = store.listSessions()[0]!
    const service = new SessionService(store, createFakeAdapter(), () => {})
    try {
      for (const r of live()) store.insertMessage({ id: r.id, session_id: session.id, kind: r.kind, role: r.role, text: r.text, payload: r.payload ?? undefined, created_at: r.seq })
      const ask = async (method: string, extra: Record<string, unknown>) => (await service.invoke(method, extra, "x")).result as Record<string, any>
      const rowsOf = (result: Record<string, any>) => (result.messages ?? result.rows) as Array<{ id: string; trimmed?: boolean }>
      const done = (r: Record<string, any>) => rowsOf(r).find((m) => m.id === "m2" || m.id === live()[1]!.id)
      const base = { id: session.id, outline: true }
      const old = await ask("session.get", base)
      expect(done(old)?.trimmed).toBeUndefined()
      expect(JSON.stringify((await ask("session.get", { ...base, liveOutline: false })).messages)).toBe(JSON.stringify(old.messages))
      for (const [method, params] of [
        ["session.get", { ...base, liveOutline: true }],
        ["session.open", { ...base, liveOutline: true }],
        ["message.changes", { sessionId: session.id, generation: 0, sinceRev: 0, outline: true, liveOutline: true }],
      ] as const) {
        expect(done(await ask(method, params))?.trimmed, method).toBe(true)
      }
      const history = await ask("history.page", { sessionId: session.id, beforeSeq: 4, outline: true, liveOutline: true })
      expect(history.messages.find((m: { id: string }) => m.id === live()[1]!.id)?.trimmed).toBe(true)
      // Trimmed rows expand through message.bodies.
      const bodies = await ask("message.bodies", { sessionId: session.id, ids: [live()[1]!.id] })
      expect(JSON.stringify(bodies)).toContain("o".repeat(8192))
    } finally { service.shutdown() }
  })

  test("live turn outlines settled and idle reasoning while keeping active newest reasoning full", () => {
    const thought = (seq: number, text: string) =>
      row({
        seq,
        kind: "reasoning",
        role: "assistant",
        text,
        payload: JSON.stringify({ startedAt: 1000, endedAt: 2000 }),
      })
    const longThought = "思".repeat(500)
    // Non-newest thought in a live turn is outlined when liveOutline is requested.
    const followed = messageOutline(thought(2, longThought), 1, { liveOutline: true, newestSeq: 3, sessionIdle: false })
    expect(followed.trimmed).toBe(true)
    expect(Array.from(followed.text).length).toBe(80)
    // Newest thought stays full while the turn is active, and outlines once the session is idle.
    expect(messageOutline(thought(3, longThought), 1, { liveOutline: true, newestSeq: 3, sessionIdle: false }).trimmed).toBeUndefined()
    const idleNewest = messageOutline(thought(3, longThought), 1, { liveOutline: true, newestSeq: 3, sessionIdle: true })
    expect(idleNewest.trimmed).toBe(true)
    expect(Array.from(idleNewest.text).length).toBe(80)
  })
})

describe("card-aware paging (v229)", () => {
  const toolPayload = (id: string, detail = "ls") =>
    JSON.stringify({ id, tool: "bash", title: "run", detail, status: "completed" })

  test("scans past 80-step folded process run to satisfy minCards on open and history.page", async () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const session = store.createSession()
    try {
      // Earlier turns (seq 1..40): 20 turns of user + reply (40 cards total)
      for (let seq = 1; seq <= 40; seq++) {
        store.insertMessage({
          id: `e${seq}`,
          session_id: session.id,
          kind: "text",
          role: seq % 2 ? "user" : "assistant",
          text: `early ${seq}`,
          turn_id: `turn-early-${Math.ceil(seq / 2)}`,
          created_at: seq,
        })
      }
      // Recent turn (seq 41..221): user + 176 contiguous tool/reasoning rows + final assistant reply
      store.insertMessage({
        id: "u-recent",
        session_id: session.id,
        kind: "text",
        role: "user",
        text: "analyze logs",
        turn_id: "turn-6",
        created_at: 41,
      })
      for (let seq = 42; seq <= 217; seq++) {
        store.insertMessage({
          id: `p${seq}`,
          session_id: session.id,
          kind: seq % 10 === 0 ? "reasoning" : "tool",
          role: "assistant",
          text: `step ${seq}`,
          payload: seq % 10 === 0 ? JSON.stringify({ startedAt: seq, endedAt: seq + 1 }) : toolPayload(`t${seq}`),
          turn_id: "turn-6",
          created_at: seq,
        })
      }
      store.insertMessage({
        id: "a-recent",
        session_id: session.id,
        kind: "text",
        role: "assistant",
        text: "done",
        turn_id: "turn-6",
        created_at: 218,
      })

      // Without minCards: limit 120 truncates inside turn-6's process run (only 2 visible cards!)
      const legacy = (await service.invoke("session.open", { id: session.id, outline: true, limit: 120 }, "leg")).result as {
        messages: Array<{ seq: number; kind: string; role: string; inTurn?: string }>
        hasMore: boolean
        cardPage?: unknown
      }
      expect(legacy.messages).toHaveLength(120)
      expect(legacy.cardPage).toBeUndefined()
      expect(countVisibleCards(legacy.messages)).toBe(2)

      // Legacy session.get without minCards stays identical.
      const legacyGet = (await service.invoke("session.get", { id: session.id, outline: true, limit: 120 }, "leg-get")).result as {
        messages: Array<{ seq: number }>
        cardPage?: unknown
      }
      expect(legacyGet.messages).toHaveLength(120)
      expect(legacyGet.cardPage).toBeUndefined()

      // session.get with minCards=12 expands past the 176-row process run just like session.open.
      const got = (await service.invoke("session.get", { id: session.id, outline: true, limit: 120, minCards: 12 }, "v229-get")).result as {
        messages: Array<{ seq: number }>
        hasMore: boolean
        cardPage: { cardsLoaded: number; rowsScanned: number; capHit: string; hasMore: boolean }
      }
      expect(got.messages.length).toBeGreaterThan(180)
      expect(got.cardPage.cardsLoaded).toBeGreaterThanOrEqual(12)
      expect(got.cardPage.capHit).toBe("none")

      // With minCards=12: scans backward past all 176 process rows to bring turn-6 + earlier cards!
      const opened = (await service.invoke("session.open", { id: session.id, outline: true, limit: 120, minCards: 12 }, "v229")).result as {
        messages: Array<{ seq: number }>
        hasMore: boolean
        cardPage: { cardsLoaded: number; rowsScanned: number; capHit: string; hasMore: boolean }
      }
      expect(opened.messages.length).toBeGreaterThan(180)
      expect(opened.cardPage.cardsLoaded).toBeGreaterThanOrEqual(12)
      expect(opened.cardPage.capHit).toBe("none")
      expect(opened.hasMore).toBe(true)

      // Subsequent history.page with minCards=12 loads the remaining earlier turns cleanly.
      const oldestSeq = opened.messages[0]!.seq
      const older = (await service.invoke("history.page", {
        sessionId: session.id,
        beforeSeq: oldestSeq,
        limit: 120,
        outline: true,
        minCards: 12,
      }, "pg")).result as {
        messages: Array<{ seq: number }>
        hasMore: boolean
        cardPage: { cardsLoaded: number; rowsScanned: number; capHit: string; hasMore: boolean }
      }
      expect(older.messages[0]?.seq).toBe(1)
      expect(older.hasMore).toBe(false)
      expect(older.cardPage.hasMore).toBe(false)
      expect(older.cardPage.capHit).toBe("none")

      // Non-outline history.page with minCards=12 also respects card-aware paging.
      const fullOlder = (await service.invoke("history.page", {
        sessionId: session.id,
        beforeSeq: 218,
        limit: 40,
        outline: false,
        minCards: 12,
      }, "pg-full")).result as {
        messages: Array<{ seq: number }>
        hasMore: boolean
        cardPage: { cardsLoaded: number; rowsScanned: number; capHit: string; hasMore: boolean }
      }
      expect(fullOlder.cardPage.cardsLoaded).toBeGreaterThanOrEqual(12)
      expect(fullOlder.cardPage.capHit).toBe("none")
      expect(fullOlder.messages.length).toBeGreaterThan(180)
    } finally {
      service.shutdown()
    }
  })

  test("enforces 600-row hard cap on mega-turn while painting partial turn immediately (Feedback #5)", () => {
    const rows: MessageRow[] = Array.from({ length: 750 }, (_, idx) => ({
      id: `m${idx + 1}`,
      session_id: "s",
      seq: idx + 1,
      kind: "tool",
      role: "assistant",
      text: "run",
      payload: toolPayload(`t${idx + 1}`, "cmd"),
      turn_id: "mega",
      created_at: idx + 1,
    }))
    const read = (before: number | undefined, limit: number) => {
      const pool = before === undefined ? rows : rows.filter((r) => r.seq < before)
      return pool.slice(Math.max(0, pool.length - limit))
    }
    const res = readOutlineMessagesCardAware(read, null, { minCards: 12 })
    expect(res.rowsScanned).toBe(CARD_PAGE_MAX_ROWS)
    expect(res.messages).toHaveLength(CARD_PAGE_MAX_ROWS)
    expect(res.messages[0]?.seq).toBe(151)
    expect(res.messages.at(-1)?.seq).toBe(750)
    expect(res.cardsLoaded).toBe(1)
    expect(res.capHit).toBe("rows")
  })

  test("enforces 384 KB byte cap on heavy turns and returns partial slice cleanly", () => {
    const heavyDetail = "x".repeat(16 * 1024)
    const rows: MessageRow[] = Array.from({ length: 60 }, (_, idx) => ({
      id: `h${idx + 1}`,
      session_id: "s",
      seq: idx + 1,
      kind: "text",
      role: "assistant",
      text: heavyDetail,
      payload: null,
      turn_id: `t${idx + 1}`,
      created_at: idx + 1,
    }))
    const read = (before: number | undefined, limit: number) => {
      const pool = before === undefined ? rows : rows.filter((r) => r.seq < before)
      return pool.slice(Math.max(0, pool.length - limit))
    }
    const res = readOutlineMessagesCardAware(read, null, { minCards: 40 })
    expect(res.capHit).toBe("bytes")
    expect(res.messages.length).toBeGreaterThan(0)
    expect(res.messages.length).toBeLessThan(60)
    expect(bytes(res.messages)).toBeLessThanOrEqual(CARD_PAGE_MAX_BYTES)
  })

  test("skips empty assistant text rows without counting phantom cards or splitting process runs", () => {
    const emptyGap = (seq: number): MessageRow => ({
      id: `empty-${seq}`,
      session_id: "s",
      seq,
      kind: "text",
      role: "assistant",
      text: "",
      payload: JSON.stringify({ turnId: "t1", nativeTaskId: `call_${seq}` }),
      turn_id: "t1",
      created_at: seq,
    })
    const cardlessOnly = [emptyGap(1), { ...emptyGap(2), text: "   \n" }]
    expect(countVisibleCards(cardlessOnly)).toBe(0)

    const structuredEmpty: MessageRow = {
      id: "struct-empty",
      session_id: "s",
      seq: 1,
      kind: "text",
      role: "assistant",
      text: "",
      payload: JSON.stringify({
        replyCard: {
          version: 1,
          id: "rc-1",
          origin: "protocol",
          kind: "confirm",
          status: "pending",
          items: [{ id: "it-1", options: [{ id: "opt-1", label: "Yes" }] }],
        },
      }),
      turn_id: "t1",
      created_at: 1,
    }
    expect(countVisibleCards([messagePublic(structuredEmpty)])).toBe(1)

    const rows: MessageRow[] = [
      { id: "u1", session_id: "s", seq: 1, kind: "text", role: "user", text: "q1", payload: null, turn_id: "t0", created_at: 1 },
      { id: "a1", session_id: "s", seq: 2, kind: "text", role: "assistant", text: "r1", payload: null, turn_id: "t0", created_at: 2 },
      { id: "u2", session_id: "s", seq: 3, kind: "text", role: "user", text: "q2", payload: null, turn_id: "t1", created_at: 3 },
      { id: "p1", session_id: "s", seq: 4, kind: "tool", role: "assistant", text: "read", payload: toolPayload("tp1"), turn_id: "t1", created_at: 4 },
      emptyGap(5),
      { id: "p2", session_id: "s", seq: 6, kind: "tool", role: "assistant", text: "read", payload: toolPayload("tp2"), turn_id: "t1", created_at: 6 },
      emptyGap(7),
      { id: "p3", session_id: "s", seq: 8, kind: "tool", role: "assistant", text: "read", payload: toolPayload("tp3"), turn_id: "t1", created_at: 8 },
      { id: "a2", session_id: "s", seq: 9, kind: "text", role: "assistant", text: "final", payload: null, turn_id: "t1", created_at: 9 },
    ]
    // u1, a1, u2, (p1+p2+p3 merged through empty gaps), a2 = 5 visible cards
    expect(countVisibleCards(rows.map(messagePublic))).toBe(5)

    const read = (before: number | undefined, limit: number) => {
      const pool = before === undefined ? rows : rows.filter((r) => r.seq < before)
      return pool.slice(Math.max(0, pool.length - limit))
    }
    const res = readOutlineMessagesCardAware(read, 3, { minCards: 4 })
    expect(res.cardsLoaded).toBe(4)
    expect(res.messages[0]?.seq).toBe(2)
  })
})
