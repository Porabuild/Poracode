import Foundation
import Observation

/// Git of one repository, on that repository's own location. A file action
/// sent through a unit can only reach the unit's checkout.
@MainActor
@Observable
final class RepositoryReviewUnit: Identifiable {
  let repository: ScopedRepository
  let reader: ProjectGitReadController
  let operations: GitOperationsController

  @ObservationIgnored private let readProvider: @MainActor () -> ProjectWorkspaceContext?
  @ObservationIgnored private let operateProvider: @MainActor () -> ProjectWorkspaceContext?
  @ObservationIgnored fileprivate var refreshedMutationCount: Int?

  init(
    repository: ScopedRepository, reader: ProjectGitReadController, operations: GitOperationsController,
    readContext: @escaping @MainActor () -> ProjectWorkspaceContext?,
    operateContext: @escaping @MainActor () -> ProjectWorkspaceContext?
  ) {
    self.repository = repository
    self.reader = reader
    self.operations = operations
    readProvider = readContext
    operateProvider = operateContext
  }

  nonisolated var id: String { repository.id }
  var operateContext: ProjectWorkspaceContext? { operateProvider() }
  var status: ProjectGitStatus? { reader.status.value.flatMap { $0.isRepo ? $0 : nil } }

  var hasReadFailure: Bool {
    if case .failed = reader.status.loadState { return true }
    return reader.status.value?.isRepo == false
  }

  var hasChanges: Bool {
    guard let status else { return false }
    return !status.staged.isEmpty || !status.unstaged.isEmpty || status.mergeInProgress == true
      || status.conflictFiles?.isEmpty == false
  }

  /// The checkout is not on the thread's branch, so a commit would go astray.
  var hasDrifted: Bool {
    guard let status, let branch = repository.threadBranch else { return false }
    return status.branch != branch
  }

  var canMutate: Bool {
    guard let context = operateContext else { return false }
    return context.isConsistent && !operations.state.isBusy
      && context.session.gate(.sessionOperate) == nil
  }

  func activate() {
    if let context = readProvider() { reader.activate(context) } else { reader.deactivate() }
    guard let context = operateContext else { return operations.deactivate() }
    if operations.state.context?.lease == context.lease {
      operations.leaveBackground(context)
    } else {
      operations.activate(context)
    }
  }

  func submit(_ request: GitOperationRequest) async {
    await operations.submit(request, expectedLease: operateContext?.lease)
  }
}

/// A changed file and the repository it belongs to.
struct RepositoryChangeSelection: Equatable {
  let repositoryID: String
  var change: ProjectGitFileChange
}

/// The changes of every repository of a thread, one group each.
@MainActor
@Observable
final class RepositoryReviewModel {
  private(set) var scope = ThreadRepositoryScope()
  private(set) var units: [RepositoryReviewUnit] = []
  /// Nil shows every repository that has something to say.
  var filter: String?
  var selection: RepositoryChangeSelection?
  var commitMessage = ""
  private(set) var restoring: Set<String> = []
  private(set) var restoreFailures: [String: String] = [:]

  @ObservationIgnored private let makeUnit: @MainActor (ScopedRepository) -> RepositoryReviewUnit

  init(makeUnit: @escaping @MainActor (ScopedRepository) -> RepositoryReviewUnit) {
    self.makeUnit = makeUnit
  }

  var isActive: Bool { scope.isMulti }

  /// Keeps the unit of a repository whose checkout has not changed.
  func synchronize(_ scope: ThreadRepositoryScope) {
    self.scope = scope
    let known = Dictionary(units.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    units = scope.repositories.map { repository in
      if let unit = known[repository.id], unit.repository.location == repository.location,
        unit.repository.threadBranch == repository.threadBranch, unit.repository.name == repository.name
      {
        return unit
      }
      known[repository.id]?.operations.deactivate()
      return makeUnit(repository)
    }
    let ids = Set(units.map(\.id))
    for (id, unit) in known where !ids.contains(id) { unit.operations.deactivate() }
    if let filter, !ids.contains(filter) { self.filter = nil }
    if let selection, !ids.contains(selection.repositoryID) { self.selection = nil }
    units.forEach { $0.activate() }
  }

  func activate() { units.forEach { $0.activate() } }
  func enterBackground() { units.forEach { $0.operations.enterBackground() } }
  func deactivate() { units.forEach { $0.operations.deactivate() } }

  func unit(_ id: String?) -> RepositoryReviewUnit? { units.first { $0.id == id } }

  // MARK: Reading

  func refresh() async {
    await RepositoryReads.each(units) { await self.refresh($0) }
  }

  func refresh(_ unit: RepositoryReviewUnit) async {
    unit.refreshedMutationCount = unit.operations.state.completedMutationCountValue
    await unit.reader.loadStatus(detail: .full)
    guard let selection, selection.repositoryID == unit.id, let status = unit.status else { return }
    guard
      let change = (status.staged + status.unstaged).first(where: { $0.path == selection.change.path })
    else {
      self.selection = nil
      return
    }
    self.selection?.change = change
    await unit.reader.loadDiff(filePath: change.path, staged: change.staged)
  }

  /// Only the repositories a finished action changed are read again.
  func refreshMutated() async {
    for unit in units
    where unit.operations.state.completedMutationCountValue != (unit.refreshedMutationCount ?? 0) {
      await refresh(unit)
    }
  }

  func select(_ change: ProjectGitFileChange, in unit: RepositoryReviewUnit) async {
    selection = RepositoryChangeSelection(repositoryID: unit.id, change: change)
    await unit.reader.loadDiff(filePath: change.path, staged: change.staged)
  }

  // MARK: What is shown

  var listed: [RepositoryReviewUnit] {
    if let unit = unit(filter) { return unit.hasReadFailure ? [] : [unit] }
    return units.filter { !$0.hasReadFailure && ($0.hasChanges || $0.hasDrifted) }
  }

  var failed: [RepositoryReviewUnit] {
    units.filter { $0.hasReadFailure && (filter == nil || filter == $0.id) }
  }

  var isLoading: Bool { units.contains { $0.reader.status.value == nil && !$0.hasReadFailure } }

  /// Repositories that can be committed. One off the thread's branch cannot.
  var committable: [RepositoryReviewUnit] { units.filter { $0.hasChanges && !$0.hasDrifted } }

  /// A commit always goes to one named repository.
  var commitTarget: RepositoryReviewUnit? {
    guard let unit = unit(filter), !unit.hasReadFailure, !unit.hasDrifted else { return nil }
    return unit
  }

  // MARK: Actions

  func perform(
    _ procedure: GitOperationProcedure, on change: ProjectGitFileChange, in unit: RepositoryReviewUnit
  ) async {
    let request = GitFileRequest(projectLocation: unit.repository.location, filePath: change.path)
    switch procedure {
    case .gitStage: await unit.submit(.gitStage(request))
    case .gitUnstage: await unit.submit(.gitUnstage(request))
    case .gitRevert: await unit.submit(.gitRevert(request))
    default: return
    }
  }

  func performAll(_ procedure: GitOperationProcedure, in unit: RepositoryReviewUnit) async {
    let location = unit.repository.location
    switch procedure {
    case .gitStageAll: await unit.submit(.gitStageAll(.init(projectLocation: location)))
    case .gitUnstageAll: await unit.submit(.gitUnstageAll(.init(projectLocation: location)))
    case .gitRevertAll: await unit.submit(.gitRevertAll(.init(projectLocation: location)))
    default: return
    }
  }

  func commit() async {
    let message = commitMessage
    guard let unit = commitTarget, unit.canMutate,
      !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return }
    let before = unit.operations.state.completedMutationCountValue
    await unit.submit(
      .gitCommit(.init(projectLocation: unit.repository.location, message: message)))
    if unit.operations.state.completedMutationCountValue != before, commitMessage == message {
      commitMessage = ""
    }
  }

  /// A revert waits here until the user confirms it for its repository.
  var pendingConfirmation: RepositoryReviewUnit? {
    units.first { $0.operations.state.pendingConfirmation != nil }
  }

  func cancelConfirmation() { units.forEach { $0.operations.cancelPendingMutation() } }

  func restoreBranch(
    of unit: RepositoryReviewUnit, using restore: @MainActor (String) async throws -> Void
  ) async {
    guard restoring.insert(unit.id).inserted else { return }
    restoreFailures[unit.id] = nil
    defer { restoring.remove(unit.id) }
    do {
      try await restore(unit.id)
    } catch is CancellationError {
      return
    } catch {
      restoreFailures[unit.id] = RepositoriesStrings.message(error)
    }
    if let current = self.unit(unit.id) { await refresh(current) }
  }
}

extension GitOperationsControllerState {
  fileprivate var completedMutationCountValue: Int { Int(completedMutationCount) }
}

extension AppSession {
  /// Every unit gets its own transport lease on its repository's folder.
  func makeRepositoryReview(identity: ProjectIdentity, location: ProjectLocation) -> RepositoryReviewModel {
    RepositoryReviewModel { repository in
      let source = ProjectWorkspaceSelectionSource(
        session: self, identity: identity, location: location, workspaceLocation: repository.location)
      return RepositoryReviewUnit(
        repository: repository,
        reader: ProjectGitReadController(
          gateway: SelectedProjectWorkspaceGateway { @MainActor in source.selection }),
        operations: GitOperationsController(
          gateway: SelectedGitOperationsGateway { @MainActor in source.gitOperationsSelection }),
        readContext: { source.context },
        operateContext: { source.gitOperationsContext })
    }
  }
}
