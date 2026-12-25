import Foundation

/// One repository a thread works in. Its own location sends each Git action to
/// the right checkout, so two files with the same path stay apart.
struct ScopedRepository: Equatable, Identifiable, Sendable {
  let id: String
  let name: String
  let location: ProjectLocation
  /// The thread's branch, set only for a checkout in a worktree.
  var threadBranch: String?
  /// The branch the host last saw in that checkout.
  var checkedOutBranch: String?

  var isRoot: Bool { id == ProjectRepository.rootID }
}

/// Which repositories a thread works in: its project's own ones, or the set
/// checked out in its worktree.
struct ThreadRepositoryScope: Equatable, Sendable {
  /// False for a single-repository project and for a worktree of only its root.
  var isMulti = false
  /// The project folder itself is not a repository, so Git must not be set up there.
  var isFolder = false
  var repositories: [ScopedRepository] = []

  /// The project's own repository stands beside the others, so it is named too.
  var hasPeerRoot = false

  /// Names beside the project, a peer root first.
  var names: [String] {
    (hasPeerRoot ? repositories.filter(\.isRoot) : []).map(\.name)
      + repositories.filter { !$0.isRoot }.map(\.name)
  }

  static func project(_ list: ProjectRepositoryList?) -> Self {
    guard let list, list.layout != .single else { return Self() }
    let isFolder = list.layout != .superproject
    let visible = list.repositories.filter { !$0.hidden && (!isFolder || !$0.isRoot) }
    guard isFolder || visible.contains(where: { !$0.isRoot }) else { return Self() }
    return Self(
      isMulti: true, isFolder: isFolder,
      repositories: visible.filter { $0.state == .ready }.map {
        ScopedRepository(id: $0.id, name: $0.name, location: $0.location)
      })
  }

  static func worktree(_ checkouts: [WorktreeRepository]?) -> Self {
    guard let checkouts, checkouts.contains(where: { !$0.isRoot }) else { return Self() }
    return Self(
      isMulti: true, isFolder: !checkouts.contains(where: \.isRoot),
      repositories: checkouts.filter { $0.state == "ready" }.map {
        ScopedRepository(
          id: $0.repositoryId, name: $0.name, location: $0.location,
          threadBranch: $0.branch, checkedOutBranch: $0.currentBranch)
      })
  }
}

extension RepositoriesStore {
  func scope(projectID: String, worktreePath: String?) -> ThreadRepositoryScope {
    let list = list(projectID)
    var scope =
      if let path = worktreePath, !path.isEmpty {
        ThreadRepositoryScope.worktree(worktree(projectID, path)?.value)
      } else {
        ThreadRepositoryScope.project(list)
      }
    if scope.isMulti, RepositorySelectionRules.peerRoot(list) != nil {
      scope.hasPeerRoot = true
      scope.repositories =
        scope.repositories.filter(\.isRoot) + scope.repositories.filter { !$0.isRoot }
    }
    return scope
  }

  /// Nothing more is asked for a worktree of a single-repository project.
  func loadScope(projectID: String, worktreePath: String?) async {
    await loadProject(projectID)
    guard let path = worktreePath, !path.isEmpty,
      let list = list(projectID), list.layout != .single
    else { return }
    await loadWorktree(projectID, path: path)
  }

  /// Rows only fill in what is missing; an open screen reads the list again.
  func loadScopeIfNeeded(projectID: String, worktreePath: String?) async {
    if entry(projectID) == nil { await loadProject(projectID) }
    guard let path = worktreePath, !path.isEmpty, !isWorktreeCurrent(projectID, path),
      let list = list(projectID), list.layout != .single
    else { return }
    await loadWorktree(projectID, path: path)
  }
}

/// Files a rewind undoes, by the repository they belong to.
struct RepositoryChangedFiles: Equatable, Identifiable {
  let id: String
  let name: String
  let files: [RichCheckpointChangedFile]

  /// In the project's order. A path repeated in one repository counts once, and
  /// the same path in two repositories counts twice.
  static func group(
    _ files: [RichCheckpointChangedFile], repositories: [ProjectRepository], projectName: String
  ) -> [Self] {
    var groups: [String: [String: RichCheckpointChangedFile]] = [:]
    for file in files {
      groups[file.repositoryID ?? ProjectRepository.rootID, default: [:]][file.path] = file
    }
    let order = Dictionary(
      repositories.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { a, _ in a })
    return groups.map { id, files in
      // A repository taken out of the project since then has only its id left.
      let name = repositories.first { $0.id == id }?.name
        ?? (id == ProjectRepository.rootID ? projectName : id)
      return Self(id: id, name: name, files: files.values.sorted { $0.path < $1.path })
    }
    .sorted { (order[$0.id] ?? .max, $0.id) < (order[$1.id] ?? .max, $1.id) }
  }

  /// Files changed by the turns that finished after `checkpoint` was taken.
  static func after(
    _ checkpoint: RichCheckpoint, turns: [RichCheckpoint]
  ) -> [RichCheckpointChangedFile] {
    turns.filter { turn in
      turn.id != checkpoint.id
        && (turn.baseCheckpointItemID == checkpoint.id || turn.capturedAt > checkpoint.capturedAt)
    }
    .flatMap { $0.changedFiles ?? [] }
  }

  /// Files changed by the turns that a rewind to `checkpointItemID` undoes.
  static func since(
    _ checkpointItemID: String, items: [RichRuntimeItem], turns: [RichCheckpoint]
  ) -> [RichCheckpointChangedFile] {
    let position = Dictionary(
      items.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { a, _ in a })
    guard let start = position[checkpointItemID] else { return [] }
    return turns.flatMap { turn -> [RichCheckpointChangedFile] in
      guard let base = turn.baseCheckpointItemID, let index = position[base], index >= start
      else { return [] }
      return turn.changedFiles ?? []
    }
  }
}

/// The agent's request to work in one more repository.
struct AddRepositoryRequest: Equatable {
  let name: String
  let reason: String?
  let allowOptionID: String
  let denyOptionID: String

  init?(_ request: RichOpenRequest) {
    guard let details = request.payload.details?.objectValue,
      details["kind"]?.stringValue == "add_repository",
      let name = details["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
      !name.isEmpty
    else { return nil }
    self.name = name
    let reason = details["reason"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.reason = reason?.isEmpty == false ? reason : nil
    let ids = request.payload.options?.map(\.optionID) ?? []
    allowOptionID = ids.first { $0.hasPrefix("allow") } ?? "allow"
    denyOptionID = ids.first { $0.hasPrefix("deny") } ?? "deny"
  }
}
