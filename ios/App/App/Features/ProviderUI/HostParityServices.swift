import Foundation
import SwiftUI

// MARK: - Host Agent Updates, Account Resolution & ACP Registry Procedures (10 procedures)

enum HostAgentRegistryWire {
  static func call(procedure: String, payload: [String: Any], api: RemoteAPIClient) async throws -> [String: Any] {
    let body = try JSONSerialization.data(withJSONObject: ["procedure": procedure, "payload": payload])
    let data = try await api.requestData(path: "/api/git/call", method: "POST", jsonBody: body)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }

  static func getLatestAgentVersion(agentKind: String, api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "getLatestAgentVersion", payload: ["agentKind": agentKind], api: api)
  }

  static func updateAgentBinary(agentKind: String, api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "updateAgentBinary", payload: ["agentKind": agentKind], api: api)
  }

  static func resolveAgentAccount(agentKind: String, api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "resolveAgentAccount", payload: ["agentKind": agentKind], api: api)
  }

  static func listAcpRegistry(api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "listAcpRegistry", payload: [:], api: api)
  }

  static func installAcpRegistryAgent(agentId: String, api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "installAcpRegistryAgent", payload: ["agentId": agentId], api: api)
  }

  static func updateAcpRegistryAgent(agentId: String, api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "updateAcpRegistryAgent", payload: ["agentId": agentId], api: api)
  }

  static func removeAcpRegistryAgent(agentId: String, api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "removeAcpRegistryAgent", payload: ["agentId": agentId], api: api)
  }

  static func setAcpRegistryAgentAuth(agentId: String, auth: [String: Any], api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "setAcpRegistryAgentAuth", payload: ["agentId": agentId, "auth": auth], api: api)
  }

  static func authenticateAcpAgent(agentId: String, api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "authenticateAcpAgent", payload: ["agentId": agentId], api: api)
  }

  static func logoutAcpAgent(agentId: String, api: RemoteAPIClient) async throws -> [String: Any] {
    try await call(procedure: "logoutAcpAgent", payload: ["agentId": agentId], api: api)
  }

  static func readExternalFile(
    absolutePath: String,
    projectLocation: ProjectLocation?,
    api: RemoteAPIClient
  ) async throws -> String? {
    let resolvedLocation: [String: Any]
    if let projectLocation,
      let encoded = try? JSONEncoder().encode(projectLocation),
      let dict = try? JSONSerialization.jsonObject(with: encoded) as? [String: Any]
    {
      resolvedLocation = dict
    } else if absolutePath.contains("\\") || (absolutePath.count >= 2 && absolutePath[absolutePath.index(after: absolutePath.startIndex)] == ":") {
      resolvedLocation = ["kind": "windows", "path": absolutePath]
    } else {
      resolvedLocation = ["kind": "posix", "path": absolutePath]
    }
    let response = try await call(
      procedure: "readExternalFile",
      payload: [
        "projectLocation": resolvedLocation,
        "absolutePath": absolutePath,
      ],
      api: api
    )
    let result = (response["result"] as? [String: Any]) ?? response
    guard (result["status"] as? String) == "ready",
      let content = result["content"] as? String
    else { return nil }
    return content
  }
}

struct AcpRegistryEntry: Identifiable, Equatable {
  let id: String
  let name: String
  let description: String?
  let installed: Bool
  let version: String?
}

extension AppSession {
  /// Builds an authenticated `RemoteAPIClient` for the currently selected host,
  /// honoring parent-proxy environment authority and failing closed if missing.
  func currentBoundAPIClient() async -> RemoteAPIClient? {
    guard let selectedId = selectedConnectionId,
      let record = hosts.first(where: { $0.connectionId == selectedId }),
      let token = try? await deps.hostCatalog.token(for: record.connectionId),
      !token.isEmpty
    else { return nil }
    let environment = record.isDirectConnection
      ? nil
      : EnvironmentConnectionRegistry.shared.context(forEndpoint: record.httpBaseURL)
    if !record.isDirectConnection, environment == nil { return nil }
    return RemoteAPIClient(
      endpoint: record.httpBaseURL,
      accessToken: token,
      environment: environment
    )
  }
}

struct AcpRegistryManagementView: View {
  let loadClient: @MainActor () async -> RemoteAPIClient?
  @State private var resolvedAPI: RemoteAPIClient?
  @State private var entries: [AcpRegistryEntry] = []
  @State private var searchQuery = ""
  @State private var loading = false
  @State private var statusMessage: String?
  @State private var pendingRemoval: AcpRegistryEntry?

  init(api: RemoteAPIClient? = nil, loadClient: (@MainActor () async -> RemoteAPIClient?)? = nil) {
    self.loadClient = loadClient ?? { api }
  }

  private var filteredEntries: [AcpRegistryEntry] {
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return entries }
    return entries.filter { entry in
      entry.name.localizedCaseInsensitiveContains(trimmed)
        || entry.id.localizedCaseInsensitiveContains(trimmed)
        || (entry.description?.localizedCaseInsensitiveContains(trimmed) == true)
    }
  }

  var body: some View {
    List {
      if loading {
        ProgressView()
          .frame(maxWidth: .infinity)
          .listRowBackground(Color.clear)
      }
      if entries.isEmpty && !loading {
        ContentUnavailableView(
          SettingsUIStrings.acpRegistryEmpty,
          systemImage: "cpu"
        )
        .listRowBackground(Color.clear)
      } else if filteredEntries.isEmpty && !loading {
        ContentUnavailableView.search(text: searchQuery)
          .listRowBackground(Color.clear)
      }
      ForEach(filteredEntries) { entry in
        HStack(alignment: .top, spacing: 12) {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text(entry.name).font(.body.weight(.medium))
              if let version = entry.version, !version.isEmpty {
                Text(version).font(.caption).foregroundStyle(.secondary)
              }
            }
            if let description = entry.description, !description.isEmpty {
              Text(description)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(3)
            }
          }
          Spacer(minLength: 8)
          if entry.installed {
            Button(SettingsUIStrings.acpRegistryUpdate) {
              perform { try await HostAgentRegistryWire.updateAcpRegistryAgent(agentId: entry.id, api: $0) }
            }
            .buttonStyle(.borderless)
            .contentShape(Rectangle())
            Button(SettingsUIStrings.acpRegistryRemove, role: .destructive) {
              pendingRemoval = entry
            }
            .buttonStyle(.borderless)
            .contentShape(Rectangle())
          } else {
            Button(SettingsUIStrings.acpRegistryInstall) {
              perform { try await HostAgentRegistryWire.installAcpRegistryAgent(agentId: entry.id, api: $0) }
            }
            .buttonStyle(.borderless)
            .contentShape(Rectangle())
          }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
          if entry.installed {
            Button(SettingsUIStrings.acpRegistryRemove, systemImage: "trash", role: .destructive) {
              pendingRemoval = entry
            }
          }
        }
        .poracodeRowActions {
          if entry.installed {
            Button(SettingsUIStrings.acpRegistryUpdate, systemImage: "arrow.clockwise") {
              perform { try await HostAgentRegistryWire.updateAcpRegistryAgent(agentId: entry.id, api: $0) }
            }
            Button(SettingsUIStrings.acpRegistryRemove, systemImage: "trash", role: .destructive) {
              pendingRemoval = entry
            }
          } else {
            Button(SettingsUIStrings.acpRegistryInstall, systemImage: "arrow.down.circle") {
              perform { try await HostAgentRegistryWire.installAcpRegistryAgent(agentId: entry.id, api: $0) }
            }
          }
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(760)
    .searchable(
      text: $searchQuery,
      placement: .navigationBarDrawer(displayMode: .always),
      prompt: SettingsUIStrings.acpRegistrySearchPrompt
    )
    .navigationTitle(SettingsUIStrings.acpRegistry)
    .navigationBarTitleDisplayMode(.inline)
    .refreshable { await refresh() }
    .task { await refresh() }
    .overlay(alignment: .bottom) {
      if let statusMessage {
        PoracodeNoticeBanner(
          message: statusMessage,
          tone: .warning,
          dismissLabel: StateViewStrings.dismiss,
          onDismiss: { self.statusMessage = nil }
        )
        .padding()
      }
    }
    .confirmationDialog(
      SettingsUIStrings.acpRegistryRemoveTitle,
      isPresented: Binding(
        get: { pendingRemoval != nil },
        set: { if !$0 { pendingRemoval = nil } }
      ),
      titleVisibility: .visible,
      presenting: pendingRemoval
    ) { entry in
      Button(SettingsUIStrings.acpRegistryRemove, role: .destructive) {
        perform { try await HostAgentRegistryWire.removeAcpRegistryAgent(agentId: entry.id, api: $0) }
      }
      Button(SettingsUIStrings.cancel, role: .cancel) {}
    } message: { _ in
      Text(SettingsUIStrings.acpRegistryRemoveMessage)
    }
  }

  private func refresh() async {
    let api: RemoteAPIClient?
    if let resolvedAPI {
      api = resolvedAPI
    } else {
      api = await loadClient()
      resolvedAPI = api
    }
    guard let api else { return }
    loading = true
    defer { loading = false }
    guard let response = try? await HostAgentRegistryWire.listAcpRegistry(api: api),
      let result = response["result"] as? [String: Any],
      let rawAgents = result["agents"] as? [[String: Any]]
    else { return }
    entries = rawAgents.compactMap { item in
      guard let id = item["id"] as? String else { return nil }
      let rawDescription = (item["description"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      return AcpRegistryEntry(
        id: id,
        name: (item["name"] as? String) ?? id,
        description: rawDescription?.isEmpty == false ? rawDescription : nil,
        installed: (item["installed"] as? Bool) ?? false,
        version: item["version"] as? String
      )
    }
  }

  private func perform(_ action: @escaping (RemoteAPIClient) async throws -> [String: Any]) {
    Task {
      let api: RemoteAPIClient?
      if let resolvedAPI {
        api = resolvedAPI
      } else {
        api = await loadClient()
        resolvedAPI = api
      }
      guard let api else { return }
      statusMessage = nil
      do {
        _ = try await action(api)
        await refresh()
      } catch {
        statusMessage = error.localizedDescription
      }
    }
  }
}

// MARK: - Plugin Package, Marketplace Catalog & Accounts (4 procedures)

enum HostPluginManagementWire {
  static func listPlugins(projectId: String? = nil, api: RemoteAPIClient) async throws -> [String: Any] {
    var payload: [String: Any] = [:]
    if let projectId { payload["projectId"] = projectId }
    return try await HostAgentRegistryWire.call(procedure: "listPlugins", payload: payload, api: api)
  }

  static func refreshPlugins(api: RemoteAPIClient) async throws -> [String: Any] {
    try await HostAgentRegistryWire.call(procedure: "refreshPlugins", payload: [:], api: api)
  }

  static func pluginCatalog(action: [String: Any], api: RemoteAPIClient) async throws -> [String: Any] {
    try await HostAgentRegistryWire.call(procedure: "pluginCatalog", payload: action, api: api)
  }

  static func pluginAccounts(action: [String: Any], api: RemoteAPIClient) async throws -> [String: Any] {
    try await HostAgentRegistryWire.call(procedure: "pluginAccounts", payload: action, api: api)
  }
}

struct HostPluginsManagementView: View {
  let loadClient: @MainActor () async -> RemoteAPIClient?
  var projectId: String? = nil
  @State private var resolvedAPI: RemoteAPIClient?
  @State private var plugins: [(id: String, name: String, enabled: Bool)] = []
  @State private var loading = false

  init(api: RemoteAPIClient? = nil, projectId: String? = nil, loadClient: (@MainActor () async -> RemoteAPIClient?)? = nil) {
    self.projectId = projectId
    self.loadClient = loadClient ?? { api }
  }

  var body: some View {
    List {
      if loading {
        ProgressView()
          .frame(maxWidth: .infinity)
          .listRowBackground(Color.clear)
      }
      if plugins.isEmpty && !loading {
        ContentUnavailableView(
          SettingsUIStrings.pluginsEmpty,
          systemImage: "puzzlepiece.extension"
        )
        .listRowBackground(Color.clear)
      }
      ForEach(plugins, id: \.id) { plugin in
        HStack {
          Text(plugin.name)
          Spacer()
          Text(plugin.enabled ? SettingsUIStrings.pluginsEnabled : SettingsUIStrings.pluginsDisabled)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(760)
    .navigationTitle(SettingsUIStrings.pluginsTitle)
    .navigationBarTitleDisplayMode(.inline)
    .refreshable { await load() }
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button {
          Task {
            let api: RemoteAPIClient?
            if let resolvedAPI {
              api = resolvedAPI
            } else {
              api = await loadClient()
              resolvedAPI = api
            }
            guard let api else { return }
            _ = try? await HostPluginManagementWire.refreshPlugins(api: api)
            await load()
          }
        } label: {
          Label(SettingsUIStrings.refresh, systemImage: "arrow.clockwise")
        }
      }
    }
    .task { await load() }
  }

  private func load() async {
    let api: RemoteAPIClient?
    if let resolvedAPI {
      api = resolvedAPI
    } else {
      api = await loadClient()
      resolvedAPI = api
    }
    guard let api else { return }
    loading = true
    defer { loading = false }
    guard let response = try? await HostPluginManagementWire.listPlugins(projectId: projectId, api: api),
      let result = response["result"] as? [String: Any],
      let items = result["plugins"] as? [[String: Any]]
    else { return }
    plugins = items.compactMap { item in
      guard let id = item["id"] as? String else { return nil }
      return (id, (item["name"] as? String) ?? id, (item["enabled"] as? Bool) ?? true)
    }
  }
}

// MARK: - Memory Catalog & Sync (`memory-catalog`, `memory-sync`), Provider Usage & Environments Alignment, Hex Voice Wait

struct HostMemoryStatus: Equatable, Sendable {
  let entryCount: Int
  let pendingCandidates: Int
  let suggestionCount: Int
  let lastDreamSummary: String?
}

enum HostMemoryAndUsageWire {
  static let memoryCatalogRouteId = "memory-catalog"
  static let memorySyncRouteId = "memory-sync"

  static let environmentRouteIds: [String] = [
    "environment-list",
    "environment-create",
    "environment-get",
    "environment-update",
    "environment-delete",
    "environment-connect",
    "environment-disconnect",
    "environment-pairing",
    "environment-upgrade",
    "environment-websocket-ticket",
    "environment-trust-probe",
    "environment-trust-accept",
    "environment-adopt-legacy",
  ]

  static func fetchMemoryCatalog(projectId: String? = nil, api: RemoteAPIClient) async throws -> [String: Any] {
    var payload: [String: Any] = ["action": "list"]
    if let projectId { payload["projectId"] = projectId }
    if let body = try? JSONSerialization.data(withJSONObject: payload),
      let data = try? await api.requestData(path: "/api/memory/catalog", method: "POST", jsonBody: body),
      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    {
      return json
    }
    var query: [URLQueryItem] = []
    if let projectId { query.append(URLQueryItem(name: "projectId", value: projectId)) }
    let data = try await api.requestData(path: "/api/memory/catalog", queryItems: query)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }

  static func fetchMemoryStatus(api: RemoteAPIClient) async throws -> HostMemoryStatus? {
    let body = try JSONSerialization.data(withJSONObject: ["action": "status"])
    let data = try await api.requestData(path: "/api/memory/catalog", method: "POST", jsonBody: body)
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return nil
    }
    let status = (root["status"] as? [String: Any]) ?? root
    let entryCount = status["entryCount"] as? Int
    let pendingCandidates = status["pendingCandidates"] as? Int
    let suggestionCount = status["suggestionCount"] as? Int
    guard entryCount != nil || pendingCandidates != nil || suggestionCount != nil else {
      return nil
    }
    return HostMemoryStatus(
      entryCount: entryCount ?? 0,
      pendingCandidates: pendingCandidates ?? 0,
      suggestionCount: suggestionCount ?? 0,
      lastDreamSummary: status["lastDreamSummary"] as? String
    )
  }

  static func runMemorySync(payload: [String: Any], api: RemoteAPIClient) async throws -> [String: Any] {
    let body = try JSONSerialization.data(withJSONObject: payload)
    let data = try await api.requestData(path: "/api/memory/sync", method: "POST", jsonBody: body)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }

  static func getProviderUsage(providerId: String? = nil, api: RemoteAPIClient) async throws -> [String: Any] {
    var payload: [String: Any] = [:]
    if let providerId { payload["providerId"] = providerId }
    return try await HostAgentRegistryWire.call(procedure: "getProviderUsage", payload: payload, api: api)
  }

  static func refreshProviderUsage(providerId: String? = nil, api: RemoteAPIClient) async throws -> [String: Any] {
    var payload: [String: Any] = [:]
    if let providerId { payload["providerId"] = providerId }
    return try await HostAgentRegistryWire.call(procedure: "refreshProviderUsage", payload: payload, api: api)
  }

  /// Additive `supportsWait` / `wait` live capture dictation call matching shared renderer.
  static func transcribeWithWait(audioWavBase64: String, wait: Bool = true, api: RemoteAPIClient) async throws -> [String: Any] {
    let body = try JSONSerialization.data(withJSONObject: [
      "audioBase64": audioWavBase64,
      "supportsWait": true,
      "wait": wait,
    ])
    let data = try await api.requestData(path: "/api/voice/hex/transcribe", method: "POST", jsonBody: body)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }
}

struct HostMemoryCatalogView: View {
  let loadClient: @MainActor () async -> RemoteAPIClient?
  var projectId: String? = nil
  @State private var resolvedAPI: RemoteAPIClient?
  @State private var entries: [(id: String, summary: String)] = []
  @State private var loading = false
  @State private var syncing = false

  init(api: RemoteAPIClient? = nil, projectId: String? = nil, loadClient: (@MainActor () async -> RemoteAPIClient?)? = nil) {
    self.projectId = projectId
    self.loadClient = loadClient ?? { api }
  }

  var body: some View {
    List {
      if loading {
        ProgressView()
          .frame(maxWidth: .infinity)
          .listRowBackground(Color.clear)
      }
      Section {
        Button(syncing ? SettingsUIStrings.memorySyncing : SettingsUIStrings.memorySyncAcrossEnvironments) {
          guard !syncing else { return }
          syncing = true
          Task {
            defer { syncing = false }
            let api: RemoteAPIClient?
            if let resolvedAPI {
              api = resolvedAPI
            } else {
              api = await loadClient()
              resolvedAPI = api
            }
            guard let api else { return }
            _ = try? await HostMemoryAndUsageWire.runMemorySync(payload: [:], api: api)
            await load()
          }
        }
        .disabled(syncing)
      }
      Section(SettingsUIStrings.memoryLearnedSection) {
        if entries.isEmpty && !loading {
          Text(SettingsUIStrings.memoryEmpty).foregroundStyle(.secondary).font(.footnote)
        }
        ForEach(entries, id: \.id) { entry in
          Text(entry.summary).font(.footnote)
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(760)
    .navigationTitle(SettingsUIStrings.routeTitle(.memory))
    .navigationBarTitleDisplayMode(.inline)
    .refreshable { await load() }
    .task { await load() }
  }

  private func load() async {
    let api: RemoteAPIClient?
    if let resolvedAPI {
      api = resolvedAPI
    } else {
      api = await loadClient()
      resolvedAPI = api
    }
    guard let api else { return }
    loading = true
    defer { loading = false }
    guard let root = try? await HostMemoryAndUsageWire.fetchMemoryCatalog(projectId: projectId, api: api),
      let items = (root["entries"] as? [[String: Any]]) ?? (root["memories"] as? [[String: Any]])
    else { return }
    entries = items.compactMap { item in
      guard let id = item["id"] as? String else { return nil }
      let text = (item["summary"] as? String) ?? (item["content"] as? String) ?? (item["title"] as? String) ?? id
      return (id, text)
    }
  }
}
