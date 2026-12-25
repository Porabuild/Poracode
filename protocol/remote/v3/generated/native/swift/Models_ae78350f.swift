// GENERATED FILE. Do not edit by hand.
import Foundation
public enum ProceduremanageAgentPluginsResultU2DPackagesU2DItemU2DStatus_0488c0e7c6: String, Codable, Sendable {
  case `active` = "active"
  case `failed` = "failed"
  case `configured` = "configured"
}

public struct ProceduremanageAgentPluginsResultU2DPackagesU2DItem_e5b87d3305: Codable, Sendable, RemoteModelMetadata {
  public var id: RemoteField<String> = .missing
  public var latestVersion: RemoteField<String> = .missing
  public var outdated: Bool
  public var server: Bool
  public var status: ProceduremanageAgentPluginsResultU2DPackagesU2DItemU2DStatus_0488c0e7c6
  public var target: String
  public var terminal: Bool
  public var updating: RemoteField<Bool> = .missing
  public var version: RemoteField<String> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "id", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "latestVersion", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "outdated", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "server", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "status", typeName: "ProceduremanageAgentPluginsResultU2DPackagesU2DItemU2DStatus_0488c0e7c6", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "target", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "terminal", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "updating", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "version", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case id = "id"
    case latestVersion = "latestVersion"
    case outdated = "outdated"
    case server = "server"
    case status = "status"
    case target = "target"
    case terminal = "terminal"
    case updating = "updating"
    case version = "version"
  }
}

public struct ProceduremanageAgentPluginsResult_50c013e0fb: Codable, Sendable, RemoteModelMetadata {
  public var packages: [ProceduremanageAgentPluginsResultU2DPackagesU2DItem_e5b87d3305]
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "packages", typeName: "[ProceduremanageAgentPluginsResultU2DPackagesU2DItem_e5b87d3305]", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case packages = "packages"
  }
}

public struct ProceduremanageModelProvidersRequestU2DOptionU2D1_7345318207: Codable, Sendable, RemoteModelMetadata {
  public var action: ProcedurehexVoiceRequestU2DOptionU2D5U2DAction_862e6a81a0
  public var agentKind: String
  public var env: ProcedureapplyNativeMcpSetupRequestU2DEnv_2583fd7992
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "action", typeName: "ProcedurehexVoiceRequestU2DOptionU2D5U2DAction_862e6a81a0", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "agentKind", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "env", typeName: "ProcedureapplyNativeMcpSetupRequestU2DEnv_2583fd7992", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case action = "action"
    case agentKind = "agentKind"
    case env = "env"
  }
}

public enum ProceduremanageModelProvidersRequestU2DOptionU2D2U2DAction_a2bcbae622: String, Codable, Sendable {
  case `save` = "save"
}

public enum ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURLU2DOptionU2D1_b426243b00: String, Codable, Sendable {
  case `anonymous` = ""
}

public enum ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURL_088c86edf1: Codable, Sendable {
  case option1(ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURLU2DOptionU2D1_b426243b00)
  case option2(String)
  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    var matches: [(Int, ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURL_088c86edf1)] = []
    if RemoteUnionProbe.matchesString(decoder, literals: [.string("")]), let value = try? container.decode(ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURLU2DOptionU2D1_b426243b00.self) {
      self = .option1(value); return
    }
    if RemoteUnionProbe.matchesString(decoder, maxLength: 2048), let value = try? container.decode(String.self) {
      self = .option2(value); return
    }
    throw DecodingError.typeMismatch(ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURL_088c86edf1.self, .init(codingPath: decoder.codingPath, debugDescription: "No union option matched ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURL_088c86edf1"))
  }
  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .option1(let value): try container.encode(value)
    case .option2(let value): try container.encode(value)
    }
  }
}

public enum ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DProtocol_14a995c938: String, Codable, Sendable {
  case `openaiU2DCompletions` = "openai-completions"
  case `openaiU2DResponses` = "openai-responses"
  case `anthropicU2DMessages` = "anthropic-messages"
}

public struct ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProvider_9b6b648329: Codable, Sendable, RemoteModelMetadata {
  public var baseURL: ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURL_088c86edf1
  public var id: String
  public var modelIds: [String]
  public var name: String
  public var protocolValue: ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DProtocol_14a995c938
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "baseURL", typeName: "ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURL_088c86edf1", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "id", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: "^[^\\p{Cc}]+$", format: nil, semanticValidatorIds: ["model-provider.id-safe"]),
    .init(wireName: "modelIds", typeName: "[String]", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: 200, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "name", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: 256, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "protocol", typeName: "ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DProtocol_14a995c938", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case baseURL = "baseURL"
    case id = "id"
    case modelIds = "modelIds"
    case name = "name"
    case protocolValue = "protocol"
  }
}

public struct ProceduremanageModelProvidersRequestU2DOptionU2D2_6554493bfa: Codable, Sendable, RemoteModelMetadata {
  public var action: ProceduremanageModelProvidersRequestU2DOptionU2D2U2DAction_a2bcbae622
  public var agentKind: String
  public var apiKey: RemoteField<String> = .missing
  public var create: Bool
  public var env: ProcedureapplyNativeMcpSetupRequestU2DEnv_2583fd7992
  public var provider: ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProvider_9b6b648329
  public var revision: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "action", typeName: "ProceduremanageModelProvidersRequestU2DOptionU2D2U2DAction_a2bcbae622", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "agentKind", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "apiKey", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: 16384, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "create", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "env", typeName: "ProcedureapplyNativeMcpSetupRequestU2DEnv_2583fd7992", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "provider", typeName: "ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProvider_9b6b648329", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "revision", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case action = "action"
    case agentKind = "agentKind"
    case apiKey = "apiKey"
    case create = "create"
    case env = "env"
    case provider = "provider"
    case revision = "revision"
  }
}

public enum ProceduremanageModelProvidersRequestU2DOptionU2D3U2DAction_034741cb26: String, Codable, Sendable {
  case `remove` = "remove"
}

public struct ProceduremanageModelProvidersRequestU2DOptionU2D3_f51831115e: Codable, Sendable, RemoteModelMetadata {
  public var action: ProceduremanageModelProvidersRequestU2DOptionU2D3U2DAction_034741cb26
  public var agentKind: String
  public var env: ProcedureapplyNativeMcpSetupRequestU2DEnv_2583fd7992
  public var providerId: String
  public var revision: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "action", typeName: "ProceduremanageModelProvidersRequestU2DOptionU2D3U2DAction_034741cb26", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "agentKind", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "env", typeName: "ProcedureapplyNativeMcpSetupRequestU2DEnv_2583fd7992", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "providerId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "revision", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case action = "action"
    case agentKind = "agentKind"
    case env = "env"
    case providerId = "providerId"
    case revision = "revision"
  }
}

public enum ProceduremanageModelProvidersRequest_925f63aff8: Codable, Sendable {
  case option1(ProceduremanageModelProvidersRequestU2DOptionU2D1_7345318207)
  case option2(ProceduremanageModelProvidersRequestU2DOptionU2D2_6554493bfa)
  case option3(ProceduremanageModelProvidersRequestU2DOptionU2D3_f51831115e)
  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    var matches: [(Int, ProceduremanageModelProvidersRequest_925f63aff8)] = []
    if RemoteUnionProbe.matchesProperty(decoder, property: "action", literals: [.string("list")]), let value = try? container.decode(ProceduremanageModelProvidersRequestU2DOptionU2D1_7345318207.self) {
      matches.append((1, .option1(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "action", literals: [.string("save")]), let value = try? container.decode(ProceduremanageModelProvidersRequestU2DOptionU2D2_6554493bfa.self) {
      matches.append((2, .option2(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "action", literals: [.string("remove")]), let value = try? container.decode(ProceduremanageModelProvidersRequestU2DOptionU2D3_f51831115e.self) {
      matches.append((3, .option3(value)))
    }
    guard matches.count == 1 else {
      let detail = matches.isEmpty ? "No union option matched ProceduremanageModelProvidersRequest_925f63aff8" : "Ambiguous union ProceduremanageModelProvidersRequest_925f63aff8 matched options " + matches.map { String($0.0) }.joined(separator: ", ")
      throw DecodingError.typeMismatch(ProceduremanageModelProvidersRequest_925f63aff8.self, .init(codingPath: decoder.codingPath, debugDescription: detail))
    }
    self = matches[0].1
  }
  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .option1(let value): try container.encode(value)
    case .option2(let value): try container.encode(value)
    case .option3(let value): try container.encode(value)
    }
  }
}

public typealias ProceduremanageModelProvidersResultU2DOptionU2D1U2DOk_b1c287ee97 = Bool

public enum ProceduremanageModelProvidersResultU2DOptionU2D1U2DReason_ca6c162ad5: String, Codable, Sendable {
  case `conflict` = "conflict"
  case `rejected` = "rejected"
  case `credential` = "credential"
}

public struct ProceduremanageModelProvidersResultU2DOptionU2D1_a8610758db: Codable, Sendable, RemoteModelMetadata {
  public var ok: ProceduremanageModelProvidersResultU2DOptionU2D1U2DOk_b1c287ee97
  public var reason: ProceduremanageModelProvidersResultU2DOptionU2D1U2DReason_ca6c162ad5
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "ok", typeName: "ProceduremanageModelProvidersResultU2DOptionU2D1U2DOk_b1c287ee97", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "reason", typeName: "ProceduremanageModelProvidersResultU2DOptionU2D1U2DReason_ca6c162ad5", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case ok = "ok"
    case reason = "reason"
  }
}

public struct ProceduremanageModelProvidersResultU2DOptionU2D2U2DCatalogU2DItem_e727dd4d36: Codable, Sendable, RemoteModelMetadata {
  public var baseURL: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public var id: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public var name: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "baseURL", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "id", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "name", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case baseURL = "baseURL"
    case id = "id"
    case name = "name"
  }
}

public struct ProceduremanageModelProvidersResultU2DOptionU2D2U2DProvidersU2DItem_263fd4191f: Codable, Sendable, RemoteModelMetadata {
  public var baseURL: ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURL_088c86edf1
  public var credentialConfigured: Bool
  public var custom: Bool
  public var id: String
  public var modelIds: [String]
  public var name: String
  public var protocolValue: ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DProtocol_14a995c938
  public var removable: Bool
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "baseURL", typeName: "ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DBaseURL_088c86edf1", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "credentialConfigured", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "custom", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "id", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: "^[^\\p{Cc}]+$", format: nil, semanticValidatorIds: ["model-provider.id-safe"]),
    .init(wireName: "modelIds", typeName: "[String]", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: 200, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "name", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: 256, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "protocol", typeName: "ProceduremanageModelProvidersRequestU2DOptionU2D2U2DProviderU2DProtocol_14a995c938", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "removable", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case baseURL = "baseURL"
    case credentialConfigured = "credentialConfigured"
    case custom = "custom"
    case id = "id"
    case modelIds = "modelIds"
    case name = "name"
    case protocolValue = "protocol"
    case removable = "removable"
  }
}

public struct ProceduremanageModelProvidersResultU2DOptionU2D2_3f0ca82dd7: Codable, Sendable, RemoteModelMetadata {
  public var catalog: [ProceduremanageModelProvidersResultU2DOptionU2D2U2DCatalogU2DItem_e727dd4d36]
  public var ok: ProcedureconnectThreadVoiceRequestU2DConfigU2DCrewU2DOptionU2D1U2DOptionU2D1U2DRolesU2DItemU2DNoEdits_d2dd3595e1
  public var providers: [ProceduremanageModelProvidersResultU2DOptionU2D2U2DProvidersU2DItem_263fd4191f]
  public var revision: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "catalog", typeName: "[ProceduremanageModelProvidersResultU2DOptionU2D2U2DCatalogU2DItem_e727dd4d36]", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "ok", typeName: "ProcedureconnectThreadVoiceRequestU2DConfigU2DCrewU2DOptionU2D1U2DOptionU2D1U2DRolesU2DItemU2DNoEdits_d2dd3595e1", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "providers", typeName: "[ProceduremanageModelProvidersResultU2DOptionU2D2U2DProvidersU2DItem_263fd4191f]", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "revision", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case catalog = "catalog"
    case ok = "ok"
    case providers = "providers"
    case revision = "revision"
  }
}

public enum ProceduremanageModelProvidersResult_7fdba00683: Codable, Sendable {
  case option1(ProceduremanageModelProvidersResultU2DOptionU2D1_a8610758db)
  case option2(ProceduremanageModelProvidersResultU2DOptionU2D2_3f0ca82dd7)
  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    var matches: [(Int, ProceduremanageModelProvidersResult_7fdba00683)] = []
    if RemoteUnionProbe.matchesProperty(decoder, property: "ok", literals: [.bool(false)]), let value = try? container.decode(ProceduremanageModelProvidersResultU2DOptionU2D1_a8610758db.self) {
      matches.append((1, .option1(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "ok", literals: [.bool(true)]), let value = try? container.decode(ProceduremanageModelProvidersResultU2DOptionU2D2_3f0ca82dd7.self) {
      matches.append((2, .option2(value)))
    }
    guard matches.count == 1 else {
      let detail = matches.isEmpty ? "No union option matched ProceduremanageModelProvidersResult_7fdba00683" : "Ambiguous union ProceduremanageModelProvidersResult_7fdba00683 matched options " + matches.map { String($0.0) }.joined(separator: ", ")
      throw DecodingError.typeMismatch(ProceduremanageModelProvidersResult_7fdba00683.self, .init(codingPath: decoder.codingPath, debugDescription: detail))
    }
    self = matches[0].1
  }
  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .option1(let value): try container.encode(value)
    case .option2(let value): try container.encode(value)
    }
  }
}

public struct ProceduremoveProjectEntryRequest_47c3f1ae81: Codable, Sendable, RemoteModelMetadata {
  public var nextParentPath: RemoteField<String> = .missing
  public var path: String
  public var projectLocation: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "nextParentPath", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "path", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "projectLocation", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case nextParentPath = "nextParentPath"
    case path = "path"
    case projectLocation = "projectLocation"
  }
}

public struct ProceduremoveThreadToRepositoryWorktreeRequest_8cf41e1ea5: Codable, Sendable, RemoteModelMetadata {
  public var operationKey: String
  public var selections: [ProcedureaddWorktreeRepositoriesRequestU2DSelectionsU2DItem_f3dfee75e3]
  public var threadId: String
  public var withChanges: Bool
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "operationKey", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 200, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "selections", typeName: "[ProcedureaddWorktreeRepositoriesRequestU2DSelectionsU2DItem_f3dfee75e3]", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: 1, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "threadId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "withChanges", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case operationKey = "operationKey"
    case selections = "selections"
    case threadId = "threadId"
    case withChanges = "withChanges"
  }
}

public struct ProceduremoveThreadToRepositoryWorktreeResult_6d4b485fa1: Codable, Sendable, RemoteModelMetadata {
  public var branch: String
  public var changesKeptIn: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var changesTransferred: RemoteField<Bool> = .missing
  public var threadId: String
  public var worktreePath: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "branch", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "changesKeptIn", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "changesTransferred", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "threadId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "worktreePath", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case branch = "branch"
    case changesKeptIn = "changesKeptIn"
    case changesTransferred = "changesTransferred"
    case threadId = "threadId"
    case worktreePath = "worktreePath"
  }
}

public struct ProcedurepauseThreadFollowUpsRequest_d42717fff2: Codable, Sendable, RemoteModelMetadata {
  public var id: String
  public var threadId: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "id", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "threadId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case id = "id"
    case threadId = "threadId"
  }
}
