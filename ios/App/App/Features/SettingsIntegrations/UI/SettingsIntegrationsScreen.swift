import SwiftUI

struct SettingsIntegrationsScreen: View {
  enum Route: String, CaseIterable, Hashable, Identifiable {
    case skills
    case mcp
    var id: Self { self }
  }

  let controller: SettingsIntegrationsComposition
  let selection: SettingsIntegrationsSelection?
  let projects: [SettingsIntegrationsProjectOption]
  @Binding var selectedProjectIdentity: ProjectIdentity?
  private let embeddedInNavigationStack: Bool
  private let allowsRouteSelection: Bool
  private let onSurfaceChange: ((String, Bool) -> Void)?
  private let onImportMCPServer: ((SettingsMCPServer) -> Void)?
  private let onUpdateMCPServer: ((SettingsMCPServer) -> Void)?
  private let loadClient: (@MainActor () async -> RemoteAPIClient?)?
  @State private var route: Route?

  init(
    controller: SettingsIntegrationsComposition,
    selection: SettingsIntegrationsSelection?,
    projects: [SettingsIntegrationsProjectOption],
    selectedProjectIdentity: Binding<ProjectIdentity?>,
    initialRoute: Route = .skills,
    embeddedInNavigationStack: Bool = false,
    allowsRouteSelection: Bool = false,
    onSurfaceChange: ((String, Bool) -> Void)? = nil,
    onImportMCPServer: ((SettingsMCPServer) -> Void)? = nil,
    onUpdateMCPServer: ((SettingsMCPServer) -> Void)? = nil,
    loadClient: (@MainActor () async -> RemoteAPIClient?)? = nil
  ) {
    self.controller = controller
    self.selection = selection
    self.projects = projects
    _selectedProjectIdentity = selectedProjectIdentity
    self.embeddedInNavigationStack = embeddedInNavigationStack
    self.allowsRouteSelection = allowsRouteSelection
    self.onSurfaceChange = onSurfaceChange
    self.onImportMCPServer = onImportMCPServer
    self.onUpdateMCPServer = onUpdateMCPServer
    self.loadClient = loadClient
    _route = State(initialValue: initialRoute)
  }

  @ViewBuilder
  var body: some View {
    if embeddedInNavigationStack && allowsRouteSelection {
      List {
        projectPicker
        Section {
          ForEach(Route.allCases) { item in
            NavigationLink {
              detail(for: item)
                .navigationTitle(label(item))
                .navigationBarTitleDisplayMode(.inline)
                .onAppear { onSurfaceChange?("detail:\(item.rawValue)", true) }
                .onDisappear { onSurfaceChange?("detail:\(item.rawValue)", false) }
            } label: {
              Label(label(item), systemImage: symbol(item))
            }
            .accessibilityIdentifier("native-e2e.integrations.\(item.rawValue)")
          }
        }
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(740)
      .navigationTitle(SettingsIntegrationsStrings.title)
      .navigationBarTitleDisplayMode(.inline)
    } else if embeddedInNavigationStack {
      detail(for: route ?? .skills)
        .navigationTitle(label(route ?? .skills))
        .navigationBarTitleDisplayMode(.inline)
    } else {
      NavigationSplitView {
        List(selection: $route) {
          projectPicker
          Section {
            ForEach(Route.allCases) { item in
              NavigationLink(value: item) {
                Label(label(item), systemImage: symbol(item))
              }
            }
          }
        }
        .navigationTitle(SettingsIntegrationsStrings.title)
        .listStyle(.sidebar)
      } detail: {
        detail(for: route ?? .skills)
      }
      .navigationSplitViewStyle(.balanced)
    }
  }

  private var projectPicker: some View {
    Section(SettingsIntegrationsStrings.project) {
      Picker(SettingsIntegrationsStrings.project, selection: $selectedProjectIdentity) {
        Text(SettingsIntegrationsStrings.global).tag(ProjectIdentity?.none)
        ForEach(projects) { project in
          Text(project.name).tag(ProjectIdentity?.some(project.id))
        }
      }
    }
  }

  @ViewBuilder private func detail(for activeRoute: Route) -> some View {
    if let failure = controller.failure(for: .read) {
      SettingsIntegrationsAccessView(failure: failure)
    } else {
      VStack(spacing: 0) {
        if let failure = controller.failure(for: .operate) {
          Label(SettingsIntegrationsStrings.failure(failure), systemImage: "lock")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .padding(.horizontal)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .poracodeBarBackground()
        }
        switch activeRoute {
        case .skills:
          SettingsSkillsView(
            controller: controller.skills,
            canOperate: controller.failure(for: .operate) == nil,
            loadClient: loadClient
          )
        case .mcp:
          SettingsMCPView(
            controller: controller.mcp,
            oauth: controller.oauth,
            canOperate: controller.failure(for: .operate) == nil,
            onImport: onImportMCPServer,
            onUpdateConfigured: onUpdateMCPServer,
            preferredSource: onImportMCPServer == nil ? .user : .workspace
          )
        }
      }
    }
  }

  private func label(_ route: Route) -> String {
    switch route {
    case .skills: SettingsIntegrationsStrings.skills
    case .mcp: SettingsIntegrationsStrings.mcpServers
    }
  }

  private func symbol(_ route: Route) -> String {
    switch route {
    case .skills: "wand.and.stars"
    case .mcp: "server.rack"
    }
  }
}
