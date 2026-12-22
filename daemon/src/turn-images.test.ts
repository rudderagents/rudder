import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, test } from "bun:test"
import { FileService, locateReplyPicture } from "./file-service"
import { sniffImage } from "./image-bytes"
import { refusesExternalPicture } from "./platform"
import { collectTurnImages, imageMentions, TURN_IMAGE_LIMIT_BYTES, TURN_IMAGE_MAX, TURN_IMAGE_MAX_ATTEMPTS, TurnImageScan } from "./turn-images"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4z8AAAAADAAEABf4C/tzMWecAAAAASUVORK5CYII=",
  "base64",
)
// Minimal 1×1 baseline JFIF JPEG.
const JPEG = Buffer.from([
  0xff, 0xd8,
  0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20,
  0xff, 0xd9,
])

describe("imageMentions", () => {
  test("finds a picture after long uninterrupted non-image text", () => {
    const text = `${"a".repeat(40_000)} shots/a.png`
    const started = performance.now()
    const result = imageMentions(text)
    expect(result).toEqual(["shots/a.png"])
    // Keep a wide margin for slow test hosts while catching the old quadratic scan.
    expect(performance.now() - started).toBeLessThan(250)
  })

  test("keeps the last eligible extension in each run of path characters", () => {
    expect(imageMentions(".png a.png!!b.GIF c.jpeg...? d.png...tail")).toEqual(["a.png!!b.GIF", "c.jpeg"])
  })

  test("picks paths out of prose, markdown and CJK punctuation", () => {
    const text = [
      "截了一张：shots/home-se.png。",
      "And `out/chart.JPG`, ![x](docs/a b/../poster.webp) plus **bold.gif**.",
      "Not https://example.com/logo.png, not notes.png.bak, not dir.png/inner.",
      "file:///tmp/abs%20x.jpeg",
    ].join("\n")
    // A path with a space is cut at the space: only its tail is taken (and then resolves to nothing).
    expect(imageMentions(text)).toEqual(["shots/home-se.png", "out/chart.JPG", "b/../poster.webp", "bold.gif", "/tmp/abs x.jpeg"])
  })
})

describe("TurnImageScan", () => {
  test("reads the picture named by a percent-encoded Markdown destination", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "rudder-image-link-"))
    try {
      writeFileSync(join(cwd, "截图 100%.png"), PNG)
      const scan = new TurnImageScan()
      scan.noteText("reply", "![preview](%E6%88%AA%E5%9B%BE%20100%25.png)")
      expect((await collectTurnImages(scan.pictures(), cwd)).map(image => image.fileName)).toEqual(["截图 100%.png"])
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test("keeps the order things happened in and the latest text of each block", async () => {
    const scan = new TurnImageScan()
    scan.noteText("t1", "first a.png")
    scan.notePaths(["written.png"])
    scan.noteText("t1", "first a.png then b.png")
    scan.noteText("t2", "c.png")
    expect(await scan.candidates()).toEqual(["a.png", "b.png", "written.png", "c.png"])
  })
})

describe("collectTurnImages", () => {
  function folder() {
    const root = mkdtempSync(join(tmpdir(), "rudder-turnimg-"))
    const cwd = join(root, "work")
    mkdirSync(join(cwd, "shots"), { recursive: true })
    return { root, cwd }
  }

  test("reads pictures inside the folder once each, in order, and skips the rest", async () => {
    const { root, cwd } = folder()
    try {
      writeFileSync(join(cwd, "shots", "home-se.png"), PNG)
      writeFileSync(join(cwd, "b.png"), PNG)
      writeFileSync(join(cwd, "fake.png"), "not a picture")
      writeFileSync(join(cwd, "notes.txt"), PNG)
      writeFileSync(join(root, "outside.png"), PNG)
      mkdirSync(join(cwd, ".hidden"))
      writeFileSync(join(cwd, ".hidden", "secret.png"), PNG)
      writeFileSync(join(cwd, "huge.png"), Buffer.concat([PNG, Buffer.alloc(TURN_IMAGE_LIMIT_BYTES)]))
      symlinkSync(join(root, "outside.png"), join(cwd, "link.png"))
      const images = await collectTurnImages(
        [
          "shots/home-se.png",
          join(cwd, "b.png"),
          "./shots/home-se.png",
          "fake.png",
          "notes.txt",
          "../outside.png",
          join(root, "outside.png"),
          ".hidden/secret.png",
          "huge.png",
          "link.png",
          "missing.png",
        ],
        cwd,
      )
      expect(images.map((image) => [image.fileName, image.sourcePath, image.mediaType, image.width])).toEqual([
        ["home-se.png", join("shots", "home-se.png"), "image/png", 1],
        ["b.png", "b.png", "image/png", 1],
        ["outside.png", undefined, "image/png", 1],
        ["secret.png", join(".hidden", "secret.png"), "image/png", 1],
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a workspace-local alias and its target share one picture and both mentions", async () => {
    const { root, cwd } = folder()
    try {
      writeFileSync(join(cwd, "a.png"), PNG)
      symlinkSync(join(cwd, "a.png"), join(cwd, "preview.png"))
      const images = await collectTurnImages(["preview.png", "a.png"], cwd)
      expect(images.map(image => image.mentions)).toEqual([[{ path: "preview.png" }, { path: "a.png" }]])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("attaches pictures anywhere in reply order without publishing their paths", async () => {
    const { root, cwd } = folder()
    try {
      const external = join(root, "preview with spaces.png")
      const ordinary = join(root, "ordinary.png")
      const codeExample = join(root, "example.png")
      const fencedExample = join(root, "fenced.png")
      const alias = join(root, "alias.png")
      const hidden = join(root, ".private.png")
      const hiddenFake = join(root, ".fake.png")
      const invalid = join(root, "invalid.png")
      for (const path of [external, ordinary, codeExample, fencedExample, hidden, join(cwd, "inside.png")]) writeFileSync(path, PNG)
      symlinkSync(external, alias)
      writeFileSync(hiddenFake, "not a picture")
      writeFileSync(invalid, "not a picture")
      const scan = new TurnImageScan()
      scan.noteText("reply", [
        `[ordinary](${ordinary})`,
        `\`![example](${codeExample})\``,
        "~~~markdown",
        `![example](${fencedExample})`,
        "~~~",
        `![preview](<${external}>)`,
        "inside.png",
        `![duplicate](${pathToFileURL(external).href})`,
        `![alias](${alias})`,
        `![hidden](${hidden})`,
        `![hidden-fake](${hiddenFake})`,
        `![invalid](${invalid})`,
      ].join("\n"))
      const images = await collectTurnImages(scan.candidates(), cwd)
      expect(images.map(({ fileName, sourcePath }) => [fileName, sourcePath])).toEqual([
        ["ordinary.png", undefined],
        ["example.png", undefined],
        ["fenced.png", undefined],
        ["preview with spaces.png", undefined],
        ["inside.png", "inside.png"],
        [".private.png", undefined],
      ])
      expect(images[0]?.bytes).toEqual(new Uint8Array(PNG))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("imports and reopens Antigravity previews including .system_generated steps while keeping safety checks", async () => {
    const { root, cwd } = folder()
    const previousRudderHome = process.env.RUDDER_HOME
    const protectedRoot = join(root, "Library", "Application Support", "Rudder")
    // Bun's os.homedir() ignores process.env.HOME on macOS, so point RUDDER_HOME at the temp protected root.
    process.env.RUDDER_HOME = protectedRoot
    try {
      const dir = join(root, ".gemini", "antigravity-cli", "brain", "session", "v201-previews")
      const stepDir = join(root, ".gemini", "antigravity-cli", "brain", "session", ".system_generated", "steps", "23")
      mkdirSync(dir, { recursive: true })
      mkdirSync(stepDir, { recursive: true })
      const path = join(dir, "2560-find.png")
      const stepImage = join(stepDir, "media_0.jpg")
      writeFileSync(path, PNG)
      writeFileSync(stepImage, JPEG)
      expect(sniffImage(JPEG)).toEqual({ mediaType: "image/jpeg", width: 1, height: 1 })
      const text = `[2560-find.png](${path})\n![preview](${path})\n[step](${stepImage})`
      const scan = new TurnImageScan()
      scan.noteText("reply", text)
      const pictures = await collectTurnImages(scan.pictures(), cwd)
      expect(pictures.map(p => [p.fileName, p.mediaType])).toEqual([
        ["2560-find.png", "image/png"],
        ["media_0.jpg", "image/jpeg"],
      ])
      const files = new FileService({ cacheDir: root, blobBase: "" })
      const located = await files.locate(cwd, "session", { path }, undefined, { key: "reply", text })
      expect((await files.stat(located)).size).toBe(PNG.length)
      const locatedStep = await files.locate(cwd, "session", { path: stepImage }, undefined, { key: "reply", text })
      expect((await files.stat(locatedStep)).size).toBe(JPEG.length)

      const fake = join(stepDir, "fake.png")
      const polyglot = join(stepDir, "polyglot.jpg")
      const oversized = join(stepDir, "huge.png")
      const notes = join(stepDir, "notes.txt")
      const hardlinkTarget = join(stepDir, "target.png")
      const linked = join(dir, "linked.png")
      writeFileSync(fake, "not a picture")
      writeFileSync(polyglot, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("SECRET=1")]))
      writeFileSync(oversized, Buffer.concat([PNG, Buffer.alloc(TURN_IMAGE_LIMIT_BYTES)]))
      writeFileSync(notes, PNG)
      writeFileSync(hardlinkTarget, PNG)
      linkSync(hardlinkTarget, linked)
      const protectedDir = join(protectedRoot, "thumbs")
      const protectedPic = join(protectedDir, "leak.png")
      const protectedLink = join(dir, "leak-dir")
      const protectedMissing = join(protectedLink, "nonexistent.png")
      mkdirSync(protectedDir, { recursive: true })
      writeFileSync(protectedPic, PNG)
      symlinkSync(protectedDir, protectedLink)
      for (const candidate of [fake, polyglot, oversized, notes, hardlinkTarget, linked, protectedPic, join(protectedLink, "leak.png"), protectedMissing]) {
        expect(await collectTurnImages([candidate], cwd)).toHaveLength(0)
        await expect(files.locate(cwd, "session", { path: candidate })).rejects.toMatchObject({
          code: candidate === oversized ? "too_large" : "forbidden",
        })
      }

      writeFileSync(path, "changed")
      await expect(files.stat(located)).rejects.toMatchObject({ code: "forbidden" })
    } finally {
      if (previousRudderHome === undefined) delete process.env.RUDDER_HOME
      else process.env.RUDDER_HOME = previousRudderHome
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("stops at the cap", async () => {
    const { root, cwd } = folder()
    try {
      const names = Array.from({ length: TURN_IMAGE_MAX + 3 }, (_, i) => `p${i}.png`)
      for (const name of names) writeFileSync(join(cwd, name), PNG)
      const images = await collectTurnImages(names, cwd)
      expect(images.map((image) => image.fileName)).toEqual(names.slice(0, TURN_IMAGE_MAX))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("pictures named anywhere on the computer", () => {
  function area() {
    const root = mkdtempSync(join(tmpdir(), "rudder-turnimg-any-"))
    const cwd = join(root, "work")
    const shots = join(root, "shots")
    mkdirSync(cwd, { recursive: true })
    mkdirSync(shots, { recursive: true })
    return { root, cwd, shots }
  }
  const names = (images: { fileName: string }[]) => images.map((image) => image.fileName)
  const collect = (reply: string, cwd: string) => {
    const scan = new TurnImageScan()
    scan.noteText("reply", reply)
    return collectTurnImages(scan.candidates(), cwd)
  }

  test("a plain absolute path outside the session folder is attached", async () => {
    const { root, cwd, shots } = area()
    try {
      writeFileSync(join(shots, "a.png"), PNG)
      const images = await collect(`Saved at ${join(shots, "a.png")} for you.`, cwd)
      expect(images.map(({ fileName, sourcePath }) => [fileName, sourcePath])).toEqual([["a.png", undefined]])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a ~/ path is attached", async () => {
    const { root, cwd } = area()
    try {
      const visible = join(homedir(), `rudder-turnimg-${process.pid}`)
      mkdirSync(visible, { recursive: true })
      try {
        writeFileSync(join(visible, "h.png"), PNG)
        const images = await collect(`See ~/rudder-turnimg-${process.pid}/h.png`, cwd)
        expect(names(images)).toEqual(["h.png"])
      } finally {
        rmSync(visible, { recursive: true, force: true })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("bare names in inline code resolve against the directory named before them", async () => {
    const { root, cwd, shots } = area()
    try {
      for (const name of ["set-signedout-dark-zh.png", "set-signedin-light-en.png"]) writeFileSync(join(shots, name), PNG)
      const images = await collect(
        `截图都在 \`${shots}/\`：\`set-signedout-dark-zh.png\`、\`set-signedin-light-en.png\`，还有 \`nowhere.png\`。`,
        cwd,
      )
      expect(names(images)).toEqual(["set-signedout-dark-zh.png", "set-signedin-light-en.png"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a directory relative to the session folder works and the nearest directory wins", async () => {
    const { root, cwd, shots } = area()
    try {
      mkdirSync(join(cwd, "out"))
      writeFileSync(join(cwd, "out", "x.png"), PNG)
      writeFileSync(join(shots, "x.png"), Buffer.concat([PNG, Buffer.from("tail")]))
      const images = await collect(`${shots}/ then out/ → x.png`, cwd)
      expect(images.map(({ fileName, sourcePath }) => [fileName, sourcePath])).toEqual([["x.png", join("out", "x.png")]])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a bare name with no mentioned directory holding it is ignored", async () => {
    const { root, cwd, shots } = area()
    try {
      writeFileSync(join(shots, "lonely.png"), PNG)
      expect(names(await collect("lonely.png and nothing else", cwd))).toEqual([])
      expect(names(await collect(`\`${join(root, "elsewhere")}/\` lonely.png`, cwd))).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a bare name still finds a picture in the session folder", async () => {
    const { root, cwd } = area()
    try {
      writeFileSync(join(cwd, "here.png"), PNG)
      expect(names(await collect("here.png", cwd))).toEqual(["here.png"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("non-pictures, oversized files and wrong signatures are refused anywhere", async () => {
    const { root, cwd, shots } = area()
    try {
      writeFileSync(join(shots, "fake.png"), "not a picture")
      writeFileSync(join(shots, "notes.txt"), PNG)
      writeFileSync(join(shots, "huge.png"), Buffer.concat([PNG, Buffer.alloc(TURN_IMAGE_LIMIT_BYTES)]))
      const reply = `${shots}/fake.png ${shots}/notes.txt ${shots}/huge.png \`${shots}/\` fake.png huge.png`
      expect(names(await collect(reply, cwd))).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a symlink to another place is not followed", async () => {
    const { root, cwd, shots } = area()
    try {
      writeFileSync(join(root, "real.png"), PNG)
      symlinkSync(join(root, "real.png"), join(shots, "link.png"))
      symlinkSync(join(root, "real.png"), join(cwd, "inner.png"))
      expect(names(await collect(`${shots}/link.png inner.png \`${shots}/\` link.png`, cwd))).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("keeps at most eight directories per reply so the scan stays small", async () => {
    const { root, cwd } = area()
    try {
      const dirs = Array.from({ length: 10 }, (_, i) => join(root, `d${i}`))
      for (const dir of dirs) mkdirSync(dir)
      writeFileSync(join(dirs[0] as string, "far.png"), PNG)
      writeFileSync(join(dirs[9] as string, "near.png"), PNG)
      expect(names(await collect(`${dirs.map((d) => `${d}/`).join(" ")} far.png near.png`, cwd))).toEqual(["near.png"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("thousands of bare names and repeated rejected paths cost at most the attempt cap", async () => {
    const { root, cwd, shots } = area()
    try {
      const attempted: string[] = []
      const bare = Array.from({ length: 3000 }, (_, i) => `n${i}.png`).join(" ")
      const scan = new TurnImageScan()
      scan.noteText("r", `\`${shots}/\` ${`${shots}/fake.png `.repeat(2000)} ${bare}`)
      writeFileSync(join(shots, "fake.png"), "not a picture")
      const images = await collectTurnImages(scan.candidates(), cwd, (path) => attempted.push(path))
      expect(images).toEqual([])
      expect(attempted.length).toBe(TURN_IMAGE_MAX_ATTEMPTS)
      expect(attempted.filter((path) => path === join(shots, "fake.png"))).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("only real directories take a directory slot, not and/or or file paths", async () => {
    const { root, cwd, shots } = area()
    try {
      writeFileSync(join(shots, "z.png"), PNG)
      const filler = Array.from({ length: 12 }, (_, i) => `and/or${i} src/app${i}.ts a/b${i} ${join(root, `nope${i}`)}`).join(" ")
      expect(names(await collect(`${shots} ${filler} z.png`, cwd))).toEqual(["z.png"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a real picture in an external dot-directory resolves, while fake, non-image, symlink and hard-link stay refused", async () => {
    const { root, cwd } = area()
    try {
      const hiddenDir = join(root, ".private")
      mkdirSync(hiddenDir)
      const realPic = join(hiddenDir, "k.png")
      const fakePic = join(hiddenDir, "fake.png")
      const textFile = join(hiddenDir, "notes.txt")
      const symlinked = join(hiddenDir, "alias.png")
      const hardTarget = join(hiddenDir, "hard-target.png")
      const hardLinked = join(hiddenDir, "hard-link.png")
      writeFileSync(realPic, PNG)
      writeFileSync(fakePic, "not a picture")
      writeFileSync(textFile, PNG)
      symlinkSync(realPic, symlinked)
      writeFileSync(hardTarget, PNG)
      linkSync(hardTarget, hardLinked)
      expect(names(await collect(`${realPic}`, cwd))).toEqual(["k.png"])
      expect(names(await collect(`\`${hiddenDir}/\` k.png`, cwd))).toEqual(["k.png"])
      expect(names(await collect(`${cwd}/../.private/k.png`, cwd))).toEqual(["k.png"])
      expect(names(await collect(`${fakePic} ${textFile} ${symlinked} ${hardTarget} ${hardLinked}`, cwd))).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("UNC pictures on Windows", () => {
  test("collectTurnImages never touches an outside UNC picture on Windows, and still reads one inside a UNC folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-turnimg-unc-"))
    try {
      const cwd = join(root, "work")
      mkdirSync(cwd, { recursive: true })
      writeFileSync(join(root, "out.png"), PNG)
      writeFileSync(join(cwd, "in.png"), PNG)
      const outsideUnc = `/${join(root, "out.png")}`
      const attempted: string[] = []
      expect(await collectTurnImages([outsideUnc], cwd, (path) => attempted.push(path), true)).toEqual([])
      expect(attempted).toEqual([])
      expect(await collectTurnImages([outsideUnc], cwd, undefined, false)).toHaveLength(1)
      const uncCwd = `/${cwd}`
      expect(await collectTurnImages([`${uncCwd}/in.png`], uncCwd, undefined, true)).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("an outside picture on another host is refused on Windows only", () => {
    for (const path of ["\\\\evil.example\\share\\a.png", "//evil.example/share/a.png", "\\/evil\\s\\a.png", "\\\\?\\UNC\\evil\\s\\a.png", "\\\\.\\C:\\a.png"]) {
      expect(refusesExternalPicture(path, true)).toBe(true)
    }
    expect(refusesExternalPicture("C:\\Users\\me\\a.png", true)).toBe(false)
    expect(refusesExternalPicture("Z:\\share\\a.png", true)).toBe(false)
    expect(refusesExternalPicture("//host/share/a.png", false)).toBe(false)
  })

  test("locateReplyPicture refuses UNC, device, ADS and reserved names on Windows without touching the filesystem", async () => {
    for (const candidate of [
      "//evil.example/share/a.png",
      "/dir/secret:a.png",
      "/dir/CON.png",
      "/dir/NUL.png",
      "\\\\evil.example\\share\\a.png",
      "\\\\?\\C:\\a.png",
      "\\\\.\\C:\\a.png",
      "\\??\\UNC\\evil\\s\\a.png",
      "C:\\dir\\a.png:secret",
      "C:\\dir\\secret:a.png",
      "C:\\dir\\CON.png",
      "C:\\dir\\NUL.png",
    ]) {
      await expect(locateReplyPicture("/work", candidate, { windows: true })).rejects.toMatchObject({ code: "forbidden" })
    }
  })
})
