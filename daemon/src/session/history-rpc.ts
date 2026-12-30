import {
  BODY_PAGE_BYTES, type BodyPage, CHANGES_MAX, CHANGES_PAGE, type FileAccess, HISTORY_PAGE, LIVE_TAIL_BYTES, LIVE_TAIL_ROWS, type QueuePause, type SessionOpenResult, type SessionServiceHost, TAIL_BYTES, TAIL_ROWS, VIEWPORT_INLINE_CHANGES_MAX_BYTES, VIEWPORT_OPEN_MAX_BYTES, VIEWPORT_OPEN_MAX_ROWS, VIEWPORT_OPEN_MIN_CARDS, VIEWPORT_OPEN_SCAN_MAX_ROWS, liveOutlineParam, minCardsParam, outlineLimit, readOpenParams,
} from "./service-types"
import {
  attachPreSerializedResult,
  setPreSerializedFrame,
  takeResultRowsWithJson,
  wireBytes,
  wireRowBytes,
  wireRowSerialized,
  type ResultBudget,
} from "../rpc-response"
import { steerControl, type DaemonQueueItem, type SteerControl } from "../v32"
import { searchLimit, searchPaged, searchQuery } from "../message-search"
import { eventFrame, PROTOCOL_VERSION, resultFrame, type Frame } from "../protocol"
import {
  CARD_PAGE_MAX_BYTES,
  CARD_PAGE_MAX_ROWS,
  type CardPageCapHit,
  type CardPageSummary,
  CardRunTracker,
  countVisibleCards,
  messageOutline,
  messagePublic,
  OUTLINE_BATCH,
  OUTLINE_PAGE,
  readOutlineMessages,
  readOutlineMessagesCardAware,
  type sessionPublic,
  type OutlineMessage,
  type PublicMessage,
  type SessionRow,
} from "../store"
import {
  ATTACHMENT_LIMIT_BYTES,
  type Attachment,
  type LocatedAttachment,
  findAttachment,
  readPlainFile,
  readPlainWindow,
  saveAttachment,
} from "../attachments"
import { formatSliceResult, sliceBinaryOrBase64, sliceWindow } from "../relay-attachment"
import { createHash } from "node:crypto"

const PREVIEW_CACHE_MAX_ENTRIES = 8
const PREVIEW_CACHE_MAX_BYTES = 16 * 1024 * 1024
const PREVIEW_CACHE_TTL_MS = 60_000

type PreviewCacheEntry = {
  data: Uint8Array
  version: string
  at: number
}

const previewSliceCache = new Map<string, PreviewCacheEntry>()
let previewSliceCacheBytes = 0
let previewSliceSweepTimer: ReturnType<typeof setTimeout> | null = null

function armPreviewSliceSweepTimer() {
  if (previewSliceCache.size === 0 || previewSliceSweepTimer) return
  previewSliceSweepTimer = setTimeout(() => {
    previewSliceSweepTimer = null
    const now = Date.now()
    for (const [k, v] of previewSliceCache) {
      if (now - v.at > PREVIEW_CACHE_TTL_MS) evictPreviewEntry(k, v)
    }
    if (previewSliceCache.size > 0) armPreviewSliceSweepTimer()
  }, PREVIEW_CACHE_TTL_MS)
  previewSliceSweepTimer.unref?.()
}

function evictPreviewEntry(key: string, entry: PreviewCacheEntry) {
  previewSliceCache.delete(key)
  previewSliceCacheBytes = Math.max(0, previewSliceCacheBytes - entry.data.byteLength)
  if (previewSliceCache.size === 0 && previewSliceSweepTimer) {
    clearTimeout(previewSliceSweepTimer)
    previewSliceSweepTimer = null
  }
}

function getCachedPreview(key: string, now: number): PreviewCacheEntry | null {
  const hit = previewSliceCache.get(key)
  if (!hit) return null
  if (now - hit.at > PREVIEW_CACHE_TTL_MS) {
    evictPreviewEntry(key, hit)
    return null
  }
  previewSliceCache.delete(key)
  previewSliceCache.set(key, hit)
  return hit
}

function setCachedPreview(key: string, entry: PreviewCacheEntry, now: number) {
  if (entry.data.byteLength > PREVIEW_CACHE_MAX_BYTES) return
  for (const [k, v] of previewSliceCache) {
    if (now - v.at > PREVIEW_CACHE_TTL_MS) evictPreviewEntry(k, v)
  }
  const prev = previewSliceCache.get(key)
  if (prev) evictPreviewEntry(key, prev)
  while (previewSliceCache.size >= PREVIEW_CACHE_MAX_ENTRIES || previewSliceCacheBytes + entry.data.byteLength > PREVIEW_CACHE_MAX_BYTES) {
    const oldest = previewSliceCache.entries().next().value as [string, PreviewCacheEntry] | undefined
    if (!oldest) break
    evictPreviewEntry(oldest[0], oldest[1])
  }
  previewSliceCache.set(key, entry)
  previewSliceCacheBytes += entry.data.byteLength
  armPreviewSliceSweepTimer()
}

export function forgetTurnPreviewCacheForSession(sessionId: string) {
  const prefix = `${sessionId}\0`
  for (const [key, entry] of previewSliceCache) {
    if (key.startsWith(prefix)) evictPreviewEntry(key, entry)
  }
}

export function resetTurnPreviewCacheForTests() {
  previewSliceCache.clear()
  previewSliceCacheBytes = 0
  if (previewSliceSweepTimer) {
    clearTimeout(previewSliceSweepTimer)
    previewSliceSweepTimer = null
  }
}
import { sniffImage } from "../image-bytes"
import { isWorkerPoolEnabled, sharedCpuPool } from "../worker-pool"
import { resolveSafeAsync, writableLexically, WORKSPACE_ROOT } from "../workspace"
import { snapshotImage } from "../turn-changes"

/**
 * The shared front half of `session.get` and `session.open`: mark read (when asked), warm the agent, await the steer
 * probe, write streamed blocks back, then run `read` with no await in between, so the rows it reads hold every change
 * up to the cursor it reports. The socket was focused before this ran (server.ts), so deltas flushed during the await
 * reached it. A `peek` writes nothing back: unsaved streamed text has no rev yet, so the cursor it reports does not
 * claim it, and the block's own write-back gives it the rev a later read picks up.
 */
export async function snapshotRead<T>(this: SessionServiceHost, 
  id: string,
  options: { markRead: boolean; peek?: boolean },
  context: { deviceKey?: string },
  read: (snapshot: { session: ReturnType<typeof sessionPublic>; steer: SteerControl; sync: { generation: number; lastRev: number } }) => T,
): Promise<T> {
  // Opening the transcript marks it read. A refresh of a chat the phone is not showing must not,
  // or thinking and tool rows written before the final answer never become unread.
  const current = this.store.getSession(id)
  if (!current) throw Object.assign(new Error("session not found"), { code: "not_found" })
  // 2026-11-12 (perf-1112 R6): a session.upsert (and a list version) only when this actually read something; a
  // chat already read went out to every phone and moved the list version on each open and reload.
  const reads = options.markRead && (current.last_read_seq !== current.last_seq || current.marked_unread !== 0)
  const session = reads ? (this.store.markRead(id) ?? current) : current
  // The phone is opening this chat: the agent starts while the reader reads and types.
  if (options.markRead) this.scheduleWarm(session.id, context.deviceKey ?? "")
  if (reads) this.broadcast(eventFrame("session.upsert", this.publicSession(session.id)!))
  const [probed] = await Promise.all([
    this.ensureSteerProbe(session.agent),
    options.peek ? Promise.resolve() : this.warmProvisionalForOpen(session.id),
  ])
  // Deltas flushed during that await: write them before reading the rows and the cursor, with no await in between,
  // or the snapshot would lag the cursor it claims.
  if (!options.peek) this.persistStream(session.id)
  // Read with the messages, after the await: the rows `read` takes hold every change up to this rev.
  const pub = this.publicSession(session.id)
  if (!pub) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const adapter = this.adapters.get(pub.agent)
  const steer = pub.agent === session.agent ? probed
    : this.steerCache.get(pub.agent) ?? steerControl(pub.agent, adapter?.spec.capabilities.steer === true, typeof adapter?.steer === "function", null)
  return read({ session: pub, steer, sync: this.syncCursor(session.id) })
}

type WindowResult = {
  messages: Array<OutlineMessage | PublicMessage>
  hasMore: boolean
  cardMeta?: { rowsScanned: number; capHit: CardPageCapHit }
}

export function cardPageSummary(
  rows: Array<OutlineMessage | PublicMessage>,
  cardMeta: { rowsScanned: number; capHit: CardPageCapHit } | undefined,
  hasMore: boolean,
  omittedByFrame: boolean,
): CardPageSummary | undefined {
  if (!cardMeta) return undefined
  const capHit: CardPageCapHit = !hasMore ? "none" : omittedByFrame && cardMeta.capHit === "none" ? "bytes" : cardMeta.capHit
  return {
    cardsLoaded: countVisibleCards(rows),
    rowsScanned: cardMeta.rowsScanned,
    capHit,
    hasMore,
  }
}

/** The newest page a snapshot carries: the outline window when asked, else the full newest `HISTORY_PAGE` rows. */
export function snapshotWindow(
  this: SessionServiceHost,
  sessionId: string,
  outline: boolean,
  limit: unknown,
  liveOutline = false,
  sessionIdle = false,
  minCards?: number,
  maxBytes?: number,
  maxRows?: number,
): WindowResult {
  if (outline) return this.outlineWindow(sessionId, { maxMessages: outlineLimit(limit), liveOutline, sessionIdle, minCards, maxBytes, maxRows })
  return this.recentFullMessages(sessionId, undefined, HISTORY_PAGE, minCards)
}

export function recentFullMessages(
  this: SessionServiceHost,
  sessionId: string,
  beforeSeq?: number,
  limit = HISTORY_PAGE,
  minCards?: number,
): WindowResult {
  if (minCards === undefined) {
    const messages = this.store.listMessages(sessionId, { beforeSeq, limit }).map(messagePublic)
    const oldest = messages[0]?.seq
    return { messages, hasMore: oldest !== undefined && this.store.hasMessageBefore(sessionId, oldest) }
  }
  const minRows = Math.min(Math.max(0, Math.floor(limit)), CARD_PAGE_MAX_ROWS)
  const kept: PublicMessage[] = []
  const tracker = new CardRunTracker()
  let rowsScanned = 0
  let bytes = 2
  let capHit: CardPageCapHit = "none"
  let cursor = beforeSeq
  while (rowsScanned < CARD_PAGE_MAX_ROWS) {
    const batchLimit = Math.min(OUTLINE_BATCH, CARD_PAGE_MAX_ROWS - rowsScanned)
    const batch = this.store.listMessages(sessionId, { beforeSeq: cursor, limit: batchLimit })
    if (batch.length === 0) break
    for (let index = batch.length - 1; index >= 0; index -= 1) {
      const row = batch[index]
      if (!row) continue
      const pub = messagePublic(row)
      const delta = tracker.peekDelta(row, pub)
      if (kept.length > 0 && tracker.cards >= minCards && rowsScanned >= minRows && delta > 0) {
        const oldest = kept.at(-1)?.seq
        return {
          messages: kept.reverse(),
          hasMore: oldest !== undefined && this.store.hasMessageBefore(sessionId, oldest),
          cardMeta: { rowsScanned, capHit: "none" },
        }
      }
      const nextBytes = bytes + (kept.length === 0 ? 0 : 1) + wireRowBytes(pub)
      if (kept.length > 0 && nextBytes > CARD_PAGE_MAX_BYTES) {
        capHit = "bytes"
        const oldest = kept.at(-1)?.seq
        return {
          messages: kept.reverse(),
          hasMore: oldest !== undefined && this.store.hasMessageBefore(sessionId, oldest),
          cardMeta: { rowsScanned, capHit },
        }
      }
      rowsScanned += 1
      tracker.push(row, pub)
      kept.push(pub)
      bytes = nextBytes
      if (rowsScanned >= CARD_PAGE_MAX_ROWS) {
        capHit = "rows"
        break
      }
    }
    const oldestBatch = batch[0]
    if (!oldestBatch || batch.length < batchLimit || rowsScanned >= CARD_PAGE_MAX_ROWS) break
    cursor = oldestBatch.seq
  }
  const messages = kept.reverse()
  const oldest = messages[0]?.seq
  const hasMore = oldest !== undefined && this.store.hasMessageBefore(sessionId, oldest)
  return { messages, hasMore, cardMeta: { rowsScanned, capHit: hasMore ? capHit : "none" } }
}

/**
 * Feature `open`: `session.get`'s window plus, in one read, the first `message.changes` page past the phone's cursor
 * (window rows elided; they are on the wire already), a reset for another generation, and the draft and queue when
 * asked. A `peek` neither marks read nor warms nor claims the event cursor (server.ts does not focus it either).
 */
export function openSession(this: SessionServiceHost, params: Record<string, unknown>, context: { deviceKey?: string }, budget: ResultBudget): Promise<SessionOpenResult> {
  const open = readOpenParams(params)
  return this.snapshotRead(open.id, { markRead: open.markRead, peek: open.peek }, context, (read) => {
    const id = read.session.id
    const sessionIdle = read.session.status === "idle"
    const isViewport = open.mode === "viewport"
    const windowLimit = isViewport
      ? Math.min(outlineLimit(open.limit) ?? VIEWPORT_OPEN_MAX_ROWS, VIEWPORT_OPEN_MAX_ROWS)
      : open.limit
    const windowMinCards = isViewport
      ? Math.min(open.minCards ?? VIEWPORT_OPEN_MIN_CARDS, VIEWPORT_OPEN_MIN_CARDS)
      : open.minCards
    const windowMaxBytes = isViewport ? VIEWPORT_OPEN_MAX_BYTES : undefined
    const windowMaxRows = isViewport ? VIEWPORT_OPEN_SCAN_MAX_ROWS : undefined
    const result: SessionOpenResult = {
      session: read.session,
      messages: [],
      hasMore: false,
      ...(open.peek ? {} : { eventId: this.hooks.eventCursor?.() }),
      steerControl: read.steer,
      ...read.sync,
    }
    if (open.draft) result.draft = this.getDraft(id)
    if (open.queue) result.queue = this.queueList(id)
    const probeLimit = isViewport ? Math.min(open.changesLimit, 40) : open.changesLimit
    let prefetchedPage: ReturnType<SessionServiceHost["changesPage"]> | undefined
    if (
      open.omitWindowWhenDeltaFits &&
      open.generation !== undefined &&
      open.sinceRev !== undefined &&
      open.generation === read.sync.generation &&
      open.sinceRev <= read.sync.lastRev
    ) {
      if (open.sinceRev === read.sync.lastRev) {
        try {
          const fitted = takeResultRowsWithJson<OutlineMessage | PublicMessage>(
            budget,
            { ...result, windowOmitted: true, messages: [], changes: { rows: [], lastRev: read.sync.lastRev, hasMore: false } },
            [],
          )
          if (!fitted.omitted) {
            result.windowOmitted = true
            result.changes = { rows: [], lastRev: read.sync.lastRev, hasMore: false }
            attachPreSerializedResult(result, () => {
              const { messages: _messages, changes: _changes, ...meta } = result
              return `${JSON.stringify(meta).slice(0, -1)},"messages":[],"changes":{"rows":[],"lastRev":${read.sync.lastRev},"hasMore":false}}`
            })
            return result
          }
        } catch {
          // Oversized metadata or tight frame budget: fall back to the standard window response.
        }
      }
      const deltaPage = this.changesPage(id, open.sinceRev, probeLimit, open.outline, open.liveOutline, sessionIdle)
      prefetchedPage = deltaPage
      let fitsInlineBudget = !deltaPage.hasMore
      if (fitsInlineBudget && isViewport) {
        let missingBytes = 0
        for (let i = 0; i < deltaPage.rows.length; i += 1) {
          missingBytes += wireRowBytes(deltaPage.rows[i]!) + (i === 0 ? 0 : 1)
          if (missingBytes > VIEWPORT_INLINE_CHANGES_MAX_BYTES) {
            fitsInlineBudget = false
            break
          }
        }
      }
      if (fitsInlineBudget) {
        try {
          const fitted = takeResultRowsWithJson<OutlineMessage | PublicMessage>(
            budget,
            { ...result, windowOmitted: true, messages: [], changes: { rows: [], lastRev: read.sync.lastRev, hasMore: false } },
            deltaPage.rows,
          )
          if (!fitted.omitted) {
            result.windowOmitted = true
            result.changes = { rows: fitted.rows, lastRev: read.sync.lastRev, hasMore: false }
            attachPreSerializedResult(result, () => {
              const { messages: _messages, changes: _changes, ...meta } = result
              return `${JSON.stringify(meta).slice(0, -1)},"messages":[],"changes":{"rows":[${fitted.jsons.join(",")}],"lastRev":${read.sync.lastRev},"hasMore":false}}`
            })
            return result
          }
        } catch {
          // Oversized single row or tight frame budget: fall back to the standard window response.
        }
      }
    }
    const source = this.snapshotWindow(id, open.outline, windowLimit, open.liveOutline, sessionIdle, windowMinCards, windowMaxBytes, windowMaxRows)
    // The window comes first within the frame budget; the changes page gets what is left (D22).
    const window = takeResultRowsWithJson<OutlineMessage | PublicMessage>(budget, result, source.messages, true)
    result.messages = window.rows
    result.hasMore = source.hasMore || window.omitted
    const cardPage = cardPageSummary(window.rows, source.cardMeta, result.hasMore, window.omitted)
    if (cardPage) result.cardPage = cardPage
    let changesJsons: string[] | undefined
    if (open.generation !== undefined && open.generation !== read.sync.generation) result.reset = true
    else if (open.generation !== undefined && open.sinceRev !== undefined) {
      const page = prefetchedPage ?? this.changesPage(id, open.sinceRev, probeLimit, open.outline, open.liveOutline, sessionIdle)
      const shown = new Set(result.messages.map((message) => message.id))
      // Window rows count towards the limit but are not sent twice; the phone takes them from `messages` up to
      // `lastRev`, which a truncated page stops at its own last row.
      const rows = page.rows.filter((row) => !shown.has(row.id))
      if (isViewport) {
        let missingBytes = 0
        if (!page.hasMore) {
          for (let i = 0; i < rows.length; i += 1) {
            missingBytes += wireRowBytes(rows[i]!) + (i === 0 ? 0 : 1)
            if (missingBytes > VIEWPORT_INLINE_CHANGES_MAX_BYTES) break
          }
        }
        if (page.hasMore || missingBytes > VIEWPORT_INLINE_CHANGES_MAX_BYTES) {
          changesJsons = []
          result.changes = {
            rows: [],
            lastRev: open.sinceRev,
            hasMore: true,
          }
        } else {
          const { messages: _windowMsgs, ...metaForChanges } = result
          const baseChangesBytes =
            wireBytes(resultFrame(budget.id, { ...metaForChanges, messages: [], changes: { rows: [], lastRev: 0, hasMore: true } })) +
            window.jsons.reduce((sum, item, idx) => sum + Buffer.byteLength(item) + (idx === 0 ? 0 : 1), 0)
          const fitted = takeResultRowsWithJson<OutlineMessage | PublicMessage>(budget, { baseBytes: baseChangesBytes }, rows)
          const truncated = fitted.omitted
          const last = fitted.omitted ? fitted.rows.at(-1) : page.rows.at(-1)
          changesJsons = fitted.jsons
          result.changes = {
            rows: fitted.rows,
            lastRev: truncated && last ? last.rev : read.sync.lastRev,
            hasMore: truncated,
          }
        }
      } else {
        const { messages: _windowMsgs, ...metaForChanges } = result
        const baseChangesBytes =
          wireBytes(resultFrame(budget.id, { ...metaForChanges, messages: [], changes: { rows: [], lastRev: 0, hasMore: true } })) +
          window.jsons.reduce((sum, item, idx) => sum + Buffer.byteLength(item) + (idx === 0 ? 0 : 1), 0)
        const fitted = takeResultRowsWithJson<OutlineMessage | PublicMessage>(budget, { baseBytes: baseChangesBytes }, rows)
        const truncated = page.hasMore || fitted.omitted
        const last = fitted.omitted ? fitted.rows.at(-1) : page.rows.at(-1)
        changesJsons = fitted.jsons
        result.changes = {
          rows: fitted.rows,
          lastRev: truncated && last ? last.rev : read.sync.lastRev,
          hasMore: truncated,
        }
      }
    }
    attachPreSerializedResult(result, () => {
      const { messages: _messages, changes: _changes, ...meta } = result
      const metaJson = JSON.stringify(meta)
      const parts = [metaJson.slice(0, -1), `,"messages":[${window.jsons.join(",")}]`]
      if (result.changes) {
        parts.push(`,"changes":{"rows":[${(changesJsons ?? []).join(",")}],"lastRev":${result.changes.lastRev},"hasMore":${result.changes.hasMore}}`)
      }
      parts.push("}")
      return parts.join("")
    })
    return result
  })
}

export function queueList(this: SessionServiceHost, sessionId: string): { items: DaemonQueueItem[]; paused?: QueuePause } {
  const paused = this.pausedQueues.get(sessionId)
  return { items: this.outbound.get(sessionId) ?? [], ...(paused ? { paused } : {}) }
}

export function outlineWindow(
  this: SessionServiceHost,
  sessionId: string,
  options: { beforeSeq?: number; maxMessages?: number; minCards?: number; maxBytes?: number; maxRows?: number; liveOutline?: boolean; sessionIdle?: boolean } = {},
): WindowResult {
  const lastPromptSeq = this.store.lastPromptSeq(sessionId)
  const sessionIdle = options.liveOutline
    ? (options.sessionIdle ?? this.store.getSession(sessionId)?.status === "idle")
    : false
  const needNewestTool = lastPromptSeq !== null && (options.beforeSeq === undefined || options.beforeSeq > lastPromptSeq)
  const live = options.liveOutline
    ? {
        liveOutline: true,
        newestSeq: this.store.newestMessageSeq(sessionId) ?? undefined,
        newestToolSeq: needNewestTool ? (this.store.newestToolSeq(sessionId, lastPromptSeq) ?? undefined) : undefined,
        sessionIdle,
      }
    : {}
  if (options.minCards !== undefined) {
    const scanned = readOutlineMessagesCardAware(
      (before, limit) => this.store.listMessages(sessionId, { beforeSeq: before, limit }),
      lastPromptSeq,
      {
        beforeSeq: options.beforeSeq,
        minCards: options.minCards,
        minRows: options.maxMessages,
        maxRows: options.maxRows ?? (options.maxBytes !== undefined
          ? Math.max(options.maxMessages ?? 0, VIEWPORT_OPEN_SCAN_MAX_ROWS)
          : Math.max(options.maxMessages ?? 0, CARD_PAGE_MAX_ROWS)),
        maxBytes: options.maxBytes ?? CARD_PAGE_MAX_BYTES,
        ...live,
      },
    )
    const oldest = scanned.messages[0]?.seq
    const hasMore = oldest !== undefined && this.store.hasMessageBefore(sessionId, oldest)
    return {
      messages: scanned.messages,
      hasMore,
      cardMeta: { rowsScanned: scanned.rowsScanned, capHit: hasMore ? scanned.capHit : "none" },
    }
  }
  const messages = readOutlineMessages(
    (before, limit) => this.store.listMessages(sessionId, { beforeSeq: before, limit }),
    lastPromptSeq,
    options.liveOutline ? { ...options, ...live } : options,
  )
  const oldest = messages[0]?.seq
  const hasMore = oldest !== undefined && this.store.hasMessageBefore(sessionId, oldest)
  return { messages, hasMore }
}

/**
 * `session.tail` for a watching phone: outline rows from the last prompt on (or the newest `TAIL_ROWS`), newest last,
 * finished live-turn tools and idle reasoning outlined, oldest dropped until the rows fit `TAIL_BYTES`. `complete`
 * when the rows start at the last prompt. Read synchronously with the cursor, so a tail never mixes generations. Null for no session.
 */
export function tailFrame(this: SessionServiceHost, sessionId: string, options?: { compact?: boolean }): Frame | null {
  const session = this.store.getSession(sessionId)
  if (!session) return null
  const generation = session.generation ?? 0
  const lastRev = session.rev_counter ?? 0
  const compact = options?.compact === true || session.status === "running"
  const rowCap = compact ? LIVE_TAIL_ROWS : TAIL_ROWS
  const byteCap = compact ? LIVE_TAIL_BYTES : TAIL_BYTES
  const page = this.store.listMessages(sessionId, { limit: rowCap })
  const lastPromptSeq = this.store.lastPromptSeq(sessionId)
  const prompt = page.findIndex((row) => row.seq === lastPromptSeq)
  const liveSlice = page.slice(Math.max(0, prompt))
  const newestSeq = page.at(-1)?.seq
  let newestToolSeq: number | undefined
  for (let i = liveSlice.length - 1; i >= 0; i -= 1) {
    const row = liveSlice[i]!
    if (lastPromptSeq !== null && row.seq <= lastPromptSeq) break
    if (row.kind === "tool") {
      newestToolSeq = row.seq
      break
    }
  }
  const sessionIdle = session.status === "idle"
  const rows = liveSlice.map((row) => messageOutline(row, lastPromptSeq, { liveOutline: true, newestSeq, newestToolSeq, sessionIdle }))
  const serialized = rows.map(wireRowSerialized)
  let bytes = 2 + Math.max(0, rows.length - 1) + serialized.reduce((sum, entry) => sum + entry.bytes, 0)
  let start = 0
  while (rows.length - start > 1 && bytes > byteCap) {
    bytes -= (serialized[start]?.bytes ?? 0) + (rows.length - start > 1 ? 1 : 0)
    start += 1
  }
  const kept = rows.slice(start)
  const keptJsons = serialized.slice(start).map((entry) => entry.json)
  const first = kept[0]
  const complete = first ? first.seq === lastPromptSeq : page.length === 0
  const frame = eventFrame("session.tail", { sessionId, generation, lastRev, rows: kept, complete })
  setPreSerializedFrame(frame, () =>
    `{"v":${PROTOCOL_VERSION},"id":${JSON.stringify(frame.id)},"type":"event","name":"session.tail","payload":{"sessionId":${JSON.stringify(sessionId)},"generation":${generation},"lastRev":${lastRev},"rows":[${keptJsons.join(",")}],"complete":${complete}}}`,
  )
  return frame
}

/** Hands a changed session to `hooks.tail`; a failing transport must not break the turn or the call that changed it. */
export function pushTail(this: SessionServiceHost, sessionId: string, options?: { compact?: boolean }) {
  try {
    this.hooks.tail?.(sessionId, options)
  } catch (error) {
    console.warn(`rudderd: tail of ${sessionId} failed:`, error)
  }
}

/** r64 `message.changes`: rows changed after `sinceRev` in the phone's generation; another generation is a reset. */
export function messageChanges(this: SessionServiceHost, params: Record<string, unknown>, budget: ResultBudget) {
  const sessionId = String(params.sessionId ?? "")
  const session = this.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const { generation, sinceRev } = params
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || typeof sinceRev !== "number" || !Number.isSafeInteger(sinceRev) || sinceRev < 0) {
    throw Object.assign(new Error("generation and sinceRev must be integers"), { code: "invalid" })
  }
  const current = session.generation ?? 0
  const lastRev = session.rev_counter ?? 0
  if (generation !== current) return { reset: true, generation: current, lastRev }
  const requested = typeof params.limit === "number" && Number.isFinite(params.limit) ? Math.floor(params.limit) : CHANGES_PAGE
  const limit = Math.min(Math.max(1, requested), CHANGES_MAX)
  const { rows, hasMore } = this.changesPage(sessionId, sinceRev, limit, params.outline === true, liveOutlineParam(params))
  const page = takeResultRowsWithJson<OutlineMessage | PublicMessage>(budget, { generation: current, lastRev, hasMore: false, rows: [] }, rows)
  const result = { generation: current, lastRev, hasMore: hasMore || page.omitted, rows: page.rows }
  attachPreSerializedResult(result, () =>
    `{"generation":${current},"lastRev":${lastRev},"hasMore":${result.hasMore},"rows":[${page.jsons.join(",")}]}`,
  )
  return result
}

/** Rows changed after `sinceRev`, rev ascending, at most `limit`, as outline or full JSON. */
export function changesPage(this: SessionServiceHost, sessionId: string, sinceRev: number, limit: number, outline: boolean, liveOutline = false, sessionIdle?: boolean): { rows: Array<OutlineMessage | PublicMessage>; hasMore: boolean } {
  const { rows, hasMore } = this.store.messageChanges(sessionId, sinceRev, limit)
  const lastPromptSeq = outline ? this.store.lastPromptSeq(sessionId) : null
  const newestSeq = outline && liveOutline ? this.store.newestMessageSeq(sessionId) ?? undefined : undefined
  const newestToolSeq = outline && liveOutline && lastPromptSeq !== null && rows.length > 0 ? this.store.newestToolSeq(sessionId, lastPromptSeq) ?? undefined : undefined
  const idle = outline && liveOutline ? (sessionIdle ?? this.store.getSession(sessionId)?.status === "idle") : false
  return { rows: outline ? rows.map((row) => messageOutline(row, lastPromptSeq, { liveOutline, newestSeq, newestToolSeq, sessionIdle: idle })) : rows.map(messagePublic), hasMore }
}

export function historyPage(
  this: SessionServiceHost,
  sessionId: string,
  beforeSeq: number,
  limit: unknown,
  outline: boolean,
  budget: ResultBudget,
  liveOutline = false,
  minCards?: number,
) {
  if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const cap = outline ? OUTLINE_PAGE : 100
  const fallback = outline ? OUTLINE_PAGE : 40
  const requested = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback
  const safeLimit = Math.min(Math.max(1, requested), cap)
  const source = outline
    ? this.outlineWindow(sessionId, { beforeSeq, maxMessages: safeLimit, liveOutline, minCards })
    : this.recentFullMessages(sessionId, beforeSeq, safeLimit, minCards)
  const page = takeResultRowsWithJson<OutlineMessage | PublicMessage>(budget, { messages: [], hasMore: false }, source.messages, true)
  const hasMore = source.hasMore || page.omitted
  const cardPage = cardPageSummary(page.rows, source.cardMeta, hasMore, page.omitted)
  const result = { messages: page.rows, hasMore, ...(cardPage ? { cardPage } : {}) }
  attachPreSerializedResult(result, () =>
    `{"messages":[${page.jsons.join(",")}],"hasMore":${hasMore}${cardPage ? `,"cardPage":${JSON.stringify(cardPage)}` : ""}}`,
  )
  return result
}

export { minCardsParam }

export function messageBodies(this: SessionServiceHost, sessionId: string, ids: unknown, options: { paged: boolean; offset: number; requestId: string; frameBytes: number }): BodyPage {
  if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
  if (!Array.isArray(ids) || ids.length > 200 || ids.some((id) => typeof id !== "string")) {
    throw Object.assign(new Error("ids must be at most 200 strings"), { code: "invalid" })
  }
  const { paged, offset, requestId, frameBytes } = options
  if (paged && (offset < 0 || offset > ids.length)) {
    throw Object.assign(new Error("body offset is outside the requested ids"), { code: "invalid" })
  }
  const messages: BodyPage["messages"] = []
  const jsons: string[] = []
  let bodyBytes = 0
  const emptyBytes = Buffer.byteLength(JSON.stringify(resultFrame(requestId, { messages: [] })), "utf8")
  const bytes = (total: number, count: number, nextOffset?: number) => emptyBytes + total + Math.max(0, count - 1)
    + (nextOffset === undefined ? 0 : Buffer.byteLength(JSON.stringify({ nextOffset }), "utf8") - 1)
  const page = (nextOffset?: number): BodyPage => {
    const res: BodyPage = nextOffset === undefined ? { messages } : { messages, nextOffset }
    attachPreSerializedResult(res, () =>
      `{"messages":[${jsons.join(",")}]${nextOffset === undefined ? "" : `,"nextOffset":${nextOffset}`}}`,
    )
    return res
  }
  const tooLarge = (messageId: string, encodedBytes: number): never => {
    throw Object.assign(new Error(`Message bodies response at ${messageId} is ${encodedBytes} bytes; the transport limit is ${frameBytes} bytes. View the complete original text on the computer.`), { code: "body_too_large" })
  }
  for (let index = paged ? offset : 0; index < ids.length; index++) {
    const id = ids[index] as string
    const row = this.store.getMessage(id)
    if (!row || row.session_id !== sessionId) continue
    const message = messagePublic(row)
    const serialized = wireRowSerialized(message)
    const encoded = serialized.bytes
    const nextOffset = index + 1 < ids.length ? index + 1 : undefined
    const total = bodyBytes + encoded
    if (paged) {
      // Reserve the longest possible cursor header; skipped ids can advance its digit count before the next row.
      if (messages.length > 0 && bytes(total, messages.length + 1, ids.length) > BODY_PAGE_BYTES) return page(index)
      const singletonBytes = bytes(total, messages.length + 1, nextOffset)
      if (singletonBytes > frameBytes) tooLarge(id, singletonBytes)
      messages.push(message)
      jsons.push(serialized.json)
      bodyBytes = total
      if (bytes(total, messages.length, ids.length) > BODY_PAGE_BYTES) return page(nextOffset)
    } else {
      const encodedBytes = bytes(total, messages.length + 1)
      if (encodedBytes > frameBytes) tooLarge(id, encodedBytes)
      messages.push(message)
      jsons.push(serialized.json)
      bodyBytes = total
    }
  }
  return page()
}

/**
 * The folder `file.*` paths are bounded by: the session's cwd, once it passes the same check a turn's cwd does
 * (`resolveSafe`). An imported terminal session keeps whatever cwd the transcript named, which may be `/` or outside
 * the workspace; such a session reads no file by path and saves no upload there. Attachments already saved (by id,
 * under `.rudder/`) are unaffected.
 */
export async function fileRoot(this: SessionServiceHost, session: SessionRow): Promise<string> {
  if (!session.cwd) return WORKSPACE_ROOT
  return resolveSafeAsync(session.cwd, this.hooks.workspaceRoot ?? WORKSPACE_ROOT)
}

const MAX_WRITABLE_CACHE_ENTRIES = 256

/** `resolveSafeAsync` as a yes / no, bounded: a folder whose lookup hangs (a dropped NAS) is not writable. Remembered 30 s. */
export function writableFolder(this: SessionServiceHost, cwd: string): Promise<boolean> {
  const known = this.writableCache.get(cwd)
  if (known && Date.now() - known.at < 30_000) {
    this.writableCache.delete(cwd)
    this.writableCache.set(cwd, known)
    return Promise.resolve(known.ok)
  }
  const running = this.writableChecks.get(cwd)
  if (running) return running
  const root = this.hooks.workspaceRoot ?? WORKSPACE_ROOT
  let timer: ReturnType<typeof setTimeout> | undefined
  const verdict = cwd
    ? Promise.race([
        resolveSafeAsync(cwd, root).then(() => true, () => false),
        new Promise<false>((done) => {
          timer = setTimeout(() => done(false), 2000)
        }),
      ])
    : Promise.resolve(true)
  const check = verdict.then((ok) => {
    clearTimeout(timer)
    this.writableCache.delete(cwd)
    this.writableCache.set(cwd, { ok, at: Date.now() })
    if (this.writableCache.size > MAX_WRITABLE_CACHE_ENTRIES) {
      const oldest = this.writableCache.keys().next().value
      if (oldest !== undefined) this.writableCache.delete(oldest)
    }
    this.writableChecks.delete(cwd)
    return ok
  })
  this.writableChecks.set(cwd, check)
  return check
}

/** For synchronous callers: the last verdict, else the lexical one (no file system call); the real check is started. */
export function writableNow(this: SessionServiceHost, cwd: string, cache = this.writableCache, at = Date.now()): boolean {
  if (!cwd) return true
  const known = cache.get(cwd)
  if (!known || at - known.at >= 30_000) void this.writableFolder(cwd)
  if (known) return known.ok
  return writableLexically(cwd, this.hooks.workspaceRoot ?? WORKSPACE_ROOT)
}

export function attachmentRoots(this: SessionServiceHost, session: { cwd?: string | null; id: string }): string[] {
  return [...new Set([session.cwd || WORKSPACE_ROOT, ...this.store.attachmentRoots(session.id).map((cwd) => cwd || WORKSPACE_ROOT)])]
}

export async function savedAttachment(this: SessionServiceHost, session: SessionRow, id: string, options?: { withSize?: boolean }): Promise<{ attachment: LocatedAttachment; cwd: string } | null> {
  for (const cwd of this.attachmentRoots(session)) {
    const attachment = await findAttachment(cwd, session.id, id, options)
    if (attachment) return { attachment, cwd }
  }
  return null
}

export function saveSessionAttachment(this: SessionServiceHost, cwd: string, sessionId: string, name: string, data: Uint8Array, beforeCommit?: () => void, prepare?: (id: string) => void) {
  return saveAttachment(cwd, sessionId, name, data, () => {
    beforeCommit?.()
    if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
    this.store.rememberAttachmentRoot(sessionId, cwd)
  }, prepare)
}

/** The file lands under the session's working directory (`attachments.ts`); `message.send {attachments}` refers to it by id. */
export async function uploadAttachment(this: SessionServiceHost, sessionId: string, name: string, data: Uint8Array, access?: FileAccess): Promise<Attachment> {
  const session = this.store.getSession(sessionId)
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  access?.check()
  return this.saveSessionAttachment(await this.fileRoot(session), sessionId, name, data, access?.check)
}

/** `attachment.put`: one base64 or `\0RB1` binary chunk of a file arriving over the relay. The last chunk is the one that saves. */
export async function putAttachment(
  this: SessionServiceHost,
  params: Record<string, unknown>,
  deviceKey?: string,
  access?: FileAccess,
  binaryPayload?: Uint8Array,
) {
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
  const session = sessionId ? this.store.getSession(sessionId) : undefined
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const cwd = await this.fileRoot(session)
  return this.relayUploads.accept(deviceKey ?? "local", params, async (name, bytes) => {
    const saved = await this.saveSessionAttachment(cwd, sessionId, name, bytes, access?.check)
    return { id: saved.id, name: saved.name, bytes: saved.bytes }
  }, binaryPayload)
}

/** `attachment.get`: one window of a stored attachment. The phone loops until `offset` reaches `bytes`. */
export async function getAttachment(this: SessionServiceHost, params: Record<string, unknown>, preferBinary = false) {
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
  const attachmentId = typeof params.attachmentId === "string" ? params.attachmentId : ""
  if (!sessionId || !attachmentId) throw Object.assign(new Error("sessionId and attachmentId required"), { code: "invalid" })
  const session = this.store.getSession(sessionId)
  const found = session ? await this.savedAttachment(session, attachmentId, { withSize: false }) : null
  if (!found) throw Object.assign(new Error("not found"), { code: "not_found" })
  const { attachment } = found
  // Only this window is read: the whole file per window made a 50 MB pull read 5 GB.
  const window = await readPlainWindow(
    attachment.path,
    ATTACHMENT_LIMIT_BYTES,
    (bytes) => sliceWindow(bytes, params.offset, params.length),
    undefined,
    true,
    params.version,
    attachment.access,
  )
  return formatSliceResult(window, preferBinary)
}

/** r75 `file.*`: resolves session attachments, in-cwd files, and explicit verified external files (`file-service.ts`). */
export async function fileCall<T>(
  this: SessionServiceHost,
  params: Record<string, unknown>,
  run: (located: { path: string; name: string }) => Promise<T>,
  options?: { unlimited?: boolean },
): Promise<T> {
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
  const session = sessionId ? this.store.getSession(sessionId) : undefined
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const byId = typeof params.attachmentId === "string" && params.attachmentId
  // The reply the phone read the path in: a picture it names resolves the way its turn images did (reply-files.ts).
  // Only the agent's own words name its files: a user row's id is read as no reply.
  const message = typeof params.messageId === "string" && params.messageId ? this.store.getMessage(params.messageId) : null
  const reply = message?.session_id === sessionId && message.role === "assistant" && message.kind === "text"
    ? {
        key: `${sessionId}\n${message.id}`,
        text: message.text,
        // Asked only when the reply's words miss: the pictures its own turn read or edited.
        touched: () => message.turn_id ? this.store.turnTouchedPaths(sessionId, message.turn_id, message.seq) : [],
      }
    : undefined
  if (!byId) return run(await this.files.locate(await this.fileRoot(session), sessionId, params, undefined, reply, { unlimited: options?.unlimited }))
  const found = await this.savedAttachment(session, byId)
  if (!found) throw Object.assign(new Error("attachment not found"), { code: "not_found" })
  return run(await this.files.locate(found.cwd, sessionId, params, found.attachment))
}

/** r75 `attachment.fetch`: a phone's upload through the blob lane, saved like `attachment.put`'s last chunk. */
export async function fetchAttachment(this: SessionServiceHost, params: Record<string, unknown>, deviceKey?: string, access?: FileAccess) {
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
  const session = sessionId ? this.store.getSession(sessionId) : undefined
  if (!session) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const name = typeof params.name === "string" && params.name ? params.name : ""
  if (!name) throw Object.assign(new Error("name required"), { code: "invalid" })
  const cwd = await this.fileRoot(session)
  return this.files.fetchAttachment({ deviceKey: deviceKey ?? "local", sessionId, cwd, name, generation: session.generation ?? 0 },
    params.blob, async (bytes, signal) => {
    const check = () => {
      access?.check()
      signal.throwIfAborted()
      const current = this.store.getSession(sessionId)
      if (!current || current.generation !== session.generation || (current.cwd ?? "") !== (session.cwd ?? "")) {
        throw Object.assign(new Error("attachment destination changed during fetch"), { code: "busy" })
      }
    }
    check()
    const saved = await this.saveSessionAttachment(cwd, sessionId, name, bytes, check)
    return { id: saved.id, name: saved.name, bytes: saved.bytes }
  }, access?.signal)
}

/** `turn.preview`: one window of a before/after image from this turn. Same slice shape as `attachment.get`. */
export async function previewTurnSlice(
  this: SessionServiceHost,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  preferBinary = false,
) {
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
  const turnId = typeof params.turnId === "string" ? params.turnId : ""
  const path = typeof params.path === "string" ? params.path : ""
  const side = typeof params.side === "string" ? params.side : ""
  if (!sessionId || !turnId || !path || !side) {
    throw Object.assign(new Error("sessionId, turnId, path and side required"), { code: "invalid" })
  }
  const variant = params.variant === "screen" ? "screen" : "original"
  const isRunning = this.runningTurns.get(sessionId)?.turnId === turnId
  const cacheKey = `${sessionId}\0${turnId}\0${side}\0${path}\0${variant}`
  const now = Date.now()
  if (!isRunning) {
    const cached = getCachedPreview(cacheKey, now)
    if (cached) {
      return sliceBinaryOrBase64(cached.data, params.offset, params.length, cached.version, preferBinary)
    }
  }
  const file = await this.readTurnPreview(sessionId, turnId, path, side, signal)
  if (!file) throw Object.assign(new Error("not found"), { code: "not_found" })
  const data = variant === "screen"
    ? await this.files.screenBytes(file.data, path, `${sessionId}:${turnId}:${side}:${path}`)
    : file.data
  const version = isWorkerPoolEnabled() && data.byteLength >= 64 * 1024
    ? await sharedCpuPool().sha256Hex(data, { signal })
    : createHash("sha256").update(data).digest("hex")
  if (!isRunning && this.runningTurns.get(sessionId)?.turnId !== turnId) {
    setCachedPreview(cacheKey, { data, version, at: Date.now() }, Date.now())
  }
  return sliceBinaryOrBase64(data, params.offset, params.length, version, preferBinary)
}

/**
 * every match in the session's history, so the phone can count and reach pages it has not loaded. Read in
 * pages with a scan budget, yielding between them; a cut-short search says `truncated` and `resumeAfterSeq`, which
 * a later call passes as `afterSeq` to go on.
 */
export function searchSession(this: SessionServiceHost, sessionId: string, params: Record<string, unknown>) {
  if (!this.store.getSession(sessionId)) throw Object.assign(new Error("session not found"), { code: "not_found" })
  const query = searchQuery(params.query)
  const beforeSeq = typeof params.beforeSeq === "number" && Number.isFinite(params.beforeSeq) ? params.beforeSeq : Number.MAX_SAFE_INTEGER
  const afterSeq = typeof params.afterSeq === "number" && Number.isFinite(params.afterSeq) ? params.afterSeq : 0
  return searchPaged((after, limit) => this.store.searchPage(sessionId, after, beforeSeq, limit), query, searchLimit(params.limit), {
    afterSeq,
    ...(isWorkerPoolEnabled() ? { cpuPool: sharedCpuPool() } : {}),
  })
}

/** Opens a verified original file handle for direct-connection HTTP Range streaming (`GET`/`HEAD /v1/sessions/:id/file`). */
export async function openLanFile(this: SessionServiceHost, sessionId: string, params: Record<string, unknown>) {
  return this.fileCall({ ...params, sessionId }, (located) => this.files.openStream(located), { unlimited: true })
}

/** Bytes for `GET /v1/sessions/:id/attachments/:attachmentId`. Null when the session or id is unknown. */
export async function readAttachment(this: SessionServiceHost, sessionId: string, attachmentId: string): Promise<{ data: Uint8Array; mediaType: string } | null> {
  const session = this.store.getSession(sessionId)
  if (!session) return null
  const found = await this.savedAttachment(session, attachmentId, { withSize: false })
  if (!found) return null
  const { attachment } = found
  const data = await readPlainFile(attachment.path, ATTACHMENT_LIMIT_BYTES, undefined, true, attachment.access)
  return { data, mediaType: sniffImage(data)?.mediaType ?? "application/octet-stream" }
}

/** Bytes for `GET /v1/sessions/:id/turns/:turnId/preview?path=&side=`. Null when there is no such picture. */
export async function readTurnPreview(this: SessionServiceHost, sessionId: string, turnId: string, path: string, side: string, signal?: AbortSignal): Promise<{ data: Uint8Array; mediaType: string } | null> {
  if (side !== "before" && side !== "after") return null
  const running = this.runningTurns.get(sessionId)
  if (running?.turnId === turnId) {
    const provisional = await this.provisionalChanges(sessionId, running).catch(() => undefined)
    signal?.throwIfAborted()
    if (provisional) return snapshotImage(provisional, path, side, this.hooks.workspaceRoot ?? WORKSPACE_ROOT, signal)
  }
  await this.turnSettled(sessionId, turnId)
  signal?.throwIfAborted()
  const changes = this.store.getTurnChanges(turnId)
  if (!changes || changes.sessionId !== sessionId) return null
  return snapshotImage(changes, path, side, this.hooks.workspaceRoot ?? WORKSPACE_ROOT, signal)
}
