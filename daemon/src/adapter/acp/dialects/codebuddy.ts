import { listCodeBuddyJournals } from "../../codebuddy-session-store"
import { obj, type Json } from "../../json"
import type { AcpDialect } from "../dialect"
import type { Connection } from "../types"

/** CodeBuddy Code ACP dialect: reads local desktop journals when ACP lacks `session/list`. */
export const codebuddyDialect: AcpDialect = {
  name: "codebuddy",
  createInstance() {
    return {
      async listExternalFallback(_conn: Connection, caps: Json, { since, limit, cwd }) {
        if (caps.loadSession === true && !obj(caps.sessionCapabilities).list) {
          return listCodeBuddyJournals({ cwd, since, limit })
        }
        return undefined
      },
      async listExternalWithoutProcess({ since, limit, cwd }) {
        return listCodeBuddyJournals({ cwd, since, limit })
      },
    }
  },
}
