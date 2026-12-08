// GENERATED FILE. Do not edit by hand.
import Foundation
public struct WebSocketClientMessageU2DOptionU2D1_71365ae672: Codable, Sendable, RemoteModelMetadata {
  public var grantId: String
  public var outcome: WebSocketClientMessageU2DOptionU2D1U2DOutcome_5e11fe064b
  public var reference: String
  public var requestId: String
  public var targetThreadId: String
  public var typeValue: WebSocketClientMessageU2DOptionU2D1U2DType_b812cdcb3d
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .reject
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "grantId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$", format: "uuid", semanticValidatorIds: []),
    .init(wireName: "outcome", typeName: "WebSocketClientMessageU2DOptionU2D1U2DOutcome_5e11fe064b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "reference", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: 2048, minItems: nil, maxItems: nil, pattern: "^xhost-thread-read:v[12]\\.[A-Za-z0-9_-]+$", format: nil, semanticValidatorIds: []),
    .init(wireName: "requestId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$", format: "uuid", semanticValidatorIds: []),
    .init(wireName: "targetThreadId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 512, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "type", typeName: "WebSocketClientMessageU2DOptionU2D1U2DType_b812cdcb3d", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case grantId = "grantId"
    case outcome = "outcome"
    case reference = "reference"
    case requestId = "requestId"
    case targetThreadId = "targetThreadId"
    case typeValue = "type"
  }
  public init(from decoder: Decoder) throws {
    let all = try decoder.container(keyedBy: RemoteCodingKey.self).allKeys.map(\.stringValue)
    let known = Set(Self.fields.map(\.wireName))
    guard all.allSatisfy(known.contains) else { throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Unknown field in strict object")) }
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.grantId = try container.decode(String.self, forKey: .grantId)
    self.outcome = try container.decode(WebSocketClientMessageU2DOptionU2D1U2DOutcome_5e11fe064b.self, forKey: .outcome)
    self.reference = try container.decode(String.self, forKey: .reference)
    self.requestId = try container.decode(String.self, forKey: .requestId)
    self.targetThreadId = try container.decode(String.self, forKey: .targetThreadId)
    self.typeValue = try container.decode(WebSocketClientMessageU2DOptionU2D1U2DType_b812cdcb3d.self, forKey: .typeValue)
  }
  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(grantId, forKey: .grantId)
    try container.encode(outcome, forKey: .outcome)
    try container.encode(reference, forKey: .reference)
    try container.encode(requestId, forKey: .requestId)
    try container.encode(targetThreadId, forKey: .targetThreadId)
    try container.encode(typeValue, forKey: .typeValue)
  }
}

public enum WebSocketClientMessageU2DOptionU2D2U2DType_9f6b436502: String, Codable, Sendable {
  case `agentU2DVisionU2DWatch` = "agent-vision-watch"
}

public struct WebSocketClientMessageU2DOptionU2D2_9eaa25e68d: Codable, Sendable, RemoteModelMetadata {
  public var threadId: String
  public var typeValue: WebSocketClientMessageU2DOptionU2D2U2DType_9f6b436502
  public var version: ProcedureconnectThreadVoiceRequestU2DConfigU2DSelectionBindingU2DVersion_7f9f5a0d72
  public var watchId: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "threadId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 256, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "type", typeName: "WebSocketClientMessageU2DOptionU2D2U2DType_9f6b436502", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "version", typeName: "ProcedureconnectThreadVoiceRequestU2DConfigU2DSelectionBindingU2DVersion_7f9f5a0d72", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "watchId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case threadId = "threadId"
    case typeValue = "type"
    case version = "version"
    case watchId = "watchId"
  }
}

public enum WebSocketClientMessageU2DOptionU2D3U2DType_f802abb4a3: String, Codable, Sendable {
  case `agentU2DVisionU2DUnwatch` = "agent-vision-unwatch"
}

public struct WebSocketClientMessageU2DOptionU2D3_107db71e16: Codable, Sendable, RemoteModelMetadata {
  public var typeValue: WebSocketClientMessageU2DOptionU2D3U2DType_f802abb4a3
  public var watchId: String
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "type", typeName: "WebSocketClientMessageU2DOptionU2D3U2DType_f802abb4a3", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "watchId", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: 128, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case typeValue = "type"
    case watchId = "watchId"
  }
}

public enum WebSocketClientMessageU2DOptionU2D4U2DType_fe79d48b8a: String, Codable, Sendable {
  case `ping` = "ping"
}

public struct WebSocketClientMessageU2DOptionU2D4_1709690cf0: Codable, Sendable, RemoteModelMetadata {
  public var id: RemoteField<String> = .missing
  public var sentAt: RemoteField<Double> = .missing
  public var typeValue: WebSocketClientMessageU2DOptionU2D4U2DType_fe79d48b8a
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "id", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "sentAt", typeName: "Double", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "type", typeName: "WebSocketClientMessageU2DOptionU2D4U2DType_fe79d48b8a", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case id = "id"
    case sentAt = "sentAt"
    case typeValue = "type"
  }
}
