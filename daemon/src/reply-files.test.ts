import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"
import { createFakeAdapter } from "./adapter/fake"
import { FileService } from "./file-service"
import { ABSOLUTE_MENTION_WIN32, directoryProbe, picturePlacesInReply, readReply, replyPictureForMention, replyReads, touchedPicturePlaces } from "./reply-files"
import { SessionService } from "./session-service"
import { Store } from "./store"
import { collectTurnImages, TURN_IMAGE_MAX, TurnImageScan } from "./turn-images"
import { protectedRoots, WORKSPACE_ROOT } from "./workspace"

// 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64")

let folder: string
let shots: string
let cacheRoot: string
let home: string

// The owner's TF 117 reply: a folder in inline code, then bare picture names in inline code.
const ownerReply = (dir: string) =>
  [
    `截图都在 \`${dir}/\` 里：`,
    "",
    "- 未登录深色：`set-signedout-dark-zh.png`",
    "- 免费浅色：`signed-free-light-zh.png`",
    "- Pro 深色：`pro-free-dark-zh.png`",
  ].join("\n")

beforeAll(() => {
  folder = mkdtempSync(join(WORKSPACE_ROOT, "reply-files-"))
  shots = mkdtempSync(join(tmpdir(), "rudder-v151-"))
  mkdirSync(join(shots, "shots"))
  cacheRoot = mkdtempSync(join(tmpdir(), "reply-files-thumbs-"))
  home = mkdtempSync(join(homedir(), "reply-files-home-"))
  writeFileSync(join(home, "tilde.png"), PNG)
  writeFileSync(join(folder, "broken.png"), "not a picture either")
  Bun.spawnSync(["mkfifo", join(shots, "shots", "pipe.png")])
  for (const name of ["set-signedout-dark-zh.png", "signed-free-light-zh.png", "pro-free-dark-zh.png"]) {
    writeFileSync(join(shots, "shots", name), PNG)
  }
  writeFileSync(join(shots, "shots", "notes.txt"), "plain words")
  writeFileSync(join(shots, "shots", "fake.png"), "not a picture")
  mkdirSync(join(shots, ".private"))
  writeFileSync(join(shots, ".private", "hidden.png"), PNG)
  symlinkSync(join(shots, "shots", "set-signedout-dark-zh.png"), join(shots, "alias.png"))
})

test("an encoded picture extension passes the same turn gate as its decoded destination", async () => {
  const scan = new TurnImageScan()
  scan.noteText("m", "![preview](shots/preview%2Epng)")
  expect(scan.isEmpty).toBe(false)
  expect(await scan.pictures()).toEqual([{ picture: { explicitPath: "shots/preview.png" }, messageId: "m" }])
})

test("local Markdown links and images resolve their decoded destinations with titles and parentheses", async () => {
  for (const text of [
    '[open](shots/sample%20(1).png "preview")',
    '![preview](<shots/sample (1).png> "preview")',
    '![preview](shots/sample%20(1)%2Epng)',
    String.raw`![preview](shots/sample%20\(1\).png)`,
  ]) {
    const scan = new TurnImageScan()
    scan.noteText("m", text)
    expect(scan.isEmpty).toBe(false)
    expect(await scan.pictures()).toEqual([{ picture: { explicitPath: "shots/sample (1).png" }, messageId: "m" }])
  }
})

test("a later directory cannot change where an earlier bare picture looks first", async () => {
  const reply = await readReply("/tmp/one/ first.png /tmp/two/ next.png")
  expect(reply.pictures).toEqual([
    { bareName: "first.png", directories: ["/tmp/one"] },
    { bareName: "next.png", directories: ["/tmp/two", "/tmp/one"] },
  ])
})

afterAll(() => {
  for (const path of [folder, shots, cacheRoot, home]) rmSync(path, { recursive: true, force: true })
})

async function serviceWithReply(text: string, cwd = folder) {
  const store = new Store(":memory:")
  const files = new FileService({ cacheDir: join(cacheRoot, crypto.randomUUID()), blobBase: "https://blob.test", platform: "linux" })
  const service = new SessionService(store, createFakeAdapter(), () => {}, { files })
  const created = await service.invoke("session.create", { cwd, title: "files" }, "c")
  const sessionId = (created.result as { session: { id: string } }).session.id
  const messageId = crypto.randomUUID()
  store.insertMessage({ id: messageId, session_id: sessionId, kind: "text", role: "assistant", text, created_at: Date.now() })
  return { service, store, sessionId, messageId, files }
}

async function replyPicturePlaces(text: string, mention: string, cwd: string): Promise<string[]> {
  const { picture, named } = replyPictureForMention(await readReply(text), mention)
  const places: string[] = []
  for await (const place of picturePlacesInReply(cwd)(picture, named)) places.push(place)
  return places
}

describe("replyPicturePlaces", () => {
  test("a bare name looks in the folders the reply named before it, nearest first, then the session folder", async () => {
    const text = "first `/a/` then `/b/` and `x.png`, later `/c/`"
    expect(await replyPicturePlaces(text, "x.png", "/cwd")).toEqual([join("/b", "x.png"), join("/a", "x.png"), join("/cwd", "x.png")])
  })

  test("an explicit path has one place; a mention the reply does not hold resolves as written", async () => {
    expect(await replyPicturePlaces("see `out/a.png`", "out/a.png", "/cwd")).toEqual([join("/cwd", "out/a.png")])
    expect(await replyPicturePlaces("nothing here", "/abs/b.png", "/cwd")).toEqual(["/abs/b.png"])
  })

  test("an absolute folder without a trailing slash counts once it is checked to be one", async () => {
    const text = `in ${join(shots, "shots")} see \`pro-free-dark-zh.png\``
    expect((await replyPicturePlaces(text, "pro-free-dark-zh.png", "/cwd"))[0]).toBe(join(shots, "shots", "pro-free-dark-zh.png"))
  })
})

describe("touchedPicturePlaces", () => {
  const touched = ["/ws/_archive/x/icons.png", "/ws/rudder/a/notes.txt", "/other/icons.png", "/ws/_archive/x/native.png"]
  test("a relative mention matches a touched picture ending with the same segments", () => {
    expect(touchedPicturePlaces("_archive/x/icons.png", touched)).toEqual(["/ws/_archive/x/icons.png"])
    expect(touchedPicturePlaces("./_archive/x/icons.png", touched)).toEqual(["/ws/_archive/x/icons.png"])
  })
  test("a bare name matches by file name, in step order", () => {
    expect(touchedPicturePlaces({ bareName: "icons.png", directories: [] }, touched)).toEqual(["/ws/_archive/x/icons.png", "/other/icons.png"])
  })
  test("no partial segment, parent hop, absolute mention or non-picture matches", () => {
    expect(touchedPicturePlaces("x/cons.png", touched)).toEqual([])
    expect(touchedPicturePlaces("../x/icons.png", touched)).toEqual([])
    expect(touchedPicturePlaces("/elsewhere/icons.png", touched)).toEqual([])
    expect(touchedPicturePlaces("a/notes.txt", touched)).toEqual([])
  })
})

describe("file.stat with the reply's messageId", () => {
  test("a relative path that misses the session folder resolves to the picture its own turn read", async () => {
    const { service, store, sessionId } = await serviceWithReply("placeholder")
    const turn = crypto.randomUUID()
    const picture = join(shots, "shots", "pro-free-dark-zh.png")
    store.insertMessage({ id: crypto.randomUUID(), session_id: sessionId, kind: "tool", role: "assistant", text: "", created_at: Date.now(), turn_id: turn,
      payload: JSON.stringify({ kind: "read", tool: "Read", detail: picture }) })
    const messageId = crypto.randomUUID()
    store.insertMessage({ id: messageId, session_id: sessionId, kind: "text", role: "assistant", created_at: Date.now(), turn_id: turn,
      text: "对照了设计稿 `shots/pro-free-dark-zh.png` 和代码" })
    const answer = await service.invoke("file.stat", { sessionId, path: "shots/pro-free-dark-zh.png", messageId }, "s")
    expect(answer.error).toBeUndefined()
    expect(answer.result).toMatchObject({ name: "pro-free-dark-zh.png", kind: "image", size: PNG.byteLength })

    // A read from another turn does not stand in for this reply's words.
    const other = crypto.randomUUID()
    store.insertMessage({ id: other, session_id: sessionId, kind: "text", role: "assistant", created_at: Date.now(), turn_id: crypto.randomUUID(),
      text: "对照了设计稿 `shots/pro-free-dark-zh.png` 和代码" })
    expect((await service.invoke("file.stat", { sessionId, path: "shots/pro-free-dark-zh.png", messageId: other }, "s")).error?.code).toBe("not_found")
  })

  test("the owner's reply: a bare name resolves to the folder named earlier, outside the session folder", async () => {
    const { service, sessionId, messageId } = await serviceWithReply(ownerReply(join(shots, "shots")))
    for (const name of ["set-signedout-dark-zh.png", "signed-free-light-zh.png", "pro-free-dark-zh.png"]) {
      const answer = await service.invoke("file.stat", { sessionId, path: name, messageId }, "s")
      expect(answer.error).toBeUndefined()
      expect(answer.result).toMatchObject({ name, kind: "image", size: PNG.byteLength })
    }
    const got = await service.invoke("file.get", { sessionId, path: "pro-free-dark-zh.png", messageId, offset: 0, length: 1000 }, "g")
    expect(Buffer.from((got.result as { data: string }).data, "base64")).toEqual(PNG)
    // Without the reply the bare name means the session folder, as before.
    expect((await service.invoke("file.stat", { sessionId, path: "set-signedout-dark-zh.png" }, "s")).error?.code).toBe("not_found")
  })

  test("a non-picture named in the reply's outside folder stays forbidden or missing, with and without messageId", async () => {
    const text = `${ownerReply(join(shots, "shots"))}\n\n\`notes.txt\` and \`${join(shots, "shots", "notes.txt")}\``
    const { service, sessionId, messageId } = await serviceWithReply(text)
    expect((await service.invoke("file.stat", { sessionId, path: "notes.txt", messageId }, "s")).error?.code).toBe("not_found")
    const absolute = join(shots, "shots", "notes.txt")
    expect((await service.invoke("file.stat", { sessionId, path: absolute, messageId }, "s")).error?.code).toBe("forbidden")
    expect((await service.invoke("file.stat", { sessionId, path: absolute }, "s")).error?.code).toBe("forbidden")
  })

  test("a real picture in an external hidden folder resolves with and without messageId", async () => {
    const hiddenPath = join(shots, ".private", "hidden.png")
    const text = `\`${hiddenPath}\``
    const { service, sessionId, messageId } = await serviceWithReply(text)
    for (const params of [
      { path: hiddenPath, messageId },
      { path: hiddenPath },
    ]) {
      const answer = await service.invoke("file.stat", { sessionId, ...params }, "s")
      expect(answer.error).toBeUndefined()
      expect(answer.result).toMatchObject({ name: "hidden.png", kind: "image", size: PNG.byteLength })
      const got = await service.invoke("file.get", { sessionId, ...params, offset: 0, length: 1000 }, "g")
      expect(got.error).toBeUndefined()
      expect(Buffer.from((got.result as { data: string }).data, "base64")).toEqual(PNG)
    }
  })

  test("a fake picture, a symlink, a hard link, a non-picture and protected roots stay refused outside the session folder", async () => {
    const hiddenFake = join(shots, ".private", "fake.png")
    const hiddenNotes = join(shots, ".private", "notes.txt")
    const hardTarget = join(shots, ".private", "hard-target.png")
    const hardLinked = join(shots, ".private", "hard-link.png")
    const protectedRoot = join(shots, "protected-rudder-home")
    const protectedPic = join(protectedRoot, "thumbs", "leak.png")
    const protectedLink = join(shots, "protected-link")
    const protectedLeafLink = join(shots, "protected-leaf.png")
    const tempHome = join(shots, "protected-home")
    const dbFile = join(shots, "rudder.sqlite.png")
    mkdirSync(join(protectedRoot, "thumbs"), { recursive: true })
    writeFileSync(hiddenFake, "not a picture")
    writeFileSync(hiddenNotes, PNG)
    writeFileSync(hardTarget, PNG)
    linkSync(hardTarget, hardLinked)
    writeFileSync(protectedPic, PNG)
    writeFileSync(dbFile, PNG)
    symlinkSync(join(protectedRoot, "thumbs"), protectedLink)
    symlinkSync(protectedPic, protectedLeafLink)
    // Bun's os.homedir() ignores process.env.HOME on macOS; verify macOS Library roots via protectedRoots() directly.
    const rootsForTempHome = protectedRoots({}, tempHome, "darwin")
    expect(rootsForTempHome).toEqual(expect.arrayContaining([
      join(tempHome, "Library", "Application Support", "Rudder"),
      join(tempHome, "Library", "Logs", "Rudder"),
      join(tempHome, "Library", "LaunchAgents"),
      join(tempHome, "Library", "Keychains"),
    ]))
    const previousRudderHome = process.env.RUDDER_HOME
    const previousRudderDb = process.env.RUDDER_DB
    process.env.RUDDER_HOME = protectedRoot
    process.env.RUDDER_DB = dbFile
    try {
      const text = [
        `\`${join(shots, "shots")}/\``,
        "`fake.png`",
        `\`${hiddenFake}\``,
        `\`${hiddenNotes}\``,
        `\`${hardTarget}\``,
        `\`${hardLinked}\``,
        `\`${join(shots, "alias.png")}\``,
        `\`${protectedPic}\``,
        `\`${join(protectedLink, "leak.png")}\``,
        `\`${join(protectedLink, "absent.png")}\``,
        `\`${protectedLeafLink}\``,
        `\`${dbFile}\``,
      ].join(" ")
      const { service, sessionId, messageId } = await serviceWithReply(text)
      const cases = [
        { path: "fake.png", messageId },
        { path: join(shots, "shots", "fake.png") },
        { path: hiddenFake, messageId },
        { path: hiddenFake },
        { path: hiddenNotes, messageId },
        { path: hiddenNotes },
        { path: hardTarget, messageId },
        { path: hardTarget },
        { path: hardLinked, messageId },
        { path: hardLinked },
        { path: join(shots, "alias.png"), messageId },
        { path: join(shots, "alias.png") },
        { path: protectedPic, messageId },
        { path: protectedPic },
        { path: join(protectedLink, "leak.png"), messageId },
        { path: join(protectedLink, "leak.png") },
        { path: join(protectedLink, "absent.png"), messageId },
        { path: join(protectedLink, "absent.png") },
        { path: protectedLeafLink, messageId },
        { path: protectedLeafLink },
        { path: dbFile, messageId },
        { path: dbFile },
      ]
      for (const params of cases) {
        const code = (await service.invoke("file.stat", { sessionId, ...params }, "s")).error?.code
        const expected = params.path === "fake.png" ? "not_found" : "forbidden"
        expect([params.path, code]).toEqual([params.path, expected])
      }
    } finally {
      if (previousRudderHome === undefined) delete process.env.RUDDER_HOME
      else process.env.RUDDER_HOME = previousRudderHome
      if (previousRudderDb === undefined) delete process.env.RUDDER_DB
      else process.env.RUDDER_DB = previousRudderDb
      rmSync(protectedRoot, { recursive: true, force: true })
      rmSync(protectedLink, { force: true })
      rmSync(protectedLeafLink, { force: true })
      rmSync(hiddenFake, { force: true })
      rmSync(hiddenNotes, { force: true })
      rmSync(hardTarget, { force: true })
      rmSync(hardLinked, { force: true })
      rmSync(dbFile, { force: true })
    }
  })

  test("a parent-relative picture in an external hidden folder resolves with messageId only", async () => {
    const relRoot = mkdtempSync(join(WORKSPACE_ROOT, "reply-files-rel-"))
    const subCwd = join(relRoot, "work")
    const hiddenDir = join(relRoot, ".private")
    mkdirSync(subCwd, { recursive: true })
    mkdirSync(hiddenDir, { recursive: true })
    writeFileSync(join(hiddenDir, "k.png"), PNG)
    try {
      const { service, sessionId, messageId } = await serviceWithReply("`../.private/k.png`", subCwd)
      const answer = await service.invoke("file.stat", { sessionId, path: "../.private/k.png", messageId }, "s")
      expect(answer.error).toBeUndefined()
      expect(answer.result).toMatchObject({ name: "k.png", kind: "image", size: PNG.byteLength })
      const got = await service.invoke("file.get", { sessionId, path: "../.private/k.png", messageId, offset: 0, length: 1000 }, "g")
      expect(got.error).toBeUndefined()
      expect(Buffer.from((got.result as { data: string }).data, "base64")).toEqual(PNG)
      expect((await service.invoke("file.stat", { sessionId, path: "../.private/k.png" }, "s2")).error?.code).toBe("forbidden")
    } finally {
      rmSync(relRoot, { recursive: true, force: true })
    }
  })

  test("a messageId from another session is not read", async () => {
    const { service, store, sessionId } = await serviceWithReply("nothing")
    const other = store.createSession({ title: "other", agent: "claude", cwd: folder, permissionMode: "ask" })
    const foreign = crypto.randomUUID()
    store.insertMessage({ id: foreign, session_id: other.id, kind: "text", role: "assistant", text: ownerReply(join(shots, "shots")), created_at: Date.now() })
    expect((await service.invoke("file.stat", { sessionId, path: "pro-free-dark-zh.png", messageId: foreign }, "s")).error?.code).toBe("not_found")
  })
})

describe("review fixes", () => {
  test("a FIFO named like a picture is refused without blocking", async () => {
    const { service, sessionId, messageId } = await serviceWithReply(`\`${join(shots, "shots")}/\` \`pipe.png\``)
    const fifo = join(shots, "shots", "pipe.png")
    expect((await service.invoke("file.stat", { sessionId, path: fifo }, "s")).error?.code).toBe("forbidden")
    expect((await service.invoke("file.stat", { sessionId, path: "pipe.png", messageId }, "s")).error?.code).toBe("not_found")
  }, 5_000)

  test("a card's stat, thumbnail and piece read its reply once; a changed reply is read again", async () => {
    const { service, store, sessionId, messageId } = await serviceWithReply(ownerReply(join(shots, "shots")))
    const before = replyReads()
    const params = { sessionId, path: "pro-free-dark-zh.png", messageId }
    expect((await service.invoke("file.stat", params, "s")).error).toBeUndefined()
    await service.invoke("file.thumb", params, "t")
    expect((await service.invoke("file.get", { ...params, offset: 0, length: 100 }, "g")).error).toBeUndefined()
    expect(replyReads() - before).toBe(1)
    store.insertMessage({ id: messageId, session_id: sessionId, kind: "text", role: "assistant", text: "now `nothing.png`", created_at: Date.now() })
    expect((await service.invoke("file.stat", params, "s")).error?.code).toBe("not_found")
    expect(replyReads() - before).toBe(2)
  })

  test("a user row's id is not a reply", async () => {
    const { service, store, sessionId } = await serviceWithReply("")
    const prompt = crypto.randomUUID()
    store.insertMessage({ id: prompt, session_id: sessionId, kind: "text", role: "user", text: ownerReply(join(shots, "shots")), created_at: Date.now() })
    expect((await service.invoke("file.stat", { sessionId, path: "pro-free-dark-zh.png", messageId: prompt }, "s")).error?.code).toBe("not_found")
  })

  test("a picture swapped for something else after its stat is refused when it is read", async () => {
    const swapped = join(shots, "swap.png")
    writeFileSync(swapped, PNG)
    const { service, sessionId, files } = await serviceWithReply("")
    expect((await service.invoke("file.stat", { sessionId, path: swapped }, "s")).error).toBeUndefined()
    const located = await files.locate(folder, sessionId, { path: swapped })
    expect(located.picture).toBe(true)
    writeFileSync(swapped, "TOKEN=1 not a picture")
    // Swapped between the lookup and the read: the open handle is checked again.
    await expect(files.slice(located, "original", 0, 100)).rejects.toMatchObject({ code: "forbidden" })
    await expect(files.stat(located)).rejects.toMatchObject({ code: "forbidden" })
    expect((await service.invoke("file.get", { sessionId, path: swapped, offset: 0, length: 100 }, "g")).error?.code).toBe("forbidden")
  })

  test("a ~/ picture path outside the session folder is read without messageId", async () => {
    const { service, sessionId } = await serviceWithReply("")
    const answer = await service.invoke("file.stat", { sessionId, path: `~/${basename(home)}/tilde.png` }, "s")
    expect(answer.error).toBeUndefined()
    expect(answer.result).toMatchObject({ name: "tilde.png", kind: "image" })
  })

  test("with messageId an in-session picture keeps the session folder's rules, signature or not", async () => {
    const { service, sessionId, messageId } = await serviceWithReply("see `broken.png`")
    expect((await service.invoke("file.stat", { sessionId, path: "broken.png", messageId }, "s")).error).toBeUndefined()
  })

  test("past the picture cap an attached picture still learns the names it goes by", async () => {
    const root = mkdtempSync(join(tmpdir(), "reply-files-cap-"))
    try {
      const names = Array.from({ length: TURN_IMAGE_MAX + 1 }, (_, i) => `p${i}.png`)
      for (const name of names) writeFileSync(join(root, name), PNG)
      const images = await collectTurnImages([...names, { picture: "p0.png", messageId: "m2" }], root)
      expect(images).toHaveLength(TURN_IMAGE_MAX)
      expect(images[0]?.mentions).toEqual([{ path: "p0.png" }, { path: "p0.png", messageId: "m2" }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a file:// picture is named by its decoded path", async () => {
    const spaced = join(shots, "with space.png")
    writeFileSync(spaced, PNG)
    const scan = new TurnImageScan()
    scan.noteText("m1", `![x](${pathToFileURL(spaced).href})`)
    const images = await collectTurnImages(scan.pictures(), folder)
    expect(images.map((image) => image.mentions)).toEqual([[{ path: spaced, messageId: "m1" }]])
  })
})

describe("reply pictures in sibling worktrees", () => {
  let root: string
  let repository: string
  let sibling: string

  beforeAll(() => {
    root = mkdtempSync(join(WORKSPACE_ROOT, "reply-worktrees-"))
    repository = join(root, "project")
    sibling = join(root, "design-tree")
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: root })
      if (result.exitCode !== 0) throw Error(result.stderr.toString())
    }
    git("init", repository)
    git("-C", repository, "-c", "user.name=Rudder Test", "-c", "user.email=rudder@example.test", "commit", "--allow-empty", "-m", "Initial")
    git("-C", repository, "worktree", "add", "--detach", sibling)
    for (const dir of [join(repository, "nested"), join(sibling, "shots"), join(root, "unrelated", "shots")]) {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(join(sibling, "shots", "preview.png"), PNG)
    writeFileSync(join(sibling, "shots", "with space.png"), PNG)
    writeFileSync(join(root, "unrelated", "shots", "preview.png"), PNG)
  })

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  async function assertPicture(text: string, path: string, cwd: string, sourcePath?: string) {
    const { service, sessionId, messageId } = await serviceWithReply(text, cwd)
    const params = { sessionId, path, messageId }
    const answer = await service.invoke("file.stat", params, "stat")
    expect(answer.error).toBeUndefined()
    expect(answer.result).toMatchObject({ size: PNG.byteLength, kind: "image" })
    const got = await service.invoke("file.get", { ...params, offset: 0, length: 1000 }, "get")
    expect(Buffer.from((got.result as { data: string }).data, "base64")).toEqual(PNG)
    const scan = new TurnImageScan()
    scan.noteText(messageId, text)
    const images = await collectTurnImages(scan.pictures(), cwd)
    expect(images).toHaveLength(1)
    expect(images[0]?.sourcePath).toBe(sourcePath)
    expect(images[0]?.mentions).toEqual([{ path, messageId }])
    expect(Buffer.from(images[0]!.bytes)).toEqual(PNG)
  }

  test("a v156-style folder and a bare name work from a nested session directory", async () => {
    await assertPicture("代表图在 `design-tree/shots/`：\n1. `preview.png`：发现电脑弹卡", "preview.png", join(repository, "nested"))
  })

  test("a quoted relative directory can omit its trailing slash", async () => {
    await assertPicture("Images in `design-tree/shots` include `preview.png`", "preview.png", repository)
    mkdirSync(join(repository, "shots", "local"), { recursive: true })
    writeFileSync(join(repository, "shots", "local", "preview.png"), PNG)
    await assertPicture("Images in `shots/local` include `preview.png`", "preview.png", repository, join("shots", "local", "preview.png"))
  })

  test("inline relative paths and Markdown images, including spaces, resolve the same way", async () => {
    await assertPicture("See `design-tree/shots/preview.png`", "design-tree/shots/preview.png", repository)
    await assertPicture("![Preview](<design-tree/shots/with space.png>)", "design-tree/shots/with space.png", repository)
  })

  test("an exact normal path wins over an inferred sibling path", async () => {
    const cwd = join(repository, "nested")
    const path = "design-tree/shots/preview.png"
    mkdirSync(join(cwd, "design-tree", "shots"), { recursive: true })
    writeFileSync(join(cwd, path), PNG)
    try {
      await assertPicture("See `design-tree/shots/preview.png`", path, cwd, path)
    } finally {
      rmSync(join(cwd, "design-tree"), { recursive: true, force: true })
    }
  })

  test("bare file names and unregistered sibling directories do not trigger guesses", async () => {
    const text = "See `preview.png` and `unrelated/shots/preview.png`"
    const { service, sessionId, messageId } = await serviceWithReply(text, repository)
    for (const path of ["preview.png", "unrelated/shots/preview.png", "design-tree/shots/preview.png"]) {
      expect((await service.invoke("file.stat", { sessionId, path, messageId }, "stat")).error?.code).toBe("not_found")
    }
    const scan = new TurnImageScan()
    scan.noteText(messageId, text)
    expect(await collectTurnImages(scan.pictures(), repository)).toEqual([])
  })
})

describe("folder checks are bounded", () => {
  test("a folder whose stat never answers does not hold up the turn's end, and at most 8 run at once", async () => {
    const saved = { ...directoryProbe }
    let running = 0
    let most = 0
    directoryProbe.timeoutMs = 50
    directoryProbe.stat = () => {
      running++
      most = Math.max(most, running)
      return new Promise(() => {})
    }
    try {
      const folders = Array.from({ length: 20 }, (_, i) => `/stuck/mount${i}`).join(" ")
      const scan = new TurnImageScan()
      scan.noteText("m1", `${folders} and \`pro-free-dark-zh.png\``)
      const started = performance.now()
      const images = await collectTurnImages(scan.pictures(), folder)
      expect(images).toEqual([])
      expect(performance.now() - started).toBeLessThan(1_000)
      expect(most).toBe(8)
    } finally {
      Object.assign(directoryProbe, saved)
    }
  })
})

describe("file.stat without messageId (older phones)", () => {
  test("an absolute picture path anywhere on the computer is read", async () => {
    const { service, sessionId } = await serviceWithReply("")
    const path = join(shots, "shots", "signed-free-light-zh.png")
    const answer = await service.invoke("file.stat", { sessionId, path }, "s")
    expect(answer.error).toBeUndefined()
    expect(answer.result).toMatchObject({ name: "signed-free-light-zh.png", kind: "image" })
  })
})

describe("turn images say which names the reply used", () => {
  test("a picture attached for a bare name carries that name", async () => {
    const scan = new TurnImageScan()
    scan.noteText("reply", ownerReply(join(shots, "shots")))
    const images = await collectTurnImages(scan.candidates(), folder)
    expect(images.map((image) => [image.fileName, image.sourcePath, image.mentions])).toEqual([
      ["set-signedout-dark-zh.png", undefined, [{ path: "set-signedout-dark-zh.png" }]],
      ["signed-free-light-zh.png", undefined, [{ path: "signed-free-light-zh.png" }]],
      ["pro-free-dark-zh.png", undefined, [{ path: "pro-free-dark-zh.png" }]],
    ])
  })

  test("one picture named twice lists both names", async () => {
    const scan = new TurnImageScan()
    const absolute = join(shots, "shots", "pro-free-dark-zh.png")
    scan.noteText("reply", `\`${absolute}\` again: \`pro-free-dark-zh.png\``)
    const images = await collectTurnImages(scan.candidates(), folder)
    expect(images.map((image) => image.mentions)).toEqual([[{ path: absolute }, { path: "pro-free-dark-zh.png" }]])
    const tagged = await collectTurnImages(scan.pictures(), folder)
    expect(tagged.map((image) => image.mentions)).toEqual([[{ path: absolute, messageId: "reply" }, { path: "pro-free-dark-zh.png", messageId: "reply" }]])
  })
})

describe("Windows directory mentions", () => {
  test("a UNC or device path is never a directory to look in", () => {
    for (const mention of ["\\\\host\\share\\pics", "//host/share/pics", "\\/host\\share", "/\\host\\share", "\\\\?\\UNC\\host\\share", "\\\\.\\pipe"]) {
      expect(ABSOLUTE_MENTION_WIN32.test(mention)).toBe(false)
    }
  })

  test("drive, home and rooted paths still are", () => {
    for (const mention of ["C:\\pics", "Z:\\share\\pics", "c:/pics", "~\\pics", "~/pics", "/pics"]) {
      expect(ABSOLUTE_MENTION_WIN32.test(mention)).toBe(true)
    }
  })
})
