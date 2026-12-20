// Permission-mode lists each agent advertises. Labels and descriptions are Rudder's English
// fallback copy; the app localizes the ids it knows and shows these for the rest.
import type { PermissionModeInfo, PermissionOption, RudderPermissionMode } from "./types"

// Claude Code 2.1.309 `--permission-mode` choices. "manual" is the CLI's name for "default" (Rudder's "ask").
const NATIVE_MODE: PermissionModeInfo = {
  id: "native", native: "CLI configuration", label: "Follow CLI",
  description: "Uses the CLI's configured permissions, which may allow all tools. Applies from the next message.",
  risk: "danger", restart: true,
}

export const CLAUDE_MODES: PermissionModeInfo[] = [
  NATIVE_MODE,
  {
    id: "ask",
    native: "manual",
    label: "Always ask",
    description: "Asks before editing files or running commands, for each tool the first time it is used",
    risk: "normal",
  },
  {
    id: "acceptEdits",
    native: "acceptEdits",
    label: "Accept edits",
    description: "Edits files and runs mkdir / mv and the like in the working directory without asking; other commands still ask",
    risk: "normal",
  },
  { id: "plan", native: "plan", label: "Plan only", description: "Reads only and shows you a plan; changes nothing until you approve it", risk: "normal" },
  {
    id: "auto",
    native: "auto",
    label: "Auto",
    description: "A background classifier reviews each command and network request and runs what it judges safe",
    risk: "caution",
  },
  {
    id: "dontAsk",
    native: "dontAsk",
    label: "Don't ask",
    description: "Anything that needs approval is denied; only reads and pre-approved tools run, so the phone gets no approvals",
    risk: "caution",
  },
  {
    id: "bypassPermissions",
    native: "bypassPermissions",
    label: "Bypass permissions",
    description: "Skips every check and runs everything. Only for isolated containers or VMs without network access",
    risk: "danger",
    // Claude cannot enter it mid-session; the process is relaunched with the flag.
    restart: true,
  },
]

// Codex approvalPolicy × sandbox presets (codex.ts CODEX_PERMISSIONS).
export const CODEX_MODES: PermissionModeInfo[] = [
  NATIVE_MODE,
  { id: "ask", native: "untrusted · workspace-write", label: "Always ask", description: "Asks before any command that is not trusted", risk: "normal" },
  {
    id: "acceptEdits",
    native: "on-request · workspace-write",
    label: "Workspace auto",
    description: "Edits and commands inside the workspace run without asking; asks before going outside it",
    risk: "normal",
  },
  { id: "plan", native: "untrusted · read-only", label: "Plan", description: "Uses Codex native Plan mode to examine the task and propose a plan without changing files", risk: "normal" },
  {
    id: "fullAccess",
    native: "never · danger-full-access",
    label: "Full access",
    description: "Never asks and has no sandbox: it can change anything on the computer",
    risk: "danger",
  },
]

// ZCode 4.0.0 `submissionModeSchema` (build | edit | plan | yolo | guarded); `auto` is runtime-internal and not submittable.
// Plan is the same native id plus `planEnabled: true` on sendText. `native` is the value sent as `sendText.mode`.
export const ZCODE_MODES: PermissionModeInfo[] = [
  { id: "ask", native: "build", label: "Always ask", description: "Asks before editing files or running commands that need approval", risk: "normal" },
  { id: "acceptEdits", native: "edit", label: "Accept edits", description: "Edits files without asking; other actions still ask", risk: "normal" },
  { id: "plan", native: "plan", label: "Plan only", description: "Reads only and shows you a plan; changes nothing until you approve it", risk: "normal" },
  // zcode-cli docs 05-permissions: ordinary calls run, dangerous commands still ask each time. Not an "ask" mode.
  {
    id: "guarded",
    native: "guarded",
    label: "Guarded",
    labels: { "zh-Hans": "受控执行", en: "Guarded" },
    description: "Most actions run on their own; dangerous commands still ask you each time",
    descriptions: {
      "zh-Hans": "常规操作自动执行，危险命令每次均会询问",
      en: "Most actions run on their own; dangerous commands still ask you each time",
    },
    risk: "caution",
  },
  { id: "bypassPermissions", native: "yolo", label: "Bypass permissions", description: "Runs everything without asking. Use only when you trust this computer and working directory.", risk: "danger" },
]

// opencode 1.x (`opencode serve`): a mode is the session's permission ruleset plus the agent on every prompt
// (`build`, or `plan` for Plan only). `native` is that agent name.
export const OPENCODE_MODES: PermissionModeInfo[] = [
  { id: "ask", native: "build", label: "Always ask", description: "Asks before editing files, running commands or fetching from the web", risk: "normal" },
  { id: "acceptEdits", native: "build", label: "Accept edits", description: "Edits files without asking; commands and web access still ask", risk: "normal" },
  { id: "plan", native: "plan", label: "Plan only", description: "Uses opencode's plan agent: reads and proposes a plan without changing files", risk: "normal" },
  { id: "bypassPermissions", native: "build", label: "Bypass permissions", description: "Runs everything without asking. Use only when you trust this computer and working directory.", risk: "danger" },
]

// pi has no permission modes of its own. "ask" starts it with Rudder's approval extension (pi-approval-extension.ts), so
// edit, write and bash ask first; bypassPermissions starts it without. Switching relaunches pi on the same session file.
export const PI_MODES: PermissionModeInfo[] = [
  { id: "ask", native: "approval extension", label: "Always ask", description: "Asks before editing or writing files and before running commands", risk: "normal", restart: true },
  { id: "bypassPermissions", native: "no extension", label: "Bypass permissions", description: "Runs everything without asking, as pi does on its own", risk: "danger", restart: true },
]

// ACP fallbacks until a live session reports its availableModes.
export const ACP_ASK: PermissionModeInfo = { id: "ask", native: "default", label: "Always ask", description: "Asks before acting", risk: "normal" }
export const ACP_PLAN: PermissionModeInfo = { id: "plan", native: "plan", label: "Plan only", description: "Shows a plan and changes no files", risk: "normal" }
export const ACP_EDIT: PermissionModeInfo = { id: "acceptEdits", native: "auto-edit", label: "Accept edits", description: "Edits files without asking; other actions still ask", risk: "normal" }

// Not "auto": that id is Claude's classifier. This one is Grok's native `auto` (the phone says 自动判断).
// Risky commands still ask; bypassPermissions is the mode that does not.
export const AUTO_APPROVAL_MODE: PermissionModeInfo = {
  id: "autoApproval",
  native: "auto",
  label: "Auto",
  description: "Most actions run on their own; risky commands still ask you",
  risk: "caution",
}

// Grok only accepts this at process start (`grok agent --always-approve stdio`, grok 1.0.70). The phone confirms before entering it.
export const GROK_BYPASS_MODE: PermissionModeInfo = {
  id: "bypassPermissions",
  native: "bypassPermissions",
  label: "Bypass permissions",
  description: "Runs everything without asking. Use only when you trust this computer and working directory.",
  risk: "danger",
  restart: true,
}

// Copilot's `allow_all` config option (1.0.105) in the agent mode: every tool, path and URL request is approved.
export const COPILOT_BYPASS_MODE: PermissionModeInfo = {
  id: "bypassPermissions",
  native: "allow_all",
  label: "Allow all",
  description: "Approves every tool, path and URL request without asking",
  risk: "danger",
}

// An auto-approval agent never offers "ask". Live ACP lists still report default/agent as ask; drop that and lead with this mode.
export function modesForAutoApproval(modes: PermissionModeInfo[]): PermissionModeInfo[] {
  return [AUTO_APPROVAL_MODE, ...modes.filter((mode) => mode.id !== "ask" && mode.id !== "autoApproval")]
}

// Modes known to let the agent act on its own; anything else an agent reports is "normal".
const ACP_CAUTION = new Set(["auto", "yolo"])
// Copilot autopilot "enables allow-all and runs until task completion": as risky as bypassPermissions.
const ACP_DANGER = new Set(["autopilot", "bypasspermissions", "fullaccess"])

export function capabilityModes(modes: PermissionModeInfo[]): { permissionModes: RudderPermissionMode[]; modes: PermissionModeInfo[] } {
  return { permissionModes: modes.map((mode) => mode.id), modes }
}

// Last path segment of an ACP mode id ("https://…/session-modes#agent" → "agent").
export function acpShortId(modeId: string): string {
  return modeId.split("#").pop() ?? modeId
}

// Modes that mean Always ask: the ACP standard "default" / "agent" and goose's "approve".
export const ACP_ASK_IDS = ["default", "agent", "approve"]

// Modes that mean Accept edits: Qwen's "auto-edit", Antigravity's "accept-edits" and the camel / snake spellings other agents use.
export const ACP_EDIT_IDS = ["auto-edit", "acceptEdits", "accept_edits", "accept-edits"]

// An agent's own "ask" that is not an asking mode (Cursor: Q&A, no edits). Renamed so it cannot pass for Rudder's "ask".
export const ACP_ASK_ONLY_ID = "askOnly"

// The ACP standard modes map onto Rudder's shared ids; any other mode keeps the agent's own id.
export function acpRudderMode(modeId: string, askIds: readonly string[] = ACP_ASK_IDS): RudderPermissionMode {
  const short = acpShortId(modeId)
  if (askIds.includes(short)) return "ask"
  if (short === "ask") return ACP_ASK_ONLY_ID
  if (short === "plan") return "plan"
  if (ACP_EDIT_IDS.includes(short)) return "acceptEdits"
  return modeId
}

export type AcpMode = { id: string; name?: string; description?: string }

// Rudder's wording for what a live mode actually does, by the agent's native id, where the agent's own words hide it.
export type ModeNotes = Record<string, Partial<Pick<PermissionModeInfo, "label" | "description" | "risk" | "labels" | "descriptions">>>

// cursor-agent acp (2026.11.22, approvalMode allowlist): `agent` edits files with no session/request_permission.
export const CURSOR_MODE_NOTES = {
  agent: {
    labels: { "zh-Hans": "Agent", en: "Agent" },
    description: "Edits files without asking; asks only before commands outside the CLI allowlist",
    descriptions: {
      "zh-Hans": "自动修改文件；仅在执行白名单外命令前询问",
      en: "Edits files without asking; asks only before commands outside the CLI allowlist",
    },
    risk: "caution",
  },
  ask: {
    labels: { "zh-Hans": "只问答", en: "Ask only" },
    description: "Answers questions only; no edits or commands",
    descriptions: {
      "zh-Hans": "仅回答问题，不修改文件也不执行命令",
      en: "Answers questions only; no edits or commands",
    },
    risk: "normal",
  },
} satisfies ModeNotes
// mcode acp 0.7.9: default wrote a file with no approval card (acceptance R5, 2026-11-28); downloads still ask.
export const MINIMAX_MODE_NOTES = {
  default: {
    labels: { "zh-Hans": "默认策略", en: "Default policy" },
    description: "Follows MiniMax's permission policy: edits files without asking; some commands still ask",
    descriptions: {
      "zh-Hans": "按 MiniMax 权限策略运行：自动修改文件，部分命令仍会询问",
      en: "Follows MiniMax's permission policy: edits files without asking; some commands still ask",
    },
    risk: "caution",
  },
} satisfies ModeNotes
export const MIMO_MODE_NOTES = {
  build: {
    labels: { "zh-Hans": "构建", en: "Build" },
  },
} satisfies ModeNotes

export function withModeNotes(modes: PermissionModeInfo[], notes: ModeNotes | undefined): PermissionModeInfo[] {
  if (!notes) return modes
  return modes.map((mode) => {
    const note = notes[(mode.native ?? mode.id).replace(/^#/, "")]
    return note ? { ...mode, ...note } : mode
  })
}

const SHARED_LABELS: Record<string, string> = { ask: ACP_ASK.label, plan: ACP_PLAN.label, acceptEdits: ACP_EDIT.label }

// "smart_approve" → "Smart approve".
function readable(id: string): string {
  const words = id.replace(/[_-]+/g, " ").trim()
  return words ? words[0]!.toUpperCase() + words.slice(1) : id
}

export function acpModeInfo(modes: AcpMode[], askIds: readonly string[] = ACP_ASK_IDS): PermissionModeInfo[] {
  const seen = new Set<string>()
  const list: PermissionModeInfo[] = []
  for (const mode of modes) {
    const id = acpRudderMode(mode.id, askIds)
    if (seen.has(id)) continue
    seen.add(id)
    const short = acpShortId(mode.id)
    // goose and MiMo name a mode by its id ("approve", "build"). A shared mode then takes Rudder's own words (the phone
    // localizes it); any other gets a readable form of the id.
    const named = Boolean(mode.name) && mode.name !== short && mode.name !== mode.id
    const shared = named ? undefined : SHARED_LABELS[id]
    list.push({
      id,
      // A URL id (Copilot "https://…/session-modes#agent") shows as its fragment, "#agent".
      native: short === mode.id ? short : `#${short}`,
      label: named ? mode.name! : (shared ?? readable(short)),
      ...(mode.description ? { description: mode.description } : {}),
      risk: ACP_DANGER.has(short.toLowerCase()) ? "danger" : ACP_CAUTION.has(short.toLowerCase()) ? "caution" : "normal",
      fromAgent: shared === undefined,
    })
  }
  return list
}

// Grok `_x.ai/exit_plan_mode` outcomes (approved / rejected); anything else means "revise". zcode's ExitPlanMode card
// uses the same two.
export const PLAN_OPTIONS: PermissionOption[] = [
  { id: "approved", label: "Approve plan", kind: "allow_once" },
  { id: "rejected", label: "Keep planning", kind: "reject_once" },
]
