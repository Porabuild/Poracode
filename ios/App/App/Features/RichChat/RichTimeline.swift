import Foundation
import os

struct RichCompletedTurn: Sendable, Equatable {
  let startedAtMilliseconds: Int64
  let endedAtMilliseconds: Int64
  var anchorItemID: String?

  var durationMilliseconds: Int64 { endedAtMilliseconds - startedAtMilliseconds }
  var isDisplayable: Bool { durationMilliseconds >= 1_000 }
}

struct RichRawTimelineNode: Sendable, Equatable {
  let item: RichRuntimeItem
  let children: [RichRawTimelineNode]
}

struct RichVisibleTimelineNode: Sendable, Equatable {
  let item: RichRuntimeItem
  let children: [RichTimelineEntry]
}

indirect enum RichTimelineEntry: Sendable, Equatable {
  case item(RichVisibleTimelineNode)
  case group(stableID: String, members: [RichVisibleTimelineNode])
}

extension RichTimelineEntry {
  /// Runtime items this entry addresses directly (the entry's own node or its
  /// group members), excluding nested child entries.
  var runtimeItems: [RichRuntimeItem] {
    switch self {
    case .item(let node): [node.item]
    case .group(_, let members): members.map { $0.item }
    }
  }

  func contains(itemID: String) -> Bool {
    switch self {
    case .item(let node): node.contains(itemID: itemID)
    case .group(_, let members): members.contains { $0.contains(itemID: itemID) }
    }
  }
}

extension RichVisibleTimelineNode {
  func contains(itemID: String) -> Bool {
    item.id == itemID || children.contains { $0.contains(itemID: itemID) }
  }
}

struct RichTimelineProjection: Sendable, Equatable {
  /// Lossless transport order, including presentation-hidden items.
  let rawItems: [RichRuntimeItem]
  /// Lossless hierarchy. Orphans, self-parents, and cycles become roots.
  let rawRoots: [RichRawTimelineNode]
  let visibleEntries: [RichTimelineEntry]
  let hiddenItemIDs: Set<String>

  var activityTailID: String? {
    for entry in visibleEntries.reversed() {
      switch entry {
      case .group(let stableID, _):
        return stableID
      case .item(let node):
        if node.item.type == RichItemType.reasoning,
          (node.item.streams["reasoning_text"] ?? "").allSatisfy(\.isWhitespace) { continue }
        return nil
      }
    }
    return nil
  }
}

enum RichTimeline {
  static func project(
    _ items: [RichRuntimeItem],
    explicitlyHiddenItemID: String? = nil
  ) -> RichTimelineProjection {
    var ordered: [RichRuntimeItem] = []
    var byID: [String: RichRuntimeItem] = [:]
    for item in items where byID[item.id] == nil {
      ordered.append(item)
      byID[item.id] = item
    }

    let parentByID = Dictionary(
      uniqueKeysWithValues: ordered.map {
        ($0.id, safeParent(of: $0, in: byID))
      })
    var roots: [RichRuntimeItem] = []
    var children: [String: [RichRuntimeItem]] = [:]
    for item in ordered {
      if let parent = parentByID[item.id] ?? nil {
        children[parent, default: []].append(item)
      } else {
        roots.append(item)
      }
    }
    func rawNode(_ item: RichRuntimeItem) -> RichRawTimelineNode {
      RichRawTimelineNode(
        item: item,
        children: children[item.id, default: []].map(rawNode)
      )
    }
    let rawRoots = roots.map(rawNode)
    var hidden: Set<String> = []
    let nodes = rawRoots.flatMap {
      visibleNodes($0, explicitlyHiddenItemID: explicitlyHiddenItemID, hidden: &hidden)
    }
    return RichTimelineProjection(
      rawItems: ordered,
      rawRoots: rawRoots,
      visibleEntries: groupSiblings(nodes),
      hiddenItemIDs: hidden
    )
  }

  /// O(1) fast-path for high-frequency live streaming deltas: when only a single
  /// existing item's `streams` changed without altering hierarchy, type, state,
  /// payload, or visibility, patch that node in place instead of rebuilding the
  /// full dictionary/parent/grouping projection on every token.
  static func updatingStreamOnly(
    in projection: RichTimelineProjection,
    previousItems: [RichRuntimeItem],
    newItems: [RichRuntimeItem]
  ) -> RichTimelineProjection? {
    guard previousItems.count == newItems.count, !newItems.isEmpty else { return nil }
    var changedIndex: Int?
    for index in newItems.indices {
      if previousItems[index] != newItems[index] {
        guard changedIndex == nil else { return nil }
        changedIndex = index
      }
    }
    guard let index = changedIndex else { return projection }
    let oldItem = previousItems[index]
    let newItem = newItems[index]
    guard oldItem.id == newItem.id,
      oldItem.type == newItem.type,
      oldItem.state == newItem.state,
      oldItem.parentItemID == newItem.parentItemID,
      oldItem.payload == newItem.payload,
      oldItem.detailsDeferred == newItem.detailsDeferred,
      oldItem.type != RichItemType.reasoning,
      oldItem.type != RichItemType.userMessage,
      !projection.hiddenItemIDs.contains(newItem.id)
    else { return nil }

    var rawItems = projection.rawItems
    if index < rawItems.count, rawItems[index].id == newItem.id {
      rawItems[index] = newItem
    } else if let rawIdx = rawItems.firstIndex(where: { $0.id == newItem.id }) {
      rawItems[rawIdx] = newItem
    } else {
      return nil
    }

    func replaceRaw(_ nodes: [RichRawTimelineNode]) -> ([RichRawTimelineNode], Bool) {
      var updated = nodes
      for i in updated.indices.reversed() {
        if updated[i].item.id == newItem.id {
          updated[i] = RichRawTimelineNode(item: newItem, children: updated[i].children)
          return (updated, true)
        }
        if !updated[i].children.isEmpty {
          let (children, hit) = replaceRaw(updated[i].children)
          if hit {
            updated[i] = RichRawTimelineNode(item: updated[i].item, children: children)
            return (updated, true)
          }
        }
      }
      return (nodes, false)
    }

    func replaceVisible(_ entries: [RichTimelineEntry]) -> ([RichTimelineEntry], Bool) {
      var updated = entries
      for i in updated.indices.reversed() {
        switch updated[i] {
        case .item(let node):
          if node.item.id == newItem.id {
            updated[i] = .item(RichVisibleTimelineNode(item: newItem, children: node.children))
            return (updated, true)
          }
          if !node.children.isEmpty {
            let (children, hit) = replaceVisible(node.children)
            if hit {
              updated[i] = .item(RichVisibleTimelineNode(item: node.item, children: children))
              return (updated, true)
            }
          }
        case .group(let stableID, let members):
          var updatedMembers = members
          for m in updatedMembers.indices.reversed() {
            if updatedMembers[m].item.id == newItem.id {
              updatedMembers[m] = RichVisibleTimelineNode(
                item: newItem, children: updatedMembers[m].children
              )
              updated[i] = .group(stableID: stableID, members: updatedMembers)
              return (updated, true)
            }
            if !updatedMembers[m].children.isEmpty {
              let (children, hit) = replaceVisible(updatedMembers[m].children)
              if hit {
                updatedMembers[m] = RichVisibleTimelineNode(
                  item: updatedMembers[m].item, children: children
                )
                updated[i] = .group(stableID: stableID, members: updatedMembers)
                return (updated, true)
              }
            }
          }
        }
      }
      return (entries, false)
    }

    let (rawRoots, rawHit) = replaceRaw(projection.rawRoots)
    let (visibleEntries, visibleHit) = replaceVisible(projection.visibleEntries)
    guard rawHit, visibleHit else { return nil }
    return RichTimelineProjection(
      rawItems: rawItems,
      rawRoots: rawRoots,
      visibleEntries: visibleEntries,
      hiddenItemIDs: projection.hiddenItemIDs
    )
  }

  static func visibleItemIDs(in projection: RichTimelineProjection) -> [String] {
    var result: [String] = []
    func visit(_ entries: [RichTimelineEntry]) {
      for entry in entries {
        switch entry {
        case .item(let node):
          result.append(node.item.id)
          visit(node.children)
        case .group(_, let members):
          for member in members {
            result.append(member.item.id)
            visit(member.children)
          }
        }
      }
    }
    visit(projection.visibleEntries)
    return result
  }

  /// Hidden anchors fall back to the preceding visible, non-user item without double-claiming it.
  static func resolveCompletedTurnAnchors(
    _ turns: [RichCompletedTurn],
    in projection: RichTimelineProjection
  ) -> [RichCompletedTurn] {
    let visible = Set(visibleItemIDs(in: projection))
    let anchors = Set(turns.compactMap(\.anchorItemID))
    var resolution: [String: String?] = [:]
    var lastAnchorable: String?
    for item in projection.rawItems {
      if visible.contains(item.id), item.type != RichItemType.userMessage {
        lastAnchorable = item.id
      }
      if anchors.contains(item.id) { resolution[item.id] = .some(lastAnchorable) }
    }
    var claimed: Set<String> = []
    return turns.map { turn in
      guard let raw = turn.anchorItemID else { return turn }
      guard let boxed = resolution[raw] else {
        claimed.insert(raw)
        return turn
      }
      let candidate = boxed.flatMap { claimed.contains($0) ? nil : $0 }
      if let candidate { claimed.insert(candidate) }
      var updated = turn
      updated.anchorItemID = candidate
      return updated
    }
  }

  static func decodeCompletedTurns(_ value: RichJSON) throws -> [RichCompletedTurn] {
    guard let values = value.arrayValue else { throw RichDomainDecodeError.invalidRuntimeItem }
    return try values.map { value in
      guard let object = value.objectValue,
        let startedText = RichDecoding.requiredString(object, "startedAt", allowEmpty: false),
        let endedText = RichDecoding.requiredString(object, "endedAt", allowEmpty: false),
        let started = epochMilliseconds(startedText),
        let ended = epochMilliseconds(endedText),
        object.keys.contains("anchorItemId")
      else { throw RichDomainDecodeError.invalidRuntimeItem }
      let anchor: String?
      if object["anchorItemId"] == .null {
        anchor = nil
      } else if let value = object["anchorItemId"]?.stringValue {
        anchor = value
      } else {
        throw RichDomainDecodeError.invalidRuntimeItem
      }
      return RichCompletedTurn(
        startedAtMilliseconds: started,
        endedAtMilliseconds: ended,
        anchorItemID: anchor
      )
    }
  }

  private static func safeParent(
    of item: RichRuntimeItem,
    in items: [String: RichRuntimeItem]
  ) -> String? {
    guard let direct = item.parentItemID, direct != item.id, items[direct] != nil else {
      return nil
    }
    var seen: Set<String> = [item.id]
    var current: String? = direct
    while let id = current {
      guard seen.insert(id).inserted else { return nil }
      current = items[id]?.parentItemID
      if let current, items[current] == nil { break }
    }
    return direct
  }

  private static func visibleNodes(
    _ raw: RichRawTimelineNode,
    explicitlyHiddenItemID: String?,
    hidden: inout Set<String>
  ) -> [RichVisibleTimelineNode] {
    let children = raw.children.flatMap {
      visibleNodes($0, explicitlyHiddenItemID: explicitlyHiddenItemID, hidden: &hidden)
    }
    guard raw.item.id != explicitlyHiddenItemID, isVisible(raw.item) else {
      hidden.insert(raw.item.id)
      return children
    }
    return [RichVisibleTimelineNode(item: raw.item, children: groupSiblings(children))]
  }

  private static func groupSiblings(_ nodes: [RichVisibleTimelineNode]) -> [RichTimelineEntry] {
    var entries: [RichTimelineEntry] = []
    var index = 0
    while index < nodes.count {
      let first = nodes[index]
      guard isGroupable(first) else {
        entries.append(.item(first))
        index += 1
        continue
      }
      var members = [first]
      index += 1
      while index < nodes.count, isGroupable(nodes[index]) {
        members.append(nodes[index])
        index += 1
      }
      entries.append(
        members.count == 1
          ? .item(first)
          : .group(stableID: "tool-call-group:\(first.item.id)", members: members))
    }
    return entries
  }

  static func isVisible(_ item: RichRuntimeItem) -> Bool {
    // Payload updates can change visibility without changing a stream length.
    // Read the current immutable item, avoiding stale cross-thread memo entries.
    if [RichItemType.plan, RichItemType.goal, RichItemType.pendingRequest, RichItemType.error]
      .contains(item.type)
    {
      return false
    }
    // A prompt the app sent on the user's behalf (a provider handoff with no note, the
    // resume after a machine move) reaches the agent but is not a chat bubble. Rows from
    // before the field existed have no `automatic` key and stay visible.
    if item.type == RichItemType.userMessage,
      item.payload?.objectValue?["automatic"]?.boolValue == true
    {
      return false
    }
    if item.type == RichItemType.assistantMessage, item.state == .completed {
      let text = RichAssistantDisplayText.text(for: item)
      if text.contains(where: { !$0.isWhitespace }) { return true }
      let hasBlock =
        RichContentDecoder.decodeMessageContent(item.payload)?.contains {
          switch $0 {
          case .image: true
          case .file(let path, _, let mimeType, _): RichVideoPresentation.resolve(path, mimeType: mimeType) != nil
          default: false
          }
        } == true
      return hasBlock
    }
    if RichItemType.toolLike.contains(item.type) {
      let name = item.payload?.objectValue?["name"]?.stringValue
      if name?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false { return false }
    }
    return true
  }

  private static func isGroupable(_ node: RichVisibleTimelineNode) -> Bool {
    node.children.isEmpty && RichItemType.groupable.contains(node.item.type)
      && RichMcpAppPresentation(item: node.item) == nil
      && RichChatVideoPresentation.videos(for: node.item).isEmpty
  }

  private static let isoLock = OSAllocatedUnfairLock()
  private nonisolated(unsafe) static let isoFractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()
  private nonisolated(unsafe) static let isoStandard: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  static func epochMilliseconds(_ text: String) -> Int64? {
    let date: Date? = isoLock.withLock {
      isoFractional.date(from: text) ?? isoStandard.date(from: text)
    }
    guard let date else { return nil }
    return Int64((date.timeIntervalSince1970 * 1_000).rounded())
  }
}
