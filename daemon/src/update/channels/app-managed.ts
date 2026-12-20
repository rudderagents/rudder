import type { TerminalLocale } from "../../qr"
import type { Channel, ChannelContext } from "./index"

export function createAppManagedChannel(ctx: ChannelContext): Channel {
  return {
    kind: "app-managed",
    detect: () => ctx.execPath.includes(".app/Contents/MacOS/"),
    canApply: async () => ({ ok: true }),
    // Sparkle does the install; the Verifier checks the version afterwards like any channel.
    apply: async () => ((await ctx.requestAppUpdate()) ? { kind: "handedOff" } : { kind: "failed", reason: "appUnavailable" }),
    manualCommand: (locale: TerminalLocale) => (locale === "en" ? "Update from the Rudder app" : locale === "zh-Hant" ? "請在 Rudder App 中更新" : "请在 Rudder App 中更新"),
  }
}
