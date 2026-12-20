// v169: a tiny JPEG of an agent image, carried inside its message row so the phone can show it blurred at once and
// fetch the full picture afterwards (as WhatsApp does). macOS only (native ImageIO FFI, with `sips` fallback);
// elsewhere a row has no preview and the phone keeps the plain ground.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isRustImageAvailable, rustImageEncodeJpeg } from "./native/rust-bridge"
import { isWorkerPoolEnabled, sharedCpuPool, sharedSipsQueue } from "./worker-pool"

/** Longest side of the preview, in pixels. */
export const PREVIEW_EDGE = 32
/** A preview past this is dropped: it rides in every frame that carries its row. */
export const PREVIEW_MAX_BYTES = 2048
const TIMEOUT_MS = 5_000

export type PreviewRunner = (argv: string[], timeoutMs: number) => Promise<number>

const defaultRun: PreviewRunner = async (argv, timeoutMs) => {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: timeoutMs, killSignal: "SIGKILL" })
  return proc.exited
}

async function runNativePreview(bytes: Uint8Array): Promise<string | undefined> {
  const preview = isWorkerPoolEnabled()
    ? await sharedCpuPool().encodeImageJpegBytes(bytes, PREVIEW_EDGE, 50, { timeoutMs: TIMEOUT_MS })
    : rustImageEncodeJpeg(bytes, PREVIEW_EDGE, 50)
  if (!preview) return undefined
  if (preview.byteLength > PREVIEW_MAX_BYTES) throw new Error(`preview is ${preview.byteLength} bytes`)
  return preview.toString("base64")
}

async function runImagePreview(bytes: Uint8Array, options: { platform?: string; run?: PreviewRunner } = {}): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "rudder-preview-"))
  try {
    const source = join(dir, "source")
    const out = join(dir, "preview.jpg")
    await writeFile(source, bytes)
    const code = await (options.run ?? defaultRun)(
      ["sips", "-s", "format", "jpeg", "-s", "formatOptions", "50", "-Z", String(PREVIEW_EDGE), source, "--out", out],
      TIMEOUT_MS,
    )
    if (code !== 0) throw new Error(`sips exited ${code}`)
    const preview = await readFile(out)
    if (preview.byteLength > PREVIEW_MAX_BYTES) throw new Error(`preview is ${preview.byteLength} bytes`)
    return preview.toString("base64")
  } catch (error) {
    console.warn("rudderd: making an agent image preview failed:", error)
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Base64 JPEG, longest side `PREVIEW_EDGE`, or undefined when it cannot be made here (logged, never thrown). */
export async function imagePreview(bytes: Uint8Array, options: { platform?: string; run?: PreviewRunner } = {}): Promise<string | undefined> {
  if ((options.platform ?? process.platform) !== "darwin") return undefined
  try {
    const outcome = await sharedSipsQueue().tryRun(async () => {
      if (options.run === undefined && isRustImageAvailable()) {
        try {
          const encoded = await runNativePreview(bytes)
          if (encoded !== undefined) return encoded
        } catch {
          // Fall back to `sips` if native decode/encode fails on an unusual container or worker restarts.
        }
      }
      return runImagePreview(bytes, options)
    })
    return outcome === "busy" ? undefined : outcome
  } catch (error) {
    console.warn("rudderd: making an agent image preview failed:", error)
    return undefined
  }
}
