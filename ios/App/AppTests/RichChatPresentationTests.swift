import SwiftUI
import XCTest

@testable import App

final class RichChatPresentationTests: XCTestCase {
  func testEditRunsPreserveFindAndLimitTheRenderedRows() {
    func node(_ id: String, _ type: String, path: String? = nil) -> RichVisibleTimelineNode {
      RichVisibleTimelineNode(item: RichRuntimeItem(id: id, type: type, state: .completed,
        payload: path.map { .object(["path": .string($0)]) }, streams: [:], parentItemID: nil), children: [])
    }
    let first = node("first", "file_change", path: " ./src//main.swift ")
    let reasoning = node("middle-thought", RichItemType.reasoning)
    let second = node("second", "file_change", path: "src\\main.swift")
    let trailing = node("trailing", RichItemType.reasoning)
    let different = node("different", "file_change", path: "docs/main.md")
    let command = node("command", "command_execution")
    let last = node("after-command", "file_change", path: "src/main.swift")
    let members = [first, reasoning, second, trailing, different, command, last]
    let rows = RichChatActivityRows(members: members, selectedItemID: nil, previewLimit: 4)
    XCTAssertTrue(rows.hasOverflow)
    XCTAssertNil(rows.wholeFile)
    XCTAssertEqual(rows.visible(showingAll: false).map(\.id), ["trailing", "different", "command", "after-command"])
    let selected = RichChatActivityRows(members: members, selectedItemID: reasoning.item.id, previewLimit: 4)
    XCTAssertTrue(selected.containsSelection)
    let run = selected.visible(showingAll: false).first
    guard case .editRun(let edits)? = run else { return XCTFail("Find must retain the combined row") }
    XCTAssertEqual(edits.members.map(\.item.id), ["first", "middle-thought", "second"])
    XCTAssertEqual(selected.visible(showingAll: true).map(\.id), ["first", "trailing", "different", "command", "after-command"])

    let sameFile = RichChatActivityRows(members: [trailing, first, reasoning, second],
      selectedItemID: trailing.item.id, previewLimit: 1)
    XCTAssertNotNil(sameFile.wholeFile)
    XCTAssertTrue(sameFile.containsSelection)
    XCTAssertFalse(sameFile.hasOverflow)
  }

  func testActivityPreviewAdaptsToTheViewportAndKeepsAnEarlierFindMatchInView() {
    func node(_ id: String, children: [RichTimelineEntry] = []) -> RichVisibleTimelineNode {
      RichVisibleTimelineNode(item: RichRuntimeItem(id: id, type: "reasoning", state: .completed,
        payload: nil, streams: [:], parentItemID: nil), children: children)
    }
    let first = node("1", children: [.item(node("nested-match"))])
    let members = [first] + (2...10).map { node(String($0)) }
    let preview = RichChatActivityRows(members: members, selectedItemID: nil)
    XCTAssertTrue(preview.hasOverflow)
    XCTAssertEqual(preview.visible(showingAll: false).map(\.item.id), (3...10).map(String.init))
    XCTAssertEqual(preview.visible(showingAll: true).count, 10)
    let compact = RichChatActivityRows.previewLimit(availableHeight: 500)
    XCTAssertEqual(compact, 4)
    XCTAssertEqual(RichChatActivityRows.previewLimit(availableHeight: 650), 8)
    let compactPreview = RichChatActivityRows(members: members, selectedItemID: nil, previewLimit: compact)
    XCTAssertEqual(compactPreview.visible(showingAll: false).map(\.item.id), ["7", "8", "9", "10"])
    XCTAssertEqual(compactPreview.visible(showingAll: true).count, 10)
    let earlier = RichChatActivityRows(members: members, selectedItemID: "nested-match", previewLimit: compact)
    XCTAssertTrue(earlier.containsSelection)
    XCTAssertEqual(earlier.visible(showingAll: false).map(\.item.id), ["1", "2", "3", "4"])
    let latest = RichChatActivityRows(members: members, selectedItemID: "10")
    XCTAssertTrue(latest.containsSelection)
    XCTAssertEqual(latest.visible(showingAll: false).count, 8)
  }

  func testOnlyTheTrailingActivityGroupDefaultsToExpandedAndEditsStayCollapsed() throws {
    func node(_ id: String, type: String, text: String = "") -> RichVisibleTimelineNode {
      RichVisibleTimelineNode(item: RichRuntimeItem(id: id, type: type, state: .started, payload: nil,
        streams: type == RichItemType.reasoning ? ["reasoning_text": text] : [:], parentItemID: nil), children: [])
    }
    let command = node("run", type: "command_execution")
    let edit = node("edit", type: "file_change")
    let thought = node("thought", type: RichItemType.reasoning)
    let group = RichTimelineEntry.group(stableID: "tools", members: [command, edit])
    let beforeReply = RichTimelineProjection(rawItems: [], rawRoots: [],
      visibleEntries: [group, .item(thought)], hiddenItemIDs: [])
    XCTAssertEqual(beforeReply.activityTailID, "tools")
    let reply = RichTimelineProjection(rawItems: [], rawRoots: [],
      visibleEntries: [group, .item(node("reply", type: RichItemType.assistantMessage))], hiddenItemIDs: [])
    XCTAssertNil(reply.activityTailID)
    XCTAssertFalse(RichChatActivityGroupSummary(members: [command, edit]).isEditOnly)
    XCTAssertTrue(RichChatActivityGroupSummary(members: [edit, thought]).isEditOnly)
    XCTAssertFalse(RichChatActivityGroupSummary(members: [thought]).isEditOnly)
  }

  @MainActor
  func testEveryActivityCategoryHasASummarySlot() {
    XCTAssertEqual(
      RichChatActivityGroupSummaryView.segmentSlots, RichChatStrings.RichChatActivityCategory.allCases.count,
      "A new category needs another slot in eachSegment, or its count never shows")
  }

  func testCompletedVideoToolLeavesTheCollapsedActivityGroup() {
    let first = RichRuntimeItem(id: "first", type: "tool_call", state: .completed,
      payload: .object(["name": .string("inspect"), "status": .string("success")]), streams: [:], parentItemID: nil)
    var video = RichRuntimeItem(id: "video", type: "tool_call", state: .updated,
      payload: .object(["name": .string("record"), "status": .string("success"), "result": .object([
        "content": .array([.object(["type": .string("resource_link"), "uri": .string("/project/demo.mp4"), "mimeType": .string("video/mp4")])]),
      ])]), streams: [:], parentItemID: nil)
    XCTAssertEqual(RichTimeline.project([first, video]).visibleEntries.count, 1)
    video.state = .completed
    let entries = RichTimeline.project([first, video]).visibleEntries
    XCTAssertEqual(entries.count, 2)
    guard case .item(let standalone) = entries.last else { return XCTFail("Video must render directly") }
    XCTAssertEqual(standalone.item.id, "video")
  }

  func testSearchHitOnAVideoStaysInsideTheCollapsedActivityGroup() {
    let first = RichRuntimeItem(id: "first", type: "tool_call", state: .completed,
      payload: .object(["name": .string("inspect"), "status": .string("success")]), streams: [:], parentItemID: nil)
    func search(kind: String) -> RichRuntimeItem {
      RichRuntimeItem(id: "search", type: "tool_call", state: .completed,
        payload: .object(["name": .string("find"), "kind": .string(kind), "status": .string("success"), "result": .object([
          "content": .array([.object(["type": .string("resource_link"), "uri": .string("/project/demo.mp4"), "mimeType": .string("video/mp4")])]),
        ])]), streams: [:], parentItemID: nil)
    }
    XCTAssertTrue(RichChatVideoPresentation.videos(for: search(kind: "search")).isEmpty)
    XCTAssertEqual(RichTimeline.project([first, search(kind: "search")]).visibleEntries.count, 1)
    // The desktop guard trims and lower-cases the kind; the mirror does the same.
    XCTAssertTrue(RichChatVideoPresentation.videos(for: search(kind: " Search\n")).isEmpty)
  }

  func testVideoMarkupIncludesImagesAndVisibleHTMLInDocumentOrder() {
    let text = """
      ![First](/project/first.mp4)

      <video title="Second" src="https://example.test/second.mp4?a=1&amp;b=2"></video>

      <template>

      <video src="/project/hidden.mp4"></video>

      </template>

      ```html
      <video src="/project/example.mp4"></video>
      ```

      <video>

      <source src="/project/third" type="video/mp4">

      </video>
      """
    XCTAssertEqual(RichChatVideoPresentation.markdownVideos(text).map(\.target), [
      "/project/first.mp4", "https://example.test/second.mp4?a=1&b=2", "/project/third",
    ])
  }

  func testMediaIndexReusesCompletedItemsDuringUnrelatedStreaming() {
    var parsed: [String] = []
    var index = RichChatMediaIndex { item in
      parsed.append(item.id)
      return RichChatVideoPresentation.videos(for: item)
    }
    let settled = RichRuntimeItem(id: "settled", type: RichItemType.assistantMessage, state: .completed,
      payload: nil, streams: ["assistant_text": "[Watch](/project/demo.mp4)"], parentItemID: nil)
    var active = RichRuntimeItem(id: "active", type: RichItemType.assistantMessage, state: .updated,
      payload: nil, streams: ["assistant_text": "A"], parentItemID: nil)
    XCTAssertEqual(index.media(in: [settled, active]).videos.count, 1)
    active.streams["assistant_text"] = "Another streaming update"
    _ = index.media(in: [settled, active])
    XCTAssertEqual(parsed.filter { $0 == "settled" }.count, 1)
    _ = index.media(in: [])
    _ = index.media(in: [settled])
    XCTAssertEqual(parsed.filter { $0 == "settled" }.count, 2, "Removed history is released")
  }

  func testExtensionlessVideoRetainsItsMIMEInTranscriptSupplements() throws {
    let item = RichRuntimeItem(id: "video", type: RichItemType.assistantMessage, state: .completed,
      payload: .object(["content": .array([.object([
        "kind": .string("file"), "path": .string("/project/recording"), "mimeType": .string("video/mp4"),
      ])])]), streams: [:], parentItemID: nil)
    guard case .video(let video) = try XCTUnwrap(RichChatPresentation.messageSupplements(for: item).first)
    else { return XCTFail("MIME-identified video must remain a playable transcript item") }
    XCTAssertEqual(video.target, "/project/recording")
  }

  func testAssistantFinalDisplayMatchesDesktopWithoutResurrectingSuppressedStreams() {
    var item = RichRuntimeItem(id: "final", type: RichItemType.assistantMessage, state: .updated,
      payload: .object(["displayAuthoritative": .bool(true), "content": .array([
        .object(["kind": .string("text"), "text": .string("Final answer")]),
      ])]), streams: ["assistant_text": "Draft answer"], parentItemID: nil)
    XCTAssertEqual(RichChatPresentation.messageBody(for: item), "Draft answer")
    item.state = .completed
    XCTAssertEqual(RichChatPresentation.messageBody(for: item), "Final answer")
    XCTAssertEqual(RichChatPresentation.text(for: item), "Final answer")
    XCTAssertTrue(RichTimeline.isVisible(item))
    item.payload = .object(["displayAuthoritative": .bool(true), "content": .array([
      .object(["kind": .string("text"), "text": .string("")]),
    ])])
    XCTAssertFalse(RichTimeline.isVisible(item), "Payload-only updates must invalidate visibility")
    XCTAssertEqual(RichChatPresentation.messageBody(for: item), "")
    item.payload = .object(["content": .array([
      .object(["kind": .string("text"), "text": .string("Legacy payload")]),
    ])])
    XCTAssertEqual(RichChatPresentation.messageBody(for: item), "Draft answer", "Pre-flag history remains stream-first")
    XCTAssertTrue(RichTimeline.isVisible(item))
  }

  func testAutomaticUserMessageIsHiddenWhileOlderAndTypedPromptsStayVisible() {
    let content = RichJSON.array([
      .object(["kind": .string("text"), "text": .string("Continue where you left off.")]),
    ])
    func userMessage(_ extra: [String: RichJSON]) -> RichRuntimeItem {
      var payload: [String: RichJSON] = ["content": content]
      payload.merge(extra) { _, new in new }
      return RichRuntimeItem(id: "user", type: RichItemType.userMessage, state: .completed,
        payload: .object(payload), streams: [:], parentItemID: nil)
    }
    XCTAssertFalse(RichTimeline.isVisible(userMessage(["automatic": .bool(true)])),
      "A prompt the app sent for the user reaches the agent but is not a chat bubble")
    XCTAssertTrue(RichTimeline.isVisible(userMessage([:])), "Rows from before the field existed stay visible")
    XCTAssertTrue(RichTimeline.isVisible(userMessage(["automatic": .bool(false)])))
    let assistant = RichRuntimeItem(id: "assistant", type: RichItemType.assistantMessage, state: .completed,
      payload: .object(["automatic": .bool(true), "content": content]),
      streams: ["assistant_text": "Done."], parentItemID: nil)
    XCTAssertTrue(RichTimeline.isVisible(assistant), "Only user messages carry the mark")
  }

  func testVideoGalleryMatchesTypedFilesAndSuccessfulToolResources() throws {
    let file = RichRuntimeItem(id: "file", type: RichItemType.assistantMessage, state: .completed,
      payload: .object(["content": .array([
        .object(["kind": .string("file"), "path": .string("/project/demo.mp4"), "mimeType": .string("video/mp4")]),
      ])]), streams: [:], parentItemID: nil)
    var tool = RichRuntimeItem(id: "tool", type: "tool_call", state: .completed,
      payload: .object(["name": .string("record"), "status": .string("success"), "result": .object([
        "content": .array([.object(["type": .string("resource_link"), "uri": .string("https://example.test/demo.mov"), "mimeType": .string("video/quicktime")])]),
      ])]), streams: [:], parentItemID: nil)
    XCTAssertTrue(RichTimeline.isVisible(file), "A video-only assistant message is visible on desktop")
    XCTAssertEqual(RichChatVideoPresentation.videos(in: [file, file, tool]).map(\.target), ["https://example.test/demo.mov", "/project/demo.mp4"])
    tool.state = .updated
    XCTAssertTrue(RichChatVideoPresentation.videos(for: tool).isEmpty)
    XCTAssertNil(RichVideoPresentation.resolve("javascript:demo.mp4"))
    XCTAssertNil(RichVideoPresentation.resolve("data:video/mp4;base64,AAAA"))
    XCTAssertNil(RichVideoPresentation.resolve("https://example.test/\nsecret.mp4"))
  }

  func testVideoMarkdownSkipsCodeAndHandlesReferenceLinks() {
    let source = "[Watch](</project/demo clip.mp4>)\n\n`[Fake](/secret/fake.mp4)`\n\n[Recording][clip]\n\n[clip]: https://example.test/recording.mp4"
    XCTAssertEqual(RichChatVideoPresentation.markdownVideos(source).map(\.target), ["/project/demo clip.mp4", "https://example.test/recording.mp4"])
  }

  func testInlineMarkdownVideosSkipsProseLinksWhileKeepingEmbedsAndStandaloneLinks() {
    let embed = RichChatVideoPresentation.inlineMarkdownParagraph("![Header title swap demo](tmp/header-title-swap-demo.mp4)")
    XCTAssertEqual(embed.videos.map(\.target), ["tmp/header-title-swap-demo.mp4"])
    XCTAssertFalse(embed.showsText)

    let standalone = RichChatVideoPresentation.inlineMarkdownParagraph("[Watch](/project/demo.mp4)")
    XCTAssertEqual(standalone.videos.map(\.target), ["/project/demo.mp4"])
    XCTAssertFalse(standalone.showsText)

    let nestedBrackets = RichChatVideoPresentation.inlineMarkdownParagraph("[Watch [v2]](videos/demo.mp4)")
    XCTAssertEqual(nestedBrackets.videos.map(\.target), ["videos/demo.mp4"])
    XCTAssertFalse(nestedBrackets.showsText)

    let commented = RichChatVideoPresentation.inlineMarkdownParagraph("[Watch](videos/demo.mp4) <!-- clip -->")
    XCTAssertEqual(commented.videos.map(\.target), ["videos/demo.mp4"])
    XCTAssertFalse(commented.showsText)

    let html = RichChatVideoPresentation.inlineMarkdownParagraph("<video src=\"/project/demo.mp4\">Fallback</video>")
    XCTAssertEqual(html.videos.map(\.target), ["/project/demo.mp4"])
    XCTAssertFalse(html.showsText)

    let htmlWithProse = RichChatVideoPresentation.inlineMarkdownParagraph("<video src=\"/project/demo.mp4\"></video> See [clip](videos/b.mp4)")
    XCTAssertEqual(htmlWithProse.videos.map(\.target), ["/project/demo.mp4"])
    XCTAssertTrue(htmlWithProse.showsText)

    let mixed = RichChatVideoPresentation.inlineMarkdownParagraph("![Embed](videos/a.mp4) See [prose](videos/b.mp4)")
    XCTAssertEqual(mixed.videos.map(\.target), ["videos/a.mp4"])
    XCTAssertTrue(mixed.showsText)

    let repeatedLinks = RichChatVideoPresentation.inlineMarkdownParagraph("[a](videos/demo.mp4) [b](videos/demo.mp4)")
    XCTAssertEqual(repeatedLinks.videos, [])
    XCTAssertTrue(repeatedLinks.showsText)

    let prose = RichChatVideoPresentation.inlineMarkdownParagraph("Video file: [demo.mp4](file:///project/demo.mp4) (`13.85s`)")
    XCTAssertEqual(prose.videos, [])
    XCTAssertTrue(prose.showsText)

    XCTAssertEqual(
      RichChatVideoPresentation.markdownVideos("Video file: [demo.mp4](file:///project/demo.mp4) (`13.85s`)").map(\.target),
      ["/project/demo.mp4"]
    )
  }

  @MainActor
  func testInlineVideoProseLinksAndCodeBecomeTranscriptVideoBadgesAndFindText() throws {
    let posix = ProjectLocation.posix(path: "/project")
    let source = [
      "Video file: [header-title-swap-demo.mp4](file:///project/tmp/header-title-swap-demo.mp4),",
      "[clip](videos/clip.mp4),",
      "`tmp/code.mp4`,",
      "[Web](https://example.test/demo.webm),",
      "[Bad](javascript:demo.mp4),",
      "[Traversal](../secret.mp4).",
    ].joined(separator: " ")

    for parsed in [
      RichChatAttributedText.presentation(source, projectLocation: posix),
      RichChatAttributedText.presentation(source, projectLocation: nil, allowsVideoLinks: true),
    ] {
      let videoTargets = parsed.runs.compactMap { run -> RichVideoPresentation? in
        guard let url = run.link, RichChatVideoPresentation.isVideoReference(url) else { return nil }
        return RichChatVideoPresentation.video(from: url)
      }
      XCTAssertEqual(
        videoTargets.map(\.target),
        ["/project/tmp/header-title-swap-demo.mp4", "videos/clip.mp4", "tmp/code.mp4"]
      )
      XCTAssertEqual(
        videoTargets.map(\.name),
        ["header-title-swap-demo.mp4", "clip.mp4", "code.mp4"]
      )
      let webLinks = parsed.runs.compactMap { $0.link }.filter(RichChatProjectFileLink.isExternal)
      XCTAssertEqual(webLinks.map(\.absoluteString), ["https://example.test/demo.webm"])
      XCTAssertFalse(parsed.runs.contains { $0.link?.scheme?.lowercased() == "javascript" })
      XCTAssertFalse(parsed.runs.contains { $0.link?.relativeString.contains("secret.mp4") == true })
    }

    let query = RichChatFindQuery(text: "demo")
    XCTAssertEqual(
      RichChatMarkdownBlock.paragraph("![Header](tmp/demo.mp4)").findTexts(query: query, projectLocation: posix),
      []
    )
    XCTAssertEqual(
      RichChatMarkdownBlock.paragraph("[Watch](tmp/demo.mp4)").findTexts(query: query, projectLocation: posix),
      []
    )
    XCTAssertEqual(
      RichChatMarkdownBlock.paragraph("Video file: [demo.mp4](file:///project/demo.mp4) (`13.85s`)")
        .findTexts(query: query, projectLocation: posix),
      ["Video file: demo.mp4 (13.85s)"]
    )
  }

  func testInspectorPreferencesPreserveCollapseAndOrderAcrossLaunches() {
    var preferences = RichChatInspectorPreferences(stored: "")
    XCTAssertEqual(
      preferences.order,
      [.goal, .plan, .crew, .agents, .backgroundTasks, .changes, .info, .context, .usage, .media, .files, .artifacts]
    )
    XCTAssertEqual(preferences.collapsed, [.info, .context, .usage, .artifacts])
    preferences.collapsed.insert(.goal)
    preferences.move(.media, to: .goal)
    let restored = RichChatInspectorPreferences(stored: preferences.encoded)
    XCTAssertEqual(restored, preferences)
    XCTAssertEqual(restored.order.first, .media)
    XCTAssertEqual(Set(restored.order), Set(RichChatInspectorSectionID.allCases))
    let older = RichChatInspectorPreferences(stored: #"{"order":["info","info"],"collapsed":["info"]}"#)
    XCTAssertEqual(older.order.first, .info)
    XCTAssertEqual(older.order.count, RichChatInspectorSectionID.allCases.count)
    XCTAssertEqual(older.collapsed, [.info])
  }

  func testInspectorPreferencesMoveUntouchedRetiredDefaultsAndKeepArrangedOrders() {
    let retired = #""goal","plan","crew","agents","backgroundTasks","images","files","artifacts","changes","info","context","usage""#
    let oldest = #""goal","steer","plan","crew","agents","backgroundTasks","images","info","context","usage","checkpoints""#
    for order in [retired, oldest] {
      let untouched = RichChatInspectorPreferences(stored: #"{"order":[\#(order)],"collapsed":["goal"]}"#)
      XCTAssertEqual(untouched.order, RichChatInspectorSectionID.allCases)
      XCTAssertEqual(untouched.collapsed, [.goal])
    }

    var arranged = RichChatInspectorPreferences(stored: "")
    arranged.move(.media, to: .changes)
    arranged.move(.files, to: .changes)
    arranged.move(.artifacts, to: .changes)
    XCTAssertEqual(arranged.order, RichChatInspectorSectionID.retiredDefaultOrders.last)
    XCTAssertEqual(RichChatInspectorPreferences(stored: arranged.encoded), arranged)
  }

  func testInspectorPreferencesCloseArtifactsOnlyForUntouchedRetiredDefault() {
    let retired = RichChatInspectorPreferences(stored: #"{"order":[],"collapsed":["info","context","usage"]}"#)
    XCTAssertEqual(retired.collapsed, RichChatInspectorPreferences.defaultCollapsed)

    var opened = RichChatInspectorPreferences(stored: "")
    opened.collapsed.remove(.artifacts)
    XCTAssertEqual(RichChatInspectorPreferences(stored: opened.encoded).collapsed, [.info, .context, .usage])
  }

  func testInspectorPreferencesMigrateLegacySteerAndCheckpointsWithoutDroppingUserChoices() {
    let legacy = RichChatInspectorPreferences(
      stored: #"{"order":["checkpoints","context","steer","info","images"],"collapsed":["steer","checkpoints","usage"]}"#
    )
    XCTAssertEqual(
      legacy.order,
      [.context, .info, .media, .goal, .plan, .crew, .agents, .backgroundTasks, .changes, .usage, .files, .artifacts]
    )
    XCTAssertEqual(legacy.collapsed, [.usage])

    let expandedAll = RichChatInspectorPreferences(
      stored: #"{"order":["steer","info"],"collapsed":[]}"#
    )
    XCTAssertEqual(expandedAll.order.first, .info)
    XCTAssertTrue(expandedAll.collapsed.isEmpty)

    let missingCollapsed = RichChatInspectorPreferences(
      stored: #"{"order":["usage","steer"]}"#
    )
    XCTAssertEqual(missingCollapsed.order.first, .usage)
    XCTAssertEqual(missingCollapsed.collapsed, [.info, .context, .usage, .artifacts])
  }

  func testThreadInfoPresentationMatchesDesktopRowOrderAndCollapsedSummary() throws {
    let threadData = try JSONSerialization.data(withJSONObject: [
      "id": "thread-1",
      "projectId": "project-1",
      "title": "Thread",
      "agentKind": "codex",
      "config": ["model": "gpt-5"],
      "status": "idle",
      "attention": "none",
      "worktreePath": "/tmp/worktrees/feature-x",
      "worktreeBranch": "feature-x",
      "sessionRef": [
        "providerSessionId": "sess-123456",
        "discoveredAt": "2026-08-22T00:00:00Z",
      ],
      "createdAt": "2026-08-22T00:00:00Z",
      "updatedAt": "2026-08-22T00:00:00Z",
    ])
    let thread = try JSONDecoder().decode(RemoteThread.self, from: threadData)
    let project = RemoteProject(
      id: "project-1",
      name: "Poracode",
      location: .posix(path: "/Users/dev/Poracode"),
      createdAt: "2026-08-22T00:00:00Z"
    )
    let gitSummary = try GitThreadSummary(wire: .object([
      "isRepo": .bool(true),
      "branch": .string("live-branch"),
      "totalInsertions": .number(0),
      "totalDeletions": .number(0),
      "ahead": .number(0),
      "behind": .number(0),
      "pr": .null,
    ]))

    let full = RichChatThreadInfoPresentation(
      thread: thread,
      project: project,
      projectLocation: project.location,
      gitSummary: gitSummary
    )
    XCTAssertEqual(full.rows.map(\.id), ["workspace", "branch", "sessionId", "path", "worktree"])
    XCTAssertEqual(full.rows.map(\.mono), [false, true, true, true, true])
    XCTAssertEqual(full.rows.map(\.stacked), [false, false, false, true, true])
    XCTAssertEqual(full.rows.map(\.copyable), [false, true, true, true, true])
    XCTAssertEqual(full.rows[1].value, "live-branch")
    XCTAssertEqual(full.collapsedSummaryText, "live-branch")
    XCTAssertTrue(full.collapsedSummaryIsBranch)

    let worktreeFallback = RichChatThreadInfoPresentation(
      thread: thread,
      project: project,
      projectLocation: project.location,
      gitSummary: nil
    )
    XCTAssertEqual(worktreeFallback.collapsedSummaryText, "feature-x")
    XCTAssertTrue(worktreeFallback.collapsedSummaryIsBranch)

    let workspaceOnly = RichChatThreadInfoPresentation(
      thread: nil,
      project: project,
      projectLocation: project.location,
      gitSummary: nil
    )
    XCTAssertEqual(workspaceOnly.rows.map(\.id), ["workspace", "path"])
    XCTAssertEqual(workspaceOnly.collapsedSummaryText, "Poracode")
    XCTAssertFalse(workspaceOnly.collapsedSummaryIsBranch)
  }

  func testChangesPresentationPrefersThreadPullRequestsOverGitSummary() throws {
    let threadLink = RemoteThreadPullRequestLink(
      projectId: "p1",
      repository: "owner/repo",
      number: 42,
      url: "https://github.com/owner/repo/pull/42",
      source: "created",
      title: "Thread PR",
      state: "open",
      isInMergeQueue: true,
      mergeQueue: .init(state: "awaiting-checks", position: 1),
      stack: .init(kind: "native", number: 4, position: 2, size: 3, base: "master"),
      linkedAt: "2026-10-19T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z"
    )
    let summaryLink = RemoteThreadPullRequestLink(
      projectId: "p1",
      repository: "owner/repo",
      number: 7,
      url: "https://github.com/owner/repo/pull/7",
      source: "branch",
      title: "Summary PR",
      state: "open",
      linkedAt: "2026-10-19T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z"
    )
    let threadWithPr = RemoteThread(
      id: "t1",
      projectId: "p1",
      title: "Linked",
      agentKind: "codex",
      config: ThreadConfig(model: "gpt-5.5"),
      status: "idle",
      attention: "none",
      createdAt: "2026-10-19T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z",
      pullRequests: [threadLink]
    )
    var summary = try GitThreadSummary(wire: .object([
      "isRepo": .bool(true),
      "branch": .string("main"),
      "totalInsertions": .number(0),
      "totalDeletions": .number(0),
      "ahead": .number(0),
      "behind": .number(0),
      "pr": .null,
    ]))
    summary.pullRequests = [summaryLink]

    let prefersThread = RichChatChangesPresentation(
      thread: threadWithPr,
      project: nil,
      gitSummary: summary
    )
    XCTAssertEqual(prefersThread.linkedPullRequests.map(\.number), [42])
    XCTAssertTrue(prefersThread.isVisible)

    let fallbackSummary = RichChatChangesPresentation(
      thread: nil,
      project: nil,
      gitSummary: summary
    )
    XCTAssertEqual(fallbackSummary.linkedPullRequests.map(\.number), [7])
    XCTAssertTrue(fallbackSummary.isVisible)
  }

  func testRichChatPullRequestAvailableActionsFollowPrStateAndProjectScope() {
    func link(
      projectId: String = "p1",
      state: String? = "open",
      isDraft: Bool? = false,
      isInMergeQueue: Bool? = false,
      mergeStateStatus: String? = nil
    ) -> RemoteThreadPullRequestLink {
      RemoteThreadPullRequestLink(
        projectId: projectId,
        repository: "owner/repo",
        number: 1861,
        url: "https://github.com/owner/repo/pull/1861",
        source: "branch",
        title: "PR",
        state: state,
        isDraft: isDraft,
        isInMergeQueue: isInMergeQueue,
        mergeStateStatus: mergeStateStatus,
        linkedAt: "2026-10-19T00:00:00Z",
        updatedAt: "2026-10-19T00:00:00Z"
      )
    }

    XCTAssertEqual(
      RichChatPullRequestAction.availableActions(
        for: link(state: "draft", isDraft: true),
        projectID: "p1"
      ),
      [.markReady, .close]
    )
    XCTAssertEqual(
      RichChatPullRequestAction.availableActions(
        for: link(state: "open", isDraft: false, mergeStateStatus: "BEHIND"),
        projectID: "p1"
      ),
      [.updateBranch, .close]
    )
    XCTAssertEqual(
      RichChatPullRequestAction.availableActions(
        for: link(state: "open", isDraft: false, isInMergeQueue: true, mergeStateStatus: "BEHIND"),
        projectID: "p1"
      ),
      [.close]
    )
    XCTAssertEqual(
      RichChatPullRequestAction.availableActions(
        for: link(state: "closed"),
        projectID: "p1"
      ),
      [.reopen]
    )
    XCTAssertEqual(
      RichChatPullRequestAction.availableActions(
        for: link(state: "merged"),
        projectID: "p1"
      ),
      []
    )
    XCTAssertEqual(
      RichChatPullRequestAction.availableActions(
        for: link(state: "closed", isDraft: true),
        projectID: "p1"
      ),
      [.reopen]
    )
    XCTAssertEqual(
      RichChatPullRequestAction.availableActions(
        for: link(state: "draft", isDraft: true),
        projectID: nil
      ),
      []
    )
    XCTAssertEqual(
      RichChatPullRequestAction.availableActions(
        for: link(projectId: "other", state: "draft", isDraft: true),
        projectID: "p1"
      ),
      []
    )
  }

  func testGoalMetadataAndActionsBelongToTheCurrentProviderEra() throws {
    let goal = RichRuntimeItem(id: "goal", type: RichItemType.goal, state: .completed,
      payload: .object(["objective": .string("Ship"), "status": .string("active"),
        "availableActions": .array(["edit", "pause", "clear"].map(RichJSON.string)),
        "tokenBudget": .number(1000), "tokensUsed": .number(250), "iterations": .number(3),
        "lastReason": .string("Still testing")]), streams: [:], parentItemID: nil)
    let value = try XCTUnwrap(RichChatPresentation.latestGoal(in: [goal]))
    XCTAssertEqual(value.availableActions, ["edit", "pause", "clear"])
    XCTAssertEqual(value.tokensUsed, 250)
    XCTAssertEqual(value.tokenBudget, 1000)
    XCTAssertEqual(value.iterations, 3)
    XCTAssertEqual(value.lastReason, "Still testing")
    let handoff = RichRuntimeItem(id: "handoff", type: "provider_handoff", state: .completed, payload: nil, streams: [:], parentItemID: nil)
    XCTAssertNil(RichChatPresentation.latestGoal(in: [goal, handoff]))
  }

  func testMediaIndexKeepsLoadedImagesNewestFirstAndTracksHistoryChanges() {
    func item(_ id: String, _ path: String, parent: String? = nil) -> RichRuntimeItem {
      RichRuntimeItem(
        id: id,
        type: RichItemType.userMessage,
        state: .completed,
        payload: .object([
          "content": .array([.object([
            "kind": .string("file"), "path": .string(path), "mimeType": .string("image/png"),
          ])]),
        ]),
        streams: [:],
        parentItemID: parent
      )
    }

    var index = RichChatMediaIndex()
    let first = item("first", "/project/first.png")
    let second = item("second", "/project/second.png")
    let nested = item("nested", "/project/nested.png", parent: "first")
    XCTAssertEqual(index.images(in: [first, second, nested]), [
      .local(path: "/project/second.png"), .local(path: "/project/first.png"),
    ])
    XCTAssertEqual(index.images(in: [first, item("second", "/project/updated.png")]), [
      .local(path: "/project/updated.png"), .local(path: "/project/first.png"),
    ])
    XCTAssertEqual(index.images(in: [first]), [.local(path: "/project/first.png")])
    XCTAssertTrue(index.images(in: []).isEmpty)
  }

  func testMediaGalleryLayoutOrdersChronologicallyAndAnchorsLegacyOverflowToTrailing() {
    let ordered = RichChatMediaGalleryLayout.chronological(
      newestFirstImages: ["img-new", "img-old"],
      newestFirstVideos: ["vid-new", "vid-old"]
    )
    XCTAssertEqual(ordered.videos, ["vid-old", "vid-new"])
    XCTAssertEqual(ordered.images, ["img-old", "img-new"])
    XCTAssertEqual(RichChatMediaGalleryLayout.legacyScrollAnchor(totalCount: 0), .leading)
    XCTAssertEqual(RichChatMediaGalleryLayout.legacyScrollAnchor(totalCount: 4), .leading)
    XCTAssertEqual(RichChatMediaGalleryLayout.legacyScrollAnchor(totalCount: 5), .trailing)
    XCTAssertNil(
      RichChatMediaGalleryLayout.isPinnedToTrailingEdge(
        contentOffsetX: 0, contentWidth: 500, containerWidth: 0
      )
    )
    XCTAssertEqual(
      RichChatMediaGalleryLayout.isPinnedToTrailingEdge(
        contentOffsetX: 0, contentWidth: 200, containerWidth: 320
      ),
      true
    )
    XCTAssertEqual(
      RichChatMediaGalleryLayout.isPinnedToTrailingEdge(
        contentOffsetX: 676, contentWidth: 1000, containerWidth: 320
      ),
      true
    )
    XCTAssertEqual(
      RichChatMediaGalleryLayout.isPinnedToTrailingEdge(
        contentOffsetX: 600, contentWidth: 1000, containerWidth: 320
      ),
      false
    )
    XCTAssertEqual(
      RichChatMediaGalleryLayout.isPinnedToTrailingEdge(
        contentOffsetX: 688, contentWidth: 1000, containerWidth: 320, leadingInset: 10, trailingInset: 10
      ),
      true
    )
    XCTAssertEqual(RichChatMediaGalleryLayout.sizeChangesAnchor(isPinnedToEnd: true), .trailing)
    XCTAssertEqual(RichChatMediaGalleryLayout.sizeChangesAnchor(isPinnedToEnd: false), .leading)
  }

  func testRemoteMediaIDsDistinguishPathsWithTheSameDepth() {
    func image(_ path: [RichImagePathPart]) -> RichImagePresentation {
      .remote(RichRemoteImageReference(
        threadID: "thread", itemID: "item", path: path, mimeType: "image/png",
        bytes: 10, width: nil, height: nil, preview: nil
      ))
    }
    XCTAssertNotEqual(image([.key("first")]).id, image([.key("second")]).id)
    XCTAssertNotEqual(image([.index(0)]).id, image([.index(1)]).id)
  }

  func testGoalElapsedUsesTheReportedTimeAndTimestamp() {
    let now = Date(timeIntervalSince1970: 2_000)
    let active = RichGoalPresentation(
      objective: "Ship", status: "active", availableActions: [],
      timeUsedSeconds: 120, updatedAt: 1_990_000
    )
    // Values below the milliseconds threshold are seconds.
    XCTAssertEqual(active.elapsedSeconds(at: now), 120)
    var seconds = active
    seconds.updatedAt = 1_990
    XCTAssertEqual(seconds.elapsedSeconds(at: now), 130)
    var milliseconds = active
    milliseconds.updatedAt = 1_700_000_000_000
    XCTAssertEqual(milliseconds.elapsedSeconds(at: Date(timeIntervalSince1970: 1_700_000_010)), 130)
    var paused = RichGoalPresentation(
      objective: "Ship", status: "paused", availableActions: [],
      timeUsedSeconds: 120, updatedAt: 1_700_000_000_000
    )
    XCTAssertEqual(paused.elapsedSeconds(at: now), 120)
    paused.timeUsedSeconds = -.infinity
    XCTAssertNil(paused.elapsedSeconds(at: now))
  }

  func testTimelineScrollPolicyReleasesHistoryButFollowsTheUsersOwnSend() {
    XCTAssertTrue(
      RichChatTimelineScrollPolicy.shouldFollowBottom(
        isFollowingBottom: true,
        latestItemType: RichItemType.assistantMessage
      )
    )
    XCTAssertFalse(
      RichChatTimelineScrollPolicy.shouldFollowBottom(
        isFollowingBottom: false,
        latestItemType: RichItemType.assistantMessage
      )
    )
    XCTAssertTrue(
      RichChatTimelineScrollPolicy.shouldFollowBottom(
        isFollowingBottom: false,
        latestItemType: RichItemType.userMessage
      )
    )
  }

  func testCompletedTurnDurationsUseLocalizedSystemUnits() throws {
    XCTAssertNil(RichChatPresentation.completedTurnDuration(999))
    let duration = try XCTUnwrap(RichChatPresentation.completedTurnDuration(125_000))
    XCTAssertFalse(duration.isEmpty)
    XCTAssertFalse(RichChatMessageActionStrings.workedFor(duration).isEmpty)
  }

  func testContextIndicatorOnlyRendersOnAuthoritativeOccupancy() {
    // No usage at all, and no reported window: nothing to show.
    XCTAssertNil(RichChatPresentation.contextUsage(nil))
    XCTAssertNil(RichChatPresentation.contextUsage(RichContextUsage()))
    XCTAssertNil(
      RichChatPresentation.contextUsage(RichContextUsage(usedTokens: 128, maxTokens: nil)))
    // A window with no reported occupancy is never turned into an estimate.
    XCTAssertNil(
      RichChatPresentation.contextUsage(RichContextUsage(usedTokens: nil, maxTokens: 8192)))
    XCTAssertNil(
      RichChatPresentation.contextUsage(
        RichContextUsage(usedTokens: nil, maxTokens: 8192, breakdown: [])))

    let summary = RichChatPresentation.contextUsage(
      RichContextUsage(usedTokens: 128, maxTokens: 8192))
    XCTAssertEqual(summary?.percent, 2)
    XCTAssertEqual(summary?.remainingTokens, 8064)
    XCTAssertEqual(summary?.maxTokens, 8192)

    // Breakdown-only occupancy renders the window without a fabricated percent.
    let breakdownOnly = RichChatPresentation.contextUsage(
      RichContextUsage(
        usedTokens: nil,
        maxTokens: 8192,
        breakdown: [RichContextBreakdownEntry(id: "system", label: "System", tokens: 40)]
      ))
    XCTAssertNotNil(breakdownOnly)
    XCTAssertNil(breakdownOnly?.percent)
    XCTAssertNil(breakdownOnly?.remainingTokens)

    // Overflowing reports clamp instead of exceeding the window.
    let overflow = RichChatPresentation.contextUsage(
      RichContextUsage(usedTokens: 20_000, maxTokens: 8192))
    XCTAssertEqual(overflow?.percent, 100)
    XCTAssertEqual(overflow?.remainingTokens, 0)
  }

  func testContextPresentationDeduplicatesSingleUsedBreakdownAndMatchesDesktopTone() {
    XCTAssertEqual(RichChatContextPresentation.formatTokenCount(595), "595")
    XCTAssertEqual(RichChatContextPresentation.formatTokenCount(8_400), "8.4K")
    XCTAssertEqual(RichChatContextPresentation.formatTokenCount(200_000), "200K")
    XCTAssertEqual(RichChatContextPresentation.formatTokenCount(1_000_000), "1M")
    XCTAssertEqual(RichChatContextPresentation.formatTokenCount(24_767_000), "24.8M")

    let unreported = RichChatContextPresentation(usage: nil)
    XCTAssertFalse(unreported.hasReportedUsage)
    XCTAssertNil(unreported.percent)
    XCTAssertEqual(unreported.tone, .unknown)
    XCTAssertTrue(unreported.breakdown.isEmpty)

    // Single total "Used" breakdown row must be suppressed so it never duplicates the top line.
    let singleUsed = RichChatContextPresentation(
      usage: RichContextUsage(
        usedTokens: 42_000,
        maxTokens: 200_000,
        breakdown: [RichContextBreakdownEntry(id: "used", label: "Used", tokens: 42_000)]
      )
    )
    XCTAssertTrue(singleUsed.hasReportedUsage)
    XCTAssertEqual(singleUsed.percent, 21)
    XCTAssertEqual(singleUsed.tone, .normal)
    XCTAssertTrue(singleUsed.breakdown.isEmpty)

    let singleUsedByLabel = RichChatContextPresentation(
      usage: RichContextUsage(
        usedTokens: 42_000,
        maxTokens: 200_000,
        breakdown: [RichContextBreakdownEntry(id: "total", label: " used ", tokens: 42_000)]
      )
    )
    XCTAssertTrue(singleUsedByLabel.breakdown.isEmpty)

    // Distinct single breakdown category or multi-category breakdown stays visible.
    let singleCategory = RichChatContextPresentation(
      usage: RichContextUsage(
        usedTokens: 12_000,
        maxTokens: 200_000,
        breakdown: [RichContextBreakdownEntry(id: "system", label: "System", tokens: 12_000)]
      )
    )
    XCTAssertEqual(singleCategory.breakdown.map(\.id), ["system"])

    let multiCategory = RichChatContextPresentation(
      usage: RichContextUsage(
        usedTokens: 130_000,
        maxTokens: 200_000,
        breakdown: [
          RichContextBreakdownEntry(id: "system", label: "System", tokens: 20_000),
          RichContextBreakdownEntry(id: "conversation", label: "Conversation", tokens: 110_000),
        ]
      )
    )
    XCTAssertEqual(multiCategory.percent, 65)
    XCTAssertEqual(multiCategory.tone, .warning)
    XCTAssertEqual(multiCategory.breakdown.count, 2)

    // >= 300K tokens triggers warning even below 60%; >= 90% triggers danger.
    let highAbsolute = RichChatContextPresentation(
      usage: RichContextUsage(usedTokens: 320_000, maxTokens: 1_000_000)
    )
    XCTAssertEqual(highAbsolute.percent, 32)
    XCTAssertEqual(highAbsolute.tone, .warning)

    let critical = RichChatContextPresentation(
      usage: RichContextUsage(usedTokens: 185_000, maxTokens: 200_000)
    )
    XCTAssertEqual(critical.percent, 93)
    XCTAssertEqual(critical.tone, .danger)
  }

  func testProviderUsageCollapsedSummaryMatchesDesktopRingAndFallbackRules() throws {
    let twoWindowSnapshot = SettingsUsageSnapshot(
      providerId: "claude",
      status: .ok,
      windows: [
        SettingsUsageWindow(id: "session-5h", label: "5h", usedPercent: 25, used: nil, limit: nil, unit: nil, currency: nil, resetsAt: nil),
        SettingsUsageWindow(id: "weekly", label: "Weekly", usedPercent: 78, used: nil, limit: nil, unit: nil, currency: nil, resetsAt: nil),
      ],
      fetchedAt: 1_000,
      authenticatedAs: nil,
      plan: "Max",
      error: nil,
      rateLimitedUntil: nil,
      cost: nil,
      credits: nil,
      tokens: nil
    )
    let presentation = RichChatProviderUsagePresentation(
      providerID: "claude",
      label: "Claude",
      snapshot: twoWindowSnapshot,
      ringLayout: SettingsUsageRingLayout(outerWindowId: "weekly", innerWindowId: "session-5h")
    )
    let usedSummary = try XCTUnwrap(
      RichChatProviderUsageSummary(presentation: presentation, displayMode: .used, showEstimatedCost: true)
    )
    XCTAssertEqual(
      usedSummary.kind,
      .rings(outerUsedPercent: 78, innerUsedPercent: 25, label: "78% · 25%", highestUsedPercent: 78)
    )

    let remainingSummary = try XCTUnwrap(
      RichChatProviderUsageSummary(presentation: presentation, displayMode: .remaining, showEstimatedCost: true)
    )
    XCTAssertEqual(
      remainingSummary.kind,
      .rings(outerUsedPercent: 78, innerUsedPercent: 25, label: "22% · 75%", highestUsedPercent: 78)
    )

    let tokensOnly = RichChatProviderUsagePresentation(
      providerID: "opencode",
      label: "OpenCode",
      snapshot: SettingsUsageSnapshot(
        providerId: "opencode",
        status: .ok,
        windows: [],
        fetchedAt: 1_000,
        authenticatedAs: nil,
        plan: nil,
        error: nil,
        rateLimitedUntil: nil,
        cost: nil,
        credits: nil,
        tokens: SettingsUsageTokens(input: nil, output: nil, cacheRead: nil, cacheWrite: nil, total: 42_000, period: nil)
      )
    )
    let tokenSummary = try XCTUnwrap(
      RichChatProviderUsageSummary(presentation: tokensOnly, displayMode: .used, showEstimatedCost: true)
    )
    XCTAssertEqual(tokenSummary.kind, .text(SettingsUIStrings.tokenCount("42K")))

    let unlimitedCredits = RichChatProviderUsagePresentation(
      providerID: "copilot",
      label: "Copilot",
      snapshot: SettingsUsageSnapshot(
        providerId: "copilot",
        status: .ok,
        windows: [],
        fetchedAt: 1_000,
        authenticatedAs: nil,
        plan: nil,
        error: nil,
        rateLimitedUntil: nil,
        cost: nil,
        credits: SettingsUsageCredits(balance: 0, currency: nil, label: nil, unlimited: true),
        tokens: nil
      )
    )
    let creditsSummary = try XCTUnwrap(
      RichChatProviderUsageSummary(presentation: unlimitedCredits, displayMode: .used, showEstimatedCost: true)
    )
    XCTAssertEqual(creditsSummary.kind, .text(SettingsUIStrings.unlimited))
  }

  func testThreadFilesAndArtifactsExtractDeliverablesAndWorkspacePaths() {
    let userFile = RichRuntimeItem(
      id: "u1",
      type: RichItemType.userMessage,
      state: .completed,
      payload: .object([
        "content": .array([
          .object(["kind": .string("file"), "path": .string("/tmp/report.pdf"), "name": .string("Q4 Report.pdf")]),
          .object(["kind": .string("file"), "path": .string("/tmp/photo.png"), "mimeType": .string("image/png")]),
        ]),
      ]),
      streams: [:],
      parentItemID: nil
    )
    let assistantLinks = RichRuntimeItem(
      id: "a1",
      type: RichItemType.assistantMessage,
      state: .completed,
      payload: nil,
      streams: [
        "assistant_text": "Updated [App.swift](src/App.swift:42) and exported [summary.csv](out/summary.csv).",
      ],
      parentItemID: nil
    )
    let fileChange = RichRuntimeItem(
      id: "f1",
      type: "file_change",
      state: .completed,
      payload: .object([
        "changes": .array([
          .object(["path": .string("src/Model.swift")]),
        ]),
      ]),
      streams: [:],
      parentItemID: nil
    )

    let extracted = RichChatThreadFilesAndArtifacts.extract(from: [userFile, assistantLinks, fileChange])
    XCTAssertEqual(extracted.files.map(\.target), ["out/summary.csv", "/tmp/report.pdf"])
    XCTAssertEqual(extracted.files.last?.name, "Q4 Report.pdf")
    XCTAssertEqual(extracted.artifacts.map(\.target), ["src/Model.swift", "src/App.swift"])
  }

  func testStickyPromptResolvesScrolledPastPromptAndPlanReviewFormatsNotes() throws {
    let prompt1 = RichRuntimeItem(
      id: "p1", type: RichItemType.userMessage, state: .completed,
      payload: .object(["content": .array([.object(["kind": .string("text"), "text": .string("First question")])])]),
      streams: [:], parentItemID: nil
    )
    let reply1 = RichRuntimeItem(
      id: "r1", type: RichItemType.assistantMessage, state: .completed,
      payload: nil, streams: ["assistant_text": "First answer"], parentItemID: nil
    )
    let prompt2 = RichRuntimeItem(
      id: "p2", type: RichItemType.userMessage, state: .completed,
      payload: .object(["content": .array([.object(["kind": .string("text"), "text": .string("Second question")])])]),
      streams: [:], parentItemID: nil
    )
    let reply2 = RichRuntimeItem(
      id: "r2", type: RichItemType.assistantMessage, state: .completed,
      payload: nil, streams: ["assistant_text": "Second answer"], parentItemID: nil
    )
    let entries = RichTimeline.project([prompt1, reply1, prompt2, reply2]).visibleEntries
    XCTAssertNil(RichChatStickyPrompt.resolve(entries: entries, visibleEntryIDs: [entries[0].stableID]))
    let sticky = try XCTUnwrap(
      RichChatStickyPrompt.resolve(entries: entries, visibleEntryIDs: [entries[3].stableID])
    )
    XCTAssertEqual(sticky.text, "Second question")
    XCTAssertEqual(sticky.index, 1)
    XCTAssertEqual(sticky.total, 2)

    let request = RichOpenRequest(
      requestID: .text("plan-1"),
      threadID: "thread-1",
      type: .toolCallApproval,
      payload: .init(
        summary: "Approve plan",
        details: .object([
          "toolName": .string("ExitPlanMode"),
          "input": .object([
            "plan": .string("Step 1\nStep 2"),
            "planFilePath": .string("docs/plan.md"),
          ]),
        ]),
        options: [
          RichRequestOption(optionID: "approve", label: "Approve", description: nil),
          RichRequestOption(optionID: "keep_planning", label: "Keep planning", description: nil),
        ],
        multiSelect: false
      ),
      receivedAtMilliseconds: 0
    )
    let planApproval = try XCTUnwrap(
      RichChatPlanApprovalDetails.extract(from: request, options: request.payload.options ?? [])
    )
    XCTAssertEqual(planApproval.planText, "Step 1\nStep 2")
    XCTAssertEqual(planApproval.planFilePath, "docs/plan.md")
    XCTAssertEqual(planApproval.revisionOptionID, "keep_planning")
    let formatted = RichChatPlanFeedbackFormatter.format(
      planText: "Step 1\nStep 2",
      notes: [RichChatPlanLineNote(lineNumber: 2, text: "Add tests")],
      overall: "Looks close"
    )
    XCTAssertTrue(formatted.contains("Line 2 (`Step 2`): Add tests"))
    XCTAssertTrue(formatted.contains("Looks close"))
  }

  func testContextStringsAreLocalizedWithFullCatalogParity() throws {
    let catalog = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("App/Resources/Localizable.xcstrings")
    let root = try XCTUnwrap(
      try JSONSerialization.jsonObject(with: Data(contentsOf: catalog)) as? [String: Any])
    let strings = try XCTUnwrap(root["strings"] as? [String: Any])

    var allLocales: Set<String> = []
    for entry in strings.values {
      guard let object = entry as? [String: Any],
        let localizations = object["localizations"] as? [String: Any]
      else { continue }
      allLocales.formUnion(localizations.keys)
    }
    XCTAssertEqual(allLocales.count, 13, "en plus the 12 shipped translations")

    let contextKeys = [
      "common.action.retry", "common.error.title", "common.state.loading",
      "home.project.threads.empty.description",
      "rich_chat_context_window", "rich_chat_context_unknown",
      "rich_chat_context_reload_body", "rich_chat_context_reload_stops_subagents",
      "rich_chat_context_percent", "rich_chat_context_tokens",
      "rich_chat_scroll_to_bottom",
      "rich_chat_continue_in_provider", "rich_chat_handoff_fork", "rich_chat_handoff_prompt",
    ]
    for key in contextKeys {
      let entry = try XCTUnwrap(strings[key] as? [String: Any], key)
      let localizations = try XCTUnwrap(entry["localizations"] as? [String: Any], key)
      XCTAssertEqual(Set(localizations.keys), allLocales, "\(key) locale parity")
      for locale in allLocales {
        let localization = try XCTUnwrap(
          localizations[locale] as? [String: Any], "\(key)/\(locale)")
        let unit = try XCTUnwrap(localization["stringUnit"] as? [String: Any], "\(key)/\(locale)")
        let value = try XCTUnwrap(unit["value"] as? String, "\(key)/\(locale)")
        let state = try XCTUnwrap(unit["state"] as? String, "\(key)/\(locale)")
        XCTAssertFalse(value.isEmpty, "\(key)/\(locale) must not ship empty")
        XCTAssertEqual(state, "translated", "\(key)/\(locale)")
      }
    }

    XCTAssertFalse(RichChatStrings.contextWindow.isEmpty)
    XCTAssertFalse(RichChatStrings.contextUsageUnknown.isEmpty)
    XCTAssertTrue(RichChatStrings.contextPercent(42).contains("42"))
    let tokens = RichChatStrings.contextTokens(used: 128, maxTokens: 8192)
    XCTAssertFalse(tokens.contains("%"), "format specifiers must be substituted")
    XCTAssertFalse(tokens.isEmpty)
  }

  func testRequestResolutionPreservesWireIDAndMultiSelection() throws {
    let request = RichOpenRequest(
      requestID: .number(1),
      threadID: "thread",
      type: .toolUserInput,
      payload: RichRequestPayload(
        summary: "Choose",
        details: nil,
        options: nil,
        multiSelect: true
      ),
      receivedAtMilliseconds: 0
    )

    let result = try XCTUnwrap(
      RichChatPresentation.requestResolution(request: request, optionIDs: ["a", "b"])
    )

    XCTAssertEqual(result.requestID, .number(1))
    XCTAssertEqual(result.method, "requestPermission")
    XCTAssertEqual(
      result.response,
      .object([
        "optionId": .string("a"),
        "optionIds": .array([.string("a"), .string("b")]),
      ])
    )
  }

  func testComposerDeniesRegularApprovalBeforeSendingButPreservesPlanReview() throws {
    let denial = RichRequestOption(optionID: "reject_once", label: "Reject", description: nil)
    let approval = RichOpenRequest(
      requestID: .text("approval"),
      threadID: "thread",
      type: .commandExecutionApproval,
      payload: RichRequestPayload(
        summary: "Run command?",
        details: nil,
        options: [
          RichRequestOption(optionID: "allow", label: "Allow", description: nil), denial,
        ],
        multiSelect: false
      ),
      receivedAtMilliseconds: 0
    )

    XCTAssertEqual(
      RichChatPresentation.composerDenyResolution(for: approval),
      RichChatRequestResolution(
        requestID: .text("approval"),
        method: "requestPermission",
        response: .object(["optionId": .string("reject_once")])
      )
    )

    let planReview = RichOpenRequest(
      requestID: .text("plan"),
      threadID: "thread",
      type: .toolCallApproval,
      payload: RichRequestPayload(
        summary: "Approve plan?",
        details: .object(["toolName": .string("ExitPlanMode")]),
        options: [denial],
        multiSelect: false
      ),
      receivedAtMilliseconds: 0
    )
    XCTAssertNil(RichChatPresentation.composerDenyResolution(for: planReview))

    let question = RichOpenRequest(
      requestID: .text("question"),
      threadID: "thread",
      type: .toolUserInput,
      payload: RichRequestPayload(
        summary: "Choose",
        details: nil,
        options: [denial],
        multiSelect: false
      ),
      receivedAtMilliseconds: 0
    )
    XCTAssertNil(RichChatPresentation.composerDenyResolution(for: question))
  }

  func testTimelineTextPrefersStreamsAndGoalUsesLatestPayload() {
    let assistant = RichRuntimeItem(
      id: "assistant",
      type: RichItemType.assistantMessage,
      state: .completed,
      payload: .object([
        "content": .array([.object(["kind": .string("text"), "text": .string("old")])])
      ]),
      streams: ["assistant_text": "streamed"],
      parentItemID: nil
    )
    let goal = RichRuntimeItem(
      id: "goal",
      type: RichItemType.goal,
      state: .completed,
      payload: .object([
        "objective": .string("Ship native chat"),
        "status": .string("active"),
        "availableActions": .array([.string("edit"), .string("pause"), .string("unknown")]),
      ]),
      streams: [:],
      parentItemID: nil
    )

    XCTAssertEqual(RichChatPresentation.text(for: assistant), "streamed")
    XCTAssertEqual(
      RichChatPresentation.latestGoal(in: [assistant, goal]),
      RichGoalPresentation(
        objective: "Ship native chat",
        status: "active",
        availableActions: ["edit", "pause"]
      )
    )
  }

  func testQuestionAnswersProjectIntoTheSameStructuredPromptContentAsThePWA() {
    let item = RichRuntimeItem(
      id: "answer-1",
      type: "question_answer",
      state: .completed,
      payload: .object([
        "questions": .array([
          .object([
            "header": .string("Framework"),
            "question": .string("Which framework?"),
            "selected": .array([
              .object([
                "label": .string("SwiftUI"),
                "description": .string("Native Apple UI"),
              ])
            ]),
            "customAnswer": .string("Use system surfaces"),
          ])
        ])
      ]),
      streams: [:],
      parentItemID: nil
    )

    let entries = RichQuestionAnswerPresentation.entries(for: item)
    XCTAssertEqual(entries.count, 1)
    XCTAssertEqual(entries.first?.header, "Framework")
    XCTAssertEqual(entries.first?.question, "Which framework?")
    XCTAssertEqual(entries.first?.selected.first?.label, "SwiftUI")
    XCTAssertEqual(entries.first?.selected.first?.description, "Native Apple UI")
    XCTAssertEqual(entries.first?.customAnswer, "Use system surfaces")
    XCTAssertEqual(
      RichChatPresentation.text(for: item),
      "Framework\nWhich framework?\nSwiftUI\nUse system surfaces"
    )
    XCTAssertTrue(RichTimeline.isVisible(item))
  }

  func testPlanAndRecentErrorDocksUseAuthoritativeRuntimeItems() throws {
    let plan = RichRuntimeItem(
      id: "plan",
      type: RichItemType.plan,
      state: .updated,
      payload: .object([
        "steps": .array([
          .object(["step": .string("Inspect"), "status": .string("completed")]),
          .object(["step": .string("Implement"), "status": .string("in_progress")]),
          .object(["step": .string("Verify"), "status": .string("pending")]),
        ])
      ]),
      streams: [:],
      parentItemID: nil
    )
    let error = RichRuntimeItem(
      id: "error",
      type: RichItemType.error,
      state: .completed,
      payload: .object(["message": .string("Provider failed")]),
      streams: [:],
      parentItemID: nil
    )
    let abort = RichRuntimeItem(
      id: "abort",
      type: RichItemType.error,
      state: .completed,
      payload: .object(["message": .string("AbortError: Aborted.")]),
      streams: [:],
      parentItemID: nil
    )

    let presentation = try XCTUnwrap(RichChatPresentation.latestActivePlan(in: [plan]))
    XCTAssertEqual(presentation.completedCount, 1)
    XCTAssertTrue(presentation.isActive)
    XCTAssertEqual(presentation.steps.map(\.text), ["Inspect", "Implement", "Verify"])
    XCTAssertEqual(
      RichChatPresentation.recentErrors(in: [error, abort]).map(\.message),
      ["Provider failed"]
    )

    let nextUser = RichRuntimeItem(
      id: "next-user",
      type: RichItemType.userMessage,
      state: .completed,
      payload: nil,
      streams: [:],
      parentItemID: nil
    )
    XCTAssertTrue(RichChatPresentation.recentErrors(in: [error, nextUser]).isEmpty)
  }

  func testPlanTextFallbackAcceptsStandaloneCheckboxes() throws {
    let plan = RichRuntimeItem(
      id: "plan-text",
      type: RichItemType.plan,
      state: .updated,
      payload: nil,
      streams: ["plan_text": "[x] Inspect\n[>] Implement\n[ ] Verify"],
      parentItemID: nil
    )

    let presentation = try XCTUnwrap(RichChatPresentation.latestActivePlan(in: [plan]))
    XCTAssertEqual(presentation.steps.map(\.text), ["Inspect", "Implement", "Verify"])
    XCTAssertEqual(presentation.steps.map(\.status), [.completed, .inProgress, .pending])
  }

  func testAuthenticationDockUsesGuiAuthAndConsumesAuthenticationErrors() throws {
    let agent = try AgentStatusRecord(
      wire: .object([
        "kind": .string("provider"),
        "label": .string("Provider"),
        "installed": .bool(true),
        "authState": .string("authenticated"),
        "presentationAuthStates": .object(["gui": .string("missing")]),
        "capabilities": .object([:]),
      ])
    )
    let errors = [
      RichRuntimeErrorPresentation(id: "auth", message: "API Error: 401 unauthorized"),
      RichRuntimeErrorPresentation(id: "tool", message: "Tool failed"),
    ]

    XCTAssertTrue(
      RichChatPresentation.authenticationRequired(agentStatus: agent, recentErrors: errors)
    )
    XCTAssertEqual(
      RichChatPresentation.visibleRecentErrors(errors, agentStatus: agent).map(\.message),
      ["Tool failed"]
    )
  }

  func testActiveDelegatedAgentsOnlyPinsRunningRootItems() {
    let running = RichRuntimeItem(
      id: "agent",
      type: "tool_call",
      state: .updated,
      payload: .object([
        "name": .string("Agent"),
        "isSubAgent": .bool(true),
        "args": .object(["description": .string("Inspect mobile parity")]),
      ]),
      streams: [:],
      parentItemID: nil
    )
    let child = RichRuntimeItem(
      id: "child",
      type: "tool_call",
      state: .updated,
      payload: .object(["name": .string("Read")]),
      streams: [:],
      parentItemID: "agent"
    )
    let roleCrossagent = RichRuntimeItem(
      id: "crossagent",
      type: "tool_call",
      state: .updated,
      payload: .object([
        "name": .string("Crossagent"),
        "isCrossagent": .bool(true),
        "subAgentType": .string("Builder"),
        "args": .object(["description": .string("Inspect the patch")]),
      ]),
      streams: [:],
      parentItemID: nil
    )
    let completed = RichRuntimeItem(
      id: "completed",
      type: "tool_call",
      state: .completed,
      payload: .object(["name": .string("Workflow")]),
      streams: [:],
      parentItemID: nil
    )

    XCTAssertEqual(
      RichChatPresentation.activeDelegatedAgents(in: [running, child, completed, roleCrossagent]),
      [
        RichDelegatedAgentPresentation(
          id: "agent",
          kind: .subagent,
          title: "Inspect mobile parity",
          stepCount: 1
        ),
        RichDelegatedAgentPresentation(
          id: "crossagent",
          kind: .crossagent,
          title: "Builder: Inspect the patch",
          stepCount: 0
        )
      ]
    )
  }

  func testStructuredMessagePresentationSeparatesProseFromNativeContextCards() {
    let item = RichRuntimeItem(
      id: "user",
      type: RichItemType.userMessage,
      state: .completed,
      payload: .object([
        "content": .array([
          .object(["kind": .string("text"), "text": .string("Review ")]),
          .object([
            "kind": .string("skill"),
            "name": .string("review"),
            "invocation": .string("/review"),
            "pluginId": .string("plugin"),
            "pluginName": .string("Reviewer"),
          ]),
          .object(["kind": .string("text"), "text": .string(" this file")]),
          .object([
            "kind": .string("file"),
            "path": .string("Sources/App.swift"),
            "source": .string("mention"),
          ]),
          .object([
            "kind": .string("diff_comment"),
            "path": .string("Sources/App.swift"),
            "lineNumber": .number(42),
            "side": .string("new"),
            "staged": .bool(false),
            "body": .string("Keep this native."),
          ]),
          .object(["kind": .string("mcp"), "name": .string("github")]),
        ])
      ]),
      streams: [:],
      parentItemID: nil
    )

    XCTAssertEqual(RichChatPresentation.messageBody(for: item), "Review this file")
    XCTAssertEqual(
      RichChatPresentation.messageSupplements(for: item),
      [
        .skill(name: "review", pluginName: "Reviewer"),
        .file(path: "Sources/App.swift", name: nil, isAttachment: false),
        .diffComment(target: "Sources/App.swift:42", body: "Keep this native."),
        .mcp(name: "github"),
      ]
    )
    XCTAssertTrue(RichChatPresentation.text(for: item).contains("/review"))
    XCTAssertTrue(RichChatPresentation.text(for: item).contains("Sources/App.swift"))
  }

  func testInlineDataImageDecodesButUnsupportedRawSVGSkipsBitmapDecode() throws {
    let dataURL = "data:image/png;base64,aGVsbG8="
    let dataClassification = try XCTUnwrap(RichImagePolicy.classify(dataURL))
    XCTAssertEqual(
      RichChatPresentation.inlineImageData(
        source: dataURL,
        classification: dataClassification
      ),
      Data("hello".utf8)
    )

    let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"
    let svgClassification = try XCTUnwrap(RichImagePolicy.classify(svg))
    XCTAssertNil(
      RichChatPresentation.inlineImageData(source: svg, classification: svgClassification),
    )
  }

  func testProviderHandoffBuildsTranscriptContextAndFallsBackToTerminalScrollback() {
    let user = RichRuntimeItem(
      id: "user",
      type: RichItemType.userMessage,
      state: .completed,
      payload: .object([
        "content": .array([
          .object(["kind": .string("text"), "text": .string("Fix the tests")]),
          .object(["kind": .string("file"), "path": .string("src/app.ts")]),
        ])
      ]),
      streams: [:],
      parentItemID: nil
    )
    let assistant = RichRuntimeItem(
      id: "assistant",
      type: RichItemType.assistantMessage,
      state: .completed,
      payload: nil,
      streams: ["assistant_text": "The tests are green."],
      parentItemID: nil
    )
    let child = RichRuntimeItem(
      id: "child",
      type: RichItemType.assistantMessage,
      state: .completed,
      payload: nil,
      streams: ["assistant_text": "Do not duplicate nested output."],
      parentItemID: "assistant"
    )

    let summary = ThreadProviderHandoffPresentation.transcriptSummary(
      items: [user, assistant, child],
      terminalScrollback: "ignored terminal text",
      sourceLabel: "Codex"
    )
    XCTAssertTrue(summary?.contains("User:\nFix the tests\n@src/app.ts") == true)
    XCTAssertTrue(summary?.contains("Assistant:\nThe tests are green.") == true)
    XCTAssertFalse(summary?.contains("Do not duplicate") == true)

    let terminal = ThreadProviderHandoffPresentation.transcriptSummary(
      items: [],
      terminalScrollback: "shell output",
      sourceLabel: "Claude"
    )
    XCTAssertTrue(terminal?.contains("shell output") == true)
    XCTAssertNil(
      ThreadProviderHandoffPresentation.transcriptSummary(
        items: [], terminalScrollback: "  ", sourceLabel: "Claude")
    )
  }

  func testProviderHandoffTruncatesContextAndSelectsDifferentInstalledAgent() throws {
    let longText = String(repeating: "x", count: 50_100)
    let summary = try XCTUnwrap(
      ThreadProviderHandoffPresentation.transcriptSummary(
        items: [], terminalScrollback: longText, sourceLabel: "Codex")
    )
    XCTAssertTrue(summary.contains("[earlier transcript truncated]"))
    XCTAssertFalse(summary.contains(String(repeating: "x", count: 50_001)))

    let source = try handoffAgent(kind: "codex", installed: true, model: "gpt-5")
    let unavailable = try handoffAgent(kind: "claude", installed: false, model: "sonnet")
    let target = try handoffAgent(kind: "gemini", installed: true, model: "gemini-pro")
    XCTAssertEqual(
      ThreadProviderHandoffPresentation.initialTarget(
        agents: [source, unavailable, target],
        sourceAgentKind: "codex",
        sourceMode: .gui
      ),
      ThreadProviderHandoffTarget(
        agentKind: "gemini", modelID: "gemini-pro", presentationMode: .gui)
    )
    XCTAssertNil(
      ThreadProviderHandoffPresentation.initialTarget(
        agents: [source, unavailable],
        sourceAgentKind: "codex",
        sourceMode: .gui
      )
    )

    let terminalOnly = try handoffAgent(
      kind: "qwen", installed: true, model: "qwen-code", modes: ["terminal"])
    XCTAssertEqual(
      ThreadProviderHandoffPresentation.initialTarget(
        agents: [source, terminalOnly],
        sourceAgentKind: "codex",
        sourceMode: .gui
      )?.presentationMode,
      .terminal
    )
  }

  func testThreadProviderUsagePreservesExactProfileOwnership() {
    let base = providerUsageSnapshot("codex", percent: 20)
    let work = providerUsageSnapshot("codex:work", percent: 80)
    let usage = SettingsProviderUsage(snapshots: [base, work], fromCache: false)

    let exact = RichChatProviderUsagePresentation.resolve(
      agentKind: "codex",
      agentInstanceID: "work",
      label: "Codex Work",
      usage: usage
    )
    XCTAssertEqual(exact.providerID, "codex:work")
    XCTAssertEqual(exact.snapshot?.windows.first?.usedPercent, 80)

    let scoped = RichChatProviderUsagePresentation.resolve(
      agentKind: "codex:work",
      agentInstanceID: "work",
      label: nil,
      usage: usage
    )
    XCTAssertEqual(scoped.providerID, "codex:work")
    XCTAssertEqual(scoped.snapshot?.windows.first?.usedPercent, 80)

    let fallback = RichChatProviderUsagePresentation.resolve(
      agentKind: "codex:missing",
      agentInstanceID: nil,
      label: nil,
      usage: SettingsProviderUsage(snapshots: [base], fromCache: false)
    )
    XCTAssertEqual(fallback.providerID, "codex:missing")
    XCTAssertNil(fallback.snapshot)
  }

  func testGrokThreadUsesUnifiedSnapshotAndFallsBackToLegacySdkOrWslProfile() throws {
    let base = providerUsageSnapshot("grok", percent: 62)
    let work = providerUsageSnapshot("grok:work", percent: 29)
    let unified = SettingsProviderUsage(snapshots: [base, work], fromCache: false)
    let wslEnv = try JSONDecoder().decode(RemoteExecutionEnvironment.self, from: Data(#"{"kind":"wsl","distro":"Team Linux"}"#.utf8))
    XCTAssertEqual(
      RichChatProviderUsagePresentation.resolve(
        agentKind: "grok:work", agentInstanceID: nil, label: nil, usage: unified,
        runtimeVariant: "sdk", environment: wslEnv
      ).snapshot?.providerId,
      work.providerId
    )
    XCTAssertEqual(
      RichChatProviderUsagePresentation.resolve(
        agentKind: "grok:work", agentInstanceID: nil, label: nil, usage: unified,
        runtimeVariant: "acp", environment: wslEnv
      ).snapshot?.providerId,
      work.providerId
    )
    XCTAssertEqual(
      RichChatProviderUsagePresentation.resolve(
        agentKind: "grok", agentInstanceID: nil, label: nil, usage: unified
      ).snapshot?.providerId,
      base.providerId
    )

    let native = providerUsageSnapshot("grok:work@native", percent: 18)
    let wsl = providerUsageSnapshot("grok:work@wsl:Team%20Linux", percent: 42)
    let sdk = providerUsageSnapshot("cursor:work", percent: 76)
    let legacy = SettingsProviderUsage(snapshots: [native, wsl, sdk], fromCache: false)
    let cli = RichChatProviderUsagePresentation.resolve(
      agentKind: "grok:work", agentInstanceID: nil, label: nil, usage: legacy,
      runtimeVariant: "acp", environment: wslEnv)
    XCTAssertEqual(cli.snapshot?.providerId, wsl.providerId)
    let fromHistory = RichChatProviderUsagePresentation.resolve(
      agentKind: "grok:work", agentInstanceID: nil, label: nil, usage: legacy,
      runtimeVariant: "acp", providerSessionID: "sdk:old", environment: wslEnv)
    XCTAssertEqual(fromHistory.snapshot?.providerId, sdk.providerId)
    XCTAssertNil(RichChatProviderUsagePresentation.resolve(
      agentKind: "grok:work", agentInstanceID: nil, label: nil, usage: legacy).snapshot)

    let windowsEnv = RemoteExecutionEnvironment(kind: "windows", distro: "")
    let wslLocation = ProjectLocation.wsl(distro: "Team Linux", linuxPath: "/work", uncPath: "\\\\wsl$\\Team Linux\\work")
    XCTAssertEqual(
      RichChatProviderUsagePresentation.resolve(
        agentKind: "grok:work", agentInstanceID: nil, label: nil, usage: legacy,
        runtimeVariant: "acp", environment: windowsEnv, location: wslLocation
      ).snapshot?.providerId,
      native.providerId
    )
    XCTAssertEqual(
      RichChatProviderUsagePresentation.resolve(
        agentKind: "cursor", agentInstanceID: nil, label: nil, usage: unified
      ).snapshot?.providerId,
      base.providerId
    )
    XCTAssertEqual(
      RichChatProviderUsagePresentation.resolve(
        agentKind: "cursor:work", agentInstanceID: "work", label: nil, usage: legacy
      ).snapshot?.providerId,
      sdk.providerId
    )
  }

  func testPreviousProviderUsageResponseKeepsUnknownRingsAndDetailedWindows() throws {
    let value = try JSONDecoder().decode(SettingsProviderUsage.self, from: Data("{\"snapshots\":[],\"fromCache\":true}".utf8))
    XCTAssertNil(value.ringLayouts)
    let presentation = RichChatProviderUsagePresentation(providerID: "agent", label: "Agent", snapshot: providerUsageSnapshot("agent", percent: 75))
    XCTAssertEqual(presentation.rings, RichChatUsageRings(outerPercent: nil, innerPercent: nil))
    XCTAssertEqual(presentation.snapshot?.windows.first?.usedPercent, 75)
  }

  func testUsageStalenessPreservesQuotaDataAndUsesTheDesktopThreshold() {
    let presentation = RichChatProviderUsagePresentation(
      providerID: "agent", label: "Agent",
      snapshot: providerUsageSnapshot("agent", percent: 12, fetchedAt: 1_000_000)
    )
    XCTAssertFalse(presentation.isStale(at: Date(timeIntervalSince1970: 1_119.999)))
    XCTAssertTrue(presentation.isStale(at: Date(timeIntervalSince1970: 1_120)))
    XCTAssertEqual(presentation.snapshot?.windows.first?.usedPercent, 12)
    XCTAssertFalse(RichChatProviderUsagePresentation(providerID: "missing", label: "Missing", snapshot: nil).isStale())
  }

  func testCanonicalActivityCategoriesMatchTheSharedPwaFixture() throws {
    let fixture = try loadRichChatFixture("rich-activity-categories.json")
    XCTAssertEqual(fixture["version"]?.exactInt64Value, 1)
    for value in try richFixtureArray(XCTUnwrap(fixture["cases"])) {
      let row = try richFixtureObject(value)
      let rawItem = try XCTUnwrap(row["item"])
      let item = try XCTUnwrap(RichContentDecoder.decodeRuntimeItems(.array([rawItem])).first)
      XCTAssertEqual(
        RichChatActivityGroupSummary.category(for: item).rawValue,
        row["category"]?.stringValue,
        row["name"]?.stringValue ?? "activity category"
      )
    }
  }

  func testCanonicalPlanCategoryIconAndLocalizedLabels() {
    for name in ["plan_handoff", "plan_review", "EnterPlanMode", "enter_plan_mode", "ExitPlanMode", "exit_plan_mode"] {
      let item = RichRuntimeItem(
        id: "plan-\(name)",
        type: "tool_call",
        state: .completed,
        payload: .object(["name": .string(name), "kind": .string("other")]),
        streams: [:],
        parentItemID: nil
      )
      XCTAssertEqual(RichChatActivityGroupSummary.category(for: item), .plan, name)
    }
    XCTAssertEqual(RichChatIcon.Kind(category: .plan), .plan)
    XCTAssertEqual(RichChatIcon.Kind.plan.rawValue, "ChatPlan")
    XCTAssertFalse(RichChatStrings.activityCategoryCount(.plan, 1).isEmpty)
    XCTAssertFalse(RichChatStrings.activityCategoryCount(.plan, 2).isEmpty)
  }

  func testGrokUsageRingsShowTheSharedWeeklyPool() {
    for providerID in ["grok", "grok:work", "cursor", "cursor:work"] {
      let presentation = RichChatProviderUsagePresentation(
        providerID: providerID,
        label: "Grok Build",
        snapshot: providerUsageSnapshot(providerID, percent: 9),
        ringLayout: SettingsUsageRingLayout(outerWindowId: "weekly")
      )
      XCTAssertEqual(presentation.rings, RichChatUsageRings(outerPercent: 9, innerPercent: nil))
    }
  }

  func testBackgroundTaskPresentationDeduplicatesPurposeProgressAndCommand() {
    let task = RemoteBackgroundTaskIdentity(
      taskId: "task-1",
      kind: "command",
      description: "Run tests",
      startedAt: 1_700_000_000_000,
      lastProgressAt: 1_700_000_010_000,
      progress: "Run tests",
      category: "command",
      command: "pnpm test"
    )
    let presentation = RichBackgroundTaskPresentation(task: task)
    XCTAssertEqual(presentation.label, "Run tests")
    XCTAssertNil(presentation.progress, "progress equal to the purpose must not repeat")
    XCTAssertEqual(presentation.command, "pnpm test")
    XCTAssertTrue(presentation.showsCommandSection)
    XCTAssertFalse(presentation.commandIsLabel)
    XCTAssertEqual(presentation.category, .command)
    XCTAssertEqual(presentation.category.label, RichChatStrings.command)
    XCTAssertEqual(presentation.startedAtMilliseconds, 1_700_000_000_000)

    // Progress equal to the command is not genuine either; a distinct report
    // is kept exactly once.
    var duplicate = task
    duplicate.progress = "pnpm test"
    XCTAssertNil(RichBackgroundTaskPresentation(task: duplicate).progress)
    duplicate.progress = "Server ready"
    XCTAssertEqual(RichBackgroundTaskPresentation(task: duplicate).progress, "Server ready")

    // The command becomes the single label when no purpose was reported.
    let legacy = RemoteBackgroundTaskIdentity(
      taskId: "legacy",
      kind: "other",
      description: "",
      command: "tail -f log"
    )
    let legacyPresentation = RichBackgroundTaskPresentation(task: legacy)
    XCTAssertEqual(legacyPresentation.category, .other)
    XCTAssertEqual(legacyPresentation.label, "tail -f log")
    XCTAssertFalse(legacyPresentation.showsCommandSection)
    XCTAssertTrue(legacyPresentation.commandIsLabel)
    XCTAssertNil(legacyPresentation.progress)
    XCTAssertNil(legacyPresentation.startedAtMilliseconds)

    let multiline = RemoteBackgroundTaskIdentity(
      taskId: "multiline",
      kind: "command",
      description: "",
      command: "echo one\n  echo two"
    )
    XCTAssertEqual(
      RichBackgroundTaskPresentation(task: multiline).singleLineLabel, "echo one echo two")

    // An unknown/absent category falls back to the legacy kind, never a guess.
    let unknown = RemoteBackgroundTaskIdentity(
      taskId: "u",
      kind: "command",
      description: "d",
      category: "watched"
    )
    XCTAssertEqual(RichBackgroundTaskPresentation(task: unknown).category, .command)

    let elapsed = RichBackgroundTaskElapsed.text(
      startedAtMilliseconds: 1_000,
      now: Date(timeIntervalSince1970: 66)
    )
    XCTAssertFalse(elapsed.isEmpty)
  }

  func testBackgroundTaskMissingReportProvisionalErrorShowsLocalizedString() {
    let item = RichRuntimeItem(
      id: "task-row",
      type: "tool_call",
      state: .completed,
      payload: .object([
        "name": .string("Task"),
        "title": .string("Review the fixture"),
        "status": .string("error"),
        "result": .object([
          "error": .string("The task ended without a completion report.")
        ]),
      ]),
      streams: ["command_output": "launching task"],
      parentItemID: nil
    )

    // The check precedes streams and title so the provisional outcome is
    // actually visible rather than hidden by the launch text.
    XCTAssertEqual(
      RichChatPresentation.text(for: item),
      RichChatStrings.backgroundTaskReportMissing
    )
    XCTAssertEqual(
      RichChatPresentation.text(for: item),
      NSLocalizedString(
        "rich_chat_background_task_report_missing",
        tableName: nil,
        bundle: .main,
        value: "missing catalog key",
        comment: ""
      )
    )
    XCTAssertNotEqual(RichChatPresentation.text(for: item), "launching task")
    XCTAssertNotEqual(RichChatPresentation.text(for: item), "Review the fixture")
    XCTAssertEqual(
      RichChatPresentation.messageBody(for: item),
      RichChatStrings.backgroundTaskReportMissing
    )
  }

  func testBackgroundTaskUnrelatedToolErrorKeepsNormalPresentation() {
    let item = RichRuntimeItem(
      id: "task-row",
      type: "tool_call",
      state: .completed,
      payload: .object([
        "name": .string("Task"),
        "title": .string("Deploy"),
        "status": .string("error"),
        "result": .object(["error": .string("Task crashed: disk full")]),
      ]),
      streams: [:],
      parentItemID: nil
    )

    XCTAssertEqual(RichChatPresentation.text(for: item), "Deploy")
    XCTAssertNotEqual(
      RichChatPresentation.text(for: item),
      RichChatStrings.backgroundTaskReportMissing
    )
  }

  func testBackgroundTaskLateCompletionWithNullResultClearsProvisionalReport() {
    var item = RichRuntimeItem(
      id: "task-row",
      type: "tool_call",
      state: .completed,
      payload: .object([
        "name": .string("Task"),
        "title": .string("Review the fixture"),
        "status": .string("error"),
        "result": .object([
          "error": .string("The task ended without a completion report.")
        ]),
      ]),
      streams: ["command_output": "launching task"],
      parentItemID: nil
    )
    XCTAssertEqual(
      RichChatPresentation.text(for: item),
      RichChatStrings.backgroundTaskReportMissing
    )

    // A late terminal notification rewrites the same row with no provisional
    // result; the normal stream/title projection must return.
    item.payload = .object([
      "name": .string("Task"),
      "title": .string("Review the fixture"),
      "status": .string("success"),
      "result": .null,
    ])
    XCTAssertEqual(RichChatPresentation.text(for: item), "launching task")
    XCTAssertEqual(RichChatPresentation.messageBody(for: item), "launching task")
    XCTAssertNotEqual(
      RichChatPresentation.text(for: item),
      RichChatStrings.backgroundTaskReportMissing
    )
  }

  func testBackgroundTaskElapsedClampsAdversarialTimestamps() {
    let now = Date(timeIntervalSince1970: 1_000)
    let zero = RichBackgroundTaskElapsed.text(startedAtMilliseconds: 1_000_000, now: now)
    let future = RichBackgroundTaskElapsed.text(startedAtMilliseconds: 1e300, now: now)
    XCTAssertEqual(future, zero, "A huge future timestamp must display as zero age")
    XCTAssertFalse(future.isEmpty)
    // A huge past timestamp must not trap in the Double-to-Int conversion.
    XCTAssertFalse(
      RichBackgroundTaskElapsed.text(startedAtMilliseconds: -1e300, now: now).isEmpty
    )
  }

  func testCompactElapsedUsesLocalizedNarrowUnitsAndSafeTimestampClamping() {
    let now = Date(timeIntervalSince1970: 1_000)
    let locale = Locale(identifier: "en_US")
    XCTAssertEqual(RichBackgroundTaskElapsed.compactText(startedAtMilliseconds: 710_000, now: now, locale: locale), "4m 50s")
    XCTAssertEqual(RichBackgroundTaskElapsed.compactText(startedAtMilliseconds: 1e300, now: now, locale: locale), "0s")
    XCTAssertFalse(RichBackgroundTaskElapsed.compactText(startedAtMilliseconds: -1e300, now: now, locale: locale).isEmpty)
  }

  private func providerUsageSnapshot(
    _ providerID: String,
    percent: Double,
    fetchedAt: Int64 = 0
  ) -> SettingsUsageSnapshot {
    SettingsUsageSnapshot(
      providerId: providerID,
      status: .ok,
      windows: [
        SettingsUsageWindow(
          id: "weekly",
          label: "Weekly",
          usedPercent: percent,
          used: nil,
          limit: nil,
          unit: nil,
          currency: nil,
          resetsAt: nil
        )
      ],
      fetchedAt: fetchedAt,
      authenticatedAs: nil,
      plan: nil,
      error: nil,
      rateLimitedUntil: nil,
      cost: nil,
      credits: nil,
      tokens: nil
    )
  }

  private func handoffAgent(
    kind: String,
    installed: Bool,
    model: String,
    modes: [String]? = nil
  ) throws -> AgentStatusRecord {
    var capabilities: [String: JSONValue] = [
      "models": .array([
        .object(["id": .string(model), "label": .string(model)])
      ])
    ]
    if let modes { capabilities["presentationModes"] = .array(modes.map(JSONValue.string)) }
    return try AgentStatusRecord(
      wire: .object([
        "kind": .string(kind),
        "label": .string(kind.capitalized),
        "installed": .bool(installed),
        "authState": .string("authenticated"),
        "capabilities": .object(capabilities),
      ]))
  }
  func testSettledForegroundKeepsStopOnlyForAuthoritativeLiveWork() {
    let subagent = RichDelegatedAgentPresentation(
      id: "agent", kind: .subagent, title: "Review the change", stepCount: 0
    )
    let workflow = RichDelegatedAgentPresentation(
      id: "workflow", kind: .workflow, title: "Release", stepCount: 0
    )
    XCTAssertTrue(
      RichChatPresentation.canInterruptSettledWork(
        status: "idle", liveDelegatedAgents: [subagent], hasLiveWorkflow: false,
        backgroundTaskCount: 0
      )
    )
    XCTAssertTrue(
      RichChatPresentation.canInterruptSettledWork(
        status: "finished", liveDelegatedAgents: [], hasLiveWorkflow: true,
        backgroundTaskCount: 0
      )
    )
    XCTAssertTrue(
      RichChatPresentation.canInterruptSettledWork(
        status: "idle", liveDelegatedAgents: [], hasLiveWorkflow: false,
        backgroundTaskCount: 1
      )
    )
    XCTAssertFalse(
      RichChatPresentation.canInterruptSettledWork(
        status: "idle", liveDelegatedAgents: [], hasLiveWorkflow: false,
        backgroundTaskCount: 0
      )
    )
    // A workflow launch tool can remain marked running after its manifest
    // ended, so only the session tracker can prove it live.
    XCTAssertFalse(
      RichChatPresentation.canInterruptSettledWork(
        status: "idle", liveDelegatedAgents: [workflow], hasLiveWorkflow: false,
        backgroundTaskCount: 0
      )
    )
    for status in ["working", "inactive", "error", "launching", "needs_reply"] {
      XCTAssertFalse(
        RichChatPresentation.canInterruptSettledWork(
          status: status, liveDelegatedAgents: [subagent], hasLiveWorkflow: true,
          backgroundTaskCount: 1
        ),
        status
      )
    }
  }
}

@MainActor
final class RichChatRequestFormTests: XCTestCase {
  func testAgentQuestionRequiresEveryAnswerAndKeepsChoiceIdentifiers() throws {
    let request = try question("""
      {"userInputForm":{"questions":[
        {"id":"color","question":"Choose a color","options":[{"optionId":"green","label":"Green"}]},
        {"id":"caption","question":"Caption"}
      ]}}
      """)
    let form = try XCTUnwrap(RichChatRequestForm(request: request))
    XCTAssertEqual(form.fields.map(\.id), ["color", "caption"])
    XCTAssertNil(form.submit(["color": .string("green"), "caption": .string("   ")]))
    XCTAssertEqual(form.submit(["color": .string("green"), "caption": .string("Gallery draft")]),
      .object(["answers": .object(["color": .string("green"), "caption": .string("Gallery draft")])]))
    XCTAssertEqual(form.cancelResponse, .object(["action": .string("cancel")]))
  }

  func testLegacyPendingQuestionKeepsArrayEnvelopeAndSecureInput() throws {
    let formRequest = try question("""
      {"codexUserInput":{"questions":[{"id":"secret","question":"Code","isSecret":true}]}}
      """)
    let form = try XCTUnwrap(RichChatRequestForm(request: formRequest))
    XCTAssertTrue(form.fields[0].secret)
    XCTAssertEqual(form.submit(["secret": .string("test-only")]),
      .object(["answers": .object(["secret": .object(["answers": .array([.string("test-only")])])])]))
  }

  func testCustomMultiAnswerUsesTheCanonicalScalarShape() throws {
    let formRequest = try question("""
      {"userInputForm":{"questions":[
        {"id":"kit","question":"Choose components","multiSelect":true,"options":[{"label":"Motor"}]}
      ]}}
      """)
    let form = try XCTUnwrap(RichChatRequestForm(request: formRequest))
    let draft = RichChatRequestFormDraft(request: formRequest, form: form)
    let field = try XCTUnwrap(form.fields.first)
    draft.choose("Motor", in: field)
    XCTAssertEqual(draft.response, .object(["answers": .object(["kit": .array([.string("Motor")])])]))
    draft.editCustom("  My kit  ", in: field)
    XCTAssertEqual(draft.response, .object(["answers": .object(["kit": .string("My kit")])]))
  }

  func testElicitationValidatesOnlyVisibleFieldsAndPreservesMetadata() throws {
    let formRequest = try question("""
      {"structuredElicitation":{
        "mode":"form","sourceText":"Fixture MCP","message":"Preferences","_meta":null,
        "requestedSchema":{"type":"object","required":["mode","limit","accepted"],"properties":{
          "mode":{"type":"string","enum":["brief","detailed"]},
          "limit":{"type":"integer","minimum":1,"maximum":3,"visibleWhen":[{"field":"mode","equals":"detailed"}]},
          "accepted":{"type":"boolean","default":false},
          "items":{"type":"array","items":{"oneOf":[{"const":"a","title":"Option A"}]},"minItems":1}
        }}
      }}
      """)
    let form = try XCTUnwrap(RichChatRequestForm(request: formRequest))
    let draft = RichChatRequestFormDraft(request: formRequest, form: form)
    let limit = try XCTUnwrap(form.fields.first { $0.id == "limit" })
    draft.values["mode"] = .string("detailed")
    XCTAssertNil(draft.response)
    draft.editNumber("2x", in: limit)
    XCTAssertNil(draft.response)
    draft.values["limit"] = .number(4)
    XCTAssertNil(draft.response)
    draft.values["limit"] = .number(2)
    draft.values["items"] = .array([.string("a")])
    XCTAssertEqual(draft.response, .object([
      "action": .string("accept"),
      "content": .object(["mode": .string("detailed"), "limit": .number(2),
        "accepted": .bool(false), "items": .array([.string("a")])]),
      "_meta": .null,
    ]))
    draft.values["mode"] = .string("brief")
    XCTAssertNil(draft.response?.objectValue?["content"]?.objectValue?["limit"])
    XCTAssertEqual(form.cancelResponse, .object(["action": .string("decline")]))
  }

  func testURLRequestRequiresAWebLinkAndOffersExplicitDecline() throws {
    let allowed = try question("""
      {"mcpElicitation":{"mode":"url","message":"Open the connector","serverName":"Fixture",
        "url":"https://example.com/authorize","elicitationId":"one"}}
      """)
    let form = try XCTUnwrap(RichChatRequestForm(request: allowed))
    XCTAssertEqual(form.links.first?.url.host, "example.com")
    XCTAssertEqual(form.links.first?.description, "example.com")
    XCTAssertEqual(form.links.first?.title, RichChatStrings.openRequiredURL)
    XCTAssertNil(form.submit([:]))
    XCTAssertEqual(form.cancelResponse, .object(["action": .string("decline")]))
    let malformed = try question("""
      {"mcpElicitation":{"mode":"url","message":"Open","serverName":"Fixture","url":"file:///tmp/path"}}
      """)
    XCTAssertTrue(RichChatRequestForm.recognizesPayload(malformed))
    XCTAssertNil(RichChatRequestForm(request: malformed))
    let missingID = try question("""
      {"mcpElicitation":{"mode":"url","message":"Open","serverName":"Fixture","url":"https://example.com/authorize"}}
      """)
    XCTAssertNil(RichChatRequestForm(request: missingID))
  }

  private func question(_ json: String) throws -> RichOpenRequest {
    RichOpenRequest(
      requestID: .text("form"), threadID: "thread", type: .toolUserInput,
      payload: .init(summary: "Input requested", details: try RichJSON.decode(Data(json.utf8)),
        options: nil, multiSelect: nil),
      receivedAtMilliseconds: 0
    )
  }
}
