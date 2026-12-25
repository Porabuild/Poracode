import SwiftUI

private enum RichChatCheckpointPresentation: String, Identifiable {
  case checkpoints
  var id: String { rawValue }
}

struct RichChatCheckpointView: View {
  let projectLocation: ProjectLocation
  let config: [String: RichJSON]
  let controller: RichChatCheckpointController
  let conversation: RichChatConversationController
  let canOperate: Bool
  var embedded = false

  @State private var presentation: RichChatCheckpointPresentation?

  var body: some View {
    Button {
      presentation = .checkpoints
    } label: {
      HStack(spacing: 8) {
        Image(systemName: "clock.arrow.trianglehead.counterclockwise.rotate.90")
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .accessibilityHidden(true)
        Text(embedded ? RichChatStrings.showDetails : RichChatStrings.checkpoints)
          .poracodeChatText(.body, weight: .semibold)
          .foregroundStyle(.primary)
        Spacer(minLength: 4)
        Image(systemName: "chevron.right")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(.tertiary)
          .accessibilityHidden(true)
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .poracodeContentCardBackground()
      .contentShape(PoracodeShapes.content)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(RichChatStrings.checkpoints)
    .disabled(controller.state.activeMutation != nil)
    .sheet(item: $presentation) { _ in
      RichChatCheckpointSheet(
        projectLocation: projectLocation,
        config: config,
        controller: controller,
        conversation: conversation,
        canOperate: canOperate
      )
    }
  }
}

struct RichChatCheckpointSheet: View {
  let projectLocation: ProjectLocation
  let config: [String: RichJSON]
  let controller: RichChatCheckpointController
  let conversation: RichChatConversationController
  let canOperate: Bool

  @Environment(\.dismiss) private var dismiss
  @Environment(\.rewindRepositories) private var rewindRepositories
  @State private var confirmation: Confirmation?

  private enum Confirmation: Identifiable {
    case restore(RichCheckpoint)
    case rollback

    var id: String {
      switch self {
      case .restore(let checkpoint): "restore:\(checkpoint.id)"
      case .rollback: "rollback"
      }
    }
  }

  var body: some View {
    PoracodeDismissibleSheet(
      title: RichChatStrings.checkpoints,
      dismissTitle: RichChatStrings.done,
      presentation: .form,
      usesGroupedListTheme: false,
      onDismiss: { dismiss() }
    ) {
      content
        .toolbar {
          ToolbarItem(placement: .topBarTrailing) {
            PoracodeToolbarIconButton(
              title: RichChatStrings.refreshCheckpoints,
              systemImage: "arrow.clockwise"
            ) {
              Task { await controller.load(projectLocation: projectLocation) }
            }
          }
        }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .task { await controller.load(projectLocation: projectLocation) }
    .confirmationDialog(
      confirmationTitle,
      isPresented: Binding(
        get: { confirmation != nil },
        set: { if !$0 { confirmation = nil } }
      ),
      titleVisibility: .visible
    ) {
      confirmationButtons
      Button(RichChatStrings.cancel, role: .cancel) { confirmation = nil }
    } message: {
      Text(confirmationMessage)
    }
  }

  @ViewBuilder
  private var content: some View {
    switch controller.state.loadState {
    case .idle, .loading:
      LoadingStateView(message: RichChatStrings.loadingCheckpoints)
    case .empty:
      ContentUnavailableView(RichChatStrings.noCheckpoints, systemImage: "clock.badge.xmark")
    case .failed(let failure):
      ErrorStateView(message: RichChatStrings.failure(failure), retryTitle: RichChatStrings.retry) {
        Task { await controller.load(projectLocation: projectLocation) }
      }
    case .loaded:
      checkpointList
    }
  }

  @ViewBuilder
  private var confirmationButtons: some View {
    switch confirmation {
    case .restore(let checkpoint):
      Button(RichChatStrings.restoreFiles, role: .destructive) {
        Task { await controller.restore(itemID: checkpoint.id, projectLocation: projectLocation) }
        confirmation = nil
      }
      .disabled(!canOperate)
    case .rollback:
      Button(RichChatStrings.rollback, role: .destructive) {
        Task { await conversation.rollback(turnCount: 1, config: config) }
        confirmation = nil
      }
      .disabled(!canOperate)
    case nil:
      EmptyView()
    }
  }

  private var checkpointList: some View {
    List {
      ForEach(checkpoints) { checkpoint in
        VStack(alignment: .leading, spacing: 4) {
          Text(checkpoint.isTurn ? RichChatStrings.turnCheckpoint : RichChatStrings.fileCheckpoint)
            .font(.body.weight(.medium))
          Text(formattedCapturedAt(checkpoint.capturedAt)).font(.caption).foregroundStyle(.secondary)
          if let count = checkpoint.changedFiles?.count {
            Text(changedFilesText(count)).font(.caption2).foregroundStyle(.secondary)
          }
        }
        .poracodeGroupedRowSurface()
        .poracodeRowActions {
          if canOperate {
            Button(RichChatStrings.restoreFiles, systemImage: "arrow.uturn.backward", role: .destructive) {
              confirmation = .restore(checkpoint)
            }
          }
        }
        .swipeActions(allowsFullSwipe: false) {
          Button(RichChatStrings.restoreFiles, role: .destructive) {
            confirmation = .restore(checkpoint)
          }
          .disabled(!canOperate)
        }
      }
      Section {
        Button(RichChatStrings.rollbackOneTurn, role: .destructive) {
          confirmation = .rollback
        }
        .disabled(!canOperate)
        .poracodeGroupedRowSurface()
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(700)
  }

  private func formattedCapturedAt(_ raw: String) -> String {
    PoracodeThreadRelativeDate.parse(raw)?.formatted(date: .abbreviated, time: .shortened) ?? raw
  }

  private var checkpoints: [RichCheckpoint] {
    var seen: Set<String> = []
    return (controller.state.collection.turns + controller.state.collection.checkpoints)
      .filter { seen.insert($0.id).inserted }
      .sorted { $0.capturedAt > $1.capturedAt }
  }

  private var confirmationTitle: String {
    switch confirmation {
    case .restore: RichChatStrings.restoreTitle
    case .rollback: RichChatStrings.rollbackTitle
    case nil: ""
    }
  }

  private var confirmationMessage: String {
    switch confirmation {
    case .restore(let checkpoint):
      withRepositories(
        RichChatStrings.restoreMessage, to: checkpoint.id,
        files: RepositoryChangedFiles.after(checkpoint, turns: controller.state.collection.turns))
    case .rollback:
      rollbackMessage
    case nil: ""
    }
  }

  private var rollbackMessage: String {
    let last = controller.state.collection.turns.max { $0.capturedAt < $1.capturedAt }
    return withRepositories(
      RichChatStrings.rollbackMessage, to: last?.baseCheckpointItemID,
      files: last?.changedFiles ?? [])
  }

  private func withRepositories(
    _ message: String, to checkpointItemID: String?, files: [RichCheckpointChangedFile]
  ) -> String {
    guard
      let repositories = rewindRepositories?.message(
        to: checkpointItemID, files: files,
        checkpoints: controller.state.collection.turns + controller.state.collection.checkpoints)
    else { return message }
    return "\(message)\n\n\(repositories)"
  }

  private func changedFilesText(_ count: Int) -> String {
    let format = RichChatStrings.value("rich_chat_changed_files_count", "%lld changed files")
    return String(format: format, locale: .current, Int64(count))
  }
}
