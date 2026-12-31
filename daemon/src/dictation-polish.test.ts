import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { createFakeAdapter } from "./adapter/fake"
import { DictationPolishService, type FetchLike, isLocalBaseUrl, isRestrictedRemotePolishBaseUrl, normalizeBaseUrl, redactApiKey } from "./dictation-polish"
import { pairDevice, selfPair } from "./pair"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { Store } from "./store"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

describe("DictationPolish helpers", () => {
  test("isLocalBaseUrl identifies loopback hosts only", () => {
    expect(isLocalBaseUrl("http://localhost:11434/v1")).toBe(true)
    expect(isLocalBaseUrl("http://127.0.0.1:11434/v1")).toBe(true)
    expect(isLocalBaseUrl("http://[::1]:11434/v1")).toBe(true)
    expect(isLocalBaseUrl("https://api.siliconflow.cn/v1")).toBe(false)
    expect(isLocalBaseUrl("https://localhost.example.com/v1")).toBe(false)
    expect(isLocalBaseUrl("")).toBe(false)
  })

  test("normalizeBaseUrl strips trailing slash and rejects non-http protocols", () => {
    expect(normalizeBaseUrl("  https://api.openai.com/v1///  ")).toBe("https://api.openai.com/v1")
    expect(normalizeBaseUrl("   ")).toBe("")
    expect(() => normalizeBaseUrl("file:///etc/passwd")).toThrow()
    expect(() => normalizeBaseUrl("not a url")).toThrow()
  })

  test("redactApiKey masks secret leaving only recognizable edges", () => {
    expect(redactApiKey("")).toBe("")
    expect(redactApiKey("sk-1234567890a9f2")).toBe("sk-••••a9f2")
    expect(redactApiKey("abcd12")).toBe("••••")
  })
})

describe("DictationPolishService persistence and key management", () => {
  test("defaults are off, persists with 0o600 permissions, and preserves key when omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-polish-"))
    try {
      const service = new DictationPolishService({ dataDir: dir })
      expect(service.getConfig()).toEqual({
        enabled: false,
        includeProjectTerms: true,
        apiFormat: "openaiCompatible",
        baseUrl: "",
        hasApiKey: false,
        apiKeyPreview: "",
        model: "",
        isLocal: false,
      })

      const saved = await service.setConfig({
        enabled: true,
        baseUrl: "https://api.siliconflow.cn/v1/",
        apiKey: "sk-secret-key-a9f2",
        model: "Qwen/Qwen3-8B",
      })
      expect(saved).toEqual({
        enabled: true,
        includeProjectTerms: true,
        apiFormat: "openaiCompatible",
        baseUrl: "https://api.siliconflow.cn/v1",
        hasApiKey: true,
        apiKeyPreview: "sk-••••a9f2",
        model: "Qwen/Qwen3-8B",
        isLocal: false,
      })

      const fileMode = statSync(join(dir, "dictation-polish.json")).mode & 0o777
      expect(fileMode).toBe(0o600)

      // Toggling includeProjectTerms or updating model without apiKey preserves stored apiKey.
      const updated = await service.setConfig({ includeProjectTerms: false, model: "Qwen/Qwen3-32B" })
      expect(updated.hasApiKey).toBe(true)
      expect(updated.apiKeyPreview).toBe("sk-••••a9f2")
      expect(updated.includeProjectTerms).toBe(false)

      // Reload from disk verifies persistence.
      const reloaded = new DictationPolishService({ dataDir: dir })
      expect(reloaded.getConfig()).toEqual(updated)

      // Empty string still preserves; explicit clearApiKey wipes it.
      expect((await reloaded.setConfig({ apiKey: "   " })).hasApiKey).toBe(true)
      const cleared = await reloaded.setConfig({ clearApiKey: true })
      expect(cleared.hasApiKey).toBe(false)
      expect(cleared.apiKeyPreview).toBe("")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("DictationPolishService model listing and connection tests", () => {
  test("listModels handles OpenAI, Anthropic, and Ollama schemas with sorted deduplicated ids", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchMock: FetchLike = async (url, init) => {
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> })
      if (url === "https://api.siliconflow.cn/v1/models") {
        return jsonResponse({ data: [{ id: "Qwen/Qwen3-8B" }, { id: "deepseek-ai/DeepSeek-V3" }, { id: "Qwen/Qwen3-8B" }] })
      }
      if (url === "https://api.anthropic.com/v1/models") {
        return jsonResponse({ data: [{ id: "claude-haiku-4-5" }, { id: "claude-sonnet-4-5" }] })
      }
      if (url === "http://127.0.0.1:11434/v1/models") {
        return jsonResponse({ models: [{ name: "qwen3:8b" }, { name: "llama3.2:3b" }] })
      }
      return jsonResponse({}, 404)
    }

    const service = new DictationPolishService({ dataDir: null, fetchImpl: fetchMock })
    await service.setConfig({ baseUrl: "https://api.siliconflow.cn", apiKey: "sk-stored-key-9999" })

    const openai = await service.listModels({ apiFormat: "openaiCompatible", baseUrl: "https://api.siliconflow.cn/v1" })
    expect(openai).toEqual({ ok: true, models: ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen3-8B"] })
    expect(calls[0].headers.Authorization).toBe("Bearer sk-stored-key-9999")

    const anthropic = await service.listModels({ apiFormat: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "ant-key-1" })
    expect(anthropic).toEqual({ ok: true, models: ["claude-haiku-4-5", "claude-sonnet-4-5"] })
    expect(calls[1].headers["x-api-key"]).toBe("ant-key-1")
    expect(calls[1].headers["anthropic-version"]).toBe("2023-06-01")

    const local = await service.listModels({ apiFormat: "openaiCompatible", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "" })
    expect(local).toEqual({ ok: true, models: ["llama3.2:3b", "qwen3:8b"] })
  })

  test("testConnection maps HTTP errors, retries without enable_thinking on 400, and supports localhost without key", async () => {
    const sentBodies: Array<Record<string, unknown>> = []
    let mode: "ok" | "retry-thinking" | "401" | "402" | "404" | "429" | "timeout" | "network" = "ok"
    const fetchMock: FetchLike = async (_url, init) => {
      if (init?.body) sentBodies.push(JSON.parse(String(init.body)))
      if (mode === "retry-thinking") {
        if (sentBodies.at(-1)?.enable_thinking === false) {
          return jsonResponse({ error: { message: "unrecognized parameter: enable_thinking" } }, 400)
        }
        return jsonResponse({ choices: [{ message: { content: "hello world" } }] })
      }
      if (mode === "401") return jsonResponse({ error: { message: "bad key" } }, 401)
      if (mode === "402") return jsonResponse({ error: { message: "insufficient funds" } }, 402)
      if (mode === "404") return jsonResponse({ error: { message: "model not found" } }, 404)
      if (mode === "429") return jsonResponse({ error: { message: "rate limit" } }, 429)
      if (mode === "timeout") {
        const err = new Error("The operation timed out")
        err.name = "TimeoutError"
        throw err
      }
      if (mode === "network") throw new Error("connect ECONNREFUSED 127.0.0.1:11434")
      return jsonResponse({ choices: [{ message: { content: "hello world" } }] })
    }

    const service = new DictationPolishService({ dataDir: null, fetchImpl: fetchMock })

    const missing = await service.testConnection({ baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" })
    expect(missing).toEqual({ ok: false, isLocal: false, errorCode: "missing_config" })

    const localOk = await service.testConnection({
      apiFormat: "openaiCompatible",
      baseUrl: "http://localhost:11434/v1",
      model: "qwen3:8b",
    })
    expect(localOk.ok).toBe(true)
    expect(localOk.isLocal).toBe(true)
    expect(sentBodies.at(-1)?.enable_thinking).toBe(false)

    mode = "retry-thinking"
    sentBodies.length = 0
    const retryOk = await service.testConnection({
      apiFormat: "openaiCompatible",
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "sk-test-1234",
      model: "Qwen/Qwen3-8B",
    })
    expect(retryOk.ok).toBe(true)
    expect(sentBodies).toHaveLength(2)
    expect(sentBodies[0].enable_thinking).toBe(false)
    expect(sentBodies[1].enable_thinking).toBeUndefined()

    for (const [m, expected] of [
      ["401", "auth_failed"],
      ["402", "insufficient_balance"],
      ["404", "model_not_found"],
      ["429", "rate_limited"],
      ["timeout", "timeout"],
      ["network", "unreachable"],
    ] as const) {
      mode = m
      const res = await service.testConnection({
        apiFormat: "openaiCompatible",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-1234",
        model: "gpt-4o-mini",
      })
      expect(res.ok).toBe(false)
      expect(res.errorCode).toBe(expected)
    }
  })
})

describe("DictationPolishService polish execution and safety guards", () => {
  test("skips when disabled or trivial, respects includeProjectTerms, strips wrappers, and rejects runaway output", async () => {
    let nextReply = "把 ChatDockController 的 safeArea 改一下。"
    let lastUserPrompt = ""
    let failMode: "none" | "timeout" = "none"

    const fetchMock: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ role?: string; content?: string }> }
      const userMsg = body.messages?.find((m) => m.role === "user")
      lastUserPrompt = userMsg?.content ?? ""
      if (failMode === "timeout") {
        const err = new Error("Aborted")
        err.name = "TimeoutError"
        throw err
      }
      return jsonResponse({ content: [{ type: "text", text: nextReply }] })
    }

    const service = new DictationPolishService({ dataDir: null, fetchImpl: fetchMock })

    expect(await service.polish({ text: "把 chat dock controller 改一下" })).toEqual({
      ok: true,
      text: "把 chat dock controller 改一下",
      changed: false,
      skipped: true,
    })

    await service.setConfig({
      enabled: true,
      includeProjectTerms: true,
      apiFormat: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKey: "ant-test-key-1234",
      model: "claude-haiku-4-5",
    })

    expect(await service.polish({ text: "嗯。" })).toEqual({
      ok: true,
      text: "嗯。",
      changed: false,
      skipped: true,
    })

    nextReply = "<transcript>\n```text\n把 ChatDockController 的 safeArea 改一下。\n```\n</transcript>"
    const polished = await service.polish({
      text: "把 chat dock controller 的 safe area 改一下",
      terms: ["ChatDockController", "safeArea", "ChatDockController", ""],
      locale: "zh-Hans",
    })
    expect(polished.ok).toBe(true)
    expect(polished.changed).toBe(true)
    expect(polished.text).toBe("把 ChatDockController 的 safeArea 改一下。")
    expect(lastUserPrompt).toContain("<project_terms>\nChatDockController, safeArea\n</project_terms>")

    await service.setConfig({ includeProjectTerms: false })
    nextReply = "把 ChatDockController 的 safeArea 改一下。"
    await service.polish({ text: "把 chat dock controller 的 safe area 改一下", terms: ["ChatDockController"] })
    expect(lastUserPrompt).not.toContain("<project_terms>")

    // Runaway conversational answer gets rejected and original text is kept.
    nextReply = "Sure! Here is a detailed 500 character explanation ".repeat(12)
    const rejected = await service.polish({ text: "把 chat dock controller 改一下" })
    expect(rejected.ok).toBe(false)
    expect(rejected.errorCode).toBe("invalid_response")
    expect(rejected.text).toBe("把 chat dock controller 改一下")

    // Timeout preserves original text safely.
    failMode = "timeout"
    const timedOut = await service.polish({ text: "把 chat dock controller 改一下" })
    expect(timedOut.ok).toBe(false)
    expect(timedOut.errorCode).toBe("timeout")
    expect(timedOut.text).toBe("把 chat dock controller 改一下")
  })
})

describe("SessionService dictation.polish.* RPCs", () => {
  test("wires get/set/models/test/run and broadcasts dictation.polish.changed", async () => {
    const events: Frame[] = []
    const fetchMock: FetchLike = async (url) => {
      if (url.endsWith("/models")) {
        return jsonResponse({ data: [{ id: "Qwen/Qwen3-8B" }] })
      }
      return jsonResponse({ choices: [{ message: { content: "打开 ChatDockController" } }] })
    }

    const service = new SessionService(new Store(":memory:"), createFakeAdapter(), (frame) => events.push(frame), {
      dictationPolishDir: null,
      dictationPolishFetch: fetchMock,
    })

    const initial = await service.invoke("dictation.polish.get", {}, "1")
    expect((initial.result as { config: { enabled: boolean } }).config.enabled).toBe(false)

    const setRes = await service.invoke(
      "dictation.polish.set",
      {
        enabled: true,
        apiFormat: "openaiCompatible",
        baseUrl: "https://api.siliconflow.cn/v1",
        apiKey: "sk-rpc-test-5678",
        model: "Qwen/Qwen3-8B",
      },
      "2",
    )
    expect((setRes.result as { config: { apiKeyPreview: string } }).config.apiKeyPreview).toBe("sk-••••5678")
    expect(events.some((f) => f.name === "dictation.polish.changed")).toBe(true)

    const modelsRes = await service.invoke("dictation.polish.models", {}, "3")
    expect(modelsRes.result).toEqual({ ok: true, models: ["Qwen/Qwen3-8B"] })

    const testRes = await service.invoke("dictation.polish.test", {}, "4")
    expect((testRes.result as { ok: boolean }).ok).toBe(true)

    const runRes = await service.invoke(
      "dictation.polish.run",
      { text: "打开 chat dock controller", terms: ["ChatDockController"] },
      "5",
    )
    expect((runRes.result as { ok: boolean; text: string; changed: boolean }).ok).toBe(true)
    expect((runRes.result as { text: string }).text).toBe("打开 ChatDockController")
  })
})

test("provider credentials follow their origin through probes and saved changes", async () => {
  const requests: Array<[string, string | null]> = []
  const service = new DictationPolishService({ dataDir: null, fetchImpl: async (url, init) => {
    requests.push([String(url), new Headers(init?.headers).get("Authorization")])
    return jsonResponse({ data: [] })
  } })
  await service.setConfig({ baseUrl: "https://a.example/v1", apiKey: "key-A", model: "model" })
  await service.listModels({ baseUrl: "https://a.example/v2" })
  expect((await service.listModels({ baseUrl: "https://b.example/v1" })).errorCode).toBe("missing_config")
  expect((await service.testConnection({ baseUrl: "https://b.example/v1" })).errorCode).toBe("missing_config")
  await service.listModels({ baseUrl: "https://b.example/v1", apiKey: "key-B" })
  expect(requests).toEqual([["https://a.example/v2/models", "Bearer key-A"], ["https://b.example/v1/models", "Bearer key-B"]])
  expect((await service.setConfig({ baseUrl: "https://b.example/v1" })).hasApiKey).toBe(false)
  for (const url of ["http://b.example", "https://b.example/?a", "https://b.example/#x"]) {
    await expect(service.setConfig({ baseUrl: url })).rejects.toThrow()
  }
})

test("a failed settings write preserves the active configuration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-polish-"))
  try {
    const service = new DictationPolishService({ dataDir: dir })
    await service.setConfig({ model: "old" })
    rmSync(join(dir, "dictation-polish.json"))
    mkdirSync(join(dir, "dictation-polish.json"))
    await expect(service.setConfig({ model: "new" })).rejects.toThrow()
    expect(service.getConfig().model).toBe("old")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("both providers keep the original when the completion reaches its token limit", async () => {
  for (const apiFormat of ["anthropic", "openaiCompatible"] as const) {
    const response = apiFormat === "anthropic"
      ? { stop_reason: "max_tokens", content: [{ type: "text", text: "Hello world" }] }
      : { choices: [{ finish_reason: "length", message: { content: "Hello world" } }] }
    const service = new DictationPolishService({ dataDir: null, fetchImpl: async () => jsonResponse(response) })
    await service.setConfig({ apiFormat, baseUrl: "http://localhost", enabled: true, model: "model" })
    expect(await service.polish({ text: "Hello world again" })).toMatchObject({ ok: false, text: "Hello world again" })
  }
})

test("oversized model responses cancel the remaining stream", async () => {
  let cancelled = false
  const service = new DictationPolishService({ dataDir: null, fetchImpl: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024)) },
    pull(controller) { controller.close() },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })) })
  expect(await service.listModels({ baseUrl: "http://localhost" })).toMatchObject({ ok: false, errorCode: "invalid_response" })
  expect(cancelled).toBe(true)
})

test("loopback providers on different ports receive only their own credential", async () => {
  const sent = [[], []] as string[][]
  const servers = sent.map((requests) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests.push(request.headers.get("authorization") ?? "")
    return jsonResponse({ data: [], choices: [{ message: { content: "ok" } }] })
  } }))
  try {
    const service = new DictationPolishService({ dataDir: null })
    const [a, b] = servers.map((server) => server.url.href)
    await service.setConfig({ baseUrl: a, model: "local", apiKey: "A" })
    await service.listModels()
    await service.listModels({ baseUrl: b })
    await service.testConnection({ baseUrl: b })
    await service.setConfig({ baseUrl: b, apiKey: "B" })
    await service.testConnection()
    await service.listModels({ baseUrl: a })
    expect(sent).toEqual([["Bearer A", ""], ["", "", "Bearer B"]])
  } finally {
    for (const server of servers) server.stop(true)
  }
})

test("blocks self/sensitive loopback ports, redacts upstream error bodies, and gates remote private endpoints", async () => {
  const service = new DictationPolishService({
    dataDir: null,
    selfPorts: new Set([7749]),
    fetchImpl: async () => new Response("secret internal banner", { status: 500 }),
  })
  await expect(service.setConfig({ baseUrl: "http://127.0.0.1:7749/v1" })).rejects.toThrow(/rudderd/)
  await expect(service.setConfig({ baseUrl: "http://localhost.:7749/v1" })).rejects.toThrow(/rudderd/)
  await expect(service.setConfig({ baseUrl: "http://[::ffff:127.0.0.1]:7749/v1" })).rejects.toThrow(/rudderd/)
  await expect(service.listModels({ baseUrl: "http://127.0.0.1:6379/v1" })).rejects.toThrow(/restricted local port/)
  await expect(service.testConnection({ baseUrl: "http://127.0.0.1:9222/v1", model: "m" })).rejects.toThrow(/restricted local port/)

  const failed = await service.listModels({ baseUrl: "http://127.0.0.1:11434/v1" })
  expect(failed.ok).toBe(false)
  expect(failed.detail).toBeUndefined()

  expect(isLocalBaseUrl("http://localhost.:7749/v1")).toBe(true)
  expect(isLocalBaseUrl("http://[::ffff:127.0.0.1]:7749/v1")).toBe(true)
  expect(isRestrictedRemotePolishBaseUrl("http://localhost.:7749/v1")).toBe(true)
  expect(isRestrictedRemotePolishBaseUrl("http://[::ffff:127.0.0.1]:7749/v1")).toBe(true)
  expect(isRestrictedRemotePolishBaseUrl("http://[::ffff:192.168.1.5]/v1")).toBe(true)
  expect(isRestrictedRemotePolishBaseUrl("http://127.0.0.1:11434/v1")).toBe(false)
  expect(isRestrictedRemotePolishBaseUrl("http://127.0.0.1:1234/v1")).toBe(false)
  expect(isRestrictedRemotePolishBaseUrl("http://127.0.0.1:8080/v1")).toBe(true)
  expect(isRestrictedRemotePolishBaseUrl("https://192.168.1.5/v1")).toBe(true)
  expect(isRestrictedRemotePolishBaseUrl("https://100.64.0.1/v1")).toBe(true)
  expect(isRestrictedRemotePolishBaseUrl("https://api.openai.com/v1")).toBe(false)

  const store = new Store(":memory:")
  const phone = pairDevice(store, "iPhone")
  const mac = selfPair(store, "Mac")
  const rpc = new SessionService(store, createFakeAdapter(), () => {}, {
    dictationPolishDir: null,
    dictationPolishFetch: async () => jsonResponse({ data: [] }),
    previewSelfPorts: new Set([7749]),
  })
  const deniedSet = await rpc.invoke("dictation.polish.set", { baseUrl: "https://192.168.1.10/v1" }, "p1", { deviceKey: phone.sessionKey })
  expect(deniedSet).toMatchObject({ type: "error", error: { code: "forbidden" } })
  const deniedModels = await rpc.invoke("dictation.polish.models", { baseUrl: "http://127.0.0.1:8080/v1" }, "p2", { deviceKey: phone.sessionKey })
  expect(deniedModels).toMatchObject({ type: "error", error: { code: "forbidden" } })
  const deniedTest = await rpc.invoke("dictation.polish.test", { baseUrl: "http://127.0.0.1:8080/v1", model: "m" }, "p3", { deviceKey: phone.sessionKey })
  expect(deniedTest).toMatchObject({ type: "error", error: { code: "forbidden" } })

  const allowedMac = await rpc.invoke("dictation.polish.models", { baseUrl: "http://127.0.0.1:8080/v1" }, "m1", { deviceKey: mac.sessionKey })
  expect(allowedMac.type).toBe("result")
  const allowedPhoneOllama = await rpc.invoke("dictation.polish.models", { baseUrl: "http://127.0.0.1:11434/v1" }, "p4", { deviceKey: phone.sessionKey })
  expect(allowedPhoneOllama.type).toBe("result")
})
