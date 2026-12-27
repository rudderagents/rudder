// Image bytes are recognized by magic, never by a file extension or a data-URL MIME type.
// Dimensions stay as stored: EXIF orientation is not applied (`jpegOrientation` reads it for callers that need it).

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp"

export type SniffedImage = { mediaType: ImageMediaType; width: number; height: number }

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  const png = sniffPng(bytes)
  if (png) return { mediaType: "image/png", ...png }
  const jpeg = sniffJpeg(bytes)
  if (jpeg) return { mediaType: "image/jpeg", ...jpeg }
  const gif = sniffGif(bytes)
  if (gif) return { mediaType: "image/gif", ...gif }
  const webp = sniffWebp(bytes)
  if (webp) return { mediaType: "image/webp", ...webp }
  return null
}

/** The format named by the first 12 bytes alone, without dimensions: enough to tell an image from any other file. */
export function imageMagic(bytes: Uint8Array): ImageMediaType | null {
  if (bytes.length >= PNG.length && PNG.every((byte, i) => bytes[i] === byte)) return "image/png"
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")) return "image/gif"
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp"
  return null
}

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"])
const VIDEO_ISOBMFF_BRANDS = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
  "mp41", "mp42", "avc1", "av01", "hvc1", "hev1",
  "M4V ", "M4VH", "M4VP", "qt  ",
  "3gp4", "3gp5", "3gp6", "3g2a",
  "dash", "msdh", "msix", "f4v ", "mmp4",
])
const AUDIO_ISOBMFF_BRANDS = new Set(["M4A ", "M4B ", "M4P ", "mp42", "isom", "iso2", "qt  "])

function hasIsoBmffBrand(bytes: Uint8Array, brands: Set<string>): boolean {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== "ftyp") return false
  const boxSize = readU32BE(bytes, 0)
  if (boxSize < 16 || boxSize > 1024 || boxSize % 4 !== 0) return false
  const limit = Math.min(bytes.length, boxSize)
  if (brands.has(ascii(bytes, 8, 4))) return true
  for (let offset = 16; offset + 4 <= limit; offset += 4) {
    if (brands.has(ascii(bytes, offset, 4))) return true
  }
  return false
}

/** ISO BMFF `ftyp` check for HEIC/HEIF containers. */
export function heicMagic(bytes: Uint8Array): boolean {
  return hasIsoBmffBrand(bytes, HEIC_BRANDS)
}

/** Magic-byte verification for MP4/MOV/M4V (ISO BMFF/QuickTime), WebM/MKV (EBML), and AVI (RIFF). */
export function videoMagic(bytes: Uint8Array, extLower?: string): boolean {
  if (extLower === ".mp4" || extLower === ".mov" || extLower === ".m4v") {
    return hasIsoBmffBrand(bytes, VIDEO_ISOBMFF_BRANDS)
  }
  if (extLower === ".webm" || extLower === ".mkv") {
    if (bytes.length < 16 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
      return false
    }
    const header = ascii(bytes, 0, Math.min(bytes.length, 64)).toLowerCase()
    return extLower === ".webm" ? header.includes("webm") : (header.includes("matroska") || header.includes("webm"))
  }
  if (extLower === ".avi") {
    return bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "AVI "
  }
  if (hasIsoBmffBrand(bytes, VIDEO_ISOBMFF_BRANDS)) return true
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "AVI ") return true
  if (bytes.length >= 16 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    const header = ascii(bytes, 0, Math.min(bytes.length, 64)).toLowerCase()
    return header.includes("webm") || header.includes("matroska")
  }
  return false
}

export function pdfMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 8
    && ascii(bytes, 0, 5) === "%PDF-"
    && (bytes[5] === 0x31 || bytes[5] === 0x32)
    && bytes[6] === 0x2e
    && bytes[7]! >= 0x30
    && bytes[7]! <= 0x39
}

const MPEG1_L1_KBPS = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0]
const MPEG1_L2_KBPS = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0]
const MPEG1_L3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const MPEG2_L1_KBPS = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0]
const MPEG2_L23_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const MPEG_SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000, 0],
  2: [22050, 24000, 16000, 0],
  0: [11025, 12000, 8000, 0],
}

function isValidMp3Magic(bytes: Uint8Array): boolean {
  if (bytes.length >= 10
    && ascii(bytes, 0, 3) === "ID3"
    && bytes[3]! <= 4
    && bytes[4] === 0
    && (bytes[5]! & 0x0f) === 0
    && (bytes[6]! & 0x80) === 0
    && (bytes[7]! & 0x80) === 0
    && (bytes[8]! & 0x80) === 0
    && (bytes[9]! & 0x80) === 0) {
    return true
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || (bytes[1]! & 0xe0) !== 0xe0) return false
  const version = (bytes[1]! >> 3) & 0x03
  const layer = (bytes[1]! >> 1) & 0x03
  const bitrateIdx = (bytes[2]! >> 4) & 0x0f
  const sampleRateIdx = (bytes[2]! >> 2) & 0x03
  const padding = (bytes[2]! >> 1) & 0x01
  if (version === 0x01 || layer === 0x00 || bitrateIdx === 0x00 || bitrateIdx === 0x0f || sampleRateIdx === 0x03) {
    return false
  }
  const sampleRate = MPEG_SAMPLE_RATES[version]?.[sampleRateIdx] ?? 0
  if (sampleRate === 0) return false
  const table = version === 3
    ? (layer === 3 ? MPEG1_L1_KBPS : layer === 2 ? MPEG1_L2_KBPS : MPEG1_L3_KBPS)
    : (layer === 3 ? MPEG2_L1_KBPS : MPEG2_L23_KBPS)
  const bitrate = table[bitrateIdx]! * 1000
  if (bitrate === 0) return false
  const frameLen = layer === 3
    ? (Math.floor((12 * bitrate) / sampleRate) + padding) * 4
    : Math.floor(((version === 3 || layer === 2 ? 144 : 72) * bitrate) / sampleRate) + padding
  if (frameLen < 4) return false
  if (bytes.length >= frameLen + 2) {
    return bytes[frameLen] === 0xff && (bytes[frameLen + 1]! & 0xe0) === 0xe0
  }
  return true
}

function isValidAdtsMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 7 || bytes[0] !== 0xff || (bytes[1]! & 0xf6) !== 0xf0) return false
  const profile = (bytes[2]! >> 6) & 0x03
  const sampleRateIdx = (bytes[2]! >> 2) & 0x0f
  const frameLen = ((bytes[3]! & 0x03) << 11) | (bytes[4]! << 3) | ((bytes[5]! >> 5) & 0x07)
  if (profile === 3 || sampleRateIdx >= 13 || frameLen < 7) return false
  if (bytes.length >= frameLen + 2) {
    return bytes[frameLen] === 0xff && (bytes[frameLen + 1]! & 0xf6) === 0xf0
  }
  return true
}

/** Magic-byte verification for MP3, WAV, M4A, AAC ADTS, FLAC, OGG/Opus, AIFF, and CAF. */
export function audioMagic(bytes: Uint8Array, extLower?: string): boolean {
  switch (extLower) {
    case ".mp3":
      return isValidMp3Magic(bytes)
    case ".wav":
      return bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE"
    case ".m4a":
      return hasIsoBmffBrand(bytes, AUDIO_ISOBMFF_BRANDS)
    case ".aac":
      return isValidAdtsMagic(bytes)
    case ".flac":
      return bytes.length >= 4 && ascii(bytes, 0, 4) === "fLaC"
    case ".ogg":
      return bytes.length >= 28 && ascii(bytes, 0, 4) === "OggS" && bytes[4] === 0
    case ".opus":
      return bytes.length >= 36 && ascii(bytes, 0, 4) === "OggS" && bytes[4] === 0 && ascii(bytes, 28, 8) === "OpusHead"
    case ".aiff":
      return bytes.length >= 12 && ascii(bytes, 0, 4) === "FORM" && (ascii(bytes, 8, 4) === "AIFF" || ascii(bytes, 8, 4) === "AIFC")
    case ".caf":
      return bytes.length >= 8 && ascii(bytes, 0, 4) === "caff" && bytes[4] === 0 && bytes[5] === 1
    case undefined:
      return isValidMp3Magic(bytes)
        || isValidAdtsMagic(bytes)
        || (bytes.length >= 4 && ascii(bytes, 0, 4) === "fLaC")
        || (bytes.length >= 28 && ascii(bytes, 0, 4) === "OggS" && bytes[4] === 0)
        || (bytes.length >= 8 && ascii(bytes, 0, 4) === "caff" && bytes[4] === 0 && bytes[5] === 1)
        || (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE")
        || (bytes.length >= 12 && ascii(bytes, 0, 4) === "FORM" && (ascii(bytes, 8, 4) === "AIFF" || ascii(bytes, 8, 4) === "AIFC"))
        || hasIsoBmffBrand(bytes, AUDIO_ISOBMFF_BRANDS)
    default:
      return false
  }
}

const IMAGE_HEADER_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"])
const HEIC_EXTS = new Set([".heic", ".heif"])
const VIDEO_EXTS = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"])
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".aiff", ".caf"])

/** Verifies that `bytes` match the real binary header expected for `extLower` (including leading dot). */
export function verifiedMediaMagic(bytes: Uint8Array, extLower: string): boolean {
  if (IMAGE_HEADER_EXTS.has(extLower)) return sniffImage(bytes) !== null
  if (HEIC_EXTS.has(extLower)) return heicMagic(bytes)
  if (VIDEO_EXTS.has(extLower)) return videoMagic(bytes, extLower)
  if (extLower === ".pdf") return pdfMagic(bytes)
  if (AUDIO_EXTS.has(extLower)) return audioMagic(bytes, extLower)
  return false
}

/** `result` on a completed imageGeneration item: a base64 string or a base64 data URL. Anything else is not pixels. */
function validateBase64Payload(payload: string): string | null {
  let hasWhitespace = false
  let nonWs = 0
  let padCount = 0
  let seenPad = false
  for (let i = 0; i < payload.length; i += 1) {
    const c = payload.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
      hasWhitespace = true
      continue
    }
    if (c === 61) {
      seenPad = true
      padCount += 1
      if (padCount > 2) return null
      nonWs += 1
      continue
    }
    if (seenPad) return null
    const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47
    if (!ok) return null
    nonWs += 1
  }
  if (nonWs < 8 || nonWs % 4 !== 0) return null
  return hasWhitespace ? payload.replace(/\s+/g, "") : payload
}

export function bytesFromImageResult(result: unknown): Uint8Array | null {
  if (typeof result !== "string") return null
  const trimmed = result.trim()
  if (!trimmed) return null
  let payload = trimmed
  if (/^data:/i.test(trimmed)) {
    const marker = /^data:[^,]*,/i.exec(trimmed)
    if (!marker || !/^data:[^,]*;base64,/i.test(trimmed)) return null
    payload = trimmed.slice(marker[0].length)
  }
  const valid = validateBase64Payload(payload)
  if (!valid) return null
  const decoded = Buffer.from(valid, "base64")
  return decoded.length > 0 ? new Uint8Array(decoded) : null
}

function sniffPng(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null
  for (let i = 0; i < PNG.length; i++) if (bytes[i] !== PNG[i]) return null
  // IHDR length is 13 and the type sits immediately after the signature.
  if (readU32BE(bytes, 8) !== 13) return null
  if (ascii(bytes, 12, 4) !== "IHDR") return null
  return positive(readU32BE(bytes, 16), readU32BE(bytes, 20))
}

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function sniffJpeg(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let i = 2
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) return null
    while (i < bytes.length && bytes[i] === 0xff) i++
    if (i >= bytes.length) return null
    const marker = bytes[i]!
    i++
    // Standalone markers (SOI, RST, EOI, TEM) carry no length.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9) return null
    if (i + 1 >= bytes.length) return null
    const length = (bytes[i]! << 8) | bytes[i + 1]!
    if (length < 2 || i + length > bytes.length) return null
    if (SOF.has(marker)) {
      if (length < 7) return null
      return positive((bytes[i + 5]! << 8) | bytes[i + 6]!, (bytes[i + 3]! << 8) | bytes[i + 4]!)
    }
    // Start of scan: pixel data follows and a SOF would already have been seen.
    if (marker === 0xda) return null
    i += length
  }
  return null
}

/** A JPEG's EXIF orientation (1–8): 5–8 are turned a quarter, so the photo shows height × width. 1 when absent. */
export function jpegOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1
  let i = 2
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) return 1
    while (i < bytes.length && bytes[i] === 0xff) i++
    if (i >= bytes.length) return 1
    const marker = bytes[i]!
    i++
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xda || marker === 0xd9 || i + 1 >= bytes.length) return 1
    const length = (bytes[i]! << 8) | bytes[i + 1]!
    if (length < 2 || i + length > bytes.length) return 1
    if (marker === 0xe1 && length >= 8 && ascii(bytes, i + 2, 6) === "Exif\0\0") {
      return tiffOrientation(bytes, i + 8, i + length)
    }
    i += length
  }
  return 1
}

function tiffOrientation(bytes: Uint8Array, start: number, end: number): number {
  if (end > bytes.length || start + 8 > end) return 1
  const little = ascii(bytes, start, 2) === "II"
  if (!little && ascii(bytes, start, 2) !== "MM") return 1
  const u16 = (at: number) => (little ? bytes[at]! | (bytes[at + 1]! << 8) : (bytes[at]! << 8) | bytes[at + 1]!)
  const u32 = (at: number) => (little ? (u16(at) | (u16(at + 2) << 16)) >>> 0 : ((u16(at) << 16) | u16(at + 2)) >>> 0)
  const ifd = start + u32(start + 4)
  if (ifd + 2 > end) return 1
  const count = u16(ifd)
  for (let n = 0; n < count; n++) {
    const entry = ifd + 2 + n * 12
    if (entry + 12 > end) return 1
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8)
      return value >= 1 && value <= 8 ? value : 1
    }
  }
  return 1
}

function sniffGif(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 10) return null
  const head = ascii(bytes, 0, 6)
  if (head !== "GIF87a" && head !== "GIF89a") return null
  return positive(bytes[6]! | (bytes[7]! << 8), bytes[8]! | (bytes[9]! << 8))
}

function sniffWebp(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 16 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null
  const chunk = ascii(bytes, 12, 4)
  if (chunk === "VP8X") {
    if (bytes.length < 30) return null
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
    return positive(width, height)
  }
  if (chunk === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null
    const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! * 0x1000000)
    return positive((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
  }
  if (chunk === "VP8 ") {
    // RFC 6386 §9.1: 3-byte frame tag at 20..22 (bit 0 === 0 for keyframe), start code 0x9d 0x01 0x2a at 23..25.
    if (bytes.length < 30 || (bytes[20]! & 1) !== 0) return null
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null
    const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff
    const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff
    return positive(width, height)
  }
  return null
}

function positive(width: number, height: number): { width: number; height: number } | null {
  if (width <= 0 || height <= 0) return null
  return { width, height }
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = ""
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]!)
  return out
}

function indexOf(bytes: Uint8Array, needle: number[], from: number): number {
  for (let i = from; i + needle.length <= bytes.length; i++) {
    let found = true
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle[j]) {
        found = false
        break
      }
    }
    if (found) return i
  }
  return -1
}
