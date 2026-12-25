import Foundation
import SwiftUI

struct RichChatMessageText: View {
  let text: AttributedString
  let role: PoracodeChatTextRole
  let collapses: Bool
  /// Caps the expanded height and scrolls beyond it. Nil keeps expansion unbounded.
  var expandedMaxHeight: CGFloat? = nil

  @State private var expanded = false
  @Environment(\.richChatFindHighlight) private var find
  @State private var fullHeight: CGFloat = 0
  @State private var collapsedHeight: CGFloat = 0
  @ScaledMetric(relativeTo: .caption) private var captionScale: CGFloat = 1

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      if expanded && collapses && !find.revealsItem, let maxHeight = expandedMaxHeight {
        ScrollView {
          visibleText(lineLimit: nil)
        }
        .frame(maxHeight: maxHeight * captionScale)
      } else {
        visibleText(lineLimit: expanded || !collapses || find.revealsItem ? nil : 4)
      }

      if collapses && isOverflowing && !find.revealsItem {
        Button(action: toggleExpanded) {
          Image(systemName: expanded ? "chevron.up" : "chevron.down")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .frame(minWidth: 44, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
          expanded ? RichChatStrings.hideDetails : RichChatStrings.showDetails)
      }
    }
    .background {
      if collapses {
        ZStack {
          measuredText(lineLimit: nil, key: RichChatFullTextHeightPreference.self)
          measuredText(lineLimit: 4, key: RichChatCollapsedTextHeightPreference.self)
        }
      }
    }
    .onPreferenceChange(RichChatFullTextHeightPreference.self) { fullHeight = $0 }
    .onPreferenceChange(RichChatCollapsedTextHeightPreference.self) { collapsedHeight = $0 }
  }

  private var isOverflowing: Bool {
    fullHeight > collapsedHeight + 0.5
  }

  private func visibleText(lineLimit: Int?) -> some View {
    find.text(text, part: .body)
      .poracodeChatText(role)
      .lineLimit(lineLimit)
      .textSelection(.enabled)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func styledText(lineLimit: Int?) -> some View {
    Text(text)
      .poracodeChatText(role)
      .lineLimit(lineLimit)
  }

  private func measuredText<Key: PreferenceKey>(
    lineLimit: Int?,
    key: Key.Type
  ) -> some View where Key.Value == CGFloat {
    styledText(lineLimit: lineLimit)
      .fixedSize(horizontal: false, vertical: true)
      .hidden()
      .background {
        GeometryReader { proxy in
          Color.clear.preference(key: key, value: proxy.size.height)
        }
      }
  }

  private func toggleExpanded() {
    withAnimation(.snappy(duration: 0.22)) { expanded.toggle() }
  }
}

private struct RichChatFullTextHeightPreference: PreferenceKey {
  static let defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = max(value, nextValue())
  }
}

private struct RichChatCollapsedTextHeightPreference: PreferenceKey {
  static let defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = max(value, nextValue())
  }
}

@MainActor
enum RichChatAttributedText {
  private static let presentationCache = RichChatValueCache<AttributedString>(countLimit: 512)
  private static let linksCache = RichChatValueCache<[URL]>(countLimit: 512)

  private static let linkDetector = try? NSDataDetector(
    types: NSTextCheckingResult.CheckingType.link.rawValue
  )

  static func plainText(_ source: String) -> String { String(inlineMarkdown(source).characters) }

  private static func inlineMarkdown(_ source: String) -> AttributedString {
    (try? AttributedString(
        markdown: source,
        options: AttributedString.MarkdownParsingOptions(
          interpretedSyntax: .inlineOnlyPreservingWhitespace
        )
    )) ?? AttributedString(source)
  }

  static func presentation(
    _ source: String,
    projectLocation: ProjectLocation? = nil,
    allowsVideoLinks: Bool = false
  ) -> AttributedString {
    let locationTag = projectLocation.map {
      "\($0.kind.rawValue):\($0.path.count):\($0.path):\($0.distro ?? "")"
    } ?? ""
    let cacheKey = "\(allowsVideoLinks ? "1" : "0"):\(locationTag.count):\(locationTag):\(source)"
    return presentationCache.value(forKey: cacheKey) {
      var result = inlineMarkdown(source)

      let matches = linkDetector?.matches(
        in: source,
        options: [],
        range: NSRange(source.startIndex..., in: source)
      ) ?? []
      let rendered = String(result.characters)
      for match in matches {
        guard let url = match.url,
          let sourceRange = Range(match.range, in: source)
        else { continue }
        let visibleURL = String(source[sourceRange])
        var searchStart = rendered.startIndex
        while searchStart < rendered.endIndex,
          let renderedRange = rendered[searchStart...].range(of: visibleURL)
        {
          guard
            let lower = AttributedString.Index(renderedRange.lowerBound, within: result),
            let upper = AttributedString.Index(renderedRange.upperBound, within: result)
          else { break }
          result[lower..<upper].link = url
          searchStart = renderedRange.upperBound
        }
      }
      let resolvesVideos = allowsVideoLinks || projectLocation != nil
      if projectLocation != nil || resolvesVideos {
        for run in Array(result.runs) {
          let target = projectLocation.flatMap { location -> ProjectWorkspaceFileTarget? in
            if let link = run.link {
              return RichChatProjectFileLink.target(link.relativeString, in: location, markdown: true)
            } else if run.inlinePresentationIntent?.contains(.code) == true {
              return RichChatProjectFileLink.target(
                String(result[run.range].characters), in: location, markdown: false)
            } else {
              return nil
            }
          }
          if let target, let url = RichChatProjectFileLink.url(for: target) {
            result[run.range].link = url
            continue
          }
          if let link = run.link {
            if resolvesVideos,
              let videoURL = RichChatVideoPresentation.inlineVideoURL(
                for: link.relativeString, markdown: true)
            {
              result[run.range].link = videoURL
            } else if !RichChatProjectFileLink.isExternal(link) {
              result[run.range].link = nil
            }
          } else if resolvesVideos, run.inlinePresentationIntent?.contains(.code) == true {
            let code = String(result[run.range].characters)
            if let videoURL = RichChatVideoPresentation.inlineVideoURL(for: code, markdown: false) {
              result[run.range].link = videoURL
            }
          }
        }
      }
      return result
    }
  }

  static func externalLinks(in source: String) -> [URL] {
    linksCache.value(forKey: source) {
      let attributed = presentation(source)
      var links: [URL] = []
      var seen = Set<String>()
      for run in attributed.runs {
        guard let link = run.link, let scheme = link.scheme?.lowercased(),
          scheme == "http" || scheme == "https", seen.insert(link.absoluteString).inserted
        else { continue }
        links.append(link)
      }
      return links
    }
  }

  static func standaloneSourceReference(
    in text: AttributedString, projectLocation: ProjectLocation?
  ) -> RichChatSourceReference? {
    guard let projectLocation, let url = text.runs.first?.link,
      let target = RichChatProjectFileLink.target(from: url, in: projectLocation),
      text.runs.allSatisfy({ $0.link == url })
    else { return nil }
    return RichChatSourceReference(target: target, url: url, authoredLabel: String(text.characters))
  }
}

struct RichChatMessageSupplementView: View {
  let supplement: RichMessageSupplementPresentation
  /// Only assistant-produced files become download cards; user message file
  /// references keep the compact attachment row.
  var isAssistant: Bool = false
  var findPart: RichChatFindPart? = nil
  @Environment(\.richChatFindHighlight) private var find

  var body: some View {
    switch supplement {
    case .video(let video):
      RichChatInlineVideo(video: video)
    case .skill(let name, let pluginName):
      compactRow(systemImage: "sparkles", title: pluginName ?? name, subtitle: "/\(name)")
    case .mcp(let name):
      compactRow(systemImage: "externaldrive.connected.to.line.below", title: "@\(name)")
    case .thread(let threadID, let title):
      compactRow(systemImage: "bubble.left.and.bubble.right", title: "@\(title.isEmpty ? threadID : title)")
    case .diffComment(let target, let body):
      VStack(alignment: .leading, spacing: 4) {
        Label(target, systemImage: "text.bubble")
          .poracodeChatText(.metadata, weight: .semibold)
          .foregroundStyle(.secondary)
        Text(body)
          .poracodeChatText(.metadata)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(.leading, 8)
      .overlay(alignment: .leading) {
        Rectangle().fill(.quaternary).frame(width: 1)
      }
    case .file(let path, let name, let isAttachment):
      if let video = RichVideoPresentation.resolve(path, name: name) {
        RichChatInlineVideo(video: video)
      } else if isAssistant, let ref = RichChatFilePolicy.typedFileRef(path: path, name: name) {
        RichChatFileCard(ref: ref)
      } else {
        compactRow(
          systemImage: isAttachment ? "paperclip" : "doc",
          title: name ?? URL(fileURLWithPath: path).lastPathComponent,
          subtitle: path
        )
      }
    }
  }

  private func compactRow(
    systemImage: String,
    title: String,
    subtitle: String? = nil
  ) -> some View {
    HStack(spacing: 7) {
      Image(systemName: systemImage)
        .font(.caption)
        .foregroundStyle(.secondary)
        .frame(width: 16)
      VStack(alignment: .leading, spacing: 1) {
        highlight(title, searchable: subtitle == nil || subtitle == title)
          .poracodeChatText(.metadata, weight: .medium)
          .lineLimit(find.revealsItem && find.active?.part == findPart ? nil : 1)
        if let subtitle, subtitle != title {
          highlight(subtitle, searchable: true)
            .poracodeChatText(.metadata)
            .foregroundStyle(.tertiary)
            .lineLimit(find.revealsItem && find.active?.part == findPart ? nil : 1)
            .truncationMode(.middle)
        }
      }
      Spacer(minLength: 0)
    }
    .padding(.leading, 4)
  }

  private func highlight(_ text: String, searchable: Bool) -> Text {
    let source = AttributedString(text)
    return find.text(source, part: searchable && supplement.findText == text ? findPart : nil)
  }
}
