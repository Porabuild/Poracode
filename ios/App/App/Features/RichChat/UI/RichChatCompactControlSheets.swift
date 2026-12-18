import SwiftUI

struct RichChatAuthenticationSheet: View {
  let agentStatus: AgentStatusRecord
  let refresh: @MainActor () async -> Void
  @State private var isRefreshing = false

  var body: some View {
    PoracodeDismissibleSheet(
      title: SettingsUIStrings.authenticationMissing,
      dismissTitle: RichChatStrings.done,
      presentation: .form
    ) {
      List {
        RichChatAuthenticationRequiredView(
          agentStatus: agentStatus,
          isRefreshing: isRefreshing,
          refresh: refreshStatus
        )
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(700)
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }

  private func refreshStatus() {
    guard !isRefreshing else { return }
    isRefreshing = true
    Task {
      await refresh()
      isRefreshing = false
    }
  }
}

struct RichChatInfoSheet<Content: View>: View {
  let title: String
  let content: Content

  init(title: String, @ViewBuilder content: () -> Content) {
    self.title = title
    self.content = content()
  }

  var body: some View {
    PoracodeDismissibleSheet(
      title: title,
      dismissTitle: RichChatStrings.done,
      presentation: .form
    ) {
      ScrollView {
        content
          .padding()
          .poracodeReadableWidth(700)
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }
}

struct RichChatContextControlSheet: View {
  let usage: RichContextUsage?

  var body: some View {
    PoracodeDismissibleSheet(
      title: RichChatStrings.contextWindow,
      dismissTitle: RichChatStrings.done,
      presentation: .form
    ) {
      List {
        Section {
          RichChatContextIndicator(usage: usage)
            .padding(.vertical, 8)
            .poracodeGroupedRowSurface()
        }
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(700)
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }
}

struct RichChatBackgroundTasksSheet: View {
  let suite: RichChatControllerSuite
  let canOperate: Bool
  @Environment(\.dismiss) private var dismiss
  @State private var selection: RichChatBackgroundTaskSelection?
  /// Persistent across details close/reopen so the reader can reuse its single
  /// in-flight transport attempt.
  @State private var reader: RichChatBackgroundTaskDetailsController

  init(suite: RichChatControllerSuite, canOperate: Bool) {
    self.suite = suite
    self.canOperate = canOperate
    _selection = State(initialValue: nil)
    _reader = State(
      initialValue: RichChatBackgroundTaskDetailsController(
        sessionActions: suite.sessionActions
      )
    )
  }

  private var tasks: [RichBackgroundTaskPresentation] {
    (suite.transcript.state.backgroundTasks ?? []).map(RichBackgroundTaskPresentation.init)
  }

  var body: some View {
    PoracodeDismissibleSheet(
      title: RichChatStrings.backgroundTasks,
      dismissTitle: RichChatStrings.done,
      presentation: .form
    ) {
      VStack(spacing: 0) {
        if tasks.isEmpty {
          Color.clear
        } else {
          List {
            ForEach(tasks) { task in
              RichChatBackgroundTaskRow(task: task) {
                selection = RichChatBackgroundTaskSelection(taskID: task.id)
              }
              .listRowBackground(Color.clear)
            }
          }
          .poracodeGroupedListTheme()
          .poracodeReadableListMargins(700)
        }
      }
      .sheet(item: $selection) { selection in
        RichChatBackgroundTaskDetailsView(
          suite: suite,
          taskID: selection.taskID,
          canOperate: canOperate,
          reader: reader
        )
        .poracodeFormSheetSizing()
      }
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("background-tasks-panel")
      .onChange(of: tasks.map(\.id)) { _, ids in
        if ids.isEmpty { dismiss() }
        if let selected = selection, !ids.contains(selected.taskID) { selection = nil }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }
}

struct RichChatGoalControlSheet: View {
  let transcript: RichTranscriptState?
  let pendingSteer: RichPendingSteer?
  let config: [String: RichJSON]
  let conversation: RichChatConversationController
  let canOperate: Bool

  var body: some View {
    PoracodeDismissibleSheet(
      title: RichChatStrings.goal,
      dismissTitle: RichChatStrings.done,
      presentation: .form
    ) {
      ScrollView {
        RichChatGoalSteerView(
          items: transcript?.itemsInOrder ?? [],
          pendingSteer: pendingSteer,
          config: config,
          controller: conversation,
          canOperate: canOperate
        )
        .padding()
        .poracodeReadableWidth(700)
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }
}
