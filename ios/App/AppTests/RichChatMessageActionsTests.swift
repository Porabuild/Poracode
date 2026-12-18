import Foundation
import SwiftUI
import XCTest

@testable import App

final class RichChatMessageActionsTests: XCTestCase {
  func testRevertPlanMatchesTheCheckpointBeforeAUserMessage() {
    let items = [
      item("user-1", RichItemType.userMessage),
      item("answer-1", RichItemType.assistantMessage),
      item("user-2", RichItemType.userMessage),
      item("answer-2", RichItemType.assistantMessage),
      item("user-3", RichItemType.userMessage),
    ]
    let turns = [
      RichCompletedTurn(
        startedAtMilliseconds: 0, endedAtMilliseconds: 1_000, anchorItemID: "answer-1"),
      RichCompletedTurn(
        startedAtMilliseconds: 2_000, endedAtMilliseconds: 3_000, anchorItemID: "answer-2"),
    ]
    let checkpoint = RichCheckpoint(
      threadID: "thread-rich",
      checkpointItemID: "answer-1",
      ref: "refs/checkpoint",
      commit: "abc",
      capturedAt: "2026-01-01T00:00:00Z",
      baseCheckpointItemID: nil,
      baseRef: nil,
      changedFiles: nil
    )

    let plan = RichChatMessageRevertPlanner.plan(
      userItemID: "user-2",
      items: items,
      completedTurns: turns,
      checkpoints: RichChatCheckpointCollection(checkpoints: [checkpoint], turns: [])
    )

    XCTAssertEqual(
      plan,
      RichChatMessageRevertPlan(
        userItemID: "user-2",
        checkpointItemID: "answer-1",
        rollbackTurnCount: 1,
        hasFileCheckpoint: true
      )
    )
  }

  func testRevertPlanFallsBackToLaterAssistantCountAndRequiresAPriorAnswer() {
    var visibleAnswer = item("answer-1", RichItemType.assistantMessage)
    visibleAnswer.streams["assistant_text"] = "A visible response"
    let items = [
      item("user-1", RichItemType.userMessage),
      visibleAnswer,
      item("user-2", RichItemType.userMessage),
      item("answer-2", RichItemType.assistantMessage),
      item("user-3", RichItemType.userMessage),
    ]

    let plan = RichChatMessageRevertPlanner.plan(
      userItemID: "user-2",
      items: items,
      completedTurns: [],
      checkpoints: RichChatCheckpointCollection(checkpoints: [], turns: [])
    )

    XCTAssertEqual(plan?.rollbackTurnCount, 1)
    XCTAssertEqual(plan?.hasFileCheckpoint, false)
    XCTAssertNil(
      RichChatMessageRevertPlanner.plan(
        userItemID: "user-1",
        items: items,
        completedTurns: [],
        checkpoints: RichChatCheckpointCollection(checkpoints: [], turns: [])
      )
    )
  }

  func testRevertPlanUsesTheRecordedToolBoundaryWithinThePriorTurn() {
    let items = [
      item("user-1", RichItemType.userMessage),
      item("answer-1", RichItemType.assistantMessage),
      item("tool-1", "command_execution"),
      item("child", "command_execution", parentItemID: "tool-1"),
      item("user-2", RichItemType.userMessage),
      item("answer-2", RichItemType.assistantMessage),
    ]
    let turns = [
      RichCompletedTurn(startedAtMilliseconds: 1, endedAtMilliseconds: 2, anchorItemID: "tool-1"),
      RichCompletedTurn(startedAtMilliseconds: 3, endedAtMilliseconds: 4, anchorItemID: "answer-2"),
    ]
    let plan = RichChatMessageRevertPlanner.plan(
      userItemID: "user-2", items: items, completedTurns: turns,
      checkpoints: RichChatCheckpointCollection(checkpoints: [], turns: [])
    )
    XCTAssertEqual(plan?.checkpointItemID, "tool-1")
    XCTAssertEqual(plan?.rollbackTurnCount, 1)
  }

  func testCopyMatchesUserAndFinalAssistantMessageBehavior() {
    let user = item("user", RichItemType.userMessage)
    let answer = item("answer", RichItemType.assistantMessage)
    let nextUser = item("next-user", RichItemType.userMessage)

    XCTAssertTrue(
      RichChatMessageCopyEligibility.isEligible(
        item: user, text: "Prompt", items: [user], isTurnActive: true
      )
    )
    XCTAssertTrue(
      RichChatMessageCopyEligibility.isEligible(
        item: answer, text: "Answer", items: [answer, nextUser], isTurnActive: true
      )
    )
    XCTAssertTrue(
      RichChatMessageCopyEligibility.isEligible(
        item: answer, text: "Answer", items: [answer], isTurnActive: false
      )
    )
    XCTAssertFalse(
      RichChatMessageCopyEligibility.isEligible(
        item: answer, text: "Answer", items: [answer], isTurnActive: true
      )
    )
  }

  func testNativeTimelineOffersCopyAndCoordinatedRevertFromLongPress() throws {
    let components = try Self.source(
      "App/Features/RichChat/UI/RichChatTranscriptComponents.swift"
    )
    let textComponents = try Self.source(
      "App/Features/RichChat/UI/RichChatMessageTextComponents.swift"
    )
    let controller = try Self.source(
      "App/Features/RichChat/Controllers/RichChatConversationController.swift"
    )

    let rowActions = try Self.source("App/Features/Components/PoracodeRowActions.swift")
    XCTAssertTrue(components.contains(".poracodeRowActions { messageActions }"))
    XCTAssertTrue(rowActions.contains("contextMenu {"))
    XCTAssertTrue(rowActions.contains("accessibilityActions {"))
    XCTAssertTrue(components.contains("UIPasteboard.general.string = text"))
    XCTAssertTrue(components.contains("actions.revertPlan(itemID: item.id)"))
    let interactions = try Self.source("App/Features/RichChat/UI/RichChatTimelineInteractions.swift")
    XCTAssertTrue(interactions.contains("conversation.revertToCheckpoint("))
    // WS2 stage 4: the REVERT path is one compound call and the legacy
    // three-call flow is gone from it. The standalone truncate action
    // legitimately still calls `truncateRichRuntime`, so the absence is
    // asserted inside the revert function body only.
    let revertBody = Self.functionBody(named: "revertToCheckpoint", in: controller)
    XCTAssertTrue(revertBody.contains("gateway.checkpointRevert("))
    XCTAssertFalse(revertBody.contains("restoreRichCheckpoint"))
    XCTAssertFalse(revertBody.contains("truncateRichRuntime"))
    XCTAssertTrue(textComponents.contains("struct RichChatMessageText: View"))
    XCTAssertTrue(textComponents.contains("fullHeight > collapsedHeight + 0.5"))
    XCTAssertTrue(textComponents.contains("expanded ? RichChatStrings.hideDetails"))
  }

  func testNativeTranscriptUsesReusablePWAAlignedSurfaces() throws {
    let timeline = try Self.source("App/Features/RichChat/UI/RichChatTimelineView.swift")
    let entries = try Self.source(
      "App/Features/RichChat/UI/RichChatTimelineEntriesView.swift"
    )
    let components = try Self.source(
      "App/Features/RichChat/UI/RichChatTranscriptComponents.swift"
    )
    let activityComponents = try Self.source(
      "App/Features/RichChat/UI/RichChatTranscriptActivityComponents.swift"
    )
    let textComponents = try Self.source(
      "App/Features/RichChat/UI/RichChatMessageTextComponents.swift"
    )

    XCTAssertLessThan(timeline.split(separator: "\n").count, 300)
    XCTAssertLessThan(entries.split(separator: "\n").count, 300)
    XCTAssertTrue(timeline.contains("RichChatTimelineEntryView("))
    XCTAssertTrue(entries.contains("RichChatTranscriptItemView("))
    XCTAssertTrue(components.contains("case RichItemType.userMessage:"))
    XCTAssertTrue(components.contains("case RichItemType.assistantMessage:"))
    XCTAssertTrue(components.contains("case RichItemType.reasoning:"))
    XCTAssertTrue(components.contains("RichChatMessageSurface(kind: .prompt)"))
    XCTAssertTrue(components.contains("RichChatMessageSurface(kind: .assistant)"))
    XCTAssertTrue(activityComponents.contains("struct RichChatReasoningRow: View"))
    XCTAssertTrue(activityComponents.contains("struct RichChatActivityRow: View"))
    XCTAssertTrue(textComponents.contains("struct RichChatMessageText: View"))
    XCTAssertLessThan(components.split(separator: "\n").count, 300)
    XCTAssertLessThan(activityComponents.split(separator: "\n").count, 300)
    XCTAssertLessThan(textComponents.split(separator: "\n").count, 300)
    XCTAssertTrue(components.contains("@Environment(\\.poracodeTheme)"))
    XCTAssertFalse(components.contains("Color.accentColor.opacity(0.14)"))
  }

  func testNativeImagesExposePreviewZoomCopyAndSystemShare() throws {
    let source = try Self.source("App/Features/RichChat/UI/RichChatImageView.swift")
    let zoom = try Self.source("App/Features/RichChat/UI/RichChatZoomableImageView.swift")
    let page = try Self.source("App/Features/RichChat/UI/RichChatLightboxPage.swift")

    XCTAssertTrue(source.contains(".fullScreenCover(item: $preview)"))
    XCTAssertTrue(source.contains("RichChatLightboxPage("))
    XCTAssertTrue(source.contains(".tabViewStyle(.page(indexDisplayMode: .never))"))
    XCTAssertTrue(page.contains("RichChatZoomableImageView"))
    XCTAssertTrue(zoom.contains("maximumZoomScale = 5"))
    XCTAssertTrue(source.contains("UIPasteboard.general.image = image"))
    XCTAssertTrue(source.contains("UIActivityViewController(activityItems: [image]"))
    XCTAssertFalse(RichChatMessageActionStrings.copyImage.isEmpty)
    XCTAssertFalse(RichChatMessageActionStrings.shareImage.isEmpty)
    XCTAssertFalse(RichChatMessageActionStrings.openImagePreview.isEmpty)
    XCTAssertFalse(RichChatMessageActionStrings.closeImagePreview.isEmpty)
  }

  func testNativeMarkdownParsesPWAContentBlocksWithoutLeavingSyntaxInProse() {
    let source = """
      # Rendering sample

      1. **Readable hierarchy**
      2. Compact spacing

      ```javascript
      const status = "ready";
      ```

      | Surface | State |
      | --- | --- |
      | PWA | Connected |

      > Important details stay visible.
      """

    XCTAssertEqual(
      RichChatMarkdownParser.parse(source),
      [
        .heading(level: 1, text: "Rendering sample"),
        .orderedList(["**Readable hierarchy**", "Compact spacing"]),
        .code(language: "javascript", source: "const status = \"ready\";"),
        .table(headers: ["Surface", "State"], rows: [["PWA", "Connected"]]),
        .quote("Important details stay visible."),
      ]
    )
  }

  func testActivitySummarySeparatesReasoningFromToolActivity() {
    let summary = RichChatActivityGroupSummary(
      members: [
        RichVisibleTimelineNode(item: item("thought", RichItemType.reasoning), children: []),
        RichVisibleTimelineNode(item: item("tool", "tool_call"), children: []),
      ]
    )

    XCTAssertEqual(summary.segments.count, 2)
    XCTAssertTrue(summary.segments.contains {
      $0.category == .tool && $0.count == 1
    })
    XCTAssertTrue(summary.segments.contains {
      $0.category == .thought && $0.count == 1
    })
  }

  func testActivitySummaryAggregatesEditDiffCounts() {
    let summary = RichChatActivityGroupSummary(
      members: [
        RichVisibleTimelineNode(item: editItem("edit-1", added: 10, removed: 2), children: []),
        RichVisibleTimelineNode(item: editItem("edit-2", added: 20, removed: 4), children: []),
      ]
    )

    let edit = summary.segments.first { $0.category == .edit }
    XCTAssertEqual(edit?.count, 2)
    XCTAssertEqual(edit?.added, 30)
    XCTAssertEqual(edit?.removed, 6)
    XCTAssertEqual(edit?.hasDiff, true)
  }

  func testActivitySummaryHidesEditDiffWhenAnyEditLacksASummary() {
    let summary = RichChatActivityGroupSummary(
      members: [
        RichVisibleTimelineNode(item: editItem("edit-1", added: 10, removed: 2), children: []),
        RichVisibleTimelineNode(item: item("edit-2", "file_change"), children: []),
      ]
    )

    let edit = summary.segments.first { $0.category == .edit }
    XCTAssertEqual(edit?.count, 2)
    XCTAssertEqual(edit?.hasDiff, false)
  }

  func testActivitySummaryHidesZeroEditDiff() {
    let summary = RichChatActivityGroupSummary(
      members: [
        RichVisibleTimelineNode(item: editItem("edit-1", added: 0, removed: 0), children: [])
      ]
    )

    XCTAssertEqual(summary.segments.first { $0.category == .edit }?.hasDiff, false)
  }

  @MainActor
  func testActivitySummaryPathHeaderShowsOnlyEditTotalsOnOneLine() {
    let path = "src/renderer/components/thread/ChatPane/parts/items/ToolCallGroupSummary.tsx"
    let diffEdit = editItem("edit-1", added: 10, removed: 2)

    func pathView(_ members: [RichVisibleTimelineNode]) -> RichChatActivityGroupSummaryView {
      RichChatActivityGroupSummaryView(
        summary: RichChatActivityGroupSummary(members: members),
        filePath: path
      )
    }

    let mixed = pathView([
      RichVisibleTimelineNode(item: diffEdit, children: []),
      RichVisibleTimelineNode(item: item("view-1", "image_view"), children: []),
      RichVisibleTimelineNode(item: item("search-1", "web_search"), children: []),
    ])
    let editOnly = pathView([RichVisibleTimelineNode(item: diffEdit, children: [])])
    let withoutTotals = pathView([
      RichVisibleTimelineNode(item: item("edit-1", "file_change"), children: [])
    ])

    let mixedWidth = idealWidth(of: mixed)
    XCTAssertEqual(
      mixedWidth, idealWidth(of: editOnly), accuracy: 0.5,
      "A same-file header must show only its edit bucket"
    )
    XCTAssertGreaterThan(
      mixedWidth, idealWidth(of: withoutTotals),
      "A same-file header must keep the edit totals"
    )

    let host = UIHostingController(rootView: mixed)
    let wide = host.sizeThatFits(in: CGSize(width: 700, height: 400))
    let narrow = host.sizeThatFits(in: CGSize(width: 220, height: 400))
    XCTAssertEqual(
      narrow.height, wide.height, accuracy: 0.5,
      "A long same-file path must middle-truncate instead of wrapping or dropping the row"
    )
  }

  @MainActor
  func testActivitySummaryWrapsCompactPairsInANarrowHeader() {
    let summary = RichChatActivityGroupSummary(
      members: [
        RichVisibleTimelineNode(item: item("view-1", "image_view"), children: []),
        RichVisibleTimelineNode(item: item("search-1", "web_search"), children: []),
        RichVisibleTimelineNode(item: item("edit-1", "file_change"), children: []),
        RichVisibleTimelineNode(item: item("command-1", "command_execution"), children: []),
        RichVisibleTimelineNode(item: item("mcp-1", "mcp_tool_call"), children: []),
        RichVisibleTimelineNode(
          item: RichRuntimeItem(
            id: "plan-1",
            type: "tool_call",
            state: .completed,
            payload: .object(["name": .string("plan_handoff"), "kind": .string("other")]),
            streams: [:],
            parentItemID: nil
          ),
          children: []
        ),
        RichVisibleTimelineNode(item: item("tool-1", "tool_call"), children: []),
        RichVisibleTimelineNode(item: item("thought-1", RichItemType.reasoning), children: []),
      ]
    )
    let host = UIHostingController(rootView: RichChatActivityGroupSummaryView(summary: summary))
    let wide = host.sizeThatFits(in: CGSize(width: 700, height: 400))
    let narrow = host.sizeThatFits(in: CGSize(width: 80, height: 400))

    XCTAssertGreaterThan(wide.height, 0)
    XCTAssertGreaterThan(
      narrow.height, wide.height,
      "Compact pairs must wrap instead of dropping categories"
    )
  }

  func testNativeSyntaxHighlightingMatchesThePWAJavaScriptTokenClasses() {
    let tokens = RichChatSyntaxHighlighter.tokens(
      source: "const status = \"ready\"; console.log(status);",
      language: "javascript"
    )

    XCTAssertTrue(tokens.contains(RichChatSyntaxToken(text: "const", kind: .keyword)))
    XCTAssertTrue(tokens.contains(RichChatSyntaxToken(text: "\"ready\"", kind: .string)))
    XCTAssertTrue(tokens.contains(RichChatSyntaxToken(text: "log", kind: .function)))
  }

  func testNativeSyntaxHighlightingRecognizesMarkdownStructure() {
    let tokens = RichChatSyntaxHighlighter.tokens(
      source: "- Shared files and `README.md`",
      language: "markdown"
    )

    XCTAssertTrue(tokens.contains(RichChatSyntaxToken(text: "- ", kind: .markup)))
    XCTAssertTrue(tokens.contains(RichChatSyntaxToken(text: "`README.md`", kind: .markup)))
  }

  func testMessageActionStringsAreTranslatedInEveryLocale() throws {
    let locales: Set<String> = [
      "en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "tr", "uk", "vi", "zh-Hans",
    ]
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("App/Resources/RichChatMessageActions.xcstrings")
    let root = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
    )
    let strings = try XCTUnwrap(root["strings"] as? [String: Any])
    XCTAssertEqual(strings.count, 48)
    XCTAssertNotNil(strings["rich.fork.defaultName"])
    XCTAssertNotNil(strings["rich.code.wrap"])

    for (key, raw) in strings {
      let entry = try XCTUnwrap(raw as? [String: Any], key)
      let localizations = try XCTUnwrap(entry["localizations"] as? [String: Any], key)
      XCTAssertEqual(Set(localizations.keys), locales, key)
      for (locale, rawLocalization) in localizations {
        let localization = try XCTUnwrap(
          rawLocalization as? [String: Any], "\(key):\(locale)"
        )
        let unit = try XCTUnwrap(
          localization["stringUnit"] as? [String: Any], "\(key):\(locale)"
        )
        XCTAssertFalse(
          (unit["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ?? true,
          "\(key):\(locale)"
        )
        if key == "rich.fork.defaultName" {
          XCTAssertTrue((unit["value"] as? String)?.contains("%@") == true, locale)
        }
      }
    }
  }

  private func item(
    _ id: String,
    _ type: String,
    state: RichItemState = .completed,
    parentItemID: String? = nil
  ) -> RichRuntimeItem {
    RichRuntimeItem(
      id: id,
      type: type,
      state: state,
      payload: nil,
      streams: [:],
      parentItemID: parentItemID
    )
  }

  @MainActor
  private func idealWidth(of view: RichChatActivityGroupSummaryView) -> CGFloat {
    UIHostingController(rootView: view.fixedSize())
      .sizeThatFits(in: CGSize(width: 10_000, height: 400))
      .width
  }

  private func editItem(_ id: String, added: Int, removed: Int) -> RichRuntimeItem {
    RichRuntimeItem(
      id: id,
      type: "file_change",
      state: .completed,
      payload: .object([
        "diffSummary": .object([
          "added": .number(Decimal(added)),
          "removed": .number(Decimal(removed)),
        ])
      ]),
      streams: [:],
      parentItemID: nil
    )
  }

  /// The body of a top-level `func <name>` in `source`, up to the next
  /// `  func ` declaration at the same indent (test-scoped heuristic).
  private static func functionBody(named name: String, in source: String) -> String {
    guard let start = source.range(of: "func \(name)")?.upperBound else { return "" }
    let rest = source[start...]
    let end = rest.range(of: "\n  func ")?.lowerBound ?? rest.endIndex
    return String(rest[..<end])
  }

  private static func source(_ relativePath: String) throws -> String {
    let root = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    return try String(contentsOf: root.appendingPathComponent(relativePath), encoding: .utf8)
  }
}
