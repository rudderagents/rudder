import { existsSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"

const rootDir = resolve(import.meta.dir, "..")
const TEST_TIMEOUT_MS = "20000"
const LINUX_BATCH_SIZE = 35
const MACOS_BATCH_SIZE = 12

const MACOS_ONLY_TESTS = new Set([
  "src/cli.test.ts",
  "src/handoff/attach.test.ts",
  "src/launchd.test.ts",
  "src/qr.test.ts",
  "src/rudderd-login.test.ts",
])

const MACOS_DARWIN_BRANCH_TESTS = new Set([
  "scripts/build-release.test.ts",
  "src/binary-frame.test.ts",
  "src/bonjour.test.ts",
  "src/directory-sync.test.ts",
  "src/file-service.test.ts",
  "src/handoff/handoff.test.ts",
  "src/image-preview.test.ts",
  "src/local-live.test.ts",
  "src/native/rust-wire-parity.test.ts",
  "src/perf.test.ts",
  "src/platform/update-channel.test.ts",
  "src/server.test.ts",
  "src/tls.test.ts",
  "src/turn-changes.test.ts",
  "src/update/channels/launcher.test.ts",
  "src/watch/relay-envelope.test.ts",
  "src/watch/thumbs.test.ts",
  "src/watch/watch-http.test.ts",
  "src/workspace.test.ts",
])

const EXTRA_PERF_TESTS = new Set(["src/wave3-perf.test.ts", "src/relay-perf-budget.test.ts"])

function isPerfTest(relPath: string): boolean {
  return relPath.endsWith(".perf.test.ts") || EXTRA_PERF_TESTS.has(relPath)
}

function discoverTests(dirName: string): string[] {
  const results: string[] = []
  const walk = (absDir: string, relPrefix: string) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const absPath = join(absDir, entry.name)
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue
        walk(absPath, relPath)
      } else if (entry.name.endsWith(".test.ts")) {
        results.push(relPath)
      }
    }
  }
  walk(join(rootDir, dirName), dirName)
  return results
}

function runCommand(label: string, args: string[], failures?: string[]): void {
  console.log(`\n==> ${label}`)
  const result = Bun.spawnSync(args, {
    cwd: rootDir,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
  if (result.exitCode !== 0) {
    console.error(`ci-test: "${label}" failed with exit code ${result.exitCode}`)
    if (failures) {
      failures.push(`${label} (exit ${result.exitCode})`)
      return
    }
    process.exit(result.exitCode || 1)
  }
}

function runBatches(label: string, files: string[], batchSize: number, failures: string[]): void {
  const totalBatches = Math.ceil(files.length / batchSize)
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize)
    const index = Math.floor(i / batchSize) + 1
    runCommand(
      `${label} batch ${index}/${totalBatches} (${batch.length} files)`,
      ["bun", "test", "--timeout", TEST_TIMEOUT_MS, ...batch],
      failures,
    )
  }
}

function validateKnownPaths(): void {
  const missing: string[] = []
  for (const relPath of [...MACOS_ONLY_TESTS, ...MACOS_DARWIN_BRANCH_TESTS]) {
    if (!existsSync(join(rootDir, relPath))) missing.push(relPath)
  }
  if (missing.length > 0) {
    console.error(`ci-test: missing listed test files:\n${missing.map((p) => `  - ${p}`).join("\n")}`)
    process.exit(1)
  }
}

const suiteArg = process.argv.find((arg) => arg.startsWith("--suite="))
const suite = suiteArg?.slice("--suite=".length)
if (suite !== "linux" && suite !== "macos") {
  console.error("usage: bun run scripts/ci-test.ts --suite=<linux|macos>")
  process.exit(2)
}

validateKnownPaths()

const allTests = [...discoverTests("src"), ...discoverTests("scripts")].sort()
const perfTests = allTests.filter(isPerfTest)
const failures: string[] = []

if (suite === "linux") {
  runCommand("typecheck", ["bun", "run", "typecheck"])
  runCommand("lint", ["bun", "run", "lint"])
  const linuxTests = allTests.filter((relPath) => !MACOS_ONLY_TESTS.has(relPath) && !isPerfTest(relPath))
  console.log(`ci-test (linux): ${linuxTests.length} standard files + ${perfTests.length} isolated perf files`)
  runBatches("linux", linuxTests, LINUX_BATCH_SIZE, failures)
  for (const perfFile of perfTests) {
    runCommand(`perf (isolated) ${perfFile}`, ["bun", "test", "--timeout", TEST_TIMEOUT_MS, perfFile], failures)
  }
} else {
  const macTests = [...new Set([...MACOS_ONLY_TESTS, ...MACOS_DARWIN_BRANCH_TESTS])]
    .filter((relPath) => !isPerfTest(relPath))
    .sort()
  console.log(`ci-test (macos): ${macTests.length} macOS/Darwin files (perf benchmarks run on linux)`)
  runBatches("macos", macTests, MACOS_BATCH_SIZE, failures)
}

if (failures.length > 0) {
  console.error(`\nci-test: ${failures.length} step(s) failed:\n${failures.map((item) => `  - ${item}`).join("\n")}`)
  process.exit(1)
}
