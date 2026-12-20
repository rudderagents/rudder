import { deviceAppLocale } from "../account/device-notice"
import type { AppLocale } from "../app-locale"
import type { PushPayload } from "../cards/projector"
import type { PushNotifier } from "../push"
import type { UpdateStateStore } from "./state"
import type { PushRecord, UpdateLevel } from "./types"

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * What to tell phones when this computer's auto update is off. normal: nothing. important: once per version.
 * critical: at discovery, once more after 24 h, then never.
 */
export function pushPlan(level: UpdateLevel, record: PushRecord | null, now: number): "send" | "skip" {
  if (level === "normal") return "skip"
  if (record === null) return "send"
  if (level === "critical" && record.sent === 1 && now - record.firstAt >= DAY_MS) return "send"
  return "skip"
}

// Exact copy from apps/apple/App/Localizable.xcstrings (「%@」有重要更新 / 「%@」需要更新).
const TITLE_COPY: Record<AppLocale, Record<"important" | "critical", (machine: string) => string>> = {
  "zh-Hans": { important: (m) => `「${m}」有重要更新`, critical: (m) => `「${m}」需要更新` },
  "zh-Hant": { important: (m) => `「${m}」有重要更新`, critical: (m) => `「${m}」需要更新` },
  en: { important: (m) => `Important update for “${m}”`, critical: (m) => `“${m}” needs an update` },
  de: { important: (m) => `Wichtiges Update für „${m}“`, critical: (m) => `„${m}“ benötigt ein Update` },
  fr: { important: (m) => `Mise à jour importante pour « ${m} »`, critical: (m) => `« ${m} » doit être mis à jour` },
  ja: { important: (m) => `「${m}」の重要なアップデート`, critical: (m) => `「${m}」の更新が必要です` },
  ko: { important: (m) => `“${m}” 중요 업데이트`, critical: (m) => `“${m}” 업데이트가 필요합니다` },
  "es-419": { important: (m) => `Actualización importante para «${m}»`, critical: (m) => `«${m}» necesita una actualización` },
}

function titleFor(level: "important" | "critical", machine: string, locale: AppLocale): string {
  return TITLE_COPY[locale][level](machine)
}

function bodyFor(summary: Record<string, string>, locale: AppLocale): string {
  const language = locale.split("-")[0]
  return summary[locale] ?? summary[language] ?? summary.en ?? Object.values(summary)[0] ?? ""
}

export class UpdateReminderPush {
  private readonly now: () => number

  constructor(
    private readonly opts: { notifier: PushNotifier | null; state: UpdateStateStore; machine: () => string; now?: () => number },
  ) {
    this.now = opts.now ?? Date.now
  }

  /** Called on every coordinator pass while an update is waiting; `pushPlan` and the saved record keep it to one or two sends. */
  async remind(r: { target: string; level: UpdateLevel; summary: Record<string, string> }): Promise<void> {
    const { notifier } = this.opts
    if (!notifier || r.level === "normal") return
    const level = r.level
    const at = this.now()
    let n = 0
    await this.opts.state.update((s) => {
      const record = s.pushes.find((p) => p.version === r.target) ?? null
      if (pushPlan(level, record, at) !== "send") return
      if (record) record.sent += 1
      else s.pushes.push({ version: r.target, sent: 1, firstAt: at })
      n = record ? record.sent : 1
    })
    if (n === 0) return
    const machine = this.opts.machine()
    await notifier.notifyEach(
      (device): PushPayload => {
        const locale = deviceAppLocale(device)
        return {
          v: 1,
          kind: "daemonUpdate",
          sessionId: "",
          title: titleFor(level, machine, locale),
          body: bodyFor(r.summary, locale),
          update: { target: r.target, level },
          eventId: `upd:${r.target}:${n}`,
        }
      },
      { collapseId: `daemon-update-${r.target}` },
    )
  }
}
