import Foundation

/// Cross-computer subscription quota deduplication (`v203` §5.2.3, §8 #1 / #9).
/// Subscription limits belong to the user's Agent account rather than an individual host: windows are grouped by
/// `(agent, plan ?? "")` and deduplicated by `(kind, limit)` so an older warning or rejection on one computer is
/// never overwritten by a newer `.allowed` poll on another.
public enum QuotaDeduplicator {
    public struct Sample: Equatable, Hashable, Sendable {
        public let computerId: String
        public let quota: AgentQuota
        public let fetchedAt: Date

        public init(computerId: String, quota: AgentQuota, fetchedAt: Date) {
            self.computerId = computerId
            self.quota = quota
            self.fetchedAt = fetchedAt
        }
    }

    private struct GroupKey: Hashable {
        let agent: String
        let plan: String
    }

    private struct WindowKey: Hashable {
        let kind: String
        let limit: String
    }

    private struct Candidate {
        let window: QuotaWindow
        let fetchedAt: Date
        let computerId: String
    }

    /// Filters out expired windows (`resetDate < now`), splits distinct `(agent, plan)` groups, and selects one
    /// representative `QuotaWindow` per `(kind, limit)` by severity (`.rejected > .warning > .allowed`), then
    /// higher `usedPercent`, then newer `resetsAt`, then newer `fetchedAt`, then `computerId`.
    public static func deduplicate(_ samples: [Sample], now: Date) -> [AgentQuota] {
        var groups: [GroupKey: [Sample]] = [:]
        for sample in samples {
            let key = GroupKey(agent: sample.quota.agent, plan: sample.quota.plan ?? "")
            groups[key, default: []].append(sample)
        }

        let sortedKeys = groups.keys.sorted { ($0.agent, $0.plan) < ($1.agent, $1.plan) }
        var result: [AgentQuota] = []
        result.reserveCapacity(sortedKeys.count)

        for key in sortedKeys {
            guard let groupSamples = groups[key] else { continue }
            var bestWindows: [WindowKey: Candidate] = [:]

            for sample in groupSamples {
                for window in sample.quota.windows {
                    if let resetsAt = window.resetsAt, !resetsAt.isFinite { continue }
                    if let resetDate = window.resetDate, resetDate < now { continue }

                    let windowKey = WindowKey(kind: effectiveKind(window), limit: window.limit ?? "")
                    let candidate = Candidate(window: window, fetchedAt: sample.fetchedAt, computerId: sample.computerId)
                    if let existing = bestWindows[windowKey] {
                        if isPreferred(candidate, over: existing) {
                            bestWindows[windowKey] = candidate
                        }
                    } else {
                        bestWindows[windowKey] = candidate
                    }
                }
            }

            let windows = bestWindows.values.map(\.window).sorted(by: windowSort)
            guard !windows.isEmpty else { continue }

            let sortedMeta = groupSamples.sorted { lhs, rhs in
                if lhs.fetchedAt != rhs.fetchedAt { return lhs.fetchedAt > rhs.fetchedAt }
                return lhs.computerId < rhs.computerId
            }
            let label = sortedMeta.lazy.map(\.quota.label).first { !$0.isEmpty } ?? key.agent
            let credits = sortedMeta.lazy.compactMap(\.quota.credits).first
            let updatedAt = groupSamples.compactMap(\.quota.updatedAt).filter(\.isFinite).max()

            result.append(
                AgentQuota(
                    agent: key.agent,
                    label: label,
                    plan: key.plan.isEmpty ? nil : key.plan,
                    credits: credits,
                    windows: windows,
                    updatedAt: updatedAt
                )
            )
        }

        return result
    }

    private static func normalized(_ window: QuotaWindow) -> QuotaWindow {
        guard window.kind?.isEmpty == true else { return window }
        var copy = window
        copy.kind = nil
        return copy
    }

    private static func effectiveKind(_ window: QuotaWindow) -> String {
        let window = normalized(window)
        if let kind = window.kind { return kind }
        if UsageInsights.isFiveHour(window) { return "five_hour" }
        if UsageInsights.isDaily(window) { return "daily" }
        if UsageInsights.isWeekly(window) { return "seven_day" }
        if UsageInsights.isMonthly(window) { return "monthly" }
        if let minutes = window.minutes { return "minutes:\(minutes)" }
        return ""
    }

    private static func isPreferred(_ candidate: Candidate, over existing: Candidate) -> Bool {
        let cRank = severityRank(candidate.window.status)
        let eRank = severityRank(existing.window.status)
        if cRank != eRank { return cRank > eRank }

        let cPercent = candidate.window.usedPercent ?? -1
        let ePercent = existing.window.usedPercent ?? -1
        if cPercent != ePercent { return cPercent > ePercent }

        let cReset = candidate.window.resetsAt ?? -Double.infinity
        let eReset = existing.window.resetsAt ?? -Double.infinity
        if cReset != eReset { return cReset > eReset }

        if candidate.fetchedAt != existing.fetchedAt { return candidate.fetchedAt > existing.fetchedAt }

        let cHasStatus = candidate.window.status != nil
        let eHasStatus = existing.window.status != nil
        if cHasStatus != eHasStatus { return cHasStatus }

        return candidate.computerId < existing.computerId
    }

    private static func severityRank(_ status: QuotaWindow.Status?) -> Int {
        switch status {
        case .rejected: 2
        case .warning: 1
        case .allowed, nil: 0
        }
    }

    private static func windowSort(_ lhs: QuotaWindow, _ rhs: QuotaWindow) -> Bool {
        let lLimit = lhs.limit ?? ""
        let rLimit = rhs.limit ?? ""
        if lLimit != rLimit { return lLimit < rLimit }

        let lOrder = periodOrder(lhs)
        let rOrder = periodOrder(rhs)
        if lOrder != rOrder { return lOrder < rOrder }

        let lMin = lhs.minutes ?? Int.max
        let rMin = rhs.minutes ?? Int.max
        if lMin != rMin { return lMin < rMin }

        return effectiveKind(lhs) < effectiveKind(rhs)
    }

    private static func periodOrder(_ window: QuotaWindow) -> Int {
        let window = normalized(window)
        if UsageInsights.isFiveHour(window) { return 0 }
        if UsageInsights.isDaily(window) { return 1 }
        if UsageInsights.isWeekly(window) { return window.kind == "seven_day" || window.kind == nil ? 2 : 3 }
        if UsageInsights.isMonthly(window) { return 4 }
        return 5
    }
}
