import Foundation
import Testing
@testable import RudderProtocol

struct ResolvedSettingsTests {
    private func session(_ json: String) throws -> RudderSession {
        try #require(RudderSession(json: RudderJSON.decodeData(Data(json.utf8))))
    }

    @Test func newDaemonRowCarriesResolved() throws {
        let row = try session(#"""
        {"id":"s1","title":"t","agent":"codex","status":"idle","model":"","effort":"","updatedAt":1,
         "resolved":{"model":{"id":"gpt-6-sol","label":"GPT-6-Sol"},"effort":"high","source":"agent","at":1234}}
        """#)
        #expect(row.model.isEmpty)
        #expect(row.resolved == RudderResolvedSettings(model: .init(id: "gpt-6-sol", label: "GPT-6-Sol"), effort: "high", source: .agent, at: 1234))
    }

    @Test func olderDaemonRowHasNoResolved() throws {
        let row = try session(#"{"id":"s1","title":"t","agent":"claude","status":"idle","model":"opus","effort":"high","updatedAt":1}"#)
        #expect(row.resolved == nil)
        #expect(row.model == "opus")
    }

    @Test func modelsListEffectiveDecodesWithoutTime() throws {
        let reply = try RudderJSON.decodeData(Data(#"""
        {"models":[{"id":"gpt-6.3-astra","label":"GPT-6.3-Astra","isDefault":true}],
         "effective":{"model":{"id":"gpt-6-sol","label":"GPT-6-Sol"},"effort":"high","source":"config"}}
        """#.utf8))
        let effective = try #require(RudderResolvedSettings(json: reply["effective"]))
        #expect(effective.model?.label == "GPT-6-Sol")
        #expect(effective.source == .config)
        #expect(effective.at == nil)
    }

    @Test func unknownSourceReadsAsCatalogAndEmptyValuesAreAbsent() throws {
        let future = try RudderJSON.decodeData(Data(#"{"effort":"low","source":"oracle"}"#.utf8))
        #expect(RudderResolvedSettings(json: future)?.source == .catalog)
        let empty = try RudderJSON.decodeData(Data(#"{"model":{"id":""},"effort":"","source":"agent"}"#.utf8))
        #expect(RudderResolvedSettings(json: empty) == nil)
        #expect(RudderResolvedSettings(json: nil) == nil)
        let labelless = try RudderJSON.decodeData(Data(#"{"model":{"id":"opus"},"source":"session"}"#.utf8))
        #expect(RudderResolvedSettings(json: labelless)?.model == .init(id: "opus", label: "opus"))
    }
}
