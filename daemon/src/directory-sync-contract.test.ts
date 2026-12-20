import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import { Database } from "bun:sqlite"
import { purgeDataDirectory } from "./data-purge"
import { chooseDirectorySyncMode, parseDirectorySyncParams } from "./directory-sync-contract"
import { Store } from "./store"

test("rejectsMixedOrMalformedRequests", () => {
  const base = { epoch: "E1", version: 100 }
  expect(parseDirectorySyncParams({})).toEqual({})
  expect(parseDirectorySyncParams({ base })).toEqual({ base })
  expect(parseDirectorySyncParams({ base: { epoch: "E1", version: 0 } })).toEqual({ base: { epoch: "E1", version: 0 } })
  expect(parseDirectorySyncParams({ cursor: "page-token" })).toEqual({ cursor: "page-token" })

  const invalid = [
    null, [], true, { base, cursor: "page-token" }, { base, cursor: undefined }, { sinceVersion: 100 },
    { base: null }, { base: [] }, { base: { epoch: "E1" } }, { base: { version: 100 } },
    { base: { ...base, extra: true } }, { base: { ...base, epoch: "" } }, { base: { ...base, epoch: " " } },
    { base: { ...base, epoch: "舵".repeat(43) } },
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, "100"].map((version) => ({ base: { ...base, version } })),
    { cursor: 10 }, { cursor: "" }, { cursor: " " }, { cursor: "舵".repeat(171) }, { cursor: "page-token", index: 2 },
  ]
  for (const params of invalid) {
    expect(() => parseDirectorySyncParams(params)).toThrow(expect.objectContaining({ code: "invalid" }))
  }
})

test("resetsIncompatibleBase", () => {
  const target = { epoch: "E1", version: 120 }
  const tombstoneHorizon = 100
  expect(chooseDirectorySyncMode(undefined, target, tombstoneHorizon)).toBe("full")
  expect(chooseDirectorySyncMode({ epoch: "E2", version: 110 }, target, tombstoneHorizon)).toBe("full")
  expect(chooseDirectorySyncMode({ epoch: "E1", version: 99 }, target, tombstoneHorizon)).toBe("full")
  expect(chooseDirectorySyncMode({ epoch: "E1", version: 121 }, target, tombstoneHorizon)).toBe("full")
  expect(chooseDirectorySyncMode({ epoch: "E1", version: 100 }, target, tombstoneHorizon)).toBe("delta")
  expect(chooseDirectorySyncMode({ epoch: "E1", version: 120 }, target, tombstoneHorizon)).toBe("delta")
})

test("migrates a pre-epoch database, persists its epoch across reopen, and assigns a new epoch after a purge", () => {
  const directory = mkdtempSync(join(tmpdir(), "rudder-directory-epoch-"))
  const path = join(directory, "rudder.sqlite")
  try {
    {
      using legacy = new Database(path)
      legacy.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
      legacy.exec("INSERT INTO meta VALUES ('legacy_key', 'preserved')")
    }
    let epoch: string
    {
      const store = new Store(path)
      using _db = store.db
      epoch = store.directoryEpoch()
      expect(epoch).toBeTruthy()
      expect(store.getMeta("legacy_key")).toBe("preserved")
    }
    {
      const reopened = new Store(path)
      using _db = reopened.db
      expect(reopened.directoryEpoch()).toBe(epoch)
    }
    purgeDataDirectory(directory, directory, posix)
    const rebuilt = new Store(path)
    using _db = rebuilt.db
    expect(rebuilt.directoryEpoch()).toBeTruthy()
    expect(rebuilt.directoryEpoch()).not.toBe(epoch)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
