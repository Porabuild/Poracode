import SwiftUI

/// Right-hand workspace home shown in split layouts before a thread or project
/// is selected, scaling from a clean compact empty card up to a touch-first
/// Desktop-aligned Projects + Recent Threads overview on iPad and unfolded Duo.
struct HomeSplitDetailEmptyView: View {
  let canStartTask: Bool
  let isCompactHeight: Bool
  let workspace: HomeWorkspace?
  var workspaces: [HomeWorkspace] = []
  var workspaceForProject: (HomeProjectFilterOption) -> String? = { _ in nil }
  let projects: [HomeProjectFilterOption]
  let recentThreads: [UnifiedThreadListItem]
  let gitSummary: (UnifiedThreadListItem) -> GitThreadSummary?
  let agentLabel: (UnifiedThreadListItem) -> String?
  let isOnline: (ClientConnectionID) -> Bool
  let hasDraft: (UnifiedThreadListItem) -> Bool
  let startNewTask: () -> Void
  let startTaskInProject: (HomeProjectFilterOption) -> Void
  let openProject: (HomeProjectFilterOption) -> Void
  let openThread: (UnifiedThreadListItem) -> Void
  var lifecycle: HomeThreadLifecycleCoordinator? = nil
  var hasBackgroundActivity: (UnifiedThreadListItem) -> Bool = { _ in false }

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.poracodeTheme) private var theme
  @Environment(\.poracodeColorfulProjectBadges) private var colorfulProjectBadges
  @State private var filteredProjectID: String?

  private var palette: PoracodeThemeVariant {
    theme.variant(for: colorScheme)
  }

  private var selectedProjectFilter: HomeProjectFilterOption? {
    guard let filteredProjectID else { return nil }
    return projects.first { $0.id == filteredProjectID }
  }

  private var displayedRecentThreads: [UnifiedThreadListItem] {
    guard let selected = selectedProjectFilter else { return recentThreads }
    return recentThreads.filter {
      $0.connectionID == selected.connectionID && $0.project.id == selected.project.id
    }
  }

  private struct ProjectGroup: Identifiable {
    let id: String
    let title: String?
    let systemImage: String?
    let options: [HomeProjectFilterOption]
  }

  private var projectGroups: [ProjectGroup] {
    guard workspace == nil, workspaces.count > 1 else {
      return [ProjectGroup(id: "all", title: nil, systemImage: nil, options: Array(projects.prefix(12)))]
    }
    var byWorkspace: [String: [HomeProjectFilterOption]] = [:]
    var unfiled: [HomeProjectFilterOption] = []
    for option in projects {
      if let wsID = workspaceForProject(option), workspaces.contains(where: { $0.id == wsID }) {
        byWorkspace[wsID, default: []].append(option)
      } else {
        unfiled.append(option)
      }
    }
    var groups: [ProjectGroup] = workspaces.compactMap { ws in
      guard let items = byWorkspace[ws.id], !items.isEmpty else { return nil }
      return ProjectGroup(id: ws.id, title: ws.name, systemImage: ws.systemImage, options: items)
    }
    if !unfiled.isEmpty {
      groups.append(ProjectGroup(id: "unfiled", title: HomeStrings.unfiled, systemImage: "square.grid.2x2", options: unfiled))
    }
    return groups.isEmpty
      ? [ProjectGroup(id: "all", title: nil, systemImage: nil, options: Array(projects.prefix(12)))]
      : groups
  }

  var body: some View {
    GeometryReader { proxy in
      ScrollView {
        if !isCompactHeight && proxy.size.width >= 560 && (!projects.isEmpty || !recentThreads.isEmpty) {
          workspaceHome(width: proxy.size.width)
            .frame(maxWidth: .infinity, minHeight: proxy.size.height, alignment: .top)
        } else {
          compactEmptyCard
            .padding(24)
            .frame(maxWidth: .infinity)
            .frame(minHeight: proxy.size.height)
        }
      }
      .scrollBounceBehavior(.basedOnSize)
    }
    .poracodeThemeBackground(palette.background)
    .onChange(of: projects.map(\.id)) { _, ids in
      if let filteredProjectID, !ids.contains(filteredProjectID) {
        self.filteredProjectID = nil
      }
    }
  }

  private var compactEmptyCard: some View {
    VStack(spacing: 14) {
      Image(systemName: "bubble.left.and.bubble.right")
        .font(.system(size: 32, weight: .regular))
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)

      VStack(spacing: 6) {
        Text(HomeStrings.splitEmptyTitle)
          .font(.title3.weight(.semibold))
          .foregroundStyle(.primary)
          .multilineTextAlignment(.center)
        Text(HomeStrings.splitEmptyDescription)
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
          .frame(maxWidth: 320)
      }

      newTaskButton
        .padding(.top, 4)
    }
  }

  private func workspaceHome(width: CGFloat) -> some View {
    let usesTwoColumns = width >= 760 && !projects.isEmpty && !recentThreads.isEmpty
    return VStack(alignment: .leading, spacing: 20) {
      HStack(alignment: .center, spacing: 12) {
        Text(workspace?.name ?? HomeStrings.unfiled)
          .font(.title2.weight(.semibold))
          .foregroundStyle(.primary)
        Spacer(minLength: 12)
        newTaskButton
      }

      if usesTwoColumns {
        HStack(alignment: .top, spacing: 20) {
          projectsSection
            .frame(maxWidth: .infinity, alignment: .topLeading)
          recentThreadsSection
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
      } else {
        if !projects.isEmpty {
          projectsSection
        }
        if !recentThreads.isEmpty {
          recentThreadsSection
        }
      }
    }
    .frame(maxWidth: 900, alignment: .leading)
    .padding(.horizontal, 28)
    .padding(.vertical, 24)
    .frame(maxWidth: .infinity, alignment: .center)
  }

  private var newTaskButton: some View {
    Button(action: startNewTask) {
      Label(HomeStrings.newThread, systemImage: "square.and.pencil")
        .font(.subheadline.weight(.semibold))
        .padding(.horizontal, 6)
        .frame(minHeight: 34)
    }
    .poracodeGlassButtonStyle()
    .controlSize(.large)
    .disabled(!canStartTask)
    .opacity(canStartTask ? 1 : 0.45)
    .accessibilityLabel(HomeStrings.newThread)
    .accessibilityIdentifier("native-e2e.split-empty-new-task")
  }

  private var projectsSection: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(ProjectManagementStrings.title)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(.secondary)
        .padding(.horizontal, 4)

      ForEach(projectGroups) { group in
        VStack(alignment: .leading, spacing: 6) {
          if let title = group.title {
            HStack(spacing: 6) {
              if let systemImage = group.systemImage {
                Image(systemName: systemImage)
                  .font(.caption2)
                  .foregroundStyle(.secondary)
                  .accessibilityHidden(true)
              }
              Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 4)
          }

          VStack(spacing: 6) {
            ForEach(group.options) { option in
              projectRow(option)
            }
          }
        }
      }
    }
  }

  private func projectRow(_ option: HomeProjectFilterOption) -> some View {
    let isFiltered = filteredProjectID == option.id
    return HStack(spacing: 10) {
      Button {
        withAnimation(.snappy(duration: 0.18)) {
          filteredProjectID = isFiltered ? nil : option.id
        }
      } label: {
        HStack(spacing: 10) {
          Image(systemName: "folder")
            .font(.subheadline)
            .foregroundStyle(
              HomeProjectBadgeColor.tint(
                for: option.project.id,
                enabled: colorfulProjectBadges,
                colorScheme: colorScheme
              )
            )
            .frame(width: 24)
          VStack(alignment: .leading, spacing: 2) {
            Text(option.project.name)
              .font(.subheadline.weight(.medium))
              .foregroundStyle(.primary)
              .lineLimit(1)
            Text(HomeStrings.threadCount(option.threadCount))
              .font(.caption2)
              .foregroundStyle(.secondary)
              .lineLimit(1)
          }
          Spacer(minLength: 4)
        }
        .frame(minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityAddTraits(isFiltered ? .isSelected : [])
      .accessibilityIdentifier("native-e2e.home-project.\(option.id)")

      Button {
        startTaskInProject(option)
      } label: {
        Image(systemName: "plus")
          .font(.caption.weight(.semibold))
          .foregroundStyle(.secondary)
          .frame(width: 34, height: 34)
          .background(palette.background.opacity(0.65), in: Circle())
          .frame(width: 44, height: 44)
          .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .disabled(!canStartTask)
      .opacity(canStartTask ? 1 : 0.4)
      .accessibilityLabel(HomeStrings.newThreadInProject(option.project.name))
    }
    .padding(.leading, 12)
    .padding(.trailing, 6)
    .padding(.vertical, 4)
    .background(palette.contentSurface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(isFiltered ? Color.primary.opacity(0.45) : palette.border.opacity(0.35), lineWidth: isFiltered ? 1.25 : 0.75)
    )
    .poracodeRowActions {
      Button(HomeStrings.project, systemImage: "folder") {
        openProject(option)
      }
      Button(HomeStrings.newThread, systemImage: "square.and.pencil") {
        startTaskInProject(option)
      }
      .disabled(!canStartTask)
    }
  }

  private var recentThreadsSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Text(HomeStrings.recentThreads)
          .font(.footnote.weight(.semibold))
          .foregroundStyle(.secondary)
        if let selectedProjectFilter {
          Button {
            withAnimation(.snappy(duration: 0.18)) {
              filteredProjectID = nil
            }
          } label: {
            HStack(spacing: 4) {
              Text(selectedProjectFilter.project.name)
                .lineLimit(1)
              Image(systemName: "xmark")
                .font(.caption2.weight(.semibold))
            }
            .font(.caption2.weight(.medium))
            .foregroundStyle(.primary)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Color.primary.opacity(0.08), in: Capsule())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(HomeStrings.allProjects)
          .accessibilityIdentifier("native-e2e.home-overview.clear-project-filter")
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 4)

      if displayedRecentThreads.isEmpty {
        Text(HomeStrings.noMatchingThreads)
          .font(.footnote)
          .foregroundStyle(.secondary)
          .padding(.horizontal, 4)
          .padding(.vertical, 12)
      } else {
        VStack(spacing: 6) {
          ForEach(displayedRecentThreads.prefix(8)) { item in
            recentThreadRow(item)
          }
        }
      }
    }
  }

  private func recentThreadRow(_ item: UnifiedThreadListItem) -> some View {
    Button {
      openThread(item)
    } label: {
      PoracodeThreadRow(
        thread: item.thread,
        projectName: item.project.name,
        hostName: item.hostName,
        hostIsOnline: isOnline(item.connectionID),
        gitSummary: gitSummary(item),
        agentLabel: agentLabel(item),
        hasDraft: hasDraft(item),
        showsRelativeTime: true,
        hasBackgroundActivity: hasBackgroundActivity(item),
        connectionID: item.connectionID
      )
      .padding(.horizontal, 12)
      .padding(.vertical, 4)
    }
    .buttonStyle(HomeThreadButtonStyle(surface: palette.contentSurface))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(palette.border.opacity(0.35), lineWidth: 0.75)
    )
    .poracodeRowActions {
      if let lifecycle {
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
      }
    }
  }
}

struct HomeSplitComposeOverlay<ComposeContent: View>: View {
  let isCompactHeight: Bool
  let dismiss: () -> Void
  @ViewBuilder let composeContent: () -> ComposeContent

  var body: some View {
    GeometryReader { proxy in
      ZStack {
        Color.black.opacity(0.28)
          .ignoresSafeArea()
          .contentShape(Rectangle())
          .onTapGesture(perform: dismiss)

        VStack(spacing: 0) {
          Spacer(minLength: 0)
          composeContent()
            .frame(
              maxWidth: 760,
              maxHeight: max(120, min(320, proxy.size.height - (isCompactHeight ? 12 : 48)))
            )
            .contentShape(Rectangle())
            .padding(.horizontal, 16)
            .padding(.top, isCompactHeight ? 6 : 24)
            .padding(.bottom, isCompactHeight ? 6 : 24)
          if !isCompactHeight {
            Spacer(minLength: 0)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: proxy.size.height, alignment: isCompactHeight ? .bottom : .center)
      }
    }
    .transition(.opacity.combined(with: .scale(scale: 0.98)))
  }
}
