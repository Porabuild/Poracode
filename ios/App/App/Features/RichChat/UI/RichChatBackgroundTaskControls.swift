import Foundation
import SwiftUI

// MARK: - Background tasks

struct RichChatBackgroundTaskSelection: Identifiable, Hashable {
  let taskID: String
  var id: String { taskID }
}

/// Sidebar section for the selected thread's live background roster. Mirrors
/// the desktop dock: one row per task with its display class, known age and a
/// genuine progress report, opening one shared details surface.
struct RichChatBackgroundTasksPanel: View {
  let suite: RichChatControllerSuite
  let tasks: [RichBackgroundTaskPresentation]
  let canOperate: Bool
  var embedded: Bool

  @State private var selection: RichChatBackgroundTaskSelection?
  /// Owned by the persistent panel (not the transient details sheet) so a
  /// close/reopen of the same details reuses one transport-read attempt.
  @State private var reader: RichChatBackgroundTaskDetailsController

  init(
    suite: RichChatControllerSuite,
    tasks: [RichBackgroundTaskPresentation],
    canOperate: Bool,
    embedded: Bool = false
  ) {
    self.suite = suite
    self.tasks = tasks
    self.canOperate = canOperate
    self.embedded = embedded
    _selection = State(initialValue: nil)
    _reader = State(
      initialValue: RichChatBackgroundTaskDetailsController(
        sessionActions: suite.sessionActions
      )
    )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if !embedded {
        HStack(spacing: 8) {
          Label(RichChatStrings.backgroundTasks, systemImage: "gearshape.2")
            .poracodeChatText(.body, weight: .semibold)
          Spacer(minLength: 4)
          Text(tasks.count.formatted())
            .poracodeChatText(.metadata)
            .foregroundStyle(.secondary)
        }
      }
      RichChatBackgroundTasksList(tasks: tasks) { taskID in
        selection = RichChatBackgroundTaskSelection(taskID: taskID)
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .poracodeContentCardBackground(enabled: !embedded)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("background-tasks-panel")
    .sheet(item: $selection) { selection in
      RichChatBackgroundTaskDetailsView(
        suite: suite,
        taskID: selection.taskID,
        canOperate: canOperate,
        reader: reader
      )
      .poracodeFormSheetSizing()
    }
  }
}

struct RichChatBackgroundTasksList: View {
  let tasks: [RichBackgroundTaskPresentation]
  let open: (String) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      ForEach(tasks) { task in
        RichChatBackgroundTaskRow(task: task) {
          open(task.id)
        }
        if task.id != (tasks.last?.id ?? "") {
          Divider().opacity(0.35)
        }
      }
    }
  }
}

/// One row. Purpose once, category and known age once, genuine progress once;
/// no placeholder for a missing progress report. An unnamed command is titled
/// by its category, with the command itself on the muted line.
struct RichChatBackgroundTaskRow: View {
  let task: RichBackgroundTaskPresentation
  let open: () -> Void

  var body: some View {
    Button(action: open) {
      HStack(spacing: 9) {
        Image(systemName: task.category.systemImage)
          .foregroundStyle(.secondary)
          .frame(width: 18)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(task.commandIsLabel ? task.category.label : task.singleLineLabel)
            .poracodeChatText(.metadata, weight: .semibold)
            .lineLimit(1)
            .multilineTextAlignment(.leading)
          metadata
        }
        Spacer(minLength: 4)
        Image(systemName: "chevron.right")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(.tertiary)
          .accessibilityHidden(true)
      }
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(task.label)
    .accessibilityValue(accessibilityValue)
    .accessibilityIdentifier("background-task-open:\(task.id)")
  }

  private var metadata: some View {
    TimelineView(.periodic(from: .now, by: 1)) { context in
      HStack(spacing: 4) {
        if task.commandIsLabel {
          Text(task.singleLineLabel)
            .fontDesign(.monospaced)
            .lineLimit(1)
            .truncationMode(.tail)
        } else {
          Text(task.category.label)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
        }
        if let age = age(at: context.date) {
          separator
          Text(age)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
        }
        if let progress = task.progress {
          separator
          Text(progress)
            .lineLimit(1)
            .truncationMode(.tail)
        }
      }
      .poracodeChatText(.metadata)
      .foregroundStyle(.secondary)
    }
  }

  private func age(at now: Date) -> String? {
    guard let startedAt = task.startedAtMilliseconds else { return nil }
    return RichBackgroundTaskElapsed.text(startedAtMilliseconds: startedAt, now: now)
  }

  private var separator: some View {
    Text(verbatim: "·").accessibilityHidden(true)
  }

  private var accessibilityValue: String {
    var parts = [task.category.label]
    if let progress = task.progress { parts.append(progress) }
    return parts.joined(separator: ", ")
  }
}
