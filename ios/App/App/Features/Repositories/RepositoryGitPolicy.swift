import SwiftUI

/// What the Git panel may do in a project that can hold several repositories.
struct RepositoryGitPolicy {
  /// False where the project folder is not a repository, or that is not known.
  var allowsInit = true
  /// One repository's checkout is not removed without the rest of its thread.
  var allowsWorktreeRemoval = true
  /// Work that a removal would lose, or nil for a single-repository worktree.
  var inspectRemoval: (@MainActor (_ worktreePath: String) async -> WorktreeRemovalFindings?)?

  func offers(_ procedure: GitOperationProcedure) -> Bool {
    switch procedure {
    case .gitInit: allowsInit
    case .gitRemoveWorktree: allowsWorktreeRemoval
    default: true
    }
  }
}

extension EnvironmentValues {
  @Entry var repositoryGitPolicy = RepositoryGitPolicy()
}

extension RepositoriesStore {
  func gitPolicy(projectID: String) -> RepositoryGitPolicy {
    RepositoryGitPolicy(
      allowsInit: list(projectID)?.layout == .single,
      inspectRemoval: { [weak self] path in await self?.removalRisk(projectID, path: path) })
  }

  /// Nil when the usual confirmation says everything.
  func removalRisk(_ projectID: String, path: String) async -> WorktreeRemovalFindings? {
    guard await mayHoldRepositories(projectID, path: path) else { return nil }
    let findings = await removalFindings(projectID, path: path)
    return findings.hasDetails ? findings : nil
  }
}
