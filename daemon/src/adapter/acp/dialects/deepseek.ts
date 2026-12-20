import { listDeepSeekJournals, readDeepSeekJournal } from "../../deepseek-session-store"
import { arr, obj, type Json } from "../../json"
import type { AcpDialect, AcpDialectHost } from "../dialect"
import type { Connection } from "../types"

/** DeepSeek Harness ACP dialect: empty `thought_level` restores provider default and journal handoff fallback. */
export const deepseekDialect: AcpDialect = {
  name: "deepseek-harness",
  emptyRestoresDefaultCategories: ["thought_level"],
  createInstance(host: AcpDialectHost) {
    return {
      async listExternalFallback(conn: Connection, caps: Json, { since, limit, cwd, signal }) {
        if (obj(caps.sessionCapabilities).list && caps.loadSession !== true) {
          const result = obj(await host.call(conn.rpc, "session/list", cwd ? { cwd } : {}, { timeoutMs: host.listTimeoutMs, signal }))
          return listDeepSeekJournals(arr(result.sessions), { cwd, since, limit })
        }
        return undefined
      },
      async readExternalFallback(_conn: Connection, _caps: Json, nativeId: string, cwd: string) {
        return { entries: await readDeepSeekJournal(nativeId, cwd) }
      },
    }
  },
}
