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
  isSensitiveLoopbackPort,
  parseLsofListeningPorts,
  parseNetstatListeningPorts,
  validatePreviewTarget,
} from "./preview"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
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
    expect(listed.ports.find((p) => p.port === 6379)?.shared).toBe(false)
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
