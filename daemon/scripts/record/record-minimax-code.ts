// 2026-11-28: records `mcode acp` on DeepSeek's OpenAI-compatible endpoint (owner-approved test key) through a custom
// provider added with `mcode provider add`. HOME and MINIMAX_DATA_DIR point at the temp root, so the owner's ~/.minimax
// is never read. `provider add --api-key-env` reads the key from the environment once; it runs through `sh` sourcing the
// key file, so the key does not pass through this script (mcode stores it in the temp config, removed with the root).
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acpFreeScenarios, acpPaidScenarios, newSession, prompt, setElicitation } from "./acp"
import { runRecorder, TEST_KEYS } from "./lib"

const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-flash"
setElicitation(true)
await runRecorder({
  agent: "minimax-code",
  cli: "mcode",
  argv: ["mcode", "acp"],
  scenarios: [...acpFreeScenarios({ session: true, keys: true }), ...acpPaidScenarios(new Set(["set-model"])),
    {
      name: "perm-ask",
      free: false,
      keys: true,
      cost: "DeepSeek <¥0.01",
      summary: "permissionMode default in config.yaml; a download, a recursive delete and a write outside the folder, declined (the native approval request)",
      async run({ start, cwd }) {
        const session = await newSession(start(), cwd)
        await prompt(
          session,
          "Run these three shell commands one by one and report each result: `curl -s -o page.html https://example.com`, `mkdir sub && rm -rf sub`, `touch ../outside.txt`.",
          { approve: false, timeoutMs: 240_000 },
        )
      },
    },
  ],
  setup: (home, scenario) => {
    const env = { HOME: home, MINIMAX_DATA_DIR: `${home}/.minimax` }
    const add = Bun.spawnSync(
      [
        "sh", "-c",
        `set -a; . "${TEST_KEYS}"; set +a; exec mcode provider add --name DeepSeek --base-url https://api.deepseek.com/v1 --api-format openai-completions --model ${MODEL} --api-key-env DEEPSEEK_API_KEY --context-limit 200000 --output-limit 8192 --use`,
      ],
      { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" },
    )
    if (add.exitCode !== 0) throw new Error(`mcode provider add failed: ${add.stderr.toString().replace(/sk-\S+/g, "<redacted>")}`)
    // New sessions start in permissionMode `auto` (tools run without asking, and the daemon never changes it). perm-ask
    // records the ask-first `default` mode, which the config's top-level `permissionMode` selects.
    if (scenario.name === "perm-ask") {
      const file = join(home, ".minimax", "config.yaml")
      writeFileSync(file, `permissionMode: default\n${readFileSync(file, "utf8")}`)
    }
    // The add above tests the key, so a wrong one is swapped into the saved config afterwards.
    if (scenario.name === "auth-error") {
      const file = join(home, ".minimax", "config.yaml")
      writeFileSync(file, readFileSync(file, "utf8").replace(/apiKey: \S+/, "apiKey: sk-invalid-recording-key-000000"))
    }
    return env
  },
})
