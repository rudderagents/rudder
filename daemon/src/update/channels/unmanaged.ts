import type { TerminalLocale } from "../../qr"
import { upgradeCommand } from "../../update-check"
import type { Channel, ChannelContext } from "./index"

export function createUnmanagedChannel(_ctx: ChannelContext): Channel {
  return {
    kind: "unmanaged",
    detect: () => true,
    canApply: async () => ({ ok: false, reason: "unmanaged" }),
    apply: async () => {
      throw new Error("unmanaged channel cannot apply updates")
    },
    manualCommand: (_locale: TerminalLocale) => upgradeCommand("homebrew"),
  }
}
