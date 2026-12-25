import Foundation

enum RichChatMarkdownBlock: Equatable {
  case heading(level: Int, text: String)
  case paragraph(String)
  case fileCard(RichChatFileRef)
  /// Unordered list whose every row is a standalone local-artifact link —
  /// rendered as cards without bullets. Mixed lists keep their markers.
  case fileCardList([RichChatFileRef])
  case orderedList([String])
  case unorderedList([String])
  case code(language: String?, source: String)
  case table(headers: [String], rows: [[String]])
  case quote(String)
}

final class RichChatValueCache<Value>: @unchecked Sendable {
  private final class Box: NSObject {
    let value: Value
    init(_ value: Value) { self.value = value }
  }

  private let cache = NSCache<NSString, Box>()

  init(countLimit: Int) {
    cache.countLimit = countLimit
  }

  func value(forKey key: String, build: () -> Value) -> Value {
    let nsKey = key as NSString
    if let cached = cache.object(forKey: nsKey) {
      return cached.value
    }
    let built = build()
    cache.setObject(Box(built), forKey: nsKey)
    return built
  }
}

enum RichChatMarkdownParser {
  private static let cache = RichChatValueCache<[RichChatMarkdownBlock]>(countLimit: 256)

  static func parse(_ source: String) -> [RichChatMarkdownBlock] {
    cache.value(forKey: source) { parseUncached(source) }
  }

  private static func parseUncached(_ source: String) -> [RichChatMarkdownBlock] {
    let lines = source.replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
      .components(separatedBy: "\n")
    var blocks: [RichChatMarkdownBlock] = []
    var index = 0

    while index < lines.count {
      let line = lines[index]
      if line.trimmingCharacters(in: .whitespaces).isEmpty {
        index += 1
        continue
      }

      if let fence = openingFence(line) {
        let language = fence.info.split(whereSeparator: \.isWhitespace).first.map(String.init)
        index += 1
        var code: [String] = []
        while index < lines.count {
          let candidate = lines[index]
          index += 1
          if let close = fenceMatch(candidate.unicodeScalars),
            close.marker == fence.marker, close.length >= fence.length,
            close.info.allSatisfy({ $0 == " " || $0 == "\t" })
          {
            break
          }
          let indentation = min(fence.indent, candidate.prefix { $0 == " " }.count)
          code.append(String(candidate.dropFirst(indentation)))
        }
        blocks.append(.code(language: language, source: code.joined(separator: "\n")))
        continue
      }

      if let heading = heading(from: line) {
        blocks.append(heading)
        index += 1
        continue
      }

      if index + 1 < lines.count, isTableRow(line), isTableDivider(lines[index + 1]) {
        let headers = tableCells(line)
        index += 2
        var rows: [[String]] = []
        while index < lines.count, isTableRow(lines[index]) {
          rows.append(tableCells(lines[index]))
          index += 1
        }
        blocks.append(.table(headers: headers, rows: rows))
        continue
      }

      if line.trimmingCharacters(in: .whitespaces).hasPrefix(">") {
        var quote: [String] = []
        while index < lines.count {
          let candidate = lines[index].trimmingCharacters(in: .whitespaces)
          guard candidate.hasPrefix(">") else { break }
          quote.append(String(candidate.dropFirst()).trimmingCharacters(in: .whitespaces))
          index += 1
        }
        blocks.append(.quote(quote.joined(separator: "\n")))
        continue
      }

      // 4-space/tab indented text is code, never lists or cards.
      if line.hasPrefix("    ") || line.hasPrefix("\t") {
        var code: [String] = []
        while index < lines.count,
          lines[index].hasPrefix("    ") || lines[index].hasPrefix("\t") ||
          lines[index].trimmingCharacters(in: .whitespaces).isEmpty
        {
          let candidate = lines[index]
          if candidate.hasPrefix("    ") {
            code.append(String(candidate.dropFirst(4)))
          } else if candidate.hasPrefix("\t") {
            code.append(String(candidate.dropFirst()))
          } else {
            code.append("")
          }
          index += 1
        }
        var source = code.joined(separator: "\n")
        while source.hasSuffix("\n") { source.removeLast() }
        blocks.append(.code(language: nil, source: source))
        continue
      }

      if orderedItem(from: line) != nil {
        var items: [String] = []
        while index < lines.count, let item = orderedItem(from: lines[index]) {
          items.append(item)
          index += 1
        }
        blocks.append(.orderedList(items))
        continue
      }

      if let firstItem = unorderedItem(from: line) {
        var items = [firstItem]
        index += 1
        while index < lines.count, let item = unorderedItem(from: lines[index]) {
          items.append(item)
          index += 1
        }
        // An unordered list made exclusively of standalone artifact links is a
        // card list with no markers; anything else keeps bullet semantics.
        // Indented rows are code, never card candidates.
        let indented = items.contains { $0.hasPrefix("    ") || $0.hasPrefix("\t") }
        let cards: [RichChatFileRef] = indented ? [] : items.compactMap { item -> RichChatFileRef? in
          guard let link = RichChatFilePolicy.markdownLink(in: item) else { return nil }
          return RichChatFilePolicy.markdownFileRef(src: link.destination, name: nil)
        }
        if items.count == cards.count, !cards.isEmpty {
          blocks.append(.fileCardList(cards))
        } else {
          blocks.append(.unorderedList(items))
        }
        continue
      }

      var paragraph = [line]
      index += 1
      while index < lines.count, !startsBlock(lines[index], next: lines[safe: index + 1]) {
        paragraph.append(lines[index])
        index += 1
      }
      let paragraphText = paragraph.joined(separator: "\n")
      // A paragraph whose whole content is one standalone artifact link is a
      // file card, not prose. 4-space/tab indented text stays code.
      let isCodeIndented = paragraphText.hasPrefix("    ") || paragraphText.hasPrefix("\t")
      if paragraph.count == 1, !isCodeIndented,
        let link = RichChatFilePolicy.markdownLink(in: paragraphText),
        let card = RichChatFilePolicy.markdownFileRef(src: link.destination, name: nil)
      {
        blocks.append(.fileCard(card))
      } else {
        blocks.append(.paragraph(paragraphText))
      }
    }

    return blocks
  }

  /// `/^ {0,3}(`{3,}|~{3,})(.*)$/` without the JavaScript line terminators `.` refuses.
  static func fenceMatch(_ body: String.UnicodeScalarView)
    -> (marker: Unicode.Scalar, length: Int, indent: Int, info: String)?
  {
    var index = body.startIndex
    var spaces = 0
    while index < body.endIndex, body[index] == " ", spaces < 3 {
      spaces += 1
      index = body.index(after: index)
    }
    guard index < body.endIndex, body[index] == "`" || body[index] == "~" else { return nil }
    let marker = body[index]
    var length = 0
    while index < body.endIndex, body[index] == marker {
      length += 1
      index = body.index(after: index)
    }
    let info = body[index...]
    guard length >= 3, !info.contains(where: { ["\r", "\u{2028}", "\u{2029}"].contains($0) })
    else { return nil }
    return (marker, length, spaces, String(info))
  }

  private static func openingFence(_ line: String)
    -> (marker: Unicode.Scalar, length: Int, indent: Int, info: String)?
  {
    guard let fence = fenceMatch(line.unicodeScalars),
      fence.marker != "`" || !fence.info.contains("`") else { return nil }
    return fence
  }

  private static func heading(from line: String) -> RichChatMarkdownBlock? {
    let prefix = line.prefix { $0 == "#" }
    guard (1...6).contains(prefix.count), line.dropFirst(prefix.count).first == " " else {
      return nil
    }
    return .heading(level: prefix.count, text: String(line.dropFirst(prefix.count + 1)))
  }

  private static func orderedItem(from line: String) -> String? {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    guard let separator = trimmed.firstIndex(of: ".") else { return nil }
    let number = trimmed[..<separator]
    let remainder = trimmed[trimmed.index(after: separator)...]
    guard !number.isEmpty, number.allSatisfy(\.isNumber), remainder.first == " " else {
      return nil
    }
    return String(remainder.dropFirst())
  }

  private static func unorderedItem(from line: String) -> String? {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    guard trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") else { return nil }
    return String(trimmed.dropFirst(2))
  }

  private static func isTableRow(_ line: String) -> Bool {
    line.contains("|") && tableCells(line).count > 1
  }

  private static func isTableDivider(_ line: String) -> Bool {
    let cells = tableCells(line)
    return !cells.isEmpty
      && cells.allSatisfy { cell in
        let divider = cell.replacingOccurrences(of: ":", with: "")
          .trimmingCharacters(in: .whitespaces)
        return divider.count >= 3 && divider.allSatisfy { $0 == "-" }
      }
  }

  private static func tableCells(_ line: String) -> [String] {
    var trimmed = line.trimmingCharacters(in: .whitespaces)
    if trimmed.hasPrefix("|") { trimmed.removeFirst() }
    if trimmed.hasSuffix("|") { trimmed.removeLast() }
    return trimmed.split(separator: "|", omittingEmptySubsequences: false).map {
      String($0).trimmingCharacters(in: .whitespaces)
    }
  }

  private static func startsBlock(_ line: String, next: String?) -> Bool {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    return trimmed.isEmpty || openingFence(line) != nil || heading(from: line) != nil
      || trimmed.hasPrefix(">") || orderedItem(from: line) != nil
      || unorderedItem(from: line) != nil
      || (next.map { isTableRow(line) && isTableDivider($0) } ?? false)
  }
}

extension Array {
  fileprivate subscript(safe index: Index) -> Element? {
    indices.contains(index) ? self[index] : nil
  }
}
