import SwiftUI

extension HomeView {
  func splitRoot(layout: HomeAdaptiveLayoutPolicy) -> some View {
    let compactSidebarVisible = horizontalSizeClass == .compact && preferredCompactColumn == .sidebar
    let dockedVisible = layout.usesDockedSidebar && isDockedSidebarVisible
      && (horizontalSizeClass != .compact || compactSidebarVisible)
    let visibility = Binding<NavigationSplitViewVisibility>(
      get: { (layout.usesOverlaySidebar ? isOverlaySidebarVisible : isDockedSidebarVisible) ? .all : .detailOnly },
      set: { value in
        if layout.usesOverlaySidebar { isOverlaySidebarVisible = value != .detailOnly }
        else { isDockedSidebarVisible = value != .detailOnly }
      }
    )
    // Native split navigation lets iPadOS and Duo own column safe areas,
    // overlays and fold symmetry. Keep selection/drafts above the container.
    return NavigationSplitView(columnVisibility: visibility, preferredCompactColumn: $preferredCompactColumn) {
      splitSidebar(
        layout: layout,
        showsUsage: compactSidebarVisible || dockedVisible || (layout.usesOverlaySidebar && isOverlaySidebarVisible)
      )
      .navigationSplitViewColumnWidth(min: 220, ideal: layout.sidebarWidth, max: 440)
      .toolbar(.hidden, for: .navigationBar)
      // The sidebar owns the default item, including its collapsed variant.
      // Its custom header is paired with one native button in the detail bar.
      .toolbar(removing: .sidebarToggle)
    } detail: {
      splitDetailContainer(layout: layout, isSidebarDockedVisible: dockedVisible)
    }
    .navigationSplitViewStyle(.balanced)
    .animation(.snappy(duration: 0.25), value: composerExpanded)
  }

  func splitSidebar(layout: HomeAdaptiveLayoutPolicy, showsUsage: Bool) -> some View {
    let headerControlSize = HomeSidebarHeaderControls.iconContentSize(compact: layout.isCompactHeight)
    return HomeSplitSidebarView(
      glassNamespace: glassNamespace,
      isCompactHeight: layout.isCompactHeight,
      isSearchDisabled: unifiedThreads.isEmpty,
      canStartThread: session.canOperate,
      isProjectsAvailable: !projectFilterOptions.isEmpty,
      closeSidebar: horizontalSizeClass == .compact ? { preferredCompactColumn = .detail } : nil,
      openSearch: { openSidebarSheet(.search(commands: nil)) },
      startNewThread: { startSplitComposer() },
      openMore: { openSidebarSheet(.more) },
      openShortcut: { shortcut in
        switch shortcut {
        case .pullRequests: openSidebarSheet(.pullRequests)
        case .githubActions: openSidebarSheet(.githubActions)
        case .schedules: openSidebarSheet(.schedules)
        case .settings(let destination): openSidebarSheet(.settingsDestination(destination))
        }
      },
      openProjects: { openSidebarSheet(.projectManagement) },
      refresh: { await session.refreshUnifiedThreadList() },
      workspaceControl: {
        HomeWorkspacePicker(
          workspaces: workspacePreferences.workspaces,
          selection: Binding(get: { activeWorkspaceID ?? "" }, set: { storedWorkspaceID = $0 }),
          manage: { openSidebarSheet(.workspaces) }
        )
      },
      filterControl: {
        projectFilterButton(usesCircleButton: true, circleButtonSize: headerControlSize)
      },
      moreControl: { sessionMenu(buttonSize: headerControlSize) },
      usageRail: {
        if showsUsage {
          HomeSidebarUsageRail(session: session) { lease, providerID in
            guard let selection = session.currentSettingsHostSelection,
              selection.lease == lease, selection.gate(.sessionRead) == nil
            else { return }
            if let providerID {
              openSidebarSheet(.providerUsage(SettingsUsageSidebarFocus(lease: lease, providerID: providerID)))
            } else {
              openSidebarSheet(.usage)
            }
          }
        }
      },
      threadContent: {
        threadsLoadView(
          selectedThreadID: presentedThread?.id.rawValue,
          background: .clear,
          isSplit: true
        )
      }
    )
    .background {
      if !translucentSidebar {
        if let authored = palette.sidebarPanelHex {
          Color(poracodeHex: authored).ignoresSafeArea()
        } else {
          palette.sidebar.ignoresSafeArea()
        }
      }
    }
  }

  func splitDetailContainer(
    layout: HomeAdaptiveLayoutPolicy,
    isSidebarDockedVisible: Bool
  ) -> some View {
    NavigationStack(path: $detailPath) {
      splitDetailRoot(layout: layout)
        .toolbar(composerExpanded && layout.isCompactHeight ? .hidden : .automatic, for: .navigationBar)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay {
          if composerExpanded {
            HomeSplitComposeOverlay(
              isCompactHeight: layout.isCompactHeight,
              dismiss: { dismissComposer() }
            ) {
              homeQuickComposer()
            }
          }
        }
        .toolbar {
          ToolbarItem(placement: .topBarLeading) {
            PoracodeToolbarIconButton(title: HomeStrings.toggleSidebar, systemImage: "sidebar.left") {
              toggleHomeSidebar()
            }
            .accessibilityIdentifier("native-e2e.sidebar-toggle")
          }
          if !isSidebarDockedVisible && !isOverlaySidebarVisible {
            ToolbarItem(placement: .topBarLeading) {
              PoracodeToolbarIconButton(title: HomeStrings.newThread, systemImage: "square.and.pencil") {
                startSplitComposer()
              }
              .disabled(!session.canOperate)
              .accessibilityIdentifier("native-e2e.split-new-thread")
            }
          }
          if !isSidebarDockedVisible && selectedThread == nil {
            ToolbarItem(placement: .topBarTrailing) {
              sessionToolbarButton
            }
          }
        }
        .navigationDestination(for: ProjectRoute.self) { route in
          projectDestinationView(for: route)
        }
        .navigationDestination(for: ThreadRoute.self) { route in
          threadDestinationView(for: route)
            .onAppear { nestedThread = route }
        }
    }
    .onChange(of: detailPath.isEmpty) { _, isEmpty in
      if isEmpty { nestedThread = nil }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(palette.background.ignoresSafeArea())
    .environment(
      \.poracodeSplitDetailContext,
      PoracodeSplitDetailContext(
        isPortrait: layout.isPortrait,
        isCompactHeight: layout.isCompactHeight
      )
    )
  }

  @ViewBuilder
  func splitDetailRoot(layout: HomeAdaptiveLayoutPolicy) -> some View {
    if let route = selectedThread,
      let parts = route.id.decode(),
      parts.connectionId == session.selectedConnectionId
    {
      threadDestinationView(for: route)
        .id(route.id.rawValue)
        .environment(\.poracodeCloseThreadDetail) {
          if selectedThread?.id == route.id {
            selectedThread = nil
          }
        }
    } else if let route = selectedProject,
      let parts = route.id.decode(),
      parts.connectionId == session.selectedConnectionId,
      let project = session.projects.first(where: { $0.id == parts.remoteId })
    {
      ProjectThreadsView(session: session, project: project)
        .id(route.id.rawValue)
    } else {
      HomeSplitDetailEmptyView(
        canStartTask: session.canOperate,
        isCompactHeight: layout.isCompactHeight,
        workspace: workspacePreferences.workspaces.first { $0.id == activeWorkspaceID },
        projects: projectFilterOptions,
        recentThreads: threadListScope.active,
        gitSummary: gitSummary,
        agentLabel: agentLabel,
        isOnline: hostIsOnline,
        hasDraft: { item in
          session.richChatComposerDrafts.hasDraft(
            for: RichChatComposerDraftKey(
              connectionID: item.connectionID,
              threadID: item.thread.id
            )
          )
        },
        startNewTask: { startSplitComposer() },
        startTaskInProject: { option in
          startSplitComposer(initialProjectID: option.project.id, connectionID: option.connectionID)
        },
        openProject: { option in openProjectOption(option, isSplit: true) },
        openThread: { item in open(item, isSplit: true) },
        hasBackgroundActivity: workflowIsLive
      )
      .navigationBarTitleDisplayMode(.inline)
    }
  }

  var sessionToolbarButton: some View {
    PoracodeToolbarIconButton(
      title: isRefreshing ? HomeStrings.refresh : HomeStrings.sessionMenu,
      systemImage: "ellipsis",
      color: .secondary
    ) {
      openSidebarSheet(.more)
    }
    .disabled(isRefreshing)
    .accessibilityIdentifier("native-e2e.session-menu")
  }

  @ViewBuilder
  func projectDestinationView(for route: ProjectRoute) -> some View {
    if let parts = route.id.decode(),
      parts.connectionId == session.selectedConnectionId,
      let project = session.projects.first(where: { $0.id == parts.remoteId })
    {
      ProjectThreadsView(session: session, project: project)
    }
  }

  @ViewBuilder
  func threadDestinationView(
    for route: ThreadRoute,
    openWorkspaceTools: (() -> Void)? = nil
  ) -> some View {
    if let parts = route.id.decode(),
      parts.connectionId == session.selectedConnectionId
    {
      RichChatThreadView(
        session: session,
        threadID: parts.remoteId,
        title: route.title,
        chatWindow: chatWindow,
        openLinkedThread: { thread in pushLinkedThread(thread, from: route) },
        returnToForkSource: { id in popToLinkedThread(id, from: route) },
        openWorkspaceTools: openWorkspaceTools
      )
      .modifier(PoracodeRetainNavigationWhilePresented(isPresented: route.linkedFrom != nil))
    }
  }

  @ViewBuilder
  func threadsLoadView(
    selectedThreadID: String? = nil,
    background: Color,
    isSplit: Bool = false
  ) -> some View {
    Group {
      switch session.projectsLoadState {
      case .idle where unifiedThreads.isEmpty, .loading where unifiedThreads.isEmpty:
        LoadingStateView(message: HomeStrings.loadingThreads)
      case .empty where unifiedThreads.isEmpty:
        emptyThreadList(
          title: HomeStrings.emptyThreadsTitle,
          description: HomeStrings.emptyThreadsDescription,
          systemImage: "bubble.left.and.bubble.right",
          isSplit: isSplit
        )
      case .failed(let message) where unifiedThreads.isEmpty:
        ErrorStateView(message: message) {
          Task { await session.refreshUnifiedThreadList() }
        }
      default:
        threadList(
          selectedThreadID: selectedThreadID,
          background: background,
          isSplit: isSplit
        )
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  @ViewBuilder
  func threadList(
    selectedThreadID: String?,
    background: Color,
    isSplit: Bool
  ) -> some View {
    let scope = threadListScope
    let threads = isSplit ? scope.active : scope[compactThreadStatus]
    if threads.isEmpty && (!isSplit || scope.done.isEmpty) {
      let message = scope.emptyMessage(status: compactThreadStatus, isSplit: isSplit)
      emptyThreadList(title: message.title, description: message.detail, isSplit: isSplit)
        .background(background)
    } else {
      HomeThreadListView(
        entries: !isSplit && compactThreadStatus == .done
          ? threads.map(HomeThreadListEntry.thread) : HomeThreadListPresentation.entries(from: threads),
        completedEntries: isSplit && showsCompletedThreads ? HomeThreadListPresentation.entries(from: scope.done) : [],
        completedCount: isSplit ? scope.done.count : 0,
        isCompletedSectionExpanded: $showsCompletedThreads,
        openingThreadID: openingThreadID,
        selectedThreadID: selectedThreadID,
        selectedConnectionID: session.selectedConnectionId,
        listBackground: background,
        gitSummary: gitSummary,
        agentLabel: agentLabel,
        hostIsOnline: hostIsOnline,
        open: { open($0, isSplit: isSplit) },
        openProject: { openProject($0, isSplit: isSplit) },
        lifecycle: threadLifecycle,
        drafts: session.richChatComposerDrafts,
        hasBackgroundActivity: workflowIsLive
      ) {
        if !isSplit && !composerExpanded {
          homeQuickComposer(newsPlacement: .listFooter)
        }
      }
      .background(background)
    }
  }

  @ViewBuilder
  func emptyThreadList(
    title: String,
    description: String?,
    systemImage: String = "tray",
    isSplit: Bool
  ) -> some View {
    let empty = EmptyStateView(title: title, systemImage: systemImage, description: description)
    if isSplit {
      empty
    } else {
      ScrollView {
        VStack(spacing: 7) {
          empty
          if !composerExpanded { homeQuickComposer(newsPlacement: .listFooter) }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
      }
    }
  }
}
