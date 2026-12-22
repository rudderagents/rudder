import { describe, expect, test } from "bun:test"
import { extractAppBundlePath, isBundledAppDaemon, isTrashedPath, startBundledAppWatchdog } from "./bundled-app-watchdog"

const APP_EXEC = "/Applications/Rudder.app/Contents/MacOS/rudderd"
const TRASH_EXEC = "/Users/alice/.Trash/Rudder.app/Contents/MacOS/rudderd"

describe("bundled-app-watchdog helpers", () => {
  test("extractAppBundlePath matches only executables inside .app/Contents/MacOS", () => {
    expect(extractAppBundlePath(APP_EXEC)).toBe("/Applications/Rudder.app")
    expect(extractAppBundlePath("/Users/alice/My Apps/Rudder.app/Contents/MacOS/rudderd")).toBe(
      "/Users/alice/My Apps/Rudder.app",
    )
    expect(extractAppBundlePath("/opt/homebrew/bin/rudder")).toBeNull()
    expect(extractAppBundlePath("/usr/local/bin/bun")).toBeNull()
    expect(extractAppBundlePath("/Applications/Rudder.app/Contents/Resources/rudderd")).toBeNull()
  })

  test("isTrashedPath detects user and volume trash locations", () => {
    expect(isTrashedPath("/Users/alice/.Trash/Rudder.app")).toBe(true)
    expect(isTrashedPath("/Volumes/Data/.Trashes/501/Rudder.app")).toBe(true)
    expect(isTrashedPath("/Applications/Rudder.app")).toBe(false)
    expect(isTrashedPath("/Users/alice/TrashNotes/Rudder.app")).toBe(false)
  })

  test("isBundledAppDaemon activates only for flagged macOS bundled daemon", () => {
    expect(isBundledAppDaemon("darwin", { RUDDER_BUNDLED_APP: "1" }, APP_EXEC)).toBe(true)
    expect(isBundledAppDaemon("darwin", {}, APP_EXEC)).toBe(false)
    expect(isBundledAppDaemon("darwin", { RUDDER_BUNDLED_APP: "0" }, APP_EXEC)).toBe(false)
    expect(isBundledAppDaemon("darwin", { RUDDER_BUNDLED_APP: "1" }, "/opt/homebrew/bin/rudder")).toBe(false)
    expect(isBundledAppDaemon("linux", { RUDDER_BUNDLED_APP: "1" }, APP_EXEC)).toBe(false)
    expect(isBundledAppDaemon("win32", { RUDDER_BUNDLED_APP: "1" }, APP_EXEC)).toBe(false)
  })
})

describe("startBundledAppWatchdog", () => {
  test("does nothing when not running as a bundled macOS daemon", async () => {
    let checks = 0
    let removed = 0
    const watchdog = startBundledAppWatchdog({
      platform: "darwin",
      env: {},
      execPath: "/opt/homebrew/bin/rudder",
      pathExists: async () => {
        checks += 1
        return false
      },
      onRemoved: () => {
        removed += 1
      },
    })
    await watchdog.checkOnce()
    await watchdog.checkOnce()
    watchdog.stop()
    expect(checks).toBe(0)
    expect(removed).toBe(0)
  })

  test("healthy bundle never triggers removal", async () => {
    const bootouts: string[] = []
    const reasons: string[] = []
    const watchdog = startBundledAppWatchdog({
      platform: "darwin",
      env: { RUDDER_BUNDLED_APP: "1" },
      execPath: APP_EXEC,
      label: "com.zysuccess.rudderd.test",
      intervalMs: 60_000,
      pathExists: async () => true,
      findInstalledApps: async () => [],
      bootout: async (label) => {
        bootouts.push(label)
      },
      onRemoved: (reason) => {
        reasons.push(reason)
      },
      log: () => {},
    })
    await watchdog.checkOnce()
    await watchdog.checkOnce()
    await watchdog.checkOnce()
    watchdog.stop()
    expect(bootouts).toEqual([])
    expect(reasons).toEqual([])
  })

  test("single transient miss resets counter (Sparkle/DMG replace safety)", async () => {
    let present = false
    const bootouts: string[] = []
    const reasons: string[] = []
    const watchdog = startBundledAppWatchdog({
      platform: "darwin",
      env: { RUDDER_BUNDLED_APP: "1" },
      execPath: APP_EXEC,
      label: "com.zysuccess.rudderd.test",
      intervalMs: 60_000,
      requiredMisses: 2,
      pathExists: async () => present,
      findInstalledApps: async () => [],
      bootout: async (label) => {
        bootouts.push(label)
      },
      onRemoved: (reason) => {
        reasons.push(reason)
      },
      log: () => {},
    })
    await watchdog.checkOnce()
    present = true
    await watchdog.checkOnce()
    present = false
    await watchdog.checkOnce()
    watchdog.stop()
    expect(bootouts).toEqual([])
    expect(reasons).toEqual([])
  })

  test("two consecutive misses with no alternate app boot out and shut down once", async () => {
    const bootouts: string[] = []
    const reasons: string[] = []
    const watchdog = startBundledAppWatchdog({
      platform: "darwin",
      env: { RUDDER_BUNDLED_APP: "1" },
      execPath: APP_EXEC,
      label: "com.zysuccess.rudderd.test",
      intervalMs: 60_000,
      requiredMisses: 2,
      pathExists: async () => false,
      findInstalledApps: async () => [],
      bootout: async (label) => {
        bootouts.push(label)
      },
      onRemoved: (reason) => {
        reasons.push(reason)
      },
      log: () => {},
    })
    await watchdog.checkOnce()
    expect(reasons).toEqual([])
    await watchdog.checkOnce()
    await watchdog.checkOnce()
    expect(bootouts).toEqual(["com.zysuccess.rudderd.test"])
    expect(reasons).toEqual(["app-removed"])
  })

  test("app moved to another valid non-trashed location does not trigger removal", async () => {
    const bootouts: string[] = []
    const reasons: string[] = []
    const watchdog = startBundledAppWatchdog({
      platform: "darwin",
      env: { RUDDER_BUNDLED_APP: "1" },
      execPath: "/Users/alice/Downloads/Rudder.app/Contents/MacOS/rudderd",
      label: "com.zysuccess.rudderd.test",
      intervalMs: 60_000,
      requiredMisses: 2,
      pathExists: async () => false,
      findInstalledApps: async () => ["/Applications/Rudder.app"],
      bootout: async (label) => {
        bootouts.push(label)
      },
      onRemoved: (reason) => {
        reasons.push(reason)
      },
      log: () => {},
    })
    await watchdog.checkOnce()
    await watchdog.checkOnce()
    watchdog.stop()
    expect(bootouts).toEqual([])
    expect(reasons).toEqual([])
  })

  test("trashed bundle with no valid alternate copy triggers after requiredMisses", async () => {
    const bootouts: string[] = []
    const reasons: string[] = []
    const watchdog = startBundledAppWatchdog({
      platform: "darwin",
      env: { RUDDER_BUNDLED_APP: "1" },
      execPath: TRASH_EXEC,
      label: "com.zysuccess.rudderd.test.trash",
      intervalMs: 60_000,
      requiredMisses: 2,
      pathExists: async () => true,
      findInstalledApps: async () => ["/Users/alice/.Trash/Rudder.app"],
      bootout: async (label) => {
        bootouts.push(label)
      },
      onRemoved: (reason) => {
        reasons.push(reason)
      },
      log: () => {},
    })
    await watchdog.checkOnce()
    expect(reasons).toEqual([])
    await watchdog.checkOnce()
    expect(bootouts).toEqual(["com.zysuccess.rudderd.test.trash"])
    expect(reasons).toEqual(["app-removed"])
  })

  test("stop cancels checks and prevents firing", async () => {
    let calls = 0
    const watchdog = startBundledAppWatchdog({
      platform: "darwin",
      env: { RUDDER_BUNDLED_APP: "1" },
      execPath: APP_EXEC,
      label: "com.zysuccess.rudderd.test",
      intervalMs: 20,
      requiredMisses: 1,
      pathExists: async () => {
        calls += 1
        return false
      },
      findInstalledApps: async () => [],
      bootout: async () => {},
      onRemoved: () => {
        throw new Error("should not fire after stop")
      },
      log: () => {},
    })
    watchdog.stop()
    await watchdog.checkOnce()
    await Bun.sleep(60)
    expect(calls).toBe(0)
  })
})
