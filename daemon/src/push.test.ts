import { describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentAdapter } from "./adapter/types"
import { FAKE_SPEC } from "./adapter/fake"
import { copyError, phoneCopy } from "./phone-copy"
import {
  dedupDevicesByEndpoint,
  firstPromptLine,
  firstSentence,
  liveAad,
  openBytes,
  openLive,
  openPush,
  parseGateway,
  PushNotifier,
  pushKey,
  PUSH_BODY_MAX_CHARS,
  retryAfterMs,
  RETRY_AFTER_MAX_MS,
  sealPush,
  type PushPayload,
  isAndroidPushDevice,
} from "./push"
import { deviceAddedPayload, deviceAppLocale, recoveryAlertPayload } from "./account/device-notice"
import { SessionService } from "./session-service"
import { Store } from "./store"
import { scaled } from "./test-support/wait"

// Shared with RudderPushTests.swift: the app must open what the daemon seals.
const VECTOR_KEY = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
const VECTOR_PUSH_KEY = "0f1e279fcc7d6fcadb829ca04042b0c0a897d000b82d1e4c717cb2c22cecc0aa"
const VECTOR_SEALED =
  "BWAzrsBujgd/lfJ72+uyoxl1HRansoirwopQJ+elZqw098RxDwb+J6rS7+Oqcjd1js5iH8BPpZGILgqo4cOvtpKUhg99dwCXRYIVvAq0lT+1Uelr90FyJYwTpebRNh4kDGr4AY4djRpKZmSVx9S3RS7ybcBztrgxYP2+32y36Eas0GKc98xcrFIffaNgXQ=="
const VECTOR_PAYLOAD: PushPayload = { v: 1, kind: "permission", sessionId: "s-1", title: "修复登录", body: "Bash: 运行 ls", permissionId: "p-1" }

// a done and a doneBatch, also opened by RudderPushTests.swift.
const VECTOR_DONE_SEALED =
  "2I6uZUHIrTO3csULMbxSKAc580Uy7mY5z3W4AVe1e45KYf00R5X3FyJW3nbXwGUrqLdrnyIOsJ5HTEhxE3Y01Ddul6VvaHDwXTx2077AtRDHfg4JlfT9KEFIwd4rPEO4UUcgWkUlwX1Qr0eSUxItB/1wiy2t1qKvj6kN2JSUVK3RIMlKurEeXMM+hFcMlqwkU+R14a7t7HZGW77ctKIOQvwSa3QM7g46zQHyWgWpvYMu0PQQYMkS2wzAEhtPQSobYzFy8cHTx9uVOTwr8vRpx6uuI8GNtpxSnf2ykn1/JCKFijRHTcdHUcfE7q1q2VxCvMlbMXlCshUprngv8IXGyS6Hm5UX3KXQzOEIUtdQJ4Sm/dPsd/GrVR+PYx9GfQ/n5YlGQ8G62RZoD6ghRGfw9lKzJjx8aFyHsPJDsc4LZEYj53nR6+roBF8="
const VECTOR_DONE: PushPayload = {
  v: 1,
  kind: "done",
  sessionId: "s-1",
  title: "修复登录跳转",
  body: "登录后回跳改成读 next 参数，补了 3 条测试，全部通过。",
  machine: "mac-studio",
  agent: "Claude Code",
  outcome: "done",
  firstPrompt: "登录后跳回首页了",
  changes: { added: 26, removed: 2, files: 3 },
}
const VECTOR_BATCH_SEALED =
  "L35cwTY6M8+K+gwIrJvNrxwMMdcCTGXHkUJq3c7EnxMZ+nDQfI3COAXacsMQHGlS3mPw20I3BzbE8P5+xHRAMl8E0N4zOAM77yvySIve8jOxlpRBpK85nYkMfzQNTiG2gmYGP54nHsNNoVuv9RW9E3tB+smHs6MCti/RIcBHEk9NxqC1G/SWuotcN/dBXhNMsg3RZToqN7U7cRaUSVV1yLbIHT2cYM5wVSFbJcqT4wekptm0tsR2zb1hoIJhQfV7sF2lKC9FSu084drKf5PKE66TkEEUcwm4HWHuAX5pvIoyYLchWZgNiAJAx3YqmbdyJD6KjIx+UNZXKtCt3YEwOmtcGF/SL44xguFkMcGh9x0Jgvv+keJseVen29nkohKxklj/R25tryS+50skb/Z/W2I/d1HigImeosHTr6kGdKKrdl844WNetjbbDVlZf4fyNFUoL8xYg0A1OG8d76eMq8jIQSsw0ZnLCQqp6BNijiS9TADcqal5"
const VECTOR_BATCH: PushPayload = {
  v: 1,
  kind: "doneBatch",
  sessionId: "",
  title: "3 个会话做完了",
  body: "修复登录跳转 · 迁移脚本 · 拆会话层",
  machine: "mac-studio",
  sessions: [
    { sessionId: "s-1", title: "修复登录跳转" },
    { sessionId: "s-2", title: "迁移脚本" },
    { sessionId: "s-3", title: "拆会话层" },
  ],
  count: 3,
  added: 71,
  removed: 18,
  files: 9,
}

const TICKET = "dGlja2V0LWZvci1waG9uZS1vbmU"

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

type Call = { url: string; body: { ticket: string; ciphertext: string; collapseId?: string; kind?: string; data?: string } }

function gateway(...replies: Array<Response | Error>) {
  const calls: Call[] = []
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    const next = replies.shift() ?? new Response(JSON.stringify({ ok: true }))
    if (next instanceof Error) throw next
    return next
  }) as typeof globalThis.fetch
  return { calls, fetch }
}

function reply(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function openable(key: string, ciphertext: string): boolean {
  try {
    openBytes(key, ciphertext)
    return true
  } catch {
    return false
  }
}

function pairedStore(...tickets: Array<string | null>) {
  const store = new Store(":memory:")
  for (const [index, ticket] of tickets.entries()) {
    store.putDevice({ id: `d${index}`, session_key: index.toString(16).padStart(64, "a"), name: "phone", created_at: index, push_token: ticket })
  }
  return store
}

// A Live Activity field bound to its place; RudderPushTests opens the same bytes.
const VECTOR_LIVE_SEALED = "H8gXQYtu9o1so8CrxEmpV4fruHA2xleGNvTE1VXru7xwY3U1m12dlQ=="
const VECTOR_LIVE_BINDING = { field: "approval.summary", sessionId: "s-1", requestId: "req-1" } as const
const VECTOR_LIVE_AAD =
  "0000000e727564646572206c69766520763200000010617070726f76616c2e73756d6d61727900000003732d31000000057265712d31"

test("the shared push vectors match the daemon's reference values", async () => {
  const vector = await Bun.file(new URL("./fixtures/vectors/push.json", import.meta.url)).json()
  expect(vector).toEqual({
    sessionKey: VECTOR_KEY,
    pushKey: VECTOR_PUSH_KEY,
    permission: { sealed: VECTOR_SEALED, payload: VECTOR_PAYLOAD },
    done: { sealed: VECTOR_DONE_SEALED, payload: VECTOR_DONE },
    doneBatch: { sealed: VECTOR_BATCH_SEALED, payload: VECTOR_BATCH },
    live: { sealed: VECTOR_LIVE_SEALED, binding: VECTOR_LIVE_BINDING, aadHex: VECTOR_LIVE_AAD },
  })
})

describe("push sealing", () => {
  test("a live field opens only under the binding it was sealed with", () => {
    expect(liveAad(VECTOR_LIVE_BINDING).toString("hex")).toBe(VECTOR_LIVE_AAD)
    expect(openLive(VECTOR_KEY, VECTOR_LIVE_SEALED, VECTOR_LIVE_BINDING)).toBe("rm -rf build")
    expect(() => openLive(VECTOR_KEY, VECTOR_LIVE_SEALED, { ...VECTOR_LIVE_BINDING, requestId: "req-2" })).toThrow()
    expect(() => openLive(VECTOR_KEY, VECTOR_LIVE_SEALED, { ...VECTOR_LIVE_BINDING, field: "approval.tool" })).toThrow()
    expect(() => openBytes(VECTOR_KEY, VECTOR_LIVE_SEALED)).toThrow()
  })

  test("the fixed vector opens to the same payload and key on both sides", () => {
    expect(pushKey(VECTOR_KEY).toString("hex")).toBe(VECTOR_PUSH_KEY)
    expect(openPush(VECTOR_KEY, VECTOR_SEALED)).toEqual(VECTOR_PAYLOAD)
  })

  test("the done and doneBatch vectors open on both sides (v67 A-1)", () => {
    expect(openPush(VECTOR_KEY, VECTOR_DONE_SEALED)).toEqual(VECTOR_DONE)
    expect(openPush(VECTOR_KEY, VECTOR_BATCH_SEALED)).toEqual(VECTOR_BATCH)
  })

  // Audit 2026-11-10 (P3, reproduced): five long titles in a doneBatch threw, and the merged notice was lost.
  test("a doneBatch of long session titles is cut to fit instead of dropped", () => {
    const sessions = Array.from({ length: 5 }, (_, index) => ({ sessionId: `s${index}`, title: "标".repeat(400) }))
    const payload: PushPayload = { ...VECTOR_BATCH, body: sessions.map((entry) => entry.title).join(" · "), sessions }
    const opened = openPush(VECTOR_KEY, sealPush(VECTOR_KEY, payload))
    expect(opened.sessions).toHaveLength(5)
    expect(opened.sessions!.every((entry) => entry.title.startsWith("标") && entry.title.endsWith("…"))).toBe(true)
  })

  test("an oversized done gives up the body, then the first prompt, then the stderr line, and fits 1800 bytes", () => {
    const payload: PushPayload = {
      ...VECTOR_DONE,
      outcome: "failed",
      title: "标".repeat(150),
      body: "体".repeat(200),
      firstPrompt: "问".repeat(60),
      reason: { code: "agent_exited", exitCode: 1, detail: "错".repeat(600) },
    }
    const opened = openPush(VECTOR_KEY, sealPush(VECTOR_KEY, payload))
    expect(Buffer.byteLength(JSON.stringify(opened), "utf8")).toBeLessThanOrEqual(1800)
    expect([...opened.body].length).toBeLessThanOrEqual(1)
    expect(opened.firstPrompt).toBeUndefined()
    expect(opened.reason).toEqual({ code: "agent_exited", exitCode: 1 })
    expect(opened.changes).toEqual(VECTOR_DONE.changes)
    // Room left: the prompt and the detail stay.
    const roomy = openPush(VECTOR_KEY, sealPush(VECTOR_KEY, { ...payload, title: "t", body: "好", reason: { code: "agent_exited", exitCode: 1, detail: "error: --fast" } }))
    expect(roomy.firstPrompt).toBe("问".repeat(60))
    expect(roomy.reason).toEqual({ code: "agent_exited", exitCode: 1, detail: "error: --fast" })
  })

  test("a failed done's copy goes first when the notice is too big; one that fits stays", () => {
    const detail = "错".repeat(700)
    const copy = phoneCopy.agentStartFailed("Codex", detail)
    const failed: PushPayload = { ...VECTOR_DONE, outcome: "failed", body: copy.text, copy }
    const opened = openPush(VECTOR_KEY, sealPush(VECTOR_KEY, failed))
    expect(Buffer.byteLength(JSON.stringify(opened), "utf8")).toBeLessThanOrEqual(1800)
    expect(opened.copy).toBeUndefined()
    expect(opened.body.startsWith("Codex 启动失败：错")).toBe(true)
    const small = phoneCopy.agentStartFailed("Codex", "boom")
    expect(openPush(VECTOR_KEY, sealPush(VECTOR_KEY, { ...failed, body: small.text, copy: small })).copy).toEqual(small)
  })

  test("the first sentence skips a heading, strips Markdown and stops at the first sentence end", () => {
    expect(firstSentence("## 结果\n\n登录后回跳改成读 **next** 参数，补了 3 条测试。接着我又看了一下。")).toBe("登录后回跳改成读 next 参数，补了 3 条测试。")
    expect(firstSentence("Updated `next.js` config. Then ran the tests.")).toBe("Updated next.js config.")
    expect(firstSentence("## Done")).toBe("Done")
    // v115: a line break ends it; dots inside names and paths do not.
    expect(firstSentence("Fixed the redirect\nThen ran the tests.")).toBe("Fixed the redirect")
    expect(firstSentence("TypeError: cannot read src/auth/redirect.ts. Stack follows")).toBe("TypeError: cannot read src/auth/redirect.ts.")
    expect(firstSentence("改好了 v1.2.3 的配置。然后跑了测试")).toBe("改好了 v1.2.3 的配置。")
    expect([...firstSentence("长".repeat(200))]).toHaveLength(90)
    expect(firstPromptLine("\n  把迁移脚本改成增量的\n旧表先别删")).toBe("把迁移脚本改成增量的")
    expect([...(firstPromptLine("问".repeat(100)) ?? "")]).toHaveLength(60)
  })

  test("seal → open round-trips with a fresh nonce each time", () => {
    const a = sealPush(VECTOR_KEY, VECTOR_PAYLOAD)
    const b = sealPush(VECTOR_KEY, VECTOR_PAYLOAD)
    expect(a).not.toBe(b)
    expect(openPush(VECTOR_KEY, a)).toEqual(VECTOR_PAYLOAD)
  })

  test("another device's key cannot open it", () => {
    const sealed = sealPush(VECTOR_KEY, VECTOR_PAYLOAD)
    expect(() => openPush("ff".repeat(32), sealed)).toThrow()
  })

  test("a long body is cut to fit the APNs budget and still opens", () => {
    const sealed = sealPush(VECTOR_KEY, { ...VECTOR_PAYLOAD, title: "标".repeat(500), body: "长".repeat(5000) })
    const opened = openPush(VECTOR_KEY, sealed)
    expect([...opened.title].length).toBe(200)
    expect(opened.body.endsWith("…")).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(opened)).byteLength).toBeLessThanOrEqual(1800)
    expect(sealed.length).toBeLessThanOrEqual(3000)
  })

  test("session keys that are not 32 bytes of hex are refused", () => {
    expect(() => pushKey("abcd")).toThrow("32 bytes")
  })
})

describe("gateway URL", () => {
  test("https anywhere, plain http only to this machine", () => {
    expect(parseGateway("https://push.example.com/")).toBe("https://push.example.com")
    expect(parseGateway("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787")
    expect(parseGateway("http://localhost:8787/")).toBe("http://localhost:8787")
    expect(() => parseGateway("http://push.example.com")).toThrow("must be https")
    expect(() => parseGateway("push.example.com")).toThrow("not a URL")
  })
})

describe("PushNotifier", () => {
  test("seals per device and posts ticket, ciphertext and collapse id; skips devices without a ticket", async () => {
    const store = pairedStore(TICKET, null)
    const { calls, fetch } = gateway()
    await new PushNotifier(store, { gateway: "https://push.example.com", fetch }).notify(VECTOR_PAYLOAD)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://push.example.com/v1/push")
    expect(calls[0]!.body.ticket).toBe(TICKET)
    expect(calls[0]!.body.collapseId).toBe("p-1")
    expect(openPush(store.listDevices()[0]!.session_key, calls[0]!.body.ciphertext)).toEqual({ ...VECTOR_PAYLOAD, sentAt: expect.any(Number) })
  })

  test("deviceAddedIsSealedPerDeviceInItsLanguage", async () => {
    const store = new Store(":memory:")
    const put = (id: string, push_token: string | null, kind: string, locale?: string) => {
      const key = Buffer.from(id).toString("hex").padEnd(64, "a")
      store.putDevice({ id, session_key: key, name: id, created_at: 1, push_token, kind } as never)
      if (locale) store.setDeviceLiveStart(key, { token: "t", accountId: "a", locale, keepSeconds: 1 })
    }
    put("zh", "t-zh", "phone", "zh-Hans")
    put("en", "t-en", "phone", "en")
    put("de", "t-de", "phone", "de-DE")
    put("tw", "t-tw", "phone", "zh-TW")
    put("mac", "t-mac", "mac", "en")
    put("none", null, "phone", "en")
    const added = { memberId: "m1", publicKey: "k", name: "iPad", platform: "ipados", addedAt: 1 }
    const { calls, fetch } = gateway()
    await new PushNotifier(store, { gateway: "https://g", fetch }).notifyEach((device) => deviceAddedPayload(added, deviceAppLocale(device)), { collapseId: "device-m1" })
    expect(calls).toHaveLength(4)
    expect(calls.map((call) => call.body.collapseId)).toEqual(Array(4).fill("device-m1"))
    const titleFor = (id: string) => {
      const call = calls.find((c) => c.body.ticket === `t-${id}`)!
      return openPush(store.listDevices().find((d) => d.id === id)!.session_key, call.body.ciphertext)
    }
    expect(titleFor("zh").title).toBe("新设备已登录你的账号")
    expect(titleFor("en").title).toBe("New device signed in")
    expect(titleFor("de").title).toBe("Neues Gerät hat sich angemeldet")
    expect(titleFor("tw").title).toBe("新裝置已登入你的帳號")
    expect(titleFor("en")).toMatchObject({ kind: "deviceAdded", memberId: "m1", deviceName: "iPad", platform: "ipados" })
  })

  describe("watch rows", () => {
    const watchStore = () => {
      const store = new Store(":memory:")
      const put = (id: string, push_token: string | null, kind: string) =>
        store.putDevice({ id, session_key: Buffer.from(id).toString("hex").padEnd(64, "a"), name: id, created_at: 1, push_token, kind } as never)
      put("watch", "t-watch-ticket-0000", "watch")
      put("mac", "t-mac-ticket-00000", "mac")
      return store
    }

    test("a watch with a ticket gets the permission notice with its risk, a mac row gets nothing", async () => {
      const store = watchStore()
      const { calls, fetch } = gateway()
      const payload: PushPayload = { ...VECTOR_PAYLOAD, risk: { level: "high", reasons: [] } as never }
      await new PushNotifier(store, { gateway: "https://g", fetch }).notify(payload)
      expect(calls).toHaveLength(1)
      expect(calls[0]!.body.ticket).toBe("t-watch-ticket-0000")
      const watch = store.listDevices().find((d) => d.id === "watch")!
      expect(openPush(watch.session_key, calls[0]!.body.ciphertext).risk).toEqual(payload.risk)
    })

    test("a watch gets no deviceAdded", async () => {
      const store = watchStore()
      const { calls, fetch } = gateway()
      const added = { memberId: "m1", publicKey: "k", name: "iPad", platform: "ipados", addedAt: 1 }
      await new PushNotifier(store, { gateway: "https://g", fetch }).notifyEach((device) => deviceAddedPayload(added, deviceAppLocale(device)))
      expect(calls).toHaveLength(0)
    })

    test("a watch gets no accountSecurity", async () => {
      const store = watchStore()
      const { calls, fetch } = gateway()
      const recovery = { id: "rec-1", initiatorProvider: "google", createdAt: 1, unlockAt: 10, expiresAt: 20 }
      await new PushNotifier(store, { gateway: "https://g", fetch }).notifyEach((device) => recoveryAlertPayload(recovery, deviceAppLocale(device), "started"))
      expect(calls).toHaveLength(0)
    })

    test("background posts a body without ciphertext", async () => {
      const store = watchStore()
      const { calls, fetch } = gateway()
      await new PushNotifier(store, { gateway: "https://g", fetch }).background(store.listDevices().find((d) => d.id === "watch")!, "abc", "watch-refresh")
      expect(calls).toHaveLength(1)
      expect(calls[0]!.body as unknown).toEqual({ kind: "background", ticket: "t-watch-ticket-0000", data: "abc", collapseId: "watch-refresh" })
      expect("ciphertext" in calls[0]!.body).toBe(false)
    })

    test("background: a 400 is logged once without a retry, a 410 drops the ticket", async () => {
      const store = watchStore()
      const logs: string[] = []
      const { calls, fetch } = gateway(reply(400, { error: "not_watch" }), reply(410, { error: "gone" }))
      const notifier = new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 1, log: (line) => logs.push(line) })
      const watch = store.listDevices().find((d) => d.id === "watch")!
      expect(await notifier.background(watch, "abc")).toBe(false)
      expect(calls).toHaveLength(1)
      expect(logs).toHaveLength(1)
      expect(store.listDevices().find((d) => d.id === "watch")!.push_token).not.toBeNull()
      await notifier.background(watch, "abc")
      expect(store.listDevices().find((d) => d.id === "watch")!.push_token).toBeNull()
    })

    test("background retries a 5xx once", async () => {
      const store = watchStore()
      const { calls, fetch } = gateway(reply(502, {}), reply(200, { ok: true }))
      expect(await new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 1, log: () => {} }).background(store.listDevices().find((d) => d.id === "watch")!, "abc")).toBe(true)
      expect(calls).toHaveLength(2)
    })
  })

  test("the sealed notice carries when it was first sent, and a retry resends the same ciphertext", async () => {
    const store = pairedStore(TICKET)
    const before = Date.now()
    const { calls, fetch } = gateway(reply(502, { error: "upstream" }), reply(200, { ok: true }))
    await new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 5, log: () => {} }).notify(VECTOR_PAYLOAD)
    expect(calls).toHaveLength(2)
    expect(calls[1]!.body.ciphertext).toBe(calls[0]!.body.ciphertext)
    const opened = openPush(store.listDevices()[0]!.session_key, calls[1]!.body.ciphertext)
    expect(opened.sentAt).toBeGreaterThanOrEqual(before)
    expect(opened.sentAt).toBeLessThanOrEqual(Date.now())
  })

  test("gone and bad_ticket drop the ticket so the app registers again", async () => {
    const store = pairedStore(TICKET, `${TICKET}2`)
    const logs: string[] = []
    const { fetch } = gateway(reply(410, { error: "gone" }), reply(400, { error: "bad_ticket" }))
    await new PushNotifier(store, { gateway: "https://g", fetch, log: (line) => logs.push(line) }).notify(VECTOR_PAYLOAD)
    expect(store.listDevices().map((device) => device.push_token)).toEqual([null, null])
    expect(logs).toHaveLength(2)
  })

  test("a dropped ticket is reported with the gateway's reason, or its error on an older gateway (r68 0-2)", async () => {
    const store = pairedStore(TICKET, `${TICKET}2`)
    const { fetch } = gateway(reply(410, { error: "gone", reason: "BadDeviceToken" }), reply(410, { error: "gone" }))
    const notifier = new PushNotifier(store, { gateway: "https://g", fetch, log: () => {} })
    const dropped: string[] = []
    notifier.onTicketDropped = (_device, reason) => dropped.push(reason)
    await notifier.notify(VECTOR_PAYLOAD)
    expect(dropped.sort()).toEqual(["BadDeviceToken", "gone"])
    // A second drop of an already cleared ticket is not reported again.
    await notifier.notify(VECTOR_PAYLOAD)
    expect(dropped).toHaveLength(2)
  })

  test("a ticket registered while the push was in flight survives the drop", async () => {
    const store = pairedStore(TICKET)
    const fresh = `${TICKET}-fresh`
    const fetch = (async () => {
      store.setDevicePushToken(store.listDevices()[0]!.session_key, fresh)
      return reply(410, { error: "gone" })
    }) as unknown as typeof globalThis.fetch
    await new PushNotifier(store, { gateway: "https://g", fetch, log: () => {} }).notify(VECTOR_PAYLOAD)
    expect(store.listDevices()[0]!.push_token).toBe(fresh)
  })

  test("5xx and network errors are retried once, then logged", async () => {
    const store = pairedStore(TICKET)
    const logs: string[] = []
    const retried = gateway(reply(502, { error: "upstream" }), reply(200, { ok: true }))
    await new PushNotifier(store, { gateway: "https://g", fetch: retried.fetch, retryDelayMs: 1, log: (line) => logs.push(line) }).notify(VECTOR_PAYLOAD)
    expect(retried.calls).toHaveLength(2)
    expect(logs).toEqual([])

    const down = gateway(new Error("ECONNREFUSED"), new Error("ECONNREFUSED"))
    await new PushNotifier(store, { gateway: "https://g", fetch: down.fetch, retryDelayMs: 1, log: (line) => logs.push(line) }).notify(VECTOR_PAYLOAD)
    expect(down.calls).toHaveLength(2)
    expect(logs[0]).toContain("ECONNREFUSED")
    expect(store.listDevices()[0]!.push_token).toBe(TICKET)
  })

  // Audit 2026-11-10 (P3): an approval notice lost to a gateway outage was never sent again.
  test("an approval notice the gateway could not take goes again later while it still waits, and stops once answered", async () => {
    const store = pairedStore(TICKET)
    const { calls, fetch } = gateway(new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), reply(200, { ok: true }))
    const notifier = new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 1, laterDelayMs: 20, log: () => {} })
    let waiting = true
    notifier.stillWaiting = () => waiting
    await notifier.notify(VECTOR_PAYLOAD)
    expect(calls).toHaveLength(2)
    const deadline = Date.now() + 2000
    while (calls.length < 3 && Date.now() < deadline) await Bun.sleep(5)
    expect(calls).toHaveLength(3)
    expect(openPush(store.listDevices()[0]!.session_key, calls[2]!.body.ciphertext).permissionId).toBe(VECTOR_PAYLOAD.permissionId)

    const answered = gateway(new Error("down"), new Error("down"), reply(200, { ok: true }))
    const later = new PushNotifier(store, { gateway: "https://g", fetch: answered.fetch, retryDelayMs: 1, laterDelayMs: 20, log: () => {} })
    later.stillWaiting = () => waiting
    await later.notify(VECTOR_PAYLOAD)
    waiting = false
    await Bun.sleep(100)
    expect(answered.calls).toHaveLength(2)
  })

  // Review 2026-11-11 (P3): a rate-limited approval notice was dropped.
  test("a rate-limited approval notice goes again after a backoff, no sooner than Retry-After", async () => {
    const store = pairedStore(TICKET)
    const limited = new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": "1" } })
    const { calls, fetch } = gateway(limited, reply(200, { ok: true }))
    const notifier = new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 1, laterDelayMs: 5, log: () => {} })
    notifier.stillWaiting = () => true
    const sent = Date.now()
    await notifier.notify(VECTOR_PAYLOAD)
    expect(calls).toHaveLength(1)
    await Bun.sleep(300)
    expect(calls).toHaveLength(1)
    await waitFor(() => calls.length === 2, 3000)
    expect(Date.now() - sent).toBeGreaterThanOrEqual(990)
    expect(openPush(store.listDevices()[0]!.session_key, calls[1]!.body.ciphertext).permissionId).toBe(VECTOR_PAYLOAD.permissionId)

    // Without Retry-After the wait doubles per try.
    const again = gateway(reply(429, { error: "rate_limited" }), reply(429, { error: "rate_limited" }), reply(200, { ok: true }))
    const backoff = new PushNotifier(store, { gateway: "https://g", fetch: again.fetch, retryDelayMs: 1, laterDelayMs: 20, log: () => {} })
    backoff.stillWaiting = () => true
    await backoff.notify(VECTOR_PAYLOAD)
    await waitFor(() => again.calls.length === 3, 2000)
    expect(again.calls).toHaveLength(3)
  })

  test("Retry-After is read as seconds or as a date", () => {
    expect(retryAfterMs(null)).toBeUndefined()
    expect(retryAfterMs("2")).toBe(2000)
    expect(retryAfterMs("soon")).toBeUndefined()
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6_000)
  })

  test("retryAfterIsCappedAtTwentyMinutes", () => {
    expect(retryAfterMs("2147484")).toBe(RETRY_AFTER_MAX_MS)
    expect(retryAfterMs(new Date(Date.now() + 30 * 86_400_000).toUTCString())).toBe(RETRY_AFTER_MAX_MS)
  })

  test("aHugeRetryAfterDoesNotSpinTheLaterTimer", async () => {
    const store = pairedStore(TICKET)
    let listed = 0
    const list = store.listDevices.bind(store)
    store.listDevices = () => {
      listed++
      return list()
    }
    const limited = new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": "99999999" } })
    const { calls, fetch } = gateway(limited)
    const notifier = new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 1, laterDelayMs: 5, log: () => {} })
    notifier.stillWaiting = () => true
    await notifier.notify(VECTOR_PAYLOAD)
    await Bun.sleep(200)
    expect(listed).toBeLessThanOrEqual(1)
    expect(calls).toHaveLength(1)
  })

  test("aMultiMegabyteBodyIsClippedOnceAndSealedIdenticallyForEachDevice", async () => {
    const store = pairedStore(TICKET, TICKET, TICKET)
    const { calls, fetch } = gateway()
    const notifier = new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 1, log: () => {} })
    await notifier.notify({
      v: 1,
      kind: "question",
      sessionId: "s-1",
      title: "ask",
      body: "问".repeat(4_000_000),
      questionId: "q-1",
      sentAt: 1,
    })
    expect(calls).toHaveLength(3)
    const opened = store.listDevices().map((device) => {
      const call = calls.find((c) => c.body.ticket === device.push_token && openable(device.session_key, c.body.ciphertext))
      return openBytes(device.session_key, call!.body.ciphertext)
    })
    for (const plain of opened) {
      expect(plain.equals(opened[0]!)).toBe(true)
      expect(plain.byteLength).toBeLessThanOrEqual(1800)
      expect([...(JSON.parse(plain.toString("utf8")) as PushPayload).body].length).toBeLessThanOrEqual(PUSH_BODY_MAX_CHARS)
    }
  })

  test("4xx other than gone is logged once and not retried", async () => {
    const store = pairedStore(TICKET)
    const logs: string[] = []
    const { calls, fetch } = gateway(reply(429, { error: "rate_limited" }))
    await new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 1, log: (line) => logs.push(line) }).notify(VECTOR_PAYLOAD)
    expect(calls).toHaveLength(1)
    expect(logs[0]).toContain("429 rate_limited")
    expect(store.listDevices()[0]!.push_token).toBe(TICKET)
  })
})

describe("session service push hook", () => {
  const OPTIONS = [{ id: "yes", label: "Yes", kind: "allow_once" as const }]

  function service(reply: AgentAdapter["reply"], push?: (payload: PushPayload) => void) {
    const store = new Store(":memory:")
    const adapter: AgentAdapter = { spec: { ...FAKE_SPEC, id: "s", label: "s" }, reply }
    return { store, service: new SessionService(store, adapter, () => {}, push ? { push } : {}) }
  }

  test("a permission and a question each push the session title and what is waiting", async () => {
    const pushed: PushPayload[] = []
    const { service: svc } = service(async (_text, ctx) => {
      await ctx.askPermission({ tool: "Bash", title: "Run ls", detail: "ls", kind: "execute", options: OPTIONS })
      await ctx.askQuestion({ questions: [{ question: "Continue?", options: [{ label: "Yes" }], multiSelect: false, allowsOther: true }] })
    }, (payload) => pushed.push(payload))
    const created = await svc.invoke("session.create", { title: "修复登录", agent: "s" }, "c")
    const sessionId = (created.result as { session: { id: string } }).session.id
    await svc.invoke("message.send", { sessionId, text: "go" }, "m")
    await waitFor(() => pushed.length === 1)
    expect(pushed[0]).toMatchObject({ v: 1, kind: "permission", sessionId, title: "修复登录", body: "Bash: Run ls", tool: "Bash", command: "ls", agent: "s" })
    expect(pushed[0]!.machine).toBeString()
    await svc.invoke("permission.respond", { id: pushed[0]!.permissionId, optionId: "yes" }, "p")
    await waitFor(() => pushed.length === 2)
    expect(pushed[1]).toMatchObject({ v: 1, kind: "question", sessionId, title: "修复登录", body: "Continue?" })
    expect(pushed[1]!.questionId).toBeString()
    await svc.invoke("question.respond", { id: pushed[1]!.questionId, answers: { "Continue?": "Yes" } }, "q")
  })

  test("a question push carries q, machine and agent; buttons only for one single choice with at most 3 options", async () => {
    const pushed: PushPayload[] = []
    const asks = [
      [{ question: "会话缓存放在哪里？", header: "存储", options: [{ label: "SQLite", description: "单文件" }, { label: "内存" }], multiSelect: false, allowsOther: true }],
      [{ question: "旧快照怎么处理？", options: [{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }], multiSelect: false, allowsOther: false }],
      [{ question: "这次要补哪些测试？", options: [{ label: "单元测试" }], multiSelect: true, allowsOther: true }],
      [
        { question: "Q1", header: "存储", options: [{ label: "a" }], multiSelect: false, allowsOther: true },
        { question: "Q2", options: [{ label: "b" }], multiSelect: false, allowsOther: true },
      ],
    ]
    const { service: svc } = service(async (_text, ctx) => {
      for (const questions of asks) await ctx.askQuestion({ questions })
    }, (payload) => pushed.push(payload))
    const created = await svc.invoke("session.create", { title: "加会话缓存", agent: "s" }, "c")
    const sessionId = (created.result as { session: { id: string } }).session.id
    await svc.invoke("message.send", { sessionId, text: "go" }, "m")
    for (let index = 0; index < asks.length; index++) {
      await waitFor(() => pushed.length === index + 1)
      const asked = asks[index]!
      const first = asked[0]!
      await svc.invoke("question.respond", { id: pushed[index]!.questionId, answers: { [first.question]: first.options[0]!.label } }, `q${index}`)
    }
    expect(pushed[0]).toMatchObject({ machine: expect.any(String), agent: "s" })
    expect(pushed[0]!.q).toEqual({
      count: 1,
      question: "会话缓存放在哪里？",
      headers: ["存储"],
      multiSelect: false,
      optionCount: 2,
      options: [{ label: "SQLite", description: "单文件" }, { label: "内存" }],
      allowsOther: true,
    })
    expect(pushed[1]!.q).toMatchObject({ count: 1, optionCount: 4, allowsOther: false, headers: [""] })
    expect(pushed[1]!.q!.options).toBeUndefined()
    expect(pushed[2]!.q).toMatchObject({ count: 1, multiSelect: true })
    expect(pushed[2]!.q!.options).toBeUndefined()
    expect(pushed[3]!.q).toMatchObject({ count: 2, headers: ["存储", ""], question: "Q1" })
    expect(pushed[3]!.q!.options).toBeUndefined()
  })

  test("an oversized question notice gives up the body, descriptions, question and headers, in that order", () => {
    const long = (char: string, count: number) => char.repeat(count)
    const payload: PushPayload = {
      v: 1,
      kind: "question",
      sessionId: "s",
      title: "t",
      body: long("体", 400),
      questionId: "q",
      machine: "mac-studio",
      agent: "Claude Code",
      q: {
        count: 1,
        question: long("问", 300),
        headers: [long("头", 30)],
        multiSelect: false,
        optionCount: 3,
        options: [0, 1, 2].map((index) => ({ label: `${index}${long("选", 60)}`, description: long("说", 60) })),
        allowsOther: true,
      },
    }
    const opened = openPush(VECTOR_KEY, sealPush(VECTOR_KEY, payload))
    expect(Buffer.byteLength(JSON.stringify(opened), "utf8")).toBeLessThanOrEqual(1800)
    // Caps first: label 40, description 44, question 200, header 24.
    expect([...opened.q!.options![0]!.label]).toHaveLength(40)
    expect([...opened.q!.headers[0]!].length).toBeLessThanOrEqual(24)
    expect([...opened.body].length).toBeLessThan(400)
    expect(opened.machine).toBe("mac-studio")

    const huge = { ...payload, q: { ...payload.q!, headers: [long("头", 30), long("头", 30), long("头", 30), long("头", 30)] } }
    const shrunk = openPush(VECTOR_KEY, sealPush(VECTOR_KEY, huge))
    expect(Buffer.byteLength(JSON.stringify(shrunk), "utf8")).toBeLessThanOrEqual(1800)
    expect([...shrunk.body].length).toBeLessThanOrEqual(1)
    expect(shrunk.q!.options!.every((option) => option.description === undefined || [...option.description].length <= 24)).toBe(true)
  })

  test("a finished turn pushes done with the reply's first sentence and changes, a failed one with its reason", async () => {
    const pushed: PushPayload[] = []
    const collapse: Array<string | undefined> = []
    let fail: Error | undefined
    const store = new Store(":memory:")
    const adapter: AgentAdapter = {
      spec: { ...FAKE_SPEC, id: "s", label: "Claude Code" },
      async reply(_text, ctx) {
        if (fail) throw fail
        ctx.emit({ type: "text", id: "r1", text: "## Done\n\nAll **tests** pass. Then I tidied up." })
      },
    }
    const svc = new SessionService(store, adapter, () => {}, {
      push: (payload, options) => {
        pushed.push(payload)
        collapse.push(options?.collapseId)
      },
    })
    const created = await svc.invoke("session.create", { title: "修复登录", agent: "s" }, "c")
    const sessionId = (created.result as { session: { id: string } }).session.id
    await svc.invoke("message.send", { sessionId, text: "登录后跳回首页了\n帮我看看" }, "m")
    await svc.turnSettled(sessionId)
    await Bun.sleep(40)
    expect(pushed).toHaveLength(0)

    fail = new Error("agent crashed")
    await svc.invoke("message.send", { sessionId, text: "again" }, "m2")
    await waitFor(() => pushed.length === 1)
    expect(pushed[0]).toMatchObject({
      v: 1,
      kind: "done",
      sessionId,
      title: "修复登录",
      agent: "Claude Code",
      outcome: "failed",
      body: "agent crashed",
      firstPrompt: "again",
      changes: { added: 0, removed: 0, files: 0 },
    })
    expect(pushed[0]!.machine).toBeString()
    expect(pushed[0]!.reason).toBeUndefined()
    expect(collapse[0]).toBe(`done-${sessionId}`)

    fail = new Error("Claude AI usage limit reached|1761944400")
    await svc.invoke("message.send", { sessionId, text: "third" }, "m3")
    await waitFor(() => pushed.length === 2)
    expect(pushed[1]).toMatchObject({ outcome: "failed", reason: { code: "usage_limit", resetsAt: 1761944400000 } })
    expect(pushed[1]!.copy).toBeUndefined()

    // Copy rudderd wrote for the phone rides along; `body` stays its text for an older extension.
    const copy = phoneCopy.agentStartFailed("Claude Code", phoneCopy.agentMismatch("agent", "Claude Code", "grok"))
    fail = copyError(copy)
    await svc.invoke("message.send", { sessionId, text: "fourth" }, "m4")
    await waitFor(() => pushed.length === 3)
    expect(pushed[2]).toMatchObject({ outcome: "failed", body: copy.text, copy })
  })

  test("a turn without a reply and a stopped turn push nothing; a failed turn still pushes", async () => {
    const pushed: PushPayload[] = []
    let hold = false
    let fail: Error | undefined
    const { service: svc } = service(async (_text, ctx) => {
      if (fail) throw fail
      if (hold) await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }))
    }, (payload) => pushed.push(payload))
    const created = await svc.invoke("session.create", { title: "t", agent: "s" }, "c")
    const sessionId = (created.result as { session: { id: string } }).session.id
    await svc.invoke("message.send", { sessionId, text: "go" }, "m")
    await svc.turnSettled(sessionId)
    await Bun.sleep(40)
    expect(pushed).toHaveLength(0)

    hold = true
    await svc.invoke("message.send", { sessionId, text: "long" }, "m2")
    await svc.invoke("message.steer", { sessionId, action: "cancel" }, "s")
    await Bun.sleep(50)
    expect(pushed).toHaveLength(0)

    hold = false
    fail = new Error("boom")
    await svc.invoke("message.send", { sessionId, text: "fail" }, "m3")
    await waitFor(() => pushed.length === 1)
    expect(pushed[0]).toMatchObject({ kind: "done", body: "boom", outcome: "failed" })
  })

  test("done pushes collapse per session", async () => {
    const store = pairedStore(TICKET)
    const { calls, fetch } = gateway()
    await new PushNotifier(store, { gateway: "https://g", fetch }).notify({ v: 1, kind: "done", sessionId: "s-9", title: "t", body: "b" })
    expect(calls[0]!.body.collapseId).toBe("done-s-9")
  })

  test("device.registerPush stores a gateway ticket and says whether this machine pushes", async () => {
    const { store, service: withPush } = service(async () => {}, () => {})
    store.putDevice({ id: "d", session_key: "k", name: "phone", created_at: 0, push_token: null })
    const ok = await withPush.invoke("device.registerPush", { ticket: TICKET }, "r", { deviceKey: "k" })
    expect(ok.result).toEqual({ ok: true, remote: true })
    expect(store.listDevices()[0]!.push_token).toBe(TICKET)

    const { store: plain, service: withoutPush } = service(async () => {})
    plain.putDevice({ id: "d", session_key: "k", name: "phone", created_at: 0, push_token: null })
    expect((await withoutPush.invoke("device.registerPush", { ticket: TICKET }, "r", { deviceKey: "k" })).result).toEqual({ ok: true, remote: false })

    for (const ticket of ["", "short", "has spaces in it, not base64url", "x".repeat(600)]) {
      const refused = await withPush.invoke("device.registerPush", { ticket }, "r", { deviceKey: "k" })
      expect(refused.error?.code).toBe("invalid")
    }
    expect((await withPush.invoke("device.registerPush", { ticket: TICKET }, "r", { deviceKey: "nope" })).error?.code).toBe("unauthorized")
  })

  test("device.registerPush stores platform android and keeps it when a later call omits it", async () => {
    const { store, service: svc } = service(async () => {}, () => {})
    store.putDevice({ id: "d", session_key: "k", name: "phone", created_at: 0, push_token: null })
    const first = await svc.invoke("device.registerPush", { ticket: TICKET, platform: "android" }, "r", { deviceKey: "k" })
    expect(first.result).toEqual({ ok: true, remote: true })
    expect(store.deviceByKey("k")!.push_platform).toBe("android")
    await svc.invoke("device.registerPush", { ticket: TICKET }, "r", { deviceKey: "k" })
    expect(store.deviceByKey("k")!.push_platform).toBe("android")
    expect(isAndroidPushDevice(store.deviceByKey("k")!)).toBe(true)
  })

  test("device.registerPush refuses platform mac and unknown values as invalid", async () => {
    const { store, service: svc } = service(async () => {}, () => {})
    store.putDevice({ id: "d", session_key: "k", name: "phone", created_at: 0, push_token: null })
    const before = store.deviceByKey("k")
    const liveStart = { token: "ab".repeat(32), accountId: "a" }
    for (const platform of ["mac", "Android", "", null, 1]) {
      const refused = await svc.invoke("device.registerPush", { ticket: TICKET, prefs: { done: false }, liveStart, platform }, "r", { deviceKey: "k" })
      expect(refused.error?.code).toBe("invalid")
    }
    expect(store.deviceByKey("k")).toEqual(before)
  })

  test("an old app's registerPush without platform leaves push_platform null", async () => {
    const { store, service: svc } = service(async () => {}, () => {})
    store.putDevice({ id: "d", session_key: "k", name: "phone", created_at: 0, push_token: null })
    await svc.invoke("device.registerPush", { ticket: TICKET }, "r", { deviceKey: "k" })
    expect(store.deviceByKey("k")!.push_platform).toBeNull()
    expect(isAndroidPushDevice(store.deviceByKey("k")!)).toBe(false)
  })
})

describe("push gateway timeout", () => {
  test("a gateway that never answers times out, retries once, and is logged", async () => {
    const store = pairedStore(TICKET)
    const logs: string[] = []
    let calls = 0
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls++
      const signal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        if (!signal) return
        signal.addEventListener("abort", () => reject(signal.reason))
      })
    }) as typeof globalThis.fetch
    const started = Date.now()
    await new PushNotifier(store, { gateway: "https://g", fetch, retryDelayMs: 1, requestTimeoutMs: 40, log: (line) => logs.push(line) }).notify(VECTOR_PAYLOAD)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(calls).toBe(2)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("unreachable gateway")
  })
})

describe("push_endpoint dedup, scope, and reconciliation", () => {
  test("dedupDevicesByEndpoint keeps the most recently active row per non-null endpoint and preserves null-endpoint rows", () => {
    const picked = dedupDevicesByEndpoint([
      { id: "old", created_at: 100, last_seen_at: 200, push_endpoint: "ep-1" },
      { id: "unresolved-a", created_at: 50, last_seen_at: null, push_endpoint: null },
      { id: "newest", created_at: 150, last_seen_at: 500, push_endpoint: "ep-1" },
      { id: "unresolved-b", created_at: 60, last_seen_at: null, push_endpoint: undefined },
    ])
    expect(picked.map((d) => d.id)).toEqual(["newest", "unresolved-a", "unresolved-b"])
  })

  test("notifyEach sends at most once per push_endpoint and applies returned endpoint with onEndpointClaimed", async () => {
    const store = new Store(":memory:")
    try {
      store.putDevice({ id: "d1", session_key: "11".repeat(32), name: "Old", created_at: 10, last_seen_at: 10, push_token: `${TICKET}1` })
      store.putDevice({ id: "d2", session_key: "22".repeat(32), name: "Dup", created_at: 20, last_seen_at: 20, push_token: `${TICKET}2` })
      store.setDevicePushEndpoint("d1", `${TICKET}1`, "ep-shared", "claim")

      const claimed: string[] = []
      const sentBodies: Array<Record<string, unknown>> = []
      const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        sentBodies.push(body)
        return reply(200, { ok: true, endpoint: "ep-shared" })
      }) as unknown as typeof globalThis.fetch

      const notifier = new PushNotifier(store, { gateway: "https://g", fetch })
      notifier.onEndpointClaimed = (superseded) => claimed.push(superseded.id)

      // Pre-mark d2 to share ep-shared first -> notifyEach picks only d2!
      store.setDevicePushEndpoint("d2", `${TICKET}2`, "ep-shared", "backfill")
      await notifier.notify(VECTOR_PAYLOAD)
      expect(sentBodies).toHaveLength(1)
      expect(sentBodies[0]?.ticket).toBe(`${TICKET}2`)
      // Since d2 already has push_endpoint set, scope is omitted on routine /v1/push.
      expect(sentBodies[0]?.scope).toBeUndefined()

      // When a third device d3 has push_endpoint=null, send includes scope and claims ep-shared back from d2.
      store.putDevice({ id: "d3", session_key: "33".repeat(32), name: "Fresh", created_at: 30, last_seen_at: 30, push_token: `${TICKET}3` })
      sentBodies.length = 0
      await notifier.notify(VECTOR_PAYLOAD, { includeDevice: (k) => k === "33".repeat(32) })
      expect(sentBodies).toHaveLength(1)
      expect(sentBodies[0]?.scope).toBe(store.pushScope())
      expect(claimed).toContain("d2")
      expect(store.deviceById("d2")?.push_token).toBeNull()
      expect(store.deviceById("d3")?.push_endpoint).toBe("ep-shared")
    } finally {
      store.db.close()
    }
  })

  test("send auto-downgrades, logs, and omits scope after a 400 rejecting scope", async () => {
    const store = pairedStore(TICKET)
    try {
      const sentBodies: Array<Record<string, unknown>> = []
      const logs: string[] = []
      let call = 0
      const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        call++
        sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        if (call === 1) return reply(400, { error: "invalid_request", message: "unexpected scope" })
        return reply(200, { ok: true })
      }) as unknown as typeof globalThis.fetch

      const notifier = new PushNotifier(store, { gateway: "https://g", fetch, log: (line) => logs.push(line) })
      await notifier.notify(VECTOR_PAYLOAD)
      expect(sentBodies).toHaveLength(2)
      expect(sentBodies[0]?.scope).toBe(store.pushScope())
      expect(sentBodies[1]?.scope).toBeUndefined()
      expect(logs.some((line) => line.includes("gateway rejected scope"))).toBe(true)

      // Subsequent notifications remember scopeRefused without extra round-trips.
      await notifier.notify(VECTOR_PAYLOAD)
      expect(sentBodies).toHaveLength(3)
      expect(sentBodies[2]?.scope).toBeUndefined()
    } finally {
      store.db.close()
    }
  })

  test("passive /v1/push endpoint reply uses backfill so a stale ghost row cannot hijack an active row", async () => {
    const store = new Store(":memory:")
    try {
      store.putDevice({ id: "d-old", session_key: "11".repeat(32), name: "Old", created_at: 10, last_seen_at: 100, push_token: `${TICKET}old` })
      store.putDevice({ id: "d-new", session_key: "22".repeat(32), name: "New", created_at: 20, last_seen_at: 500, push_token: `${TICKET}new` })
      store.setDevicePushEndpoint("d-new", `${TICKET}new`, "ep-shared", "claim")

      const claimed: string[] = []
      const fetch = ((async () => reply(200, { ok: true, endpoint: "ep-shared" })) as unknown) as typeof globalThis.fetch
      const notifier = new PushNotifier(store, { gateway: "https://g", fetch })
      notifier.onEndpointClaimed = (superseded) => claimed.push(superseded.id)

      await notifier.notify(VECTOR_PAYLOAD, { includeDevice: (k) => k === "11".repeat(32) })
      expect(claimed).toEqual(["d-old"])
      expect(store.deviceById("d-new")?.push_token).toBe(`${TICKET}new`)
      expect(store.deviceById("d-new")?.push_endpoint).toBe("ep-shared")
      expect(store.deviceById("d-old")?.push_token).toBeNull()
      expect(store.deviceById("d-old")?.push_endpoint).toBeNull()
    } finally {
      store.db.close()
    }
  })

  test("reconcileEndpoints resolves null endpoints, deduplicates older rows, drops 410 tickets, and backs off on 404", async () => {
    const store = new Store(":memory:")
    try {
      store.putDevice({ id: "d-old", session_key: "11".repeat(32), name: "Old", created_at: 100, last_seen_at: 100, push_token: `${TICKET}old` })
      store.putDevice({ id: "d-new", session_key: "22".repeat(32), name: "New", created_at: 200, last_seen_at: 500, push_token: `${TICKET}new` })
      store.putDevice({ id: "d-dead", session_key: "33".repeat(32), name: "Dead", created_at: 50, last_seen_at: 50, push_token: `${TICKET}dead` })

      const claimed: string[] = []
      const dropped: string[] = []
      const seenUrls: string[] = []
      const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        seenUrls.push(String(url))
        const body = JSON.parse(String(init?.body)) as { ticket: string }
        if (body.ticket.endsWith("dead")) return reply(410, { error: "gone", reason: "BadDeviceToken" })
        return reply(200, { endpoint: "ep-phone-1" })
      }) as unknown as typeof globalThis.fetch

      const notifier = new PushNotifier(store, { gateway: "https://g", fetch, log: () => {} })
      notifier.onEndpointClaimed = (old) => claimed.push(old.id)
      notifier.onTicketDropped = (dev) => dropped.push(dev.id)

      await notifier.reconcileEndpoints()
      expect(seenUrls.every((u) => u === "https://g/v1/ticket-endpoint")).toBe(true)
      expect(claimed).toEqual(["d-old"])
      expect(dropped).toEqual(["d-dead"])
      expect(store.deviceById("d-new")?.push_endpoint).toBe("ep-phone-1")
      expect(store.deviceById("d-old")?.push_token).toBeNull()
      expect(store.deviceById("d-dead")?.push_token).toBeNull()

      // 404 disables further /v1/ticket-endpoint lookups permanently on this notifier.
      store.putDevice({ id: "d-404a", session_key: "44".repeat(32), name: "A", created_at: 300, push_token: `${TICKET}a` })
      store.putDevice({ id: "d-404b", session_key: "55".repeat(32), name: "B", created_at: 400, push_token: `${TICKET}b` })
      let hits404 = 0
      const notifier404 = new PushNotifier(store, {
        gateway: "https://g",
        log: () => {},
        fetch: ((async () => {
          hits404++
          return new Response("Not Found", { status: 404 })
        }) as unknown) as typeof globalThis.fetch,
      })
      await notifier404.reconcileEndpoints()
      expect(hits404).toBe(1)
    } finally {
      store.db.close()
    }
  })

  test("reconcileEndpoints retries transiently failed lookups, cancels retry on close(), and logs 400 errors", async () => {
    const store = new Store(":memory:")
    let notifier: PushNotifier | undefined
    let notifierClose: PushNotifier | undefined
    let notifier400: PushNotifier | undefined
    try {
      store.putDevice({ id: "d-old", session_key: "11".repeat(32), name: "Old", created_at: 100, last_seen_at: 100, push_token: `${TICKET}old` })
      store.putDevice({ id: "d-new", session_key: "22".repeat(32), name: "New", created_at: 200, last_seen_at: 500, push_token: `${TICKET}new` })

      const logs: string[] = []
      let round = 0
      const fetch = ((async () => {
        round++
        if (round <= 2) return reply(502, { error: "upstream" })
        return reply(200, { endpoint: "ep-recovered" })
      }) as unknown) as typeof globalThis.fetch

      notifier = new PushNotifier(store, {
        gateway: "https://g",
        fetch,
        reconcileRetryDelayMs: 10,
        log: (line) => logs.push(line),
      })
      await notifier.reconcileEndpoints()
      expect(logs.some((line) => line.includes("endpoint lookup failed with 502"))).toBe(true)
      expect(store.deviceById("d-new")?.push_endpoint).toBeNull()

      const deadline = Date.now() + 1000
      while (store.deviceById("d-new")?.push_endpoint !== "ep-recovered" && Date.now() < deadline) {
        await Bun.sleep(10)
      }
      expect(store.deviceById("d-new")?.push_endpoint).toBe("ep-recovered")
      expect(store.deviceById("d-old")?.push_token).toBeNull()
      notifier.close()

      // Unexpected 400 is logged and does not schedule a retry.
      const logs400: string[] = []
      let calls400 = 0
      store.putDevice({ id: "d-400", session_key: "33".repeat(32), name: "BadScope", created_at: 300, push_token: `${TICKET}400` })
      notifier400 = new PushNotifier(store, {
        gateway: "https://g",
        reconcileRetryDelayMs: 10,
        log: (line) => logs400.push(line),
        fetch: ((async () => {
          calls400++
          return reply(400, { error: "bad_request", message: "scope invalid" })
        }) as unknown) as typeof globalThis.fetch,
      })
      await notifier400.reconcileEndpoints()
      await Bun.sleep(40)
      expect(calls400).toBe(1)
      expect(logs400.some((line) => line.includes("400 bad_request scope invalid"))).toBe(true)
      notifier400.close()

      // close() clears a pending retry timer cleanly without touching the closed store.
      let callsClose = 0
      notifierClose = new PushNotifier(store, {
        gateway: "https://g",
        reconcileRetryDelayMs: 25,
        log: () => {},
        fetch: ((async () => {
          callsClose++
          return reply(502, { error: "upstream" })
        }) as unknown) as typeof globalThis.fetch,
      })
      await notifierClose.reconcileEndpoints()
      const callsBeforeClose = callsClose
      notifierClose.close()
      store.db.close()
      await Bun.sleep(60)
      expect(callsClose).toBe(callsBeforeClose)
    } finally {
      notifier?.close()
      notifier400?.close()
      notifierClose?.close()
      try {
        store.db.close()
      } catch {
        // Closed above in the close() timer test.
      }
    }
  })

  const MONOREPO_GATEWAY = join(import.meta.dir, "../../server/push-gateway/src/index.ts")
  test.skipIf(!existsSync(MONOREPO_GATEWAY))("store.pushScope() and legacy base64url scopes satisfy push-gateway SCOPE contract", () => {
    const gatewaySource = readFileSync(MONOREPO_GATEWAY, "utf8")
    const match = gatewaySource.match(/const SCOPE = \/([^/\n]+)\//)
    expect(match?.[1]).toBeTruthy()
    const gatewayScope = new RegExp(match![1]!)

    const store = new Store(":memory:")
    try {
      expect(store.pushScope()).toMatch(gatewayScope)
      expect("fGeHUWdW9pOfYrDydaTzXA").toMatch(gatewayScope)
      expect(randomBytes(16).toString("base64url")).toMatch(gatewayScope)
    } finally {
      store.db.close()
    }
  })

  test("reconcileEndpoints rotates a legacy non-hex push_scope and clears legacy push_endpoint before filtering candidates", async () => {
    const store = new Store(":memory:")
    try {
      store.putDevice({ id: "d-legacy", session_key: "11".repeat(32), name: "LegacyPhone", created_at: 100, push_token: TICKET })
      store.setDevicePushEndpoint("d-legacy", TICKET, "ep-legacy", "claim")
      store.db
        .query("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run("push_scope", "fGeHUWdW9pOfYrDydaTzXA")

      const requested: Array<{ ticket: string; scope: string }> = []
      const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        requested.push(JSON.parse(String(init?.body)) as { ticket: string; scope: string })
        return reply(200, { endpoint: "ep-rotated" })
      }) as unknown as typeof globalThis.fetch

      const notifier = new PushNotifier(store, { gateway: "https://g", fetch, log: () => {} })
      await notifier.reconcileEndpoints()

      const rotatedScope = store.pushScope()
      expect(rotatedScope).toMatch(/^[0-9a-f]{32}$/)
      expect(rotatedScope).not.toBe("fGeHUWdW9pOfYrDydaTzXA")
      expect(requested).toEqual([{ ticket: TICKET, scope: rotatedScope }])
      expect(store.deviceById("d-legacy")?.push_endpoint).toBe("ep-rotated")
      notifier.close()
    } finally {
      store.db.close()
    }
  })
})

describe("PushNotifier outbox spin guard", () => {
  test("skips inflightOutbox rows in scheduleOutboxReplay and replayPendingOutbox without pruning, then reschedules after send completes", async () => {
    const store = new Store(":memory:")
    store.putDevice({ id: "d1", session_key: "11".repeat(32), name: "Phone", created_at: 10, push_token: TICKET })
    let notifier: PushNotifier | undefined
    try {
      let fetchCalls = 0
      const gate = Promise.withResolvers<Response>()
      const fetch = (async () => {
        fetchCalls += 1
        if (fetchCalls === 1) return gate.promise
        if (fetchCalls === 2) return reply(503, { error: "down" })
        return reply(200, { ok: true })
      }) as unknown as typeof globalThis.fetch

      notifier = new PushNotifier(store, {
        gateway: "https://g",
        fetch,
        retryDelayMs: 1,
        outboxDelayMs: 30,
        log: () => {},
      })

      let pruneCalls = 0
      const origPrune = store.outbox.pruneOld.bind(store.outbox)
      store.outbox.pruneOld = ((...args: Parameters<typeof origPrune>) => {
        pruneCalls += 1
        return origPrune(...args)
      }) as typeof store.outbox.pruneOld

      const inFlightSend = notifier.notify({
        v: 1,
        kind: "done",
        sessionId: "s-spin",
        title: "Build",
        body: "Finished.",
        eventId: "ev-inflight-spin",
      })
      await waitFor(() => fetchCalls === 1)

      // Trigger replay while row is still in inflightOutbox: must skip it without calling pruneOld or spinning.
      expect(await notifier.replayPendingOutbox()).toBe(0)
      await Bun.sleep(40)
      expect(fetchCalls).toBe(1)
      expect(pruneCalls).toBe(0)

      // Finish first attempt with 503 -> second inline attempt also returns 503 -> finally deletes from inflightOutbox and schedules replay.
      gate.resolve(reply(503, { error: "down" }))
      await inFlightSend
      expect(fetchCalls).toBe(2)

      await waitFor(() => store.outbox.metrics().delivered === 1, 2000)
      expect(fetchCalls).toBe(3)
    } finally {
      notifier?.close()
      store.db.close()
    }
  })

  const MONOREPO_GATEWAY = join(import.meta.dir, "../../server/push-gateway/src/index.ts")
  test.skipIf(!existsSync(MONOREPO_GATEWAY))("event=fallback payload shape is accepted by push-gateway worker", async () => {
    // Load dynamically via runtime URL so rudderd's tsc does not pull Cloudflare Worker globals into its graph.
    const gwIndexUrl = new URL("../../server/push-gateway/src/index.ts", import.meta.url).href
    const gwTicketUrl = new URL("../../server/push-gateway/src/ticket.ts", import.meta.url).href
    const gatewayMod = (await import(gwIndexUrl)) as {
      default: { fetch(req: Request, env: unknown, ctx: unknown): Promise<Response> }
    }
    const { sealTicket } = (await import(gwTicketUrl)) as {
      sealTicket(key: string, device: { token: string; env: "sandbox" }): Promise<{ ticket: string }>
    }
    const ticketKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")
    const { ticket } = await sealTicket(ticketKey, { token: "0f".repeat(32), env: "sandbox" })
    const env = {
      TICKET_KEY: ticketKey,
      JWT_CACHE: { get: async () => null, put: async () => {} },
    }
    const req = new Request("https://gw.test/v1/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket,
        kind: "liveactivity",
        token: "ab".repeat(32),
        event: "fallback",
        deliveryId: "contract-1",
        fallback: { ciphertext: Buffer.from("sealed").toString("base64"), collapseId: "p-1" },
        scope: "0123456789abcdef0123456789abcdef",
      }),
    })
    const res = await gatewayMod.default.fetch(req, env, { waitUntil() {}, passThroughOnException() {}, props: {} })
    // Without CARD_DEADMAN bound in this minimal contract check, validation passes and returns 503 (never 400).
    expect(res.status).toBe(503)
  })
})
