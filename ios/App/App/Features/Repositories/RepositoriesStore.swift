import Foundation
import Observation

/// Repositories of projects and of thread worktrees, as the host reports them.
/// The host owns every answer; this only keeps the last one for display.
@MainActor
@Observable
final class RepositoriesStore {
  struct ProjectKey: Hashable {
    let connectionID: ClientConnectionID
    let projectID: String
  }

  struct WorktreeKey: Hashable {
    let project: ProjectKey
    let path: String
  }

  /// A later failure keeps the last answer and sets `failure`.
  struct Entry<Value: Equatable>: Equatable {
    var value: Value?
    var failure: RepositoryFailure?
    var isLoading = false
  }

  /// One host's procedures, valid only while its connection lease is current.
  struct Access {
    let connectionID: ClientConnectionID
    let api: any RepositoriesRemoteAPI
    let canOperate: Bool
    /// Saving a repository's settings needs more than starting threads does.
    let canManageProjects: Bool
    let isCurrent: @MainActor () -> Bool
  }

  private(set) var projects: [ProjectKey: Entry<ProjectRepositoryList>] = [:]
  private(set) var worktrees: [WorktreeKey: Entry<[WorktreeRepository]>] = [:]
  /// Raised for each projects-changed event, so visible lists read again.
  private(set) var changeCount = 0

  /// Known answers stay readable while that host is offline.
  @ObservationIgnored var connectionProvider: @MainActor () -> ClientConnectionID? = { nil }
  @ObservationIgnored var accessProvider: @MainActor () -> Access? = { nil }
  /// Raised by every answer that is newer than the lists still being read.
  @ObservationIgnored private var revisions: [AnyHashable: Int] = [:]
  /// The change notice each worktree was last read for.
  @ObservationIgnored private var worktreeReadChanges: [WorktreeKey: Int] = [:]
  @ObservationIgnored private var reads: [AnyHashable: (change: Int, task: Task<Void, Never>)] = [:]

  var access: Access? { accessProvider() }

  func key(_ projectID: String) -> ProjectKey? {
    (connectionProvider() ?? access?.connectionID)
      .map { ProjectKey(connectionID: $0, projectID: projectID) }
  }

  func list(_ projectID: String) -> ProjectRepositoryList? { entry(projectID)?.value }

  func entry(_ projectID: String) -> Entry<ProjectRepositoryList>? {
    key(projectID).flatMap { projects[$0] }
  }

  /// Whether a change notice arrived after this worktree was last read.
  func isWorktreeCurrent(_ projectID: String, _ path: String) -> Bool {
    key(projectID).map { worktreeReadChanges[.init(project: $0, path: path)] == changeCount } ?? true
  }

  func worktree(_ projectID: String, _ path: String) -> Entry<[WorktreeRepository]>? {
    key(projectID).flatMap { worktrees[.init(project: $0, path: path)] }
  }

  /// The host said its projects changed: read what is on screen again.
  func projectsChanged() { changeCount &+= 1 }

  // MARK: Reading

  func loadProject(_ projectID: String, refresh: Bool = false) async {
    guard projectID != RemoteProject.homeScopeID, let access, let key = key(projectID) else { return }
    if let running = reads[key] {
      await running.task.value
      // A read that began before the change notice may have missed it.
      if !refresh, running.change == changeCount { return }
    }
    var entry = projects[key] ?? Entry()
    entry.isLoading = true
    projects[key] = entry
    let revision = revisions[key, default: 0]
    let task = Task { [weak self] in
      let result = await Self.read(access) {
        try await $0.listProjectRepositories(projectID: projectID, refresh: refresh)
      }
      guard let self else { return }
      reads[key] = nil
      guard revisions[key, default: 0] == revision else { return }
      Self.settle(&projects[key, default: Entry()], result, unsupported: .single(projectID: projectID))
    }
    reads[key] = (changeCount, task)
    await task.value
  }

  func loadWorktree(_ projectID: String, path: String) async {
    guard let access, let project = key(projectID) else { return }
    let key = WorktreeKey(project: project, path: path)
    if let running = reads[key] {
      await running.task.value
      if running.change == changeCount { return }
    }
    worktreeReadChanges[key] = changeCount
    var entry = worktrees[key] ?? Entry()
    entry.isLoading = true
    worktrees[key] = entry
    let revision = revisions[key, default: 0]
    let task = Task { [weak self] in
      let result = await Self.read(access) {
        try await $0.listWorktreeRepositories(projectID: projectID, worktreePath: path)
      }
      guard let self else { return }
      reads[key] = nil
      guard revisions[key, default: 0] == revision else { return }
      Self.settle(&worktrees[key, default: Entry()], result, unsupported: [])
    }
    reads[key] = (changeCount, task)
    await task.value
  }

  private static func read<Value: Sendable>(
    _ access: Access, _ call: @MainActor (any RepositoriesRemoteAPI) async throws -> Value
  ) async -> Result<Value, RepositoryFailure>? {
    do {
      let value = try await call(access.api)
      return access.isCurrent() ? .success(value) : nil
    } catch is CancellationError {
      return nil
    } catch {
      return access.isCurrent() ? .failure(.map(error, isMutation: false)) : nil
    }
  }

  private static func settle<Value: Equatable>(
    _ entry: inout Entry<Value>, _ result: Result<Value, RepositoryFailure>?, unsupported: Value
  ) {
    entry.isLoading = false
    switch result {
    case .success(let value): entry = Entry(value: value)
    case .failure(.unsupported): entry = Entry(value: unsupported)
    case .failure(let failure): entry.failure = failure
    case nil: break
    }
  }

  // MARK: Changing

  func update(_ projectID: String, repositoryID: String, patch: ProjectRepositoryPatch) async throws {
    let (list, key) = try await mutate(projectID, needs: \.canManageProjects) {
      try await $0.updateProjectRepository(
        projectID: projectID, repositoryID: repositoryID, patch: patch)
    }
    revisions[key, default: 0] += 1
    projects[key] = Entry(value: list)
  }

  func create(_ request: CreateRepositoryWorktreeRequest) async throws -> RepositoryWorktree {
    let (created, key) = try await mutate(request.projectId) {
      try await $0.createRepositoryWorktree(request)
    }
    accept(created.repositories, key: .init(project: key, path: created.worktreePath))
    // The host now remembers this selection for the next thread.
    Task { await loadProject(request.projectId, refresh: false) }
    return created
  }

  func add(_ request: AddWorktreeRepositoriesRequest) async throws {
    let (repositories, key) = try await mutate(request.projectId) {
      try await $0.addWorktreeRepositories(request)
    }
    accept(repositories, key: .init(project: key, path: request.worktreePath))
  }

  func move(_ request: MoveThreadToRepositoryWorktreeRequest, projectID: String) async throws
    -> MovedThread
  {
    let (moved, _) = try await mutate(projectID) { try await $0.moveThreadToRepositoryWorktree(request) }
    await loadWorktree(projectID, path: moved.worktreePath)
    return moved
  }

  func restoreBranch(_ projectID: String, path: String, repositoryID: String) async throws {
    let (restored, project) = try await mutate(projectID) {
      try await $0.restoreRepositoryBranch(
        projectID: projectID, worktreePath: path, repositoryID: repositoryID)
    }
    let key = WorktreeKey(project: project, path: path)
    guard let current = worktrees[key]?.value else { return await loadWorktree(projectID, path: path) }
    accept(current.map { $0.id == repositoryID ? restored : $0 }, key: key)
  }

  private func accept(_ repositories: [WorktreeRepository], key: WorktreeKey) {
    revisions[key, default: 0] += 1
    worktrees[key] = Entry(value: repositories)
  }

  private func mutate<Value: Sendable>(
    _ projectID: String, needs permission: KeyPath<Access, Bool> = \.canOperate,
    _ call: @MainActor (any RepositoriesRemoteAPI) async throws -> Value
  ) async throws -> (Value, ProjectKey) {
    guard let access, access[keyPath: permission], let key = key(projectID) else {
      throw RepositoryFailure.unavailable
    }
    do {
      let value = try await call(access.api)
      guard access.isCurrent() else { throw CancellationError() }
      return (value, key)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw RepositoryFailure.map(error, isMutation: true)
    }
  }

  // MARK: Removal

  /// Whether this worktree may hold several repositories. A project that could
  /// not be searched may, so its removal is checked first.
  func mayHoldRepositories(_ projectID: String, path: String) async -> Bool {
    if worktree(projectID, path)?.value?.contains(where: { !$0.isRoot }) == true { return true }
    if list(projectID) == nil { await loadProject(projectID) }
    if let list = list(projectID) { return list.layout != .single }
    return entry(projectID)?.failure != nil
  }

  func removalFindings(_ projectID: String, path: String) async -> WorktreeRemovalFindings {
    guard let access else { return WorktreeRemovalFindings(failure: .init()) }
    let result = await Self.read(access) {
      try await $0.inspectWorktreeRemoval(projectID: projectID, worktreePath: path)
    }
    switch result {
    case .success(let repositories):
      return WorktreeRemovalFindings(
        atRisk: repositories.filter(\.isAtRisk),
        kept: repositories.filter { $0.kept && !$0.isAtRisk })
    case .failure(.unsupported):
      return WorktreeRemovalFindings()
    case .failure(let failure):
      return WorktreeRemovalFindings(
        failure: .init(message: failure, repositories: list(projectID)?.repositories ?? []))
    case nil:
      return WorktreeRemovalFindings(failure: .init())
    }
  }
}

/// What a removal would lose. A failed check is never the same as nothing.
struct WorktreeRemovalFindings: Equatable, Sendable {
  struct Unchecked: Equatable, Sendable {
    /// The repository that could not be checked, if the host named one.
    var repositoryName: String?

    init() {}

    init(message failure: RepositoryFailure, repositories: [ProjectRepository]) {
      guard case .rejected(_, let message) = failure else { return }
      repositoryName = repositories.map(\.name)
        .first { message.contains("\($0) could not be checked") }
    }
  }

  var atRisk: [WorktreeRemovalRepository] = []
  /// Repositories without such work whose folder stays. Nothing to confirm.
  var kept: [WorktreeRemovalRepository] = []
  var failure: Unchecked?

  /// What the listed work confirms. A failed check listed nothing to agree to.
  var confirmation: [ConfirmedRepositoryWork]? {
    guard failure == nil, !atRisk.isEmpty else { return nil }
    return atRisk.map {
      .init(repositoryId: $0.repositoryId, uncommitted: $0.uncommitted, unpushed: $0.unpushed)
    }
  }

  /// The host's answer when a removal would lose work that was not confirmed.
  static let refusalCode = "repository_work_at_risk"

  var needsAttention: Bool { failure != nil || !atRisk.isEmpty }
  /// Whether the dialog has something to say about single repositories.
  var hasDetails: Bool { needsAttention || !kept.isEmpty }
}
