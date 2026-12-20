// The pairing QR as a picture, for the classic Windows console. Its fonts draw block characters with gaps and uneven
// halves (NSimSun on Chinese Windows: no ▀ at all, █ narrower than the cell), so the terminal code does not scan there
// (NUC, 2026-11-19); the same code as a PNG in the image viewer does. Windows Terminal draws blocks exactly and sets
// WT_SESSION, so it keeps the terminal code alone.
import { writeFileSync } from "node:fs"
import { win32 } from "node:path"
import { deflateSync } from "node:zlib"
import type { TerminalLocale } from "../qr"
import { qrMatrix } from "../qr"
import type { Env } from "./index"
import { runSync, type SyncRunner } from "./run"

/** In RUDDER_HOME, which is owner-only; the next code overwrites it, and the code inside is single-use and expires. */
export const QR_IMAGE_FILE = "pair-qr.png"

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

/** 8-bit greyscale PNG, `scale` pixels per module, two more light modules around the matrix's own quiet zone. */
export function qrPng(matrix: boolean[][], scale = 10, margin = 2): Buffer {
  const modules = matrix.length + margin * 2
  const size = modules * scale
  const raw = Buffer.alloc((size + 1) * size, 255)
  for (let y = 0; y < size; y++) {
    raw[y * (size + 1)] = 0
    const row = matrix[Math.floor(y / scale) - margin]
    if (!row) continue
    for (let x = 0; x < size; x++) {
      if (row[Math.floor(x / scale) - margin]) raw[y * (size + 1) + 1 + x] = 0
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // bit depth
  header[9] = 0 // greyscale
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ])
}

export function needsQrImage(env: Env = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && !env.WT_SESSION
}

/** Writes the code to RUDDER_HOME and opens it in the default image viewer; returns the file. Throws if it cannot write. */
export function showQrImage(url: string, dataDir: string, run: SyncRunner = runSync, path: typeof win32 = win32): string {
  const file = path.join(dataDir, QR_IMAGE_FILE)
  writeFileSync(file, qrPng(qrMatrix(url)))
  // explorer.exe exits 1 even after opening the file, so its answer says nothing.
  run(["explorer.exe", file])
  return file
}

export function qrImageLine(file: string, locale: TerminalLocale): string {
  if (locale === "zh-Hant") {
    return `此終端機無法顯示可掃描的 QR Code，已開啟圖片：${file}（在 Windows Terminal 執行 rudder 即可直接掃描）`
  }
  return locale === "zh"
    ? `当前终端无法显示可扫描的二维码，已以图片形式打开：${file}（在 Windows Terminal 中运行 rudder 即可直接扫码）`
    : `This console cannot draw a scannable code, so it opened as an image: ${file} (in Windows Terminal the code above scans directly)`
}
