import SwiftUI

extension HomeView {
  var allUnifiedThreads: [UnifiedThreadListItem] {
    UnifiedThreadPresentation.entries(
      hosts: session.state.hosts,
      selectedConnectionID: session.state.selectedConnectionId,
      selectedSnapshot: session.state.snapshot,
      hostSnapshots: session.state.hostSnapshots
    )
  }

  var unifiedThreads: [UnifiedThreadListItem] {
    allUnifiedThreads.filter {
      !session.sideChats.isHidden(threadID: $0.thread.id, connectionID: $0.connectionID)
      && session.projectSyncPreferences.isSynced(
        connectionID: $0.connectionID,
        projectID: $0.project.id
      )
    }
  }

  var workspaceThreads: [UnifiedThreadListItem] {
    let preferences = workspacePreferences
    let workspaceID = preferences.activeID(stored: storedWorkspaceID)
    return unifiedThreads.filter { preferences.includes($0, activeID: workspaceID) }
  }

  var threadListScope: HomeThreadListScope {
    HomeThreadListScope(workspaceThreads: workspaceThreads, projectIDs: selectedProjectIDs)
  }

  var visibleThreads: [UnifiedThreadListItem] {
    let scope = threadListScope
    if !currentLayout.isSplit { return scope[compactThreadStatus] }
    return showsCompletedThreads ? scope.active + scope.done : scope.active
  }

  var workspacePreferences: HomeWorkspacePreferences { HomeWorkspacePreferences(stored: workspaceStorage) }
  var activeWorkspaceID: String? { workspacePreferences.activeID(stored: storedWorkspaceID) }
  var workspaceContext: HomeWorkspaceContext { .init(preferences: workspacePreferences, activeID: activeWorkspaceID) }

  var workspaceInputs: [HomeWorkspaceHostInput] {
    session.state.hosts.compactMap { host in
      let snapshot = host.connectionId == session.selectedConnectionId
        ? session.state.snapshot ?? session.state.hostSnapshots[host.connectionId]
        : session.state.hostSnapshots[host.connectionId]
      guard let snapshot else { return nil }
      return HomeWorkspaceHostInput(
        connectionID: host.connectionId,
        workspaces: snapshot.workspaces,
        projects: snapshot.projects,
        homeThreadIDs: snapshot.threads.filter { $0.projectId == RemoteProject.homeScopeID }.map(\.id)
      )
    }
  }

  var projectFilterOptions: [HomeProjectFilterOption] {
    session.homeProjectOptions.filter(workspaceContext.includes)
  }

  func threadFilterOptions(showsStatus: Bool) -> [HomeProjectFilterOption] {
    let displayed = workspaceThreads.filter { !showsStatus || $0.thread.isDone == (compactThreadStatus == .done) }
    let counts = Dictionary(grouping: displayed, by: HomeThreadListPresentation.projectIdentity).mapValues(\.count)
    return projectFilterOptions.map {
      var option = $0
      option.threadCount = counts[option.id, default: 0]
      return option
    }
  }

  func workflowIsLive(_ item: UnifiedThreadListItem) -> Bool {
    session.workflowActivity.isLive(connectionID: item.connectionID, threadID: item.thread.id)
  }

  func gitSummary(for item: UnifiedThreadListItem) -> GitThreadSummary? {
    if item.connectionID == session.state.selectedConnectionId {
      return session.state.replay.gitSummary(forThread: item.thread.id, thread: item.thread)
    }
    return session.sessionPool.cache(for: .host(item.connectionID)).replay
      .gitSummary(forThread: item.thread.id, thread: item.thread)
  }

  /// The agent's display label for the generic provider glyph, resolved from
  /// the same agent-status records the PWA/Android clients match by `kind`.
  func agentLabel(for item: UnifiedThreadListItem) -> String? {
    let replay =
      item.connectionID == session.state.selectedConnectionId
      ? session.state.replay
      : session.sessionPool.cache(for: .host(item.connectionID)).replay
    return replay.agentStatuses.ordered.first { $0.kind == item.thread.agentKind }?.label
  }

  func hostIsOnline(_ connectionID: ClientConnectionID) -> Bool {
    session.state.hostSocketStates[connectionID] == .online
      || (connectionID == session.state.selectedConnectionId && session.socketState == .online)
  }

  var showsCompactOfflineIndicator: Bool {
    guard !session.hosts.isEmpty else { return false }
    if let selectedID = session.selectedConnectionId {
      return !hostIsOnline(selectedID)
    }
    return !session.hosts.contains { hostIsOnline($0.connectionId) }
  }

  func open(_ item: UnifiedThreadListItem, isSplit: Bool? = nil, replacingThread: Bool = false) {
    sheetReturnConnectionID = nil
    dismissComposer(animated: false, restoreSelection: false)
    dismissOverlaySidebar()
    openDestination(openingID: item.id, connectionID: item.connectionID) {
      let route = ThreadRoute(
        id: CompositeRemoteID(connectionId: item.connectionID, remoteId: item.thread.id),
        title: item.thread.title
      )
      let keepsProjectPath = keyboardProjectID == item.project.id
      presentThread(
        route,
        isSplit: isSplit ?? currentLayout.isSplit,
        replacingThread: replacingThread,
        keepsProjectPath: keepsProjectPath
      )
    }
  }

  func openProject(_ item: UnifiedThreadListItem, isSplit: Bool) {
    openProjectRoute(
      openingID: item.id,
      connectionID: item.connectionID,
      projectID: item.project.id,
      isSplit: isSplit
    )
  }

  func openProjectOption(_ option: HomeProjectFilterOption, isSplit: Bool) {
    openProjectRoute(
      openingID: option.id,
      connectionID: option.connectionID,
      projectID: option.project.id,
      isSplit: isSplit
    )
  }

  func openProjectRoute(
    openingID: String,
    connectionID: ClientConnectionID,
    projectID: String,
    isSplit: Bool
  ) {
    dismissComposer(animated: false, restoreSelection: false)
    dismissOverlaySidebar()
    openDestination(openingID: openingID, connectionID: connectionID) {
      presentProject(
        ProjectRoute(id: CompositeRemoteID(connectionId: connectionID, remoteId: projectID)),
        isSplit: isSplit
      )
    }
  }

  func openDestination(
    openingID: String,
    connectionID: ClientConnectionID,
    present: @escaping @MainActor () -> Void
  ) {
    let navigation = navigationSelection
    let ticket = navigation.begin(openingID)
    Task {
      guard navigation.isCurrent(ticket) else { return }
      await session.switchHost(connectionID, selectionInstalled: { installed in
        guard !Task.isCancelled, installed == connectionID, navigation.accept(ticket) else { return }
        present()
      })
      navigation.finish(ticket)
    }
  }

  func presentThread(
    _ route: ThreadRoute, isSplit: Bool, replacingThread: Bool = false, keepsProjectPath: Bool = false
  ) {
    let previous = keyboardThread
    let keepsPath = keepsProjectPath && previous?.id.decode()?.connectionId == route.id.decode()?.connectionId
    if replacingThread, isSplit, !detailPath.isEmpty, keepsPath {
      var replacement = detailPath
      replacement.removeLast()
      replacement.append(route)
      detailPath = replacement
      nestedThread = route
      dismissOverlaySidebar()
      return
    }
    if isSplit || !replacingThread || !keepsPath { selectedProject = nil }
    selectedThread = route
    detailPath = NavigationPath()
    dismissOverlaySidebar()
    if isSplit {
      path = NavigationPath()
    } else {
      var replacement = path
      if replacingThread, !replacement.isEmpty {
        if keepsPath {
          replacement.removeLast()
        } else {
          replacement = NavigationPath()
        }
      }
      replacement.append(route)
      path = replacement
    }
  }

  func pushLinkedThread(_ thread: RemoteThread, from source: ThreadRoute) -> Bool {
    guard openingThreadID == nil, presentedThread?.id == source.id,
      let parts = source.id.decode(), parts.connectionId == session.selectedConnectionId,
      parts.remoteId != thread.id
    else { return false }
    let route = ThreadRoute(
      id: CompositeRemoteID(connectionId: parts.connectionId, remoteId: thread.id),
      title: thread.title,
      linkedFrom: source.id
    )
    if currentLayout.isSplit {
      detailPath.append(route)
      nestedThread = route
    } else {
      path.append(route)
      selectedThread = route
    }
    dismissOverlaySidebar()
    return true
  }

  func popToLinkedThread(_ id: String, from route: ThreadRoute) -> Bool {
    guard presentedThread?.id == route.id,
      let source = route.linkedFrom?.decode(), source.connectionId == session.selectedConnectionId,
      source.remoteId == id
    else { return false }
    if currentLayout.isSplit {
      guard !detailPath.isEmpty else { return false }
      detailPath.removeLast()
      nestedThread = nil
    } else {
      guard path.count > 1 else { return false }
      path.removeLast()
    }
    return true
  }

  func presentProject(_ route: ProjectRoute, isSplit: Bool) {
    selectedThread = nil
    selectedProject = route
    detailPath = NavigationPath()
    dismissOverlaySidebar()
    if isSplit {
      path = NavigationPath()
    } else {
      path.append(route)
    }
  }

  func synchronizeLayoutTransition(isSplit: Bool) {
    if isSplit {
      if selectedProject != nil, let selectedThread {
        self.selectedThread = nil
        nestedThread = selectedThread
        var restored = NavigationPath()
        restored.append(selectedThread)
        detailPath = restored
      }
      return
    }
    if !detailPath.isEmpty, let nestedThread { selectedThread = nestedThread }
    detailPath = NavigationPath()
    nestedThread = nil
    preferredCompactColumn = .detail
    isOverlaySidebarVisible = false
    if composerExpanded {
      // Keep the active draft in front as the detail column collapses. The
      // previous thread remains selected and returns when the composer closes.
      path = NavigationPath()
      return
    }
    var restored = NavigationPath()
    if let selectedProject { restored.append(selectedProject) }
    if let selectedThread { restored.append(selectedThread) }
    path = restored
  }

  func consumeNotificationEvent(
    _ event: NotificationNavigationEvent?,
    isSplit: Bool
  ) {
    guard let event, event.id != lastNotificationEventId,
      event.route.clientConnectionId == session.selectedConnectionId
    else { return }
    lastNotificationEventId = event.id
    navigationSelection.invalidate()
    sheetReturnConnectionID = nil
    sheetDestination = nil
    composerExpanded = false
    preferredCompactColumn = .detail
    isOverlaySidebarVisible = false
    let route = ThreadRoute(
      id: CompositeRemoteID(
        connectionId: event.route.clientConnectionId,
        remoteId: event.route.threadId
      ),
      title: event.threadTitle
    )
    presentThread(route, isSplit: isSplit)
  }

  func openSidebarSheet(_ destination: HomeSheetDestination, keepingSidebar: Bool = false) {
    navigationSelection.invalidate()
    sheetReturnConnectionID = selectedThread?.id.decode()?.connectionId ?? selectedProject?.id.decode()?.connectionId
    if !keepingSidebar { dismissOverlaySidebar(animated: false) }
    sheetDestination = destination
  }

  func openCommandSearch() {
    let actions = (commandRegistry?.enabledActions ?? [:]).filter {
      $0.key != "palette.open" && !$0.key.hasPrefix("composer.")
    }
    commandSearch = NativeHomeCommandSearch(
      actions: actions,
      connection: session.selectedConnectionId,
      destination: keyboardThread?.id ?? selectedProject?.id
    )
    let commands = actions.keys.sorted {
      NativeShortcutStrings.commandTitle($0).localizedStandardCompare(NativeShortcutStrings.commandTitle($1)) == .orderedAscending
    }
    openSidebarSheet(.search(commands: commands))
  }

  func dismissOverlaySidebar(animated: Bool = true) {
    preferredCompactColumn = .detail
    guard isOverlaySidebarVisible else { return }
    if animated {
      withAnimation(.snappy(duration: 0.24)) { isOverlaySidebarVisible = false }
    } else {
      isOverlaySidebarVisible = false
    }
  }

  func startSplitComposer(
    initialProjectID: String? = nil,
    connectionID: ClientConnectionID? = nil
  ) {
    let savedProjectID = quickComposeStore.existing(homeComposeContext)?.projectID
    let savedProject = projectFilterOptions.first { $0.connectionID == session.selectedConnectionId && $0.project.id == savedProjectID }
    let preferred = initialProjectID == nil ? savedProject ?? projectFilterOptions.first(where: {
      $0.project.id != RemoteProject.homeScopeID && $0.connectionID == session.selectedConnectionId
    }) ?? projectFilterOptions.first(where: { $0.project.id != RemoteProject.homeScopeID }) : nil
    let targetProjectID = initialProjectID ?? preferred?.project.id
    let targetConnectionID = connectionID ?? preferred?.connectionID
    let navigation = navigationSelection
    let ticket = navigation.begin("composer")
    dismissOverlaySidebar(animated: false)
    if let connectionID = targetConnectionID,
      session.selectedConnectionId != connectionID || session.state.pendingHostSelection != nil
    {
      Task {
        guard navigation.isCurrent(ticket) else { return }
        await session.switchHost(connectionID)
        guard navigation.isCurrent(ticket), session.selectedConnectionId == connectionID,
          session.canOperate else { navigation.finish(ticket); return }
        _ = navigation.accept(ticket)
        presentSplitComposer(projectID: targetProjectID)
      }
      return
    }
    guard session.canOperate else { navigation.finish(ticket); return }
    _ = navigation.accept(ticket)
    presentSplitComposer(projectID: targetProjectID)
  }

  func presentSplitComposer(projectID: String?) {
    composerInitialProjectID = projectID
    if let projectID { quickComposeStore.state(for: homeComposeContext, session: session).projectID = projectID }
    withAnimation(.snappy(duration: 0.25)) {
      composerExpanded = true
    }
  }

  var keyboardProjectID: String? {
    if let parts = keyboardThread?.id.decode(), parts.connectionId == session.selectedConnectionId {
      return session.richChatThread(id: parts.remoteId)?.projectId
    }
    if let parts = selectedProject?.id.decode(), parts.connectionId == session.selectedConnectionId { return parts.remoteId }
    return nil
  }

  var keyboardThread: ThreadRoute? {
    composerExpanded ? nil : presentedThread
  }

  var presentedThread: ThreadRoute? {
    currentLayout.isSplit && !detailPath.isEmpty ? nestedThread ?? selectedThread : selectedThread
  }

  var selectedThreadCompletion: HomeThreadCompletion? {
    guard let id = keyboardThread?.id, let parts = id.decode(),
      parts.connectionId == session.selectedConnectionId,
      let thread = session.richChatThread(id: parts.remoteId)
    else { return nil }
    return HomeThreadCompletion(id: id, isDone: thread.isDone)
  }

  func dismissCompletedThread(_ id: CompositeRemoteID) {
    guard keyboardThread?.id == id, navigationSelection.openingID == nil,
      chatWindow.retire(id, presentedBy: session.activeRichChatSuite)
    else { return }
    if currentLayout.isSplit && !detailPath.isEmpty {
      detailPath.removeLast()
      nestedThread = nil
    } else {
      selectedThread = nil
      if !currentLayout.isSplit && !path.isEmpty { path.removeLast() }
    }
  }

  var keyboardCommands: NativeHomeCommands {
    let current = keyboardThread?.id.rawValue
    let items = current == nil ? [] : visibleThreads
    let visible = Set(items.map(\.id))
    let order = current.map {
      HomeThreadListPresentation.keyboardOrder(from: items, currentID: $0, groupsDone: currentLayout.isSplit)
    } ?? []
    return NativeHomeCommands(
      identity: current ?? selectedProject?.id.rawValue ?? "home",
      navigation: .init(visible: visible, adjacent: order),
      allowsActions: sheetDestination == nil, hasProject: !projectFilterOptions.isEmpty,
      hasThread: current != nil, draftView: composerExpanded,
      canStartThread: session.canOperate && !composerExpanded,
      canOpenBrowser: session.currentBrowserMirrorAccess != nil,
      canStepThread: order.count > 1,
      canStepWorkspaceThread: current.map { visible.contains($0) && visible.count > 1 } ?? false,
      canCycleRecentThreads: current.map { navigationSelection.hasRecentThread(otherThan: $0, visible: visible) } ?? false,
      openSettings: { openSidebarSheet(.settings) }, toggleSidebar: toggleHomeSidebar,
      newThread: { startSplitComposer(initialProjectID: keyboardProjectID) },
      openSearch: openCommandSearch,
      openBrowser: { openSidebarSheet(.browserMirror) },
      stepThread: { direction in
        guard let current else { return }
        openKeyboardThread(direction.target(in: order, from: current), replacing: current)
      },
      stepWorkspaceThread: { direction in
        guard let current else { return }
        let workspaceOrder = HomeThreadListPresentation.keyboardOrder(
          from: visibleThreads, currentID: current, groupsDone: currentLayout.isSplit, workspaceWide: true
        )
        openKeyboardThread(direction.target(in: workspaceOrder, from: current), replacing: current)
      },
      cycleRecentThread: { direction in
        guard let current, keyboardThread?.id.rawValue == current else { return }
        let target = navigationSelection.cycleRecentThread(from: current, visible: visible, direction: direction)
        openKeyboardThread(target, replacing: current)
      }
    )
  }

  func openKeyboardThread(_ target: String?, replacing current: String) {
    guard let target, keyboardThread?.id.rawValue == current,
      let item = visibleThreads.first(where: { $0.id == target }) else { return }
    open(item, replacingThread: true)
  }

  func toggleHomeSidebar() {
    if !currentLayout.isSplit { path = NavigationPath(); return }
    if horizontalSizeClass == .compact {
      preferredCompactColumn = preferredCompactColumn == .detail ? .sidebar : .detail
    } else if currentLayout.usesOverlaySidebar { isOverlaySidebarVisible.toggle() }
    else { isDockedSidebarVisible.toggle() }
  }
}
