import type { Json } from "../../json"
import type { AcpDialect } from "../dialect"
import type { Connection, LiveSession, Turn } from "../types"

function drainMimoUpdates(turn: Turn): Promise<void> {
  // MiMo 0.1.17 answers session/prompt through HTTP before its separate ACP event stream finishes.
  const signal = turn.ctx.signal
  const quietMs = 150
  const deadline = performance.now() + 1_000
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout>
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      turn.activity = undefined
      turn.releaseHold = undefined
      resolve()
    }
    turn.releaseHold = finish
    turn.activity = () => {
      clearTimeout(timer)
      timer = setTimeout(finish, Math.min(quietMs, Math.max(0, deadline - performance.now())))
    }
    signal.addEventListener("abort", finish, { once: true })
    if (signal.aborted) finish()
    else turn.activity()
  })
}

/** MiMo Code ACP dialect: isolated per-session process and trailing ACP event stream drain on `end_turn`. */
export const mimoDialect: AcpDialect = {
  name: "mimo-code",
  isolateSessionProcess: true,
  createInstance() {
    return {
      async afterPromptReturn(_conn: Connection, _session: LiveSession, turn: Turn, result: Json | undefined) {
        if (!turn.ctx.continuation && !turn.ctx.signal.aborted && !turn.closed && result?.stopReason === "end_turn") {
          await drainMimoUpdates(turn)
        }
      },
    }
  },
}
