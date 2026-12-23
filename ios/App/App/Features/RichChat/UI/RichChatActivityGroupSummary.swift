import SwiftUI

struct RichChatActivitySegment: Equatable {
  let category: RichChatStrings.RichChatActivityCategory
  let count: Int
  /// Aggregated edit diff for the `.edit` segment only, mirroring the PWA and
  /// Android summaries. `hasDiff` is false when any edit in the group lacks a
  /// `diffSummary` or the totals are both zero, so a partial total is never
  /// shown as if it were complete.
  let added: Int
  let removed: Int
  let hasDiff: Bool

  init(
    category: RichChatStrings.RichChatActivityCategory,
    count: Int,
    added: Int = 0,
    removed: Int = 0,
    hasDiff: Bool = false
  ) {
    self.category = category
    self.count = count
    self.added = added
    self.removed = removed
    self.hasDiff = hasDiff
  }
}

struct RichChatActivityGroupSummary: Equatable {
  /// Segments ordered by count descending, then the shared PWA priority
  /// (view, search, edit, command, mcp, plan, tool, thought).
  let segments: [RichChatActivitySegment]
  var isEditOnly: Bool {
    segments.contains { $0.category == .edit }
      && segments.allSatisfy { $0.category == .edit || $0.category == .thought }
  }

  init(members: [RichVisibleTimelineNode], category: ((RichRuntimeItem) -> RichChatStrings.RichChatActivityCategory)? = nil) {
    var counts: [RichChatStrings.RichChatActivityCategory: Int] = [:]
    var editAdded = 0
    var editRemoved = 0
    var editSeen = false
    var editMissingDiff = false
    for member in members {
      let category = category?(member.item) ?? Self.category(for: member.item)
      counts[category, default: 0] += 1
      guard category == .edit else { continue }
      editSeen = true
      if let diff = Self.editDiffSummary(for: member.item) {
        editAdded += min(diff.added, Int.max - editAdded)
        editRemoved += min(diff.removed, Int.max - editRemoved)
      } else {
        editMissingDiff = true
      }
    }
    let showEditDiff = editSeen && !editMissingDiff && (editAdded != 0 || editRemoved != 0)
    let priority = RichChatStrings.RichChatActivityCategory.allCases
    segments = counts
      .map { entry in
        let isEditDiff = entry.key == .edit && showEditDiff
        return RichChatActivitySegment(
          category: entry.key,
          count: entry.value,
          added: isEditDiff ? editAdded : 0,
          removed: isEditDiff ? editRemoved : 0,
          hasDiff: isEditDiff
        )
      }
      .sorted { lhs, rhs in
        lhs.count != rhs.count
          ? lhs.count > rhs.count
          : priority.firstIndex(of: lhs.category)! < priority.firstIndex(of: rhs.category)!
      }
  }

  private static func editDiffSummary(for item: RichRuntimeItem) -> (added: Int, removed: Int)? {
    guard let diff = item.payload?.objectValue?["diffSummary"]?.objectValue,
      let added = diff["added"]?.exactInt64Value,
      let removed = diff["removed"]?.exactInt64Value,
      added >= 0, removed >= 0
    else { return nil }
    return (Int(clamping: added), Int(clamping: removed))
  }

  static let planToolNames: Set<String> = [
    "plan_handoff", "plan_review", "EnterPlanMode", "enter_plan_mode", "ExitPlanMode", "exit_plan_mode",
  ]

  /// Canonical tool hints are already normalized at the provider boundary.
  /// Missing/unknown hints retain the generic tool bucket for older hosts.
  static func category(for item: RichRuntimeItem) -> RichChatStrings.RichChatActivityCategory {
    guard ["tool_call", "dynamic_tool_call", "mcp_tool_call"].contains(item.type) else {
      return category(for: item.type)
    }
    let payload = item.payload?.objectValue
    if item.type == "mcp_tool_call" || !(payload?["serverId"]?.stringValue ?? "").isEmpty {
      return .mcp
    }
    if payload?["isSubAgent"]?.boolValue == true || payload?["isCrossagent"]?.boolValue == true {
      return .command
    }
    if let name = payload?["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
      planToolNames.contains(name) {
      return .plan
    }
    switch payload?["kind"]?.stringValue {
    case "read": return .view
    case "search", "fetch": return .search
    case "edit", "delete", "move": return .edit
    case "execute": return .command
    default: return .tool
    }
  }

  static func category(for type: String) -> RichChatStrings.RichChatActivityCategory {
    switch type {
    case RichItemType.reasoning: .thought
    case "image_view": .view
    case "web_search": .search
    case "file_change": .edit
    case "command_execution": .command
    case "mcp_tool_call": .mcp
    default: .tool
    }
  }
}

struct RichChatActivityGroupSummaryView: View {
  let summary: RichChatActivityGroupSummary
  var filePath: String? = nil

  /// A compact pair plus the separator gap that precedes it. Twelve points
  /// centre the middle dot with about five points on each side.
  private static let compactSpacing: CGFloat = 12

  /// A same-file edit group summarizes only its edit bucket; mixed groups keep
  /// every category.
  private var segments: [RichChatActivitySegment] {
    filePath == nil ? summary.segments : summary.segments.filter { $0.category == .edit }
  }

  var body: some View {
    Group {
      if filePath == nil {
        ViewThatFits(in: .horizontal) {
          labeledLayout
            .fixedSize(horizontal: true, vertical: false)
          compactLayout
        }
      } else {
        // A same-file header keeps the compressible labeled layout so the path
        // middle-truncates while the edit noun and totals stay visible.
        labeledLayout
      }
    }
    .poracodeChatText(.metadata, weight: .medium)
    .foregroundStyle(.secondary)
  }

  static let segmentSlots = 8

  /// One slot per category, built while `body` runs. `ViewThatFits` can first
  /// build a fallback on SwiftUI's render thread, where the main-actor closure
  /// of a `ForEach` traps and ends the app.
  @ViewBuilder
  private func eachSegment<Content: View>(
    @ViewBuilder _ content: (Int, RichChatActivitySegment) -> Content
  ) -> some View {
    slot(0, content)
    slot(1, content)
    slot(2, content)
    slot(3, content)
    slot(4, content)
    slot(5, content)
    slot(6, content)
    slot(7, content)
  }

  @ViewBuilder
  private func slot<Content: View>(
    _ index: Int, _ content: (Int, RichChatActivitySegment) -> Content
  ) -> some View {
    if index < segments.count {
      content(index, segments[index])
    }
  }

  private var labeledLayout: some View {
    HStack(spacing: 5) {
      eachSegment { index, segment in
        if index > 0 {
          Text("·")
            .foregroundStyle(.quaternary)
        }
        labeledSegment(segment)
      }
    }
  }

  private func labeledSegment(_ segment: RichChatActivitySegment) -> some View {
    HStack(spacing: 4) {
      RichChatIcon(.init(category: segment.category))
      Text(RichChatStrings.activityCategoryCount(segment.category, segment.count))
      if let filePath {
        Text(filePath)
          .lineLimit(1)
          .truncationMode(.middle)
          .foregroundStyle(.primary)
      }
      if segment.hasDiff {
        if segment.added > 0 {
          Text("+\(segment.added)")
            .monospacedDigit()
            .foregroundStyle(.green)
        }
        if segment.removed > 0 {
          Text("−\(segment.removed)")
            .monospacedDigit()
            .foregroundStyle(.red)
        }
      }
    }
  }

  /// Compact fallback: icons with bare counts, without diff totals or category
  /// nouns. Whole pairs flow onto extra rows; the separator belongs to the gap
  /// before its pair and is clipped when that pair starts a row.
  private var compactLayout: some View {
    PoracodeWrappingLayout(spacing: Self.compactSpacing, rowSpacing: 2) {
      eachSegment { index, segment in
        compactSegment(segment, showsSeparator: index > 0)
      }
    }
    .clipped()
  }

  private func compactSegment(
    _ segment: RichChatActivitySegment,
    showsSeparator: Bool
  ) -> some View {
    HStack(spacing: 3) {
      RichChatIcon(.init(category: segment.category))
      Text(verbatim: segment.count.formatted())
        .monospacedDigit()
    }
    .overlay(alignment: .leading) {
      if showsSeparator {
        Text("·")
          .foregroundStyle(.quaternary)
          .frame(width: Self.compactSpacing)
          .offset(x: -Self.compactSpacing)
          .accessibilityHidden(true)
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(RichChatStrings.activityCategoryCount(segment.category, segment.count))
  }
}
