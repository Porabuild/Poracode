import Foundation
import Observation

/// Which repositories a thread will use and the branch each one starts from.
/// Shared by the new-thread and running-thread sheets.
@MainActor
@Observable
final class RepositoryChoices {
  typealias BranchLoader = @MainActor (ProjectRepository) async throws -> ProjectGitBranchList
  /// The base branch set for the whole project. Used for its own repository.
  typealias ProjectBase = @MainActor () -> String?

  struct Branches: Equatable {
    var list: ProjectGitBranchList?
    var hasReadError = false
  }

  /// Nil until the user changes the preselected set.
  private(set) var chosen: Set<String>?
  private(set) var bases: [String: String] = [:]
  private(set) var branches: [String: Branches] = [:]

  @ObservationIgnored private let projectBase: ProjectBase
  @ObservationIgnored private let loadBranches: BranchLoader
  @ObservationIgnored private var loading: [String: Task<Void, Never>] = [:]

  init(projectBase: @escaping ProjectBase = { nil }, loadBranches: @escaping BranchLoader) {
    self.projectBase = projectBase
    self.loadBranches = loadBranches
  }

  func reset() {
    loading.values.forEach { $0.cancel() }
    loading = [:]
    chosen = nil
    bases = [:]
    branches = [:]
  }

  // MARK: Selection

  /// `isNew` is false for a sheet that adds to a thread, where nothing is
  /// checked at first. A listed root is checked in every new thread.
  func selected(in list: ProjectRepositoryList, isNew: Bool = true) -> Set<String> {
    let usable = Set(
      RepositorySelectionRules.choosable(list).filter { $0.state == .ready }.map(\.id))
    guard isNew else { return (chosen ?? []).intersection(usable) }
    var ids = chosen ?? RepositorySelectionRules.defaultSelection(list)
    ids.insert(ProjectRepository.rootID)
    return ids.intersection(usable)
  }

  /// The repositories a new worktree is made of. A project with a repository
  /// of its own can start with that one alone.
  func starting(in list: ProjectRepositoryList, isNew: Bool = true) -> [ProjectRepository] {
    let ids = selected(in: list, isNew: isNew)
    let repositories = RepositorySelectionRules.choosable(list).filter { ids.contains($0.id) }
    guard isNew, repositories.isEmpty, let root = RepositorySelectionRules.root(list),
      root.state == .ready
    else { return repositories }
    return [root]
  }

  func toggle(_ repository: ProjectRepository, in list: ProjectRepositoryList, isNew: Bool = true) {
    guard repository.state == .ready, !(isNew && repository.isRoot) else { return }
    var next = selected(in: list, isNew: isNew)
    if next.remove(repository.id) == nil { next.insert(repository.id) }
    chosen = next
  }

  func choose(_ repositoryIDs: Set<String>) { chosen = repositoryIDs }

  func setBase(_ branch: String, for repositoryID: String) { bases[repositoryID] = branch }

  /// Applies to the repositories that have the branch. The others keep theirs.
  func useOneBranch(_ name: String, for repositories: [ProjectRepository]) {
    for repository in repositories
    where branches[repository.id]?.list?.branches.contains(where: { $0.name == name }) == true {
      bases[repository.id] = name
    }
  }

  // MARK: Branches

  func load(_ repositories: [ProjectRepository], refresh: Bool = false) async {
    let wanted = repositories.filter {
      $0.state == .ready && (refresh || branches[$0.id]?.list == nil)
    }
    await RepositoryReads.each(wanted) { await self.load($0) }
  }

  private func load(_ repository: ProjectRepository) async {
    if let running = loading[repository.id] { return await running.value }
    let task = Task { [weak self, loadBranches] in
      let answer: Branches?
      do {
        answer = Branches(list: try await loadBranches(repository))
      } catch is CancellationError {
        answer = nil
      } catch {
        answer = Branches(list: self?.branches[repository.id]?.list, hasReadError: true)
      }
      guard let self, !Task.isCancelled else { return }
      loading[repository.id] = nil
      if let answer { branches[repository.id] = answer }
    }
    loading[repository.id] = task
    await task.value
  }

  func base(for repository: ProjectRepository, withChanges: Bool) -> RepositoryBase {
    let known = branches[repository.id]
    return .resolve(
      repository: repository, chosen: bases[repository.id], branches: known?.list,
      hasReadError: known?.hasReadError ?? false, withChanges: withChanges,
      projectBase: projectBase())
  }

  /// Base branches of the selected repositories, read first if needed. Throws
  /// the first problem, naming its repository.
  func selections(
    in list: ProjectRepositoryList, withChanges: Bool, isNew: Bool = true,
    excluding locked: Set<String> = []
  ) async throws -> [RepositoryBaseSelection] {
    let repositories = starting(in: list, isNew: isNew).filter { !locked.contains($0.id) }
    guard !repositories.isEmpty else { throw RepositoryLaunchProblem.nothingSelected }
    // Changes stay on the branch they were made on, so there is no list to read.
    if !withChanges { await load(repositories) }
    return try repositories.map { repository in
      let base = base(for: repository, withChanges: withChanges)
      guard let ref = base.ref else {
        throw RepositoryLaunchProblem.base(repository: repository.name, base)
      }
      return RepositoryBaseSelection(repositoryId: repository.id, baseBranch: ref)
    }
  }
}

/// Why a thread cannot start yet. The prompt stays in the composer.
enum RepositoryLaunchProblem: Error, Equatable {
  case nothingSelected
  /// The host could not look for repositories, so one branch must not be assumed.
  case searchFailed
  case base(repository: String, RepositoryBase)
}

/// What a new thread of a project runs in.
enum RepositoryLaunchRoute: Equatable {
  /// One repository: exactly the existing launch.
  case oneBranch
  /// Every repository in its own folder, as it is.
  case mainCheckout
  case repositoryWorktree

  static func resolve(
    entry: RepositoriesStore.Entry<ProjectRepositoryList>?, mode: HomeComposerWorktree
  ) throws -> Self {
    guard let list = entry?.value else {
      // A failed search is not a project with one repository.
      if entry?.failure != nil, mode != .branch { throw RepositoryLaunchProblem.searchFailed }
      return .oneBranch
    }
    switch RepositorySelectionRules.controlKind(list) {
    case .none: return .oneBranch
    case .branchOnly: return .mainCheckout
    case .choose:
      return mode == .branch && list.layout != .separate ? .mainCheckout : .repositoryWorktree
    }
  }
}

/// The worktree a new thread starts in.
struct ThreadLaunchWorktree: Equatable {
  let path: String
  let branch: String
  /// The host runs the setup scripts of a worktree made for this thread.
  let isNew: Bool
}

extension ThreadLaunchWorktree {
  init(_ created: RepositoryWorktree) {
    self.init(path: created.worktreePath, branch: created.branch, isNew: true)
  }
}

extension ThreadRelaunchRequest {
  mutating func use(_ worktree: ThreadLaunchWorktree) {
    worktreePath = worktree.path
    worktreeBranch = worktree.branch
    isNewWorktree = worktree.isNew ? true : nil
  }
}

/// The repositories of the next thread, kept with its prompt.
@MainActor
@Observable
final class RepositoryLaunchDraft {
  struct Attempt: Equatable {
    let operationKey: String
    let branch: String
    let selections: [RepositoryBaseSelection]
    let withChanges: Bool
    /// Set once the worktrees exist and only the thread start is left.
    var created: RepositoryWorktree?

    func matches(_ other: Attempt) -> Bool {
      branch == other.branch && selections == other.selections && withChanges == other.withChanges
    }
  }

  let choices: RepositoryChoices
  /// The last launch did not work. The composer offers another choice or a retry.
  var hasFailed = false
  private(set) var attempt: Attempt?

  init(
    projectBase: @escaping RepositoryChoices.ProjectBase = { nil },
    loadBranches: @escaping RepositoryChoices.BranchLoader
  ) {
    choices = RepositoryChoices(projectBase: projectBase, loadBranches: loadBranches)
  }

  func reset() {
    choices.reset()
    attempt = nil
    hasFailed = false
  }

  /// Makes every worktree or none. The same choice after an uncertain answer
  /// repeats the same operation, so nothing is made twice.
  func createWorktree(
    project list: ProjectRepositoryList, branch: String, withChanges: Bool, store: RepositoriesStore
  ) async throws -> RepositoryWorktree {
    let selections = try await choices.selections(in: list, withChanges: withChanges)
    var next = Attempt(
      operationKey: UUID().uuidString.lowercased(), branch: branch, selections: selections,
      withChanges: withChanges)
    if let attempt, attempt.matches(next) { next = attempt }
    if let created = next.created { return created }
    attempt = next
    do {
      let created = try await store.create(
        CreateRepositoryWorktreeRequest(
          projectId: list.projectId, branch: next.branch, selections: next.selections,
          operationKey: next.operationKey, transferUncommitted: withChanges ? true : nil,
          keepChangesInSource: withChanges ? true : nil))
      attempt?.created = created
      return created
    } catch {
      if error as? RepositoryFailure != .uncertain, !(error is CancellationError) { attempt = nil }
      throw error
    }
  }
}

/// Adds repositories to a thread that is already running.
@MainActor
@Observable
final class RepositoryAddition {
  let choices: RepositoryChoices
  private(set) var isAdding = false
  private(set) var failure: String?
  @ObservationIgnored private var attempt: AddWorktreeRepositoriesRequest?

  init(loadBranches: @escaping RepositoryChoices.BranchLoader) {
    choices = RepositoryChoices(loadBranches: loadBranches)
  }

  /// Closing the sheet adds nothing.
  func reset() {
    choices.reset()
    failure = nil
  }

  func add(
    to list: ProjectRepositoryList, worktreePath: String, locked: Set<String>, store: RepositoriesStore
  ) async -> Bool {
    guard !isAdding else { return false }
    isAdding = true
    failure = nil
    defer { isAdding = false }
    do {
      let selections = try await choices.selections(
        in: list, withChanges: false, isNew: false, excluding: locked)
      var request = AddWorktreeRepositoriesRequest(
        projectId: list.projectId, worktreePath: worktreePath, selections: selections,
        operationKey: UUID().uuidString.lowercased())
      if let attempt, attempt.projectId == request.projectId,
        attempt.worktreePath == worktreePath, attempt.selections == selections
      {
        request = attempt
      }
      attempt = request
      try await store.add(request)
      attempt = nil
      choices.reset()
      return true
    } catch is CancellationError {
      return false
    } catch {
      if error as? RepositoryFailure != .uncertain { attempt = nil }
      failure = RepositoriesStrings.message(error)
      return false
    }
  }
}
