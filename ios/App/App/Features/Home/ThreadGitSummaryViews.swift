import SwiftUI

/// Localized strings for the cached Git summary surface (table `ProjectWorkspace`).
enum GitSummaryStrings {
  static func branch(_ name: String) -> String {
    format("workspace.git.branch", "Branch: %1$@", name)
  }

  static func divergence(ahead: Int, behind: Int) -> String {
    format(
      "workspace.git.branchSummary.format", "%1$lld ahead · %2$lld behind",
      Int64(ahead), Int64(behind)
    )
  }

  static func changes(insertions: Int, deletions: Int) -> String {
    format(
      "workspace.git.changeSummary.format", "+%1$lld −%2$lld",
      Int64(insertions), Int64(deletions)
    )
  }

  static func pullRequest(_ number: Int) -> String {
    format("workspace.git.pr.format", "PR #%1$lld", Int64(number))
  }

  static func linkedPullRequests(_ count: Int) -> String {
    format("workspace.git.pr.linkedCount", "%1$lld PRs", Int64(count))
  }

  static func queuedPosition(_ position: Int) -> String {
    format("workspace.git.pr.state.queuedPosition", "Queued #%1$lld", Int64(position))
  }

  static var queued: String {
    localized("workspace.git.pr.state.queued", "Queued")
  }

  static func state(_ state: GitThreadSummary.PullRequest.State) -> String {
    switch state {
    case .open: return localized("workspace.git.pr.state.open", "Open")
    case .draft: return localized("workspace.git.pr.state.draft", "Draft")
    case .merged: return localized("workspace.git.pr.state.merged", "Merged")
    case .closed: return localized("workspace.git.pr.state.closed", "Closed")
    }
  }

  private static func localized(_ key: String, _ fallback: String) -> String {
    NSLocalizedString(
      key, tableName: "ProjectWorkspace", bundle: .main, value: fallback, comment: ""
    )
  }

  private static func format(_ key: String, _ fallback: String, _ arguments: CVarArg...) -> String {
    String(format: localized(key, fallback), arguments: arguments)
  }
}

/// Pure projection of a cached thread Git summary into display rows.
///
/// Kept separate from the view so cache consumption is assertable without
/// rendering, and so a `nil` summary (older host, offline, other host) collapses
/// to "nothing to show" rather than a stale placeholder.
struct ThreadGitSummaryPresentation: Sendable, Equatable {
  var branch: String?
  var divergence: String?
  /// Localized "couldn't fetch" sentence; set only while an ahead/behind count is shown.
  var fetchProblemLabel: String?
  var changes: String?
  var insertions: Int?
  var deletions: Int?
  var pullRequestLabel: String?
  var pullRequestState: GitThreadSummary.PullRequest.State?
  var pullRequestQueued: Bool = false
  var mergeQueuePosition: Int? = nil

  var isEmpty: Bool {
    branch == nil && divergence == nil && changes == nil && pullRequestLabel == nil
  }

  init(summary: GitThreadSummary?) {
    guard let summary, summary.isRepo else { return }
    if !summary.branch.isEmpty {
      branch = GitSummaryStrings.branch(summary.branch)
    }
    if summary.isDiverged {
      divergence = GitSummaryStrings.divergence(ahead: summary.ahead, behind: summary.behind)
      fetchProblemLabel = ProjectGitRemoteFetchProblem.visible(
        summary.remoteFetchProblem, ahead: summary.ahead, behind: summary.behind
      )?.accessibilityLabel
    }
    if summary.hasLocalChanges {
      insertions = summary.totalInsertions
      deletions = summary.totalDeletions
      changes = GitSummaryStrings.changes(
        insertions: summary.totalInsertions, deletions: summary.totalDeletions
      )
    }
    if let pullRequest = summary.pullRequest {
      pullRequestLabel = GitSummaryStrings.pullRequest(pullRequest.number)
      pullRequestState = pullRequest.state
      pullRequestQueued = pullRequest.isInMergeQueue == true && pullRequest.state == .open
      mergeQueuePosition = pullRequest.mergeQueuePosition
    }
  }
}

/// Compact Git line for a thread row, driven only by authoritative cached state.
struct ThreadGitSummaryBadge: View {
  let presentation: ThreadGitSummaryPresentation
  let showsBranch: Bool
  let compact: Bool

  init(summary: GitThreadSummary?, showsBranch: Bool = true, compact: Bool = false) {
    self.presentation = ThreadGitSummaryPresentation(summary: summary)
    self.showsBranch = showsBranch
    self.compact = compact
  }

  var body: some View {
    if presentation.isEmpty {
      EmptyView()
    } else {
      HStack(spacing: 8) {
        if showsBranch && !compact, let branch = presentation.branch {
          Label(branch, systemImage: "arrow.triangle.branch")
            .labelStyle(.titleAndIcon)
            .lineLimit(1)
        }
        if let insertions = presentation.insertions, insertions > 0 {
          Text("+\(insertions)")
            .monospacedDigit()
            .foregroundStyle(.green)
        }
        if let deletions = presentation.deletions, deletions > 0 {
          Text("−\(deletions)")
            .monospacedDigit()
            .foregroundStyle(.red)
        }
        if !compact, let divergence = presentation.divergence {
          Text(divergence)
          if let fetchProblemLabel = presentation.fetchProblemLabel {
            Image(systemName: "exclamationmark.triangle.fill")
              .foregroundStyle(.orange)
              .accessibilityLabel(fetchProblemLabel)
          }
        }
        if let pullRequest = presentation.pullRequestLabel,
          let state = presentation.pullRequestState {
          let stateText: String = {
            if presentation.pullRequestQueued {
              if let pos = presentation.mergeQueuePosition, pos > 0 {
                return GitSummaryStrings.queuedPosition(pos)
              }
              return GitSummaryStrings.queued
            }
            return GitSummaryStrings.state(state)
          }()
          Text(compact ? pullRequest : "\(pullRequest) · \(stateText)")
            .foregroundStyle(presentation.pullRequestQueued ? Color.orange : color(for: state))
        }
      }
      .font(.caption.weight(.medium))
      .foregroundStyle(.secondary)
      .accessibilityElement(children: .combine)
    }
  }

  private func color(for state: GitThreadSummary.PullRequest.State) -> Color {
    switch state {
    case .open: return .green
    case .draft: return .secondary
    case .merged: return .purple
    case .closed: return .red
    }
  }
}
