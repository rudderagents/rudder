import Foundation

public enum RudderGitActionErrorCode: String, Equatable, Sendable {
    case unsupported
    case badReply = "bad_reply"
    case invalid
    case protectedBranch = "protected_branch"
    case nothingToCommit = "nothing_to_commit"
    case mergeConflict = "merge_conflict"
    case detachedHead = "detached_head"
    case missingIdentity = "missing_identity"
    case unsafeGitConfig = "unsafe_git_config"
    case nonFastForward = "non_fast_forward"
    case authFailed = "auth_failed"
    case noRemote = "no_remote"
    case networkError = "network_error"
    case ghNotInstalled = "gh_not_installed"
    case ghNotAuthenticated = "gh_not_authenticated"
    case sameBranch = "same_branch"
    case dirtyWorktree = "dirty_worktree"
    case invalidBranch = "invalid_branch"
    case failed
}

public struct RudderGitActionError: Error, Equatable, Sendable {
    public var code: RudderGitActionErrorCode
    public var message: String

    public init(code: RudderGitActionErrorCode, message: String) {
        self.code = code
        self.message = message
    }

    public static func map(code: String, message: String) -> RudderGitActionError {
        RudderGitActionError(code: RudderGitActionErrorCode(rawValue: code) ?? .failed, message: message)
    }
}

public struct RudderGitCommitSuggestion: Equatable, Sendable {
    public var message: String
    public var subject: String
    public var body: String
    public var stagedCount: Int
    public var source: String

    public init(message: String, subject: String, body: String = "", stagedCount: Int = 0, source: String = "deterministic") {
        self.message = message
        self.subject = subject
        self.body = body
        self.stagedCount = stagedCount
        self.source = source
    }

    public init?(json: RudderJSON) {
        guard let message = json["message"]?.string else { return nil }
        self.init(
            message: message,
            subject: json["subject"]?.string ?? message,
            body: json["body"]?.string ?? "",
            stagedCount: json["stagedCount"]?.int ?? 0,
            source: json["source"]?.string ?? "deterministic"
        )
    }
}

public struct RudderGitCommitResult: Equatable, Sendable {
    public var oid: String
    public var shortOid: String
    public var branch: String?
    public var summary: String
    public var status: RudderGitStatus

    public init(oid: String, shortOid: String, branch: String?, summary: String, status: RudderGitStatus) {
        self.oid = oid
        self.shortOid = shortOid
        self.branch = branch
        self.summary = summary
        self.status = status
    }

    public init?(json: RudderJSON) {
        guard let oid = json["oid"]?.string, let statusJSON = json["status"] else { return nil }
        self.init(
            oid: oid,
            shortOid: json["shortOid"]?.string ?? String(oid.prefix(7)),
            branch: json["branch"]?.string,
            summary: json["summary"]?.string ?? "",
            status: RudderGitStatus(json: statusJSON)
        )
    }
}

public struct RudderGitPushResult: Equatable, Sendable {
    public var remote: String
    public var branch: String
    public var upstream: String
    public var pushed: Bool
    public var ahead: Int
    public var behind: Int

    public init(remote: String, branch: String, upstream: String, pushed: Bool, ahead: Int = 0, behind: Int = 0) {
        self.remote = remote
        self.branch = branch
        self.upstream = upstream
        self.pushed = pushed
        self.ahead = ahead
        self.behind = behind
    }

    public init?(json: RudderJSON) {
        guard let remote = json["remote"]?.string, let branch = json["branch"]?.string else { return nil }
        self.init(
            remote: remote,
            branch: branch,
            upstream: json["upstream"]?.string ?? "\(remote)/\(branch)",
            pushed: json["pushed"]?.bool ?? true,
            ahead: json["ahead"]?.int ?? 0,
            behind: json["behind"]?.int ?? 0
        )
    }
}

public struct RudderGitPrCheck: Equatable, Sendable, Identifiable {
    public enum Status: String, Equatable, Sendable {
        case passed, failed, pending
    }

    public var id: String { name }
    public var name: String
    public var status: Status
    public var conclusion: String?
    public var detailsUrl: String?

    public init(name: String, status: Status, conclusion: String? = nil, detailsUrl: String? = nil) {
        self.name = name
        self.status = status
        self.conclusion = conclusion
        self.detailsUrl = detailsUrl
    }

    public init?(json: RudderJSON) {
        guard let name = json["name"]?.string else { return nil }
        let status = Status(rawValue: json["status"]?.string ?? "pending") ?? .pending
        self.init(name: name, status: status, conclusion: json["conclusion"]?.string, detailsUrl: json["detailsUrl"]?.string)
    }
}

public struct RudderGitPrChecksSummary: Equatable, Sendable {
    public var total: Int
    public var passed: Int
    public var failed: Int
    public var pending: Int
    public var items: [RudderGitPrCheck]

    public init(total: Int = 0, passed: Int = 0, failed: Int = 0, pending: Int = 0, items: [RudderGitPrCheck] = []) {
        self.total = total
        self.passed = passed
        self.failed = failed
        self.pending = pending
        self.items = items
    }

    public init(json: RudderJSON?) {
        guard let json else {
            self.init()
            return
        }
        self.init(
            total: json["total"]?.int ?? 0,
            passed: json["passed"]?.int ?? 0,
            failed: json["failed"]?.int ?? 0,
            pending: json["pending"]?.int ?? 0,
            items: json["items"]?.array?.compactMap(RudderGitPrCheck.init(json:)) ?? []
        )
    }
}

public struct RudderGitPrInfo: Equatable, Sendable {
    public var number: Int
    public var title: String
    public var url: String
    public var state: String
    public var isDraft: Bool
    public var headRefName: String
    public var baseRefName: String
    public var checks: RudderGitPrChecksSummary

    public init(number: Int, title: String, url: String, state: String = "OPEN", isDraft: Bool = false,
                headRefName: String = "", baseRefName: String = "", checks: RudderGitPrChecksSummary = .init()) {
        self.number = number
        self.title = title
        self.url = url
        self.state = state
        self.isDraft = isDraft
        self.headRefName = headRefName
        self.baseRefName = baseRefName
        self.checks = checks
    }

    public init?(json: RudderJSON) {
        guard let number = json["number"]?.int, let url = json["url"]?.string else { return nil }
        self.init(
            number: number,
            title: json["title"]?.string ?? "PR #\(number)",
            url: url,
            state: json["state"]?.string ?? "OPEN",
            isDraft: json["isDraft"]?.bool ?? false,
            headRefName: json["headRefName"]?.string ?? "",
            baseRefName: json["baseRefName"]?.string ?? "",
            checks: RudderGitPrChecksSummary(json: json["checks"])
        )
    }
}

public struct RudderGitPrStatus: Equatable, Sendable {
    public var cliAvailable: Bool
    public var authenticated: Bool
    public var pr: RudderGitPrInfo?

    public init(cliAvailable: Bool, authenticated: Bool, pr: RudderGitPrInfo? = nil) {
        self.cliAvailable = cliAvailable
        self.authenticated = authenticated
        self.pr = pr
    }

    public init(json: RudderJSON) {
        self.init(
            cliAvailable: json["cliAvailable"]?.bool ?? false,
            authenticated: json["authenticated"]?.bool ?? false,
            pr: json["pr"].flatMap(RudderGitPrInfo.init(json:))
        )
    }
}

public struct RudderGitPrCreateResult: Equatable, Sendable {
    public var pr: RudderGitPrInfo
    public var created: Bool
    public var pushed: Bool

    public init(pr: RudderGitPrInfo, created: Bool, pushed: Bool) {
        self.pr = pr
        self.created = created
        self.pushed = pushed
    }

    public init?(json: RudderJSON) {
        guard let prJSON = json["pr"], let pr = RudderGitPrInfo(json: prJSON) else { return nil }
        self.init(pr: pr, created: json["created"]?.bool ?? true, pushed: json["pushed"]?.bool ?? false)
    }
}

public struct RudderGuideTourLine: Equatable, Hashable, Sendable {
    public enum Kind: String, Equatable, Hashable, Sendable {
        case ctx, add, del
    }

    public var kind: Kind
    public var oldLine: Int?
    public var newLine: Int?
    public var text: String

    public init(kind: Kind, oldLine: Int? = nil, newLine: Int? = nil, text: String) {
        self.kind = kind
        self.oldLine = oldLine
        self.newLine = newLine
        self.text = text
    }

    public init?(json: RudderJSON) {
        guard let text = json["text"]?.string else { return nil }
        let kind = Kind(rawValue: json["kind"]?.string ?? "ctx") ?? .ctx
        self.init(kind: kind, oldLine: json["oldLine"]?.int, newLine: json["newLine"]?.int, text: text)
    }
}

public struct RudderGuideTourSnippet: Equatable, Hashable, Sendable {
    public var path: String
    public var startLine: Int
    public var endLine: Int
    public var added: Int
    public var removed: Int
    public var lines: [RudderGuideTourLine]

    public init(path: String, startLine: Int, endLine: Int, added: Int, removed: Int, lines: [RudderGuideTourLine]) {
        self.path = path
        self.startLine = startLine
        self.endLine = endLine
        self.added = added
        self.removed = removed
        self.lines = lines
    }

    public init?(json: RudderJSON) {
        guard let path = json["path"]?.string else { return nil }
        let lines = json["lines"]?.array?.compactMap(RudderGuideTourLine.init(json:)) ?? []
        self.init(
            path: path,
            startLine: json["startLine"]?.int ?? 1,
            endLine: json["endLine"]?.int ?? 1,
            added: json["added"]?.int ?? 0,
            removed: json["removed"]?.int ?? 0,
            lines: lines
        )
    }

    public var rangeLabel: String {
        startLine == endLine ? "L\(startLine)" : "L\(startLine)–L\(endLine)"
    }

    /// Converts the curated snippet into a unified-patch `RudderToolDiff` preserving exact line numbers for v259 review anchoring.
    public func toToolDiff() -> RudderToolDiff {
        let oldStart = lines.compactMap(\.oldLine).min() ?? startLine
        let newStart = lines.compactMap(\.newLine).min() ?? startLine
        let oldCount = lines.filter { $0.kind != .add }.count
        let newCount = lines.filter { $0.kind != .del }.count
        var rows: [String] = ["@@ -\(oldStart),\(oldCount) +\(newStart),\(newCount) @@"]
        for line in lines {
            switch line.kind {
            case .ctx: rows.append(" \(line.text)")
            case .add: rows.append("+\(line.text)")
            case .del: rows.append("-\(line.text)")
            }
        }
        return RudderToolDiff(path: path, patch: rows.joined(separator: "\n"))
    }
}

public struct RudderGuideTourStep: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var index: Int
    public var total: Int
    public var intent: String
    public var shortTitle: String
    public var title: String
    public var summary: String
    public var files: [String]
    public var snippet: RudderGuideTourSnippet

    public init(id: String, index: Int, total: Int, intent: String, shortTitle: String,
                title: String, summary: String, files: [String], snippet: RudderGuideTourSnippet) {
        self.id = id
        self.index = index
        self.total = total
        self.intent = intent
        self.shortTitle = shortTitle
        self.title = title
        self.summary = summary
        self.files = files
        self.snippet = snippet
    }

    public init?(json: RudderJSON) {
        guard let id = json["id"]?.string,
              let title = json["title"]?.string,
              let snippetJSON = json["snippet"],
              let snippet = RudderGuideTourSnippet(json: snippetJSON) else { return nil }
        self.init(
            id: id,
            index: json["index"]?.int ?? 1,
            total: json["total"]?.int ?? 1,
            intent: json["intent"]?.string ?? "other",
            shortTitle: json["shortTitle"]?.string ?? title,
            title: title,
            summary: json["summary"]?.string ?? "",
            files: json["files"]?.array?.compactMap(\.string) ?? [snippet.path],
            snippet: snippet
        )
    }
}

public struct RudderGuideTour: Equatable, Sendable {
    public var fingerprint: String
    public var locale: String
    public var cached: Bool
    public var steps: [RudderGuideTourStep]

    public init(fingerprint: String, locale: String, cached: Bool = false, steps: [RudderGuideTourStep]) {
        self.fingerprint = fingerprint
        self.locale = locale
        self.cached = cached
        self.steps = steps
    }

    public init?(json: RudderJSON) {
        guard let fp = json["fingerprint"]?.string else { return nil }
        let steps = json["steps"]?.array?.compactMap(RudderGuideTourStep.init(json:)) ?? []
        self.init(
            fingerprint: fp,
            locale: json["locale"]?.string ?? "zh",
            cached: json["cached"]?.bool ?? false,
            steps: steps
        )
    }
}
