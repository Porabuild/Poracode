import SwiftUI

extension RichChatThreadView {
  var isInspectorCurrentlyOpen: Bool {
    inspectorCapability.supportsInspector && (isInspectorVisible ?? inspectorCapability.defaultOpen)
  }

  func toggleInspector() {
    withAnimation(.snappy(duration: 0.22)) {
      isInspectorVisible = !(isInspectorVisible ?? inspectorCapability.defaultOpen)
      if rightPanelTab == .sideChat { retainedSideChat?.isPresented = isInspectorVisible == true }
    }
  }
}

/// Connects the thread's live state to the reusable inspector shell.
struct RichChatThreadInspector: View {
  let session: AppSession
  let pageState: RichChatThreadPageState
  let threadID: String
  @Binding var activeTab: RichChatRightPanelTab
  @Binding var actionDestination: ThreadDetailDestination?
  var sideChatEntry: SideChatEntry?
  var openSideChat: (() -> Void)?
  var hideSideChat: @MainActor @Sendable () -> Void = {}
  var newSideChat: () -> Void = {}
  var openProjectFile: RichChatProjectFileOpener? = nil

  var body: some View {
    RichChatRightPanelView(
      session: session,
      thread: pageState.thread,
      project: pageState.project,
      workspaceLocation: pageState.projectLocation,
      activationID: pageState.activationID,
      activeTab: $activeTab,
      openDestination: { actionDestination = $0 },
      sideChatEntry: sideChatEntry, openSideChat: openSideChat,
      hideSideChat: hideSideChat, newSideChat: newSideChat
    ) {
      RichChatControlPanel(
        suite: pageState.suite, thread: pageState.thread, project: pageState.project,
        projectLocation: pageState.projectLocation,
        gitSummary: session.gitSummary(forThread: threadID),
        agentStatus: pageState.agentStatus, config: pageState.config,
        canOperate: pageState.canOperate, canResolveRequests: pageState.canResolveRequests,
        refreshAuthentication: { await session.refreshSnapshot() },
        providerUsage: pageState.providerUsagePresentation,
        providerUsageState: pageState.providerUsageController.usageState,
        refreshProviderUsage: pageState.refreshProviderUsage,
        galleryImages: pageState.galleryImages, galleryVideos: pageState.galleryVideos,
        galleryIdentity: pageState.activationID,
        crewStatuses: session.state.replay.agentStatuses.ordered,
        savedCrews: pageState.inspectorSavedCrews,
        openCrew: pageState.canConfigureComposer && pageState.canOperate ? { pageState.openCrewRoster() } : nil,
        workflowActivity: session.workflowActivity,
        openProjectFile: openProjectFile,
        onPullRequestAction: pageState.canOperate ? { link, action in
          await runPullRequestAction(link, action: action)
        } : nil,
        onUnlinkPullRequest: pageState.canOperate ? { link in
          await unlinkPullRequest(link)
        } : nil
      )
    }
  }

  @MainActor
  private func runPullRequestAction(
    _ link: RemoteThreadPullRequestLink,
    action: RichChatPullRequestAction
  ) async -> GitHubOperationsFailure? {
    guard let connectionId = session.selectedConnectionId,
      let project = pageState.project,
      link.projectId == project.id
    else { return .notReady }
    let identity = ProjectIdentity(connectionId: connectionId, projectId: project.id)
    let source = ProjectWorkspaceSelectionSource(
      session: session,
      identity: identity,
      location: project.location
    )
    guard let context = source.gitHubOperationsContext else { return .notReady }
    let transport = GitHubOperationsExactHostTransportSource(
      credentials: session.deps.hostCatalog,
      contextProvider: { @MainActor in source.gitHubOperationsContext }
    )
    let gateway = SelectedGitHubOperationsGateway { lease in
      try await transport.selection(for: lease)
    }
    let number = Int64(link.number)
    let location = context.lease.location
    var useRebase = false
    if let encodedLocation = try? JSONDecoder().decode(
      GitHubJSONValue.self,
      from: JSONEncoder().encode(location)
    ),
      let repoDoc = try? await gateway.callForge(
        .forgeGetRepository,
        payload: GitHubDocument(value: .object(["projectLocation": encodedLocation])),
        lease: context.lease
      ),
      let repo = repoDoc["repository"]?.objectValue
    {
      if let expectedRepo = repo["repository"]?.stringValue,
        !expectedRepo.isEmpty,
        !link.repository.isEmpty,
        expectedRepo.lowercased() != link.repository.lowercased()
      {
        return .invalidResponse
      }
      if let caps = repo["capabilities"]?.objectValue {
        useRebase = caps["updateBranch"]?.boolValue == false && caps["rebaseBranch"]?.boolValue == true
      }
    }
    let request: GitHubOperationRequest = switch action {
    case .markReady:
      .ghMarkPrReady(.init(projectLocation: location, prNumber: number))
    case .updateBranch:
      .ghUpdatePrBranch(.init(projectLocation: location, prNumber: number, rebase: useRebase))
    case .close:
      .ghClosePr(.init(projectLocation: location, prNumber: number))
    case .reopen:
      .ghReopenPr(.init(projectLocation: location, prNumber: number))
    }
    var mutationFailure: GitHubOperationsFailure?
    do {
      _ = try await gateway.call(request, lease: context.lease)
    } catch is CancellationError {
      return nil
    } catch {
      let mapped = GitHubFailureMapper.map(error)
      if mapped != .ambiguousOutcome {
        return mapped
      }
      mutationFailure = mapped
    }
    _ = try? await gateway.call(
      .ghGetPrDetails(.init(projectLocation: location, prNumber: number)),
      lease: context.lease
    )
    return mutationFailure
  }

  @MainActor
  private func unlinkPullRequest(_ link: RemoteThreadPullRequestLink) async {
    guard let target = session.threadLifecycleTarget(threadID: threadID) else { return }
    let controller = session.makeThreadLifecycleController()
    await controller.unlinkPullRequest(
      projectID: link.projectId,
      repository: link.repository,
      prNumber: link.number,
      target: target
    )
  }
}

/// Switchable inspector column for wide / iPad landscape viewports,
/// bringing desktop panel switching (Thread info, Files, Git, Terminal, Browser,
/// Notes, Ports) directly beside the conversation.
struct RichChatRightPanelView<InfoContent: View>: View {
  @Bindable var session: AppSession
  let thread: RemoteThread?
  let project: RemoteProject?
  let workspaceLocation: ProjectLocation?
  let activationID: String
  @Binding var activeTab: RichChatRightPanelTab
  let openDestination: (ThreadDetailDestination) -> Void
  var sideChatEntry: SideChatEntry?
  var openSideChat: (() -> Void)?
  var hideSideChat: @MainActor @Sendable () -> Void = {}
  var newSideChat: () -> Void = {}
  @ViewBuilder let infoContent: () -> InfoContent

  @Environment(\.richChatInspectorVisible) private var isVisible
  @Environment(\.richChatInspectorWidth) private var panelWidth

  @State private var hasVisitedWorkspace = false
  @State private var workspaceMode: ProjectWorkspaceMode = .files
  @State private var expandedSheet: ExpandedSheet?

  private enum ExpandedSheet: Identifiable {
    case browser
    case ports(PortForwardingHostLease)

    var id: String {
      switch self {
      case .browser: "browser"
      case .ports(let lease): "ports:\(lease.connectionID.rawValue)"
      }
    }
  }

  private var hasProjectWorkspace: Bool {
    project != nil && workspaceLocation != nil && session.selectedConnectionId != nil
  }

  private var availableTabs: [RichChatRightPanelTab] {
    var tabs: [RichChatRightPanelTab] = [.info]
    if hasProjectWorkspace {
      tabs.append(contentsOf: [.files, .git, .terminal])
    }
    if session.currentBrowserMirrorAccess != nil {
      tabs.append(.browser)
    }
    if project != nil {
      tabs.append(.notes)
    }
    if session.currentPortForwardingAccess?.lease != nil {
      tabs.append(.ports)
    }
    if openSideChat != nil || sideChatEntry != nil { tabs.append(.sideChat) }
    return tabs
  }

  private var isWorkspaceTabActive: Bool {
    activeTab == .files || activeTab == .git
  }

  var body: some View {
    panelBody
      .environment(\.poracodeEmbeddedInInspector, true)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .poracodeFloatingBottomBar(clearance: 62) {
        RichChatRightPanelTabStrip(
          availableTabs: availableTabs,
          panelWidth: panelWidth,
          activeTab: $activeTab,
          expandAction: expandAction(for: activeTab)
        )
      }
      .onChange(of: activationID) { _, _ in
        hasVisitedWorkspace = false
        activeTab = .info
        workspaceMode = .files
        expandedSheet = nil
      }
      .onChange(of: activeTab, initial: true) { _, tab in
        switch tab {
        case .files:
          workspaceMode = .files
          hasVisitedWorkspace = true
        case .git:
          workspaceMode = .git
          hasVisitedWorkspace = true
        default:
          break
        }
      }
      .onChange(of: workspaceMode) { _, mode in
        guard isWorkspaceTabActive else { return }
        let target: RichChatRightPanelTab = mode == .git ? .git : .files
        if activeTab != target {
          activeTab = target
        }
      }
      .onChange(of: availableTabs) { _, tabs in
        if !tabs.contains(activeTab) {
          activeTab = .info
        }
      }
      .sheet(item: $expandedSheet) { target in
        switch target {
        case .browser:
          BrowserMirrorSessionView(session: session)
            .poracodePageSheetSizing()
            .nativeCommands(identity: "expanded-browser", blocksParentActions: true)
        case .ports(let lease):
          PortForwardingSessionView(session: session, lease: lease)
            .poracodePageSheetSizing()
        }
      }
  }

  @ViewBuilder
  private var panelBody: some View {
    ZStack {
      if hasVisitedWorkspace,
        let project,
        let connectionID = session.selectedConnectionId
      {
        ProjectWorkspaceSessionView(
          session: session,
          identity: project.identity(on: connectionID),
          location: project.location,
          workspaceLocation: workspaceLocation ?? project.location,
          originThreadID: thread?.id,
          entryPoint: .workspace(workspaceMode),
          showsModePicker: false,
          externalMode: $workspaceMode
        )
        .environment(\.horizontalSizeClass, .compact)
        .environment(\.richChatInspectorVisible, isVisible && isWorkspaceTabActive)
        .opacity(isWorkspaceTabActive ? 1 : 0)
        .allowsHitTesting(isWorkspaceTabActive)
        .accessibilityHidden(!isWorkspaceTabActive)
      }

      switch activeTab {
      case .info:
        ScrollView {
          infoContent()
            .padding(.horizontal, 12)
            .padding(.top, 8)
            .padding(.bottom, 16)
        }
      case .sideChat:
        if let sideChatEntry, isVisible {
          SideChatContentView(session: session, entry: sideChatEntry, hide: hideSideChat, newChat: newSideChat)
            .id(sideChatEntry.id)
        } else if let openSideChat {
          Button(SideChatStrings.newChat, systemImage: "bubble.left.and.bubble.right", action: openSideChat)
            .poracodeGlassButtonStyle()
        }
      case .files, .git:
        if !hasProjectWorkspace {
          infoUnavailable
        }
      case .terminal:
        if isVisible, let project {
          ProjectShellTerminalView(
            session: session,
            projectLocation: project.location,
            worktreePath: thread?.worktreePath
          )
        }
      case .notes:
        if isVisible, let project {
          ProjectNotesPageView(session: session, projectID: project.id)
        }
      case .ports:
        if isVisible, let lease = session.currentPortForwardingAccess?.lease {
          PortForwardingSessionView(
            session: session,
            lease: lease,
            embeddedInNavigationStack: true,
            showsHostSelection: false
          )
        }
      case .browser:
        if isVisible && session.currentBrowserMirrorAccess != nil {
          BrowserMirrorSessionView(
            session: session,
            embeddedInNavigationStack: true,
            showsHostSelection: false
          )
        }
      }
    }
  }

  private var infoUnavailable: some View {
    ScrollView {
      infoContent()
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 16)
    }
  }

  private func expandAction(for tab: RichChatRightPanelTab) -> (() -> Void)? {
    switch tab {
    case .info, .sideChat:
      nil
    case .files:
      hasProjectWorkspace ? { openDestination(.files) } : nil
    case .git:
      hasProjectWorkspace ? { openDestination(.git) } : nil
    case .terminal:
      hasProjectWorkspace ? { openDestination(.terminal) } : nil
    case .notes:
      project != nil ? { openDestination(.notes) } : nil
    case .browser:
      session.currentBrowserMirrorAccess != nil ? { expandedSheet = .browser } : nil
    case .ports:
      if let lease = session.currentPortForwardingAccess?.lease {
        { expandedSheet = .ports(lease) }
      } else {
        nil
      }
    }
  }
}
