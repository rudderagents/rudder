import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { APP_LOCALES } from "./app-locale"
import { FAKE_SPEC } from "./adapter/fake"
import type { AgentAdapter, PermissionRequest } from "./adapter/types"
import {
  CARD_HEARTBEAT_MS,
  CARD_RETRY_MS,
  CARD_STALE_SECONDS,
  CARD_SURE_MS,
  continueNotice,
  FOLLOW_HOLD_MS,
  type FocusCandidate,
  LINGER_MS,
  LiveCardNotifier,
  type LiveCardOptions,
  othersOf,
  parseLiveStart,
  pickFocus,
  planProgress,
  positionOf,
  YIELD_APPROVAL_MS,
  YIELD_QUESTION_MS,
} from "./live-card"
import { type LiveField, MAX_TIMER_MS, openBytes, openLive, PushNotifier, RETRY_AFTER_MAX_MS } from "./push"
import { createCardFsmState, stepCardFsm, type CardFsmConfig } from "./live-card/fsm"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { Store } from "./store"
import { scaled } from "./test-support/wait"

const SESSION_KEY = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
const TICKET = "ticket-one-aaaaaaaaaaaa"
const TOKEN = "ab".repeat(32)
const RUN_OPTIONS: PermissionRequest["options"] = [{ id: "yes", label: "Yes", kind: "allow_once" }]

type Posted = {
  priority: number
  event: string
  contentState: Record<string, unknown>
  alert?: { title?: string; body?: string; titleKey?: string; bodyKey?: string }
  dismissalDate?: number
  staleDate?: number
  token?: string
  attributesType?: string
  attributes?: Record<string, unknown>
  deliveryId?: string
  fallback?: { ciphertext: string; collapseId?: string }
  scope?: string
  ticket?: string
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

const open = (sealed: unknown, field: LiveField, sessionId: unknown, requestId = "") =>
  openLive(SESSION_KEY, String(sealed), { field, sessionId: String(sessionId), requestId })

function harness(
  reply: (body: Posted, signal?: AbortSignal) => Response | Promise<Response> = () => new Response(JSON.stringify({ ok: true })),
  extra: Partial<LiveCardOptions> = {},
) {
  const store = new Store(":memory:")
  const posts: Posted[] = []
  let clock = 1_800_000_000_000
  const card = new LiveCardNotifier(store, {
    gateway: "https://push.example",
    coalesceMs: 10,
    minStepIntervalMs: 10,
    reassertMs: 60,
    now: () => clock,
    agentLabel: (id) => (id === "claude" ? "Claude Code" : id),
    log: () => {},
    machineName: () => "test-mac",
    random: () => 0,
    startDelayMs: 20,
    ...extra,
    fetch: (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Posted
      posts.push(body)
      return reply(body, init?.signal ?? undefined)
    }) as typeof fetch,
  })
  store.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
  const session = (title: string) => store.createSession({ title, agent: "claude" }).id
  const register = () => card.register({ activityId: "act-1", pushToken: TOKEN, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
  return {
    store,
    posts,
    card,
    session,
    register,
    advance: (ms: number) => {
      clock += ms
    },
    now: () => clock,
  }
}

const candidate = (sessionId: string, phase: FocusCandidate["phase"], lastEventAt: number, extra: Partial<FocusCandidate> = {}): FocusCandidate => ({
  sessionId,
  phase,
  lastEventAt,
  ...extra,
})

describe("pickFocus", () => {
  test("approval beats question beats failed beats running beats done", () => {
    const all = [
      candidate("done", "done", 9, { endedAt: 9 }),
      candidate("run", "running", 8),
      candidate("fail", "failed", 1, { endedAt: 1 }),
      candidate("ask", "waiting", 2, { waitingOn: "question" }),
      candidate("approve", "waiting", 3, { waitingOn: "approval" }),
    ]
    expect(pickFocus(all, undefined, 10)).toBe("approve")
    expect(pickFocus(all.slice(0, 4), undefined, 10)).toBe("ask")
    expect(pickFocus(all.slice(0, 3), undefined, 10)).toBe("fail")
    expect(pickFocus(all.slice(0, 2), undefined, 10)).toBe("run")
    expect(pickFocus(all.slice(0, 1), undefined, 10)).toBe("done")
    expect(pickFocus([candidate("stop", "interrupted", 1)], undefined, 10)).toBeUndefined()
  })

  test("v103: the card follows the session last sent to; other running sessions never take it", () => {
    const a = candidate("a", "running", 100)
    const b = candidate("b", "running", 900)
    expect(pickFocus([a, b], { sessionId: "a", since: 0 }, 10 * 60_000, "a")).toBe("a")
    expect(pickFocus([a, b], undefined, 10 * 60_000, "a")).toBe("a")
    expect(pickFocus([a, b], { sessionId: "a", since: 0 }, 1, "b")).toBe("b")
    // Nothing followed (a restart): the shown one stays, no rotation; with none shown, the latest.
    expect(pickFocus([a, b], { sessionId: "a", since: 0 }, 10 * 60_000)).toBe("a")
    expect(pickFocus([a, b], undefined, 1)).toBe("b")
  })

  test("v103: a wait or a failure elsewhere takes the card at once; handled, the card goes back to the followed one", () => {
    const a = candidate("a", "running", 100)
    const ask = candidate("q", "waiting", 50, { waitingOn: "question", waitingSince: 50 })
    const approve = candidate("p", "waiting", 40, { waitingOn: "approval", waitingSince: 40 })
    const fail = candidate("f", "failed", 60, { endedAt: 60 })
    expect(pickFocus([a, ask], { sessionId: "a", since: 0 }, 100, "a")).toBe("q")
    expect(pickFocus([a, ask, approve], { sessionId: "q", since: 0 }, 100, "a")).toBe("p")
    expect(pickFocus([a, candidate("q", "running", 120)], { sessionId: "q", since: 100 }, 130, "a")).toBe("a")
    expect(pickFocus([a, fail], { sessionId: "a", since: 0 }, 100, "a")).toBe("f")
    // A failure keeps the card for 5 minutes, then the followed session has it back.
    expect(pickFocus([a, fail], { sessionId: "f", since: 60 }, 60 + FOLLOW_HOLD_MS - 1, "a")).toBe("f")
    expect(pickFocus([a, fail], { sessionId: "f", since: 60 }, 60 + FOLLOW_HOLD_MS, "a")).toBe("a")
  })

  test("v103: the followed session's 做完 holds 5 minutes while another runs, then the latest running one is followed", () => {
    const done = candidate("a", "done", 1_000, { endedAt: 1_000 })
    const b = candidate("b", "running", 900)
    const c = candidate("c", "running", 1_200)
    expect(pickFocus([done, b, c], { sessionId: "a", since: 0 }, 1_000 + FOLLOW_HOLD_MS - 1, "a")).toBe("a")
    expect(pickFocus([done, b, c], { sessionId: "a", since: 0 }, 1_000 + FOLLOW_HOLD_MS, "a")).toBe("c")
    // From there it stays: a later event on b does not rotate the card.
    expect(pickFocus([done, candidate("b", "running", 5_000_000), c], { sessionId: "c", since: 0 }, 2 * FOLLOW_HOLD_MS, "a")).toBe("c")
  })

  test("v103: all done, the followed result stays; waits of one rank go first come, first served", () => {
    const a = candidate("a", "done", 100, { endedAt: 100 })
    const b = candidate("b", "done", 200, { endedAt: 200 })
    expect(pickFocus([a, b], undefined, 300, "a")).toBe("a")
    expect(pickFocus([a, b], undefined, 300)).toBe("b")
    const early = candidate("e", "waiting", 900, { waitingOn: "approval", waitingSince: 10 })
    const late = candidate("l", "waiting", 100, { waitingOn: "approval", waitingSince: 20 })
    expect(pickFocus([late, early], undefined, 30)).toBe("e")
  })

  test("v103: 1/3 counts the card's sessions in the order they first showed up", () => {
    const all = [
      candidate("b", "running", 9, { seenAt: 2 }),
      candidate("a", "done", 9, { endedAt: 9, seenAt: 1 }),
      candidate("c", "waiting", 9, { waitingOn: "question", seenAt: 3 }),
    ]
    expect(positionOf(all, "b")).toEqual({ position: 2, total: 3 })
    expect(positionOf(all, "c")).toEqual({ position: 3, total: 3 })
    expect(positionOf(all, "zz")).toBeUndefined()
    expect(positionOf([all[0]!], "b")).toEqual({ position: 1, total: 1 })
  })

  test("v103: plan progress is the item in progress (or the next one) out of all, with its text", () => {
    expect(planProgress([])).toBeUndefined()
    const entries = [
      { content: "读代码", status: "completed" as const },
      { content: "改 pickFocus", status: "completed" as const },
      { content: "补测试", status: "in_progress" as const },
      { content: "跑全部测试", status: "pending" as const },
    ]
    expect(planProgress(entries)).toEqual({ index: 3, total: 4, item: "补测试" })
    expect(planProgress(entries.map((entry) => ({ ...entry, status: entry.status === "in_progress" ? ("pending" as const) : entry.status })))).toEqual({
      index: 3,
      total: 4,
      item: "补测试",
    })
    expect(planProgress(entries.map((entry) => ({ ...entry, status: "completed" as const })))).toEqual({ index: 4, total: 4 })
  })

  test("a waiting session takes the card at once; a second one does not take it back", () => {
    const one = [candidate("a", "running", 300), candidate("b", "waiting", 100, { waitingOn: "approval" })]
    expect(pickFocus(one, { sessionId: "a", since: 0 }, 1)).toBe("b")
    const two = [candidate("a", "waiting", 300, { waitingOn: "approval" }), candidate("b", "waiting", 100, { waitingOn: "approval" })]
    expect(pickFocus(two, { sessionId: "b", since: 0 }, 1)).toBe("b")
  })

  test("v79: a told waiting session gives the main area to running work after 5 min (question) or 15 min (approval)", () => {
    const ask = candidate("ask", "waiting", 100, { waitingOn: "question", waitingSince: 0 })
    const approve = candidate("approve", "waiting", 100, { waitingOn: "approval", waitingSince: 0 })
    const run = candidate("run", "running", 200)
    const shownAsk = { sessionId: "ask", since: 0 }
    expect(pickFocus([ask, run], shownAsk, YIELD_QUESTION_MS - 1)).toBe("ask")
    expect(pickFocus([ask, run], shownAsk, YIELD_QUESTION_MS)).toBe("run")
    expect(pickFocus([approve, run], { sessionId: "approve", since: 0 }, YIELD_QUESTION_MS)).toBe("approve")
    expect(pickFocus([approve, run], { sessionId: "approve", since: 0 }, YIELD_APPROVAL_MS)).toBe("run")
    // Alone it keeps the card, and it still outranks a finished turn.
    expect(pickFocus([ask, candidate("done", "done", 300, { endedAt: 300 })], shownAsk, YIELD_APPROVAL_MS)).toBe("ask")
    // A new wait elsewhere takes the card from a yielded one.
    const fresh = candidate("fresh", "waiting", 400, { waitingOn: "question", waitingSince: YIELD_QUESTION_MS })
    expect(pickFocus([ask, run, fresh], { sessionId: "run", since: 0 }, YIELD_QUESTION_MS + 1)).toBe("fresh")
    // Yielded, it is still counted as waiting in the bottom line.
    expect(othersOf([ask, run], "run").waiting).toBe(1)
  })

  test("compact summary preserves one hundred active sessions and distinct known waits", () => {
    const all = Array.from({ length: 100 }, (_, i) => candidate(String(i), "running", i))
    all[1] = candidate("1", "waiting", 1)
    all[2] = candidate("2", "waiting", 2, { waitingOn: "question" })
    all[3] = candidate("3", "waiting", 3, { waitingOn: "approval" })
    expect(othersOf(all, "0")).toMatchObject({ activeTotal: 100, waitKinds: ["approval", "question"] })
    expect(othersOf(all, "0").wait).toBeUndefined()
    const both = candidate("other", "waiting", 2, { waitingOn: "approval", alsoWaitingForReply: true })
    expect(othersOf([all[0]!, both], "0").waitKinds).toEqual(["approval", "question"])
  })

  test("others counts running and waiting sessions, latest first", () => {
    const all = [
      candidate("focus", "running", 50),
      candidate("old", "running", 10),
      candidate("new", "waiting", 40, { waitingOn: "approval" }),
      candidate("mid", "running", 20),
      candidate("done", "done", 90, { endedAt: 90 }),
    ]
    // The waiting one is named on its own line, so the running line names only running sessions.
    expect(othersOf(all, "focus")).toEqual({ activeTotal: 4, waitKinds: ["approval"], count: 3, waiting: 1, sessionIds: ["mid", "old"], wait: { sessionId: "new", kind: "approval" } })
    // Without the line (a gateway that predates it) every other session is named, latest first.
    expect(othersOf(all, "focus", false)).toEqual({ activeTotal: 4, waitKinds: ["approval"], count: 3, waiting: 1, sessionIds: ["new", "mid"] })
  })

  test("v79: others.wait names the session that has waited longest, even when the main area is itself waiting", () => {
    const focus = candidate("focus", "waiting", 90, { waitingOn: "approval", waitingSince: 1 })
    const late = candidate("late", "waiting", 10, { waitingOn: "approval", waitingSince: 50 })
    const early = candidate("early", "waiting", 80, { waitingOn: "question", waitingSince: 20 })
    const run = candidate("run", "running", 99)
    expect(othersOf([focus, late, early, run], "focus").wait).toEqual({ sessionId: "early", kind: "question" })
    expect(othersOf([focus, late, run], "focus").wait).toEqual({ sessionId: "late", kind: "approval" })
    expect(othersOf([focus, run], "focus").wait).toBeUndefined()
  })

  test("v80: under a waiting or failed main area, waiting excludes the main area and running = count - waiting", () => {
    // The widget derives 「另外 N 个在跑」 as count − waiting and 「还有 N 个在等你」 / the 在等你 row from waiting + wait.
    for (const focus of [
      candidate("focus", "waiting", 90, { waitingOn: "question", waitingSince: 80 }),
      candidate("focus", "failed", 90, { endedAt: 90 }),
    ]) {
      const other = candidate("other", "waiting", 40, { waitingOn: "approval", waitingSince: 30 })
      const run = candidate("run", "running", 60)
      const others = othersOf([focus, other, run], "focus")
      expect(others.count - others.waiting).toBe(1)
      expect(others.waiting).toBe(1)
      expect(others.wait).toEqual({ sessionId: "other", kind: "approval" })
      expect(others.sessionIds).toEqual(["run"])
    }
  })
})

describe("live card", () => {
  test("a continuation's prompt line is the notice in each phone's language", async () => {
    for (const [locale, notice] of [["en", "Background task finished"], ["ja", "バックグラウンドタスクが完了"], ["zh", "后台任务已完成"]]) {
      const h = harness()
      const id = h.session("迁移")
      h.card.turnStarted(id, "Subagent finished:\nAll 3 files", { continuation: true })
      h.card.register({ activityId: "act-1", pushToken: TOKEN, keepSeconds: 300, locale: locale!, deviceKey: SESSION_KEY })
      await waitFor(() => h.posts.length >= 1)
      expect(open(h.posts.at(-1)!.contentState.promptSealed, "prompt", id)).toBe(notice)
    }
  })

  test("the continuation notice matches the app's catalog in every language", () => {
    const catalog = JSON.parse(readFileSync(join(import.meta.dir, "./fixtures/app-catalog-alerts.json"), "utf8")) as {
      strings: Record<string, Record<string, string>>
    }
    const entry = catalog.strings["后台任务已完成"]
    for (const locale of APP_LOCALES) expect(continueNotice(locale)).toBe(entry[locale])
  })

  test("one card follows the computer: others line, stale date, sealed title and prompt", async () => {
    const h = harness()
    const first = h.session("修复登录跳转")
    const second = h.session("迁移脚本")
    h.card.turnStarted(first, "把登录跳转修好\n再补测试")
    h.advance(1000)
    h.card.turnStarted(second, "迁移")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    const frame = h.posts.at(-1)!
    expect(frame.event).toBe("update")
    expect(frame.staleDate).toBe(Math.floor(h.now() / 1000) + CARD_STALE_SECONDS)
    expect(frame.contentState.sessionId).toBe(second)
    expect(open(frame.contentState.agentSealed, "agent", second)).toBe("Claude Code")
    expect(open(frame.contentState.titleSealed, "title", second)).toBe("迁移脚本")
    expect(open(frame.contentState.promptSealed, "prompt", second)).toBe("迁移")
    expect(frame.contentState.others).toMatchObject({ count: 1, waiting: 0 })
    expect(open((frame.contentState.others as { titleSealed: string }).titleSealed, "others.title", second)).toBe("修复登录跳转")
  })

  test("an approval takes the card with one alert; later frames do not alert again", async () => {
    const h = harness()
    const a = h.session("A")
    const b = h.session("B")
    h.card.turnStarted(a, "a")
    h.card.turnStarted(b, "b")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    let notified = 0
    const carried = h.card.armPermission(a, { id: "req-1", tool: "Bash", detail: "rm -rf build", kind: "execute" }, () => notified++)
    expect(carried).toEqual(new Set([SESSION_KEY]))
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"))
    h.card.tool(b, { id: "t1", title: "bun test", kind: "execute", status: "running" })
    await Bun.sleep(40)
    const waiting = h.posts.filter((post) => post.contentState.phase === "waiting")
    expect(waiting.length).toBeGreaterThanOrEqual(2)
    expect(waiting.filter((post) => post.alert).length).toBe(1)
    expect(waiting.find((post) => post.alert)!.alert).toEqual({ titleKey: "需批准", bodyKey: "有一项操作等你批准" })
    expect(waiting[0]!.priority).toBe(10)
    expect(open((waiting[0]!.contentState.approval as { summarySealed: string }).summarySealed, "approval.summary", a, "req-1")).toBe("rm -rf build")
    expect(notified).toBe(0)
    // A second approval while the card shows the first: no card for it, the caller notifies.
    expect(h.card.armPermission(b, { id: "req-2", tool: "Bash", detail: "ls", kind: "execute" }, () => {}).size).toBe(0)
  })

  // v182 2304: an irreversible (or unknown-tier) approval waits on the card as 「等你确认」 with nothing to decide it with.
  test("a view-only approval waits on the card without an approval object, an alert or its request id", async () => {
    const h = harness()
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    let notified = 0
    const covered = h.card.armPermission(a, { id: "req-irr", tool: "Bash", detail: "git push --force", kind: "execute" }, () => notified++, { viewOnly: true })
    // No device is covered: the caller's view-only banner is the signal.
    expect(covered.size).toBe(0)
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"))
    await Bun.sleep(40)
    const waiting = h.posts.filter((post) => post.contentState.phase === "waiting")
    expect(waiting.length).toBeGreaterThanOrEqual(1)
    for (const post of waiting) {
      expect(post.contentState.viewOnly).toBe(true)
      expect(post.contentState.approval).toBeUndefined()
      expect(post.alert).toBeUndefined()
      // Not the id, the tool or the command: nothing a card button could release.
      expect(JSON.stringify(post.contentState)).not.toContain("req-irr")
    }
    expect(waiting[0]!.priority).toBe(10)
    expect(notified).toBe(0)
    // Answered in the app: the card runs again and the flag goes.
    h.card.settle(a, "req-irr")
    await waitFor(() => h.posts.at(-1)!.contentState.phase === "running")
    expect(h.posts.at(-1)!.contentState.viewOnly).toBeUndefined()
  })

  test("a view-only approval counts as waiting beside another session's approval", async () => {
    const h = harness()
    const a = h.session("A")
    const b = h.session("B")
    h.card.turnStarted(a, "a")
    h.card.turnStarted(b, "b")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.armPermission(a, { id: "req-a", tool: "Bash", detail: "ls", kind: "execute" }, () => {})
    h.card.status(a, "waiting")
    h.card.armPermission(b, { id: "req-b", tool: "Bash", detail: "rm -rf /", kind: "execute" }, () => {}, { viewOnly: true })
    h.card.status(b, "waiting")
    await waitFor(() => h.posts.some((post) => (post.contentState.others as { waiting?: number } | undefined)?.waiting === 1))
    const last = h.posts.at(-1)!
    expect(last.contentState.sessionId).toBe(a)
    expect((last.contentState.approval as { requestId: string }).requestId).toBe("req-a")
    expect((last.contentState.others as { wait?: { sessionId: string; kind: string } }).wait).toMatchObject({ sessionId: b, kind: "approval" })
  })

  // Security review 11-11: the requestId rides in the clear, so a gateway could pair an old sealed `ls` with the id of a
  // current `rm -rf ~`; the phone would show `ls` and 批准 would release the other command.
  test("a sealed command opens only beside the requestId, session and field it was sealed for", async () => {
    const h = harness()
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.armPermission(a, { id: "req-old", tool: "Bash", detail: "ls", kind: "execute" }, () => {})
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => (post.contentState.approval as { requestId?: string } | undefined)?.requestId === "req-old"))
    h.card.settle(a, "req-old")
    h.card.status(a, "running")
    h.card.armPermission(a, { id: "req-new", tool: "", detail: "rm -rf ~", kind: "execute" }, () => {})
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => (post.contentState.approval as { requestId?: string } | undefined)?.requestId === "req-new"))
    type Approval = { requestId: string; toolSealed: string; summarySealed: string }
    const approval = (id: string) => h.posts.map((post) => post.contentState.approval as Approval | undefined).find((it) => it?.requestId === id)!
    const old = approval("req-old")
    const current = approval("req-new")
    expect(open(current.summarySealed, "approval.summary", a, "req-new")).toBe("rm -rf ~")
    // An empty tool name is still sealed: the phone needs one bound field to open before it offers 批准.
    expect(open(current.toolSealed, "approval.tool", a, "req-new")).toBe("")
    // The swap: old ciphertext, current id. It does not open, so the phone shows no command and no 批准.
    expect(() => open(old.summarySealed, "approval.summary", a, "req-new")).toThrow()
    expect(() => open(old.toolSealed, "approval.tool", a, "req-new")).toThrow()
    // Nor under another session, as another field, or with no binding at all (the v1 box).
    expect(() => open(current.summarySealed, "approval.summary", "other-session", "req-new")).toThrow()
    expect(() => open(current.summarySealed, "step", a, "req-new")).toThrow()
    expect(() => openBytes(SESSION_KEY, current.summarySealed)).toThrow()
  })

  test("identical running and completed tool updates do not add progress pushes", async () => {
    const h = harness()
    const id = h.session("build")
    h.card.turnStarted(id, "build the app")
    h.register()
    await waitFor(() => h.posts.length === 1)
    const tool = { id: "build", title: "Build", kind: "execute", status: "running" } as const
    h.card.tool(id, tool)
    await waitFor(() => h.posts.length >= 2)
    const initial = h.posts.length
    const originalStep = h.posts.at(-1)!.contentState.stepStartedAt
    for (let i = 0; i < 5; i++) {
      h.advance(2_000)
      h.card.tool(id, tool)
      await Bun.sleep(15)
    }
    expect(h.posts).toHaveLength(initial)
    h.card.tool(id, { ...tool, status: "completed" })
    await waitFor(() => h.posts.length > initial)
    expect(h.posts.at(-1)!.contentState.stepStartedAt).toBe(originalStep)
    const completed = h.posts.length
    h.advance(2_000)
    h.card.tool(id, { ...tool, status: "completed" })
    await Bun.sleep(25)
    expect(h.posts).toHaveLength(completed)
    expect(h.card.armPermission(id, { id: "next", tool: "Bash", detail: "next step", kind: "execute" }, () => {}).size).toBe(1)
    await waitFor(() => h.posts.at(-1)?.contentState.phase === "waiting")
    h.card.settle(id, "next")
    h.card.status(id, "idle", { phase: "done" })
    await waitFor(() => h.posts.at(-1)?.contentState.phase === "done")
    await h.card.abandonAll()
  })

  test("a restart adopts the card it left: no end, and the resumed turn updates the same activity", async () => {
    const h = harness()
    h.store.putLiveCard({ device_key: SESSION_KEY, activity_id: "act-1", push_token: TOKEN, keep_seconds: 300, locale: "zh", started_at: h.now() - 60_000, focus_session: null, state: null })
    h.card.adoptAll(200)
    await Bun.sleep(30)
    expect(h.posts.some((post) => post.event === "end")).toBe(false)
    const a = h.session("A")
    h.card.turnStarted(a, "continue", { continuation: true })
    await waitFor(() => h.posts.some((post) => post.event === "update" && post.contentState.phase === "running"))
    expect(h.posts.every((post) => post.token === undefined || post.token === TOKEN)).toBe(true)
    await Bun.sleep(250)
    expect(h.posts.some((post) => post.event === "end")).toBe(false)
    expect(h.store.liveCard(SESSION_KEY)?.push_token).toBe(TOKEN)
    await h.card.abandonAll()
  })

  test("a restart with nothing resumed ends the adopted card once the hold runs out", async () => {
    const h = harness()
    h.store.putLiveCard({ device_key: SESSION_KEY, activity_id: "act-1", push_token: TOKEN, keep_seconds: 300, locale: "zh", started_at: h.now() - 60_000, focus_session: null, state: null })
    h.card.adoptAll(40)
    await Bun.sleep(20)
    expect(h.posts).toHaveLength(0)
    await waitFor(() => h.posts.some((post) => post.event === "end"))
    await waitFor(() => h.store.liveCard(SESSION_KEY) === null)
  })

  test("done stays on the card, a new turn reuses the token, and the stay's end ends the card", async () => {
    const h = harness()
    const a = h.session("A")
    h.card.turnStarted(a, "go")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.status(a, "idle", { phase: "done", result: "登录后回跳改成读 next 参数。后面", changes: { added: 26, removed: 2, files: 3 } })
    let notified = 0
    expect(h.card.takeResult(a, () => notified++).size).toBe(1)
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "done"))
    const done = h.posts.find((post) => post.contentState.phase === "done")!
    expect(done.event).toBe("update")
    expect(done.priority).toBe(10)
    expect(done.alert).toBeUndefined()
    expect(open(done.contentState.resultSealed, "result", a)).toBe("登录后回跳改成读 next 参数。")
    expect(done.contentState.changes).toEqual({ added: 26, removed: 2, files: 3 })
    expect(Number(done.contentState.dismissAt) - Number(done.contentState.endedAt)).toBeCloseTo(300, 3)
    // Within the stay a new turn: same card, back to running, no end.
    h.advance(60_000)
    h.card.turnStarted(a, "again")
    await waitFor(() => h.posts.at(-1)!.contentState.phase === "running")
    expect(h.posts.some((post) => post.event === "end")).toBe(false)
    h.card.status(a, "idle", { phase: "done" })
    await waitFor(() => h.posts.filter((post) => post.contentState.phase === "done").length === 2)
    // Past the stay with nothing running, the next look ends it.
    h.advance(301_000)
    h.card.forget("nobody")
    await waitFor(() => h.posts.some((post) => post.event === "end"))
    expect(h.store.listLiveCards()).toHaveLength(0)
    expect(notified).toBe(0)
  })

  test("a failed turn beats a running one and carries its reason", async () => {
    const h = harness()
    const a = h.session("A")
    const b = h.session("B")
    h.card.turnStarted(a, "a")
    h.card.turnStarted(b, "b")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.status(a, "idle", { phase: "failed", result: "Error: usage", reason: { code: "usage_limit", resetsAt: 1_800_000_900_000 } })
    expect(h.card.takeResult(a, () => {}).size).toBe(1)
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "failed"))
    const failed = h.posts.find((post) => post.contentState.phase === "failed")!
    expect(failed.contentState.sessionId).toBe(a)
    expect(failed.alert?.titleKey).toBe("失败")
    expect(JSON.parse(open(failed.contentState.reasonSealed, "reason", a))).toEqual({ code: "usage_limit", resetsAt: 1_800_000_900_000 })
    expect(failed.contentState.others).toMatchObject({ count: 1 })
  })

  // Second review #41: the card showed rudderd's Chinese failure text in every language.
  test("a failed turn's copy rides sealed beside its text, and an oversized one is left out", async () => {
    const h = harness()
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    const copy = { code: "agent_unavailable", args: { agent: "Kimi", reason: "未找到命令 kimi" }, text: "Kimi 不可用：未找到命令 kimi" }
    h.card.status(a, "idle", { phase: "failed", result: copy.text, copy })
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "failed"))
    const failed = h.posts.find((post) => post.contentState.phase === "failed")!
    expect(open(failed.contentState.resultSealed, "result", a)).toBe("Kimi 不可用：未找到命令 kimi")
    expect(JSON.parse(open(failed.contentState.resultCopySealed, "resultCopy", a))).toEqual(copy)


    const g = harness()
    const b = g.session("B")
    g.card.turnStarted(b, "b")
    g.register()
    await waitFor(() => g.posts.length >= 1)
    const long = { code: "agent_failed", args: { detail: "x".repeat(800) }, text: "失败" }
    g.card.status(b, "idle", { phase: "failed", result: "失败", copy: long })
    await waitFor(() => g.posts.some((post) => post.contentState.phase === "failed"))
    const cut = g.posts.find((post) => post.contentState.phase === "failed")!
    expect(open(cut.contentState.resultSealed, "result", b)).toBe("失败")
    expect(cut.contentState.resultCopySealed).toBeUndefined()
  })

  test("an answered question gives the card back at once", async () => {
    const h = harness()
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.armQuestion(a, { id: "q-1", questions: [{ question: "哪个？" }] }, () => {})
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"))
    const before = h.posts.length
    h.card.settle(a, "q-1")
    await waitFor(() => h.posts.slice(before).some((post) => post.contentState.phase === "running"))
    // 2026-11-20 (device): the frame that leaves 等你回答 goes at priority 10; at 5 the phone held it back and the island
    // kept the question until the agent's next reply.
    const back = h.posts.slice(before).find((post) => post.contentState.phase === "running")!
    expect(back.priority).toBe(10)
    expect(back.contentState.question).toBeUndefined()
  })

  test("2026-11-20: an answered approval leaves 等你批准 at priority 10, even when a newer plain frame replaces it", async () => {
    let release: () => void = () => {}
    let hold = false
    const h = harness(async () => {
      if (hold) await new Promise<void>((resolve) => (release = resolve))
      return new Response(JSON.stringify({ ok: true }))
    })
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    // The approval's post hangs, so the answered frame waits behind it and a step frame replaces it.
    hold = true
    h.card.armPermission(a, { id: "req-1", tool: "Bash", detail: "rm", kind: "execute" }, () => {})
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"))
    const before = h.posts.length
    h.card.settle(a, "req-1")
    h.card.tool(a, { id: "t1", title: "bun test", kind: "execute", status: "running" })
    await Bun.sleep(30)
    hold = false
    release()
    await waitFor(() => h.posts.slice(before).some((post) => post.contentState.phase === "running"))
    const back = h.posts.slice(before).find((post) => post.contentState.phase === "running")!
    expect(back.priority).toBe(10)
    expect(back.contentState.approval).toBeUndefined()
    // Once out of the wait, steps go back to priority 5.
    const after = h.posts.length
    h.card.tool(a, { id: "t2", title: "git status", kind: "execute", status: "running" })
    await waitFor(() => h.posts.length > after)
    expect(h.posts.at(-1)!.priority).toBe(5)
  })

  test("a done turn while another runs is absorbed silently while the card is deliverable", async () => {
    const absorbed: Array<{ deviceKey: string; sessionId: string; kind: string; reason: string }> = []
    const h = harness(undefined, {
      onNoticeAbsorbed: (info) => absorbed.push(info),
    })
    const a = h.session("A")
    const b = h.session("B")
    h.card.turnStarted(a, "a")
    h.card.turnStarted(b, "b")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.status(a, "idle", { phase: "done" })
    // Approved policy (2026-12-23): non-focused done is absorbed when a phone holds an active deliverable card.
    expect(h.card.takeResult(a, () => {}).size).toBe(1)
    expect(absorbed).toEqual([{ deviceKey: SESSION_KEY, sessionId: a, kind: "done", reason: "card_active_absorbs_done" }])
  })

  test("a focused done turn updates silently at priority 10 with no alert, deliveryId, or fallback", async () => {
    const absorbed: Array<{ deviceKey: string; sessionId: string; kind: string; reason: string }> = []
    const h = harness(undefined, {
      onNoticeAbsorbed: (info) => absorbed.push(info),
    })
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    let fallbackPrepared = 0
    let fallbackSent = 0
    h.card.status(a, "idle", { phase: "done", result: "All done.", atomicFallback: true })
    expect(
      h.card.takeResult(a, () => fallbackSent++, {
        prepare: () => {
          fallbackPrepared += 1
          return { ciphertext: "c2VhbGVk", collapseId: "done-1" }
        },
      }).size,
    ).toBe(1)
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "done"))
    const done = h.posts.find((post) => post.contentState.phase === "done")!
    expect(done.priority).toBe(10)
    expect(done.alert).toBeUndefined()
    expect(done.deliveryId).toBeUndefined()
    expect((done as unknown as { fallback?: unknown }).fallback).toBeUndefined()
    expect(fallbackPrepared).toBe(0)
    expect(fallbackSent).toBe(0)
    expect(absorbed).toEqual([{ deviceKey: SESSION_KEY, sessionId: a, kind: "done", reason: "done_silent" }])
  })

  test("a question alerts with 等你回答, and without an alert on a gateway that predates it", async () => {
    // Older than B-4, so older than keyed alerts too: the keyed alert, then the plain one, are refused.
    const h = harness((body) =>
      (body.alert?.titleKey ?? body.alert?.title) === "等你回答"
        ? new Response(JSON.stringify({ error: "bad_request", message: "alert must be one of the fixed Live Activity texts" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true })),
    )
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    expect(h.card.armQuestion(a, { id: "q-1", questions: [{ question: "内存还是 Redis？" }] }, () => {}).size).toBe(1)
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.filter((post) => post.contentState.question).length >= 3)
    const asked = h.posts.filter((post) => post.contentState.question)
    expect(asked[0]!.alert?.titleKey).toBe("等你回答")
    expect(asked[1]!.alert?.title).toBe("等你回答")
    expect(asked[2]!.alert).toBeUndefined()
    expect(open((asked[2]!.contentState.question as { titleSealed: string }).titleSealed, "question.title", a, "q-1")).toBe("内存还是 Redis？")
  })

  test("alerts go as keys the phone translates; a gateway that predates keys gets the paired language's text", async () => {
    const h = harness((body) =>
      body.alert?.titleKey !== undefined
        ? new Response(JSON.stringify({ error: "bad_request", message: "alert must be one of the fixed Live Activity texts" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true })),
    )
    const id = h.session("Ask")
    h.card.turnStarted(id, "go")
    h.card.register({ activityId: "act-1", pushToken: TOKEN, keepSeconds: 300, locale: "en", deviceKey: SESSION_KEY })
    await waitFor(() => h.posts.length >= 1)
    h.card.armPermission(id, { id: "req-1", tool: "Bash", detail: "rm -rf build", kind: "execute" }, () => {})
    h.card.status(id, "waiting")
    await waitFor(() => h.posts.filter((post) => post.alert).length >= 2)
    const alerted = h.posts.filter((post) => post.alert)
    expect(alerted[0]!.alert).toEqual({ titleKey: "需批准", bodyKey: "有一项操作等你批准" })
    expect(alerted[1]!.alert).toEqual({ title: "Needs approval", body: "An action is waiting for your approval" })
    // Remembered: the next alert goes plain at once.
    h.card.settle(id, "req-1")
    h.card.status(id, "idle", { phase: "failed", result: "boom" })
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "failed" && post.alert))
    expect(h.posts.find((post) => post.contentState.phase === "failed" && post.alert)!.alert).toEqual({ title: "Failed", body: "This turn did not finish" })
    expect(h.posts.filter((post) => post.alert?.titleKey !== undefined)).toHaveLength(1)
  })

  test("100 concurrent sessions reach the phone and an older gateway retries the capped payload", async () => {
    const h = harness(body => {
      const others = body.contentState.others as { activeTotal?: number } | undefined
      if (others?.activeTotal !== undefined) {
        return new Response(JSON.stringify({ error: "bad_request", message: "contentState.others carries only count, waiting, titleSealed and wait" }), { status: 400 })
      }
      return new Response(JSON.stringify({ ok: true }))
    })
    for (let index = 0; index < 100; index++) h.card.turnStarted(h.session(String(index)), "run")
    h.register()
    await waitFor(() => h.posts.length >= 2)
    expect(h.posts[0]!.contentState.arcTick).toBe(0)
    expect(h.posts[0]!.contentState.others).toMatchObject({ count: 50, activeTotal: 100 })
    expect(h.posts[1]!.contentState.others).not.toHaveProperty("activeTotal")
    await h.card.abandonAll()
  })

  test("v79: the card names the earliest other wait, and drops it on a gateway that predates it", async () => {
    let refused = 0
    const h = harness((body) => {
      if ((body.contentState.others as { wait?: unknown } | undefined)?.wait === undefined) return new Response(JSON.stringify({ ok: true }))
      refused++
      return new Response(JSON.stringify({ error: "bad_request", message: "contentState.others carries only count, waiting and titleSealed" }), { status: 400 })
    })
    const a = h.session("修复登录跳转")
    const b = h.session("迁移脚本")
    h.card.turnStarted(a, "a")
    h.card.turnStarted(b, "b")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.armQuestion(a, { id: "q-a", questions: [{ question: "哪个？" }] }, () => {})
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"))
    h.advance(1000)
    h.card.armPermission(b, { id: "req-b", tool: "Bash", detail: "ls", kind: "execute" }, () => {})
    h.card.status(b, "waiting")
    await waitFor(() => refused === 1 && h.posts.at(-1)!.contentState.others !== undefined)
    await Bun.sleep(40)
    const at = h.posts.findIndex((post) => (post.contentState.others as { wait?: unknown } | undefined)?.wait !== undefined)
    const [sent, retried] = h.posts.slice(at, at + 2)
    // The approval takes the main area; the question beside it is named, then the retry goes without the line.
    expect(sent!.contentState.sessionId).toBe(b)
    const wait = (sent!.contentState.others as { wait: { sessionId: string; kind: string; titleSealed: string } }).wait
    expect(wait).toMatchObject({ sessionId: a, kind: "question" })
    expect(open(wait.titleSealed, "others.wait.title", a)).toBe("修复登录跳转")
    expect(retried!.contentState.others).toMatchObject({ count: 1, waiting: 1 })
    expect((retried!.contentState.others as { wait?: unknown }).wait).toBeUndefined()
    // Not offered again in this process.
    h.card.tool(b, { id: "t1", title: "x", kind: "execute", status: "running" })
    h.advance(1000)
    h.card.status(a, "waiting")
    await Bun.sleep(40)
    expect(refused).toBe(1)
  })

  test("2026-11-20: a quiet turn keeps the card fresh: heartbeats well inside the stale window, priority 10 before it can lapse", async () => {
    // The island said 「电脑没回应」 during a quiet command: a 150 s priority-5 beat held back by the phone outlived 180 s.
    expect(CARD_HEARTBEAT_MS * 4).toBeLessThanOrEqual(CARD_STALE_SECONDS * 1000)
    expect(CARD_SURE_MS + 2 * CARD_HEARTBEAT_MS).toBeLessThanOrEqual(CARD_STALE_SECONDS * 1000)
    // Fake clock: one heartbeat interval of real time stands for 60 s.
    const h = harness(undefined, { heartbeatMs: 40 })
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    expect(h.posts[0]!.priority).toBe(5)
    const beat = async () => {
      const before = h.posts.length
      h.advance(CARD_HEARTBEAT_MS)
      await waitFor(() => h.posts.length > before)
      return h.posts.at(-1)!
    }
    // 60 s, 120 s: plain beats, each pushing the stale date out again.
    for (let i = 0; i < 2; i++) {
      const frame = await beat()
      expect(frame.priority).toBe(5)
      expect(frame.contentState.arcTick).toBe(i + 1)
      expect(frame.staleDate).toBe(Math.floor(h.now() / 1000) + CARD_STALE_SECONDS)
      expect(frame.alert).toBeUndefined()
    }
    // 180 s since the card was made: this beat goes at 10, silently, so a held priority-5 beat cannot make it lapse.
    const sure = await beat()
    expect(sure.priority).toBe(10)
    expect(sure.alert).toBeUndefined()
    // The next ones are plain again until another 180 s pass.
    expect((await beat()).priority).toBe(5)
    expect((await beat()).priority).toBe(5)
    expect((await beat()).priority).toBe(10)
  })

  test("2026-11-20: an alert frame counts as the priority-10 frame; the next sure one is 180 s after it", async () => {
    const h = harness(undefined, { heartbeatMs: 40 })
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.advance(CARD_HEARTBEAT_MS)
    h.card.armPermission(a, { id: "r1", tool: "Bash", detail: "rm", kind: "execute" }, () => {})
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => post.priority === 10))
    h.card.settle(a, "r1")
    h.card.status(a, "running")
    await waitFor(() => h.posts.at(-1)!.contentState.phase === "running")
    const alerted = h.posts.length
    for (let i = 0; i < 2; i++) {
      const before = h.posts.length
      h.advance(CARD_HEARTBEAT_MS)
      await waitFor(() => h.posts.length > before)
    }
    expect(h.posts.slice(alerted).every((post) => post.priority === 5)).toBe(true)
    const before = h.posts.length
    h.advance(CARD_HEARTBEAT_MS)
    await waitFor(() => h.posts.length > before)
    expect(h.posts.at(-1)!.priority).toBe(10)
  })

  test("2026-11-20: a heartbeat lost to ECONNRESET is sent again soon, not left to lapse", async () => {
    let failures = 2
    const h = harness(
      () => {
        if (failures > 0) {
          failures--
          throw new Error("ECONNRESET: The socket connection was closed unexpectedly")
        }
        return new Response(JSON.stringify({ ok: true }))
      },
      { heartbeatMs: 10_000, retryMs: 30 },
    )
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    // Each failed attempt waits for the next backoff slot.
    await waitFor(() => h.posts.length >= 2)
    h.advance(CARD_RETRY_MS)
    await waitFor(() => h.posts.length >= 3)
    expect(h.posts.at(-1)!.staleDate).toBe(Math.floor(h.now() / 1000) + CARD_STALE_SECONDS)
    expect(CARD_RETRY_MS).toBeLessThan(CARD_HEARTBEAT_MS)
  })

  test("2026-11-20: a gateway 5xx is retried soon; a 4xx is not", async () => {
    let status = 502
    const h = harness(() => new Response(JSON.stringify({ error: "x" }), { status }), { retryMs: 30 })
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    status = 200
    await waitFor(() => h.posts.length >= 2)
    const other = harness(() => new Response(JSON.stringify({ error: "bad" }), { status: 400 }), { retryMs: 30 })
    const b = other.session("B")
    other.card.turnStarted(b, "b")
    other.register()
    await waitFor(() => other.posts.length >= 1)
    await Bun.sleep(120)
    expect(other.posts.length).toBe(1)
  })

  test("a failing push sends the notification the card stood in for", async () => {
    const h = harness(() => new Response(JSON.stringify({ error: "upstream" }), { status: 502 }))
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await Bun.sleep(30)
    let notified = 0
    // The register frame already failed: the card is not a channel, the caller notifies.
    expect(h.card.armPermission(a, { id: "r", tool: "Bash", detail: "x", kind: "execute" }, () => notified++).size).toBe(0)
  })

  test("superseded frames are not sent: after a slow post only the latest state goes", async () => {
    let release: (() => void) | undefined
    const h = harness((body) => {
      if (body.contentState.stepSealed === undefined || release) return new Response(JSON.stringify({ ok: true }))
      return new Promise((resolve) => {
        release = () => resolve(new Response(JSON.stringify({ ok: true })))
      })
    })
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.tool(a, { id: "t1", title: "step one", kind: "execute", status: "running" })
    await waitFor(() => release !== undefined)
    h.card.tool(a, { id: "t2", title: "step two", kind: "execute", status: "running" })
    await Bun.sleep(30)
    h.card.tool(a, { id: "t3", title: "step three", kind: "execute", status: "running" })
    await Bun.sleep(30)
    release!()
    const step = (post: Posted) => (post.contentState.stepSealed ? open(post.contentState.stepSealed, "step", a) : undefined)
    await waitFor(() => h.posts.some((post) => step(post) === "step three"))
    expect(h.posts.map(step).filter((text) => text !== undefined)).toEqual(["step one", "step three"])
  })

  test("an approval does not wait behind a hung post; the hung one is aborted, not retried", async () => {
    let hung = 0
    const h = harness((body, signal) => {
      if (body.contentState.stepSealed === undefined || body.contentState.phase !== "running") return new Response(JSON.stringify({ ok: true }))
      hung++
      // A gateway that never answers: only the caller's abort (or its 10 s timeout) ends the request.
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason))
      })
    })
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.tool(a, { id: "t1", title: "step one", kind: "execute", status: "running" })
    await waitFor(() => hung === 1)
    let notified = 0
    expect(h.card.armPermission(a, { id: "req-1", tool: "Bash", detail: "rm -rf build", kind: "execute" }, () => notified++).size).toBe(1)
    const asked = Date.now()
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"), 500)
    expect(Date.now() - asked).toBeLessThan(500)
    const approval = h.posts.find((post) => post.contentState.phase === "waiting")!
    expect(approval.priority).toBe(10)
    expect(approval.alert).toEqual({ titleKey: "需批准", bodyKey: "有一项操作等你批准" })
    await Bun.sleep(30)
    // The aborted frame is not retried after the approval, and the approval's own fallback stays unsent.
    expect(hung).toBe(1)
    expect(h.posts.at(-1)!.contentState.phase).toBe("waiting")
    expect(notified).toBe(0)
    // The aborted post may still land after the approval: the waiting state goes once more, silently.
    await waitFor(() => h.posts.filter((post) => post.contentState.phase === "waiting").length === 2, 500)
    const again = h.posts.at(-1)!
    expect((again.contentState.approval as { requestId: string }).requestId).toBe("req-1")
    expect(again.alert).toBeUndefined()
    await Bun.sleep(150)
    expect(h.posts.filter((post) => post.contentState.phase === "waiting")).toHaveLength(2)
    expect(hung).toBe(1)
  })

  test("the approval is not sent again once something newer went out", async () => {
    let hung = 0
    const h = harness((body, signal) => {
      if (hung > 0 || body.contentState.stepSealed === undefined || body.contentState.phase !== "running") return new Response(JSON.stringify({ ok: true }))
      hung++
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason))
      })
    })
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.tool(a, { id: "t1", title: "step one", kind: "execute", status: "running" })
    await waitFor(() => hung === 1)
    h.card.armPermission(a, { id: "req-1", tool: "Bash", detail: "rm -rf build", kind: "execute" }, () => {})
    h.card.status(a, "waiting")
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"), 500)
    // Answered before the re-send is due: the running frame is the last word.
    h.card.settle(a, "req-1")
    h.card.status(a, "running")
    await waitFor(() => h.posts.at(-1)!.contentState.phase === "running", 500)
    await Bun.sleep(150)
    expect(h.posts.filter((post) => post.contentState.phase === "waiting")).toHaveLength(1)
    expect(h.posts.at(-1)!.contentState.phase).toBe("running")
  })

  test("v103: the card follows the session last sent to; a continuation or another session's steps do not move it", async () => {
    const h = harness()
    const a = h.session("迁移脚本")
    const b = h.session("拆会话层")
    h.card.turnStarted(a, "迁移")
    h.advance(1000)
    h.card.turnStarted(b, "拆")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    expect(h.posts.at(-1)!.contentState.sessionId).toBe(b)
    h.advance(1000)
    h.card.turnStarted(a, "再迁一次")
    await waitFor(() => h.posts.at(-1)!.contentState.sessionId === a)
    h.advance(60_000)
    h.card.tool(b, { id: "t1", title: "bun test", kind: "execute", status: "running" })
    h.card.turnStarted(b, "Subagent finished", { continuation: true })
    h.advance(10 * 60_000)
    h.card.tool(b, { id: "t2", title: "bun test", kind: "execute", status: "running" })
    await Bun.sleep(40)
    expect(h.posts.at(-1)!.contentState.sessionId).toBe(a)
    await h.card.abandonAll()
  })

  test("v235: a running card says when its turn stalled, and drops it once the turn moves or ends", async () => {
    const h = harness()
    const a = h.session("改")
    h.card.turnStarted(a, "改")
    h.card.stalled(a, true)
    h.register()
    await waitFor(() => h.posts.at(-1)?.contentState.stalled === true)
    h.card.stalled(a, false)
    await waitFor(() => h.posts.at(-1)!.contentState.stalled === undefined)
    // 停止并继续: the next turn starts before the stalled one reports its end.
    h.card.stalled(a, true)
    await waitFor(() => h.posts.at(-1)!.contentState.stalled === true)
    h.card.turnStarted(a, "continue", { continuation: true })
    await waitFor(() => h.posts.at(-1)!.contentState.stalled === undefined)
    await h.card.abandonAll()
  })

  test("v103: the card carries 1/3, the project, and plan progress; the gateway sees only numbers and sealed text", async () => {
    const h = harness()
    const a = h.store.createSession({ title: "迁移脚本", agent: "claude", cwd: "/Users/tester/Projects/rudder" }).id
    const b = h.session("拆会话层")
    h.card.turnStarted(b, "拆")
    h.advance(1000)
    h.card.turnStarted(a, "迁移")
    h.card.plan(a, [
      { content: "读代码", status: "completed" },
      { content: "改 pickFocus", status: "completed" },
      { content: "补测试", status: "in_progress" },
      { content: "跑全部测试", status: "pending" },
      { content: "a", status: "pending" },
      { content: "b", status: "pending" },
      { content: "c", status: "pending" },
    ])
    h.register()
    await waitFor(() => h.posts.length >= 1)
    const state = h.posts.at(-1)!.contentState
    expect(state.sessionId).toBe(a)
    expect(state.position).toBe(2)
    expect(state.total).toBe(2)
    expect(open(state.projectSealed, "project", a)).toBe("rudder")
    expect(state.planIndex).toBe(3)
    expect(state.planTotal).toBe(7)
    expect(open(state.planSealed, "plan", a)).toBe("补测试")
    // A new turn starts without the old plan.
    h.card.turnStarted(a, "下一轮")
    await waitFor(() => h.posts.at(-1)!.contentState.planTotal === undefined)
    await h.card.abandonAll()
  })

  test("v103: all done, the island lingers 5 minutes; the lock screen keeps the card for the phone's setting", async () => {
    const h = harness()
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.card.register({ activityId: "act-1", pushToken: TOKEN, keepSeconds: 900, locale: "zh", deviceKey: SESSION_KEY })
    await waitFor(() => h.posts.length >= 1)
    h.card.status(a, "idle", { phase: "done" })
    const endedAt = h.now()
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "done"))
    const done = h.posts.find((post) => post.contentState.phase === "done")!
    expect(Number(done.contentState.dismissAt) - Number(done.contentState.endedAt)).toBeCloseTo(900, 3)
    h.advance(LINGER_MS - 1)
    h.card.forget("nobody")
    await Bun.sleep(40)
    expect(h.posts.some((post) => post.event === "end")).toBe(false)
    h.advance(1)
    h.card.forget("nobody")
    await waitFor(() => h.posts.some((post) => post.event === "end"))
    expect(h.posts.at(-1)!.dismissalDate).toBe(Math.floor((endedAt + 900_000) / 1000))
    expect(h.store.listLiveCards()).toHaveLength(0)
  })

  test("v103: a maxed-out card still fits APNs' 4 KB with room for the gateway's envelope", async () => {
    const h = harness()
    const long = (n: number) => "迁".repeat(n)
    const a = h.store.createSession({ title: long(80), agent: "claude", cwd: `/x/${long(80)}` }).id
    for (let i = 0; i < 3; i++) {
      const other = h.session(long(40))
      h.card.turnStarted(other, long(80))
    }
    h.card.turnStarted(a, long(80))
    h.card.tool(a, { id: "t", title: long(120), kind: "execute", status: "running" })
    h.card.plan(a, [{ content: long(200), status: "in_progress" }])
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.armPermission(a, { id: "req", tool: long(40), detail: long(200), kind: "execute" }, () => {})
    h.card.armQuestion(a, { id: "q", questions: [{ question: long(200) }] }, () => {})
    await waitFor(() => h.posts.at(-1)!.contentState.phase === "waiting")
    for (const post of h.posts) {
      expect(new TextEncoder().encode(JSON.stringify(post)).length).toBeLessThan(8192)
      const { deliveryId: _d, fallback: _f, scope: _s, ...apnsPayload } = post
      expect(new TextEncoder().encode(JSON.stringify(apnsPayload)).length).toBeLessThan(3600)
    }
    await h.card.abandonAll()
  })

  test("410 drops the card row", async () => {
    const h = harness(() => new Response(JSON.stringify({ error: "gone", reason: "Unregistered" }), { status: 410 }))
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.store.listLiveCards().length === 0)
  })

  test("a 410 activity_bound_elsewhere on update drops the card and keeps the ticket (review 1126 I1)", async () => {
    const dropped: string[] = []
    const h = harness(() => new Response(JSON.stringify({ error: "gone", reason: "activity_bound_elsewhere" }), { status: 410 }), {
      onTicketDropped: (_device, reason) => dropped.push(reason),
    })
    h.card.turnStarted(h.session("A"), "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    await waitFor(() => h.store.listLiveCards().length === 0)
    expect(h.store.deviceByKey(SESSION_KEY)?.push_token).toBe(TICKET)
    expect(dropped).toEqual([])
  })

  test("v112 ③: a command-named session's title is worded in the card's language", async () => {
    const h = harness()
    const a = h.session("新会话")
    h.store.setAutoTitle(a, "运行命令", 2, "deploy-preview")
    h.card.turnStarted(a, "/deploy-preview")
    h.card.register({ activityId: "act-1", pushToken: TOKEN, keepSeconds: 300, locale: "en", deviceKey: SESSION_KEY })
    await waitFor(() => h.posts.some((post) => post.contentState.titleSealed !== undefined))
    const post = h.posts.find((p) => p.contentState.titleSealed !== undefined)!
    expect(open(post.contentState.titleSealed, "title", post.contentState.sessionId)).toBe("Deploy preview")
  })

  test("v115 / v194: a stopped turn goes quietly and leaves within seconds", async () => {
    const h = harness()
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.status(a, "idle", { phase: "interrupted" })
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "interrupted"))
    const stopped = h.posts.find((post) => post.contentState.phase === "interrupted")!
    expect(stopped.event).toBe("update")
    expect(stopped.alert).toBeUndefined()
    expect(stopped.contentState.endedAt).toBeDefined()
    expect(Number(stopped.contentState.dismissAt) - Number(stopped.contentState.endedAt)).toBeLessThanOrEqual(10)
    expect(stopped.contentState.resultSealed).toBeUndefined()
    expect(stopped.contentState.reasonSealed).toBeUndefined()
    expect(h.posts.some((post) => post.event === "end")).toBe(false)
  })
})

function scripted(id: string, reply: AgentAdapter["reply"]): AgentAdapter {
  return { spec: { id, label: id, transport: "fake", experimental: false, capabilities: FAKE_SPEC.capabilities }, reply }
}

describe("one channel per thing (B-3)", () => {
  test("only the phones without a delivered result card receive a failure banner", async () => {
    const store = new Store(":memory:")
    const failedKey = "a1".repeat(32)
    const noCardKey = "b1".repeat(32)
    const failedToken = "a2".repeat(32)
    const failedTicket = "ticket-failed-aaaaaaaaaaaa"
    const noCardTicket = "ticket-no-card-aaaaaaaaaaaa"
    const banners: string[] = []
    const successfulResults: string[] = []
    const fetchGateway = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Posted & { ticket: string; ciphertext?: string }
      if (body.ciphertext) banners.push(body.ticket)
      else if (body.event === "update" && body.contentState.phase === "failed") {
        if (body.token === failedToken) return new Response("{}", { status: 410 })
        await Bun.sleep(20)
        successfulResults.push(body.ticket)
      }
      return new Response("{}")
    }) as typeof fetch
    const gateway = "https://push.example"
    const card = new LiveCardNotifier(store, { gateway, fetch: fetchGateway, log: () => {} })
    const push = new PushNotifier(store, { gateway, fetch: fetchGateway })
    store.putDevice({ id: "failed", session_key: failedKey, name: "Second phone", created_at: 1, push_token: failedTicket })
    store.putDevice({ id: "healthy", session_key: SESSION_KEY, name: "Main phone", created_at: 1, push_token: TICKET })
    store.putDevice({ id: "no-card", session_key: noCardKey, name: "Third phone", created_at: 1, push_token: noCardTicket })
    const adapter = scripted("claude", async () => {
      throw new Error("boom")
    })
    const service = new SessionService(store, adapter, () => {}, { push: (payload, options) => void push.notify(payload, options), card })
    const created = await service.invoke("session.create", { title: "Result", agent: "claude" }, "c1")
    const sessionId = (created.result as { session: { id: string } }).session.id
    card.register({ activityId: "failed", pushToken: failedToken, keepSeconds: 300, locale: "zh", deviceKey: failedKey })
    card.register({ activityId: "healthy", pushToken: TOKEN, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    try {
      await service.invoke("message.send", { sessionId, text: "go" }, "s1")
      await waitFor(() => successfulResults.includes(TICKET) && banners.length >= 2)
      expect(banners.sort()).toEqual([failedTicket, noCardTicket].sort())
    } finally {
      await card.abandonAll()
    }
  })

  test("successful done sends zero banners to all devices even with failed or missing cards", async () => {
    const store = new Store(":memory:")
    const failedKey = "a1".repeat(32)
    const noCardKey = "b1".repeat(32)
    const failedToken = "a2".repeat(32)
    const failedTicket = "ticket-failed-aaaaaaaaaaaa"
    const noCardTicket = "ticket-no-card-aaaaaaaaaaaa"
    const banners: string[] = []
    const cardUpdates: Posted[] = []
    const fetchGateway = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Posted & { ticket: string; ciphertext?: string }
      if (body.ciphertext) banners.push(body.ticket)
      else if (body.event === "update" && body.contentState.phase === "done") {
        if (body.token === failedToken) return new Response("{}", { status: 410 })
        cardUpdates.push(body)
      }
      return new Response("{}")
    }) as typeof fetch
    const gateway = "https://push.example"
    const card = new LiveCardNotifier(store, { gateway, fetch: fetchGateway, log: () => {} })
    const push = new PushNotifier(store, { gateway, fetch: fetchGateway })
    store.putDevice({ id: "failed", session_key: failedKey, name: "Second phone", created_at: 1, push_token: failedTicket })
    store.putDevice({ id: "healthy", session_key: SESSION_KEY, name: "Main phone", created_at: 1, push_token: TICKET })
    store.putDevice({ id: "no-card", session_key: noCardKey, name: "Third phone", created_at: 1, push_token: noCardTicket })
    const adapter = scripted("claude", async (_text, ctx) => {
      ctx.emit({ type: "text", id: "r1", text: "Finished." })
    })
    const service = new SessionService(store, adapter, () => {}, { push: (payload, options) => void push.notify(payload, options), card })
    const created = await service.invoke("session.create", { title: "Result", agent: "claude" }, "c1")
    const sessionId = (created.result as { session: { id: string } }).session.id
    card.register({ activityId: "failed", pushToken: failedToken, keepSeconds: 300, locale: "zh", deviceKey: failedKey })
    card.register({ activityId: "healthy", pushToken: TOKEN, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    try {
      await service.invoke("message.send", { sessionId, text: "go" }, "s1")
      await service.turnSettled(sessionId)
      await waitFor(() => cardUpdates.length === 1)
      await Bun.sleep(40)
      expect(banners).toEqual([])
      expect(cardUpdates[0]!.priority).toBe(10)
      expect(cardUpdates[0]!.alert).toBeUndefined()
    } finally {
      await card.abandonAll()
    }
  })

  test.each(["permission", "question"] as const)("a phone that registers after the %s banner updates quietly", async (kind) => {
    const h = harness()
    const session = h.session("Waiting")
    h.card.turnStarted(session, "go")
    const covered = kind === "permission"
      ? h.card.armPermission(session, { id: "req", tool: "Bash", detail: "test", kind: "execute" }, () => {})
      : h.card.armQuestion(session, { id: "req", questions: [{ question: "Which?" }] }, () => {})
    expect(covered.size).toBe(0)
    h.register()
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"))
    expect(h.posts.find((post) => post.contentState.phase === "waiting")?.alert).toBeUndefined()
    await h.card.abandonAll()
  })

  test("a previous frame for the same session cannot acknowledge a newer result", async () => {
    const running = Promise.withResolvers<Response>()
    const h = harness((post) => {
      if (post.event === "update" && post.contentState.phase === "running") return running.promise
      if (post.event === "update" && post.contentState.phase === "failed") return new Response("{}", { status: 410 })
      return new Response("{}")
    })
    const session = h.session("Result after running")
    h.card.turnStarted(session, "go")
    h.register()
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "running"))
    const banners: string[] = []
    h.card.status(session, "idle", { phase: "failed", result: "boom" })
    expect(h.card.takeResult(session, (device) => banners.push(device))).toEqual(new Set([SESSION_KEY]))
    running.resolve(new Response("{}"))
    await waitFor(() => !h.store.liveCard(SESSION_KEY))
    expect(banners).toEqual([SESSION_KEY])
  })

  test("a result already in flight can complete while the next turn starts", async () => {
    const result = Promise.withResolvers<Response>()
    const h = harness((post) => post.event === "update" && post.contentState.phase === "failed" ? result.promise : new Response("{}"))
    const session = h.session("Back-to-back turns")
    h.card.turnStarted(session, "go")
    h.register()
    await waitFor(() => h.store.liveCard(SESSION_KEY)?.focus_session === session)
    const banners: string[] = []
    h.card.status(session, "idle", { phase: "failed", result: "boom" })
    expect(h.card.takeResult(session, (device) => banners.push(device))).toEqual(new Set([SESSION_KEY]))
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "failed"))
    h.card.turnStarted(session, "again")
    expect(banners).toEqual([])
    result.resolve(new Response("{}"))
    await waitFor(() => h.posts.filter((post) => post.contentState.phase === "running").length === 2)
    expect(banners).toEqual([])
    await h.card.abandonAll()
  })

  test.each([false, true])("a replacement token waits for an alert already sent, new turn: %s", async (startNextTurn) => {
    const result = Promise.withResolvers<Response>()
    const replacement = "cd".repeat(32)
    const h = harness((post) => post.event === "update" && post.token === TOKEN && post.contentState.phase === "failed"
      ? result.promise : new Response("{}"))
    const session = h.session("Token rotation")
    h.card.turnStarted(session, "go")
    h.register()
    await waitFor(() => h.store.liveCard(SESSION_KEY)?.focus_session === session)
    const banners: string[] = []
    h.card.status(session, "idle", { phase: "failed", result: "boom" })
    h.card.takeResult(session, (device) => banners.push(device))
    await waitFor(() => h.posts.some((post) => post.token === TOKEN && post.contentState.phase === "failed"))
    h.card.register({ activityId: "replacement", pushToken: replacement, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    if (startNextTurn) h.card.turnStarted(session, "again")
    await Bun.sleep(20)
    expect(h.posts.some((post) => post.token === replacement && post.event === "update")).toBe(false)
    expect(banners).toEqual([])
    result.resolve(new Response("{}"))
    await waitFor(() => h.posts.some((post) => post.token === replacement && post.event === "update"))
    expect(h.posts.find((post) => post.token === replacement && post.event === "update")?.alert).toBeUndefined()
    expect(banners).toEqual([])
    await h.card.abandonAll()
  })

  test("ending a card waits to settle the alert already sent for it", async () => {
    const result = Promise.withResolvers<Response>()
    const h = harness((post) => post.event === "update" && post.contentState.phase === "failed" ? result.promise : new Response("{}"))
    const session = h.session("Closing card")
    h.card.turnStarted(session, "go")
    h.register()
    await waitFor(() => h.store.liveCard(SESSION_KEY)?.focus_session === session)
    const banners: string[] = []
    h.card.status(session, "idle", { phase: "failed", result: "boom" })
    h.card.takeResult(session, (device) => banners.push(device))
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "failed"))
    const ending = h.card.end("act-1")
    await Bun.sleep(20)
    expect(h.posts.some((post) => post.event === "end")).toBe(false)
    result.resolve(new Response("{}"))
    await ending
    expect(banners).toEqual([])
    expect(h.posts.filter((post) => post.event === "end")).toHaveLength(1)
  })

  test("an approval does not cancel an alert-bearing result already sent", async () => {
    const result = Promise.withResolvers<Response>()
    let resultSignal: AbortSignal | undefined
    const h = harness((post, signal) => {
      if (post.event === "update" && post.contentState.phase === "failed") {
        resultSignal = signal
        return result.promise
      }
      return new Response("{}")
    })
    const session = h.session("Failed")
    h.card.turnStarted(session, "go")
    h.register()
    await waitFor(() => h.store.liveCard(SESSION_KEY)?.focus_session === session)
    const banners: string[] = []
    h.card.status(session, "idle", { phase: "failed", result: "boom" })
    h.card.takeResult(session, (device) => banners.push(device))
    await waitFor(() => resultSignal !== undefined)
    const waiting = h.session("Waiting")
    h.card.turnStarted(waiting, "go")
    h.card.armPermission(waiting, { id: "approval", tool: "Bash", detail: "test", kind: "execute" }, () => {})
    expect(resultSignal?.aborted).toBe(false)
    result.resolve(new Response("{}"))
    await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting"))
    expect(banners).toEqual([])
    await h.card.abandonAll()
  })

  test("an approval rides the card instead of a notification; the result too", async () => {
    const store = new Store(":memory:")
    const posts: Posted[] = []
    const pushes: string[] = []
    const card = new LiveCardNotifier(store, {
      gateway: "https://push.example",
      coalesceMs: 10,
      minStepIntervalMs: 10,
      log: () => {},
      fetch: (async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)) as Posted)
        return new Response(JSON.stringify({ ok: true }))
      }) as typeof fetch,
    })
    store.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    const adapter = scripted("claude", async (_text, ctx) => {
      await ctx.askPermission({ tool: "Bash", title: "Run", detail: "bun test", kind: "execute", options: RUN_OPTIONS })
      ctx.emit({ type: "text", id: "a1", text: "全部通过。" })
    })
    const events: Frame[] = []
    const service = new SessionService(store, adapter, (frame) => events.push(frame), { push: (item) => pushes.push(item.kind), card })
    const created = await service.invoke("session.create", { title: "修复", agent: "claude" }, "c1")
    const sessionId = (created.result as { session: { id: string } }).session.id
    const registered = await service.invoke(
      "liveActivity.register",
      { scope: "computer", activityId: "act-1", pushToken: TOKEN, keepSeconds: 900, locale: "zh" },
      "r1",
      { deviceKey: SESSION_KEY },
    )
    expect(registered.type).toBe("result")
    // A newer phone also names its app language, which wins over the zh / en pair.
    await service.invoke("liveActivity.register", { scope: "computer", activityId: "act-1", pushToken: TOKEN, keepSeconds: 900, locale: "en", language: "ja" }, "r2", { deviceKey: SESSION_KEY })
    expect(store.liveCard(SESSION_KEY)?.locale).toBe("ja")
    await service.invoke("liveActivity.register", { scope: "computer", activityId: "act-1", pushToken: TOKEN, keepSeconds: 900, locale: "zh" }, "r3", { deviceKey: SESSION_KEY })
    expect(store.liveCard(SESSION_KEY)?.locale).toBe("zh-Hans")
    await service.invoke("message.send", { sessionId, text: "go" }, "s1")
    await waitFor(() => events.some((event) => event.name === "permission.asked"))
    const asked = events.find((event) => event.name === "permission.asked")!
    await service.invoke("permission.respond", { id: (asked.payload as { id: string }).id, optionId: "yes" }, "p1")
    await waitFor(() => posts.some((post) => post.contentState.phase === "done"))
    expect(pushes).toEqual([])
    const hello = await service.invoke("hello", {}, "h1", { deviceKey: SESSION_KEY })
    expect((hello.result as { liveCard?: boolean }).liveCard).toBe(true)
  })
})

describe("v103 plan progress", () => {
  test("an agent's plan event reaches the card as 第 x/y 项", async () => {
    const store = new Store(":memory:")
    const posts: Posted[] = []
    const card = new LiveCardNotifier(store, {
      gateway: "https://push.example",
      coalesceMs: 10,
      minStepIntervalMs: 10,
      log: () => {},
      fetch: (async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)) as Posted)
        return new Response(JSON.stringify({ ok: true }))
      }) as typeof fetch,
    })
    store.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    let release = () => {}
    const adapter = scripted("claude", async (_text, ctx) => {
      ctx.emit({ type: "plan", id: "p1", entries: [{ content: "读代码", status: "completed" }, { content: "补测试", status: "in_progress" }, { content: "跑测试", status: "pending" }] })
      await new Promise<void>((resolve) => {
        release = resolve
      })
    })
    const service = new SessionService(store, adapter, () => {}, { push: () => {}, card })
    const created = await service.invoke("session.create", { title: "修复", agent: "claude" }, "c1")
    const sessionId = (created.result as { session: { id: string } }).session.id
    // Sent first: the phone registers its card once the turn is on its way.
    await service.invoke("message.send", { sessionId, text: "go" }, "s1")
    await service.invoke("liveActivity.register", { scope: "computer", activityId: "act-1", pushToken: TOKEN, keepSeconds: 900, locale: "zh" }, "r1", { deviceKey: SESSION_KEY })
    await waitFor(() => posts.some((post) => post.contentState.planTotal === 3))
    const state = posts.find((post) => post.contentState.planTotal === 3)!.contentState
    expect(state.planIndex).toBe(2)
    expect(open(state.planSealed, "plan", sessionId)).toBe("补测试")
    release()
    await card.abandonAll()
  })
})

const START_TOKEN = "cd".repeat(40)

describe("push-to-start (r70 1.2a)", () => {
  const allow = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) =>
    h.store.setDeviceLiveStart(SESSION_KEY, parseLiveStart({ token: START_TOKEN, accountId: "acct-1", hue: 210, locale: "zh", keepSeconds: 300, ...extra }))

  test("a turn with no card on the phone starts one by push, once per busy stretch", async () => {
    const h = harness()
    allow(h)
    const id = h.session("Terminal turn")
    h.card.turnStarted(id, "fix the build")
    await waitFor(() => h.posts.length === 1)
    const start = h.posts[0]!
    expect(start.event).toBe("start")
    expect(start.token).toBe(START_TOKEN)
    expect(start.attributesType).toBe("RudderComputerAttributes")
    expect(start.attributes?.accountId).toBe("acct-1")
    expect(start.attributes?.machineHue).toBe(210)
    expect(start.attributes?.machineName).toBeUndefined()
    expect(open(start.attributes?.machineNameSealed, "machineName", "")).toBe("test-mac")
    expect(start.contentState.sessionId).toBe(id)
    expect(start.contentState.phase).toBe("running")
    expect(open(start.contentState.titleSealed, "title", id)).toBe("Terminal turn")
    expect(start.alert).toEqual({ titleKey: "在跑", bodyKey: "电脑上有一轮开始了" })
    // A second session in the same stretch does not start a second card.
    h.card.turnStarted(h.session("Another"), "more")
    await Bun.sleep(60)
    expect(h.posts.filter((post) => post.event === "start")).toHaveLength(1)
  })

  test("an older gateway starts the card after dropping extended counts", async () => {
    const h = harness(body => {
      const summary = body.contentState.others as { activeTotal?: number } | undefined
      return summary?.activeTotal !== undefined
        ? Response.json({ message: "contentState.others carries only count, waiting, titleSealed and wait" }, { status: 400 })
        : Response.json({ ok: true })
    })
    allow(h)
    for (let index = 0; index < 100; index++) h.card.turnStarted(h.session(String(index)), "run")
    await waitFor(() => h.posts.length === 2)
    expect(h.posts.map(p => p.event)).toEqual(["start", "start"])
    expect(h.posts[0]!.contentState.others).toMatchObject({ activeTotal: 100 })
    expect(h.posts[1]!.contentState.others).not.toHaveProperty("activeTotal")
    await h.card.abandonAll()
  })

  test("a phone that registers its own card in time gets no start", async () => {
    const h = harness()
    allow(h)
    const id = h.session("Phone turn")
    h.card.turnStarted(id, "hi")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    await Bun.sleep(60)
    expect(h.posts.every((post) => post.event === "update")).toBe(true)
  })

  test("an approval already routed to a banner uses a quiet start; the next stretch can start again", async () => {
    const h = harness()
    allow(h, { locale: "en" })
    const id = h.session("Ask")
    h.card.turnStarted(id, "go")
    h.card.armPermission(id, { id: "req-1", tool: "Bash", detail: "rm -rf build", kind: "execute" }, () => {})
    await waitFor(() => h.posts.length === 1)
    expect(h.posts[0]!.contentState.phase).toBe("waiting")
    expect(h.posts[0]!.alert).toEqual({ titleKey: "在跑", bodyKey: "电脑上有一轮开始了" })
    h.card.settle(id, "req-1")
    h.card.status(id, "idle", { phase: "done" })
    h.card.turnStarted(id, "again")
    await waitFor(() => h.posts.length === 2)
    expect(h.posts[1]!.event).toBe("start")
  })

  test("a gateway that predates start is asked once; a gone token is dropped", async () => {
    const old = harness(() => new Response(JSON.stringify({ error: "bad_request", message: 'event must be "update" or "end"' }), { status: 400 }))
    allow(old)
    old.card.turnStarted(old.session("A"), "x")
    await waitFor(() => old.posts.length === 1)
    old.card.status(old.store.listSessions()[0]!.id, "idle", { phase: "done" })
    old.card.turnStarted(old.session("B"), "y")
    await Bun.sleep(60)
    expect(old.posts).toHaveLength(1)

    const gone = harness(() => new Response(JSON.stringify({ error: "gone" }), { status: 410 }))
    allow(gone)
    gone.card.turnStarted(gone.session("A"), "x")
    await waitFor(() => gone.posts.length === 1)
    await waitFor(() => gone.store.deviceByKey(SESSION_KEY)?.live_start === null)
  })

  test("a 410 activity_bound_elsewhere on start clears live_start and keeps the ticket (review 1126 I1)", async () => {
    const dropped: string[] = []
    const liveStartDropped: string[] = []
    const h = harness(() => new Response(JSON.stringify({ error: "gone", reason: "activity_bound_elsewhere" }), { status: 410 }), {
      onTicketDropped: (_device, reason) => dropped.push(reason),
      onLiveStartDropped: (_device, reason) => liveStartDropped.push(reason),
    })
    allow(h)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: null, stale: false }).diagnostics.liveStartRegistered).toBe(true)
    h.card.turnStarted(h.session("A"), "x")
    await waitFor(() => h.posts.length === 1)
    expect(h.posts[0]!.event).toBe("start")
    await waitFor(() => h.store.deviceByKey(SESSION_KEY)?.live_start === null)
    expect(h.store.deviceByKey(SESSION_KEY)?.push_token).toBe(TICKET)
    expect(dropped).toEqual([])
    expect(liveStartDropped).toEqual(["activity_bound_elsewhere"])
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: null, stale: false }).diagnostics.liveStartRegistered).toBe(false)
  })

  test("register/sync report liveStartRegistered, bad_ticket/android 410 skip onLiveStartDropped, and rotated liveStart survives stale 410", async () => {
    const liveStartDropped: string[] = []
    const ticketDropped: string[] = []
    const androidH = harness(() => new Response(JSON.stringify({ error: "gone", reason: "Unregistered" }), { status: 410 }), {
      onTicketDropped: (_device, reason) => ticketDropped.push(reason),
      onLiveStartDropped: (_device, reason) => liveStartDropped.push(reason),
    })
    androidH.store.setDevicePushPlatform(SESSION_KEY, "android")
    allow(androidH)
    androidH.card.turnStarted(androidH.session("Android"), "x")
    await waitFor(() => androidH.posts.length === 1)
    await Bun.sleep(40)
    expect(liveStartDropped).toEqual([])
    expect(androidH.store.deviceByKey(SESSION_KEY)?.live_start).not.toBeNull()

    const badTicketH = harness(() => new Response(JSON.stringify({ error: "gone", reason: "BadDeviceToken" }), { status: 410 }), {
      onTicketDropped: (_device, reason) => ticketDropped.push(reason),
      onLiveStartDropped: (_device, reason) => liveStartDropped.push(reason),
    })
    allow(badTicketH)
    const regBefore = badTicketH.card.register({
      activityId: "act-reg",
      pushToken: TOKEN,
      keepSeconds: 300,
      locale: "zh",
      deviceKey: SESSION_KEY,
      startedAt: badTicketH.now(),
    })
    expect(regBefore.diagnostics.liveStartRegistered).toBe(true)
    badTicketH.store.setDeviceLiveStart(SESSION_KEY, null)
    const syncAfter = badTicketH.card.sync({ deviceKey: SESSION_KEY, activityId: "act-reg", stale: false })
    expect(syncAfter.diagnostics.liveStartRegistered).toBe(false)
    badTicketH.store.deleteLiveCard(SESSION_KEY)
    allow(badTicketH)
    badTicketH.card.turnStarted(badTicketH.session("BadTicket"), "x")
    await waitFor(() => badTicketH.posts.length >= 1)
    await waitFor(() => ticketDropped.length === 1)
    expect(liveStartDropped).toEqual([])

    // Rotate live_start while start request is in flight: stale 410 must preserve newer token and emit no drop.
    const gate = Promise.withResolvers<Response>()
    const rotatedToken = "99".repeat(32)
    const rotateDropped: string[] = []
    const rotateH = harness(() => gate.promise, {
      onLiveStartDropped: (_device, reason) => rotateDropped.push(reason),
    })
    allow(rotateH)
    rotateH.card.turnStarted(rotateH.session("Rotate"), "x")
    await waitFor(() => rotateH.posts.length === 1)
    rotateH.store.setDeviceLiveStart(SESSION_KEY, parseLiveStart({ token: rotatedToken, accountId: "acct-1", locale: "zh", keepSeconds: 300 }))
    gate.resolve(new Response(JSON.stringify({ error: "gone", reason: "Unregistered" }), { status: 410 }))
    await Bun.sleep(40)
    expect(rotateDropped).toEqual([])
    expect(JSON.parse(rotateH.store.deviceByKey(SESSION_KEY)!.live_start!).token).toBe(rotatedToken)

    await androidH.card.abandonAll()
    await badTicketH.card.abandonAll()
    await rotateH.card.abandonAll()
  })

  test("no liveStart, no start", async () => {
    const h = harness()
    h.card.turnStarted(h.session("A"), "x")
    await Bun.sleep(60)
    expect(h.posts).toHaveLength(0)
  })

  test("parseLiveStart checks its fields", () => {
    expect(() => parseLiveStart({ token: "zz", accountId: "a" })).toThrow()
    expect(() => parseLiveStart({ token: START_TOKEN, accountId: "" })).toThrow()
    expect(() => parseLiveStart({ token: START_TOKEN, accountId: "a", hue: 400 })).toThrow()
    expect(parseLiveStart({ token: START_TOKEN, accountId: "a", keepSeconds: 7 })).toEqual({ token: START_TOKEN, accountId: "a", locale: "en", keepSeconds: 900 })
    // A newer phone names its app language; the zh / en pair is for older rudderd.
    expect(parseLiveStart({ token: START_TOKEN, accountId: "a", language: "de", locale: "en" }).locale).toBe("de")
    expect(parseLiveStart({ token: START_TOKEN, accountId: "a", locale: "en" }).locale).toBe("en")
  })
})

// An Android phone has one card token per computer: it starts the card, updates it, and serves every later card.
describe("android live cards", () => {
  const CARD_TOKEN = "ef".repeat(32)
  const ok = () => new Response(JSON.stringify({ ok: true }))
  const updatedAt = (post: Posted) => Number(post.contentState.updatedAt)
  const events = (h: ReturnType<typeof harness>) => h.posts.map((post) => post.event)

  function android(reply?: Parameters<typeof harness>[0], extra: Partial<LiveCardOptions> = {}) {
    const h = harness(reply, extra)
    h.store.setDevicePushPlatform(SESSION_KEY, "android")
    h.store.setDeviceLiveStart(SESSION_KEY, parseLiveStart({ token: CARD_TOKEN, accountId: "acct-1", locale: "zh", keepSeconds: 300 }))
    const registerCard = () => h.card.register({ activityId: "phone-made-id", pushToken: CARD_TOKEN, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    const step = (id: string, title: string) => h.card.tool(id, { id: title, title, kind: "execute", status: "running" })
    return { ...h, registerCard, step, row: () => h.store.liveCard(SESSION_KEY) }
  }

  /** A gateway that holds its answer to the first `event` until `release`. */
  function holding(event: string, answer: () => Response = ok) {
    const gate = Promise.withResolvers<void>()
    let held = false
    const reply = async (body: Posted) => {
      if (body.event !== event || held) return ok()
      held = true
      await gate.promise
      return answer()
    }
    return { reply, release: gate.resolve }
  }

  test("an android phone's card is adopted when push-to-start succeeds and the next step pushes an update", async () => {
    const h = android()
    const id = h.session("Terminal turn")
    h.card.turnStarted(id, "fix the build")
    await waitFor(() => h.row() !== null)
    expect(h.row()).toEqual({
      device_key: SESSION_KEY,
      activity_id: `android:${CARD_TOKEN.slice(0, 16)}`,
      push_token: CARD_TOKEN,
      keep_seconds: 300,
      locale: "zh-Hans",
      started_at: h.now(),
      focus_session: id,
      state: null,
    })
    await Bun.sleep(30)
    expect(events(h)).toEqual(["start"])
    h.step(id, "bun test")
    await waitFor(() => h.posts.length === 2)
    expect(h.posts[1]).toMatchObject({ event: "update", token: CARD_TOKEN })
    expect(h.posts[1]!.contentState.seq).toBe(2)
    expect(h.posts[1]!.alert).toBeUndefined()
  })

  test("an adopted card beats while its turn is quiet", async () => {
    const h = android(undefined, { heartbeatMs: 30 })
    h.card.turnStarted(h.session("Quiet"), "think")
    await waitFor(() => events(h).filter((event) => event === "update").length >= 2)
  })

  test("an iOS phone's push-to-start still waits for liveActivity.register", async () => {
    for (const platform of ["ios", "ipados", null]) {
      const h = android()
      if (platform) h.store.setDevicePushPlatform(SESSION_KEY, platform)
      else {
        h.store.db.query("UPDATE devices SET push_platform = NULL").run()
        h.store.invalidateDevicesCache()
      }
      const id = h.session("Terminal turn")
      h.card.turnStarted(id, "x")
      await waitFor(() => h.posts.length === 1)
      h.step(id, "bun test")
      await Bun.sleep(40)
      expect(events(h)).toEqual(["start"])
      expect(h.row()).toBeNull()
    }
  })

  test("an android card never asks the phone to rotate", async () => {
    const rotated: string[] = []
    const h = android(undefined, { rotateAfterMs: 20, onRotate: (key) => rotated.push(key) })
    h.card.turnStarted(h.session("Long"), "x")
    await waitFor(() => h.row() !== null)
    h.registerCard()
    await Bun.sleep(60)
    expect(rotated).toEqual([])
    expect(events(h)).not.toContain("end")
    expect(h.row()).not.toBeNull()
  })

  test("410 UNREGISTERED on a card push clears the ticket and reports the drop", async () => {
    for (const reason of ["UNREGISTERED", "SENDER_ID_MISMATCH"]) {
      const dropped: string[] = []
      const gone = () => new Response(JSON.stringify({ error: "gone", reason }), { status: 410 })
      const h = android((body) => (body.event === "update" ? gone() : ok()), { onTicketDropped: (_device, why) => dropped.push(why) })
      const id = h.session("A")
      h.card.turnStarted(id, "x")
      await waitFor(() => h.row() !== null)
      h.step(id, "bun test")
      await waitFor(() => dropped.length === 1)
      expect(dropped).toEqual([reason])
      expect(h.store.deviceByKey(SESSION_KEY)?.push_token).toBeNull()
    }
  })

  test("a 410 that is not about the FCM token keeps the ticket, and the card starts again", async () => {
    const dropped: string[] = []
    let refused = false
    const h = android((body) => {
      if (body.event !== "update" || refused) return ok()
      refused = true
      return new Response(JSON.stringify({ error: "gone", reason: "activity already ended" }), { status: 410 })
    }, { onTicketDropped: (_device, why) => dropped.push(why) })
    const id = h.session("A")
    h.card.turnStarted(id, "x")
    await waitFor(() => h.row() !== null)
    h.step(id, "one")
    await waitFor(() => h.row() === null)
    expect(h.store.deviceByKey(SESSION_KEY)?.push_token).toBe(TICKET)
    expect(dropped).toEqual([])
    h.step(id, "two")
    await waitFor(() => events(h).filter((event) => event === "start").length === 2)
    await waitFor(() => h.row() !== null)
  })

  test("the phone registering the adopted token keeps focus and seq", async () => {
    const h = android()
    const id = h.session("A")
    h.card.turnStarted(id, "x")
    await waitFor(() => h.row() !== null)
    const started = h.row()!.started_at
    h.advance(5000)
    h.registerCard()
    expect(h.row()).toMatchObject({ activity_id: "phone-made-id", push_token: CARD_TOKEN, focus_session: id, started_at: started })
    h.step(id, "bun test")
    await waitFor(() => h.posts.length >= 2)
    expect(h.posts[1]!.contentState.seq).toBe(2)
    expect(events(h)).not.toContain("end")
    expect(events(h).filter((event) => event === "start")).toHaveLength(1)
  })

  test("after the first card ended, a later one on the same token starts and updates", async () => {
    const h = android(undefined, { lingerMs: 30 })
    const id = h.session("A")
    h.card.turnStarted(id, "first")
    await waitFor(() => h.row() !== null)
    h.card.status(id, "idle", { phase: "done" })
    h.advance(1000)
    await waitFor(() => events(h).includes("end") && h.row() === null)
    const before = h.posts.length
    h.card.turnStarted(id, "second")
    await waitFor(() => h.row() !== null)
    h.step(id, "bun test")
    await waitFor(() => h.posts.length >= before + 2)
    expect(events(h).slice(before)).toEqual(["start", "update"])
    for (let i = 1; i < h.posts.length; i++) expect(updatedAt(h.posts[i]!)).toBeGreaterThan(updatedAt(h.posts[i - 1]!))
  })

  test("a turn that begins while the last card is ending still gets a card", async () => {
    const end = holding("end")
    const h = android(end.reply)
    const id = h.session("A")
    h.card.turnStarted(id, "first")
    await waitFor(() => h.row() !== null)
    h.card.status(id, "idle", { phase: "done" })
    const ended = h.card.end(h.row()!.activity_id)
    await waitFor(() => events(h).includes("end"))
    h.card.turnStarted(id, "second")
    end.release()
    await ended
    await waitFor(() => events(h).filter((event) => event === "start").length === 2)
    await waitFor(() => h.row() !== null)
  })

  test("an ended card stays away while its session waits, until the next session event", async () => {
    const h = android()
    const id = h.session("A")
    h.card.turnStarted(id, "x")
    await waitFor(() => h.row() !== null)
    h.card.armPermission(id, { id: "req-1", tool: "Bash", detail: "ls", kind: "execute" }, () => {})
    await waitFor(() => events(h).includes("update"))
    await h.card.end(h.row()!.activity_id)
    await Bun.sleep(80)
    expect(events(h)).toEqual(["start", "update", "end"])
    expect(h.row()).toBeNull()
    h.card.settle(id, "req-1")
    await waitFor(() => events(h).filter((event) => event === "start").length === 2)
  })

  test("a start's 410 that is not about the ticket keeps live_start: one try per busy stretch", async () => {
    const dropped: string[] = []
    let bound = true
    const h = android(() => (bound ? new Response(JSON.stringify({ error: "gone", reason: "activity_bound_elsewhere" }), { status: 410 }) : ok()), {
      onTicketDropped: (_device, reason) => dropped.push(reason),
    })
    const id = h.session("A")
    h.card.turnStarted(id, "first")
    await waitFor(() => h.posts.length === 1)
    await Bun.sleep(20)
    expect(h.store.deviceByKey(SESSION_KEY)?.live_start).toContain(CARD_TOKEN)
    expect(h.store.deviceByKey(SESSION_KEY)?.push_token).toBe(TICKET)
    expect(dropped).toEqual([])
    for (const title of ["one", "two"]) {
      h.step(id, title)
      await Bun.sleep(50)
    }
    expect(events(h)).toEqual(["start"])
    bound = false
    h.card.status(id, "idle", { phase: "done" })
    h.card.turnStarted(id, "second")
    await waitFor(() => h.row() !== null)
    expect(events(h)).toEqual(["start", "start"])
  })

  test("an end still under way does not take down the card the phone registered on the same token", async () => {
    for (const answer of [ok, () => new Response(JSON.stringify({ error: "gone", reason: "activity already ended" }), { status: 410 })]) {
      const end = holding("end", answer)
      const h = android(end.reply)
      const id = h.session("A")
      h.card.turnStarted(id, "first")
      await waitFor(() => h.row() !== null)
      const ended = h.card.end(h.row()!.activity_id)
      await waitFor(() => events(h).includes("end"))
      h.card.turnStarted(id, "second")
      h.registerCard()
      end.release()
      await ended
      expect(h.row()?.activity_id).toBe("phone-made-id")
      h.card.armPermission(id, { id: "req-1", tool: "Bash", detail: "ls", kind: "execute" }, () => {})
      await waitFor(() => h.posts.some((post) => post.contentState.phase === "waiting" && post.alert !== undefined))
      expect(events(h).filter((event) => event === "end")).toHaveLength(1)
      const last = h.posts.findIndex((post) => post.event === "end")
      for (const post of h.posts.slice(last + 1)) expect(updatedAt(post)).toBeGreaterThan(updatedAt(h.posts[last]!))
    }
  })

  test("what happened during the start request reaches the card right after it", async () => {
    const start = holding("start")
    const h = android(start.reply)
    const id = h.session("A")
    h.card.turnStarted(id, "x")
    await waitFor(() => h.posts.length === 1)
    expect(h.card.armPermission(id, { id: "req-1", tool: "Bash", detail: "ls", kind: "execute" }, () => {}).size).toBe(0)
    start.release()
    await waitFor(() => h.posts.length === 2)
    expect(h.posts[1]!.event).toBe("update")
    expect(h.posts[1]!.contentState.phase).toBe("waiting")
    // The approval already went out as a notification.
    expect(h.posts[1]!.alert).toBeUndefined()
  })

  test("a new busy stretch during the start request does not start a second card", async () => {
    const start = holding("start")
    const h = android(start.reply)
    const id = h.session("A")
    h.card.turnStarted(id, "first")
    await waitFor(() => h.posts.length === 1)
    h.card.status(id, "idle", { phase: "done" })
    h.card.turnStarted(id, "second")
    await Bun.sleep(60)
    expect(events(h)).toEqual(["start"])
    start.release()
    await waitFor(() => h.posts.length === 2)
    expect(events(h)).toEqual(["start", "update"])
  })

  test("a phone that unpaired, withdrew liveStart or lost its ticket during the request gets no row", async () => {
    const leave: ((h: ReturnType<typeof android>) => void)[] = [
      (h) => h.store.deleteDevice("phone"),
      (h) => h.store.setDeviceLiveStart(SESSION_KEY, null),
      (h) => h.store.clearDevicePushToken("phone", TICKET),
    ]
    for (const change of leave) {
      const start = holding("start")
      const h = android(start.reply)
      h.card.turnStarted(h.session("A"), "x")
      await waitFor(() => h.posts.length === 1)
      change(h)
      start.release()
      await Bun.sleep(30)
      expect(h.row()).toBeNull()
      expect(events(h)).toEqual(["start"])
    }
  })

  test("a card the phone registered during the request keeps its row and is sent once more after the start", async () => {
    const start = holding("start")
    const h = android(start.reply)
    h.card.turnStarted(h.session("A"), "x")
    await waitFor(() => h.posts.length === 1)
    h.registerCard()
    await waitFor(() => h.posts.length === 2)
    const row = h.row()
    const before = updatedAt(h.posts[1]!)
    start.release()
    await waitFor(() => h.posts.length === 3)
    expect(h.row()).toMatchObject({
      device_key: row!.device_key,
      activity_id: row!.activity_id,
      push_token: row!.push_token,
      started_at: row!.started_at,
      focus_session: row!.focus_session,
    })
    expect(JSON.parse(h.row()!.state!).seq).toBe(2)
    expect(events(h)).toEqual(["start", "update", "update"])
    expect(updatedAt(h.posts[2]!)).toBeGreaterThan(before)
  })

  test("updatedAt keeps rising when the computer's clock steps back", async () => {
    const h = android()
    const id = h.session("A")
    h.card.turnStarted(id, "x")
    await waitFor(() => h.row() !== null)
    h.advance(-60_000)
    h.step(id, "one")
    await waitFor(() => h.posts.length === 2)
    await h.card.end(h.row()!.activity_id)
    expect(events(h)).toEqual(["start", "update", "end"])
    expect(updatedAt(h.posts[1]!)).toBeGreaterThan(updatedAt(h.posts[0]!))
    expect(updatedAt(h.posts[2]!)).toBeGreaterThan(updatedAt(h.posts[1]!))
  })

  test("an end sent for a row this process never drew carries updatedAt for android only", async () => {
    for (const platform of ["android", "ios"]) {
      const h = android()
      h.store.setDevicePushPlatform(SESSION_KEY, platform)
      h.store.putLiveCard({ device_key: SESSION_KEY, activity_id: "a", push_token: CARD_TOKEN, keep_seconds: 300, locale: "en", started_at: 1, focus_session: null, state: null })
      await h.card.abandonAll()
      expect(events(h)).toEqual(["end"])
      expect(typeof h.posts[0]!.contentState.updatedAt).toBe(platform === "android" ? "number" : "undefined")
    }
  })
})

// 11-19 on device: 「/superpowers:requesting-code-rev…」 as the title, and 「正在使用 Implement D10: command rank…」 for a
// turn that was waiting on its sub-agent.
describe("island text: command titles and sub-agent steps", () => {
  test("a sub-agent step goes as stepTool agent with a short description, an ordinary tool without", async () => {
    const h = harness()
    const a = h.session("A")
    h.card.turnStarted(a, "a")
    h.register()
    await waitFor(() => h.posts.length >= 1)
    h.card.tool(a, { id: "t1", tool: "Agent", title: "Implement D10: command ranking for the palette", kind: "other", status: "running" })
    await waitFor(() => h.posts.some((post) => post.contentState.stepTool === "agent"))
    const agent = h.posts.find((post) => post.contentState.stepTool === "agent")!.contentState
    expect(agent.stepKind).toBe("other")
    expect(open(agent.stepSealed, "step", a)).toBe("Implement D10")
    h.card.tool(a, { id: "t2", tool: "wait", title: "wait", kind: "other", status: "running" })
    await waitFor(() => h.posts.some((post) => post.contentState.stepTool === "agent" && post.contentState.stepSealed === undefined))
    h.card.tool(a, { id: "t3", tool: "Bash", title: "bun test", kind: "execute", status: "running" })
    await waitFor(() => h.posts.some((post) => post.contentState.stepKind === "bash"))
    const bash = h.posts.find((post) => post.contentState.stepKind === "bash")!.contentState
    expect(bash.stepTool).toBeUndefined()
    expect(open(bash.stepSealed, "step", a)).toBe("bun test")
    await h.card.abandonAll()
  })

  test("the service hands the card the tool's name, so a Claude Task reads as a sub-agent", async () => {
    const store = new Store(":memory:")
    const posts: Posted[] = []
    const card = new LiveCardNotifier(store, {
      gateway: "https://push.example",
      coalesceMs: 10,
      minStepIntervalMs: 10,
      log: () => {},
      fetch: (async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)) as Posted)
        return new Response(JSON.stringify({ ok: true }))
      }) as typeof fetch,
    })
    store.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    let release = () => {}
    const adapter = scripted("claude", async (_text, ctx) => {
      ctx.emit({ type: "tool", id: "t1", tool: "Task", title: "Implement D10: command ranking", kind: "other", status: "running", detail: "{}" })
      await new Promise<void>((resolve) => {
        release = resolve
      })
    })
    const service = new SessionService(store, adapter, () => {}, { push: () => {}, card })
    const created = await service.invoke("session.create", { title: "修复", agent: "claude" }, "c1")
    const sessionId = (created.result as { session: { id: string } }).session.id
    await service.invoke("message.send", { sessionId, text: "go" }, "s1")
    await service.invoke("liveActivity.register", { scope: "computer", activityId: "act-1", pushToken: TOKEN, keepSeconds: 900, locale: "zh" }, "r1", { deviceKey: SESSION_KEY })
    await waitFor(() => posts.some((post) => post.contentState.stepTool === "agent"))
    expect(open(posts.find((post) => post.contentState.stepTool === "agent")!.contentState.stepSealed, "step", sessionId)).toBe("Implement D10")
    release()
    await card.abandonAll()
  })
})

test("slow sure posts do not promote the next silent frame", async () => {
  const held = Promise.withResolvers<Response>()
  const h = harness((body) => body.priority === 10 && body.event === "update" && h.posts.length === 2
    ? held.promise : new Response("{}"), { heartbeatMs: 35 })
  const id = h.session("quiet turn")
  h.card.turnStarted(id, "go")
  h.register()
  await waitFor(() => h.posts.length === 1)
  h.advance(CARD_SURE_MS)
  await waitFor(() => h.posts.length === 2)
  h.advance(30)
  h.card.tool(id, { id: "step", title: "ordinary change", kind: "execute", status: "running" })
  await Bun.sleep(30)
  expect(h.posts).toHaveLength(2)
  held.resolve(new Response("{}"))
  try {
    await waitFor(() => h.posts.length >= 3)
    expect(h.posts.slice(0, 3).map((post) => post.priority)).toEqual([5, 10, 5])
  } finally {
    await h.card.abandonAll()
  }
})

test("a quiet card recovers after rate limiting and honors Retry-After", async () => {
  let status = 429
  const h = harness(() => new Response("{}", { status, headers: { "Retry-After": "1" } }), { retryMs: 20, heartbeatMs: 10_000 })
  const id = h.session("rate-limited")
  h.card.turnStarted(id, "go")
  h.register()
  try {
    await waitFor(() => h.posts.length === 1)
    status = 200
    await Bun.sleep(150)
    expect(h.posts).toHaveLength(1)
    await waitFor(() => h.posts.length === 2, 1_400)
    expect(h.posts[1]?.contentState.sessionId).toBe(id)
  } finally {
    await h.card.abandonAll()
  }
})

test("transient failures coalesce changes without two immediate requests", async () => {
  let status = 503
  const h = harness(() => new Response("{}", { status }), { retryMs: 180, heartbeatMs: 10_000 })
  const id = h.session("temporarily unavailable")
  h.card.turnStarted(id, "go")
  h.register()
  try {
    await waitFor(() => h.posts.length > 0)
    h.card.tool(id, { id: "t1", title: "old", kind: "execute", status: "running" })
    h.card.tool(id, { id: "t2", title: "latest", kind: "execute", status: "running" })
    await Bun.sleep(55)
    expect(h.posts).toHaveLength(1)
    status = 200
    await waitFor(() => h.posts.length >= 2)
    expect(open(h.posts[1]?.contentState.stepSealed, "step", id)).toBe("latest")
  } finally {
    await h.card.abandonAll()
  }
})

test("a progress batch reuses its card list and per-card candidates", async () => {
  const h = harness(undefined, { heartbeatMs: 10_000 })
  const ids = Array.from({ length: 50 }, (_, index) => h.session(`session ${index}`))
  for (const id of ids) h.card.turnStarted(id, "go")
  const register = (deviceKey: string, index: number) => {
    h.card.register({ activityId: `act-${index}`, pushToken: TOKEN, keepSeconds: 300, locale: "zh", deviceKey })
  }
  register(SESSION_KEY, 0)
  for (let index = 1; index < 8; index++) {
    const key = index.toString(16).repeat(64)
    h.store.putDevice({ id: `phone-${index}`, session_key: key, name: "Phone", created_at: 1, push_token: TICKET })
    register(key, index)
  }
  await waitFor(() => h.posts.length === 8)
  await Bun.sleep(30)
  const listRows = h.store.listLiveCards.bind(h.store)
  let reads = 0
  h.store.listLiveCards = () => { reads++; return listRows() }
  const instrumented = h.card as unknown as { candidates: (row: NonNullable<ReturnType<Store["liveCard"]>>) => unknown[] }
  const candidates = instrumented.candidates.bind(h.card)
  let walks = 0
  instrumented.candidates = (row) => { walks++; return candidates(row) }
  for (const [index, id] of ids.entries()) {
    h.card.tool(id, { id: `tool-${index}`, title: "running", kind: "execute", status: "running" })
  }
  try {
    await waitFor(() => h.posts.length === 16)
    expect(reads).toBe(50)
    expect(walks).toBe(8)
  } finally {
    await h.card.abandonAll()
  }
})

test("ended tracks expire while no phone has a card", async () => {
  const h = harness(undefined, { trackKeepMs: 20 })
  const ended = h.session("ended")
  const running = h.session("running")
  h.card.turnStarted(ended, "go")
  h.card.turnStarted(running, "still running")
  h.card.status(ended, "idle", { phase: "done" })
  h.advance(30)
  const tracks = (h.card as unknown as { tracks: Map<string, unknown> }).tracks
  await waitFor(() => !tracks.has(ended), 300)
  expect(tracks.has(running)).toBe(true)
  await h.card.abandonAll()
})

test("a retiring token cannot send a replacement card's approval fallback", async () => {
  const oldEnd = Promise.withResolvers<Response>()
  const newWaiting = Promise.withResolvers<Response>()
  const replacement = "cd".repeat(32)
  const h = harness((post) => {
    if (post.event === "end" && post.token === TOKEN) return oldEnd.promise
    if (post.token === replacement && post.contentState.phase === "waiting") return newWaiting.promise
    return new Response("{}")
  })
  const id = h.session("replacement")
  h.card.turnStarted(id, "go")
  h.register()
  await waitFor(() => h.posts.length > 0)
  h.card.register({ activityId: "replacement", pushToken: replacement, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
  let fallbacks = 0
  try {
    expect(h.card.armPermission(id, { id: "p2", tool: "Bash", detail: "step", kind: "execute" }, () => fallbacks++).size).toBe(1)
    await waitFor(() => h.posts.some((post) => post.token === replacement && post.contentState.phase === "waiting"))
    oldEnd.resolve(new Response("{}", { status: 503 }))
    await waitFor(() => h.posts.filter((post) => post.event === "end" && post.token === TOKEN).length === 2)
    await Bun.sleep(20)
    expect(fallbacks).toBe(0)
  } finally {
    oldEnd.resolve(new Response("{}"))
    newWaiting.resolve(new Response("{}"))
    await h.card.abandonAll()
  }
})

describe("bi-directional sync and metadata persistence", () => {
  test("live_cards.state persists seq and push metadata across adoptAll", async () => {
    const store = new Store(":memory:")
    let clock = 1_800_000_000_000
    const posts: Posted[] = []
    const makeCard = () =>
      new LiveCardNotifier(store, {
        gateway: "https://push.example",
        coalesceMs: 10,
        minStepIntervalMs: 10,
        now: () => clock,
        agentLabel: () => "Claude Code",
        log: () => {},
        fetch: (async (_url, init) => {
          posts.push(JSON.parse(String(init?.body)) as Posted)
          return new Response(JSON.stringify({ ok: true }))
        }) as typeof fetch,
      })
    store.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    const s1 = store.createSession({ title: "Persist", agent: "claude" }).id
    const first = makeCard()
    first.turnStarted(s1, "step one")
    first.register({ activityId: "act-persist", pushToken: TOKEN, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    await waitFor(() => posts.length === 1)
    first.tool(s1, { id: "t1", title: "bun test", kind: "execute", status: "running" })
    await waitFor(() => posts.length === 2)
    expect(posts[1]!.contentState.seq).toBe(2)

    const saved = store.liveCard(SESSION_KEY)
    expect(saved?.state).toBeString()
    const meta = JSON.parse(saved!.state!) as { seq: number; lastPushAt?: number; lastPhase?: string; lastFocus?: string }
    expect(meta.seq).toBe(2)
    expect(meta.lastPushAt).toBe(clock)
    expect(meta.lastPhase).toBe("running")
    expect(meta.lastFocus).toBe(s1)

    // Simulated daemon restart: adoptAll restores seq so the next update sends seq=3 instead of resetting to 1.
    clock += 5000
    const second = makeCard()
    second.adoptAll(10_000)
    const s2 = store.createSession({ title: "Resumed", agent: "claude" }).id
    second.turnStarted(s2, "after restart")
    await waitFor(() => posts.length === 3)
    expect(posts[2]!.contentState.seq).toBe(3)
    await second.abandonAll()
  })

  test("register returns update state without double-advancing seq or arcTick, and ends past-grace zombies", async () => {
    const h = harness()
    const id = h.session("Live")
    h.card.turnStarted(id, "go")
    const reply = h.card.register({
      activityId: "act-1",
      pushToken: TOKEN,
      keepSeconds: 300,
      locale: "zh",
      deviceKey: SESSION_KEY,
      startedAt: h.now(),
    })
    expect(reply.ok).toBe(true)
    expect(reply.action).toBe("update")
    expect(reply.state?.seq).toBe(1)
    expect(reply.state?.arcTick).toBe(0)
    expect(reply.diagnostics).toMatchObject({ focusSession: id, phase: "running", candidateCount: 1, seq: 1 })
    await waitFor(() => h.posts.length === 1)
    expect(h.posts[0]!.contentState.seq).toBe(1)
    expect(h.posts[0]!.contentState.arcTick).toBe(0)

    // Fresh registration with no active session inside grace keeps the card.
    const fresh = harness()
    const freshReply = fresh.card.register({
      activityId: "act-fresh",
      pushToken: TOKEN,
      keepSeconds: 300,
      locale: "zh",
      deviceKey: SESSION_KEY,
      startedAt: fresh.now(),
    })
    expect(freshReply.action).toBe("keep")
    expect(fresh.store.liveCard(SESSION_KEY)).not.toBeNull()

    // Old registration past REGISTER_GRACE_MS with nothing to show drops the row and instructs phone to end.
    const stale = harness()
    const staleReply = stale.card.register({
      activityId: "act-old",
      pushToken: TOKEN,
      keepSeconds: 300,
      locale: "zh",
      deviceKey: SESSION_KEY,
      startedAt: stale.now() - 120_000,
    })
    expect(staleReply.action).toBe("end")
    expect(stale.store.liveCard(SESSION_KEY)).toBeNull()
    await fresh.card.abandonAll()
    await h.card.abandonAll()
  })

  test("liveActivity.sync reconciles empty phone, mismatched id, stale un-stale, and idle cards", async () => {
    const h = harness()
    const id = h.session("Sync")
    h.card.turnStarted(id, "working")
    h.register()
    await waitFor(() => h.posts.length === 1)

    // 1. Stale card on phone -> returns fresh state AND triggers a push update to refresh staleDate.
    const staleSync = h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: true })
    expect(staleSync.action).toBe("update")
    expect(staleSync.state?.sessionId).toBe(id)
    expect(staleSync.diagnostics.focusSession).toBe(id)
    await waitFor(() => h.posts.length === 2)

    // 2. Mismatched activityId -> drops stale server row and tells phone to re-register active card.
    const mismatch = h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-phone-new", stale: false })
    expect(mismatch.action).toBe("reregister")
    expect(h.store.liveCard(SESSION_KEY)).toBeNull()
    await waitFor(() => h.posts.some((p) => p.event === "end" && p.token === TOKEN))

    // 3. Re-register, then sync with activityId=null (phone has 0 cards) -> drops orphaned server row.
    h.register()
    await waitFor(() => h.store.liveCard(SESSION_KEY) !== null)
    const emptySync = h.card.sync({ deviceKey: SESSION_KEY, activityId: null, stale: false })
    expect(emptySync.action).toBe("keep")
    expect(h.store.liveCard(SESSION_KEY)).toBeNull()

    // 4. Matching card when turn ended past linger -> sync drops row and tells phone to end.
    h.register()
    await waitFor(() => h.posts.some((p) => p.contentState.sessionId === id && p.contentState.seq === 1))
    h.card.status(id, "idle", { phase: "interrupted" })
    h.advance(LINGER_MS + 1000)
    const activeRowIdleSync = h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: true })
    expect(activeRowIdleSync.action).toBe("end")
    expect(h.store.liveCard(SESSION_KEY)).toBeNull()
    // Missing row when card is within grace (or still has focus) tells phone to re-register; past grace & idle ends it.
    const missingGraceSync = h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-grace", stale: false, startedAt: h.now() - 1000 })
    expect(missingGraceSync.action).toBe("reregister")
    const idleSync = h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-idle", stale: true, startedAt: h.now() - 120_000 })
    expect(idleSync.action).toBe("end")
    // Mismatched row past grace with nothing active also drops stale server row and instructs phone to end.
    const idleMismatchH = harness()
    idleMismatchH.register()
    idleMismatchH.advance(120_000)
    const idleMismatch = idleMismatchH.card.sync({
      deviceKey: SESSION_KEY,
      activityId: "act-phone-old",
      stale: false,
      startedAt: idleMismatchH.now() - 120_000,
    })
    expect(idleMismatch.action).toBe("end")
    expect(idleMismatchH.store.liveCard(SESSION_KEY)).toBeNull()
    await idleMismatchH.card.abandonAll()

    // 5. Over RPC (`SessionService`): liveActivity.sync works end-to-end.
    const store = new Store(":memory:")
    const posts: Posted[] = []
    const card = new LiveCardNotifier(store, {
      gateway: "https://push.example",
      coalesceMs: 10,
      minStepIntervalMs: 10,
      fetch: (async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)) as Posted)
        return new Response(JSON.stringify({ ok: true }))
      }) as typeof fetch,
    })
    store.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    const service = new SessionService(store, {
      spec: { id: "claude", label: "Claude", transport: "fake", experimental: false, capabilities: FAKE_SPEC.capabilities },
      reply: async () => {},
    }, () => {}, { card })
    const rpcRes = await service.invoke("liveActivity.sync", { activityId: null, stale: false }, "sync-1", { deviceKey: SESSION_KEY })
    expect(rpcRes.type).toBe("result")
    expect((rpcRes.result as { ok: boolean; action: string }).ok).toBe(true)
    expect((rpcRes.result as { action: string }).action).toBe("keep")
    await h.card.abandonAll()
    await card.abandonAll()
  })
})

describe("push-endpoint dedup and atomic fallback", () => {
  test("410 fallbackDelivered and 200 delivered=fallback invoke onFallbackDelivered without firing duplicate local banner", async () => {
    const localFallbacks: string[] = []
    const deliveredCallbacks: string[] = []
    let mode: "410" | "200" = "410"

    const h = harness(() => {
      if (mode === "410") {
        return new Response(JSON.stringify({ error: "gone", reason: "Unregistered", fallbackDelivered: true }), {
          status: 410,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ ok: true, delivered: "fallback", liveGone: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    const sid = h.session("Atomic")
    h.card.turnStarted(sid, "go")
    h.register()

    h.card.armPermission(
      sid,
      { id: "p-410", tool: "Bash", detail: "ls", kind: "execute" },
      (key) => localFallbacks.push(key),
      {
        fallback: {
          prepare: () => ({ ciphertext: "c2VhbGVkLWZhbGxiYWNr", collapseId: "p-410" }),
          onDelivered: (key) => deliveredCallbacks.push(key),
        },
      },
    )
    await waitFor(() => deliveredCallbacks.length === 1 && h.store.listLiveCards().length === 0)
    expect(localFallbacks).toEqual([])
    expect(h.posts[0]?.deliveryId).toBeString()
    expect(h.posts[0]?.fallback).toEqual({ ciphertext: "c2VhbGVkLWZhbGxiYWNr", collapseId: "p-410" })

    // Second scenario: 200 { delivered: "fallback", liveGone: true }
    mode = "200"
    h.register()
    h.card.settle(sid, "p-410")
    h.card.armQuestion(
      sid,
      { id: "q-200", questions: [{ question: "Confirm?" }] },
      (key) => localFallbacks.push(key),
      {
        prepare: () => ({ ciphertext: "c2VhbGVkLXF1ZXN0aW9u", collapseId: "q-200" }),
        onDelivered: (key) => deliveredCallbacks.push(key),
      },
    )
    await waitFor(() => deliveredCallbacks.length === 2 && h.store.listLiveCards().length === 0)
    expect(localFallbacks).toEqual([])
  })

  test("network failure reuses the same deliveryId on inline retry and armRetry without blind fallback; urgent frame cancels retryTimer", async () => {
    const localFallbacks: string[] = []
    let failCount = 2
    const seenIds: string[] = []

    const h = harness(
      (body) => {
        if (typeof body.deliveryId === "string") seenIds.push(body.deliveryId)
        if (failCount > 0) {
          failCount--
          throw new Error("ECONNRESET")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { inlineRetryDelayMs: 5, retryMs: 25 },
    )
    const sid = h.session("Retry")
    h.card.turnStarted(sid, "go")
    h.register()

    h.card.armPermission(
      sid,
      { id: "p-net", tool: "Bash", detail: "pwd", kind: "execute" },
      (key) => localFallbacks.push(key),
      {
        fallback: {
          prepare: () => ({ ciphertext: "c2VhbGVkLXJldHJ5", collapseId: "p-net" }),
        },
      },
    )
    // Attempts 1 & 2 throw during post (2 inline tries); attempt 3 fires from armRetry and succeeds with the same deliveryId.
    await waitFor(() => seenIds.length === 3 && h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError === null)
    expect(new Set(seenIds).size).toBe(1)
    expect(localFallbacks).toEqual([])

    // Separate harness: inline retry succeeds on 2nd inline attempt without hitting armRetry.
    const inlineIds: string[] = []
    let inlineFails = 1
    const hInline = harness(
      (body) => {
        if (typeof body.deliveryId === "string") inlineIds.push(body.deliveryId)
        if (inlineFails > 0) {
          inlineFails--
          throw new Error("ECONNRESET")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { inlineRetryDelayMs: 5, retryMs: 30_000 },
    )
    const sidInline = hInline.session("InlineOk")
    hInline.card.turnStarted(sidInline, "go")
    hInline.register()
    hInline.card.armQuestion(
      sidInline,
      { id: "q-inline", questions: [{ question: "Go?" }] },
      (key) => localFallbacks.push(key),
      { prepare: () => ({ ciphertext: "c2VhbGVkLWlubGluZQ==", collapseId: "q-inline" }) },
    )
    await waitFor(() => inlineIds.length === 2)
    expect(inlineIds[0]).toBe(inlineIds[1])
    expect(localFallbacks).toEqual([])

    // Urgent approval cuts an active 30s retryTimer short immediately instead of waiting for backoff.
    let quietCall = 0
    const hTimer = harness(
      () => {
        quietCall++
        if (quietCall === 1) return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Retry-After": "30" } })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { inlineRetryDelayMs: 5, retryMs: 30_000 },
    )
    const sid2 = hTimer.session("TimerCancel")
    hTimer.card.turnStarted(sid2, "run")
    hTimer.register()
    await waitFor(() => hTimer.posts.length >= 1)
    await Bun.sleep(25)
    const t0 = Date.now()
    hTimer.card.armPermission(sid2, { id: "p-urgent", tool: "Bash", detail: "id", kind: "execute" }, () => {})
    await waitFor(() => hTimer.posts.some((p) => (p.contentState.approval as { requestId?: string } | undefined)?.requestId === "p-urgent"))
    expect(Date.now() - t0).toBeLessThan(2000)

    await h.card.abandonAll()
    await hInline.card.abandonAll()
    await hTimer.card.abandonAll()
  })

  test("400 rejecting fallback or deliveryId downgrades fallbackRefused and retries without fallback", async () => {
    let calls = 0
    const h = harness(() => {
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "invalid_request", message: "unknown field deliveryId" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const sid = h.session("LegacyGw")
    h.card.turnStarted(sid, "go")
    h.register()

    h.card.armPermission(
      sid,
      { id: "p-legacy", tool: "Bash", detail: "ls", kind: "execute" },
      () => {},
      { fallback: { prepare: () => ({ ciphertext: "c2VhbGVk", collapseId: "p-legacy" }) } },
    )
    await waitFor(() => calls === 2)
    expect(h.posts[0]?.deliveryId).toBeString()
    expect(h.posts[0]?.fallback).toBeDefined()
    expect(h.posts[1]?.deliveryId).toBeUndefined()
    expect(h.posts[1]?.fallback).toBeUndefined()
    await h.card.abandonAll()
  })

  test("hydrateMeta keeps lastError for diagnostics without poisoning deliverable, and dropDeviceCard sends end using ticketOverride", async () => {
    const store = new Store(":memory:")
    const ends: Array<Record<string, unknown>> = []
    store.putDevice({ id: "d1", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    store.putLiveCard({
      device_key: SESSION_KEY,
      activity_id: "act-hyd",
      push_token: TOKEN,
      keep_seconds: 900,
      locale: "zh-Hans",
      started_at: 1000,
      focus_session: null,
      state: JSON.stringify({ seq: 4, lastSureAt: 1000, lastError: "old ECONNRESET" }),
    })
    const card = new LiveCardNotifier(store, {
      gateway: "https://push.example",
      fetch: (async (_url, init) => {
        ends.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof fetch,
    })
    card.adoptAll(60_000)
    const sid = store.createSession({ title: "Resume", agent: "fake" }).id
    card.turnStarted(sid, "go")
    const covered = card.armPermission(sid, { id: "p-hyd", tool: "Bash", detail: "ls", kind: "execute" }, () => {})
    expect(covered.has(SESSION_KEY)).toBe(true)
    expect(card.sync({ deviceKey: SESSION_KEY, activityId: "act-hyd", stale: false }).diagnostics.lastError).toBe("old ECONNRESET")

    // Simulate store clearing push_token when endpoint moved, then dropDeviceCard using ticketOverride.
    store.clearDevicePushToken("d1", TICKET)
    card.dropDeviceCard(SESSION_KEY, TICKET)
    await waitFor(() => ends.some((e) => e.event === "end") && store.listLiveCards().length === 0)
    expect(ends.find((e) => e.event === "end")?.ticket).toBe(TICKET)
    await card.abandonAll()
    store.db.close()
  })
})

describe("retryTimer and drain recovery", () => {
  test("urgent/done frame breaking retryTimer while a non-urgent frame is already pending still drains and never stalls subsequent turns", async () => {
    let failNext = false
    const h = harness(
      () => {
        if (failNext) {
          failNext = false
          throw new Error("The operation timed out.")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { retryMs: 30_000, heartbeatMs: 40 },
    )
    const sid = h.session("Deadlock")
    h.card.turnStarted(sid, "first turn")
    h.register()
    await waitFor(() => h.posts.length === 1)

    // Next non-urgent tool update times out -> arms 30s retryTimer and clears heartbeat.
    failNext = true
    h.card.tool(sid, { id: "t1", title: "ls", kind: "execute", status: "running" })
    await waitFor(() => h.posts.length === 2)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toContain("timed out")

    // Another non-urgent tool update arrives during retry backoff and populates card.pending.
    await Bun.sleep(25)
    h.card.tool(sid, { id: "t2", title: "pwd", kind: "execute", status: "running" })
    await Bun.sleep(25)

    // Turn finishes (forceSure/breakRetry) while older non-urgent frame sits in card.pending.
    const t0 = Date.now()
    h.card.status(sid, "idle", { phase: "done", result: "All done." })
    await waitFor(() => h.posts.some((p) => p.contentState.phase === "done"))
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toBeNull()

    // Subsequent turn + heartbeat keep draining normally.
    const sid2 = h.session("FollowUp")
    h.card.turnStarted(sid2, "second turn")
    await waitFor(() => h.posts.some((p) => p.contentState.sessionId === sid2 && p.contentState.phase === "running"))
    const beforeBeat = h.posts.length
    h.advance(CARD_HEARTBEAT_MS)
    await waitFor(() => h.posts.length > beforeBeat)

    // Same deadlock check with armPermission breaking retryTimer over a queued non-urgent frame.
    failNext = true
    h.card.tool(sid2, { id: "t3", title: "cat", kind: "read", status: "running" })
    await waitFor(() => h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError !== null)
    await Bun.sleep(25)
    h.card.tool(sid2, { id: "t4", title: "grep", kind: "search", status: "running" })
    await Bun.sleep(25)
    const t1 = Date.now()
    h.card.armPermission(sid2, { id: "p-after-pending", tool: "Bash", detail: "echo hi", kind: "execute" }, () => {})
    await waitFor(() => h.posts.some((p) => (p.contentState.approval as { requestId?: string } | undefined)?.requestId === "p-after-pending"))
    expect(Date.now() - t1).toBeLessThan(2000)

    await h.card.abandonAll()
  })

  test("queued pending frame during a failing in-flight post resumes draining when retryTimer fires", async () => {
    let releaseFirst!: () => void
    let call = 0
    const h = harness(
      async () => {
        call++
        if (call === 2) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          throw new Error("ECONNRESET")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { retryMs: 30 },
    )
    const sid = h.session("InflightFail")
    h.card.turnStarted(sid, "go")
    h.register()
    await waitFor(() => h.posts.length === 1)

    // Start in-flight call #2 and hold it open while queueing a newer step into card.pending.
    h.card.tool(sid, { id: "t1", title: "step-1", kind: "execute", status: "running" })
    await waitFor(() => call === 2)
    await Bun.sleep(20)
    h.card.tool(sid, { id: "t2", title: "step-2", kind: "read", status: "running" })
    await Bun.sleep(25)

    // Fail call #2; retryTimer fires after 30ms and must drain the queued update.
    releaseFirst()
    await waitFor(() => h.posts.length >= 3 && h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError === null)
    await h.card.abandonAll()
  })

  test("sync(stale: true) immediately breaks an active retryTimer backoff at priority 10", async () => {
    let calls = 0
    const h = harness(
      () => {
        calls++
        if (calls === 2) throw new Error("timeout")
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { retryMs: 30_000 },
    )
    const sid = h.session("StalePreempt")
    h.card.turnStarted(sid, "work")
    h.register()
    await waitFor(() => h.posts.length === 1)

    h.card.tool(sid, { id: "t1", title: "step", kind: "execute", status: "running" })
    await waitFor(() => h.posts.length === 2)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toContain("timeout")

    const t0 = Date.now()
    const reply = h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: true })
    expect(reply.action).toBe("update")
    await waitFor(() => h.posts.length === 3)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(h.posts[2]?.priority).toBe(10)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toBeNull()
    await h.card.abandonAll()
  })

  test("background session tool updates do not break 429 retry backoff, while a new request breaks it", async () => {
    let calls = 0
    const h = harness(
      () => {
        calls++
        if (calls === 2) {
          return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Retry-After": "30" } })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { retryMs: 30_000 },
    )
    const sidA = h.session("WaitA")
    const sidB = h.session("BgB")
    h.card.turnStarted(sidA, "a")
    h.register()
    await waitFor(() => h.posts.length === 1)

    h.card.armQuestion(sidA, { id: "q-a", questions: [{ question: "Continue?" }] }, () => {})
    await waitFor(() => h.posts.length === 2)

    // Background session B emits tool updates past coalesceMs/minStepIntervalMs; must NOT cancel the 30s 429 retryTimer.
    h.card.turnStarted(sidB, "b")
    await Bun.sleep(25)
    h.card.tool(sidB, { id: "tb-1", title: "rg", kind: "search", status: "running" })
    await Bun.sleep(50)
    expect(h.posts.length).toBe(2)

    // A higher-rank permission request DOES take focus and break the backoff immediately.
    const t0 = Date.now()
    h.card.armPermission(sidB, { id: "p-b", tool: "Bash", detail: "pwd", kind: "execute" }, () => {})
    await waitFor(() => h.posts.some((p) => (p.contentState.approval as { requestId?: string } | undefined)?.requestId === "p-b"))
    expect(Date.now() - t0).toBeLessThan(2000)
    await h.card.abandonAll()
  })

  test("pushRegistered resumes a card paused after BadDeviceToken cleared its ticket", async () => {
    let dropTicket = true
    const h = harness(() => {
      if (dropTicket) {
        dropTicket = false
        return new Response(JSON.stringify({ error: "gone", reason: "BadDeviceToken" }), { status: 410 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const sid = h.session("TicketRecover")
    h.card.turnStarted(sid, "go")
    h.register()
    await waitFor(() => h.posts.length === 1)
    await waitFor(() => h.store.deviceByKey(SESSION_KEY)?.push_token === null)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toContain("ticket dropped")

    // Phone receives device.push(registered: false) and re-registers a fresh push ticket.
    const freshTicket = "ticket-two-bbbbbbbbbbbb"
    h.store.setDevicePushToken(SESSION_KEY, freshTicket)
    h.card.pushRegistered(SESSION_KEY)
    await waitFor(() => h.posts.length === 2)
    expect(h.posts[1]?.ticket).toBe(freshTicket)
    expect(h.posts[1]?.priority).toBe(10)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toBeNull()
    await h.card.abandonAll()
  })

  test("close() cancels armed timers before db.close(), and same-tick urgent plain frame after sync(stale: true) preserves priority 10", async () => {
    let failSecond = true
    const h = harness(
      () => {
        if (failSecond && h.posts.length === 2) {
          failSecond = false
          throw new Error("timeout")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { retryMs: 30_000, heartbeatMs: 25, lingerMs: 25 },
    )
    const sid = h.session("CloseAndForceSure")
    const sidOther = h.session("Other")
    h.card.turnStarted(sid, "go")
    h.register()
    await waitFor(() => h.posts.length === 1)

    // Tool push fails -> arms retryTimer. Then sync(stale: true) sets forceSure/breakRetry, and same-tick
    // forget(sidOther) triggers a plain flush (noticeKey === undefined) before drain() wakes.
    h.card.tool(sid, { id: "t1", title: "ls", kind: "execute", status: "running" })
    await waitFor(() => h.posts.length === 2)
    h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: true })
    h.card.forget(sidOther)
    await waitFor(() => h.posts.length >= 3)
    expect(h.posts[2]?.priority).toBe(10)

    // Finish turn so dismiss timer is armed, then close() and immediately close db without timer crashes.
    h.card.status(sid, "idle", { phase: "done" })
    await waitFor(() => h.posts.some((p) => p.contentState.phase === "done"))
    h.card.close()
    h.store.db.close()

    // Also verify close() cancels an active retryTimer before db.close().
    const hRetry = harness(
      () => {
        throw new Error("ECONNRESET")
      },
      { retryMs: 25 },
    )
    const rsid = hRetry.session("RetryClose")
    hRetry.card.turnStarted(rsid, "go")
    hRetry.register()
    await waitFor(() => hRetry.posts.length === 1)
    hRetry.card.close()
    hRetry.store.db.close()
    await Bun.sleep(60)
  })

  test("breakRetry frame queued during an in-flight post that fails with 429 cuts retryTimer and drains immediately", async () => {
    let releaseInflight!: () => void
    let call = 0
    const h = harness(
      async () => {
        call++
        if (call === 2) {
          await new Promise<void>((resolve) => {
            releaseInflight = resolve
          })
          return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Retry-After": "30" } })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { retryMs: 30_000 },
    )
    const sidA = h.session("InflightAlertA")
    const sidB = h.session("BreakRetryB")
    h.card.turnStarted(sidA, "a")
    h.card.turnStarted(sidB, "b")
    h.register()
    await waitFor(() => h.posts.length === 1)

    // Hold alerting question post #2 in flight (unabortable because alerts === true).
    h.card.armQuestion(sidA, { id: "q-inflight", questions: [{ question: "Proceed?" }] }, () => {})
    await waitFor(() => call === 2)

    // Higher-rank permission arrives while #2 is in flight -> sets card.pending with breakRetry: true.
    h.card.armPermission(sidB, { id: "p-break", tool: "Bash", detail: "ls", kind: "execute" }, () => {})
    await Bun.sleep(20)

    // Failing #2 arms a 30s retryTimer; drain() must break it immediately for the pending breakRetry frame.
    const t0 = Date.now()
    releaseInflight()
    await waitFor(() => h.posts.some((p) => (p.contentState.approval as { requestId?: string } | undefined)?.requestId === "p-break"))
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toBeNull()
    await h.card.abandonAll()
  })

  test("close() guards in-flight post() and postStart() across fetch and response.json() without touching closed db", async () => {
    // 1. In-flight post() whose response resolves with 200 { endpoint } after close() + db.close().
    let releasePostJson!: (v: string) => void
    let postCall = 0
    let endpointCallbacks = 0
    const store1 = new Store(":memory:")
    const card1 = new LiveCardNotifier(store1, {
      gateway: "https://push.example",
      coalesceMs: 10,
      minStepIntervalMs: 10,
      onEndpointResolved: () => {
        endpointCallbacks++
      },
      fetch: (async () => {
        postCall++
        if (postCall === 1) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: () =>
              new Promise((resolve) => {
                releasePostJson = (ep) => resolve({ endpoint: ep })
              }),
          } as unknown as Response
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    store1.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    const s1 = store1.createSession({ title: "CloseInflightPost", agent: "claude" }).id
    card1.turnStarted(s1, "go")
    card1.register({ activityId: "act-1", pushToken: TOKEN, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    await waitFor(() => postCall === 1)
    card1.close()
    store1.db.close()
    releasePostJson("ep-after-close")
    await Bun.sleep(30)
    expect(endpointCallbacks).toBe(0)

    // 2. In-flight postStart() whose fetch resolves with 410 BadDeviceToken after close() + db.close().
    let releaseStart!: () => void
    let startCalled = 0
    let droppedCallbacks = 0
    const store2 = new Store(":memory:")
    const card2 = new LiveCardNotifier(store2, {
      gateway: "https://push.example",
      startDelayMs: 5,
      onTicketDropped: () => {
        droppedCallbacks++
      },
      fetch: (async () => {
        startCalled++
        await new Promise<void>((resolve) => {
          releaseStart = resolve
        })
        return new Response(JSON.stringify({ error: "gone", reason: "BadDeviceToken" }), { status: 410 })
      }) as unknown as typeof fetch,
    })
    store2.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    store2.setDeviceLiveStart(SESSION_KEY, { token: "cd".repeat(32), accountId: "acct-1", locale: "zh-Hans", keepSeconds: 900 })
    const s2 = store2.createSession({ title: "CloseInflightStart", agent: "claude" }).id
    card2.turnStarted(s2, "go")
    await waitFor(() => startCalled === 1)
    card2.close()
    store2.db.close()
    releaseStart()
    await Bun.sleep(30)
    expect(droppedCallbacks).toBe(0)
  })

  test("pushRegistered retries push-to-start after postStart dropped a bad ticket", async () => {
    let dropTicket = true
    const h = harness(
      () => {
        if (dropTicket) {
          dropTicket = false
          return new Response(JSON.stringify({ error: "gone", reason: "BadDeviceToken" }), { status: 410 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { startDelayMs: 5 },
    )
    h.store.setDeviceLiveStart(SESSION_KEY, { token: "cd".repeat(32), accountId: "acct-1", locale: "zh-Hans", keepSeconds: 900 })
    const sid = h.session("StartRecover")
    h.card.turnStarted(sid, "go")

    await waitFor(() => h.posts.length === 1 && h.store.deviceByKey(SESSION_KEY)?.push_token === null)
    expect(h.posts[0]?.event).toBe("start")

    const freshTicket = "ticket-start-recover-bbbb"
    h.store.setDevicePushToken(SESSION_KEY, freshTicket)
    h.card.pushRegistered(SESSION_KEY)
    await waitFor(() => h.posts.length === 2)
    expect(h.posts[1]?.event).toBe("start")
    expect(h.posts[1]?.ticket).toBe(freshTicket)
    await h.card.abandonAll()
  })
})

describe("Phase A liveness watchdog, foreground sync probe, and transient ECONNRESET retry", () => {
  test("60s watchdog heals an idle busy card with missing timers and skips invalid-ticket / paused / idle-done cards", async () => {
    const logs: string[] = []
    let postsSeen = 0
    const store = new Store(":memory:")
    let clock = 1_800_000_000_000
    const card = new LiveCardNotifier(store, {
      gateway: "https://push.example",
      coalesceMs: 5,
      minStepIntervalMs: 5,
      heartbeatMs: 20,
      retryMs: 20,
      watchdogIntervalMs: 0, // sweep explicitly in test to keep wall timing deterministic
      watchdogStaleThresholdMs: 50,
      now: () => clock,
      log: (line) => logs.push(line),
      fetch: (async () => {
        postsSeen++
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    store.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
    const sid = store.createSession({ title: "Watchdog", agent: "claude" }).id
    card.turnStarted(sid, "work")
    card.register({ activityId: "act-wd", pushToken: TOKEN, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    await waitFor(() => postsSeen === 1)

    // Healthy card right after push has active heartbeat -> watchdog sweep does nothing.
    const internal = card as unknown as {
      cards: Map<string, { timers: { clearAll: () => void }; fsm: { timers: Record<string, number | null>; phase: string } }>
      runWatchdogSweep: () => string[]
    }
    expect(internal.runWatchdogSweep()).toEqual([])

    // Simulate a dropped heartbeat / missing driver while busy turn is still running and clock passes stale threshold.
    const liveEntry = internal.cards.get(SESSION_KEY)!
    liveEntry.timers.clearAll()
    liveEntry.fsm.timers.heartbeat = null
    clock += 100

    const healed = internal.runWatchdogSweep()
    expect(healed).toEqual([SESSION_KEY])
    expect(logs.some((line) => line.includes("watchdog healed device"))).toBe(true)
    await waitFor(() => postsSeen === 2)
    expect(card.sync({ deviceKey: SESSION_KEY, activityId: "act-wd", stale: false }).diagnostics.lastError).toBeNull()

    // Watchdog must NOT heal when device lacks a valid push ticket.
    store.clearDevicePushToken("phone", TICKET)
    liveEntry.timers.clearAll()
    liveEntry.fsm.timers.heartbeat = null
    clock += 100_000
    expect(internal.runWatchdogSweep()).toEqual([])

    // Watchdog must skip paused (backoff) and idle-done cards even with valid ticket and elapsed clock.
    store.setDevicePushToken(SESSION_KEY, TICKET)
    liveEntry.fsm.phase = "backoff"
    clock += 100_000
    expect(internal.runWatchdogSweep()).toEqual([])

    liveEntry.fsm.phase = "idle"
    card.status(sid, "idle")
    await waitFor(() => postsSeen === 3)
    liveEntry.timers.clearAll()
    liveEntry.fsm.timers.heartbeat = null
    clock += 100_000
    expect(internal.runWatchdogSweep()).toEqual([])

    card.close()
    store.db.close()
  })

  test("foreground sync(stale: false) probes APNs at priority 10 when card is idle with lastError or stale lastPushAt, obeying cooldown", async () => {
    let failCount = 0
    const h = harness(
      () => {
        if (failCount > 0) {
          failCount--
          return new Response(JSON.stringify({ error: "bad_gateway" }), { status: 400 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { heartbeatMs: 60_000, sureMs: 120_000, syncProbeCooldownMs: 30_000 },
    )
    const sid = h.session("ForegroundProbe")
    h.card.turnStarted(sid, "work")
    h.register()
    await waitFor(() => h.posts.length === 1)

    // Force a non-retryable failure on a step so card sits in idle with lastError !== null.
    failCount = 1
    h.advance(100)
    h.card.tool(sid, { id: "t1", title: "step", kind: "execute", status: "running" })
    await waitFor(() => h.posts.length === 2)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).action).toBe("update")
    await waitFor(() => h.posts.length === 3)
    expect(h.posts[2]?.priority).toBe(10)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toBeNull()

    // Now card is healthy; immediate sync(stale: false) does NOT probe.
    await Bun.sleep(25)
    expect(h.posts.length).toBe(3)

    // Advance past sureMs without a successful push -> foreground sync(stale: false) triggers recovery probe.
    h.advance(125_000)
    h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false })
    await waitFor(() => h.posts.length === 4)
    expect(h.posts[3]?.priority).toBe(10)

    // Immediate second sync(stale: false) within cooldown is throttled (no extra probe).
    h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false })
    await Bun.sleep(25)
    expect(h.posts.length).toBe(4)

    await h.card.abandonAll()
  })

  test("plain update recovers from transient ECONNRESET via 1 short abortable inline retry without backoff, and aborts immediately on urgent or close", async () => {
    // 1. Plain tool update fails once with ECONNRESET and succeeds on inline retry without hitting backoff.
    let resetOnce = true
    const h = harness(
      () => {
        if (h.posts.length === 2 && resetOnce) {
          resetOnce = false
          throw new Error("ECONNRESET: The socket connection was closed unexpectedly")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { retryMs: 30_000, plainResetRetryDelayMs: 10 },
    )
    const sid = h.session("PlainInlineReset")
    h.card.turnStarted(sid, "go")
    h.register()
    await waitFor(() => h.posts.length === 1)

    const t0 = Date.now()
    h.card.tool(sid, { id: "t1", title: "step", kind: "execute", status: "running" })
    await waitFor(() => h.posts.length === 3)
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(h.card.sync({ deviceKey: SESSION_KEY, activityId: "act-1", stale: false }).diagnostics.lastError).toBeNull()
    await h.card.abandonAll()

    // 2. Urgent approval preempts during plainResetRetryDelayMs sleep immediately.
    let resetPreempt = true
    const hp = harness(
      () => {
        if (hp.posts.length === 2 && resetPreempt) {
          resetPreempt = false
          throw new Error("ECONNRESET")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { plainResetRetryDelayMs: 10_000, retryMs: 30_000 },
    )
    const psid = hp.session("PreemptResetSleep")
    hp.card.turnStarted(psid, "go")
    hp.register()
    await waitFor(() => hp.posts.length === 1)

    hp.card.tool(psid, { id: "t1", title: "step", kind: "execute", status: "running" })
    await waitFor(() => hp.posts.length === 2)
    const p0 = Date.now()
    hp.card.armPermission(psid, { id: "p-preempt", tool: "Bash", detail: "pwd", kind: "execute" }, () => {})
    await waitFor(() => hp.posts.some((p) => (p.contentState.approval as { requestId?: string } | undefined)?.requestId === "p-preempt"))
    expect(Date.now() - p0).toBeLessThan(1500)
    await hp.card.abandonAll()
  })

  test("retired ending card whose aborted plain update settles as superseded never ends replacement Android card", async () => {
    const store = new Store(":memory:")
    const posts: Array<{ token: string; event: string; phase?: unknown }> = []
    let holdFirstFetch = true
    let releaseFirstFetch: (() => void) | null = null

    const card = new LiveCardNotifier(store, {
      gateway: "https://push.example",
      coalesceMs: 1,
      minStepIntervalMs: 1,
      heartbeatMs: 60_000,
      sureMs: 60_000,
      watchdogIntervalMs: 0,
      log: () => {},
      fetch: ((_url, init) => {
        const body = JSON.parse(String(init?.body)) as { token: string; event: string; contentState?: { phase?: unknown } }
        if (holdFirstFetch && body.event === "update") {
          holdFirstFetch = false
          return new Promise<Response>((_resolve, reject) => {
            releaseFirstFetch = () => reject(new Error("aborted_after_retire"))
          })
        }
        posts.push({ token: body.token, event: body.event, phase: body.contentState?.phase })
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      }) as typeof fetch,
    })

    try {
      store.putDevice({ id: "android-1", session_key: SESSION_KEY, name: "Pixel", created_at: 1, push_token: TICKET })
      store.setDevicePushPlatform(SESSION_KEY, "android")
      card.turnStarted("s-race", "work")
      card.register({ activityId: "android:act-1", pushToken: TOKEN, keepSeconds: 300, locale: "en", deviceKey: SESSION_KEY, startedAt: 1_000 })

      await waitFor(() => releaseFirstFetch !== null)

      // Urgent approval aborts the held plain in-flight fetch (marking superseded signal aborted),
      // while forget() puts cardA into "ending" waiting for that aborted fetch to unwind.
      card.armPermission("s-race", { id: "req-race", tool: "Bash", detail: "pwd", kind: "execute" }, () => {})
      const internal = card as unknown as {
        cards: Map<string, { abort?: AbortController; fsm: { phase: string } }>
      }
      const cardA = internal.cards.get(SESSION_KEY)!
      cardA.abort?.abort()
      void card.end("android:act-1", "other-device-key")
      expect(cardA.fsm.phase).not.toBe("ending")
      void card.end("android:act-1", SESSION_KEY)
      expect(cardA.fsm.phase).toBe("ending")

      // Phone reopens an Android Live Card on the same shared push token before fetch #1 unwinds.
      card.turnStarted("s-race-2", "next work")
      card.register({ activityId: "android:act-1", pushToken: TOKEN, keepSeconds: 300, locale: "en", deviceKey: SESSION_KEY, startedAt: 2_000 })

      // Release held fetch #1 after retirement: it settles as "superseded".
      releaseFirstFetch!()
      await waitFor(() => posts.some((p) => p.event === "update"))
      await Bun.sleep(20)

      expect(posts.some((p) => p.event === "end")).toBe(false)
    } finally {
      await card.abandonAll()
      store.db.close()
    }
  })
})

describe("audit remediation #021, #027, #028", () => {
  test("#021 dropDeviceCard retires in-memory card and sends event:end even after store.deleteDevice removed devices/live_cards rows", async () => {
    const store = new Store(":memory:")
    const posts: Posted[] = []
    const card = new LiveCardNotifier(store, {
      gateway: "https://push.example",
      coalesceMs: 5,
      minStepIntervalMs: 5,
      heartbeatMs: 50,
      watchdogIntervalMs: 0,
      log: () => {},
      fetch: (async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)) as Posted)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof fetch,
    })
    try {
      store.putDevice({ id: "d-rev", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
      const sid = store.createSession({ title: "RevokeCard", agent: "claude" }).id
      card.turnStarted(sid, "work")
      card.register({ activityId: "act-rev", pushToken: TOKEN, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
      await waitFor(() => posts.length === 1)

      const capturedRow = store.liveCard(SESSION_KEY)!
      expect(capturedRow).not.toBeNull()
      store.deleteDevice("d-rev")
      expect(store.liveCard(SESSION_KEY)).toBeNull()

      card.dropDeviceCard(SESSION_KEY, capturedRow, TICKET)
      const internal = card as unknown as {
        cardPhaseSnapshot: () => Array<{ deviceKey: string }>
        activeTimerCount: () => number
      }
      expect(internal.cardPhaseSnapshot()).toHaveLength(0)
      await waitFor(() => posts.some((p) => p.event === "end"))
      const endPost = posts.find((p) => p.event === "end")!
      expect(endPost.ticket).toBe(TICKET)
      expect(endPost.token).toBe(TOKEN)

      // Also when no live_cards row existed, dropDeviceCard still retires an in-memory card cleanly.
      const orphanKey = "99".repeat(32)
      store.putDevice({ id: "d-mem", session_key: orphanKey, name: "Orphan", created_at: 2, push_token: TICKET })
      const cardInternals = card as unknown as {
        cards: Map<string, unknown>
        card: (k: string) => unknown
        dispatchCard: (c: unknown, ev: unknown) => void
      }
      const memCard = cardInternals.card(orphanKey)
      cardInternals.dispatchCard(memCard, { type: "ArmRotate", deadlineMs: Date.now() + 60_000 })
      expect(internal.cardPhaseSnapshot().map((entry) => entry.deviceKey)).toEqual([orphanKey])
      card.dropDeviceCard(orphanKey)
      expect(internal.cardPhaseSnapshot()).toHaveLength(0)
    } finally {
      card.close()
      store.db.close()
    }
  })

  test("#027 clears superseded retryDelivery on PostSucceeded/EnqueueFrame without out-of-band banners, and resolves delegated waits via event=fallback", async () => {
    // 1. Delegated `failed` fails with ECONNRESET (both inline attempts), gets retired by next turn, then a plain running update succeeds.
    // Hard invariant (2026-12-23): never emit an out-of-band PushNotifier banner for a delegated delivery.
    let failResultCount = 2
    const fallbackSent: string[] = []
    const resolveEvents: Array<Record<string, unknown>> = []
    const h = harness(
      (body) => {
        if ((body as { event?: string }).event === "fallback") {
          resolveEvents.push(body as unknown as Record<string, unknown>)
          return new Response(JSON.stringify({ ok: true, delivered: "liveactivity", deduplicated: true }), { status: 200 })
        }
        if (failResultCount > 0 && body.contentState.phase === "failed") {
          failResultCount -= 1
          throw new Error("ECONNRESET")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { inlineRetryDelayMs: 5, retryMs: 60_000 },
    )
    const sid = h.session("DelegatedLeak")
    h.card.turnStarted(sid, "turn 1")
    h.register()
    await waitFor(() => h.posts.length === 1)

    h.card.status(sid, "idle", { phase: "failed", result: "Fail 1." })
    h.card.takeResult(sid, (key) => fallbackSent.push(key), {
      prepare: () => ({ ciphertext: "c2VhbGVkLXJlc3VsdA==", collapseId: "fail-1" }),
    })
    // Wait until the failed post fails twice (initial + inline retry) and enters backoff with delegated retryDelivery.
    await waitFor(() => h.posts.filter((p) => p.contentState.phase === "failed").length === 2)
    await Bun.sleep(20)

    const internal = h.card as unknown as {
      notices: Map<string, unknown>
      cards: Map<string, { fsm: { retryDelivery?: unknown; phase: string } }>
      dispatchCard: (card: unknown, ev: unknown) => void
    }
    expect(internal.cards.get(SESSION_KEY)?.fsm.retryDelivery).toBeDefined()

    // Start turn 2 -> retires turn 1's result notice while retryDelivery still holds it.
    h.card.turnStarted(sid, "turn 2")
    expect(internal.notices.size).toBe(1)

    // Heal / flush turn 2's plain running update (no noticeKey) -> PostSucceeded clears retryDelivery and resolves delegated failed via event=fallback.
    const cardState = internal.cards.get(SESSION_KEY)!
    internal.dispatchCard(cardState, { type: "WatchdogHeal" })
    await waitFor(() => h.posts.some((p, i) => i >= 3 && p.contentState.phase === "running"))
    await waitFor(() => resolveEvents.length === 1)
    await Bun.sleep(20)

    expect(cardState.fsm.retryDelivery).toBeUndefined()
    expect(fallbackSent).toEqual([])
    expect(resolveEvents[0]?.event).toBe("fallback")
    expect(internal.notices.size).toBe(0)

    // 2. Delegated `failed` overwritten by EnqueueFrame with a new alert resolves via event=fallback without out-of-band banners.
    failResultCount = 2
    const fallbackSent2: string[] = []
    h.card.status(sid, "idle", { phase: "failed", result: "Fail 2." })
    h.card.takeResult(sid, (key) => fallbackSent2.push(key), {
      prepare: () => ({ ciphertext: "c2VhbGVkLXJlc3VsdC0y", collapseId: "fail-2" }),
    })
    await waitFor(() => h.posts.filter((p) => p.contentState?.phase === "failed").length === 4)
    await Bun.sleep(20)

    h.card.turnStarted(sid, "turn 3")
    expect(internal.notices.size).toBe(1)
    h.card.armPermission(sid, { id: "perm-3", tool: "Bash", detail: "pwd", kind: "execute" }, () => {})
    await waitFor(() => h.posts.some((p) => (p.contentState?.approval as { requestId?: string } | undefined)?.requestId === "perm-3"))
    await waitFor(() => resolveEvents.length === 2)
    await Bun.sleep(20)

    expect(fallbackSent2).toEqual([])
    expect(resolveEvents[1]?.event).toBe("fallback")
    // Only the active perm-3 notice remains; retired fail-2 notice was released.
    expect(internal.notices.size).toBe(1)
    expect(internal.cards.get(SESSION_KEY)?.fsm.retryDelivery).toBeUndefined()
    h.card.settle(sid, "perm-3")
    expect(internal.notices.size).toBe(0)

    // 3. Successful `done` never emits alert, deliveryId, fallback, or event=fallback even on ECONNRESET.
    const doneResolveBefore = resolveEvents.length
    const doneFallbacks: string[] = []
    h.card.status(sid, "idle", { phase: "done", result: "Done silently." })
    h.card.takeResult(sid, (key) => doneFallbacks.push(key), {
      prepare: () => ({ ciphertext: "c2VhbGVkLWRvbmU=", collapseId: "done-quiet" }),
    })
    await waitFor(() => h.posts.some((p) => p.contentState?.phase === "done"))
    const donePost = h.posts.find((p) => p.contentState?.phase === "done")!
    expect(donePost.priority).toBe(10)
    expect(donePost.alert).toBeUndefined()
    expect(donePost.deliveryId).toBeUndefined()
    expect(doneFallbacks).toEqual([])
    expect(resolveEvents.length).toBe(doneResolveBefore)

    // 4. Delegated `question` failing into backoff and then superseded by an approval resolves via event=fallback (never out-of-band).
    let failQuestion = 2
    const waitFallbacks: string[] = []
    const resolveBodies: Array<Record<string, unknown>> = []
    const h3 = harness(
      (body) => {
        if ((body as { event?: string }).event === "fallback") {
          resolveBodies.push(body as unknown as Record<string, unknown>)
          return new Response(JSON.stringify({ ok: true, delivered: "fallback" }), { status: 200 })
        }
        if (failQuestion > 0 && (body.contentState.question as { requestId?: string } | undefined)?.requestId === "q-x") {
          failQuestion -= 1
          throw new Error("The operation timed out.")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      { inlineRetryDelayMs: 5, retryMs: 60_000 },
    )
    const sx = h3.session("QuestionX")
    const sy = h3.session("ApprovalY")
    h3.card.turnStarted(sx, "x")
    h3.card.turnStarted(sy, "y")
    h3.register()
    await waitFor(() => h3.posts.length === 1)
    h3.card.armQuestion(
      sx,
      { id: "q-x", questions: [{ question: "continue?" }] },
      (key) => waitFallbacks.push(key),
      { prepare: () => ({ ciphertext: "c2VhbGVkLXEteA==", collapseId: "q-x" }) },
    )
    await waitFor(() => h3.posts.filter((p) => (p.contentState.question as { requestId?: string } | undefined)?.requestId === "q-x").length === 2)
    await Bun.sleep(20)
    const questionDeliveryId = h3.posts.find((p) => (p.contentState.question as { requestId?: string } | undefined)?.requestId === "q-x")?.deliveryId
    expect(questionDeliveryId).toBeDefined()
    // Approval outranks question in pickFocus and supersedes the delegated backoff delivery.
    h3.card.armPermission(
      sy,
      { id: "perm-y", tool: "Bash", detail: "echo y", kind: "execute" },
      () => {},
      { fallback: { prepare: () => ({ ciphertext: "c2VhbGVkLXBlcm0teQ==", collapseId: "perm-y" }) } },
    )
    await waitFor(() => resolveBodies.length === 1)
    expect(waitFallbacks).toEqual([])
    expect(resolveBodies[0]?.event).toBe("fallback")
    expect(resolveBodies[0]?.deliveryId).toBe(questionDeliveryId)
    expect(resolveBodies[0]?.fallback).toEqual({ ciphertext: "c2VhbGVkLXEteA==", collapseId: "q-x" })
    await h3.card.abandonAll()
    await h.card.abandonAll()
  })

  test("register(!same) and sync(null) resolve delegated wait backoff using original card token, and silent done emits no deliveryId or timeout_delegated", async () => {
    const resolvedTokens: Array<{ token?: string; deliveryId?: string }> = []
    const deliveredMeta: Array<{ kind: string; gatewayStatus: string }> = []
    const h = harness(
      (body) => {
        if ((body as { event?: string }).event === "fallback") {
          resolvedTokens.push({ token: body.token, deliveryId: body.deliveryId })
          return new Response(JSON.stringify({ ok: true, delivered: "fallback" }), { status: 200 })
        }
        if ((body.contentState.question as { requestId?: string } | undefined)?.requestId === "q-rot") {
          throw new Error("The operation timed out.")
        }
        if (body.contentState.phase === "done") {
          throw new Error("The operation timed out.")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      {
        inlineRetryDelayMs: 5,
        retryMs: 60_000,
        onAlertDelivered: (info) => deliveredMeta.push({ kind: info.kind, gatewayStatus: info.gatewayStatus }),
      },
    )
    const s = h.session("Rot")
    h.card.turnStarted(s, "go")
    const oldToken = "11".repeat(32)
    h.card.register({ activityId: "a-old", pushToken: oldToken, keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    await waitFor(() => h.posts.length === 1)
    h.card.armQuestion(
      s,
      { id: "q-rot", questions: [{ question: "ok?" }] },
      () => {},
      { prepare: () => ({ ciphertext: "c2VhbGVk", collapseId: "q-rot" }) },
    )
    await waitFor(() => h.posts.filter((p) => (p.contentState?.question as { requestId?: string } | undefined)?.requestId === "q-rot").length === 2)
    await Bun.sleep(20)
    // Token rotation before retry fires must resolve against oldToken, never the new token.
    h.card.register({ activityId: "a-new", pushToken: "22".repeat(32), keepSeconds: 300, locale: "zh", deviceKey: SESSION_KEY })
    await waitFor(() => resolvedTokens.length === 1)
    expect(resolvedTokens[0]?.token).toBe(oldToken)

    // Silent `done` emits no alert, no deliveryId, and no timeout_delegated entry even when the post times out.
    h.card.settle(s, "q-rot")
    h.card.status(s, "idle", { phase: "done", result: "Done." })
    h.card.takeResult(s, () => {}, { prepare: () => ({ ciphertext: "c2VhbGVkLWRvbmU=", collapseId: "done-1" }) })
    await waitFor(() => h.posts.some((p) => p.contentState?.phase === "done"))
    await Bun.sleep(20)
    const donePost = h.posts.find((p) => p.contentState?.phase === "done")!
    expect(donePost.priority).toBe(10)
    expect(donePost.alert).toBeUndefined()
    expect(donePost.deliveryId).toBeUndefined()
    expect(deliveredMeta.some((m) => m.kind === "done" || m.gatewayStatus === "timeout_delegated")).toBe(false)
    // sync(null) clears the card cleanly.
    h.card.sync({ deviceKey: SESSION_KEY, activityId: null, stale: false })
    await h.card.abandonAll()
  })

  test("#028 clamps parseRetryAfterMs and FSM retryAfterMs to [0, RETRY_AFTER_MAX_MS] and clamps TimerMap.arm to MAX_TIMER_MS", async () => {
    // 1. FSM clamps retryAfterMs to [0, RETRY_AFTER_MAX_MS].
    const config: CardFsmConfig = {
      coalesceMs: 1000,
      minStepIntervalMs: 2000,
      heartbeatMs: CARD_HEARTBEAT_MS,
      sureMs: CARD_SURE_MS,
      retryMs: CARD_RETRY_MS,
      reassertMs: 60_000,
    }
    const now = 1_800_000_000_000
    let state = createCardFsmState(now)
    state = stepCardFsm(
      state,
      {
        type: "EnqueueFrame",
        frame: { state: { seq: 1 }, forceSure: false, kind: undefined, noticeKey: undefined, focus: "s1", gen: 0, busy: true, urgent: false },
      },
      { nowMs: now, randomUnit: 0, config },
    ).state
    state = stepCardFsm(state, { type: "DispatchReady", gen: 0 }, { nowMs: now, randomUnit: 0, config }).state
    const clampedHigh = stepCardFsm(
      state,
      { type: "PostFailed", gen: 0, event: "update", error: "429", retryable: true, retryAfterMs: 99_999_999_000 },
      { nowMs: now, randomUnit: 0, config },
    ).state
    expect(clampedHigh.timers.retry! - now).toBe(RETRY_AFTER_MAX_MS)

    const clampedNeg = stepCardFsm(
      state,
      { type: "PostFailed", gen: 0, event: "update", error: "429", retryable: true, retryAfterMs: -10_000 },
      { nowMs: now, randomUnit: 0, config },
    ).state
    expect(clampedNeg.timers.retry! - now).toBe(CARD_RETRY_MS)

    // 2. LiveCardNotifier clamps HTTP Retry-After header and TimerMap.arm delays <= MAX_TIMER_MS (2_147_000_000).
    const delays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      if (typeof ms === "number") delays.push(ms)
      return origSetTimeout(fn, ms, ...rest)
    }) as typeof setTimeout
    try {
      const h = harness(() => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Retry-After": "99999999" } }), {
        retryMs: 30_000,
      })
      const sid = h.session("HugeRetryAfter")
      h.card.turnStarted(sid, "go")
      h.register()
      await waitFor(() => h.posts.length === 1)
      await Bun.sleep(20)

      const internal = h.card as unknown as {
        cards: Map<string, { fsm: { timers: { retry: number | null } } }>
        dispatchCard: (card: unknown, ev: unknown) => void
      }
      const cardEntry = internal.cards.get(SESSION_KEY)!
      expect(cardEntry.fsm.timers.retry! - h.now()).toBe(RETRY_AFTER_MAX_MS)

      // Far-future deadline in TimerMap.arm must clamp setTimeout delay to MAX_TIMER_MS (2_147_000_000), not 2^31-1.
      delays.length = 0
      internal.dispatchCard(cardEntry, { type: "ArmRotate", deadlineMs: h.now() + 5_000_000_000 })
      expect(delays).toContain(MAX_TIMER_MS)
      expect(delays.every((d) => d <= MAX_TIMER_MS)).toBe(true)

      h.card.close()
      h.store.db.close()
    } finally {
      globalThis.setTimeout = origSetTimeout
    }
  })
})
