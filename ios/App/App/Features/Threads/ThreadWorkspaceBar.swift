import SwiftUI

/// Native compact counterpart to the PWA thread workspace bar. It stays
/// read-only and consumes the host-published summary, so opening a thread never
/// starts an extra Git command or presents stale locally-derived state.
struct ThreadWorkspaceBar: View {
  @Environment(\.openURL) private var openURL
  @Bindable var session: AppSession
  let thread: RemoteThread
  let project: RemoteProject
  let workspaceLocation: ProjectLocation
  let summary: GitThreadSummary?
  @State private var showingLinkedPrs = false
  @State private var unlinkError: String?

  var body: some View {
    HStack(spacing: 0) {
      NavigationLink {
        ThreadDetailDestinationView(
          session: session,
          thread: thread,
          project: project,
          workspaceLocation: workspaceLocation,
          destination: destination
        )
      } label: {
        HStack(spacing: 10) {
          Image(systemName: isRepository ? "arrow.triangle.branch" : "folder")
            .foregroundStyle(.secondary)
            .frame(width: 20)

          HStack(spacing: 5) {
            Text(project.name)
              .fontWeight(.semibold)
              .lineLimit(1)
            if let branchLabel {
              Text("/")
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
              Text(branchLabel)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
          }
          .font(.caption)

          Spacer(minLength: 4)

          if let summary, summary.isRepo {
            HStack(spacing: 7) {
              if summary.ahead > 0 {
                Text("↑\(summary.ahead)")
                  .foregroundStyle(.secondary)
              }
              if summary.behind > 0 {
                Text("↓\(summary.behind)")
                  .foregroundStyle(.secondary)
              }
              if summary.totalInsertions > 0 {
                Text("+\(summary.totalInsertions)")
                  .foregroundStyle(.green)
              }
              if summary.totalDeletions > 0 {
                Text("−\(summary.totalDeletions)")
                  .foregroundStyle(.red)
              }
              if linkedPullRequests.count <= 1, let pullRequest = visiblePullRequest(summary) {
                let isQueued = pullRequest.isInMergeQueue == true && pullRequest.state == .open
                Label {
                  Text(
                    isQueued
                      ? "#\(pullRequest.number) · \(GitSummaryStrings.queued)"
                      : "#\(pullRequest.number)"
                  )
                } icon: {
                  Image(systemName: isQueued ? "clock" : "arrow.triangle.pull")
                }
                .foregroundStyle(isQueued ? Color.orange : pullRequestColor(pullRequest.state))
                .accessibilityLabel(
                  "\(GitSummaryStrings.pullRequest(pullRequest.number)), \(isQueued ? GitSummaryStrings.queued : GitSummaryStrings.state(pullRequest.state))"
                )
              }
            }
            .font(.caption2.monospacedDigit().weight(.medium))
          }

          Image(systemName: "chevron.right")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(.tertiary)
        }
        .foregroundStyle(.primary)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityElement(children: .combine)

      if linkedPullRequests.count > 1 {
        let hasQueued = linkedPullRequests.contains {
          $0.isInMergeQueue == true && $0.state == "open" && $0.isDraft != true
        }
        Button {
          showingLinkedPrs = true
        } label: {
          HStack(spacing: 3) {
            Image(systemName: hasQueued ? "clock" : "arrow.triangle.pull")
            Text("\(linkedPullRequests.count)")
              .monospacedDigit()
          }
          .font(.caption2.weight(.semibold))
          .foregroundStyle(hasQueued ? Color.orange : Color.green)
          .padding(.horizontal, 8)
          .padding(.vertical, 6)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(GitSummaryStrings.linkedPullRequests(linkedPullRequests.count))
      }
    }
    .background(.thinMaterial)
    .sheet(isPresented: $showingLinkedPrs) {
      NavigationStack {
        List {
          if let unlinkError {
            Section {
              PoracodeNoticeBanner(
                message: unlinkError,
                tone: .error,
                onDismiss: { self.unlinkError = nil }
              )
              .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
              .listRowBackground(Color.clear)
            }
          }
          ForEach(linkedPullRequests) { link in
            HStack(spacing: 10) {
              let isQueued = link.isInMergeQueue == true && (link.state ?? "open") == "open" && link.isDraft != true
              Image(systemName: isQueued ? "clock" : "arrow.triangle.pull")
                .foregroundStyle(isQueued ? Color.orange : linkColor(link.state))
              Button {
                if let url = URL(string: link.url) {
                  openURL(url)
                }
              } label: {
                VStack(alignment: .leading, spacing: 2) {
                  Text(link.title ?? "#\(link.number)")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                  HStack(spacing: 6) {
                    Text("\(link.repository) #\(link.number)")
                    if let additions = link.additions, let deletions = link.deletions {
                      Text("+\(additions)").foregroundStyle(.green)
                      Text("−\(deletions)").foregroundStyle(.red)
                    }
                  }
                  .font(.caption.monospacedDigit())
                  .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
              Button(role: .destructive) {
                Task { await unlink(link) }
              } label: {
                Label(PullRequestsStrings.unlinkFromThread, systemImage: "link.badge.minus")
              }
            }
            .contextMenu {
              Button(role: .destructive) {
                Task { await unlink(link) }
              } label: {
                Label(PullRequestsStrings.unlinkFromThread, systemImage: "link.badge.minus")
              }
            }
            .accessibilityActions {
              Button(PullRequestsStrings.unlinkFromThread) {
                Task { await unlink(link) }
              }
            }
          }
        }
        .poracodeGroupedListTheme()
        .navigationTitle(PullRequestsStrings.linkedPullRequests)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            PoracodeToolbarIconButton(
              title: GitHubOperationsStrings.cancel,
              systemImage: "xmark",
              color: .primary
            ) { showingLinkedPrs = false }
          }
        }
      }
      .tint(Color.primary)
    }
  }

  private var linkedPullRequests: [RemoteThreadPullRequestLink] {
    thread.pullRequests ?? summary?.pullRequests ?? []
  }

  private var isRepository: Bool { summary?.isRepo == true }

  private var destination: ThreadDetailDestination {
    isRepository ? .git : .files
  }

  private var branchLabel: String? {
    guard let summary, summary.isRepo else { return nil }
    return summary.branch.isEmpty ? ProjectWorkspaceStrings.git : summary.branch
  }

  private func visiblePullRequest(
    _ summary: GitThreadSummary
  ) -> GitThreadSummary.PullRequest? {
    guard let pullRequest = summary.pullRequest, pullRequest.state != .closed else { return nil }
    return pullRequest
  }

  private func pullRequestColor(_ state: GitThreadSummary.PullRequest.State) -> Color {
    switch state {
    case .open: return .green
    case .draft: return .secondary
    case .merged: return .purple
    case .closed: return .red
    }
  }

  private func linkColor(_ state: String?) -> Color {
    switch state {
    case "merged": return .purple
    case "closed": return .red
    case "draft": return .secondary
    default: return .green
    }
  }

  private func unlink(_ link: RemoteThreadPullRequestLink) async {
    guard let target = session.threadLifecycleTarget(threadID: thread.id) else { return }
    unlinkError = nil
    let controller = session.makeThreadLifecycleController()
    controller.activate(target)
    await controller.unlinkPullRequest(
      projectID: link.projectId,
      repository: link.repository,
      prNumber: link.number,
      target: target
    )
    if case .failed(_, let failure) = controller.lastOutcome {
      unlinkError = ThreadLifecycleStrings.failureMessage(failure)
    }
  }
}
