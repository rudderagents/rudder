import { basename } from "node:path"
import { pathToFileURL } from "node:url"
import { readPlainFile, withAttachmentPaths } from "../attachments"
import { imageMagic } from "../image-bytes"
import { isRustImageAvailable, rustImageEncodeJpeg } from "../native/rust-bridge"
import { isWorkerPoolEnabled, sharedCpuPool } from "../worker-pool"
import type { Json } from "./json"
import type { AdapterImage } from "./types"

/**
 * Raw-byte cap for an image pasted into a JSON line (Claude stream-json, ACP).
 * Base64 grows by 4/3, and one stdio line stops at MAX_LINE_LENGTH (16M chars), so keep this under 12MB. Codex gets a path instead, so it is not capped here.
 */
export const INLINE_IMAGE_LIMIT_BYTES = 8 * 1024 * 1024
export const INLINE_TOTAL_LIMIT_BYTES = 8 * 1024 * 1024
export const INLINE_COMPRESS_THRESHOLD_BYTES = 300 * 1024
export const INLINE_MAX_EDGE = 1920
export const INLINE_JPEG_QUALITY = 85
export const INLINE_COMPRESS_MIN_RATIO = 0.85
const INLINE_ENCODE_TIMEOUT_MS = 5_000

const IMAGE_MEDIA: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
}

/** MIME type for an image the agent can be shown directly. Other files stay a path in the text. */
export function imageMediaType(name: string): string | undefined {
  const dot = name.lastIndexOf(".")
  if (dot < 0 || dot === name.length - 1) return undefined
  return IMAGE_MEDIA[name.slice(dot + 1).toLowerCase()]
}

/** Claude stream-json user content: a string, or text plus image blocks when there is something to show. */
export async function claudeUserContent(text: string, images: AdapterImage[]): Promise<string | Json[]> {
  const { blocks, skipped } = await inlineBlocks(images, (image, data) => ({
    type: "image",
    source: { type: "base64", media_type: image.mediaType, data },
  }))
  const finalText = withAttachmentPaths(text, skipped)
  if (blocks.length === 0) return finalText
  if (finalText) blocks.unshift({ type: "text", text: finalText })
  return blocks
}

/** Codex `turn/start` input. `localImage` is a path on this computer; Codex opens the file itself. */
export function codexTurnInput(text: string, images: AdapterImage[] = []) {
  return [
    { type: "text", text, text_elements: [] as unknown[] },
    ...images.map((image) => ({ type: "localImage", path: image.path })),
  ]
}

/**
 * opencode `prompt_async` parts: the text, then a `file` part (a file:// URL opencode reads itself, t3code's contract)
 * for each `image/*` file at or under INLINE_IMAGE_LIMIT_BYTES. Bigger ones fall back to their path in the text.
 */
export function opencodePromptParts(text: string, images: AdapterImage[] = []): Json[] {
  const attached: AdapterImage[] = []
  const skipped: string[] = []
  for (const image of images) {
    if (image.mediaType.startsWith("image/") && image.bytes <= INLINE_IMAGE_LIMIT_BYTES) attached.push(image)
    else skipped.push(image.path)
  }
  const finalText = withAttachmentPaths(text, skipped)
  return [
    { type: "text", text: finalText },
    ...attached.map((image) => ({ type: "file", mime: image.mediaType, filename: basename(image.path), url: pathToFileURL(image.path).href })),
  ]
}

/** True when this ACP `initialize` result advertised `promptCapabilities.image`. */
export function acpAcceptsImages(init: unknown): boolean {
  if (!init || typeof init !== "object") return false
  const caps = (init as { agentCapabilities?: { promptCapabilities?: { image?: unknown } } }).agentCapabilities
  return caps?.promptCapabilities?.image === true
}

/** ACP `session/prompt` blocks. Image blocks only when the agent said it accepts them; skipped images fall back to paths. */
export async function acpPrompt(text: string, images: AdapterImage[], acceptsImages: boolean): Promise<Json[]> {
  if (!acceptsImages) return [{ type: "text", text: withAttachmentPaths(text, images.map((image) => image.path)) }]
  const { blocks, skipped } = await inlineBlocks(images, (image, data) => ({
    type: "image",
    mimeType: image.mediaType,
    data,
  }))
  const finalText = withAttachmentPaths(text, skipped)
  return [{ type: "text", text: finalText }, ...blocks]
}

/** pi RPC prompt payload: base64 image blocks plus text with path fallback for any image that could not be inlined. */
export async function piPrompt(text: string, images: AdapterImage[] = []): Promise<{ text: string; images: Json[] }> {
  const { blocks, skipped } = await inlineBlocks(images, (image, data) => ({
    type: "image",
    mimeType: image.mediaType,
    data,
  }))
  return { text: withAttachmentPaths(text, skipped), images: blocks }
}

function isAnimatedWebp(data: Uint8Array): boolean {
  return (
    data.byteLength >= 21 &&
    data[12] === 0x56 &&
    data[13] === 0x50 &&
    data[14] === 0x38 &&
    data[15] === 0x58 &&
    (data[20]! & 0x02) !== 0
  )
}

async function maybeCompressInlineImage(data: Buffer, mediaType: string): Promise<{ data: Buffer; mediaType: string }> {
  if (data.byteLength <= INLINE_COMPRESS_THRESHOLD_BYTES || mediaType === "image/gif" || !isRustImageAvailable()) {
    return { data, mediaType }
  }
  const detected = imageMagic(data)
  if (!detected || detected === "image/gif" || (detected === "image/webp" && isAnimatedWebp(data))) {
    return { data, mediaType }
  }
  try {
    const encoded = isWorkerPoolEnabled()
      ? await sharedCpuPool().encodeImageJpegBytes(data, INLINE_MAX_EDGE, INLINE_JPEG_QUALITY, { timeoutMs: INLINE_ENCODE_TIMEOUT_MS })
      : rustImageEncodeJpeg(data, INLINE_MAX_EDGE, INLINE_JPEG_QUALITY)
    if (encoded && encoded.byteLength > 0 && encoded.byteLength < data.byteLength * INLINE_COMPRESS_MIN_RATIO) {
      return { data: encoded, mediaType: "image/jpeg" }
    }
  } catch {
    // Fail open to original bytes if native image encoding fails or times out.
  }
  return { data, mediaType }
}

async function inlineBlocks(
  images: AdapterImage[],
  block: (image: AdapterImage, data: string) => Json,
): Promise<{ blocks: Json[]; skipped: string[] }> {
  const blocks: Json[] = []
  const skipped: string[] = []
  let usedBytes = 0
  for (const image of images) {
    if (image.bytes > INLINE_IMAGE_LIMIT_BYTES) {
      skipped.push(image.path)
      continue
    }
    // A symlink, a vanished file, or one that grew past the cap falls back to the path in the text.
    const data = await readPlainFile(image.path, INLINE_IMAGE_LIMIT_BYTES).catch(() => null)
    if (!data) {
      skipped.push(image.path)
      continue
    }
    const prepared = await maybeCompressInlineImage(
      Buffer.from(data.buffer, data.byteOffset, data.byteLength),
      image.mediaType,
    )
    if (prepared.data.byteLength > INLINE_TOTAL_LIMIT_BYTES - usedBytes) {
      skipped.push(image.path)
      continue
    }
    usedBytes += prepared.data.byteLength
    blocks.push(
      block(
        { ...image, mediaType: prepared.mediaType, bytes: prepared.data.byteLength },
        prepared.data.toString("base64"),
      ),
    )
  }
  return { blocks, skipped }
}
