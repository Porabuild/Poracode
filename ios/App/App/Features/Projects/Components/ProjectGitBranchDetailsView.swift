import SwiftUI

struct ProjectGitBranchDetailsView: View {
  let status: ProjectGitStatus

  var body: some View {
    let fetchDetail = ProjectGitRemoteFetchProblem.detail(for: status)
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 5) {
        if let fetchDetail, fetchDetail.replacesCounts {
          Text(fetchDetail.problem.accessibilityLabel)
        } else {
          Text(
            ProjectWorkspaceStrings.branchSummary(ahead: status.ahead, behind: status.behind)
          )
        }
        if let fetchDetail {
          Image(systemName: "exclamationmark.triangle.fill")
            .foregroundStyle(.orange)
            .accessibilityLabel(fetchDetail.problem.accessibilityLabel)
            .accessibilityHidden(fetchDetail.replacesCounts)
        }
      }
      .font(.caption)
      .foregroundStyle(.secondary)
      if let fetchDetail, !fetchDetail.problem.displayMessage.isEmpty {
        Text(fetchDetail.problem.displayMessage)
          .font(.caption2)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .accessibilityElement(children: .combine)
    Text(
      ProjectWorkspaceStrings.changeSummary(
        insertions: status.totalInsertions,
        deletions: status.totalDeletions
      )
    )
    .font(.caption.monospacedDigit())
    .foregroundStyle(.secondary)
  }
}
