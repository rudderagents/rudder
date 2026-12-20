// 2026-11-28: records `dsh --profile acp` on DeepSeek direct (owner-approved test key, DEEPSEEK_API_KEY).
// HOME is the temp root so dsh keeps config and sessions there. DSH_PERMISSION_MODE=read-only makes writes go
// through the native escalation request, the setup the 2026-11-21 acceptance used.
import { acpFreeScenarios, acpPaidScenarios, setAfterNewSession, setElicitation } from "./acp"
import type { Frame } from "./lib"
import { runRecorder } from "./lib"

setElicitation(true)
// The built-in default `deepseek-v4-flash` is a 404 on api.deepseek.com; the listing there serves `deepseek-flash`.
// Selected the way the daemon does for a model pick: session/set_config_option with the option's own value.
setAfterNewSession(async (session) => {
  const options = (session.created.configOptions as Frame[] | undefined) ?? []
  const model = options.find((option) => option.id === "model")
  const groups = (model?.options as Frame[] | undefined) ?? []
  const wanted = groups.flatMap((group) => (group.options as Frame[] | undefined) ?? []).find((entry) => String(entry.value).includes("deepseek-flash"))
  if (!wanted) throw new Error("dsh listed no deepseek-flash model")
  await session.rpc.request("session/set_config_option", { sessionId: session.sessionId, configId: "model", value: wanted.value }, 30_000)
})

await runRecorder({
  agent: "deepseek-harness",
  cli: "dsh",
  argv: ["dsh", "--profile", "acp"],
  // The key file's DEEPSEEK_BASE_URL (https://api.deepseek.com) makes dsh request a path that 404s; unset, dsh uses its own endpoint.
  keyExports: ["unset DEEPSEEK_BASE_URL DEEPSEEK_MODEL"],
  scenarios: [...acpFreeScenarios({ session: true, keys: true }), ...acpPaidScenarios(new Set(["fork", "set-model"]))],
  setup: (home) => ({ HOME: home, DSH_PERMISSION_MODE: "read-only" }),
})
