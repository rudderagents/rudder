// Which picture file a reply names: the one rule both the turn's attached pictures (`turn-images.ts`) and the phone's
// reply file cards (`file.stat` / `file.thumb` / `file.get` / `file.ship` with `messageId`) follow.
// A picture is named by an absolute or ~/ path, a path relative to the session folder, a Markdown image, or a bare
// file name. A bare name is looked up in the directories the same reply mentioned before it (nearest preceding first,
// at most MAX_DIRECTORIES), then in the session folder.

import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, extname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { siblingWorktrees } from "./workspace"

/** The picture formats a reply's files may be read as from anywhere on the computer. */
export const PICTURE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"])
/** The largest picture read from outside the session folder. */
export const PICTURE_LIMIT_BYTES = 8 * 1024 * 1024

// Quotes, brackets, whitespace and CJK punctuation delimit runs. Scan each run once so a run without an
// extension does not restart a greedy path match at every character.
const PATH_RUN = /[^\s`'"()<>[\]{}|，。、；：！？「」『』（）]+/g
const PICTURE_END = /\.(?:png|jpe?g|gif|webp)(?!\.*[\w/-])/gi
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})[^\r\n]*(?:\r?\n[\s\S]*?(?:^ {0,3}\1[ \t]*\r?$|(?![\s\S]))|$)/
const CODE_SPAN = /`+[^`\r\n]*`+/
// Bound nested destination parentheses so malformed output has a finite matching cost.
const pathCharacter = String.raw`(?:[^\s()<>\\]|\\[^\s])`
let pathPart = pathCharacter
for (let depth = 0; depth < 8; depth++) pathPart = String.raw`(?:${pathCharacter}|\((?:${pathPart})*\))`
const linkTitle = String.raw`(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?`
const localLink = String.raw`(?<!\\)!?\[[^[\]\r\n]*\]\([ \t]*(?:<(?<anglePath>[^<>\r\n]+)>|(?<plainPath>(?:${pathPart})+))${linkTitle}[ \t]*\)`
const IMAGE_MARKUP = new RegExp([CODE_FENCE.source, CODE_SPAN.source, localLink].join("|"), "gm")

// Directories a reply mentions that a later bare file name may live in. Kept small so the scan stays linear.
const MAX_DIRECTORIES = 8
// Each mention that might be a directory costs one stat; past this many per reply the rest are not checked.
const MAX_DIRECTORY_CHECKS = 64
const WORKTREE_LOOKUP_TIMEOUT_MS = 1_500

const WINDOWS = process.platform === "win32"
const TRAILING_SEPARATORS = WINDOWS ? /[\\/]+$/ : /\/+$/
const ENDS_WITH_SEPARATOR = WINDOWS ? /[\\/]$/ : /\/$/
/** A Windows directory mention worth a stat: a drive, home or rooted path, never a UNC share or device namespace. */
export const ABSOLUTE_MENTION_WIN32 = /^(?:[A-Za-z]:[\\/]|~[\\/]|\/(?![\\/]))/
const ABSOLUTE_MENTION = WINDOWS ? ABSOLUTE_MENTION_WIN32 : /^(?:~\/|\/)/

/**
 * One picture a reply names. A plain string or `explicitPath` has one place; a bare name has the directories to try
 * (nearest first), then the session folder.
 */
export type ReplyPicture = string | { explicitPath: string } | { bareName: string; directories: string[] }

/** The words the reply used for `picture`. */
export function mentionOf(picture: ReplyPicture): string {
  if (typeof picture === "string") return picture
  return "explicitPath" in picture ? picture.explicitPath : picture.bareName
}

function picturePaths(picture: ReplyPicture): string[] {
  if (typeof picture === "string") return [picture.trim()]
  if ("explicitPath" in picture) return [picture.explicitPath.trim()]
  return [...picture.directories.map((directory) => join(directory, picture.bareName)), picture.bareName]
}

/** Where `picture` may be, absolute, in the order to try. */
function placesOf(picture: ReplyPicture, cwd: string): string[] {
  return picturePaths(picture).map((path) => absolutePath(path, cwd))
}

/** One lazy Git lookup per resolution, and only for a path that spells out a worktree name and a file. */
export function picturePlacesInReply(cwd: string) {
  let siblings: Promise<Map<string, string>> | undefined
  return async function* (picture: ReplyPicture, allowSibling: boolean): AsyncGenerator<string> {
    const places = new Set(placesOf(picture, cwd))
    yield* places
    if (!allowSibling) return
    for (const raw of picturePaths(picture)) {
      if (ABSOLUTE_MENTION.test(raw) || isAbsolute(raw)) continue
      const [name, ...parts] = raw.split(WINDOWS ? /[\\/]+/ : /\/+/).filter((part) => part && part !== ".")
      if (!name || parts.length === 0 || name === ".." || parts.includes("..")) continue
      siblings ??= siblingWorktrees(cwd, AbortSignal.timeout(WORKTREE_LOOKUP_TIMEOUT_MS)).catch(() => new Map<string, string>())
      const root = (await siblings).get(name)
      if (!root) continue
      const place = join(root, ...parts)
      if (places.has(place)) continue
      places.add(place)
      yield place
    }
  }
}

/**
 * Pictures the reply's own turn read or edited that `picture` may mean, when its words did not resolve: a relative
 * mention matches a touched path ending with the same segments, a bare name one with that file name. An agent reading
 * `/a/workspace/_archive/x/icons.png` and then writing `_archive/x/icons.png` from another folder meant that file.
 */
export function touchedPicturePlaces(picture: ReplyPicture, touched: readonly string[]): string[] {
  const out: string[] = []
  const split = (path: string) => path.split(WINDOWS ? /[\\/]+/ : /\/+/).filter((part) => part && part !== ".")
  for (const raw of picturePaths(picture)) {
    if (!raw || ABSOLUTE_MENTION.test(raw) || isAbsolute(raw)) continue
    const tail = split(raw)
    if (tail.length === 0 || tail.includes("..")) continue
    for (const path of touched) {
      if (!isAbsolute(path) || !isPictureName(path) || out.includes(path)) continue
      const parts = split(path)
      if (parts.length < tail.length) continue
      const end = parts.slice(parts.length - tail.length)
      if (end.every((part, index) => (WINDOWS ? part.toLowerCase() === tail[index]!.toLowerCase() : part === tail[index]))) out.push(path)
    }
  }
  return out
}

export function isPictureName(path: string): boolean {
  return PICTURE_EXTENSIONS.has(extname(path).toLowerCase())
}

/** `path` as an absolute path: `~/` (or `~\` on Windows) is the home folder, a relative path is under `cwd`. */
export function absolutePath(path: string, cwd: string): string {
  if (!path) return ""
  if (path === "~") return homedir()
  if (path.startsWith("~/") || (WINDOWS && path.startsWith("~\\"))) return join(homedir(), path.slice(2))
  return isAbsolute(path) ? path : join(cwd, path)
}

function localPath(path: string): string | undefined {
  if (!/^file:\/\//i.test(path)) return path.includes("://") ? undefined : path
  try {
    return fileURLToPath(path)
  } catch {
    return undefined
  }
}

function markdownImagePath(destination: string): string | undefined {
  if (!WINDOWS) destination = destination.replace(/\\([()])/g, "$1")
  if (destination.includes("://")) return localPath(destination)
  try {
    return decodeURIComponent(destination)
  } catch {
    // A filesystem name may contain a literal percent sign.
    return destination
  }
}

/** A run's picture end (0: none). Taking the last eligible end preserves the old greedy match; a bare extension has no path prefix. */
function pictureEnd(run: string): number {
  let end = 0
  for (const extension of run.matchAll(PICTURE_END)) {
    if (extension.index > 0) end = extension.index + extension[0].length
  }
  return end
}

/** How folders are checked: the stat, and the time all of one reply's checks get. Tests swap both. */
export const directoryProbe = { stat: (path: string) => stat(path), timeoutMs: 1_500 }
/** Folder stats in flight at once, so one reply cannot fill the filesystem thread pool. */
const DIRECTORY_CONCURRENCY = 8

/**
 * The absolute mentions in `text` that may be directories and really are, at most MAX_DIRECTORY_CHECKS of them, checked
 * without blocking the event loop, DIRECTORY_CONCURRENCY at a time. A folder not answered within
 * `directoryProbe.timeoutMs` (a stuck network mount) counts as absent, so the turn's end is never held up for long.
 */
async function directoriesIn(text: string): Promise<Set<string>> {
  const queue: string[] = []
  for (const [run] of text.matchAll(PATH_RUN)) {
    if (queue.length >= MAX_DIRECTORY_CHECKS) break
    if (pictureEnd(run) !== 0) continue
    const candidate = localPath(run)
    if (candidate && !ENDS_WITH_SEPARATOR.test(candidate) && ABSOLUTE_MENTION.test(candidate) && !queue.includes(candidate)) queue.push(candidate)
  }
  const found = new Set<string>()
  let open = true
  const worker = async () => {
    for (let path = queue.shift(); path !== undefined && open; path = queue.shift()) {
      const info = await directoryProbe.stat(absolutePath(path, "/")).catch(() => null)
      if (open && info?.isDirectory()) found.add(path)
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, directoryProbe.timeoutMs)
  })
  await Promise.race([Promise.all(Array.from({ length: Math.min(DIRECTORY_CONCURRENCY, queue.length) }, worker)), late])
  clearTimeout(timer)
  open = false
  return new Set(found)
}

function* mentions(text: string, directories: string[], known: ReadonlySet<string>): Generator<string> {
  for (const [run] of text.matchAll(PATH_RUN)) {
    const end = pictureEnd(run)
    if (end === 0) {
      // A directory a later bare name lives in: it ends with a separator, or is absolute and really is one.
      const candidate = localPath(run)
      if (candidate && (ENDS_WITH_SEPARATOR.test(candidate) || known.has(candidate))) noteDirectory(directories, candidate)
      continue
    }
    const path = localPath(run.slice(0, end))?.replace(/^[*_~]+(?=[^/])/, "")
    if (path) yield path
  }
}

function noteDirectory(directories: string[], raw: string) {
  const directory = raw.replace(/^[*_~]+(?=[^/])/, "").replace(TRAILING_SEPARATORS, "")
  if (!directory || directory === "." || directory === "..") return
  const at = directories.indexOf(directory)
  if (at >= 0) directories.splice(at, 1)
  directories.push(directory)
  if (directories.length > MAX_DIRECTORIES) directories.shift()
}

/** Picture paths named in `text`, in order. URLs other than `file://` are not files on this computer. */
export function imageMentions(text: string): string[] {
  return [...mentions(text, [], new Set())]
}

/** The turn and handoff gates include decoded Markdown destinations without probing folders. */
export function hasReplyPicture(text: string): boolean {
  if (mentions(text, [], new Set()).next().done === false) return true
  if (!text.includes("](")) return false
  for (const match of text.matchAll(IMAGE_MARKUP)) {
    const destination = match.groups?.anglePath ?? match.groups?.plainPath
    if (destination && isPictureName(markdownImagePath(destination) ?? "")) return true
  }
  return false
}

function* textPictures(text: string, directories: string[], known: ReadonlySet<string>): Iterable<ReplyPicture> {
  for (const path of mentions(text, directories, known)) {
    if (/[\\/]/.test(path)) {
      yield path
      noteDirectory(directories, dirname(path))
    } else if (directories.length === 0) yield path
    else yield { bareName: path, directories: [...directories].reverse() }
  }
}

/** A reply read once: the pictures it names, in order, and the directories the whole reply named (oldest first). */
export type ReadReply = { pictures: ReplyPicture[]; directories: string[] }

let reads = 0
/** Replies read so far (tests: a card's three calls read its reply once). */
export function replyReads(): number {
  return reads
}

/** Reads reply `text`: the pictures it names and where a bare name may be. */
export async function readReply(text: string): Promise<ReadReply> {
  reads++
  // Folders matter only to a bare picture name; a reply without one costs no filesystem lookup.
  const bare = imageMentions(text).some((path) => !/[\\/]/.test(path))
  const known = bare ? await directoriesIn(text) : new Set<string>()
  const directories: string[] = []
  const pictures: ReplyPicture[] = []
  let end = 0
  for (const match of text.matchAll(IMAGE_MARKUP)) {
    pictures.push(...textPictures(text.slice(end, match.index), directories, known))
    end = match.index + match[0].length
    const destination = match.groups?.anglePath ?? match.groups?.plainPath
    const path = destination && markdownImagePath(destination)
    if (path && isPictureName(path)) {
      pictures.push({ explicitPath: path })
      noteDirectory(directories, dirname(path))
    } else {
      const quoted = bare ? localPath(match[0].match(/^`+([^`\r\n]+)`+$/)?.[1]?.trim() ?? "") : undefined
      // A quoted relative directory need not end with a slash; the joined picture is checked on read.
      if (quoted && !pictureEnd(quoted) && !ABSOLUTE_MENTION.test(quoted) && /[\\/]/.test(quoted)) {
        noteDirectory(directories, quoted)
      }
      pictures.push(...textPictures(match[0], directories, known))
    }
  }
  pictures.push(...textPictures(text.slice(end), directories, known))
  return { pictures, directories }
}

/** The reply's own reading of a mention; an unmatched spelling keeps the ordinary lookup only. */
export function replyPictureForMention(reply: ReadReply, mention: string): { picture: ReplyPicture; named: boolean } {
  const picture = reply.pictures.find((picture) => mentionOf(picture) === mention)
  if (picture) return { picture, named: true }
  if (!/[\\/]/.test(mention) && !mention.startsWith("~")) {
    return { picture: { bareName: mention, directories: [...reply.directories].reverse() }, named: false }
  }
  return { picture: mention, named: false }
}
