import Foundation
import os

/// One pull-request row on the top-level Pull requests page, combining the
/// wire summary with the project it came from.
struct PullRequestsEntry: Identifiable, Equatable, Sendable {
  let project: RemoteProject
  let summary: GitHubPullRequestSummary
  let viewerLogin: String?

  var id: String { "\(repository)#\(summary.number)" }
  var projectName: String { project.name }
  var repository: String { summary.repository ?? project.name }
  var createdAt: Date? {
    summary.createdAt.flatMap { PullRequestsEntry.parseDate($0) }
  }
  var updatedAt: Date? {
    summary.updatedAt.flatMap { PullRequestsEntry.parseDate($0) }
  }

  private static let isoLock = OSAllocatedUnfairLock()
  private nonisolated(unsafe) static let isoFractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()
  private nonisolated(unsafe) static let isoStandard: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  private static func parseDate(_ value: String) -> Date? {
    isoLock.withLock {
      isoFractional.date(from: value) ?? isoStandard.date(from: value)
    }
  }
}

struct PullRequestReviewRoute: Hashable, Sendable {
  let number: Int64
  let title: String
  let url: String?
  let headBranch: String?
  let state: String?
  let isDraft: Bool
  let location: GitHubProjectLocation
  let forgeSourceData: Data?

  init(entry: PullRequestsEntry) {
    number = entry.summary.number
    title = entry.summary.title
    url = entry.summary.url
    headBranch = entry.summary.headBranch
    state = entry.summary.state
    isDraft = entry.summary.isDraft
    location = GitHubProjectLocation(entry.project.location)
    forgeSourceData = entry.summary.forgeSourceData
  }

  init(number: Int64, url: String?, location: GitHubProjectLocation) {
    self.number = number
    title = "#\(number)"
    self.url = url
    headBranch = nil
    state = nil
    isDraft = false
    self.location = location
    forgeSourceData = nil
  }
}

/// A plain GitHub pull request URL from chat. Review links, anchors and other
/// hosts are deliberately left to the system browser.
struct GitHubPullRequestLink: Equatable, Sendable {
  let url: URL
  let repository: String
  let number: Int64

  var repositoryKey: String { repository.lowercased() }

  static func parse(_ url: URL) -> GitHubPullRequestLink? {
    guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
      let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
      components.user == nil, components.password == nil, components.port == nil,
      components.host?.lowercased() == "github.com", components.fragment == nil
    else { return nil }
    var path = components.percentEncodedPath
    if path.hasSuffix("/") { path.removeLast() }
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 5, parts[0].isEmpty, parts[3] == "pull" else { return nil }
    let owner = String(parts[1])
    let repository = String(parts[2])
    let digits = String(parts[4])
    guard isValidOwner(owner), isValidRepository(repository),
      !digits.isEmpty, digits.first != "0",
      digits.unicodeScalars.allSatisfy({ (48...57).contains($0.value) }),
      let number = Int64(digits), number > 0
    else { return nil }
    return GitHubPullRequestLink(url: url, repository: "\(owner)/\(repository)", number: number)
  }

  static func isValidOwner(_ value: String) -> Bool {
    let scalars = Array(value.unicodeScalars)
    guard (1...39).contains(scalars.count), isASCIIAlphaNumeric(scalars[0]),
      isASCIIAlphaNumeric(scalars[scalars.count - 1])
    else { return false }
    return scalars.allSatisfy { isASCIIAlphaNumeric($0) || $0.value == 45 }
  }

  static func isValidRepository(_ value: String) -> Bool {
    guard !value.isEmpty, value != ".", value != ".." else { return false }
    return value.unicodeScalars.allSatisfy { scalar in
      isASCIIAlphaNumeric(scalar) || scalar.value == 45 || scalar.value == 46
        || scalar.value == 95
    }
  }

  private static func isASCIIAlphaNumeric(_ scalar: Unicode.Scalar) -> Bool {
    (48...57).contains(scalar.value) || (65...90).contains(scalar.value)
      || (97...122).contains(scalar.value)
  }

  /// Synchronously picks an enabled project of the selected host whose cached
  /// Git status confirms the same HTTP(S) github.com repository.
  func match(
    projects: [RemoteProject],
    gitProjects: [String: GitProjectState],
    connectionId: ClientConnectionID,
    preferredProjectID: String? = nil
  ) -> GitHubPullRequestLinkMatch? {
    var confirmed: [String: GitHubConfirmedRemote] = [:]
    for state in gitProjects.values {
      guard state.ghAvailable != false,
        let remoteInfo = state.status?.objectValue?["remoteInfo"]?.objectValue,
        let identity = GitHubConfirmedRemote(remoteInfo: remoteInfo)
      else { continue }
      if confirmed[state.ref.projectId] == nil { confirmed[state.ref.projectId] = identity }
    }
    let matches = projects.filter { project in
      project.id != RemoteProject.homeScopeID && project.disabled != true
        && confirmed[project.id]?.matches(self) == true
    }
    guard let project = matches.first(where: { $0.id == preferredProjectID }) ?? matches.first
    else { return nil }
    return GitHubPullRequestLinkMatch(
      projectID: project.id,
      connectionID: connectionId,
      projectLocation: project.location,
      route: PullRequestReviewRoute(
        number: number,
        url: url.absoluteString,
        location: GitHubProjectLocation(project.location)
      )
    )
  }
}

/// Canonical HTTP(S) github.com owner/repo identity from cached Git status
/// `remoteInfo`. SSH/SCP origins and host aliases are intentionally unconfirmed.
struct GitHubConfirmedRemote: Equatable, Sendable {
  let owner: String
  let repo: String

  init?(remoteInfo: [String: JSONValue]) {
    guard remoteInfo["platform"]?.stringValue?.lowercased() == "github",
      let owner = remoteInfo["owner"]?.stringValue,
      !owner.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let repo = remoteInfo["repo"]?.stringValue,
      !repo.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let rawURL = remoteInfo["url"]?.stringValue
    else { return nil }
    let lowerURL = rawURL.lowercased()
    guard lowerURL.hasPrefix("http://") || lowerURL.hasPrefix("https://"),
      let components = URLComponents(string: rawURL),
      let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
      components.host?.lowercased() == "github.com",
      components.user == nil, components.password == nil, components.port == nil,
      components.query == nil, components.fragment == nil
    else { return nil }
    let path = components.percentEncodedPath.trimmingCharacters(
      in: CharacterSet(charactersIn: "/"))
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 2,
      let decodedOwner = String(parts[0]).removingPercentEncoding,
      var decodedRepo = String(parts[1]).removingPercentEncoding
    else { return nil }
    if decodedRepo.lowercased().hasSuffix(".git") { decodedRepo.removeLast(4) }
    guard GitHubPullRequestLink.isValidOwner(decodedOwner),
      GitHubPullRequestLink.isValidRepository(decodedRepo)
    else { return nil }
    self.owner = decodedOwner.lowercased()
    self.repo = decodedRepo.lowercased()
  }

  var repositoryKey: String { "\(owner)/\(repo)" }

  func matches(_ link: GitHubPullRequestLink) -> Bool {
    repositoryKey == link.repositoryKey
  }
}

struct GitHubPullRequestLinkMatch: Identifiable, Hashable, Sendable {
  let projectID: String
  let connectionID: ClientConnectionID
  let projectLocation: ProjectLocation
  let route: PullRequestReviewRoute

  var id: Self { self }
  var identity: ProjectIdentity {
    ProjectIdentity(connectionId: connectionID, projectId: projectID)
  }
}

/// Per-device chat-link preference. Missing storage means the feature is on.
enum GitHubPullRequestLinkPreference {
  static let storageKey = "poracode-chat-pull-request-open-v1"
  static let defaultValue = true

  static func isEnabled(in defaults: UserDefaults = .standard) -> Bool {
    guard let stored = defaults.object(forKey: storageKey) else { return defaultValue }
    return (stored as? Bool) ?? defaultValue
  }
}

enum PullRequestsCategory: String, CaseIterable, Identifiable, Sendable {
  case all
  case reviewing
  case authored

  var id: Self { self }

  var title: String {
    switch self {
    case .all: PullRequestsStrings.all
    case .reviewing: PullRequestsStrings.reviewing
    case .authored: PullRequestsStrings.authored
    }
  }
}

/// Display grouping mirroring the mobile web list: All mode groups rows under
/// Reviewing / Authored / Other headers; a specific filter shows a flat list.
enum PullRequestsGroup: String, CaseIterable, Identifiable, Sendable {
  case reviewing
  case authored
  case other

  var id: Self { self }

  var title: String {
    switch self {
    case .reviewing: PullRequestsStrings.reviewing
    case .authored: PullRequestsStrings.authored
    case .other: PullRequestsStrings.other
    }
  }
}

enum PullRequestsSort: String, CaseIterable, Identifiable, Sendable {
  case recentlyUpdated
  case newest
  case oldest
  case mostCommented

  var id: Self { self }

  var title: String {
    switch self {
    case .newest: PullRequestsStrings.guideText("Newest")
    case .oldest: PullRequestsStrings.guideText("Oldest")
    case .recentlyUpdated: PullRequestsStrings.guideText("Recently updated")
    case .mostCommented: PullRequestsStrings.guideText("Most commented")
    }
  }
}

enum PullRequestsPresentation {
  static func group(for entry: PullRequestsEntry) -> PullRequestsGroup {
    if entry.summary.reviewRequested == true {
      return .reviewing
    }
    if entry.summary.viewerDidAuthor == true {
      return .authored
    }
    return .other
  }

  static func matches(_ entry: PullRequestsEntry, category: PullRequestsCategory) -> Bool {
    switch category {
    case .all: true
    case .reviewing: entry.summary.reviewRequested == true
    case .authored: entry.summary.viewerDidAuthor == true
    }
  }

  static func matches(_ entry: PullRequestsEntry, query: String) -> Bool {
    let value = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else { return true }
    return [
      entry.summary.title,
      entry.repository,
      entry.summary.headBranch ?? "",
      entry.summary.authorLogin ?? "",
      entry.project.name,
      String(entry.summary.number),
    ].contains { $0.localizedCaseInsensitiveContains(value) }
  }

  /// Sorted by the chosen criterion (defaulting to most recent update), then
  /// repository and number for stability.
  static func sorted(
    _ entries: [PullRequestsEntry],
    by sort: PullRequestsSort = .recentlyUpdated
  ) -> [PullRequestsEntry] {
    entries.sorted { lhs, rhs in
      switch sort {
      case .recentlyUpdated:
        let lhsDate = lhs.updatedAt ?? .distantPast
        let rhsDate = rhs.updatedAt ?? .distantPast
        if lhsDate != rhsDate { return lhsDate > rhsDate }
      case .newest:
        let lhsDate = lhs.createdAt ?? lhs.updatedAt ?? .distantPast
        let rhsDate = rhs.createdAt ?? rhs.updatedAt ?? .distantPast
        if lhsDate != rhsDate { return lhsDate > rhsDate }
        if lhs.summary.number != rhs.summary.number { return lhs.summary.number > rhs.summary.number }
      case .oldest:
        let lhsDate = lhs.createdAt ?? lhs.updatedAt ?? .distantFuture
        let rhsDate = rhs.createdAt ?? rhs.updatedAt ?? .distantFuture
        if lhsDate != rhsDate { return lhsDate < rhsDate }
        if lhs.summary.number != rhs.summary.number { return lhs.summary.number < rhs.summary.number }
      case .mostCommented:
        let lhsComments = lhs.summary.commentCount ?? 0
        let rhsComments = rhs.summary.commentCount ?? 0
        if lhsComments != rhsComments { return lhsComments > rhsComments }
        let lhsDate = lhs.updatedAt ?? .distantPast
        let rhsDate = rhs.updatedAt ?? .distantPast
        if lhsDate != rhsDate { return lhsDate > rhsDate }
      }
      if lhs.repository != rhs.repository {
        return lhs.repository.localizedCaseInsensitiveCompare(rhs.repository) == .orderedAscending
      }
      return lhs.summary.number < rhs.summary.number
    }
  }

  /// Two checkouts of the same repository return identical PR rows; keep one.
  static func deduplicated(_ entries: [PullRequestsEntry]) -> [PullRequestsEntry] {
    var seen = Set<String>()
    return entries.filter { seen.insert($0.id).inserted }
  }
}
