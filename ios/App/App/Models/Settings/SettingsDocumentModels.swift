import Foundation

enum SettingsAgentValue: Codable, Equatable, Sendable {
  case bool(Bool)
  case string(String)

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if let value = try? container.decode(Bool.self) {
      self = .bool(value)
    } else {
      self = .string(try container.decode(String.self))
    }
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .bool(let value): try container.encode(value)
    case .string(let value): try container.encode(value)
    }
  }
}

enum SettingsPresentationMode: String, Codable, Sendable {
  case terminal, gui
}

enum SettingsWorktreeStorageMode: String, Codable, Sendable {
  case global
  case projectRelative = "project-relative"
}

enum SettingsPRAutomationDefault: String, Codable, Sendable {
  case off, fix, merge
}

enum SettingsPRMergeMethod: String, Codable, Sendable {
  case merge, squash, rebase
}

enum SettingsMemoryCaptureTiming: String, Codable, CaseIterable, Sendable {
  case settle2m = "settle-2m"
  case settle90s = "settle-90s"
  case custom
  case lifecycle
}

enum SettingsMemoryDeletePolicy: String, Codable, CaseIterable, Sendable {
  case spool
  case lifecycle
  case never
}

enum SettingsMemoryDreamCadence: String, Codable, CaseIterable, Sendable {
  case daily
  case threeDays = "3d"
  case weekly
  case manual
}

struct SettingsMemoryPreferences: Codable, Equatable, Sendable {
  var enabled: Bool
  var learning: Bool
  var syncEnabled: Bool
  var captureTiming: SettingsMemoryCaptureTiming
  var captureCustomMinutes: Int
  var deletePolicy: SettingsMemoryDeletePolicy
  var dreamCadence: SettingsMemoryDreamCadence
  var suggestSkills: Bool
  var skillThreshold: Int
  var sessionTokenBudget: Int
  var archiveUnusedDays: Int
  var suppressNative: Bool
  var captureProvider: String
  var captureModel: String
  var captureEffort: String
  var captureFast: Bool
  var dreamProvider: String
  var dreamModel: String
  var dreamEffort: String
  var dreamFast: Bool
}

struct SettingsUsagePreferences: Codable, Equatable, Sendable {
  var autoRefresh: Bool
  var refreshIntervalMinutes: Int
  var providerRefreshIntervals: [String: Int]
  var showEstimatedCost: Bool
  var showInSidebar: Bool
  var sidebarHiddenProviders: [String]
  var disabledProviders: [String]
  var providerOrder: [String]
  var collapsedProviders: [String]
  var selectedRingGroups: [String: String]
}

struct SettingsDocument: Codable, Equatable, Sendable {
  let agentSettings: [String: [String: SettingsAgentValue]]
  let hiddenModels: [String: [String]]
  let disabledAgents: [String]
  let providerOrder: [String]
  // Existing remote-v3 optional field. Older hosts omit it; retain raw entries
  // so edits to one saved crew never reconstruct unrelated records.
  var crews: [JSONValue]? = nil
  var crossagentPausedProviders: [String]? = nil
  var crossagentHiddenModels: [String: [String]]? = nil
  var usage: SettingsUsagePreferences? = nil
  var memory: SettingsMemoryPreferences? = nil
  let enabledMcpServers: [String: Bool]
  let disabledBuiltInMcpServers: [String: Bool]
  let titleGenProvider: String
  let titleGenModel: String
  let titleGenEffort: String
  let titleGenFast: Bool
  // Optional remote-v3 selections take precedence over their legacy scalar mirrors.
  var titleGenSelection: ThreadConfig? = nil
  let commitGenProvider: String
  let commitGenModel: String
  let commitGenEffort: String
  let commitGenFast: Bool
  var commitGenSelection: ThreadConfig? = nil
  let conflictResolverProvider: String
  let conflictResolverModel: String
  let conflictResolverEffort: String
  let conflictResolverFast: Bool
  var conflictResolverSelection: ThreadConfig? = nil
  let conflictResolverPresentationMode: SettingsPresentationMode
  let wslTitleGenProvider: String
  let wslTitleGenModel: String
  let wslTitleGenEffort: String
  let wslTitleGenFast: Bool
  var wslTitleGenSelection: ThreadConfig? = nil
  let wslCommitGenProvider: String
  let wslCommitGenModel: String
  let wslCommitGenEffort: String
  let wslCommitGenFast: Bool
  var wslCommitGenSelection: ThreadConfig? = nil
  let wslConflictResolverProvider: String
  let wslConflictResolverModel: String
  let wslConflictResolverEffort: String
  let wslConflictResolverFast: Bool
  var wslConflictResolverSelection: ThreadConfig? = nil
  let wslConflictResolverPresentationMode: SettingsPresentationMode
  let worktreeStorageMode: SettingsWorktreeStorageMode
  let worktreeBasePath: String
  let wslWorktreeBasePath: String
  var searchUseIgnoreFiles: Bool? = nil
  var searchExclude: [String: Bool]? = nil
  let prAutomationDefault: SettingsPRAutomationDefault
  let prMergeMethod: SettingsPRMergeMethod
  // Additive host-owned composer preference. Older hosts omit it, which the
  // composer reads as off (Auto and Trusted only) and Settings hides.
  var showAllPermissionModes: Bool? = nil
  var bloodHelpersBackend: String? = nil
  var bloodFrontend: Bool? = nil
  var experimentalRuntime: SettingsRuntimeStatus? = nil
}

/// Display projection after the generated remote-v3 codec validates the host reply.
struct SettingsRuntimeStatus: Codable, Equatable, Sendable {
  let activeBackend: String
  let available: Bool
  let experimentalBuild: Bool?
  let environmentOverride: Bool
  let frontendAvailable: Bool
  let fallbackReason: String?

  var visible: Bool {
    available || frontendAvailable || experimentalBuild == true || fallbackReason != nil
  }

  func needsRestart(saved: String?) -> Bool {
    guard let saved, !environmentOverride, saved != activeBackend else { return false }
    return saved == "rust" || (available && fallbackReason == nil)
  }
}

struct SettingsReadResponse: Codable, Equatable, Sendable {
  let settings: SettingsDocument
}

enum SettingsPatchKey: String, Codable, CaseIterable, Sendable {
  case agentSettings, hiddenModels, disabledAgents, providerOrder, usage, memory
  case crews
  case enabledMcpServers, disabledBuiltInMcpServers
  case titleGenProvider, titleGenModel, titleGenEffort, titleGenFast
  case titleGenSelection, commitGenSelection, conflictResolverSelection
  case wslTitleGenSelection, wslCommitGenSelection, wslConflictResolverSelection
  case commitGenProvider, commitGenModel, commitGenEffort, commitGenFast
  case conflictResolverProvider, conflictResolverModel, conflictResolverEffort
  case conflictResolverFast, conflictResolverPresentationMode
  case wslTitleGenProvider, wslTitleGenModel, wslTitleGenEffort, wslTitleGenFast
  case wslCommitGenProvider, wslCommitGenModel, wslCommitGenEffort, wslCommitGenFast
  case wslConflictResolverProvider, wslConflictResolverModel, wslConflictResolverEffort
  case wslConflictResolverFast, wslConflictResolverPresentationMode
  case worktreeStorageMode, worktreeBasePath, wslWorktreeBasePath
  case searchUseIgnoreFiles, searchExclude
  case prAutomationDefault, prMergeMethod
  case showAllPermissionModes
  case bloodHelpersBackend, bloodFrontend
}

/// Sparse settings mutation. A missing dictionary key is omitted; `.null` remains distinguishable
/// and will be rejected by the authoritative generated request codec because no patch field is
/// nullable in remote-v3.
struct SettingsPatch: Codable, Equatable, Sendable {
  private(set) var values: [SettingsPatchKey: SettingsJSON]

  init(values: [SettingsPatchKey: SettingsJSON] = [:]) { self.values = values }

  subscript(key: SettingsPatchKey) -> SettingsJSON? {
    get { values[key] }
    set { values[key] = newValue }
  }

  init(from decoder: Decoder) throws {
    let object = try [String: SettingsJSON](from: decoder)
    var values: [SettingsPatchKey: SettingsJSON] = [:]
    for (key, value) in object {
      guard let stableKey = SettingsPatchKey(rawValue: key) else {
        throw DecodingError.dataCorrupted(
          .init(codingPath: decoder.codingPath, debugDescription: "Unknown settings patch key")
        )
      }
      values[stableKey] = value
    }
    self.values = values
  }

  func encode(to encoder: Encoder) throws {
    try Dictionary(uniqueKeysWithValues: values.map { ($0.key.rawValue, $0.value) })
      .encode(to: encoder)
  }
}
