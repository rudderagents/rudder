import Foundation
import Testing
@testable import RudderProtocol

struct QuotaDeduplicatorTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func ms(_ offset: TimeInterval) -> Double {
        (now.timeIntervalSince1970 + offset) * 1000
    }

    private func sample(
        computerId: String,
        agent: String = "claude",
        label: String = "Claude Code",
        plan: String? = nil,
        credits: String? = nil,
        windows: [QuotaWindow],
        updatedAt: Double? = nil,
        fetchedAtOffset: TimeInterval = 0
    ) -> QuotaDeduplicator.Sample {
        QuotaDeduplicator.Sample(
            computerId: computerId,
            quota: AgentQuota(
                agent: agent,
                label: label,
                plan: plan,
                credits: credits,
                windows: windows,
                updatedAt: updatedAt
            ),
            fetchedAt: now.addingTimeInterval(fetchedAtOffset)
        )
    }

    @Test func dropsExpiredWindowsBeforeNowAndKeepsUndatedOrCurrent() {
        let expired = QuotaWindow(kind: "five_hour", minutes: 300, usedPercent: 95, resetsAt: ms(-1))
        let atBoundary = QuotaWindow(kind: "daily", minutes: 1440, usedPercent: 50, resetsAt: ms(0))
        let future = QuotaWindow(kind: "seven_day", minutes: 10_080, usedPercent: 40, resetsAt: ms(3600))
        let undated = QuotaWindow(kind: "monthly", minutes: 43_200, usedPercent: 10, resetsAt: nil)

        let result = QuotaDeduplicator.deduplicate([
            sample(computerId: "a", agent: "codex", label: "Codex", windows: [expired, atBoundary, future, undated]),
            sample(computerId: "b", agent: "grok", label: "Grok", windows: [expired]),
        ], now: now)

        #expect(result.count == 1)
        #expect(result[0].agent == "codex")
        #expect(result[0].windows.map(\.kind) == ["daily", "seven_day", "monthly"])
        #expect(!result[0].windows.contains(expired))
    }

    @Test func newerAllowedNeverOverwritesOlderWarningOrRejected() {
        let warning = QuotaWindow(kind: "five_hour", minutes: 300, usedPercent: 88, resetsAt: ms(1800), status: .warning)
        let allowedNewer = QuotaWindow(kind: "five_hour", minutes: 300, usedPercent: 10, resetsAt: ms(3600), status: .allowed)
        let rejected = QuotaWindow(kind: "seven_day", minutes: 10_080, usedPercent: 100, resetsAt: ms(86_400), status: .rejected)
        let allowedWeekly = QuotaWindow(kind: "seven_day", minutes: 10_080, usedPercent: 12, resetsAt: ms(90_000), status: .allowed)
        let warningWeekly = QuotaWindow(kind: "seven_day", minutes: 10_080, usedPercent: 92, resetsAt: ms(90_000), status: .warning)

        let forward = QuotaDeduplicator.deduplicate([
            sample(computerId: "a", windows: [warning, rejected], fetchedAtOffset: -600),
            sample(computerId: "b", windows: [allowedNewer, allowedWeekly], fetchedAtOffset: 0),
            sample(computerId: "c", windows: [warningWeekly], fetchedAtOffset: -120),
        ], now: now)

        #expect(forward.count == 1)
        let windows = forward[0].windows
        #expect(windows.count == 2)
        #expect(windows[0].kind == "five_hour")
        #expect(windows[0].status == .warning)
        #expect(windows[0].usedPercent == 88)
        #expect(windows[1].kind == "seven_day")
        #expect(windows[1].status == .rejected)
        #expect(windows[1].usedPercent == 100)

        let reversed = QuotaDeduplicator.deduplicate([
            sample(computerId: "c", windows: [warningWeekly], fetchedAtOffset: -120),
            sample(computerId: "b", windows: [allowedNewer, allowedWeekly], fetchedAtOffset: 0),
            sample(computerId: "a", windows: [warning, rejected], fetchedAtOffset: -600),
        ], now: now)
        #expect(reversed == forward)
    }

    @Test func equalSeverityPrefersHigherUsedPercentThenNewerResetThenNewerFetchThenComputerID() {
        // Higher usedPercent beats newer resetsAt and newer fetchedAt.
        let lowNew = QuotaWindow(minutes: 300, usedPercent: 30, resetsAt: ms(7200))
        let highOld = QuotaWindow(minutes: 300, usedPercent: 75, resetsAt: ms(1800))

        // Equal usedPercent -> newer resetsAt wins even if fetchedAt is older.
        let earlierReset = QuotaWindow(minutes: 10_080, usedPercent: 60, resetsAt: ms(3600))
        let laterReset = QuotaWindow(minutes: 10_080, usedPercent: 60, resetsAt: ms(7200))

        // Equal usedPercent & resetsAt -> newer fetchedAt wins; unranked `minutes` distinguishes winner vs loser.
        let sparkOld = QuotaWindow(limit: "GPT-6.1-Codex-Spark", kind: "seven_day", minutes: 10_080, usedPercent: 40, resetsAt: ms(5000))
        let sparkNew = QuotaWindow(limit: "GPT-6.1-Codex-Spark", kind: "seven_day", minutes: 10_081, usedPercent: 40, resetsAt: ms(5000))

        let forwardSamples = [
            sample(computerId: "b", agent: "codex", label: "Codex", plan: "pro", credits: "10.00",
                   windows: [lowNew, earlierReset, sparkNew], updatedAt: ms(0), fetchedAtOffset: 0),
            sample(computerId: "a", agent: "codex", label: "Codex", plan: "pro", credits: "12.00",
                   windows: [highOld, laterReset, sparkOld], updatedAt: ms(-60), fetchedAtOffset: -60),
        ]
        let merged = QuotaDeduplicator.deduplicate(forwardSamples, now: now)
        let mergedReversed = QuotaDeduplicator.deduplicate(forwardSamples.reversed(), now: now)

        #expect(merged == mergedReversed)
        #expect(merged.count == 1)
        let codex = merged[0]
        #expect(codex.credits == "10.00")
        #expect(codex.updatedAt == ms(0))
        // Main 5h and main 7d must stay separate even when kind == nil on both; Spark stays separate by limit.
        #expect(codex.windows.count == 3)
        #expect(codex.windows[0] == highOld)
        #expect(codex.windows[1] == laterReset)
        #expect(codex.windows[2] == sparkNew)
        #expect(codex.windows[2] != sparkOld)

        // Same status/used/reset -> newer fetchedAt breaks tie on window itself (distinct minutes).
        let allowedOld = QuotaWindow(kind: "five_hour", minutes: 300, usedPercent: nil, resetsAt: ms(3000), status: .allowed)
        let allowedNew = QuotaWindow(kind: "five_hour", minutes: 301, usedPercent: nil, resetsAt: ms(3000), status: .allowed)
        let tiedRes = QuotaDeduplicator.deduplicate([
            sample(computerId: "z", label: "Old Label", windows: [allowedOld], fetchedAtOffset: -30),
            sample(computerId: "a", label: "Claude Code", windows: [allowedNew], fetchedAtOffset: 10),
        ], now: now)
        #expect(tiedRes.first?.label == "Claude Code")
        #expect(tiedRes.first?.windows == [allowedNew])
        #expect(tiedRes.first?.windows.first != allowedOld)

        // Identical severity/usedPercent/resetsAt/fetchedAt -> deterministic tie-break on computerId ascending.
        let winFromA = QuotaWindow(kind: "five_hour", minutes: 300, usedPercent: 50, resetsAt: ms(3000), status: .allowed)
        let winFromB = QuotaWindow(kind: "five_hour", minutes: 301, usedPercent: 50, resetsAt: ms(3000), status: .allowed)
        let tieSamples = [
            sample(computerId: "b", windows: [winFromB], fetchedAtOffset: 0),
            sample(computerId: "a", windows: [winFromA], fetchedAtOffset: 0),
        ]
        let tieForward = QuotaDeduplicator.deduplicate(tieSamples, now: now)
        let tieReversed = QuotaDeduplicator.deduplicate(tieSamples.reversed(), now: now)
        #expect(tieForward == tieReversed)
        #expect(tieForward.first?.windows == [winFromA])
        #expect(tieForward.first?.windows.first != winFromB)
    }

    @Test func emptyKindNormalizesToDurationWindowKeyAndOrder() {
        let emptyFive = QuotaWindow(kind: "", minutes: 300, usedPercent: 30, resetsAt: ms(1800))
        let explicitFive = QuotaWindow(kind: "five_hour", minutes: 300, usedPercent: 75, resetsAt: ms(1800))
        let emptyWeek = QuotaWindow(kind: "", minutes: 10_080, usedPercent: 20, resetsAt: ms(3600))

        let result = QuotaDeduplicator.deduplicate([
            sample(computerId: "a", agent: "codex", label: "Codex", windows: [emptyWeek, emptyFive], fetchedAtOffset: 0),
            sample(computerId: "b", agent: "codex", label: "Codex", windows: [explicitFive], fetchedAtOffset: -60),
        ], now: now)

        #expect(result.count == 1)
        #expect(result[0].windows == [explicitFive, emptyWeek])
    }

    @Test func separatesDifferentPlansIntoIndependentGroupsAndMergesNilAndEmptyPlan() {
        let w1 = QuotaWindow(minutes: 300, usedPercent: 20, resetsAt: ms(1800))
        let w2 = QuotaWindow(minutes: 300, usedPercent: 80, resetsAt: ms(3600))
        let w3 = QuotaWindow(kind: "five_hour", minutes: 300, usedPercent: 55, resetsAt: ms(2400), status: .allowed)
        let w4 = QuotaWindow(kind: "five_hour", minutes: 300, usedPercent: 15, resetsAt: ms(2400), status: .allowed)

        let result = QuotaDeduplicator.deduplicate([
            sample(computerId: "a", agent: "codex", label: "Codex", plan: "pro", windows: [w1]),
            sample(computerId: "b", agent: "codex", label: "Codex", plan: "team", windows: [w2]),
            sample(computerId: "c", agent: "claude", label: "Claude", plan: nil, windows: [w3]),
            sample(computerId: "d", agent: "claude", label: "Claude", plan: "", windows: [w4]),
            sample(computerId: "e", agent: "claude", label: "Claude", plan: "Max", windows: [w4]),
        ], now: now)

        #expect(result.count == 4)
        let claudeNil = result.first { $0.agent == "claude" && $0.plan == nil }
        let claudeMax = result.first { $0.agent == "claude" && $0.plan == "Max" }
        let codexPro = result.first { $0.agent == "codex" && $0.plan == "pro" }
        let codexTeam = result.first { $0.agent == "codex" && $0.plan == "team" }

        #expect(claudeNil?.windows.first?.usedPercent == 55)
        #expect(claudeMax?.windows.first?.usedPercent == 15)
        #expect(codexPro?.windows.first?.usedPercent == 20)
        #expect(codexTeam?.windows.first?.usedPercent == 80)
    }

    @Test func wireJSONAllowedWarningDecodesAndDeduplicatesWithHighestSeverity() throws {
        let json = try RudderJSON.decodeData(Data(#"""
        {
          "agent": "claude",
          "label": "Claude Code",
          "windows": [
            {"kind": "five_hour", "status": "allowed_warning", "usedPercent": 88, "resetsAt": \#(ms(1800))}
          ]
        }
        """#.utf8))
        let warningQuota = try #require(AgentQuota(json: json))
        let newerAllowed = AgentQuota(
            agent: "claude",
            label: "Claude Code",
            windows: [QuotaWindow(kind: "five_hour", usedPercent: 10, resetsAt: ms(3600), status: .allowed)]
        )
        let deduped = QuotaDeduplicator.deduplicate([
            QuotaDeduplicator.Sample(computerId: "a", quota: warningQuota, fetchedAt: now.addingTimeInterval(-300)),
            QuotaDeduplicator.Sample(computerId: "b", quota: newerAllowed, fetchedAt: now),
        ], now: now)

        #expect(deduped.count == 1)
        #expect(deduped[0].windows.first?.status == .warning)
        #expect(deduped[0].windows.first?.usedPercent == 88)
    }
}
