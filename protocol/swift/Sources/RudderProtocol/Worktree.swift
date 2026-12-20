import Foundation

/// One Git worktree entry returned by `git.worktree.list` or `git.worktree.create`.
public struct RudderGitWorktree: Equatable, Hashable, Sendable, Identifiable {
    public var path: String
    public var branch: String?
    public var oid: String?
    public var isMain: Bool
    public var dirty: Bool
    public var locked: Bool

    public var id: String { path }

    public var folderName: String {
        let trimmed = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
        return (trimmed as NSString).lastPathComponent
    }

    public var shortOid: String? {
        guard let oid, !oid.isEmpty else { return nil }
        return String(oid.prefix(7))
    }

    public init(path: String, branch: String? = nil, oid: String? = nil, isMain: Bool = false, dirty: Bool = false, locked: Bool = false) {
        self.path = path
        self.branch = branch
        self.oid = oid
        self.isMain = isMain
        self.dirty = dirty
        self.locked = locked
    }

    public init?(json: RudderJSON) {
        guard let path = json["path"]?.string, !path.isEmpty else { return nil }
        self.init(
            path: path,
            branch: json["branch"]?.string,
            oid: json["oid"]?.string,
            isMain: json["isMain"]?.bool ?? false,
            dirty: json["dirty"]?.bool ?? false,
            locked: json["locked"]?.bool ?? false
        )
    }
}

/// Complete response from `git.worktree.list`.
public struct RudderGitWorktreeList: Equatable, Hashable, Sendable {
    public var root: String
    public var currentPath: String
    public var defaultBranch: String?
    public var branches: [String]
    public var items: [RudderGitWorktree]

    public init(root: String, currentPath: String, defaultBranch: String? = nil, branches: [String] = [], items: [RudderGitWorktree] = []) {
        self.root = root
        self.currentPath = currentPath
        self.defaultBranch = defaultBranch
        self.branches = branches
        self.items = items
    }

    public init?(json: RudderJSON) {
        guard let root = json["root"]?.string, !root.isEmpty else { return nil }
        let currentPath = json["currentPath"]?.string ?? root
        let defaultBranch = json["defaultBranch"]?.string
        let branches = json["branches"]?.array?.compactMap(\.string) ?? []
        let items = json["items"]?.array?.compactMap(RudderGitWorktree.init(json:)) ?? []
        self.init(root: root, currentPath: currentPath, defaultBranch: defaultBranch, branches: branches, items: items)
    }
}

/// Client-side branch name validation and `<repo>-wt-<slug>` naming parity with `rudderd`.
public enum RudderGitWorktreeNaming {
    public enum BranchValidationIssue: Equatable, Sendable {
        case empty
        case leadingDash
        case syntax
    }

    /// Mirrors `slugifyBranch` in `rudderd/src/git-worktree.ts`.
    public static func slug(for branch: String) -> String {
        let lower = branch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var out = ""
        var pendingDash = false
        for scalar in lower.unicodeScalars {
            let isAllowed = (scalar.value >= 97 && scalar.value <= 122)
                || (scalar.value >= 48 && scalar.value <= 57)
                || scalar == "_"
                || scalar == "-"
            if isAllowed {
                if pendingDash, !out.isEmpty { out.append("-") }
                pendingDash = false
                out.unicodeScalars.append(scalar)
                if out.count >= 64 { break }
            } else if !out.isEmpty {
                pendingDash = true
            }
        }
        while out.hasPrefix("-") { out.removeFirst() }
        while out.hasSuffix("-") { out.removeLast() }
        if out.count > 64 {
            out = String(out.prefix(64))
            while out.hasSuffix("-") { out.removeLast() }
        }
        return out.isEmpty ? "worktree" : out
    }

    private static let branchStopWords: Set<String> = [
        "the", "a", "an", "in", "on", "of", "to", "for", "all", "with", "and", "or", "is", "are"
    ]
    private static let fixKeywords: Set<String> = [
        "fix", "bug", "error", "crash", "race", "fail", "failed", "broken", "issue"
    ]
    private static let fixChineseTerms: [String] = ["修复", "排查", "报错", "故障", "崩溃"]

    /// Derives a safe git branch slug (e.g. `fix/login-redirect-race-auth`) from a draft prompt.
    /// Mirrors `suggestWorktreeBranch` in `rudderd/src/git-worktree.ts`.
    public static func suggestBranch(fromPrompt prompt: String, fallbackSeed: String = "work") -> String {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        let tokens = lower.split(whereSeparator: { scalar in
            !scalar.isASCII || !(scalar.isLetter || scalar.isNumber)
        }).map(String.init)
        let isFix = tokens.contains(where: { fixKeywords.contains($0) })
            || fixChineseTerms.contains(where: { trimmed.contains($0) })
        let prefix = isFix ? "fix" : "feat"
        let words = tokens
            .filter { !$0.isEmpty && !branchStopWords.contains($0) && !(isFix && $0 == "fix") }
            .prefix(4)
        if words.isEmpty {
            let seed = slug(for: fallbackSeed)
            return "task/\(seed.isEmpty ? "work" : seed)"
        }
        return "\(prefix)/\(slug(for: words.joined(separator: "-")))"
    }

    /// Computes sibling directory `<parent>/<repo>-wt-<slug>`.
    public static func defaultPath(repoRoot: String, branch: String) -> String {
        var normalized = repoRoot
        while normalized.count > 1 && normalized.hasSuffix("/") { normalized.removeLast() }
        let repoName = (normalized as NSString).lastPathComponent
        let parent = (normalized as NSString).deletingLastPathComponent
        let folder = "\(repoName.isEmpty ? "repo" : repoName)-wt-\(slug(for: branch))"
        if parent.isEmpty || parent == "." { return folder }
        return parent == "/" ? "/\(folder)" : "\(parent)/\(folder)"
    }

    public static func validateBranch(_ branch: String) -> BranchValidationIssue? {
        let trimmed = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .empty }
        if trimmed.hasPrefix("-") { return .leadingDash }
        if trimmed.hasPrefix("/") || trimmed.hasSuffix("/") || trimmed.hasSuffix(".") || trimmed.hasSuffix(".lock") {
            return .syntax
        }
        if trimmed.contains("..") || trimmed.contains("//") || trimmed.contains("@{") {
            return .syntax
        }
        let forbidden: Set<UnicodeScalar> = ["~", "^", ":", "?", "*", "[", "\\", " "]
        for scalar in trimmed.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7f || CharacterSet.whitespacesAndNewlines.contains(scalar) || forbidden.contains(scalar) {
                return .syntax
            }
        }
        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        if segments.contains(where: { $0.isEmpty || $0.hasPrefix(".") || $0.hasSuffix(".") || $0.hasSuffix(".lock") }) {
            return .syntax
        }
        return nil
    }
}
