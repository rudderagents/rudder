import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentError } from "./adapter/agent-error"
import { createFakeAdapter } from "./adapter/fake"
import { createAdapterRegistry } from "./adapter/registry"
import type { AgentAdapter, AgentModel } from "./adapter/types"
import { SessionService } from "./session-service"
import { agentModels, noteAgentVersion, prepareDraftModels, saveModelCatalog, savedModelCatalog } from "./session/agent-catalog"
import { effectiveDefault } from "./session/effective-settings"
import type { SessionServiceHost } from "./session/service-types"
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

  test("prepareDraftModels updates memory cache, falls back to sanitized saved catalog on empty, and force bypasses TTL", async () => {
    const store = new Store(":memory:")
    let prepareReply: AgentModel[] = [{ id: "clean-a", label: "Clean A", efforts: ["high"] }]
    let listCalls = 0
    const adapter: AgentAdapter = {
      ...createFakeAdapter(),
      listModels: async () => {
        listCalls += 1
        return [{ id: `listed-${listCalls}`, label: `Listed ${listCalls}`, efforts: [] }]
      },
      prepareModels: async () => ({ nativeId: "nat-1", models: prepareReply }),
      sanitizeSavedCatalog: (models) => (models.some((m) => m.id === "poison-high") ? [] : models),
    }
    const host = {
      adapters: { get: () => adapter, list: () => [adapter] },
      store,
      modelCatalogs: new Map<string, { at: number; models: AgentModel[] }>(),
      modelCatalogFlights: new Map<string, Promise<AgentModel[]>>(),
      modelDraftFlights: new Map<string, Promise<AgentModel[]>>(),
      saveModelCatalog(agent: string, models: AgentModel[]) {
        store.setMeta(`model_catalog:${agent}`, JSON.stringify(models))
      },
      savedModelCatalog(agent: string) {
        return savedModelCatalog.call(host, agent)
      },
      adoptIdleDraft: () => null,
      agentModels: (agent: string, force = false) => agentModels.call(host, agent, force),
    } as unknown as SessionServiceHost

    const nonEmpty = await prepareDraftModels.call(host, "k1", "idle", adapter, "/tmp", "ask")
    expect(nonEmpty!.map((m) => m.id)).toEqual(["clean-a"])
    expect(host.modelCatalogs.get("fake")?.models.map((m) => m.id)).toEqual(["clean-a"])

    // Empty prepareModels falls back to savedModelCatalog.
    prepareReply = []
    const fallback = await prepareDraftModels.call(host, "k2", "idle", adapter, "/tmp", "ask")
    expect(fallback!.map((m) => m.id)).toEqual(["clean-a"])

    // savedModelCatalog applies sanitizeSavedCatalog to reject poisoned snapshots already in SQLite.
    store.setMeta("model_catalog:fake", JSON.stringify([{ id: "poison-high", label: "Poison (High)", efforts: [] }]))
    expect(savedModelCatalog.call(host, "fake")).toEqual([])

    // agentModels(agent, true) bypasses the 60s TTL cache.
    expect((await agentModels.call(host, "fake"))?.map((m) => m.id)).toEqual(["clean-a"])
    expect(listCalls).toBe(0)
    expect((await agentModels.call(host, "fake", true))?.map((m) => m.id)).toEqual(["listed-1"])
    expect(listCalls).toBe(1)
  })

  test("noteAgentVersion upgrade clears modelCatalogs, effective-settings cache, and persisted effort_refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-version-invalidate-"))
    try {
      const store = new Store(":memory:")
      store.setMeta("effort_refused", JSON.stringify({ fake: ["m1"], other: ["keep"] }))
      let currentVersion = "1.0.0"
      let effectiveReads = 0
      let forgot = 0
      const adapter: AgentAdapter = {
        ...createFakeAdapter(),
        version: () => Promise.resolve(currentVersion),
        effectiveSettings: async () => {
          effectiveReads += 1
          return { model: `m-${effectiveReads}`, source: "config" }
        },
        effectiveConfigPaths: () => [],
        forgetDetect: () => {
          forgot += 1
        },
      }
      const host = {
        versionProbes: new Map<string, Promise<string | undefined>>(),
        agentVersions: new Map<string, string>(),
        modelCatalogs: new Map<string, { at: number; models: AgentModel[] }>([
          ["fake", { at: Date.now(), models: [{ id: "old", label: "Old", efforts: [] }] }],
        ]),
        modelCatalogFlights: new Map<string, Promise<AgentModel[]>>([
          ["fake", Promise.resolve([{ id: "stale", label: "Stale", efforts: [] }])],
        ]),
        store,
        effortRefusals: () => JSON.parse(store.getMeta("effort_refused") ?? "{}"),
        refreshAgents: async () => {},
      } as unknown as SessionServiceHost

      await effectiveDefault(adapter, dir, [])
      expect(effectiveReads).toBe(1)
      noteAgentVersion.call(host, adapter)
      await host.versionProbes.get("fake")
      await Promise.resolve()
      expect(host.agentVersions.get("fake")).toBe("1.0.0")
      expect(host.modelCatalogs.has("fake")).toBe(true)
      expect(forgot).toBe(0)

      // Upgrading version evicts modelCatalogs, flights, effective-settings cache, effort_refused, and calls forgetDetect.
      currentVersion = "2.0.0"
      noteAgentVersion.call(host, adapter)
      await host.versionProbes.get("fake")
      await Promise.resolve()
      expect(host.agentVersions.get("fake")).toBe("2.0.0")
      expect(host.modelCatalogs.has("fake")).toBe(false)
      expect(host.modelCatalogFlights.has("fake")).toBe(false)
      expect(forgot).toBe(1)
      expect(JSON.parse(store.getMeta("effort_refused") ?? "{}")).toEqual({ other: ["keep"] })
      await effectiveDefault(adapter, dir, [])
      expect(effectiveReads).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("stale in-flight agentModels(false) cannot overwrite a newer forced refresh", async () => {
    const store = new Store(":memory:")
    let releaseStale: (models: AgentModel[]) => void = () => {}
    let callCount = 0
    const adapter: AgentAdapter = {
      ...createFakeAdapter(),
      prepareModels: async () => ({ nativeId: "n", models: [] }),
      listModels: () => {
        callCount += 1
        if (callCount === 1) {
          return new Promise<AgentModel[]>((resolve) => { releaseStale = resolve })
        }
        return Promise.resolve([{ id: "fresh", label: "Fresh", efforts: [] }])
      },
    }
    const host = {
      adapters: { get: () => adapter, list: () => [adapter] },
      store,
      modelCatalogs: new Map<string, { at: number; models: AgentModel[] }>(),
      modelCatalogFlights: new Map<string, Promise<AgentModel[]>>(),
      saveModelCatalog(agent: string, models: AgentModel[]) {
        store.setMeta(`model_catalog:${agent}`, JSON.stringify(models))
      },
      savedModelCatalog(agent: string) {
        return savedModelCatalog.call(host, agent)
      },
    } as unknown as SessionServiceHost

    const staleFlight = agentModels.call(host, "fake", false)
    const freshFlight = agentModels.call(host, "fake", true)
    expect((await freshFlight)?.map((m) => m.id)).toEqual(["fresh"])
    releaseStale([{ id: "stale", label: "Stale", efforts: [] }])
    await staleFlight
    expect(host.modelCatalogs.get("fake")?.models.map((m) => m.id)).toEqual(["fresh"])
    expect(JSON.parse(store.getMeta("model_catalog:fake") ?? "[]").map((m: AgentModel) => m.id)).toEqual(["fresh"])
  })

  test("registry chains cached detect forget with the adapter's own forgetDetect", async () => {
    let detectCalls = 0
    let ownForgetCalls = 0
    const baseSpec = createFakeAdapter().spec
    const registry = createAdapterRegistry("real", {
      customConfigPath: null,
      extraManifests: [{
        spec: { ...baseSpec, id: "custom-forget-test", label: "Custom Forget", transport: "acp" },
        command: ["nonexistent-cmd-for-forget-test"],
        source: "custom",
        create: (spec) => ({
          ...createFakeAdapter(spec),
          detect: async () => {
            detectCalls += 1
            return { available: true }
          },
          forgetDetect: () => {
            ownForgetCalls += 1
          },
        }),
      }],
    })
    const adapter = registry.get("custom-forget-test")!
    await adapter.detect!()
    await adapter.detect!()
    expect(detectCalls).toBe(1)
    adapter.forgetDetect!()
    expect(ownForgetCalls).toBe(1)
    await adapter.detect!()
    expect(detectCalls).toBe(2)
  })

  test("agentModels persists catalogs for all agents, sanitizes on write, and falls back on empty/transient errors while rethrowing auth_required", async () => {
    const store = new Store(":memory:")
    let mode: "ok" | "poison" | "empty" | "transient" | "auth" = "ok"
    const adapter: AgentAdapter = {
      ...createFakeAdapter(),
      listModels: async () => {
        if (mode === "transient") throw new Error("network reset")
        if (mode === "auth") throw new AgentError("sign in", { code: "auth_required" })
        if (mode === "empty") return []
        if (mode === "poison") return [{ id: "gemini-helium-high", label: "Gemini Helium (High)", efforts: [] }]
        return [{ id: "clean-1", label: "Clean 1", efforts: ["high"] }]
      },
      sanitizeSavedCatalog: (models) => (models.some((m) => m.id === "gemini-helium-high") ? [] : models),
    }
    const host = {
      adapters: { get: () => adapter, list: () => [adapter] },
      store,
      modelCatalogs: new Map<string, { at: number; models: AgentModel[] }>(),
      modelCatalogFlights: new Map<string, Promise<AgentModel[]>>(),
      saveModelCatalog(agent: string, models: AgentModel[]) {
        return saveModelCatalog.call(host, agent, models)
      },
      savedModelCatalog(agent: string) {
        return savedModelCatalog.call(host, agent)
      },
    } as unknown as SessionServiceHost

    // Non-prepareModels adapter persists clean catalog to SQLite.
    expect((await agentModels.call(host, "fake", true))?.map((m) => m.id)).toEqual(["clean-1"])
    expect(JSON.parse(store.getMeta("model_catalog:fake") ?? "[]").map((m: AgentModel) => m.id)).toEqual(["clean-1"])

    // Write-time sanitization refuses poisoned catalogs without overwriting SQLite.
    mode = "poison"
    saveModelCatalog.call(host, "fake", [{ id: "gemini-helium-high", label: "Gemini Helium (High)", efforts: [] }])
    expect(JSON.parse(store.getMeta("model_catalog:fake") ?? "[]").map((m: AgentModel) => m.id)).toEqual(["clean-1"])

    // Empty and transient failures fall back to cached/saved catalog after clearing memory cache.
    host.modelCatalogs.clear()
    mode = "empty"
    expect((await agentModels.call(host, "fake", true))?.map((m) => m.id)).toEqual(["clean-1"])
    mode = "transient"
    expect((await agentModels.call(host, "fake", true))?.map((m) => m.id)).toEqual(["clean-1"])
    mode = "poison"
    expect((await agentModels.call(host, "fake", true))?.map((m) => m.id)).toEqual(["clean-1"])

    // Auth failures are never masked by fallback cache.
    mode = "auth"
    await expect(agentModels.call(host, "fake", true)).rejects.toMatchObject({ info: { code: "auth_required" } })

    // Authoritative empty list (e.g. opencode zero connected providers) must NOT serve stale SQLite fallback.
    adapter.emptyCatalogIsAuthoritative = true
    host.modelCatalogs.clear()
    mode = "empty"
    expect(await agentModels.call(host, "fake", true)).toEqual([])
  })
})
