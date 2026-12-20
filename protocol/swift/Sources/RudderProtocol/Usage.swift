import Foundation

// `usage.summary` (the implementation notes): per-turn token and cost usage of one daemon, grouped
// by local day, agent and agent + model. The phone fetches one summary per paired computer and merges them.

/// Token counts and cost of one group. `costUsd` is nil when no row in the group reported a cost (shown as "—"),
/// which is different from a reported `0`; `costPartial` means some rows reported a cost and some did not.
public struct UsageTotals: Codable, Equatable, Hashable, Sendable {
    public var inputTokens: Int
    public var outputTokens: Int
    public var cacheReadTokens: Int
    public var cacheWriteTokens: Int
    /// Part of `outputTokens`, never added on top.
    public var reasoningTokens: Int
    public var costUsd: Double?
    public var costPartial: Bool
    /// Recorded turns (backfilled rows excluded).
    public var turns: Int
    /// Distinct sessions.
    public var sessions: Int

    public init(
        inputTokens: Int = 0,
        outputTokens: Int = 0,
        cacheReadTokens: Int = 0,
        cacheWriteTokens: Int = 0,
        reasoningTokens: Int = 0,
        costUsd: Double? = nil,
        costPartial: Bool = false,
        turns: Int = 0,
        sessions: Int = 0
    ) {
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheWriteTokens = cacheWriteTokens
        self.reasoningTokens = reasoningTokens
        self.costUsd = costUsd
        self.costPartial = costPartial
        self.turns = turns
        self.sessions = sessions
    }

    public static let zero = UsageTotals()

    /// Reads the `Totals` fields of `json` (a group row carries them next to its own keys). Token counts must be
    /// numbers; `costUsd` may be a number or null.
    public init?(json: RudderJSON) {
        guard let input = json["inputTokens"]?.int,
              let output = json["outputTokens"]?.int,
              let cacheRead = json["cacheReadTokens"]?.int,
              let cacheWrite = json["cacheWriteTokens"]?.int
        else { return nil }
        self.init(
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            reasoningTokens: json["reasoningTokens"]?.int ?? 0,
            costUsd: json["costUsd"]?.number,
            costPartial: json["costPartial"]?.bool ?? false,
            turns: json["turns"]?.int ?? 0,
            sessions: json["sessions"]?.int ?? 0
        )
    }

    private static func saturatingAdd(_ lhs: Int, _ rhs: Int) -> Int {
        let (sum, overflow) = lhs.addingReportingOverflow(rhs)
        return overflow ? (rhs >= 0 ? Int.max : Int.min) : sum
    }

    /// Input + output + cache read + cache write (reasoning is inside output).
    public var tokens: Int {
        Self.saturatingAdd(
            Self.saturatingAdd(inputTokens, outputTokens),
            Self.saturatingAdd(cacheReadTokens, cacheWriteTokens)
        )
    }

    /// Cache read ÷ (input + cache read); nil when both are 0.
    public var hitRate: Double? {
        let base = Double(inputTokens) + Double(cacheReadTokens)
        return base > 0 ? Double(cacheReadTokens) / base : nil
    }

    /// Nothing recorded: the identity of `merged(with:)`, so an idle computer does not mark a total partial.
    public var isEmpty: Bool { tokens == 0 && reasoningTokens == 0 && turns == 0 && sessions == 0 && costUsd == nil }

    /// Two disjoint groups added up. Cost sums the reported parts; it stays nil only when neither reported one,
    /// and becomes partial when either was partial or only one of them reported.
    public func merged(with other: UsageTotals) -> UsageTotals {
        if other.isEmpty { return self }
        if isEmpty { return other }
        let cost: Double? = switch (costUsd, other.costUsd) {
        case (nil, nil): nil
        case let (a?, nil): a
        case let (nil, b?): b
        case let (a?, b?): a + b
        }
        return UsageTotals(
            inputTokens: Self.saturatingAdd(inputTokens, other.inputTokens),
            outputTokens: Self.saturatingAdd(outputTokens, other.outputTokens),
            cacheReadTokens: Self.saturatingAdd(cacheReadTokens, other.cacheReadTokens),
            cacheWriteTokens: Self.saturatingAdd(cacheWriteTokens, other.cacheWriteTokens),
            reasoningTokens: Self.saturatingAdd(reasoningTokens, other.reasoningTokens),
            costUsd: cost,
            costPartial: costPartial || other.costPartial || (costUsd == nil) != (other.costUsd == nil),
            turns: Self.saturatingAdd(turns, other.turns),
            sessions: Self.saturatingAdd(sessions, other.sessions)
        )
    }

    public static func sum<S: Sequence>(_ groups: S) -> UsageTotals where S.Element == UsageTotals {
        groups.reduce(.zero) { $0.merged(with: $1) }
    }
}

/// `byDay[]`: one local day ("YYYY-MM-DD" in the `tz` the request named).
public struct UsageDay: Codable, Equatable, Hashable, Sendable {
    public var day: String
    public var totals: UsageTotals

    public init(day: String, totals: UsageTotals) {
        self.day = day
        self.totals = totals
    }

    public init?(json: RudderJSON) {
        guard let day = json["day"]?.string, let totals = UsageTotals(json: json) else { return nil }
        self.init(day: day, totals: totals)
    }
}

/// `byHour[]`: one local hour of day in the request's time zone.
public struct UsageHour: Codable, Equatable, Hashable, Sendable {
    public var hour: Int
    public var totals: UsageTotals

    public init(hour: Int, totals: UsageTotals) {
        self.hour = hour
        self.totals = totals
    }

    public init?(json: RudderJSON) {
        guard let number = json["hour"]?.number,
              let hour = Int(exactly: number),
              (0...23).contains(hour),
              let totals = UsageTotals(json: json)
        else { return nil }
        self.init(hour: hour, totals: totals)
    }
}

/// `byAgent[]`: `label` comes from the daemon's adapter registry (the id for an agent it no longer knows).
public struct UsageAgentRow: Codable, Equatable, Hashable, Sendable {
    public var agent: String
    public var label: String
    public var totals: UsageTotals

    public init(agent: String, label: String, totals: UsageTotals) {
        self.agent = agent
        self.label = label
        self.totals = totals
    }

    public init?(json: RudderJSON) {
        guard let agent = json["agent"]?.string, let totals = UsageTotals(json: json) else { return nil }
        self.init(agent: agent, label: json["label"]?.string ?? agent, totals: totals)
    }
}

/// `byModel[]`: `model` is what the adapter was given; `""` means the agent's own default.
public struct UsageModelRow: Codable, Equatable, Hashable, Sendable {
    public var agent: String
    public var model: String
    public var totals: UsageTotals

    public init(agent: String, model: String, totals: UsageTotals) {
        self.agent = agent
        self.model = model
        self.totals = totals
    }

    public init?(json: RudderJSON) {
        guard let agent = json["agent"]?.string, let totals = UsageTotals(json: json) else { return nil }
        self.init(agent: agent, model: json["model"]?.string ?? "", totals: totals)
    }
}

/// v53: one window of a subscription limit (`limits[].windows[]`). `limit` names a separately metered bucket (Codex
/// limitName; nil for the main one); `kind` is Claude's rateLimitType; `status` is Claude's own verdict (Codex sends
/// only `usedPercent`).
public struct QuotaWindow: Codable, Equatable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable {
        case allowed
        case warning = "allowed_warning"
        case rejected
    }

    public var limit: String?
    public var kind: String?
    public var minutes: Int?
    /// 0–100.
    public var usedPercent: Int?
    /// Milliseconds since 1970.
    public var resetsAt: Double?
    public var status: Status?

    public init(limit: String? = nil, kind: String? = nil, minutes: Int? = nil, usedPercent: Int? = nil,
                resetsAt: Double? = nil, status: Status? = nil) {
        self.limit = limit
        self.kind = kind
        self.minutes = minutes
        self.usedPercent = usedPercent
        self.resetsAt = resetsAt
        self.status = status
    }

    public init(json: RudderJSON) {
        self.init(
            limit: json["limit"]?.string,
            kind: json["kind"]?.string,
            minutes: json["minutes"]?.int,
            usedPercent: json["usedPercent"]?.int,
            resetsAt: json["resetsAt"]?.number,
            status: json["status"]?.string.flatMap(Status.init(rawValue:))
        )
    }

    public var resetDate: Date? { resetsAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
}

/// v53: what one subscription agent last said about its limits (`usage.summary` / `usage.limits` `limits[]`).
/// Empty `windows`: the agent can report limits but has not yet (Claude before its first turn on this computer).
public struct AgentQuota: Codable, Equatable, Hashable, Sendable, Identifiable {
    public var agent: String
    public var label: String
    /// Codex planType (plus, pro, team …); Claude reports none.
    public var plan: String?
    /// Codex credits balance as sent.
    public var credits: String?
    public var windows: [QuotaWindow]
    /// Milliseconds since 1970.
    public var updatedAt: Double?

    public var id: String { agent }

    public init(agent: String, label: String, plan: String? = nil, credits: String? = nil, windows: [QuotaWindow],
                updatedAt: Double? = nil) {
        self.agent = agent
        self.label = label
        self.plan = plan
        self.credits = credits
        self.windows = windows
        self.updatedAt = updatedAt
    }

    public init?(json: RudderJSON) {
        guard let agent = json["agent"]?.string else { return nil }
        self.init(
            agent: agent,
            label: json["label"]?.string ?? agent,
            plan: json["plan"]?.string,
            credits: json["credits"]?.string,
            windows: json["windows"]?.array?.map(QuotaWindow.init(json:)) ?? [],
            updatedAt: json["updatedAt"]?.number
        )
    }

    public static func list(_ json: RudderJSON?) -> [AgentQuota]? {
        json?.array?.compactMap(AgentQuota.init(json:))
    }
}

/// One `usage.summary` reply, or several merged.
public struct UsageSummary: Codable, Equatable, Hashable, Sendable {
    public var machineName: String?
    /// Milliseconds since 1970, as the daemon stamped it.
    public var generatedAt: Double?
    public var from: Double?
    public var to: Double?
    public var totals: UsageTotals
    /// Ascending local days, only the days with data.
    public var byDay: [UsageDay]
    public var byAgent: [UsageAgentRow]
    public var byModel: [UsageModelRow]
    /// v53 subscription limits; nil from a daemon that predates them (and in caches written before).
    public var limits: [AgentQuota]?
    /// Local hours with data. Nil when hourly buckets were omitted.
    public var byHour: [UsageHour]?

    public init(
        machineName: String? = nil,
        generatedAt: Double? = nil,
        from: Double? = nil,
        to: Double? = nil,
        totals: UsageTotals = .zero,
        byDay: [UsageDay] = [],
        byAgent: [UsageAgentRow] = [],
        byModel: [UsageModelRow] = [],
        limits: [AgentQuota]? = nil,
        byHour: [UsageHour]? = nil
    ) {
        self.machineName = machineName
        self.generatedAt = generatedAt
        self.from = from
        self.to = to
        self.totals = totals
        self.byDay = byDay
        self.byAgent = byAgent
        self.byModel = byModel
        self.limits = limits
        self.byHour = byHour
    }

    /// Rows that do not parse are dropped; a reply without `totals` is not a summary.
    public init?(json: RudderJSON) {
        guard let totals = json["totals"].flatMap(UsageTotals.init(json:)) else { return nil }
        self.init(
            machineName: json["machine"]?["name"]?.string,
            generatedAt: json["generatedAt"]?.number,
            from: json["range"]?["from"]?.number,
            to: json["range"]?["to"]?.number,
            totals: totals,
            byDay: json["byDay"]?.array?.compactMap(UsageDay.init(json:)) ?? [],
            byAgent: json["byAgent"]?.array?.compactMap(UsageAgentRow.init(json:)) ?? [],
            byModel: json["byModel"]?.array?.compactMap(UsageModelRow.init(json:)) ?? [],
            limits: AgentQuota.list(json["limits"]),
            byHour: json["byHour"]?.array?.compactMap(UsageHour.init(json:))
        )
    }

    /// True when no tokens, turns, sessions, or costs were recorded in any bucket.
    public var isEmpty: Bool {
        totals.isEmpty
            && byDay.allSatisfy(\.totals.isEmpty)
            && byAgent.allSatisfy(\.totals.isEmpty)
            && byModel.allSatisfy(\.totals.isEmpty)
            && (byHour?.allSatisfy(\.totals.isEmpty) ?? true)
    }

    /// Reusable incremental accumulator backing `merge(_:)`.
    public struct Accumulator: Sendable {
        private var totals: UsageTotals = .zero
        private var days: [String: UsageTotals] = [:]
        private var agents: [String: UsageAgentRow] = [:]
        private var models: [String: UsageModelRow] = [:]
        private var hours: [Int: UsageTotals] = [:]
        private var hasHourly = false
        private var generatedAt: Double?
        private var from: Double?
        private var to: Double?

        public init() {}

        public mutating func append(_ summary: UsageSummary) {
            totals = totals.merged(with: summary.totals)
            if let generated = summary.generatedAt {
                generatedAt = generatedAt.map { max($0, generated) } ?? generated
            }
            if let start = summary.from {
                from = from.map { min($0, start) } ?? start
            }
            if let end = summary.to {
                to = to.map { max($0, end) } ?? end
            }
            for day in summary.byDay {
                days[day.day, default: .zero] = days[day.day, default: .zero].merged(with: day.totals)
            }
            for row in summary.byAgent {
                if var existing = agents[row.agent] {
                    existing.totals = existing.totals.merged(with: row.totals)
                    if (existing.label.isEmpty || existing.label == existing.agent),
                       !row.label.isEmpty, row.label != row.agent {
                        existing.label = row.label
                    }
                    agents[row.agent] = existing
                } else {
                    agents[row.agent] = row
                }
            }
            for row in summary.byModel {
                let key = row.agent + "\u{1F}" + row.model
                if var existing = models[key] {
                    existing.totals = existing.totals.merged(with: row.totals)
                    models[key] = existing
                } else {
                    models[key] = row
                }
            }
            if let hourly = summary.byHour {
                hasHourly = true
                Self.mergeHours(hourly, into: &hours)
            }
        }

        fileprivate static func mergeHours(_ hourly: [UsageHour], into hours: inout [Int: UsageTotals]) {
            for row in hourly {
                hours[row.hour, default: .zero] = hours[row.hour, default: .zero].merged(with: row.totals)
            }
        }

        fileprivate static func sortedHours(_ hours: [Int: UsageTotals]) -> [UsageHour] {
            hours.map { UsageHour(hour: $0.key, totals: $0.value) }.sorted { $0.hour < $1.hour }
        }

        public func merged() -> UsageSummary {
            let byHour = hasHourly ? Self.sortedHours(hours) : nil
            return UsageSummary(
                machineName: nil,
                generatedAt: generatedAt,
                from: from,
                to: to,
                totals: totals,
                byDay: days.map { UsageDay(day: $0.key, totals: $0.value) }.sorted { $0.day < $1.day },
                byAgent: agents.values.sorted { ($0.totals.tokens, $1.agent) > ($1.totals.tokens, $0.agent) },
                byModel: models.values.sorted { ($0.totals.tokens, $1.agent, $1.model) > ($1.totals.tokens, $0.agent, $0.model) },
                byHour: byHour
            )
        }
    }

    /// Several computers' summaries of the same range as one: totals added, days merged by date, agents by id,
    /// models by agent + model; groups sorted by tokens (descending) as the daemon sorts them.
    public static func merge(_ summaries: [UsageSummary]) -> UsageSummary {
        if summaries.count == 1 {
            var single = summaries[0]
            if let hourly = single.byHour {
                var hours: [Int: UsageTotals] = [:]
                Accumulator.mergeHours(hourly, into: &hours)
                single.byHour = Accumulator.sortedHours(hours)
            }
            return single
        }
        var accumulator = Accumulator()
        for summary in summaries { accumulator.append(summary) }
        return accumulator.merged()
    }
}

/// Local calendar days as `byDay` spells them.
public enum UsageCalendar {
    /// "YYYY-MM-DD" of `date` in `calendar`'s time zone. The key is the daemon's Gregorian date whatever the phone's
    /// calendar (a Buddhist or Japanese year never matches it).
    public static func dayKey(_ date: Date, calendar: Calendar) -> String {
        dayKey(date, gregorian: gregorian(calendar))
    }

    private static func dayKey(_ date: Date, gregorian cal: Calendar) -> String {
        let parts = cal.dateComponents([.year, .month, .day], from: date)
        let year = parts.year ?? 0
        let month = parts.month ?? 0
        let day = parts.day ?? 0
        guard (0...9999).contains(year), (0...99).contains(month), (0...99).contains(day) else {
            return String(format: "%04d-%02d-%02d", year, month, day)
        }
        let bytes: [UInt8] = [
            UInt8(48 + (year / 1000) % 10),
            UInt8(48 + (year / 100) % 10),
            UInt8(48 + (year / 10) % 10),
            UInt8(48 + year % 10),
            0x2D,
            UInt8(48 + (month / 10) % 10),
            UInt8(48 + month % 10),
            0x2D,
            UInt8(48 + (day / 10) % 10),
            UInt8(48 + day % 10),
        ]
        return String(decoding: bytes, as: UTF8.self)
    }

    /// The local midnight starting `key`, or nil when it is not a date.
    public static func date(_ key: String, calendar: Calendar) -> Date? {
        date(key, gregorian: gregorian(calendar))
    }

    private static func date(_ key: String, gregorian cal: Calendar) -> Date? {
        let raw = key.split(separator: "-", omittingEmptySubsequences: false)
        guard raw.count == 3,
              let year = Int(raw[0]),
              let month = Int(raw[1]), (1...12).contains(month),
              let day = Int(raw[2]), (1...31).contains(day)
        else { return nil }
        return cal.date(from: DateComponents(year: year, month: month, day: day))
    }

    /// A Gregorian calendar in `calendar`'s time zone and week rules.
    static func gregorian(_ calendar: Calendar) -> Calendar {
        guard calendar.identifier != .gregorian else { return calendar }
        var out = Calendar(identifier: .gregorian)
        out.timeZone = calendar.timeZone
        out.firstWeekday = calendar.firstWeekday
        out.minimumDaysInFirstWeek = calendar.minimumDaysInFirstWeek
        out.locale = calendar.locale
        return out
    }

    /// Daily rows added up by week. Each week starts on the calendar's first weekday and is keyed by that day;
    /// ascending, only weeks with data.
    public static func weekly(_ days: [UsageDay], calendar: Calendar) -> [UsageDay] {
        let cal = gregorian(calendar)
        var weeks: [String: UsageTotals] = [:]
        weeks.reserveCapacity(max(1, days.count / 5))
        for day in days {
            guard let parsed = date(day.day, gregorian: cal),
                  let start = cal.dateInterval(of: .weekOfYear, for: parsed)?.start
            else { continue }
            let key = dayKey(start, gregorian: cal)
            weeks[key, default: .zero] = weeks[key, default: .zero].merged(with: day.totals)
        }
        return weeks.map { UsageDay(day: $0.key, totals: $0.value) }.sorted { $0.day < $1.day }
    }
}
