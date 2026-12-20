import Foundation
import Testing
@testable import RudderProtocol

struct ScopedSessionIDTests {
    @Test func equalSessionIDsAcrossComputersRemainDistinct() {
        let a = ScopedSessionID(computerId: "c1", sessionId: "same-uuid")
        let b = ScopedSessionID(computerId: "c2", sessionId: "same-uuid")
        #expect(a != b)
        #expect(Set([a, b]).count == 2)
        #expect(a.compositeKey == "c1::same-uuid")
    }

    @Test func codableRoundTripPreservesComputerAndSessionIDs() throws {
        let id = ScopedSessionID(computerId: "studio-1", sessionId: "sess-42")
        let data = try JSONEncoder().encode(id)
        let decoded = try JSONDecoder().decode(ScopedSessionID.self, from: data)
        #expect(decoded == id)
        #expect(decoded.compositeKey == "studio-1::sess-42")
    }

    @Test func scopedSessionDerivesCompositeIDAndPreservesMetadata() {
        let session = RudderSession(id: "same-uuid", title: "Fix auth", agent: "claude", status: "running", pinned: false, updatedAt: 100)
        let a = ScopedSession(computerId: "c1", computerName: "mac-studio", computerHue: 2, link: .online, session: session)
        let b = ScopedSession(computerId: "c2", computerName: "win-workstation", computerHue: nil, link: .offline, session: session)

        #expect(a.id == ScopedSessionID(computerId: "c1", sessionId: "same-uuid"))
        #expect(b.id == ScopedSessionID(computerId: "c2", sessionId: "same-uuid"))
        #expect(a != b)
        #expect(a.id != b.id)
        #expect(a.computerName == "mac-studio")
        #expect(a.computerHue == 2)
        #expect(a.isOnline)
        #expect(!b.isOnline)
        #expect(a.session == session)
    }
}
