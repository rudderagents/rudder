// pi has no native tool approval. In `ask` mode the adapter writes this extension to a temp file and starts
// `pi --mode rpc --extension <file>`; every edit / write / bash call then goes through `ctx.ui.confirm`, which pi's
// RPC mode turns into an `extension_ui_request` (method "confirm") the adapter shows as an approval card. A denial
// returns `{ block: true, reason }`, so pi reports the tool as failed with that reason. `bypassPermissions` launches
// pi without the extension. Tool names are pi's built-ins as recorded (fixtures/pi-rpc/recorded/approval.jsonl).

/**
 * The confirm title ends with this marker and the call's `toolCallId`, so the adapter pairs the card with its tool card
 * exactly and strips the marker before showing the title.
 */
export const PI_CALL_MARKER = " [rudder-call:"

/** pi built-in tools that change files or run commands. Read-only tools (read, grep, find, ls) are never gated. */
export const PI_GATED_TOOLS = ["edit", "write", "bash"] as const

/** Source of the extension file (plain ESM JavaScript: pi loads it without a build step). */
export function piApprovalExtensionSource(): string {
  return `const GATED = new Set(${JSON.stringify(PI_GATED_TOOLS)})
const MARKER = ${JSON.stringify(PI_CALL_MARKER)}

function summary(toolName, input) {
  if (toolName === "bash") {
    const command = String(input?.command ?? "")
    return command.length > 500 ? command.slice(0, 500) + "\u2026" : command
  }
  const path = String(input?.path ?? input?.file_path ?? "")
  return path ? toolName + " " + path : toolName
}

export default function (pi) {
  pi.on("tool_call", async (event, ctx) => {
    if (!GATED.has(event.toolName)) return
    let approved = false
    try {
      const call = typeof event.toolCallId === "string" && event.toolCallId ? MARKER + event.toolCallId + "]" : ""
      approved = (await ctx.ui.confirm("Allow " + event.toolName + "?" + call, summary(event.toolName, event.input))) === true
    } catch {
      // Fail closed. Said once on pi's stderr, without the error or the call's input (they may hold secrets).
      console.warn("rudder approval: the confirm dialog failed; " + event.toolName + " was blocked")
      approved = false
    }
    if (!approved) return { block: true, reason: event.toolName + " was declined in Rudder." }
  })
}
`
}
