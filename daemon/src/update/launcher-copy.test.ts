import { expect, test } from "bun:test"
import { packagedLauncher, refreshLauncherCopy, type LauncherProbeSpawn } from "./launcher-copy"

const COPY = "C:\\Rudder\\bin\\rudder-launcher.exe"
const PKG = "C:\\scoop\\apps\\rudder\\current\\rudder.exe"

function setup(versions: Record<string, string | "fail">, over: { copyFail?: boolean } = {}) {
  const ops: string[] = []
  const spawn: LauncherProbeSpawn = async (argv) => {
    const v = versions[argv[0]!]
    if (v === undefined || v === "fail") return { exitCode: null, stderr: "", timedOut: true }
    return { exitCode: 0, stderr: "", stdout: `${v}\n`, timedOut: false }
  }
  return {
    ops,
    args: {
      copy: COPY,
      packaged: PKG,
      spawn,
      log: (l: string) => ops.push(`log ${l}`),
      rename: async (a: string, b: string) => void ops.push(`rename ${a} ${b}`),
      copyFile: async (a: string, b: string) => {
        if (over.copyFail) throw new Error("EBUSY")
        ops.push(`copy ${a} ${b}`)
      },
    },
  }
}

test("packaged launcher sits one level above the seed runtime", () => {
  expect(packagedLauncher("C:\\Users\\u\\scoop\\apps\\rudder\\current\\runtime\\rudder.exe")).toBe("C:\\Users\\u\\scoop\\apps\\rudder\\current\\rudder.exe")
})

test("refresh renames the running copy to .old and writes the newer packaged launcher", async () => {
  const s = setup({ [COPY]: "0.1.0", [PKG]: "0.2.0" })
  expect(await refreshLauncherCopy(s.args)).toBe("refreshed")
  expect(s.ops.filter((o) => !o.startsWith("log"))).toEqual([`rename ${COPY} ${COPY}.old`, `copy ${PKG} ${COPY}`])
})

test("refresh leaves an equal or newer copy alone", async () => {
  for (const have of ["0.2.0", "0.3.0"]) {
    const s = setup({ [COPY]: have, [PKG]: "0.2.0" })
    expect(await refreshLauncherCopy(s.args)).toBe("fresh")
    expect(s.ops).toEqual([])
  }
})

test("refresh skips when a probe fails", async () => {
  const s = setup({ [COPY]: "0.1.0", [PKG]: "fail" })
  expect(await refreshLauncherCopy(s.args)).toBe("skipped")
  expect(s.ops.filter((o) => !o.startsWith("log"))).toEqual([])
  expect(s.ops.filter((o) => o.startsWith("log"))).toHaveLength(1)
})

test("a failed copy puts the old launcher back", async () => {
  const s = setup({ [COPY]: "0.1.0", [PKG]: "0.2.0" }, { copyFail: true })
  expect(await refreshLauncherCopy(s.args)).toBe("skipped")
  expect(s.ops.filter((o) => o.startsWith("rename"))).toEqual([`rename ${COPY} ${COPY}.old`, `rename ${COPY}.old ${COPY}`])
})
