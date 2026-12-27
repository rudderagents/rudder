import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AntigravityProcessLogReader, parseCallWithRetryLine } from "./antigravity-process-log"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeLogDir() {
  const dir = mkdtempSync(join(tmpdir(), "rudder-agy-pidlog-"))
  dirs.push(dir)
  return dir
}

describe("antigravity-process-log", () => {
  test("parseCallWithRetryLine parses real agy retry.go lines and caps reason length", () => {
    const brokenPipe =
      'I1225 16:19:00.765108    2848 retry.go:64] CallWithRetry: attempt 1 failed (request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": write tcp 10.199.9.226:58194->172.217.114.4:443: write: broken pipe), retrying in 1s'
    expect(parseCallWithRetryLine(brokenPipe)).toEqual({
      attempt: 1,
      backoffMs: 1_000,
      reason: 'request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": write tcp 10.199.9.226:58194->172.217.114.4:443: write: broken pipe',
    })

    expect(
      parseCallWithRetryLine(
        "I1219 21:20:52.687645     934 retry.go:64] CallWithRetry: attempt 2 failed (read: connection reset by peer), retrying in 1.947817539s",
      ),
    ).toEqual({
      attempt: 2,
      backoffMs: 1_948,
      reason: "read: connection reset by peer",
    })

    expect(
      parseCallWithRetryLine("I1219 21:20:52.687645 934 retry.go:64] CallWithRetry: attempt 3 failed (EOF), retrying in 500ms"),
    ).toEqual({
      attempt: 3,
      backoffMs: 500,
      reason: "EOF",
    })

    expect(
      parseCallWithRetryLine("I1219 21:20:52.687645 934 retry.go:64] CallWithRetry: attempt 4 failed (timeout), retrying in 1m"),
    ).toEqual({
      attempt: 4,
      backoffMs: 60_000,
      reason: "timeout",
    })

    const longReason = "x".repeat(300)
    const parsedLong = parseCallWithRetryLine(
      `I1225 16:19:00.000000 1 retry.go:64] CallWithRetry: attempt 1 failed (${longReason}), retrying in 2s`,
    )
    expect(parsedLong?.reason.length).toBe(200)

    expect(parseCallWithRetryLine("I1225 16:16:25.778069 2862 server.go:239] ACP Request received: session/prompt")).toBeUndefined()
  })

  test("seekToEnd isolates historical retries from subsequent turns", async () => {
    const dir = makeLogDir()
    const file = join(dir, "acp-server-20261225_161019-12345.log")
    writeFileSync(
      file,
      "I1225 16:11:00.000000 1 retry.go:64] CallWithRetry: attempt 2 failed (old error), retrying in 2s\n",
    )
    const reader = new AntigravityProcessLogReader({ logDir: () => dir })
    await reader.seekToEnd(12345)
    expect(await reader.poll(12345)).toBeUndefined()

    appendFileSync(
      file,
      "I1225 16:19:00.000000 1 retry.go:64] CallWithRetry: attempt 1 failed (broken pipe), retrying in 1s\n",
    )
    const ev = await reader.poll(12345)
    expect(ev).toMatchObject({ attempt: 1, backoffMs: 1_000, reason: "broken pipe" })
    expect(ev!.offset).toBeGreaterThan(0)
    expect(await reader.poll(12345)).toBeUndefined()
  })

  test("handles split lines across polls and returns newest retry when multiple arrive in one chunk", async () => {
    const dir = makeLogDir()
    const file = join(dir, "acp-server-20261225_161019-22222.log")
    writeFileSync(file, "")
    const reader = new AntigravityProcessLogReader({ logDir: () => dir })
    await reader.seekToEnd(22222)

    appendFileSync(file, "I1225 16:19:00.000000 1 retry.go:64] CallWithRetry: attempt 1 failed (half ")
    expect(await reader.poll(22222)).toBeUndefined()

    appendFileSync(
      file,
      "line), retrying in 1s\nI1225 16:19:02.000000 1 retry.go:64] CallWithRetry: attempt 2 failed (EOF), retrying in 2s\n",
    )
    expect(await reader.poll(22222)).toMatchObject({ attempt: 2, backoffMs: 2_000, reason: "EOF" })
  })

  test("caps delta reads to 64 KiB and resets cleanly after truncation", async () => {
    const dir = makeLogDir()
    const file = join(dir, "acp-server-20261225_161019-33333.log")
    writeFileSync(file, "")
    const reader = new AntigravityProcessLogReader({ logDir: () => dir, maxChunkBytes: 65_536 })
    await reader.seekToEnd(33333)

    const noise = `${"n".repeat(120)}\n`.repeat(900) // ~109 KB
    const trailing = "I1225 16:19:05.000000 1 retry.go:64] CallWithRetry: attempt 3 failed (after flood), retrying in 4s\n"
    appendFileSync(file, noise + trailing)
    const beforeTruncate = await reader.poll(33333)
    expect(beforeTruncate).toMatchObject({ attempt: 3, backoffMs: 4_000, reason: "after flood" })

    truncateSync(file, 0)
    appendFileSync(file, "I1225 16:20:00.000000 1 retry.go:64] CallWithRetry: attempt 1 failed (after truncate), retrying in 1s\n")
    const afterTruncate = await reader.poll(33333)
    expect(afterTruncate).toMatchObject({ attempt: 1, backoffMs: 1_000, reason: "after truncate" })
    expect(afterTruncate!.generation).toBeGreaterThan(beforeTruncate!.generation)
    expect(afterTruncate!.offset).toBeLessThan(beforeTruncate!.offset)
  })

  test("uses bounded negative cache when a PID log file does not exist", async () => {
    const dir = makeLogDir()
    let now = 1_000
    const reader = new AntigravityProcessLogReader({ logDir: () => dir, now: () => now })
    for (let i = 0; i < 10; i += 1) {
      expect(await reader.poll(44444)).toBeUndefined()
      now += 6_000
    }
    expect(reader.dirScanCount).toBeLessThanOrEqual(2)
  })

  test("captures lines when log file is created after seekToEnd and enforces LRU cap and forget", async () => {
    const dir = makeLogDir()
    let now = 10_000
    const reader = new AntigravityProcessLogReader({ logDir: () => dir, now: () => now, maxEntries: 2 })
    await reader.seekToEnd(55555)
    now += 6_000
    const file = join(dir, "acp-server-20261225_161019-55555.log")
    writeFileSync(file, "I1225 16:19:00.000000 1 retry.go:64] CallWithRetry: attempt 1 failed (fresh file), retrying in 1s\n")
    expect(await reader.poll(55555)).toMatchObject({ attempt: 1, backoffMs: 1_000, reason: "fresh file" })

    // Eviction when exceeding maxEntries=2 and forget().
    await reader.seekToEnd(55556)
    await reader.seekToEnd(55557)
    const scansBefore = reader.dirScanCount
    await reader.poll(55555)
    expect(reader.dirScanCount).toBeGreaterThan(scansBefore)

    const scansBeforeForget = reader.dirScanCount
    reader.forget(55557)
    await reader.poll(55557)
    expect(reader.dirScanCount).toBeGreaterThan(scansBeforeForget)
  })
})
