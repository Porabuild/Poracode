import SwiftUI

struct HomeThreadListView<Footer: View>: View {
  let entries: [HomeThreadListEntry]
  let completedEntries: [HomeThreadListEntry]
  let completedCount: Int
  @Binding var isCompletedSectionExpanded: Bool
  let openingThreadID: String?
  var selectedThreadID: String? = nil
  var selectedConnectionID: ClientConnectionID? = nil
  var listBackground: Color? = nil
  let gitSummary: (UnifiedThreadListItem) -> GitThreadSummary?
  let agentLabel: (UnifiedThreadListItem) -> String?
  let hostIsOnline: (ClientConnectionID) -> Bool
  let open: (UnifiedThreadListItem) -> Void
  let openProject: (UnifiedThreadListItem) -> Void
  let lifecycle: HomeThreadLifecycleCoordinator
  let drafts: RichChatComposerDraftStore
  var hasBackgroundActivity: (UnifiedThreadListItem) -> Bool = { _ in false }
  @ViewBuilder let footer: () -> Footer

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.poracodeTheme) private var theme
  @State private var expandedGroups = Set<String>()

  var body: some View {
    ScrollView {
      LazyVStack(spacing: 7) {
        threadRows(entries, gapBefore: HomeThreadListPresentation.pinnedGapEntryID(in: entries))
        if completedCount > 0 {
          DisclosureGroup(isExpanded: $isCompletedSectionExpanded) {
            threadRows(completedEntries)
              .padding(.top, 6)
          } label: {
            HStack {
              Text(HomeStrings.doneThreads)
                .font(.subheadline.weight(.semibold))
              Text(completedCount, format: .number)
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("native-e2e.home.done-section")
          }
          .tint(.secondary)
        }
        footer()
      }
      .padding(.horizontal, 12)
      .padding(.top, 8)
      .padding(.bottom, 12)
    }
    .background(listBackground ?? palette.background)
  }

  private func threadRows(_ entries: [HomeThreadListEntry], gapBefore gapEntryID: String? = nil) -> some View {
    ForEach(entries) { entry in
      Group {
        switch entry {
        case .thread(let item): threadButton(item, grouped: false)
        case .worktree(let group): worktreeSection(group)
        case .conversation(let group): conversationSection(group)
        }
      }
      .padding(.top, entry.id == gapEntryID ? 16 : 0)
    }
  }

  private func conversationSection(_ group: HomeConversationThreadGroup) -> some View {
    let collapsed = !expandedGroups.contains(group.id)
    return VStack(spacing: 0) {
      HomeThreadGroupHeader(
        title: group.groupName,
        count: group.threads.count,
        project: group.project.name,
        host: group.hostName,
        online: hostIsOnline(group.connectionID),
        updatedAt: group.updatedAt,
        surface: palette.contentSurface,
        accessibilityLabel:
          "\(group.groupName), \(HomeStrings.threadCount(group.threads.count))",
        toggle: { toggleGroup(group.id, collapsed: collapsed) }
      ) {
        Image(systemName: "square.stack.3d.up.fill")
          .font(.system(size: HomeThreadRowMetrics.worktreeIconSize, weight: .semibold))
          .foregroundStyle(collapsed ? .secondary : .primary)
      }
      .poracodeRowActions { projectAction(group.threads.first) }

      if !collapsed {
        groupedThreads(group.threads)
      }
    }
  }

  private func worktreeSection(_ group: HomeWorktreeThreadGroup) -> some View {
    let collapsed = !expandedGroups.contains(group.id)
    return VStack(spacing: 0) {
      HomeThreadGroupHeader(
        title: group.worktreeBranch,
        count: nil,
        project: group.project.name,
        host: group.hostName,
        online: hostIsOnline(group.connectionID),
        updatedAt: group.updatedAt,
        surface: palette.contentSurface,
        accessibilityLabel: HomeStrings.worktreeAccessibility(
          group.worktreeBranch,
          group.threads.count
        ),
        toggle: { toggleGroup(group.id, collapsed: collapsed) }
      ) {
        Image("HomeWorktree")
          .resizable()
          .renderingMode(.template)
          .scaledToFit()
          .foregroundStyle(worktreeIconColor(group, collapsed: collapsed))
      }
      .poracodeRowActions { projectAction(group.threads.first) }

      if !collapsed {
        groupedThreads(group.threads)
      }
    }
  }

  @ViewBuilder
  private func projectAction(_ item: UnifiedThreadListItem?) -> some View {
    if let item {
      Button(HomeStrings.project, systemImage: "folder") {
        openProject(item)
      }
    }
  }

  private func groupedThreads(_ threads: [UnifiedThreadListItem]) -> some View {
    VStack(spacing: 5) {
      ForEach(threads) { item in
        threadButton(item, grouped: true)
          .padding(.leading, HomeThreadRowMetrics.groupedRowInset)
      }
    }
    .padding(.top, 5)
    .overlay(alignment: .leading) {
      HomeWorktreeRail()
        .frame(width: 1)
        .padding(.leading, HomeThreadRowMetrics.groupRailInset)
    }
    .transition(.opacity.combined(with: .move(edge: .top)))
  }

  private func threadButton(_ item: UnifiedThreadListItem, grouped: Bool) -> some View {
    let isSelected = selectedThreadID == item.id
    return Button {
      open(item)
    } label: {
      PoracodeThreadRow(
        thread: item.thread,
        projectName: grouped ? nil : item.project.name,
        hostName: grouped ? nil : item.hostName,
        hostIsOnline: grouped ? nil : hostIsOnline(item.connectionID),
        gitSummary: grouped ? nil : gitSummary(item),
        agentLabel: grouped ? nil : agentLabel(item),
        hasDraft: hasDraft(item),
        showsRelativeTime: true,
        isOpening: openingThreadID == item.id,
        showsGitBranch: item.thread.worktreePath?.isEmpty == false,
        hasBackgroundActivity: hasBackgroundActivity(item),
        connectionID: item.connectionID
      )
      .padding(.horizontal, HomeThreadRowMetrics.horizontalInset)
    }
    .buttonStyle(HomeThreadButtonStyle(surface: palette.contentSurface, isSelected: isSelected,
      selectedFill: palette.sidebarRowActiveHex.map { Color(poracodeHex: $0) }))
    .contextMenu {
      threadRowMenuActions(item)
    }
    .accessibilityActions {
      threadRowMenuActions(item)
    }
    // Keep the selected host's legacy fixture marker; other hosts must use
    // their full identity so colliding remote ids remain unambiguous.
    .accessibilityIdentifier("native-e2e.thread.\(item.connectionID == selectedConnectionID ? item.thread.id : item.id)")
    .accessibilityLabel(threadAccessibility(item))
    .accessibilityValue(ThreadLifecycleStrings.status(ThreadStatusPresentation.resolvedStatus(
      status: item.thread.status, attention: item.thread.attention, hasBackgroundActivity: hasBackgroundActivity(item)),
      hasSessionRef: item.thread.sessionRef != nil))
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }

  @ViewBuilder
  private func threadRowMenuActions(_ item: UnifiedThreadListItem) -> some View {
    Button(RichChatStrings.closeThread, systemImage: "xmark.circle") {
      lifecycle.requestClose(item)
    }
    .disabled(!lifecycle.canClose(item))
    ThreadLifecycleActionsContent(
      thread: item.thread,
      enabled: lifecycle.canOperate(item),
      isBusy: lifecycle.controller.isBusy,
      perform: { lifecycle.perform($0, on: item) }
    )
    Divider()
    Button(HomeStrings.project, systemImage: "folder") {
      openProject(item)
    }
  }

  private func threadAccessibility(_ item: UnifiedThreadListItem) -> String {
    var values = [
      item.thread.title,
      item.project.name,
      HomeDeviceName.display(item.hostName),
    ]
    if item.thread.isStarred { values.append(HomeStrings.starred) }
    if item.thread.isDone { values.append(HomeStrings.doneThreads) }
    if hasDraft(item) { values.append(HomeStrings.unsentDraft) }
    let git = ThreadGitSummaryPresentation(summary: gitSummary(item))
    if let changes = git.changes { values.append(changes) }
    if let divergence = git.divergence { values.append(divergence) }
    if let fetchProblem = git.fetchProblemLabel { values.append(fetchProblem) }
    if let pullRequest = git.pullRequestLabel, let state = git.pullRequestState {
      values.append("\(pullRequest), \(GitSummaryStrings.state(state))")
    }
    return values.joined(separator: ", ")
  }

  private func hasDraft(_ item: UnifiedThreadListItem) -> Bool {
    drafts.hasDraft(
      for: RichChatComposerDraftKey(
        connectionID: item.connectionID,
        threadID: item.thread.id
      )
    )
  }

  private func worktreeIconColor(_ group: HomeWorktreeThreadGroup, collapsed: Bool) -> Color {
    guard collapsed else { return .primary }
    switch group.collapsedStatusTone(hasBackgroundActivity: hasBackgroundActivity) {
    case .finished: return .indigo
    case .working: return .green
    case nil: return .secondary
    }
  }

  private var palette: PoracodeThemeVariant {
    theme.variant(for: colorScheme)
  }

  private func toggleGroup(_ id: String, collapsed: Bool) {
    withAnimation(.snappy(duration: 0.22)) {
      if collapsed {
        expandedGroups.insert(id)
      } else {
        expandedGroups.remove(id)
      }
    }
  }
}
