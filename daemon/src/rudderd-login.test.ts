import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, copyFileSync, existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const script = resolve(import.meta.dir, "../../packaging/macos/rudderd-login.sh")
const dirs: string[] = []
const leftoverBaseline = new Set(readdirSync(tmpdir()))

afterEach(() => {
  for (const name of readdirSync(tmpdir())) if (/^rudderd-(env|err)\./.test(name) && !leftoverBaseline.has(name)) rmSync(join(tmpdir(), name), { force: true })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A bundle-like dir holding the real wrapper plus a fake rudderd that reports what it saw. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rudderd-login-"))
  dirs.push(root)
  const macos = join(root, "MacOS")
  const home = join(root, "home")
  mkdirSync(macos)
  mkdirSync(home)
  copyFileSync(script, join(macos, "rudderd-login"))
  chmodSync(join(macos, "rudderd-login"), 0o755)
  writeFileSync(
    join(macos, "rudderd"),
    [
      "#!/bin/sh",
      'echo "daemon argc=$# home=$' + '{RUDDER_HOME-} port=$' + '{RUDDER_PORT-} label=$' + '{RUDDER_LAUNCHD_LABEL-}"',
      "env",
      "",
    ].join("\n"),
  )
  chmodSync(join(macos, "rudderd"), 0o755)
  return { macos, home }
}

/**
 * A login shell. Every `-lic` command string runs as written after `rc` (the user's startup files) and the run is
 * counted in `$HOME/shell-runs`.
 */
function fakeShell(dir: string, name: string, rc = "") {
  const path = join(dir, name)
  writeFileSync(path, ["#!/bin/sh", 'echo run >>"$HOME/shell-runs"', rc, 'exec /bin/sh -c "$2"', ""].join("\n"))
  chmodSync(path, 0o755)
  return path
}

function run(macos: string, home: string, env: Record<string, string>) {
  const result = Bun.spawnSync([join(macos, "rudderd-login")], {
    env: { PATH: "/usr/bin:/bin", HOME: home, ...env },
  })
  const log = (label = "com.zysuccess.rudderd") => {
    const file = join(home, "Library/Logs/Rudder", `${label}.out.log`)
    return readFileSync(file, "utf8")
  }
  const errors = (label = "com.zysuccess.rudderd") => readFileSync(join(home, "Library/Logs/Rudder", `${label}.err.log`), "utf8")
  return { exitCode: result.exitCode, log, errors }
}

describe("rudderd-login.sh", () => {
  test("wrapperRunsTheDaemonWithTheLoginShellsEnvironment", () => {
    for (const name of ["zsh", "fish"]) {
      const { macos, home } = fixture()
      const shell = fakeShell(macos, name)
      const { exitCode, log } = run(macos, home, { SHELL: shell })
      expect(exitCode).toBe(0)
      const out = log()
      expect(out).toContain("daemon argc=0")
      expect(out).toContain("PATH=")
    }
  })

  test("theLoginShellRunsOnce", () => {
    const { macos, home } = fixture()
    const shell = fakeShell(macos, "zsh")
    run(macos, home, { SHELL: shell })
    expect(readFileSync(join(home, "shell-runs"), "utf8").trim().split("\n")).toHaveLength(1)
  })

  test("theDaemonGetsTheLoginShellsExports", () => {
    const { macos, home } = fixture()
    const shell = fakeShell(macos, "zsh", "export FOO=bar")
    const { log } = run(macos, home, { SHELL: shell })
    expect(log()).toContain("FOO=bar")
  })

  test("exportsReachBunWhichAndBunSpawnAndStayInert", () => {
    const { macos, home } = fixture()
    const tools = join(macos, "tools")
    mkdirSync(tools)
    writeFileSync(join(tools, "faketool"), "#!/bin/sh\n")
    chmodSync(join(tools, "faketool"), 0o755)
    const check = [
      'if (!Bun.which("faketool")) throw new Error("which")',
      'const c = Bun.spawnSync(["/bin/sh", "-c", "printf %s \\"$AWK\\""])',
      'if (c.stdout.toString() !== "a\\nb \\x27q\\x27 \\"d\\" $(touch pwned)") throw new Error("child " + c.stdout)',
      'if (process.env.RUDDER_HOME !== "/keep") throw new Error("home")',
      'console.log("bun-ok")',
    ].join(";")
    writeFileSync(join(macos, "rudderd"), `#!/bin/sh\nexec ${process.execPath} -e '${check}'\n`)
    chmodSync(join(macos, "rudderd"), 0o755)
    const rc = `export PATH="${tools}:$PATH" RUDDER_HOME=/evil; AWK=$(printf "a\\nb 'q' \\"d\\" \\$(touch pwned)"); export AWK`
    const shell = fakeShell(macos, "zsh", rc)
    const { exitCode, log, errors } = run(macos, home, { SHELL: shell, RUDDER_DEV: "", RUDDER_HOME: "/keep", FAKE_ENV: "UID=1 EUID=1 PPID=1 SHELLOPTS=x BASH_VERSINFO=z" })
    expect(errors()).toBe("")
    expect(exitCode).toBe(0)
    expect(log()).toContain("bun-ok")
    expect(existsSync(join(home, "pwned"))).toBe(false)
  })

  test("aHungProbesChildrenDieWithIt", async () => {
    const { macos, home } = fixture()
    const shell = fakeShell(macos, "zsh", 'sleep 1000 & echo $! >"$HOME/child"; sleep 1000')
    const { errors } = run(macos, home, { SHELL: shell, RUDDER_LOGIN_SHELL_TIMEOUT: "1" })
    expect(errors()).toContain("timed out after 1s")
    const child = Number(readFileSync(join(home, "child"), "utf8").trim())
    await Bun.sleep(300)
    expect(() => process.kill(child, 0)).toThrow()
  })

  test("wrapperFallsBackToTheBareDaemonWhenTheShellIsMissing", () => {
    const { macos, home } = fixture()
    const { exitCode, log } = run(macos, home, { SHELL: "/nonexistent/shell" })
    expect(exitCode).toBe(0)
    expect(log()).toContain("daemon argc=0")
  })

  test("wrapperFallsBackWhenTheShellFails", () => {
    const { macos, home } = fixture()
    const shell = fakeShell(macos, "zsh", 'echo "zsh: command not found: compinit" >&2; exit 1')
    const { exitCode, log, errors } = run(macos, home, { SHELL: shell })
    expect(exitCode).toBe(0)
    expect(log()).toContain("daemon argc=0")
    expect(log()).not.toContain("FOO=")
    expect(errors()).toContain("could not read PATH from the login shell")
    expect(errors()).toContain("exit 1")
  })

  test("wrapperFallsBackWhenTheShellHangs", () => {
    const { macos, home } = fixture()
    const shell = fakeShell(macos, "zsh", "sleep 30")
    const started = Date.now()
    const { exitCode, log, errors } = run(macos, home, { SHELL: shell, RUDDER_LOGIN_SHELL_TIMEOUT: "1" })
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(exitCode).toBe(0)
    expect(log()).toContain("daemon argc=0")
    expect(errors()).toContain("timed out after 1s")
  })

  test("fallbackPathKeepsTheUsualToolDirectories", () => {
    const { macos, home } = fixture()
    const shell = fakeShell(macos, "zsh", "exit 1")
    const { errors } = run(macos, home, { SHELL: shell })
    expect(errors()).toContain(`PATH=/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:${home}/.local/bin:${home}/.bun/bin`)
  })

  test("aBadTimeoutFallsBackToTheDefaultInsteadOfFailing", () => {
    const { macos, home } = fixture()
    const shell = fakeShell(macos, "zsh")
    const { exitCode, log } = run(macos, home, { SHELL: shell, RUDDER_LOGIN_SHELL_TIMEOUT: "1.5s" })
    expect(exitCode).toBe(0)
    expect(log()).toContain("daemon argc=0")
  })

  test("aTimeoutWithALeadingZeroIsReadAsDecimal", () => {
    for (const value of ["08", "010", "000"]) {
      const { macos, home } = fixture()
      const shell = fakeShell(macos, "zsh")
      const { exitCode, log } = run(macos, home, { SHELL: shell, RUDDER_LOGIN_SHELL_TIMEOUT: value })
      expect(exitCode).toBe(0)
      expect(log()).toContain("daemon argc=0")
    }
  })

  test("devBuildMovesHomeAndPort", () => {
    const { macos, home } = fixture()
    const { log } = run(macos, home, {
      SHELL: "/nonexistent/shell",
      RUDDER_DEV: "1",
      RUDDER_LAUNCHD_LABEL: "com.zysuccess.rudderd.dev",
    })
    const out = log("com.zysuccess.rudderd.dev")
    const home_ = /home=(.*) port=/.exec(out)?.[1] ?? ""
    expect(home_.endsWith("/Rudder-Dev")).toBe(true)
    expect(out).toContain("port=7759")
  })

  test("releaseKeepsDaemonDefaultsAndLogsUnderTheLabel", () => {
    const { macos, home } = fixture()
    const { log } = run(macos, home, { SHELL: "/nonexistent/shell" })
    expect(log()).toContain("home= port= ")
  })

  test("refusesToRunFromTrashAndCallsBootout", () => {
    const root = mkdtempSync(join(tmpdir(), "rudderd-trash-"))
    dirs.push(root)
    const macos = join(root, ".Trash", "Rudder.app", "Contents", "MacOS")
    const home = join(root, "home")
    mkdirSync(macos, { recursive: true })
    mkdirSync(home, { recursive: true })
    copyFileSync(script, join(macos, "rudderd-login"))
    chmodSync(join(macos, "rudderd-login"), 0o755)
    const ranMarker = join(home, "daemon-ran")
    writeFileSync(join(macos, "rudderd"), `#!/bin/sh\necho ran >"${ranMarker}"\n`)
    chmodSync(join(macos, "rudderd"), 0o755)
    const launchctlLog = join(home, "launchctl.log")
    const fakeLaunchctl = join(root, "fake-launchctl")
    writeFileSync(fakeLaunchctl, `#!/bin/sh\necho "$@" >>"${launchctlLog}"\n`)
    chmodSync(fakeLaunchctl, 0o755)
    const label = "com.zysuccess.rudderd.test.trash"
    const logDir = join(home, "Library/Logs/Rudder")
    const result = Bun.spawnSync([join(macos, "rudderd-login")], {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        SHELL: "/nonexistent/shell",
        RUDDER_LAUNCHD_LABEL: label,
        RUDDER_LAUNCHCTL: fakeLaunchctl,
      },
    })
    expect(result.exitCode).toBe(0)
    expect(existsSync(ranMarker)).toBe(false)
    expect(existsSync(logDir)).toBe(false)
    const uid = process.getuid?.()
    expect(readFileSync(launchctlLog, "utf8").trim()).toBe(`bootout gui/${uid}/${label}`)

    // When log dir already exists, record why launch was refused.
    mkdirSync(logDir, { recursive: true })
    const { exitCode, errors } = run(macos, home, {
      SHELL: "/nonexistent/shell",
      RUDDER_LAUNCHD_LABEL: label,
      RUDDER_LAUNCHCTL: fakeLaunchctl,
    })
    expect(exitCode).toBe(0)
    expect(existsSync(ranMarker)).toBe(false)
    expect(errors(label)).toContain("refusing to run from Trash")
  })

  test("loginShellCannotOverrideBundledAppFlag", () => {
    const { macos, home } = fixture()
    const shell = fakeShell(macos, "zsh", "export RUDDER_BUNDLED_APP=0 RUDDER_LAUNCHCTL=/tmp/evil")
    const { exitCode, log } = run(macos, home, {
      SHELL: shell,
      RUDDER_BUNDLED_APP: "1",
      RUDDER_LAUNCHCTL: "/bin/true",
    })
    expect(exitCode).toBe(0)
    const out = log()
    expect(out).toContain("RUDDER_BUNDLED_APP=1")
    expect(out).toContain("RUDDER_LAUNCHCTL=/bin/true")
  })
})

describe("launch agent plists", () => {
  const read = (name: string) =>
    JSON.parse(Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", resolve(import.meta.dir, "../../packaging/macos", name)]).stdout.toString())
  const shared = { BundleProgram: "Contents/MacOS/rudderd-login", RunAtLoad: true, KeepAlive: true, ThrottleInterval: 10 }

  test("releasePlistMatchesTheFixedKeys", () => {
    expect(read("com.zysuccess.rudderd.plist")).toEqual({
      Label: "com.zysuccess.rudderd",
      ...shared,
      EnvironmentVariables: { RUDDER_LAUNCHD_LABEL: "com.zysuccess.rudderd", RUDDER_BUNDLED_APP: "1" },
    })
  })

  test("debugPlistUsesTheDevLabel", () => {
    expect(read("com.zysuccess.rudderd.dev.plist")).toEqual({
      Label: "com.zysuccess.rudderd.dev",
      ...shared,
      EnvironmentVariables: { RUDDER_LAUNCHD_LABEL: "com.zysuccess.rudderd.dev", RUDDER_DEV: "1", RUDDER_BUNDLED_APP: "1" },
    })
  })
})

const EMBED_SCRIPT = resolve(import.meta.dir, "../../apps/apple/scripts/embed-rudderd.sh")

describe.skipIf(!existsSync(EMBED_SCRIPT))("embed-rudderd.sh build plan", () => {
  const plan = (configuration: string, identity = "", platform = "-maccatalyst") => {
    const out = Bun.spawnSync([EMBED_SCRIPT], {
      env: {
        PATH: "/usr/bin:/bin",
        EFFECTIVE_PLATFORM_NAME: platform,
        CONFIGURATION: configuration,
        EXPANDED_CODE_SIGN_IDENTITY: identity,
        RUDDER_EMBED_PLAN_ONLY: "1",
      },
    })
      .stdout.toString()
      .trim()
    return Object.fromEntries(out.split("\n").filter(Boolean).map((line) => line.split("=")))
  }

  test("onlyReleaseGetsTheProductionAgentAndAFreshUniversalBuild", () => {
    expect(plan("Release")).toMatchObject({ plist: "com.zysuccess.rudderd.plist", rebuild_universal: "1" })
    for (const configuration of ["Debug", "Perf"]) {
      expect(plan(configuration)).toMatchObject({ plist: "com.zysuccess.rudderd.dev.plist", rebuild_universal: "0" })
    }
  })

  test("timestampOnlyForReleaseSignedWithARealIdentity", () => {
    expect(plan("Release", "Developer ID Application: Example (TEAM)").timestamp).toBe("1")
    expect(plan("Release", "-").timestamp).toBe("0")
    expect(plan("Release", "").timestamp).toBe("0")
    expect(plan("Debug", "Apple Development: Example (TEAM)").timestamp).toBe("0")
    expect(plan("Perf", "Apple Development: Example (TEAM)").timestamp).toBe("0")
  })

  test("iosBuildsEmbedNothing", () => {
    expect(plan("Release", "", "-iphonesimulator")).toEqual({})
  })
})

test.skipIf(!existsSync(EMBED_SCRIPT))("macReleaseRequestsUniversalOnly", async () => {
  const embed = await Bun.file(EMBED_SCRIPT).text()
  expect(embed).toMatch(/RUDDER_UNIVERSAL=1 RUDDER_UNIVERSAL_ONLY=1 .*scripts\/build-release.sh/)
})
