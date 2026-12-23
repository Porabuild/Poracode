import Foundation

/// Read-only per-thread Git/PR summary published by the host.
///
/// Port of `remoteThreadGitSummarySchema` (`src/shared/remote/protocol.ts`).
/// Every field is required on the wire except `remoteFetchProblem`; `pr` is nullable but never omitted.
struct GitThreadSummary: Sendable, Equatable {
  struct PullRequest: Sendable, Equatable {
    enum State: String, Sendable, Equatable, CaseIterable {
      case open
      case draft
      case merged
      case closed
    }

    var number: Int
    var state: State
    var title: String
    var url: String
    var isDraft: Bool
    var checksStatus: String?
    var isInMergeQueue: Bool? = nil
    var mergeQueuePosition: Int? = nil
  }

  var isRepo: Bool
  var branch: String
  var totalInsertions: Int
  var totalDeletions: Int
  var ahead: Int
  var behind: Int
  var pullRequest: PullRequest?
  /// Optional host-persisted multi-PR links; absent on older hosts.
  var pullRequests: [RemoteThreadPullRequestLink]? = nil
  /// Present only when the summary is derived from a host git status whose last fetch failed.
  var remoteFetchProblem: ProjectGitRemoteFetchProblem?

  var hasLocalChanges: Bool { totalInsertions > 0 || totalDeletions > 0 }
  var isDiverged: Bool { ahead > 0 || behind > 0 }

  init(status: ProjectGitStatus) {
    isRepo = status.isRepo
    branch = status.branch
    totalInsertions = status.totalInsertions
    totalDeletions = status.totalDeletions
    ahead = status.ahead
    behind = status.behind
    pullRequest = nil
    pullRequests = nil
    remoteFetchProblem = status.remoteFetchProblem
  }

  init(wire value: JSONValue) throws {
    guard let object = value.objectValue else {
      throw GitStateDecoding.invalid("RemoteThreadGitSummary")
    }
    guard let isRepo = object["isRepo"]?.boolValue,
      let branch = object["branch"]?.stringValue
    else { throw GitStateDecoding.invalid("RemoteThreadGitSummary") }
    self.isRepo = isRepo
    self.branch = branch
    self.totalInsertions = try Self.count(object["totalInsertions"], field: "totalInsertions")
    self.totalDeletions = try Self.count(object["totalDeletions"], field: "totalDeletions")
    self.ahead = try Self.count(object["ahead"], field: "ahead")
    self.behind = try Self.count(object["behind"], field: "behind")
    guard let pr = object["pr"] else {
      throw GitStateDecoding.invalid("RemoteThreadGitSummary.pr")
    }
    self.pullRequest = pr.isNull ? nil : try Self.pullRequest(pr)
    if let rawLinks = object["pullRequests"], !rawLinks.isNull,
      let data = try? JSONEncoder().encode(rawLinks),
      let decoded = try? JSONDecoder().decode([RemoteThreadPullRequestLink].self, from: data) {
      self.pullRequests = decoded
    } else {
      self.pullRequests = nil
    }
    self.remoteFetchProblem = try Self.fetchProblem(object["remoteFetchProblem"])
  }

  /// Optional on the wire: absent on old hosts and after a successful fetch.
  private static func fetchProblem(_ value: JSONValue?) throws -> ProjectGitRemoteFetchProblem? {
    guard let value, !value.isNull else { return nil }
    guard let object = value.objectValue,
      let remote = object["remote"]?.stringValue,
      let message = object["message"]?.stringValue,
      let failedAt = object["failedAt"]?.stringValue
    else { throw GitStateDecoding.invalid("RemoteThreadGitSummary.remoteFetchProblem") }
    return ProjectGitRemoteFetchProblem(remote: remote, message: message, failedAt: failedAt)
  }

  /// Decodes a full `Record<threadId, summary>` replacement.
  static func map(wire value: JSONValue) throws -> [String: GitThreadSummary] {
    guard let object = value.objectValue else {
      throw GitStateDecoding.invalid("RemoteGitSummaries")
    }
    var result: [String: GitThreadSummary] = [:]
    for (threadId, entry) in object {
      guard !threadId.isEmpty else {
        throw GitStateDecoding.invalid("RemoteGitSummaries")
      }
      result[threadId] = try GitThreadSummary(wire: entry)
    }
    return result
  }

  private static func count(_ value: JSONValue?, field: String) throws -> Int {
    guard let number = value?.numberInt, number >= 0 else {
      throw GitStateDecoding.invalid("RemoteThreadGitSummary.\(field)")
    }
    return number
  }

  private static func pullRequest(_ value: JSONValue) throws -> PullRequest {
    guard let object = value.objectValue,
      let number = object["number"]?.numberInt,
      let rawState = object["state"]?.stringValue,
      let state = PullRequest.State(rawValue: rawState),
      let title = object["title"]?.stringValue,
      let url = object["url"]?.stringValue,
      let isDraft = object["isDraft"]?.boolValue
    else { throw GitStateDecoding.invalid("RemoteThreadGitSummary.pr") }
    var checksStatus: String?
    if let checks = object["checksStatus"] {
      guard let text = checks.stringValue else {
        throw GitStateDecoding.invalid("RemoteThreadGitSummary.pr.checksStatus")
      }
      checksStatus = text
    }
    return PullRequest(
      number: number,
      state: state,
      title: title,
      url: url,
      isDraft: isDraft,
      checksStatus: checksStatus,
      isInMergeQueue: object["isInMergeQueue"]?.boolValue,
      mergeQueuePosition: object["mergeQueue"]?["position"]?.numberInt
        ?? object["mergeQueuePosition"]?.numberInt
    )
  }
}
