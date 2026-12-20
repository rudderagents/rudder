// 2026-11-28: records `codebuddy --acp` on DeepSeek's OpenAI-compatible endpoint (owner-approved test key).
// HOME is the temp root, so ~/.codebuddy/models.json there is the only config CodeBuddy reads. (CODEBUDDY_BASE_URL is
// CodeBuddy's own server, not a model endpoint: pointing it at DeepSeek gave 404 / ECONNRESET.)
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acpFreeScenarios, acpPaidScenarios, setElicitation } from "./acp"
import { runRecorder } from "./lib"

const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-flash"
setElicitation(true)

await runRecorder({
  agent: "codebuddy",
  cli: "codebuddy",
  argv: ["codebuddy", "--acp", "--permission-mode", "default"],
  scenarios: [...acpFreeScenarios({ session: true, keys: true }), ...acpPaidScenarios(new Set(["fork"])).map((scenario) =>
      // CODEBUDDY_API_KEY is what the CLI reads, so the wrong key has to land there.
      scenario.name === "auth-error" ? { ...scenario, afterKeys: ["CODEBUDDY_API_KEY=sk-invalid-recording-key-000000", "export CODEBUDDY_API_KEY"] } : scenario,
    ),
  ],
  keyExports: ['export CODEBUDDY_API_KEY="$DEEPSEEK_API_KEY"'],
  setup: (home) => {
    mkdirSync(join(home, ".codebuddy"))
    const model = { id: MODEL, name: "DeepSeek Flash", vendor: "DeepSeek", url: "https://api.deepseek.com/v1/chat/completions", maxInputTokens: 200000, maxOutputTokens: 8192, supportsToolCall: true }
    writeFileSync(join(home, ".codebuddy", "models.json"), JSON.stringify({ models: [model] }, null, 2))
    return { HOME: home, CODEBUDDY_MODEL: MODEL }
  },
})
