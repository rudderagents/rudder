import { type AppLocale, appLocale } from "../app-locale"
import { printableName } from "../pair-events"
import type { PushPayload } from "../push"
import type { DeviceRow } from "../store"
import type { PendingRecoveryNotice, RecoveryMilestone } from "./device-list"

/**
 * The notice a paired phone gets when another device signs in to the account (contract C5 step 7). rudderd writes the
 * text in each phone's own language; the long-press action 「移出这台设备」 (remove it) is registered by the app.
 */

const PLATFORM_LABELS: ReadonlyMap<string, string> = new Map(Object.entries({ ios: "iPhone", ipados: "iPad", mac: "Mac", android: "Android", watchos: "Apple Watch" }))

const gap = (name: string) => (/[A-Za-z0-9]$/.test(name) ? " " : "")

const DEVICE_ADDED_COPY: Record<AppLocale, { title: string; device: string; body: (name: string) => string }> = {
  "zh-Hans": {
    title: "新设备已登录你的账号",
    device: "设备",
    body: (name) => `${name}${gap(name)}已登录。如非本人操作，请移除此设备。`,
  },
  "zh-Hant": {
    title: "新裝置已登入你的帳號",
    device: "裝置",
    body: (name) => `${name}${gap(name)}已登入。若非本人操作，請移除此裝置。`,
  },
  en: {
    title: "New device signed in",
    device: "Device",
    body: (name) => `${name} just signed in. If this wasn’t you, remove this device.`,
  },
  de: {
    title: "Neues Gerät hat sich angemeldet",
    device: "Gerät",
    body: (name) => `Gerade angemeldet: ${name}. Waren Sie das nicht? Tippen Sie hier, um das Gerät zu entfernen.`,
  },
  fr: {
    title: "Un nouvel appareil s’est connecté",
    device: "Appareil",
    body: (name) => `${name} vient de se connecter. Ce n’était pas vous\u202f? Ouvrez cette notification pour retirer cet appareil.`,
  },
  ja: {
    title: "新しいデバイスがサインインしました",
    device: "デバイス",
    body: (name) => `${name}がサインインしました。心当たりがない場合は、この通知を開いてデバイスを削除してください。`,
  },
  ko: {
    title: "새 기기에서 로그인했어요",
    device: "기기",
    body: (name) => `${name}에서 방금 로그인했어요. 본인이 아니라면 알림을 열어 이 기기를 제거하세요.`,
  },
  "es-419": {
    title: "Un dispositivo nuevo inició sesión",
    device: "Dispositivo",
    body: (name) => `${name} acaba de iniciar sesión. ¿No fuiste tú? Abre esta notificación para quitar el dispositivo.`,
  },
}

/** The same notice for a device that connected to this computer without an account (an Apple Watch a phone invited). */
const COMPUTER_COPY: Record<AppLocale, { title: string; body: (name: string) => string }> = {
  "zh-Hans": { title: "新设备已连接此电脑", body: (name) => `${name}${gap(name)}已连接。如非本人操作，请移除此设备。` },
  "zh-Hant": { title: "新裝置已連線至這部電腦", body: (name) => `${name}${gap(name)}已連線。若非本人操作，請移除此裝置。` },
  en: { title: "New device connected", body: (name) => `${name} just connected. If this wasn’t you, remove this device.` },
  de: { title: "Neues Gerät mit diesem Computer verbunden", body: (name) => `Gerade verbunden: ${name}. Waren Sie das nicht? Tippen Sie hier, um das Gerät zu entfernen.` },
  fr: { title: "Un nouvel appareil connecté à cet ordinateur", body: (name) => `${name} vient de se connecter. Ce n’était pas vous\u202f? Ouvrez cette notification pour retirer cet appareil.` },
  ja: { title: "新しいデバイスがこのパソコンに接続しました", body: (name) => `${name}が接続しました。心当たりがない場合は、この通知を開いてデバイスを削除してください。` },
  ko: { title: "새 기기가 이 컴퓨터에 연결됐어요", body: (name) => `${name} 기기가 방금 연결됐어요. 본인이 아니라면 알림을 열어 이 기기를 제거하세요.` },
  "es-419": { title: "Un dispositivo nuevo se conectó", body: (name) => `${name} acaba de conectarse. ¿No fuiste tú? Abre esta notificación para quitar el dispositivo.` },
}

export function platformLabel(platform: string | null): string | null {
  return platform === null ? null : PLATFORM_LABELS.get(platform) ?? null
}

export function deviceAddedText(
  locale: AppLocale,
  device: { name: string; platform: string | null },
  scope: "account" | "computer" = "account",
): { title: string; body: string } {
  const copy = scope === "computer" ? { ...COMPUTER_COPY[locale], device: DEVICE_ADDED_COPY[locale].device } : DEVICE_ADDED_COPY[locale]
  const label = platformLabel(device.platform)
  const name = printableName(device.name, "")
  const fullWidth = locale === "zh-Hans" || locale === "zh-Hant"
  // An invited watch usually keeps the default name "Apple Watch": 「Apple Watch（Apple Watch）」 would say it twice.
  // The account notice keeps its suffix as before.
  const repeats = scope === "computer" && name === label
  const platform = label && !repeats ? (fullWidth ? `（${label}）` : ` (${label})`) : ""
  return { title: copy.title, body: copy.body(name ? name + platform : label ?? copy.device) }
}

export function deviceAddedPayload(
  device: { memberId?: string; deviceId?: string; name: string; platform: string | null; inviterName?: string },
  locale: AppLocale,
  scope: "account" | "computer" = "account",
): PushPayload {
  const deviceName = printableName(device.name, "")
  // An invited watch: the phone that added it, for the app's card (v182 2300 「由「…」加入」). Left out when blank.
  const inviterName = device.inviterName === undefined ? "" : printableName(device.inviterName, "")
  return {
    v: 1,
    kind: "deviceAdded",
    sessionId: "",
    ...deviceAddedText(locale, { name: deviceName, platform: device.platform }, scope),
    ...(device.memberId !== undefined ? { memberId: device.memberId } : {}),
    ...(device.deviceId !== undefined ? { deviceId: device.deviceId } : {}),
    deviceName: deviceName || (platformLabel(device.platform) ?? DEVICE_ADDED_COPY[locale].device),
    platform: device.platform,
    ...(inviterName ? { inviterName } : {}),
  }
}

const RECOVERY_ALERT_COPY: Record<AppLocale, Record<RecoveryMilestone, { title: string; body: string }>> = {
  "zh-Hans": {
    started: { title: "账号安全提醒", body: "有人发起了通行密钥 7 天找回。如非本人操作，请立即打开 Rudder › 设置 › 账号取消。" },
    day3: { title: "账号安全提醒", body: "通行密钥找回将在几天后生效。如非本人操作，请打开 Rudder › 设置 › 账号取消。" },
    day6: { title: "账号安全提醒", body: "通行密钥找回即将生效。如非本人操作，请立即打开 Rudder › 设置 › 账号取消。" },
  },
  "zh-Hant": {
    started: { title: "帳號安全提醒", body: "有人發起了通行密鑰 7 天找回。若非本人操作，請立即開啟 Rudder › 設定 › 帳號取消。" },
    day3: { title: "帳號安全提醒", body: "通行密鑰找回將在幾天後生效。若非本人操作，請開啟 Rudder › 設定 › 帳號取消。" },
    day6: { title: "帳號安全提醒", body: "通行密鑰找回即將生效。若非本人操作，請立即開啟 Rudder › 設定 › 帳號取消。" },
  },
  en: {
    started: { title: "Account security alert", body: "Someone started a 7-day passkey recovery. If this wasn’t you, open Rudder › Settings › Account to cancel it." },
    day3: { title: "Account security alert", body: "A passkey recovery will take effect in a few days. If this wasn’t you, open Rudder › Settings › Account to cancel it." },
    day6: { title: "Account security alert", body: "A passkey recovery is about to take effect. If this wasn’t you, open Rudder › Settings › Account now to cancel it." },
  },
  de: {
    started: { title: "Kontosicherheitswarnung", body: "Jemand hat eine 7-tägige Passkey-Wiederherstellung gestartet. Falls Sie das nicht waren, öffnen Sie Rudder › Einstellungen › Konto zum Abbrechen." },
    day3: { title: "Kontosicherheitswarnung", body: "Eine Passkey-Wiederherstellung wird in einigen Tagen wirksam. Falls Sie das nicht waren, öffnen Sie Rudder › Einstellungen › Konto zum Abbrechen." },
    day6: { title: "Kontosicherheitswarnung", body: "Eine Passkey-Wiederherstellung wird in Kürze wirksam. Falls Sie das nicht waren, öffnen Sie jetzt Rudder › Einstellungen › Konto zum Abbrechen." },
  },
  fr: {
    started: { title: "Alerte de sécurité du compte", body: "Une récupération de clé d’identification sur 7 jours a été lancée. Si ce n’était pas vous, ouvrez Rudder › Réglages › Compte pour l’annuler." },
    day3: { title: "Alerte de sécurité du compte", body: "Une récupération de clé d’identification prendra effet dans quelques jours. Si ce n’était pas vous, ouvrez Rudder › Réglages › Compte pour l’annuler." },
    day6: { title: "Alerte de sécurité du compte", body: "Une récupération de clé d’identification va bientôt prendre effet. Si ce n’était pas vous, ouvrez vite Rudder › Réglages › Compte pour l’annuler." },
  },
  ja: {
    started: { title: "アカウントのセキュリティ通知", body: "パスキーの7日間復元が開始されました。心当たりがない場合は、Rudder › 設定 › アカウントから取り消してください。" },
    day3: { title: "アカウントのセキュリティ通知", body: "パスキーの復元が数日後に有効になります。心当たりがない場合は、Rudder › 設定 › アカウントから取り消してください。" },
    day6: { title: "アカウントのセキュリティ通知", body: "パスキーの復元がまもなく有効になります。心当たりがない場合は、今すぐ Rudder › 設定 › アカウントから取り消してください。" },
  },
  ko: {
    started: { title: "계정 보안 알림", body: "누군가 7일 패스키 복구를 시작했어요. 본인이 아니라면 Rudder › 설정 › 계정에서 지금 취소하세요." },
    day3: { title: "계정 보안 알림", body: "패스키 복구가 며칠 후 적용돼요. 본인이 아니라면 Rudder › 설정 › 계정에서 취소하세요." },
    day6: { title: "계정 보안 알림", body: "패스키 복구가 곧 적용돼요. 본인이 아니라면 지금 Rudder › 설정 › 계정에서 취소하세요." },
  },
  "es-419": {
    started: { title: "Alerta de seguridad de la cuenta", body: "Alguien inició una recuperación de llave de acceso de 7 días. Si no fuiste tú, abre Rudder › Configuración › Cuenta para cancelarla." },
    day3: { title: "Alerta de seguridad de la cuenta", body: "Una recuperación de llave de acceso entrará en vigor en unos días. Si no fuiste tú, abre Rudder › Configuración › Cuenta para cancelarla." },
    day6: { title: "Alerta de seguridad de la cuenta", body: "Una recuperación de llave de acceso está por entrar en vigor. Si no fuiste tú, abre Rudder › Configuración › Cuenta ahora para cancelarla." },
  },
}

export function recoveryAlertText(locale: AppLocale, milestone: RecoveryMilestone): { title: string; body: string } {
  return RECOVERY_ALERT_COPY[locale][milestone]
}

export function recoveryAlertPayload(
  recovery: PendingRecoveryNotice,
  locale: AppLocale,
  milestone: RecoveryMilestone,
): PushPayload {
  return {
    v: 1,
    kind: "accountSecurity",
    sessionId: "",
    ...recoveryAlertText(locale, milestone),
    recoveryId: recovery.id,
    unlockAt: recovery.unlockAt,
  }
}

/** The language a paired phone reads in: its `live_start.locale`; none (or unreadable) counts as the default. */
export function deviceAppLocale(device: DeviceRow): AppLocale {
  try {
    const start = device.live_start ? (JSON.parse(device.live_start) as { locale?: unknown }) : null
    return appLocale(start?.locale)
  } catch {
    return appLocale(undefined)
  }
}
