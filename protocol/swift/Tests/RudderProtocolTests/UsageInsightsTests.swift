import Foundation
import Testing
import RudderProtocol

struct UsageInsightsTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private let table = ModelPriceTable(prices: [
        ModelPrice(vendor: "openai", family: "gpt-5.5-mini", match: ["gpt-5.5-mini"],
                   input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25),
        ModelPrice(vendor: "openai", family: "gpt-5.5", match: ["gpt-5.5"],
                   input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25),
    ])

    private func window(_ kind: String?, _ minutes: Int?, _ used: Int?, resetIn: TimeInterval?,
                        limit: String? = nil, status: QuotaWindow.Status? = nil) -> QuotaWindow {
        QuotaWindow(limit: limit, kind: kind, minutes: minutes, usedPercent: used,
                    resetsAt: resetIn.map { (now.timeIntervalSince1970 + $0) * 1000 }, status: status)
    }

    @Test func windowKindsRecognizeLegacyDurations() {
        #expect(UsageInsights.isFiveHour(window("five_hour", nil, nil, resetIn: nil)))
        #expect(UsageInsights.isFiveHour(window(nil, 300, nil, resetIn: nil)))
        #expect(!UsageInsights.isFiveHour(window("seven_day", 300, nil, resetIn: nil)))
        #expect(UsageInsights.isDaily(window("daily", nil, nil, resetIn: nil)))
        #expect(UsageInsights.isDaily(window(nil, 1440, nil, resetIn: nil)))
        #expect(!UsageInsights.isDaily(window("seven_day", 1440, nil, resetIn: nil)))
        #expect(UsageInsights.isWeekly(window("seven_day_sonnet", nil, nil, resetIn: nil)))
        #expect(UsageInsights.isWeekly(window(nil, 10080, nil, resetIn: nil)))
        #expect(!UsageInsights.isWeekly(window("five_hour", 300, nil, resetIn: nil)))
        #expect(UsageInsights.isMonthly(window("monthly", nil, nil, resetIn: nil)))
        #expect(UsageInsights.isMonthly(window(nil, 43200, nil, resetIn: nil)))
        #expect(UsageInsights.isMonthly(window(nil, 40320, nil, resetIn: nil)))
        #expect(UsageInsights.isMonthly(window(nil, 44640, nil, resetIn: nil)))
        #expect(!UsageInsights.isMonthly(window("seven_day", 43200, nil, resetIn: nil)))
        #expect(!UsageInsights.isPeriodWindow(window("five_hour", 300, nil, resetIn: nil)))
        #expect(UsageInsights.isPeriodWindow(window("daily", 1440, nil, resetIn: nil)))
        #expect(UsageInsights.isPeriodWindow(window("monthly", 43200, nil, resetIn: nil)))
    }

    @Test func tightestPicksMostUsedMainFiveHourWindow() {
        let claude = AgentQuota(agent: "claude", label: "Claude", windows: [
            window("five_hour", 300, 74, resetIn: 4320),
            window("seven_day", 10080, 90, resetIn: 90_000),
            window("five_hour", 300, 96, resetIn: 600, limit: "extra"),
        ])
        let codex = AgentQuota(agent: "codex", label: "Codex", windows: [window(nil, 300, 40, resetIn: 600)])
        #expect(UsageInsights.tightestFiveHour([codex, claude], now: now)?.quota == claude)

        let antigravity = AgentQuota(agent: "antigravity", label: "Antigravity", windows: [
            window("five_hour", 300, 12, resetIn: 3600, limit: "Claude and GPT models"),
            window("five_hour", 300, 82, resetIn: 1800, limit: "Gemini Models"),
            window("seven_day", 10080, 95, resetIn: 90_000, limit: "Gemini Models"),
        ])
        let peerPick = UsageInsights.tightestFiveHour([codex, antigravity], now: now)
        #expect(peerPick?.quota == antigravity)
        #expect(peerPick?.window.limit == "Gemini Models")
    }

    @Test func tightestBreaksTiesByResetThenAgent() {
        let earlier = window(nil, 300, 74, resetIn: 1000)
        let claude = AgentQuota(agent: "claude", label: "Claude", windows: [earlier])
        let codex = AgentQuota(agent: "codex", label: "Codex", windows: [earlier])
        let agy = AgentQuota(agent: "agy", label: "Antigravity", windows: [
            window(nil, 300, 74, resetIn: nil), window(nil, 300, 74, resetIn: 2000),
        ])
        #expect(UsageInsights.tightestFiveHour([agy, codex, claude], now: now) == QuotaPick(quota: claude, window: earlier))
        #expect(UsageInsights.tightestFiveHour([agy], now: now)?.window == agy.windows[1])
        let unknown = AgentQuota(agent: "codex", label: "Codex", windows: [window(nil, 300, 75, resetIn: nil)])
        #expect(UsageInsights.tightestFiveHour([claude, unknown], now: now)?.quota == unknown)
    }

    @Test func statusOnlyAndExpiredWindowsAreIgnored() {
        let stale = window("five_hour", 300, 99, resetIn: -1)
        let resetNow = window("five_hour", 300, 99, resetIn: 0)
        let claude = AgentQuota(agent: "claude", label: "Claude", windows: [
            stale, resetNow, window("five_hour", nil, nil, resetIn: 600, status: .warning),
        ])
        #expect(UsageInsights.tightestFiveHour([claude], now: now) == nil)
        #expect(UsageInsights.elapsedFraction(stale, now: now) == nil)
        #expect(UsageInsights.elapsedFraction(resetNow, now: now) == nil)
    }

    @Test func tightestWindowPicksTightestAcrossAllPeriodsAndFallsBackToPeerGroups() {
        let copilot = AgentQuota(agent: "copilot", label: "Copilot", windows: [
            window("monthly", 43_200, 23, resetIn: 20 * 86_400),
        ])
        let grok = AgentQuota(agent: "grok", label: "Grok", windows: [
            window("daily", 1_440, 12, resetIn: 8 * 3_600),
            window("monthly", 43_200, 81, resetIn: 20 * 86_400),
        ])
        #expect(UsageInsights.tightestFiveHour([copilot, grok], now: now) == nil)
        let pick = UsageInsights.tightestWindow([copilot, grok], now: now)
        #expect(pick?.quota == grok)
        #expect(pick?.window.kind == "monthly")

        let agy = AgentQuota(agent: "antigravity", label: "Antigravity", windows: [
            window("seven_day", 10_080, 64, resetIn: 3 * 86_400, limit: "Gemini Models"),
            window("seven_day", 10_080, 22, resetIn: 3 * 86_400, limit: "Claude and GPT models"),
        ])
        let agyPick = UsageInsights.tightestWindow([agy], now: now)
        #expect(agyPick?.window.limit == "Gemini Models")

        let expired = AgentQuota(agent: "copilot", label: "Copilot", windows: [
            window("monthly", 43_200, 95, resetIn: -60),
        ])
        #expect(UsageInsights.tightestWindow([expired], now: now) == nil)
    }

    @Test func elapsedFractionUsesTimeAndRequiresAPositiveDuration() {
        let weekly = window("seven_day", 10080, 41, resetIn: 3 * 86400)
        #expect(UsageInsights.windowStart(weekly) == now.addingTimeInterval(-4 * 86400))
        #expect(UsageInsights.elapsedFraction(weekly, now: now) == 4.0 / 7.0)
        #expect(UsageInsights.elapsedFraction(window("seven_day", 10080, 0, resetIn: 8 * 86400), now: now) == 0)
        #expect(UsageInsights.elapsedFraction(window("seven_day", nil, 41, resetIn: 86400), now: now) == nil)
        #expect(UsageInsights.windowStart(window("five_hour", 0, 41, resetIn: 60)) == nil)
        #expect(UsageInsights.windowStart(window("five_hour", -1, 41, resetIn: 60)) == nil)
        #expect(UsageInsights.windowStart(window("five_hour", 300, 41, resetIn: nil)) == nil)
    }

    @Test func priceMatchingUsesFirstSpecificCaseInsensitiveMatch() {
        #expect(table.price(model: "GPT-5.5-MINI-2026-11-01")?.family == "gpt-5.5-mini")
        #expect(table.price(model: "gpt-5.5-2026-11-01")?.family == "gpt-5.5")
        #expect(table.price(model: "DEFAULT") == nil)
        #expect(table.price(model: "unlisted") == nil)
    }

    @Test func apiCostPrefersCompleteReportedCostAndEstimatesPartialCost() {
        let reported = UsageModelRow(agent: "codex", model: "gpt-5.5",
                                    totals: UsageTotals(inputTokens: 1_000_000, costUsd: 1.5))
        let estimated = UsageModelRow(agent: "codex", model: "gpt-5.5", totals: UsageTotals(
            inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000,
            cacheWriteTokens: 1_000_000, reasoningTokens: 500_000, costUsd: 2, costPartial: true
        ))
        let zero = UsageModelRow(agent: "codex", model: "", totals: UsageTotals(costUsd: 0))
        #expect(UsageInsights.apiCost([reported, estimated, zero], prices: table) == 14.125)
        #expect(UsageInsights.apiCost([zero], prices: table) == 0)
    }

    @Test func apiCostSkipsUnknownRowsAndReturnsNilWhenAllAreUnknown() {
        let unpriced = UsageModelRow(agent: "codex", model: "", totals: UsageTotals(inputTokens: 300_000))
        let partial = UsageModelRow(agent: "codex", model: "default",
                                   totals: UsageTotals(inputTokens: 200_000, costUsd: 1, costPartial: true))
        let priced = UsageModelRow(agent: "codex", model: "gpt-5.5", totals: UsageTotals(inputTokens: 1_000_000))
        #expect(UsageInsights.apiCost([], prices: table) == nil)
        #expect(UsageInsights.apiCost([unpriced, partial], prices: table) == nil)
        #expect(UsageInsights.apiCost([unpriced, priced], prices: table) == 1.25)
    }

    @Test func paceUsesTheSameUnitsOnBothSides() {
        let priced = UsageModelRow(agent: "codex", model: "gpt-5.5", totals: UsageTotals(inputTokens: 1_000_000))
        let recent = UsageModelRow(agent: "codex", model: "gpt-5.5", totals: UsageTotals(outputTokens: 300_000))
        let unpriced = UsageModelRow(agent: "codex", model: "", totals: UsageTotals(inputTokens: 300_000))
        let dollars = UsageInsights.paceWeights(window: [priced], recent: [recent], prices: table)
        let tokens = UsageInsights.paceWeights(window: [priced], recent: [unpriced], prices: table)
        #expect(dollars.window == 1.25 && dollars.recent == 3)
        #expect(tokens.window == 1_000_000 && tokens.recent == 300_000)
    }

    @Test func minutesToFullRequiresPaceAndTimeBeforeReset() {
        #expect(UsageInsights.minutesToFull(usedPercent: 74, windowWeight: 10, recentWeight: 2,
                                           recentMinutes: 30, minutesToReset: 72) == 53)
        #expect(UsageInsights.minutesToFull(usedPercent: 74, windowWeight: 10, recentWeight: 2,
                                           recentMinutes: 30, minutesToReset: 53) == nil)
        #expect(UsageInsights.minutesToFull(usedPercent: 100, windowWeight: 10, recentWeight: 2,
                                           recentMinutes: 30, minutesToReset: 72) == nil)
        #expect(UsageInsights.minutesToFull(usedPercent: 0, windowWeight: 10, recentWeight: 2,
                                           recentMinutes: 30, minutesToReset: 72) == nil)
        #expect(UsageInsights.minutesToFull(usedPercent: 40, windowWeight: 10, recentWeight: 0,
                                           recentMinutes: 30, minutesToReset: 72) == nil)
        #expect(UsageInsights.minutesToFull(usedPercent: 40, windowWeight: 10, recentWeight: 2,
                                           recentMinutes: 0, minutesToReset: 72) == nil)
    }

    @Test func hourHeatUsesTheBusiestHourAcrossValidBuckets() {
        let heat = UsageInsights.hourHeat([
            UsageHour(hour: 9, totals: UsageTotals(inputTokens: 20)),
            UsageHour(hour: 9, totals: UsageTotals(outputTokens: 30)),
            UsageHour(hour: 15, totals: UsageTotals(inputTokens: 100)),
            UsageHour(hour: 24, totals: UsageTotals(inputTokens: 9_000)),
        ])
        #expect(heat.count == 24 && heat[15] == 1 && heat[9] == 0.5 && heat[0] == 0)
        #expect(UsageInsights.hourHeat([]) == Array(repeating: 0, count: 24))
    }

    @Test func weekOverWeekComparesSevenLocalDaysAcrossDaylightSaving() throws {
        var calendar = Calendar(identifier: .buddhist)
        calendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let now = try #require(ISO8601DateFormatter().date(from: "2026-11-09T07:30:00Z"))
        let keys = ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30",
                    "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04",
                    "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08"]
        let days = keys.enumerated().map { index, day in
            UsageDay(day: day, totals: UsageTotals(inputTokens: index < 7 ? 100 : 123))
        }
        let outside = ["2026-10-25", "2026-11-09"].map {
            UsageDay(day: $0, totals: UsageTotals(inputTokens: 5_000))
        }
        #expect(UsageInsights.weekOverWeek(UsageSummary(byDay: days + outside), now: now, calendar: calendar) == 0.23)
        #expect(UsageInsights.weekOverWeek(UsageSummary(byDay: Array(days.suffix(7))), now: now, calendar: calendar) == nil)
        #expect(UsageInsights.weekOverWeek(UsageSummary(byDay: Array(days.prefix(7))), now: now, calendar: calendar) == -1)
    }

    @Test func listedPricesPreferClaude55VariantsOverFamilyDefaults() {
        let listed = ModelPriceTable.listed
        let families: [(name: String, input: Double, output: Double, cacheRead: Double, cacheWrite: Double,
                        fallbackInput: Double)] = [
            ("opus", 4, 20, 0.20, 5, 5),
            ("sonnet", 2, 10, 0.10, 2.50, 3),
            ("haiku", 0.10, 0.50, 0.01, 0.125, 1),
        ]
        for family in families {
            for model in ["claude-\(family.name)-5-5", "claude-\(family.name)-5.5", "\(family.name)-5.5"] {
                let price = listed.price(model: model)
                #expect(price?.family == family.name && price?.vendor == "anthropic")
                #expect(price?.input == family.input && price?.output == family.output)
                #expect(price?.cacheRead == family.cacheRead && price?.cacheWrite == family.cacheWrite)
            }
            #expect(listed.price(model: "claude-\(family.name)-4-5")?.input == family.fallbackInput)
            #expect(listed.price(model: family.name)?.input == family.fallbackInput)
        }
    }

    @Test func listedTableCoversShippedAndHistoricalModels() {
        let listed = ModelPriceTable.listed
        let codexModels = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra",
                           "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"]
        for model in codexModels {
            #expect(listed.price(model: model)?.family == model)
            #expect(listed.price(model: model)?.vendor == "openai")
        }
        #expect(listed.price(model: "claude-opus-4-5")?.family == "opus")
        #expect(listed.price(model: "sonnet")?.vendor == "anthropic")
        #expect(listed.price(model: "claude-haiku-4-5")?.family == "haiku")
        #expect(listed.price(model: "") == nil && listed.price(model: "default") == nil)
        #expect(listed.prices.allSatisfy { $0.input > 0 && $0.output > $0.input && $0.cacheRead < $0.input })
    }
}
