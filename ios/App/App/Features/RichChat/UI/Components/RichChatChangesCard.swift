import SwiftUI

/// Standalone right-panel Changes presentation mirroring Desktop's `ThreadChangesDock`.
struct RichChatChangesPresentation: Equatable {
  let projectName: String?
  let totalInsertions: Int
  let totalDeletions: Int
  let linkedPullRequests: [RemoteThreadPullRequestLink]

  var hasLocalChanges: Bool { totalInsertions > 0 || totalDeletions > 0 }
  var isVisible: Bool { hasLocalChanges || !linkedPullRequests.isEmpty }

  init(
    thread: RemoteThread?,
    project: RemoteProject?,
    gitSummary: GitThreadSummary?
  ) {
    let trimmedName = project?.name.trimmingCharacters(in: .whitespacesAndNewlines)
    self.projectName = trimmedName?.isEmpty == false ? trimmedName : nil
    self.totalInsertions = gitSummary?.totalInsertions ?? 0
    self.totalDeletions = gitSummary?.totalDeletions ?? 0
    self.linkedPullRequests = thread?.pullRequests ?? gitSummary?.pullRequests ?? []
  }
}

struct RichChatChangesHeaderSummary: View {
  let presentation: RichChatChangesPresentation

  var body: some View {
    if presentation.hasLocalChanges {
      HStack(spacing: 4) {
        Text("+\(presentation.totalInsertions)")
          .font(.caption2.monospacedDigit())
          .foregroundStyle(.green)
        Text("−\(presentation.totalDeletions)")
          .font(.caption2.monospacedDigit())
          .foregroundStyle(.red)
      }
    } else if !presentation.linkedPullRequests.isEmpty {
      Text(presentation.linkedPullRequests.count.formatted())
        .font(.caption.monospacedDigit())
        .foregroundStyle(.secondary)
    }
  }
}

struct RichChatChangesCard: View {
  let presentation: RichChatChangesPresentation
  @Environment(\.openURL) private var openURL

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if presentation.projectName != nil || presentation.hasLocalChanges {
        HStack(spacing: 8) {
          Image(systemName: "arrow.triangle.branch")
            .font(.caption)
            .foregroundStyle(.secondary)
            .accessibilityHidden(true)
          Text(presentation.projectName ?? ToolPresentationStrings.label("changes"))
            .font(.caption.weight(.medium))
            .foregroundStyle(.primary)
            .lineLimit(1)
            .truncationMode(.tail)
          Spacer(minLength: 4)
          if presentation.hasLocalChanges {
            HStack(spacing: 4) {
              Text("+\(presentation.totalInsertions)")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.green)
              Text("−\(presentation.totalDeletions)")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.red)
            }
          }
        }
        .padding(.vertical, 4)
      }

      if !presentation.linkedPullRequests.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(presentation.linkedPullRequests) { link in
            pullRequestRow(link)
          }
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder
  private func pullRequestRow(_ link: RemoteThreadPullRequestLink) -> some View {
    let isQueued = link.isInMergeQueue == true
      && (link.state ?? "open").lowercased() == "open"
      && link.isDraft != true
    let lowerState = (link.state ?? "open").lowercased()
    let tint: Color = {
      if isQueued { return .orange }
      if lowerState == "merged" { return .purple }
      if lowerState == "closed" { return .red }
      if link.isDraft == true || lowerState == "draft" { return .secondary }
      return .green
    }()
    let symbolName: String = {
      if isQueued { return "clock" }
      if lowerState == "merged" { return "arrow.triangle.merge" }
      if lowerState == "closed" { return "xmark.circle" }
      return "arrow.triangle.pull"
    }()
    let queuePosition = link.mergeQueue?.position.flatMap { $0 > 0 ? $0 : nil }
    let showDiff = lowerState != "merged" && (link.additions != nil || link.deletions != nil)
    Button {
      if let url = URL(string: link.url) {
        openURL(url)
      }
    } label: {
      HStack(alignment: .top, spacing: 8) {
        Image(systemName: symbolName)
          .font(.caption)
          .foregroundStyle(tint)
          .padding(.top, 2)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(link.title.flatMap { $0.isEmpty ? nil : $0 } ?? "#\(link.number)")
            .font(.caption.weight(.medium))
            .foregroundStyle(.primary)
            .lineLimit(1)
            .truncationMode(.tail)
          HStack(spacing: 6) {
            Text("#\(link.number)")
              .font(.caption2.monospacedDigit())
              .foregroundStyle(.secondary)
            if isQueued {
              Text(queuePosition.map(GitSummaryStrings.queuedPosition) ?? GitSummaryStrings.queued)
                .font(.caption2.weight(.medium))
                .foregroundStyle(.orange)
                .lineLimit(1)
            }
            if let stack = link.stack, stack.size > 1 {
              Text(PullRequestsStrings.stackPill(position: Int64(stack.position), size: Int64(stack.size)))
                .font(.caption2.monospaced())
                .foregroundStyle(.secondary)
                .padding(.horizontal, 4)
                .padding(.vertical, 1)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 4))
                .overlay(
                  RoundedRectangle(cornerRadius: 4)
                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                )
                .lineLimit(1)
            }
            if showDiff {
              HStack(spacing: 3) {
                Text("+\(link.additions ?? 0)")
                  .font(.caption2.monospacedDigit())
                  .foregroundStyle(.green)
                Text("−\(link.deletions ?? 0)")
                  .font(.caption2.monospacedDigit())
                  .foregroundStyle(.red)
              }
            }
          }
        }
        Spacer(minLength: 0)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}
