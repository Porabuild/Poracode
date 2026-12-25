import XCTest
@testable import App

/// Regression coverage for assistant file-card markdown parsing.
final class RichChatMarkdownFileCardTests: XCTestCase {

  func testStandaloneArtifactLinkParsesAsCard() {
    let blocks = RichChatMarkdownParser.parse("[release](out/release.zip)")
    XCTAssertEqual(1, blocks.count)
    guard case .fileCard(let ref) = blocks.first else {
      XCTFail("expected fileCard, got \(String(describing: blocks.first))")
      return
    }
    XCTAssertEqual("out/release.zip", ref.path)
  }

  func testArtifactOnlyUnorderedListPromotesToCardList() {
    let blocks = RichChatMarkdownParser.parse(
      "- [a](out/a.zip)\n- [b](docs/report.pdf)")
    XCTAssertEqual(1, blocks.count)
    guard case .fileCardList(let refs) = blocks.first else {
      XCTFail("expected fileCardList")
      return
    }
    XCTAssertEqual(2, refs.count)
    XCTAssertEqual("out/a.zip", refs[0].path)
    XCTAssertEqual("docs/report.pdf", refs[1].path)
  }

  func testMixedListKeepsMarkersAndRows() {
    let blocks = RichChatMarkdownParser.parse(
      "- plain bullet\n- [zip](out/a.zip)")
    XCTAssertEqual(1, blocks.count)
    guard case .unorderedList(let items) = blocks.first else {
      XCTFail("expected mixed list")
      return
    }
    XCTAssertEqual(2, items.count)
  }

  func testOrderedAndPlainListsUnchanged() {
    let ordered = RichChatMarkdownParser.parse("1. [zip](out/a.zip)")
    XCTAssertFalse(ordered.contains { if case .fileCard = $0 { true } else { false } })
    let bullets = RichChatMarkdownParser.parse("- alpha\n- beta")
    XCTAssertFalse(bullets.contains { if case .fileCardList = $0 { true } else { false } })
  }

  func testIndentedListRowsRemainCodeNotCards() {
    // 4-space-indented list lines are code, never promoted to cards.
    let blocks = RichChatMarkdownParser.parse("    - [zip](out/a.zip)\n    - [pdf](docs/b.pdf)")
    XCTAssertFalse(blocks.contains {
      if case .fileCardList = $0 { true } else { false }
    })
    XCTAssertFalse(blocks.contains {
      if case .fileCard = $0 { true } else { false }
    })
    guard case .code = blocks.first else {
      XCTFail("expected code block for indented list")
      return
    }
  }

  func testFencedCodeAndIndentedLinkAreNotCards() {
    let fenced = RichChatMarkdownParser.parse("```\n[x](out/a.zip)\n```")
    XCTAssertFalse(fenced.contains { if case .fileCard = $0 { true } else { false } })
    let indented = RichChatMarkdownParser.parse("    [x](out/a.zip)")
    XCTAssertFalse(indented.contains { if case .fileCard = $0 { true } else { false } })
  }

  func testDestinationDecodesExactlyOnce() {
    // %2520 must survive one decode as the literal %20 — never a space.
    let blocks = RichChatMarkdownParser.parse("[a](out/a%2520b.zip)")
    guard case .fileCard(let ref) = blocks.first else {
      XCTFail("expected fileCard")
      return
    }
    XCTAssertEqual("out/a%20b.zip", ref.path)
  }

  func testLongerAndTildeFencesKeepCopyableCodeSeparateFromProse() {
    let source = [
      "Intro",
      "  ````swift option",
      "    let result = \"café\"",
      "  ```",
      "  ````",
      "~~~",
      "  second marker",
      "~~~",
      "Done",
    ].joined(separator: "\r\n")
    XCTAssertEqual(RichChatMarkdownParser.parse(source), [
      .paragraph("Intro"),
      .code(language: "swift", source: "  let result = \"café\"\n```"),
      .code(language: nil, source: "  second marker"),
      .paragraph("Done"),
    ])
  }

  func testSyntaxHighlightingAndMarkdownCachesPreserveSchemeIsolation() {
    let sample = "let count = 42\n// comment"
    let light = RichChatSyntaxHighlighter.attributed(source: sample, language: "swift", colorScheme: .light)
    let dark = RichChatSyntaxHighlighter.attributed(source: sample, language: "swift", colorScheme: .dark)
    XCTAssertEqual(String(light.characters), sample)
    XCTAssertEqual(String(dark.characters), sample)
    XCTAssertNotEqual(light, dark)
    XCTAssertEqual(
      light,
      RichChatSyntaxHighlighter.attributed(source: sample, language: "swift", colorScheme: .light)
    )

    let mdTokens = RichChatSyntaxHighlighter.tokens(source: "# Title\n**bold** `code`", language: "md")
    XCTAssertTrue(mdTokens.contains { $0.kind == .markup })

    // Verify filename-annotated fences cannot collide with plain language keys.
    let annotatedA = RichChatSyntaxHighlighter.attributed(
      source: "main.swift:foo()", language: "swift", colorScheme: .light)
    let annotatedB = RichChatSyntaxHighlighter.attributed(
      source: "foo()", language: "swift:main.swift", colorScheme: .light)
    XCTAssertEqual(String(annotatedA.characters), "main.swift:foo()")
    XCTAssertEqual(String(annotatedB.characters), "foo()")
    XCTAssertNotEqual(annotatedA, annotatedB)
  }

  @MainActor
  func testTerminalInputDraftCachePreservesDraftAcrossHydrationAndBackgrounding() {
    let cache = RichTerminalInputDraftCache()
    cache.set("git status", for: "term-1", generation: nil)
    XCTAssertFalse(cache.handleGenerationChange(for: "term-1", previous: nil, current: "gen-1"))
    XCTAssertEqual(cache.draft(for: "term-1"), "git status")

    // Backgrounding (gen-1 -> nil) and foregrounding (nil -> gen-1) retain the draft.
    XCTAssertFalse(cache.handleGenerationChange(for: "term-1", previous: "gen-1", current: nil))
    XCTAssertFalse(cache.handleGenerationChange(for: "term-1", previous: nil, current: "gen-1"))
    XCTAssertEqual(cache.draft(for: "term-1"), "git status")

    // Replacing PTY generation (gen-1 -> gen-2) clears the draft.
    XCTAssertTrue(cache.handleGenerationChange(for: "term-1", previous: "gen-1", current: "gen-2"))
    XCTAssertEqual(cache.draft(for: "term-1"), "")

    // LRU cap (>64) never evicts the most recently written terminal draft.
    for i in 0..<70 {
      cache.set("cmd-\(i)", for: "term-\(i)", generation: "gen")
    }
    XCTAssertEqual(cache.draft(for: "term-69"), "cmd-69")
    XCTAssertEqual(cache.draft(for: "term-0"), "")
  }
}
