import { constants, type Stats } from "node:fs"
import { type FileHandle, lstat, mkdir, open } from "node:fs/promises"
import { isAbsolute, join, relative, sep } from "node:path"

const readFlags = constants.O_RDONLY | constants.O_NONBLOCK
// Darwin's fcntl.h defines O_NOFOLLOW_ANY; Node exports only O_NOFOLLOW.
const darwinNoLinks = 0x20000000
export const noLinks = process.platform === "darwin" ? darwinNoLinks : constants.O_NOFOLLOW
const directoryFlags = readFlags | noLinks | (constants.O_DIRECTORY ?? 0)

function outside() {
  return Object.assign(new Error("file is outside the allowed folder"), { code: "ELOOP" })
}

export function sameObject(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

/** Open a file whose canonical spelling is under the verified root. Linux walks through held directory FDs. */
export async function openConfinedFile(root: string, path: string, expected: Stats, expectedRoot?: Stats): Promise<FileHandle> {
  const rel = relative(root, path)
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw outside()
  const identity = await lstat(root)
  if (!identity.isDirectory() || (expectedRoot && !sameObject(identity, expectedRoot))) throw outside()

  let handle: FileHandle | undefined
  try {
    if (process.platform === "linux") {
      const segments = rel.split(sep)
      const leaf = segments.pop()!
      await withLinuxDirectory(root, segments, false, identity, async (directory) => {
        handle = await open(join(directory, leaf), readFlags | noLinks)
      })
    } else {
      // Absolute canonical spellings are link-free on Darwin. Other platforms retain the identity check.
      handle = await open(path, readFlags | noLinks)
    }
    if (!handle) throw outside()
    const actual = await handle.stat()
    if (!actual.isFile() || !sameObject(expected, actual) || !sameObject(identity, await lstat(root))) throw outside()
    return handle
  } catch (error) {
    await handle?.close()
    throw error
  }
}

/** Keep the resolved Linux directory pinned while exercising name-based operations beneath it. */
export async function withLinuxDirectory<T>(root: string, parts: string[], create: boolean, expected: Stats,
  use: (path: string, assertNamed: () => Promise<void>) => Promise<T>): Promise<T> {
  let directory = await open(root, directoryFlags)
  const fdPath = () => join("/proc/self/fd", String(directory.fd))
  try {
    if (!sameObject(expected, await directory.stat())) throw outside()
    let spelled = root
    for (const part of parts) {
      if (!part || part === "." || part === ".." || part.includes("/") || part.includes("\0")) throw outside()
      const child = join(fdPath(), part)
      if (create) await mkdir(child, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error
      })
      const next = await open(child, directoryFlags)
      const previous = directory
      directory = next
      spelled = join(spelled, part)
      await previous.close()
    }
    const assertNamed = async () => {
      if (!sameObject(expected, await lstat(root)) || !sameObject(await directory.stat(), await lstat(spelled))) throw outside()
    }
    return await use(fdPath(), assertNamed)
  } finally {
    await directory.close()
  }
}
