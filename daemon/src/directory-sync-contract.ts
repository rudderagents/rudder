import type { sessionPublic } from "./store"

export type DirectoryCommitCursor = { epoch: string; version: number }
export type DirectorySyncParams = { base?: DirectoryCommitCursor } | { cursor: string }

export type DirectorySyncRecord =
  | { kind: "upsert"; session: ReturnType<typeof sessionPublic> }
  | { kind: "delete"; id: string }

export type DirectorySyncPage = {
  snapshotId: string
  mode: "full" | "delta"
  epoch: string
  baseVersion: number | null
  targetVersion: number
  eventWatermark: number
  index: number
  records: DirectorySyncRecord[]
  nextCursor: string | null
}

const MAX_EPOCH_BYTES = 128
const MAX_PAGE_CURSOR_BYTES = 512

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isBoundedString(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value.length <= maxBytes && value.trim().length > 0
    && Buffer.byteLength(value, "utf8") <= maxBytes
}

function invalid(message: string) {
  return Object.assign(new Error(message), { code: "invalid" })
}

export function parseDirectorySyncParams(params: unknown): DirectorySyncParams {
  if (!isRecord(params)) throw invalid("directory sync params must be an object")
  const keys = Object.keys(params)
  if (keys.length === 0) return {}
  if (keys.length !== 1) throw invalid("directory sync params must contain only base or cursor")

  if (keys[0] === "cursor") {
    if (!isBoundedString(params.cursor, MAX_PAGE_CURSOR_BYTES)) {
      throw invalid(`directory sync cursor must be a nonblank string of at most ${MAX_PAGE_CURSOR_BYTES} UTF-8 bytes`)
    }
    return { cursor: params.cursor }
  }
  if (keys[0] !== "base") throw invalid("directory sync params must contain only base or cursor")

  const { base } = params
  if (!isRecord(base) || Object.keys(base).length !== 2 || !Object.hasOwn(base, "epoch") || !Object.hasOwn(base, "version")) {
    throw invalid("directory sync base must contain epoch and version")
  }
  const { epoch, version } = base
  if (!isBoundedString(epoch, MAX_EPOCH_BYTES)) {
    throw invalid(`directory sync base epoch must be a nonblank string of at most ${MAX_EPOCH_BYTES} UTF-8 bytes`)
  }
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw invalid("directory sync base version must be a nonnegative safe integer")
  }
  return { base: { epoch, version } }
}

export function chooseDirectorySyncMode(
  base: DirectoryCommitCursor | undefined,
  target: DirectoryCommitCursor,
  tombstoneHorizon: number,
): DirectorySyncPage["mode"] {
  if (!base || base.epoch !== target.epoch || base.version < tombstoneHorizon || base.version > target.version) return "full"
  return "delta"
}
