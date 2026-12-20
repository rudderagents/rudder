import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sniffImage } from "../image-bytes"
import { makeThumbnail, parseThumbWidth, ThumbCache, type Thumbnail } from "./thumbs"

/** A solid PNG of this size: a BMP written by hand, converted with sips, so the test needs no fixture file. */
async function png(width: number, height: number, redTop = 0): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "rudder-preview-test-"))
  const bmp = join(dir, "in.bmp")
  const row = Math.ceil((width * 3) / 4) * 4
  const data = Buffer.alloc(54 + row * height)
  data.write("BM", 0)
  data.writeUInt32LE(data.length, 2)
  data.writeUInt32LE(54, 10)
  data.writeUInt32LE(40, 14)
  data.writeInt32LE(width, 18)
  data.writeInt32LE(height, 22)
  data.writeUInt16LE(1, 26)
  data.writeUInt16LE(24, 28)
  for (let y = 0; y < height; y++) {
    const channel = y >= height - redTop ? 2 : 0
    for (let x = 0; x < width; x++) data[54 + y * row + x * 3 + channel] = 200
  }
  await Bun.write(bmp, data)
  const out = join(dir, "out.png")
  await Bun.spawn(["sips", "-s", "format", "png", bmp, "--out", out], { stdout: "ignore", stderr: "ignore" }).exited
  const bytes = new Uint8Array(await Bun.file(out).arrayBuffer())
  await rm(dir, { recursive: true, force: true })
  return bytes
}

/** Just enough PNG header for sniffImage to read the size; never decoded. */
function fakePngHeader(width: number, height: number): Uint8Array {
  const data = new Uint8Array(33)
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const view = new DataView(data.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return data
}

describe("watch thumbnails", () => {
  test.skipIf(process.platform !== "darwin")("a wide picture shrinks to the requested width", async () => {
    const thumb = await makeThumbnail(await png(1200, 800), 400)
    expect(thumb).toMatchObject({ width: 400, height: 267, cropped: false })
    expect(sniffImage((thumb as Thumbnail).data)?.mediaType).toBe("image/jpeg")
  })
  test.skipIf(process.platform !== "darwin")("a long screenshot keeps its top", async () => {
    const thumb = (await makeThumbnail(await png(1170, 8000), 400)) as Thumbnail
    expect(thumb).toMatchObject({ width: 400, height: 800, cropped: true })
  })
  test.skipIf(process.platform !== "darwin")("a small picture is not upscaled", async () => {
    expect(await makeThumbnail(await png(120, 80), 400)).toMatchObject({ width: 120, height: 80 })
  })
  test("off macOS and for non-images", async () => {
    expect(await makeThumbnail(new Uint8Array([1, 2, 3]), 400)).toBe("not_image")
    expect(await makeThumbnail(fakePngHeader(10, 10), 400, { platform: "linux" })).toBe("unavailable")
  })
  test("the JPEG quality is passed to sips (70 by default)", async () => {
    const qualities: string[] = []
    const run = async (argv: string[]) => {
      qualities.push(argv[argv.indexOf("formatOptions") + 1]!)
      return 1
    }
    await makeThumbnail(fakePngHeader(10, 10), 400, { platform: "darwin", run })
    await makeThumbnail(fakePngHeader(10, 10), 400, { platform: "darwin", run, quality: 50 })
    expect(qualities).toEqual(["70", "50"])
  })
  test("a failing or oversized sips run is unavailable", async () => {
    expect(await makeThumbnail(fakePngHeader(10, 10), 400, { platform: "darwin", run: async () => 1 })).toBe("unavailable")
  })
  test("parseThumbWidth", () => {
    expect(parseThumbWidth(null)).toBeNull()
    expect(parseThumbWidth("800")).toBe(400)
    expect(parseThumbWidth("300")).toBe(300)
    expect(parseThumbWidth("8")).toBe("invalid")
    expect(parseThumbWidth("abc")).toBe("invalid")
    expect(parseThumbWidth("1.5")).toBe("invalid")
  })
  test("ThumbCache evicts the least recently used", () => {
    const cache = new ThumbCache(2)
    const t = (n: number): Thumbnail => ({ data: new Uint8Array([n]), width: n, height: n, cropped: false })
    cache.set("a", t(1))
    cache.set("b", t(2))
    cache.get("a")
    cache.set("c", t(3))
    expect(cache.get("b")).toBeUndefined()
    expect(cache.get("a")?.width).toBe(1)
    expect(cache.get("c")?.width).toBe(3)
  })
})

test("a temp directory that cannot be made answers unavailable instead of rejecting", async () => {
  const saved = process.env.TMPDIR
  process.env.TMPDIR = join(tmpdir(), "rudder-no-such-dir", "nested")
  try {
    const run = async () => 0
    expect(await makeThumbnail(fakePngHeader(800, 600), 400, { platform: "darwin", run })).toBe("unavailable")
  } finally {
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
  }
})

test("concurrent thumbnail reads share conversion and retry a transient miss", async () => {
  const cache = new ThumbCache()
  let conversions = 0
  const make = async () => {
    conversions++
    await Bun.sleep(1)
    return conversions === 1 ? "unavailable" as const : { data: new Uint8Array([7]), width: 1, height: 1, cropped: false }
  }
  const read = () => cache.getOrMake("key", make)
  expect(await Promise.all(Array.from({ length: 20 }, read))).toEqual(Array(20).fill("unavailable"))
  expect(conversions).toBe(1)
  const retry = await read()
  expect(await read()).toBe(retry)
  expect(conversions).toBe(2)
})

test.skipIf(process.platform !== "darwin")("a narrow tall image uses its actual width for cropping", async () => {
  const thumb = await makeThumbnail(await png(40, 500, 80), 400)
  expect(thumb).toMatchObject({ width: 40, height: 80, cropped: true })
  if (typeof thumb === "string") throw new Error(thumb)
  const dir = await mkdtemp(join(tmpdir(), "rudder-thumb-pixels-"))
  try {
    const jpg = join(dir, "thumb.jpg")
    const bmp = join(dir, "thumb.bmp")
    await Bun.write(jpg, thumb.data)
    expect(await Bun.spawn(["sips", "-s", "format", "bmp", jpg, "--out", bmp], { stdout: "ignore" }).exited).toBe(0)
    const bytes = Buffer.from(await Bun.file(bmp).arrayBuffer())
    const pixel = bytes.readUInt32LE(10)
    expect(bytes[pixel + 2]).toBeGreaterThan(180)
    expect(bytes[pixel]).toBeLessThan(20)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("distinct thumbnail requests bound active and queued conversions", async () => {
  const cache = new ThumbCache()
  let active = 0
  let peak = 0
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  const results = Array.from({ length: 24 }, (_, i) => cache.getOrMake(String(i), async () => {
    peak = Math.max(peak, ++active)
    await gate
    active--
    return "not_image"
  }))
  await Bun.sleep(0)
  finish()
  const answers = await Promise.all(results)
  expect(peak).toBe(2)
  expect(answers.filter((item) => item === "busy")).toHaveLength(6)
})
