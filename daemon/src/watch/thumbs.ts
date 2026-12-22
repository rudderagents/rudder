// Watch-size JPEG thumbnails of attachments (`GET …/attachments/:id?w=<px>`). macOS only (`sips`, as image-preview.ts);
// other computers answer 501 and the watch shows "在 iPhone 上看".

import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sniffImage } from "../image-bytes"
import type { PreviewRunner } from "../image-preview"
import { type BoundedQueue, sharedSipsQueue } from "../worker-pool"

export const THUMB_MAX_WIDTH = 400
export const THUMB_MIN_WIDTH = 16
/** Height ≤ 2 × width; taller pictures keep their top. */
export const THUMB_MAX_ASPECT = 2
export const THUMB_MAX_BYTES = 256 * 1024
const TIMEOUT_MS = 5_000

/** null: no `w` given; "invalid": not an integer or below the minimum; otherwise clamped to THUMB_MAX_WIDTH. */
export function parseThumbWidth(raw: string | null): number | null | "invalid" {
  if (raw === null) return null
  if (!/^\d{1,9}$/.test(raw)) return "invalid"
  const width = Number(raw)
  if (width < THUMB_MIN_WIDTH) return "invalid"
  return Math.min(width, THUMB_MAX_WIDTH)
}

export type Thumbnail = { data: Uint8Array; width: number; height: number; cropped: boolean }

const defaultRun: PreviewRunner = async (argv, timeoutMs) => {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: timeoutMs, killSignal: "SIGKILL" })
  return proc.exited
}

export async function makeThumbnail(
  bytes: Uint8Array,
  width: number,
  options: { platform?: string; run?: PreviewRunner; quality?: number } = {},
): Promise<Thumbnail | "not_image" | "unavailable"> {
  const source = sniffImage(bytes)
  if (!source) return "not_image"
  if ((options.platform ?? process.platform) !== "darwin") return "unavailable"
  const run = options.run ?? defaultRun
  let dir: string | null = null
  try {
    dir = await mkdtemp(join(tmpdir(), "rudder-thumb-"))
    const input = join(dir, "source")
    const out = join(dir, "thumb.jpg")
    await writeFile(input, bytes)
    const target = Math.min(width, source.width)
    const visibleHeight = Math.min(source.height, source.width * THUMB_MAX_ASPECT)
    const cropped = visibleHeight < source.height
    const targetHeight = Math.max(1, Math.round(visibleHeight * target / source.width))
    let visible = input
    if (cropped) {
      // sips treats --cropOffset 0 0 as a centered crop. The canvas source rectangle pins the top edge.
      visible = join(dir, "visible.png")
      const script = join(dir, "top.js")
      await writeFile(script, `const canvas = new Canvas(${target}, ${targetHeight})
canvas.getContext("2d").drawImage(sips.images[0], 0, 0, ${source.width}, ${visibleHeight}, 0, 0, ${target}, ${targetHeight})
new Output(canvas, "visible.png").addToQueue()`)
      const crop = await run(["sips", "-j", script, input, "--out", dir], TIMEOUT_MS)
      if (crop !== 0) throw new Error(`sips crop exited ${crop}`)
    }
    const code = await run(
      ["sips", "--resampleHeightWidth", String(targetHeight), String(target), "-s", "format", "jpeg",
        "-s", "formatOptions", String(options.quality ?? 70), visible, "--out", out], TIMEOUT_MS,
    )
    if (code !== 0) throw new Error(`sips exited ${code}`)
    const { size } = await stat(out)
    if (size > THUMB_MAX_BYTES) throw new Error(`thumbnail is ${size} bytes`)
    const result = await readFile(out)
    const shape = sniffImage(result)
    if (!shape) throw new Error("sips wrote no readable JPEG")
    return { data: result, width: shape.width, height: shape.height, cropped }
  } catch (error) {
    console.warn("rudderd: making an attachment thumbnail failed:", error)
    return "unavailable"
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}

/** Small LRU: a watch re-asks for the same thumbnail on every redraw of a reply. */
export class ThumbCache {
  private readonly map = new Map<string, Thumbnail>()
  private readonly inFlight = new Map<string, Promise<ThumbOutcome>>()

  constructor(
    private readonly capacity = 16,
    private readonly sipsQueue?: BoundedQueue,
  ) {}

  getOrMake(key: string, make: () => Promise<ThumbOutcome>): Promise<ThumbOutcome> {
    const hit = this.get(key)
    if (hit) return Promise.resolve(hit)
    const pending = this.inFlight.get(key)
    if (pending) return pending
    const queue = this.sipsQueue ?? sharedSipsQueue()
    const task = queue
      .tryRun(make)
      .then((result) => {
        if (typeof result !== "string") this.set(key, result)
        return result
      })
      .catch((error): ThumbOutcome => {
        console.warn("rudderd: making an attachment thumbnail failed:", error)
        return "unavailable"
      })
      .finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, task)
    return task
  }
  get(key: string): Thumbnail | undefined {
    const value = this.map.get(key)
    if (value) {
      this.map.delete(key)
      this.map.set(key, value)
    }
    return value
  }
  set(key: string, value: Thumbnail): void {
    this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value as string)
  }
}

export type ThumbOutcome = Thumbnail | "busy" | "read_failed" | "not_found" | "not_image" | "unavailable"

/** The HTTP answer for a thumbnail outcome (shared by the watch route and phones that send `?w=`). */
export function thumbResponse(outcome: ThumbOutcome): Response {
  if (outcome === "busy" || outcome === "read_failed") return Response.json({ error: outcome }, { status: 503 })
  if (outcome === "not_found") return Response.json({ error: "not found" }, { status: 404 })
  if (outcome === "not_image") return Response.json({ error: "not_image" }, { status: 415 })
  if (outcome === "unavailable") return Response.json({ error: "thumbnail_unavailable" }, { status: 501 })
  return new Response(outcome.data, {
    headers: {
      "content-type": "image/jpeg",
      "content-length": String(outcome.data.byteLength),
      "x-content-type-options": "nosniff",
      "x-rudder-thumb-width": String(outcome.width),
      "x-rudder-thumb-height": String(outcome.height),
      "x-rudder-thumb-cropped": outcome.cropped ? "1" : "0",
    },
  })
}
