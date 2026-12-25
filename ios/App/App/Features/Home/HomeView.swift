import SwiftUI

struct HomeView: View {
  @Environment(\.colorScheme) var colorScheme
  @Environment(\.horizontalSizeClass) var horizontalSizeClass
  @Environment(\.dynamicTypeSize) var dynamicTypeSize
  @Environment(\.poracodeTheme) var theme
  @Environment(\.poracodeTranslucentSidebar) var translucentSidebar
  @Environment(\.nativeCommandRegistry) var commandRegistry
  @Bindable var session: AppSession
  @State var path = NavigationPath()
  @State var detailPath = NavigationPath()
  @State var selectedThread: ThreadRoute?
  @State var selectedProject: ProjectRoute?
  @State var nestedThread: ThreadRoute?
  @State var isDockedSidebarVisible = true
  @State var isOverlaySidebarVisible = false
  @State var preferredCompactColumn: NavigationSplitViewColumn = .detail
  @State var currentLayout = HomeAdaptiveLayoutPolicy.resolve(for: .zero)
  @State var keyboardUnobstructedSize: CGSize = .zero
  @State var hasVerticalBar = false
  @Bindable var notificationNavigation = NotificationNavigationCenter.shared
  @Bindable var routes = NotificationRouteController.shared
  @Bindable var remoteNotifications = RemoteUserNotificationPresentationCenter.shared
  @State var lastNotificationEventId: UInt64?
  @State var sheetReturnConnectionID: ClientConnectionID?
  @State var isRestoringSheetHost = false
  @State var sheetDestination: HomeSheetDestination?
  @State var commandSearch: NativeHomeCommandSearch?
  @State var navigationSelection = HomeNavigationSelection()
  @State var chatWindow = RichChatWindowSession()
  @State var navigationRetention = PoracodeNavigationRetention()
  var openingThreadID: String? { navigationSelection.openingID }
  @State var selectedProjectIDs = Set<String>()
  @State var compactThreadStatus = HomeThreadListStatus.active
  @State var showsCompletedThreads = false
  @AppStorage(HomeWorkspacePreferences.storageKey) var workspaceStorage = ""
  @SceneStorage(HomeWorkspacePreferences.selectionKey) var storedWorkspaceID = ""
  @State var composerExpanded = false
  @State var composerInitialProjectID: String?
  @State var quickComposeStore = HomeQuickComposeStore()
  @State var isRefreshing = false
  @State var threadLifecycle: HomeThreadLifecycleCoordinator
  @Namespace var glassNamespace

  init(session: AppSession) {
    _session = Bindable(wrappedValue: session)
    _threadLifecycle = State(
      initialValue: HomeThreadLifecycleCoordinator(session: session)
    )
  }

  var palette: PoracodeThemeVariant {
    theme.variant(for: colorScheme)
  }

  var body: some View {
    GeometryReader { proxy in
      let layout = HomeAdaptiveLayoutPolicy.resolve(
        for: proxy.size,
        safeAreaInsets: proxy.safeAreaInsets,
        preferredSidebarWidth: nil,
        keyboardUnobstructedHeight: PoracodeKeyboardViewport.height(keyboardUnobstructedSize, matching: proxy.size),
        accessibilitySize: dynamicTypeSize.isAccessibilitySize,
        retainingMode: navigationRetention.isActive
          || session.sideChats.entries.values.contains { $0.isPresented && $0.voice.request != nil }
          ? currentLayout.mode : nil
      )
      adaptiveRoot(layout: layout)
        .onAppear {
          currentLayout = layout
          consumeNotificationEvent(notificationNavigation.event, isSplit: layout.isSplit)
        }
        .onChange(of: layout) { _, updated in
          let previous = currentLayout
          currentLayout = updated
          if previous.isSplit != updated.isSplit {
            synchronizeLayoutTransition(isSplit: updated.isSplit)
          }
          if previous.sidebarPresentation != updated.sidebarPresentation {
            preferredCompactColumn = .detail
            isOverlaySidebarVisible = false
          }
        }
        .onChange(of: path.count) { _, count in
          if !layout.isSplit && count == 0 && !composerExpanded {
            navigationSelection.invalidate()
            selectedThread = nil
            selectedProject = nil
          }
        }
        .onChange(of: notificationNavigation.event) { _, event in
          consumeNotificationEvent(event, isSplit: layout.isSplit)
        }
        .onChange(of: session.selectedConnectionId) { _, connectionID in
          if sheetDestination != nil || isRestoringSheetHost { return }
          if let connectionID,
            selectedThread?.id.decode()?.connectionId == connectionID
              || selectedProject?.id.decode()?.connectionId == connectionID { return }
          path = NavigationPath()
          detailPath = NavigationPath()
          if selectedThread?.id.decode()?.connectionId != connectionID {
            selectedThread = nil
          }
          if selectedProject?.id.decode()?.connectionId != connectionID {
            selectedProject = nil
          }
        }
    }
    .onDisappear { navigationSelection.invalidate() }
    .onChange(of: keyboardThread?.id, initial: true) { _, id in
      navigationSelection.viewThread(id?.rawValue)
    }
    .onChange(of: selectedThreadCompletion) { previous, current in
      if let current, current.becameDone(after: previous) {
        dismissCompletedThread(current.id)
      }
    }
    .ignoresSafeArea(.keyboard, edges: .bottom)
    .poracodeObserveKeyboardUnobstructedSize { keyboardUnobstructedSize = $0 }
    .poracodeObserveVerticalBar($hasVerticalBar)
    .onChange(of: workspaceInputs, initial: true) { _, inputs in
      var preferences = workspacePreferences
      preferences.importHosts(inputs, activeID: activeWorkspaceID)
      if preferences.encoded != workspaceStorage { workspaceStorage = preferences.encoded }
    }
    .onChange(of: projectFilterOptions.map(\.id), initial: true) {
      selectedProjectIDs.formIntersection(projectFilterOptions.map(\.id))
    }
    .onChange(of: compactThreadStatus) { _, status in
      if status == .done { showsCompletedThreads = true }
    }
    .task {
      await session.refreshUnifiedThreadList()
      session.sideChats.synchronizeOwners(session: session)
    }
    .onChange(of: session.socketState) { _, state in
      if state == .online {
        session.sideChats.synchronizeOwners(session: session)
        Task { await session.sideChats.reconcileParents(session: session) }
      }
    }
    .onChange(of: session.snapshot?.threads.map(\.id)) { _, _ in
      Task { await session.sideChats.reconcileParents(session: session) }
    }
    .sheet(item: $sheetDestination, onDismiss: finishSheet) { destination in
      sizedSheetContent(for: destination)
        .modifier(PoracodeRetainNavigationWhilePresented())
        .nativeCommands(identity: "home-sheet:\(destination.id)", priority: 1000, blocksParentActions: true)
    }
    .confirmationDialog(
      routes.pendingHostSwitch.map { NotificationRouteStrings.hostSwitchTitle($0.hostLabel) }
        ?? NotificationRouteStrings.hostSwitchFallbackTitle,
      isPresented: Binding(
        get: { routes.pendingHostSwitch != nil },
        set: { if !$0 { routes.cancelPendingHostSwitch() } }
      ),
      titleVisibility: .visible
    ) {
      Button(NotificationRouteStrings.hostSwitchConfirm) {
        routes.confirmPendingHostSwitch()
      }
      Button(NotificationRouteStrings.hostSwitchCancel, role: .cancel) {
        routes.cancelPendingHostSwitch()
      }
    } message: {
      Text(NotificationRouteStrings.hostSwitchMessage)
    }
    .overlay(alignment: .top) {
      VStack(spacing: 8) {
        if let banner = remoteNotifications.banner {
          RemoteUserNotificationBannerView(
            banner: banner,
            open: {
              remoteNotifications.dismiss()
              routes.submit(banner.route)
            },
            dismiss: { remoteNotifications.dismiss() }
          )
          .frame(maxWidth: 360)
          .transition(.move(edge: .top).combined(with: .opacity))
        }
        if let error = session.globalError {
          PoracodeNoticeBanner(
            message: error,
            tone: .error,
            onDismiss: { session.clearGlobalError() }
          )
          .frame(maxWidth: 520)
          .accessibilityLabel(HomeStrings.error(error))
          .transition(.move(edge: .top).combined(with: .opacity))
        }
      }
      .padding(.horizontal, 12)
      .safeAreaPadding(.top, 52)
      .zIndex(100)
    }
    .animation(.snappy(duration: 0.25), value: remoteNotifications.banner?.id)
    .animation(.snappy(duration: 0.25), value: session.globalError)
    .environment(\.homeWorkspace, workspaceContext)
    .environment(\.poracodeNavigationRetention, navigationRetention)
    .modifier(WorkflowViewerPresentationHost())
    .modifier(ComposerVoiceHost(session: session))
    .environment(\.homeWorkspaceSelection, $storedWorkspaceID)
    .modifier(keyboardCommands)
    .homeThreadLifecyclePresentation(threadLifecycle)
  }

  @ViewBuilder
  private func adaptiveRoot(layout: HomeAdaptiveLayoutPolicy) -> some View {
    if layout.isSplit {
      splitRoot(layout: layout)
    } else {
      compactRoot(layout: layout)
    }
  }

  private func compactRoot(layout: HomeAdaptiveLayoutPolicy) -> some View {
    NavigationStack(path: $path) {
      threadsLoadView(background: palette.background)
        .navigationTitle(HomeStrings.fallbackTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(composerExpanded && layout.isCompactHeight ? .hidden : .automatic, for: .navigationBar)
        .toolbar {
          ToolbarItem(placement: .principal) {
            BrandWordmark(textStyle: .headline)
          }
          if showsCompactOfflineIndicator {
            ToolbarItem(placement: .topBarTrailing) {
              PoracodeToolbarIconButton(
                title: HostStrings.statusOffline,
                systemImage: "wifi.slash",
                color: .orange
              ) {
                openSidebarSheet(.connections)
              }
              .accessibilityIdentifier("native-e2e.home.offline")
            }
          }
          ToolbarItem(placement: .topBarTrailing) {
            projectFilterButton(usesCircleButton: false)
          }
        }
        .navigationDestination(for: ProjectRoute.self) { route in
          if !currentLayout.isSplit {
            projectDestinationView(for: route)
              .onAppear { selectedThread = nil }
          }
        }
        .navigationDestination(for: ThreadRoute.self) { route in
          if !currentLayout.isSplit {
            threadDestinationView(for: route, openWorkspaceTools: { openSidebarSheet(.more) })
              .onAppear { selectedThread = route }
          }
        }
        .refreshable {
          await session.refreshUnifiedThreadList()
        }
    }
    .overlay {
      if composerExpanded {
        Color.black.opacity(0.28)
          .ignoresSafeArea()
          .contentShape(Rectangle())
          .onTapGesture { dismissComposer() }
      }
    }
    .poracodeComposerInset {
      if path.isEmpty {
        homeActionDock
          .frame(maxWidth: 560)
          .padding(.horizontal, 12)
          .padding(.bottom, hasVerticalBar ? 10 : 6)
          .zIndex(20)
      }
    }
  }

  @ViewBuilder
  private func sizedSheetContent(for destination: HomeSheetDestination) -> some View {
    switch destination {
    case .connections, .workspaces:
      sheetContent(for: destination)
        .poracodeFormSheetSizing()
    case .search, .threadFilters:
      sheetContent(for: destination)
    case .more, .projectManagement, .terminal, .usage, .providerUsage, .settings, .settingsDestination, .newsProjectGit, .pullRequests, .githubActions, .schedules,
      .remoteIntegrations, .browserMirror, .portForwarding:
      sheetContent(for: destination)
        .poracodePageSheetSizing()
    }
  }

  @ViewBuilder
  private func sheetContent(for destination: HomeSheetDestination) -> some View {
    switch destination {
    case .search(let commands):
      let fallbackActions = (commandRegistry?.enabledActions ?? [:]).filter {
        $0.key != "palette.open" && !$0.key.hasPrefix("composer.")
      }
      let resolvedCommands = commands ?? fallbackActions.keys.sorted {
        NativeShortcutStrings.commandTitle($0).localizedStandardCompare(NativeShortcutStrings.commandTitle($1)) == .orderedAscending
      }
      HomeThreadSearchView(
        items: unifiedThreads,
        open: { item in open(item, replacingThread: keyboardThread != nil) },
        drafts: session.richChatComposerDrafts,
        lifecycle: threadLifecycle,
        selectedConnectionID: session.selectedConnectionId,
        projects: projectFilterOptions,
        openProject: { option in openProjectOption(option, isSplit: currentLayout.isSplit) },
        gitSummary: gitSummary,
        hasBackgroundActivity: workflowIsLive,
        commands: resolvedCommands.isEmpty ? nil : resolvedCommands,
        isCommandPalette: commands != nil,
        runCommand: { command in
          if commandSearch != nil {
            commandSearch?.selection = command
          } else {
            commandSearch = NativeHomeCommandSearch(
              actions: fallbackActions,
              connection: session.selectedConnectionId,
              destination: keyboardThread?.id ?? selectedProject?.id,
              selection: command
            )
          }
          sheetDestination = nil
        },
        searchRemoteMessages: { query in
          guard let api = await session.currentBoundAPIClient() else { return [] }
          return (try? await api.searchConversations(query: query))?.entries ?? []
        },
        openMessageHit: { hit in
          guard let connectionID = session.selectedConnectionId else { return }
          let title = hit.title.isEmpty ? hit.projectName : hit.title
          presentThread(
            ThreadRoute(
              id: CompositeRemoteID(connectionId: connectionID, remoteId: hit.threadID),
              title: title.isEmpty ? HomeStrings.newConversationTitle : title
            ),
            isSplit: currentLayout.isSplit
          )
        }
      )
      .poracodeZoomTransition(sourceID: "home.search", in: glassNamespace)
    case .threadFilters(let showsStatus):
      HomeProjectFilterDrawer(
        session: session,
        options: threadFilterOptions(showsStatus: showsStatus),
        selectedProjectIDs: $selectedProjectIDs,
        status: $compactThreadStatus,
        doneCount: showsStatus ? threadListScope.done.count : nil
      )
    case .more:
      HomeMoreSheet(session: session, isRefreshing: $isRefreshing)
        .poracodeZoomTransition(sourceID: "home.more", in: glassNamespace)
    default:
      secondarySheetContent(for: destination)
    }
  }

  func projectFilterButton(
    usesCircleButton: Bool,
    circleButtonSize: CGFloat = 30
  ) -> some View {
    HomeProjectFilterMenu(
      title: usesCircleButton ? HomeStrings.filterProjects : HomeStrings.filterThreads,
      isFiltered: !selectedProjectIDs.isEmpty || (!usesCircleButton && compactThreadStatus == .done),
      usesCircleButton: usesCircleButton,
      circleButtonSize: circleButtonSize
    ) {
      openSidebarSheet(.threadFilters(showsStatus: !usesCircleButton), keepingSidebar: true)
    }
  }

  private var homeActionDock: some View {
    PoracodeGlassGroup(spacing: 8) {
      HStack(alignment: .bottom, spacing: 12) {
        if !composerExpanded {
          PoracodeCircleButton {
            openSidebarSheet(.search(commands: nil))
          } label: {
            Image(systemName: "magnifyingglass")
          }
          .accessibilityLabel(HomeStrings.searchThreads)
          .poracodeGlassID("home.search", in: glassNamespace)
          .poracodeZoomSource(id: "home.search", in: glassNamespace)
        }

        homeQuickComposer(newsPlacement: composerExpanded ? .composer : .hidden)

        if !composerExpanded { sessionMenu(buttonSize: 30) }
      }
      .animation(.snappy(duration: 0.25), value: composerExpanded)
    }
  }

  var homeComposeContext: HomeQuickComposeStore.Context {
    .init(connectionID: session.selectedConnectionId, workspaceID: activeWorkspaceID)
  }

  func homeQuickComposer(newsPlacement: HomeQuickComposeView.NewsPlacement = .composer) -> some View {
    let context = homeComposeContext
    let draft = quickComposeStore.state(
      for: context,
      session: session,
      initialProjectID: composerInitialProjectID
    )
    let expansion = Binding(get: { composerExpanded }, set: { expanded in
      if expanded {
        composerExpanded = true
      } else {
        dismissComposer(animated: false)
      }
    })
    return HomeQuickComposeView(
      session: session,
      isExpanded: expansion,
      draft: draft,
      newsPlacement: newsPlacement,
      onNewsAction: { action in
        guard context == homeComposeContext else { return }
        let project = projectFilterOptions.first { $0.connectionID == context.connectionID && $0.project.id == draft.projectID }
        guard let destination = HomeNewsNavigation.destination(action, project: project) else { return }
        draft.promptFocused = false
        dismissComposer(animated: false, restoreSelection: false)
        openSidebarSheet(destination)
      }
    ) { threadID in
      quickComposeStore.discard(context, matching: draft)
      guard context == homeComposeContext, let connectionID = context.connectionID else { return }
      presentThread(
        ThreadRoute(
          id: CompositeRemoteID(connectionId: connectionID, remoteId: threadID),
          title: HomeStrings.newConversationTitle
        ),
        isSplit: currentLayout.isSplit
      )
    }
  }

  func sessionMenu(buttonSize: CGFloat) -> some View {
    PoracodeCircleButton(size: buttonSize) {
      openSidebarSheet(.more)
    } label: {
      if isRefreshing {
        ProgressView()
          .controlSize(.small)
      } else {
        Image(systemName: "ellipsis")
          .font(buttonSize < 30 ? .footnote : .body)
      }
    }
    .disabled(isRefreshing)
    .accessibilityLabel(isRefreshing ? HomeStrings.refresh : HomeStrings.sessionMenu)
    .accessibilityIdentifier("native-e2e.session-menu")
    .poracodeGlassID("home.more", in: glassNamespace)
    .poracodeZoomSource(id: "home.more", in: glassNamespace)
  }

  private func finishSheet() {
    let search = commandSearch
    commandSearch = nil
    restoreSheetHost()
    guard let search, let command = search.selection, sheetDestination == nil,
      search.connection == session.selectedConnectionId,
      search.destination == (keyboardThread?.id ?? selectedProject?.id), !isRestoringSheetHost else { return }
    search.actions[command]?.perform(nil)
  }

  /// Secondary pages may inspect another connection. Closing them returns to
  /// the conversation's owner without discarding its saved selection or draft.
  private func restoreSheetHost() {
    guard let origin = sheetReturnConnectionID else { return }
    sheetReturnConnectionID = nil
    guard session.hosts.contains(where: { $0.connectionId == origin }) else {
      selectedThread = nil
      selectedProject = nil
      return
    }
    guard session.selectedConnectionId != origin else { return }
    isRestoringSheetHost = true
    Task {
      await session.switchHost(origin)
      isRestoringSheetHost = false
    }
  }

  func dismissComposer(animated: Bool = true, restoreSelection: Bool = true) {
    composerInitialProjectID = nil
    let collapse = {
      composerExpanded = false
      if restoreSelection && !currentLayout.isSplit && path.isEmpty {
        if let selectedProject { path.append(selectedProject) }
        if let selectedThread { path.append(selectedThread) }
      }
    }
    if animated {
      withAnimation(.snappy(duration: 0.2), collapse)
    } else {
      collapse()
    }
  }
}

struct ProjectRoute: Hashable {
  var id: CompositeRemoteID
}

struct ThreadRoute: Hashable {
  var id: CompositeRemoteID
  var title: String
  var linkedFrom: CompositeRemoteID? = nil
}
