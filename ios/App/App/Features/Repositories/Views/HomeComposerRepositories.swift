import SwiftUI

/// The repositories of a new thread: the row in the composer, its sheet and
/// the launch. A project with one repository never reaches any of it.
extension HomeQuickComposeView {
  private var repositoryList: ProjectRepositoryList? {
    guard ownsCurrentConnection, launchSeed == nil, draft.branchSelection?.reusesWorktree != true,
      let project = selectedProject
    else { return nil }
    return session.repositories.list(project.id)
  }

  var repositoryControl: RepositoryControlKind {
    RepositorySelectionRules.controlKind(repositoryList)
  }

  /// What the next thread runs in. Separate folders have no checkout to share,
  /// and a folder with one repository has no worktree.
  var worktreeMode: HomeComposerWorktree {
    RepositorySelectionRules.worktreeMode(draft.worktreeSelection, in: repositoryList)
  }

  var worktreeModes: [HomeComposerWorktree] {
    repositoryList?.layout == .separate
      ? HomeComposerWorktree.allCases.filter { $0 != .branch } : HomeComposerWorktree.allCases
  }

  var repositoryReadID: RepositoryReadID {
    session.repositoryReadID(projectID: ownsCurrentConnection ? selectedProject?.id : nil)
  }

  func loadRepositories() async {
    guard ownsCurrentConnection, let project = selectedProject else { return }
    await session.repositories.loadProject(project.id)
    // Only a worktree without changes starts from a branch that is chosen here.
    guard worktreeMode == .worktree, repositoryControl == .choose, let list = repositoryList else { return }
    let listed = RepositorySelectionRules.choosable(list)
    // The thread may start on an unlisted root alone, so its branch is read too.
    let root = RepositorySelectionRules.root(list).map { listed.contains($0) ? [] : [$0] } ?? []
    await draft.repositories.choices.load(root + listed)
  }

  @ViewBuilder
  var repositoryButton: some View {
    if repositoryControl != .none, let list = repositoryList {
      let summary = RepositorySummary.launch(
        list: list, choices: draft.repositories.choices, mode: worktreeMode)
      Button { draft.selector = .repositories } label: {
        HStack(spacing: 7) {
          Image(systemName: "square.stack.3d.up").foregroundStyle(.secondary)
          Text(summary.text)
            .foregroundStyle(summary.isProblem ? AnyShapeStyle(.orange) : AnyShapeStyle(.primary))
            .lineLimit(1)
            .truncationMode(.middle)
          Image(systemName: "chevron.up.chevron.down")
            .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
          Spacer(minLength: 4)
        }
        .font(.caption)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(RepositoriesStrings.repositories)
      .accessibilityValue(summary.text)
      .accessibilityIdentifier("repositories.composer")
    }
  }

  /// Why the worktrees could not be made, above the prompt it kept.
  @ViewBuilder
  var repositoryFailureActions: some View {
    if draft.repositories.hasFailed, repositoryControl == .choose {
      HStack(spacing: 8) {
        Button(RepositoriesStrings.changeRepos) { draft.selector = .repositories }
        Button(RepositoriesStrings.tryAgain, action: start).disabled(!canStart)
      }
      .poracodeSurfaceButtonStyle()
      .controlSize(.small)
    }
  }

  @ViewBuilder
  var repositorySheet: some View {
    if let list = repositoryList {
      RepositoryPickerSheet(
        choices: draft.repositories.choices,
        configuration: .init(
          list: list, withChanges: worktreeMode == .worktreeWithChanges,
          branchOnly: worktreeMode == .branch),
        confirmTitle: { _ in RichChatStrings.done },
        confirm: { draft.selector = nil })
    }
  }

  // MARK: Launch

  func repositoryRoute(for project: RemoteProject) async throws -> RepositoryLaunchRoute {
    guard launchSeed == nil, project.id != RemoteProject.homeScopeID else { return .oneBranch }
    if session.repositories.list(project.id) == nil {
      await session.repositories.loadProject(project.id)
    }
    return try .resolve(entry: session.repositories.entry(project.id), mode: draft.worktreeSelection)
  }

  /// Makes a worktree of every chosen repository, or none.
  func prepareRepositoryWorktree(
    project: RemoteProject
  ) async throws -> ThreadLaunchWorktree {
    let branch = draft.worktreeBranchName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !branch.isEmpty, let list = session.repositories.list(project.id) else {
      throw RepositoryFailure.unavailable
    }
    let created = try await draft.repositories.createWorktree(
      project: list, branch: branch, withChanges: worktreeMode == .worktreeWithChanges,
      store: session.repositories)
    return ThreadLaunchWorktree(created)
  }
}

/// One line about the repositories of a thread.
struct RepositorySummary: Equatable {
  var text: String
  var isProblem = false

  @MainActor
  static func launch(
    list: ProjectRepositoryList, choices: RepositoryChoices, mode: HomeComposerWorktree
  ) -> Self {
    guard mode != .branch else { return mainCheckout(list) }
    let selected = choices.starting(in: list)
    let bases = selected.map { choices.base(for: $0, withChanges: mode == .worktreeWithChanges) }
    return worktree(names: selected.map(\.name), bases: bases)
  }

  /// `api, web-app +5 from main`
  static func worktree(names: [String], bases: [RepositoryBase]) -> Self {
    guard !names.isEmpty else { return Self(text: RepositoriesStrings.chooseRepositories) }
    let blocked = zip(names, bases).filter { $0.1.isBroken }.map(\.0)
    if !blocked.isEmpty {
      return Self(
        text: RepositoriesStrings.needsBranch(RepositorySelectionRules.namesLabel(blocked)),
        isProblem: true)
    }
    let label = RepositorySelectionRules.namesLabel(names)
    let branches = Set(bases.map(\.name).filter { !$0.isEmpty })
    guard let branch = branches.first else { return Self(text: label) }
    return Self(
      text: branches.count == 1
        ? RepositoriesStrings.namesFrom(label, branch)
        : RepositoriesStrings.namesFromCount(label, String(branches.count)))
  }

  /// One branch name when every repository is on it, else how many are on how many.
  static func mainCheckout(_ list: ProjectRepositoryList) -> Self {
    let usable = list.repositories.filter {
      !$0.hidden && $0.state == .ready && (!$0.isRoot || list.layout == .superproject)
    }
    let onBranch = usable.compactMap { RepositoryBranchRef.checkedOut($0.currentBranch) }
    let branches = Set(onBranch)
    guard let branch = branches.first else {
      return Self(text: RepositorySelectionRules.namesLabel(usable.map(\.name)))
    }
    if branches.count > 1 {
      return Self(
        text: RepositoriesStrings.reposOnBranches(String(onBranch.count), String(branches.count)))
    }
    return Self(
      text: onBranch.count == usable.count
        ? branch : RepositoriesStrings.reposOnBranch(onBranch.count, branch))
  }
}
