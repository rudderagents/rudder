import { createHash } from "node:crypto"
import { type BigIntStats, constants } from "node:fs"
import { type FileHandle, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"
import { noLinks, openConfinedFile, withLinuxDirectory } from "./confined-file"
import { jpegOrientation, sniffImage } from "./image-bytes"

/** One upload; the same cap HAPI uses. */
export const ATTACHMENT_LIMIT_BYTES = 50 * 1024 * 1024
const NAME_MAX_CHARS = 120
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type Attachment = {
  id: string
  name: string
  /** Absolute path on this computer: what the agent is told to read. */
  path: string
  bytes: number
  /** An image's pixel size from its header (PNG / JPEG / GIF / WebP), so the phone lays a photo out before its bytes arrive. */
  width?: number
  height?: number
}

/** Enough of a file's head for any JPEG's SOF: EXIF (APP1) alone may take 64 KB. */
const IMAGE_HEAD_BYTES = 256 * 1024

function sized(bytes: Uint8Array): { width: number; height: number } | Record<string, never> {
  const image = sniffImage(bytes)
  if (!image) return {}
  // The phone draws a photo upright, so a quarter-turned one (EXIF 5–8) is laid out height × width.
  return jpegOrientation(bytes) >= 5 ? { width: image.height, height: image.width } : { width: image.width, height: image.height }
}

/** The fields a message carries for one attachment: never the path. */
export function attachmentPublic({ id, name, bytes, width, height }: Attachment) {
  return { id, name, bytes, ...(width && height ? { width, height } : {}) }
}

/**
 * `<cwd>/.rudder/attachments/<sessionId>/`: inside the session's working directory so every agent may read it, under a
 * dot directory so the phone's file browser and search never list it, and ignored by git (`.rudder/.gitignore`).
 */
export function attachmentDir(cwd: string, sessionId: string): string {
  return join(cwd, ".rudder", "attachments", sessionId)
}

/** The file name as uploaded, reduced to a safe single path segment. */
export function safeName(raw: string): string {
  const cleaned = basename(raw.replaceAll("\\", "/"))
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this strips
    .replace(/[\u0000-\u001f\u007f/:]/g, "")
    .trim()
  const name = cleaned === "." || cleaned === ".." ? "" : cleaned.replace(/^\.+/, "")
  const chars = [...(name || "file")]
  return chars.length <= NAME_MAX_CHARS ? chars.join("") : chars.slice(chars.length - NAME_MAX_CHARS).join("")
}

export function tooLarge(): Error {
  return Object.assign(new Error(`attachment exceeds ${ATTACHMENT_LIMIT_BYTES / 1024 / 1024} MB`), { code: "too_large" })
}

/**
 * Whether `attachmentDir` is that very folder inside `cwd`'s real path. An agent can write the session folder: with
 * `.rudder`, `attachments` or the session's own folder a symlink, uploads would land, and be served from, elsewhere.
 */
async function attachmentDirConfined(cwd: string, sessionId: string, retryOnIoError = false): Promise<boolean> {
  const unavailable = (error: NodeJS.ErrnoException) => {
    if (retryOnIoError && !["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code ?? "")) throw error
    return null
  }
  const [realCwd, realDir] = await Promise.all([
    realpath(cwd).catch(unavailable), realpath(attachmentDir(cwd, sessionId)).catch(unavailable),
  ])
  return realCwd !== null && realDir === attachmentDir(realCwd, sessionId)
}

const createPlainFile = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noLinks

async function writeIgnore(directory: string) {
  await writeFile(join(directory, ".gitignore"), "*\n", { flag: createPlainFile, mode: 0o600 })
    .catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error })
}

export async function saveAttachment(cwd: string, sessionId: string, name: string, data: Uint8Array, beforeCommit?: () => void, prepare?: (id: string) => void, id: string = crypto.randomUUID()): Promise<Attachment> {
  if (data.byteLength > ATTACHMENT_LIMIT_BYTES) throw tooLarge()
  if (!UUID.test(id)) throw fileError("invalid attachment id", "invalid")
  const canonical = await realpath(cwd)
  if (process.platform === "linux") {
    const root = await lstat(canonical)
    const path = attachmentDir(cwd, sessionId)
    try {
      return await withLinuxDirectory(canonical, [".rudder", "attachments", sessionId], true, root, async (directory, assertNamed) => {
        await withLinuxDirectory(canonical, [".rudder"], false, root, writeIgnore)
        return publishAttachment(directory, path, id, name, data, beforeCommit, prepare, assertNamed)
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ELOOP" || code === "ENOTDIR") throw fileError("the attachments folder leads outside the session folder", "forbidden")
      throw error
    }
  }
  const root = join(canonical, ".rudder")
  // One level at a time, so a symlinked level is refused before any folder is made through it.
  let dir = canonical
  for (const part of [".rudder", "attachments", sessionId]) {
    dir = join(dir, part)
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    })
    if (!(await lstat(dir)).isDirectory()) throw fileError("the attachments folder leads outside the session folder", "forbidden")
  }
  if (!(await attachmentDirConfined(cwd, sessionId))) throw fileError("the attachments folder leads outside the session folder", "forbidden")
  // `*` ignores the whole directory, this file included, so attachments never show up as untracked changes.
  await writeIgnore(root)
  return publishAttachment(dir, attachmentDir(cwd, sessionId), id, name, data, beforeCommit, prepare, async () => {
    if (!(await attachmentDirConfined(cwd, sessionId))) throw fileError("the attachments folder leads outside the session folder", "forbidden")
  })
}

async function publishAttachment(directory: string, destination: string, id: string, name: string, data: Uint8Array,
  beforeCommit?: () => void, prepare?: (id: string) => void, validate?: () => Promise<void>): Promise<Attachment> {
  const file = safeName(name)
  const nameOnDisk = `${id}-${file}`
  const path = join(destination, nameOnDisk)
  // The tentative name is invisible to attachment lookup until the guard and rename complete.
  const tentative = join(directory, `.upload-${id}`)
  prepare?.(id)
  try {
    await writeFile(tentative, data, { mode: 0o600, flag: createPlainFile })
    await validate?.()
    beforeCommit?.()
    await rename(tentative, join(directory, nameOnDisk))
  } catch (error) {
    await rm(tentative, { force: true })
    throw error
  }
  return { id, name: file, path, bytes: data.byteLength, ...sized(data.subarray(0, IMAGE_HEAD_BYTES)) }
}

export type LocatedAttachment = Attachment & { access: PlainFileAccess }

function absentAttachment(error: NodeJS.ErrnoException): null {
  if (["ENOENT", "ENOTDIR", "ELOOP", "not_found", "not_file", "outside"].includes(error.code ?? "")) return null
  throw error
}

export async function findAttachment(cwd: string, sessionId: string, id: string, options: { withSize?: boolean } = {}): Promise<LocatedAttachment | null> {
  if (!UUID.test(id)) return null
  const canonical = await realpath(cwd).catch(absentAttachment)
  if (!canonical) return null
  const dir = attachmentDir(canonical, sessionId)
  const identity = await lstat(dir, { bigint: true }).catch(absentAttachment)
  if (!identity?.isDirectory() || await realpath(dir).catch(absentAttachment) !== dir) return null
  const access = { root: { path: dir, identity } }
  const entries = await readdir(dir).catch(absentAttachment)
  const entry = entries?.find((name) => name.startsWith(`${id}-`))
  if (!entry) return null
  const path = join(dir, entry)
  const handle = await openPlainFile(path, undefined, true, access).catch(absentAttachment)
  if (!handle) return null
  try {
    const info = await handle.stat()
    const name = entry.slice(id.length + 1)
    if (options.withSize === false) return { id, name, path, bytes: info.size, access }
    const bytes = new Uint8Array(Math.min(info.size, IMAGE_HEAD_BYTES))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    return { id, name, path, bytes: info.size, ...sized(bytes.subarray(0, bytesRead)), access }
  } finally {
    await handle.close()
  }
}

/**
 * The plain files among this session's saved attachments whose id has metadata: path, size and metadata by id. Empty when the
 * folder is missing or leads outside the session folder, so nothing is ever looked up (or removed) through a link.
 */
export async function attachmentFiles<T>(
  cwd: string,
  sessionId: string,
  getMetadata: (id: string) => T | null,
): Promise<Map<string, { path: string; bytes: number; metadata: T }>> {
  const found = new Map<string, { path: string; bytes: number; metadata: T }>()
  if (!(await attachmentDirConfined(cwd, sessionId))) return found
  const dir = attachmentDir(cwd, sessionId)
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    const id = entry.slice(0, 36)
    if (entry[36] !== "-" || !UUID.test(id) || found.has(id)) continue
    const metadata = getMetadata(id)
    if (metadata === null) continue
    const path = join(dir, entry)
    const info = await lstat(path).catch(() => null)
    if (info?.isFile()) found.set(id, { path, bytes: info.size, metadata })
  }
  return found
}

/** The pixel size from the first bytes of a saved upload; nothing for other files or when it cannot be read. */
function fileError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

/**
 * Reads a plain file of at most `limit` bytes. Symlinks are refused (the last segment by lstat and O_NOFOLLOW; the
 * rest by requiring the real path to stay inside one of `roots`, when given). The size is enforced on the bytes read,
 * not on an earlier stat, so a file that grows after the check still fails. `singleLink` also refuses a hard link,
 * whose real path is inside while the same file is reachable from anywhere. Error codes: not_found, not_file,
 * outside, too_large.
 */
export type PlainFileAccess = { root?: { path: string; identity: BigIntStats }; check?: (handle: FileHandle) => Promise<void> }

export async function readPlainFile(path: string, limit: number, roots?: string[], singleLink = false,
  access?: PlainFileAccess): Promise<Uint8Array> {
  const handle = await openPlainFile(path, roots, singleLink, { root: access?.root })
  try {
    const opened = await handle.stat({ bigint: true })
    await access?.check?.(handle)
    if (opened.size > BigInt(limit)) throw tooLargeFor(limit)
    // One byte over the cap is enough to know it is too large.
    const buffer = new Uint8Array(Number(opened.size) + 1)
    let length = 0
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, null)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > limit) throw tooLargeFor(limit)
    if (BigInt(length) !== opened.size || fileVersion(await handle.stat({ bigint: true })) !== fileVersion(opened)) throw changedFile()
    return buffer.subarray(0, length)
  } finally {
    await handle.close()
  }
}

/**
 * One window of a plain file, under the same checks as `readPlainFile`: only `length` bytes from `offset` are read, so
 * a phone pulling a 50 MB attachment in 512 KB windows does not make every window read the whole file. `bytes` is the
 * file's size. The offset is clamped by the caller's validation against `bytes` (see `sliceWindow`).
 */
export async function readPlainWindow(
  path: string,
  limit: number,
  window: (bytes: number) => { start: number; end: number },
  roots?: string[],
  singleLink = false,
  expectedVersion?: unknown,
  access?: PlainFileAccess,
): Promise<{ bytes: number; offset: number; data: Uint8Array; version: string }> {
  if (expectedVersion !== undefined && (typeof expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedVersion))) {
    throw fileError("invalid file version", "invalid")
  }
  const handle = await openPlainFile(path, roots, singleLink, { root: access?.root })
  try {
    const opened = await handle.stat({ bigint: true })
    await access?.check?.(handle)
    const version = fileVersion(opened)
    if (expectedVersion !== undefined && expectedVersion !== version) throw changedFile()
    if (opened.size > BigInt(limit)) throw tooLargeFor(limit)
    if (opened.size > BigInt(Number.MAX_SAFE_INTEGER)) throw tooLargeFor(Number.MAX_SAFE_INTEGER)
    const bytes = Number(opened.size)
    const { start, end } = window(bytes)
    const buffer = new Uint8Array(end - start)
    let length = 0
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, start + length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length !== buffer.byteLength || fileVersion(await handle.stat({ bigint: true })) !== version) throw changedFile()
    return { bytes, offset: start, data: buffer, version }
  } finally {
    await handle.close()
  }
}

export function fileVersion(stat: BigIntStats): string {
  return createHash("sha256").update([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")).digest("hex")
}

function changedFile(): Error {
  return fileError("file changed; retry from the beginning", "file_changed")
}

export async function openPlainFile(path: string, roots?: string[], singleLink = false,
  access?: PlainFileAccess) {
  const info = await lstat(path, { bigint: true }).catch(absentAttachment)
  if (!info) throw fileError(`${basename(path)} not found`, "not_found")
  if (!info.isFile()) throw fileError(`${basename(path)} is not a plain file`, "not_file")
  const real = await realpath(path)
  const realRoots = access?.root ? [access.root.path]
    : await Promise.all((roots ?? [dirname(path)]).map((root) => realpath(root).catch(absentAttachment)))
  const root = realRoots.find((root): root is string => {
    if (!root) return false
    const rel = relative(root, real)
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  })
  if (!root) throw fileError(`${basename(path)} is outside the allowed folders`, "outside")
  const handle = await openConfinedFile(root, real, info, access?.root?.identity).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP") throw fileError(`${basename(path)} is not a plain file`, "not_file")
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw fileError(`${basename(path)} not found`, "not_found")
    throw error
  })
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) throw fileError(`${basename(path)} changed while opening`, "not_file")
    if (singleLink && opened.nlink !== 1n) throw fileError(`${basename(path)} has other names`, "not_file")
    if (access?.check) {
      const checked = fileVersion(opened)
      await access.check(handle)
      if (fileVersion(await handle.stat({ bigint: true })) !== checked) throw changedFile()
    }
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

function tooLargeFor(limit: number): Error {
  return limit === ATTACHMENT_LIMIT_BYTES ? tooLarge() : fileError(`file exceeds ${limit} bytes`, "too_large")
}

export async function removeAttachmentCopy(cwd: string, sessionId: string, id: string): Promise<void> {
  if (!UUID.test(id) || !(await attachmentDirConfined(cwd, sessionId))) return
  const dir = attachmentDir(cwd, sessionId)
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    if (entry === `.upload-${id}` || entry.startsWith(`${id}-`)) await rm(join(dir, entry), { force: true })
  }
}

export async function removeAttachments(cwd: string, sessionId: string) {
  if (!(await attachmentDirConfined(cwd, sessionId, true))) return
  await rm(attachmentDir(cwd, sessionId), { recursive: true, force: true })
}

export const ATTACHED_FILES_HEADER = "Attached files (on this computer):"

/** Appends attachment paths under one trailing ATTACHED_FILES_HEADER block. */
export function withAttachmentPaths(text: string, paths: string[]): string {
  if (paths.length === 0) return text
  const lines = paths.map((path) => `- ${path}`).join("\n")
  const split = text.lastIndexOf("\n\n")
  const lastParagraph = split >= 0 ? text.slice(split + 2) : text
  if (lastParagraph.startsWith(`${ATTACHED_FILES_HEADER}\n`)) return `${text}\n${lines}`
  const note = `${ATTACHED_FILES_HEADER}\n${lines}`
  return text.trim() ? `${text}\n\n${note}` : note
}

/** What the agent receives: the user's text, then the attached files' paths for its own tools to open. */
export function withAttachments(text: string, attachments: Attachment[]): string {
  return withAttachmentPaths(text, attachments.map((attachment) => attachment.path))
}
