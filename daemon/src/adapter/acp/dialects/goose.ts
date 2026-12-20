import { obj, str, type Json } from "../../json"
import type { ToolDiff } from "../../types"
import type { AcpDialect } from "../dialect"

function inputDiffs(native: string, input: Json): ToolDiff[] {
  const path = str(input.path)
  if (!path) return []
  if (native === "write" && typeof input.content === "string") return [{ path, newText: input.content }]
  if (native === "edit" && typeof input.before === "string" && typeof input.after === "string") {
    return [{ path, oldText: input.before, newText: input.after }]
  }
  return []
}

/** goose ACP dialect: `_meta.goose.toolCall.toolName` mapping, `delegate` subagents, and input diffs on write/edit. */
export const gooseDialect: AcpDialect = {
  name: "goose",
  nativeToolKinds: {
    shell: "execute",
    write: "edit",
    edit: "edit",
    read: "read",
  },
  subagentTools: new Set(["delegate"]),
  nativeToolName(meta) {
    return str(obj(obj(meta.goose).toolCall).toolName)
  },
  resolveToolDiffs(raw, native, standardDiffs) {
    return standardDiffs.length ? standardDiffs : inputDiffs(native, obj(raw.rawInput))
  },
}
