import CoreFoundation
import Foundation

/// This app speaks frames `rudderProtocolMin...rudderProtocolVersion`; `rudderProtocolVersion` is the maximum.
public let rudderProtocolMin = 1
public let rudderProtocolVersion = 1

public enum RudderFrameType: String, Codable, Sendable {
    case invoke
    case result
    case error
    case event
    /// A type a newer rudderd sends that this app does not know. The frame still decodes (its `id` may answer a
    /// request) and is skipped; this side never sends it.
    case unknown

    public init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

/// An error reply's body. Never fails to decode: a missing or malformed field must still resolve the request it
/// answers, or the caller would wait out its timeout instead of showing the failure.
public struct RudderErrorBody: Codable, Sendable, Equatable {
    public var code: String
    public var message: String
    public var winnerAgent: String?
    /// `message` as rudderd's copy, for the app to word in its own language. Absent on older daemons.
    public var copy: RudderCopy?

    public init(code: String, message: String, copy: RudderCopy? = nil, winnerAgent: String? = nil) {
        self.code = code
        self.message = message
        self.copy = copy
        self.winnerAgent = winnerAgent
    }

    private enum CodingKeys: String, CodingKey { case code, message, copy, winnerAgent }

    public init(from decoder: Decoder) throws {
        if let container = try? decoder.container(keyedBy: CodingKeys.self) {
            let code = (try? container.decodeIfPresent(String.self, forKey: .code)) ?? nil
            let message = (try? container.decodeIfPresent(String.self, forKey: .message)) ?? nil
            let copy = RudderCopy(json: (try? container.decodeIfPresent(RudderJSON.self, forKey: .copy)) ?? nil)
            self.init(code: code ?? "failed", message: message ?? code ?? "request failed", copy: copy,
                      winnerAgent: try? container.decode(String.self, forKey: .winnerAgent))
        } else {
            let text = try? decoder.singleValueContainer().decode(String.self)
            self.init(code: "failed", message: text ?? "request failed")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(code, forKey: .code)
        try container.encode(message, forKey: .message)
        try container.encodeIfPresent(winnerAgent, forKey: .winnerAgent)
        try container.encodeIfPresent(copy?.json, forKey: .copy)
    }

    init(foundationValue raw: Any) {
        if let dict = raw as? NSDictionary {
            let code = dict["code"] as? String
            let message = dict["message"] as? String
            let copy: RudderCopy? = if let rawCopy = dict["copy"], !(rawCopy is NSNull),
                                       let json = try? RudderJSON.fromFoundation(rawCopy) {
                RudderCopy(json: json)
            } else {
                nil
            }
            self.init(code: code ?? "failed", message: message ?? code ?? "request failed", copy: copy,
                      winnerAgent: dict["winnerAgent"] as? String)
        } else {
            let text = raw as? String
            self.init(code: "failed", message: text ?? "request failed")
        }
    }
}

public struct RudderFrame: Codable, Sendable, Equatable {
    /// Serialized byte cost at the receive boundary. It is local to this package and has no wire meaning.
    package var receivedByteCount: Int?
    /// Raw trailing payload bytes from a `\0RB1` binary frame; never serialized inside JSON.
    public var binaryPayload: Data? = nil

    private enum CodingKeys: String, CodingKey {
        case v, id, type, method, params, result, error, name, payload, eventId, prev, tip
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.v == rhs.v && lhs.id == rhs.id && lhs.type == rhs.type && lhs.method == rhs.method &&
            lhs.params == rhs.params && lhs.result == rhs.result && lhs.error == rhs.error &&
            lhs.name == rhs.name && lhs.payload == rhs.payload && lhs.eventId == rhs.eventId &&
            lhs.prev == rhs.prev && lhs.tip == rhs.tip && lhs.binaryPayload == rhs.binaryPayload
    }

    public var v: Int
    public var id: String
    public var type: RudderFrameType
    public var method: String?
    public var params: [String: RudderJSON]?
    public var result: RudderJSON?
    public var error: RudderErrorBody?
    public var name: String?
    public var payload: RudderJSON?
    /// Event frames: the daemon's event log position, sent back as `hello {lastEventId}` to replay what was missed.
    public var eventId: Int?
    /// message.* events: the event id published before this one in the same session (0 for its first). The ids a
    /// socket sees skip other sessions' events; this chain is what shows one of the open chat's own went missing.
    public var prev: Int?
    /// Global events naming a session: that session's last message.* event id when this one was published.
    public var tip: Int?

    public init(
        v: Int = rudderProtocolVersion,
        id: String,
        type: RudderFrameType,
        method: String? = nil,
        params: [String: RudderJSON]? = nil,
        result: RudderJSON? = nil,
        error: RudderErrorBody? = nil,
        name: String? = nil,
        payload: RudderJSON? = nil,
        eventId: Int? = nil,
        prev: Int? = nil,
        tip: Int? = nil,
        binaryPayload: Data? = nil
    ) {
        self.prev = prev
        self.tip = tip
        self.binaryPayload = binaryPayload
        self.v = v
        self.id = id
        self.type = type
        self.method = method
        self.params = params
        self.result = result
        self.error = error
        self.name = name
        self.payload = payload
        self.eventId = eventId
    }

    private static let maxIntNumber = NSNumber(value: Int.max)
    private static let minIntNumber = NSNumber(value: Int.min)

    public static func invoke(id: String, method: String, params: [String: RudderJSON] = [:]) -> RudderFrame {
        RudderFrame(id: id, type: .invoke, method: method, params: params)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let v = try c.decode(Int.self, forKey: .v)
        guard (rudderProtocolMin...rudderProtocolVersion).contains(v) else {
            throw RudderFrameVersionError(version: v)
        }
        self.v = v
        self.id = try c.decode(String.self, forKey: .id)
        self.type = try c.decode(RudderFrameType.self, forKey: .type)
        self.method = try c.decodeIfPresent(String.self, forKey: .method)
        self.params = try c.decodeIfPresent([String: RudderJSON].self, forKey: .params)
        self.result = try c.decodeIfPresent(RudderJSON.self, forKey: .result)
        self.error = try c.decodeIfPresent(RudderErrorBody.self, forKey: .error)
        self.name = try c.decodeIfPresent(String.self, forKey: .name)
        self.payload = try c.decodeIfPresent(RudderJSON.self, forKey: .payload)
        self.eventId = try c.decodeIfPresent(Int.self, forKey: .eventId)
        self.prev = try c.decodeIfPresent(Int.self, forKey: .prev)
        self.tip = try c.decodeIfPresent(Int.self, forKey: .tip)
        self.binaryPayload = nil
    }
}

public struct RudderFrameVersionError: Error, Sendable, Equatable {
    public let version: Int
    public init(version: Int) { self.version = version }
}

public extension RudderFrame {
    /// Decodes a wire frame via `JSONSerialization` to avoid per-scalar `DecodingError` throws.
    static func decodeData(_ data: Data) throws -> RudderFrame {
        let raw = try JSONSerialization.jsonObject(with: data, options: [])
        guard let object = raw as? NSDictionary else {
            throw DecodingError.typeMismatch([String: Any].self, .init(codingPath: [], debugDescription: "frame must be a JSON object"))
        }
        guard let v = strictInt(object["v"]) else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "missing or invalid frame version"))
        }
        guard (rudderProtocolMin...rudderProtocolVersion).contains(v) else {
            throw RudderFrameVersionError(version: v)
        }
        guard let id = object["id"] as? String else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "missing or invalid frame id"))
        }
        guard let typeRaw = object["type"] as? String else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "missing or invalid frame type"))
        }
        let type = RudderFrameType(rawValue: typeRaw) ?? .unknown

        let method = try optionalString(object["method"], key: "method")
        let params: [String: RudderJSON]? = if let rawParams = object["params"], !(rawParams is NSNull) {
            if let dict = rawParams as? NSDictionary {
                try RudderJSON.fromFoundationObject(dict)
            } else {
                throw DecodingError.typeMismatch([String: RudderJSON].self, .init(codingPath: [], debugDescription: "invalid params"))
            }
        } else {
            nil
        }
        let result: RudderJSON? = if let rawResult = object["result"], !(rawResult is NSNull) {
            try RudderJSON.fromFoundation(rawResult)
        } else {
            nil
        }
        let error: RudderErrorBody? = if let rawError = object["error"], !(rawError is NSNull) {
            RudderErrorBody(foundationValue: rawError)
        } else {
            nil
        }
        let name = try optionalString(object["name"], key: "name")
        let payload: RudderJSON? = if let rawPayload = object["payload"], !(rawPayload is NSNull) {
            try RudderJSON.fromFoundation(rawPayload)
        } else {
            nil
        }
        let eventId = try optionalInt(object["eventId"], key: "eventId")
        let prev = try optionalInt(object["prev"], key: "prev")
        let tip = try optionalInt(object["tip"], key: "tip")

        return RudderFrame(
            v: v, id: id, type: type, method: method, params: params, result: result,
            error: error, name: name, payload: payload, eventId: eventId, prev: prev, tip: tip
        )
    }

    private static func optionalString(_ raw: Any?, key: String) throws -> String? {
        guard let raw, !(raw is NSNull) else { return nil }
        guard let string = raw as? String else {
            throw DecodingError.typeMismatch(String.self, .init(codingPath: [], debugDescription: "invalid \(key)"))
        }
        return string
    }

    private static func optionalInt(_ raw: Any?, key: String) throws -> Int? {
        guard let raw, !(raw is NSNull) else { return nil }
        guard let value = strictInt(raw) else {
            throw DecodingError.typeMismatch(Int.self, .init(codingPath: [], debugDescription: "invalid \(key)"))
        }
        return value
    }

    private static func strictInt(_ raw: Any?) -> Int? {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        if CFNumberIsFloatType(number) {
            let value = number.doubleValue
            guard value.isFinite else { return nil }
            return Int(exactly: value)
        }
        if number.compare(maxIntNumber) == .orderedDescending
            || number.compare(minIntNumber) == .orderedAscending {
            return nil
        }
        return number.intValue
    }
}

public enum RudderBinaryFrameError: Error, Sendable, Equatable {
    case invalidHeaderLength(Int)
    case invalidMagic
}

/// Binary attachment framing (`\0RB1` + 4B BE header length + UTF-8 JSON frame + raw payload bytes).
public enum RudderBinaryFrame {
    public static let magic: [UInt8] = [0x00, 0x52, 0x42, 0x31]
    public static let maxHeaderBytes = 64 * 1024

    public static func isBinary(_ data: Data) -> Bool {
        data.count >= 4 && data.prefix(4).elementsEqual(magic)
    }

    public static func headerSlice(_ data: Data) -> Data? {
        guard data.count >= 8, isBinary(data) else { return nil }
        let s = data.startIndex
        let headerLen = Int(
            (UInt32(data[s + 4]) << 24) |
            (UInt32(data[s + 5]) << 16) |
            (UInt32(data[s + 6]) << 8) |
            UInt32(data[s + 7])
        )
        guard headerLen > 0, headerLen <= maxHeaderBytes, 8 + headerLen <= data.count else { return nil }
        return Data(data[(s + 8)..<(s + 8 + headerLen)])
    }

    public static func encode(headerJSON: Data, payload: Data) throws -> Data {
        guard !headerJSON.isEmpty, headerJSON.count <= maxHeaderBytes else {
            throw RudderBinaryFrameError.invalidHeaderLength(headerJSON.count)
        }
        var out = Data(capacity: 8 + headerJSON.count + payload.count)
        out.append(contentsOf: magic)
        var lenBE = UInt32(headerJSON.count).bigEndian
        withUnsafeBytes(of: &lenBE) { out.append(contentsOf: $0) }
        out.append(headerJSON)
        out.append(payload)
        return out
    }

    public static func decode(_ data: Data) throws -> RudderFrame {
        guard isBinary(data) else { throw RudderBinaryFrameError.invalidMagic }
        guard let headerData = headerSlice(data) else {
            throw RudderBinaryFrameError.invalidHeaderLength(data.count)
        }
        var frame = try RudderFrame.decodeData(headerData)
        let payloadStart = data.startIndex + 8 + headerData.count
        if payloadStart >= data.endIndex {
            frame.binaryPayload = Data()
        } else {
            let slice = data[payloadStart...]
            // Avoid copying the payload buffer unless a huge discarded prefix would pin wasted memory.
            frame.binaryPayload = (payloadStart - data.startIndex > 4096 && payloadStart - data.startIndex > slice.count)
                ? Data(slice)
                : slice
        }
        return frame
    }
}

public enum RudderJSON: Codable, Sendable, Equatable, Hashable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: RudderJSON])
    case array([RudderJSON])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null; return }
        // Each miss throws a DecodingError, so the most common kinds go first: on a 1.3 MB snapshot this order
        // decodes in 30 ms instead of 45 (-O, M5 Max). Bool stays ahead of Double so `true` never reads as a number.
        if let value = try? container.decode(String.self) { self = .string(value); return }
        if let value = try? container.decode([String: RudderJSON].self) { self = .object(value); return }
        if let value = try? container.decode(Bool.self) { self = .bool(value); return }
        if let value = try? container.decode(Double.self) { self = .number(value); return }
        if let value = try? container.decode([RudderJSON].self) { self = .array(value); return }
        throw DecodingError.dataCorruptedError(in: container, debugDescription: "unsupported JSON")
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }

    public func hash(into hasher: inout Hasher) {
        switch self {
        case .string(let value):
            hasher.combine(0 as UInt8)
            hasher.combine(value)
        case .number(let value):
            hasher.combine(1 as UInt8)
            hasher.combine(value)
        case .bool(let value):
            hasher.combine(2 as UInt8)
            hasher.combine(value)
        case .object(let value):
            hasher.combine(3 as UInt8)
            hasher.combine(value.count)
            // Order-independent dictionary hashing so semantically equal JSON objects match.
            var combined = 0
            for (key, element) in value {
                var entry = Hasher()
                entry.combine(key)
                entry.combine(element)
                combined ^= entry.finalize()
            }
            hasher.combine(combined)
        case .array(let value):
            hasher.combine(4 as UInt8)
            hasher.combine(value)
        case .null:
            hasher.combine(5 as UInt8)
        }
    }

    public var string: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var bool: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    public subscript(key: String) -> RudderJSON? {
        if case .object(let object) = self { return object[key] }
        return nil
    }

    public var array: [RudderJSON]? {
        if case .array(let value) = self { return value }
        return nil
    }

    public var object: [String: RudderJSON]? {
        if case .object(let value) = self { return value }
        return nil
    }

    public var number: Double? {
        if case .number(let value) = self { return value }
        return nil
    }

    /// The number truncated toward zero, or nil when it is not a number or does not fit an `Int` (never traps).
    public var int: Int? {
        guard case .number(let value) = self else { return nil }
        return Int(exactly: value.rounded(.towardZero))
    }

    /// Exact integer value, or nil when not a finite whole number fitting in `Int`.
    public var exactInt: Int? {
        guard case .number(let value) = self, value.isFinite else { return nil }
        return Int(exactly: value)
    }
}

public extension RudderJSON {
    static func decodeData(_ data: Data) throws -> RudderJSON {
        let raw = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        return try fromFoundation(raw)
    }

    internal static func fromFoundation(_ raw: Any) throws -> RudderJSON {
        if raw is NSNull { return .null }
        if let string = raw as? String { return .string(string) }
        if let number = raw as? NSNumber {
            // Discriminate CFBoolean before reading doubleValue so true/false never become 1/0 numbers.
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                return .bool(number.boolValue)
            }
            let value = number.doubleValue
            guard value.isFinite else {
                throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "non-finite JSON number"))
            }
            return .number(value)
        }
        if let dict = raw as? NSDictionary {
            return .object(try fromFoundationObject(dict))
        }
        if let array = raw as? NSArray {
            var out: [RudderJSON] = []
            out.reserveCapacity(array.count)
            for element in array {
                out.append(try fromFoundation(element))
            }
            return .array(out)
        }
        throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "unsupported JSON value"))
    }

    internal static func fromFoundationObject(_ dict: NSDictionary) throws -> [String: RudderJSON] {
        var out: [String: RudderJSON] = [:]
        out.reserveCapacity(dict.count)
        for (key, value) in dict {
            guard let stringKey = key as? String else {
                throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "non-string JSON object key"))
            }
            out[stringKey] = try fromFoundation(value)
        }
        return out
    }
}

public struct RudderToolDiff: Equatable, Hashable, Sendable {
    public var path: String
    public var oldText: String?
    public var newText: String?
    public var patch: String?
    // The daemon cut a text field to its 8 KB per-diff budget.
    public var truncated: Bool

    public init(path: String, oldText: String? = nil, newText: String? = nil, patch: String? = nil, truncated: Bool = false) {
        self.path = path
        self.oldText = oldText
        self.newText = newText
        self.patch = patch
        self.truncated = truncated
    }

    public init?(json: RudderJSON) {
        guard let path = json["path"]?.string else { return nil }
        self.init(
            path: path,
            oldText: json["oldText"]?.string,
            newText: json["newText"]?.string,
            patch: json["patch"]?.string,
            truncated: json["truncated"]?.bool ?? false
        )
    }
}

public struct RudderPermissionOption: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var label: String
    // allow_once | allow_always | reject_once | reject_always
    public var kind: String

    public init(id: String, label: String, kind: String) {
        self.id = id
        self.label = label
        self.kind = kind
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, let kind = json["kind"]?.string else { return nil }
        self.init(id: id, label: json["label"]?.string ?? id, kind: kind)
    }

    public var allows: Bool { kind.hasPrefix("allow") }
}

public struct RudderPermission: Equatable, Hashable, Sendable {
    public var id: String
    public var tool: String
    public var title: String
    public var detail: String
    // pending | allowed | denied | expired | cancelled
    public var status: String
    public var kind: String?
    public var options: [RudderPermissionOption]
    public var diffs: [RudderToolDiff]
    // Chosen option id.
    public var decision: String?
    // Id of the tool message (RudderChatMessage.id) this request belongs to.
    public var toolId: String?
    // withdrawn (the agent retracted it) | interrupted (the turn was stopped or ended); with status cancelled.
    public var cancelReason: String?
    /// rudderd's risk tier ("normal" | "modifies" | "irreversible"). A string so a newer tier still decodes; nil from an
    /// older daemon.
    public var risk: String?

    public init(
        id: String,
        tool: String,
        title: String,
        detail: String,
        status: String,
        kind: String? = nil,
        options: [RudderPermissionOption] = [],
        diffs: [RudderToolDiff] = [],
        decision: String? = nil,
        toolId: String? = nil,
        cancelReason: String? = nil,
        risk: String? = nil
    ) {
        self.id = id
        self.tool = tool
        self.title = title
        self.detail = detail
        self.status = status
        self.kind = kind
        self.options = options
        self.diffs = diffs
        self.decision = decision
        self.toolId = toolId
        self.cancelReason = cancelReason
        self.risk = risk
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string,
              let tool = json["tool"]?.string,
              let title = json["title"]?.string,
              let detail = json["detail"]?.string,
              let status = json["status"]?.string
        else { return nil }
        self.init(
            id: id,
            tool: tool,
            title: title,
            detail: detail,
            status: status,
            kind: json["kind"]?.string,
            options: json["options"]?.array?.compactMap(RudderPermissionOption.init(json:)) ?? [],
            diffs: json["diffs"]?.array?.compactMap(RudderToolDiff.init(json:)) ?? [],
            decision: json["decision"]?.string,
            toolId: json["toolId"]?.string,
            cancelReason: json["cancelReason"]?.string,
            risk: json["risk"]?.string
        )
    }

    public var isPending: Bool { status == "pending" }
    public var isCancelled: Bool { status == "cancelled" }
    public var chosenOption: RudderPermissionOption? { options.first { $0.id == decision } }
}

public struct RudderQuestionChoice: Equatable, Hashable, Sendable, Identifiable {
    public var label: String
    public var description: String?
    public var wireID: String?
    public var id: String { wireID ?? label }

    public init(label: String, description: String? = nil, wireID: String? = nil) {
        self.label = label
        self.description = description
        self.wireID = wireID
    }

    init?(json: RudderJSON, requireID: Bool = false) {
        guard let label = json["label"]?.string else { return nil }
        let wireID = json["id"]?.string
        if requireID, wireID?.isEmpty != false { return nil }
        self.init(label: label, description: json["description"]?.string, wireID: wireID)
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = ["label": .string(label)]
        if let wireID { fields["id"] = .string(wireID) }
        if let description { fields["description"] = .string(description) }
        return .object(fields)
    }
}

public struct RudderQuestionItem: Equatable, Hashable, Sendable, Identifiable {
    public var question: String
    public var header: String?
    public var options: [RudderQuestionChoice]
    public var multiSelect: Bool
    /// false: only the option labels are accepted. Missing on the wire (older daemons) reads as true.
    public var allowsOther: Bool
    public var wireID: String?
    public var id: String { wireID ?? question }

    public init(
        question: String,
        header: String? = nil,
        options: [RudderQuestionChoice],
        multiSelect: Bool = false,
        allowsOther: Bool = true,
        wireID: String? = nil
    ) {
        self.question = question
        self.header = header
        self.options = options
        self.multiSelect = multiSelect
        self.allowsOther = allowsOther
        self.wireID = wireID
    }

    public init?(json: RudderJSON) {
        guard let question = json["question"]?.string else { return nil }
        let options = json["options"]?.array?.compactMap { RudderQuestionChoice(json: $0) } ?? []
        self.init(
            question: question,
            header: json["header"]?.string,
            options: options,
            multiSelect: json["multiSelect"]?.bool ?? false,
            allowsOther: json["allowsOther"]?.bool ?? true,
            wireID: json["id"]?.string
        )
    }
}

public struct RudderQuestionInteraction: Equatable, Hashable, Sendable {
    public enum Mode: String, Sendable { case blocking, reply }
    public var mode: Mode
    public var items: [RudderQuestionItem]

    public init(mode: Mode, items: [RudderQuestionItem]) {
        self.mode = mode
        self.items = items
    }

    public init?(json: RudderJSON) {
        guard let value = json["mode"]?.string, let mode = Mode(rawValue: value),
              let raw = json["items"]?.array, !raw.isEmpty else { return nil }
        let items = raw.compactMap(RudderQuestionItem.init(json:))
        guard items.count == raw.count, Set(items.map(\.id)).count == items.count,
              items.allSatisfy({ item in
                  item.wireID?.isEmpty == false && Set(item.options.map(\.id)).count == item.options.count &&
                      item.options.allSatisfy { $0.wireID?.isEmpty == false }
              }) else { return nil }
        self.mode = mode
        self.items = items
    }
}

public struct RudderQuestionAnswerItem: Equatable, Hashable, Sendable, Identifiable {
    public enum Input: String, Sendable, Equatable, Hashable {
        case choice
        case text
        case number
        case integer
    }

    public var id: String
    public var header: String?
    public var question: String
    public var options: [RudderQuestionChoice]
    public var multiSelect: Bool
    public var allowsOther: Bool
    public var input: Input
    public var canOmit: Bool
    public var hasDefault: Bool
    public var minSelections: Int?
    public var maxSelections: Int?
    public var allowsCombinedAnswer: Bool
    public var otherFieldId: String?

    public init(
        id: String,
        header: String? = nil,
        question: String,
        options: [RudderQuestionChoice] = [],
        multiSelect: Bool = false,
        allowsOther: Bool = false,
        input: Input = .choice,
        canOmit: Bool = false,
        hasDefault: Bool = false,
        minSelections: Int? = nil,
        maxSelections: Int? = nil,
        allowsCombinedAnswer: Bool = false,
        otherFieldId: String? = nil
    ) {
        self.id = id
        self.header = header
        self.question = question
        self.options = options
        self.multiSelect = multiSelect
        self.allowsOther = allowsOther
        self.input = input
        self.canOmit = canOmit
        self.hasDefault = hasDefault
        self.minSelections = minSelections
        self.maxSelections = maxSelections
        self.allowsCombinedAnswer = allowsCombinedAnswer
        self.otherFieldId = otherFieldId
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, !id.isEmpty,
              let question = json["question"]?.string,
              let inputRaw = json["input"]?.string,
              let input = Input(rawValue: inputRaw) else { return nil }
        let options: [RudderQuestionChoice]
        if let rawOptions = json["options"], rawOptions != .null {
            guard let array = rawOptions.array else { return nil }
            let parsed = array.compactMap { RudderQuestionChoice(json: $0, requireID: true) }
            guard parsed.count == array.count, Set(parsed.map(\.id)).count == parsed.count else { return nil }
            options = parsed
        } else {
            options = []
        }
        guard let minSelections = Self.optionalCount(json["minSelections"]),
              let maxSelections = Self.optionalCount(json["maxSelections"]) else { return nil }
        if let minSelections, let maxSelections, minSelections > maxSelections { return nil }
        self.init(
            id: id,
            header: json["header"]?.string,
            question: question,
            options: options,
            multiSelect: json["multiSelect"]?.bool ?? false,
            allowsOther: json["allowsOther"]?.bool ?? false,
            input: input,
            canOmit: json["canOmit"]?.bool ?? false,
            hasDefault: json["hasDefault"]?.bool ?? false,
            minSelections: minSelections,
            maxSelections: maxSelections,
            allowsCombinedAnswer: json["allowsCombinedAnswer"]?.bool ?? false,
            otherFieldId: json["otherFieldId"]?.string
        )
    }

    private static func optionalCount(_ raw: RudderJSON?) -> Int?? {
        guard let raw, raw != .null else { return .some(nil) }
        guard let value = raw.exactInt, value >= 0 else { return nil }
        return .some(value)
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = [
            "id": .string(id),
            "question": .string(question),
            "options": .array(options.map(\.json)),
            "multiSelect": .bool(multiSelect),
            "allowsOther": .bool(allowsOther),
            "input": .string(input.rawValue),
            "canOmit": .bool(canOmit),
            "hasDefault": .bool(hasDefault),
        ]
        if let header { fields["header"] = .string(header) }
        if let minSelections { fields["minSelections"] = .number(Double(minSelections)) }
        if let maxSelections { fields["maxSelections"] = .number(Double(maxSelections)) }
        if allowsCombinedAnswer { fields["allowsCombinedAnswer"] = .bool(true) }
        if let otherFieldId { fields["otherFieldId"] = .string(otherFieldId) }
        return .object(fields)
    }
}

public struct RudderQuestionAnswerSpec: Equatable, Hashable, Sendable {
    public enum Kind: String, Sendable, Equatable, Hashable {
        case questions
        case form
    }

    public var version: Int
    public var kind: Kind
    public var intro: String?
    public var items: [RudderQuestionAnswerItem]

    public init(version: Int = 1, kind: Kind, intro: String? = nil, items: [RudderQuestionAnswerItem]) {
        self.version = version
        self.kind = kind
        self.intro = intro
        self.items = items
    }

    public func otherField(for item: RudderQuestionAnswerItem) -> RudderQuestionAnswerItem? {
        guard kind == .form, item.input == .choice, let id = item.otherFieldId,
              items.count(where: { $0.input == .choice && $0.otherFieldId == id }) == 1 else { return nil }
        return items.first { $0.id == id && $0.input == .text && $0.canOmit && !$0.hasDefault }
    }

    public var displayItems: [RudderQuestionAnswerItem] {
        let companions = Set(items.compactMap { otherField(for: $0)?.id })
        return items.filter { !companions.contains($0.id) }.map { item in
            var display = item
            display.otherFieldId = otherField(for: item)?.id
            if display.otherFieldId != nil { display.allowsOther = true }
            return display
        }
    }

    public init?(json: RudderJSON) {
        guard let version = json["version"]?.exactInt, version >= 1,
              let kindRaw = json["kind"]?.string, let kind = Kind(rawValue: kindRaw),
              let rawItems = json["items"]?.array, !rawItems.isEmpty else { return nil }
        let items = rawItems.compactMap(RudderQuestionAnswerItem.init(json:))
        guard items.count == rawItems.count, Set(items.map(\.id)).count == items.count else { return nil }
        self.init(version: version, kind: kind, intro: json["intro"]?.string, items: items)
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = [
            "version": .number(Double(version)),
            "kind": .string(kind.rawValue),
            "items": .array(items.map(\.json)),
        ]
        if let intro { fields["intro"] = .string(intro) }
        return .object(fields)
    }
}

public struct RudderQuestionSpecSelection: Equatable, Hashable, Sendable {
    public enum Action: String, Sendable, Equatable, Hashable {
        case omit
        case `default`
    }

    public var optionIds: [String]?
    public var text: String?
    public var action: Action?

    public init(optionIds: [String]? = nil, text: String? = nil, action: Action? = nil) {
        self.optionIds = optionIds
        self.text = text
        self.action = action
    }

    public init?(json: RudderJSON) {
        guard case .object(let object) = json else { return nil }
        let optionIds: [String]?
        if let rawIDs = object["optionIds"], rawIDs != .null {
            guard let array = rawIDs.array else { return nil }
            let strings = array.compactMap(\.string)
            guard strings.count == array.count else { return nil }
            optionIds = strings
        } else {
            optionIds = nil
        }
        let text: String?
        if let rawText = object["text"], rawText != .null {
            guard let string = rawText.string else { return nil }
            text = string
        } else {
            text = nil
        }
        let action: Action?
        if let rawAction = object["action"], rawAction != .null {
            guard let string = rawAction.string, let parsed = Action(rawValue: string) else { return nil }
            action = parsed
        } else {
            action = nil
        }
        guard optionIds != nil || text != nil || action != nil else { return nil }
        self.init(optionIds: optionIds, text: text, action: action)
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = [:]
        if let optionIds { fields["optionIds"] = .array(optionIds.map(RudderJSON.string)) }
        if let text { fields["text"] = .string(text) }
        if let action { fields["action"] = .string(action.rawValue) }
        return .object(fields)
    }
}

// MARK: - Unified Reply Card (v210 / Stage 2)

public enum RudderReplyCardOrigin: String, Codable, Hashable, Sendable {
    case `protocol`
    case inferred
}

public enum RudderReplyCardKind: String, Codable, Hashable, Sendable {
    case question
    case choice
    case confirm
}

public enum RudderReplyCardStatus: String, Codable, Hashable, Sendable {
    case pending
    case answered
    case expired
}

public struct RudderReplyCardOption: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var detail: String?
    public var marker: String?
    public var recommended: Bool
    public var sendText: String?

    public init(
        id: String,
        label: String,
        detail: String? = nil,
        marker: String? = nil,
        recommended: Bool = false,
        sendText: String? = nil
    ) {
        self.id = id
        self.label = label
        self.detail = detail
        self.marker = marker
        self.recommended = recommended
        self.sendText = sendText
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, !id.isEmpty,
              let label = json["label"]?.string, !label.isEmpty else { return nil }
        self.init(
            id: id,
            label: label,
            detail: json["detail"]?.string,
            marker: json["marker"]?.string,
            recommended: json["recommended"]?.bool == true,
            sendText: json["sendText"]?.string
        )
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = ["id": .string(id), "label": .string(label)]
        if let detail { fields["detail"] = .string(detail) }
        if let marker { fields["marker"] = .string(marker) }
        if recommended { fields["recommended"] = .bool(true) }
        if let sendText { fields["sendText"] = .string(sendText) }
        return .object(fields)
    }
}

public struct RudderReplyCardItem: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var question: String?
    public var header: String?
    public var multiSelect: Bool
    public var allowsOther: Bool
    public var options: [RudderReplyCardOption]

    public init(
        id: String,
        question: String? = nil,
        header: String? = nil,
        multiSelect: Bool = false,
        allowsOther: Bool = false,
        options: [RudderReplyCardOption]
    ) {
        self.id = id
        self.question = question
        self.header = header
        self.multiSelect = multiSelect
        self.allowsOther = allowsOther
        self.options = options
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, !id.isEmpty,
              let rawOptions = json["options"]?.array else { return nil }
        let options = rawOptions.compactMap(RudderReplyCardOption.init(json:))
        guard options.count == rawOptions.count else { return nil }
        self.init(
            id: id,
            question: json["question"]?.string,
            header: json["header"]?.string,
            multiSelect: json["multiSelect"]?.bool == true,
            allowsOther: json["allowsOther"]?.bool == true,
            options: options
        )
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = [
            "id": .string(id),
            "options": .array(options.map(\.json)),
        ]
        if let question { fields["question"] = .string(question) }
        if let header { fields["header"] = .string(header) }
        if multiSelect { fields["multiSelect"] = .bool(true) }
        if allowsOther { fields["allowsOther"] = .bool(true) }
        return .object(fields)
    }
}

public struct RudderReplyCardActor: Equatable, Hashable, Sendable {
    public var deviceId: String
    public var kind: String
    public var via: String?

    public init(deviceId: String, kind: String, via: String? = nil) {
        self.deviceId = deviceId
        self.kind = kind
        self.via = via
    }

    public init?(json: RudderJSON) {
        guard let deviceId = json["deviceId"]?.string, !deviceId.isEmpty,
              let kind = json["kind"]?.string, !kind.isEmpty else { return nil }
        self.init(deviceId: deviceId, kind: kind, via: json["via"]?.string.flatMap { $0.isEmpty ? nil : $0 })
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = ["deviceId": .string(deviceId), "kind": .string(kind)]
        if let via { fields["via"] = .string(via) }
        return .object(fields)
    }
}

public enum RudderReplyCardAnswer: Hashable, Sendable, Codable {
    case option(cardID: String, itemID: String, optionID: String)
    case text(cardID: String, itemID: String, text: String)

    public var cardID: String {
        switch self {
        case .option(let cardID, _, _), .text(let cardID, _, _): cardID
        }
    }

    public var itemID: String {
        switch self {
        case .option(_, let itemID, _), .text(_, let itemID, _): itemID
        }
    }

    public var json: RudderJSON {
        switch self {
        case .option(let cardID, let itemID, let optionID):
            .object(["cardId": .string(cardID), "itemId": .string(itemID), "optionId": .string(optionID)])
        case .text(let cardID, let itemID, let text):
            .object(["cardId": .string(cardID), "itemId": .string(itemID), "text": .string(text)])
        }
    }
}

public struct RudderReplyCard: Equatable, Hashable, Sendable, Identifiable {
    public var version: Int
    public var id: String
    public var origin: RudderReplyCardOrigin
    public var kind: RudderReplyCardKind
    public var status: RudderReplyCardStatus
    public var deliveryPending: Bool
    public var items: [RudderReplyCardItem]
    public var selectedOptionIds: [String: [String]]
    public var answerTexts: [String: String]
    public var answeredBy: RudderReplyCardActor?

    public init(
        version: Int = 1,
        id: String,
        origin: RudderReplyCardOrigin,
        kind: RudderReplyCardKind,
        status: RudderReplyCardStatus,
        deliveryPending: Bool = false,
        items: [RudderReplyCardItem],
        selectedOptionIds: [String: [String]] = [:],
        answerTexts: [String: String] = [:],
        answeredBy: RudderReplyCardActor? = nil
    ) {
        self.version = version
        self.id = id
        self.origin = origin
        self.kind = kind
        self.status = status
        self.deliveryPending = deliveryPending
        self.items = items
        self.selectedOptionIds = selectedOptionIds
        self.answerTexts = answerTexts
        self.answeredBy = answeredBy
    }

    public init?(json: RudderJSON) {
        guard let version = json["version"]?.exactInt, version >= 1,
              let id = json["id"]?.string, !id.isEmpty,
              let originRaw = json["origin"]?.string, let origin = RudderReplyCardOrigin(rawValue: originRaw),
              let kindRaw = json["kind"]?.string, let kind = RudderReplyCardKind(rawValue: kindRaw),
              let statusRaw = json["status"]?.string, let status = RudderReplyCardStatus(rawValue: statusRaw),
              let rawItems = json["items"]?.array, !rawItems.isEmpty else { return nil }
        let items = rawItems.compactMap(RudderReplyCardItem.init(json:))
        guard items.count == rawItems.count else { return nil }
        let selected: [String: [String]]
        if case .object(let raw) = json["selectedOptionIds"] {
            var map: [String: [String]] = [:]
            for (k, v) in raw {
                guard let arr = v.array, arr.allSatisfy({ $0.string != nil }) else { return nil }
                map[k] = arr.compactMap(\.string)
            }
            selected = map
        } else {
            selected = [:]
        }
        let texts: [String: String]
        if case .object(let raw) = json["answerTexts"] {
            var map: [String: String] = [:]
            for (k, v) in raw {
                guard let str = v.string else { return nil }
                map[k] = str
            }
            texts = map
        } else {
            texts = [:]
        }
        self.init(
            version: version,
            id: id,
            origin: origin,
            kind: kind,
            status: status,
            deliveryPending: json["deliveryPending"]?.bool == true,
            items: items,
            selectedOptionIds: selected,
            answerTexts: texts,
            answeredBy: json["answeredBy"].flatMap(RudderReplyCardActor.init(json:))
        )
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = [
            "version": .number(Double(version)),
            "id": .string(id),
            "origin": .string(origin.rawValue),
            "kind": .string(kind.rawValue),
            "status": .string(status.rawValue),
            "items": .array(items.map(\.json)),
        ]
        if deliveryPending { fields["deliveryPending"] = .bool(true) }
        if !selectedOptionIds.isEmpty {
            fields["selectedOptionIds"] = .object(selectedOptionIds.mapValues { .array($0.map(RudderJSON.string)) })
        }
        if !answerTexts.isEmpty {
            fields["answerTexts"] = .object(answerTexts.mapValues(RudderJSON.string))
        }
        if let answeredBy { fields["answeredBy"] = answeredBy.json }
        return .object(fields)
    }

    /// Projects a protocol question `RudderReplyCard` into `RudderQuestion` for multi-item `question.respond` rendering.
    public func asRudderQuestion() -> RudderQuestion? {
        guard origin == .protocol, kind == .question, !items.isEmpty else { return nil }
        let qItems = items.map { item in
            RudderQuestionItem(
                question: item.question ?? "",
                header: item.header,
                options: item.options.map { RudderQuestionChoice(label: $0.label, description: $0.detail, wireID: $0.id) },
                multiSelect: item.multiSelect,
                allowsOther: item.allowsOther,
                wireID: item.id
            )
        }
        let interaction = RudderQuestionInteraction(mode: .reply, items: qItems)
        var qAnswers: [String: [String]] = [:]
        var answerSummaryParts: [String] = []
        for item in qItems {
            var chosen: [String] = []
            if let optionIDs = selectedOptionIds[item.id] {
                chosen.append(contentsOf: optionIDs.compactMap { oid in
                    item.options.first(where: { $0.id == oid })?.label
                })
            }
            if let text = answerTexts[item.id], !text.isEmpty {
                chosen.append(text)
            }
            if !chosen.isEmpty {
                qAnswers[item.question] = chosen
                answerSummaryParts.append(chosen.joined(separator: ", "))
            }
        }
        let firstItem = qItems[0]
        return RudderQuestion(
            id: id,
            prompt: firstItem.question,
            options: firstItem.options.map(\.label),
            status: status.rawValue,
            answer: answerSummaryParts.isEmpty ? nil : answerSummaryParts.joined(separator: " · "),
            questions: qItems,
            answers: qAnswers,
            interaction: interaction,
            deliveryPending: deliveryPending,
            selectedOptionIds: selectedOptionIds
        )
    }
}

// Most transcript rows have no question. Keep optional protocol metadata out of their inline footprint.
private indirect enum QuestionStorage<Value: Hashable & Sendable>: Hashable, Sendable {
    case stored(Value)

    var value: Value {
        switch self { case .stored(let value): value }
    }
}

public struct RudderQuestion: Equatable, Hashable, Sendable {
    public var id: String
    // First question; older daemons send only this.
    public var prompt: String
    public var options: [String]
    public var status: String
    public var answer: String?
    // Always at least one item: older payloads are lifted from prompt/options.
    public var questions: [RudderQuestionItem]
    // Keyed by question text; single-select answers are one-element arrays.
    public var answers: [String: [String]]
    // withdrawn | interrupted; with status cancelled.
    public var cancelReason: String?
    private struct Metadata: Hashable, Sendable {
        var interaction: RudderQuestionInteraction?
        var deliveryPending = false
        var selectedOptionIds: [String: [String]] = [:]
        var answerSpec: RudderQuestionAnswerSpec?
        var specSelections: [String: RudderQuestionSpecSelection] = [:]
    }

    private var metadata: QuestionStorage<Metadata>?

    public var interaction: RudderQuestionInteraction? { metadata?.value.interaction }
    public var deliveryPending: Bool { metadata?.value.deliveryPending ?? false }
    public var selectedOptionIds: [String: [String]] {
        get { metadata?.value.selectedOptionIds ?? [:] }
        set {
            var value = metadata?.value ?? Metadata()
            value.selectedOptionIds = newValue
            metadata = value == Metadata() ? nil : .stored(value)
        }
    }
    public var answerSpec: RudderQuestionAnswerSpec? { metadata?.value.answerSpec }
    public var specSelections: [String: RudderQuestionSpecSelection] {
        get { metadata?.value.specSelections ?? [:] }
        set {
            var value = metadata?.value ?? Metadata()
            value.specSelections = newValue
            metadata = value == Metadata() ? nil : .stored(value)
        }
    }

    public init(
        id: String,
        prompt: String,
        options: [String],
        status: String,
        answer: String? = nil,
        questions: [RudderQuestionItem] = [],
        answers: [String: [String]] = [:],
        cancelReason: String? = nil,
        interaction: RudderQuestionInteraction? = nil,
        deliveryPending: Bool = false,
        selectedOptionIds: [String: [String]] = [:],
        answerSpec: RudderQuestionAnswerSpec? = nil,
        specSelections: [String: RudderQuestionSpecSelection] = [:]
    ) {
        self.id = id
        self.prompt = prompt
        self.options = options
        self.status = status
        self.answer = answer
        self.questions = interaction?.items ?? (questions.isEmpty
            ? [RudderQuestionItem(question: prompt, options: options.map { RudderQuestionChoice(label: $0) })]
            : questions)
        self.answers = answers
        self.cancelReason = cancelReason
        let value = Metadata(
            interaction: interaction,
            deliveryPending: deliveryPending,
            selectedOptionIds: selectedOptionIds,
            answerSpec: answerSpec,
            specSelections: specSelections
        )
        metadata = value == Metadata() ? nil : .stored(value)
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, let prompt = json["prompt"]?.string, let status = json["status"]?.string else { return nil }
        var answers: [String: [String]] = [:]
        if case .object(let raw) = json["answers"] {
            for (key, value) in raw {
                if let single = value.string { answers[key] = [single] }
                else if let many = value.array?.compactMap(\.string) { answers[key] = many }
            }
        }
        let selected: [String: [String]]
        if case .object(let raw) = json["selectedOptionIds"] {
            selected = raw.mapValues { $0.array?.compactMap(\.string) ?? [] }
        } else {
            selected = [:]
        }
        let specSelections: [String: RudderQuestionSpecSelection]
        if case .object(let raw) = json["specSelections"] {
            var decoded: [String: RudderQuestionSpecSelection] = [:]
            for (key, value) in raw {
                if let selection = RudderQuestionSpecSelection(json: value) {
                    decoded[key] = selection
                }
            }
            specSelections = decoded
        } else {
            specSelections = [:]
        }
        self.init(
            id: id,
            prompt: prompt,
            options: json["options"]?.array?.compactMap(\.string) ?? [],
            status: status,
            answer: json["answer"]?.string,
            questions: json["questions"]?.array?.compactMap(RudderQuestionItem.init(json:)) ?? [],
            answers: answers,
            cancelReason: json["cancelReason"]?.string,
            interaction: json["interaction"].flatMap(RudderQuestionInteraction.init(json:)),
            deliveryPending: json["deliveryPending"]?.bool ?? false,
            selectedOptionIds: selected,
            answerSpec: json["answerSpec"].flatMap(RudderQuestionAnswerSpec.init(json:)),
            specSelections: specSelections
        )
    }

    public var isPending: Bool { status == "pending" }

    public enum Outcome: Equatable, Sendable { case pending, answered, onComputer, superseded, expired }

    /// answered → .answered; cancelled + withdrawn (handled on the computer) → .onComputer;
    /// cancelled + superseded (the user sent a new message instead; the turn goes on) → .superseded;
    /// cancelled for any other reason, or expired → .expired.
    public var outcome: Outcome {
        switch status {
        case "pending": .pending
        case "answered": .answered
        case "cancelled" where cancelReason == "withdrawn": .onComputer
        case "cancelled" where cancelReason == "superseded": .superseded
        default: .expired
        }
    }
}

/// Zero-regex label and boilerplate-intro helpers shared by iOS, Mac, and Watch (`v294`).
public enum RudderOptionLabel {
    public static let recommendationTags = [
        "（推荐）", "(推荐)", "【推荐】",
        "(Recommended)", "(recommended)", "[Recommended]", "[recommended]",
    ]

    private static func isLeadingSeparator(_ ch: Character) -> Bool {
        ch.isWhitespace || ch == "·" || ch == ":" || ch == "：" || ch == "-" || ch == "—"
    }

    /// Parses a leading or trailing recommendation tag without touching mid-sentence occurrences or wire text.
    public static func parse(_ raw: String) -> (label: String, recommended: Bool) {
        let whole = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !whole.isEmpty else { return ("", false) }
        for tag in recommendationTags {
            if whole.hasPrefix(tag) {
                var rest = whole.dropFirst(tag.count)
                while let first = rest.first, isLeadingSeparator(first) {
                    rest = rest.dropFirst()
                }
                let trimmed = String(rest).trimmingCharacters(in: .whitespacesAndNewlines)
                return (trimmed.isEmpty ? whole : trimmed, true)
            }
            if whole.hasSuffix(tag) {
                let trimmed = String(whole.dropLast(tag.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                return (trimmed.isEmpty ? whole : trimmed, true)
            }
        }
        return (whole, false)
    }

    /// Matches Antigravity's exact machine envelope `"The agent has a question."` / `"The agent has N question(s)."`
    /// using O(1) prefix/suffix/digit checks (no regex allocation).
    public static func isMachineBoilerplateIntro(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "The agent has a question." { return true }
        let prefix = "The agent has "
        guard trimmed.hasPrefix(prefix) else { return false }
        let afterPrefix = trimmed.dropFirst(prefix.count)
        let digits: Substring
        if afterPrefix.hasSuffix(" questions.") {
            digits = afterPrefix.dropLast(" questions.".count)
        } else if afterPrefix.hasSuffix(" question.") {
            digits = afterPrefix.dropLast(" question.".count)
        } else {
            return false
        }
        guard let first = digits.first, first.isASCII, first >= "1", first <= "9" else { return false }
        return digits.allSatisfy { $0.isASCII && $0.isNumber }
    }

    /// Strips a leading machine-envelope boilerplate line from legacy non-`answerSpec` prompts persisted before v294.
    public static func strippingLeadingBoilerplateIntro(_ raw: String) -> String {
        if let newline = raw.firstIndex(of: "\n") {
            let firstLine = String(raw[..<newline])
            let rest = raw[raw.index(after: newline)...].trimmingCharacters(in: .whitespacesAndNewlines)
            if isMachineBoilerplateIntro(firstLine), !rest.isEmpty {
                return rest
            }
        }
        return isMachineBoilerplateIntro(raw) ? "" : raw
    }
}

public struct RudderToolCall: Equatable, Hashable, Sendable {
    public var id: String
    public var tool: String
    public var title: String
    public var detail: String
    // pending | running | completed | failed | declined | cancelled
    public var status: String
    // read | edit | execute | search | fetch | think | other
    public var kind: String
    public var output: String?
    public var exitCode: Int?
    public var diffs: [RudderToolDiff]
    // The daemon cut output to 4 KB.
    public var outputTruncated: Bool

    public init(
        id: String,
        tool: String,
        title: String,
        detail: String,
        status: String,
        kind: String = "other",
        output: String? = nil,
        exitCode: Int? = nil,
        diffs: [RudderToolDiff] = [],
        outputTruncated: Bool = false
    ) {
        self.id = id
        self.tool = tool
        self.title = title
        self.detail = detail
        self.status = status
        self.kind = kind
        self.output = output
        self.exitCode = exitCode
        self.diffs = diffs
        self.outputTruncated = outputTruncated
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, let tool = json["tool"]?.string else { return nil }
        let status = json["status"]?.string ?? "running"
        self.init(
            id: id,
            tool: tool,
            title: json["title"]?.string ?? tool,
            detail: json["detail"]?.string ?? "",
            // "done" only appears on rows written before the unified event model.
            status: status == "done" ? "completed" : status,
            kind: json["kind"]?.string ?? "other",
            output: json["output"]?.string,
            exitCode: json["exitCode"]?.int,
            diffs: json["diffs"]?.array?.compactMap(RudderToolDiff.init(json:)) ?? [],
            outputTruncated: json["outputTruncated"]?.bool ?? false
        )
    }
}

public struct RudderReasoning: Equatable, Hashable, Sendable {
    // Milliseconds since 1970, daemon clock.
    public var startedAt: Double
    public var endedAt: Double?

    public init(startedAt: Double, endedAt: Double? = nil) {
        self.startedAt = startedAt
        self.endedAt = endedAt
    }

    public init?(json: RudderJSON) {
        guard let startedAt = json["startedAt"]?.number, startedAt.isFinite else { return nil }
        let endedAt = json["endedAt"]?.number.flatMap { $0.isFinite ? $0 : nil }
        self.init(startedAt: startedAt, endedAt: endedAt)
    }

    public var isThinking: Bool { endedAt == nil }
    public var seconds: Double? {
        guard startedAt.isFinite, let endedAt, endedAt.isFinite else { return nil }
        let value = max(0, endedAt - startedAt) / 1000
        return value.isFinite ? value : nil
    }
    /// Rounded seconds the card shows; nil below one second or for rows without timestamps (older daemons).
    public var displaySeconds: Int? {
        guard let seconds, seconds.isFinite, seconds >= 1 else { return nil }
        return Int(exactly: seconds.rounded()) ?? Int.max
    }
}

public struct RudderPlanEntry: Equatable, Hashable, Sendable {
    public var content: String
    // pending | in_progress | completed
    public var status: String

    public init(content: String, status: String) {
        self.content = content
        self.status = status
    }
}

public struct RudderPlan: Equatable, Hashable, Sendable {
    public var entries: [RudderPlanEntry]

    public init(entries: [RudderPlanEntry]) {
        self.entries = entries
    }

    public init?(json: RudderJSON) {
        guard let rows = json["entries"]?.array else { return nil }
        self.init(entries: rows.compactMap { row in
            row["content"]?.string.map { RudderPlanEntry(content: $0, status: row["status"]?.string ?? "pending") }
        })
    }
}

// Session totals; counters add up per turn, context fields are the latest snapshot.
public struct RudderUsage: Equatable, Hashable, Sendable {
    public var inputTokens: Int?
    public var outputTokens: Int?
    public var cacheReadTokens: Int?
    public var cacheWriteTokens: Int?
    public var reasoningTokens: Int?
    public var costUsd: Double?
    public var contextObservedAt: Int?
    public var contextUsed: Int?
    public var contextSize: Int?

    public init(
        inputTokens: Int? = nil,
        outputTokens: Int? = nil,
        cacheReadTokens: Int? = nil,
        cacheWriteTokens: Int? = nil,
        reasoningTokens: Int? = nil,
        costUsd: Double? = nil,
        contextObservedAt: Int? = nil,
        contextUsed: Int? = nil,
        contextSize: Int? = nil
    ) {
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheWriteTokens = cacheWriteTokens
        self.reasoningTokens = reasoningTokens
        self.costUsd = costUsd
        self.contextObservedAt = contextObservedAt
        self.contextUsed = contextUsed
        self.contextSize = contextSize
    }

    public init(json: RudderJSON?) {
        func int(_ key: String) -> Int? { json?[key]?.int }
        self.init(
            inputTokens: int("inputTokens"),
            outputTokens: int("outputTokens"),
            cacheReadTokens: int("cacheReadTokens"),
            cacheWriteTokens: int("cacheWriteTokens"),
            reasoningTokens: int("reasoningTokens"),
            costUsd: json?["costUsd"]?.number,
            contextObservedAt: int("contextObservedAt"),
            contextUsed: int("contextUsed"),
            contextSize: int("contextSize")
        )
    }

    public var isEmpty: Bool { self == RudderUsage() }
}

public struct RudderAgentCapabilities: Equatable, Hashable, Sendable {
    public var reasoning: Bool
    public var steer: Bool
    public var interrupt: Bool
    public var plan: Bool
    public var question: Bool
    // tokens | context | both | none
    public var usage: String
    public var reportsUsageCapability: Bool
    public var excludesContext: Bool { reportsUsageCapability && ["tokens", "none"].contains(usage) }
    // static | dynamic
    public var models: String
    public var efforts: Bool
    public var permissionModes: [String]
    /// The agent's permission-mode list; from older daemons, `permissionModes` with no copy.
    public var modes: [RudderPermissionModeInfo]
    /// The agent approves tools itself and cannot be told to ask over its protocol.
    public var autoApproval: Bool
    /// The agent says it takes images in a prompt (Copilot). Claude, Codex and Grok are in `ImageCapability` already.
    public var images: Bool
    /// True when the agent names/groups its own modes (ACP agents other than Grok/Copilot).
    public var modesNamedByAgent: Bool?
    /// How handoff loads an external session's history ("whole" or "paged").
    public var historyPaging: String?

    public init(json: RudderJSON?) {
        reasoning = json?["reasoning"]?.bool ?? false
        steer = json?["steer"]?.bool ?? false
        interrupt = json?["interrupt"]?.bool ?? false
        plan = json?["plan"]?.bool ?? false
        question = json?["question"]?.bool ?? false
        reportsUsageCapability = json?["usage"]?.string != nil
        usage = json?["usage"]?.string ?? "none"
        models = json?["models"]?.string ?? "static"
        efforts = json?["efforts"]?.bool ?? false
        permissionModes = json?["permissionModes"]?.array?.compactMap(\.string) ?? ["ask"]
        let modes = json?["modes"]?.array?.compactMap(RudderPermissionModeInfo.init(json:)) ?? []
        self.modes = modes.isEmpty ? permissionModes.map { RudderPermissionModeInfo(id: $0, label: $0) } : modes
        autoApproval = json?["autoApproval"]?.bool ?? false
        images = json?["images"]?.bool ?? false
        modesNamedByAgent = json?["modesNamedByAgent"]?.bool
        historyPaging = json?["historyPaging"]?.string
    }
}

/// How far a permission mode lets the agent act on its own. `caution` and `danger` are confirmed before switching.
public enum RudderPermissionRisk: String, Sendable {
    case normal, caution, danger
}

/// One entry of an agent's permission-mode list (`capabilities.modes`, `models.list` → `modes`).
/// `ask`, `acceptEdits` and `plan` mean the same for every agent that has them; other ids belong to one agent.
/// `native` is the agent's own name for the mode; `fromAgent` marks a label and description the agent sent itself.
public struct RudderPermissionModeInfo: Equatable, Hashable, Sendable, Identifiable {
    /// v225 2852: the modes the draft paints red (the CLI default, which may skip approvals, allow-all and every
    /// danger mode). They keep the red tone, the shield glyph and the spoken 「有风险」 suffix. Confirmation
    /// gating still follows `risk`.
    public var isRisky: Bool { risk == .danger || id == "native" || id == "bypassPermissions" }
    /// The tone rows and pop-ups paint: red for risky modes, plain for the rest.
    public var styleRisk: RudderPermissionRisk { isRisky ? .danger : .normal }
    public var id: String
    public var label: String
    public var description: String?
    public var risk: RudderPermissionRisk
    /// Switching to it restarts the agent process (the conversation is resumed).
    public var restart: Bool
    public var native: String?
    public var fromAgent: Bool
    public var localizedLabels: [String: String]
    public var localizedDescriptions: [String: String]

    public init(id: String, label: String, description: String? = nil, risk: RudderPermissionRisk = .normal,
                restart: Bool = false, native: String? = nil, fromAgent: Bool = false,
                localizedLabels: [String: String] = [:], localizedDescriptions: [String: String] = [:]) {
        self.id = id
        self.label = label
        self.description = description
        self.risk = risk
        self.restart = restart
        self.native = native
        self.fromAgent = fromAgent
        self.localizedLabels = localizedLabels
        self.localizedDescriptions = localizedDescriptions
    }

    private static func localizedMap(_ value: RudderJSON?) -> [String: String] {
        guard let object = value?.object else { return [:] }
        var map: [String: String] = [:]
        for (locale, entry) in object {
            if let text = entry.string, !text.isEmpty {
                map[locale] = text
            }
        }
        return map
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, !id.isEmpty else { return nil }
        self.init(
            id: id,
            label: json["label"]?.string ?? id,
            description: json["description"]?.string,
            risk: json["risk"]?.string.flatMap(RudderPermissionRisk.init(rawValue:)) ?? .normal,
            restart: json["restart"]?.bool ?? false,
            native: json["native"]?.string,
            fromAgent: json["fromAgent"]?.bool ?? false,
            localizedLabels: Self.localizedMap(json["labels"]),
            localizedDescriptions: Self.localizedMap(json["descriptions"])
        )
    }
}

public struct RudderAgent: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var label: String
    // fake | claude | codex | acp
    public var transport: String
    public var experimental: Bool
    public var available: Bool
    public var unavailableReason: String?
    /// r48: not_installed · auth_required · failed; v83: outdated. Nil on an older daemon (the phone reads the reason text then).
    public var unavailableCode: String?
    /// `unavailableReason` as a code the app words in its own language. Nil on an older daemon.
    public var unavailableCopy: RudderCopy?
    public var capabilities: RudderAgentCapabilities
    /// The agent CLI's version ("2.1.4"). Nil until a probe has landed, or when the daemon is older.
    public var version: String?
    /// v71: the agent's own settings pin its permission mode (Grok `permission_mode = "always-approve"`) and
    /// Rudder cannot change it. Nil when nothing is pinned, or on an older daemon.
    public var permissionLock: RudderPermissionLock?
    /// v83: the oldest CLI version Rudder supports ("0.52.0"). Sent whenever the daemon knows one.
    public var minimumVersion: String?
    /// v83: the command that upgrades the CLI. Only when outdated and the daemon knows how it was installed.
    public var upgradeCommand: String?
    /// Short glyph mark sent by daemon for unknown/custom agents.
    public var monogram: String?
    /// Curated brand hue hint sent by daemon for unknown/custom agents.
    public var brandColorHint: String?

    /// v83: installed but older than `minimumVersion`; one command fixes it.
    public var isOutdated: Bool { unavailableCode == "outdated" }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string else { return nil }
        self.id = id
        self.label = json["label"]?.string ?? id
        self.transport = json["transport"]?.string ?? ""
        self.experimental = json["experimental"]?.bool ?? false
        self.available = json["available"]?.bool ?? false
        self.unavailableReason = json["unavailableReason"]?.string
        self.unavailableCode = json["unavailableCode"]?.string
        self.unavailableCopy = RudderCopy(json: json["unavailableCopy"])
        self.capabilities = RudderAgentCapabilities(json: json["capabilities"])
        self.version = json["version"]?.string
        self.permissionLock = RudderPermissionLock(json: json["permissionLock"])
        self.minimumVersion = json["minimumVersion"]?.string
        self.upgradeCommand = json["upgradeCommand"]?.string
        let rawMonogram = json["monogram"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.monogram = rawMonogram?.isEmpty == false ? rawMonogram : nil
        let rawHint = json["brandColorHint"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.brandColorHint = rawHint?.isEmpty == false ? rawHint : nil
    }
}

/// `hello.agents[].permissionLock` (r70, v71).
public struct RudderPermissionLock: Equatable, Hashable, Sendable {
    /// Only "always-approve" today.
    public var mode: String
    /// The settings file that pins it (`~/.grok/config.toml`).
    public var source: String

    public init(mode: String, source: String) {
        self.mode = mode
        self.source = source
    }

    public init?(json: RudderJSON?) {
        guard let mode = json?["mode"]?.string, !mode.isEmpty else { return nil }
        self.mode = mode
        self.source = json?["source"]?.string ?? ""
    }

    /// The approve-everything lock: Rudder's ask modes do not apply, plan still does.
    public var approvesEverything: Bool { mode == "always-approve" }
}

public struct RudderSkill: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var trigger: String
    public var title: String
    public var detail: String

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string,
              let trigger = json["trigger"]?.string,
              let title = json["title"]?.string
        else { return nil }
        self.id = id
        self.trigger = trigger
        self.title = title
        self.detail = json["detail"]?.string ?? ""
    }
}

/// One entry of the composer's `/` list (`commands.list`). `insert` is what goes into the message:
/// `/name`, or `$name` for Codex skills. `source`: `project`, `user`, `plugin:<name>` or `agent`.
public struct RudderCommand: Equatable, Hashable, Sendable, Identifiable {
    public enum Kind: String, Sendable { case skill, command }

    public var name: String
    public var insert: String
    public var kind: Kind
    public var description: String?
    public var source: String
    public var id: String { name }

    public init(name: String, insert: String, kind: Kind, description: String? = nil, source: String) {
        self.name = name
        self.insert = insert
        self.kind = kind
        self.description = description
        self.source = source
    }

    public init?(json: RudderJSON) {
        guard let name = json["name"]?.string, !name.isEmpty,
              let insert = json["insert"]?.string, !insert.isEmpty,
              let kind = json["kind"]?.string.flatMap(Kind.init(rawValue:))
        else { return nil }
        self.init(name: name, insert: insert, kind: kind, description: json["description"]?.string, source: json["source"]?.string ?? "agent")
    }
}

public struct RudderModelChoice: Equatable, Hashable, Sendable, Identifiable, Codable {
    public var id: String
    public var label: String
    public var description: String?

    public init(id: String, label: String, description: String? = nil) {
        self.id = id
        self.label = label
        self.description = description
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, !id.isEmpty else { return nil }
        self.init(id: id, label: json["label"]?.string ?? id, description: json["description"]?.string)
    }
}

public struct RudderModel: Equatable, Hashable, Sendable, Identifiable, Codable {
    public var id: String
    public var label: String
    public var efforts: [String]
    public var defaultEffort: String?
    /// The agent's own default model (Codex `model/list` isDefault).
    public var isDefault: Bool
    public var description: String?
    public var contextWindows: [Int]
    public var speeds: [RudderModelChoice]
    public var defaultSpeed: String?
    /// Copilot: premium requests per message (`_meta.copilotUsage` 「14x」 → 14) and its price category
    /// (low · medium · high · very_high).
    public var multiplier: Double?
    public var priceTier: String?
    /// Derived by rudderd from the id prefix for multi-vendor lists (Copilot): the vendor group, the family whose
    /// older versions fold, and the version within it.
    public var vendor: String?
    public var family: String?
    public var version: String?

    public init(id: String, label: String, efforts: [String] = [], defaultEffort: String? = nil, isDefault: Bool = false,
                description: String? = nil, contextWindows: [Int] = [], speeds: [RudderModelChoice] = [],
                defaultSpeed: String? = nil, multiplier: Double? = nil, priceTier: String? = nil,
                vendor: String? = nil, family: String? = nil, version: String? = nil) {
        self.id = id
        self.label = label
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.isDefault = isDefault
        self.description = description
        self.contextWindows = contextWindows
        self.speeds = speeds
        self.defaultSpeed = defaultSpeed
        self.multiplier = multiplier
        self.priceTier = priceTier
        self.vendor = vendor
        self.family = family
        self.version = version
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string else { return nil }
        self.init(
            id: id,
            label: json["label"]?.string ?? id,
            efforts: json["efforts"]?.array?.compactMap(\.string) ?? [],
            defaultEffort: json["defaultEffort"]?.string,
            isDefault: json["isDefault"]?.bool ?? false,
            description: json["description"]?.string,
            contextWindows: json["contextWindows"]?.array?.compactMap(\.int) ?? [],
            speeds: json["speeds"]?.array?.compactMap(RudderModelChoice.init(json:)) ?? [],
            defaultSpeed: json["defaultSpeed"]?.string,
            multiplier: json["multiplier"]?.number,
            priceTier: json["priceTier"]?.string,
            vendor: json["vendor"]?.string,
            family: json["family"]?.string,
            version: json["version"]?.string
        )
    }
}

/// What a session really runs with (session `resolved`), or what a new one in that folder would (`models.list` →
/// `effective`). rudderd's single resolver (`session/effective-settings.ts`) fills it; older daemons omit both, and
/// the app then falls back to the model list's `isDefault` / `defaultEffort`. `session.model` / `effort` still hold the
/// user's choice, '' meaning follow the agent.
public struct RudderResolvedSettings: Equatable, Hashable, Sendable, Codable {
    /// Where a value came from, strongest first: the agent's own report, the user's choice, the agent's config, the
    /// model list's guess. `source` is the weakest among the fields present; a name a newer daemon adds reads as `catalog`.
    public enum Source: String, Equatable, Hashable, Sendable, Codable {
        case agent, session, config, catalog

        /// A name this build does not know (a newer daemon, or a cache file written by a newer app) reads as
        /// `catalog`, so one value never drops a whole cache file.
        public init(from decoder: any Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Source(rawValue: raw) ?? .catalog
        }
    }

    public struct Model: Equatable, Hashable, Sendable, Codable {
        public var id: String
        public var label: String

        public init(id: String, label: String) {
            self.id = id
            self.label = label
        }
    }

    public var model: Model?
    public var effort: String?
    public var source: Source
    /// Daemon milliseconds when the agent reported it (or the row's update time). nil on `models.list` → `effective`.
    public var at: Double?

    public init(model: Model? = nil, effort: String? = nil, source: Source, at: Double? = nil) {
        self.model = model
        self.effort = effort
        self.source = source
        self.at = at
    }

    /// nil when absent (older daemons) or when it names neither a model nor an effort.
    public init?(json: RudderJSON?) {
        guard let json, case .object = json else { return nil }
        let model = json["model"].flatMap { entry -> Model? in
            guard let id = entry["id"]?.string, !id.isEmpty else { return nil }
            return Model(id: id, label: entry["label"]?.string ?? id)
        }
        let effort = json["effort"]?.string.flatMap { $0.isEmpty ? nil : $0 }
        guard model != nil || effort != nil else { return nil }
        self.init(
            model: model,
            effort: effort,
            source: json["source"]?.string.flatMap(Source.init(rawValue:)) ?? .catalog,
            at: json["at"]?.number
        )
    }
}

/// Effort levels the way the picker lists them: by known strength (minimal < low < medium < high < xhigh < max < ultra),
/// then any level Rudder does not know in the agent's order (Grok lists its levels strongest first).
public enum RudderEffort {
    public static let known = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]

    public static func sorted(_ levels: [String]) -> [String] {
        var seen = Set<String>()
        let unique = levels.filter { seen.insert($0).inserted }
        let ranked = unique.filter(known.contains).sorted { known.firstIndex(of: $0)! < known.firstIndex(of: $1)! }
        return ranked + unique.filter { !known.contains($0) }
    }
}

public struct RudderFileEntry: Equatable, Hashable, Sendable, Identifiable {
    public var name: String
    public var path: String
    public var directory: Bool
    public var size: Int

    public var id: String { path }

    public init(name: String, path: String, directory: Bool = false, size: Int = 0) {
        self.name = name
        self.path = path
        self.directory = directory
        self.size = size
    }

    public init?(json: RudderJSON) {
        guard let name = json["name"]?.string, let path = json["path"]?.string else { return nil }
        self.name = name
        self.path = path
        self.directory = json["directory"]?.bool ?? false
        self.size = json["size"]?.int ?? 0
    }
}

/// `fs.read`: a file's text (first 32 KB), its full size, and whether the daemon judged it binary (no text sent).
public struct RudderFileContent: Equatable, Sendable {
    public var path: String
    public var text: String
    public var truncated: Bool
    public var bytes: Int
    public var binary: Bool

    public init(path: String, text: String, truncated: Bool = false, bytes: Int = 0, binary: Bool = false) {
        self.path = path
        self.text = text
        self.truncated = truncated
        self.bytes = bytes
        self.binary = binary
    }

    public init?(json: RudderJSON) {
        guard let path = json["path"]?.string else { return nil }
        let text = json["text"]?.string ?? ""
        self.init(
            path: path,
            text: text,
            truncated: json["truncated"]?.bool ?? false,
            bytes: json["bytes"]?.int ?? text.utf8.count,
            binary: json["binary"]?.bool ?? false
        )
    }
}

/// One changed path in `git.status` `files[]`. `status` is the summary letter (M A D R C U ?); counts are
/// `git diff --numstat` against HEAD, absent for untracked and binary files.
public struct RudderGitFile: Equatable, Hashable, Sendable, Identifiable {
    /// Relative to `git.status`'s `root`: the repository top, or the workspace when it is a folder inside a repository.
    public var path: String
    public var origPath: String?
    public var status: String
    public var index: String?
    public var worktree: String?
    public var staged: Bool
    public var unstaged: Bool
    public var added: Int?
    public var removed: Int?
    public var binary: Bool

    public var id: String { path }
    public var untracked: Bool { status == "?" }

    public init(path: String, origPath: String? = nil, status: String, index: String? = nil, worktree: String? = nil,
                staged: Bool = false, unstaged: Bool = false, added: Int? = nil, removed: Int? = nil, binary: Bool = false) {
        self.path = path
        self.origPath = origPath
        self.status = status
        self.index = index
        self.worktree = worktree
        self.staged = staged
        self.unstaged = unstaged
        self.added = added
        self.removed = removed
        self.binary = binary
    }

    public init?(json: RudderJSON) {
        guard let path = json["path"]?.string, let status = json["status"]?.string else { return nil }
        let idx = json["index"]?.string
        let wt = json["worktree"]?.string
        let derivedStaged = idx.map { $0 != "." && $0 != "?" && $0 != "!" } ?? false
        let derivedUnstaged = wt.map { $0 != "." } ?? false
        self.init(
            path: path,
            origPath: json["origPath"]?.string,
            status: status,
            index: idx,
            worktree: wt,
            staged: json["staged"]?.bool ?? derivedStaged,
            unstaged: json["unstaged"]?.bool ?? derivedUnstaged,
            added: json["added"]?.int,
            removed: json["removed"]?.int,
            binary: json["binary"]?.bool ?? false
        )
    }
}

/// `git.status`'s structured fields. A daemon older than them sends only `text`: `files` is then empty and
/// `structured` is false.
public struct RudderGitStatus: Equatable, Sendable {
    public var root: String
    /// nil when HEAD is detached.
    public var branch: String?
    public var oid: String?
    public var upstream: String?
    public var ahead: Int
    public var behind: Int
    public var files: [RudderGitFile]
    public var filesTruncated: Bool
    public var structured: Bool
    public var stagedCount: Int
    public var unstagedCount: Int
    public var untrackedCount: Int
    public var conflictedCount: Int
    public var defaultBranch: String?
    public var isDefaultBranch: Bool
    public var hasRemote: Bool
    public var aheadOfDefault: Int?

    public init(root: String, branch: String?, oid: String? = nil, upstream: String? = nil, ahead: Int = 0, behind: Int = 0,
                files: [RudderGitFile], filesTruncated: Bool = false, structured: Bool = true,
                stagedCount: Int? = nil, unstagedCount: Int? = nil, untrackedCount: Int? = nil, conflictedCount: Int? = nil,
                defaultBranch: String? = nil, isDefaultBranch: Bool? = nil,
                hasRemote: Bool = true, aheadOfDefault: Int? = nil) {
        self.root = root
        self.branch = branch
        self.oid = oid
        self.upstream = upstream
        self.ahead = ahead
        self.behind = behind
        self.files = files
        self.filesTruncated = filesTruncated
        self.structured = structured
        self.stagedCount = stagedCount ?? files.filter(\.staged).count
        self.unstagedCount = unstagedCount ?? files.filter { !$0.untracked && $0.unstaged }.count
        self.untrackedCount = untrackedCount ?? files.filter(\.untracked).count
        self.conflictedCount = conflictedCount ?? files.filter { $0.status == "U" }.count
        self.defaultBranch = defaultBranch
        self.isDefaultBranch = isDefaultBranch ?? (branch.map { $0 == defaultBranch || $0 == "main" || $0 == "master" } ?? false)
        self.hasRemote = hasRemote
        self.aheadOfDefault = aheadOfDefault
    }

    public init(json: RudderJSON) {
        self.init(
            root: json["root"]?.string ?? json["cwd"]?.string ?? "",
            branch: json["branch"]?.string,
            oid: json["oid"]?.string,
            upstream: json["upstream"]?.string,
            ahead: json["ahead"]?.int ?? 0,
            behind: json["behind"]?.int ?? 0,
            files: json["files"]?.array?.compactMap(RudderGitFile.init(json:)) ?? [],
            filesTruncated: json["filesTruncated"]?.bool ?? false,
            structured: json["files"] != nil,
            stagedCount: json["stagedCount"]?.int,
            unstagedCount: json["unstagedCount"]?.int,
            untrackedCount: json["untrackedCount"]?.int,
            conflictedCount: json["conflictedCount"]?.int,
            defaultBranch: json["defaultBranch"]?.string,
            isDefaultBranch: json["isDefaultBranch"]?.bool,
            hasRemote: json["hasRemote"]?.bool ?? true,
            aheadOfDefault: json["aheadOfDefault"]?.int
        )
    }

    /// Tracked changes; untracked paths are listed but not counted (the design's「4 处改动」beside five rows).
    public var changeCount: Int { files.filter { !$0.untracked }.count }
}

/// `git.diff` with `file`: one file's unified diff against HEAD (untracked files as all-added), cut at 64 KB.
public struct RudderGitPatch: Equatable, Sendable {
    public var path: String
    public var patch: String
    public var truncated: Bool
    public var binary: Bool
    public var untracked: Bool

    public init(path: String, patch: String, truncated: Bool = false, binary: Bool = false, untracked: Bool = false) {
        self.path = path
        self.patch = patch
        self.truncated = truncated
        self.binary = binary
        self.untracked = untracked
    }

    public init?(json: RudderJSON) {
        guard let path = json["path"]?.string, let patch = json["patch"]?.string else { return nil }
        self.init(
            path: path,
            patch: patch,
            truncated: json["truncated"]?.bool ?? false,
            binary: json["binary"]?.bool ?? false,
            untracked: json["untracked"]?.bool ?? false
        )
    }
}

public struct RudderScheduled: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var sessionId: String
    public var text: String
    public var fireAt: Double
    public var createdAt: Double?
    public var status: String

    public init(id: String, sessionId: String, text: String, fireAt: Double, createdAt: Double? = nil, status: String = "pending") {
        self.id = id
        self.sessionId = sessionId
        self.text = text
        self.fireAt = fireAt
        self.createdAt = createdAt
        self.status = status
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string,
              let sessionId = json["sessionId"]?.string,
              let text = json["text"]?.string
        else { return nil }
        self.id = id
        self.sessionId = sessionId
        self.text = text
        self.createdAt = json["createdAt"]?.number
        self.fireAt = json["fireAt"]?.number ?? 0
        self.status = json["status"]?.string ?? "pending"
    }
}

public struct RudderDraft: Equatable, Hashable, Sendable, Identifiable {
    public var sessionId: String
    public var text: String
    public var updatedAt: Double
    public var id: String { sessionId }

    public init?(json: RudderJSON) {
        guard let sessionId = json["sessionId"]?.string, let text = json["text"]?.string else { return nil }
        self.sessionId = sessionId
        self.text = text
        self.updatedAt = json["updatedAt"]?.number ?? 0
    }
}

public struct RudderMachine: Equatable, Hashable, Sendable {
    public var name: String
    public var cwd: String
    /// The daemon user's home directory, for `~` abbreviations; nil from daemons that predate it.
    public var home: String?
    /// `process.platform` (`darwin`, `win32`, …); nil from daemons before v49. Known before the first perf sample.
    public var platform: String?
    /// Marketing name and OS version, once the computer's perf sampler has read them.
    public var model: String?
    public var osVersion: String?
    /// r73 A / B: the computer continues a turn by itself after a usage limit resets / after it restarts. Nil from
    /// daemons that predate the settings (the phone then shows neither the switches nor the error card's line).
    public var autoResumeLimits: Bool?
    public var continueAfterRestart: Bool?
    /// v262: whether paired phones may preview loopback ports over the encrypted tunnel.
    public var localPreviewEnabled: Bool?

    public init(name: String, cwd: String, home: String? = nil, platform: String? = nil, model: String? = nil, osVersion: String? = nil,
                autoResumeLimits: Bool? = nil, continueAfterRestart: Bool? = nil, localPreviewEnabled: Bool? = nil) {
        self.name = name
        self.cwd = cwd
        self.home = home
        self.platform = platform
        self.model = model
        self.osVersion = osVersion
        self.autoResumeLimits = autoResumeLimits
        self.continueAfterRestart = continueAfterRestart
        self.localPreviewEnabled = localPreviewEnabled
    }

    public init?(json: RudderJSON) {
        guard let name = json["name"]?.string else { return nil }
        self.init(
            name: name, cwd: json["cwd"]?.string ?? "", home: json["home"]?.string,
            platform: json["platform"]?.string, model: json["model"]?.string, osVersion: json["osVersion"]?.string,
            autoResumeLimits: json["autoResumeLimits"]?.bool, continueAfterRestart: json["continueAfterRestart"]?.bool,
            localPreviewEnabled: json["localPreviewEnabled"]?.bool
        )
    }
}

/// One image the agent returned. The bytes stay on the computer; the phone downloads them by `id`.
public struct RudderAgentImage: Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var bytes: Int
    public var mediaType: String
    public var width: Int
    public var height: Int
    /// the file's base name when the picture is a file the agent wrote (the bubble captions it). Nil for a
    /// generated image (Codex `imageGeneration`) and on older daemons.
    public var fileName: String?
    /// The file's path in the session folder, as rudderd attached it: a reply that names the same file shows it here,
    /// not again as a file card (r75). Nil for a generated image and on older daemons.
    public var sourcePath: String?
    /// The ways the turn named this file (a bare name, a path as written), as rudderd resolved them: the reply that used
    /// those words shows no file card for them. Empty for a generated image and on older daemons.
    public var mentions: [RudderImageMention]
    /// v169: a JPEG at most 32 px on its longest side, shown blurred until the picture arrives. Nil on older daemons,
    /// off macOS, and for anything over `previewMaxBytes`.
    public var preview: Data?

    public static let previewMaxBytes = 2048

    public init(id: String, name: String, bytes: Int, mediaType: String, width: Int, height: Int, fileName: String? = nil,
                sourcePath: String? = nil, mentions: [RudderImageMention] = [], preview: Data? = nil) {
        self.id = id
        self.name = name
        self.bytes = bytes
        self.mediaType = mediaType
        self.width = width
        self.height = height
        self.fileName = fileName
        self.sourcePath = sourcePath
        self.mentions = mentions
        self.preview = preview
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string,
              let name = json["name"]?.string,
              let mediaType = json["mediaType"]?.string,
              let width = json["width"]?.int, width > 0,
              let height = json["height"]?.int, height > 0
        else { return nil }
        let fileName = json["fileName"]?.string.flatMap { $0.isEmpty ? nil : $0 }
        self.init(id: id, name: name, bytes: json["bytes"]?.int ?? 0, mediaType: mediaType, width: width, height: height,
                  fileName: fileName, sourcePath: json["sourcePath"]?.string.flatMap { $0.isEmpty ? nil : $0 },
                  mentions: json["mentions"]?.array?.compactMap(RudderImageMention.init(json:)) ?? [],
                  preview: json["preview"]?.string.flatMap { Data(base64Encoded: $0) }.flatMap { $0.count <= Self.previewMaxBytes ? $0 : nil })
    }
}

/// One way a turn named an attached picture: the words, and the daemon message that used them (nil: a path a tool
/// wrote, which names the file for the whole turn).
public struct RudderImageMention: Equatable, Hashable, Sendable {
    public var path: String
    public var messageId: String?

    public init(path: String, messageId: String? = nil) {
        self.path = path
        self.messageId = messageId
    }

    public init?(json: RudderJSON) {
        guard let path = json["path"]?.string, !path.isEmpty else { return nil }
        self.init(path: path, messageId: json["messageId"]?.string.flatMap { $0.isEmpty ? nil : $0 })
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = ["path": .string(path)]
        if let messageId { fields["messageId"] = .string(messageId) }
        return .object(fields)
    }
}

/// A file the user sent with a message (`attachments` on a user text row). The bytes stay on the computer.
public struct RudderMessageAttachment: Equatable, Sendable, Identifiable, Codable {
    public var id: String
    public var name: String
    public var bytes: Int
    /// r75: an image's pixel size, read from its header when rudderd saved it, so a photo is laid out at its own aspect
    /// before its bytes arrive. Nil for other files and for messages from before r75.
    public var width: Int?
    public var height: Int?

    public init(id: String, name: String, bytes: Int, width: Int? = nil, height: Int? = nil) {
        self.id = id
        self.name = name
        self.bytes = bytes
        self.width = width
        self.height = height
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, let name = json["name"]?.string else { return nil }
        let width = json["width"]?.int, height = json["height"]?.int
        let sized = (width ?? 0) > 0 && (height ?? 0) > 0
        self.init(id: id, name: name, bytes: json["bytes"]?.int ?? 0, width: sized ? width : nil, height: sized ? height : nil)
    }

    /// a long paste the phone sent as `paste-HHmm.txt` (`paste-HHmm-2.txt` within the same minute).
    public var isPaste: Bool { Self.isPasteName(name) }

    public static func isPasteName(_ name: String) -> Bool {
        let utf8 = name.utf8
        // Minimum: "paste-" (6) + 4 digits + ".txt" (4) = 14 bytes.
        guard utf8.count >= 14,
              utf8.starts(with: "paste-".utf8),
              utf8.suffix(4).elementsEqual(".txt".utf8) else { return false }
        let bodyEnd = utf8.index(utf8.endIndex, offsetBy: -4)
        var index = utf8.index(utf8.startIndex, offsetBy: 6)
        for _ in 0..<4 {
            let b = utf8[index]
            guard b >= 48 && b <= 57 else { return false }
            utf8.formIndex(after: &index)
        }
        if index == bodyEnd { return true }
        guard utf8[index] == UInt8(ascii: "-") else { return false }
        utf8.formIndex(after: &index)
        guard index < bodyEnd else { return false }
        while index < bodyEnd {
            let b = utf8[index]
            guard b >= 48 && b <= 57 else { return false }
            utf8.formIndex(after: &index)
        }
        return true
    }
}

public struct RudderCompaction: Equatable, Sendable {
    public var state: String
    public var trigger: String
    public var startedAt: Double?
    public var tokensBefore: Int?
    public var tokensAfter: Int?
    public var count: Int

    public init(state: String, trigger: String, startedAt: Double? = nil, tokensBefore: Int? = nil,
                tokensAfter: Int? = nil, count: Int = 0) {
        self.state = state
        self.trigger = trigger
        self.startedAt = startedAt
        self.tokensBefore = tokensBefore
        self.tokensAfter = tokensAfter
        self.count = count
    }

    public init?(json: RudderJSON?) {
        guard let json, let state = json["state"]?.string, let trigger = json["trigger"]?.string else { return nil }
        self.state = state
        self.trigger = trigger
        self.startedAt = json["startedAt"]?.number
        self.tokensBefore = json["tokensBefore"]?.int
        self.tokensAfter = json["tokensAfter"]?.int
        self.count = json["count"]?.int ?? 0
    }
}

/// r48: why a turn failed, on an `error` row. Absent on a plain error and on older daemons.
public struct RudderTurnLimitRecovery: Hashable, Sendable {
    public var turnId: String
    public var action: String
    public var reservation: String
    public var resetsAt: Double?

    public init(turnId: String, action: String = "continue", reservation: String = "none", resetsAt: Double? = nil) {
        self.turnId = turnId
        self.action = action
        self.reservation = reservation
        self.resetsAt = resetsAt
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = ["turnId": .string(turnId), "action": .string(action), "reservation": .string(reservation)]
        if let resetsAt { fields["resetsAt"] = .number(resetsAt) }
        return .object(fields)
    }

    public init?(json: RudderJSON?) {
        guard let turnId = json?["turnId"]?.string, !turnId.isEmpty,
              let action = json?["action"]?.string, ["continue", "resend"].contains(action),
              let reservation = json?["reservation"]?.string,
              ["none", "armed", "cancelled", "dispatched"].contains(reservation) else { return nil }
        self.turnId = turnId
        self.action = action
        self.reservation = reservation
        self.resetsAt = json?["resetsAt"]?.number
    }
}

public enum RudderAgentError: Equatable, Sendable {
    /// Milliseconds since 1970 on the daemon clock, when the agent said.
    case usageLimit(resetsAt: Double?)
    case authRequired(command: String?)
    case agentExited(exitCode: Int?, detail: String?)

    public init?(json: RudderJSON?) {
        guard let json, let code = json["code"]?.string else { return nil }
        switch code {
        case "usage_limit": self = .usageLimit(resetsAt: json["resetsAt"]?.number)
        case "auth_required": self = .authRequired(command: json["command"]?.string)
        case "agent_exited": self = .agentExited(exitCode: json["exitCode"]?.int, detail: json["detail"]?.string)
        default: return nil
        }
    }

    public var json: RudderJSON {
        switch self {
        case .usageLimit(let resetsAt):
            var fields: [String: RudderJSON] = ["code": .string("usage_limit")]
            if let resetsAt { fields["resetsAt"] = .number(resetsAt) }
            return .object(fields)
        case .authRequired(let command):
            var fields: [String: RudderJSON] = ["code": .string("auth_required")]
            if let command { fields["command"] = .string(command) }
            return .object(fields)
        case .agentExited(let exitCode, let detail):
            var fields: [String: RudderJSON] = ["code": .string("agent_exited")]
            if let exitCode { fields["exitCode"] = .number(Double(exitCode)) }
            if let detail { fields["detail"] = .string(detail) }
            return .object(fields)
        }
    }
}

/// Text rudderd wrote for the phone (an error row, a notice, an agent's unavailable reason) as a stable code with its
/// arguments (`rudderd/src/phone-copy.ts`). The app words a code it knows in its own language; `text` is rudderd's
/// Simplified Chinese, shown for a code it does not know. Absent on older daemons.
public struct RudderCopy: Equatable, Hashable, Sendable {
    private static let wording = WordingSlot()

    /// How copy reads in the app's language (`RudderLocalization.wordCopy` sets it at launch). Unset: rudderd's text.
    public static func setWording(_ word: @escaping @Sendable (RudderCopy) -> String) {
        wording.set(word)
    }

    /// This copy in the app's language, or rudderd's text before a wording is set.
    public var worded: String { Self.wording.get()?(self) ?? text }

    private final class WordingSlot: @unchecked Sendable {
        private let lock = NSLock()
        private var word: (@Sendable (RudderCopy) -> String)?
        func set(_ word: @escaping @Sendable (RudderCopy) -> String) { lock.withLock { self.word = word } }
        func get() -> (@Sendable (RudderCopy) -> String)? { lock.withLock { word } }
    }

    public indirect enum Arg: Equatable, Hashable, Sendable {
        /// A command, a path, an agent's label, an error the agent wrote: shown as is.
        case text(String)
        /// Another piece of copy, worded the same way.
        case copy(RudderCopy)
    }

    public var code: String
    public var args: [String: Arg]
    public var text: String

    public init(code: String, args: [String: Arg] = [:], text: String) {
        self.code = code
        self.args = args
        self.text = text
    }

    public init?(json: RudderJSON?) {
        guard let json, let code = json["code"]?.string, let text = json["text"]?.string else { return nil }
        var args: [String: Arg] = [:]
        guard case .object(let raw)? = json["args"] else {
            self.init(code: code, text: text)
            return
        }
        for (key, value) in raw {
            if let string = value.string {
                args[key] = .text(string)
            } else if let copy = RudderCopy(json: value) {
                args[key] = .copy(copy)
            }
        }
        self.init(code: code, args: args, text: text)
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = ["code": .string(code), "text": .string(text)]
        if !args.isEmpty {
            fields["args"] = .object(args.mapValues {
                switch $0 {
                case .text(let string): .string(string)
                case .copy(let copy): copy.json
                }
            })
        }
        return .object(fields)
    }
}

/// v66 B2: the text messages one reply bubble joins, in order. The bubble keeps the first one's id.
public struct RudderReplyRun: Equatable, Hashable, Sendable {
    /// The joined messages' ids; the last is the one that may still stream.
    public var partIDs: [String]
    /// Where each part starts in the joined text, in UTF-8 bytes. The first is 0.
    public var starts: [Int]

    public init(partIDs: [String], starts: [Int]) {
        self.partIDs = partIDs
        self.starts = starts
    }

    /// Where the last part (the one a token patches) starts.
    public var tailStart: Int { starts.last ?? 0 }
}

/// r72 `session.switchAgent`'s notice row: `{from, to}`, each an agent id and a model id (empty = the agent's default).
public struct RudderAgentSwitch: Equatable, Hashable, Sendable {
    public var fromAgent: String
    public var fromModel: String
    public var toAgent: String
    public var toModel: String
    /// `resume: true`: the switch was 「换成 X 接着做」 (`session.switchAgent {resume: true}`); the computer sends the
    /// continuation right after it, so the row is the continuation line from its first frame.
    public var resume: Bool

    public init(fromAgent: String, fromModel: String = "", toAgent: String, toModel: String = "", resume: Bool = false) {
        self.fromAgent = fromAgent
        self.fromModel = fromModel
        self.toAgent = toAgent
        self.toModel = toModel
        self.resume = resume
    }

    public init?(json: RudderJSON) {
        guard let from = json["from"]?["agent"]?.string, let to = json["to"]?["agent"]?.string else { return nil }
        self.init(fromAgent: from, fromModel: json["from"]?["model"]?.string ?? "", toAgent: to, toModel: json["to"]?["model"]?.string ?? "",
                  resume: json["resume"]?.bool == true)
    }
}

/// r73: a user row the computer or the phone sent to continue a turn; the timeline draws it as a notice row.
public enum RudderResumeOrigin: String, Sendable, CaseIterable {
    /// A: the usage limit reset (「额度已恢复，自动接着做」).
    case limit = "auto_resume"
    /// B: the computer restarted mid-turn (「电脑重启过，自动接着做」).
    case restart = "restart_resume"
    /// G: the phone switched to the fallback agent (「换成 Codex，接着做」).
    case fallback = "fallback_resume"
    /// v94: the agent spoke after its turn (a background task or subagent finished); rudderd opened this turn for it.
    case agentContinue = "agent_continue"
    /// v235: 停止并继续 on a reply that had stopped moving (「已从中断处继续」). On the wire it is `fallback_resume` with
    /// `resumeReason: "stalled"`, so an app from before it draws nothing.
    case stalled = "stall_resume"

    static func origin(json: RudderJSON) -> String? {
        let origin = json["origin"]?.string
        return origin == fallback.rawValue && json["resumeReason"]?.string == "stalled" ? stalled.rawValue : origin
    }
}

public extension RudderChatMessage {
    /// The continuation this user row is, if it is one.
    var resumeOrigin: RudderResumeOrigin? {
        guard role == "user", kind == "text", let origin else { return nil }
        return RudderResumeOrigin(rawValue: origin)
    }
}

public struct RudderChatMessage: Equatable, Sendable, Identifiable {
    private struct Payload: Equatable, Sendable {
        var replyQuestion: RudderQuestion?
        var replyCard: RudderReplyCard?
        var turnEnd: RudderMessageTurnEnd?
        var permission: RudderPermission?
        var question: RudderQuestion?
        var tool: RudderToolCall?
        var reasoning: RudderReasoning?
        var plan: RudderPlan?
        var image: RudderAgentImage?
        var compaction: RudderCompaction?
        var agentSwitch: RudderAgentSwitch?
        var limitRecovery: RudderTurnLimitRecovery?
        var agentError: RudderAgentError?
        var copy: RudderCopy?
        var run: RudderReplyRun?

        var isEmpty: Bool {
            replyQuestion == nil
                && replyCard == nil
                && turnEnd == nil
                && permission == nil
                && question == nil
                && tool == nil
                && reasoning == nil
                && plan == nil
                && image == nil
                && compaction == nil
                && agentSwitch == nil
                && limitRecovery == nil
                && agentError == nil
                && copy == nil
                && run == nil
        }
    }

    // Copy-on-write storage: shared instances are never mutated unless `isKnownUniquelyReferenced` succeeds.
    private final class PayloadBox: Equatable, @unchecked Sendable {
        var value: Payload

        init(_ value: Payload) {
            self.value = value
        }

        func copy() -> PayloadBox {
            PayloadBox(value)
        }

        static func == (lhs: PayloadBox, rhs: PayloadBox) -> Bool {
            if lhs === rhs { return true }
            return lhs.value == rhs.value
        }
    }

    public var id: String
    public var sessionId: String
    public var seq: Int
    public var kind: String
    public var role: String
    public var text: String
    /// Structured choices attached to a Codex asynchronous reply. Empty on older messages.
    public var replyChoices: [String]
    private var payload: PayloadBox?

    private mutating func mutatePayload(_ body: (inout Payload) -> Void) {
        if payload == nil {
            var created = Payload()
            body(&created)
            if !created.isEmpty {
                payload = PayloadBox(created)
            }
            return
        }
        if !isKnownUniquelyReferenced(&payload) {
            payload = payload?.copy()
        }
        guard let box = payload else { return }
        body(&box.value)
        if box.value.isEmpty {
            payload = nil
        }
    }

    public var replyQuestion: RudderQuestion? {
        get { payload?.value.replyQuestion }
        set { mutatePayload { $0.replyQuestion = newValue } }
    }
    public var replyCard: RudderReplyCard? {
        get { payload?.value.replyCard }
        set { mutatePayload { $0.replyCard = newValue } }
    }
    /// A verified native reply identity, scoped to the agent session.
    public var replyGroupId: String?
    public var clientMessageId: String?
    public var clientDeviceId: String?
    public var turnId: String?
    public var turnEnd: RudderMessageTurnEnd? {
        get { payload?.value.turnEnd }
        set { mutatePayload { $0.turnEnd = newValue } }
    }
    /// The turn an agent row was written in (newer rudderd); nil on prompts and from older rudderd.
    public var inTurn: String?
    public var permission: RudderPermission? {
        get { payload?.value.permission }
        set { mutatePayload { $0.permission = newValue } }
    }
    public var question: RudderQuestion? {
        get { payload?.value.question }
        set { mutatePayload { $0.question = newValue } }
    }
    public var tool: RudderToolCall? {
        get { payload?.value.tool }
        set { mutatePayload { $0.tool = newValue } }
    }
    public var reasoning: RudderReasoning? {
        get { payload?.value.reasoning }
        set { mutatePayload { $0.reasoning = newValue } }
    }
    public var plan: RudderPlan? {
        get { payload?.value.plan }
        set { mutatePayload { $0.plan = newValue } }
    }
    // Milliseconds since 1970, daemon clock; 0 when absent.
    public var createdAt: Double
    /// Set on a `kind == "image"` row. Absent on every older message.
    public var image: RudderAgentImage? {
        get { payload?.value.image }
        set { mutatePayload { $0.image = newValue } }
    }
    public var compaction: RudderCompaction? {
        get { payload?.value.compaction }
        set { mutatePayload { $0.compaction = newValue } }
    }
    /// The daemon kept the fold fields and left out tool output, diff patches, or the rest of a thought.
    public var trimmed: Bool
    /// This turn's images, filled in by the timeline. Not on the wire.
    public var gallery: [RudderAgentImage]
    /// `sent` while a steered line waits for the live turn. `read` once the agent has continued.
    public var steer: String?
    /// Daemon clock, milliseconds, when `steer` became `read`.
    public var steerReadAt: Double
    /// The steered line was the user's reply to an agent that had finished speaking and waited on background work,
    /// or the answer to the turn's async question (Codex `request_user_input_async`).
    /// It reads as an ordinary message; it still is not a turn's first prompt (no 从这里重来).
    public var steerWaiting: Bool
    /// Files sent with a user message, in send order. Empty on every other row.
    public var attachments: [RudderMessageAttachment]
    /// r47: "relay" = line comments Rudder sent for the user after a declined approval (「Rudder 代发」); "review" =
    /// comments sent from 本轮改动. r73: "auto_resume" / "restart_resume" / "fallback_resume" = the continuation the
    /// computer or the phone sent for the user (drawn as a notice row, `RudderResumeOrigin`). nil on every other row.
    public var origin: String?
    /// r72: on `session.switchAgent`'s notice row, the agent and model the session left and took.
    public var agentSwitch: RudderAgentSwitch? {
        get { payload?.value.agentSwitch }
        set { mutatePayload { $0.agentSwitch = newValue } }
    }
    /// r48: set on a `kind == "error"` row whose cause the daemon named.
    public var limitRecovery: RudderTurnLimitRecovery? {
        get { payload?.value.limitRecovery }
        set { mutatePayload { $0.limitRecovery = newValue } }
    }
    public var agentError: RudderAgentError? {
        get { payload?.value.agentError }
        set { mutatePayload { $0.agentError = newValue } }
    }
    /// `text` as a code the app words in its own language (an error row, a notice rudderd wrote). Nil on most rows.
    public var copy: RudderCopy? {
        get { payload?.value.copy }
        set { mutatePayload { $0.copy = newValue } }
    }
    /// v56: brought over from a terminal Claude transcript; read-only history (approvals and questions show their result).
    public var imported: Bool
    /// v56: `kind == "handoff"` rows: "terminal" / "phone" dividers, or "earlier", the marker for rows still on the computer.
    public var handoff: String?
    /// v56: on the "earlier" marker, how many rows are still on the computer (0 once all came over).
    public var handoffEarlier: Int
    /// A kind this app does not know (`RudderMessageKind.isKnown`): the daemon's plain-text fallback line, if it sent one.
    public var summary: String?
    /// r64 `sync`: the session's change counter when this row was last written. 0 from daemons without it.
    public var rev: Int
    /// v66 B2: this reply is several of the turn's text messages drawn as one bubble. Filled in by the timeline, not on
    /// the wire.
    public var run: RudderReplyRun? {
        get { payload?.value.run }
        set { mutatePayload { $0.run = newValue } }
    }
    /// True while a live `agent_continue` turn is still summarizing before its first reply bubble. Not on the wire.
    public var agentContinueSummarizing: Bool = false

    public init(
        id: String,
        sessionId: String,
        seq: Int,
        kind: String,
        role: String,
        text: String,
        clientMessageId: String? = nil,
        clientDeviceId: String? = nil,
        turnId: String? = nil,
        turnEnd: RudderMessageTurnEnd? = nil,
        inTurn: String? = nil,
        permission: RudderPermission? = nil,
        question: RudderQuestion? = nil,
        tool: RudderToolCall? = nil,
        reasoning: RudderReasoning? = nil,
        plan: RudderPlan? = nil,
        createdAt: Double = 0,
        image: RudderAgentImage? = nil,
        trimmed: Bool = false,
        gallery: [RudderAgentImage] = [],
        compaction: RudderCompaction? = nil,
        steer: String? = nil,
        steerReadAt: Double = 0,
        steerWaiting: Bool = false,
        attachments: [RudderMessageAttachment] = [],
        origin: String? = nil,
        limitRecovery: RudderTurnLimitRecovery? = nil,
        agentError: RudderAgentError? = nil,
        imported: Bool = false,
        handoff: String? = nil,
        handoffEarlier: Int = 0,
        summary: String? = nil,
        rev: Int = 0,
        agentSwitch: RudderAgentSwitch? = nil,
        copy: RudderCopy? = nil,
        replyChoices: [String] = [],
        replyQuestion: RudderQuestion? = nil,
        replyCard: RudderReplyCard? = nil,
        replyGroupId: String? = nil
    ) {
        self.id = id
        self.sessionId = sessionId
        self.seq = seq
        self.kind = kind
        self.role = role
        self.text = text
        self.replyChoices = replyChoices
        let initialPayload = Payload(
            replyQuestion: replyQuestion,
            replyCard: replyCard,
            turnEnd: turnEnd,
            permission: permission,
            question: question,
            tool: tool,
            reasoning: reasoning,
            plan: plan,
            image: image,
            compaction: compaction,
            agentSwitch: agentSwitch,
            limitRecovery: limitRecovery,
            agentError: agentError,
            copy: copy,
            run: nil
        )
        self.payload = initialPayload.isEmpty ? nil : PayloadBox(initialPayload)
        self.replyGroupId = replyGroupId
        self.clientMessageId = clientMessageId
        self.clientDeviceId = clientDeviceId
        self.turnId = turnId
        self.inTurn = inTurn
        self.createdAt = createdAt
        self.trimmed = trimmed
        self.gallery = gallery
        self.steer = steer
        self.steerReadAt = steerReadAt
        self.steerWaiting = steerWaiting
        self.attachments = attachments
        self.origin = origin
        self.imported = imported
        self.handoff = handoff
        self.handoffEarlier = handoffEarlier
        self.summary = summary
        self.rev = rev
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string,
              let sessionId = json["sessionId"]?.string,
              let kind = json["kind"]?.string,
              let role = json["role"]?.string,
              let text = json["text"]?.string
        else { return nil }
        let seq = json["seq"]?.int ?? 0
        let steerJSON = json["steer"]
        self.init(
            id: id,
            sessionId: sessionId,
            seq: seq,
            kind: kind,
            role: role,
            text: text,
            clientMessageId: json["clientMessageId"]?.string,
            clientDeviceId: json["clientDeviceId"]?.string,
            turnId: json["turnId"]?.string,
            turnEnd: json["turnEnd"].flatMap(RudderMessageTurnEnd.init(json:)),
            inTurn: json["inTurn"]?.string,
            permission: json["permission"].flatMap(RudderPermission.init(json:)),
            question: json["question"].flatMap(RudderQuestion.init(json:)),
            tool: json["tool"].flatMap(RudderToolCall.init(json:)),
            reasoning: json["reasoning"].flatMap(RudderReasoning.init(json:)),
            plan: json["plan"].flatMap(RudderPlan.init(json:)),
            createdAt: json["createdAt"]?.number ?? 0,
            image: json["image"].flatMap(RudderAgentImage.init(json:)),
            trimmed: json["trimmed"]?.bool ?? false,
            compaction: RudderCompaction(json: json["compaction"]),
            steer: steerJSON?["state"]?.string ?? steerJSON?.string,
            steerReadAt: steerJSON?["readAt"]?.number ?? 0,
            steerWaiting: steerJSON?["waiting"]?.bool ?? false,
            attachments: json["attachments"]?.array?.compactMap(RudderMessageAttachment.init(json:)) ?? [],
            origin: RudderResumeOrigin.origin(json: json),
            limitRecovery: RudderTurnLimitRecovery(json: json["limitRecovery"]),
            agentError: RudderAgentError(json: json["error"]) ?? RudderTurnLimitRecovery(json: json["limitRecovery"]).map { .usageLimit(resetsAt: $0.resetsAt) },
            imported: json["imported"]?.bool ?? false,
            handoff: json["handoff"]?.string,
            handoffEarlier: json["earlier"]?.int ?? 0,
            summary: json["summary"]?.string,
            rev: json["rev"]?.int ?? 0,
            agentSwitch: json["agentSwitch"].flatMap(RudderAgentSwitch.init(json:)),
            copy: RudderCopy(json: json["copy"]),
            replyChoices: json["replyChoices"]?.array?.compactMap(\.string) ?? [],
            replyQuestion: json["replyQuestion"].flatMap(RudderQuestion.init(json:)),
            replyCard: json["replyCard"].flatMap(RudderReplyCard.init(json:)),
            replyGroupId: json["replyGroupId"]?.string.flatMap { $0.isEmpty ? nil : $0 }
        )
    }

    /// Patches the message with the same id (searched from the newest end, where streaming happens), else inserts
    /// it by `seq`: appended when it is not older than the last row, binary-inserted otherwise.
    /// Takes a newer frame of this message. Local fields (seq, time, the gallery) stay.
    public mutating func absorb(_ incoming: RudderChatMessage) {
        text = incoming.text
        replyChoices = incoming.replyChoices
        replyQuestion = incoming.replyQuestion ?? replyQuestion
        replyCard = incoming.replyCard ?? replyCard
        replyGroupId = incoming.replyGroupId ?? replyGroupId
        clientMessageId = incoming.clientMessageId ?? clientMessageId
        clientDeviceId = incoming.clientDeviceId ?? clientDeviceId
        turnId = incoming.turnId ?? turnId
        turnEnd = incoming.turnEnd ?? turnEnd
        inTurn = incoming.inTurn ?? inTurn
        kind = incoming.kind
        permission = incoming.permission
        question = incoming.question
        tool = incoming.tool
        reasoning = incoming.reasoning
        plan = incoming.plan
        image = incoming.image
        compaction = incoming.compaction
        trimmed = incoming.trimmed
        steer = incoming.steer
        steerReadAt = incoming.steerReadAt
        steerWaiting = incoming.steerWaiting
        attachments = incoming.attachments
        origin = incoming.origin ?? origin
        limitRecovery = incoming.limitRecovery
        agentError = incoming.agentError
        imported = incoming.imported
        handoff = incoming.handoff
        handoffEarlier = incoming.handoffEarlier
        summary = incoming.summary ?? summary
        agentSwitch = incoming.agentSwitch ?? agentSwitch
        copy = incoming.copy
        if incoming.rev != 0 { rev = incoming.rev }
    }


    public static func upsert(_ incoming: RudderChatMessage, into messages: inout [RudderChatMessage]) {
        if let index = messages.lastIndex(where: { $0.id == incoming.id }) {
            messages[index].absorb(incoming)
            return
        }
        guard let last = messages.last, incoming.seq < last.seq else {
            messages.append(incoming)
            return
        }
        var low = 0, high = messages.count
        while low < high {
            let mid = (low + high) / 2
            if messages[mid].seq <= incoming.seq { low = mid + 1 } else { high = mid }
        }
        messages.insert(incoming, at: low)
    }

    /// `upsert(_:into:)` for each row of `batch` in order, in linear time. `messages` must be sorted by `seq`.
    public static func upsert(contentsOf batch: some Sequence<RudderChatMessage>, into messages: inout [RudderChatMessage]) {
        var indexByID: [String: Int] = [:]
        indexByID.reserveCapacity(messages.count)
        for (index, message) in messages.enumerated() { indexByID[message.id] = index }
        var fresh: [RudderChatMessage] = []
        var freshByID: [String: Int] = [:]
        for row in batch {
            if let index = indexByID[row.id] {
                messages[index].absorb(row)
            } else if let index = freshByID[row.id] {
                fresh[index].absorb(row)
            } else {
                freshByID[row.id] = fresh.count
                fresh.append(row)
            }
        }
        guard !fresh.isEmpty else { return }
        let ordered = fresh.enumerated().sorted { ($0.element.seq, $0.offset) < ($1.element.seq, $1.offset) }.map(\.element)
        var merged: [RudderChatMessage] = []
        merged.reserveCapacity(messages.count + ordered.count)
        var next = 0
        for existing in messages {
            while next < ordered.count, ordered[next].seq < existing.seq {
                merged.append(ordered[next])
                next += 1
            }
            merged.append(existing)
        }
        merged.append(contentsOf: ordered[next...])
        messages = merged
    }
}

/// `session.preview`: the newest user or agent text message as the list shows it, already one line (Markdown marks
/// stripped, at most 120 characters, `…` when cut).
public struct RudderSessionPreview: Equatable, Hashable, Sendable {
    // user | assistant
    public var role: String
    public var text: String
    // Milliseconds since 1970, daemon clock; 0 when absent.
    public var createdAt: Double

    public var fromUser: Bool { role == "user" }

    public init(role: String, text: String, createdAt: Double = 0) {
        self.role = role
        self.text = text
        self.createdAt = createdAt
    }

    public init?(json: RudderJSON) {
        guard let text = json["text"]?.string, !text.isEmpty else { return nil }
        self.init(role: json["role"]?.string ?? "assistant", text: text, createdAt: json["createdAt"]?.number ?? 0)
    }
}

/// v48 H1: what a running turn is doing now (the list row's second line). Only sent while a tool runs or the agent
/// thinks; older daemons never send it.
public struct RudderSessionStep: Equatable, Hashable, Sendable {
    /// edit | execute | think
    public var kind: String
    /// The file's name (edit) or the command's first line (execute); nil for think.
    public var text: String?

    public init(kind: String, text: String? = nil) {
        self.kind = kind
        self.text = text
    }

    public init?(json: RudderJSON) {
        guard let kind = json["kind"]?.string, !kind.isEmpty else { return nil }
        let text = json["text"]?.string
        self.init(kind: kind, text: text?.isEmpty == true ? nil : text)
    }
}

/// r47 `session.lastTurn`: the result the session list leads the second line with.
public struct RudderTurnTermination: Equatable, Hashable, Sendable {
    public let cause: String
    public let requestedAt: Double
    public let json: RudderJSON

    public init?(json: RudderJSON) {
        guard let cause = json["cause"]?.string, let requestedAt = json["requestedAt"]?.number else { return nil }
        self.cause = cause
        self.requestedAt = requestedAt
        self.json = json
    }

    public static func == (lhs: Self, rhs: Self) -> Bool { lhs.json == rhs.json }
    public func hash(into hasher: inout Hasher) { hasher.combine(json) }
}

public struct RudderMessageTurnEnd: Equatable, Hashable, Sendable {
    public var id: String
    public var revision: Int
    public var outcome: RudderLastTurn

    public init(id: String, revision: Int, outcome: RudderLastTurn) {
        self.id = id
        self.revision = revision
        self.outcome = outcome
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, let outcome = json["outcome"].flatMap(RudderLastTurn.init(json:)) else { return nil }
        self.init(id: id, revision: json["revision"]?.int ?? 0, outcome: outcome)
    }

    public var json: RudderJSON {
        .object(["id": .string(id), "revision": .number(Double(revision)), "outcome": outcome.json])
    }
}

public struct RudderLastTurn: Equatable, Hashable, Sendable {
    public var termination: RudderTurnTermination?
    public var replyDisposition: String?
    public var finalMessageIds: [String]?
    public enum Phase: String, Hashable, Sendable { case done, failed, interrupted }

    public struct Changes: Equatable, Hashable, Sendable {
        public var files: Int
        public var added: Int
        public var removed: Int
        /// The first changed files' base names (newer rudderd, on a prompt's `turnEnd`): the 本轮改动 card's second line.
        /// Nil from an older rudderd; the phone then asks `turn.changes` for them.
        public var names: [String]?
        public init(files: Int, added: Int, removed: Int, names: [String]? = nil) {
            self.files = files
            self.added = added
            self.removed = removed
            self.names = names
        }
    }

    public var phase: Phase
    /// failed: the failed tool's title (with `toolId`), or the error's first line (without).
    public var reason: String?
    public var exitCode: Int?
    public var toolId: String?
    public var changes: Changes?
    public var endedAt: Double
    /// rudderd's copy for `reason` when it wrote that text itself (the session's `lastResultCopy`), worded on the
    /// phone; nil for an agent's own error text and from older daemons.
    public var reasonCopy: RudderCopy?

    public init(phase: Phase, reason: String? = nil, exitCode: Int? = nil, toolId: String? = nil, changes: Changes? = nil, endedAt: Double = 0,
                reasonCopy: RudderCopy? = nil, termination: RudderTurnTermination? = nil,
                replyDisposition: String? = nil, finalMessageIds: [String]? = nil) {
        self.termination = termination
        self.replyDisposition = replyDisposition
        self.finalMessageIds = finalMessageIds
        self.phase = phase
        self.reason = reason
        self.exitCode = exitCode
        self.toolId = toolId
        self.changes = changes
        self.endedAt = endedAt
        self.reasonCopy = reasonCopy
    }

    public init?(json: RudderJSON) {
        guard let raw = json["phase"]?.string, let phase = Phase(rawValue: raw) else { return nil }
        var changes: Changes?
        if let files = json["changes"]?["files"]?.int, files > 0 {
            changes = Changes(files: files, added: json["changes"]?["added"]?.int ?? 0, removed: json["changes"]?["removed"]?.int ?? 0,
                              names: json["changes"]?["names"]?.array?.compactMap(\.string))
        }
        let endedAt: Double
        if case .number(let value) = json["endedAt"] { endedAt = value } else { endedAt = 0 }
        self.init(
            phase: phase,
            reason: json["reason"]?.string.flatMap { $0.isEmpty ? nil : $0 },
            exitCode: json["exitCode"]?.int,
            toolId: json["toolId"]?.string,
            changes: changes,
            endedAt: endedAt,
            reasonCopy: RudderCopy(json: json["reasonCopy"]),
            termination: json["termination"].flatMap(RudderTurnTermination.init(json:)),
            replyDisposition: json["replyDisposition"]?.string,
            finalMessageIds: json["finalMessageIds"]?.array?.compactMap(\.string)
        )
    }
}

public extension RudderLastTurn {
    var json: RudderJSON {
        var fields: [String: RudderJSON] = ["phase": .string(phase.rawValue), "endedAt": .number(endedAt)]
        if let reason { fields["reason"] = .string(reason) }
        if let exitCode { fields["exitCode"] = .number(Double(exitCode)) }
        if let toolId { fields["toolId"] = .string(toolId) }
        if let changes {
            var totals: [String: RudderJSON] = ["files": .number(Double(changes.files)), "added": .number(Double(changes.added)),
                                                "removed": .number(Double(changes.removed))]
            if let names = changes.names { totals["names"] = .array(names.map(RudderJSON.string)) }
            fields["changes"] = .object(totals)
        }
        if let reasonCopy { fields["reasonCopy"] = reasonCopy.json }
        if let termination { fields["termination"] = termination.json }
        if let replyDisposition { fields["replyDisposition"] = .string(replyDisposition) }
        if let finalMessageIds { fields["finalMessageIds"] = .array(finalMessageIds.map(RudderJSON.string)) }
        return .object(fields)
    }
}

/// v235: what a running turn is doing that its phase does not say. The computer judges it; absent means as usual.
public enum RudderTurnActivity: Hashable, Sendable {
    /// The agent is trying again after an error.
    case retrying(attempt: Int)
    /// Nothing new has come since `since`, on this device's own clock.
    case stalled(since: ContinuousClock.Instant)

    public init?(json: RudderJSON?) {
        switch json?["state"]?.string {
        case "retrying": self = .retrying(attempt: max(1, json?["attempt"]?.int ?? 1))
        case "stalled":
            let quiet = max(0, json?["quietMs"]?.number ?? 0)
            let stored = (json?[Self.storedAtKey]?.number).map { max(0, Date().timeIntervalSince1970 * 1000 - $0) } ?? 0
            self = .stalled(since: ContinuousClock.now - .milliseconds(quiet + stored))
        default: return nil
        }
    }

    private static let storedAtKey = "storedAt"

    /// A session row as it goes to disk: `quietMs` is true only at the moment it came, so that moment is kept beside it.
    public static func stampingStall(inSession row: RudderJSON, at now: Date = Date()) -> RudderJSON {
        guard case .object(var fields) = row, case .object(var turn)? = fields["turn"], case .object(var activity)? = turn["activity"],
              activity["state"]?.string == "stalled", activity[storedAtKey] == nil else { return row }
        activity[storedAtKey] = .number(now.timeIntervalSince1970 * 1000)
        turn["activity"] = .object(activity)
        fields["turn"] = .object(turn)
        return .object(fields)
    }

    public var isStalled: Bool { if case .stalled = self { true } else { false } }

    /// The same stall read twice starts at two instants that differ by how long each frame travelled.
    private static let jitter = Duration.seconds(30)

    public static func == (lhs: Self, rhs: Self) -> Bool {
        switch (lhs, rhs) {
        case (.retrying(let a), .retrying(let b)): a == b
        case (.stalled(let a), .stalled(let b)): (a < b ? a.duration(to: b) : b.duration(to: a)) < jitter
        default: false
        }
    }

    public func hash(into hasher: inout Hasher) {
        if case .retrying(let attempt) = self { hasher.combine(attempt) }
    }
}

public struct RudderTurnState: Equatable, Hashable, Sendable {

    public enum Phase: String, Hashable, Sendable {
        case preparing, running, waiting, done, failed, interrupted
    }

    public var id: String
    public var sessionId: String
    public var userMessageId: String
    public var clientMessageId: String?
    public var sequence: Int
    public var revision: Int
    public var phase: Phase
    /// Comes and goes within one `revision`.
    public var activity: RudderTurnActivity?

    public init(id: String, sessionId: String, userMessageId: String, clientMessageId: String? = nil,
                sequence: Int, revision: Int, phase: Phase, activity: RudderTurnActivity? = nil) {
        self.id = id
        self.sessionId = sessionId
        self.userMessageId = userMessageId
        self.clientMessageId = clientMessageId
        self.sequence = sequence
        self.revision = revision
        self.phase = phase
        self.activity = activity
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, let session = json["sessionId"]?.string,
              let message = json["userMessageId"]?.string, let sequence = json["sequence"]?.int, sequence > 0,
              let revision = json["revision"]?.int, revision > 0,
              let raw = json["phase"]?.string, let phase = Phase(rawValue: raw) else { return nil }
        self.init(id: id, sessionId: session, userMessageId: message, clientMessageId: json["clientMessageId"]?.string,
                  sequence: sequence, revision: revision, phase: phase, activity: RudderTurnActivity(json: json["activity"]))
    }

    /// The same step of the same turn, as another frame may tell it.
    public func restates(_ current: RudderTurnState) -> Bool {
        sessionId == current.sessionId && id == current.id && sequence == current.sequence && revision == current.revision
    }

    public func follows(_ current: RudderTurnState) -> Bool {
        sessionId == current.sessionId && (sequence > current.sequence || (sequence == current.sequence && id == current.id && revision > current.revision))
    }
}

/// one task the agent left running in the background (Claude Code `run_in_background` / a background
/// subagent, a Grok background command). Times are ms on the computer's clock.
public struct RudderBackgroundTask: Equatable, Hashable, Sendable, Identifiable {
    public enum Kind: String, Hashable, Sendable { case subagent, command }
    public enum Status: String, Hashable, Sendable { case running, done, failed, cancelled }

    public var id: String
    public var kind: Kind
    /// A subagent's task description; a command's first line.
    public var title: String
    /// The row id of the tool card that started it, when the computer knows it (the jump from the sheet).
    public var toolId: String?
    public var startedAt: Double
    public var endedAt: Double?
    public var status: Status
    public var exitCode: Int?
    /// A failure the agent went on from (it read the result and kept working). False from older daemons.
    public var handled: Bool

    public init(id: String, kind: Kind, title: String, toolId: String? = nil, startedAt: Double, endedAt: Double? = nil,
                status: Status, exitCode: Int? = nil, handled: Bool = false) {
        self.id = id
        self.kind = kind
        self.title = title
        self.toolId = toolId
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.status = status
        self.exitCode = exitCode
        self.handled = handled
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, !id.isEmpty else { return nil }
        let startedAt: Double
        if case .number(let value) = json["startedAt"] { startedAt = value } else { startedAt = 0 }
        var endedAt: Double?
        if case .number(let value) = json["endedAt"] { endedAt = value }
        self.init(
            id: id,
            kind: json["kind"]?.string.flatMap(Kind.init(rawValue:)) ?? .command,
            title: json["title"]?.string ?? "",
            toolId: json["toolId"]?.string.flatMap { $0.isEmpty ? nil : $0 },
            startedAt: startedAt,
            endedAt: endedAt,
            // A status a later daemon adds reads as ended, so the line never spins on it forever.
            status: json["status"]?.string.flatMap(Status.init(rawValue:)) ?? .cancelled,
            exitCode: json["exitCode"]?.int,
            handled: json["handled"]?.bool ?? false
        )
    }

    public var isRunning: Bool { status == .running }
    /// A failure nothing followed: the one kind the user is told about.
    public var isOpenFailure: Bool { status == .failed && !handled }
}

/// Subchat / fork lineage recorded by rudderd (`v259`).
public struct RudderForkOrigin: Codable, Equatable, Hashable, Sendable {
    public var sessionId: String
    public var title: String?
    public var messageId: String?
    public var quote: String?
    public var quotedAt: Double?

    public init(sessionId: String, title: String? = nil, messageId: String? = nil, quote: String? = nil, quotedAt: Double? = nil) {
        self.sessionId = sessionId
        self.title = title
        self.messageId = messageId
        self.quote = quote
        self.quotedAt = quotedAt
    }

    public init?(json: RudderJSON) {
        guard let sessionId = json["sessionId"]?.string, !sessionId.isEmpty else { return nil }
        self.init(
            sessionId: sessionId,
            title: json["title"]?.string,
            messageId: json["messageId"]?.string,
            quote: json["quote"]?.string,
            quotedAt: json["quotedAt"]?.number
        )
    }
}

/// Summary of a running turn's provisional file changes attached to `session.runningChanges` so clients can render
/// the changes card on Frame 0 before their first post-open `turn.changes` RPC.
public struct RudderRunningChanges: Equatable, Hashable, Sendable {
    public var turnId: String
    public var files: Int
    public var added: Int
    public var removed: Int
    public var names: [String]
    /// `"git"` or `"tools"` when reported by newer rudderd; nil from older daemons.
    public var source: String?

    public init(turnId: String, files: Int, added: Int = 0, removed: Int = 0, names: [String] = [], source: String? = nil) {
        self.turnId = turnId
        self.files = files
        self.added = added
        self.removed = removed
        self.names = names
        self.source = source
    }

    public init?(json: RudderJSON) {
        guard let turnId = json["turnId"]?.string, !turnId.isEmpty,
              let files = json["files"]?.int, files > 0
        else { return nil }
        let rawSource = json["source"]?.string
        let source = (rawSource == "git" || rawSource == "tools") ? rawSource : nil
        self.init(
            turnId: turnId,
            files: files,
            added: max(0, json["added"]?.int ?? 0),
            removed: max(0, json["removed"]?.int ?? 0),
            names: json["names"]?.array?.compactMap(\.string).filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? [],
            source: source
        )
    }

    public var json: RudderJSON {
        var fields: [String: RudderJSON] = [
            "turnId": .string(turnId),
            "files": .number(Double(files)),
            "added": .number(Double(added)),
            "removed": .number(Double(removed)),
        ]
        if !names.isEmpty { fields["names"] = .array(names.map(RudderJSON.string)) }
        if let source { fields["source"] = .string(source) }
        return .object(fields)
    }
}

public struct RudderSession: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var agent: String
    public var status: String
    public var turn: RudderTurnState?
    public var pinned: Bool
    public var archived: Bool
    public var unreadCount: Int
    /// Manual unread dot from `markedUnread`. False when the daemon omits the key.
    public var markedUnread: Bool
    public var cwd: String
    public var model: String
    public var effort: String
    // A permission-mode id of the agent's list: ask | acceptEdits | plan, or one only that agent has (§6).
    public var permissionMode: String
    public var usage: RudderUsage
    public var scheduledCount: Int
    public var updatedAt: Double
    /// Product decision (2026-11-19): rudderd's list order key, moved at turn start, when the owner is needed and at turn
    /// end. nil from older daemons; the runtime then derives it (`SessionOrder.stamped`).
    public var activeAt: Double?
    // permission | question while the session waits on the user; nil otherwise (and from older daemons).
    public var pending: String?
    /// nil before the first message, and from daemons that predate it.
    public var preview: RudderSessionPreview?
    public var contextWindow: Int?
    /// Speed id from the model's `speeds`. Empty leaves the agent's default. Omitted by older daemons.
    public var speed: String
    public var compactionCount: Int
    /// The running turn's current tool or thought (v48 H1); nil when idle or from older daemons.
    public var step: RudderSessionStep?
    /// How the latest turn ended (r47); nil while a turn runs, before the first one, and from older daemons.
    public var lastTurn: RudderLastTurn?
    /// v56: "terminal" for a session brought over from a terminal Claude; "rudder" otherwise (and from older daemons).
    public var origin: String
    /// v56: who may write the session now; nil from daemons without session handoff.
    public var holder: RudderSessionHolder?
    /// v56: rows of the terminal transcript still on the computer (「更早的 N 条留在电脑上」).
    public var importedEarlier: Int
    /// false for a session brought over from a folder Rudder cannot write to (only to view). True from older daemons.
    public var writable: Bool
    /// Background tasks still open after the agent paused its speech. 0 when the daemon omits it (older builds, or none open).
    public var stoppableRecoveryTurnId: String? {
        guard let turn, turn.id == limitRecovery?.turnId,
              [.preparing, .running, .waiting].contains(turn.phase) else { return nil }
        return turn.id
    }

    public var recoveryTurnRunning: Bool {
        guard let turn, turn.id == limitRecovery?.turnId else { return status == "running" || status == "waiting" }
        return [.preparing, .running, .waiting].contains(turn.phase)
    }

    public var backgroundOpen: Int
    /// this turn's background tasks, running and ended; the last list stays until the next turn starts.
    /// Empty from older daemons and when the turn left nothing in the background.
    public var backgroundTasks: [RudderBackgroundTask]

    /// True while the daemon reports open background tasks or any tracked background task is still running.
    public var hasRunningBackgroundTasks: Bool {
        backgroundOpen > 0 || backgroundTasks.contains(where: \.isRunning)
    }
    /// r73 A: daemon milliseconds when the computer continues this session after its usage limit resets; nil when
    /// nothing waits (and from older daemons).
    public var limitRecovery: RudderTurnLimitRecovery?
    public var autoResumeAt: Double?
    /// #3: what the session really runs with; nil from older daemons and while rudderd knows nothing yet.
    public var resolved: RudderResolvedSettings?
    /// Provisional changes summary for the active running turn; nil when idle, outside git, or from older daemons.
    public var runningChanges: RudderRunningChanges?
    /// v259: parent session/message lineage when created as a subchat or fork with origin context.
    public var forkedFrom: RudderForkOrigin?

    public init(
        id: String,
        title: String,
        agent: String,
        status: String,
        pinned: Bool,
        archived: Bool = false,
        unreadCount: Int = 0,
        markedUnread: Bool = false,
        cwd: String = "",
        model: String = "",
        effort: String = "",
        permissionMode: String = "ask",
        usage: RudderUsage = RudderUsage(),
        scheduledCount: Int = 0,
        updatedAt: Double,
        pending: String? = nil,
        preview: RudderSessionPreview? = nil,
        contextWindow: Int? = nil,
        speed: String = "",
        compactionCount: Int = 0,
        step: RudderSessionStep? = nil,
        turn: RudderTurnState? = nil,
        lastTurn: RudderLastTurn? = nil,
        origin: String = "rudder",
        holder: RudderSessionHolder? = nil,
        importedEarlier: Int = 0,
        writable: Bool = true,
        backgroundOpen: Int = 0,
        backgroundTasks: [RudderBackgroundTask] = [],
        limitRecovery: RudderTurnLimitRecovery? = nil,
        autoResumeAt: Double? = nil,
        activeAt: Double? = nil,
        resolved: RudderResolvedSettings? = nil,
        forkedFrom: RudderForkOrigin? = nil,
        runningChanges: RudderRunningChanges? = nil
    ) {
        self.id = id
        self.title = title
        self.agent = agent
        self.status = status
        self.pinned = pinned
        self.archived = archived
        self.unreadCount = unreadCount
        self.markedUnread = markedUnread
        self.cwd = cwd
        self.model = model
        self.effort = effort
        self.permissionMode = permissionMode
        self.usage = usage
        self.scheduledCount = scheduledCount
        self.updatedAt = updatedAt
        self.pending = pending
        self.preview = preview
        self.contextWindow = contextWindow
        self.speed = speed
        self.compactionCount = compactionCount
        self.step = step
        self.turn = turn
        self.lastTurn = lastTurn
        self.origin = origin
        self.holder = holder
        self.importedEarlier = importedEarlier
        self.writable = writable
        self.backgroundOpen = backgroundOpen
        self.backgroundTasks = backgroundTasks
        self.limitRecovery = limitRecovery
        self.autoResumeAt = autoResumeAt
        self.activeAt = activeAt
        self.resolved = resolved
        self.forkedFrom = forkedFrom
        self.runningChanges = runningChanges
    }

    /// The home list's order key: `activeAt`, or `updatedAt` when neither rudderd nor the runtime set one.
    public var orderAt: Double { activeAt ?? updatedAt }

    /// rudderd's copy for the last turn's result line (`lastResultCopy`); nil from older daemons.
    public var lastResultCopy: RudderCopy? { lastTurn?.reasonCopy }

    /// A terminal holds the session: the phone may only watch.
    public var heldByTerminal: Bool { holder?.kind == .terminal }
    /// the phone may never write it, whoever holds it.
    public var viewOnly: Bool { !writable }
    /// The phone can only watch: a terminal holds it (v56) or its folder is view-only.
    public var phoneReadOnly: Bool { heldByTerminal || viewOnly }

    #if DEBUG
    /// Threads from `init(json:)` while a test has armed capture. Other decodes stay out, so a parallel suite can share the process.
    private final class DecodeThreadLog: @unchecked Sendable {
        private let lock = NSLock()
        private var armed = false
        private var threads: [Thread] = []

        func arm() {
            lock.lock()
            threads = []
            armed = true
            lock.unlock()
        }

        func disarm() {
            lock.lock()
            armed = false
            lock.unlock()
        }

        func isArmed() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return armed
        }

        func record(_ thread: Thread) {
            lock.lock()
            defer { lock.unlock() }
            guard armed else { return }
            threads.append(thread)
        }

        func snapshot() -> [Thread] {
            lock.lock()
            defer { lock.unlock() }
            return threads
        }
    }

    private static let decodeThreadLog = DecodeThreadLog()
    @TaskLocal private static var captureEnabled = false

    public static var decodeThreads: [Thread] { decodeThreadLog.snapshot() }

    public static func armDecodeThreads() { decodeThreadLog.arm() }

    public static func disarmDecodeThreads() { decodeThreadLog.disarm() }

    /// Runs `body` on this task. Records only when `armDecodeThreads` is set, so a parallel upsert does not join the log.
    public static func capturingDecodeThreads<T>(_ body: () -> T) -> T {
        $captureEnabled.withValue(decodeThreadLog.isArmed(), operation: body)
    }
    #endif

    public init?(json: RudderJSON) {
        #if DEBUG
        if Self.captureEnabled {
            Self.decodeThreadLog.record(Thread.current)
        }
        #endif
        guard let id = json["id"]?.string,
              let stored = json["title"]?.string,
              let agent = json["agent"]?.string,
              let status = json["status"]?.string
        else { return nil }
        // rudderd's own placeholder title (the sample session) comes with copy, worded in the app's language.
        let title = RudderCopy(json: json["titleCopy"]).map(\.worded) ?? stored
        let pinned = json["pinned"]?.bool ?? false
        let archived = json["archived"]?.bool ?? false
        let unreadCount = json["unreadCount"]?.int ?? 0
        let updatedAt: Double
        if case .number(let value) = json["updatedAt"] { updatedAt = value } else { updatedAt = 0 }
        self.init(
            id: id,
            title: title,
            agent: agent,
            status: status,
            pinned: pinned,
            archived: archived,
            unreadCount: unreadCount,
            markedUnread: json["markedUnread"]?.bool ?? false,
            cwd: json["cwd"]?.string ?? "",
            model: json["model"]?.string ?? "",
            effort: json["effort"]?.string ?? "",
            permissionMode: json["permissionMode"]?.string ?? "ask",
            usage: RudderUsage(json: json["usage"]),
            scheduledCount: json["scheduledCount"]?.int ?? 0,
            updatedAt: updatedAt,
            pending: json["pending"]?.string,
            preview: json["preview"].flatMap(RudderSessionPreview.init(json:)),
            contextWindow: json["contextWindow"]?.int,
            speed: json["speed"]?.string ?? "",
            compactionCount: json["compactionCount"]?.int ?? 0,
            step: json["step"].flatMap(RudderSessionStep.init(json:)),
            turn: json["turn"].flatMap(RudderTurnState.init(json:)),
            lastTurn: json["lastTurn"].flatMap(RudderLastTurn.init(json:)).map { turn in
                var turn = turn
                turn.reasonCopy = RudderCopy(json: json["lastResultCopy"])
                return turn
            },
            origin: json["origin"]?.string ?? "rudder",
            holder: json["holder"].flatMap(RudderSessionHolder.init(json:)),
            importedEarlier: json["importedEarlier"]?.int ?? 0,
            writable: json["writable"]?.bool ?? true,
            backgroundOpen: json["backgroundOpen"]?.int ?? 0,
            backgroundTasks: json["backgroundTasks"]?.array?.compactMap(RudderBackgroundTask.init(json:)) ?? [],
            limitRecovery: RudderTurnLimitRecovery(json: json["limitRecovery"]),
            autoResumeAt: json["autoResumeAt"]?.number,
            activeAt: json["activeAt"]?.number,
            resolved: RudderResolvedSettings(json: json["resolved"]),
            forkedFrom: json["forkedFrom"].flatMap(RudderForkOrigin.init(json:)),
            runningChanges: json["runningChanges"].flatMap(RudderRunningChanges.init(json:))
        )
    }
}
