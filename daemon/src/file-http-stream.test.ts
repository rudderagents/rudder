import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createFakeAdapter } from "./adapter/fake"
import { startServer } from "./server"
import { Store } from "./store"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return realpathSync(dir)
}

function sendHttp(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
        res.on("error", reject)
      },
    )
    req.on("error", reject)
    req.end()
  })
}

function openHttpStream(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; res: import("node:http").IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers, res })
    })
    req.on("error", reject)
    req.end()
  })
}

async function setupServer(workspace: string, extra?: { tailnetName?: () => string | null }) {
  const store = new Store(":memory:")
  const started = startServer({
    store,
    host: "127.0.0.1",
    port: 0,
    adapter: createFakeAdapter(),
    workspaceRoot: workspace,
    localSocket: null,
    tls: null,
    advertise: null,
    tailnetName: extra?.tailnetName,
  })
  const origin = `http://127.0.0.1:${started.server.port}`
  const pairRes = await fetch(`${origin}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: started.pairLink().token, name: "Test iPhone" }),
  })
  const { sessionKey } = (await pairRes.json()) as { sessionKey: string }
  const created = await started.service.invoke("session.create", { title: "range-test" }, "c1")
  const sessionId = (created.result as { session: { id: string } }).session.id
  store.patchSession(sessionId, { cwd: workspace })
  return { store, started, origin, sessionKey, sessionId }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("direct HTTP Range file streaming endpoint", () => {
  test("HEAD, full GET, single-range 206, suffix range, multi-chunk stream, and 416", async () => {
    const workspace = makeTempDir("rudder-http-range-ws-")
    const data = new Uint8Array(1_200_000)
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + 17) & 0xff
    const videoPath = join(workspace, "demo.mp4")
    writeFileSync(videoPath, data)
    writeFileSync(join(workspace, "empty.bin"), new Uint8Array(0))

    const { store, started, origin, sessionKey, sessionId } = await setupServer(workspace)
    try {
      const auth = { authorization: `Bearer ${sessionKey}` }
      const url = `${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent("demo.mp4")}`

      const head = await fetch(url, { method: "HEAD", headers: auth })
      expect(head.status).toBe(200)
      expect(head.headers.get("x-rudder-file-route")).toBe("1")
      expect(head.headers.get("accept-ranges")).toBe("bytes")
      expect(head.headers.get("content-type")).toBe("video/mp4")
      expect(head.headers.get("content-length")).toBe(String(data.length))
      expect(head.headers.get("content-disposition")).toBe("attachment")
      const version = head.headers.get("x-rudder-file-version")
      expect(version).toMatch(/^[a-f0-9]{64}$/)
      expect(head.headers.get("etag")).toBe(`"${version}"`)
      expect((await head.arrayBuffer()).byteLength).toBe(0)

      // Full multi-chunk stream (> 1 MiB, 256 KiB pull chunks). Bun sends chunked transfer encoding on async streams,
      // while HEAD and x-rudder-file-size carry the exact total length.
      const full = await fetch(url, { headers: auth })
      expect(full.status).toBe(200)
      expect(full.headers.get("x-rudder-file-size")).toBe(String(data.length))
      const fullBytes = new Uint8Array(await full.arrayBuffer())
      expect(fullBytes).toEqual(data)

      // bytes=0-1
      const probe = await fetch(url, { headers: { ...auth, range: "bytes=0-1" } })
      expect(probe.status).toBe(206)
      expect(probe.headers.get("content-range")).toBe(`bytes 0-1/${data.length}`)
      expect(probe.headers.get("content-length")).toBe("2")
      expect(new Uint8Array(await probe.arrayBuffer())).toEqual(data.subarray(0, 2))

      // bytes=10-25
      const mid = await fetch(url, { headers: { ...auth, range: "bytes=10-25" } })
      expect(mid.status).toBe(206)
      expect(mid.headers.get("content-range")).toBe(`bytes 10-25/${data.length}`)
      expect(new Uint8Array(await mid.arrayBuffer())).toEqual(data.subarray(10, 26))

      // bytes=1199900-
      const openEnd = await fetch(url, { headers: { ...auth, range: "bytes=1199900-" } })
      expect(openEnd.status).toBe(206)
      expect(openEnd.headers.get("content-range")).toBe(`bytes 1199900-${data.length - 1}/${data.length}`)
      expect(new Uint8Array(await openEnd.arrayBuffer())).toEqual(data.subarray(1_199_900))

      // Suffix bytes=-16
      const suffix = await fetch(url, { headers: { ...auth, range: "bytes=-16" } })
      expect(suffix.status).toBe(206)
      expect(suffix.headers.get("content-range")).toBe(`bytes ${data.length - 16}-${data.length - 1}/${data.length}`)
      expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(data.subarray(data.length - 16))

      // Range errors -> 416
      for (const badRange of [`bytes=${data.length}-`, "bytes=50-10", "bytes=-0", "bytes=0-1,2-3", "items=0-1"]) {
        const res = await fetch(url, { headers: { ...auth, range: badRange } })
        expect(res.status).toBe(416)
        expect(res.headers.get("x-rudder-file-route")).toBe("1")
        expect(res.headers.get("content-range")).toBe(`bytes */${data.length}`)
      }

      // Range on 0-byte file -> 416; full GET -> 200 empty
      const emptyUrl = `${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file?path=empty.bin`
      const emptyRange = await fetch(emptyUrl, { headers: { ...auth, range: "bytes=0-0" } })
      expect(emptyRange.status).toBe(416)
      expect(emptyRange.headers.get("content-range")).toBe("bytes */0")
      const emptyFull = await fetch(emptyUrl, { headers: auth })
      expect(emptyFull.status).toBe(200)
      expect(emptyFull.headers.get("content-length")).toBe("0")
    } finally {
      started.server.stop(true)
      store.close()
    }
  })

  test("If-Match mismatch returns 412 file_changed, and attachments + mentions work", async () => {
    const workspace = makeTempDir("rudder-http-range-ifmatch-")
    const filePath = join(workspace, "clip.mp4")
    writeFileSync(filePath, "hello world video bytes")

    const { store, started, origin, sessionKey, sessionId } = await setupServer(workspace)
    try {
      const auth = { authorization: `Bearer ${sessionKey}` }
      const url = `${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file?path=clip.mp4`
      const head1 = await fetch(url, { method: "HEAD", headers: auth })
      const v1 = head1.headers.get("x-rudder-file-version")!

      // Rewrite file with different size/mtime
      writeFileSync(filePath, "rewritten video bytes with different length!")
      const stale = await fetch(url, { headers: { ...auth, "if-match": `"${v1}"`, range: "bytes=0-5" } })
      expect(stale.status).toBe(412)
      expect(stale.headers.get("x-rudder-file-route")).toBe("1")
      expect((await stale.json()) as { code?: string }).toMatchObject({ code: "file_changed" })

      // Weak ETag and blank If-Match must fail strong comparison with 412
      const head2 = await fetch(url, { method: "HEAD", headers: auth })
      const v2 = head2.headers.get("x-rudder-file-version")!
      const weakRes = await fetch(url, { headers: { ...auth, "if-match": `W/"${v2}"` } })
      expect(weakRes.status).toBe(412)
      expect(weakRes.headers.get("x-rudder-file-route")).toBe("1")
      const blankRes = await fetch(url, { headers: { ...auth, "if-match": "   " } })
      expect(blankRes.status).toBe(412)
      expect(blankRes.headers.get("x-rudder-file-route")).toBe("1")

      // Filename containing literal '+' must resolve when encoded as %2B
      writeFileSync(join(workspace, "a+b.mp4"), "plus-file-bytes")
      const plusRes = await fetch(`${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file?path=a%2Bb.mp4`, { headers: auth })
      expect(plusRes.status).toBe(200)
      expect(await plusRes.text()).toBe("plus-file-bytes")

      // Attachment download via attachmentId
      const uploaded = await started.service.uploadAttachment(sessionId, "note.txt", new TextEncoder().encode("attach-content-123"))
      const attUrl = `${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file?attachmentId=${encodeURIComponent(uploaded.id)}`
      const attRes = await fetch(attUrl, { headers: { ...auth, range: "bytes=7-13" } })
      expect(attRes.status).toBe(206)
      expect(await attRes.text()).toBe("content")

      // Variant other than original is rejected
      const badVariant = await fetch(`${url}&variant=screen`, { headers: auth })
      expect(badVariant.status).toBe(400)
      expect(badVariant.headers.get("x-rudder-file-route")).toBe("1")
    } finally {
      started.server.stop(true)
      store.close()
    }
  })

  test("enforces auth, watch denial, and path confinement", async () => {
    const workspace = makeTempDir("rudder-http-range-sec-")
    const outside = makeTempDir("rudder-http-range-outside-")
    const secretFile = join(outside, "secret.txt")
    writeFileSync(secretFile, "top-secret")
    symlinkSync(secretFile, join(workspace, "escape.txt"))
    writeFileSync(join(workspace, ".env"), "SECRET=1")

    const { store, started, origin, sessionKey, sessionId } = await setupServer(workspace)
    try {
      const auth = { authorization: `Bearer ${sessionKey}` }
      const base = `${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file`

      // Unauthenticated -> 401 WITH x-rudder-file-route: 1
      const unauth = await fetch(`${base}?path=missing.mp4`)
      expect(unauth.status).toBe(401)
      expect(unauth.headers.get("x-rudder-file-route")).toBe("1")

      // Disallowed method -> 405 WITH x-rudder-file-route: 1 and Allow: GET, HEAD
      const postRes = await fetch(`${base}?path=missing.mp4`, { method: "POST", headers: auth })
      expect(postRes.status).toBe(405)
      expect(postRes.headers.get("x-rudder-file-route")).toBe("1")
      expect(postRes.headers.get("allow")).toBe("GET, HEAD")

      // Watch token -> 403 WITH x-rudder-file-route: 1
      const watchKey = "w".repeat(48)
      store.putDevice({
        id: "watch-test-1",
        session_key: watchKey,
        name: "Watch",
        created_at: Date.now(),
        push_token: null,
        kind: "watch",
      })
      const watchRes = await fetch(`${base}?path=missing.mp4`, {
        headers: { authorization: `Bearer ${watchKey}` },
      })
      expect(watchRes.status).toBe(403)
      expect(watchRes.headers.get("x-rudder-file-route")).toBe("1")

      // Missing file -> 404 WITH x-rudder-file-route: 1
      const missing = await fetch(`${base}?path=nope.mp4`, { headers: auth })
      expect(missing.status).toBe(404)
      expect(missing.headers.get("x-rudder-file-route")).toBe("1")

      // Symlink escape / relative traversal / hidden non-media -> 403 WITH x-rudder-file-route: 1
      for (const bad of ["escape.txt", `../${basename(outside)}/secret.txt`, ".env"]) {
        const res = await fetch(`${base}?path=${encodeURIComponent(bad)}`, { headers: auth })
        expect([bad, res.status]).toEqual([bad, 403])
        expect(res.headers.get("x-rudder-file-route")).toBe("1")
      }
    } finally {
      started.server.stop(true)
      store.close()
    }
  })

  test("aborting a streaming GET releases cleanly", async () => {
    const workspace = makeTempDir("rudder-http-range-abort-")
    const big = new Uint8Array(4 * 1024 * 1024)
    big.fill(0x5a)
    writeFileSync(join(workspace, "big.mp4"), big)

    const { store, started, origin, sessionKey, sessionId } = await setupServer(workspace)
    try {
      const controller = new AbortController()
      const url = `${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file?path=big.mp4`
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${sessionKey}` },
        signal: controller.signal,
      })
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      const first = await reader.read()
      expect(first.done).toBe(false)
      controller.abort()
      await reader.cancel().catch(() => undefined)
      // Server remains healthy after abrupt cancel.
      const health = await fetch(`${origin}/health`)
      expect(health.status).toBe(200)
    } finally {
      started.server.stop(true)
      store.close()
    }
  })

  test("revoking the device mid-stream aborts the active stream before completion", async () => {
    const workspace = makeTempDir("rudder-http-range-revoke-")
    const big = new Uint8Array(4 * 1024 * 1024)
    big.fill(0x33)
    writeFileSync(join(workspace, "big.mp4"), big)

    const { store, started, origin, sessionKey, sessionId } = await setupServer(workspace)
    try {
      const device = store.deviceByKey(sessionKey)!
      const url = `${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file?path=big.mp4`
      const res = await fetch(url, { headers: { authorization: `Bearer ${sessionKey}` } })
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      const first = await reader.read()
      expect(first.done).toBe(false)
      let received = first.value!.byteLength

      // Revoke the device through SessionService while the stream is paused/open.
      await started.service.invoke("device.revoke", { id: device.id }, "rev1", { deviceKey: sessionKey })

      let failed = false
      try {
        while (true) {
          const next = await reader.read()
          if (next.done) break
          received += next.value.byteLength
        }
      } catch {
        failed = true
      }
      expect(failed || received < big.byteLength).toBe(true)
      await reader.cancel().catch(() => undefined)
      const afterRevoke = await fetch(url, { headers: { authorization: `Bearer ${sessionKey}` } })
      expect(afterRevoke.status).toBe(401)
      expect(afterRevoke.headers.get("x-rudder-file-route")).toBe("1")
      await Bun.sleep(15)
    } finally {
      started.server.stop(true)
      store.close()
    }
  })

  test("overwriting the file in place mid-stream aborts the active stream", async () => {
    const workspace = makeTempDir("rudder-http-range-overwrite-")
    const filePath = join(workspace, "live.mp4")
    const original = new Uint8Array(4 * 1024 * 1024)
    original.fill(0x41)
    writeFileSync(filePath, original)

    const { store, started, origin, sessionKey, sessionId } = await setupServer(workspace)
    try {
      const url = `${origin}/v1/sessions/${encodeURIComponent(sessionId)}/file?path=live.mp4`
      const res = await fetch(url, { headers: { authorization: `Bearer ${sessionKey}` } })
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      const first = await reader.read()
      expect(first.done).toBe(false)
      let received = first.value!.byteLength

      // Overwrite the same inode in place with different size.
      const replacement = new Uint8Array(4 * 1024 * 1024 + 512)
      replacement.fill(0x42)
      writeFileSync(filePath, replacement)

      let failed = false
      try {
        while (true) {
          const next = await reader.read()
          if (next.done) break
          received += next.value.byteLength
        }
      } catch {
        failed = true
      }
      expect(failed || received < original.byteLength).toBe(true)
      await reader.cancel().catch(() => undefined)
    } finally {
      started.server.stop(true)
      store.close()
    }
  })

  test("workspace /v1/fs/file supports HEAD/GET/Range/If-Match, media headers, and fs.read confinement", async () => {
    const workspace = makeTempDir("rudder-fs-http-ws-")
    const outside = makeTempDir("rudder-fs-http-outside-")
    const { mkdirSync } = await import("node:fs")
    const video = new Uint8Array(600_000)
    for (let i = 0; i < video.length; i += 1) video[i] = (i * 17 + 9) & 0xff
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
    mkdirSync(join(workspace, "media"), { recursive: true })
    writeFileSync(join(workspace, "media", "demo.mp4"), video)
    writeFileSync(join(workspace, "media", "hero.png"), png)
    writeFileSync(join(workspace, ".env"), "SECRET=1")
    writeFileSync(join(outside, "escape.mp4"), "nope")
    symlinkSync(join(outside, "escape.mp4"), join(workspace, "link-out.mp4"))

    const { store, started, origin, sessionKey } = await setupServer(workspace)
    try {
      const auth = { authorization: `Bearer ${sessionKey}` }
      const videoUrl = `${origin}/v1/fs/file?path=${encodeURIComponent(join(workspace, "media", "demo.mp4"))}`
      const imgUrl = `${origin}/v1/fs/file?path=${encodeURIComponent("media/hero.png")}`

      const head = await fetch(videoUrl, { method: "HEAD", headers: auth })
      expect(head.status).toBe(200)
      expect(head.headers.get("x-rudder-file-route")).toBe("1")
      expect(head.headers.get("accept-ranges")).toBe("bytes")
      expect(head.headers.get("content-type")).toBe("video/mp4")
      expect(head.headers.get("content-disposition")).toBe("attachment")
      expect(head.headers.get("content-length")).toBe(String(video.length))
      const version = head.headers.get("x-rudder-file-version")!
      expect(version).toMatch(/^[a-f0-9]{64}$/)

      const range = await fetch(videoUrl, { headers: { ...auth, range: "bytes=100-199", "if-match": `"${version}"` } })
      expect(range.status).toBe(206)
      expect(range.headers.get("content-range")).toBe(`bytes 100-199/${video.length}`)
      expect(new Uint8Array(await range.arrayBuffer())).toEqual(video.subarray(100, 200))

      const full = await fetch(videoUrl, { headers: auth })
      expect(full.status).toBe(200)
      expect(new Uint8Array(await full.arrayBuffer())).toEqual(video)

      const imgRes = await fetch(imgUrl, { headers: auth })
      expect(imgRes.status).toBe(200)
      expect(imgRes.headers.get("content-type")).toBe("image/png")
      expect(imgRes.headers.get("content-disposition")).toBeNull()
      expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(png)

      // Bad range -> 416; stale If-Match -> 412
      expect((await fetch(videoUrl, { headers: { ...auth, range: "bytes=9999999-" } })).status).toBe(416)
      expect((await fetch(videoUrl, { headers: { ...auth, "if-match": `"${"0".repeat(64)}"` } })).status).toBe(412)

      // Non-GET/HEAD -> 405
      expect((await fetch(videoUrl, { method: "POST", headers: auth })).status).toBe(405)

      // Confinement: traversal, symlink escape, hidden file -> 403; directory -> 400; missing -> 404
      expect((await fetch(`${origin}/v1/fs/file?path=${encodeURIComponent("../escape.mp4")}`, { headers: auth })).status).toBe(403)
      expect((await fetch(`${origin}/v1/fs/file?path=${encodeURIComponent("link-out.mp4")}`, { headers: auth })).status).toBe(403)
      expect((await fetch(`${origin}/v1/fs/file?path=${encodeURIComponent(".env")}`, { headers: auth })).status).toBe(403)
      expect((await fetch(`${origin}/v1/fs/file?path=${encodeURIComponent("media")}`, { headers: auth })).status).toBe(400)
      expect((await fetch(`${origin}/v1/fs/file?path=${encodeURIComponent("media/missing.mp4")}`, { headers: auth })).status).toBe(404)
      expect((await fetch(`${origin}/v1/fs/file`, { headers: auth })).status).toBe(400)

      // Revoked device -> 401
      const devices = store.listDevices()
      const device = devices.find((d) => d.session_key === sessionKey)!
      await started.service.invoke("device.revoke", { id: device.id }, "rev-fs", { deviceKey: sessionKey })
      expect((await fetch(videoUrl, { headers: auth })).status).toBe(401)
    } finally {
      started.server.stop(true)
      store.close()
    }
  })

  test("direct /v1/sessions/:id/file and /v1/fs/file allow tailnet Host while keeping hostGuard, auth, watch, path, and revocation checks", async () => {
    const workspace = makeTempDir("rudder-direct-tailnet-ws-")
    const outside = makeTempDir("rudder-direct-tailnet-outside-")
    const data = new Uint8Array(4 * 1024 * 1024)
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 13 + 7) & 0xff
    writeFileSync(join(workspace, "clip.mp4"), data)
    writeFileSync(join(outside, "secret.mp4"), "top-secret")

    const tailnetHost = "mac-studio.tailxxxx.ts.net"
    const { store, started, sessionKey, sessionId } = await setupServer(workspace, {
      tailnetName: () => tailnetHost,
    })
    const port = started.server.port!
    const requestIpSpy = spyOn(started.server, "requestIP").mockReturnValue({
      address: "100.64.0.1",
      family: "IPv4",
      port: 54321,
    })
    try {
      const watchKey = "v".repeat(48)
      store.putDevice({
        id: "watch-tailnet-1",
        session_key: watchKey,
        name: "Watch",
        created_at: Date.now(),
        push_token: null,
        kind: "watch",
      })
      const routes = [
        `/v1/sessions/${encodeURIComponent(sessionId)}/file`,
        "/v1/fs/file",
      ] as const
      const tailnetHeaders = { host: tailnetHost, authorization: `Bearer ${sessionKey}` }

      for (const route of routes) {
        const filePath = `${route}?path=${encodeURIComponent("clip.mp4")}`
        const head = await sendHttp(port, filePath, { method: "HEAD", headers: tailnetHeaders })
        expect([route, "HEAD", head.status]).toEqual([route, "HEAD", 200])
        expect(head.headers["x-rudder-file-route"]).toBe("1")
        expect(head.headers["content-length"]).toBe(String(data.length))

        const full = await sendHttp(port, filePath, { headers: tailnetHeaders })
        expect([route, "GET", full.status]).toEqual([route, "GET", 200])
        expect(full.headers["x-rudder-file-route"]).toBe("1")
        expect(full.body.byteLength).toBe(data.length)

        const range = await sendHttp(port, filePath, {
          headers: { ...tailnetHeaders, range: "bytes=16-63" },
        })
        expect([route, "RANGE", range.status]).toEqual([route, "RANGE", 206])
        expect(range.headers["x-rudder-file-route"]).toBe("1")
        expect(range.headers["content-range"]).toBe(`bytes 16-63/${data.length}`)
        expect(new Uint8Array(range.body)).toEqual(data.subarray(16, 64))

        // hostGuard rejects unknown Host with 403.
        const badHost = await sendHttp(port, filePath, {
          headers: { host: "evil.example", authorization: `Bearer ${sessionKey}` },
        })
        expect([route, "badHost", badHost.status]).toEqual([route, "badHost", 403])

        // Missing or invalid Bearer token returns 401.
        const noAuth = await sendHttp(port, filePath, { headers: { host: tailnetHost } })
        expect([route, "noAuth", noAuth.status]).toEqual([route, "noAuth", 401])
        const badAuth = await sendHttp(port, filePath, {
          headers: { host: tailnetHost, authorization: "Bearer invalid-key" },
        })
        expect([route, "badAuth", badAuth.status]).toEqual([route, "badAuth", 401])

        // Watch key is forbidden with 403.
        const watchRes = await sendHttp(port, filePath, {
          headers: { host: tailnetHost, authorization: `Bearer ${watchKey}` },
        })
        expect([route, "watch", watchRes.status]).toEqual([route, "watch", 403])

        // Path traversal is forbidden with 403.
        const escapeRes = await sendHttp(port, `${route}?path=${encodeURIComponent(`../${basename(outside)}/secret.mp4`)}`, {
          headers: tailnetHeaders,
        })
        expect([route, "escape", escapeRes.status]).toEqual([route, "escape", 403])
      }

      // Revoking a device mid-stream aborts active streams on both routes.
      for (const route of routes) {
        const pairRes = await fetch(`http://127.0.0.1:${port}/v1/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: started.pairLink().token, name: `Revoke-${route}` }),
        })
        const { sessionKey: streamKey } = (await pairRes.json()) as { sessionKey: string }
        const device = store.deviceByKey(streamKey)!
        const { status, res } = await openHttpStream(port, `${route}?path=${encodeURIComponent("clip.mp4")}`, {
          host: tailnetHost,
          authorization: `Bearer ${streamKey}`,
        })
        expect([route, "streamStatus", status]).toEqual([route, "streamStatus", 200])

        let received = 0
        let failed = false
        let revoked = false
        let revokePromise: Promise<unknown> | null = null
        await new Promise<void>((resolve) => {
          res.on("data", (chunk: Buffer) => {
            received += chunk.byteLength
            if (!revoked) {
              revoked = true
              res.pause()
              revokePromise = started.service
                .invoke("device.revoke", { id: device.id }, `rev-${route}`, { deviceKey: streamKey })
                .finally(() => {
                  res.resume()
                })
            }
          })
          res.on("error", () => {
            failed = true
            resolve()
          })
          res.on("close", () => resolve())
          res.on("end", () => resolve())
        })
        expect(revoked).toBe(true)
        await revokePromise
        expect(failed || received < data.byteLength).toBe(true)
        const afterRevoke = await sendHttp(port, `${route}?path=${encodeURIComponent("clip.mp4")}`, {
          headers: { host: tailnetHost, authorization: `Bearer ${streamKey}` },
        })
        expect([route, "afterRevoke", afterRevoke.status]).toEqual([route, "afterRevoke", 401])
      }
    } finally {
      requestIpSpy.mockRestore()
      started.server.stop(true)
      store.close()
    }
  })

  test("workspace /v1/fs/file streams verified external files and blocks unsafe external paths", async () => {
    const workspace = makeTempDir("rudder-fs-http-ext-ws-")
    const external = makeTempDir("rudder-fs-http-ext-dir-")
    const payload = new Uint8Array(128 * 1024)
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 3) & 0xff
    const extVideo = join(external, "clip.mp4")
    const extLink = join(external, "link.mp4")
    const extHard = join(external, "hard.mp4")
    const extHardTarget = join(external, "hard-target.mp4")
    const extHidden = join(external, ".env")
    const wsLinkOut = join(workspace, "link-out.mp4")
    writeFileSync(extVideo, payload)
    writeFileSync(extHardTarget, "hard")
    linkSync(extHardTarget, extHard)
    symlinkSync(extVideo, extLink)
    symlinkSync(extVideo, wsLinkOut)
    writeFileSync(extHidden, "SECRET=1")

    const { store, started, origin, sessionKey } = await setupServer(workspace)
    try {
      const auth = { authorization: `Bearer ${sessionKey}` }
      const url = `${origin}/v1/fs/file?path=${encodeURIComponent(extVideo)}`

      const head = await fetch(url, { method: "HEAD", headers: auth })
      expect(head.status).toBe(200)
      expect(head.headers.get("content-type")).toBe("video/mp4")
      expect(head.headers.get("content-length")).toBe(String(payload.length))
      const version = head.headers.get("x-rudder-file-version")!

      const range = await fetch(url, { headers: { ...auth, range: "bytes=16-63", "if-match": `"${version}"` } })
      expect(range.status).toBe(206)
      expect(range.headers.get("content-range")).toBe(`bytes 16-63/${payload.length}`)
      expect(new Uint8Array(await range.arrayBuffer())).toEqual(payload.subarray(16, 64))

      const full = await fetch(url, { headers: auth })
      expect(full.status).toBe(200)
      expect(new Uint8Array(await full.arrayBuffer())).toEqual(payload)

      expect((await fetch(url, { headers: { ...auth, "if-match": `"${"0".repeat(64)}"` } })).status).toBe(412)
      expect((await fetch(`${origin}/v1/fs/file?path=${encodeURIComponent(external)}`, { headers: auth })).status).toBe(400)
      expect((await fetch(`${origin}/v1/fs/file?path=${encodeURIComponent(join(external, "missing.mp4"))}`, { headers: auth })).status).toBe(404)

      for (const blocked of [extLink, extHard, extHidden, "/etc/hosts", "/tmp/../etc/hosts", "../escape.mp4", "link-out.mp4"]) {
        expect((await fetch(`${origin}/v1/fs/file?path=${encodeURIComponent(blocked)}`, { headers: auth })).status).toBe(403)
      }
    } finally {
      started.server.stop(true)
      store.close()
    }
  })
})
