const MAX_LEDGER_ENTRIES = 256

/**
 * Bounded per-event ledger passed between ordered synchronous projections so
 * LiveCardProjection can hand its covered device keys to NotifyProjection without
 * holding stale entries in memory.
 */
export class CoverageLedger {
  private readonly coveredBySeq = new Map<number, ReadonlySet<string>>()

  record(seq: number, covered: ReadonlySet<string> | undefined): void {
    if (!covered || covered.size === 0) return
    this.coveredBySeq.set(seq, covered)
    if (this.coveredBySeq.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.coveredBySeq.keys().next().value
      if (oldest !== undefined) this.coveredBySeq.delete(oldest)
    }
  }

  take(seq: number): ReadonlySet<string> | undefined {
    const entry = this.coveredBySeq.get(seq)
    if (entry) this.coveredBySeq.delete(seq)
    return entry
  }

  clear(): void {
    this.coveredBySeq.clear()
  }
}
