import Foundation

struct RichVideoPresentation: Equatable, Sendable, Identifiable {
  let target: String
  let name: String
  let externalURL: URL?
  var id: String { target }

  static func resolve(_ source: String, name: String? = nil, mimeType: String? = nil) -> Self? {
    let source = source.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !source.isEmpty, !source.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else { return nil }
    let webURL = URL(string: source).flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
    guard webURL != nil || RichChatFilePolicy.isSafeFileSource(source) else { return nil }
    guard let target = webURL?.absoluteString ?? RichChatFilePolicy.localPath(from: source) else { return nil }
    let path = webURL?.path ?? target
    let ext = (path as NSString).pathExtension.lowercased()
    guard mimeType?.lowercased().hasPrefix("video/") == true
      || ["mp4", "m4v", "mov", "webm", "mkv", "avi", "mpeg", "mpg", "ogv"].contains(ext)
    else { return nil }
    return Self(target: target, name: name?.isEmpty == false ? name! : RichChatFilePolicy.basename(path), externalURL: webURL)
  }
}

/// Mirrors desktop's typed files, completed Markdown links, and successful
/// MCP resource/resource_link video results. Code examples never become media,
/// and a search's resource links are hits it found rather than media it produced.
enum RichChatVideoPresentation {
  static func videos(in items: [RichRuntimeItem]) -> [RichVideoPresentation] {
    var seen = Set<String>()
    return items.reversed().filter { $0.parentItemID == nil }.flatMap(videos(for:))
      .filter { seen.insert($0.id).inserted }
  }

  static func videos(for item: RichRuntimeItem) -> [RichVideoPresentation] {
    var result: [RichVideoPresentation] = []
    if item.type == RichItemType.userMessage || item.type == RichItemType.assistantMessage {
      for block in (RichContentDecoder.decodeMessageContent(item.payload) ?? []).reversed() {
        if case .file(let path, let name, let mimeType, _) = block,
          let video = RichVideoPresentation.resolve(path, name: name, mimeType: mimeType) {
          result.append(video)
        }
      }
      if item.type == RichItemType.assistantMessage, item.state == .completed {
        result += markdownVideos(RichChatPresentation.messageBody(for: item)).reversed()
      }
    } else if item.state == .completed,
      ["tool_call", "mcp_tool_call", "dynamic_tool_call", "image_view", "command_execution", "file_change", "web_search"].contains(item.type),
      let payload = item.payload?.objectValue, payload["status"]?.stringValue == "success",
      payload["kind"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        != "search",
      let value = payload["result"], value.objectValue?["isError"]?.boolValue != true {
      let content = value.arrayValue ?? value.objectValue?["content"]?.arrayValue ?? []
      for block in content.reversed() {
        guard let object = block.objectValue else { continue }
        let resource = object["type"]?.stringValue == "resource" ? object["resource"]?.objectValue
          : object["type"]?.stringValue == "resource_link" ? object : nil
        if let resource, let uri = resource["uri"]?.stringValue,
          let video = RichVideoPresentation.resolve(uri, name: resource["name"]?.stringValue, mimeType: resource["mimeType"]?.stringValue) {
          result.append(video)
        }
      }
    }
    return result
  }

  private static let linkScheme = "poracode-transcript-video"

  static func isVideoReference(_ url: URL) -> Bool {
    url.scheme == linkScheme
  }

  /// Internal link encoding for inline video references inside prose or code.
  /// External HTTP/HTTPS URLs return nil so they keep normal web-link behavior.
  static func inlineVideoURL(for source: String, name: String? = nil, markdown: Bool) -> URL? {
    let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, markdown || !trimmed.contains(where: \.isWhitespace) else {
      return nil
    }
    let resolvedSource = markdown
      ? RichChatFilePolicy.decodedMarkdownDestination(trimmed)
      : trimmed
    guard let resolvedSource,
      !resolvedSource.split(whereSeparator: { $0 == "/" || $0 == "\\" }).contains(where: {
        $0 == ".." || $0 == "..." || $0.contains("…")
      }),
      let video = RichVideoPresentation.resolve(resolvedSource, name: name),
      video.externalURL == nil
    else { return nil }
    var components = URLComponents()
    components.scheme = linkScheme
    components.host = "video"
    components.queryItems = [
      URLQueryItem(name: "target", value: video.target),
      URLQueryItem(name: "name", value: video.name),
    ]
    return components.url
  }

  static func video(from url: URL) -> RichVideoPresentation? {
    guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
      components.scheme == linkScheme,
      components.host == "video",
      components.path.isEmpty,
      components.fragment == nil,
      let items = components.queryItems,
      let target = items.first(where: { $0.name == "target" })?.value,
      !target.split(whereSeparator: { $0 == "/" || $0 == "\\" }).contains("..")
    else { return nil }
    let name = items.first(where: { $0.name == "name" })?.value
    guard let video = RichVideoPresentation.resolve(target, name: name), video.externalURL == nil
    else { return nil }
    return video
  }

  /// Videos that should render as embedded players inside a Markdown paragraph
  /// and whether surrounding visible prose remains to render above them.
  static func inlineMarkdownParagraph(_ text: String) -> (videos: [RichVideoPresentation], showsText: Bool) {
    let lower = text.lowercased()
    guard text.contains("[") || lower.contains("<video") || lower.contains("<source"),
      let parsed = try? AttributedString(markdown: text)
    else { return ([], true) }
    var embeddedVideos: [RichVideoPresentation] = []
    var html = RichChatHTMLVideoCollector()
    var hasNonMediaText = false
    var soleLink: URL?
    var soleLinkLabel = ""
    var canBeStandaloneLink = true
    var sawUnlinkedSeparatorAfterLink = false
    for run in parsed.runs {
      let value = String(parsed[run.range].characters)
      let intent = run.inlinePresentationIntent ?? []
      if intent.contains(.inlineHTML) || intent.contains(.blockHTML) {
        embeddedVideos += html.consume(value)
        continue
      }
      guard html.isVisible, !html.insideVideo else { continue }
      if let imageURL = run.imageURL {
        let source = RichChatFilePolicy.decodedMarkdownDestination(imageURL.absoluteString) ?? imageURL.absoluteString
        if let video = RichVideoPresentation.resolve(source, name: value) {
          embeddedVideos.append(video)
        } else if !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          hasNonMediaText = true
          canBeStandaloneLink = false
        }
        continue
      }
      if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        if soleLink != nil && run.link == nil { sawUnlinkedSeparatorAfterLink = true }
        continue
      }
      hasNonMediaText = true
      guard canBeStandaloneLink else { continue }
      if let link = run.link, !sawUnlinkedSeparatorAfterLink, soleLink == nil || soleLink == link {
        soleLink = link
        soleLinkLabel += value
      } else {
        canBeStandaloneLink = false
      }
    }
    if !embeddedVideos.isEmpty {
      return (embeddedVideos, hasNonMediaText)
    }
    if canBeStandaloneLink, let link = soleLink {
      let source = RichChatFilePolicy.decodedMarkdownDestination(link.absoluteString) ?? link.absoluteString
      if let video = RichVideoPresentation.resolve(
        source,
        name: soleLinkLabel.trimmingCharacters(in: .whitespacesAndNewlines)
      ) {
        return ([video], false)
      }
    }
    return ([], true)
  }

  /// Videos that should render as embedded players inside a Markdown paragraph:
  /// explicit media embeds (`![…](…)`, `<video>`) and standalone video-link
  /// paragraphs. Video links used inline inside prose stay badge links rather
  /// than rendering duplicate inline video cards.
  static func inlineMarkdownVideos(_ text: String) -> [RichVideoPresentation] {
    inlineMarkdownParagraph(text).videos
  }

  static func markdownVideos(_ text: String) -> [RichVideoPresentation] {
    let lower = text.lowercased()
    guard text.contains("[") || lower.contains("<video") || lower.contains("<source"),
      let parsed = try? AttributedString(markdown: text)
    else { return [] }
    var result: [RichVideoPresentation] = []
    var html = RichChatHTMLVideoCollector()
    for run in parsed.runs {
      let value = String(parsed[run.range].characters)
      let intent = run.inlinePresentationIntent ?? []
      if intent.contains(.inlineHTML) || intent.contains(.blockHTML) {
        result += html.consume(value)
      } else if html.isVisible, let link = run.link ?? run.imageURL {
        let source = RichChatFilePolicy.decodedMarkdownDestination(link.absoluteString) ?? link.absoluteString
        if let video = RichVideoPresentation.resolve(source, name: value) { result.append(video) }
      }
    }
    return result
  }
}

/// HTML is never rendered or executed here. Only visible video/source targets
/// become candidates, with comment and hidden-element state spanning runs.
private struct RichChatHTMLVideoCollector {
  private var hidden: [String] = []
  private var inComment = false
  private(set) var insideVideo = false
  var isVisible: Bool { hidden.isEmpty && !inComment }
  private static let hiddenTags: Set<String> = ["script", "style", "template", "textarea", "title", "noscript", "iframe", "object"]
  private static let tokens = try! NSRegularExpression(pattern: #"<!--|-->|</?([A-Za-z][A-Za-z0-9:-]*)\b[^>]*>"#)
  private static let source = try! NSRegularExpression(pattern: #"(?i)(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#)
  private static let title = try! NSRegularExpression(pattern: #"(?i)(?:^|\s)title\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#)
  private static let entities = try! NSRegularExpression(pattern: #"&(?:#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]+);"#)

  mutating func consume(_ value: String) -> [RichVideoPresentation] {
    var result: [RichVideoPresentation] = []
    for match in Self.tokens.matches(in: value, range: NSRange(value.startIndex..., in: value)) {
      guard let range = Range(match.range, in: value) else { continue }
      let tag = String(value[range])
      if tag == "<!--" { inComment = true; continue }
      if tag == "-->" { inComment = false; continue }
      guard !inComment, let nameRange = Range(match.range(at: 1), in: value) else { continue }
      let name = value[nameRange].lowercased()
      let closing = tag.hasPrefix("</")
      if Self.hiddenTags.contains(name) {
        if closing, hidden.last == name { hidden.removeLast() }
        else if !closing && !tag.hasSuffix("/>") { hidden.append(name) }
        continue
      }
      guard hidden.isEmpty else { continue }
      if name == "video" {
        if closing { insideVideo = false; continue }
        insideVideo = !tag.hasSuffix("/>")
      }
      guard !closing, name == "video" || (name == "source" && insideVideo),
        let source = Self.attribute(Self.source, in: tag),
        let video = RichVideoPresentation.resolve(source, name: Self.attribute(Self.title, in: tag), mimeType: "video/*")
      else { continue }
      result.append(video)
    }
    return result
  }

  private static func attribute(_ expression: NSRegularExpression, in tag: String) -> String? {
    guard let match = expression.firstMatch(in: tag, range: NSRange(tag.startIndex..., in: tag)),
      let range = (1...3).compactMap({ Range(match.range(at: $0), in: tag) }).first
    else { return nil }
    let value = String(tag[range])
    let decoded = NSMutableString(string: value)
    for entity in entities.matches(in: value, range: NSRange(value.startIndex..., in: value)).reversed() {
      guard let range = Range(entity.range, in: value),
        let parsed = try? AttributedString(markdown: String(value[range])) else { continue }
      decoded.replaceCharacters(in: entity.range, with: String(parsed.characters))
    }
    return decoded as String
  }
}
