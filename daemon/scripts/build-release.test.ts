import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"

import { tmpdir } from "node:os"
import { join } from "node:path"

const dist = "/tmp/rudder-connect-rudderd-build"

test("releaseScriptsParse", () => {
  for (const script of ["build-release.sh", "build-windows.sh", "release-jobs.sh"]) {
    expect(Bun.spawnSync(["sh", "-n", `scripts/${script}`]).exitCode).toBe(0)
  }
})

// A real build downloads Bun's Linux runtimes and is slow, so it only runs on request.
test.if(process.env.RUDDER_BUILD_TEST === "1")(
  "linuxBuildsAreElfForTheirArchitecture",
  async () => {
    rmSync(dist, { recursive: true, force: true })
    try {
      const env: Record<string, string> = { ...(process.env as Record<string, string>) }
      delete env.RUDDER_SIGN_IDENTITY
      env.RUDDER_PLATFORMS = "linux"
      env.RUDDER_DIST = dist
      const run = Bun.spawnSync(["sh", "scripts/build-release.sh"], { env, stderr: "pipe", stdout: "pipe" })
      expect(run.exitCode, run.stderr.toString()).toBe(0)
      const out = run.stdout.toString()
      const version = /^rudder (\S+)$/m.exec(out)?.[1]
      expect(version).toBeTruthy()
      for (const [arch, machine] of [
        ["x64", 0x3e],
        ["arm64", 0xb7],
      ] as const) {
        const name = `rudder-${version}-linux-${arch}`
        const head = new Uint8Array(await Bun.file(`${dist}/${name}/libexec/rudder-runtime`).slice(0, 20).arrayBuffer())
        expect([...head.slice(0, 4)]).toEqual([0x7f, 0x45, 0x4c, 0x46])
        expect(head[18] | (head[19] << 8)).toBe(machine)
        const tarball = `${dist}/${name}.tar.gz`
        expect(existsSync(tarball)).toBe(true)
        const listing = Bun.spawnSync(["tar", "-tzf", tarball]).stdout.toString()
        expect(listing).toMatch(/^bin\/rudder$/m)
        expect(listing).toMatch(/^libexec\/rudder-runtime$/m)
        expect(listing).toMatch(/^libexec\/rudder-runtime\.version$/m)
        expect(listing).toContain("THIRD_PARTY_NOTICES/")
        expect(out).toContain(`${name}.tar.gz`)
      }
    } finally {
      rmSync(dist, { recursive: true, force: true })
    }
  },
  600_000,
)

function withReleaseFixture(
  env: Record<string, string>,
  verify: (result: { code: number; output: string; commands: string; outputDir: string }) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "rudder-release-test-"))
  try {
    const outputDir = join(root, "dist")
    mkdirSync(outputDir)
    writeFileSync(join(outputDir, "sentinel"), "keep")
    for (const [command, body] of Object.entries({
      bun: [
        'case "$1" in',
        '  --version) cat ../packaging/notices/BUN_VERSION ;;',
        '  run) echo "rudder 1.2.3" ;;',
        '  build) for last do :; done; printf "#!/bin/sh\\necho rudder 1.2.3\\n" >"$last"; chmod +x "$last" ;;',
        "esac",
      ].join("\n"),
      python3: [
        'while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; [ "$1" = --target ] && target=$2; shift; done',
        'echo "launcher-build $target" >>"$COMMANDS"',
        'mkdir -p "$(dirname "$out")"',
        'printf "#!/bin/sh\\necho launcher\\n" >"$out"; chmod +x "$out"',
      ].join("\n"),
      codesign: 'echo "codesign $*" >>"$COMMANDS"; echo "Identifier=com.zysuccess.rudder"',
      lipo: 'for last do :; done; if [ "${TEST_BIG_UNIVERSAL:-0}" = "1" ]; then dd if=/dev/zero of="$last" bs=1024 count=2048 2>/dev/null; else cp "$2" "$last"; fi',
      ditto: 'echo "ditto $*" >>"$COMMANDS"; for last do :; done; touch "$last"',
      plutil: String.raw`sed -n 's/.*"'$2'":"\([^"]*\)".*/\1/p' "$4" | grep .`,
      xcrun: [
        'arm=00000000-0000-4000-8000-000000000001',
        'intel=00000000-0000-4000-8000-000000000002',
        'case "$2" in',
        'submit)',
        '  case "$3" in *-arm64-*) arch=arm64; id=$arm ;; *) arch=x64; id=$intel ;; esac',
        '  echo "submit-$arch" >>"$COMMANDS"',
        '  [ "$4" = "--no-wait" ] || exit 82',
        '  [ "${TEST_NOTARY_FAILURE:-}" != "submit" ] || [ "$arch" != "x64" ] || exit 83',
        '  if [ "${TEST_NOTARY_FAILURE:-}" = "missing-id" ] && [ "$arch" = x64 ]; then echo "{}"; exit; fi',
        `  printf '{"id":"%s"}\\n' "$id" ;;`,
        'wait)',
        '  echo "wait-$3" >>"$COMMANDS"',
        '  [ "$4 $5" = "--timeout 20m" ] || exit 84',
        '  status=Accepted',
        '  if [ "$3" = "$arm" ]; then',
        '    case "${TEST_NOTARY_FAILURE:-}" in timeout) exit 85 ;; invalid) status=Invalid ;; esac',
        '  fi',
        `  printf '{"id":"%s","status":"%s"}\\n' "$3" "$status" ;;`,
        'esac',
      ].join("\n"),
      tar: [
        'case "$2" in *-arm64.tar.gz) arch=arm64; other=x64 ;; *) arch=x64; other=arm64 ;; esac',
        'echo "start-$arch" >>"$COMMANDS"',
        'touch "$COMMANDS.$arch"',
        'if [ "${TEST_ARCH_BARRIER:-0}" = 1 ]; then',
        '  count=0; while [ ! -f "$COMMANDS.$other" ] && [ "$count" -lt 30 ]; do sleep 0.02; count=$((count+1)); done',
        'fi',
        'echo "end-$arch" >>"$COMMANDS"',
        '[ "${TEST_ARCH_FAIL:-}" != "$arch" ] || exit 27',
        '/usr/bin/tar "$@"',
      ].join("\n"),
    })) {
      writeFileSync(join(root, command), `#!/bin/sh\necho ${command} >>"$COMMANDS"\n${body}\n`, { mode: 0o755 })
    }
    const commands = join(root, "commands")
    writeFileSync(commands, "")
    const { exitCode, stdout, stderr } = Bun.spawnSync(["sh", "scripts/build-release.sh"], {
      env: { PATH: `${root}:/usr/bin:/bin`, COMMANDS: commands,
        RUDDER_PLATFORMS: "darwin", RUDDER_SIGN_IDENTITY: "-", RUDDER_DIST: outputDir, ...env },
    })
    verify({ code: exitCode, output: stdout.toString() + stderr.toString(),
      commands: readFileSync(commands, "utf8"), outputDir })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("universalOnlySkipsStandaloneArchives", () => {
  withReleaseFixture({ RUDDER_UNIVERSAL: "1", RUDDER_UNIVERSAL_ONLY: "1" }, ({ code, output, commands, outputDir }) => {
    expect(code, output).toBe(0)
    expect(commands).not.toContain("tar")
    expect(existsSync(join(outputDir, "rudder-1.2.3-darwin-universal/rudder"))).toBe(true)
  })
})

test("universalOnlyRejectsNotarization", () => {
  withReleaseFixture({ RUDDER_UNIVERSAL: "1", RUDDER_UNIVERSAL_ONLY: "1", RUDDER_NOTARIZE: "1" }, ({ code, output, outputDir }) => {
    expect(code).not.toBe(0)
    expect(output).toContain("RUDDER_UNIVERSAL_ONLY")
    expect(existsSync(join(outputDir, "sentinel"))).toBe(true)
  })
})


test("archJobsRespectLimitAndAwaitFailedWorkers", () => {
  withReleaseFixture({ RUDDER_CLI_ARCH_JOBS: "1" }, ({ code, output, commands }) => {
    expect(code, output).toBe(0)
    expect(commands.match(/(?:start|end)-(?:arm64|x64)/g)).toEqual(["start-arm64", "end-arm64", "start-x64", "end-x64"])
  })
  withReleaseFixture({ RUDDER_CLI_ARCH_JOBS: "2", TEST_ARCH_BARRIER: "1", TEST_ARCH_FAIL: "x64" },
    ({ code, commands }) => {
      expect(code).toBe(27)
      const events = commands.match(/(?:start|end)-(?:arm64|x64)/g) ?? []
      expect(events.slice(0, 2).sort()).toEqual(["start-arm64", "start-x64"])
      expect(events.slice(2).sort()).toEqual(["end-arm64", "end-x64"])
    })
})

test("archiveMembershipAndNamesStayStable", () => {
  withReleaseFixture({}, ({ code, output, outputDir }) => {
    expect(code, output).toBe(0)
    for (const arch of ["arm64", "x64"]) {
      const name = `rudder-1.2.3-darwin-${arch}.tar.gz`
      expect(output).toContain(name)
      const members = Bun.spawnSync(["tar", "-tzf", join(outputDir, name)]).stdout.toString()
      expect(members).toMatch(/^bin\/rudder$/m)
      expect(members).toMatch(/^libexec\/rudder-runtime$/m)
      expect(members).toMatch(/^libexec\/rudder-runtime\.version$/m)
      expect(members).toContain("THIRD_PARTY_NOTICES/BUN-LICENSE.md")
    }
  })
})

test("darwin archive lists bin/rudder, libexec/rudder-runtime and its version file", () => {
  withReleaseFixture({}, ({ code, output, commands, outputDir }) => {
    expect(code, output).toBe(0)
    expect(commands).toContain("launcher-build aarch64-apple-darwin")
    expect(commands).toContain("launcher-build x86_64-apple-darwin")
    for (const arch of ["arm64", "x64"]) {
      const stage = join(outputDir, `rudder-1.2.3-darwin-${arch}`)
      expect(readFileSync(join(stage, "libexec/rudder-runtime.version"), "utf8")).toBe("1.2.3\n")
      // both Mach-O files are signed
      expect(commands).toContain(`codesign --force --sign - --identifier com.zysuccess.rudder ${stage}/bin/rudder`)
      expect(commands).toContain(`codesign --force --sign - --identifier com.zysuccess.rudder ${stage}/libexec/rudder-runtime`)
      const members = Bun.spawnSync(["tar", "-tzf", `${stage}.tar.gz`]).stdout.toString()
      expect(members).not.toMatch(/^rudder$/m)
    }
  })
})

test("skipLauncherDropsTheLauncherFromTheArchive", () => {
  withReleaseFixture({ RUDDER_SKIP_LAUNCHER: "1" }, ({ code, output, commands, outputDir }) => {
    expect(code, output).toBe(0)
    expect(commands).not.toContain("launcher-build")
    const members = Bun.spawnSync(["tar", "-tzf", join(outputDir, "rudder-1.2.3-darwin-arm64.tar.gz")]).stdout.toString()
    expect(members).not.toMatch(/^bin\/rudder$/m)
    expect(members).toMatch(/^libexec\/rudder-runtime$/m)
  })
})

const notaryFixture = { RUDDER_NOTARIZE: "1", RUDDER_NOTARY_PROFILE: "fixture" }

test("notarySubmitsBothBeforeEitherWaits", () => {
  withReleaseFixture(notaryFixture, ({ code, output, commands, outputDir }) => {
    expect(code, output).toBe(0)
    const events = commands.trim().split("\n").filter((line) => /^(submit|wait)-/.test(line))
    expect(events.slice(0, 2)).toEqual(["submit-arm64", "submit-x64"])
    expect(events.slice(2).sort()).toEqual([
      "wait-00000000-0000-4000-8000-000000000001",
      "wait-00000000-0000-4000-8000-000000000002",
    ])
    for (const arch of ["arm64", "x64"]) {
      expect(JSON.parse(readFileSync(join(outputDir, `rudder-1.2.3-darwin-${arch}-notary.json`), "utf8")).status).toBe("Accepted")
    }
  })
})

test("notaryFailureRetainsSubmittedIDsAndRejectsTarget", () => {
  for (const [failure, diagnostic] of [
    ["submit", "submission failed"], ["missing-id", "submission ID"], ["invalid", "Invalid"], ["timeout", "wait failed"],
  ] as const) {
    withReleaseFixture({ ...notaryFixture, TEST_NOTARY_FAILURE: failure }, ({ code, output, commands, outputDir }) => {
      expect(code).not.toBe(0)
      expect(output).toContain(diagnostic)
      expect(output).toContain("00000000-0000-4000-8000-000000000001")
      expect(commands.match(/^submit-arm64$/gm)).toHaveLength(1)
      expect(commands.match(/^submit-x64$/gm)).toHaveLength(1)
      for (const arch of ["arm64", "x64"]) {
        expect(existsSync(join(outputDir, `rudder-1.2.3-darwin-${arch}.tar.gz`))).toBe(false)
      }
    })
  }
})

test("rustSidecarIsStagedSignedArchivedAndEnforces2MbBudget", () => {
  const sidecarDir = mkdtempSync(join(tmpdir(), "rudder-sidecar-test-"))
  try {
    for (const arch of ["arm64", "x64"]) {
      const dir = join(sidecarDir, `darwin-${arch}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "librudder_daemon_ffi.dylib"), Buffer.alloc(1024, 1))
    }
    withReleaseFixture(
      { RUDDER_INCLUDE_RUST_SIDECAR: "1", RUDDER_RUST_SIDECAR_DIR: sidecarDir, RUDDER_NOTARIZE: "1", RUDDER_NOTARY_PROFILE: "fixture" },
      ({ code, output, commands, outputDir }) => {
        expect(code, output).toBe(0)
        expect(commands).toContain("-notarize ")
        const dylibSignLines = commands.split("\n").filter((line) => line.includes("codesign ") && line.includes("librudder_daemon_ffi.dylib"))
        expect(dylibSignLines.length).toBeGreaterThanOrEqual(2)
        for (const line of dylibSignLines) expect(line).not.toContain("--entitlements")
        for (const arch of ["arm64", "x64"]) {
          const members = Bun.spawnSync(["tar", "-tzf", join(outputDir, `rudder-1.2.3-darwin-${arch}.tar.gz`)]).stdout.toString()
          expect(members).toMatch(/^libexec\/librudder_daemon_ffi\.dylib$/m)
        }
      },
    )

    writeFileSync(join(sidecarDir, "darwin-arm64/librudder_daemon_ffi.dylib"), Buffer.alloc(2 * 1024 * 1024, 2))
    withReleaseFixture(
      { RUDDER_INCLUDE_RUST_SIDECAR: "1", RUDDER_RUST_SIDECAR_DIR: sidecarDir },
      ({ code, output }) => {
        expect(code).not.toBe(0)
        expect(output).toContain("exceeds 2 MB budget")
      },
    )

    // Combined universal sidecar must also honor the < 2 MB budget even when individual slices pass.
    for (const arch of ["arm64", "x64"]) {
      writeFileSync(join(sidecarDir, `darwin-${arch}/librudder_daemon_ffi.dylib`), Buffer.alloc(1_024 * 1024, 1))
    }
    withReleaseFixture(
      {
        RUDDER_INCLUDE_RUST_SIDECAR: "1",
        RUDDER_RUST_SIDECAR_DIR: sidecarDir,
        RUDDER_UNIVERSAL: "1",
        RUDDER_UNIVERSAL_ONLY: "1",
        TEST_BIG_UNIVERSAL: "1",
      },
      ({ code, output }) => {
        expect(code).not.toBe(0)
        expect(output).toContain("universal rust sidecar")
        expect(output).toContain("exceeds 2 MB budget")
      },
    )
  } finally {
    rmSync(sidecarDir, { recursive: true, force: true })
  }
})

function withWindowsFixture(
  unameValue: string,
  extraEnv: Record<string, string>,
  includeZipAndShasum: boolean,
  verify: (result: { code: number; output: string; commands: string; outputDir: string }) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "rudder-win-build-test-"))
  const binDir = join(root, "bin")
  const outputDir = join(root, "dist")
  const commands = join(root, "commands")
  mkdirSync(binDir)
  mkdirSync(outputDir)
  writeFileSync(commands, "")
  const realPython = Bun.which("python3")
  if (!realPython) throw new Error("python3 is required for build-windows.sh fixture tests")
  try {
    const stubs: Record<string, string> = {
      uname: `echo "${unameValue}"`,
      bun: [
        'echo "bun $*" >>"$COMMANDS"',
        'case "$1" in',
        '  run) echo "rudder 1.2.3" ;;',
        '  build) out=""; while [ $# -gt 0 ]; do if [ "$1" = --outfile ]; then out=$2; shift 2; else shift; fi; done; mkdir -p "$(dirname "$out")"; printf "MZfake" >"$out" ;;',
        "esac",
      ].join("\n"),
      python3: [
        'if [ "$1" = "-c" ] && [ "$2" = "import sys" ]; then exit 0; fi',
        'if [ "${1:-}" = "-" ]; then exec "' + realPython + '" "$@"; fi',
        'echo "python $*" >>"$COMMANDS"',
        'out=""; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done',
        'mkdir -p "$(dirname "$out")"; printf "MZlauncher" >"$out"',
      ].join("\n"),
      sha256sum: 'echo "sha256sum $*" >>"$COMMANDS"; for f in "$@"; do echo "deadbeef  $f"; done',
    }
    for (const tool of ["sed", "rm", "mkdir", "cp", "ls", "cat", "dirname"]) {
      const path = Bun.which(tool)
      if (!path) throw new Error(`missing required tool ${tool}`)
      stubs[tool] = `exec "${path}" "$@"`
    }
    if (includeZipAndShasum) {
      for (const tool of ["zip", "shasum"]) {
        const path = Bun.which(tool)
        if (!path) throw new Error(`missing required tool ${tool}`)
        stubs[tool] = `echo "${tool} $*" >>"$COMMANDS"; exec "${path}" "$@"`
      }
    }
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(binDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    }
    const { exitCode, stdout, stderr } = Bun.spawnSync(["/bin/sh", "scripts/build-windows.sh"], {
      env: { PATH: binDir, COMMANDS: commands, RUDDER_DIST: outputDir, RUDDER_CLI_ARCH_JOBS: "1", ...extraEnv },
      stderr: "pipe",
      stdout: "pipe",
    })
    verify({ code: exitCode, output: stdout.toString() + stderr.toString(), commands: readFileSync(commands, "utf8"), outputDir })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("buildWindowsCrossUsesXwinWithoutWindowsMetadata", () => {
  withWindowsFixture("Darwin", {}, true, ({ code, output, commands, outputDir }) => {
    expect(code, output).toBe(0)
    expect(commands).toContain("--xwin --target x86_64-pc-windows-msvc")
    expect(commands).toContain("--xwin --target aarch64-pc-windows-msvc")
    expect(commands).not.toContain("--windows-title")
    expect(commands).toContain("shasum -a 256 ")
    expect(commands).toContain("rudder-1.2.3-windows-x64/rudder.exe")
    expect(existsSync(join(outputDir, "rudder-1.2.3-windows-x64.zip"))).toBe(true)
    expect(existsSync(join(outputDir, "rudder-1.2.3-windows-arm64.zip"))).toBe(true)
  })
})

test("buildWindowsNativeSetsMetadataOmitsXwinAndFallsBackToPythonZipAndSha256sum", () => {
  withWindowsFixture("MINGW64_NT-10.0", { RUDDER_WINDOWS_ARCHS: "x64" }, false, ({ code, output, commands, outputDir }) => {
    expect(code, output).toBe(0)
    expect(commands).toContain("--windows-title Rudder")
    expect(commands).toContain("--windows-version 1.2.3.0")
    expect(commands).not.toContain("--xwin")
    expect(commands).toContain("python ../tools/build_launcher.py build --target x86_64-pc-windows-msvc")
    expect(commands).toContain("sha256sum ")
    expect(commands).toContain("rudder-1.2.3-windows-x64/rudder.exe")
    expect(existsSync(join(outputDir, "rudder-1.2.3-windows-x64.zip"))).toBe(true)
    const listing = Bun.spawnSync(["python3", "-c", "import sys, zipfile; print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
      join(outputDir, "rudder-1.2.3-windows-x64.zip")]).stdout.toString()
    expect(listing).toContain("rudder.exe")
    expect(listing).toContain("runtime/rudder.exe")
    expect(listing).toContain("runtime/version")
    expect(listing).toContain("THIRD_PARTY_NOTICES/")
  })
})
