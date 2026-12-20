import type { AcpDialect } from "../dialect"

/** MiniMax Code ACP dialect: its default mode follows permission policy rather than a Rudder ask mode. */
export const minimaxDialect: AcpDialect = {
  name: "minimax-code",
  defaultAskModeIds: [],
}
