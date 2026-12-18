import SwiftUI

struct ProjectGitChangeRow: View {
  let change: ProjectGitFileChange
  let isSelected: Bool

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: symbol)
        .foregroundStyle(change.staged ? Color.primary : Color.secondary)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 3) {
        Text(change.path)
          .lineLimit(1)
        HStack(spacing: 8) {
          if let oldPath = change.oldPath {
            Text(oldPath)
              .lineLimit(1)
          }
          Text(
            ProjectWorkspaceStrings.changeSummary(
              insertions: change.insertions,
              deletions: change.deletions
            )
          )
          .monospacedDigit()
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
      }
      Spacer(minLength: 8)
      if isSelected {
        Image(systemName: "checkmark")
          .foregroundStyle(.secondary)
          .accessibilityHidden(true)
      }
    }
    .contentShape(Rectangle())
  }

  private var symbol: String {
    switch change.status {
    case "added", "untracked": "plus.square"
    case "deleted": "minus.square"
    case "renamed": "arrow.right.square"
    default: "doc.badge.ellipsis"
    }
  }
}
