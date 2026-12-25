import SwiftUI

/// Confirms moving a thread of a project with several repositories.
struct RepositoryMoveSheet: View {
  let session: AppSession
  let thread: RemoteThread
  let project: RemoteProject
  /// Shown by the presenting screen, because this sheet closes.
  let onNotice: (RepositoryMoveNotice) -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var move: RepositoryMove

  init(
    session: AppSession, thread: RemoteThread, project: RemoteProject, mode: ThreadWorktreeMoveMode,
    onNotice: @escaping (RepositoryMoveNotice) -> Void
  ) {
    self.onNotice = onNotice
    self.session = session
    self.thread = thread
    self.project = project
    let projectID = project.id
    let connectionID = session.selectedConnectionId ?? ClientConnectionID()
    _move = State(
      initialValue: RepositoryMove(
        withChanges: mode == .withChanges,
        review: session.makeRepositoryReview(
          identity: project.identity(on: connectionID), location: project.location),
        projectBase: { [weak session] in
          session?.projects.first { $0.id == projectID }?.worktreeBaseBranch
        },
        loadBranches: session.repositoryBranchLoader { [weak session] in
          session?.projects.first { $0.id == projectID }
        }))
  }

  var body: some View {
    content
      .task {
        if let list = session.repositories.list(project.id) { await move.read(list) }
      }
      .onDisappear { move.stop() }
      .interactiveDismissDisabled(move.isMoving)
      .presentationDetents([.medium, .large])
      .presentationDragIndicator(.visible)
  }

  @ViewBuilder
  private var content: some View {
    if move.isReading {
      ProgressView()
    } else if let list = session.repositories.list(project.id), move.isChoosing {
      RepositoryPickerSheet(
        choices: move.choices,
        configuration: .init(list: move.current(list), withChanges: move.withChanges),
        isBusy: move.isMoving,
        failure: move.failure ?? warning,
        confirmTitle: { _ in RepositoriesStrings.moveThread },
        confirm: { submit(list) })
    } else if let list = session.repositories.list(project.id) {
      RepositoryMoveChanges(move: move, warning: warning) { submit(list) }
    }
  }

  private var warning: String? {
    move.unreadable.isEmpty
      ? nil : RepositoriesStrings.changesUnreadable(move.unreadable.joined(separator: ", "))
  }

  private func submit(_ list: ProjectRepositoryList) {
    Task {
      guard
        await move.move(
          threadID: thread.id, in: list, store: session.repositories,
          setup: session.repositoryMoveSetup(threadID: thread.id))
      else { return }
      if let notice = move.notice { onNotice(notice) }
      await session.refreshSnapshot()
      dismiss()
    }
  }
}

/// The repositories with changes. All of them move.
struct RepositoryMoveChanges: View {
  let move: RepositoryMove
  let warning: String?
  let confirm: () -> Void

  var body: some View {
    NavigationStack {
      List {
        Text(RepositoriesStrings.changesMove).foregroundStyle(.secondary).repositoryRow()
        ForEach(move.changed) { unit in
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
              Text(unit.repository.name).lineLimit(1)
              Spacer(minLength: 8)
              count(unit)
            }
            VStack(alignment: .leading, spacing: 4) {
              Text(unit.repository.name)
              count(unit)
            }
          }
          .frame(minHeight: 44)
          .accessibilityElement(children: .combine)
          .repositoryRow()
        }
        if let text = move.failure ?? warning {
          Text(text).font(.footnote)
            .foregroundStyle(move.failure == nil ? .orange : .red).repositoryRow()
        }
      }
      .poracodeGroupedListTheme()
      .poracodeDrawerListStyle()
      .navigationTitle(RepositoriesStrings.moveTitle)
      .navigationBarTitleDisplayMode(.inline)
      .poracodeBottomBar {
        RepositoryConfirmBar(
          title: RepositoriesStrings.moveThread, isBusy: move.isMoving, confirm: confirm
        )
        .disabled(move.isMoving)
        .accessibilityIdentifier("repositories.move")
      }
    }
    .tint(.primary)
  }

  private func count(_ unit: RepositoryReviewUnit) -> some View {
    let paths = Set(((unit.status?.staged ?? []) + (unit.status?.unstaged ?? [])).map(\.path))
    return Text(RepositoriesStrings.changedFiles(paths.count))
      .font(.footnote).foregroundStyle(.secondary)
  }
}

extension View {
  func repositoryMoveNotice(_ notice: Binding<RepositoryMoveNotice?>) -> some View {
    alert(
      notice.wrappedValue?.title ?? "",
      isPresented: Binding(
        get: { notice.wrappedValue != nil }, set: { if !$0 { notice.wrappedValue = nil } }),
      presenting: notice.wrappedValue
    ) { _ in
      Button(RichChatStrings.done) { notice.wrappedValue = nil }
    } message: {
      Text($0.message)
    }
  }
}
