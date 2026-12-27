/**
 * r75 §2.1: files the agent mentions, read from the session's working directory for the phone. `file.stat`,
 * `file.thumb`, `file.get` (the `attachment.get` slice shape) and `file.ship` (encrypt and PUT to the relay Worker's
 * blob lane), plus `attachment.fetch` (the reverse: a phone's encrypted upload pulled from the blob lane and saved as
 * an attachment). A path must stay inside the session's cwd after realpath, so neither `..` nor a symlink leaves it.
 * The one exception is a picture (`reply-files.ts`): an absolute picture path, or a picture the reply named by
 * `messageId`, may be anywhere on the computer, under the turn images' checks (`locateReplyPicture`).
 * Thumbnails and screen-size copies come from macOS `qlmanage` / `sips`; elsewhere they answer `unsupported`.
 */
import { createCipheriv, createDecipheriv, createHash } from "node:crypto"
import { type BigIntStats, constants } from "node:fs"
import { copyFile, type FileHandle, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, posix, relative, win32 } from "node:path"
import { ATTACHMENT_LIMIT_BYTES, type LocatedAttachment, type PlainFileAccess, fileVersion, findAttachment, openPlainFile, readPlainFile, readPlainWindow } from "./attachments"
import { attachBinaryPayload } from "./binary-frame"
import { jpegOrientation, sniffImage, verifiedMediaMagic } from "./image-bytes"
import { isRustImageAvailable, rustImageEncodeJpeg, rustImageEncodeJpegLadder, RustFfiError, RustStatus } from "./native/rust-bridge"
import { copyError, phoneCopy } from "./phone-copy"
import { formatSliceResult, sliceWindow } from "./relay-attachment"
import { absolutePath, isPictureName, PICTURE_LIMIT_BYTES, picturePlacesInReply, readReply, type ReadReply, replyPictureForMention, touchedPicturePlaces } from "./reply-files"
import { isUncPath, isWindows, refusesExternalPicture, windowsPathProblem } from "./platform"
import { isWorkerPoolEnabled, sharedCpuPool } from "./worker-pool"
import { assertNotProtected, hasHiddenSegment, openRegular, realpathDeepAsync, resolveSafeAsync, warmProtectedRoots, WORKSPACE_ROOT } from "./workspace"

export const FILE_LIMIT_BYTES = ATTACHMENT_LIMIT_BYTES
export const THUMB_MAX_EDGE = 360
export const THUMB_MAX_BYTES = 64 * 1024
export const THUMB_HIGH_MAX_EDGE = 720
export const THUMB_HIGH_MAX_BYTES = 128 * 1024
export const SCREEN_MAX_EDGE = 2048
export const THUMB_CACHE_BYTES = 200 * 1024 * 1024
const TOOL_TIMEOUT_MS = 15_000
const METADATA_TIMEOUT_MS = 30_000
const MAX_PREVIEW_BUILDS = 4
export const MAX_PREVIEW_QUEUE = 32
const SNAPSHOT_BUFFER_BYTES = 256 * 1024
const SCREEN_JPEG_PASSTHROUGH_BYTES = 256 * 1024
const META_CACHE = 512
const HEADER_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
const TOOL_OUTPUT_BYTES = 64 * 1024
const BLOB_TIMEOUT_MS = 20_000
const BLOB_ERROR_BYTES = 2048
// Each transfer may hold the source, a crypto result, and a joined or transport copy.
const MAX_ACTIVE_BLOB_TRANSFERS = 4
const SHIPPED_TTL_MS = 10 * 60 * 1000
const MAX_FETCHED_ATTACHMENTS = 512
const BLOB_ID = /^[A-Za-z0-9_-]{16,64}$/

export type FileKind = "image" | "pdf" | "video" | "other"
export type FileVariant = "original" | "screen"

export type FileStat = {
  name: string
  size: number
  mediaType: string
  kind: FileKind
  mtimeMs: number
  width?: number
  height?: number
  durationMs?: number
  /** Cached screen-size JPEG byte count when already built on disk (never triggers conversion from `file.stat`). */
  screenSize?: number
}

/** One run of an outside tool: argv, a timeout, and what it printed. Tests swap it for a fake. */
export type ToolRunner = (argv: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; timedOut: boolean }>

export type FileServiceOptions = {
  /** `RUDDER_HOME/thumbs`: thumbnails and screen-size copies. */
  cacheDir: string
  /** Base of the blob lane, e.g. `https://api.rudderagents.com`. */
  blobBase: string
  /** Additional allowlisted relay/blob origins the phone may select via `blob.base`. */
  allowedBlobBases?: readonly string[]
  platform?: string
  fetch?: typeof fetch
  run?: ToolRunner
  cacheLimitBytes?: number
  transferTimeoutMs?: number
  /** Longest a stat waits on one metadata probe (copy plus tool); past it the stat goes without dimensions or duration. */
  metadataTimeoutMs?: number
  /** Maximum pending preview builds allowed to queue behind the active preview workers before returning `busy`. */
  maxPreviewQueue?: number
}

const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".aiff": "audio/aiff",
  ".caf": "audio/x-caf",
  ".svg": "image/svg+xml",
  ".rtf": "application/rtf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".zip": "application/zip",
}

export function mediaTypeOf(name: string): string {
  return MEDIA_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream"
}

export function kindOf(mediaType: string): FileKind {
  if (mediaType.startsWith("image/")) return "image"
  if (mediaType === "application/pdf") return "pdf"
  if (mediaType.startsWith("video/")) return "video"
  return "other"
}

export function fail(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

/**
 * `input` relative to `cwd`, or absolute; the real path must be a plain file inside the real `cwd`. Errors:
 * not_found, forbidden (outside, through a symlink or `..`, or through a hidden segment), not_file.
 * Hidden (dot) files and folders are refused on both spellings, as `resolveSafe` does: a session folder is often the
 * home folder, and `.ssh` / `.env` must not reach the phone. The one exception is a picture: a file whose first bytes
 * are PNG / JPEG / GIF / WebP may be read from a hidden folder (agents keep screenshots under `.claude/`, `.codex/`),
 * because those formats carry no keys. Protected paths stay refused either way. `allowHidden` is for the daemon's own
 * attachment paths under `.rudder/`, which the phone names by id, never by path.
 */
export async function resolveInside(cwd: string, input: string, options: LocationOptions = {}): Promise<string> {
  return (await checkedLocation(cwd, input, options)).path
}

/** `windows`: whether UNC paths are refused; tests pass it to exercise the Windows rule on macOS. */
type LocationOptions = { allowHidden?: boolean; windows?: boolean }

async function checkedLocation(cwd: string, input: string, options: LocationOptions = {}) {
  if (!input || input.includes("\0")) throw fail("path required", "invalid")
  const candidate = isAbsolute(input) ? input : join(cwd, input)
  // Even a realpath of a UNC path dials the host with the user's NTLM credentials; a UNC session folder still works.
  // Device and NT namespaces (`\\?\`, `\\.\`, `\??\UNC\…`) reach a host or device the same way.
  const windows = options.windows ?? isWindows()
  if (windows && ((isUncPath(candidate) && !inside(cwd, candidate)) || windowsPathProblem(input) || windowsPathProblem(candidate))) {
    throw fail(`${basename(input)} is outside the session folder`, "forbidden")
  }
  await warmProtectedRoots()
  assertNotProtected([candidate])
  if (isSensitivePath(candidate, windows, cwd)) throw fail(`${basename(input)} is outside the session folder`, "forbidden")
  const resolvedParent = await realpathDeepAsync(dirname(candidate)).catch(() => null)
  if (resolvedParent) {
    const resolvedCandidate = join(resolvedParent, basename(candidate))
    assertNotProtected([resolvedCandidate])
    if (isSensitivePath(resolvedCandidate, windows, cwd)) throw fail(`${basename(input)} is outside the session folder`, "forbidden")
  }
  const linkStat = await lstat(candidate).catch(() => null)
  if (linkStat?.isSymbolicLink()) {
    const linkTarget = await readlink(candidate).catch(() => null)
    if (linkTarget) {
      const targetPath = isAbsolute(linkTarget) ? linkTarget : join(resolvedParent ?? dirname(candidate), linkTarget)
      assertNotProtected([targetPath])
      if (isSensitivePath(targetPath, windows, cwd)) throw fail(`${basename(input)} is outside the session folder`, "forbidden")
      const targetParent = await realpathDeepAsync(dirname(targetPath)).catch(() => null)
      if (targetParent) {
        const resolvedTarget = join(targetParent, basename(targetPath))
        assertNotProtected([resolvedTarget])
        if (isSensitivePath(resolvedTarget, windows, cwd)) throw fail(`${basename(input)} is outside the session folder`, "forbidden")
      }
    }
  }
  const root = await realpath(cwd).catch(() => null)
  if (!root) throw fail("session folder not found", "not_found")
  const real = await realpath(candidate).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "ENOENT" || error.code === "ENOTDIR" ? fail(`${basename(input)} not found`, "not_found") : fail(error.message, "not_found")
  })
  const rel = relative(root, real)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw fail(`${basename(input)} is outside the session folder`, "forbidden")
  const hidden = !options.allowHidden && (hasHiddenSegment(rel) || hasHiddenSegment(relative(cwd, candidate)))
  assertNotProtected([candidate, real])
  const access: PlainFileAccess = { root: { path: root, identity: await lstat(root) }, check: hidden ? (handle) => requireVerifiedMedia(handle, basename(real)) : undefined }
  const handle = await openPlainFile(real, undefined, false, access).catch((error: NodeJS.ErrnoException) => {
    if (hidden && error.code === "not_file") throw copyError(phoneCopy.hiddenPath(), { code: "forbidden" })
    throw error
  })
  await handle.close()
  return { path: real, access }
}

const POSIX_SENSITIVE_ROOTS = ["/etc", "/private/etc", "/var/db", "/private/var/db", "/System", "/proc", "/sys", "/dev"]
const WINDOWS_SENSITIVE_USER_DIRS = [
  "\\google\\chrome\\user data",
  "\\microsoft\\edge\\user data",
  "\\bravesoftware",
  "\\mozilla\\firefox\\profiles",
  "\\1password",
]

function hasPathHiddenSegment(path: string): boolean {
  return path.split(/[\\/]+/).some((segment) => segment.startsWith(".") && segment !== "." && segment !== "..")
}

function isSystemSensitivePath(path: string, windows: boolean): boolean {
  if (windows) {
    const unified = win32.normalize(path.replace(/\//g, "\\")).toLowerCase().replace(/^[a-z]:/, "")
    return unified === "\\windows\\system32\\config"
      || unified.startsWith("\\windows\\system32\\config\\")
      || unified === "\\windows\\ntds"
      || unified.startsWith("\\windows\\ntds\\")
  }
  const normalized = posix.normalize(path.replace(/\\/g, "/")).replace(/\/+$/, "") || "/"
  const fold = process.platform === "darwin"
  const candidate = fold ? normalized.toLowerCase() : normalized
  for (const root of POSIX_SENSITIVE_ROOTS) {
    const target = fold ? root.toLowerCase() : root
    if (candidate === target || candidate.startsWith(`${target}/`)) return true
  }
  return false
}

function isSensitivePath(path: string, windows: boolean, cwd?: string): boolean {
  return isSystemSensitivePath(path, windows)
    || (!(cwd && isSensitiveUserLibraryPath(cwd, windows)) && isSensitiveUserLibraryPath(path, windows))
}

export function isSensitiveUserLibraryPath(path: string, windows: boolean): boolean {
  if (windows) {
    const unified = win32.normalize(path.replace(/\//g, "\\")).toLowerCase()
    return WINDOWS_SENSITIVE_USER_DIRS.some((segment) => unified.includes(`${segment}\\`) || unified.endsWith(segment))
  }
  const normalized = posix.normalize(path.replace(/\\/g, "/")).replace(/\/+$/, "") || "/"
  const fold = process.platform === "darwin"
  const candidate = fold ? normalized.toLowerCase() : normalized
  const rawLibRoot = posix.normalize(join(homedir(), "Library").replace(/\\/g, "/")).replace(/\/+$/, "")
  const libRoot = fold ? rawLibRoot.toLowerCase() : rawLibRoot
  const icloudRoot = `${libRoot}/${fold ? "mobile documents" : "Mobile Documents"}`
  if (candidate === icloudRoot || candidate.startsWith(`${icloudRoot}/`)) return false
  return candidate === libRoot || candidate.startsWith(`${libRoot}/`)
}

async function requireVerifiedMedia(handle: FileHandle, name: string): Promise<void> {
  const ext = extname(name).toLowerCase()
  const info = await handle.stat()
  if (!info.isFile() || info.size === 0) throw copyError(phoneCopy.hiddenPath(), { code: "forbidden" })
  if (info.nlink !== 1) throw fail(`${name} has other names`, "forbidden")
  const head = new Uint8Array(Math.min(info.size, PICTURE_HEAD_BYTES))
  const { bytesRead } = await handle.read(head, 0, head.length, 0)
  const slice = head.subarray(0, bytesRead)
  if (!verifiedMediaMagic(slice, ext)) throw copyError(phoneCopy.hiddenPath(), { code: "forbidden" })
}

/** The shared read policy for turn attachments and file cards, including cards from stored replies. */
export async function locateReplyPicture(cwd: string, input: string, options: { windows?: boolean; maxBytes?: number | null } = {}): Promise<Located> {
  const name = basename(input)
  if (!input || input.includes("\0")) throw fail("path required", "invalid")
  if (!isAbsolute(input) || !isPictureName(input)) throw fail(`${name} is not a picture path`, "forbidden")
  if (inside(cwd, input)) return { ...await checkedLocation(cwd, input, options), name }
  const windows = options.windows ?? isWindows()
  if (refusesExternalPicture(input, windows) || (windows && windowsPathProblem(input))) {
    throw fail(`${name} is outside the session folder`, "forbidden")
  }
  const maxBytes = options.maxBytes === undefined ? PICTURE_LIMIT_BYTES : options.maxBytes

  // Verified real pictures may live in any non-protected directory, hidden or not; every open re-checks
  // plain-file status, single link, size cap (unless unlimited LAN), and full image headers.
  let path: string
  let anchor: NonNullable<PlainFileAccess["root"]>
  try {
    await warmProtectedRoots()
    assertNotProtected([input])
    if (isSensitivePath(input, windows, cwd)) throw fail(`${name} is outside the session folder`, "forbidden")
    // Resolve the parent before lstat(input) so firmlinks or ancestor symlinks into protected roots
    // return forbidden without leaking whether the leaf exists.
    const resolvedParent = await realpathDeepAsync(dirname(input)).catch(() => null)
    if (resolvedParent) {
      assertNotProtected([join(resolvedParent, name)])
      if (isSensitivePath(join(resolvedParent, name), windows, cwd)) throw fail(`${name} is outside the session folder`, "forbidden")
    }
    if (!(await lstat(input)).isFile()) throw fail(`${name} is not a plain picture file`, "forbidden")
    path = await realpath(input)
    if (refusesExternalPicture(path, windows) || (windows && windowsPathProblem(path))) {
      throw fail(`${name} is outside the session folder`, "forbidden")
    }
    assertNotProtected([input, path])
    if (isSensitivePath(path, windows, cwd)) throw fail(`${name} is outside the session folder`, "forbidden")
    const parent = dirname(path)
    anchor = { path: parent, identity: await lstat(parent) }
  } catch (error) {
    const missing = ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
    if (missing) throw fail(`${name} not found`, "not_found")
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { code: "forbidden" })
  }
  const access: PlainFileAccess = {
    root: anchor,
    check: async handle => void (await checkPicture(handle, name, maxBytes)),
  }
  const handle = await openPlainFile(path, undefined, false, access)
  await handle.close()
  return { path, name, singleLink: true, picture: true, access }
}

/**
 * Explicit absolute local files outside the session workspace. Protected Rudder/Keychain/LaunchAgents and OS-sensitive
 * roots, Windows UNC/device/ADS paths, leaf symlinks, non-regular files, and hard links are always refused; paths
 * touching any hidden segment must pass full media/PDF/audio magic-byte verification.
 */
export async function locateExternalFile(cwd: string, input: string, options: { windows?: boolean; unlimited?: boolean } = {}): Promise<Located> {
  const name = basename(input)
  if (!input || input.includes("\0")) throw fail("path required", "invalid")
  if (!isAbsolute(input)) throw fail(`${name} is outside the session folder`, "forbidden")
  if (inside(cwd, input)) return { ...await checkedLocation(cwd, input, options), name }
  const windows = options.windows ?? isWindows()
  if (refusesExternalPicture(input, windows) || (windows && windowsPathProblem(input))) {
    throw fail(`${name} is outside the session folder`, "forbidden")
  }

  let path: string
  let anchor: NonNullable<PlainFileAccess["root"]>
  try {
    await warmProtectedRoots()
    assertNotProtected([input])
    if (isSystemSensitivePath(input, windows) || isSensitiveUserLibraryPath(input, windows)) {
      throw fail(`${name} is outside the session folder`, "forbidden")
    }
    const resolvedParent = await realpathDeepAsync(dirname(input)).catch(() => null)
    if (resolvedParent) {
      const candidate = join(resolvedParent, name)
      assertNotProtected([candidate])
      if (isSystemSensitivePath(candidate, windows) || isSensitiveUserLibraryPath(candidate, windows)) {
        throw fail(`${name} is outside the session folder`, "forbidden")
      }
    }
    if (!(await lstat(input)).isFile()) throw fail(`${name} is not a plain file`, "forbidden")
    path = await realpath(input)
    if (refusesExternalPicture(path, windows) || (windows && windowsPathProblem(path))) {
      throw fail(`${name} is outside the session folder`, "forbidden")
    }
    assertNotProtected([input, path])
    if (isSystemSensitivePath(path, windows) || isSensitiveUserLibraryPath(path, windows)) {
      throw fail(`${name} is outside the session folder`, "forbidden")
    }
    const parent = dirname(path)
    anchor = { path: parent, identity: await lstat(parent) }
  } catch (error) {
    const missing = ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
    if (missing) throw fail(`${name} not found`, "not_found")
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { code: "forbidden" })
  }
  const hidden = hasPathHiddenSegment(input) || hasPathHiddenSegment(path)
  const access: PlainFileAccess = {
    root: anchor,
    check: async (handle) => {
      const info = await handle.stat()
      if (!info.isFile()) throw fail(`${name} is not a plain file`, "forbidden")
      if (info.nlink !== 1) throw fail(`${name} has other names`, "forbidden")
      if (hidden) await checkVerifiedMediaFile(handle, name, info.size, options.unlimited ? null : FILE_LIMIT_BYTES)
    },
  }
  const handle = await openPlainFile(path, undefined, true, access)
  await handle.close()
  return { path, name, singleLink: true, access }
}

const PICTURE_HEAD_BYTES = 256 * 1024

/** The picture checks on an open handle: a plain file, one name, optional size cap, valid image header. */
async function checkPicture(handle: FileHandle, name: string, maxBytes: number | null = PICTURE_LIMIT_BYTES) {
  const info = await handle.stat()
  if (!info.isFile()) throw fail(`${name} is not a plain picture file`, "forbidden")
  if (info.nlink !== 1) throw fail(`${name} has other names`, "forbidden")
  if (info.size === 0) throw fail(`${name} is not a picture`, "forbidden")
  if (maxBytes !== null && info.size > maxBytes) throw fail(`${name} exceeds ${Math.round(maxBytes / 1024 / 1024)} MB`, "too_large")
  const head = new Uint8Array(Math.min(info.size, PICTURE_HEAD_BYTES))
  const { bytesRead } = await handle.read(head, 0, head.length, 0)
  if (sniffImage(head.subarray(0, bytesRead)) === null) throw fail(`${name} is not a picture`, "forbidden")
  return info
}

async function checkVerifiedMediaFile(handle: FileHandle, name: string, size: number, imageMaxBytes: number | null) {
  if (size === 0) throw copyError(phoneCopy.hiddenPath(), { code: "forbidden" })
  const ext = extname(name).toLowerCase()
  const head = new Uint8Array(Math.min(size, PICTURE_HEAD_BYTES))
  const { bytesRead } = await handle.read(head, 0, head.length, 0)
  if (!verifiedMediaMagic(head.subarray(0, bytesRead), ext)) {
    throw copyError(phoneCopy.hiddenPath(), { code: "forbidden" })
  }
  if (kindOf(mediaTypeOf(name)) === "image" && imageMaxBytes !== null && size > imageMaxBytes) {
    throw fail(`${name} exceeds ${Math.round(imageMaxBytes / 1024 / 1024)} MB`, "too_large")
  }
}

const defaultRun: ToolRunner = async (argv, timeoutMs) => {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: timeoutMs, killSignal: "SIGKILL" })
  const chunks: Uint8Array[] = []
  let size = 0
  let limited = false
  for await (const chunk of proc.stdout) {
    size += chunk.byteLength
    if (size > TOOL_OUTPUT_BYTES) {
      limited = true
      proc.kill("SIGKILL")
      break
    }
    chunks.push(chunk)
  }
  const code = await proc.exited
  return { code: limited ? 1 : code, stdout: Buffer.concat(chunks).toString("utf8"),
    timedOut: !limited && proc.signalCode === "SIGKILL" }
}

/** `sips -g pixelWidth -g pixelHeight` output → dimensions. */
export function parseSipsSize(stdout: string): { width: number; height: number } | null {
  const width = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1])
  const height = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1])
  return width > 0 && height > 0 ? { width, height } : null
}

/**
 * `singleLink`: an upload, which must not be a hard link to some other file (checked again on the open handle).
 * `picture`: a picture outside the session folder, whose `access` check repeats the picture checks on every open.
 * `access`: the verified root and per-handle check every later open repeats.
 */
type Located = { path: string; name: string; singleLink?: boolean; picture?: boolean; access?: PlainFileAccess }
type Reply = { key: string; text: string; touched?: () => string[] }

/** Replies read for their file cards, by session and message: a card's stat, thumbnail and pieces read it once. */
const REPLY_CACHE = 128
type AttachmentDestination = { deviceKey: string; sessionId: string; cwd: string; name: string; generation: number }
type SavedAttachment = { id: string; name: string; bytes: number }
type ShippedFetch = { proof: string; completedAt?: number; task: Promise<SavedAttachment> }

type CachedVariant = "thumb" | "thumb720" | "screen"
type ThumbProfile = {
  variant: "thumb" | "thumb720"
  edge: number
  maxBytes: number
  ladder: ReadonlyArray<readonly [number, number]>
}

export class FileService {
  private readonly platform: string
  private readonly fetchImpl: typeof fetch
  private readonly run: ToolRunner
  private readonly defaultBlobBase: string
  private readonly allowedBlobOrigins = new Set<string>()
  private readonly cacheLimit: number
  private readonly maxPreviewQueue: number
  private readonly building = new Map<string, Promise<void>>()
  private activeBuilds = 0
  private readonly buildWaiters: Array<() => void> = []
  private readonly cacheReaders = new Map<string, number>()
  private readonly trimDeferred = new Set<string>()
  private trimming?: Promise<void>
  private trimRequested = false
  private activeBlobTransfers = 0
  private metadataCopies = 0
  private readonly metadataWaiters: Array<() => void> = []
  private readonly metaCache = new Map<string, Pick<FileStat, "width" | "height" | "durationMs">>()
  private cacheBytes: number | null = null
  private readonly fetched = new Map<string, ShippedFetch>()
  private readonly baseAllowedBlobOrigins = new Set<string>()
  private readonly replies = new Map<string, { length: number; hash: string; read: Promise<ReadReply>; touched?: string[] }>()

  constructor(private readonly options: FileServiceOptions) {
    this.platform = options.platform ?? process.platform
    this.fetchImpl = options.fetch ?? fetch
    this.run = options.run ?? defaultRun
    this.defaultBlobBase = options.blobBase.replace(/\/+$/, "")
    for (const candidate of [options.blobBase, ...(options.allowedBlobBases ?? [])]) {
      const origin = parseAllowedOrigin(candidate)
      if (origin) {
        this.baseAllowedBlobOrigins.add(origin)
        this.allowedBlobOrigins.add(origin)
      }
    }
    this.cacheLimit = options.cacheLimitBytes ?? THUMB_CACHE_BYTES
    this.maxPreviewQueue = Math.max(0, options.maxPreviewQueue ?? MAX_PREVIEW_QUEUE)
  }

  /** Replaces dynamically discovered relay/blob origins while keeping initial default blob bases allowed. */
  setAllowedBlobBases(bases: readonly string[]): void {
    const next = new Set<string>(this.baseAllowedBlobOrigins)
    for (const candidate of bases) {
      const origin = parseAllowedOrigin(candidate)
      if (origin) next.add(origin)
    }
    this.allowedBlobOrigins.clear()
    for (const origin of next) this.allowedBlobOrigins.add(origin)
  }

  private resolveBlobBase(raw: unknown): string {
    if (raw === undefined) return this.defaultBlobBase
    if (typeof raw !== "string") throw fail("blob.base is invalid", "invalid")
    const origin = parseAllowedOrigin(raw)
    if (!origin || !this.allowedBlobOrigins.has(origin)) {
      throw fail("blob.base is not allowed", "invalid")
    }
    return origin
  }

  private useNativeImage(): boolean {
    return this.platform === "darwin" && this.options.run === undefined && isRustImageAvailable()
  }

  private async nativeEncodeFile(sourcePath: string, outPath: string, maxEdge: number, quality: number): Promise<void> {
    if (isWorkerPoolEnabled()) {
      await sharedCpuPool().encodeImageJpegFile(sourcePath, outPath, maxEdge, quality, { timeoutMs: TOOL_TIMEOUT_MS })
      return
    }
    const source = await readFile(sourcePath)
    const encoded = rustImageEncodeJpeg(source, maxEdge, quality)
    if (!encoded) throw fail("native image encoder unavailable", "unsupported")
    await writeFile(outPath, encoded, { mode: 0o600 })
  }

  private async nativeEncodeLadder(
    sourcePath: string,
    outPath: string,
    ladder: ReadonlyArray<readonly [number, number]>,
    maxBytes: number,
  ): Promise<void> {
    if (isWorkerPoolEnabled()) {
      await sharedCpuPool().encodeImageJpegLadder(sourcePath, outPath, ladder, maxBytes, { timeoutMs: TOOL_TIMEOUT_MS })
      return
    }
    const source = await readFile(sourcePath)
    let encoded: Buffer | null
    try {
      encoded = rustImageEncodeJpegLadder(source, ladder, maxBytes)
    } catch (error) {
      if (error instanceof RustFfiError && error.code === RustStatus.ERR_FRAME_TOO_LARGE) {
        throw fail(`thumbnail stayed over ${Math.round(maxBytes / 1024)} KB`, "unsupported")
      }
      throw error
    }
    if (!encoded) throw fail("native image encoder unavailable", "unsupported")
    await writeFile(outPath, encoded, { mode: 0o600 })
  }

  private async nativeEncodeBytes(bytes: Uint8Array, maxEdge: number, quality: number): Promise<Buffer> {
    if (isWorkerPoolEnabled()) {
      return sharedCpuPool().encodeImageJpegBytes(bytes, maxEdge, quality, { timeoutMs: TOOL_TIMEOUT_MS })
    }
    const encoded = rustImageEncodeJpeg(bytes, maxEdge, quality)
    if (!encoded) throw fail("native image encoder unavailable", "unsupported")
    return encoded
  }

  /**
   * A path the agent mentioned, or one of this session's attachments by id. `reply`: the reply the phone read the path
   * in (`messageId`, keyed by session and message); a picture it names is found the way turn images find it
   * (`reply-files.ts`). A `~/` path is under the home folder.
   */
  async locate(
    cwd: string,
    sessionId: string,
    params: Record<string, unknown>,
    knownAttachment?: LocatedAttachment,
    reply?: Reply,
    options?: { unlimited?: boolean },
  ): Promise<Located> {
    if (typeof params.attachmentId === "string" && params.attachmentId) {
      const found = knownAttachment ?? await findAttachment(cwd, sessionId, params.attachmentId)
      if (!found) throw fail("attachment not found", "not_found")
      await checkedLocation(cwd, found.path, { allowHidden: true })
      return { path: found.path, access: found.access, name: found.name, singleLink: true }
    }
    if (typeof params.path !== "string" || !params.path) throw fail("path or attachmentId required", "invalid")
    const mention = params.path
    if (reply && isPictureName(mention) && !mention.includes("\0")) {
      return this.locateNamedPicture(cwd, await this.read(reply), mention, () => this.touched(reply), { unlimited: options?.unlimited })
    }
    const isHome = mention.startsWith("~/") || (isWindows() && mention.startsWith("~\\"))
    const input = isHome ? absolutePath(mention, cwd) : mention
    if (isHome && !inside(homedir(), input)) throw fail(`${basename(mention)} is outside the session folder`, "forbidden")
    try {
      const location = await checkedLocation(cwd, input)
      return { ...location, name: basename(location.path) }
    } catch (error) {
      // Only explicit absolute or ~/ paths staying inside homedir may leave the session folder;
      // relative `..`, `~/..`, and symlink escapes stay forbidden.
      const allowExternal = (isHome || isAbsolute(mention)) && isAbsolute(input) && !inside(cwd, input) && (!isHome || inside(homedir(), input))
      if ((error as { code?: string }).code !== "forbidden" || !allowExternal) throw error
      if (isPictureName(input)) {
        return locateReplyPicture(cwd, input, { maxBytes: options?.unlimited ? null : PICTURE_LIMIT_BYTES })
      }
      return locateExternalFile(cwd, input, { unlimited: options?.unlimited })
    }
  }

  /** Drops cached reply metadata when a session is deleted. */
  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}\n`
    for (const key of this.replies.keys()) {
      if (key.startsWith(prefix)) this.replies.delete(key)
    }
  }

  /** `reply` read once while its text stays the same (least recently used dropped past REPLY_CACHE). */
  private read(reply: Reply): Promise<ReadReply> {
    const known = this.replies.get(reply.key)
    this.replies.delete(reply.key)
    const hash = createHash("sha256").update(reply.text).digest("hex")
    const entry = known && known.length === reply.text.length && known.hash === hash
      ? known
      : { length: reply.text.length, hash, read: readReply(reply.text) }
    this.replies.set(reply.key, entry)
    if (this.replies.size > REPLY_CACHE) this.replies.delete(this.replies.keys().next().value as string)
    return entry.read
  }

  /** The pictures `reply`'s turn read or edited, asked once per reply while it stays in the cache. */
  private touched(reply: Reply): string[] {
    const entry = this.replies.get(reply.key)
    if (!reply.touched) return []
    if (!entry) return reply.touched()
    entry.touched ??= reply.touched()
    return entry.touched
  }

  /**
   * The first place `mention` in `reply` may be that resolves: in the session folder by its rules, elsewhere as a
   * picture anywhere. A bare name missed everywhere is not_found.
   */
  private async locateNamedPicture(
    cwd: string,
    reply: ReadReply,
    mention: string,
    touched?: () => string[],
    options?: { unlimited?: boolean },
  ): Promise<Located> {
    const pictureOptions = options?.unlimited ? { maxBytes: null } : undefined
    const { picture, named } = replyPictureForMention(reply, mention)
    let first: unknown
    let attempts = 0
    for await (const place of picturePlacesInReply(cwd)(picture, named)) {
      attempts++
      try {
        return await locateReplyPicture(cwd, place, pictureOptions)
      } catch (error) {
        first ??= error
      }
    }
    // Words that miss from the session folder: the same picture the turn itself read or edited (`touchedPicturePlaces`).
    for (const place of touched ? touchedPicturePlaces(picture, touched()) : []) {
      try {
        return await locateReplyPicture(cwd, place, pictureOptions)
      } catch {}
    }
    if (attempts === 1 && first) throw first
    throw fail(`${basename(mention)} not found`, "not_found")
  }

  async stat(located: Located, variant: FileVariant = "original", options?: { unlimited?: boolean }): Promise<FileStat> {
    const handle = await this.openLocated(located)
    try {
      const info = await handle.stat()
      if (variant === "screen" && info.size > FILE_LIMIT_BYTES) throw fail(`file exceeds ${FILE_LIMIT_BYTES / 1024 / 1024} MB`, "too_large")
      const mediaType = mediaTypeOf(located.name)
      const kind = kindOf(mediaType)
      const out: FileStat = { name: located.name, size: info.size, mediaType, kind, mtimeMs: info.mtimeMs }
      if (this.platform !== "darwin") {
        if (variant === "screen") throw fail("screen-size copies need macOS", "unsupported")
        return out
      }
      const oversized = info.size > FILE_LIMIT_BYTES
      const allowOversized = variant === "original" && (options?.unlimited === true || allowsOffLanOversizedPreview(kind))
      if (oversized && !allowOversized) return out
      if (variant === "original" && kind === "image") {
        const head = HEADER_IMAGE_TYPES.has(mediaType) ? await this.inspectImageHead(handle, info.size) : null
        if (head?.size) {
          Object.assign(out, head.size)
        } else {
          Object.assign(out, await this.cachedMeta(located, handle, async () => {
            const found: Pick<FileStat, "width" | "height"> = {}
            await this.withMetadataProbe(located, handle, async (probePath) => { Object.assign(found, await this.dimensions(probePath)) }, oversized)
            return found
          }))
        }
        const bigInfo = await handle.stat({ bigint: true })
        const screenFile = join(this.options.cacheDir, `${previewCacheKey(located.path, bigInfo, "screen")}.jpg`)
        const cachedScreen = await stat(screenFile).catch(() => null)
        if (cachedScreen?.isFile()) {
          out.screenSize = cachedScreen.size
        } else if (mediaType === "image/jpeg" && info.size <= SCREEN_JPEG_PASSTHROUGH_BYTES && head?.size
          && Math.max(head.size.width, head.size.height) <= SCREEN_MAX_EDGE && head.orientation <= 1) {
          out.screenSize = info.size
        }
      }
      if (variant === "original" && kind === "video") {
        Object.assign(out, await this.cachedMeta(located, handle, async () => {
          const found: Pick<FileStat, "durationMs"> = {}
          await this.withMetadataProbe(located, handle, async (probePath) => {
            const seconds = await this.videoSeconds(probePath)
            if (seconds !== null) found.durationMs = Math.round(seconds * 1000)
          }, oversized)
          return found
        }))
      }
      if (variant === "screen") {
        if (kind !== "image") throw fail("only images have a screen-size copy", "unsupported")
        return this.withScreenCopy(located, async (screen) => {
          const window = await readPlainWindow(screen, FILE_LIMIT_BYTES, (bytes) => ({ start: 0, end: Math.min(bytes, 256 * 1024) }))
          return { ...out, ...imageDimensions(window.data), size: window.bytes, mediaType: "image/jpeg", name: `${stripExt(located.name)}.jpg` }
        })
      }
      return out
    } finally {
      await handle.close()
    }
  }

  /** `file.thumb`: JPEG, long edge ≤ 360 (≤ 64 KB) by default or ≤ 720 (≤ 128 KB) when requested for image bubbles. */
  async thumb(located: Located, maxEdge?: number): Promise<{ mediaType: "image/jpeg"; data: string; width: number; height: number }>
  async thumb(located: Located, maxEdge: number | undefined, preferBinary: boolean, options?: { unlimited?: boolean }): Promise<{ mediaType: "image/jpeg"; data?: string; binary?: boolean; width: number; height: number }>
  async thumb(located: Located, maxEdge?: number, preferBinary = false, options?: { unlimited?: boolean }): Promise<{ mediaType: "image/jpeg"; data?: string; binary?: boolean; width: number; height: number }> {
    if (this.platform !== "darwin") throw fail("thumbnails need macOS", "unsupported")
    const kind = kindOf(mediaTypeOf(located.name))
    const allowOversizedDirect = options?.unlimited === true || allowsOffLanOversizedPreview(kind)
    const profile = resolveThumbProfile(kind, maxEdge)
    return this.withCached(located, profile.variant, (out, source) => this.makeThumb(located, out, source, profile, allowOversizedDirect), async (file) => {
      const data = await readPlainFile(file, profile.maxBytes)
      const size = imageDimensions(data) ?? { width: 0, height: 0 }
      if (preferBinary) {
        return attachBinaryPayload({ mediaType: "image/jpeg" as const, binary: true, ...size }, data)
      }
      return { mediaType: "image/jpeg" as const, data: Buffer.from(data).toString("base64"), ...size }
    }, { allowOversizedDirect })
  }

  /**
   * Produces a screen-size JPEG copy of an in-memory turn preview buffer when beneficial, caching by content hash so
   * multi-chunk relay reads reuse the same bytes and version. Falls back to the original buffer on non-macOS or errors.
   */
  async screenBytes(bytes: Uint8Array, name: string, cacheKey: string): Promise<Uint8Array> {
    if (this.platform !== "darwin" || kindOf(mediaTypeOf(name)) !== "image" || bytes.byteLength <= THUMB_HIGH_MAX_BYTES) {
      return bytes
    }
    const mediaType = mediaTypeOf(name)
    const size = imageDimensions(bytes)
    if (mediaType === "image/jpeg" && bytes.byteLength <= SCREEN_JPEG_PASSTHROUGH_BYTES && size && Math.max(size.width, size.height) <= SCREEN_MAX_EDGE && jpegOrientation(bytes) <= 1) {
      return bytes
    }
    try {
      const workerEnabled = isWorkerPoolEnabled()
      const useNative = this.useNativeImage()
      const prepared = workerEnabled
        ? await sharedCpuPool().prepareScreenImage(bytes, cacheKey, this.options.cacheDir, SCREEN_MAX_EDGE, 80, useNative, { timeoutMs: TOOL_TIMEOUT_MS })
        : {
            key: createHash("sha256")
              .update(JSON.stringify(["turn-preview-screen", cacheKey, createHash("sha256").update(bytes).digest("hex")]))
              .digest("hex"),
            encoded: undefined,
          }
      const key = prepared.key
      const file = join(this.options.cacheDir, `${key}.jpg`)
      return await this.pinCacheFile(file, async () => {
        const hit = await stat(file).catch(() => null)
        if (hit?.isFile()) {
          const now = new Date()
          await utimes(file, now, now).catch(() => {})
        } else {
          await this.buildCached(key, file, async (out) => {
            await mkdir(this.options.cacheDir, { recursive: true, mode: 0o700 })
            if (prepared.encoded) {
              await writeFile(out, prepared.encoded, { mode: 0o600 })
              return
            }
            if (useNative) {
              try {
                const encoded = await this.nativeEncodeBytes(bytes, SCREEN_MAX_EDGE, 80)
                await writeFile(out, encoded, { mode: 0o600 })
                return
              } catch {
                // Fall back to `sips` if native decode/encode fails on an unusual container.
              }
            }
            const snap = join(this.options.cacheDir, `snap.${crypto.randomUUID()}.tmp${extname(name) || ".img"}`)
            try {
              await Bun.write(snap, bytes)
              const resolvedSize = size ?? await this.dimensions(snap)
              const resize = resolvedSize && Math.max(resolvedSize.width, resolvedSize.height) > SCREEN_MAX_EDGE ? ["-Z", String(SCREEN_MAX_EDGE)] : []
              await this.tool(["sips", "-s", "format", "jpeg", "-s", "formatOptions", "80", ...resize, snap, "--out", out])
            } finally {
              await rm(snap, { force: true })
            }
          })
        }
        const screen = await readPlainFile(file, FILE_LIMIT_BYTES)
        return screen.byteLength < bytes.byteLength ? screen : bytes
      })
    } catch {
      return bytes
    }
  }

  /** `file.get`: one window, the same `{bytes, offset, data}` or `\0RB1` binary shape as `attachment.get`. */
  async slice(located: Located, variant: FileVariant, offset: unknown, length: unknown, version?: unknown): Promise<{ bytes: number; offset: number; data: string; version: string }>
  async slice(located: Located, variant: FileVariant, offset: unknown, length: unknown, version: unknown, preferBinary: boolean, options?: { unlimited?: boolean }): Promise<{ bytes: number; offset: number; data?: string; binary?: boolean; version: string }>
  async slice(located: Located, variant: FileVariant, offset: unknown, length: unknown, version?: unknown, preferBinary = false, options?: { unlimited?: boolean }): Promise<{ bytes: number; offset: number; data?: string; binary?: boolean; version: string }> {
    const limit = options?.unlimited === true && variant === "original" ? Number.MAX_SAFE_INTEGER : FILE_LIMIT_BYTES
    return this.withVariant(located, variant, async (path) => {
      const window = await readPlainWindow(path, limit, (bytes) => sliceWindow(bytes, offset, length),
        undefined,
        variant === "original" && located.singleLink === true, version, variant === "original" ? located.access : undefined)
      return formatSliceResult(window, preferBinary)
    })
  }

  /** Opens a verified plain file handle for LAN-only HTTP Range streaming without loading it into RAM. */
  async openStream(located: Located): Promise<{
    handle: FileHandle
    size: number
    mediaType: string
    name: string
    version: string
    isUnchanged: () => Promise<boolean>
  }> {
    const handle = await openPlainFile(located.path, undefined, located.singleLink === true, located.access)
    try {
      const before = await handle.stat({ bigint: true })
      await located.access?.check?.(handle)
      const opened = await handle.stat({ bigint: true })
      const version = fileVersion(opened)
      if (!opened.isFile() || version !== fileVersion(before)) {
        throw fail("file changed", "file_changed")
      }
      if (opened.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw fail("file exceeds safe streaming size", "too_large")
      }
      const mediaType = mediaTypeOf(located.name)
      const isUnchanged = async () => {
        try {
          const current = await handle.stat({ bigint: true })
          return current.isFile() && fileVersion(current) === version
        } catch {
          return false
        }
      }
      return { handle, size: Number(opened.size), mediaType, name: located.name, version, isUnchanged }
    } catch (error) {
      await handle.close().catch(() => undefined)
      throw error
    }
  }

  /** `file.ship`: the whole file, AES-256-GCM with the phone's key, PUT to the blob lane. */
  async ship(located: Located, variant: FileVariant, blob: unknown, cancel?: AbortSignal): Promise<{ bytes: number; sha256: string }> {
    const { id, token, key, nonce, base } = blobParams(blob, "uploadToken")
    const targetBase = this.resolveBlobBase(base)
    return this.transfer(async (signal) => {
      const plain = await this.withVariant(located, variant, (path) => readPlainFile(path, FILE_LIMIT_BYTES, undefined,
        variant === "original" && located.singleLink, variant === "original" ? located.access : undefined))
      signal.throwIfAborted()
      const sealed = await sealAsync(plain, key, nonce, signal)
      const response = await this.blobRequest(id, signal, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "content-length": String(sealed.byteLength) },
        body: sealed,
      }, targetBase)
      if (!response.ok) throw await blobError(response, signal)
      void response.body?.cancel().catch(() => undefined)
      return { bytes: sealed.byteLength, sha256: await sha256HexAsync(plain, signal) }
    }, cancel)
  }

  /**
   * `attachment.fetch`: GET the phone's ciphertext, decrypt, save. Identical retries share the same destination and proof.
   */
  async fetchAttachment(destination: AttachmentDestination, blob: unknown, save: (bytes: Uint8Array, signal: AbortSignal) => Promise<SavedAttachment>, cancel?: AbortSignal) {
    const { id, token, key, nonce, base } = blobParams(blob, "downloadToken")
    const targetBase = this.resolveBlobBase(base)
    const destinationKey = createHash("sha256").update(JSON.stringify([destination.deviceKey, destination.sessionId, id])).digest("hex")
    const proof = createHash("sha256").update(JSON.stringify([
      destination.cwd, destination.name, destination.generation,
      targetBase, token, Buffer.from(key).toString("base64"), Buffer.from(nonce).toString("base64"),
    ])).digest("hex")
    this.sweepFetched()
    const known = this.fetched.get(destinationKey)
    if (known) {
      if (known.proof !== proof) throw fail("blob already requested with different attachment parameters", "conflict")
      return { attachment: await known.task }
    }
    if (this.fetched.size >= MAX_FETCHED_ATTACHMENTS) throw fail("attachment intake is busy; retry later", "busy")
    const task = this.transfer(async (signal) => {
      const response = await this.blobRequest(id, signal, { headers: { authorization: `Bearer ${token}` } }, targetBase)
      if (!response.ok) throw await blobError(response, signal)
      const sealed = await readBlob(response, FILE_LIMIT_BYTES + 16, signal)
      signal.throwIfAborted()
      return save(await openSealedAsync(sealed, key, nonce, signal), signal)
    }, cancel)
    const entry: ShippedFetch = { proof, task }
    this.fetched.set(destinationKey, entry)
    void task.then(
      () => { entry.completedAt = Date.now() },
      () => { if (this.fetched.get(destinationKey) === entry) this.fetched.delete(destinationKey) },
    )
    return { attachment: await task }
  }

  private async transfer<T>(work: (signal: AbortSignal) => Promise<T>, cancel?: AbortSignal): Promise<T> {
    cancel?.throwIfAborted()
    if (this.activeBlobTransfers >= MAX_ACTIVE_BLOB_TRANSFERS) throw fail("blob transfer is busy; retry later", "busy")
    this.activeBlobTransfers += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(fail("blob transfer timed out; retry later", "blob_timeout")),
      this.options.transferTimeoutMs ?? BLOB_TIMEOUT_MS)
    timer.unref?.()
    try {
      return await work(cancel ? AbortSignal.any([cancel, controller.signal]) : controller.signal)
    } finally {
      clearTimeout(timer)
      this.activeBlobTransfers -= 1
    }
  }

  private async blobRequest(id: string, signal: AbortSignal, options: RequestInit, targetBase = this.defaultBlobBase): Promise<Response> {
    signal.throwIfAborted()
    try {
      const response = this.fetchImpl(`${targetBase}/v1/blob/${id}`, { ...options, signal })
      void response.then((value) => {
        if (signal.aborted && !value.body?.locked) void value.body?.cancel().catch(() => undefined)
      }, () => undefined)
      return await abortable(response, signal)
    } catch (error) {
      signal.throwIfAborted()
      throw fail(`blob lane unreachable: ${error instanceof Error ? error.message : String(error)}`, "blob_unreachable")
    }
  }

  private sweepFetched() {
    const cutoff = Date.now() - SHIPPED_TTL_MS
    for (const [id, entry] of this.fetched) {
      if (entry.completedAt !== undefined && entry.completedAt < cutoff) this.fetched.delete(id)
    }
  }

  private async withVariant<T>(located: Located, variant: FileVariant, use: (path: string) => Promise<T>): Promise<T> {
    if (variant === "original") return use(located.path)
    if (this.platform !== "darwin") throw fail("screen-size copies need macOS", "unsupported")
    if (kindOf(mediaTypeOf(located.name)) !== "image") throw fail("only images have a screen-size copy", "unsupported")
    return this.withScreenCopy(located, use)
  }

  private openLocated(located: Located) {
    return openPlainFile(located.path, undefined, located.singleLink, located.access)
  }

  /** Hand external tools a copy of the verified file descriptor. */
  private async withSnapshot(located: Located, use: (copy: string) => Promise<void>, source?: FileHandle, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const handle = source ?? await this.openLocated(located)
    let copy: string | undefined
    try {
      try {
        const info = await handle.stat({ bigint: true })
        await located.access?.check?.(handle)
        if (info.size > BigInt(FILE_LIMIT_BYTES)) throw fail("preview source exceeds 50 MB", "too_large")
        await mkdir(this.options.cacheDir, { recursive: true, mode: 0o700 })
        copy = join(this.options.cacheDir, `snap.${crypto.randomUUID()}.tmp${extname(located.path)}`)
        const out = await open(copy, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
        try {
          const buffer = Buffer.alloc(SNAPSHOT_BUFFER_BYTES)
          let offset = 0
          for (;;) {
            signal?.throwIfAborted()
            const limit = Math.min(buffer.length, FILE_LIMIT_BYTES - offset + 1)
            const { bytesRead } = await handle.read(buffer, 0, limit, offset)
            if (bytesRead === 0) break
            if (offset + bytesRead > FILE_LIMIT_BYTES) throw fail("preview source exceeds 50 MB", "too_large")
            let written = 0
            while (written < bytesRead) {
              const { bytesWritten } = await out.write(buffer, written, bytesRead - written, offset + written)
              if (bytesWritten === 0) throw fail("preview snapshot could not be written", "io_error")
              written += bytesWritten
            }
            offset += bytesRead
          }
          if (BigInt(offset) !== info.size || fileVersion(await handle.stat({ bigint: true })) !== fileVersion(info)) {
            throw fail("file changed while preparing preview; retry", "file_changed")
          }
        } finally {
          await out.close()
        }
      } finally {
        if (!source) await handle.close()
      }
      signal?.throwIfAborted()
      await use(copy)
    } finally {
      if (copy) await rm(copy, { force: true })
    }
  }

  private withScreenCopy<T>(located: Located, use: (path: string) => Promise<T>): Promise<T> {
    const mediaType = mediaTypeOf(located.name)
    return this.withCached(located, "screen", async (out, source) => {
      const info = await source.stat()
      const head = HEADER_IMAGE_TYPES.has(mediaType) ? await this.inspectImageHead(source, info.size) : null
      await this.withSnapshot(located, async (copy) => {
        if (mediaType === "image/jpeg" && info.size <= SCREEN_JPEG_PASSTHROUGH_BYTES && head?.size
          && Math.max(head.size.width, head.size.height) <= SCREEN_MAX_EDGE && head.orientation <= 1) {
          await copyFile(copy, out)
          return
        }
        if (this.useNativeImage()) {
          try {
            await this.nativeEncodeFile(copy, out, SCREEN_MAX_EDGE, 80)
            return
          } catch {
            // Fall back to `sips` if native decode/encode fails on an unusual container.
          }
        }
        // Only a larger picture is scaled down; `-Z` would also scale a small one up.
        const size = head?.size ?? await this.dimensions(copy)
        const resize = size && Math.max(size.width, size.height) > SCREEN_MAX_EDGE ? ["-Z", String(SCREEN_MAX_EDGE)] : []
        await this.tool(["sips", "-s", "format", "jpeg", "-s", "formatOptions", "80", ...resize, copy, "--out", out])
      }, source)
    }, use)
  }

  private async verifyDirectPathIdentity(located: Located, source: FileHandle): Promise<string> {
    const fdInfo = await source.stat({ bigint: true })
    const chain: string[] = [fileVersion(fdInfo)]
    if (located.access?.root) {
      const rootPath = located.access.root.path
      const rootStat = await lstat(rootPath, { bigint: true }).catch(() => null)
      const expected = located.access.root.identity
      if (!rootStat?.isDirectory()
        || rootStat.dev !== BigInt(expected.dev)
        || rootStat.ino !== BigInt(expected.ino)) {
        throw fail("file changed while preparing preview; retry", "file_changed")
      }
      chain.push(`${rootStat.dev}:${rootStat.ino}`)
      const rel = relative(rootPath, located.path)
      const windows = isWindows()
      if (!rel || rel === ".." || rel.startsWith("../") || (windows && rel.startsWith("..\\")) || isAbsolute(rel)) {
        throw fail("file changed while preparing preview; retry", "file_changed")
      }
      const segments = windows ? rel.split(/[\\/]+/) : rel.split("/")
      let current = rootPath
      for (let i = 0; i < segments.length - 1; i += 1) {
        current = join(current, segments[i]!)
        const dirStat = await lstat(current, { bigint: true }).catch(() => null)
        if (!dirStat?.isDirectory()) {
          throw fail("file changed while preparing preview; retry", "file_changed")
        }
        chain.push(`${dirStat.dev}:${dirStat.ino}`)
      }
    }
    const pathStat = await lstat(located.path, { bigint: true }).catch(() => null)
    if (!pathStat?.isFile() || pathStat.dev !== fdInfo.dev || pathStat.ino !== fdInfo.ino
      || (located.singleLink && pathStat.nlink !== 1n)) {
      throw fail("file changed while preparing preview; retry", "file_changed")
    }
    return chain.join("|")
  }

  /**
   * Read-only external tool access on large files without copying >50 MB into temp storage.
   * Because `mdimport`, `qlmanage`, and `sips` take paths instead of file descriptors, before/after root + ancestor +
   * leaf inode checks catch persistent swaps and symlink replacements. A same-UID process with write access to an
   * intermediate directory still retains a residual swap-and-restore TOCTOU window during tool execution; parent
   * `mtime`/`ctime` are intentionally not hashed to avoid false `file_changed` under concurrent workspace writes.
   */
  private async withVerifiedDirectPath(
    located: Located,
    source: FileHandle,
    use: (path: string) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    await located.access?.check?.(source)
    const before = await this.verifyDirectPathIdentity(located, source)
    await use(located.path)
    signal?.throwIfAborted()
    const after = await this.verifyDirectPathIdentity(located, source)
    if (after !== before) {
      throw fail("file changed while preparing preview; retry", "file_changed")
    }
  }

  private async makeThumb(located: Located, out: string, original: FileHandle, profile: ThumbProfile, allowOversizedDirect = false) {
    const mediaType = mediaTypeOf(located.name)
    const kind = kindOf(mediaType)
    const info = await original.stat()
    const head = kind === "image" && HEADER_IMAGE_TYPES.has(mediaType) ? await this.inspectImageHead(original, info.size) : null
    const useDirect = allowOversizedDirect && info.size > FILE_LIMIT_BYTES
    const runWithInput = async (inputPath: string) => {
      if (kind === "image" && mediaType === "image/jpeg" && info.size <= profile.maxBytes && head?.size
        && Math.max(head.size.width, head.size.height) <= profile.edge && head.orientation <= 1) {
        await copyFile(inputPath, out)
        return
      }
      let source = inputPath
      let scratch: string | null = null
      try {
        if (kind !== "image") {
          // qlmanage writes `<name>.png` into the folder it is given: PDF first page, video first frame, document icons.
          scratch = `${out}.ql`
          await mkdir(scratch, { recursive: true })
          await this.tool(["qlmanage", "-t", "-s", String(profile.edge), "-o", scratch, inputPath])
          const made = (await readdir(scratch)).find((name) => name.endsWith(".png"))
          if (!made) throw fail("no thumbnail for this file", "unsupported")
          source = join(scratch, made)
        }
        // Avoid reading >50 MB raw image files into memory for the native encoder; use `sips` directly on disk.
        if (this.useNativeImage() && (!useDirect || kind !== "image")) {
          try {
            await this.nativeEncodeLadder(source, out, profile.ladder, profile.maxBytes)
            return
          } catch (error) {
            if ((error as { code?: unknown })?.code === "unsupported") throw error
          }
        }
        for (const [edge, quality] of profile.ladder) {
          const skipUpscale = kind === "image" && head?.size !== null && head?.size !== undefined && Math.max(head.size.width, head.size.height) <= edge
          const resize = skipUpscale ? [] : ["-Z", String(edge)]
          await this.tool(["sips", "-s", "format", "jpeg", "-s", "formatOptions", String(quality), ...resize, source, "--out", out])
          if ((await stat(out)).size <= profile.maxBytes) return
        }
        throw fail(`thumbnail stayed over ${Math.round(profile.maxBytes / 1024)} KB`, "unsupported")
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true })
      }
    }
    if (useDirect) {
      await this.withVerifiedDirectPath(located, original, runWithInput)
    } else {
      await this.withSnapshot(located, runWithInput, original)
    }
  }

  private async dimensions(path: string): Promise<{ width: number; height: number } | null> {
    const result = await this.run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", path], TOOL_TIMEOUT_MS).catch(() => null)
    return result && result.code === 0 ? parseSipsSize(result.stdout) : null
  }

  private async inspectImageHead(handle: FileHandle, fileSize = 256 * 1024): Promise<{ size: { width: number; height: number } | null; orientation: number }> {
    if (fileSize <= 0) return { size: null, orientation: 1 }
    const buf = new Uint8Array(Math.min(fileSize, 256 * 1024))
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    const slice = buf.subarray(0, bytesRead)
    return { size: imageDimensions(slice), orientation: jpegOrientation(slice) }
  }

  /** Dimensions or duration found once per file version; only a found value is kept. */
  private async cachedMeta<T extends Pick<FileStat, "width" | "height" | "durationMs">>(located: Located, source: FileHandle, find: () => Promise<T>): Promise<T> {
    const info = await source.stat({ bigint: true })
    const key = createHash("sha256").update(JSON.stringify([located.path, String(info.dev), String(info.ino),
      String(info.mtimeNs), String(info.ctimeNs), String(info.size), "meta"])).digest("hex")
    const known = this.metaCache.get(key)
    if (known) {
      this.metaCache.delete(key)
      this.metaCache.set(key, known)
      return known as T
    }
    const found = await find()
    if (Object.keys(found).length > 0) {
      this.metaCache.set(key, found)
      if (this.metaCache.size > META_CACHE) this.metaCache.delete(this.metaCache.keys().next().value as string)
    }
    return found
  }

  private async withMetadataProbe(located: Located, source: FileHandle, use: (path: string) => Promise<void>, direct = false) {
    if (this.metadataCopies >= MAX_PREVIEW_BUILDS) await new Promise<void>((resolve) => this.metadataWaiters.push(resolve))
    else this.metadataCopies += 1
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // A probe stuck on an offline share must not hold a slot or keep copying/spawning in the background.
      const probe = direct
        ? this.withVerifiedDirectPath(located, source, use, controller.signal)
        : this.withSnapshot(located, use, source, controller.signal)
      probe.catch(() => {})
      await Promise.race([
        probe,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            controller.abort()
            resolve()
          }, this.options.metadataTimeoutMs ?? METADATA_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
      const next = this.metadataWaiters.shift()
      if (next) next()
      else this.metadataCopies -= 1
    }
  }

  private async videoSeconds(path: string): Promise<number | null> {
    // Test-import reads a private scratch file directly; mdls needs it to have been indexed already.
    const result = await this.run(["/usr/bin/mdimport", "-t", "-d2", path], 5_000).catch(() => null)
    const match = result?.stdout.match(/^\s*kMDItemDurationSeconds\s*=\s*"?([0-9]+(?:\.[0-9]+)?)"?;\s*$/m)
    const seconds = Number(match?.[1])
    return result?.code === 0 && Number.isFinite(seconds) && seconds > 0 ? seconds : null
  }

  private async tool(argv: string[]) {
    const result = await this.run(argv, TOOL_TIMEOUT_MS).catch((error: unknown) => {
      throw fail(`${argv[0]} could not run: ${error instanceof Error ? error.message : String(error)}`, "unsupported")
    })
    if (result.timedOut) throw fail(`${argv[0]} timed out`, "unsupported")
    if (result.code !== 0) throw fail(`${argv[0]} failed (exit ${result.code})`, "unsupported")
  }

  /**
   * Previews are shared by file identity, version and variant. Keep the cache entry pinned throughout each consumer;
   * trim oldest entries in a single sweep after publication.
   */
  private async withCached<T>(
    located: Located,
    variant: CachedVariant,
    build: (out: string, source: FileHandle) => Promise<void>,
    use: (path: string) => Promise<T>,
    options?: { allowOversizedDirect?: boolean },
  ): Promise<T> {
    const source = await this.openLocated(located)
    try {
      return await this.useCached(located, variant, source, build, use, options)
    } finally {
      await source.close()
    }
  }

  private async pinCacheFile<T>(file: string, run: () => Promise<T>): Promise<T> {
    this.cacheReaders.set(file, (this.cacheReaders.get(file) ?? 0) + 1)
    try {
      return await run()
    } finally {
      const count = this.cacheReaders.get(file)!
      if (count > 1) {
        this.cacheReaders.set(file, count - 1)
      } else {
        this.cacheReaders.delete(file)
        if (this.trimDeferred.delete(file)) this.requestTrim()
      }
    }
  }

  private async useCached<T>(located: Located, variant: CachedVariant, source: FileHandle,
    build: (out: string, source: FileHandle) => Promise<void>, use: (path: string) => Promise<T>,
    options?: { allowOversizedDirect?: boolean }): Promise<T> {
    const info = await source.stat({ bigint: true })
    if (!options?.allowOversizedDirect && info.size > BigInt(FILE_LIMIT_BYTES)) throw fail("preview source exceeds 50 MB", "too_large")
    const key = previewCacheKey(located.path, info, variant)
    const file = join(this.options.cacheDir, `${key}.jpg`)
    return this.pinCacheFile(file, async () => {
      const hit = await stat(file).catch(() => null)
      if (hit?.isFile()) {
        const now = new Date()
        await utimes(file, now, now).catch(() => {})
      } else {
        await this.buildCached(key, file, (out) => build(out, source))
      }
      return use(file)
    })
  }

  private async buildCached(key: string, file: string, build: (out: string) => Promise<void>): Promise<void> {
    const running = this.building.get(key)
    if (running) return running
    if (this.activeBuilds >= MAX_PREVIEW_BUILDS && this.buildWaiters.length >= this.maxPreviewQueue) {
      throw fail("preview generation is busy; retry later", "busy")
    }
    const task = (async () => {
      if (this.activeBuilds < MAX_PREVIEW_BUILDS) {
        this.activeBuilds += 1
      } else {
        await new Promise<void>((resolve) => this.buildWaiters.push(resolve))
      }
      const temp = join(this.options.cacheDir, `${key}.${crypto.randomUUID()}.tmp.jpg`)
      try {
        await mkdir(this.options.cacheDir, { recursive: true, mode: 0o700 })
        await build(temp)
        await rename(temp, file)
        if (this.cacheBytes !== null) this.cacheBytes += (await stat(file).catch(() => null))?.size ?? 0
        this.requestTrim()
      } finally {
        await rm(temp, { force: true })
        const next = this.buildWaiters.shift()
        if (next) next()
        else this.activeBuilds -= 1
      }
    })()
    this.building.set(key, task)
    try {
      await task
    } finally {
      this.building.delete(key)
    }
  }

  private requestTrim() {
    if (this.cacheBytes !== null && this.cacheBytes <= this.cacheLimit) return
    void this.trim().catch((error) => console.warn("rudderd: preview cache could not be trimmed:", error))
  }

  trim(): Promise<void> {
    this.trimRequested = true
    this.trimming ??= this.trimAll().finally(() => { this.trimming = undefined })
    return this.trimming
  }

  private async trimAll() {
    do {
      this.trimRequested = false
      await this.trimOnce()
    } while (this.trimRequested)
  }

  private async trimOnce() {
    const dir = this.options.cacheDir
    const names = await readdir(dir).catch(() => [] as string[])
    const candidates = names.filter((name) => name.endsWith(".jpg") && !name.includes(".tmp."))
    const entries: Array<{ path: string; size: number; at: number }> = []
    const STAT_BATCH = 24
    for (let i = 0; i < candidates.length; i += STAT_BATCH) {
      const batch = candidates.slice(i, i + STAT_BATCH)
      const results = await Promise.all(
        batch.map(async (name) => {
          const full = join(dir, name)
          const info = await stat(full).catch(() => null)
          return info?.isFile() ? { path: full, size: info.size, at: info.mtimeMs } : null
        }),
      )
      for (const entry of results) {
        if (entry) entries.push(entry)
      }
    }
    let total = entries.reduce((sum, entry) => sum + entry.size, 0)
    entries.sort((a, b) => a.at - b.at)
    for (const entry of entries) {
      if (total <= this.cacheLimit) break
      if (this.cacheReaders.has(entry.path)) {
        this.trimDeferred.add(entry.path)
        continue
      }
      await rm(entry.path, { force: true })
      total -= entry.size
    }
    this.cacheBytes = total
  }
}

function allowsOffLanOversizedPreview(kind: FileKind): boolean {
  return kind === "video" || kind === "pdf"
}

function previewCacheKey(path: string, info: BigIntStats, variant: CachedVariant): string {
  return createHash("sha256").update(JSON.stringify([
    path, String(info.dev), String(info.ino), String(info.mtimeNs), String(info.ctimeNs), String(info.size), variant,
  ])).digest("hex")
}

function resolveThumbProfile(kind: FileKind, maxEdge?: number): ThumbProfile {
  if (kind === "image" && typeof maxEdge === "number" && Number.isFinite(maxEdge) && maxEdge > THUMB_MAX_EDGE) {
    return {
      variant: "thumb720",
      edge: THUMB_HIGH_MAX_EDGE,
      maxBytes: THUMB_HIGH_MAX_BYTES,
      ladder: [[THUMB_HIGH_MAX_EDGE, 75], [THUMB_HIGH_MAX_EDGE, 55], [540, 48], [THUMB_MAX_EDGE, 45], [240, 40]],
    }
  }
  return {
    variant: "thumb",
    edge: THUMB_MAX_EDGE,
    maxBytes: THUMB_MAX_BYTES,
    ladder: [[THUMB_MAX_EDGE, 70], [THUMB_MAX_EDGE, 45], [240, 40]],
  }
}

function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const image = sniffImage(bytes)
  return image ? { width: image.width, height: image.height } : null
}

/** `path` is the session folder or under it, by its spelling (resolveInside judges the real path). */
function inside(cwd: string, path: string): boolean {
  const rel = relative(cwd, path)
  return !(rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel))
}

function stripExt(name: string): string {
  const ext = extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

/**
 * A blob lane body of at most `limit` bytes. A declared length past it is refused before reading, and the stream is
 * cancelled as soon as it passes it, so an oversized blob never sits in memory whole.
 */
async function readBlob(response: Response, limit: number, signal: AbortSignal, truncate = false): Promise<Uint8Array> {
  const tooLarge = () => fail("blob exceeds 50 MB", "too_large")
  const declared = Number(response.headers.get("content-length") ?? "")
  if (!truncate && Number.isFinite(declared) && declared > limit) {
    void response.body?.cancel().catch(() => undefined)
    throw tooLarge()
  }
  if (!response.body) return new Uint8Array(0)
  const reader = response.body.getReader()
  let buffer = Buffer.alloc(0)
  let size = 0
  let complete = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await abortable(reader.read(), signal)
      if (done) {
        complete = true
        break
      }
      if (value.byteLength === 0) continue
      const remaining = limit - size
      if (value.byteLength > remaining && !truncate) throw tooLarge()
      const length = Math.min(value.byteLength, remaining)
      if (size + length > buffer.byteLength) {
        const capacity = Math.min(limit, Math.max(size + length, 4096, buffer.byteLength * 2))
        const grown = Buffer.allocUnsafe(capacity)
        grown.set(buffer.subarray(0, size))
        buffer = grown
      }
      buffer.set(value.subarray(0, length), size)
      size += length
      if (truncate && size >= limit) break
    }
    return buffer.subarray(0, size)
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function blobError(response: Response, signal: AbortSignal): Promise<Error> {
  try {
    const detail = await readBlob(response, BLOB_ERROR_BYTES, signal, true)
    return blobRefusal(response.status, new TextDecoder().decode(detail))
  } catch {
    signal.throwIfAborted()
    return blobRefusal(response.status, "")
  }
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    void pending.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value) },
      (error) => { signal.removeEventListener("abort", abort); reject(error) },
    )
    if (signal.aborted) {
      signal.removeEventListener("abort", abort)
      abort()
    }
  })
}

function base64Bytes(value: unknown, length: number, name: string): Uint8Array {
  if (typeof value !== "string") throw fail(`${name} required`, "invalid")
  const bytes = Buffer.from(value, "base64")
  if (bytes.byteLength !== length || bytes.toString("base64") !== value) throw fail(`${name} must be ${length} bytes of base64`, "invalid")
  return bytes
}

function parseAllowedOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    if (parsed.username || parsed.password) return null
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null
    if (trimmed.replace(/\/+$/, "") !== parsed.origin) return null
    return parsed.origin
  } catch {
    return null
  }
}

function blobParams(blob: unknown, tokenField: "uploadToken" | "downloadToken") {
  if (!blob || typeof blob !== "object") throw fail("blob required", "invalid")
  const fields = blob as Record<string, unknown>
  const id = typeof fields.id === "string" ? fields.id : ""
  if (!BLOB_ID.test(id)) throw fail("blob.id is malformed", "invalid")
  const token = fields[tokenField]
  if (typeof token !== "string" || !token || token.length > 2048) throw fail(`blob.${tokenField} required`, "invalid")
  return { id, token, key: base64Bytes(fields.key, 32, "blob.key"), nonce: base64Bytes(fields.nonce, 12, "blob.nonce"), base: fields.base }
}

/** The blob lane's refusals, as codes the phone maps (BlobClient on the phone uses the same words). */
function blobRefusal(status: number, body: string): Error {
  let code = "blob_failed"
  if (status === 401 || status === 403) code = "expired"
  else if (status === 409) code = "conflict"
  else if (status === 413) code = "too_large"
  else if (status === 429) code = "quota"
  else if (status === 404) code = "not_found"
  return fail(`blob lane answered ${status}${body ? `: ${body.slice(0, 200)}` : ""}`, code)
}

const STREAM_CRYPTO_CHUNK_BYTES = 512 * 1024

function yieldCryptoTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** AES-256-GCM, `ciphertext ‖ tag(16)`; the nonce travels separately (r75 §2.3). */
export function seal(plain: Uint8Array, key: Uint8Array, nonce: Uint8Array): Uint8Array {
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const out = Buffer.allocUnsafe(plain.byteLength + 16)
  const body = cipher.update(plain)
  body.copy(out, 0)
  let written = body.byteLength
  const tail = cipher.final()
  if (tail.byteLength > 0) {
    tail.copy(out, written)
    written += tail.byteLength
  }
  cipher.getAuthTag().copy(out, written)
  return written === plain.byteLength ? out : out.subarray(0, written + 16)
}

export async function sealAsync(plain: Uint8Array, key: Uint8Array, nonce: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  if (plain.byteLength <= STREAM_CRYPTO_CHUNK_BYTES) return seal(plain, key, nonce)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const out = Buffer.allocUnsafe(plain.byteLength + 16)
  let written = 0
  for (let offset = 0; offset < plain.byteLength; offset += STREAM_CRYPTO_CHUNK_BYTES) {
    if (offset > 0) {
      await yieldCryptoTurn()
      signal?.throwIfAborted()
    }
    const end = Math.min(plain.byteLength, offset + STREAM_CRYPTO_CHUNK_BYTES)
    const part = cipher.update(plain.subarray(offset, end))
    part.copy(out, written)
    written += part.byteLength
  }
  const tail = cipher.final()
  if (tail.byteLength > 0) {
    tail.copy(out, written)
    written += tail.byteLength
  }
  cipher.getAuthTag().copy(out, written)
  return written === plain.byteLength ? out : out.subarray(0, written + 16)
}

export function openSealed(sealed: Uint8Array, key: Uint8Array, nonce: Uint8Array): Uint8Array {
  if (sealed.byteLength < 16) throw fail("blob is too short", "invalid")
  const cipherLen = sealed.byteLength - 16
  const decipher = createDecipheriv("aes-256-gcm", key, nonce)
  decipher.setAuthTag(sealed.subarray(cipherLen))
  try {
    const out = Buffer.allocUnsafe(cipherLen)
    const body = decipher.update(sealed.subarray(0, cipherLen))
    body.copy(out, 0)
    let written = body.byteLength
    const tail = decipher.final()
    if (tail.byteLength > 0) {
      tail.copy(out, written)
      written += tail.byteLength
    }
    return written === cipherLen ? out : out.subarray(0, written)
  } catch {
    throw fail("blob did not decrypt", "invalid")
  }
}

export async function openSealedAsync(sealed: Uint8Array, key: Uint8Array, nonce: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  if (sealed.byteLength < 16) throw fail("blob is too short", "invalid")
  const cipherLen = sealed.byteLength - 16
  if (cipherLen <= STREAM_CRYPTO_CHUNK_BYTES) return openSealed(sealed, key, nonce)
  const decipher = createDecipheriv("aes-256-gcm", key, nonce)
  decipher.setAuthTag(sealed.subarray(cipherLen))
  const out = Buffer.allocUnsafe(cipherLen)
  let written = 0
  for (let offset = 0; offset < cipherLen; offset += STREAM_CRYPTO_CHUNK_BYTES) {
    if (offset > 0) {
      await yieldCryptoTurn()
      signal?.throwIfAborted()
    }
    const end = Math.min(cipherLen, offset + STREAM_CRYPTO_CHUNK_BYTES)
    const part = decipher.update(sealed.subarray(offset, end))
    part.copy(out, written)
    written += part.byteLength
  }
  try {
    const tail = decipher.final()
    if (tail.byteLength > 0) {
      tail.copy(out, written)
      written += tail.byteLength
    }
    return written === cipherLen ? out : out.subarray(0, written)
  } catch {
    throw fail("blob did not decrypt", "invalid")
  }
}

export type OpenedLanFile = {
  handle: FileHandle
  size: number
  mediaType: string
  name: string
  version: string
  isUnchanged: () => Promise<boolean>
}

/**
 * Opens a regular workspace file for LAN-only HTTP Range streaming (`/v1/fs/file`).
 * Enforces the exact same confinement rules as `readWorkspaceFile`: no escapes, no hidden segments, no protected roots.
 */
export async function openWorkspaceLanFile(inputPath: string, root = WORKSPACE_ROOT): Promise<OpenedLanFile> {
  if (!inputPath || inputPath.includes("\0")) throw fail("path required", "invalid")
  const abs = await resolveSafeAsync(inputPath, root)
  const mapFsError = (error: NodeJS.ErrnoException): never => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw fail(`${basename(inputPath)} not found`, "not_found")
    }
    throw error
  }
  const [real, realRoot] = await Promise.all([realpath(abs), realpath(root)]).catch(mapFsError)
  const checked = await resolveSafeAsync(real, realRoot)
  const info = await stat(checked).catch(mapFsError)
  if (info.isDirectory()) throw fail("is a directory", "invalid")
  if (!info.isFile()) throw fail("not a regular file", "forbidden")
  const handle = await openRegular(checked, info, realRoot).catch(mapFsError)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.dev !== BigInt(info.dev) || opened.ino !== BigInt(info.ino)) {
      throw fail("file changed", "file_changed")
    }
    if (opened.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw fail("file exceeds safe streaming size", "too_large")
    }
    const version = fileVersion(opened)
    const mediaType = mediaTypeOf(checked)
    const name = basename(checked)
    const isUnchanged = async () => {
      try {
        const current = await handle.stat({ bigint: true })
        return current.isFile() && fileVersion(current) === version
      } catch {
        return false
      }
    }
    return { handle, size: Number(opened.size), mediaType, name, version, isUnchanged }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

export async function sha256HexAsync(data: Uint8Array, signal?: AbortSignal): Promise<string> {
  if (data.byteLength <= STREAM_CRYPTO_CHUNK_BYTES) return createHash("sha256").update(data).digest("hex")
  const hash = createHash("sha256")
  for (let offset = 0; offset < data.byteLength; offset += STREAM_CRYPTO_CHUNK_BYTES) {
    if (offset > 0) {
      await yieldCryptoTurn()
      signal?.throwIfAborted()
    }
    hash.update(data.subarray(offset, Math.min(data.byteLength, offset + STREAM_CRYPTO_CHUNK_BYTES)))
  }
  return hash.digest("hex")
}
