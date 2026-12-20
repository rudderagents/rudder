import os

/// Server-published visual identity for an agent, used by shared views and background layout threads without hardcoding agent IDs.
public struct RudderAgentAppearance: Equatable, Hashable, Sendable {
    public let label: String
    public let monogram: String?
    public let brandColorHint: String?

    public init(label: String, monogram: String? = nil, brandColorHint: String? = nil) {
        self.label = label
        self.monogram = monogram
        self.brandColorHint = brandColorHint
    }
}

/// Thread-safe cache of agent presentation metadata merged from `hello` and `agents.upsert`.
public enum RudderAgentDirectory {
    private static let storage = OSAllocatedUnfairLock<[String: RudderAgentAppearance]>(initialState: [:])

    public static func register(_ agents: [RudderAgent]) {
        guard !agents.isEmpty else { return }
        storage.withLock { state in
            for agent in agents {
                state[agent.id] = RudderAgentAppearance(
                    label: agent.label,
                    monogram: agent.monogram,
                    brandColorHint: agent.brandColorHint
                )
            }
        }
    }

    public static func appearance(for id: String) -> RudderAgentAppearance? {
        storage.withLock { $0[id] }
    }

    public static var registeredIds: [String] {
        storage.withLock { Array($0.keys) }
    }

    public static func resetForTesting() {
        storage.withLock { $0.removeAll() }
    }
}
