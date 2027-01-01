import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAdapterRegistry } from "./adapter"
import { takeBinaryPayload } from "./binary-frame"
import { pairDevice, selfPair } from "./pair"
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_TOTAL_BYTES,
  PreviewService,
  detectLocalhostUrls,
  isContainerForwarderProcess,
  isKnownNonWebProcess,
  isSensitiveLoopbackPort,
  isSystemOrGlobalDaemonProvenance,
  parseLsofCwdOutput,
  parseLsofListeningEntries,
  parseLsofListeningPorts,
  parseNetstatListeningPorts,
  parsePsArgsOutput,
  validatePreviewTarget,
} from "./preview"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import type { handleEvent } from "./session/turn-orchestrator"
import { Store } from "./store"

describe("v262 localhost preview detection & validation", () => {
  test("detects loopback URLs, infers framework, and skips daemon self-port and non-loopback hosts", () => {
    const sample = [
      "Started Vite dev server at http://localhost:5173/login",
      "Also serving http://127.0.0.1:3000/api and http://[::1]:4321/",
      "Internal daemon http://localhost:7749/health should be ignored",
      "External site https://example.com:8080/home should be ignored",
    ].join("\n")

    const found = detectLocalhostUrls(sample, new Set([7749]))
    expect(found.map((item) => [item.port, item.path, item.framework])).toEqual([
      [5173, "/login", "Vite"],
      [3000, "/api", "Next.js"],
      [4321, "/", "Astro"],
    ])
    expect(found[0]?.displayURL).toBe("localhost:5173/login")
  })

  test("rejects SSRF hosts, self-connect ports, invalid ports, and CRLF paths", () => {
    const selfPorts = new Set([7749])
    expect(() => validatePreviewTarget({ host: "192.168.1.10", port: 5173 }, selfPorts)).toThrow(/loopback/)
    expect(() => validatePreviewTarget({ host: "169.254.169.254", port: 80 }, selfPorts)).toThrow(/loopback/)
    expect(() => validatePreviewTarget({ host: "example.com", port: 5173 }, selfPorts)).toThrow(/loopback/)
    expect(() => validatePreviewTarget({ host: "127.0.0.1", port: 7749 }, selfPorts)).toThrow(/rudderd port/)
    expect(() => validatePreviewTarget({ host: "localhost", port: 0 }, selfPorts)).toThrow(/out of range/)
    expect(() => validatePreviewTarget({ host: "localhost", port: 5173, path: "/bad\r\nheader" }, selfPorts)).toThrow(/invalid preview path/)
    expect(() => validatePreviewTarget({ host: "localhost", port: 5173, path: "/\\evil.example" }, selfPorts)).toThrow(/invalid preview path/)

    const valid = validatePreviewTarget({ host: "localhost", port: 5173, path: "/login" }, selfPorts)
    expect(valid.upstreamURL).toBe("http://127.0.0.1:5173/login")
    expect(validatePreviewTarget({ host: "::1", port: 5173, path: "/app" }, selfPorts).upstreamURL).toBe("http://[::1]:5173/app")
    expect(validatePreviewTarget({ host: "[::1]", port: 5173, path: "/app" }, selfPorts).upstreamURL).toBe("http://[::1]:5173/app")
  })

  test("parses lsof and netstat LISTEN lines cleanly", () => {
    const sample = [
      "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME",
      "node    111 dev  22u IPv6 0x1 0t0 TCP *:5173 (LISTEN)",
      "python3 222 dev   5u IPv4 0x2 0t0 TCP 127.0.0.1:3000 (LISTEN)",
    ].join("\n")
    const parsed = parseLsofListeningPorts(sample)
    expect(parsed.get(5173)).toBe("node")
    expect(parsed.get(3000)).toBe("python3")

    const netstat = [
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4200",
      "  TCP    [::1]:3000             [::]:0                 LISTENING       5100",
    ].join("\n")
    const winParsed = parseNetstatListeningPorts(netstat)
    expect(winParsed.get(5173)).toBe("PID 4200")
    expect(winParsed.get(3000)).toBe("PID 5100")
  })
})

describe("v262 PreviewService loopback proxy & 1 MiB backpressure cap", () => {
  let server: ReturnType<typeof Bun.serve>
  let port = 0

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/hello") {
          return new Response("<h1>Hello Preview</h1>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          })
        }
        if (url.pathname === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: `http://localhost:${port}/hello` },
          })
        }
        if (url.pathname === "/redirect-external") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/steal" },
          })
        }
        if (url.pathname === "/redirect-proto-rel") {
          return new Response(null, {
            status: 302,
            headers: { location: "//evil.example/steal" },
          })
        }
        if (url.pathname === "/redirect-self") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:7749/health" },
          })
        }
        if (url.pathname === "/redirect-unshared") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:19999/secret" },
          })
        }
        if (url.pathname === "/redirect-sensitive") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:8787/api/config" },
          })
        }
        if (url.pathname === "/redirect-rel") {
          return new Response(null, {
            status: 302,
            headers: { location: "login" },
          })
        }
        if (url.pathname === "/redirect-backslash") {
          return new Response(null, {
            status: 302,
            headers: { location: "/\\evil.example/steal" },
          })
        }
        if (url.pathname === "/huge") {
          return new Response(new Uint8Array(PREVIEW_MAX_BYTES + 2048).fill(0x41), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          })
        }
        if (url.pathname === "/boundary-zero") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(PREVIEW_MAX_BYTES).fill(0x42))
              controller.enqueue(new Uint8Array(0))
              controller.enqueue(new Uint8Array([0x43]))
              controller.close()
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          })
        }
        return new Response("not found", { status: 404 })
      },
    })
    port = server.port!
  })

  afterAll(() => {
    server.stop(true)
  })

  test("round-trips 200, preserves 302 Location, caps >1 MiB at exactly 1 MiB, and enforces sharing/toggles", async () => {
    const store = new Store(":memory:")
    const frames: Frame[] = []
    let machineUpserts = 0
    const service = new PreviewService(store, (frame) => frames.push(frame), {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map([[port, "bun"]]),
      emitMachineUpsert: () => { machineUpserts += 1 },
    })

    // Unshared listening port is rejected until detected in chat or explicitly allowed
    await expect(service.fetch({ port, path: "/hello" })).rejects.toMatchObject({ code: "preview_port_disabled" })

    // Detect port in chat output so it becomes shared
    service.noteSessionOutput("s1", `Dev server ready at http://localhost:${port}/hello`)

    // Normal 200 via binary payload
    const ok = await service.fetch({ port, path: "/hello", preferBinary: true })
    expect(ok.status).toBe(200)
    expect(ok.truncated).toBe(false)
    expect(ok.binary).toBe(true)
    const okBytes = takeBinaryPayload(ok)
    expect(okBytes && Buffer.from(okBytes).toString("utf8")).toBe("<h1>Hello Preview</h1>")

    // Redirect stays manual so client rewrites loopback Location, while non-loopback/self redirects are stripped
    const redir = await service.fetch({ port, path: "/redirect", preferBinary: false })
    expect(redir.status).toBe(302)
    expect(redir.headers.location).toBe(`http://localhost:${port}/hello`)
    const extRedir = await service.fetch({ port, path: "/redirect-external", preferBinary: false })
    expect(extRedir.headers.location).toBeUndefined()
    const protoRelRedir = await service.fetch({ port, path: "/redirect-proto-rel", preferBinary: false })
    expect(protoRelRedir.headers.location).toBeUndefined()
    const selfRedir = await service.fetch({ port, path: "/redirect-self", preferBinary: false })
    expect(selfRedir.headers.location).toBeUndefined()
    const unsharedRedir = await service.fetch({ port, path: "/redirect-unshared", preferBinary: false })
    expect(unsharedRedir.headers.location).toBeUndefined()
    const sensitiveRedir = await service.fetch({ port, path: "/redirect-sensitive", preferBinary: false })
    expect(sensitiveRedir.headers.location).toBeUndefined()
    const relRedir = await service.fetch({ port, path: "/redirect-rel", preferBinary: false })
    expect(relRedir.headers.location).toBe("login")
    const backslashRedir = await service.fetch({ port, path: "/redirect-backslash", preferBinary: false })
    expect(backslashRedir.headers.location).toBeUndefined()

    // >1 MiB stream truncated cleanly at exactly PREVIEW_MAX_BYTES
    const huge = await service.fetch({ port, path: "/huge", preferBinary: true })
    expect(huge.status).toBe(200)
    expect(huge.truncated).toBe(true)
    expect(huge.bytes).toBe(PREVIEW_MAX_BYTES)
    expect(takeBinaryPayload(huge)?.byteLength).toBe(PREVIEW_MAX_BYTES)

    // 0-byte chunk at exact 1 MiB boundary still detects following data as truncated
    const boundary = await service.fetch({ port, path: "/boundary-zero", preferBinary: true })
    expect(boundary.truncated).toBe(true)
    expect(boundary.bytes).toBe(PREVIEW_MAX_BYTES)

    // Port disabled blocks fetch
    await service.setConfig({ port, shared: false })
    await expect(service.fetch({ port, path: "/hello" })).rejects.toMatchObject({ code: "preview_port_disabled" })

    // Push re-enables port and broadcasts preview.push
    const pushed = await service.pushToPhones({ sessionId: "s1", port, path: "/hello", label: "Vite" })
    expect(pushed.ok).toBe(true)
    expect(frames.some((f) => f.type === "event" && f.name === "preview.push")).toBe(true)

    // Global disable blocks fetch & pushToPhones & emits machine.upsert
    await service.setConfig({ enabled: false })
    expect(machineUpserts).toBe(1)
    await expect(service.fetch({ port, path: "/hello" })).rejects.toMatchObject({ code: "preview_disabled" })
    await expect(service.pushToPhones({ port, path: "/hello" })).rejects.toMatchObject({ code: "preview_disabled" })

    // Re-enable and verify unreachable port returns preview_unreachable
    await service.setConfig({ enabled: true })
    const closedPort = server.port! === 59991 ? 59992 : 59991
    await service.setConfig({ port: closedPort, shared: true })
    await expect(service.fetch({ port: closedPort, path: "/" })).rejects.toMatchObject({ code: "preview_unreachable" })

    // forgetSession drops detected port entry
    service.forgetSession("s1")
    await service.setConfig({ port, shared: false })
    await expect(service.fetch({ port, path: "/hello" })).rejects.toMatchObject({ code: "preview_port_disabled" })
  })

  test("sensitive loopback ports are never auto-shared from chat output unless explicitly allowed", async () => {
    const store = new Store(":memory:")
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map([[8787, "python3"], [6379, "redis-server"], [80, "httpd"]]),
    })
    service.noteSessionOutput("s1", "http://127.0.0.1:8787/ http://127.0.0.1:6379/ http://localhost:80/")
    const listed = await service.listPorts()
    expect(listed.ports.find((p) => p.port === 8787)?.shared).toBe(false)
    expect(listed.ports.find((p) => p.port === 6379)).toBeUndefined()
    expect(listed.ports.find((p) => p.port === 80)?.shared).toBe(false)
    await expect(service.fetch({ port: 8787, path: "/" })).rejects.toMatchObject({ code: "preview_port_disabled" })
    await expect(service.fetch({ port: 6379, path: "/" })).rejects.toMatchObject({ code: "preview_port_disabled" })
    await expect(service.fetch({ port: 80, path: "/" })).rejects.toMatchObject({ code: "preview_port_disabled" })

    // Explicit manual allow from Mac settings still works
    await service.setConfig({ port: 8787, shared: true })
    const afterAllow = await service.listPorts()
    expect(afterAllow.ports.find((p) => p.port === 8787)?.shared).toBe(true)
  })

  test("falls back from 127.0.0.1 to [::1] for localhost on ECONNREFUSED", async () => {
    const store = new Store(":memory:")
    const urls: string[] = []
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map(),
      fetchImpl: (async (url: string | URL | Request) => {
        const s = String(url)
        urls.push(s)
        if (s.startsWith("http://127.0.0.1:")) {
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5173"), { code: "ECONNREFUSED" })
        }
        return new Response("ipv6 ok", { status: 200 })
      }) as typeof fetch,
    })
    await service.setConfig({ port: 5173, shared: true })
    const res = await service.fetch({ host: "localhost", port: 5173, path: "/" })
    expect(res.status).toBe(200)
    expect(urls).toEqual(["http://127.0.0.1:5173/", "http://[::1]:5173/"])
    expect(Buffer.from(res.data!, "base64").toString("utf8")).toBe("ipv6 ok")
  })

  test("remote phone gets forbidden on preview.config.set and preview.push; local mac succeeds", async () => {
    const store = new Store(":memory:")
    const phone = pairDevice(store, "iPhone")
    const mac = selfPair(store, "Mac")
    const sessions = new SessionService(store, createAdapterRegistry(), () => {}, { previewSelfPorts: new Set([7749]) })

    const phoneSet = await sessions.invoke("preview.config.set", { enabled: false }, "r1", { deviceKey: phone.sessionKey })
    expect(phoneSet).toMatchObject({ type: "error", error: { code: "forbidden" } })

    const phonePush = await sessions.invoke("preview.push", { port: 5173 }, "r2", { deviceKey: phone.sessionKey })
    expect(phonePush).toMatchObject({ type: "error", error: { code: "forbidden" } })

    const macSet = await sessions.invoke("preview.config.set", { port: 5173, shared: true }, "r3", { deviceKey: mac.sessionKey })
    expect(macSet.type).toBe("result")

    const macPush = await sessions.invoke("preview.push", { port: 5173, path: "/" }, "r4", { deviceKey: mac.sessionKey })
    expect(macPush.type).toBe("result")
  })
})

describe("v262 rework: live HTML probe, restart recovery, chunking, Origin/Referer & multi Set-Cookie", () => {
  let htmlServer: ReturnType<typeof Bun.serve>
  let jsonServer: ReturnType<typeof Bun.serve>
  let authServer: ReturnType<typeof Bun.serve>
  let htmlPort = 0
  let jsonPort = 0
  let authPort = 0
  let lastEchoHeaders: Record<string, string> = {}

  beforeAll(() => {
    htmlServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/app") {
          return new Response("<!doctype html><html><head><title>Vite Demo App</title></head><body>ok</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          })
        }
        if (url.pathname === "/echo") {
          lastEchoHeaders = {
            origin: req.headers.get("origin") ?? "",
            referer: req.headers.get("referer") ?? "",
            host: req.headers.get("host") ?? "",
          }
          const headers = new Headers({ "content-type": "application/json" })
          headers.append("set-cookie", "a=1; Path=/; HttpOnly")
          headers.append("set-cookie", "b=2; Path=/; SameSite=Lax")
          return new Response(JSON.stringify(lastEchoHeaders), { status: 200, headers })
        }
        if (url.pathname === "/bundle.js") {
          const size = 2 * PREVIEW_CHUNK_BYTES + 512 * 1024
          const buf = new Uint8Array(size)
          for (let i = 0; i < size; i += 1) buf[i] = i % 251
          return new Response(buf, {
            status: 200,
            headers: { "content-type": "application/javascript; charset=utf-8" },
          })
        }
        if (url.pathname === "/too-big") {
          return new Response(new Uint8Array(PREVIEW_MAX_TOTAL_BYTES + 1024).fill(0x5a), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          })
        }
        return new Response("<!doctype html><html><title>Home</title><body>hi</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })
      },
    })
    jsonServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ proxies: {} }, { status: 200 })
      },
    })
    authServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("unauthorized", { status: 401 })
      },
    })
    htmlPort = htmlServer.port!
    jsonPort = jsonServer.port!
    authPort = authServer.port!
  })

  afterAll(() => {
    htmlServer.stop(true)
    jsonServer.stop(true)
    authServer.stop(true)
  })

  test("preserves https scheme and flags Clash/proxy ports as sensitive", () => {
    expect(isSensitiveLoopbackPort(9090)).toBe(true)
    expect(isSensitiveLoopbackPort(7890)).toBe(true)
    expect(isSensitiveLoopbackPort(7897)).toBe(true)
    expect(isSensitiveLoopbackPort(10808)).toBe(true)
    const found = detectLocalhostUrls("https://localhost:5174/dashboard", new Set([7749]))
    expect(found[0]?.scheme).toBe("https")
    expect(found[0]?.port).toBe(5174)
    expect(validatePreviewTarget({ scheme: "https", port: 5174, path: "/dashboard" }, new Set([7749])).upstreamURL)
      .toBe("https://127.0.0.1:5174/dashboard")
  })

  test("verifies live HTML only, rejects JSON/401/unlisted ports, recovers after restart, and respects dismiss", async () => {
    const store = new Store(":memory:")
    const session = store.createSession({ title: "preview test", agent: "claude", cwd: "/tmp" })
    const deadPort = 59987
    store.insertMessage({
      id: "m1",
      session_id: session.id,
      kind: "text",
      role: "assistant",
      text: `http://localhost:${htmlPort}/app http://localhost:${jsonPort}/api http://localhost:${authPort}/providers/proxies http://localhost:${deadPort}/`,
      payload: null,
      created_at: Date.now(),
    })

    // Fresh PreviewService simulates rudderd restart (empty detectedByPort map).
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map([
        [htmlPort, "vite"],
        [jsonPort, "mihomo"],
        [authPort, "clash"],
      ]),
    })
    const result = await service.listSessionTargets(session.id)
    expect(result.enabled).toBe(true)
    expect(result.targets.length).toBe(1)
    expect(result.targets[0]?.port).toBe(htmlPort)
    // Unapproved auto-detected ports probe only "/" so agent output cannot trigger arbitrary GET paths (1E-1).
    expect(result.targets[0]?.title).toBe("Home")
    expect(result.targets[0]?.verified).toBe(true)

    // After restart recovery, preview.fetch succeeds without manual re-detection.
    const fetched = await service.fetch({ port: htmlPort, path: "/app", preferBinary: true })
    expect(fetched.status).toBe(200)
    expect(Buffer.from(takeBinaryPayload(fetched) ?? new Uint8Array()).toString("utf8")).toContain("Vite Demo App")

    // Dismiss hides target for that session until re-shared.
    service.dismissSessionTarget(session.id, htmlPort)
    const afterDismiss = await service.listSessionTargets(session.id)
    expect(afterDismiss.targets).toEqual([])

    await service.pushToPhones({ sessionId: session.id, port: htmlPort, path: "/app", label: "Vite" })
    const afterPush = await service.listSessionTargets(session.id)
    expect(afterPush.targets.length).toBe(1)
    expect(afterPush.targets[0]?.title).toBe("Vite Demo App")
    service.dispose()
  })

  test("rewrites Origin/Referer, preserves multiple Set-Cookie headers, chunks >1 MiB, and enforces ownerKey", async () => {
    const store = new Store(":memory:")
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map([[htmlPort, "vite"]]),
    })
    await service.setConfig({ port: htmlPort, shared: true })

    // Origin/Referer rewriting & multi Set-Cookie
    const echo = await service.fetch({
      port: htmlPort,
      path: "/echo",
      headers: {
        origin: `http://p${htmlPort}.preview.rudder.local`,
        referer: `http://p${htmlPort}.preview.rudder.local/app?tab=1`,
      },
      allowChunked: true,
      ownerKey: "dev-a",
      preferBinary: true,
    })
    expect(echo.status).toBe(200)
    expect(echo.hasMore).toBe(false)
    expect(echo.setCookies).toEqual(["a=1; Path=/; HttpOnly", "b=2; Path=/; SameSite=Lax"])
    expect(echo.headers["set-cookie"]).toBeUndefined()
    expect(lastEchoHeaders.origin).toBe(`http://localhost:${htmlPort}`)
    expect(lastEchoHeaders.referer).toBe(`http://localhost:${htmlPort}/app?tab=1`)
    expect(lastEchoHeaders.host).toBe(`localhost:${htmlPort}`)

    // Chunked transfer of 2.5 MiB JS bundle
    const first = await service.fetch({
      port: htmlPort,
      path: "/bundle.js",
      allowChunked: true,
      ownerKey: "dev-a",
      preferBinary: true,
    })
    expect(first.status).toBe(200)
    expect(first.truncated).toBe(false)
    expect(first.hasMore).toBe(true)
    expect(first.streamId).toBeTruthy()
    const total = first.totalBytes!
    expect(total).toBe(2 * PREVIEW_CHUNK_BYTES + 512 * 1024)

    // Cross-device ownerKey hijack is blocked.
    expect(() => service.fetchChunk({
      streamId: first.streamId!,
      offset: PREVIEW_CHUNK_BYTES,
      ownerKey: "dev-b",
    })).toThrow(/another device/)

    const assembled = new Uint8Array(total)
    const firstBytes = takeBinaryPayload(first)!
    assembled.set(firstBytes, 0)
    let offset = firstBytes.byteLength
    let hasMore = first.hasMore!
    while (hasMore) {
      const next = service.fetchChunk({
        streamId: first.streamId!,
        offset,
        ownerKey: "dev-a",
        preferBinary: true,
      })
      const chunkBytes = takeBinaryPayload(next)!
      assembled.set(chunkBytes, offset)
      offset += chunkBytes.byteLength
      hasMore = next.hasMore
    }
    expect(offset).toBe(total)
    expect(assembled[0]).toBe(0)
    expect(assembled[PREVIEW_CHUNK_BYTES]).toBe(PREVIEW_CHUNK_BYTES % 251)
    expect(assembled[total - 1]).toBe((total - 1) % 251)

    // Spool cleaned immediately upon completion.
    expect(() => service.fetchChunk({
      streamId: first.streamId!,
      offset: 0,
      ownerKey: "dev-a",
    })).toThrow(/expired or not found/)

    // >16 MiB rejects cleanly with preview_too_large instead of truncating 200 OK.
    await expect(service.fetch({
      port: htmlPort,
      path: "/too-big",
      allowChunked: true,
      ownerKey: "dev-a",
    })).rejects.toMatchObject({ code: "preview_too_large" })
    service.dispose()
  })

  test("omitted host defaults to localhost so IPv6-only servers fall back to [::1]", async () => {
    const store = new Store(":memory:")
    const urls: string[] = []
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map(),
      fetchImpl: (async (url: string | URL | Request) => {
        const s = String(url)
        urls.push(s)
        if (s.startsWith("http://127.0.0.1:")) {
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5173"), { code: "ECONNREFUSED" })
        }
        return new Response("v6 fallback", { status: 200 })
      }) as typeof fetch,
    })
    await service.setConfig({ port: 5173, shared: true })
    const res = await service.fetch({ port: 5173, path: "/" })
    expect(res.status).toBe(200)
    expect(urls).toEqual(["http://127.0.0.1:5173/", "http://[::1]:5173/"])
    expect(Buffer.from(res.data!, "base64").toString("utf8")).toBe("v6 fallback")
    service.dispose()
  })

  test("untrusted output only probes / without redirects and auto-detected ports stay read-only without Origin spoofing", async () => {
    const store = new Store(":memory:")
    const probedUrls: string[] = []
    const seenHeaders: Array<{ url: string; method: string; origin: string | null; referer: string | null }> = []
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map([[5299, "vite"]]),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url)
        const method = init?.method ?? "GET"
        const headers = new Headers(init?.headers)
        seenHeaders.push({ url: s, method, origin: headers.get("origin"), referer: headers.get("referer") })
        if (s.includes("/admin/delete")) probedUrls.push(s)
        if (s === "http://127.0.0.1:5299/" && method === "GET") {
          return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:5299/side-effect?do=1" } })
        }
        return new Response("<!doctype html><title>Dev</title>ok", {
          status: 200,
          headers: { "content-type": "text/html" },
        })
      }) as typeof fetch,
    })

    // Background probe from untrusted chat output must only hit "/" and must not follow redirects.
    service.noteSessionOutput("s-untrusted", "See http://localhost:5299/admin/delete?token=secret")
    await Bun.sleep(220)
    expect(probedUrls).toEqual([])
    expect(seenHeaders.some((h) => h.url.includes("side-effect"))).toBe(false)
    expect(seenHeaders.some((h) => h.url === "http://127.0.0.1:5299/")).toBe(true)

    // listSessionTargets probes only "/" and does not follow redirects for unapproved ports.
    seenHeaders.length = 0
    await service.listSessionTargets("s-untrusted", { refresh: true })
    expect(seenHeaders.some((h) => h.url === "http://127.0.0.1:5299/")).toBe(true)
    expect(seenHeaders.some((h) => h.url.includes("/admin/delete"))).toBe(false)
    expect(seenHeaders.some((h) => h.url.includes("?token=secret"))).toBe(false)
    expect(seenHeaders.some((h) => h.url.includes("side-effect"))).toBe(false)

    // Auto-detected (unapproved) port rejects mutating HTTP methods.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      await expect(service.fetch({ port: 5299, path: "/api", method })).rejects.toMatchObject({
        code: "preview_port_read_only",
      })
    }

    // Safe GET still works, but Origin/Referer headers are stripped until explicitly approved.
    seenHeaders.length = 0
    const getRes = await service.fetch({
      port: 5299,
      path: "/page",
      method: "GET",
      headers: { origin: "http://p5299.preview.rudder.local", referer: "http://p5299.preview.rudder.local/app" },
    })
    expect(getRes.status).toBe(200)
    expect(seenHeaders[0]?.origin).toBeNull()
    expect(seenHeaders[0]?.referer).toBeNull()

    // Explicit approval unlocks mutations and rewritten Origin/Referer.
    await service.setConfig({ port: 5299, shared: true })
    seenHeaders.length = 0
    const postRes = await service.fetch({
      port: 5299,
      path: "/api",
      method: "POST",
      headers: { origin: "http://p5299.preview.rudder.local" },
      body: new TextEncoder().encode("{}"),
    })
    expect(postRes.status).toBe(200)
    expect(seenHeaders[0]?.method).toBe("POST")
    expect(seenHeaders[0]?.origin).toBe("http://localhost:5299")
    service.dispose()
  })
})

describe("v293: listPorts web-only admission, daemon blocklist & stopped-port persistence", () => {
  test("hides stopped allowed ports while retaining authorization for next start", async () => {
    const store = new Store(":memory:")
    const stopped = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map(),
    })

    await stopped.setConfig({ port: 9090, shared: true })
    const whileStopped = await stopped.listPorts()
    expect(whileStopped.ports).toEqual([])
    stopped.dispose()

    // Fresh service on the same store simulates restart after port comes back up.
    const restarted = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map([[9090, "prometheus"]]),
    })
    const afterRestart = await restarted.listPorts()
    expect(afterRestart.ports.map((p) => [p.port, p.listening, p.shared])).toEqual([[9090, true, true]])
    restarted.dispose()
  })

  test("filters system/background daemons and non-HTML ports while keeping real web servers", async () => {
    const store = new Store(":memory:")
    const htmlServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("<!doctype html><html><title>Local Web App</title><body>hi</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      },
    })
    const jsonServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ ok: true }, { status: 200 })
      },
    })
    const htmlPort = htmlServer.port!
    const jsonPort = jsonServer.port!
    const probedPorts: number[] = []
    const realFetch = fetch
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map([
        [5000, "ControlCenter"],
        [5001, "ControlCe"],
        [4709, "wpscloudsvr"],
        [4710, "wpsclouds"],
        [jsonPort, "node"],
        [htmlPort, "node"],
      ]),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const parsed = new URL(String(url))
        probedPorts.push(Number(parsed.port))
        return realFetch(url, init)
      }) as typeof fetch,
    })

    try {
      expect(isKnownNonWebProcess("ControlCenter")).toBe(true)
      expect(isKnownNonWebProcess("ControlCe")).toBe(true)
      expect(isKnownNonWebProcess("wpscloudsvr")).toBe(true)
      expect(isKnownNonWebProcess("wpsclouds")).toBe(true)
      expect(isKnownNonWebProcess("node")).toBe(false)
      expect(isKnownNonWebProcess("vite")).toBe(false)

      const listed = await service.listPorts()
      expect(probedPorts).not.toContain(5000)
      expect(probedPorts).not.toContain(5001)
      expect(probedPorts).not.toContain(4709)
      expect(probedPorts).not.toContain(4710)
      expect(listed.ports.map((p) => p.port)).toEqual([htmlPort])
      expect(listed.ports[0]?.label).toBe("Local Web App")
      expect(listed.ports[0]?.listening).toBe(true)
    } finally {
      service.dispose()
      htmlServer.stop(true)
      jsonServer.stop(true)
    }
  })

  test("keeps disabled running HTML port visible with shared=false and hides it once stopped", async () => {
    const store = new Store(":memory:")
    const htmlServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("<!doctype html><html><title>Dev UI</title><body>hi</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })
      },
    })
    const htmlPort = htmlServer.port!
    const runningService = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => new Map([[htmlPort, "vite"]]),
    })
    let stoppedService: PreviewService | undefined

    try {
      runningService.noteSessionOutput("s1", `Running at http://localhost:${htmlPort}/`)
      await runningService.setConfig({ port: htmlPort, shared: false })
      const whileRunning = await runningService.listPorts()
      expect(whileRunning.ports.map((p) => [p.port, p.listening, p.shared])).toEqual([[htmlPort, true, false]])

      stoppedService = new PreviewService(store, () => {}, {
        selfPorts: new Set([7749]),
        discoverPorts: async () => new Map(),
      })
      const afterStop = await stoppedService.listPorts()
      expect(afterStop.ports).toEqual([])
    } finally {
      runningService.dispose()
      stoppedService?.dispose()
      htmlServer.stop(true)
    }
  })

  test("decodes lsof +c 0 hex-escaped command names", () => {
    const sample = [
      "COMMAND       PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
      "Code\\x20Helper 123 dev   21u  IPv4 0x0      0t0  TCP 127.0.0.1:5173 (LISTEN)",
      "ControlCenter  456 dev   10u  IPv6 0x0      0t0  TCP *:5000 (LISTEN)",
    ].join("\n")
    const parsed = parseLsofListeningPorts(sample)
    expect(parsed.get(5173)).toBe("Code Helper")
    expect(parsed.get(5000)).toBe("ControlCenter")
  })

  test("skips port discovery and probes when disabled, and keeps containerized web servers", async () => {
    const store = new Store(":memory:")
    let discovered = 0
    let probed = 0
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => {
        discovered += 1
        return new Map([[5173, "vite"]])
      },
      fetchImpl: (async (_url: string | URL | Request) => {
        probed += 1
        return new Response("<!doctype html><title>App</title>", { headers: { "content-type": "text/html" } })
      }) as typeof fetch,
    })

    try {
      const off = await service.setConfig({ enabled: false })
      expect(off.enabled).toBe(false)
      expect(off.ports).toEqual([])
      expect(discovered).toBe(0)
      expect(probed).toBe(0)
      expect(isKnownNonWebProcess("com.docker.backend")).toBe(false)
      expect(isKnownNonWebProcess("OrbStack")).toBe(false)
    } finally {
      service.dispose()
    }
  })

  test("caps uncached chat probes in listPorts and reuses cached probe results", async () => {
    const store = new Store(":memory:")
    const discovered = new Map<number, string>()
    for (let port = 4100; port < 4112; port += 1) discovered.set(port, "node")
    let probeCount = 0
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      discoverPorts: async () => discovered,
      fetchImpl: (async (_url: string | URL | Request) => {
        probeCount += 1
        return new Response("<!doctype html><title>Dev</title>", { headers: { "content-type": "text/html" } })
      }) as typeof fetch,
    })

    try {
      service.noteSessionOutput(
        "s1",
        Array.from({ length: 12 }, (_, idx) => `http://localhost:${4100 + idx}/`).join(" "),
      )
      const first = await service.listPorts()
      expect(probeCount).toBe(6)
      expect(first.ports.length).toBe(6)

      // Second call reuses the 6 cached entries without re-probing them, leaving headroom for the next batch.
      const second = await service.listPorts()
      expect(probeCount).toBe(12)
      expect(second.ports.length).toBe(12)
    } finally {
      service.dispose()
    }
  })
})

describe("v295: signal hygiene and process/workspace provenance", () => {
  test("parses lsof PID/command entries, cwd output, and ps args output", () => {
    const lsofOut = [
      "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
      "hapi     1444 dev    9u  IPv4 0x0      0t0  TCP 127.0.0.1:3006 (LISTEN)",
      "node     2222 dev   10u  IPv4 0x0      0t0  TCP 127.0.0.1:5173 (LISTEN)",
    ].join("\n")
    const entries = parseLsofListeningEntries(lsofOut)
    expect(entries.get(3006)).toEqual({ command: "hapi", pid: 1444 })
    expect(entries.get(5173)).toEqual({ command: "node", pid: 2222 })

    const cwds = parseLsofCwdOutput("p1444\nn/Users/dev\np2222\nn/Users/dev/Projects/app\n")
    expect(cwds.get(1444)).toBe("/Users/dev")
    expect(cwds.get(2222)).toBe("/Users/dev/Projects/app")

    const args = parsePsArgsOutput(" 1444 /Users/dev/.bun/install/global/bin/hapi hub --relay\n 2222 node vite\n")
    expect(args.get(1444)).toBe("/Users/dev/.bun/install/global/bin/hapi hub --relay")
    expect(args.get(2222)).toBe("node vite")
  })

  test("ignores tool outputs, reasoning blocks, and user prompts in store recovery while keeping assistant replies", async () => {
    const store = new Store(":memory:")
    const session = store.createSession({ title: "hygiene", agent: "claude", cwd: "/Users/dev/Projects/app" })
    store.insertMessage({
      id: "tool-1",
      session_id: session.id,
      kind: "tool",
      role: "assistant",
      text: "execute: bun test",
      payload: JSON.stringify({ output: '+ "http://127.0.0.1:3006/"', detail: "http://127.0.0.1:3007/" }),
      created_at: 1,
    })
    store.insertMessage({
      id: "reason-1",
      session_id: session.id,
      kind: "reasoning",
      role: "assistant",
      text: "Checking http://localhost:4100/ internal note",
      payload: null,
      created_at: 2,
    })
    store.insertMessage({
      id: "user-1",
      session_id: session.id,
      kind: "text",
      role: "user",
      text: "Why is http://localhost:4200/ running?",
      payload: null,
      created_at: 3,
    })
    store.insertMessage({
      id: "reply-1",
      session_id: session.id,
      kind: "text",
      role: "assistant",
      text: "Vite is ready at http://localhost:5173/login",
      payload: null,
      created_at: 4,
    })

    const probed: number[] = []
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      homeDir: "/Users/dev",
      tmpDir: "/tmp",
      discoverPorts: async () => new Map([
        [3006, { command: "node", cwd: "/Users/dev/Projects/app" }],
        [3007, { command: "node", cwd: "/Users/dev/Projects/app" }],
        [4100, { command: "node", cwd: "/Users/dev/Projects/app" }],
        [4200, { command: "node", cwd: "/Users/dev/Projects/app" }],
        [5173, { command: "vite", cwd: "/Users/dev/Projects/app" }],
      ]),
      fetchImpl: (async (url: string | URL | Request) => {
        probed.push(Number(new URL(String(url)).port))
        return new Response("<!doctype html><title>App</title>", { headers: { "content-type": "text/html" } })
      }) as typeof fetch,
    })

    try {
      const result = await service.listSessionTargets(session.id, { refresh: true })
      expect(result.targets.map((t) => t.port)).toEqual([5173])
      expect(probed).toEqual([5173])
    } finally {
      service.dispose()
    }
  })

  test("filters global daemons, ~/Library apps, root daemons, and out-of-workspace servers while keeping workspace and Docker ports", async () => {
    const store = new Store(":memory:")
    const session = store.createSession({ title: "ws", agent: "claude", cwd: "/Users/dev/Projects/app" })
    const home = "/Users/dev"
    expect(isContainerForwarderProcess("com.docker.backend")).toBe(true)
    expect(isContainerForwarderProcess("OrbStack")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "hapi", cwd: home }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: home, args: "/Users/dev/.bun/install/global/node_modules/@twsxtd/hapi-darwin/bin/hapi hub" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "python3.13", cwd: "/Users/dev/Library/Application Support/Shifan Books", args: "/Users/dev/Library/Application Support/Shifan Books/.venv/bin/python /Users/dev/Library/Application Support/Shifan Books/.venv/bin/fava --port 5317" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "bun", cwd: "/Users/dev/Projects/app", args: "/Users/dev/.bun/bin/bun run /Users/dev/.local/share/mac-pilot/native-host/server.js" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "bun", cwd: "/Users/dev/.claude-mem" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: "/" }, home, "/tmp")).toBe(true)
    // Generic runtime living in /Applications or ~/.bun/bin is allowed when target project script is in workspace.
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: "/Users/dev/Projects/app/packages/web", args: "/Applications/Dev.app/Contents/node /Users/dev/Projects/app/packages/web/node_modules/.bin/vite" }, home, "/tmp")).toBe(false)
    // Flags preceding script paths and isolated tool venv runtimes are still caught.
    expect(isSystemOrGlobalDaemonProvenance({ command: "bun", cwd: "/Users/dev/Projects/app", args: "bun --no-install /Users/dev/.claude/plugins/cache/claude-mem/worker-service.cjs --daemon" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "python3", cwd: "/Users/dev/Projects/app", args: "/Users/dev/.local/share/uv/tools/pyghidra-mcp/bin/python /Users/dev/.local/bin/pyghidra-mcp -p 8765" }, home, "/tmp")).toBe(true)
    // Normal mise/nvm runtime running a workspace script stays allowed.
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: "/Users/dev/Projects/app", args: "/Users/dev/.local/share/mise/installs/node/22/bin/node /Users/dev/Projects/app/node_modules/.bin/vite" }, home, "/tmp")).toBe(false)
    // Hardened Round-2 provenance checks: traversal, --flag=/path, runtime-only system/Library paths, ~/.local/bin, fail-closed enrichment, agy-*, and exact Docker forwarders.
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: "/Users/dev/Projects/app/../../.claude-mem" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: "/Users/dev/Projects/app", args: "node /Users/dev/Projects/app/../../.claude-mem/worker.js" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: "/Users/dev/Projects/app", args: "node --config=/Users/dev/.claude-mem/config.json server.js" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: "/Users/dev/Projects/app", args: "/Applications/Foo.app/Contents/MacOS/node -e 'console.log(1)'" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "python3", cwd: "/Users/dev/Projects/app", args: "/Users/dev/Library/Application Support/Tool/.venv/bin/python3 -m fava" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "python3", cwd: "/Users/dev/Projects/app", args: "/opt/homebrew/bin/python3 /Users/dev/.local/bin/pyghidra-mcp" }, home, "/tmp")).toBe(true)
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", cwd: "/Users/dev/Projects/app", args: "/Users/dev/.local/share/mise/installs/node/22/bin/node -e 'console.log(1)'" }, home, "/tmp")).toBe(false)
    expect(isSystemOrGlobalDaemonProvenance({ command: "uv", cwd: "/Users/dev/Projects/app", args: "/Users/dev/.local/bin/uv run server.py" }, home, "/tmp")).toBe(false)
    expect(isSystemOrGlobalDaemonProvenance({ command: "node", enrichmentMissing: true }, home, "/tmp")).toBe(true)
    expect(isKnownNonWebProcess("agy-helper")).toBe(true)
    expect(isKnownNonWebProcess("claude-mem-worker")).toBe(true)
    expect(isKnownNonWebProcess("fava")).toBe(true)
    expect(isKnownNonWebProcess("pyghidra-mcp")).toBe(true)
    expect(isContainerForwarderProcess("docker-cli")).toBe(false)

    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      homeDir: home,
      tmpDir: "/tmp",
      discoverPorts: async () => new Map([
        [3006, { command: "hapi", cwd: home, args: "/Users/dev/.bun/install/global/bin/hapi hub --relay" }],
        [5317, { command: "python3.13", cwd: "/Users/dev/Library/Application Support/Shifan Books" }],
        [8080, { command: "python3.13", cwd: "/Users/dev/srv/TrendRadar" }],
        [8081, { command: "node", cwd: "/Users/dev/Projects" }],
        [8082, { command: "docker-cli", cwd: "/Users/dev/srv/other" }],
        [8083, { command: "node", enrichmentMissing: true }],
        [19222, { command: "bun", cwd: "/Users/dev/Projects/app", args: "bun run /Users/dev/.local/share/mac-pilot/server.js" }],
        [37702, { command: "bun", cwd: "/Users/dev/.claude-mem" }],
        [5173, { command: "node", cwd: "/Users/dev/Projects/app/packages/web", args: "node node_modules/.bin/vite" }],
        [3000, { command: "com.docker.backend", cwd: "/" }],
      ]),
      fetchImpl: (async () => new Response("<!doctype html><title>Web</title>", { headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
    })

    try {
      // Bare $HOME session must never widen provenance to allow $HOME daemons.
      store.createSession({ title: "home", agent: "claude", cwd: home })
      // Even if an assistant reply mentions :3006, provenance blocks unapproved hapi hub.
      service.noteSessionOutput(session.id, "Mentioned http://localhost:3006/ and http://localhost:5173/")
      const sessionTargets = await service.listSessionTargets(session.id, { refresh: true })
      expect(sessionTargets.targets.map((t) => t.port)).toEqual([5173])

      const listed = await service.listPorts()
      expect(listed.ports.map((p) => p.port).sort((a, b) => a - b)).toEqual([3000, 5173])

      // Explicit user allow overrides provenance filtering.
      await service.setConfig({ port: 8080, shared: true })
      const afterAllow = await service.listPorts()
      expect(afterAllow.ports.map((p) => p.port)).toContain(8080)
    } finally {
      service.dispose()
    }
  })

  test("turn-orchestrator does not feed tool output or detail to preview detection", async () => {
    const store = new Store(":memory:")
    const sessions = new SessionService(store, createAdapterRegistry(), () => {}, { previewSelfPorts: new Set([7749]) })
    const session = store.createSession({ title: "orch", agent: "claude", cwd: "/Users/dev/Projects/app" })
    const ctx = (sessions as unknown as {
      ctx: {
        preview: PreviewService
        handleEvent: (
          sid: string,
          turn: Parameters<typeof handleEvent>[1],
          event: Parameters<typeof handleEvent>[2],
          openReasoning: Set<string>,
        ) => unknown
      }
    }).ctx
    const preview = new PreviewService(store, () => {}, {
      selfPorts: new Set([7749]),
      homeDir: "/Users/dev",
      tmpDir: "/tmp",
      discoverPorts: async () => new Map([
        [3006, { command: "node", cwd: "/Users/dev/Projects/app" }],
        [5173, { command: "vite", cwd: "/Users/dev/Projects/app" }],
      ]),
      fetchImpl: (async () => new Response("<!doctype html><title>App</title>", { headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
    })
    ctx.preview = preview
    try {
      ctx.handleEvent(
        session.id,
        { turnId: "turn-1", agent: "claude", model: "sonnet", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as unknown as Parameters<typeof handleEvent>[1],
        {
          type: "tool",
          id: "t1",
          tool: "execute",
          title: "bun test",
          detail: "http://127.0.0.1:3006/",
          kind: "execute",
          status: "failed",
          output: '+ "http://127.0.0.1:3006/"',
        } as Parameters<typeof handleEvent>[2],
        new Set(),
      )
      const afterTool = await preview.listSessionTargets(session.id, { refresh: true })
      expect(afterTool.targets).toEqual([])
      const portsAfterTool = await preview.listPorts()
      expect(portsAfterTool.ports.find((p) => p.port === 3006)?.detectedInChat ?? false).toBe(false)

      ctx.handleEvent(
        session.id,
        { turnId: "turn-1", agent: "claude", model: "sonnet", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as unknown as Parameters<typeof handleEvent>[1],
        {
          type: "text",
          id: "m-reply",
          text: "Dev server ready at http://localhost:5173/",
          notice: false,
        } as Parameters<typeof handleEvent>[2],
        new Set(),
      )
      const afterText = await preview.listSessionTargets(session.id, { refresh: true })
      expect(afterText.targets.map((t) => t.port)).toEqual([5173])
    } finally {
      preview.dispose()
      await sessions.shutdown(10)
    }
  })
})
