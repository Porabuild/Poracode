import SwiftUI

struct RichChatControlPanel: View {
  let suite: RichChatControllerSuite
  var thread: RemoteThread? = nil
  var project: RemoteProject? = nil
  let projectLocation: ProjectLocation?
  var gitSummary: GitThreadSummary? = nil
  let agentStatus: AgentStatusRecord?
  let config: [String: RichJSON]
  let canOperate: Bool
  let canResolveRequests: Bool
  let refreshAuthentication: @MainActor () async -> Void
  var providerUsage: RichChatProviderUsagePresentation? = nil
  var providerUsageState: SettingsLoadState = .idle
  var refreshProviderUsage: (@MainActor () async -> Void)? = nil
  var galleryImages: [RichImagePresentation] = []
  var galleryVideos: [RichVideoPresentation] = []
  var galleryIdentity: String = ""
  var crewStatuses: [AgentStatusRecord] = []
  var savedCrews: [SavedCrew] = []
  var openCrew: (() -> Void)?
  var workflowActivity: WorkflowActivityStore? = nil
  var openProjectFile: RichChatProjectFileOpener? = nil
  var onPullRequestAction: (@MainActor (RemoteThreadPullRequestLink, RichChatPullRequestAction) async -> GitHubOperationsFailure?)? = nil
  var onUnlinkPullRequest: (@MainActor (RemoteThreadPullRequestLink) async -> Void)? = nil

  @AppStorage("ios.layout.inspectorCards.v1") private var storedPreferences = ""
  @AppStorage(SettingsUsageDisplayPreferences.storageKey, store: .standard)
  private var storedUsageDisplay = Data()
  @State private var isRefreshingAuthentication = false

  private var items: [RichRuntimeItem] { suite.transcript.state.transcript?.itemsInOrder ?? [] }
  private var goal: RichGoalPresentation? { RichChatPresentation.latestGoal(in: items) }
  private var plan: RichPlanPresentation? { RichChatPresentation.latestActivePlan(in: items) }
  private var agents: [RichDelegatedAgentPresentation] {
    let delegated = RichChatPresentation.activeDelegatedAgents(in: items)
    guard let workflowActivity else { return delegated }
    return delegated.filter { $0.kind != .workflow }
      + workflowActivity.delegatedPresentations(for: suite.transcript.state.target)
  }
  private var crew: ThreadCrewBinding? { ThreadCrewBinding(wire: config["crew"]?.jsonValue) }
  private var tasks: [RichBackgroundTaskPresentation] {
    (suite.transcript.state.backgroundTasks ?? []).map(RichBackgroundTaskPresentation.init)
  }
  private var filesAndArtifacts: RichChatThreadFilesAndArtifacts {
    RichChatThreadFilesAndArtifacts.extract(from: items)
  }
  private var changesPresentation: RichChatChangesPresentation {
    RichChatChangesPresentation(
      thread: thread,
      project: project,
      gitSummary: gitSummary
    )
  }
  private var threadInfoPresentation: RichChatThreadInfoPresentation {
    RichChatThreadInfoPresentation(
      thread: thread,
      project: project,
      projectLocation: projectLocation,
      gitSummary: gitSummary
    )
  }
  private var contextPresentation: RichChatContextPresentation {
    RichChatContextPresentation(usage: suite.transcript.state.contextUsage)
  }
  private var usageDisplayPreferences: SettingsUsageDisplayPreferences {
    SettingsUsageDisplayPreferences.decoded(storedUsageDisplay) ?? SettingsUsageDisplayPreferences()
  }
  private var usageSummary: RichChatProviderUsageSummary? {
    providerUsage.flatMap {
      RichChatProviderUsageSummary(
        presentation: $0,
        displayMode: usageDisplayPreferences.usageDisplayMode,
        showEstimatedCost: usageDisplayPreferences.showEstimatedCost
      )
    }
  }
  private var preferences: Binding<RichChatInspectorPreferences> {
    Binding(
      get: { RichChatInspectorPreferences(stored: storedPreferences) },
      set: { storedPreferences = $0.encoded }
    )
  }

  private var visibleOrder: [RichChatInspectorSectionID] {
    preferences.wrappedValue.order.filter { id in
      switch id {
      case .goal: goal != nil
      case .plan: plan != nil
      case .crew: crew != nil
      case .agents: !agents.isEmpty
      case .backgroundTasks: !tasks.isEmpty
      case .media: !galleryImages.isEmpty || !galleryVideos.isEmpty
      case .files: !filesAndArtifacts.files.isEmpty
      case .artifacts: !filesAndArtifacts.artifacts.isEmpty
      case .changes: changesPresentation.isVisible
      case .info: thread != nil || project != nil
      case .context: thread != nil
      case .usage: providerUsage != nil
      }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let transcript = suite.transcript.state.transcript {
        let recentErrors = RichChatPresentation.recentErrors(in: transcript.itemsInOrder)
        if RichChatPresentation.authenticationRequired(agentStatus: agentStatus, recentErrors: recentErrors),
          let agentStatus {
          RichChatAuthenticationRequiredView(
            agentStatus: agentStatus, isRefreshing: isRefreshingAuthentication,
            refresh: refreshAuthenticationStatus
          )
        }
        RichChatRequestsView(
          requests: transcript.openRequests, controller: suite.requests,
          canResolve: canResolveRequests, surface: .inspector,
          conversation: suite.conversation, config: config,
          projectLocation: projectLocation, openProjectFile: openProjectFile
        )
        let errors = RichChatPresentation.visibleRecentErrors(recentErrors, agentStatus: agentStatus)
        if !errors.isEmpty { RichChatErrorsView(errors: errors) }
      }
      ForEach(visibleOrder) { id in
        RichChatInspectorSection(
          id: id,
          title: title(for: id),
          accessibilitySummary: accessibilitySummary(for: id),
          preferences: preferences,
          visibleOrder: visibleOrder
        ) {
          sectionIcon(for: id)
        } headerSummary: { collapsed in
          sectionHeaderSummary(for: id, collapsed: collapsed)
        } content: {
          sectionContent(id)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder
  private func sectionIcon(for id: RichChatInspectorSectionID) -> some View {
    if id == .goal, let goal {
      RichChatGoalStatusIcon(status: goal.status)
    } else if id == .usage, let providerUsage {
      HomeProviderIcon(kind: providerUsage.providerID, agentLabel: providerUsage.label)
        .frame(width: 14, height: 14)
    } else {
      Image(systemName: icon(for: id)).font(.caption).foregroundStyle(.secondary)
    }
  }

  @ViewBuilder
  private func sectionHeaderSummary(for id: RichChatInspectorSectionID, collapsed: Bool) -> some View {
    switch id {
    case .changes:
      if collapsed {
        RichChatChangesHeaderSummary(presentation: changesPresentation)
      }
    case .info:
      if collapsed, let summaryText = threadInfoPresentation.collapsedSummaryText {
        RichChatThreadInfoSummaryPill(
          text: summaryText,
          isBranch: threadInfoPresentation.collapsedSummaryIsBranch
        )
      }
    case .context:
      if collapsed {
        RichChatContextHeaderSummary(presentation: contextPresentation)
      }
    case .usage:
      if collapsed, let usageSummary {
        RichChatProviderUsageHeaderSummary(
          summary: usageSummary,
          displayMode: usageDisplayPreferences.usageDisplayMode
        )
      }
    case .goal, .plan, .crew, .agents, .backgroundTasks, .media, .files, .artifacts:
      if let text = textSummary(for: id) {
        Text(text)
          .font(.caption.monospacedDigit())
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
    }
  }

  @ViewBuilder
  private func sectionContent(_ id: RichChatInspectorSectionID) -> some View {
    switch id {
    case .goal:
      RichChatGoalSteerView(
        items: items,
        pendingSteer: nil,
        config: config,
        controller: suite.conversation,
        canOperate: canOperate,
        embedded: true
      )
    case .plan:
      if let plan { RichChatPlanView(plan: plan, embedded: true) }
    case .crew:
      if let crew {
        CrewInspectorCard(
          binding: crew,
          lead: .init(
            agentKind: thread?.agentKind ?? agentStatus?.kind ?? "",
            model: config["model"]?.stringValue ?? "",
            effort: config["effort"]?.stringValue,
            fast: config["fast"]?.boolValue,
            contextSize: config["contextSize"]?.stringValue
          ),
          statuses: crewStatuses.isEmpty ? [agentStatus].compactMap { $0 } : crewStatuses,
          saved: savedCrews.first { $0.id == crew.crewID },
          items: items,
          openCrew: openCrew
        )
      }
    case .agents:
      RichChatDelegatedAgentsView(
        agents: agents, embedded: true, watchController: suite.delegatedWatch
      )
    case .backgroundTasks:
      RichChatBackgroundTasksPanel(suite: suite, tasks: tasks, canOperate: canOperate, embedded: true)
    case .changes:
      RichChatChangesCard(
        presentation: changesPresentation,
        onPullRequestAction: canOperate ? onPullRequestAction : nil,
        onUnlinkPullRequest: canOperate ? onUnlinkPullRequest : nil
      )
    case .info:
      RichChatThreadInfoCard(
        thread: thread,
        project: project,
        projectLocation: projectLocation,
        gitSummary: gitSummary,
        embedded: true
      )
    case .context:
      RichChatContextIndicator(usage: suite.transcript.state.contextUsage, showsHeader: false)
        .padding(12)
    case .usage:
      if let providerUsage {
        RichChatProviderUsageCard(
          presentation: providerUsage,
          state: providerUsageState,
          refresh: refreshProviderUsage
        )
      }
    case .media:
      RichChatMediaGallery(
        images: galleryImages, videos: galleryVideos, controller: suite.media,
        projectLocation: projectLocation, embedded: true
      ).id(galleryIdentity)
    case .files:
      RichChatFileCollectionCard(
        items: filesAndArtifacts.files,
        rowIcon: "doc.text",
        projectLocation: projectLocation,
        openProjectFile: openProjectFile
      )
    case .artifacts:
      RichChatFileCollectionCard(
        items: filesAndArtifacts.artifacts,
        rowIcon: "doc.text.magnifyingglass",
        projectLocation: projectLocation,
        openProjectFile: openProjectFile
      )
    }
  }

  private func title(for id: RichChatInspectorSectionID) -> String {
    switch id {
    case .goal: RichChatStrings.goal
    case .plan: RichChatStrings.plan
    case .crew: crew?.name ?? RichChatStrings.crew
    case .agents: RichChatStrings.delegatedAgents
    case .backgroundTasks: RichChatStrings.backgroundTasks
    case .changes: ToolPresentationStrings.label("changes")
    case .info: HomeStrings.threadInfo
    case .context: RichChatStrings.contextWindow
    case .usage: SettingsUIStrings.usageTitle
    case .media: RichChatStrings.media
    case .files: HomeStrings.files
    case .artifacts: RichChatStrings.artifacts
    }
  }

  private func icon(for id: RichChatInspectorSectionID) -> String {
    switch id {
    case .goal: "scope"
    case .plan: "list.bullet.clipboard"
    case .crew: "person.2"
    case .agents: "person.2"
    case .backgroundTasks: "gearshape.2"
    case .changes: "arrow.triangle.branch"
    case .info: "folder"
    case .context: "gauge.with.dots.needle.50percent"
    case .usage: "chart.bar"
    case .media: "photo.on.rectangle"
    case .files: "doc.text"
    case .artifacts: "doc.text.magnifyingglass"
    }
  }

  private func textSummary(for id: RichChatInspectorSectionID) -> String? {
    switch id {
    case .goal: goal.map { RichChatStrings.goalStatus($0.status) }
    case .plan: plan.map { "\($0.completedCount)/\($0.steps.count)" }
    case .crew: crewRunsSummary
    case .agents: agents.count.formatted()
    case .backgroundTasks: tasks.count.formatted()
    case .media: (galleryImages.count + galleryVideos.count).formatted()
    case .files: filesAndArtifacts.files.count.formatted()
    case .artifacts: filesAndArtifacts.artifacts.count.formatted()
    case .changes, .info, .context, .usage: nil
    }
  }

  private func accessibilitySummary(for id: RichChatInspectorSectionID) -> String? {
    switch id {
    case .changes:
      changesPresentation.hasLocalChanges
        ? "+\(changesPresentation.totalInsertions) −\(changesPresentation.totalDeletions)"
        : nil
    case .info: threadInfoPresentation.collapsedSummaryText
    case .context: contextPresentation.collapsedAccessibilitySummary
    case .usage: usageSummary?.accessibilityText
    default: textSummary(for: id)
    }
  }

  private var crewRunsSummary: String? {
    let runs = CrewRunPresentation.project(items)
    return runs.isEmpty ? nil : "\(runs.count { !$0.isRunning })/\(runs.count)"
  }

  private func refreshAuthenticationStatus() {
    guard !isRefreshingAuthentication else { return }
    isRefreshingAuthentication = true
    Task { await refreshAuthentication(); isRefreshingAuthentication = false }
  }
}
