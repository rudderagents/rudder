import Foundation

/// Composite primary key scoping a session to its paired computer (`computerId::sessionId`).
public struct ScopedSessionID: Hashable, Codable, Sendable {
    public let computerId: String
    public let sessionId: String

    public init(computerId: String, sessionId: String) {
        self.computerId = computerId
        self.sessionId = sessionId
    }

    public var compositeKey: String {
        "\(computerId)::\(sessionId)"
    }
}

/// Three-state link of one computer slot: not yet judged (`connecting`), live (`online`), or given up (`offline`).
public enum SlotLink: Sendable, Equatable {
    case connecting
    case online
    case offline
}

/// Session list entry decorated with the owning computer's identity and availability.
public struct ScopedSession: Identifiable, Equatable, Hashable, Sendable {
    public var id: ScopedSessionID {
        ScopedSessionID(computerId: computerId, sessionId: session.id)
    }
    public let computerId: String
    public let computerName: String
    public let computerHue: Int?
    public let link: SlotLink
    public var isOnline: Bool { link == .online }
    public let session: RudderSession

    public init(
        computerId: String,
        computerName: String,
        computerHue: Int? = nil,
        link: SlotLink,
        session: RudderSession
    ) {
        self.computerId = computerId
        self.computerName = computerName
        self.computerHue = computerHue
        self.link = link
        self.session = session
    }
}
