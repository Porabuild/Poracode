// GENERATED FILE. Do not edit by hand.
import Foundation
public struct ProcedurelistPluginsResultU2DPluginsU2DItemU2DMcpServersU2DItem_5a51ebab1f: Codable, Sendable, RemoteModelMetadata {
  public var entry: ProcedurelistPluginsResultU2DPluginsU2DItemU2DMcpServersU2DItemU2DEntry_52dd882a20
  public var name: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .reject
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "entry", typeName: "ProcedurelistPluginsResultU2DPluginsU2DItemU2DMcpServersU2DItemU2DEntry_52dd882a20", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "name", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case entry = "entry"
    case name = "name"
  }
  public init(from decoder: Decoder) throws {
    let all = try decoder.container(keyedBy: RemoteCodingKey.self).allKeys.map(\.stringValue)
    let known = Set(Self.fields.map(\.wireName))
    guard all.allSatisfy(known.contains) else { throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Unknown field in strict object")) }
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.entry = try container.decode(ProcedurelistPluginsResultU2DPluginsU2DItemU2DMcpServersU2DItemU2DEntry_52dd882a20.self, forKey: .entry)
    self.name = try container.decode(String.self, forKey: .name)
  }
  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(entry, forKey: .entry)
    try container.encode(name, forKey: .name)
  }
}

public enum ProcedurelistPluginsResultU2DPluginsU2DItemU2DPoracodeU2DCategory_7b4d49cacb: String, Codable, Sendable {
  case `automation` = "automation"
  case `communication` = "communication"
  case `developerU2DTools` = "developer-tools"
  case `productivity` = "productivity"
}

public enum ProcedurelistPluginsResultU2DPluginsU2DItemU2DPoracodeU2DPlatformsU2DItem_7583b8d37f: String, Codable, Sendable {
  case `win32` = "win32"
  case `darwin` = "darwin"
  case `linux` = "linux"
}

public enum ProcedurelistPluginsResultU2DPluginsU2DItemU2DPoracodeU2DProjectKindsU2DItem_792e4c2366: String, Codable, Sendable {
  case `windows` = "windows"
  case `posix` = "posix"
  case `wsl` = "wsl"
}

public struct ProcedurelistPluginsResultU2DPluginsU2DItemU2DPoracodeU2DSkillsU2DValue_34136f63df: Codable, Sendable, RemoteModelMetadata {
  public var description: RemoteField<String> = .missing
  public var name: RemoteField<String> = .missing
  public var nativePluginName: RemoteField<String> = .missing
  public var nativeSkill: RemoteField<String> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .reject
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "description", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "name", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "nativePluginName", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "nativeSkill", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case description = "description"
    case name = "name"
    case nativePluginName = "nativePluginName"
    case nativeSkill = "nativeSkill"
  }
  public init(from decoder: Decoder) throws {
    let all = try decoder.container(keyedBy: RemoteCodingKey.self).allKeys.map(\.stringValue)
    let known = Set(Self.fields.map(\.wireName))
    guard all.allSatisfy(known.contains) else { throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Unknown field in strict object")) }
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.description = try container.decode(RemoteField<String>.self, forKey: .description)
    self.name = try container.decode(RemoteField<String>.self, forKey: .name)
    self.nativePluginName = try container.decode(RemoteField<String>.self, forKey: .nativePluginName)
    self.nativeSkill = try container.decode(RemoteField<String>.self, forKey: .nativeSkill)
  }
  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(description, forKey: .description)
    try container.encode(name, forKey: .name)
    try container.encode(nativePluginName, forKey: .nativePluginName)
    try container.encode(nativeSkill, forKey: .nativeSkill)
  }
}
