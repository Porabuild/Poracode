import SwiftUI

enum RichChatPullRequestAction: Equatable, Sendable {
  case markReady
  case updateBranch
  case close
  case reopen

  static func availableActions(
    for link: RemoteThreadPullRequestLink,
    projectID: String?
  ) -> [RichChatPullRequestAction] {
    guard let projectID, link.projectId == projectID else { return [] }
    let lowerState = (link.state ?? "open").lowercased()
    let isClosed = lowerState == "closed"
    let isMerged = lowerState == "merged"
    let isDraft = !isClosed && !isMerged && (link.isDraft == true || lowerState == "draft")
    let isOpen = lowerState == "open" && !isDraft
    let isQueued = link.isInMergeQueue == true && isOpen
    let isBehind = isOpen && !isQueued && link.mergeStateStatus?.uppercased() == "BEHIND"
    var actions: [RichChatPullRequestAction] = []
    if isDraft { actions.append(.markReady) }
    if isBehind { actions.append(.updateBranch) }
    if isOpen || isDraft { actions.append(.close) }
    if isClosed { actions.append(.reopen) }
    return actions
  }
}

/// Standalone right-panel Changes presentation mirroring Desktop's `ThreadChangesDock`.
struct RichChatChangesPresentation: Equatable {
  let projectID: String?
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
    self.projectID = project?.id ?? thread?.projectId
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
  private static let collapsedPullRequestLimit = 4

  let presentation: RichChatChangesPresentation
  var onPullRequestAction: (@MainActor (RemoteThreadPullRequestLink, RichChatPullRequestAction) async -> GitHubOperationsFailure?)? = nil
  var onUnlinkPullRequest: (@MainActor (RemoteThreadPullRequestLink) async -> Void)? = nil
  @Environment(\.openURL) private var openURL
  @State private var pendingPullRequests: Set<String> = []
  @State private var actionFailure: GitHubOperationsFailure?
  @State private var showAllPullRequests = false

  private var showRepositoryLabels: Bool {
    Set(
      presentation.linkedPullRequests
        .map { $0.repository.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        .filter { !$0.isEmpty }
    ).count > 1
  }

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
        let total = presentation.linkedPullRequests.count
        let hasOverflow = total > Self.collapsedPullRequestLimit
        let visible = showAllPullRequests || !hasOverflow
          ? presentation.linkedPullRequests
          : Array(presentation.linkedPullRequests.prefix(Self.collapsedPullRequestLimit))
        VStack(alignment: .leading, spacing: 6) {
          ForEach(visible) { link in
            pullRequestRow(link)
          }
          if hasOverflow {
            Button {
              showAllPullRequests.toggle()
            } label: {
              Text(
                showAllPullRequests
                  ? RichChatStrings.showFewer
                  : RichChatStrings.showMoreFiles(total - Self.collapsedPullRequestLimit)
              )
              .font(.caption2.weight(.medium))
              .foregroundStyle(.secondary)
              .padding(.vertical, 2)
            }
            .buttonStyle(.plain)
          }
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .alert(
      GitHubOperationsStrings.pullRequests,
      isPresented: Binding(
        get: { actionFailure != nil },
        set: { if !$0 { actionFailure = nil } }
      ),
      presenting: actionFailure
    ) { _ in
      Button(GitHubOperationsStrings.cancel, role: .cancel) { actionFailure = nil }
    } message: { failure in
      Text(GitHubOperationsStrings.failure(failure))
    }
  }

  @ViewBuilder
  private func pullRequestRow(_ link: RemoteThreadPullRequestLink) -> some View {
    let lowerState = (link.state ?? "open").lowercased()
    let isClosed = lowerState == "closed"
    let isMerged = lowerState == "merged"
    let isDraft = !isClosed && !isMerged && (link.isDraft == true || lowerState == "draft")
    let isQueued = link.isInMergeQueue == true && lowerState == "open" && !isDraft
    let isPending = pendingPullRequests.contains(link.id)
    let tint: Color = {
      if isQueued { return .orange }
      if isMerged { return .purple }
      if isClosed { return .red }
      if isDraft { return .secondary }
      return .green
    }()
    let symbolName: String = {
      if isQueued { return "clock" }
      if isMerged { return "arrow.triangle.merge" }
      if isClosed { return "xmark.circle" }
      return "arrow.triangle.pull"
    }()
    let queuePosition = link.mergeQueue?.position.flatMap { $0 > 0 ? $0 : nil }
    let showDiff = !isMerged && (link.additions != nil || link.deletions != nil)
    let actions = onPullRequestAction == nil
      ? []
      : RichChatPullRequestAction.availableActions(for: link, projectID: presentation.projectID)
    let hasRowMenu = !actions.isEmpty || onUnlinkPullRequest != nil
    HStack(alignment: .center, spacing: 4) {
      Button {
        if let url = URL(string: link.url) {
          openURL(url)
        }
      } label: {
        HStack(alignment: .top, spacing: 8) {
          if isPending {
            ProgressView()
              .controlSize(.mini)
              .padding(.top, 2)
          } else {
            Image(systemName: symbolName)
              .font(.caption)
              .foregroundStyle(tint)
              .padding(.top, 2)
              .accessibilityHidden(true)
          }
          VStack(alignment: .leading, spacing: 2) {
            Text(link.title.flatMap { $0.isEmpty ? nil : $0 } ?? "#\(link.number)")
              .font(.caption.weight(.medium))
              .foregroundStyle(.primary)
              .lineLimit(1)
              .truncationMode(.tail)
            HStack(spacing: 6) {
              if showRepositoryLabels, !link.repository.isEmpty {
                Text(link.repository)
                  .font(.caption2)
                  .foregroundStyle(.tertiary)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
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

      if hasRowMenu {
        Menu {
          pullRequestMenuItems(for: link, actions: actions, isPending: isPending)
        } label: {
          Image(systemName: "ellipsis")
            .font(.caption)
            .foregroundStyle(.secondary)
            .frame(width: 24, height: 24)
            .contentShape(Rectangle())
        }
        .disabled(isPending)
        .accessibilityLabel(GitHubOperationsStrings.pullRequests)
      }
    }
    .contextMenu {
      pullRequestMenuItems(for: link, actions: actions, isPending: isPending)
    }
  }

  @ViewBuilder
  private func pullRequestMenuItems(
    for link: RemoteThreadPullRequestLink,
    actions: [RichChatPullRequestAction],
    isPending: Bool
  ) -> some View {
    ForEach(actions, id: \.self) { action in
      Button(role: action == .close ? .destructive : nil) {
        guard !pendingPullRequests.contains(link.id) else { return }
        pendingPullRequests.insert(link.id)
        Task {
          defer { pendingPullRequests.remove(link.id) }
          if let failure = await onPullRequestAction?(link, action) {
            actionFailure = failure
          }
        }
      } label: {
        switch action {
        case .markReady:
          Label(GitHubOperationsStrings.action(.ghMarkPrReady), systemImage: "checkmark.seal")
        case .updateBranch:
          Label(GitHubOperationsStrings.action(.ghUpdatePrBranch), systemImage: "arrow.triangle.2.circlepath")
        case .close:
          Label(GitHubOperationsStrings.action(.ghClosePr), systemImage: "xmark.circle")
        case .reopen:
          Label(GitHubOperationsStrings.action(.ghReopenPr), systemImage: "arrow.uturn.backward.circle")
        }
      }
      .disabled(isPending)
    }
    if let url = URL(string: link.url) {
      if !actions.isEmpty { Divider() }
      Button {
        openURL(url)
      } label: {
        Label(PullRequestsStrings.openExternally, systemImage: "safari")
      }
    }
    if let onUnlinkPullRequest {
      Divider()
      Button(role: .destructive) {
        Task { await onUnlinkPullRequest(link) }
      } label: {
        Label(PullRequestsStrings.unlinkFromThread, systemImage: "link.badge.minus")
      }
    }
  }
}
