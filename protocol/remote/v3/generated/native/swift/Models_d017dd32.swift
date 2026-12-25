// GENERATED FILE. Do not edit by hand.
import Foundation
public struct ProcedureaddProjectRepositoryRequest_5875f9cc6f: Codable, Sendable, RemoteModelMetadata {
  public var path: String
  public var projectId: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "path", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 4096, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "projectId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case path = "path"
    case projectId = "projectId"
  }
}

public enum ProcedureaddProjectRepositoryResultU2DLayout_a06963c2bf: String, Codable, Sendable {
  case `single` = "single"
  case `superproject` = "superproject"
  case `folder` = "folder"
  case `separate` = "separate"
}

public typealias ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b = String

public enum ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D1U2DKind_5465dd986b: String, Codable, Sendable {
  case `windows` = "windows"
}

public struct ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D1_010485e0a2: Codable, Sendable, RemoteModelMetadata {
  public var kind: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D1U2DKind_5465dd986b
  public var path: String
  public var remoteServerId: RemoteField<String> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "kind", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D1U2DKind_5465dd986b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "path", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "remoteServerId", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case kind = "kind"
    case path = "path"
    case remoteServerId = "remoteServerId"
  }
}

public enum ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D2U2DKind_2d8274eae5: String, Codable, Sendable {
  case `wsl` = "wsl"
}

public struct ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D2_fa41f0033e: Codable, Sendable, RemoteModelMetadata {
  public var distro: String
  public var kind: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D2U2DKind_2d8274eae5
  public var linuxPath: String
  public var remoteServerId: RemoteField<String> = .missing
  public var uncPath: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "distro", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "kind", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D2U2DKind_2d8274eae5", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "linuxPath", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "remoteServerId", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "uncPath", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case distro = "distro"
    case kind = "kind"
    case linuxPath = "linuxPath"
    case remoteServerId = "remoteServerId"
    case uncPath = "uncPath"
  }
}

public enum ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D3U2DKind_835d30ad47: String, Codable, Sendable {
  case `posix` = "posix"
}

public struct ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D3_5f1cf4ab23: Codable, Sendable, RemoteModelMetadata {
  public var kind: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D3U2DKind_835d30ad47
  public var path: String
  public var remoteServerId: RemoteField<String> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "kind", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D3U2DKind_835d30ad47", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "path", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "remoteServerId", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case kind = "kind"
    case path = "path"
    case remoteServerId = "remoteServerId"
  }
}

public enum ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154: Codable, Sendable {
  case option1(ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D1_010485e0a2)
  case option2(ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D2_fa41f0033e)
  case option3(ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D3_5f1cf4ab23)
  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    var matches: [(Int, ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154)] = []
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("windows")]), let value = try? container.decode(ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D1_010485e0a2.self) {
      matches.append((1, .option1(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("wsl")]), let value = try? container.decode(ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D2_fa41f0033e.self) {
      matches.append((2, .option2(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("posix")]), let value = try? container.decode(ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocationU2DOptionU2D3_5f1cf4ab23.self) {
      matches.append((3, .option3(value)))
    }
    guard matches.count == 1 else {
      let detail = matches.isEmpty ? "No union option matched ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154" : "Ambiguous union ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154 matched options " + matches.map { String($0.0) }.joined(separator: ", ")
      throw DecodingError.typeMismatch(ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154.self, .init(codingPath: decoder.codingPath, debugDescription: detail))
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

public enum ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DSource_fed3c7ad92: String, Codable, Sendable {
  case `root` = "root"
  case `found` = "found"
  case `added` = "added"
}

public enum ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DState_442cf66115: String, Codable, Sendable {
  case `ready` = "ready"
  case `missing` = "missing"
  case `notU5FDownloaded` = "not_downloaded"
}

public struct ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItem_9a86c086eb: Codable, Sendable, RemoteModelMetadata {
  public var baseBranch: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var copyPatterns: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var currentBranch: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var description: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var hidden: Bool
  public var id: String
  public var location: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154
  public var name: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public var setupScript: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var source: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DSource_fed3c7ad92
  public var state: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DState_442cf66115
  public var submodule: Bool
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "baseBranch", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "copyPatterns", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "currentBranch", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "description", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "hidden", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "id", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: 4096, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "location", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "name", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "setupScript", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "source", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DSource_fed3c7ad92", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "state", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DState_442cf66115", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "submodule", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case baseBranch = "baseBranch"
    case copyPatterns = "copyPatterns"
    case currentBranch = "currentBranch"
    case description = "description"
    case hidden = "hidden"
    case id = "id"
    case location = "location"
    case name = "name"
    case setupScript = "setupScript"
    case source = "source"
    case state = "state"
    case submodule = "submodule"
  }
}
