// 2026-11-28: records `gemini --acp` (Gemini CLI 0.71.1), FREE scenarios only. There is no GEMINI_API_KEY, and the owner's
// ~/.gemini login is never used: HOME is a temp root with no credentials, so only the handshake and whatever session/new
// answers without a login are recorded. Paid scenarios are parked for the owner.
import { acpFreeScenarios, setElicitation } from "./acp"
import { runRecorder } from "./lib"

setElicitation(true)

await runRecorder({
  agent: "gemini",
  cli: "gemini",
  argv: ["gemini", "--acp"],
  scenarios: acpFreeScenarios({ session: true, keys: false }),
  setup: (home) => ({ HOME: home, GEMINI_CLI_HOME: home }),
})
