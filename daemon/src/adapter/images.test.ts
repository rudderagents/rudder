import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, test } from "bun:test"
import { deflateSync } from "node:zlib"
import { isRustImageAvailable } from "../native/rust-bridge"
import {
  acpAcceptsImages,
  acpPrompt,
  claudeUserContent,
  codexTurnInput,
  imageMediaType,
  INLINE_COMPRESS_THRESHOLD_BYTES,
  INLINE_IMAGE_LIMIT_BYTES,
  INLINE_TOTAL_LIMIT_BYTES,
  opencodePromptParts,
  piPrompt,
} from "./images"
import type { AdapterImage } from "./types"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i]!
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(tag: string, payload: Buffer): Buffer {
  const tagBuf = Buffer.from(tag, "ascii")
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tagBuf, payload])), 0)
  return Buffer.concat([len, tagBuf, payload, crc])
}

function realPng(name: string, width: number, height: number): AdapterImage {
  const dir = mkdtempSync(join(tmpdir(), "rudder-real-png-"))
  dirs.push(dir)
  const path = join(dir, name)
  let seed = 0x12345678
  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const p = row + 1 + x * 3
      raw[p] = ((x * 255) / Math.max(1, width - 1) + ((seed >>> 24) & 0x1f)) & 0xff
      raw[p + 1] = ((y * 255) / Math.max(1, height - 1) + ((seed >>> 16) & 0x1f)) & 0xff
      raw[p + 2] = (((x + y) * 127) / Math.max(1, width + height) + ((seed >>> 8) & 0x1f)) & 0xff
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 1 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
  writeFileSync(path, bytes)
  return { path, mediaType: "image/png", bytes: bytes.byteLength }
}

function image(name: string, bytes: number): AdapterImage {
  const dir = mkdtempSync(join(tmpdir(), "rudder-img-"))
  dirs.push(dir)
  const path = join(dir, name)
  writeFileSync(path, Buffer.alloc(bytes, 7))
  return { path, mediaType: "image/png", bytes }
}

describe("agent image input", () => {
  test("image names map to a mime type; other files do not", () => {
    expect(imageMediaType("截图 1.PNG")).toBe("image/png")
    expect(imageMediaType("a.jpeg")).toBe("image/jpeg")
    expect(imageMediaType("a.jpg")).toBe("image/jpeg")
    expect(imageMediaType("a.gif")).toBe("image/gif")
    expect(imageMediaType("a.webp")).toBe("image/webp")
    expect(imageMediaType("notes.txt")).toBeUndefined()
    expect(imageMediaType("noext")).toBeUndefined()
  })

  test("Claude, ACP, opencode and pi inline small images without paths and fall back to paths when skipped", async () => {
    const small = image("shot.png", 4)
    const big = { ...image("big.png", 4), bytes: INLINE_IMAGE_LIMIT_BYTES + 1 }
    const missing = { path: join(tmpdir(), "missing-rudder-img.png"), mediaType: "image/png", bytes: 4 }
    const b64 = Buffer.alloc(4, 7).toString("base64")

    const content = await claudeUserContent("look", [small])
    expect(content).toEqual([
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } },
    ])
    expect(await claudeUserContent("", [small])).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } },
    ])
    expect(await claudeUserContent("look", [])).toBe("look")
    expect(await claudeUserContent("look", [big])).toBe(`look\n\nAttached files (on this computer):\n- ${big.path}`)
    expect(await claudeUserContent("look\n\nAttached files (on this computer):\n- /w/notes.txt", [small, missing])).toEqual([
      { type: "text", text: `look\n\nAttached files (on this computer):\n- /w/notes.txt\n- ${missing.path}` },
      { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } },
    ])

    expect(acpAcceptsImages({ agentCapabilities: { promptCapabilities: { image: true } } })).toBe(true)
    expect(acpAcceptsImages({ agentCapabilities: {} })).toBe(false)
    expect(acpAcceptsImages(null)).toBe(false)
    expect(await acpPrompt("look", [small], false)).toEqual([
      { type: "text", text: `look\n\nAttached files (on this computer):\n- ${small.path}` },
    ])
    expect(await acpPrompt("look", [small, big], true)).toEqual([
      { type: "text", text: `look\n\nAttached files (on this computer):\n- ${big.path}` },
      { type: "image", mimeType: "image/png", data: b64 },
    ])

    expect(opencodePromptParts("look", [small, big])).toEqual([
      { type: "text", text: `look\n\nAttached files (on this computer):\n- ${big.path}` },
      { type: "file", mime: "image/png", filename: "shot.png", url: pathToFileURL(small.path).href },
    ])

    expect(await piPrompt("look", [small, big])).toEqual({
      text: `look\n\nAttached files (on this computer):\n- ${big.path}`,
      images: [{ type: "image", mimeType: "image/png", data: b64 }],
    })
  })

  test("Codex gets the path as localImage", () => {
    expect(codexTurnInput("look", [{ path: "/tmp/shot.png", mediaType: "image/png", bytes: 4 }])).toEqual([
      { type: "text", text: "look", text_elements: [] },
      { type: "localImage", path: "/tmp/shot.png" },
    ])
  })

  test("cumulative inline budget routes overflow images to attachment paths across Claude, ACP, and pi", async () => {
    const fiveMb = 5 * 1024 * 1024
    const twoMb = 2 * 1024 * 1024
    const first = image("a.png", fiveMb)
    const second = image("b.png", fiveMb)
    const third = image("c.png", twoMb)
    expect(first.bytes + second.bytes).toBeGreaterThan(INLINE_TOTAL_LIMIT_BYTES)

    const claude = await claudeUserContent("look", [first, second, third])
    expect(Array.isArray(claude)).toBe(true)
    const claudeBlocks = claude as Array<{ type: string; text?: string }>
    expect(claudeBlocks.filter((b) => b.type === "image")).toHaveLength(2)
    expect(claudeBlocks[0]).toEqual({ type: "text", text: `look\n\nAttached files (on this computer):\n- ${second.path}` })

    const acp = (await acpPrompt("look", [first, second, third], true)) as Array<{ type: string; text?: string }>
    expect(acp.filter((b) => b.type === "image")).toHaveLength(2)
    expect(acp[0]).toEqual({ type: "text", text: `look\n\nAttached files (on this computer):\n- ${second.path}` })

    const pi = await piPrompt("look", [first, second, third])
    expect(pi.images).toHaveLength(2)
    expect(pi.text).toBe(`look\n\nAttached files (on this computer):\n- ${second.path}`)
  })

  test("large real PNGs compress to JPEG while small PNGs and GIFs stay unchanged", async () => {
    const bigPng = realPng("large.png", 1000, 700)
    expect(bigPng.bytes).toBeGreaterThan(INLINE_COMPRESS_THRESHOLD_BYTES)
    const smallPng = realPng("small.png", 80, 80)
    expect(smallPng.bytes).toBeLessThanOrEqual(INLINE_COMPRESS_THRESHOLD_BYTES)

    const dir = mkdtempSync(join(tmpdir(), "rudder-gif-"))
    dirs.push(dir)
    const gifPath = join(dir, "anim.gif")
    const gifBytes = Buffer.alloc(INLINE_COMPRESS_THRESHOLD_BYTES + 1024, 0)
    Buffer.from("GIF89a", "ascii").copy(gifBytes, 0)
    writeFileSync(gifPath, gifBytes)
    const bigGif: AdapterImage = { path: gifPath, mediaType: "image/gif", bytes: gifBytes.byteLength }

    const smallAcp = (await acpPrompt("look", [smallPng], true)) as Array<{ type: string; mimeType?: string; data?: string }>
    expect(smallAcp[1]).toMatchObject({ type: "image", mimeType: "image/png" })

    const gifAcp = (await acpPrompt("look", [bigGif], true)) as Array<{ type: string; mimeType?: string; data?: string }>
    expect(gifAcp[1]).toMatchObject({ type: "image", mimeType: "image/gif" })
    expect(Buffer.from(gifAcp[1]!.data!, "base64").byteLength).toBe(bigGif.bytes)

    const webpPath = join(dir, "anim.webp")
    const webpBytes = Buffer.alloc(INLINE_COMPRESS_THRESHOLD_BYTES + 1024, 0)
    Buffer.from("RIFF", "ascii").copy(webpBytes, 0)
    Buffer.from("WEBPVP8X", "ascii").copy(webpBytes, 8)
    webpBytes[20] = 0x02 // animated flag
    writeFileSync(webpPath, webpBytes)
    const bigAnimWebp: AdapterImage = { path: webpPath, mediaType: "image/webp", bytes: webpBytes.byteLength }
    const webpAcp = (await acpPrompt("look", [bigAnimWebp], true)) as Array<{ type: string; mimeType?: string; data?: string }>
    expect(webpAcp[1]).toMatchObject({ type: "image", mimeType: "image/webp" })
    expect(Buffer.from(webpAcp[1]!.data!, "base64").byteLength).toBe(bigAnimWebp.bytes)

    if (!isRustImageAvailable()) return

    const acp = (await acpPrompt("look", [bigPng], true)) as Array<{ type: string; mimeType?: string; data?: string }>
    expect(acp[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" })
    const acpBytes = Buffer.from(acp[1]!.data!, "base64").byteLength
    expect(acpBytes).toBeLessThan(bigPng.bytes * 0.85)

    const claude = (await claudeUserContent("look", [bigPng])) as Array<{
      type: string
      source?: { media_type?: string; data?: string }
    }>
    expect(claude[1]).toMatchObject({ type: "image", source: { media_type: "image/jpeg" } })
    expect(Buffer.from(claude[1]!.source!.data!, "base64").byteLength).toBe(acpBytes)

    const pi = await piPrompt("look", [bigPng])
    expect(pi.images[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" })

    // Two real large PNGs whose raw bytes exceed INLINE_TOTAL_LIMIT_BYTES both compress and fit together.
    const bigA = realPng("a.png", 1600, 1200)
    const bigB = realPng("b.png", 1600, 1200)
    expect(bigA.bytes + bigB.bytes).toBeGreaterThan(INLINE_TOTAL_LIMIT_BYTES)
    const both = (await acpPrompt("look", [bigA, bigB], true)) as Array<{ type: string; mimeType?: string; text?: string }>
    expect(both.filter((b) => b.type === "image")).toHaveLength(2)
    expect(both[0]).toEqual({ type: "text", text: "look" })
  })
})
