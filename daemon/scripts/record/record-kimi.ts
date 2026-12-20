// 2026-11-28: records `kimi acp` (Kimi Code CLI 2.8.1) on DeepSeek's OpenAI-compatible endpoint (owner-approved test key).
// KIMI_CODE_HOME and HOME are temp, so the owner's Kimi login is never read. The key is read from the environment through
// the config's `api_key_env`, so it is never written to disk.
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acpFreeScenarios, acpPaidScenarios, setElicitation } from "./acp"
import { runRecorder } from "./lib"

const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-flash"
setElicitation(true)

await runRecorder({
  agent: "kimi",
  cli: "kimi",
  argv: ["kimi", "acp"],
  scenarios: [...acpFreeScenarios({ session: true, keys: true }), ...acpPaidScenarios()],
  setup: (home) => {
    const codeHome = join(home, "kimi-home")
    mkdirSync(codeHome, { recursive: true })
    const config = [
      `default_model = "${MODEL}"`,
      "",
      "[providers.deepseek-local]",
      'type = "openai"',
      'base_url = "https://api.deepseek.com/v1"',
      'api_key_env = "DEEPSEEK_API_KEY"',
      "",
      `[models.${MODEL}]`,
      'provider = "deepseek-local"',
      `model = "${MODEL}"`,
      "max_context_size = 262144",
      "",
    ].join("\n")
    writeFileSync(join(codeHome, "config.toml"), config)
    return { HOME: home, KIMI_CODE_HOME: codeHome }
  },
})
