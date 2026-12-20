import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { imagePreview, PREVIEW_EDGE } from "./image-preview"
import { sniffImage } from "./image-bytes"

/** A solid PNG of this size: a BMP written by hand, converted with sips, so the test needs no fixture file. */
async function png(width: number, height: number): Promise<Uint8Array> {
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
  for (let i = 54; i < data.length; i += 3) data[i] = 200
  await Bun.write(bmp, data)
  const out = join(dir, "out.png")
  await Bun.spawn(["sips", "-s", "format", "png", bmp, "--out", out], { stdout: "ignore", stderr: "ignore" }).exited
  const bytes = new Uint8Array(await Bun.file(out).arrayBuffer())
  await rm(dir, { recursive: true, force: true })
  return bytes
}

describe("agent image preview", () => {
  test.skipIf(process.platform !== "darwin")("is a small JPEG whose longest side is the preview edge", async () => {
    const preview = await imagePreview(await png(640, 400))
    expect(preview).toBeString()
    const bytes = Buffer.from(preview!, "base64")
    const sniffed = sniffImage(bytes)
    expect(sniffed?.mediaType).toBe("image/jpeg")
    expect(Math.max(sniffed!.width, sniffed!.height)).toBe(PREVIEW_EDGE)
    expect(bytes.byteLength).toBeLessThan(2048)
  })

  test("off macOS there is none, and a failed tool gives none", async () => {
    expect(await imagePreview(new Uint8Array([1, 2, 3]), { platform: "linux" })).toBeUndefined()
    expect(await imagePreview(new Uint8Array([1, 2, 3]), { platform: "darwin", run: async () => 1 })).toBeUndefined()
  })
})
