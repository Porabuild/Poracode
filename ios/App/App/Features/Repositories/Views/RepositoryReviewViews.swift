import SwiftUI

/// Changes of every repository, each under its own name.
struct RepositoryReviewSidebar: View {
  @Bindable var review: RepositoryReviewModel
  let workspaceLocation: ProjectLocation
  let openChange: () -> Void
  let openInEditor: (ProjectWorkspaceFileTarget) -> Void
  let openGitOperations: (RepositoryReviewUnit) -> Void
  let restoreBranch: @MainActor (String) async throws -> Void

  @Environment(\.poracodeEmbeddedInInspector) private var embeddedInInspector

  var body: some View {
    List {
      filterSection
      ForEach(review.listed) { group($0) }
      ForEach(review.failed) { readFailure($0) }
      if review.listed.isEmpty, review.isLoading || review.failed.isEmpty { emptySection }
      commitSection
    }
    .listStyle(.sidebar)
    .listSectionSeparator(.hidden)
    .contentMargins(.top, 0, for: .scrollContent)
    .refreshable { await review.refresh() }
    .modifier(ReviewNavigationTitle(isEnabled: !embeddedInInspector))
  }

  private var filterSection: some View {
    Section {
      Menu {
        Picker(RepositoriesStrings.repositories, selection: $review.filter) {
          Text(RepositoriesStrings.allRepos).tag(String?.none)
          ForEach(review.units) { Text($0.repository.name).tag(String?.some($0.id)) }
        }
      } label: {
        HStack(spacing: 6) {
          Text(review.unit(review.filter)?.repository.name ?? RepositoriesStrings.allRepos)
            .lineLimit(1)
          Image(systemName: "chevron.up.chevron.down")
            .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
          Spacer(minLength: 0)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .tint(.primary)
      .accessibilityLabel(RepositoriesStrings.repositories)
      .accessibilityIdentifier("repositories.review.filter")
    }
    .listRowSeparator(.hidden)
  }

  // MARK: One repository

  private func group(_ unit: RepositoryReviewUnit) -> some View {
    Section {
      if unit.hasDrifted { driftWarning(unit) }
      if unit.status?.mergeInProgress == true {
        Label(ProjectWorkspaceStrings.mergeInProgress, systemImage: "arrow.triangle.merge")
          .foregroundStyle(.orange)
      }
      changes(unit.status?.staged ?? [], title: ProjectWorkspaceStrings.staged, in: unit)
      changes(unit.status?.unstaged ?? [], title: ProjectWorkspaceStrings.unstaged, in: unit)
      if let failure = unit.operations.state.failure {
        Label(GitOperationsStrings.failure(failure), systemImage: "exclamationmark.triangle")
          .font(.footnote).foregroundStyle(.secondary)
      }
      if !unit.hasChanges, !unit.hasDrifted {
        Text(unit.status == nil ? ProjectWorkspaceStrings.loading : ProjectWorkspaceStrings.noChanges)
          .foregroundStyle(.secondary)
      }
    } header: {
      header(unit)
    }
    .listRowSeparator(.hidden)
  }

  private func header(_ unit: RepositoryReviewUnit) -> some View {
    HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        Text(unit.repository.name).font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
        if let branch = unit.status?.branch, !branch.isEmpty {
          Text(branch).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
      }
      .accessibilityElement(children: .combine)
      .accessibilityAddTraits(.isHeader)
      Spacer(minLength: 8)
      Menu {
        if unit.status?.unstaged.isEmpty == false { groupAction(.gitStageAll, in: unit) }
        if unit.status?.staged.isEmpty == false { groupAction(.gitUnstageAll, in: unit) }
        Button(GitOperationsStrings.title, systemImage: "arrow.triangle.branch") {
          openGitOperations(unit)
        }
        if unit.status?.unstaged.isEmpty == false { groupAction(.gitRevertAll, in: unit) }
      } label: {
        Image(systemName: "ellipsis")
          .foregroundStyle(.secondary)
          .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
          .contentShape(Rectangle())
      }
      .tint(.primary)
      .accessibilityLabel("\(unit.repository.name), \(GitOperationsStrings.quickActions)")
    }
    .textCase(nil)
  }

  private func driftWarning(_ unit: RepositoryReviewUnit) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Label(
        RepositoriesStrings.drift(
          from: unit.repository.threadBranch ?? "", to: unit.status?.branch),
        systemImage: "exclamationmark.triangle"
      )
      .font(.footnote)
      .foregroundStyle(.orange)
      if let failure = review.restoreFailures[unit.id] {
        Text(failure).font(.footnote).foregroundStyle(.red)
      }
      Button {
        Task { await review.restoreBranch(of: unit, using: restoreBranch) }
      } label: {
        HStack(spacing: 6) {
          if review.restoring.contains(unit.id) { ProgressView().controlSize(.mini) }
          Text(RepositoriesStrings.restoreBranch)
        }
      }
      .poracodeSurfaceButtonStyle()
      .controlSize(.small)
      .disabled(!unit.canMutate || review.restoring.contains(unit.id))
      .accessibilityIdentifier("repositories.review.restore.\(unit.repository.name)")
    }
  }

  @ViewBuilder
  private func changes(
    _ changes: [ProjectGitFileChange], title: String, in unit: RepositoryReviewUnit
  ) -> some View {
    if !changes.isEmpty {
      Text(title).font(.caption).foregroundStyle(.secondary)
      ForEach(ProjectWorkspaceBounds.changes(changes)) { change in
        Button {
          openChange()
          Task { await review.select(change, in: unit) }
        } label: {
          ProjectGitChangeRow(change: change, isSelected: isSelected(change, in: unit))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
          "\(unit.repository.name), \(ProjectWorkspaceStrings.openEntry(change.path))")
        .contextMenu { fileActions(change, in: unit) }
        .accessibilityActions { fileActions(change, in: unit) }
        .swipeActions(edge: .trailing, allowsFullSwipe: !change.staged) {
          if !change.staged { fileAction(.gitRevert, change, in: unit) }
          fileAction(change.staged ? .gitUnstage : .gitStage, change, in: unit)
            .tint(change.staged ? .orange : .gray)
        }
      }
    }
  }

  private func isSelected(_ change: ProjectGitFileChange, in unit: RepositoryReviewUnit) -> Bool {
    review.selection?.repositoryID == unit.id && review.selection?.change.id == change.id
  }

  @ViewBuilder
  private func fileActions(_ change: ProjectGitFileChange, in unit: RepositoryReviewUnit) -> some View {
    // A repository outside the workspace folder has no file view here.
    if let path = unit.repository.location.relativePath(of: change.path, in: workspaceLocation) {
      Button(ProjectWorkspaceStrings.openEntry(change.path), systemImage: "doc.text") {
        openInEditor(ProjectWorkspaceFileTarget(path: path))
      }
    }
    fileAction(change.staged ? .gitUnstage : .gitStage, change, in: unit)
    if !change.staged { fileAction(.gitRevert, change, in: unit) }
  }

  private func fileAction(
    _ procedure: GitOperationProcedure, _ change: ProjectGitFileChange, in unit: RepositoryReviewUnit
  ) -> some View {
    action(procedure, in: unit) { await review.perform(procedure, on: change, in: unit) }
  }

  private func groupAction(
    _ procedure: GitOperationProcedure, in unit: RepositoryReviewUnit
  ) -> some View {
    action(procedure, in: unit) { await review.performAll(procedure, in: unit) }
  }

  private func action(
    _ procedure: GitOperationProcedure, in unit: RepositoryReviewUnit,
    run: @escaping @MainActor () async -> Void
  ) -> some View {
    let descriptor = GitOperationsPresentation.descriptor(for: procedure)
    return Button(
      descriptor.accessibilityLabel, systemImage: descriptor.symbol,
      role: descriptor.role == .destructive ? .destructive : nil
    ) {
      guard unit.canMutate else { return }
      Task { await run() }
    }
    .disabled(!unit.canMutate)
  }

  private func readFailure(_ unit: RepositoryReviewUnit) -> some View {
    Section {
      HStack(spacing: 8) {
        Text(RepositoriesStrings.couldNotReadChanges(unit.repository.name))
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, alignment: .leading)
        Button(ProjectWorkspaceStrings.retry) { Task { await review.refresh(unit) } }
          .poracodeSurfaceButtonStyle().controlSize(.small)
      }
    }
    .listRowSeparator(.hidden)
  }

  private var emptySection: some View {
    Section {
      if review.isLoading {
        ProgressView().frame(maxWidth: .infinity)
      } else {
        Text(review.units.isEmpty ? RepositoriesStrings.noneToShow : RepositoriesStrings.noChanges)
          .foregroundStyle(.secondary)
      }
    }
    .listRowSeparator(.hidden)
  }

  // MARK: Commit

  @ViewBuilder
  private var commitSection: some View {
    if let unit = review.commitTarget {
      if unit.hasChanges {
        Section {
          TextField(
            GitOperationsStrings.commitMessage, text: $review.commitMessage, axis: .vertical
          )
          .accessibilityLabel(GitOperationsStrings.commitMessage)
          commitButton(RepositoriesStrings.commit(to: unit.repository.name)) {
            Task { await review.commit() }
          }
          .disabled(
            !unit.canMutate
              || review.commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .listRowSeparator(.hidden)
      }
    } else if review.filter == nil, !review.committable.isEmpty {
      Section {
        if review.committable.count == 1, let unit = review.committable.first {
          commitButton(RepositoriesStrings.commit(to: unit.repository.name)) {
            review.filter = unit.id
          }
        } else {
          Menu {
            ForEach(review.committable) { unit in
              Button(unit.repository.name) { review.filter = unit.id }
            }
          } label: {
            Text(RepositoriesStrings.chooseToCommit).frame(maxWidth: .infinity, minHeight: 32)
          }
          .poracodeSurfaceButtonStyle()
        }
      }
      .listRowSeparator(.hidden)
    }
  }

  private func commitButton(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title).lineLimit(1).frame(maxWidth: .infinity, minHeight: 32)
    }
    .poracodeSurfaceButtonStyle()
    .accessibilityIdentifier("repositories.review.commit")
  }
}

private struct ReviewNavigationTitle: ViewModifier {
  let isEnabled: Bool

  func body(content: Content) -> some View {
    if isEnabled {
      content.navigationTitle(ProjectWorkspaceStrings.git).navigationBarTitleDisplayMode(.inline)
    } else {
      content
    }
  }
}

/// The diff of the chosen file, read and changed in its own repository.
struct RepositoryReviewDetail: View {
  let review: RepositoryReviewModel
  let workspaceLocation: ProjectLocation
  let enqueueReviewComment: ((RichPromptSegment) -> Void)?

  var body: some View {
    if let selection = review.selection, let unit = review.unit(selection.repositoryID) {
      ProjectGitDetailView(
        controller: unit.reader,
        context: unit.operateContext,
        operationsController: unit.operations,
        selectedChange: selection.change,
        annotationPath: unit.repository.location.relativePath(
          of: selection.change.path, in: workspaceLocation)
          ?? "\(unit.repository.name)/\(selection.change.path)",
        enqueueReviewComment: enqueueReviewComment,
        onReload: { Task { await review.select(selection.change, in: unit) } }
      )
      .id(unit.id)
    } else {
      ContentUnavailableView(
        ProjectWorkspaceStrings.selectChange, systemImage: "doc.text.magnifyingglass")
    }
  }
}

/// Confirmations and the Git panel of one repository.
struct RepositoryReviewPresentation: ViewModifier {
  let review: RepositoryReviewModel?
  @Binding var gitOperationsUnit: RepositoryReviewUnit?

  @Environment(\.repositoryGitPolicy) private var policy

  func body(content: Content) -> some View {
    content
      .onChange(of: review?.units.map(\.operations.state.completedMutationCount)) {
        Task { await review?.refreshMutated() }
      }
      .confirmationDialog(
        review?.pendingConfirmation?.repository.name ?? "",
        isPresented: Binding(
          get: { gitOperationsUnit == nil && review?.pendingConfirmation != nil },
          set: { if !$0, gitOperationsUnit == nil { review?.cancelConfirmation() } }),
        titleVisibility: .visible,
        presenting: review?.pendingConfirmation
      ) { unit in
        Button(GitOperationsStrings.confirm, role: .destructive) {
          Task { await unit.operations.confirmPendingMutation() }
        }
        Button(GitOperationsStrings.cancel, role: .cancel) { review?.cancelConfirmation() }
      } message: { _ in
        Text(GitOperationsStrings.destructiveMessage)
      }
      .sheet(item: $gitOperationsUnit) { unit in
        NavigationStack {
          GitOperationsPanel(context: unit.operateContext, controller: unit.operations)
            .navigationTitle(unit.repository.name)
            .toolbar {
              ToolbarItem(placement: .cancellationAction) {
                Button(AdvancedOperationsStrings.close, systemImage: "xmark") {
                  gitOperationsUnit = nil
                }
              }
            }
        }
        .environment(
          \.repositoryGitPolicy,
          RepositoryGitPolicy(
            allowsInit: false, allowsWorktreeRemoval: unit.repository.isRoot,
            inspectRemoval: policy.inspectRemoval)
        )
        .tint(.primary)
        .poracodePageSheetSizing()
      }
  }
}

extension ProjectLocation {
  /// `path` of this repository as a path of `workspace`, or nil outside it.
  func relativePath(of path: String, in workspace: ProjectLocation) -> String? {
    guard kind == workspace.kind, distro == workspace.distro, remoteServerId == workspace.remoteServerId
    else { return nil }
    let own = Self.components(displayPath)
    let base = Self.components(workspace.displayPath)
    guard own.count >= base.count, Array(own.prefix(base.count)) == base else { return nil }
    return (own.dropFirst(base.count) + [path]).joined(separator: "/")
  }

  private static func components(_ path: String) -> [String] {
    path.split { $0 == "/" || $0 == "\\" }.map(String.init)
  }
}
