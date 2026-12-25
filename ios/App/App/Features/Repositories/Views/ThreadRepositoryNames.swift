import SwiftUI

extension EnvironmentValues {
  /// The session whose repositories thread rows may name.
  @Entry var repositorySession: AppSession? = nil
}

/// Reads the repositories of one visible thread row. Only a thread in a
/// worktree of a project with several repositories has names to show.
struct ThreadRepositoryNames {
  let session: AppSession?
  let connectionID: ClientConnectionID?
  let thread: RemoteThread

  @MainActor
  private var worktreePath: String? {
    guard let session, let connectionID, session.selectedConnectionId == connectionID,
      let path = thread.worktreePath, !path.isEmpty
    else { return nil }
    return path
  }

  @MainActor
  var readID: RepositoryReadID? {
    worktreePath.flatMap { session?.repositoryReadID(projectID: thread.projectId, worktreePath: $0) }
  }

  @MainActor
  var label: String? {
    guard let session, let worktreePath else { return nil }
    let names = session.repositories.scope(projectID: thread.projectId, worktreePath: worktreePath).names
    return names.isEmpty ? nil : RepositorySelectionRules.namesLabel(names)
  }

  @MainActor
  func load() async {
    guard let worktreePath else { return }
    await session?.repositories.loadScopeIfNeeded(
      projectID: thread.projectId, worktreePath: worktreePath)
  }
}
