import SwiftUI

struct ProjectWorkspaceEntryRow: View {
  let entry: ProjectWorkspaceEntry
  let isSelected: Bool

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: entry.type == .directory ? "folder" : "doc.text")
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(entry.name)
          .lineLimit(1)
        if entry.path != entry.name {
          Text(entry.path)
            .font(.caption2)
            .foregroundStyle(.secondary)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 8)
      if isSelected {
        Image(systemName: "checkmark")
          .foregroundStyle(.secondary)
          .accessibilityHidden(true)
      } else if entry.type == .directory {
        Image(systemName: "chevron.forward")
          .font(.caption)
          .foregroundStyle(.tertiary)
          .accessibilityHidden(true)
      }
    }
    .contentShape(Rectangle())
  }
}
