import { describe, expect, test } from "bun:test"
import { APP_LOCALES, type AppLocale } from "../app-locale"
import type { DeviceRow } from "../store"
import type { AccountDevice } from "./device-list"
import { deviceAddedPayload, deviceAddedText, deviceAppLocale, platformLabel, recoveryAlertPayload, recoveryAlertText } from "./device-notice"

const row = (live_start: string | null | undefined, locale?: string | null) => ({ id: "d", live_start, locale }) as unknown as DeviceRow

describe("new device notice", () => {
  test("deviceAddedTextFollowsTheAppLanguage", () => {
    expect(deviceAddedText("zh-Hans", { name: "zy 的 iPad", platform: "ipados" })).toEqual({
      title: "新设备已登录你的账号",
      body: "zy 的 iPad（iPad）已登录。如非本人操作，请移除此设备。",
    })
    const titles = {
      "zh-Hans": "新设备已登录你的账号",
      "zh-Hant": "新裝置已登入你的帳號",
      en: "New device signed in",
      de: "Neues Gerät hat sich angemeldet",
      fr: "Un nouvel appareil s’est connecté",
      ja: "新しいデバイスがサインインしました",
      ko: "새 기기에서 로그인했어요",
      "es-419": "Un dispositivo nuevo inició sesión",
    } satisfies Record<AppLocale, string>
    for (const locale of APP_LOCALES) {
      const text = deviceAddedText(locale, { name: "Pixel", platform: "android" })
      expect(text.title).toBe(titles[locale])
      expect(text.body).toContain("Pixel")
      expect(text.body).toContain("Android")
    }
    expect(deviceAddedText("en", { name: "X", platform: null }).body).toBe("X just signed in. If this wasn’t you, remove this device.")
    expect(deviceAddedText("zh-Hans", { name: "X", platform: null }).body).toBe("X 已登录。如非本人操作，请移除此设备。")
  })

  test("a name that is just the platform label is not repeated", () => {
    expect(deviceAddedText("zh-Hans", { name: "Apple Watch", platform: "watchos" }, "computer").body).toBe("Apple Watch 已连接。如非本人操作，请移除此设备。")
    expect(deviceAddedText("en", { name: "Apple Watch", platform: "watchos" }, "computer").body).toBe("Apple Watch just connected. If this wasn’t you, remove this device.")
    expect(deviceAddedText("zh-Hans", { name: "Ann 的 Apple Watch", platform: "watchos" }, "computer").body).toBe("Ann 的 Apple Watch（Apple Watch）已连接。如非本人操作，请移除此设备。")
  })

  test("platformLabelNamesTheKnownPlatforms", () => {
    expect([platformLabel("ios"), platformLabel("ipados"), platformLabel("mac"), platformLabel("android")]).toEqual(["iPhone", "iPad", "Mac", "Android"])
    expect(platformLabel(null)).toBeNull()
    expect(platformLabel("toaster")).toBeNull()
  })

  test("payloadCarriesLocalizedTextAndTheDevice", () => {
    const device: AccountDevice = { memberId: "m1", publicKey: "k", name: "iPad", platform: "ipados", addedAt: 1 }
    expect(deviceAddedPayload(device, "en")).toEqual({
      v: 1,
      kind: "deviceAdded",
      sessionId: "",
      title: "New device signed in",
      body: "iPad (iPad) just signed in. If this wasn’t you, remove this device.",
      memberId: "m1",
      deviceName: "iPad",
      platform: "ipados",
    })
    expect(deviceAddedPayload({ ...device, name: "a\u0007b‏c  " }, "en").deviceName).toBe("abc")
  })

  test("empty names use the known platform or the localized device label", () => {
    const device: AccountDevice = { memberId: "m1", publicKey: "k", name: "\u0007 ", platform: "android", addedAt: 1 }
    expect(deviceAddedPayload(device, "de")).toMatchObject({
      memberId: "m1",
      deviceName: "Android",
      body: "Android hat sich gerade angemeldet. Falls Sie das nicht waren, entfernen Sie dieses Gerät.",
    })
    expect(deviceAddedPayload({ ...device, platform: null }, "zh-Hant")).toMatchObject({
      deviceName: "裝置",
      body: "裝置已登入。若非本人操作，請移除此裝置。",
    })
    expect(deviceAddedText("ja", { name: "", platform: "unknown" }).body).toContain("デバイス")
  })

  test("deviceLocalePrefersTopLevelThenLiveStartAndDefaultsToEnglish", () => {
    expect(deviceAppLocale(row('{"locale":"en","token":"t"}'))).toBe("en")
    expect(deviceAppLocale(row('{"locale":"en","token":"t"}', "de"))).toBe("de")
    expect(deviceAppLocale(row(null, "ja"))).toBe("ja")
    expect(deviceAppLocale(row(null))).toBe("en")
    expect(deviceAppLocale(row(undefined))).toBe("en")
    expect(deviceAppLocale(row("{not json"))).toBe("en")
  })
})

test("deviceAddedTextNamesAnAppleWatch", () => {
  expect(deviceAddedText("en", { name: "", platform: "watchos" }).body).toContain("Apple Watch")
})

test("computer scope: the notice for a device that connected to this computer", () => {
  const payload = deviceAddedPayload({ deviceId: "d", name: "", platform: "watchos" }, "zh-Hans", "computer")
  expect(payload.title).toBe("新设备已连接此电脑")
  expect(payload.body).toContain("Apple Watch")
  expect(payload.body).toContain("已连接。如非本人操作，请移除此设备。")
  expect(payload).toMatchObject({ kind: "deviceAdded", deviceId: "d", platform: "watchos" })
  expect("memberId" in payload).toBe(false)
  const en = deviceAddedPayload({ deviceId: "d", name: "Ann's Watch", platform: "watchos" }, "en", "computer")
  expect(en.title).toBe("New device connected")
  expect(en.body).toBe("Ann's Watch (Apple Watch) just connected. If this wasn’t you, remove this device.")
  expect("inviterName" in en).toBe(false)
  for (const locale of APP_LOCALES) expect(deviceAddedPayload({ deviceId: "d", name: "X", platform: null }, locale, "computer").title).not.toBe(deviceAddedPayload({ memberId: "m", name: "X", platform: null }, locale).title)
})

test("computer scope: the inviting phone's name rides along when it has one", () => {
  expect(deviceAddedPayload({ deviceId: "d", name: "W", platform: "watchos", inviterName: "Ann\u0007's iPhone " }, "en", "computer").inviterName).toBe("Ann's iPhone")
  expect("inviterName" in deviceAddedPayload({ deviceId: "d", name: "W", platform: "watchos", inviterName: "  " }, "en", "computer")).toBe(false)
  expect("inviterName" in deviceAddedPayload({ memberId: "m", name: "X", platform: "ios" }, "en")).toBe(false)
})

test("recoveryAlertText and payload cover all 8 locales and milestones", () => {
  for (const locale of APP_LOCALES) {
    for (const milestone of ["started", "day3", "day6"] as const) {
      const text = recoveryAlertText(locale, milestone)
      expect(text.title.length).toBeGreaterThan(0)
      expect(text.body.length).toBeGreaterThan(0)
      const payload = recoveryAlertPayload(
        { id: "rec-9", initiatorProvider: "google", createdAt: 100, unlockAt: 700, expiresAt: 1400 },
        locale,
        milestone,
      )
      expect(payload).toEqual({
        v: 1,
        kind: "accountSecurity",
        sessionId: "",
        title: text.title,
        body: text.body,
        recoveryId: "rec-9",
        unlockAt: 700,
      })
    }
  }
  expect(recoveryAlertText("zh-Hans", "started")).toEqual({
    title: "账号安全提醒",
    body: "有人发起了通行密钥 7 天找回。如非本人操作，请立即打开 Rudder › 设置 › 账号取消。",
  })
})
