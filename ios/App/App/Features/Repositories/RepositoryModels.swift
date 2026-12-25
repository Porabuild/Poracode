import Foundation

/// Reading models for the host's repository procedures. Every body is checked
/// against the generated remote-v3 codecs before it reaches these types.
struct ProjectRepositoryList: Codable, Equatable, Sendable {
  enum Layout: String, Codable, Sendable { case single, superproject, folder, separate }

  let projectId: String
  let layout: Layout
  var repositories: [ProjectRepository]
  var lastSelection: [String]?
  var truncated: Bool?

  /// What a host without the feature has: one repository, at the project folder.
  static func single(projectID: String) -> Self {
    Self(projectId: projectID, layout: .single, repositories: [])
  }
}

struct ProjectRepository: Codable, Equatable, Identifiable, Sendable {
  enum State: String, Codable, Sendable {
    case ready, missing
    case notDownloaded = "not_downloaded"
  }

  /// The id of the repository at the project folder.
  static let rootID = ""

  let id: String
  let name: String
  let location: ProjectLocation
  var source: String = "found"
  var submodule = false
  var state = State.ready
  var currentBranch: String?
  var description: String?
  var baseBranch: String?
  var hidden = false
  var setupScript: String?
  var copyPatterns: [String]?

  var isRoot: Bool { id == Self.rootID }
}

struct WorktreeRepository: Codable, Equatable, Identifiable, Sendable {
  let repositoryId: String
  let name: String
  let location: ProjectLocation
  let branch: String
  /// Absent when the checkout is on no branch or its folder is gone.
  var currentBranch: String?
  var missing: Bool?
  var baseRef: String?
  var baseCommit: String?
  var createdByUs = true
  var state = "ready"

  var id: String { repositoryId }
  var isRoot: Bool { repositoryId == ProjectRepository.rootID }
}

struct RepositoryBaseSelection: Codable, Equatable, Sendable {
  let repositoryId: String
  let baseBranch: String
}

struct CreateRepositoryWorktreeRequest: Codable, Equatable, Sendable {
  let projectId: String
  var branch: String?
  let selections: [RepositoryBaseSelection]
  let operationKey: String
  var transferUncommitted: Bool?
  var keepChangesInSource: Bool?
}

struct RepositoryWorktree: Codable, Equatable, Sendable {
  let worktreePath: String
  let branch: String
  let repositories: [WorktreeRepository]
}

struct AddWorktreeRepositoriesRequest: Codable, Equatable, Sendable {
  let projectId: String
  let worktreePath: String
  let selections: [RepositoryBaseSelection]
  let operationKey: String
}

/// The host stops the agent, moves the thread and starts the agent again.
struct MoveThreadToRepositoryWorktreeRequest: Codable, Equatable, Sendable {
  let threadId: String
  let selections: [RepositoryBaseSelection]
  let withChanges: Bool
  let operationKey: String
}

struct MovedThread: Codable, Equatable, Sendable {
  let threadId: String
  let worktreePath: String
  let branch: String
  /// Names of repositories edited during the move. Their old folder has the changes too.
  var changesKeptIn: [String]?
}

struct WorktreeRemovalRepository: Codable, Equatable, Identifiable, Sendable {
  let repositoryId: String
  let name: String
  let uncommitted: Int
  let unpushed: Int
  /// Poracode did not make this worktree, so its folder and branch stay.
  var kept = false

  var id: String { repositoryId }
  var isAtRisk: Bool { uncommitted > 0 || unpushed > 0 }
}

extension WorktreeRemovalRepository {
  init(from decoder: any Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    repositoryId = try container.decode(String.self, forKey: .repositoryId)
    name = try container.decode(String.self, forKey: .name)
    uncommitted = try container.decode(Int.self, forKey: .uncommitted)
    unpushed = try container.decode(Int.self, forKey: .unpushed)
    kept = try container.decodeIfPresent(Bool.self, forKey: .kept) ?? false
  }
}

/// What the user agreed to lose in one repository. The host refuses a removal
/// that would lose more.
struct ConfirmedRepositoryWork: Codable, Hashable, Sendable {
  let repositoryId: String
  let uncommitted: Int
  let unpushed: Int
}

/// An absent key keeps the saved value and an explicit null clears it.
struct ProjectRepositoryPatch: Encodable, Equatable, Sendable {
  var description: String??
  var baseBranch: String??
  var hidden: Bool?

  var isEmpty: Bool { description == nil && baseBranch == nil && hidden == nil }

  private enum CodingKeys: String, CodingKey { case description, baseBranch, hidden }

  func encode(to encoder: any Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    if let description { try container.encode(description, forKey: .description) }
    if let baseBranch { try container.encode(baseBranch, forKey: .baseBranch) }
    try container.encodeIfPresent(hidden, forKey: .hidden)
  }
}

/// A repository call that did not work. The host's sentence is kept, because it
/// names the repository and the reason.
enum RepositoryFailure: Error, Equatable, Sendable {
  case unavailable
  /// The host is older than this feature.
  case unsupported
  /// The request may have been carried out. A retry must reuse its operation key.
  case uncertain
  case rejected(code: String, message: String)

  static func map(_ error: any Error, isMutation: Bool) -> Self {
    if let failure = error as? RepositoryFailure { return failure }
    guard let error = error as? RemoteClientError else {
      return isMutation ? .uncertain : .unavailable
    }
    if isUnsupported(error) { return .unsupported }
    let named = error.code.hasPrefix("repository_") || error.code.hasPrefix("checkpoint_repository_")
    if isMutation, !named,
      RemoteMutationClassification.classify(statusCode: error.status, code: error.code)
        == .requestMayHaveCommitted
    {
      return .uncertain
    }
    guard error.status > 0 else { return .unavailable }
    return .rejected(code: error.code, message: error.message)
  }

  static func isUnsupported(_ error: RemoteClientError) -> Bool {
    if error.status == 403 { return error.code == "git_procedure_not_allowed" }
    return error.status == 404
      && ["git_procedure_not_allowed", "not_found", "procedure_not_found", "request_failed"]
        .contains(error.code)
  }
}
