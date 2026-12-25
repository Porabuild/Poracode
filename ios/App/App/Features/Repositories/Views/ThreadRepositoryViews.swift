import SwiftUI

/// Adds repositories to a running thread. The ones it has stay.
struct ThreadRepositoriesSheet: View {
  let session: AppSession
  let project: RemoteProject
  let worktreePath: String

  @Environment(\.dismiss) private var dismiss
  @State private var addition: RepositoryAddition

  init(session: AppSession, project: RemoteProject, worktreePath: String) {
    self.session = session
    self.project = project
    self.worktreePath = worktreePath
    let projectID = project.id
    _addition = State(
      initialValue: RepositoryAddition(
        loadBranches: session.repositoryBranchLoader { [weak session] in
          session?.projects.first { $0.id == projectID }
        }))
  }

  var body: some View {
    content
      .task(id: session.repositoryReadID(projectID: project.id, worktreePath: worktreePath)) { await load() }
      .interactiveDismissDisabled(addition.isAdding)
      .presentationDetents([.medium, .large])
      .presentationDragIndicator(.visible)
  }

  @ViewBuilder
  private var content: some View {
    if let list = session.repositories.list(project.id),
      let current = session.repositories.worktree(project.id, worktreePath)?.value
    {
      let locked = Set(current.map(\.id))
      RepositoryPickerSheet(
        choices: addition.choices,
        configuration: .init(list: list, inUse: current, isNew: false),
        isBusy: addition.isAdding,
        failure: addition.failure,
        confirmTitle: { selected in
          selected.isEmpty
            ? RepositoriesStrings.chooseRepositories
            : RepositoriesStrings.addNames(RepositorySelectionRules.namesLabel(selected.map(\.name)))
        },
        confirm: {
          Task {
            if await addition.add(
              to: list, worktreePath: worktreePath, locked: locked, store: session.repositories)
            {
              dismiss()
            }
          }
        })
    } else if failure != nil {
      ErrorStateView(
        message: RepositoriesStrings.searchFailed, retryTitle: ProjectWorkspaceStrings.retry
      ) { Task { await load() } }
    } else {
      ProgressView()
    }
  }

  private var failure: RepositoryFailure? {
    session.repositories.entry(project.id)?.failure
      ?? session.repositories.worktree(project.id, worktreePath)?.failure
  }

  private func load() async {
    await session.repositories.loadScope(projectID: project.id, worktreePath: worktreePath)
  }
}

/// The agent asks to work in one more repository.
struct AddRepositoryRequestView: View {
  let request: AddRepositoryRequest
  let isEnabled: Bool
  let resolve: (String) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(RepositoriesStrings.addToThread(request.name))
        .poracodeChatText(.body, weight: .semibold)
      if let reason = request.reason {
        Text(reason)
          .poracodeChatText(.body)
          .foregroundStyle(.secondary)
          .textSelection(.enabled)
      }
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { buttons }
        VStack(alignment: .trailing, spacing: 8) { buttons }
      }
      .frame(maxWidth: .infinity, alignment: .trailing)
    }
  }

  @ViewBuilder
  private var buttons: some View {
    Button(RepositoriesStrings.notNow) { resolve(request.denyOptionID) }
      .poracodeSurfaceButtonStyle()
      .disabled(!isEnabled)
      .accessibilityIdentifier("repositories.request.deny")
    Button(RepositoriesStrings.addNames(request.name)) { resolve(request.allowOptionID) }
      .poracodeGlassButtonStyle()
      .disabled(!isEnabled)
      .accessibilityIdentifier("repositories.request.allow")
  }
}

/// Names the repositories whose files a rewind puts back.
struct RewindRepositories: Equatable {
  let repositories: [ProjectRepository]
  let projectName: String
  /// What the thread works in now, without hidden repositories.
  var current: [ScopedRepository] = []

  func message(
    from checkpointItemID: String, items: [RichRuntimeItem], turns: [RichCheckpoint]
  ) -> String? {
    message(
      to: checkpointItemID,
      files: RepositoryChangedFiles.since(checkpointItemID, items: items, turns: turns), turns: turns)
  }

  func message(
    to checkpointItemID: String?, files: [RichCheckpointChangedFile], turns: [RichCheckpoint]
  ) -> String? {
    // The turn that began at the target knows what was saved there.
    let saved = checkpointItemID.flatMap { target in
      turns.first { $0.baseCheckpointItemID == target }?.baseRepositoryIDs
    }
    let isSaved = { (id: String) in saved?.contains(id) ?? true }
    let groups = RepositoryChangedFiles.group(
      files, repositories: repositories, projectName: projectName
    ).filter { isSaved($0.id) }
    let later = current.filter { !isSaved($0.id) }.map(\.name)
    var lines: [String] = []
    if !groups.isEmpty {
      lines.append(RepositoriesStrings.rewindSummary)
      lines += groups.map { "\($0.name): \(RepositoriesStrings.changedFiles($0.files.count))" }
    }
    if !later.isEmpty { lines.append(RepositoriesStrings.addedLater(later.joined(separator: ", "))) }
    return lines.isEmpty ? nil : lines.joined(separator: "\n")
  }
}

extension EnvironmentValues {
  /// Nil for a thread with one repository.
  @Entry var rewindRepositories: RewindRepositories? = nil
}

extension AppSession {
  func repositoryScope(of thread: RemoteThread?) -> ThreadRepositoryScope {
    guard let thread else { return ThreadRepositoryScope() }
    return repositories.scope(projectID: thread.projectId, worktreePath: thread.worktreePath)
  }

  func rewindRepositories(thread: RemoteThread?, project: RemoteProject?) -> RewindRepositories? {
    let scope = repositoryScope(of: thread)
    guard let project, scope.isMulti, let list = repositories.list(project.id) else { return nil }
    let hidden = Set(list.repositories.filter(\.hidden).map(\.id))
    return RewindRepositories(
      repositories: list.repositories, projectName: project.name,
      current: scope.repositories.filter { !hidden.contains($0.id) })
  }

  /// More repositories can be checked out only into a worktree.
  func canAddRepositories(to thread: RemoteThread?) -> Bool {
    guard let thread, thread.worktreePath?.isEmpty == false else { return false }
    return repositoryScope(of: thread).isMulti
      || RepositorySelectionRules.controlKind(repositories.list(thread.projectId)) == .choose
  }
}

/// Keeps a thread's repositories current while it is open.
struct ThreadRepositoriesModifier: ViewModifier {
  let session: AppSession
  let thread: RemoteThread?
  let project: RemoteProject?

  func body(content: Content) -> some View {
    content
      .environment(\.rewindRepositories, session.rewindRepositories(thread: thread, project: project))
      .task(
        id: session.repositoryReadID(projectID: thread?.projectId, worktreePath: thread?.worktreePath)
      ) {
        guard let thread else { return }
        await session.repositories.loadScope(
          projectID: thread.projectId, worktreePath: thread.worktreePath)
      }
  }
}
