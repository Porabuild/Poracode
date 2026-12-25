import SwiftUI

struct RemoteIntegrationsScheduleRow: View {
  let schedule: RemoteIntegrationsScheduledTask
  let canEdit: Bool
  let onEdit: () -> Void
  let showRuns: () -> Void

  private var automation: RemoteIntegrationsAutomationDraft {
    RemoteIntegrationsAutomationDraft(schedule.automation)
  }

  private var statusCaption: String {
    if schedule.lastStatus == .running { return RemoteIntegrationsStrings.runningNowCaption }
    if !schedule.enabled { return RemoteIntegrationsStrings.pausedCaption }
    if let nextRunAt = schedule.nextRunAt {
      return RemoteIntegrationsStrings.nextRunCaption(nextRunAt)
    }
    return RemoteIntegrationsPresentation.scheduleStatus(schedule.lastStatus)
  }

  var body: some View {
    HStack(spacing: 8) {
      Button(action: onEdit) {
        HStack(spacing: 12) {
          Image(systemName: automation.isShell ? "terminal" : schedule.enabled ? "calendar.badge.clock" : "calendar.badge.minus")
            .foregroundStyle(iconColor)
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 4) {
            Text(schedule.name)
              .font(.body.weight(.medium))
              .foregroundStyle(.primary)
            Text(RemoteIntegrationsPresentation.recurrence(schedule.recurrence))
              .font(.caption)
              .foregroundStyle(.secondary)
            Text(statusCaption)
              .font(.caption2)
              .foregroundStyle(.secondary)
            if let lastDay = automation.lastDay {
              Text(RemoteAutomationsStrings.endsValue(lastDay.formatted(date: .abbreviated, time: .omitted)))
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
          }
          Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.borderless)
      .disabled(!canEdit)

      Button(action: showRuns) {
        Image(systemName: "clock.arrow.circlepath")
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.borderless)
      .foregroundStyle(.secondary)
      .accessibilityLabel(RemoteIntegrationsStrings.previousRuns)
    }
    .padding(.vertical, 2)
  }

  private var iconColor: Color {
    if schedule.lastStatus == .failed { return .red }
    if schedule.lastStatus == .running { return .primary }
    return schedule.enabled ? .primary : .secondary
  }
}
