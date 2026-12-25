// GENERATED FILE. Do not edit by hand.
import Foundation
public enum RoutethreadU2DCommandRequest_1c166d525c: Codable, Sendable {
  case option1(RoutethreadU2DCommandRequestU2DOptionU2D1_8d889103a9)
  case option2(RoutethreadU2DCommandRequestU2DOptionU2D2_891d4598b0)
  case option3(RoutethreadU2DCommandRequestU2DOptionU2D3_b01e26e043)
  case option4(RoutethreadU2DCommandRequestU2DOptionU2D4_d67aed1d5f)
  case option5(RoutethreadU2DCommandRequestU2DOptionU2D5_21cd039cb3)
  case option6(RoutethreadU2DCommandRequestU2DOptionU2D6_1ae7de2180)
  case option7(RoutethreadU2DCommandRequestU2DOptionU2D7_2e4d2aaed0)
  case option8(RoutethreadU2DCommandRequestU2DOptionU2D8_c3363423bb)
  case option9(RoutethreadU2DCommandRequestU2DOptionU2D9_80906c6ddc)
  case option10(RoutethreadU2DCommandRequestU2DOptionU2D10_ebd70a208b)
  case option11(RoutethreadU2DCommandRequestU2DOptionU2D11_b79d8f64de)
  case option12(RoutethreadU2DCommandRequestU2DOptionU2D12_5b8a9e0be2)
  case option13(RoutethreadU2DCommandRequestU2DOptionU2D13_a1015ce718)
  case option14(RoutethreadU2DCommandRequestU2DOptionU2D14_431be1ab7e)
  case option15(RoutethreadU2DCommandRequestU2DOptionU2D15_a93ba7bf23)
  case option16(RoutethreadU2DCommandRequestU2DOptionU2D16_370ff0ec0a)
  case option17(RoutethreadU2DCommandRequestU2DOptionU2D17_2062bc5ac9)
  case option18(RoutethreadU2DCommandRequestU2DOptionU2D18_efd9410c75)
  case option19(RoutethreadU2DCommandRequestU2DOptionU2D19_69af29ff38)
  case option20(RoutethreadU2DCommandRequestU2DOptionU2D20_a7b79a122c)
  case option21(RoutethreadU2DCommandRequestU2DOptionU2D21_acfc5a8edb)
  case option22(RoutethreadU2DCommandRequestU2DOptionU2D22_046177e27a)
  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    var matches: [(Int, RoutethreadU2DCommandRequest_1c166d525c)] = []
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("fork")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D1_8d889103a9.self) {
      matches.append((1, .option1(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("import-session")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D2_891d4598b0.self) {
      matches.append((2, .option2(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("prepare-worktree")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D3_b01e26e043.self) {
      matches.append((3, .option3(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("start")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D4_d67aed1d5f.self) {
      matches.append((4, .option4(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("set-group")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D5_21cd039cb3.self) {
      matches.append((5, .option5(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("clear-group")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D6_1ae7de2180.self) {
      matches.append((6, .option6(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("rename")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D7_2e4d2aaed0.self) {
      matches.append((7, .option7(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("acknowledge")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D8_c3363423bb.self) {
      matches.append((8, .option8(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("set-done")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D9_80906c6ddc.self) {
      matches.append((9, .option9(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("set-starred")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D10_ebd70a208b.self) {
      matches.append((10, .option10(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("set-worktree")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D11_b79d8f64de.self) {
      matches.append((11, .option11(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("delete-worktree-group")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D12_5b8a9e0be2.self) {
      matches.append((12, .option12(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("remove-threads")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D13_a1015ce718.self) {
      matches.append((13, .option13(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("archive")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D14_431be1ab7e.self) {
      matches.append((14, .option14(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("unarchive")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D15_a93ba7bf23.self) {
      matches.append((15, .option15(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("delete")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D16_370ff0ec0a.self) {
      matches.append((16, .option16(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("reorder")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D17_2062bc5ac9.self) {
      matches.append((17, .option17(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("reorder-flat")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D18_efd9410c75.self) {
      matches.append((18, .option18(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("set-workspace")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D19_69af29ff38.self) {
      matches.append((19, .option19(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("create")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D20_a7b79a122c.self) {
      matches.append((20, .option20(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("link-pull-request")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D21_acfc5a8edb.self) {
      matches.append((21, .option21(value)))
    }
    if RemoteUnionProbe.matchesProperty(decoder, property: "kind", literals: [.string("unlink-pull-request")]), let value = try? container.decode(RoutethreadU2DCommandRequestU2DOptionU2D22_046177e27a.self) {
      matches.append((22, .option22(value)))
    }
    guard matches.count == 1 else {
      let detail = matches.isEmpty ? "No union option matched RoutethreadU2DCommandRequest_1c166d525c" : "Ambiguous union RoutethreadU2DCommandRequest_1c166d525c matched options " + matches.map { String($0.0) }.joined(separator: ", ")
      throw DecodingError.typeMismatch(RoutethreadU2DCommandRequest_1c166d525c.self, .init(codingPath: decoder.codingPath, debugDescription: detail))
    }
    self = matches[0].1
  }
  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .option1(let value): try container.encode(value)
    case .option2(let value): try container.encode(value)
    case .option3(let value): try container.encode(value)
    case .option4(let value): try container.encode(value)
    case .option5(let value): try container.encode(value)
    case .option6(let value): try container.encode(value)
    case .option7(let value): try container.encode(value)
    case .option8(let value): try container.encode(value)
    case .option9(let value): try container.encode(value)
    case .option10(let value): try container.encode(value)
    case .option11(let value): try container.encode(value)
    case .option12(let value): try container.encode(value)
    case .option13(let value): try container.encode(value)
    case .option14(let value): try container.encode(value)
    case .option15(let value): try container.encode(value)
    case .option16(let value): try container.encode(value)
    case .option17(let value): try container.encode(value)
    case .option18(let value): try container.encode(value)
    case .option19(let value): try container.encode(value)
    case .option20(let value): try container.encode(value)
    case .option21(let value): try container.encode(value)
    case .option22(let value): try container.encode(value)
    }
  }
}
