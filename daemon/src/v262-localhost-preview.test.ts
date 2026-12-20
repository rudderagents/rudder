import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAdapterRegistry } from "./adapter"
import { takeBinaryPayload } from "./binary-frame"
import { pairDevice, selfPair } from "./pair"
import {
  PREVIEW_MAX_BYTES,
  PreviewService,
  detectLocalhostUrls,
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
