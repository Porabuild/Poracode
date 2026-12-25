import Foundation

@testable import App

actor RepositoriesAPIFake: RepositoriesRemoteAPI {
  var list: Result<ProjectRepositoryList, any Error> = .success(.single(projectID: "project-1"))
  var worktree: [WorktreeRepository] = []
  var removal: Result<[WorktreeRemovalRepository], any Error> = .success([])
  /// Answers of the next worktree calls, in order. Then the last one repeats.
  var creations: [Result<RepositoryWorktree, any Error>] = []
  private(set) var createRequests: [CreateRepositoryWorktreeRequest] = []
  var moves: [Result<MovedThread, any Error>] = []
  var onMove: (@Sendable () async -> Void)?
  private(set) var moveRequests: [MoveThreadToRepositoryWorktreeRequest] = []
  private(set) var addRequests: [AddWorktreeRepositoriesRequest] = []
  private(set) var patches: [ProjectRepositoryPatch] = []
  private(set) var listCount = 0
  private(set) var worktreeCount = 0
  private(set) var inspectCount = 0

  func set(list: Result<ProjectRepositoryList, any Error>) { self.list = list }
  func set(worktree: [WorktreeRepository]) { self.worktree = worktree }
  func set(removal: Result<[WorktreeRemovalRepository], any Error>) { self.removal = removal }
  func set(onMove: @escaping @Sendable () async -> Void) { self.onMove = onMove }
  func set(moves: [Result<MovedThread, any Error>]) { self.moves = moves }
  func set(creations: [Result<RepositoryWorktree, any Error>]) { self.creations = creations }

  func listProjectRepositories(projectID: String, refresh: Bool) async throws -> ProjectRepositoryList {
    listCount += 1
    return try list.get()
  }

  func updateProjectRepository(
    projectID: String, repositoryID: String, patch: ProjectRepositoryPatch
  ) async throws -> ProjectRepositoryList {
    patches.append(patch)
    return try list.get()
  }

  func listWorktreeRepositories(projectID: String, worktreePath: String) async throws
    -> [WorktreeRepository]
  {
    worktreeCount += 1
    return worktree
  }

  func inspectWorktreeRemoval(projectID: String, worktreePath: String) async throws
    -> [WorktreeRemovalRepository]
  {
    inspectCount += 1
    return try removal.get()
  }

  func createRepositoryWorktree(_ request: CreateRepositoryWorktreeRequest) async throws
    -> RepositoryWorktree
  {
    createRequests.append(request)
    return try (creations.count > 1 ? creations.removeFirst() : creations[0]).get()
  }

  func addWorktreeRepositories(_ request: AddWorktreeRepositoriesRequest) async throws
    -> [WorktreeRepository]
  {
    addRequests.append(request)
    return worktree
  }

  func moveThreadToRepositoryWorktree(_ request: MoveThreadToRepositoryWorktreeRequest) async throws
    -> MovedThread
  {
    moveRequests.append(request)
    await onMove?()
    return try (moves.count > 1 ? moves.removeFirst() : moves[0]).get()
  }

  func restoreRepositoryBranch(projectID: String, worktreePath: String, repositoryID: String)
    async throws -> WorktreeRepository
  {
    worktree.first { $0.repositoryId == repositoryID }!
  }
}

enum RepositorySamples {
  static func repository(
    _ id: String, state: ProjectRepository.State = .ready, hidden: Bool = false,
    current: String? = "main", base: String? = nil,
    source: String = "found"
  ) -> ProjectRepository {
    ProjectRepository(
      id: id, name: id.isEmpty ? "acme-workspace" : id,
      location: .posix(path: id.isEmpty ? "/acme-workspace" : "/acme-workspace/\(id)"),
      source: id.isEmpty ? "root" : source, state: state, currentBranch: current,
      baseBranch: base, hidden: hidden)
  }

  /// A root with repositories that were all added to it, listed out of order.
  static func peers(last: [String]? = nil) -> ProjectRepositoryList {
    list(
      .superproject,
      [
        repository("web-app", source: "added"), repository("", base: "develop"),
        repository("api", source: "added"),
      ], last: last)
  }

  static func list(
    _ layout: ProjectRepositoryList.Layout = .folder, _ repositories: [ProjectRepository],
    last: [String]? = nil
  ) -> ProjectRepositoryList {
    ProjectRepositoryList(
      projectId: "project-1", layout: layout, repositories: repositories, lastSelection: last)
  }

  static func checkout(_ id: String, branch: String = "feature", current: String? = "feature")
    -> WorktreeRepository
  {
    WorktreeRepository(
      repositoryId: id, name: id.isEmpty ? "acme-workspace" : id,
      location: .posix(path: "/worktrees/feature/\(id)"), branch: branch, currentBranch: current)
  }

  static func branches(_ names: [String], remote: [String] = [], current: String = "main")
    -> ProjectGitBranchList
  {
    ProjectGitBranchList(
      current: current,
      branches: names.map {
        ProjectGitBranchInfo(name: $0, current: $0 == current, commit: "abc", isRemote: false)
      } + remote.map {
        ProjectGitBranchInfo(name: $0, current: false, commit: "abc", isRemote: true, remote: "origin")
      })
  }

  static func change(_ path: String, staged: Bool = false) -> ProjectGitFileChange {
    ProjectGitFileChange(path: path, status: "modified", staged: staged, insertions: 1, deletions: 0)
  }

  static func status(
    branch: String = "feature", staged: [ProjectGitFileChange] = [],
    unstaged: [ProjectGitFileChange] = []
  ) -> ProjectGitStatus {
    ProjectGitStatus(
      isRepo: true, branch: branch, tracking: "", hasRemote: false, remoteInfo: nil, ahead: 0,
      behind: 0, staged: staged, unstaged: unstaged, totalInsertions: 0, totalDeletions: 0)
  }
}

@MainActor
func makeRepositoriesStore(
  _ api: RepositoriesAPIFake, canManageProjects: Bool = true
) -> RepositoriesStore {
  let connectionID = ClientConnectionID()
  let store = RepositoriesStore()
  store.accessProvider = {
    .init(
      connectionID: connectionID, api: api, canOperate: true,
      canManageProjects: canManageProjects, isCurrent: { true })
  }
  return store
}
