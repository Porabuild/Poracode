import SwiftUI

struct GitHubWorkflowRunRow: View {
  let run: GitHubWorkflowRun

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      Image(systemName: GitHubActionsStatus.symbol(run.status, run.conclusion))
        .foregroundStyle(GitHubActionsStatus.color(run.status, run.conclusion))
        .padding(.top, 2)
      VStack(alignment: .leading, spacing: 4) {
        Text(run.title.isEmpty ? run.workflowName : run.title)
          .foregroundStyle(.primary)
          .lineLimit(2)
        HStack(spacing: 6) {
          if !run.headBranch.isEmpty {
            Text(run.headBranch)
              .font(.caption.monospaced())
          }
          if !run.event.isEmpty { Text(run.event) }
          Text("#\(run.number)")
            .monospacedDigit()
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .lineLimit(1)
      }
      Spacer(minLength: 4)
      if let date = GitHubActionsDate.parse(run.updatedAt) {
        Text(date, style: .relative)
          .font(.caption2)
          .foregroundStyle(.secondary)
      }
    }
    .frame(minHeight: 44)
  }
}

enum GitHubActionsStatus {
  static func symbol(_ status: String, _ conclusion: String) -> String {
    if status.lowercased() != "completed" {
      switch status.lowercased() {
      case "queued", "requested": return "clock"
      case "waiting", "pending": return "hourglass"
      default: return "progress.indicator"
      }
    }
    switch conclusion.lowercased() {
    case "success": return "checkmark.circle.fill"
    case "failure", "startup_failure", "action_required": return "xmark.circle.fill"
    case "cancelled": return "minus.circle.fill"
    case "skipped": return "arrow.forward.to.line.circle.fill"
    case "timed_out": return "clock.badge.exclamationmark.fill"
    default: return "questionmark.circle"
    }
  }

  static func color(_ status: String, _ conclusion: String) -> Color {
    if status.lowercased() != "completed" { return .orange }
    switch conclusion.lowercased() {
    case "success": return .green
    case "failure", "startup_failure", "action_required": return .red
    case "cancelled", "skipped", "neutral": return .secondary
    default: return .orange
    }
  }

  static func label(_ status: String, _ conclusion: String) -> String {
    switch conclusion.lowercased() {
    case "success": return GitHubOperationsStrings.succeeded
    case "failure", "startup_failure", "action_required":
      return GitHubOperationsStrings.failed
    case "cancelled": return GitHubOperationsStrings.cancelled
    case "skipped", "neutral": return GitHubOperationsStrings.skipped
    case "timed_out": return GitHubOperationsStrings.timedOut
    default:
      switch status.lowercased() {
      case "in_progress": return GitHubOperationsStrings.inProgress
      case "queued", "requested": return GitHubOperationsStrings.queued
      case "waiting", "pending": return GitHubOperationsStrings.waiting
      default: return GitHubOperationsStrings.unknown
      }
    }
  }
}

enum GitHubActionsDate {
  // Formatters are configured once and safe to share for parsing.
  nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
  nonisolated(unsafe) private static let standard = ISO8601DateFormatter()

  static func parse(_ value: String) -> Date? {
    fractional.date(from: value) ?? standard.date(from: value)
  }
}

enum GitHubActionsPollingPolicy {
  static let interval: TimeInterval = 5
  static let dispatchDiscoveryTimeout: TimeInterval = 30

  static func shouldPoll(
    runs: [GitHubWorkflowRun],
    dispatchDiscoveryDeadline: Date?,
    now: Date
  ) -> Bool {
    runs.contains { $0.status.lowercased() != "completed" }
      || dispatchDiscoveryDeadline.map { $0 > now } == true
  }
}
