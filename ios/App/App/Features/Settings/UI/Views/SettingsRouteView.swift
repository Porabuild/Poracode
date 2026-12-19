import SwiftUI

struct SettingsRouteView: View {
  @Bindable var session: AppSession
  let route: SettingsScreenRoute
  let selection: SettingsHostSelection?
  let composition: SettingsComposition
  @Binding var query: SettingsProfileQuerySelection
  var title: String? = nil

  var body: some View {
    Group {
      if (route == .generation || route == .memory || route == .workspace), composition.selection != selection {
        SettingsLoadingView()
      } else if route != .usage, !usesProfile, let failure = composition.gate(route.requiredCapability) {
        SettingsUnavailableView(failure: failure)
      } else {
        content
      }
    }
    .navigationTitle(title ?? SettingsUIStrings.routeTitle(route))
    #if os(iOS)
      .navigationBarTitleDisplayMode(.inline)
    #endif
    .task(id: refreshIdentity) {
      guard !Task.isCancelled else { return }
      composition.activate(selection)
      await composition.refresh(route: route, query: profileQuery.wrappedValue)
    }
  }

  @ViewBuilder
  private var content: some View {
    switch route {
    case .agents:
      SettingsAgentsView(
        session: session,
        connectionID: selection?.lease.connectionID,
        controller: composition.hostInformation,
        composition: composition,
        refresh: refresh
      )
    case .usage:
      SettingsUsageView(selection: selection, composition: composition, refresh: refresh)
    case .devices:
      SettingsDevicesView(controller: composition.hostInformation, refresh: refresh)
    case .activity:
      SettingsActivityView(controller: composition.profile, selection: selection, query: profileQuery, refresh: refresh)
    case .tokens:
      SettingsTokensView(controller: composition.profile, selection: selection, query: profileQuery, refresh: refresh)
    case .profile:
      SettingsProfileView(
        session: session, selection: selection, composition: composition,
        query: profileQuery, refresh: refresh
      )
    case .generation:
      SettingsGenerationView(
        composition: composition,
        agentStatuses: composition.hostInformation.agentStatuses,
        refresh: refresh
      )
    case .memory:
      SettingsMemoryView(
        composition: composition,
        agentStatuses: composition.hostInformation.agentStatuses,
        refresh: refresh,
        loadClient: { await session.currentBoundAPIClient() }
      )
    case .workspace:
      SettingsWorkspaceView(
        composition: composition,
        refresh: refresh,
        showsWSL: session.profile?.platform.map { ["windows", "win32"].contains($0.lowercased()) } ?? true
      )
    }
  }

  private var refreshIdentity: SettingsRefreshIdentity {
    SettingsRefreshIdentity(selection: selection, route: route, query: profileQuery.wrappedValue)
  }

  private var usesProfile: Bool {
    switch route {
    case .activity, .tokens, .profile: true
    default: false
    }
  }

  private var profileQuery: Binding<SettingsProfileQuery> {
    let owner = selection?.lease.connectionID
    return Binding(get: { query[owner] }, set: { query[owner] = $0 })
  }

  private func refresh() {
    let query = profileQuery.wrappedValue
    Task {
      guard composition.selection?.lease == selection?.lease else { return }
      await composition.refresh(route: route, query: query)
    }
  }
}
