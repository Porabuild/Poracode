// GENERATED FILE. Do not edit by hand.
import Foundation
public struct RoutesettingsU2DReadResponse_59dfc74ec5: Codable, Sendable, RemoteModelMetadata {
  public var settings: RoutesettingsU2DReadResponseU2DSettings_c86174fb29
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "settings", typeName: "RoutesettingsU2DReadResponseU2DSettings_c86174fb29", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case settings = "settings"
  }
}

public typealias RoutesettingsU2DWriteRequestU2DDisabledBuiltInMcpServers_79608b5ece = [String: Bool]

public enum RoutesettingsU2DWriteRequestU2DFollowUpBehavior_49162371ff: String, Codable, Sendable {
  case `steer` = "steer"
  case `queue` = "queue"
}

public struct RoutesettingsU2DWriteRequestU2DHostResourceAdmission_974014615b: Codable, Sendable, RemoteModelMetadata {
  public var maxActiveAgentSessions: RemoteField<Int64> = .missing
  public var maxActiveGenerationHelpers: RemoteField<Int64> = .missing
  public var maxActiveTerminalShells: RemoteField<Int64> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "maxActiveAgentSessions", typeName: "Int64", required: false, nullable: false, minimum: 0, maximum: 9007199254740991, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "maxActiveGenerationHelpers", typeName: "Int64", required: false, nullable: false, minimum: 0, maximum: 9007199254740991, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "maxActiveTerminalShells", typeName: "Int64", required: false, nullable: false, minimum: 0, maximum: 9007199254740991, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case maxActiveAgentSessions = "maxActiveAgentSessions"
    case maxActiveGenerationHelpers = "maxActiveGenerationHelpers"
    case maxActiveTerminalShells = "maxActiveTerminalShells"
  }
}

public struct RoutesettingsU2DWriteRequestU2DInstalledPluginsU2DValue_6d0b14c439: Codable, Sendable, RemoteModelMetadata {
  public var disabledMcpServerNames: RemoteField<[String]> = .missing
  public var disabledSkillIds: RemoteField<[String]> = .missing
  public var enabled: RemoteField<Bool> = .missing
  public var version: RemoteField<String> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "disabledMcpServerNames", typeName: "[String]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "disabledSkillIds", typeName: "[String]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "enabled", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "version", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case disabledMcpServerNames = "disabledMcpServerNames"
    case disabledSkillIds = "disabledSkillIds"
    case enabled = "enabled"
    case version = "version"
  }
}

public typealias RoutesettingsU2DWriteRequestU2DInstalledPlugins_9ec28a7798 = [String: RoutesettingsU2DWriteRequestU2DInstalledPluginsU2DValue_6d0b14c439]

public struct RoutesettingsU2DWriteRequestU2DMemory_5b89bc4512: Codable, Sendable, RemoteModelMetadata {
  public var archiveUnusedDays: RemoteField<Int64> = .missing
  public var captureCustomMinutes: RemoteField<Int64> = .missing
  public var captureEffort: RemoteField<String> = .missing
  public var captureFast: RemoteField<Bool> = .missing
  public var captureModel: RemoteField<String> = .missing
  public var captureProvider: RemoteField<String> = .missing
  public var captureTiming: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DCaptureTiming_b0eed3c52a> = .missing
  public var deletePolicy: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDeletePolicy_b5556f3ec1> = .missing
  public var dreamCadence: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDreamCadence_51fc9e0635> = .missing
  public var dreamEffort: RemoteField<String> = .missing
  public var dreamFast: RemoteField<Bool> = .missing
  public var dreamModel: RemoteField<String> = .missing
  public var dreamProvider: RemoteField<String> = .missing
  public var enabled: RemoteField<Bool> = .missing
  public var learning: RemoteField<Bool> = .missing
  public var sessionTokenBudget: RemoteField<Int64> = .missing
  public var skillThreshold: RemoteField<Int64> = .missing
  public var suggestSkills: RemoteField<Bool> = .missing
  public var suppressNative: RemoteField<Bool> = .missing
  public var syncEnabled: RemoteField<Bool> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "archiveUnusedDays", typeName: "Int64", required: false, nullable: false, minimum: 0, maximum: 3650, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "captureCustomMinutes", typeName: "Int64", required: false, nullable: false, minimum: 1, maximum: 240, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "captureEffort", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "captureFast", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "captureModel", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "captureProvider", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "captureTiming", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DCaptureTiming_b0eed3c52a", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "deletePolicy", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDeletePolicy_b5556f3ec1", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "dreamCadence", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DMemoryU2DDreamCadence_51fc9e0635", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "dreamEffort", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "dreamFast", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "dreamModel", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "dreamProvider", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "enabled", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "learning", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "sessionTokenBudget", typeName: "Int64", required: false, nullable: false, minimum: 200, maximum: 8000, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "skillThreshold", typeName: "Int64", required: false, nullable: false, minimum: 2, maximum: 20, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "suggestSkills", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "suppressNative", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "syncEnabled", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case archiveUnusedDays = "archiveUnusedDays"
    case captureCustomMinutes = "captureCustomMinutes"
    case captureEffort = "captureEffort"
    case captureFast = "captureFast"
    case captureModel = "captureModel"
    case captureProvider = "captureProvider"
    case captureTiming = "captureTiming"
    case deletePolicy = "deletePolicy"
    case dreamCadence = "dreamCadence"
    case dreamEffort = "dreamEffort"
    case dreamFast = "dreamFast"
    case dreamModel = "dreamModel"
    case dreamProvider = "dreamProvider"
    case enabled = "enabled"
    case learning = "learning"
    case sessionTokenBudget = "sessionTokenBudget"
    case skillThreshold = "skillThreshold"
    case suggestSkills = "suggestSkills"
    case suppressNative = "suppressNative"
    case syncEnabled = "syncEnabled"
  }
}

public struct RoutesettingsU2DWriteRequestU2DUsage_b6aaa17d32: Codable, Sendable, RemoteModelMetadata {
  public var autoRefresh: RemoteField<Bool> = .missing
  public var collapsedProviders: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var disabledProviders: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var providerOrder: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var providerRefreshIntervals: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DUsageU2DProviderRefreshIntervals_ea08f63f22> = .missing
  public var refreshIntervalMinutes: RemoteField<Int64> = .missing
  public var selectedRingGroups: RemoteField<ProcedurebeginMcpServerOauthRequestU2DServerU2DTransportU2DOptionU2D1U2DEnv_c3ac213986> = .missing
  public var showEstimatedCost: RemoteField<Bool> = .missing
  public var showInSidebar: RemoteField<Bool> = .missing
  public var sidebarHiddenProviders: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "autoRefresh", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "collapsedProviders", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "disabledProviders", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "providerOrder", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "providerRefreshIntervals", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DUsageU2DProviderRefreshIntervals_ea08f63f22", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "refreshIntervalMinutes", typeName: "Int64", required: false, nullable: false, minimum: 2, maximum: 120, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "selectedRingGroups", typeName: "ProcedurebeginMcpServerOauthRequestU2DServerU2DTransportU2DOptionU2D1U2DEnv_c3ac213986", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "showEstimatedCost", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "showInSidebar", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "sidebarHiddenProviders", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case autoRefresh = "autoRefresh"
    case collapsedProviders = "collapsedProviders"
    case disabledProviders = "disabledProviders"
    case providerOrder = "providerOrder"
    case providerRefreshIntervals = "providerRefreshIntervals"
    case refreshIntervalMinutes = "refreshIntervalMinutes"
    case selectedRingGroups = "selectedRingGroups"
    case showEstimatedCost = "showEstimatedCost"
    case showInSidebar = "showInSidebar"
    case sidebarHiddenProviders = "sidebarHiddenProviders"
  }
}

public struct RoutesettingsU2DWriteRequest_ba727209a8: Codable, Sendable, RemoteModelMetadata {
  public var agentSettings: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DAgentSettings_deb61378c1> = .missing
  public var autoArchiveDoneAfterDays: RemoteField<Int64> = .missing
  public var autoMarkDoneOnPrMerge: RemoteField<Bool> = .missing
  public var bloodFrontend: RemoteField<Bool> = .missing
  public var bloodHelpersBackend: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617> = .missing
  public var commitGenEffort: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var commitGenFast: RemoteField<Bool> = .missing
  public var commitGenModel: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var commitGenProvider: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var commitGenSelection: RemoteField<ProcedureextractContextRequestU2DSelection_32c3720f64> = .missing
  public var conflictResolverEffort: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var conflictResolverFast: RemoteField<Bool> = .missing
  public var conflictResolverModel: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var conflictResolverPresentationMode: RemoteField<ProcedureconnectThreadVoiceRequestU2DConfigU2DSelectionBindingU2DOwnerU2DPresentationMode_6508684ba6> = .missing
  public var conflictResolverProvider: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var conflictResolverSelection: RemoteField<ProcedureextractContextRequestU2DSelection_32c3720f64> = .missing
  public var crews: RemoteField<[RoutesettingsU2DReadResponseU2DSettingsU2DCrewsU2DItem_94666c7698]> = .missing
  public var crossagentHiddenModels: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DCrossagentHiddenModels_86d5d72e84> = .missing
  public var crossagentPausedProviders: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var disabledAgents: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var disabledBuiltInMcpServers: RemoteField<RoutesettingsU2DWriteRequestU2DDisabledBuiltInMcpServers_79608b5ece> = .missing
  public var enabledMcpServers: RemoteField<ProcedurecreateProjectFromFoldersResultU2DSearchSettingsU2DExclude_cda18ebe4a> = .missing
  public var experimentJudgeSelection: RemoteField<ProcedureextractContextRequestU2DSelection_32c3720f64> = .missing
  public var followUpBehavior: RemoteField<RoutesettingsU2DWriteRequestU2DFollowUpBehavior_49162371ff> = .missing
  public var hiddenModels: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DCrossagentHiddenModels_86d5d72e84> = .missing
  public var hostResourceAdmission: RemoteField<RoutesettingsU2DWriteRequestU2DHostResourceAdmission_974014615b> = .missing
  public var installedPlugins: RemoteField<RoutesettingsU2DWriteRequestU2DInstalledPlugins_9ec28a7798> = .missing
  public var memory: RemoteField<RoutesettingsU2DWriteRequestU2DMemory_5b89bc4512> = .missing
  public var prAutomationDefault: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DPrAutomationDefault_6df05d56a8> = .missing
  public var prCreateMode: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DPrCreateMode_bed2580f4e> = .missing
  public var prMergeMethod: RemoteField<ProcedureforgeCreatePrResultU2DSourceU2DCapabilitiesU2DMergeMethodsU2DItem_9c01de6b08> = .missing
  public var providerOrder: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var searchExclude: RemoteField<ProcedurecreateProjectFromFoldersResultU2DSearchSettingsU2DExclude_cda18ebe4a> = .missing
  public var searchUseIgnoreFiles: RemoteField<Bool> = .missing
  public var showAllPermissionModes: RemoteField<Bool> = .missing
  public var staleThreadUnloadMinutes: RemoteField<Int64> = .missing
  public var titleGenEffort: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var titleGenFast: RemoteField<Bool> = .missing
  public var titleGenModel: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var titleGenProvider: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var titleGenSelection: RemoteField<ProcedureextractContextRequestU2DSelection_32c3720f64> = .missing
  public var usage: RemoteField<RoutesettingsU2DWriteRequestU2DUsage_b6aaa17d32> = .missing
  public var windowsInternalShellPath: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var windowsShellArguments: RemoteField<String> = .missing
  public var windowsShellPath: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var worktreeBasePath: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var worktreeStorageMode: RemoteField<ProcedurecreateProjectFromFoldersResultU2DWorktreeLocationU2DMode_953c573b19> = .missing
  public var wslCommitGenEffort: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslCommitGenFast: RemoteField<Bool> = .missing
  public var wslCommitGenModel: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslCommitGenProvider: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslCommitGenSelection: RemoteField<ProcedureextractContextRequestU2DSelection_32c3720f64> = .missing
  public var wslConflictResolverEffort: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslConflictResolverFast: RemoteField<Bool> = .missing
  public var wslConflictResolverModel: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslConflictResolverPresentationMode: RemoteField<ProcedureconnectThreadVoiceRequestU2DConfigU2DSelectionBindingU2DOwnerU2DPresentationMode_6508684ba6> = .missing
  public var wslConflictResolverProvider: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslConflictResolverSelection: RemoteField<ProcedureextractContextRequestU2DSelection_32c3720f64> = .missing
  public var wslCrews: RemoteField<RoutesettingsU2DReadResponseU2DSettingsU2DWslCrews_952c3730b7> = .missing
  public var wslTitleGenEffort: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslTitleGenFast: RemoteField<Bool> = .missing
  public var wslTitleGenModel: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslTitleGenProvider: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var wslTitleGenSelection: RemoteField<ProcedureextractContextRequestU2DSelection_32c3720f64> = .missing
  public var wslWorktreeBasePath: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "agentSettings", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DAgentSettings_deb61378c1", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "autoArchiveDoneAfterDays", typeName: "Int64", required: false, nullable: false, minimum: 0, maximum: 9007199254740991, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "autoMarkDoneOnPrMerge", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "bloodFrontend", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "bloodHelpersBackend", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DBloodHelpersBackend_23db96c617", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "commitGenEffort", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "commitGenFast", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "commitGenModel", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "commitGenProvider", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "commitGenSelection", typeName: "ProcedureextractContextRequestU2DSelection_32c3720f64", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "conflictResolverEffort", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "conflictResolverFast", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "conflictResolverModel", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "conflictResolverPresentationMode", typeName: "ProcedureconnectThreadVoiceRequestU2DConfigU2DSelectionBindingU2DOwnerU2DPresentationMode_6508684ba6", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "conflictResolverProvider", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "conflictResolverSelection", typeName: "ProcedureextractContextRequestU2DSelection_32c3720f64", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "crews", typeName: "[RoutesettingsU2DReadResponseU2DSettingsU2DCrewsU2DItem_94666c7698]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: 500, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "crossagentHiddenModels", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DCrossagentHiddenModels_86d5d72e84", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "crossagentPausedProviders", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "disabledAgents", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "disabledBuiltInMcpServers", typeName: "RoutesettingsU2DWriteRequestU2DDisabledBuiltInMcpServers_79608b5ece", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "enabledMcpServers", typeName: "ProcedurecreateProjectFromFoldersResultU2DSearchSettingsU2DExclude_cda18ebe4a", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "experimentJudgeSelection", typeName: "ProcedureextractContextRequestU2DSelection_32c3720f64", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "followUpBehavior", typeName: "RoutesettingsU2DWriteRequestU2DFollowUpBehavior_49162371ff", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "hiddenModels", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DCrossagentHiddenModels_86d5d72e84", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "hostResourceAdmission", typeName: "RoutesettingsU2DWriteRequestU2DHostResourceAdmission_974014615b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "installedPlugins", typeName: "RoutesettingsU2DWriteRequestU2DInstalledPlugins_9ec28a7798", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "memory", typeName: "RoutesettingsU2DWriteRequestU2DMemory_5b89bc4512", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "prAutomationDefault", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DPrAutomationDefault_6df05d56a8", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "prCreateMode", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DPrCreateMode_bed2580f4e", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "prMergeMethod", typeName: "ProcedureforgeCreatePrResultU2DSourceU2DCapabilitiesU2DMergeMethodsU2DItem_9c01de6b08", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "providerOrder", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "searchExclude", typeName: "ProcedurecreateProjectFromFoldersResultU2DSearchSettingsU2DExclude_cda18ebe4a", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "searchUseIgnoreFiles", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "showAllPermissionModes", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "staleThreadUnloadMinutes", typeName: "Int64", required: false, nullable: false, minimum: 0, maximum: 9007199254740991, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "titleGenEffort", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "titleGenFast", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "titleGenModel", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "titleGenProvider", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "titleGenSelection", typeName: "ProcedureextractContextRequestU2DSelection_32c3720f64", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "usage", typeName: "RoutesettingsU2DWriteRequestU2DUsage_b6aaa17d32", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "windowsInternalShellPath", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "windowsShellArguments", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: 8192, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "windowsShellPath", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "worktreeBasePath", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "worktreeStorageMode", typeName: "ProcedurecreateProjectFromFoldersResultU2DWorktreeLocationU2DMode_953c573b19", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslCommitGenEffort", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslCommitGenFast", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslCommitGenModel", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslCommitGenProvider", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslCommitGenSelection", typeName: "ProcedureextractContextRequestU2DSelection_32c3720f64", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslConflictResolverEffort", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslConflictResolverFast", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslConflictResolverModel", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslConflictResolverPresentationMode", typeName: "ProcedureconnectThreadVoiceRequestU2DConfigU2DSelectionBindingU2DOwnerU2DPresentationMode_6508684ba6", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslConflictResolverProvider", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslConflictResolverSelection", typeName: "ProcedureextractContextRequestU2DSelection_32c3720f64", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslCrews", typeName: "RoutesettingsU2DReadResponseU2DSettingsU2DWslCrews_952c3730b7", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslTitleGenEffort", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslTitleGenFast", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslTitleGenModel", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslTitleGenProvider", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslTitleGenSelection", typeName: "ProcedureextractContextRequestU2DSelection_32c3720f64", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "wslWorktreeBasePath", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case agentSettings = "agentSettings"
    case autoArchiveDoneAfterDays = "autoArchiveDoneAfterDays"
    case autoMarkDoneOnPrMerge = "autoMarkDoneOnPrMerge"
    case bloodFrontend = "bloodFrontend"
    case bloodHelpersBackend = "bloodHelpersBackend"
    case commitGenEffort = "commitGenEffort"
    case commitGenFast = "commitGenFast"
    case commitGenModel = "commitGenModel"
    case commitGenProvider = "commitGenProvider"
    case commitGenSelection = "commitGenSelection"
    case conflictResolverEffort = "conflictResolverEffort"
    case conflictResolverFast = "conflictResolverFast"
    case conflictResolverModel = "conflictResolverModel"
    case conflictResolverPresentationMode = "conflictResolverPresentationMode"
    case conflictResolverProvider = "conflictResolverProvider"
    case conflictResolverSelection = "conflictResolverSelection"
    case crews = "crews"
    case crossagentHiddenModels = "crossagentHiddenModels"
    case crossagentPausedProviders = "crossagentPausedProviders"
    case disabledAgents = "disabledAgents"
    case disabledBuiltInMcpServers = "disabledBuiltInMcpServers"
    case enabledMcpServers = "enabledMcpServers"
    case experimentJudgeSelection = "experimentJudgeSelection"
    case followUpBehavior = "followUpBehavior"
    case hiddenModels = "hiddenModels"
    case hostResourceAdmission = "hostResourceAdmission"
    case installedPlugins = "installedPlugins"
    case memory = "memory"
    case prAutomationDefault = "prAutomationDefault"
    case prCreateMode = "prCreateMode"
    case prMergeMethod = "prMergeMethod"
    case providerOrder = "providerOrder"
    case searchExclude = "searchExclude"
    case searchUseIgnoreFiles = "searchUseIgnoreFiles"
    case showAllPermissionModes = "showAllPermissionModes"
    case staleThreadUnloadMinutes = "staleThreadUnloadMinutes"
    case titleGenEffort = "titleGenEffort"
    case titleGenFast = "titleGenFast"
    case titleGenModel = "titleGenModel"
    case titleGenProvider = "titleGenProvider"
    case titleGenSelection = "titleGenSelection"
    case usage = "usage"
    case windowsInternalShellPath = "windowsInternalShellPath"
    case windowsShellArguments = "windowsShellArguments"
    case windowsShellPath = "windowsShellPath"
    case worktreeBasePath = "worktreeBasePath"
    case worktreeStorageMode = "worktreeStorageMode"
    case wslCommitGenEffort = "wslCommitGenEffort"
    case wslCommitGenFast = "wslCommitGenFast"
    case wslCommitGenModel = "wslCommitGenModel"
    case wslCommitGenProvider = "wslCommitGenProvider"
    case wslCommitGenSelection = "wslCommitGenSelection"
    case wslConflictResolverEffort = "wslConflictResolverEffort"
    case wslConflictResolverFast = "wslConflictResolverFast"
    case wslConflictResolverModel = "wslConflictResolverModel"
    case wslConflictResolverPresentationMode = "wslConflictResolverPresentationMode"
    case wslConflictResolverProvider = "wslConflictResolverProvider"
    case wslConflictResolverSelection = "wslConflictResolverSelection"
    case wslCrews = "wslCrews"
    case wslTitleGenEffort = "wslTitleGenEffort"
    case wslTitleGenFast = "wslTitleGenFast"
    case wslTitleGenModel = "wslTitleGenModel"
    case wslTitleGenProvider = "wslTitleGenProvider"
    case wslTitleGenSelection = "wslTitleGenSelection"
    case wslWorktreeBasePath = "wslWorktreeBasePath"
  }
}
