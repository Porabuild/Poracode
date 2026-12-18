import SwiftUI

struct RichChatThreadInfoCard: View {
  let thread: RemoteThread?
  let project: RemoteProject?
  let projectLocation: ProjectLocation?
  let gitSummary: GitThreadSummary?
  var embedded = false

  @State private var isExpanded = true

  private var resolvedPath: String? {
    if let path = project?.location.displayPath, !path.isEmpty { return path }
    if let path = projectLocation?.displayPath, !path.isEmpty { return path }
    return nil
  }

  private var resolvedBranch: String? {
    if let branch = gitSummary?.branch, !branch.isEmpty { return branch }
    if let branch = thread?.worktreeBranch, !branch.isEmpty { return branch }
    return nil
  }

  private var rows: [(label: String, value: String)] {
    var entries: [(String, String)] = []
    if let name = project?.name, !name.isEmpty {
      entries.append((HomeStrings.threadInfoWorkspace, name))
    }
    if let resolvedPath {
      entries.append((HomeStrings.threadInfoPath, resolvedPath))
    }
    if let worktree = thread?.worktreePath, !worktree.isEmpty {
      entries.append((HomeStrings.worktree, worktree))
    }
    if let resolvedBranch {
      entries.append((HomeStrings.branch, resolvedBranch))
    }
    if let sessionID = thread?.sessionRef?.providerSessionID, !sessionID.isEmpty {
      entries.append((HomeStrings.threadInfoSessionID, sessionID))
    }
    return entries
  }

  private var collapsedSummary: String? {
    resolvedBranch ?? project?.name
  }

  var body: some View {
    if !rows.isEmpty {
      VStack(alignment: .leading, spacing: 10) {
        if !embedded {
          Button {
            withAnimation(.snappy(duration: 0.2)) {
              isExpanded.toggle()
            }
          } label: {
            HStack(spacing: 8) {
              Image(systemName: "folder")
                .font(.caption)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
              Text(HomeStrings.threadInfo)
                .poracodeChatText(.metadata, weight: .semibold)
                .foregroundStyle(.primary)
                .lineLimit(1)
              Spacer(minLength: 6)
              if !isExpanded, let collapsedSummary, !collapsedSummary.isEmpty {
                Text(collapsedSummary)
                  .font(.caption2.monospacedDigit())
                  .foregroundStyle(.secondary)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
              Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
        }

        if embedded || isExpanded {
          VStack(alignment: .leading, spacing: 8) {
            ForEach(rows, id: \.label) { entry in
              VStack(alignment: .leading, spacing: 2) {
                Text(entry.label)
                  .font(.caption2)
                  .foregroundStyle(.secondary)
                Text(entry.value)
                  .poracodeChatText(.metadata, weight: .medium)
                  .foregroundStyle(.primary)
                  .textSelection(.enabled)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .poracodeContentCardBackground(enabled: !embedded)
    }
  }
}
