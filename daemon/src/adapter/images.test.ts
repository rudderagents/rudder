import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, test } from "bun:test"
import {
  acpAcceptsImages,
  acpPrompt,
  claudeUserContent,
  codexTurnInput,
  imageMediaType,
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
})
