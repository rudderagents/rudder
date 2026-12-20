// picture files an agent wrote or named during a turn, attached under the reply when the turn ends.
// Any picture file on this computer that the reply names is attached: an absolute or ~/ path, a path relative to
// the session folder, or a Markdown image. A bare file name (no directory) is looked up in the directories the same
// reply mentions (nearest preceding first, at most MAX_DIRECTORIES, then the session folder); no match is ignored.
// Every file needs a picture extension and must pass the size, signature and symlink checks against its own root.

import { basename, extname, isAbsolute, relative } from "node:path"
import { readPlainFile } from "./attachments"
import { sniffImage, type ImageMediaType } from "./image-bytes"
import { absolutePath, hasReplyPicture, imageMentions, mentionOf, PICTURE_EXTENSIONS, PICTURE_LIMIT_BYTES, picturePlacesInReply, readReply, type ReplyPicture } from "./reply-files"
import { isWindows, refusesExternalPicture } from "./platform"
import { locateReplyPicture } from "./file-service"

export { imageMentions }

export const TURN_IMAGE_LIMIT_BYTES = PICTURE_LIMIT_BYTES
export const TURN_IMAGE_MAX = 12

/** Filesystem lookups one turn may spend on candidate pictures, so a hostile reply cannot pin the event loop. */
export const TURN_IMAGE_MAX_ATTEMPTS = 200

/** A picture the turn named, and the message whose text named it (none for a path a tool wrote). */
export type TurnPicture = { picture: ReplyPicture; messageId?: string }
type ImageCandidate = ReplyPicture | TurnPicture

/** One way the turn named a picture: the words, and the message that used them. */
export type ImageMention = { path: string; messageId?: string }

/** What the turn wrote or said, in the order it happened. Text blocks keep their latest text and their first place. */
export class TurnImageScan {
  private readonly sources: ({ path: string } | { text: string })[] = []
  private readonly texts = new Map<string, string>()

  notePaths(paths: string[]) {
    for (const path of paths) if (path) this.sources.push({ path })
  }

  noteText(id: string, text: string) {
    if (!this.texts.has(id)) this.sources.push({ text: id })
    this.texts.set(id, text)
  }

  /** Nothing the turn wrote or said names a picture (checked without touching the filesystem). */
  get isEmpty(): boolean {
    return this.sources.every((source) => !("path" in source) && !hasReplyPicture(this.texts.get(source.text) ?? ""))
  }

  /** Each picture named, with the message that named it. */
  async pictures(): Promise<TurnPicture[]> {
    const out: TurnPicture[] = []
    for (const source of this.sources) {
      if ("path" in source) out.push({ picture: source.path })
      else for (const picture of (await readReply(this.texts.get(source.text) ?? "")).pictures) out.push({ picture, messageId: source.text })
    }
    return out
  }

  async candidates(): Promise<ReplyPicture[]> {
    return (await this.pictures()).map(({ picture }) => picture)
  }
}

export type TurnImage = {
  /** The file's base name, as the phone captions it. */
  fileName: string
  /** Relative to the session folder. */
  sourcePath?: string
  /** The ways the turn named this file, in order: the reply that used those words shows no file card for them. */
  mentions: ImageMention[]
  mediaType: ImageMediaType
  width: number
  height: number
  bytes: Uint8Array
}

/** The readable pictures among `candidates`, deduplicated by resolved path, at most TURN_IMAGE_MAX. Never throws. */
export async function collectTurnImages(
  named: ImageCandidate[] | Promise<ImageCandidate[]>,
  cwd: string,
  // Test seam: called once per path that reaches the filesystem.
  onAttempt?: (path: string) => void,
  windows = isWindows(),
): Promise<TurnImage[]> {
  const seen = new Set<string>()
  const out: TurnImage[] = []
  const byPath = new Map<string, TurnImage>()
  const byTarget = new Map<string, TurnImage>()
  const candidates = await named
  const replyPlaces = picturePlacesInReply(cwd)
  function remember(image: TurnImage, mention: ImageMention) {
    if (!image.mentions.some((known) => known.path === mention.path && known.messageId === mention.messageId)) image.mentions.push(mention)
  }
  let attempts = 0

  // "gone": not a usable picture, keep looking; "seen": already attached or tried; else the picture.
  async function load(rawPath: string, mention: ImageMention): Promise<TurnImage | "gone" | "seen"> {
    const path = absolutePath(rawPath.trim(), cwd)
    if (!path) return "gone"
    if (seen.has(path)) {
      const known = byPath.get(path)
      if (!known) return "gone"
      remember(known, mention)
      return "seen"
    }
    if (!PICTURE_EXTENSIONS.has(extname(path).toLowerCase())) return "gone"
    if (attempts >= TURN_IMAGE_MAX_ATTEMPTS) return "gone"
    const rel = relative(cwd, path)
    const external = rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)
    if (external && refusesExternalPicture(path, windows)) return "gone"
    attempts++
    seen.add(path)
    onAttempt?.(path)
    let data: Uint8Array
    let target: string
    try {
      const location = await locateReplyPicture(cwd, path)
      target = location.path
      const known = byTarget.get(target)
      if (known) {
        byPath.set(path, known)
        remember(known, mention)
        return "seen"
      }
      data = await readPlainFile(target, TURN_IMAGE_LIMIT_BYTES, undefined, location.singleLink, location.access)
    } catch {
      return "gone"
    }
    const sniffed = sniffImage(data)
    if (!sniffed) return "gone"
    const image: TurnImage = { fileName: basename(path), ...(external ? {} : { sourcePath: rel }), mentions: [mention], ...sniffed, bytes: data }
    byTarget.set(target, image)
    byPath.set(path, image)
    return image
  }

  for (const candidate of candidates) {
    const { picture, messageId } = typeof candidate === "object" && "picture" in candidate ? candidate : { picture: candidate, messageId: undefined }
    const mention: ImageMention = { path: mentionOf(picture), ...(messageId ? { messageId } : {}) }
    for await (const place of replyPlaces(picture, messageId !== undefined)) {
      if (out.length >= TURN_IMAGE_MAX || attempts >= TURN_IMAGE_MAX_ATTEMPTS) {
        // Past the caps nothing new is read, but a picture already attached still learns the names it goes by.
        const known = byPath.get(absolutePath(place.trim(), cwd))
        if (!known) continue
        remember(known, mention)
        break
      }
      const image = await load(place, mention)
      if (image === "seen") break
      if (image === "gone") continue
      out.push(image)
      break
    }
  }
  return out
}
