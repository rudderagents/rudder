import { listGeminiJournals } from "../../gemini-session-store"
import { obj, type Json } from "../../json"
import type { AcpDialect, AcpDialectHost } from "../dialect"
import type { Connection } from "../types"

/** Gemini CLI ACP dialect: reads local desktop journals when ACP lacks `session/list`. */
export const geminiDialect: AcpDialect = {
  name: "gemini",
  createInstance(host: AcpDialectHost) {
    return {
      async listExternalFallback(_conn: Connection, caps: Json, { since, limit, cwd }) {
        if (caps.loadSession === true && !obj(caps.sessionCapabilities).list) {
          return listGeminiJournals({ cwd, since, limit }, host.geminiProjectsDir)
        }
        return undefined
      },
      async listExternalWithoutProcess({ since, limit, cwd }) {
        return listGeminiJournals({ cwd, since, limit }, host.geminiProjectsDir)
      },
    }
  },
}
