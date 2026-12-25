import Foundation
import Observation

/// Starts the setup scripts in the folder a thread moved to. The host leaves
/// this to the client that asked for the move.
@MainActor
struct RepositoryMoveSetup {
  /// The thread on the host connection that the move began with.
  let target: ThreadLifecycleTarget
  let lifecycle: ThreadLifecycleController
  let currentLease: () -> ThreadHostLease?

  /// What to tell the user if the setup did not start.
  func run(projectID: String, worktreePath: String) async -> String? {
    guard currentLease() == target.lease else { return nil }
    lifecycle.activate(target)
    await lifecycle.prepareWorktree(projectID: projectID, worktreePath: worktreePath)
    guard case .failed(_, let failure) = lifecycle.lastOutcome else { return nil }
    return ThreadLifecycleStrings.failureMessage(failure)
  }
}

/// What to tell the user after a move, once its sheet is gone.
struct RepositoryMoveNotice: Equatable {
  let title: String
  let message: String
}

/// Moves a running thread and the repositories it works in to a new worktree.
@MainActor
@Observable
final class RepositoryMove {
  let withChanges: Bool
  let choices: RepositoryChoices
  private(set) var isReading: Bool
  private(set) var isMoving = false
  private(set) var failure: String?
  /// The thread moved, but its setup scripts did not start.
  private(set) var setupFailure: String?
  private var moved: MovedThread?
  @ObservationIgnored private let review: RepositoryReviewModel
  /// Kept while its answer is unknown, so a retry continues the same move.
  @ObservationIgnored private var attempt: MoveThreadToRepositoryWorktreeRequest?

  init(
    withChanges: Bool, review: RepositoryReviewModel,
    projectBase: @escaping RepositoryChoices.ProjectBase = { nil },
    loadBranches: @escaping RepositoryChoices.BranchLoader
  ) {
    self.withChanges = withChanges
    self.review = review
    isReading = withChanges
    choices = RepositoryChoices(projectBase: projectBase, loadBranches: loadBranches)
  }

  /// Changes decide which repositories move. Without any, the user does.
  var isChoosing: Bool { !isReading && changed.allSatisfy(\.repository.isRoot) }
  var changed: [RepositoryReviewUnit] { withChanges ? review.units.filter(\.hasChanges) : [] }
  var unreadable: [String] {
    withChanges ? review.units.filter { $0.status == nil }.map(\.repository.name) : []
  }

  func read(_ list: ProjectRepositoryList) async {
    guard withChanges else { return }
    review.synchronize(.project(list))
    await review.refresh()
    guard !Task.isCancelled else { return }
    let ids = Set(changed.filter { !$0.repository.isRoot }.map(\.id))
    if !ids.isEmpty { choices.choose(ids) }
    isReading = false
  }

  /// The list with the branches just read. The agent may have switched since.
  func current(_ list: ProjectRepositoryList) -> ProjectRepositoryList {
    guard withChanges else { return list }
    var list = list
    for index in list.repositories.indices {
      guard let status = review.unit(list.repositories[index].id)?.status else { continue }
      list.repositories[index].currentBranch = status.branch
    }
    return list
  }

  /// Nil when the move went as confirmed.
  var notice: RepositoryMoveNotice? {
    guard let moved else { return nil }
    let kept = moved.changesKeptIn ?? []
    let parts = [
      setupFailure,
      kept.isEmpty ? nil : RepositoriesStrings.changesKept(kept.joined(separator: ", ")),
    ].compactMap { $0 }
    guard !parts.isEmpty else { return nil }
    return RepositoryMoveNotice(
      title: setupFailure == nil
        ? RepositoriesStrings.movedTo(moved.branch) : ThreadLifecycleStrings.actionFailed,
      message: parts.joined(separator: "\n\n"))
  }

  func stop() { review.deactivate() }

  /// True once the thread has moved, whether or not its setup started.
  func move(
    threadID: String, in list: ProjectRepositoryList, store: RepositoriesStore,
    setup: RepositoryMoveSetup?
  ) async -> Bool {
    if moved != nil { return true }
    guard !isMoving, !isReading else { return false }
    isMoving = true
    failure = nil
    defer { isMoving = false }
    do {
      let selections = try await choices.selections(in: current(list), withChanges: withChanges)
      var request = MoveThreadToRepositoryWorktreeRequest(
        threadId: threadID, selections: selections, withChanges: withChanges,
        operationKey: UUID().uuidString.lowercased())
      if let attempt, attempt.threadId == threadID, attempt.selections == selections {
        request = attempt
      }
      attempt = request
      let answer = try await store.move(request, projectID: list.projectId)
      attempt = nil
      moved = answer
      setupFailure = await setup?.run(
        projectID: list.projectId, worktreePath: answer.worktreePath)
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
