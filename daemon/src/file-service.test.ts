import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs"
import * as fsp from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeAdapter } from "./adapter/fake"
import { attachmentDir, saveAttachment } from "./attachments"
import { FileService, isSensitiveUserLibraryPath, MAX_PREVIEW_QUEUE, openSealed, parseSipsSize, resolveInside, seal, type ToolRunner } from "./file-service"
import { SessionService } from "./session-service"
import { Store } from "./store"
import { WORKSPACE_ROOT } from "./workspace"

// 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64")
const PDF = Buffer.from(
  "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
)

const onMac = process.platform === "darwin" && Bun.which("sips") !== null
let qlWorks = false
let folder: string
let outside: string
let cacheRoot: string

beforeAll(async () => {
  folder = mkdtempSync(join(WORKSPACE_ROOT, "r75-files-"))
  outside = mkdtempSync(join(tmpdir(), "r75-outside-"))
  cacheRoot = mkdtempSync(join(tmpdir(), "r75-thumbs-"))
  writeFileSync(join(folder, "shot.png"), PNG)
  writeFileSync(join(folder, "report.pdf"), PDF)
  mkdirSync(join(folder, "sub"))
  writeFileSync(join(outside, "secret.txt"), "secret")
  symlinkSync(join(outside, "secret.txt"), join(folder, "escape.txt"))
  symlinkSync(outside, join(folder, "linked-dir"))
  if (onMac && Bun.which("qlmanage")) {
    // qlmanage needs a login session's Quick Look; a headless runner may print nothing. Then its tests skip.
    const out = mkdtempSync(join(tmpdir(), "r75-ql-"))
    const proc = Bun.spawn(["qlmanage", "-t", "-s", "64", "-o", out, join(folder, "report.pdf")], { stdout: "ignore", stderr: "ignore", timeout: 15_000 })
    await proc.exited
    qlWorks = readdirSync(out).some((name) => name.endsWith(".png"))
    rmSync(out, { recursive: true, force: true })
    if (!qlWorks) console.warn("qlmanage made no thumbnail here; the PDF thumbnail test is skipped")
  }
}, 30_000)

afterAll(() => {
  rmSync(folder, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
  rmSync(cacheRoot, { recursive: true, force: true })
})

async function failure(run: Promise<unknown>): Promise<string | undefined> {
  try {
    await run
  } catch (error) {
    return (error as { code?: string }).code
  }
  throw new Error("expected a failure")
}

/** An in-memory blob lane: PUT once per id, GET with the download token. */
function fakeBlobLane() {
  const stored = new Map<string, Uint8Array>()
  const calls: Array<{ method: string; url: string; auth: string | null }> = []
  let mode: "ok" | "down" | "quota" = "ok"
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    const auth = new Headers(init?.headers).get("authorization")
    calls.push({ method, url, auth })
    if (mode === "down") throw new TypeError("connection refused")
    if (mode === "quota") return new Response('{"error":"quota"}', { status: 429 })
    const id = url.split("/").pop()!
    if (method === "PUT") {
      if (auth !== "Bearer up") return new Response("bad token", { status: 403 })
      if (stored.has(id)) return new Response("used", { status: 409 })
      stored.set(id, new Uint8Array(init?.body as Uint8Array))
      return new Response(null, { status: 201 })
    }
    if (auth !== "Bearer down") return new Response("bad token", { status: 403 })
    const body = stored.get(id)
    return body ? new Response(body) : new Response("missing", { status: 404 })
  }) as typeof fetch
  return { stored, calls, impl, setMode: (next: typeof mode) => (mode = next) }
}

async function serviceWith(files: FileService) {
  const service = new SessionService(new Store(":memory:"), createFakeAdapter(), () => {}, { files })
  const created = await service.invoke("session.create", { cwd: folder, title: "files" }, "c")
  const sessionId = (created.result as { session: { id: string } }).session.id
  return { service, sessionId }
}

describe("resolveInside", () => {
  test("relative and absolute paths inside the folder resolve to the real file", async () => {
    const real = await resolveInside(folder, "shot.png")
    expect(real.endsWith("/shot.png")).toBe(true)
    expect(await resolveInside(folder, real)).toBe(real)
    expect(await resolveInside(folder, "sub/../shot.png")).toBe(real)
  })

  test("`..`, an absolute path elsewhere, and symlinks out are forbidden; missing and folders are refused", async () => {
    expect(await failure(resolveInside(folder, "../"))).toBe("forbidden")
    expect(await failure(resolveInside(folder, join(outside, "secret.txt")))).toBe("forbidden")
    expect(await failure(resolveInside(folder, "escape.txt"))).toBe("forbidden")
    expect(await failure(resolveInside(folder, "linked-dir/secret.txt"))).toBe("forbidden")
    expect(await failure(resolveInside(folder, "nope.png"))).toBe("not_found")
    expect(await failure(resolveInside(folder, "sub"))).toBe("not_file")
    expect(await failure(resolveInside(folder, "a\0b"))).toBe("invalid")
  })

  test("hidden files, hidden folders and links into them are forbidden, as fs.read refuses them", async () => {
    mkdirSync(join(folder, ".ssh"), { recursive: true })
    writeFileSync(join(folder, ".ssh", "id_ed25519"), "key")
    writeFileSync(join(folder, ".env"), "TOKEN=1")
    symlinkSync(join(folder, ".ssh"), join(folder, "keys"))
    for (const path of [".ssh/id_ed25519", ".env", "keys/id_ed25519", join(folder, ".env")]) {
      expect(await failure(resolveInside(folder, path))).toBe("forbidden")
    }
    // The daemon's own attachment paths (named by id) still resolve.
    expect(await resolveInside(folder, ".env", { allowHidden: true })).toEndWith("/.env")
  })

  test("a picture in a hidden folder resolves; anything else there, even named .png, does not", async () => {
    mkdirSync(join(folder, ".claude", "scratch"), { recursive: true })
    const tinyJpg = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03,
      0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
    ])
    writeFileSync(join(folder, ".claude", "scratch", "shot.png"), PNG)
    writeFileSync(join(folder, ".claude", "scratch", "photo.jpg"), tinyJpg)
    writeFileSync(join(folder, ".claude", "scratch", "fake.png"), "TOKEN=1")
    writeFileSync(join(folder, ".claude", "scratch", "empty.png"), "")
    symlinkSync(join(folder, ".claude"), join(folder, "agent"))
    expect(await resolveInside(folder, ".claude/scratch/shot.png")).toEndWith("/.claude/scratch/shot.png")
    expect(await resolveInside(folder, join(folder, ".claude", "scratch", "photo.jpg"))).toEndWith("/photo.jpg")
    expect(await resolveInside(folder, "agent/scratch/shot.png")).toEndWith("/.claude/scratch/shot.png")
    for (const path of [".claude/scratch/fake.png", ".claude/scratch/empty.png", ".claude/scratch"]) {
      expect(await failure(resolveInside(folder, path))).toBe("forbidden")
    }
  })
})

describe("file.stat and file.get", () => {
  test("a previously resolved file keeps its original workspace identity", async () => {
    const root = join(folder, "root-proof")
    const original = root + "-original"
    mkdirSync(root)
    writeFileSync(join(root, "note.txt"), "original")
    const files = new FileService({ cacheDir: cacheRoot, blobBase: "https://blob.test" })
    const located = await files.locate(root, "session-a", { path: "note.txt" })
    renameSync(root, original)
    mkdirSync(root)
    writeFileSync(join(root, "note.txt"), "new workspace")
    await expect(files.slice(located, "original", 0, 8)).rejects.toThrow()
    const current = await files.locate(root, "session-a", { path: "note.txt" })
    expect((await files.slice(current, "original", 0, 8)).data).toBe(Buffer.from("new work").toString("base64"))
  })

  test("stat names the kind; get windows assemble the file; outside paths are forbidden over the RPC", async () => {
    const files = new FileService({ cacheDir: join(cacheRoot, "a"), blobBase: "https://blob.test", platform: "linux" })
    const { service, sessionId } = await serviceWith(files)
    const stat = (await service.invoke("file.stat", { sessionId, path: "report.pdf" }, "s")).result as Record<string, unknown>
    expect(stat).toMatchObject({ name: "report.pdf", size: PDF.byteLength, mediaType: "application/pdf", kind: "pdf" })
    expect(typeof stat.mtimeMs).toBe("number")

    const first = (await service.invoke("file.get", { sessionId, path: "report.pdf", offset: 0, length: 100 }, "g1")).result as { bytes: number; offset: number; data: string }
    const rest = (await service.invoke("file.get", { sessionId, path: "report.pdf", offset: 100, length: 6_000_000 }, "g2")).result as { data: string }
    expect(first.bytes).toBe(PDF.byteLength)
    expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(rest.data, "base64")])).toEqual(PDF)

    expect((await service.invoke("file.stat", { sessionId, path: "escape.txt" }, "x")).error?.code).toBe("forbidden")
    expect((await service.invoke("file.get", { sessionId, path: "../etc/passwd" }, "x")).error?.code).toBeDefined()
    expect((await service.invoke("file.stat", { sessionId: "missing", path: "shot.png" }, "x")).error?.code).toBe("not_found")
    expect((await service.invoke("file.thumb", { sessionId, path: "shot.png" }, "x")).error?.code).toBe("unsupported")
    expect((await service.invoke("file.get", { sessionId, path: "shot.png", variant: "screen" }, "x")).error?.code).toBe("unsupported")
  })

  // Audit 2026-11-10 (P3): an imported terminal session keeps the transcript's cwd, which may be `/`.
  test("a session whose cwd is outside the workspace reads no file by path", async () => {
    const files = new FileService({ cacheDir: join(cacheRoot, "imported"), blobBase: "https://blob.test", platform: "linux" })
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {}, { files })
    const session = store.createSession({ title: "imported", agent: "claude", cwd: outside, permissionMode: "ask", origin: "terminal", nativeId: "n1" })
    expect((await service.invoke("file.get", { sessionId: session.id, path: "secret.txt" }, "x")).error?.code).toBe("forbidden")
  })

  test("a session whose cwd is outside the workspace saves no upload there", async () => {
    const files = new FileService({ cacheDir: join(cacheRoot, "imported-write"), blobBase: "https://blob.test", platform: "linux" })
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {}, { files })
    const session = store.createSession({ title: "imported", agent: "claude", cwd: outside, permissionMode: "ask", origin: "terminal", nativeId: "n2" })
    await expect(service.uploadAttachment(session.id, "phone.png", PNG)).rejects.toMatchObject({ code: "forbidden" })
    const put = await service.invoke("attachment.put", { sessionId: session.id, uploadId: "33333333-3333-4333-8333-333333333333", name: "phone.png", offset: 0, total: PNG.byteLength, data: PNG.toString("base64") }, "x")
    expect(put.error?.code).toBe("forbidden")
    expect(existsSync(join(outside, ".rudder"))).toBe(false)
  })

  test("an attachment is addressed by id", async () => {
    const files = new FileService({ cacheDir: join(cacheRoot, "b"), blobBase: "https://blob.test", platform: "linux" })
    const { service, sessionId } = await serviceWith(files)
    const uploaded = await service.uploadAttachment(sessionId, "phone.png", PNG)
    const stat = (await service.invoke("file.stat", { sessionId, attachmentId: uploaded.id }, "s")).result as Record<string, unknown>
    expect(stat).toMatchObject({ name: "phone.png", size: PNG.byteLength, kind: "image" })
    expect((await service.invoke("file.stat", { sessionId, attachmentId: "22222222-2222-4222-8222-222222222222" }, "s")).error?.code).toBe("not_found")

    // The agent swaps the upload for a hard link to a secret: a plain file under .rudder/, refused by id.
    const outside = mkdtempSync(join(tmpdir(), "rudder-secret-"))
    try {
      writeFileSync(join(outside, "id_ed25519"), "PRIVATE KEY")
      rmSync(uploaded.path)
      linkSync(join(outside, "id_ed25519"), uploaded.path)
      expect((await service.invoke("file.get", { sessionId, attachmentId: uploaded.id }, "g")).error?.code).toBe("not_found")
      // Swapped after the lookup: the open handle is checked again.
      const located = { path: uploaded.path, name: "phone.png", singleLink: true }
      await expect(files.slice(located, "original", 0, 100)).rejects.toMatchObject({ code: "not_file" })
      await expect(files.ship(located, "original", { id: "blob-hardlink-0001", uploadToken: "t", key: Buffer.alloc(32).toString("base64"), nonce: Buffer.alloc(12).toString("base64") })).rejects.toMatchObject({ code: "not_file" })
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe("thumbnails and screen copies (macOS tools)", () => {
  test.skipIf(!onMac)("an image thumbnail is a JPEG ≤ 64 KB, long edge ≤ 360, and the second ask is a cache hit", async () => {
    let runs = 0
    const counting: ToolRunner = async (argv, timeoutMs) => {
      runs += 1
      const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", timeout: timeoutMs })
      const stdout = await new Response(proc.stdout).text()
      return { code: await proc.exited, stdout, timedOut: false }
    }
    const big = join(folder, "big.png")
    Bun.spawnSync(["sips", "-z", "1500", "3000", join(folder, "shot.png"), "--out", big])
    const files = new FileService({ cacheDir: join(cacheRoot, "c"), blobBase: "https://blob.test", run: counting })
    const { service, sessionId } = await serviceWith(files)
    const thumb = (await service.invoke("file.thumb", { sessionId, path: "big.png" }, "t")).result as { mediaType: string; data: string; width: number; height: number }
    expect(thumb.mediaType).toBe("image/jpeg")
    expect(Buffer.from(thumb.data, "base64").byteLength).toBeLessThanOrEqual(64 * 1024)
    expect(Math.max(thumb.width, thumb.height)).toBeLessThanOrEqual(360)
    expect(thumb.width).toBe(360)
    const before = runs
    await service.invoke("file.thumb", { sessionId, path: "big.png" }, "t2")
    // A hit reads dimensions from the cached JPEG without starting a process.
    expect(runs - before).toBe(0)

    const stat = (await service.invoke("file.stat", { sessionId, path: "big.png" }, "s")).result as { width: number; height: number }
    expect(stat).toMatchObject({ width: 3000, height: 1500 })
    const screen = (await service.invoke("file.stat", { sessionId, path: "big.png", variant: "screen" }, "s2")).result as Record<string, unknown>
    expect(screen).toMatchObject({ mediaType: "image/jpeg", width: 2048, height: 1024, name: "big.jpg" })
    const piece = (await service.invoke("file.get", { sessionId, path: "big.png", variant: "screen", offset: 0, length: 4 }, "g")).result as { bytes: number; data: string }
    expect(piece.bytes).toBe(screen.size as number)
    expect([...Buffer.from(piece.data, "base64").subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff])
  }, 30_000)

  test.skipIf(!onMac)("a PDF thumbnail comes from qlmanage (skipped where Quick Look makes none)", async () => {
    if (!qlWorks) return
    const files = new FileService({ cacheDir: join(cacheRoot, "d"), blobBase: "https://blob.test" })
    const { service, sessionId } = await serviceWith(files)
    const thumb = (await service.invoke("file.thumb", { sessionId, path: "report.pdf" }, "t")).result as { data: string; width: number }
    expect(Buffer.from(thumb.data, "base64").subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
    expect(thumb.width).toBeGreaterThan(0)
  }, 30_000)

  test("a tool that times out is `unsupported`, and the cache trims oldest first past its cap", async () => {
    const slow: ToolRunner = async () => ({ code: 0, stdout: "", timedOut: true })
    const files = new FileService({ cacheDir: join(cacheRoot, "e"), blobBase: "https://blob.test", platform: "darwin", run: slow, cacheLimitBytes: 10 })
    const { service, sessionId } = await serviceWith(files)
    expect((await service.invoke("file.thumb", { sessionId, path: "shot.png" }, "t")).error?.code).toBe("unsupported")
    const dir = join(cacheRoot, "e")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "old.jpg"), "123456")
    writeFileSync(join(dir, "new.jpg"), "123456")
    utimesSync(join(dir, "old.jpg"), new Date(1000), new Date(1000))
    await files.trim()
    expect(existsSync(join(dir, "old.jpg"))).toBe(false)
    expect(existsSync(join(dir, "new.jpg"))).toBe(true)
  })

  test("a newly built preview remains pinned until its caller has read it", async () => {
    const source = join(folder, "pinned.png")
    writeFileSync(source, PNG)
    const dir = join(cacheRoot, "pinned")
    const files = new FileService({
      cacheDir: dir, cacheLimitBytes: 1, blobBase: "https://blob.test", platform: "darwin",
      run: async (argv) => {
        writeFileSync(argv.at(-1)!, PNG)
        return { code: 0, stdout: "", timedOut: false }
      },
    })
    const thumb = await files.thumb({ path: source, name: "pinned.png" })
    expect(thumb).toMatchObject({ data: PNG.toString("base64"), width: 1, height: 1 })
    await files.trim()
    expect(readdirSync(dir)).toEqual([])
  })

  test("an upload thumb or screen copy refuses another name and a symlink before any tool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-preview-"))
    const uploaded = join(dir, "phone.png")
    const other = join(dir, "other.png")
    writeFileSync(uploaded, PNG)
    writeFileSync(other, PNG)
    linkSync(uploaded, join(dir, "alias.png"))
    let runs = 0
    const files = new FileService({
      cacheDir: join(cacheRoot, "snap-link"),
      blobBase: "https://blob.test",
      platform: "darwin",
      run: async (argv) => {
        if (argv[0] === "qlmanage" || argv.includes("--out")) runs += 1
        return { code: 0, stdout: "pixelWidth: 1\n  pixelHeight: 1\n", timedOut: false }
      },
    })
    const located = { path: uploaded, name: "phone.png", singleLink: true }
    await expect(files.thumb(located)).rejects.toMatchObject({ code: "not_file" })
    await expect(files.stat(located, "screen")).rejects.toMatchObject({ code: "not_file" })
    rmSync(uploaded)
    symlinkSync(other, uploaded)
    await expect(files.thumb(located)).rejects.toMatchObject({ code: "not_file" })
    await expect(files.stat(located, "screen")).rejects.toMatchObject({ code: "not_file" })
    expect(runs).toBe(0)
    rmSync(dir, { recursive: true, force: true })
  })

  test("a tool sees the snapshot from when the preview opened, not a later replacement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-preview-"))
    const uploaded = join(dir, "phone.png")
    const original = Buffer.from("original-png")
    writeFileSync(uploaded, original)
    const files = new FileService({
      cacheDir: join(cacheRoot, "snap-swap"),
      blobBase: "https://blob.test",
      platform: "darwin",
      run: async (argv) => {
        if (!argv.includes("--out")) return { code: 0, stdout: "pixelWidth: 1\n  pixelHeight: 1\n", timedOut: false }
        const source = argv[argv.length - 3] as string
        expect(source).not.toBe(uploaded)
        expect(readFileSync(source)).toEqual(original)
        rmSync(uploaded)
        writeFileSync(uploaded, "replaced")
        expect(readFileSync(source)).toEqual(original)
        writeFileSync(uploaded, original)
        writeFileSync(argv[argv.length - 1] as string, Buffer.from([0xff, 0xd8, 0xff, 0x00]))
        return { code: 0, stdout: "", timedOut: false }
      },
    })
    const located = { path: uploaded, name: "phone.png", singleLink: true }
    await files.thumb(located)
    await files.stat(located, "screen")
    rmSync(dir, { recursive: true, force: true })
  })

  test("a snapshot path is removed when the copy fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-preview-"))
    const uploaded = join(dir, "phone.png")
    writeFileSync(uploaded, PNG)
    const cacheDir = join(cacheRoot, "snap-cleanup")
    mkdirSync(cacheDir, { recursive: true })
    const leaked = join(cacheDir, "snap.snap-fixed.tmp.png")
    writeFileSync(leaked, "secret-bytes")
    const ids = ["thumb-temp", "snap-fixed"]
    let n = 0
    const original = crypto.randomUUID.bind(crypto)
    crypto.randomUUID = () => (ids[n++] as ReturnType<typeof crypto.randomUUID> | undefined) ?? original()
    try {
      const files = new FileService({
        cacheDir,
        blobBase: "https://blob.test",
        platform: "darwin",
        run: async () => {
          throw new Error("tool should not run")
        },
      })
      await expect(files.thumb({ path: uploaded, name: "phone.png", singleLink: true })).rejects.toThrow()
      expect(existsSync(leaked)).toBe(false)
      expect(readdirSync(cacheDir).filter((name) => name.startsWith("snap."))).toEqual([])
    } finally {
      crypto.randomUUID = original
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("sips output parses", () => {
    expect(parseSipsSize("/x.png\n  pixelWidth: 3000\n  pixelHeight: 1500\n")).toEqual({ width: 3000, height: 1500 })
    expect(parseSipsSize("nothing")).toBeNull()
  })
})

describe("file.ship and attachment.fetch", () => {
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  const blob = (id: string, token: "uploadToken" | "downloadToken", value: string) => ({
    id,
    [token]: value,
    key: key.toString("base64"),
    nonce: nonce.toString("base64"),
  })

  test("ship encrypts with the phone's key and PUTs once; the phone's sha256 is of the plain file", async () => {
    const lane = fakeBlobLane()
    const files = new FileService({ cacheDir: join(cacheRoot, "f"), blobBase: "https://blob.test", platform: "linux", fetch: lane.impl })
    const { service, sessionId } = await serviceWith(files)
    const id = "blob-0123456789abcdef"
    const shipped = await service.invoke("file.ship", { sessionId, path: "report.pdf", variant: "original", blob: blob(id, "uploadToken", "up") }, "s")
    expect(shipped.result).toEqual({ bytes: PDF.byteLength + 16, sha256: createHash("sha256").update(PDF).digest("hex") })
    expect(lane.calls[0]).toMatchObject({ method: "PUT", url: `https://blob.test/v1/blob/${id}`, auth: "Bearer up" })
    expect(Buffer.from(openSealed(lane.stored.get(id)!, key, nonce))).toEqual(PDF)
    expect(Buffer.from(lane.stored.get(id)!).includes(Buffer.from("%PDF"))).toBe(false)

    const again = await service.invoke("file.ship", { sessionId, path: "report.pdf", blob: blob(id, "uploadToken", "up") }, "s2")
    expect(again.error?.code).toBe("conflict")
    const expired = await service.invoke("file.ship", { sessionId, path: "report.pdf", blob: blob("blob-aaaaaaaaaaaaaaaa", "uploadToken", "old") }, "s3")
    expect(expired.error?.code).toBe("expired")
    lane.setMode("down")
    const down = await service.invoke("file.ship", { sessionId, path: "report.pdf", blob: blob("blob-bbbbbbbbbbbbbbbb", "uploadToken", "up") }, "s4")
    expect(down.error?.code).toBe("blob_unreachable")
    lane.setMode("quota")
    const quota = await service.invoke("file.ship", { sessionId, path: "report.pdf", blob: blob("blob-cccccccccccccccc", "uploadToken", "up") }, "s5")
    expect(quota.error?.code).toBe("quota")
    const bad = await service.invoke("file.ship", { sessionId, path: "report.pdf", blob: { id: "x", uploadToken: "up", key: "AA==", nonce: "AA==" } }, "s6")
    expect(bad.error?.code).toBe("invalid")
  })

  test("an oversized source is rejected before invoking an image converter", async () => {
    const source = join(folder, "oversized-preview.png")
    writeFileSync(source, "")
    truncateSync(source, 50 * 1024 * 1024 + 1)
    const cacheDir = join(cacheRoot, "bounded")
    const seen: string[][] = []
    const files = new FileService({ cacheDir, blobBase: "https://blob.test", platform: "darwin",
      run: async (argv) => {
        seen.push(argv)
        const outPath = argv[argv.indexOf("--out") + 1]
        if (outPath) {
          writeFileSync(outPath, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]))
          return { code: 0, stdout: "", timedOut: false }
        }
        return { code: 1, stdout: "", timedOut: false }
      },
    })
    const located = { path: source, name: "oversized-preview.png" }
    expect(await failure(files.thumb(located))).toBe("too_large")
    expect(await failure(files.stat(located, "screen"))).toBe("too_large")
    expect(seen.length).toBe(0)
    expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([])

    // LAN ({ unlimited: true }) may still generate a thumbnail directly without snapshot copies, while screen stays capped.
    const lanThumb = await files.thumb(located, undefined, false, { unlimited: true })
    expect(lanThumb.mediaType).toBe("image/jpeg")
    expect(seen[0]?.[0]).toBe("sips")
    expect(seen[0]?.includes(source)).toBe(true)
    expect(readdirSync(cacheDir).some((name) => name.includes("snap."))).toBe(false)
    expect(await failure(files.stat(located, "screen", { unlimited: true }))).toBe("too_large")
  })

  test("original file.stat and file.thumb probe oversized in-workspace videos directly while screen stays too_large", async () => {
    const size = 60 * 1024 * 1024
    const source = join(folder, "large-recording.mp4")
    writeFileSync(source, "")
    truncateSync(source, size)
    const seen: string[][] = []
    const cacheDir = join(cacheRoot, "oversized-stat")
    const files = new FileService({ cacheDir, blobBase: "https://blob.test", platform: "darwin",
      run: async (argv) => {
        seen.push(argv)
        if (argv[0] === "/usr/bin/mdimport") {
          return { code: 0, stdout: 'kMDItemDurationSeconds = "25.0";\n', timedOut: false }
        }
        if (argv[0] === "qlmanage") {
          const outDir = argv[argv.indexOf("-o") + 1]!
          writeFileSync(join(outDir, "large-recording.mp4.png"), PNG)
          return { code: 0, stdout: "", timedOut: false }
        }
        if (argv[0] === "sips") {
          const outPath = argv[argv.indexOf("--out") + 1]!
          writeFileSync(outPath, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]))
          return { code: 0, stdout: "", timedOut: false }
        }
        return { code: 1, stdout: "", timedOut: false }
      },
    })
    const located = { path: source, name: "large-recording.mp4" }
    expect(await failure(files.stat(located, "screen"))).toBe("too_large")
    expect(seen.length).toBe(0)

    const info = await files.stat(located, "original")
    expect(info.name).toBe("large-recording.mp4")
    expect(info.size).toBe(size)
    expect(info.mediaType).toBe("video/mp4")
    expect(info.kind).toBe("video")
    expect(typeof info.mtimeMs).toBe("number")
    expect(info.durationMs).toBe(25_000)
    expect(seen.find((argv) => argv[0] === "/usr/bin/mdimport")?.at(-1)).toBe(source)

    const thumb = await files.thumb(located)
    expect(thumb.mediaType).toBe("image/jpeg")
    expect(seen.find((argv) => argv[0] === "qlmanage")?.at(-1)).toBe(source)
    expect(readdirSync(cacheDir).some((name) => name.includes("snap."))).toBe(false)
  })

  test("preview slots queue boundedly and release cleanly when full or when a converter fails", async () => {
    const sources = ["first", "second", "third", "fourth", "fifth", "sixth"].map((name) => {
      const path = join(folder, `preview-${name}.png`)
      writeFileSync(path, PNG)
      return { path, name: `preview-${name}.png` }
    })
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let started = 0
    let active = 0
    let maxActive = 0
    const bounded = new FileService({
      cacheDir: join(cacheRoot, "preview-slots-bounded"), blobBase: "https://blob.test", platform: "darwin", maxPreviewQueue: 1,
      run: async () => {
        started += 1
        active += 1
        maxActive = Math.max(maxActive, active)
        if (started === 4) ready.resolve()
        try {
          await release.promise
          return { code: 1, stdout: "", timedOut: false }
        } finally {
          active -= 1
        }
      },
    })
    const activeBatch = [0, 1, 2, 3].map((i) => failure(bounded.thumb(sources[i]!)))
    let queued!: Promise<string | undefined>
    try {
      await ready.promise
      queued = failure(bounded.thumb(sources[4]!))
      while ((bounded as unknown as { buildWaiters: unknown[] }).buildWaiters.length < 1) {
        await Bun.sleep(1)
      }
      expect(await failure(bounded.thumb(sources[5]!))).toBe("busy")
    } finally {
      release.resolve()
      expect(await Promise.all([...activeBatch, queued])).toEqual([
        "unsupported", "unsupported", "unsupported", "unsupported", "unsupported",
      ])
    }
    expect(maxActive).toBe(4)
    expect(started).toBe(5)
    expect(await failure(bounded.thumb(sources[5]!))).toBe("unsupported")
    expect(readdirSync(join(cacheRoot, "preview-slots-bounded"))).toEqual([])

    let defaultRunning = 0
    let defaultMax = 0
    const queuedAll = new FileService({
      cacheDir: join(cacheRoot, "preview-slots-default"), blobBase: "https://blob.test", platform: "darwin",
      run: async (argv) => {
        defaultRunning += 1
        defaultMax = Math.max(defaultMax, defaultRunning)
        await Bun.sleep(10)
        defaultRunning -= 1
        writeFileSync(argv.at(-1)!, Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
        return { code: 0, stdout: "", timedOut: false }
      },
    })
    expect(MAX_PREVIEW_QUEUE).toBe(32)
    const results = await Promise.all(sources.slice(0, 4).map((src) => queuedAll.thumb(src)))
    expect(results).toHaveLength(4)
    expect(defaultMax).toBe(4)
  })

  test("a session can still open and remove attachments saved before it changed folders", async () => {
    const files = new FileService({ cacheDir: cacheRoot, blobBase: "https://blob.test", platform: "linux" })
    const { service, sessionId } = await serviceWith(files)
    const previous = await saveAttachment(folder, sessionId, "legacy.png", PNG)
    const next = join(folder, "moved-attachments")
    mkdirSync(next, { recursive: true })
    try {
      expect((await service.invoke("session.patch", { id: sessionId, cwd: next }, "move")).type).toBe("result")
      const reply = await service.invoke("attachment.get", { sessionId, attachmentId: previous.id }, "read-old")
      expect(reply.result).toMatchObject({ data: PNG.toString("base64") })
      expect(await service.readAttachment(sessionId, previous.id)).toMatchObject({ mediaType: "image/png" })
      const info = await service.invoke("file.stat", { sessionId, attachmentId: previous.id }, "stat-old")
      expect(info.result).toMatchObject({ name: "legacy.png" })
      await service.uploadAttachment(sessionId, "new.png", PNG)
      expect((await service.invoke("session.delete", { id: sessionId }, "delete")).type).toBe("result")
      expect(existsSync(attachmentDir(folder, sessionId))).toBe(false)
      expect(existsSync(attachmentDir(next, sessionId))).toBe(false)
    } finally {
      await service.shutdown()
    }
  })

  test("a pinned file window refuses to append bytes from a replacement", async () => {
    const files = new FileService({ cacheDir: cacheRoot, blobBase: "https://blob.test", platform: "linux" })
    const { service, sessionId } = await serviceWith(files)
    const path = "versioned-window.txt"
    writeFileSync(join(folder, path), "abcdef")
    const first = await service.invoke("file.get", { sessionId, path, offset: 0, length: 3 }, "first")
    const version = (first.result as { version: string }).version
    expect(version).toMatch(/^[a-f0-9]{64}$/)
    expect(first.result).toMatchObject({ bytes: 6, offset: 0 })
    writeFileSync(join(folder, "new-window.txt"), "UVWXYZ")
    renameSync(join(folder, "new-window.txt"), join(folder, path))
    const next = await service.invoke("file.get", { sessionId, path, offset: 3, length: 3, version }, "next")
    expect(next.error?.code).toBe("file_changed")
    const legacy = await service.invoke("file.get", { sessionId, path, offset: 3, length: 3 }, "legacy")
    expect(legacy.result).toMatchObject({ data: Buffer.from("XYZ").toString("base64") })
    await service.shutdown()
  })

  test("a blob retry is scoped to its original attachment destination", async () => {
    const lane = fakeBlobLane()
    const files = new FileService({ cacheDir: join(cacheRoot, "scoped"), blobBase: "https://blob.test", platform: "linux", fetch: lane.impl })
    const { service, sessionId } = await serviceWith(files)
    const other = await service.invoke("session.create", { cwd: folder, title: "other" }, "other")
    const otherId = (other.result as { session: { id: string } }).session.id
    const sourceId = "blob-scoped-00000000"
    lane.stored.set(sourceId, seal(PNG, key, nonce))
    const fetch = (target: string, request: string, token = "down") => service.invoke(
      "attachment.fetch", { sessionId: target, name: "fixture.png", blob: blob(sourceId, "downloadToken", token) }, request, { deviceKey: "device" },
    )
    const [first, second, retry] = await Promise.all([fetch(sessionId, "a"), fetch(otherId, "b"), fetch(sessionId, "retry")])
    const left = (first.result as { attachment: { id: string } }).attachment
    const right = (second.result as { attachment: { id: string } }).attachment
    expect(left.id).not.toBe(right.id)
    expect(retry.result).toEqual(first.result)
    expect(lane.calls).toHaveLength(2)
    expect((await service.invoke("attachment.get", { sessionId: otherId, attachmentId: right.id }, "read")).type).toBe("result")
    expect((await fetch(sessionId, "changed", "different")).error?.code).toBe("conflict")
    expect(lane.calls).toHaveLength(2)
    await service.shutdown()
  })

  test("blob body deadlines release slots and never save an unfinished download", async () => {
    let cancelled = 0
    let saved = 0
    const files = new FileService({
      cacheDir: cacheRoot, blobBase: "https://blob.test", transferTimeoutMs: 35,
      fetch: (async () => new Response(new ReadableStream({
        cancel() { cancelled += 1 },
      }))) as unknown as typeof fetch,
    })
    const destination = { deviceKey: "device", sessionId: "session", cwd: folder, name: "fixture.png", generation: 1 }
    const save = async () => { saved += 1; return { id: "attachment", name: "fixture.png", bytes: 0 } }
    const begin = (id: string) => failure(files.fetchAttachment(destination, blob(id, "downloadToken", "down"), save))
    const active = ["first", "second", "third", "fourth"].map((n) => begin(`blob-budget-${n.padEnd(8, "0")}`))
    expect(await begin("blob-budget-fifth000")).toBe("busy")
    expect(await Promise.all(active)).toEqual(["blob_timeout", "blob_timeout", "blob_timeout", "blob_timeout"])
    expect(await begin("blob-budget-fifth000")).toBe("blob_timeout")
    expect(cancelled).toBe(5)
    expect(saved).toBe(0)
  })

  // Third review: the whole blob was buffered before the 50 MB cap was checked.
  test("fetch stops reading an oversized blob at the cap instead of buffering it", async () => {
    const chunk = new Uint8Array(1024 * 1024)
    const total = 80
    let pulled = 0
    const oversized = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled >= total * chunk.byteLength) return controller.close()
            pulled += chunk.byteLength
            controller.enqueue(chunk)
          },
        }),
      )) as unknown as typeof fetch
    const files = new FileService({ cacheDir: join(cacheRoot, "oversized"), blobBase: "https://blob.test", platform: "linux", fetch: oversized })
    let saved = false
    const destination = { deviceKey: "fixture", sessionId: "session", generation: 0, cwd: folder, name: "fixture.png" }
    const code = await failure(files.fetchAttachment(destination, blob("blob-oversized-00000", "downloadToken", "down"), async () => {
      saved = true
      return { id: "x", name: "x", bytes: 0 }
    }))
    expect(code).toBe("too_large")
    expect(saved).toBe(false)
    expect(pulled).toBeLessThan(total * chunk.byteLength)

    const declared = (async () => new Response("x", { headers: { "content-length": String(60 * 1024 * 1024) } })) as unknown as typeof fetch
    const early = new FileService({ cacheDir: join(cacheRoot, "declared"), blobBase: "https://blob.test", platform: "linux", fetch: declared })
    expect(await failure(early.fetchAttachment(destination, blob("blob-declared-000000", "downloadToken", "down"), async () => ({ id: "x", name: "x", bytes: 0 })))).toBe("too_large")
  })

  test("fetch pulls, decrypts and saves once per identical request; a tampered blob is refused", async () => {
    const lane = fakeBlobLane()
    const files = new FileService({ cacheDir: join(cacheRoot, "g"), blobBase: "https://blob.test", platform: "linux", fetch: lane.impl })
    const { service, sessionId } = await serviceWith(files)
    const id = "blob-fedcba9876543210"
    lane.stored.set(id, seal(PNG, key, nonce))
    const params = { sessionId, name: "from-phone.png", blob: blob(id, "downloadToken", "down") }
    const first = (await service.invoke("attachment.fetch", params, "f1")).result as { attachment: { id: string; name: string; bytes: number } }
    expect(first.attachment).toMatchObject({ name: "from-phone.png", bytes: PNG.byteLength })
    const retry = (await service.invoke("attachment.fetch", params, "f2")).result as { attachment: { id: string } }
    expect(retry.attachment.id).toBe(first.attachment.id)
    const dir = join(folder, ".rudder", "attachments", sessionId)
    expect(readdirSync(dir)).toHaveLength(1)
    expect(statSync(join(dir, readdirSync(dir)[0]!)).size).toBe(PNG.byteLength)

    const tampered = seal(PNG, key, nonce)
    tampered[0] = tampered[0]! ^ 1
    lane.stored.set("blob-tampered-000000", tampered)
    const refused = await service.invoke("attachment.fetch", { ...params, blob: blob("blob-tampered-000000", "downloadToken", "down") }, "f3")
    expect(refused.error?.code).toBe("invalid")
  })
})

describe("UNC paths on Windows (a `//` spelling stands in; macOS reads it as `/`)", () => {
  test("a UNC path outside the session folder is refused before any lookup", async () => {
    // A lookup of a missing host answers not_found; the guard answers forbidden without one.
    for (const unc of ["//evil.example/share/a.png", "//evil.example/share/notes.txt"]) {
      expect(await failure(resolveInside(folder, unc, { windows: false }))).toBe("not_found")
      const refused = await resolveInside(folder, unc, { windows: true }).catch((error: { code?: string; message: string }) => error)
      expect(refused).toMatchObject({ code: "forbidden", message: `${unc.split("/").pop()} is outside the session folder` })
    }
  })

  test("an NT namespace path is refused before any lookup", async () => {
    for (const path of ["\\??\\UNC\\host\\share\\x.png", "\\??\\C:\\x.png", "\\\\?\\UNC\\host\\share\\x.png"]) {
      expect(await failure(resolveInside(folder, path, { windows: false }))).toBe("not_found")
      expect(await failure(resolveInside(folder, path, { windows: true }))).toBe("forbidden")
    }
  })

  test("a UNC path inside a UNC session folder still resolves", async () => {
    const uncFolder = `/${folder}`
    expect(await resolveInside(uncFolder, `${uncFolder}/shot.png`, { windows: true })).toEndWith("/shot.png")
  })
})

describe("stat and the preview cache stop redoing whole-file work", () => {
  const tinyRun = (calls: string[]): ToolRunner => async (argv) => {
    calls.push(argv[0]!)
    if (argv.includes("--out")) writeFileSync(argv.at(-1)!, PNG)
    return { code: 0, stdout: "pixelWidth: 7\n  pixelHeight: 9\n", timedOut: false }
  }
  const mac = (dir: string, run: ToolRunner, extra: Record<string, unknown> = {}) =>
    new FileService({ cacheDir: join(cacheRoot, dir), blobBase: "https://blob.test", platform: "darwin", run, ...extra })

  test("statOfAPngReadsTheHeaderWithoutACopy", async () => {
    const calls: string[] = []
    const stat = await mac("hdr", tinyRun(calls)).stat({ path: join(folder, "shot.png"), name: "shot.png" })
    expect(calls).toEqual([])
    expect(stat).toMatchObject({ width: 1, height: 1 })
  })

  test("aRepeatedStatIsServedFromTheMetadataCache", async () => {
    const video = join(folder, "clip.mp4")
    writeFileSync(video, "not really a video")
    const calls: string[] = []
    const files = mac("meta", async (argv) => {
      calls.push(argv[0]!)
      return { code: 0, stdout: "kMDItemDurationSeconds = 2.5;\n", timedOut: false }
    })
    const located = { path: video, name: "clip.mp4" }
    const first = await files.stat(located)
    const second = await files.stat(located)
    expect(calls.filter((c) => c.endsWith("mdimport"))).toHaveLength(1)
    expect(second.durationMs).toBe(2500)
    expect(first.durationMs).toBe(2500)
  })

  test("aThirdConcurrentStatWaitsInsteadOfDroppingDimensions", async () => {
    const paths = [0, 1, 2].map((i) => {
      const path = join(folder, `wait-${i}.heic`)
      writeFileSync(path, `heic-${i}`)
      return { path, name: `wait-${i}.heic` }
    })
    const files = mac("wait", async () => {
      await new Promise((done) => setTimeout(done, 30))
      return { code: 0, stdout: "pixelWidth: 7\n  pixelHeight: 9\n", timedOut: false }
    })
    const stats = await Promise.all(paths.map((located) => files.stat(located)))
    expect(stats.map((s) => s.width)).toEqual([7, 7, 7])
  })

  test("aHungMetadataProbeTimesOutInsteadOfBlockingLaterStats", async () => {
    const paths = [0, 1, 2].map((i) => {
      const path = join(folder, `hung-${i}.heic`)
      writeFileSync(path, `heic-${i}`)
      return { path, name: `hung-${i}.heic` }
    })
    let calls = 0
    // The first two probes never answer (an offline NAS); they fill both slots.
    const files = mac("hung", async () => {
      calls += 1
      if (calls <= 2) await new Promise(() => {})
      return { code: 0, stdout: "pixelWidth: 7\n  pixelHeight: 9\n", timedOut: false }
    }, { metadataTimeoutMs: 150 })
    const hung = [files.stat(paths[0]!), files.stat(paths[1]!)]
    while (calls < 2) await Bun.sleep(5)
    const third = await Promise.race([files.stat(paths[2]!), Bun.sleep(3_000).then(() => "blocked" as const)])
    expect(third).not.toBe("blocked")
    expect((third as { width?: number }).width).toBe(7)
    // A timed-out probe still answers the stat, without dimensions.
    expect((await hung[0]!).width).toBeUndefined()
    await hung[1]
  })

  test("buildsUnderTheBudgetDoNotRescanTheCache", async () => {
    const dir = join(cacheRoot, "budget")
    const files = new FileService({ cacheDir: dir, blobBase: "https://blob.test", platform: "darwin", run: tinyRun([]) })
    const spy = spyOn(fsp, "readdir")
    try {
      for (let i = 0; i < 10; i++) {
        const path = join(folder, `budget-${i}.png`)
        writeFileSync(path, Buffer.concat([PNG, Buffer.from([i])]))
        await files.thumb({ path, name: `budget-${i}.png` })
      }
      await Bun.sleep(100)
      expect(spy.mock.calls.filter(([d]) => d === dir)).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })

  test.skipIf(!onMac)("high-res 720px bubble thumbs keep distinct cache entries, avoid upscaling, skip sips on small normal JPEGs, and stat exposes cached screenSize only", async () => {
    const commands: string[][] = []
    const trackingRun: ToolRunner = async (argv, timeoutMs) => {
      commands.push(argv)
      const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", timeout: timeoutMs })
      const stdout = await new Response(proc.stdout).text()
      return { code: await proc.exited, stdout, timedOut: false }
    }
    const big = join(folder, "big-720.png")
    Bun.spawnSync(["sips", "-z", "1200", "1600", join(folder, "shot.png"), "--out", big])
    const smallJpg = join(folder, "small-normal.jpg")
    Bun.spawnSync(["sips", "-s", "format", "jpeg", "-z", "200", "320", join(folder, "shot.png"), "--out", smallJpg])
    const files = new FileService({ cacheDir: join(cacheRoot, "thumb720"), blobBase: "https://blob.test", run: trackingRun })
    const { service, sessionId } = await serviceWith(files)

    // Initial stat has no cached screenSize and runs zero sips subprocesses.
    const statBefore = (await service.invoke("file.stat", { sessionId, path: "big-720.png" }, "s1")).result as Record<string, unknown>
    expect(statBefore.screenSize).toBeUndefined()
    expect(commands).toHaveLength(0)

    const t360 = (await service.invoke("file.thumb", { sessionId, path: "big-720.png" }, "t360")).result as { width: number; data: string }
    const t720 = (await service.invoke("file.thumb", { sessionId, path: "big-720.png", maxEdge: 720 }, "t720")).result as { width: number; data: string }
    expect(t360.width).toBe(360)
    expect(t720.width).toBe(720)
    expect(Buffer.from(t720.data, "base64").byteLength).toBeLessThanOrEqual(128 * 1024)

    // Building screen copy skips `sips -g` via headerDimensions, and subsequent original stat reports cached screenSize.
    const commandsBeforeScreen = commands.length
    const screen = (await service.invoke("file.stat", { sessionId, path: "big-720.png", variant: "screen" }, "ss")).result as { size: number }
    const screenCommands = commands.slice(commandsBeforeScreen)
    expect(screenCommands.some((argv) => argv.includes("-g"))).toBe(false)
    const statAfter = (await service.invoke("file.stat", { sessionId, path: "big-720.png" }, "s2")).result as Record<string, unknown>
    expect(statAfter.screenSize).toBe(screen.size)

    // Small normal-orientation JPEG <= 720px and <= 128 KB passes straight through without spawning sips.
    const commandsBeforeSmall = commands.length
    const smallThumb = (await service.invoke("file.thumb", { sessionId, path: "small-normal.jpg", maxEdge: 720 }, "ts")).result as { width: number; height: number; data: string }
    expect(commands.length - commandsBeforeSmall).toBe(0)
    expect(smallThumb.width).toBe(320)
    expect(smallThumb.height).toBe(200)
    expect(Buffer.from(smallThumb.data, "base64")).toEqual(readFileSync(smallJpg))
  }, 30_000)

  test("makeThumb skips -Z when source dimensions are already <= target edge and screenBytes downsizes large PNGs", async () => {
    const argvSeen: string[][] = []
    const files = new FileService({
      cacheDir: join(cacheRoot, "no-upscale"), blobBase: "https://blob.test", platform: "darwin",
      run: async (argv) => {
        argvSeen.push(argv)
        writeFileSync(argv.at(-1)!, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))
        return { code: 0, stdout: "", timedOut: false }
      },
    })
    const smallPng = join(folder, "small-100.png")
    const head = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head)
    head.writeUInt32BE(13, 8)
    head.write("IHDR", 12, "ascii")
    head.writeUInt32BE(100, 16)
    head.writeUInt32BE(80, 20)
    writeFileSync(smallPng, Buffer.concat([head, Buffer.alloc(32)]))
    await files.thumb({ path: smallPng, name: "small-100.png" }, 720)
    expect(argvSeen).toHaveLength(1)
    expect(argvSeen[0]).not.toContain("-Z")

    const hugePng = Buffer.concat([head, Buffer.alloc(300 * 1024)])
    hugePng.writeUInt32BE(4000, 16)
    hugePng.writeUInt32BE(3000, 20)
    const screen = await files.screenBytes(hugePng, "huge.png", "s:t:after:huge.png")
    expect(screen.byteLength).toBeLessThan(hugePng.byteLength)
    expect(argvSeen[1]).toContain("-Z")
    expect(argvSeen[1]).toContain("2048")
  })

  test("blob.base strictly enforces allowedBlobBases origins and blocks SSRF targets", async () => {
    const requested: string[] = []
    const files = new FileService({
      cacheDir: join(cacheRoot, "blob-allowlist"),
      blobBase: "https://api.rudderagents.com",
      allowedBlobBases: ["https://relay-hk.rudderagents.com"],
      platform: "linux",
      fetch: (async (url: string | URL | Request) => {
        requested.push(String(url))
        return new Response(JSON.stringify({ id: "blob-allow-00000000" }), { status: 201 })
      }) as unknown as typeof fetch,
    })
    const { service, sessionId } = await serviceWith(files)
    const blobArg = {
      id: "blob-allow-00000000",
      uploadToken: "tok",
      key: Buffer.alloc(32, 1).toString("base64"),
      nonce: Buffer.alloc(12, 2).toString("base64"),
    }
    try {
      const ok = await service.invoke("file.ship", {
        sessionId,
        path: "shot.png",
        blob: { ...blobArg, base: "https://relay-hk.rudderagents.com" },
      }, "ok")
      expect(ok.type).toBe("result")
      expect(requested).toEqual(["https://relay-hk.rudderagents.com/v1/blob/blob-allow-00000000"])

      for (const bad of [
        "https://evil.example",
        "https://relay-hk.rudderagents.com/extra",
        "https://relay-hk.rudderagents.com?q=1",
        "https://user@relay-hk.rudderagents.com",
        123,
      ]) {
        const res = await service.invoke("file.ship", {
          sessionId,
          path: "shot.png",
          blob: { ...blobArg, base: bad },
        }, `bad-${String(bad)}`)
        expect(res.type).toBe("error")
        expect(res.error?.code).toBe("invalid")
      }
      expect(requested).toHaveLength(1)
    } finally {
      await service.shutdown()
    }
  })

  test.skipIf(!onMac)("native ImageIO FFI encodes thumbs and screen copies without spawning sips and reports passthrough screenSize", async () => {
    const big = join(folder, "native-big.png")
    Bun.spawnSync(["sips", "-z", "1200", "1600", join(folder, "shot.png"), "--out", big])
    const smallJpg = join(folder, "native-small.jpg")
    Bun.spawnSync(["sips", "-s", "format", "jpeg", "-z", "200", "320", join(folder, "shot.png"), "--out", smallJpg])

    const files = new FileService({ cacheDir: join(cacheRoot, "native-imageio"), blobBase: "https://blob.test" })
    const { service, sessionId } = await serviceWith(files)
    try {
      const t720 = await service.invoke("file.thumb", { sessionId, path: "native-big.png", maxEdge: 720 }, "t720")
      expect(t720.type).toBe("result")
      const jpg = Buffer.from((t720.result as { data: string }).data, "base64")
      expect(jpg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
      expect((t720.result as { width: number }).width).toBe(720)

      const smallStat = (await service.invoke("file.stat", { sessionId, path: "native-small.jpg" }, "ss")).result as Record<string, unknown>
      expect(smallStat.screenSize).toBe(readFileSync(smallJpg).byteLength)
    } finally {
      await service.shutdown()
    }
  }, 30_000)

  test("external non-protected media/files and hidden-dir verified media work while secrets, fakes, /etc, and relative escapes stay forbidden", async () => {
    const extDir = mkdtempSync(join(tmpdir(), "rudder-ext-ok-"))
    const hiddenDir = join(extDir, ".gemini", "scratch")
    mkdirSync(hiddenDir, { recursive: true })
    const validMp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d])
    const validMp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0])
    const validWav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])
    const extVideo = join(extDir, "recording.MP4")
    const extPdf = join(extDir, "report.pdf")
    const extAudio = join(extDir, "clip.mp3")
    const extWav = join(extDir, "tone.wav")
    const hiddenVideo = join(hiddenDir, "preview.mp4")
    const hiddenPdf = join(hiddenDir, "notes.pdf")
    const hiddenFakeVideo = join(hiddenDir, "fake.mp4")
    const hiddenSecret = join(hiddenDir, ".env")
    const fakeKey = join(extDir, ".ssh")
    mkdirSync(fakeKey, { recursive: true })
    const sshKey = join(fakeKey, "id_ed25519")
    writeFileSync(extVideo, validMp4)
    writeFileSync(extPdf, PDF)
    writeFileSync(extAudio, validMp3)
    writeFileSync(extWav, validWav)
    writeFileSync(hiddenVideo, validMp4)
    writeFileSync(hiddenPdf, PDF)
    writeFileSync(hiddenFakeVideo, "TOKEN=secret")
    writeFileSync(hiddenSecret, "SECRET=1")
    writeFileSync(sshKey, "PRIVATE KEY")
    try {
      const files = new FileService({ cacheDir: join(cacheRoot, "ext-media"), blobBase: "https://blob.test", platform: "linux" })
      const { service, sessionId } = await serviceWith(files)
      for (const path of [extVideo, extPdf, extAudio, extWav, hiddenVideo, hiddenPdf]) {
        const res = await service.invoke("file.stat", { sessionId, path }, `stat-${path}`)
        expect(res.type).toBe("result")
      }
      const vidStat = (await service.invoke("file.stat", { sessionId, path: extVideo }, "vs")).result as Record<string, unknown>
      expect(vidStat).toMatchObject({ kind: "video", mediaType: "video/mp4", size: validMp4.byteLength })
      const audStat = (await service.invoke("file.stat", { sessionId, path: extAudio }, "as")).result as Record<string, unknown>
      expect(audStat).toMatchObject({ mediaType: "audio/mpeg", size: validMp3.byteLength })

      // Hidden fake media/polyglots, hidden secrets, sensitive ~/Library, OS sensitive paths, ~/.. escapes, and dangling symlinks stay forbidden.
      const fakeId3Wav = join(hiddenDir, "id3.wav")
      const fakeId3Mp3 = join(hiddenDir, "id3.mp3")
      const fakeAac = join(hiddenDir, "fake.aac")
      const heicAsMp4 = join(hiddenDir, "heic.mp4")
      const bareFreeMp4 = join(hiddenDir, "free.mp4")
      const fakePdf = join(hiddenDir, "bad.pdf")
      const cwdHiddenDir = join(folder, ".hidden-magic")
      mkdirSync(cwdHiddenDir, { recursive: true })
      const fakeCwdJpg = join(cwdHiddenDir, "secret.jpg")
      const danglingLink = join(folder, "dangling-etc.txt")
      writeFileSync(fakeId3Wav, Buffer.from("ID3SECRET"))
      writeFileSync(fakeId3Mp3, Buffer.from("ID3SECRET_BYTES"))
      writeFileSync(fakeAac, Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x00, 0x00, 0x53, 0x45, 0x43, 0x52, 0x45, 0x54]))
      writeFileSync(heicAsMp4, Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 0x68, 0x65, 0x69, 0x63, 0x6d, 0x69, 0x66, 0x31]))
      writeFileSync(bareFreeMp4, Buffer.from([0, 0, 0, 0x10, 0x66, 0x72, 0x65, 0x65, 0, 0, 0, 0, 0, 0, 0, 0]))
      writeFileSync(fakePdf, Buffer.from("%PDF-XSECRET"))
      writeFileSync(fakeCwdJpg, Buffer.from([0xff, 0xd8, 0xff, 0x53, 0x45, 0x43, 0x52, 0x45, 0x54]))
      symlinkSync("/etc/rudder-missing-secret", danglingLink)
      const relEscape = join(folder, "..", "rel-escape.mp4")
      writeFileSync(relEscape, validMp4)
      try {
        for (const blocked of [
          hiddenFakeVideo,
          hiddenSecret,
          sshKey,
          fakeId3Wav,
          fakeId3Mp3,
          fakeAac,
          heicAsMp4,
          bareFreeMp4,
          fakePdf,
          join(".hidden-magic", "secret.jpg"),
          "dangling-etc.txt",
          "/etc/hosts",
          "/tmp/../etc/rudder-nonexistent-secret",
          "~/../etc/hosts",
          "~/Library/Safari/History.db",
          "~/Library/Safari/NonExistentRudderProbe.db",
          "~/Library/Application Support/Google/Chrome/Default/Cookies",
          "../rel-escape.mp4",
        ]) {
          const res = await service.invoke("file.stat", { sessionId, path: blocked }, `blk-${blocked}`)
          expect(res.error?.code).toBe("forbidden")
        }
        expect(isSensitiveUserLibraryPath(join(homedir(), "Library", "Safari", "History.db"), false)).toBe(true)
        expect(isSensitiveUserLibraryPath(join(homedir(), "Library", "Mobile Documents", "com~apple~CloudDocs", "demo.mp4"), false)).toBe(false)
      } finally {
        rmSync(relEscape, { force: true })
        rmSync(danglingLink, { force: true })
        rmSync(cwdHiddenDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(extDir, { recursive: true, force: true })
    }
  })

  test("oversized >50 MB video/PDF stat and thumb work directly off-LAN while other, ship, screen, slice, and external images stay capped", async () => {
    const size = 60 * 1024 * 1024
    const buf = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d])
    const largePath = join(folder, "lan-large.mp4")
    const largePdf = join(folder, "large.pdf")
    const largeLog = join(folder, "big.log")
    const nestedDir = join(folder, "nested", "ep002")
    const nestedPath = join(nestedDir, "video.mp4")
    const swapDir = join(folder, "nested", "swap-ep")
    const swapTargetDir = join(folder, "nested", "swap-real")
    const swapPath = join(swapDir, "video.mp4")
    const extDir = mkdtempSync(join(tmpdir(), "rudder-ext-large-"))
    const extPath = join(extDir, "icloud-video.mp4")
    const extBigImg = join(extDir, "external-over-8mb.png")
    const hiddenExtDir = join(extDir, ".hidden-img")
    const hiddenBigImg = join(hiddenExtDir, "hidden-over-50mb.png")
    mkdirSync(nestedDir, { recursive: true })
    mkdirSync(swapDir, { recursive: true })
    mkdirSync(swapTargetDir, { recursive: true })
    mkdirSync(hiddenExtDir, { recursive: true })
    for (const target of [largePath, nestedPath, swapPath, extPath]) {
      writeFileSync(target, buf)
      truncateSync(target, size)
    }
    writeFileSync(largePdf, PDF)
    truncateSync(largePdf, size)
    writeFileSync(largeLog, "log-entry\n")
    truncateSync(largeLog, size)
    writeFileSync(extBigImg, PNG)
    truncateSync(extBigImg, 9 * 1024 * 1024)
    writeFileSync(hiddenBigImg, PNG)
    truncateSync(hiddenBigImg, size)
    const backslashDir = process.platform === "win32" ? null : join(folder, "nested", "foo\\bar")
    const backslashVideo = backslashDir ? join(backslashDir, "video.mp4") : null
    if (backslashDir && backslashVideo) {
      mkdirSync(backslashDir, { recursive: true })
      writeFileSync(backslashVideo, buf)
      truncateSync(backslashVideo, size)
    }
    const cacheDir = join(cacheRoot, "lan-unlimited")
    const seenArgs: string[][] = []
    let swapOnQl = false
    const runner: ToolRunner = async (argv) => {
      seenArgs.push(argv)
      if (argv[0] === "/usr/bin/mdimport") {
        return { code: 0, stdout: 'kMDItemDurationSeconds = "12.5";\n', timedOut: false }
      }
      if (argv[0] === "qlmanage") {
        const input = argv[argv.length - 1]!
        if (swapOnQl && input === realpathSync(swapPath)) {
          renameSync(swapDir, join(folder, "nested", "swap-old"))
          symlinkSync(swapTargetDir, swapDir)
        }
        const outDir = argv[argv.indexOf("-o") + 1]!
        writeFileSync(join(outDir, `${input.split("/").pop()!}.png`), PNG)
        return { code: 0, stdout: "", timedOut: false }
      }
      if (argv[0] === "sips") {
        const outPath = argv[argv.indexOf("--out") + 1]!
        writeFileSync(outPath, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]))
        return { code: 0, stdout: "", timedOut: false }
      }
      return { code: 1, stdout: "", timedOut: false }
    }
    const files = new FileService({ cacheDir, blobBase: "https://blob.test", platform: "darwin", run: runner })
    const { service, sessionId } = await serviceWith(files)
    try {
      // Off-LAN: stat (durationMs) and thumb (<= 64 KB JPEG via direct path) succeed for root, nested, and external >50 MB videos.
      for (const [label, targetPath, expectedReal] of [
        ["root", "lan-large.mp4", realpathSync(largePath)],
        ["nested", "nested/ep002/video.mp4", realpathSync(nestedPath)],
        ["external", extPath, realpathSync(extPath)],
      ] as const) {
        seenArgs.length = 0
        const remoteStat = (await service.invoke("file.stat", { sessionId, path: targetPath }, `rs-${label}`, { lan: false })).result as Record<string, unknown>
        expect(remoteStat).toMatchObject({ size, kind: "video", durationMs: 12_500 })
        expect(seenArgs.find((argv) => argv[0] === "/usr/bin/mdimport")?.at(-1)).toBe(expectedReal)

        const remoteThumb = await service.invoke("file.thumb", { sessionId, path: targetPath }, `rt-${label}`, { lan: false })
        expect(remoteThumb.type).toBe("result")
        const jpg = Buffer.from((remoteThumb.result as { data: string }).data, "base64")
        expect(jpg.byteLength).toBeLessThanOrEqual(64 * 1024)
        expect(seenArgs.find((argv) => argv[0] === "qlmanage")?.at(-1)).toBe(expectedReal)

        expect((await service.invoke("file.get", { sessionId, path: targetPath, offset: 0, length: 16 }, `rg-${label}`, { lan: false })).error?.code).toBe("too_large")
        expect((await service.invoke("file.stat", { sessionId, path: targetPath, variant: "screen" }, `rscr-${label}`, { lan: false })).error?.code).toBe("too_large")
      }

      // Off-LAN: >50 MB PDF thumb works directly without snapshots.
      seenArgs.length = 0
      const pdfThumb = await service.invoke("file.thumb", { sessionId, path: "large.pdf" }, "rt-pdf", { lan: false })
      expect(pdfThumb.type).toBe("result")
      expect(seenArgs.find((argv) => argv[0] === "qlmanage")?.at(-1)).toBe(realpathSync(largePdf))

      // Off-LAN: >50 MB `other` thumb stays capped at 50 MB, while LAN succeeds directly.
      expect((await service.invoke("file.thumb", { sessionId, path: "big.log" }, "rt-log", { lan: false })).error?.code).toBe("too_large")
      expect((await service.invoke("file.thumb", { sessionId, path: "big.log" }, "lt-log", { lan: true })).type).toBe("result")

      // Off-LAN: file.ship >50 MB, external image >8 MB, and hidden external image >50 MB stay capped.
      const shipBlob = {
        id: "blob-dddddddddddddddd",
        uploadToken: "up",
        key: Buffer.alloc(32).toString("base64"),
        nonce: Buffer.alloc(12).toString("base64"),
      }
      expect((await service.invoke("file.ship", { sessionId, path: "lan-large.mp4", blob: shipBlob }, "rs-ship", { lan: false })).error?.code).toBe("too_large")
      expect((await service.invoke("file.stat", { sessionId, path: extBigImg }, "rs-ext-img", { lan: false })).error?.code).toBe("too_large")
      expect((await service.invoke("file.thumb", { sessionId, path: extBigImg }, "rt-ext-img", { lan: false })).error?.code).toBe("too_large")
      expect((await service.invoke("file.stat", { sessionId, path: hiddenBigImg }, "rs-hid-img", { lan: false })).error?.code).toBe("too_large")
      expect((await service.invoke("file.thumb", { sessionId, path: hiddenBigImg }, "rt-hid-img", { lan: false })).error?.code).toBe("too_large")

      // POSIX directory containing a literal backslash passes verifyDirectPathIdentity without splitting on `\`.
      // (Open handle directly because Bun 1.4.3 realpath() on macOS throws ENOENT for literal `\` in POSIX paths.)
      if (backslashVideo) {
        const realRoot = realpathSync(folder)
        const backslashPath = join(realRoot, "nested", "foo\\bar", "video.mp4")
        const backslashLocated = {
          path: backslashPath,
          name: "video.mp4",
          access: { root: { path: realRoot, identity: await fsp.lstat(realRoot, { bigint: true }) } },
        }
        const handle = await fsp.open(backslashPath, "r")
        try {
          const verify = files as unknown as { verifyDirectPathIdentity: (located: typeof backslashLocated, source: typeof handle) => Promise<string> }
          const digest = await verify.verifyDirectPathIdentity(backslashLocated, handle)
          expect(digest.split("|").length).toBeGreaterThanOrEqual(4)
        } finally {
          await handle.close()
        }
      }

      // LAN: nested subdirectory >50 MB stat, thumb, and slice past 50 MB all succeed without snapshot copies.
      const lanNestedStat = (await service.invoke("file.stat", { sessionId, path: "nested/ep002/video.mp4" }, "ls-nested", { lan: true })).result as Record<string, unknown>
      expect(lanNestedStat).toMatchObject({ size, kind: "video", durationMs: 12_500 })
      const lanNestedThumb = await service.invoke("file.thumb", { sessionId, path: "nested/ep002/video.mp4" }, "lt-nested", { lan: true })
      expect(lanNestedThumb.type).toBe("result")
      const tail = (await service.invoke("file.get", { sessionId, path: "nested/ep002/video.mp4", offset: size - 16, length: 16 }, "lg-nested", { lan: true })).result as { bytes: number; offset: number; data: string }
      expect(tail.bytes).toBe(size)
      expect(tail.offset).toBe(size - 16)
      expect(Buffer.from(tail.data, "base64").byteLength).toBe(16)
      expect(readdirSync(cacheDir).some((name) => name.includes("snap."))).toBe(false)

      // Security regression: swapping an intermediate directory for a symlink during qlmanage fails with file_changed.
      swapOnQl = true
      const swapped = await service.invoke("file.thumb", { sessionId, path: "nested/swap-ep/video.mp4" }, "lt-swap", { lan: false })
      expect(swapped.error?.code).toBe("file_changed")
    } finally {
      rmSync(largePdf, { force: true })
      rmSync(largeLog, { force: true })
      rmSync(extDir, { recursive: true, force: true })
      rmSync(join(folder, "nested"), { recursive: true, force: true })
      await service.shutdown()
    }
  })
})
