/// A new controller asking to join this computer over an existing paired channel.
public struct JoinRequest: Codable, Sendable, Identifiable, Equatable {
    public let id, name, fingerprint, computerFingerprint: String

    public init(id: String, name: String, fingerprint: String, computerFingerprint: String) {
        self.id = id
        self.name = name
        self.fingerprint = fingerprint
        self.computerFingerprint = computerFingerprint
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string, !id.isEmpty,
              let name = json["name"]?.string, !name.isEmpty,
              let fingerprint = json["fingerprint"]?.string,
              let computerFingerprint = json["computerFingerprint"]?.string else { return nil }
        self.init(id: id, name: name, fingerprint: fingerprint, computerFingerprint: computerFingerprint)
    }
}
