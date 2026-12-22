import Foundation

public enum RudderPreviewViewport: String, Sendable, Equatable, CaseIterable {
    case mobile
    case desktop

    public var label: String {
        switch self {
        case .mobile: return "393×852"
        case .desktop: return "1280×800"
        }
    }

    public var userAgent: String? {
        switch self {
        case .mobile:
            return nil
        case .desktop:
            return "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
        }
    }
}

public enum RudderPreviewError: Error, Sendable, Equatable {
    case unsupported
    case disabled
    case portDisabled(Int)
    case unreachable(Int, String)
    case forbiddenHost(String)
    case selfPort(Int)
    case tooLarge(Int)
    case invalidRequest(String)
    case badReply(String)

    public var wireCode: String {
        switch self {
        case .unsupported: return "unknown_method"
        case .disabled: return "preview_disabled"
        case .portDisabled: return "preview_port_disabled"
        case .unreachable: return "preview_unreachable"
        case .forbiddenHost: return "preview_forbidden_host"
        case .selfPort: return "preview_self_port"
        case .tooLarge: return "preview_too_large"
        case .invalidRequest: return "invalid"
        case .badReply: return "bad_reply"
        }
    }

    public var isRecoverableOffline: Bool {
        switch self {
        case .unreachable, .disabled, .portDisabled: return true
        default: return false
        }
    }

    public static func map(code: String, message: String, port: Int) -> RudderPreviewError {
        switch code {
        case "unknown_method": return .unsupported
        case "preview_disabled": return .disabled
        case "preview_port_disabled": return .portDisabled(port)
        case "preview_forbidden_host": return .forbiddenHost(message)
        case "preview_self_port": return .selfPort(port)
        case "preview_too_large": return .tooLarge(port)
        case "preview_unreachable": return .unreachable(port, message)
        default: return .invalidRequest(message)
        }
    }
}

public struct RudderPreviewPort: Sendable, Equatable, Identifiable {
    public let scheme: String
    public let port: Int
    public let label: String
    public let framework: String
    public let path: String
    public let shared: Bool
    public let detectedInChat: Bool
    public let listening: Bool
    public let sessionIds: [String]

    public var id: Int { port }

    public var displayURL: String {
        let suffix = path.isEmpty || path == "/" ? "" : path
        return "localhost:\(port)\(suffix)"
    }

    public init(
        scheme: String = "http",
        port: Int,
        label: String,
        framework: String,
        path: String = "/",
        shared: Bool,
        detectedInChat: Bool,
        listening: Bool,
        sessionIds: [String] = []
    ) {
        self.scheme = LocalhostPreviewDetector.normalizeScheme(scheme)
        self.port = port
        self.label = label
        self.framework = framework
        self.path = path
        self.shared = shared
        self.detectedInChat = detectedInChat
        self.listening = listening
        self.sessionIds = sessionIds
    }

    public init?(json: RudderJSON) {
        guard let port = json["port"]?.int, (1...65535).contains(port) else { return nil }
        self.scheme = LocalhostPreviewDetector.normalizeScheme(json["scheme"]?.string)
        self.port = port
        self.label = json["label"]?.string ?? "Dev server"
        self.framework = json["framework"]?.string ?? "Dev server"
        let rawPath = json["path"]?.string ?? "/"
        self.path = rawPath.hasPrefix("/") ? rawPath : "/"
        self.shared = json["shared"]?.bool ?? false
        self.detectedInChat = json["detectedInChat"]?.bool ?? false
        self.listening = json["listening"]?.bool ?? false
        self.sessionIds = json["sessionIds"]?.array?.compactMap(\.string) ?? []
    }
}

public struct RudderPreviewConfig: Sendable, Equatable {
    public let enabled: Bool
    public let maxBytes: Int
    public let ports: [RudderPreviewPort]

    public init(enabled: Bool, maxBytes: Int = 1_048_576, ports: [RudderPreviewPort] = []) {
        self.enabled = enabled
        self.maxBytes = maxBytes
        self.ports = ports
    }

    public init?(json: RudderJSON) {
        guard let enabled = json["enabled"]?.bool else { return nil }
        self.enabled = enabled
        self.maxBytes = json["maxBytes"]?.int ?? 1_048_576
        self.ports = json["ports"]?.array?.compactMap(RudderPreviewPort.init(json:)) ?? []
    }
}

public struct RudderPreviewPush: Sendable, Equatable, Identifiable {
    public let sessionId: String?
    public let scheme: String
    public let port: Int
    public let path: String
    public let label: String
    public let pushedAt: Double

    public var id: String { "\(scheme):\(port):\(path):\(Int64(pushedAt))" }

    public var displayURL: String {
        let suffix = path.isEmpty || path == "/" ? "" : path
        return "localhost:\(port)\(suffix)"
    }

    public init(
        sessionId: String? = nil,
        scheme: String = "http",
        port: Int,
        path: String = "/",
        label: String = "Dev server",
        pushedAt: Double
    ) {
        self.sessionId = sessionId
        self.scheme = LocalhostPreviewDetector.normalizeScheme(scheme)
        self.port = port
        self.path = path.hasPrefix("/") ? path : "/"
        self.label = label
        self.pushedAt = pushedAt
    }

    public init?(json: RudderJSON) {
        guard let port = json["port"]?.int, (1...65535).contains(port) else { return nil }
        self.sessionId = json["sessionId"]?.string
        self.scheme = LocalhostPreviewDetector.normalizeScheme(json["scheme"]?.string)
        self.port = port
        let rawPath = json["path"]?.string ?? "/"
        self.path = rawPath.hasPrefix("/") ? rawPath : "/"
        self.label = json["label"]?.string ?? "Dev server"
        self.pushedAt = json["pushedAt"]?.number ?? 0
    }
}

public struct RudderPreviewResponse: Sendable, Equatable {
    public let status: Int
    public let statusText: String
    public let headers: [String: String]
    public let setCookies: [String]
    public let body: Data
    public let truncated: Bool

    public init(
        status: Int,
        statusText: String = "",
        headers: [String: String] = [:],
        setCookies: [String] = [],
        body: Data = Data(),
        truncated: Bool = false
    ) {
        self.status = status
        self.statusText = statusText
        self.headers = headers
        self.setCookies = setCookies
        self.body = body
        self.truncated = truncated
    }
}

public struct DetectedLocalhostTarget: Sendable, Equatable, Identifiable {
    public let scheme: String
    public let port: Int
    public let path: String
    public let framework: String
    public let title: String?
    public let displayURL: String

    public var id: String { "\(scheme):\(port):\(path)" }

    public init(
        scheme: String = "http",
        port: Int,
        path: String = "/",
        framework: String = "Dev server",
        title: String? = nil
    ) {
        let normalizedScheme = LocalhostPreviewDetector.normalizeScheme(scheme)
        let normalizedPath = path.isEmpty ? "/" : (path.hasPrefix("/") ? path : "/\(path)")
        self.scheme = normalizedScheme
        self.port = port
        self.path = normalizedPath
        self.framework = framework
        self.title = title
        self.displayURL = "localhost:\(port)\(normalizedPath == "/" ? "" : normalizedPath)"
    }

    public init?(json: RudderJSON) {
        guard let port = json["port"]?.int, (1...65535).contains(port) else { return nil }
        let scheme = LocalhostPreviewDetector.normalizeScheme(json["scheme"]?.string)
        let path = json["path"]?.string ?? "/"
        let framework = json["framework"]?.string ?? json["label"]?.string ?? "Dev server"
        let title = json["title"]?.string
        self.init(scheme: scheme, port: port, path: path, framework: framework, title: title)
    }
}

public enum LocalhostPreviewDetector {
    public static let virtualDomainSuffix = ".preview.rudder.local"
    public static let maxStreamBytes = 1_048_576
    public static let maxTotalBytes = 16 * 1_048_576
    public static let defaultExcludedPorts: Set<Int> = [7749]
    public static let sensitivePorts: Set<Int> = [
        2375, 2376, 2379, 2380, 3306, 5432, 5900, 6379, 6443, 7890, 7891, 7897, 8787, 9090, 9091, 9200, 9222, 9229,
        9300, 10808, 10809, 11211, 11434, 27017,
    ]

    private static let urlRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"\b(https?)://(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(/[^\s"'`<>)\]}.,;:]*)?"#,
        options: [.caseInsensitive]
    )

    public static func normalizeScheme(_ raw: String?) -> String {
        raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "https" ? "https" : "http"
    }

    public static func isSensitivePort(_ port: Int) -> Bool {
        port < 1024 || sensitivePorts.contains(port)
    }

    public static func virtualHost(port: Int) -> String {
        "p\(port)\(virtualDomainSuffix)"
    }

    public static func virtualURL(port: Int, path: String = "/", scheme: String = "http") -> URL? {
        let normalizedPath = path.isEmpty ? "/" : (path.hasPrefix("/") ? path : "/\(path)")
        return URL(string: "\(scheme)://\(virtualHost(port: port))\(normalizedPath)")
    }

    public static func parseVirtualHost(_ host: String) -> Int? {
        let lower = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard lower.hasPrefix("p"), lower.hasSuffix(virtualDomainSuffix) else { return nil }
        let start = lower.index(after: lower.startIndex)
        let end = lower.index(lower.endIndex, offsetBy: -virtualDomainSuffix.count)
        guard start < end, let port = Int(lower[start..<end]), (1...65535).contains(port) else { return nil }
        return port
    }

    public static func isLoopbackHost(_ host: String) -> Bool {
        switch host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "localhost", "127.0.0.1", "::1", "[::1]": return true
        default: return false
        }
    }

    public static func target(from url: URL, excludingPorts: Set<Int> = defaultExcludedPorts) -> DetectedLocalhostTarget? {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host, isLoopbackHost(host),
              let port = url.port, (1...65535).contains(port),
              !excludingPorts.contains(port),
              !isSensitivePort(port) else { return nil }
        var path = url.path.isEmpty ? "/" : url.path
        if let query = url.query, !query.isEmpty { path += "?\(query)" }
        return DetectedLocalhostTarget(
            scheme: scheme,
            port: port,
            path: path,
            framework: inferFramework(context: url.absoluteString, port: port)
        )
    }

    public static func detect(in text: String, excludingPorts: Set<Int> = defaultExcludedPorts) -> [DetectedLocalhostTarget] {
        guard text.contains("localhost") || text.contains("127.0.0.1") || text.contains("::1"),
              let regex = urlRegex else { return [] }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        var seen = Set<String>()
        var result: [DetectedLocalhostTarget] = []
        for match in matches {
            guard match.numberOfRanges >= 4 else { continue }
            let scheme = normalizeScheme(ns.substring(with: match.range(at: 1)))
            let portStr = ns.substring(with: match.range(at: 3))
            guard let port = Int(portStr), (1...65535).contains(port),
                  !excludingPorts.contains(port),
                  !isSensitivePort(port) else { continue }
            let path = match.range(at: 4).location != NSNotFound ? ns.substring(with: match.range(at: 4)) : "/"
            let target = DetectedLocalhostTarget(
                scheme: scheme,
                port: port,
                path: path,
                framework: inferFramework(context: lineContext(in: ns, around: match.range), port: port)
            )
            if seen.insert(target.id).inserted {
                result.append(target)
            }
        }
        return result
    }

    public static func rewriteLocation(_ location: String, currentPort: Int, scheme: String = "http") -> String {
        let trimmed = location.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let host = url.host,
              isLoopbackHost(host) else {
            return location
        }
        let port = url.port ?? currentPort
        var path = url.path.isEmpty ? "/" : url.path
        if let query = url.query, !query.isEmpty { path += "?\(query)" }
        if let fragment = url.fragment, !fragment.isEmpty { path += "#\(fragment)" }
        return "\(scheme)://\(virtualHost(port: port))\(path)"
    }

    private static func lineContext(in text: NSString, around range: NSRange) -> String {
        let lineRange = text.lineRange(for: range)
        return text.substring(with: lineRange)
    }

    private static func inferFramework(context: String, port: Int) -> String {
        let lower = context.lowercased()
        if lower.contains("vite") { return "Vite" }
        if lower.contains("next.js") || lower.contains("nextjs") || port == 3000 { return "Next.js" }
        if lower.contains("astro") || port == 4321 { return "Astro" }
        if lower.contains("storybook") || port == 6006 { return "Storybook" }
        if port == 5173 || port == 5174 { return "Vite" }
        return "Dev server"
    }
}
