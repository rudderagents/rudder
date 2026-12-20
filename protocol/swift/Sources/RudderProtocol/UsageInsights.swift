import Foundation

public struct QuotaPick: Equatable, Sendable {
    public var quota: AgentQuota
    public var window: QuotaWindow

    public init(quota: AgentQuota, window: QuotaWindow) {
        self.quota = quota
        self.window = window
    }
}

public enum UsageInsights {
    public static func isFiveHour(_ window: QuotaWindow) -> Bool {
        window.kind == "five_hour" || (window.kind == nil && window.minutes == 300)
    }

    public static func isDaily(_ window: QuotaWindow) -> Bool {
        window.kind == "daily" || (window.kind == nil && window.minutes == 1_440)
    }

    public static func isWeekly(_ window: QuotaWindow) -> Bool {
        window.kind?.hasPrefix("seven_day") == true || (window.kind == nil && window.minutes == 10_080)
    }

    public static func isMonthly(_ window: QuotaWindow) -> Bool {
        window.kind == "monthly" || (window.kind == nil && (40_320...44_640).contains(window.minutes ?? -1))
    }

    public static func isPeriodWindow(_ window: QuotaWindow) -> Bool {
        !isFiveHour(window)
    }

    public static func tightestFiveHour(_ limits: [AgentQuota], now: Date) -> QuotaPick? {
        tightest(limits, now: now, matching: isFiveHour)
    }

    public static func tightestWindow(_ limits: [AgentQuota], now: Date) -> QuotaPick? {
        tightest(limits, now: now, matching: { _ in true })
    }

    private static func tightest(_ limits: [AgentQuota], now: Date, matching predicate: (QuotaWindow) -> Bool) -> QuotaPick? {
        var best: (pick: QuotaPick, used: Int, reset: TimeInterval)?
        for quota in limits {
            let active = quota.windows.filter { window in
                predicate(window) && window.usedPercent != nil && (window.resetDate.map { $0 > now } ?? true)
            }
            // Prefer the main (`limit == nil`) window when present so bonus buckets (e.g. Codex `"extra"`)
            // do not mask it; fall back to peer group windows (e.g. Antigravity) when no main exists.
            let candidates = active.contains(where: { $0.limit == nil }) ? active.filter { $0.limit == nil } : active
            for window in candidates {
                guard let used = window.usedPercent else { continue }
                let reset = window.resetDate?.timeIntervalSince1970 ?? .infinity
                if let best {
                    let winsTie = (reset, quota.id, window.limit ?? "")
                        < (best.reset, best.pick.quota.id, best.pick.window.limit ?? "")
                    guard used > best.used || (used == best.used && winsTie) else { continue }
                }
                best = (QuotaPick(quota: quota, window: window), used, reset)
            }
        }
        return best?.pick
    }

    public static func windowStart(_ window: QuotaWindow) -> Date? {
        guard let reset = window.resetDate, let minutes = window.minutes, minutes > 0 else { return nil }
        return reset.addingTimeInterval(-Double(minutes) * 60)
    }

    public static func elapsedFraction(_ window: QuotaWindow, now: Date) -> Double? {
        guard let reset = window.resetDate, reset > now, let start = windowStart(window), let minutes = window.minutes
        else { return nil }
        return min(1, max(0, now.timeIntervalSince(start) / (Double(minutes) * 60)))
    }

    public static func apiCost(_ rows: [UsageModelRow], prices: ModelPriceTable = .listed) -> Double? {
        var total: Double?
        for row in rows {
            let reported = row.totals.costPartial ? nil : row.totals.costUsd
            guard let cost = reported ?? prices.cost(row.totals, model: row.model) else { continue }
            total = (total ?? 0) + cost
        }
        return total
    }

    public static func paceWeights(window: [UsageModelRow], recent: [UsageModelRow],
                                   prices: ModelPriceTable = .listed) -> (window: Double, recent: Double) {
        if let windowCost = apiCost(window, prices: prices), let recentCost = apiCost(recent, prices: prices) {
            return (windowCost, recentCost)
        }
        return (
            window.reduce(0) { $0 + Double($1.totals.tokens) },
            recent.reduce(0) { $0 + Double($1.totals.tokens) }
        )
    }

    public static func minutesToFull(usedPercent: Int, windowWeight: Double, recentWeight: Double,
                                     recentMinutes: Double, minutesToReset: Double) -> Int? {
        guard (1..<100).contains(usedPercent), windowWeight > 0, recentWeight > 0, recentMinutes > 0
        else { return nil }
        let speed = Double(usedPercent) * (recentWeight / windowWeight) / recentMinutes
        let minutes = ceil(Double(100 - usedPercent) / speed)
        guard minutes > 0, minutes < minutesToReset else { return nil }
        return Int(exactly: minutes)
    }

    public static func hourHeat(_ hours: [UsageHour]) -> [Double] {
        var buckets = Array(repeating: 0.0, count: 24)
        for hour in hours where buckets.indices.contains(hour.hour) {
            buckets[hour.hour] += Double(hour.totals.tokens)
        }
        guard let busiest = buckets.max(), busiest > 0 else { return Array(repeating: 0, count: 24) }
        return buckets.map { max(0, $0 / busiest) }
    }

    public static func weekOverWeek(_ month: UsageSummary, now: Date, calendar: Calendar) -> Double? {
        let calendar = UsageCalendar.gregorian(calendar)
        guard let currentStart = calendar.date(byAdding: .day, value: -6, to: now),
              let previousStart = calendar.date(byAdding: .day, value: -13, to: now)
        else { return nil }

        let todayKey = UsageCalendar.dayKey(now, calendar: calendar)
        let currentStartKey = UsageCalendar.dayKey(currentStart, calendar: calendar)
        let previousStartKey = UsageCalendar.dayKey(previousStart, calendar: calendar)
        var current = 0.0
        var previous = 0.0
        for day in month.byDay where day.day >= previousStartKey && day.day <= todayKey {
            if day.day >= currentStartKey {
                current += Double(day.totals.tokens)
            } else {
                previous += Double(day.totals.tokens)
            }
        }
        guard previous > 0 else { return nil }
        return (current - previous) / previous
    }
}
