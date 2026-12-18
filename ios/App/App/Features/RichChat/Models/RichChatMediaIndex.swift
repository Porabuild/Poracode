import Foundation

enum RichImagePresentation: Equatable, Sendable, Identifiable {
  case inline(source: String, classification: RichInlineImageClassification)
  case local(path: String)
  case remote(RichRemoteImageReference)

  var id: String {
    switch self {
    case .inline(let source, _): "inline:\(source.hashValue)"
    case .local(let path): "local:\(path)"
    case .remote(let reference):
      "remote:\(reference.threadID.utf8.count):\(reference.threadID)"
        + "\(reference.itemID.utf8.count):\(reference.itemID)"
        + reference.path.map { part in
          switch part {
          case .key(let key): "k\(key.utf8.count):\(key)"
          case .index(let index): "i\(index);"
          }
        }.joined()
    }
  }
}

struct RichChatMediaCollection: Equatable {
  var images: [RichImagePresentation] = []
  var videos: [RichVideoPresentation] = []
}

/// Page-owned cache for loaded history. Unrelated streaming updates reuse the
/// completed items' parsed media; removed history releases its cached payloads.
struct RichChatMediaIndex {
  private struct CachedItem {
    let type: String
    let state: RichItemState
    let payload: RichJSON?
    let assistantText: String?
    let images: [RichImagePresentation]
    let videos: [RichVideoPresentation]
  }
  private var cache: [String: CachedItem] = [:]
  private let extractVideos: (RichRuntimeItem) -> [RichVideoPresentation]

  init(extractVideos: @escaping (RichRuntimeItem) -> [RichVideoPresentation] = RichChatVideoPresentation.videos(for:)) {
    self.extractVideos = extractVideos
  }

  mutating func images(in items: [RichRuntimeItem]) -> [RichImagePresentation] { media(in: items).images }

  mutating func media(in items: [RichRuntimeItem]) -> RichChatMediaCollection {
    let eligibleTypes: Set<String> = [
      RichItemType.userMessage, RichItemType.assistantMessage, "image_view",
      "tool_call", "mcp_tool_call", "dynamic_tool_call", "command_execution", "file_change", "web_search",
    ]
    var currentIDs = Set<String>()
    var seenImages = Set<String>()
    var seenVideos = Set<String>()
    var result = RichChatMediaCollection()
    for item in items.reversed() where item.parentItemID == nil && eligibleTypes.contains(item.type) {
      currentIDs.insert(item.id)
      let value: CachedItem
      if let cached = cache[item.id], cached.type == item.type, cached.state == item.state,
        cached.payload == item.payload, cached.assistantText == item.streams["assistant_text"] {
        value = cached
      } else {
        value = CachedItem(
          type: item.type, state: item.state, payload: item.payload, assistantText: item.streams["assistant_text"],
          images: item.payload?.objectValue?["status"]?.stringValue == "error" ? [] : RichChatPresentation.images(for: item),
          videos: extractVideos(item)
        )
        cache[item.id] = value
      }
      result.images += value.images.reversed().filter { seenImages.insert($0.id).inserted }
      result.videos += value.videos.filter { seenVideos.insert($0.id).inserted }
    }
    cache = cache.filter { currentIDs.contains($0.key) }
    return result
  }
}

extension RichChatPresentation {
  static func images(for item: RichRuntimeItem) -> [RichImagePresentation] {
    var values: [RichImagePresentation] = []
    for block in RichContentDecoder.decodeMessageContent(item.payload) ?? [] {
      switch block {
      case .image(_, let source, let path, _, _):
        if let classification = RichImagePolicy.classify(source) {
          values.append(.inline(source: source, classification: classification))
        } else if let path, !path.isEmpty {
          values.append(.local(path: path))
        }
      case .file(let path, _, let mimeType, _)
      where mimeType?.lowercased().hasPrefix("image/") == true:
        values.append(.local(path: path))
      default:
        break
      }
    }
    collectRemoteImages(item.payload, into: &values, depth: 0)
    var seen: Set<String> = []
    return values.filter { seen.insert($0.id).inserted }.prefix(8).map { $0 }
  }

  static func inlineImageData(
    source: String,
    classification: RichInlineImageClassification
  ) -> Data? {
    let encoded: String
    switch classification.kind {
    case .rawSVG:
      return nil
    case .base64:
      encoded = source
    case .dataURL:
      guard let comma = source.firstIndex(of: ","),
        source[..<comma].localizedCaseInsensitiveContains(";base64")
      else { return nil }
      encoded = String(source[source.index(after: comma)...])
    }
    return Data(base64Encoded: encoded, options: [.ignoreUnknownCharacters])
  }

  private static func collectRemoteImages(
    _ value: RichJSON?,
    into output: inout [RichImagePresentation],
    depth: Int
  ) {
    guard let value, depth <= 8, output.count < 8 else { return }
    if let reference = RichImagePolicy.decodeRemoteReference(value) {
      output.append(.remote(reference))
      return
    }
    switch value {
    case .object(let object):
      for child in object.values { collectRemoteImages(child, into: &output, depth: depth + 1) }
    case .array(let array):
      for child in array { collectRemoteImages(child, into: &output, depth: depth + 1) }
    default:
      break
    }
  }
}
