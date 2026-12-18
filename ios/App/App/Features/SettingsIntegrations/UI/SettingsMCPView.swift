import SwiftUI

struct SettingsMCPView: View {
  enum Source: String, CaseIterable, Identifiable {
    case user
    case workspace
    case wsl
    var id: Self { self }
  }

  let controller: SettingsIntegrationsMCPController
  let oauth: SettingsIntegrationsOAuthController
  let canOperate: Bool
  let onImport: ((SettingsMCPServer) -> Void)?
  let onUpdateConfigured: ((SettingsMCPServer) -> Void)?
  @State private var source = Source.user
  @State private var toolServer: SettingsMCPServer?

  init(
    controller: SettingsIntegrationsMCPController,
    oauth: SettingsIntegrationsOAuthController,
    canOperate: Bool,
    onImport: ((SettingsMCPServer) -> Void)?,
    onUpdateConfigured: ((SettingsMCPServer) -> Void)?,
    preferredSource: Source = .user
  ) {
    self.controller = controller
    self.oauth = oauth
    self.canOperate = canOperate
    self.onImport = onImport
    self.onUpdateConfigured = onUpdateConfigured
    _source = State(initialValue: preferredSource)
  }

  var body: some View {
    List {
      oauthStatus
      Section(SettingsIntegrationsStrings.source) {
        Picker(SettingsIntegrationsStrings.source, selection: $source) {
          Text(SettingsIntegrationsStrings.user).tag(Source.user)
          Text(SettingsIntegrationsStrings.workspace).tag(Source.workspace)
          if controller.access?.context.projectLocation?.distro != nil {
            Text(SettingsIntegrationsStrings.wslUser).tag(Source.wsl)
          }
        }
        .pickerStyle(.segmented)
      }
      if !controller.configuredServers.isEmpty {
        Section {
          ForEach(controller.configuredServers) { server in serverRow(server) }
        } header: {
          Text(SettingsIntegrationsStrings.configured)
        } footer: {
          Text(SettingsIntegrationsStrings.readOnlyConfigured)
        }
      }
      ForEach(controller.groups) { group in
        Section(group.providerLabel) {
          ForEach(group.servers) { candidate in candidateRow(candidate) }
        }
      }
      SettingsIntegrationsLoadView(
        state: controller.discoveryState,
        empty: controller.groups.allSatisfy(\.servers.isEmpty),
        emptyMessage: SettingsIntegrationsStrings.noMCPServers
      )
      .listRowBackground(Color.clear)
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .navigationTitle(SettingsIntegrationsStrings.mcpServers)
    .toolbar { refreshButton }
    .task(id: discoveryTaskIdentity) { await discover() }
    .sheet(item: $toolServer) { server in
      toolSheet(server)
    }
  }

  private var oauthStatus: some View {
    SettingsMCPOAuthStatusView(lifecycle: oauth.lifecycle, cancel: oauth.cancel)
  }

  private func candidateRow(_ candidate: SettingsExternalMCPServer) -> some View {
    let server = controller.server(from: candidate)
    let configured = controller.configuredServers.contains {
      $0.name.localizedCaseInsensitiveCompare(server.name) == .orderedSame
    }
    return VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(candidate.name).font(.headline)
        Spacer()
        if let reason = candidate.unsupportedReason, !reason.isEmpty {
          Image(systemName: "exclamationmark.shield")
            .accessibilityLabel(SettingsIntegrationsStrings.unsupportedImport)
        }
      }
      HStack {
        serverActions(server, unsupported: candidate.unsupportedReason != nil)
        if let onImport {
          Button(
            configured
              ? SettingsIntegrationsStrings.configured : SettingsIntegrationsStrings.importSkill
          ) {
            onImport(server)
          }
          .poracodeSurfaceButtonStyle()
          .controlSize(.small)
          .disabled(configured || candidate.unsupportedReason != nil)
        }
      }
      probeSummary(server)
    }
    .padding(.vertical, 4)
  }

  private func serverRow(_ server: SettingsMCPServer) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(server.name).font(.headline)
      if !server.descriptionText.isEmpty {
        Text(server.descriptionText).foregroundStyle(.secondary)
      }
      serverActions(server, unsupported: false)
      probeSummary(server)
    }
    .padding(.vertical, 4)
  }

  private func serverActions(_ server: SettingsMCPServer, unsupported: Bool) -> some View {
    HStack {
      Button(
        controller.probingServerID == server.id
          ? SettingsIntegrationsStrings.probing : SettingsIntegrationsStrings.probe
      ) {
        Task { await controller.probe(server) }
      }
      .disabled(!canOperate || unsupported || controller.probingServerID != nil)
      if server.transport.endpointURL != nil {
        if oauth.isAuthenticated(server) {
          Button(SettingsIntegrationsStrings.clearSignIn, role: .destructive) {
            Task { await oauth.clear(server: server) }
          }
          .tint(.red)
        } else {
          Button(SettingsIntegrationsStrings.signIn) {
            Task { await oauth.start(server: server) }
          }
        }
      }
      Spacer()
    }
    .poracodeSurfaceButtonStyle()
    .controlSize(.small)
    .disabled(!canOperate || unsupported)
  }

  @ViewBuilder private func probeSummary(_ server: SettingsMCPServer) -> some View {
    if let result = controller.probeResults[server.id] {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 8) {
          Label(probeStatus(result), systemImage: probeSymbol(result))
          Spacer(minLength: 4)
          Text(
            Measurement(value: Double(result.latencyMs), unit: UnitDuration.milliseconds)
              .formatted(.measurement(width: .abbreviated))
          )
          .monospacedDigit()
        }
        HStack(spacing: 8) {
          Text(SettingsIntegrationsStrings.toolsCount(result.toolCount))
            .monospacedDigit()
          Spacer(minLength: 4)
          if result.tools?.isEmpty == false {
            Button(SettingsIntegrationsStrings.tools) {
              toolServer = server
            }
            .poracodeSurfaceButtonStyle()
            .controlSize(.small)
          }
        }
      }
      .font(.caption)
      .foregroundStyle(.secondary)
    } else if controller.probeFailures.contains(server.id) {
      Label(SettingsIntegrationsStrings.mutationFailed, systemImage: "exclamationmark.triangle")
        .font(.caption)
        .foregroundStyle(.secondary)
    }
  }

  private func toolSheet(_ server: SettingsMCPServer) -> some View {
    PoracodeDismissibleSheet(
      title: server.name,
      dismissTitle: SettingsUIStrings.done,
      dismissSystemImage: "checkmark",
      presentation: .form,
      usesGroupedListTheme: true,
      onDismiss: { toolServer = nil }
    ) {
      List(controller.probeResults[server.id]?.tools ?? [], id: \.self) { tool in
        Toggle(
          tool,
          isOn: Binding(
            get: {
              let current = currentConfiguredServer(for: server) ?? server
              return !(current.disabledTools ?? []).contains(tool)
            },
            set: { enabled in
              guard let onUpdateConfigured,
                let current = currentConfiguredServer(for: server)
              else { return }
              var disabled = Set(current.disabledTools ?? [])
              if enabled { disabled.remove(tool) } else { disabled.insert(tool) }
              onUpdateConfigured(current.replacingDisabledTools(disabled.sorted()))
            }
          )
        )
        .disabled(onUpdateConfigured == nil || currentConfiguredServer(for: server) == nil)
        .poracodeSwitchStyle()
      }
      .poracodeReadableListMargins(740)
    }
  }

  private func currentConfiguredServer(for server: SettingsMCPServer) -> SettingsMCPServer? {
    controller.configuredServers.first {
      $0.id == server.id
        && $0.name.localizedCaseInsensitiveCompare(server.name) == .orderedSame
    }
  }

  private func probeStatus(_ result: SettingsMCPProbeResult) -> String {
    switch result.status {
    case "available": SettingsIntegrationsStrings.available
    case "auth-required": SettingsIntegrationsStrings.authenticationRequired
    default: SettingsIntegrationsStrings.unavailable
    }
  }

  private func probeSymbol(_ result: SettingsMCPProbeResult) -> String {
    switch result.status {
    case "available": "checkmark.circle"
    case "auth-required": "person.badge.key"
    default: "xmark.circle"
    }
  }

  private func discover() async {
    guard let mapped = source.mcpSource(context: controller.access?.context) else { return }
    await controller.discover(mapped)
  }

  @ToolbarContentBuilder private var refreshButton: some ToolbarContent {
    ToolbarItem(placement: .primaryAction) {
      Button {
        Task {
          await discover()
          await oauth.refreshStatus()
        }
      } label: {
        Label(SettingsIntegrationsStrings.refresh, systemImage: "arrow.clockwise")
      }
    }
  }

  private var discoveryTaskIdentity: MCPDiscoveryTaskIdentity {
    MCPDiscoveryTaskIdentity(source: source, context: controller.access?.context)
  }
}

extension SettingsMCPView.Source {
  func mcpSource(context: SettingsIntegrationsContext?) -> SettingsMCPExternalSource? {
    switch self {
    case .user:
      return .user
    case .workspace:
      return context?.projectLocation.map(SettingsMCPExternalSource.workspace)
    case .wsl:
      guard let distro = context?.projectLocation?.distro else { return nil }
      return .wslUser(distro: distro)
    }
  }
}

private struct MCPDiscoveryTaskIdentity: Hashable {
  let source: SettingsMCPView.Source
  let context: SettingsIntegrationsContext?
}

extension SettingsMCPServer {
  fileprivate func replacingDisabledTools(_ value: [String]) -> SettingsMCPServer {
    SettingsMCPServer(
      id: id,
      name: name,
      descriptionText: descriptionText,
      enabled: enabled,
      timeoutMs: timeoutMs,
      disabledTools: value.isEmpty ? nil : value,
      transport: transport
    )
  }
}

/// Shared authorization feedback for configured and discovered MCP tools.
struct SettingsMCPOAuthStatusView: View {
  let lifecycle: SettingsMCPOAuthLifecycle
  let cancel: () -> Void

  @ViewBuilder var body: some View {
    switch lifecycle {
    case .waiting, .openingBrowser, .starting:
      Section {
        HStack {
          ProgressView()
          Text(SettingsIntegrationsStrings.waitingForAuthorization)
          Spacer()
          Button(SettingsIntegrationsStrings.cancel) { cancel() }
        }
      }
    case .authorized:
      Section {
        Label(SettingsIntegrationsStrings.authorized, systemImage: "checkmark.shield")
      }
    case .paused:
      Section {
        Label(SettingsIntegrationsStrings.authorizationPaused, systemImage: "pause.circle")
      }
    case .timedOut:
      Section {
        Label(
          SettingsIntegrationsStrings.authorizationTimedOut,
          systemImage: "clock.badge.exclamationmark")
      }
    case .failed(let failure):
      Section {
        Label(SettingsIntegrationsStrings.failure(failure), systemImage: "exclamationmark.triangle")
      }
    default:
      EmptyView()
    }
  }

}
