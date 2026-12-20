import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import { inflateSync } from "node:zlib"
import jsQR from "jsqr"
import { pairUrl } from "../pair"
import { qrMatrix } from "../qr"
import type { SyncRunner } from "./run"
import { needsQrImage, QR_IMAGE_FILE, qrImageLine, qrPng, showQrImage } from "./win32-qr-image"

const LINK = pairUrl("10.199.9.234", 7749, "a".repeat(64), "b".repeat(64), Date.UTC(2026, 10, 19), null, null, "win32")
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** Undoes our own encoder (8-bit grey, filter 0 on every row) and hands the pixels to a QR decoder. */
function decodePng(png: Buffer): string | null {
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const chunks: Buffer[] = []
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at)
    if (png.toString("ascii", at + 4, at + 8) === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + length))
    at += 12 + length
  }
  const raw = inflateSync(Buffer.concat(chunks))
  const rgba = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    expect(raw[y * (width + 1)]).toBe(0)
    for (let x = 0; x < width; x++) {
      const grey = raw[y * (width + 1) + 1 + x]!
      rgba.set([grey, grey, grey, 255], (y * width + x) * 4)
    }
  }
  return jsQR(rgba, width, height)?.data ?? null
}

describe("QR image for the Windows console", () => {
  test("the PNG decodes back to the pair link", () => {
    expect(decodePng(qrPng(qrMatrix(LINK)))).toBe(LINK)
  })

  test("only a console outside Windows Terminal gets the image", () => {
    expect(needsQrImage({}, "win32")).toBe(true)
    expect(needsQrImage({ WT_SESSION: "1b2f" }, "win32")).toBe(false)
    expect(needsQrImage({}, "darwin")).toBe(false)
  })

  test("writes pair-qr.png into RUDDER_HOME and opens it with explorer", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-qr-"))
    dirs.push(dir)
    const calls: string[][] = []
    const run: SyncRunner = (argv) => {
      calls.push(argv)
      // explorer.exe answers 1 even when it opened the file.
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false }
    }
    const shown = showQrImage(LINK, dir, run, posix)
    expect(shown).toBe(join(dir, QR_IMAGE_FILE))
    expect(decodePng(readFileSync(shown))).toBe(LINK)
    expect(calls).toEqual([["explorer.exe", shown]])
  })

  test("the line names the file and points at Windows Terminal", () => {
    expect(qrImageLine("C:\\R\\pair-qr.png", "zh")).toContain("C:\\R\\pair-qr.png")
    expect(qrImageLine("C:\\R\\pair-qr.png", "zh")).toContain("Windows Terminal")
    expect(qrImageLine("C:\\R\\pair-qr.png", "en")).toContain("Windows Terminal")
  })
})
