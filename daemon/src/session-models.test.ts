import { describe, expect, test } from "bun:test"
import { createFakeAdapter } from "./adapter/fake"
import { SessionService } from "./session-service"
import { Store } from "./store"

describe("models.list cache", () => {
  test("a second call within the TTL does not hit the adapter again", async () => {
    let calls = 0
    const adapter = createFakeAdapter()
    adapter.listModels = async () => {
      calls += 1
      return [{ id: "g", label: "Grok", efforts: [] }]
    }
    // main's catalog cache (`agentModels`, 60 s on the wall clock) serves the second call.
    const service = new SessionService(new Store(":memory:"), adapter, () => {})
    const first = await service.invoke("models.list", { agent: "fake" }, "1")
    const second = await service.invoke("models.list", { agent: "fake" }, "2")
    expect(calls).toBe(1)
    expect((first as { result: { models: Array<{ id: string }> } }).result.models.map((m) => m.id)).toEqual(["g"])
    expect((second as { result: { models: Array<{ id: string }> } }).result.models.map((m) => m.id)).toEqual(["g"])
  })

  test("overlapping calls share one in-flight adapter fetch", async () => {
    let calls = 0
    let release: () => void = () => {}
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const adapter = createFakeAdapter()
    adapter.listModels = async () => {
      calls += 1
      await blocked
      return [{ id: "g", label: "Grok", efforts: [] }]
    }
    const service = new SessionService(new Store(":memory:"), adapter, () => {})
    const first = service.invoke("models.list", { agent: "fake" }, "1")
    const second = service.invoke("models.list", { agent: "fake" }, "2")
    await Bun.sleep(10)
    expect(calls).toBe(1)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(calls).toBe(1)
    expect((a as { result: { models: { id: string }[] } }).result.models[0]?.id).toBe("g")
    expect((b as { result: { models: { id: string }[] } }).result.models[0]?.id).toBe("g")
  })
})
