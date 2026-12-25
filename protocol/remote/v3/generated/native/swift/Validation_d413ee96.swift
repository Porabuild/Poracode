// GENERATED FILE. Do not edit by hand.
import Foundation
public extension RemoteSchemas {
  static let schema_6f5cce5ce127f97f = RemoteSchema(type: "object", required: Set(["observedFingerprint", "state"]), properties: ["observedFingerprint": RemoteSchemas.schema_d3359b6d5db5b90d, "state": RemoteSchemas.schema_f6c555fb5f1777c9], additionalAllowed: false, unknownPolicy: .reject)
}

public extension RemoteSchemas {
  static let schema_6f5fd1f7837ee8fe = RemoteSchema(type: "string", literals: [.string("read")], unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_6fad2fc28fc6e3d6 = RemoteSchema(type: "array", maxItems: 2049, items: RemoteSchemas.schema_fc33becf88189b03, unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_6fc62da359394b16 = RemoteSchema(unionKind: "anyOf", options: [RemoteSchemas.schema_57bd680f6e04d0bc, RemoteSchemas.schema_b7c373d0981a5441], unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_6fcb1a55c059e655 = RemoteSchema(type: "string", literals: [.string("steer"), .string("queue")], defaultValue: .string("steer"), unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_6fefd760083e3b74 = RemoteSchema(type: "array", maxItems: 32, items: RemoteSchemas.schema_a2b4a35ec5df29a7, unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_700ee4302bb616f0 = RemoteSchema(type: "object", required: Set(["environments"]), properties: ["environments": RemoteSchemas.schema_e4ed0fc98f59d7f1], additionalAllowed: true, unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_7018237b66762feb = RemoteSchema(unionKind: "anyOf", options: [RemoteSchemas.schema_6e7ffbcd75576dec, RemoteSchemas.schema_b7c373d0981a5441], unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_701d7d6274e152f6 = RemoteSchema(type: "string", literals: [.string("reorder")], unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_70a34e3daf92f518 = RemoteSchema(type: "string", literals: [.string("text"), .string("code")], unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_70ab564010eb05b0 = RemoteSchema(type: "string", literals: [.string("remove-threads")], unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_70b9b4868567cce6 = RemoteSchema(type: "object", required: Set(["kind", "task"]), properties: ["kind": RemoteSchemas.schema_1f4518886240126e, "task": RemoteSchemas.schema_bebd5e5ed4fd9186], additionalAllowed: true, unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_70c198324af8bd9f = RemoteSchema(type: "object", required: Set(["received"]), properties: ["received": RemoteSchemas.schema_56aa0e45cbdce0d0], additionalAllowed: true, unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_70e5b904af7932c1 = RemoteSchema(type: "object", required: Set(["worktrees"]), properties: ["worktrees": RemoteSchemas.schema_cd357f47aa772b6a], additionalAllowed: true, unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_710a44b8c6fbd24e = RemoteSchema(type: "object", properties: ["gui": RemoteSchemas.schema_e390d8acb4024d39, "terminal": RemoteSchemas.schema_e390d8acb4024d39], additionalAllowed: true, unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_711e84b2a6817609 = RemoteSchema(type: "object", required: Set(["reviewers", "truncated"]), properties: ["reviewers": RemoteSchemas.schema_1d261f6c634ca0b3, "truncated": RemoteSchemas.schema_feeb8bb50144d96d], additionalAllowed: true, unknownPolicy: .strip)
}

public extension RemoteSchemas {
  static let schema_71365ae672754230 = RemoteSchema(type: "object", required: Set(["grantId", "outcome", "reference", "requestId", "targetThreadId", "type"]), properties: ["grantId": RemoteSchemas.schema_18698f782071df61, "outcome": RemoteSchemas.schema_5e11fe064b62c3aa, "reference": RemoteSchemas.schema_4bd70f73299d251a, "requestId": RemoteSchemas.schema_18698f782071df61, "targetThreadId": RemoteSchemas.schema_85c1db78d5c7dc29, "type": RemoteSchemas.schema_b812cdcb3db6c2ce], additionalAllowed: false, unknownPolicy: .reject)
}

public extension RemoteSchemas {
  static let schema_714864208ed5dad7 = RemoteSchema(type: "object", required: Set(["id", "label", "usedPercent"]), properties: ["breakdown": RemoteSchemas.schema_8b53a94d53ef37f5, "currency": RemoteSchemas.schema_bf0b727f7b1c6d07, "id": RemoteSchemas.schema_29b52750e42441f8, "label": RemoteSchemas.schema_bf0b727f7b1c6d07, "limit": RemoteSchemas.schema_f696f11685898ba7, "resetsAt": RemoteSchemas.schema_56aa0e45cbdce0d0, "unit": RemoteSchemas.schema_c263982707afed92, "used": RemoteSchemas.schema_f696f11685898ba7, "usedPercent": RemoteSchemas.schema_a581e67cd137ad59], additionalAllowed: true, unknownPolicy: .strip)
}
