import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { APP_LOCALES, type AppLocale } from "../app-locale"
import { openPush, PushNotifier } from "../push"
import { Store } from "../store"
import { pushPlan, UpdateReminderPush } from "./push"
import { UpdateStateStore } from "./state"

const HOUR = 3_600_000
let dir: string
let state: UpdateStateStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rudder-upd-push-"))
  state = await UpdateStateStore.open(dir)
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const SUMMARY = { en: "Fixes a security issue", "zh-Hans": "修复了一个安全问题" }

function rig(devices: Array<{ id: string; kind?: string; locale?: string; prefs?: string }> = [{ id: "zh", locale: "zh-Hans" }, { id: "en", locale: "en" }]) {
  const store = new Store(":memory:")
  const keyOf = (id: string) => Buffer.from(id).toString("hex").padEnd(64, "a")
  for (const d of devices) {
    store.putDevice({ id: d.id, session_key: keyOf(d.id), name: d.id, created_at: 1, push_token: `t-${d.id}`, kind: d.kind ?? "phone" } as never)
    if (d.locale) store.setDeviceLiveStart(keyOf(d.id), { token: "t", accountId: "a", locale: d.locale, keepSeconds: 1 })
    if (d.prefs) store.setDevicePushPrefs(keyOf(d.id), d.prefs)
  }
  const calls: Array<{ ticket: string; ciphertext: string }> = []
  const fetch = (async (_url: string, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ ok: true }))
  }) as unknown as typeof globalThis.fetch
  const notifier = new PushNotifier(store, { gateway: "https://g", fetch })
  let clock = 1_000_000
  const push = new UpdateReminderPush({ notifier, state, machine: () => "mac-studio", now: () => clock })
  const opened = (id: string) => calls.filter((c) => c.ticket === `t-${id}`).map((c) => openPush(keyOf(id), c.ciphertext))
  return { push, calls, opened, advance: (ms: number) => (clock += ms) }
}

test("pushPlan table", () => {
  expect(pushPlan("normal", null, 0)).toBe("skip")
  expect(pushPlan("important", null, 0)).toBe("send")
  expect(pushPlan("important", { version: "1", sent: 1, firstAt: 0 }, 100 * HOUR)).toBe("skip")
  expect(pushPlan("critical", { version: "1", sent: 1, firstAt: 0 }, 23 * HOUR)).toBe("skip")
  expect(pushPlan("critical", { version: "1", sent: 1, firstAt: 0 }, 24 * HOUR)).toBe("send")
  expect(pushPlan("critical", { version: "1", sent: 2, firstAt: 0 }, 99 * HOUR)).toBe("skip")
})

test("important pushes once per version, in each phone's language", async () => {
  const r = rig()
  await r.push.remind({ target: "1.2.0", level: "important", summary: SUMMARY })
  await r.push.remind({ target: "1.2.0", level: "important", summary: SUMMARY })
  expect(r.calls).toHaveLength(2)
  expect(r.opened("zh")[0]).toMatchObject({ kind: "daemonUpdate", sessionId: "", title: "「mac-studio」有重要更新", body: "修复了一个安全问题", update: { target: "1.2.0", level: "important" }, eventId: "upd:1.2.0:1" })
  expect(r.opened("en")[0]).toMatchObject({ title: "Important update for “mac-studio”", body: "Fixes a security issue" })
  await r.push.remind({ target: "1.3.0", level: "important", summary: SUMMARY })
  expect(r.calls).toHaveLength(4)
  expect(state.get().pushes.map((p) => [p.version, p.sent])).toEqual([["1.2.0", 1], ["1.3.0", 1]])
})

test("critical pushes at discovery and once more after 24 h, then never", async () => {
  const r = rig([{ id: "en", locale: "en" }])
  await r.push.remind({ target: "1.2.0", level: "critical", summary: SUMMARY })
  r.advance(23 * HOUR)
  await r.push.remind({ target: "1.2.0", level: "critical", summary: SUMMARY })
  expect(r.calls).toHaveLength(1)
  r.advance(2 * HOUR)
  await r.push.remind({ target: "1.2.0", level: "critical", summary: SUMMARY })
  expect(r.calls).toHaveLength(2)
  r.advance(100 * HOUR)
  await r.push.remind({ target: "1.2.0", level: "critical", summary: SUMMARY })
  expect(r.calls).toHaveLength(2)
  expect(r.opened("en").map((p) => [p.eventId, p.title])).toEqual([["upd:1.2.0:1", "“mac-studio” needs an update"], ["upd:1.2.0:2", "“mac-studio” needs an update"]])
})

test("concurrent passes send once", async () => {
  const r = rig([{ id: "en", locale: "en" }])
  await Promise.all([1, 2, 3].map(() => r.push.remind({ target: "1.2.0", level: "important", summary: SUMMARY })))
  expect(r.calls).toHaveLength(1)
})

test("normal never pushes and leaves no record", async () => {
  const r = rig()
  await r.push.remind({ target: "1.2.0", level: "normal", summary: SUMMARY })
  expect(r.calls).toHaveLength(0)
  expect(state.get().pushes).toEqual([])
})

test("a phone with daemonUpdate=false gets nothing; done pref is untouched", async () => {
  const r = rig([{ id: "off", prefs: '{"done":true,"daemonUpdate":false}' }, { id: "on", prefs: '{"done":false}' }, { id: "fresh" }])
  await r.push.remind({ target: "1.2.0", level: "critical", summary: SUMMARY })
  expect(r.opened("off")).toHaveLength(0)
  expect(r.opened("on")).toHaveLength(1)
  expect(r.opened("fresh")).toHaveLength(1)
})

test("watch devices never receive daemonUpdate", async () => {
  const r = rig([{ id: "watch", kind: "watch" }, { id: "phone" }])
  await r.push.remind({ target: "1.2.0", level: "critical", summary: SUMMARY })
  expect(r.opened("watch")).toHaveLength(0)
  expect(r.opened("phone")).toHaveLength(1)
})

test("important and critical push titles match all 8 app locales", async () => {
  const expected: Record<AppLocale, { important: string; critical: string }> = {
    "zh-Hans": { important: "「mac-studio」有重要更新", critical: "「mac-studio」需要更新" },
    "zh-Hant": { important: "「mac-studio」有重要更新", critical: "「mac-studio」需要更新" },
    en: { important: "Important update for “mac-studio”", critical: "“mac-studio” needs an update" },
    de: { important: "Wichtiges Update für „mac-studio“", critical: "„mac-studio“ benötigt ein Update" },
    fr: { important: "Mise à jour importante pour « mac-studio »", critical: "« mac-studio » doit être mis à jour" },
    ja: { important: "「mac-studio」の重要なアップデート", critical: "「mac-studio」の更新が必要です" },
    ko: { important: "“mac-studio” 중요 업데이트", critical: "“mac-studio” 업데이트가 필요합니다" },
    "es-419": { important: "Actualización importante para «mac-studio»", critical: "«mac-studio» necesita una actualización" },
  }
  const r = rig(APP_LOCALES.map((locale) => ({ id: locale, locale })))
  await r.push.remind({ target: "1.2.0", level: "important", summary: SUMMARY })
  await r.push.remind({ target: "1.3.0", level: "critical", summary: SUMMARY })
  for (const locale of APP_LOCALES) {
    const msgs = r.opened(locale)
    expect(msgs.map((m) => m.title)).toEqual([expected[locale].important, expected[locale].critical])
  }
})

test("no notifier means nothing recorded", async () => {
  const push = new UpdateReminderPush({ notifier: null, state, machine: () => "m" })
  await push.remind({ target: "1.2.0", level: "critical", summary: SUMMARY })
  expect(state.get().pushes).toEqual([])
})
