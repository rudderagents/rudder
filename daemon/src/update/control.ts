import type { DaemonDiagnosticLog } from "../diagnostics-log"
import type { UpdateCoordinator } from "./coordinator"
import type { UpdateStatus } from "./types"
import { UPDATE_CONTROL_METHODS } from "../protocol"

export { UPDATE_CONTROL_METHODS }

/** The coordinator surface the control plane may touch. Nothing here takes a version, URL or command. */
export type ControlCoordinator = Pick<UpdateCoordinator, "status" | "checkNow" | "applyNow" | "setAuto" | "cancelManual">

const RATE_WINDOW_MS = 60_000
const LIMITED = new Set(["update.apply", "update.check"])

function fail(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/**
 * Frozen update control plane v0 (spec 5.5), shared by WS `update.*` and HTTP `/v1/update`.
 * It never reads versions, URLs or commands from the caller: the coordinator decides what is installed.
 */
export class UpdateControl {
  private readonly now: () => number
  private readonly lastAt = new Map<string, number>()
  private readonly inFlight = new Set<string>()

  constructor(private readonly opts: { coordinator: ControlCoordinator; log: Pick<DaemonDiagnosticLog, "record">; now?: () => number }) {
    this.now = opts.now ?? Date.now
  }

  async handle(method: string, params: Record<string, unknown>, caller: { deviceId: string; kind: string }): Promise<unknown> {
    try {
      const { result, note } = await this.run(method, params, caller)
      this.opts.log.record("update", "info", `${method} by ${caller.deviceId} -> ${note}`)
      return result
    } catch (error) {
      const code = (error as { code?: unknown }).code
      this.opts.log.record("update", "warn", `${method} by ${caller.deviceId} -> ${typeof code === "string" ? code : "failed"}`)
      throw error
    }
  }

  private async run(method: string, params: Record<string, unknown>, caller: { kind: string }): Promise<{ result: unknown; note: string }> {
    if (!(UPDATE_CONTROL_METHODS as readonly string[]).includes(method)) throw fail("unknown_method", `unknown method ${method}`)
    if (caller.kind === "watch") throw fail("forbidden", "the watch cannot control updates")
    const { coordinator } = this.opts
    if (LIMITED.has(method)) {
      // One accepted call per minute for this computer, whoever asks. A refused apply or a failed check does not use
      // the minute up; a second call while the first is still running is limited too.
      const last = this.lastAt.get(method)
      if (this.inFlight.has(method) || (last !== undefined && this.now() - last < RATE_WINDOW_MS)) {
        throw fail("rate_limited", `${method} is limited to once a minute`)
      }
      this.inFlight.add(method)
      try {
        return await this.dispatch(method, params, coordinator, true)
      } finally {
        this.inFlight.delete(method)
      }
    }
    return this.dispatch(method, params, coordinator, false)
  }

  private async dispatch(method: string, params: Record<string, unknown>, coordinator: ControlCoordinator, limited: boolean): Promise<{ result: unknown; note: string }> {
    const stamp = () => {
      if (limited) this.lastAt.set(method, this.now())
    }
    switch (method) {
      case "update.status":
        return { result: coordinator.status(), note: "ok" }
      case "update.check": {
        const status: UpdateStatus = await coordinator.checkNow()
        stamp()
        return { result: status, note: `ok phase=${status.phase}` }
      }
      case "update.apply": {
        const outcome = await coordinator.applyNow()
        if (outcome.accepted) stamp()
        return { result: outcome, note: outcome.accepted ? "accepted" : `rejected ${outcome.reason}` }
      }
      case "update.setAuto": {
        if (typeof params.enabled !== "boolean") throw fail("invalid", "update.setAuto needs enabled (boolean)")
        const status = await coordinator.setAuto(params.enabled)
        return { result: status, note: `auto=${params.enabled}` }
      }
      default: {
        const status = await coordinator.cancelManual()
        return { result: status, note: "ok" }
      }
    }
  }
}
