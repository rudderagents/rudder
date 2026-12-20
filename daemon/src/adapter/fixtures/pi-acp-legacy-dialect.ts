import { copyError, phoneCopy } from "../../phone-copy"
import { TOOL_OUTPUT_LIMIT, truncateUtf8 } from "../../store"
import type { AcpDialect } from "../acp/dialect"
import type { LiveSession, Turn } from "../acp/types"
import { arr, num, obj, str, type Json } from "../json"

const startupBanners = new WeakMap<LiveSession, string>()

/**
 * Test-only ACP dialect for replaying historical `pi-acp@0.0.34` recorded fixtures.
 * Production `pi` uses `pi-rpc.ts` directly and no longer carries `pi-acp` logic in `acp/core.ts`.
 */
export const piAcpLegacyDialect: AcpDialect = {
  name: "pi-acp-legacy",
  listPoolName: "discovery",
  isSilentBannerChunk(session, text) {
    return startupBanners.get(session) === text
  },
  classifyMessageChunk(_update, text, ctx) {
    if (ctx?.session && startupBanners.get(ctx.session) === text) {
      startupBanners.delete(ctx.session)
      return "ignore"
    }
    return "normal"
  },
  mergeToolExtra(raw, update) {
    const meta = obj(update._meta)
    const piece = obj(meta.terminal_output).data
    if (typeof piece === "string") {
      const held = str(raw.terminalOutput)
      if (Buffer.byteLength(held) <= TOOL_OUTPUT_LIMIT) {
        const retainedBytes = TOOL_OUTPUT_LIMIT + 4
        raw.terminalOutput = truncateUtf8(held + piece.slice(0, retainedBytes), retainedBytes)
      }
    }
    const exit = num(obj(meta.terminal_exit).exit_code)
    if (exit !== undefined) raw.terminalExit = exit
  },
  resolveToolDetail(raw, standardDetail) {
    return standardDetail || (raw.kind === "execute" && arr(raw.content).some((block) => obj(block).type === "terminal") ? str(raw.title) : "")
  },
  resolveToolOutput(raw, standardOutput) {
    return standardOutput ?? (typeof raw.terminalOutput === "string" ? raw.terminalOutput : undefined)
  },
  resolveToolExitCode(raw, standardExitCode) {
    return standardExitCode ?? num(raw.terminalExit)
  },
  createInstance() {
    return {
      onSessionAbsorb(session: LiveSession, result: Json) {
        const banner = obj(obj(result._meta).piAcp).startupInfo
        if (typeof banner === "string" && banner) startupBanners.set(session, banner)
      },
      validateTurnResult(stopReason: string, turn: Turn, label: string) {
        if (stopReason === "end_turn" && !turn.ctx.signal.aborted && !turn.heard) {
          throw copyError(phoneCopy.agentSilentTurn(label))
        }
      },
    }
  },
}
