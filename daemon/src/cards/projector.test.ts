import { describe, expect, test } from "bun:test"
import type { ReplyCard } from "./reply-card"
import {
  capPushQuestion,
  foldReply,
  fitPushPayload,
  projectProtocolReplyCardQuestion,
  projectPushQuestion,
  projectWatchHome,
  projectWatchPermission,
  projectWatchQuestion,
  projectWatchReplyCard,
  projectWatchSession,
  PUSH_MAX_PLAINTEXT_BYTES,
  WATCH_TEXT_MAX,
  type PushPayload,
} from "./projector"

describe("projector · Watch approval, question, form, and replyCard", () => {
  test("approval strips *_always options, converts diffs to fileChanges, and clips long text to WATCH_TEXT_MAX", () => {
    const longCommand = "echo ".padEnd(WATCH_TEXT_MAX + 50, "x")
    const watch = projectWatchPermission(
      {
        id: "perm-1",
        status: "pending",
        tool: "edit",
        title: "Edit files",
        detail: longCommand,
        options: [
          { id: "opt-1", label: "Allow once", kind: "allow_once" },
          { id: "opt-2", label: "Always allow", kind: "allow_always" },
          { id: "opt-3", label: "Deny", kind: "reject_once" },
          { id: "opt-4", label: "Always deny", kind: "reject_always" },
        ],
        diffs: [
          { path: "src/a.ts", oldText: "one\ntwo\n", newText: "one\nthree\nfour\n" },
          { path: "src/b.ts", patch: "@@ -1,1 +1,2 @@\n-old\n+new\n+more\n" },
        ],
      },
      "irreversible",
    )

    expect(watch.risk).toBe("irreversible")
    expect("diffs" in watch).toBe(false)
    expect(watch.fileChanges).toEqual({ files: ["src/a.ts", "src/b.ts"], added: 4, removed: 2 })
    expect(watch.options).toEqual([
      { id: "opt-1", label: "Allow once", kind: "allow_once" },
      { id: "opt-3", label: "Deny", kind: "reject_once" },
    ])
    expect(watch.detail.length).toBe(WATCH_TEXT_MAX)
    expect(watch.detail.endsWith("…")).toBe(true)
    expect(watch.truncated).toBe(true)

    const shortWatch = projectWatchPermission(
      {
        id: "perm-2",
        status: "pending",
        tool: "read",
        title: "Read notes.txt",
        detail: "notes.txt",
      },
      "normal",
    )
    expect(shortWatch.truncated).toBeUndefined()
  })

  test("question sets phoneOnly only for non-choice or complex forms while preserving choice forms", () => {
    const interactive = projectWatchQuestion({
      id: "q-1",
      status: "pending",
      prompt: "Pick target",
      options: ["iOS", "Watch"],
      answerSpec: {
        version: 1,
        kind: "form",
        items: [
          {
            id: "q1",
            question: "Pick target",
            options: [
              { id: "o1", label: "iOS" },
              { id: "o2", label: "Watch" },
            ],
            multiSelect: false,
            allowsOther: false,
            input: "choice",
            canOmit: false,
            hasDefault: false,
          },
        ],
      },
    })
    expect(interactive.phoneOnly).toBeUndefined()
    expect(interactive.truncated).toBeUndefined()

    const complex = projectWatchQuestion({
      id: "q-2",
      status: "pending",
      prompt: "Configure",
      options: ["Skip"],
      answerSpec: {
        version: 1,
        kind: "form",
        intro: "Please provide details",
        items: [
          {
            id: "q2",
            question: "API key",
            options: [],
            multiSelect: false,
            allowsOther: true,
            input: "text",
            canOmit: false,
            hasDefault: false,
          },
        ],
      },
    })
    expect(complex.phoneOnly).toBe(true)

    const withOmit = projectWatchQuestion({
      id: "q-3",
      status: "pending",
      prompt: "Optional choice",
      options: ["A"],
      answerSpec: {
        version: 1,
        kind: "form",
        items: [
          {
            id: "q3",
            question: "Optional choice",
            options: [{ id: "o1", label: "A" }],
            multiSelect: false,
            allowsOther: false,
            input: "choice",
            canOmit: true,
            hasDefault: false,
          },
        ],
      },
    })
    expect(withOmit.phoneOnly).toBe(true)
  })

  test("replyCard clips strings to WATCH_TEXT_MAX, keeps sendText, and projects protocol questions", () => {
    const longDetail = "d".repeat(WATCH_TEXT_MAX + 25)
    const card: ReplyCard = {
      version: 1,
      id: "rc-1",
      origin: "protocol",
      kind: "question",
      status: "pending",
      items: [
        {
          id: "item-1",
          question: "Ship Stage 3?",
          header: "Release",
          options: [
            { id: "o1", label: "Yes", detail: longDetail, sendText: "Yes, ship it" },
            { id: "o2", label: "Hold" },
          ],
        },
      ],
    }

    const compact = projectWatchReplyCard(card)
    expect(compact.truncated).toBe(true)
    expect(compact.items[0]!.options[0]!.detail!.length).toBe(WATCH_TEXT_MAX)
    expect(compact.items[0]!.options[0]!.sendText).toBe("Yes, ship it")

    const q = projectProtocolReplyCardQuestion(card)
    expect(q.id).toBe("rc-1")
    expect(q.prompt).toBe("Ship Stage 3?")
    expect(q.options).toEqual(["Yes", "Hold"])
    expect(q.interaction?.items[0]?.options[0]?.label).toBe("Yes")
  })

  test("projectWatchHome and projectWatchSession enforce state ordering, hasChoices, and protocol needsYou promotion", () => {
    const now = 1_000_000_000
    const items = projectWatchHome(
      [
        { id: "archived", title: "Archived", status: "idle", archived: true, pending: null, updatedAt: now, activeAt: now },
        { id: "stale", title: "Stale", status: "idle", archived: false, pending: null, updatedAt: now - 90_000_000, activeAt: now - 90_000_000 },
        { id: "done-choices", title: "Inferred", status: "idle", archived: false, pending: null, hasInferredChoices: true, updatedAt: now - 500, activeAt: now - 500 },
        { id: "proto", title: "Proto", status: "idle", archived: false, pending: null, pendingProtocolQuestion: true, updatedAt: now - 1000, activeAt: now - 1000 },
        { id: "busy", title: "Running", status: "running", archived: false, pending: null, updatedAt: now - 100, activeAt: now - 100 },
      ],
      "mac-studio",
      now,
    )
    expect(items.map((item) => [item.sessionId, item.state, item.needs, item.hasChoices])).toEqual([
      ["proto", "needsYou", "question", undefined],
      ["busy", "running", undefined, undefined],
      ["done-choices", "done", undefined, true],
    ])

    const protoCard: ReplyCard = {
      version: 1,
      id: "rc-proto",
      origin: "protocol",
      kind: "question",
      status: "pending",
      items: [{ id: "i1", question: "Continue?", options: [{ id: "y", label: "Yes" }] }],
    }
    const view = projectWatchSession({
      status: "idle",
      pending: null,
      latestReply: { text: "Here is code:\n```ts\na\nb\n```\n", images: [] },
      pendingReplyCard: protoCard,
    })
    expect(view.state).toBe("needsYou")
    expect(view.replyCard?.id).toBe("rc-proto")
    expect(view.question?.prompt).toBe("Continue?")
    expect(view.lastReply).toEqual({ ...foldReply("Here is code:\n```ts\na\nb\n```\n"), images: [] })
  })
})

describe("projector · Push question & payload backoff chain", () => {
  test("projectPushQuestion preserves small option buttons and caps when requested", () => {
    const raw = projectPushQuestion([
      {
        question: "Storage?",
        header: "DB",
        options: [
          { label: "SQLite", description: "Single file" },
          { label: "Memory" },
        ],
        multiSelect: false,
        allowsOther: true,
      },
    ])
    expect(raw).toEqual({
      count: 1,
      question: "Storage?",
      headers: ["DB"],
      multiSelect: false,
      optionCount: 2,
      options: [{ label: "SQLite", description: "Single file" }, { label: "Memory" }],
      allowsOther: true,
    })

    const long = projectPushQuestion(
      [
        {
          question: "q".repeat(250),
          header: "h".repeat(40),
          options: [{ label: "l".repeat(60), description: "d".repeat(70) }],
          multiSelect: false,
          allowsOther: false,
        },
      ],
      { cap: true },
    )
    expect([...long.question]).toHaveLength(200)
    expect([...long.headers[0]!]).toHaveLength(24)
    expect([...long.options![0]!.label]).toHaveLength(40)
    expect([...long.options![0]!.description!]).toHaveLength(44)
  })

  test("fitPushPayload degrades copy -> body -> firstPrompt -> reason.detail -> q backoff steps in strict order", () => {
    // 1. Copy is dropped and body shrinks just enough without touching q.
    const fitsAfterBody: PushPayload = {
      v: 1,
      kind: "question",
      sessionId: "s1",
      title: "Session",
      body: "b".repeat(1650),
      questionId: "q1",
      copy: { code: "agent_silent_turn", text: "Agent silent" },
      q: {
        count: 1,
        question: "Which mode?",
        headers: ["Mode"],
        multiSelect: false,
        optionCount: 2,
        options: [
          { label: "Fast", description: "Quick path" },
          { label: "Safe", description: "Thorough path" },
        ],
        allowsOther: true,
      },
    }
    const afterBody = JSON.parse(fitPushPayload(fitsAfterBody).toString("utf8")) as PushPayload
    expect(Buffer.byteLength(JSON.stringify(afterBody), "utf8")).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)
    expect(afterBody.copy).toBeUndefined()
    expect(afterBody.q!.options![0]!.description).toBe("Quick path")

    // 2. When fixed overhead + q exceed 1800, copy/body/firstPrompt/reason.detail drop, then q runs descriptions(24) -> drop -> question(120) -> headers(12).
    const baseQ = () =>
      capPushQuestion({
        count: 1,
        question: "问".repeat(200),
        headers: ["头".repeat(24), "头".repeat(24), "头".repeat(24)],
        multiSelect: false,
        optionCount: 3,
        options: [0, 1, 2].map((i) => ({
          label: `${i}${"选".repeat(39)}`,
          description: "说".repeat(44),
        })),
        allowsOther: true,
      })

    const clipDescPayload: PushPayload = {
      v: 1,
      kind: "question",
      sessionId: "s1",
      title: "Session",
      body: "b".repeat(200),
      questionId: "q1",
      firstPrompt: "First prompt",
      copy: { code: "agent_silent_turn", text: "Agent silent" },
      reason: { code: "agent_exited", exitCode: 1, detail: "stderr details" },
      q: baseQ(),
    }
    const step1 = JSON.parse(fitPushPayload(clipDescPayload).toString("utf8")) as PushPayload
    expect(Buffer.byteLength(JSON.stringify(step1), "utf8")).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)
    expect(step1.copy).toBeUndefined()
    expect([...step1.body].length).toBeLessThanOrEqual(1)
    expect(step1.firstPrompt).toBeUndefined()
    expect(step1.reason).toEqual({ code: "agent_exited", exitCode: 1 })
    expect(step1.q!.options!.every((opt) => opt.description !== undefined && [...opt.description].length <= 24)).toBe(true)

    const step4Payload: PushPayload = {
      ...clipDescPayload,
      machine: "M".repeat(620),
      q: {
        ...baseQ(),
        headers: ["头".repeat(24), "头".repeat(24), "头".repeat(24), "头".repeat(24)],
      },
    }
    const step4 = JSON.parse(fitPushPayload(step4Payload).toString("utf8")) as PushPayload
    expect(Buffer.byteLength(JSON.stringify(step4), "utf8")).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)
    expect(step4.q!.options!.every((opt) => opt.description === undefined)).toBe(true)
    expect([...step4.q!.question].length).toBeLessThanOrEqual(120)
    expect(step4.q!.headers.every((h) => [...h].length <= 12)).toBe(true)
  })

  test("dense CJK question, permission, doneBatch, and deviceAdded payloads never throw and fit 1800 bytes", () => {
    const cjkQuestion: PushPayload = {
      v: 1,
      kind: "question",
      sessionId: "01234567-89ab-4def-8123-456789abcdef",
      title: "中文会话标题".repeat(40),
      body: "正文内容".repeat(200),
      questionId: "q-cjk",
      machine: "研发机器名".repeat(12),
      agent: "代理名称".repeat(10),
      eventId: "ask:01234567-89ab-4def-8123-456789abcdef",
      q: {
        count: 15,
        question: "请问需要如何继续执行这个任务".repeat(20),
        headers: Array.from({ length: 15 }, (_, i) => `问题标题${i}`.repeat(6)),
        multiSelect: false,
        optionCount: 3,
        options: [0, 1, 2].map((i) => ({ label: `选项${i}${"中文".repeat(20)}`, description: "详细说明".repeat(15) })),
        allowsOther: true,
      },
    }
    expect(capPushQuestion(cjkQuestion.q!).headers).toHaveLength(8)
    const fittedQ = JSON.parse(fitPushPayload(cjkQuestion).toString("utf8")) as PushPayload
    expect(Buffer.byteLength(JSON.stringify(fittedQ), "utf8")).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)
    expect(fittedQ.q!.headers.length).toBeLessThanOrEqual(8)

    const cjkPermission: PushPayload = {
      v: 1,
      kind: "permission",
      sessionId: "01234567-89ab-4def-8123-456789abcdef",
      title: "中文会话标题".repeat(40),
      body: "审批内容".repeat(200),
      permissionId: "perm-cjk",
      tool: "自定义工具名称".repeat(30),
      command: "命令参数".repeat(50),
      machine: "研发机器".repeat(30),
      agent: "智能体".repeat(20),
    }
    expect(fitPushPayload(cjkPermission).byteLength).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)

    const cjkBatch: PushPayload = {
      v: 1,
      kind: "doneBatch",
      sessionId: "01234567-89ab-4def-8123-456789abcdef",
      title: "多个任务完成".repeat(40),
      body: "完成详情".repeat(200),
      machine: "研发机器".repeat(40),
      agent: "智能体".repeat(30),
      sessions: Array.from({ length: 12 }, (_, i) => ({
        sessionId: `01234567-89ab-4def-8123-456789abcde${i}`,
        title: `批量任务${i}${"长标题".repeat(30)}`,
      })),
    }
    expect(fitPushPayload(cjkBatch).byteLength).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)

    const cjkDevice: PushPayload = {
      v: 1,
      kind: "deviceAdded",
      sessionId: "01234567-89ab-4def-8123-456789abcdef",
      title: "新设备已登录".repeat(40),
      body: "设备描述".repeat(200),
      deviceName: "测试手机设备名".repeat(40),
      inviterName: "邀请人设备名".repeat(40),
      machine: "研发机器".repeat(40),
    }
    expect(fitPushPayload(cjkDevice).byteLength).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)
  })
})
