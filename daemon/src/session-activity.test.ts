import { expect, test } from "bun:test"
import { FAKE_SPEC } from "./adapter/fake"
import type { AgentAdapter } from "./adapter/types"
import { SessionService } from "./session-service"
import { Store } from "./store"

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

test("activityCountsRunningTurns", async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const adapter: AgentAdapter = {
    spec: { ...FAKE_SPEC, id: "s", label: "s" },
    async reply(_text, ctx) {
      ctx.emit({ type: "text", id: "a", text: "working" })
      await gate
    },
  }
  const store = new Store(":memory:")
  const service = new SessionService(store, adapter, () => {})
  const id = store.createSession({ agent: "s" }).id
  expect(service.activity()).toEqual({ runningTurns: 0, pendingApprovals: 0 })
  await service.invoke("message.send", { sessionId: id, text: "go" }, "1")
  await waitFor(() => service.activity().runningTurns === 1)
  release()
  await waitFor(() => service.activity().runningTurns === 0)
  expect(service.activity().pendingApprovals).toBe(0)
})
