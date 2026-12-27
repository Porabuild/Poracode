import SwiftUI

enum SettingsHostSplitDestination: Hashable, Sendable {
  case core(SettingsScreenRoute)
  case schedules
  case prWatches
  case hostUpdate
  case skills
  case crews
  case sessionImport
  case git
  case threads
  case archived
  case environments
  case plugins
  case search
  case experimental
  case globalMCP
  case integrations

  var refreshRoute: SettingsScreenRoute {
    switch self {
    case .core(let route): route
    case .git, .threads, .search, .experimental: .workspace
    default: .agents
    }
  }
}

struct SettingsHostView: View {
  @Bindable var session: AppSession
  let selection: SettingsHostSelection?

  @State private var composition: SettingsComposition
  @State private var selectedDestination: SettingsHostSplitDestination?
  @State private var selectedSearchField: SettingsSearchField?
  @State private var query = SettingsProfileQuerySelection()
  @State private var settingsQuery = ""
  private let gateway: any SettingsSessionGateway
  private let usesStackNavigation: Bool

  init(
    session: AppSession,
    selection: SettingsHostSelection?,
    gateway: any SettingsSessionGateway,
    initialRoute: SettingsScreenRoute? = nil,
    usesStackNavigation: Bool = false
  ) {
    self.session = session
    self.selection = selection
    self.gateway = gateway
    self.usesStackNavigation = usesStackNavigation
    _composition = State(initialValue: SettingsComposition(gateway: gateway))
    _selectedDestination = State(initialValue: .core(initialRoute ?? .agents))
  }

  @ViewBuilder
  var body: some View {
    Group {
      if usesStackNavigation {
        stackList
      } else {
        NavigationSplitView {
          splitList
        } detail: {
          if let destination = selectedDestination {
            NavigationStack {
              destinationView(destination)
                .environment(\.settingsSearchField, selectedSearchField)
            }
            .id(destination)
          } else {
            ContentUnavailableView(SettingsUIStrings.title, systemImage: "gearshape")
          }
        }
        .navigationSplitViewStyle(.balanced)
        .onChange(of: selectedDestination) { _, _ in
          if !NativeSettingsSearch.isActive(settingsQuery) {
            selectedSearchField = nil
          }
        }
      }
    }
    .task(id: activationIdentity) {
      composition.activate(activeSelection)
      guard composition.document.document == nil else { return }
      switch composition.document.state {
      case .idle, .failed:
        await composition.refresh(route: .workspace, query: SettingsProfileQuery())
      case .loading, .loaded: break
      }
    }
    .overlay(alignment: .bottom) {
      SettingsMutationBanner(
        notice: composition.mutationNotice,
        failure: composition.mutationFailure,
        dismiss: composition.clearMutationFeedback
      )
      .padding()
    }
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        HostSelectionMenu(session: session)
      }
    }
  }

  private var splitList: some View {
    List(selection: $selectedDestination) {
      indexRows(stackNavigation: false)
    }
    .navigationTitle(SettingsUIStrings.desktopSettingsTitle)
    .listStyle(.sidebar)
    .searchable(
      text: $settingsQuery,
      placement: .navigationBarDrawer(displayMode: .always),
      prompt: SettingsUIStrings.search
    )
  }

  private var stackList: some View {
    List {
      indexRows(stackNavigation: true)
    }
    .navigationTitle(SettingsUIStrings.desktopSettingsTitle)
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .searchable(
      text: $settingsQuery,
      placement: .navigationBarDrawer(displayMode: .always),
      prompt: SettingsUIStrings.search
    )
  }

  @ViewBuilder private func indexRows(stackNavigation: Bool) -> some View {
    if NativeSettingsSearch.isActive(settingsQuery) {
      SettingsSearchResults(
        session: session,
        selection: activeSelection,
        gateway: gateway,
        query: settingsQuery,
        desktopOnly: true,
        offersExperiments: offersExperiments,
        onSelect: stackNavigation ? nil : { selectSearchHit($0) }
      ) { EmptyView() }
    } else {
      routeSections(stackNavigation: stackNavigation)
    }
  }

  @ViewBuilder
  private func routeSections(stackNavigation: Bool) -> some View {
    hostHeader
    Section(SettingsUIStrings.selectSection) {
      coreLink(.profile, stackNavigation: stackNavigation)
      coreLink(.usage, stackNavigation: stackNavigation)
      hostLink(
        .schedules,
        title: RemoteIntegrationsStrings.schedules,
        description: RemoteIntegrationsStrings.schedulesDescription,
        systemImage: "calendar.badge.clock",
        stackNavigation: stackNavigation
      )
      hostLink(
        .prWatches,
        title: RemoteIntegrationsStrings.prWatches,
        systemImage: "arrow.triangle.branch",
        identifier: "native-e2e.settings.pr-watches",
        stackNavigation: stackNavigation
      )
      hostLink(
        .hostUpdate,
        title: RemoteIntegrationsStrings.update,
        systemImage: "arrow.down.circle",
        identifier: "native-e2e.settings.host-update",
        stackNavigation: stackNavigation
      )
      coreLink(.generation, stackNavigation: stackNavigation)
      hostLink(
        .skills,
        title: SettingsIntegrationsStrings.skills,
        description: SettingsUIStrings.skillsDescription,
        systemImage: "wand.and.stars",
        identifier: "native-e2e.settings.skills",
        stackNavigation: stackNavigation
      )
      coreLink(.memory, stackNavigation: stackNavigation)
      hostLink(
        .globalMCP,
        title: ProjectSettingsStrings.mcpServers,
        systemImage: "server.rack",
        identifier: "native-e2e.settings.global-mcp",
        stackNavigation: stackNavigation
      )
      hostLink(
        .plugins,
        title: SettingsUIStrings.pluginsTitle,
        description: SettingsUIStrings.pluginsDescription,
        systemImage: "puzzlepiece",
        identifier: "native-e2e.settings.plugins",
        stackNavigation: stackNavigation
      )
      coreLink(.agents, stackNavigation: stackNavigation)
      hostLink(
        .crews,
        title: CrewStrings.title,
        systemImage: "person.2",
        identifier: "native-e2e.settings.crews",
        stackNavigation: stackNavigation
      )
      hostLink(
        .sessionImport,
        title: SessionImportStrings.navigationTitle,
        systemImage: "tray.and.arrow.down",
        identifier: "native-e2e.settings.import",
        stackNavigation: stackNavigation
      )
    }

    Section(SettingsUIStrings.configurationSection) {
      hostLink(
        .git,
        title: SettingsUIStrings.gitTitle,
        description: SettingsUIStrings.gitDescription,
        systemImage: "arrow.triangle.branch",
        identifier: "native-e2e.settings.git",
        stackNavigation: stackNavigation
      )
      coreLink(.workspace, stackNavigation: stackNavigation)
      hostLink(
        .threads,
        title: SettingsUIStrings.threadsTitle,
        description: SettingsUIStrings.threadsDescription,
        systemImage: "bubble.left.and.bubble.right",
        identifier: "native-e2e.settings.threads",
        stackNavigation: stackNavigation
      )
      hostLink(
        .search,
        title: SettingsUIStrings.searchTitle,
        description: SettingsUIStrings.searchDescription,
        systemImage: "magnifyingglass",
        identifier: "native-e2e.settings.search",
        stackNavigation: stackNavigation
      )
      if offersExperiments {
        hostLink(
          .experimental,
          title: SettingsUIStrings.experimentalTitle,
          systemImage: "testtube.2",
          identifier: "native-e2e.settings.experimental",
          stackNavigation: stackNavigation
        )
      }
      hostLink(
        .archived,
        title: ArchivedThreadsStrings.title,
        description: ArchivedThreadsStrings.description,
        systemImage: "archivebox",
        identifier: "native-e2e.settings.archived",
        stackNavigation: stackNavigation
      )
      if offersEnvironments {
        hostLink(
          .environments,
          title: EnvironmentStrings.title,
          description: EnvironmentStrings.subtitle,
          systemImage: "server.rack",
          stackNavigation: stackNavigation
        )
        .accessibilityLabel(EnvironmentStrings.title)
      }
    }
  }

  private var offersEnvironments: Bool {
    guard let connectionId = session.selectedConnectionId else { return false }
    return session.hosts.first(where: { $0.connectionId == connectionId })?
      .hostCapabilities?.offersHostOwnedEnvironments == true
  }

  @ViewBuilder
  private var hostHeader: some View {
    Section(SettingsUIStrings.selectedHost) {
      if let selection = activeSelection {
        Label(selection.name, systemImage: "desktopcomputer")
          .font(.body.weight(.medium))
        if selection.gate(.sessionOperate) != nil {
          Label(SettingsUIStrings.readOnly, systemImage: "lock")
            .font(.caption)
            .foregroundStyle(.secondary)
        }
      } else {
        Label(
          SettingsUIStrings.unavailable,
          systemImage: "desktopcomputer.trianglebadge.exclamationmark"
        )
        .foregroundStyle(.secondary)
      }
    }
  }

  @ViewBuilder
  private func coreLink(_ route: SettingsScreenRoute, stackNavigation: Bool) -> some View {
    hostLink(
      .core(route),
      title: SettingsUIStrings.routeTitle(route),
      description: SettingsUIStrings.routeDescription(route),
      systemImage: route.searchSymbol,
      identifier: "native-e2e.settings.\(route.rawValue)",
      stackNavigation: stackNavigation
    )
    .accessibilityHint(SettingsUIStrings.routeDescription(route))
  }

  @ViewBuilder
  private func hostLink(
    _ destination: SettingsHostSplitDestination,
    title: String,
    description: String? = nil,
    systemImage: String,
    identifier: String? = nil,
    stackNavigation: Bool
  ) -> some View {
    let label = DeviceSettingsLabel(title: title, description: description, systemImage: systemImage)
    let link = Group {
      if stackNavigation {
        NavigationLink {
          destinationView(destination)
        } label: {
          label
        }
      } else {
        NavigationLink(value: destination) {
          label
        }
      }
    }
    if let identifier {
      link.accessibilityIdentifier(identifier)
    } else {
      link
    }
  }

  @ViewBuilder
  private func destinationView(_ destination: SettingsHostSplitDestination) -> some View {
    switch destination {
    case .core(let route):
      SettingsRouteView(
        session: session,
        route: route,
        selection: activeSelection,
        composition: composition,
        query: $query
      )
      .toolbar {
        if usesStackNavigation && (route == .activity || route == .tokens) {
          ToolbarItem(placement: .topBarTrailing) {
            HostSelectionMenu(session: session)
          }
        }
      }
    case .schedules:
      RemoteIntegrationsSessionView(
        session: session,
        initialRoute: .schedules,
        embeddedInNavigationStack: true
      )
    case .prWatches:
      RemoteIntegrationsSessionView(
        session: session,
        initialRoute: .prWatches,
        embeddedInNavigationStack: true
      )
    case .hostUpdate:
      RemoteIntegrationsSessionView(
        session: session,
        initialRoute: .update,
        embeddedInNavigationStack: true
      )
    case .skills:
      SettingsIntegrationsSessionView(
        session: session,
        initialRoute: .skills,
        embeddedInNavigationStack: true,
        allowsRouteSelection: false
      )
    case .crews:
      CrewsSettingsView(session: session)
    case .sessionImport:
      SessionImportView(session: session)
    case .git:
      GitSettingsView(session: session)
    case .threads:
      ThreadsSettingsHostView(session: session)
    case .archived:
      ArchivedThreadsView(session: session)
    case .environments:
      if let connectionId = session.selectedConnectionId {
        EnvironmentsView(session: session, boundConnectionId: connectionId)
          .id(connectionId)
      }
    case .plugins:
      HostPluginsManagementView { await session.currentBoundAPIClient() }
    case .experimental:
      SettingsExperimentalView(session: session)
    case .search:
      SettingsSearchHostPage(session: session)
    case .globalMCP:
      GlobalMCPSettingsView(session: session)
    case .integrations:
      SettingsIntegrationsSessionView(
        session: session,
        embeddedInNavigationStack: true,
        allowsRouteSelection: true
      )
    }
  }

  private func selectSearchHit(_ hit: SettingsSearchHit) {
    selectedSearchField = hit.id.field
    switch hit.id.destination {
    case .host(let route): selectedDestination = .core(route)
    case .device(.git): selectedDestination = .git
    case .threads: selectedDestination = .threads
    case .skills: selectedDestination = .skills
    case .device(.crews): selectedDestination = .crews
    case .device(.archived): selectedDestination = .archived
    case .device(.sessionImport): selectedDestination = .sessionImport
    case .schedules: selectedDestination = .schedules
    case .prWatches: selectedDestination = .prWatches
    case .hostUpdate: selectedDestination = .hostUpdate
    case .environments: selectedDestination = .environments
    case .plugins: selectedDestination = .plugins
    case .search: selectedDestination = .search
    case .experimental: selectedDestination = .experimental
    case .globalMCP: selectedDestination = .globalMCP
    case .integrations: selectedDestination = .integrations
    default: break
    }
  }

  private var offersExperiments: Bool {
    composition.selection == activeSelection && composition.gate(.sessionRead) == nil
      && composition.document.document?.experimentalRuntime?.visible == true
  }

  private var activationIdentity: SettingsRefreshIdentity {
    SettingsRefreshIdentity(
      selection: activeSelection,
      route: selectedDestination?.refreshRoute ?? .agents,
      query: query[activeSelection?.lease.connectionID]
    )
  }

  private var activeSelection: SettingsHostSelection? {
    guard session.selectedConnectionId != nil else { return selection }
    return session.currentSettingsHostSelection
  }
}
