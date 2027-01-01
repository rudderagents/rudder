import Foundation
import Testing
@testable import RudderProtocol

struct ThinkingQuestionTests {
    private func json(_ text: String) throws -> RudderJSON {
        try JSONDecoder().decode(RudderJSON.self, from: Data(text.utf8))
    }

    @Test func structuredReplyRetainsStableIDsAndAnsweredStatus() throws {
        let message = try #require(RudderChatMessage(json: try json(#"{"id":"m","sessionId":"s","seq":1,"kind":"text","role":"assistant","text":"Choose","replyChoices":["Keep","Keep"],"replyQuestion":{"id":"m","prompt":"Choose","options":["Keep","Keep"],"status":"answered","answer":"Keep","selectedOptionIds":{"q":["public"]},"interaction":{"mode":"reply","items":[{"id":"q","question":"Choose","options":[{"id":"private","label":"Keep"},{"id":"public","label":"Keep"}]}]}}}"#)))
        #expect(message.replyQuestion?.interaction?.items.first?.options.map(\.id) == ["private", "public"])
        #expect(message.replyQuestion?.selectedOptionIds["q"] == ["public"])
        #expect(message.replyQuestion?.outcome == .answered)
    }

    @Test func allowsOtherDefaultsToTrueWhenMissing() throws {
        let strict = try #require(RudderQuestionItem(json: try json(#"{"question":"Q","options":[{"label":"a"}],"allowsOther":false}"#)))
        #expect(strict.allowsOther == false)
        let older = try #require(RudderQuestionItem(json: try json(#"{"question":"Q","options":[{"label":"a"}]}"#)))
        #expect(older.allowsOther == true)
    }

    @Test func displaySecondsRoundsAndHidesBelowOneSecond() {
        #expect(RudderReasoning(startedAt: 0, endedAt: 400).displaySeconds == nil)
        #expect(RudderReasoning(startedAt: 0, endedAt: 18_400).displaySeconds == 18)
        #expect(RudderReasoning(startedAt: 0, endedAt: 64_000).displaySeconds == 64)
        #expect(RudderReasoning(startedAt: 0).displaySeconds == nil)
    }

    @Test func outcomeFollowsStatusAndCancelReason() {
        func question(_ status: String, _ reason: String? = nil) -> RudderQuestion {
            RudderQuestion(id: "q", prompt: "Q", options: [], status: status, cancelReason: reason)
        }
        #expect(question("pending").outcome == .pending)
        #expect(question("answered").outcome == .answered)
        #expect(question("cancelled", "withdrawn").outcome == .onComputer)
        #expect(question("cancelled", "superseded").outcome == .superseded)
        #expect(question("cancelled", "interrupted").outcome == .expired)
        #expect(question("cancelled").outcome == .expired)
        #expect(question("expired").outcome == .expired)
    }

    @Test func formPairsOnlyIndependentOptionalTextFields() throws {
        let raw = try json(#"{"version":1,"kind":"form","items":[{"id":"other","question":"Other checks","input":"text","canOmit":true},{"id":"checks","question":"Checks","input":"choice","otherFieldId":"other"},{"id":"unknown","question":"Unknown reference","input":"choice","otherFieldId":"missing"}]}"#)
        let spec = try #require(RudderQuestionAnswerSpec(json: raw))
        #expect(spec.items.count == 3)
        #expect(spec.displayItems.map(\.id) == ["checks", "unknown"])
        #expect(spec.otherField(for: spec.displayItems[0])?.id == "other")
        #expect(spec.otherField(for: spec.displayItems[1]) == nil)
        #expect(RudderQuestionAnswerSpec(json: spec.json) == spec)
        var malformed = spec
        malformed.items[2].otherFieldId = "other"
        #expect(malformed.displayItems.map(\.id) == ["other", "checks", "unknown"])
    }

    @Test func decodesAnswerSpecV1AndEncodesSpecSelections() throws {
        let wire = #"""
        {
          "id": "q-form",
          "prompt": "Confirm?",
          "options": ["Confirm", "Confirm"],
          "status": "answered",
          "answer": "Confirm",
          "answerSpec": {
            "version": 1,
            "kind": "form",
            "intro": "Confirm before deploy",
            "items": [
              {
                "id": "confirm",
                "header": "Action",
                "question": "Confirm?",
                "options": [
                  { "id": "option-0", "label": "Confirm", "description": "Primary" },
                  { "id": "option-1", "label": "Confirm", "description": "Secondary" }
                ],
                "multiSelect": false,
                "allowsOther": false,
                "input": "choice",
                "canOmit": false,
                "hasDefault": false,
                "allowsCombinedAnswer": false
              },
              {
                "id": "extras",
                "header": "Extras",
                "question": "Extra checks?",
                "options": [
                  { "id": "unit", "label": "Unit" },
                  { "id": "smoke", "label": "Smoke" },
                  { "id": "load", "label": "Load" }
                ],
                "multiSelect": true,
                "allowsOther": true,
                "input": "choice",
                "canOmit": true,
                "hasDefault": true,
                "minSelections": 2,
                "maxSelections": 3
              },
              {
                "id": "replicas",
                "question": "Replicas?",
                "input": "integer",
                "canOmit": false,
                "hasDefault": true
              },
              {
                "id": "threshold",
                "question": "Threshold?",
                "input": "number",
                "canOmit": true,
                "hasDefault": false
              },
              {
                "id": "note",
                "question": "Note?",
                "input": "text",
                "canOmit": true,
                "hasDefault": false
              }
            ]
          },
          "specSelections": {
            "confirm": { "optionIds": ["option-1"] },
            "extras": { "text": "custom check" },
            "replicas": { "action": "default" },
            "note": { "action": "omit" }
          }
        }
        """#
        let question = try #require(RudderQuestion(json: try json(wire)))
        let spec = try #require(question.answerSpec)
        #expect(spec.version == 1)
        #expect(spec.kind == .form)
        #expect(spec.intro == "Confirm before deploy")
        #expect(spec.items.count == 5)
        #expect(spec.items[0].options.map(\.id) == ["option-0", "option-1"])
        #expect(spec.items[0].options.map(\.label) == ["Confirm", "Confirm"])
        #expect(spec.items[0].allowsCombinedAnswer == false)
        #expect(spec.items[1].minSelections == 2)
        #expect(spec.items[1].maxSelections == 3)
        #expect(spec.items[2].input == .integer)
        #expect(spec.items[2].hasDefault == true)
        #expect(spec.items[3].input == .number)
        #expect(spec.items[4].input == .text)
        #expect(question.specSelections == [
            "confirm": RudderQuestionSpecSelection(optionIds: ["option-1"]),
            "extras": RudderQuestionSpecSelection(text: "custom check"),
            "replicas": RudderQuestionSpecSelection(action: .default),
            "note": RudderQuestionSpecSelection(action: .omit),
        ])

        let legacy = try #require(RudderQuestion(json: try json(#"{"id":"q0","prompt":"Legacy?","options":["Yes"],"status":"pending"}"#)))
        #expect(legacy.answerSpec == nil)
        #expect(legacy.specSelections.isEmpty)

        let futureVersion = try #require(RudderQuestion(json: try json(#"{"id":"q2","prompt":"Future?","options":["Yes"],"status":"pending","answerSpec":{"version":2,"kind":"form","items":[]}}"#)))
        #expect(futureVersion.answerSpec == nil)

        let unknownInput = try #require(RudderQuestion(json: try json(#"{"id":"q3","prompt":"Date?","options":[],"status":"pending","answerSpec":{"version":1,"kind":"form","items":[{"id":"d","question":"Date?","input":"date","canOmit":true,"hasDefault":false}]}}"#)))
        #expect(unknownInput.answerSpec == nil)

        for kind in ["form", "questions"] {
            let emptyItems = try #require(RudderQuestion(json: try json(#"{"id":"q-empty-\#(kind)","prompt":"Fallback?","options":["Yes"],"status":"pending","answerSpec":{"version":1,"kind":"\#(kind)","items":[]}}"#)))
            #expect(emptyItems.answerSpec == nil)
            #expect(emptyItems.prompt == "Fallback?")
            #expect(emptyItems.options == ["Yes"])
        }
    }

    @Test func optionLabelAndBoilerplateIntroHelpers() {
        #expect(RudderOptionLabel.parse("(Recommended) Skip for now").label == "Skip for now")
        #expect(RudderOptionLabel.parse("(Recommended) Skip for now").recommended)
        #expect(RudderOptionLabel.parse("[recommended] · Use SQLite").label == "Use SQLite")
        #expect(RudderOptionLabel.parse("[recommended] · Use SQLite").recommended)
        #expect(RudderOptionLabel.parse("（推荐）：直接合并").label == "直接合并")
        #expect(RudderOptionLabel.parse("（推荐）：直接合并").recommended)
        #expect(RudderOptionLabel.parse("Red (Recommended)").label == "Red")
        #expect(RudderOptionLabel.parse("Red (Recommended)").recommended)
        #expect(RudderOptionLabel.parse("绿（推荐）").label == "绿")
        #expect(RudderOptionLabel.parse("绿（推荐）").recommended)
        #expect(RudderOptionLabel.parse("Keep (Recommended) settings as they are") == ("Keep (Recommended) settings as they are", false))
        #expect(RudderOptionLabel.parse("(Recommended)") == ("(Recommended)", true))
        #expect(RudderOptionLabel.parse("   ") == ("", false))

        #expect(RudderOptionLabel.isMachineBoilerplateIntro("The agent has a question."))
        #expect(RudderOptionLabel.isMachineBoilerplateIntro("  The agent has 1 question.  "))
        #expect(RudderOptionLabel.isMachineBoilerplateIntro("The agent has 2 questions."))
        #expect(RudderOptionLabel.isMachineBoilerplateIntro("The agent has 12 questions."))
        #expect(!RudderOptionLabel.isMachineBoilerplateIntro("The agent has 0 questions."))
        #expect(!RudderOptionLabel.isMachineBoilerplateIntro("The agent has 02 questions."))
        #expect(!RudderOptionLabel.isMachineBoilerplateIntro("请确认 4 项决策"))
        #expect(!RudderOptionLabel.isMachineBoilerplateIntro("Please answer these 2 questions."))
        #expect(!RudderOptionLabel.isMachineBoilerplateIntro(nil))
        #expect(RudderOptionLabel.strippingLeadingBoilerplateIntro("The agent has 2 questions.\nWhich runtime?") == "Which runtime?")
        #expect(RudderOptionLabel.strippingLeadingBoilerplateIntro("The agent has a question.") == "")
        #expect(RudderOptionLabel.strippingLeadingBoilerplateIntro("Normal line\nSecond line") == "Normal line\nSecond line")
    }
}
