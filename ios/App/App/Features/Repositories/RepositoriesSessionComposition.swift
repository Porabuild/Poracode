import Foundation

extension AppSession {
  /// The selected host's repository procedures, bound to its current lease.
  var repositoryAccess: RepositoriesStore.Access? {
    guard let controller = currentProjectControllerSession,
      controller.gate(.sessionRead) == nil,
      let client = (state.api as? RemoteAPIClientBox)?.client
    else { return nil }
    return RepositoriesStore.Access(
      connectionID: controller.lease.connectionId, api: client,
      canOperate: controller.gate(.sessionOperate) == nil,
      canManageProjects: controller.gate(.projectsManage) == nil,
      isCurrent: { [weak self] in self?.currentProjectControllerLease == controller.lease })
  }

  func repositoryMoveSetup(threadID: String) -> RepositoryMoveSetup? {
    guard let target = threadLifecycleTarget(threadID: threadID) else { return nil }
    return RepositoryMoveSetup(
      target: target, lifecycle: makeThreadLifecycleController(),
      currentLease: { [weak self] in self?.currentThreadHostLease })
  }

  /// Changes when a visible repository list has to be read again.
  func repositoryReadID(projectID: String?, worktreePath: String? = nil) -> RepositoryReadID {
    RepositoryReadID(
      lease: currentProjectControllerLease,
      isReady: currentProjectControllerSession?.gate(.sessionRead) == nil,
      change: repositories.changeCount, projectID: projectID, worktreePath: worktreePath)
  }

  /// Reads branches in the repository's own folder, not the project's.
  func repositoryBranchLoader(
    project: @escaping @MainActor () -> RemoteProject?
  ) -> RepositoryChoices.BranchLoader {
    { [weak self] repository in
      guard let self, let project = project(), let connectionID = selectedConnectionId else {
        throw RepositoryFailure.unavailable
      }
      let source = ProjectWorkspaceSelectionSource(
        session: self, identity: project.identity(on: connectionID), location: project.location,
        workspaceLocation: repository.location)
      let gateway = SelectedGitOperationsGateway { @MainActor in source.gitOperationsSelection }
      guard let lease = source.gitOperationsContext?.lease else { throw RepositoryFailure.unavailable }
      let result = try await gateway.call(
        .gitListBranches(.init(projectLocation: repository.location, includeRemote: true)),
        lease: lease)
      guard case .branches(let list) = result else { throw RepositoryFailure.unavailable }
      return list
    }
  }
}

struct RepositoryReadID: Hashable {
  let lease: ProjectControllerHostLease?
  let isReady: Bool
  let change: Int
  let projectID: String?
  let worktreePath: String?
}
