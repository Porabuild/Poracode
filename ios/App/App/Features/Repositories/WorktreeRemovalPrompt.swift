import Foundation
import Observation

/// Asks before the Git panel removes a worktree that holds work of several
/// repositories, and again if there is more to lose by then.
@MainActor
@Observable
final class WorktreeRemovalPrompt {
  typealias Inspect = @MainActor (_ worktreePath: String) async -> WorktreeRemovalFindings?

  struct Question {
    fileprivate let request: GitRemoveWorktreeRequest
    fileprivate let lease: ProjectWorkspaceLease
    let findings: WorktreeRemovalFindings
    var message: String { RepositoriesStrings.removal(findings) ?? "" }
  }

  private(set) var question: Question?

  func cancel() { question = nil }

  /// The first question of a removal: what is lost or stays, or the usual one.
  func start(
    _ request: GitRemoveWorktreeRequest, lease: ProjectWorkspaceLease,
    controller: GitOperationsController, inspect: Inspect
  ) async {
    let findings = await inspect(request.path)
    guard controller.state.context?.lease == lease else { return }
    if let findings, findings.hasDetails {
      question = Question(request: request, lease: lease, findings: findings)
    } else {
      await controller.submit(.gitRemoveWorktree(request), expectedLease: lease)
    }
  }

  /// The user agreed to lose exactly the work that this question listed.
  func confirm(
    _ asked: Question, controller: GitOperationsController, inspect: Inspect
  ) async {
    question = nil
    var request = asked.request
    request.confirmedRepositoryWork = asked.findings.confirmation
    await controller.submit(.gitRemoveWorktree(request), expectedLease: asked.lease)
    guard let pending = controller.state.pendingConfirmation,
      pending.request == .gitRemoveWorktree(request), pending.lease == asked.lease
    else { return }
    await controller.confirmPendingMutation()
    await askAgainIfRefused(pending, controller: controller, inspect: inspect)
  }

  /// After a confirmed removal. Shows what the host found when it refused.
  func askAgainIfRefused(
    _ confirmed: GitOperationsPendingConfirmation, controller: GitOperationsController,
    inspect: Inspect
  ) async {
    guard case .gitRemoveWorktree(let request) = confirmed.request,
      case .rejected(_, WorktreeRemovalFindings.refusalCode)? = controller.state.failure
    else { return }
    let findings = await inspect(request.path)
    guard controller.state.context?.lease == confirmed.lease, let findings,
      findings.confirmation != nil
    else { return }
    question = Question(request: request, lease: confirmed.lease, findings: findings)
  }
}
