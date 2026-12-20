/**
 * What happens to the pair code while a `rudder` / `rudder login` terminal watches (spec 2026-11-24
 * computer-pairing-redesign §5.1): a phone previewed it, a phone paired, this computer joined an account, the code
 * rotated (the terminal reprints it), the account claim expired. The CLI long-polls `GET /local/pair/events`.
 */
export type PairEventKind = "scanned" | "paired" | "joined" | "rotated" | "expired" | "failed" | "replaced" | "window" | "code" | "codeDone" | "revoked"
export type PairEvent = {
  seq: number
  kind: PairEventKind
  claimId?: string
  device?: string
  maskedEmail?: string | null
  url?: string
  open?: boolean
  expiresAt?: number | null
  digits?: string
  ok?: boolean
  reason?: string
  /** On a `codeDone` for a wrong code: tries the attempt has left. */
  attemptsLeft?: number
}

/** A device name made safe to print in a terminal: no control or format characters, trimmed, at most 64 characters. */
export function printableName(raw: unknown, fallback: string): string {
  const cleaned = String(raw ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim()
  const name = [...cleaned].slice(0, 64).join("").trim()
  return name === "" ? fallback : name
}

const KEEP = 50

export class PairEvents {
  private events: PairEvent[] = []
  private seq = 0
  private waiters = new Set<() => void>()
  private scanned = new Set<string>()
  private listeners = new Set<(event: PairEvent) => void>()

  emit(event: Omit<PairEvent, "seq">): PairEvent {
    const full = { ...event, seq: ++this.seq }
    this.events = [...this.events, full].slice(-KEEP)
    for (const wake of [...this.waiters]) wake()
    for (const listener of [...this.listeners]) {
      try {
        listener(full)
      } catch (error) {
        console.warn(`rudderd: a pair-event listener threw: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return full
  }

  /** The `code` event `seq` without its digits, once its attempt has ended (later readers see that a code was shown). */
  redactCode(seq: number) {
    this.events = this.events.map((event) => {
      if (event.seq !== seq || event.kind !== "code" || event.digits === undefined) return event
      const { digits: _digits, ...rest } = event
      return rest
    })
  }

  /** In-process watcher (the foreground `rudder` prints from it); returns the way to stop listening. */
  listen(listener: (event: PairEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** The newest sequence number; a watcher starts after it so it only sees what happens next. */
  get latest(): number {
    return this.seq
  }

  after(seq: number): PairEvent[] {
    return this.events.filter((event) => event.seq > seq)
  }

  /** Events after `seq`, waiting up to `timeoutMs` for the first one. */
  async wait(seq: number, timeoutMs: number): Promise<PairEvent[]> {
    const ready = this.after(seq)
    if (ready.length > 0 || timeoutMs <= 0) return ready
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>
      const wake = () => {
        clearTimeout(timer)
        this.waiters.delete(wake)
        resolve()
      }
      timer = setTimeout(wake, timeoutMs)
      timer.unref?.()
      this.waiters.add(wake)
    })
    return this.after(seq)
  }

  /** A preview of this token: true the first time, so the terminal says 「手机已扫码」 once per code. */
  markScanned(token: string): boolean {
    if (this.scanned.has(token)) return false
    this.scanned.add(token)
    if (this.scanned.size > KEEP) this.scanned.delete(this.scanned.values().next().value!)
    return true
  }
}
