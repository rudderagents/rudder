// 2026-11-28: records `mimo acp` (OpenCode-based) on DeepSeek's OpenAI-compatible endpoint (owner-approved test key).
// HOME and the XDG dirs are the temp root, so the owner's MiMo config and login are never read. The key is read from the
// environment through the config's `{env:...}` substitution, so it is never written to disk. `permission.bash["*"] = "ask"`
// is the setup the 2026-11-21 acceptance used to get a native approval request.
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acpFreeScenarios, acpPaidScenarios, setElicitation } from "./acp"
import { runRecorder } from "./lib"

const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-flash"
setElicitation(true)

await runRecorder({
  agent: "mimo-code",
  cli: "mimo",
  argv: ["mimo", "acp"],
  scenarios: [...acpFreeScenarios({ session: true, keys: true }), ...acpPaidScenarios()],
  setup: (home) => {
    const config = {
      $schema: "https://mimo.xiaomi.com/mimocode/config.json",
      model: `deepseek/${MODEL}`,
      provider: {
        deepseek: {
          name: "DeepSeek",
          npm: "@ai-sdk/openai-compatible",
          only_configured_models: true,
          models: { [MODEL]: { name: MODEL } },
          options: { baseURL: "https://api.deepseek.com/v1", apiKey: "{env:DEEPSEEK_API_KEY}" },
        },
      },
      permission: { bash: { "*": "ask" } },
    }
    mkdirSync(join(home, ".config", "mimocode"), { recursive: true })
    writeFileSync(join(home, ".config", "mimocode", "mimocode.json"), JSON.stringify(config, null, 2))
    return {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      XDG_CACHE_HOME: join(home, ".cache"),
    }
  },
})
