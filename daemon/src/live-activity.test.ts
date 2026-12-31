import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { FAKE_SPEC } from "./adapter/fake"
import type { AgentAdapter } from "./adapter/types"
import { LiveActivityNotifier } from "./live-activity"
import { LIVE_ALERT_KEYS, LIVE_ALERT_TEXT } from "./live-alerts"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { type DeviceRow, Store } from "./store"
import { scaled } from "./test-support/wait"

const SESSION_KEY = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
const TICKET = "ticket-one-aaaaaaaaaaaa"
const ACTIVITY = "ab".repeat(32)

function scripted(id: string, reply: AgentAdapter["reply"]): AgentAdapter {
  return { spec: { id, label: id, transport: "fake", experimental: false, capabilities: FAKE_SPEC.capabilities }, reply }
}

type Posted = {
  priority: number
  event: string
  token: string
  contentState: Record<string, unknown>
  dismissalDate?: number
  relevanceScore?: number
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

function harness(respond: (body: Posted) => { status: number; body?: Record<string, unknown> } = () => ({ status: 200 })) {
  const store = new Store(":memory:")
  const posts: Posted[] = []
  const logs: string[] = []
  const dropped: { device: DeviceRow; reason: string }[] = []
  const live = new LiveActivityNotifier(store, {
    gateway: "https://push.example",
    log: (line) => logs.push(line),
    onTicketDropped: (device, reason) => dropped.push({ device, reason }),
    fetch: (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Posted
      posts.push(body)
      const reply = respond(body)
      return new Response(JSON.stringify(reply.body ?? { ok: true }), { status: reply.status })
    }) as typeof fetch,
  })
  const events: Frame[] = []
  const service = new SessionService(store, scripted("claude", async () => {}), (frame) => events.push(frame), {
    push: () => {},
    live,
  })
  store.putDevice({ id: "phone", session_key: SESSION_KEY, name: "Phone", created_at: 1, push_token: TICKET })
  return { store, posts, logs, dropped, live, events, service }
}

describe("legacy per-session live activity scavenger", () => {
  test("legacy liveActivity.register immediately pushes end, persists nothing, and removes pre-existing rows", async () => {
    const h = harness()
    const created = await h.service.invoke("session.create", { title: "旧会话", agent: "claude" }, "c1")
    const sessionId = (created.result as { session: { id: string } }).session.id
    h.store.patchSession(sessionId, { archived: true })
    h.store.putLiveActivity({
      session_id: sessionId,
      activity_id: "act-old",
      push_token: ACTIVITY,
      device_key: SESSION_KEY,
      keep_seconds: 900,
      locale: "zh",
      started_at: 1000,
    })

    const res = await h.service.invoke(
      "liveActivity.register",
      { sessionId, activityId: "act-old", pushToken: ACTIVITY, keepSeconds: 900, locale: "zh" },
      "r1",
      { deviceKey: SESSION_KEY },
    )
    expect(res.type).toBe("result")
    expect(res.result).toEqual({ ok: true, ended: true, legacyRetired: true })
    expect(h.store.liveActivity(sessionId)).toBeNull()
    expect(h.store.listLiveActivities()).toEqual([])

    await waitFor(() => h.posts.length === 1)
    expect(h.posts[0]!.event).toBe("end")
    expect(h.posts[0]!.token).toBe(ACTIVITY)
    expect(h.posts[0]!.contentState.phase).toBe("interrupted")
    expect(h.posts[0]!.dismissalDate).toBeNumber()
  })

  test("legacy liveActivity.register succeeds even when the referenced session no longer exists", async () => {
    const h = harness()
    const res = await h.service.invoke(
      "liveActivity.register",
      { sessionId: "missing-session", activityId: "act-ghost", pushToken: ACTIVITY, keepSeconds: 900, locale: "en" },
      "r1",
      { deviceKey: SESSION_KEY },
    )
    expect(res.type).toBe("result")
    expect(res.result).toEqual({ ok: true, ended: true, legacyRetired: true })
    expect(h.store.listLiveActivities()).toEqual([])
    await waitFor(() => h.posts.length === 1)
    expect(h.posts[0]!.event).toBe("end")
  })

  test("legacy liveActivity.end and abandonAll clear rows and push immediate end", async () => {
    const h = harness()
    const s1 = h.store.createSession({ agent: "claude" }).id
    const s2 = h.store.createSession({ agent: "claude" }).id
    h.store.putLiveActivity({
      session_id: s1,
      activity_id: "act-1",
      push_token: ACTIVITY,
      device_key: SESSION_KEY,
      keep_seconds: 900,
      locale: "zh",
      started_at: 1,
    })
    h.store.putLiveActivity({
      session_id: s2,
      activity_id: "act-2",
      push_token: "cd".repeat(32),
      device_key: SESSION_KEY,
      keep_seconds: 900,
      locale: "en",
      started_at: 2,
    })

    const wrongDevice = await h.service.invoke("liveActivity.end", { activityId: "act-1" }, "e-other", { deviceKey: "other-device-key" })
    expect(wrongDevice.type).toBe("result")
    expect(h.store.liveActivityByActivity("act-1")).not.toBeNull()
    expect(h.posts).toHaveLength(0)

    const endRes = await h.service.invoke("liveActivity.end", { activityId: "act-1" }, "e1", { deviceKey: SESSION_KEY })
    expect(endRes.type).toBe("result")
    expect(h.store.liveActivityByActivity("act-1")).toBeNull()
    expect(h.posts).toHaveLength(1)
    expect(h.posts[0]!.token).toBe(ACTIVITY)

    await h.live.abandonAll()
    expect(h.store.listLiveActivities()).toEqual([])
    expect(h.posts).toHaveLength(2)
    expect(h.posts[1]!.token).toBe("cd".repeat(32))
  })

  test("bad_ticket / 410 BadDeviceToken on legacy scavenger end clears device ticket", async () => {
    const h = harness(() => ({ status: 410, body: { error: "gone", reason: "BadDeviceToken" } }))
    await h.service.invoke(
      "liveActivity.register",
      { sessionId: "s-bad", activityId: "act-bad", pushToken: ACTIVITY, keepSeconds: 900, locale: "zh" },
      "r1",
      { deviceKey: SESSION_KEY },
    )
    await waitFor(() => h.dropped.length === 1)
    expect(h.dropped[0]!.reason).toBe("BadDeviceToken")
    expect(h.store.deviceByKey(SESSION_KEY)?.push_token).toBeNull()
  })

  test("hello says whether this machine holds the phone's ticket", async () => {
    const h = harness()
    const hello = async () =>
      ((await h.service.invoke("hello", {}, "h", { deviceKey: SESSION_KEY })).result as { push: { registered: boolean; liveStartRegistered: boolean } }).push
    expect(await hello()).toEqual({ registered: true, liveStartRegistered: false })
    h.store.clearDevicePushToken("phone", TICKET)
    expect(await hello()).toEqual({ registered: false, liveStartRegistered: false })
  })

  test("store.deleteSession removes any leftover live activity row with the session", async () => {
    const h = harness()
    const created = await h.service.invoke("session.create", { agent: "claude" }, "c1")
    const sessionId = (created.result as { session: { id: string } }).session.id
    h.store.putLiveActivity({
      session_id: sessionId,
      activity_id: "a",
      push_token: ACTIVITY,
      device_key: SESSION_KEY,
      keep_seconds: 300,
      locale: "zh",
      started_at: 1,
    })
    expect(h.store.deleteSession(sessionId)).toBe(true)
    expect(h.store.liveActivity(sessionId)).toBeNull()
  })
})

test("the push gateway allowlist fixture accepts exactly the alert texts rudderd sends (r59 F-10)", async () => {
  const listed = (await Bun.file(new URL("./fixtures/live-activity-alerts.json", import.meta.url)).json()) as { title: string; body: string }[]
  const ours = Object.values(LIVE_ALERT_TEXT).flatMap((byKind) => Object.values(byKind))
  for (const alert of ours) expect(listed).toContainEqual(alert)
})

const MONOREPO_GATEWAY = join(import.meta.dir, "../../server/push-gateway/src/index.ts")
test.skipIf(!existsSync(MONOREPO_GATEWAY))("the allowlist fixture stays in parity with push-gateway LIVE_ACTIVITY_ALERTS", async () => {
  const gateway = await Bun.file(MONOREPO_GATEWAY).text()
  const start = gateway.indexOf("= [", gateway.indexOf("const LIVE_ACTIVITY_ALERTS"))
  const listed = gateway.slice(start, gateway.indexOf("]", start))
  const fixture = (await Bun.file(new URL("./fixtures/live-activity-alerts.json", import.meta.url)).json()) as { title: string; body: string }[]
  for (const alert of fixture) expect(listed).toContain(`{ title: "${alert.title}", body: "${alert.body}" }`)
  expect(listed.match(/\{ title:/g)?.length).toBe(fixture.length)
})

describe("keyed alerts", () => {
  test("every fixed alert is a key the app's catalog translates into each of its languages", async () => {
    const catalog = (await Bun.file(new URL("./fixtures/app-catalog-alerts.json", import.meta.url)).json()) as {
      strings: Record<string, Record<string, string>>
    }
    const languages = new Set(Object.values(catalog.strings).flatMap((entry) => Object.keys(entry)))
    languages.delete("zh-Hans")
    for (const { title, body } of Object.values(LIVE_ALERT_KEYS)) {
      for (const key of [title, body]) {
        const translated = catalog.strings[key] ?? {}
        for (const language of languages) expect([key, language, translated[language]]).toEqual([key, language, expect.any(String)])
      }
    }
  })

  const MONOREPO_STRINGS = join(import.meta.dir, "../../apps/apple/App/Localizable.xcstrings")
  test.skipIf(!existsSync(MONOREPO_STRINGS))("the catalog fixture stays in parity with the app string catalog", async () => {
    const fixture = (await Bun.file(new URL("./fixtures/app-catalog-alerts.json", import.meta.url)).json()) as {
      strings: Record<string, Record<string, string>>
    }
    const catalog = (await Bun.file(MONOREPO_STRINGS).json()) as {
      strings: Record<string, { localizations?: Record<string, { stringUnit?: { value?: string } }> }>
    }
    for (const [key, locales] of Object.entries(fixture.strings)) {
      for (const [language, value] of Object.entries(locales)) {
        const listed = catalog.strings[key]?.localizations?.[language]?.stringUnit?.value
        expect(listed ?? (language === "zh-Hans" ? key : undefined)).toBe(value)
      }
    }
  })
})
