import XCTest

@testable import App

/// The thread-row Git surface consumes only authoritative cached summaries and
/// renders nothing when none exists.
final class GitSummaryPresentationTests: XCTestCase {
  private func fixtureSummaries() throws -> [String: GitThreadSummary] {
    let root = try remoteFixtureObject("replayable-state-events.json")
    for entry in try fixtureArray(root["events"]) {
      let object = try fixtureObject(entry)
      guard try fixtureString(object["id"]) == "remote-git-summaries" else { continue }
      let event = try fixtureObject(object["event"])
      return try GitThreadSummary.map(wire: try XCTUnwrap(event["summaries"]))
    }
    throw CocoaError(.fileNoSuchFile)
  }

  func testRepositoryThreadShowsBranchChangesDivergenceAndPullRequest() throws {
    let summaries = try fixtureSummaries()
    let presentation = ThreadGitSummaryPresentation(summary: summaries["thread-gui-1"])
    XCTAssertFalse(presentation.isEmpty)
    XCTAssertEqual(presentation.branch, GitSummaryStrings.branch("feature/native-parity"))
    XCTAssertEqual(
      presentation.changes, GitSummaryStrings.changes(insertions: 42, deletions: 7)
    )
    XCTAssertEqual(presentation.divergence, GitSummaryStrings.divergence(ahead: 2, behind: 1))
    XCTAssertEqual(presentation.pullRequestLabel, GitSummaryStrings.pullRequest(314))
    XCTAssertEqual(presentation.pullRequestState, .open)
  }

  func testNonRepositoryThreadRendersNothing() throws {
    let summaries = try fixtureSummaries()
    let presentation = ThreadGitSummaryPresentation(summary: summaries["thread-terminal-1"])
    XCTAssertTrue(presentation.isEmpty)
    XCTAssertNil(presentation.branch)
    XCTAssertNil(presentation.pullRequestLabel)
  }

  func testMissingSummaryRendersNothingRatherThanAPlaceholder() {
    let presentation = ThreadGitSummaryPresentation(summary: nil)
    XCTAssertTrue(presentation.isEmpty)
  }

  func testCleanRepositorySuppressesChangeAndDivergenceRows() throws {
    let summary = try GitThreadSummary(
      wire: .object([
        "isRepo": .bool(true), "branch": .string("main"), "totalInsertions": .number(0),
        "totalDeletions": .number(0), "ahead": .number(0), "behind": .number(0), "pr": .null,
      ])
    )
    let presentation = ThreadGitSummaryPresentation(summary: summary)
    XCTAssertEqual(presentation.branch, GitSummaryStrings.branch("main"))
    XCTAssertNil(presentation.changes)
    XCTAssertNil(presentation.divergence)
    XCTAssertNil(presentation.pullRequestLabel)
    XCTAssertFalse(presentation.isEmpty)
  }

  func testEveryPullRequestStateHasALocalizedLabel() {
    for state in GitThreadSummary.PullRequest.State.allCases {
      let label = GitSummaryStrings.state(state)
      XCTAssertFalse(label.isEmpty)
      XCTAssertFalse(
        label.hasPrefix("workspace.git."), "\(state) is missing a String Catalog entry"
      )
    }
  }

  func testStringCatalogCarriesEveryNewKeyInEveryLocale() throws {
    let catalog = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("App/Resources/ProjectWorkspace.xcstrings")
    let root = try JSONDecoding.decode(JSONValue.self, from: try Data(contentsOf: catalog))
    let strings = try fixtureObject(root["strings"])
    let reference = try XCTUnwrap(strings["workspace.git.branch"]?["localizations"]?.objectValue)
    let locales = Set(reference.keys)
    XCTAssertTrue(locales.count >= 13, "expected the full locale set, found \(locales.count)")
    for key in [
      "workspace.git.pr.format", "workspace.git.pr.state.open",
      "workspace.git.pr.state.draft", "workspace.git.pr.state.merged",
      "workspace.git.pr.state.closed", "workspace.git.remoteFetchProblem.accessibility",
    ] {
      let entry = try XCTUnwrap(strings[key]?["localizations"]?.objectValue, key)
      XCTAssertEqual(Set(entry.keys), locales, key)
      for (locale, value) in entry {
        let unit = try XCTUnwrap(value["stringUnit"]?.objectValue, "\(key)/\(locale)")
        XCTAssertEqual(unit["state"]?.stringValue, "translated", "\(key)/\(locale)")
        XCTAssertFalse(
          (unit["value"]?.stringValue ?? "").isEmpty, "\(key)/\(locale) is untranslated"
        )
      }
    }
  }

  // MARK: Remote fetch problem

  private func statusJSON(problem: String? = nil, ahead: Int = 2, behind: Int = 1) -> Data {
    let extra = problem.map { ",\"remoteFetchProblem\":\($0)" } ?? ""
    return Data(
      """
      {"isRepo":true,"branch":"main","tracking":"origin/main","hasRemote":true,\
      "remoteInfo":null,"ahead":\(ahead),"behind":\(behind),"staged":[],"unstaged":[],\
      "totalInsertions":0,"totalDeletions":0\(extra)}
      """.utf8
    )
  }

  func testStatusDecodesRemoteFetchProblemAndOldHostsDecodeNil() throws {
    let old = try JSONDecoder().decode(ProjectGitStatus.self, from: statusJSON())
    XCTAssertNil(old.remoteFetchProblem)
    XCTAssertNil(GitThreadSummary(status: old).remoteFetchProblem)

    let problem =
      #"{"remote":"origin","message":"fatal: unable to access","failedAt":"2026-12-06T10:00:00.000Z"}"#
    let status = try JSONDecoder().decode(
      ProjectGitStatus.self, from: statusJSON(problem: problem)
    )
    XCTAssertEqual(
      status.remoteFetchProblem,
      ProjectGitRemoteFetchProblem(
        remote: "origin", message: "fatal: unable to access",
        failedAt: "2026-12-06T10:00:00.000Z"
      )
    )
    XCTAssertEqual(GitThreadSummary(status: status).remoteFetchProblem, status.remoteFetchProblem)
  }

  func testWireSummaryDecodesRemoteFetchProblemWhenPresentAndNilWhenAbsent() throws {
    func wire(_ extra: String) throws -> GitThreadSummary {
      let json = Data(
        """
        {"isRepo":true,"branch":"main","totalInsertions":3,"totalDeletions":1,\
        "ahead":2,"behind":0,"pr":null\(extra)}
        """.utf8
      )
      return try GitThreadSummary(wire: JSONDecoder().decode(JSONValue.self, from: json))
    }
    XCTAssertNil(try wire("").remoteFetchProblem)

    let withProblem = try wire(
      #","remoteFetchProblem":{"remote":"origin","message":"fatal: unable to access","failedAt":"2026-12-06T10:00:00.000Z"}"#
    )
    XCTAssertEqual(
      withProblem.remoteFetchProblem,
      ProjectGitRemoteFetchProblem(
        remote: "origin", message: "fatal: unable to access",
        failedAt: "2026-12-06T10:00:00.000Z"
      )
    )
    XCTAssertThrowsError(try wire(#","remoteFetchProblem":{"remote":"origin"}"#))
  }

  func testFetchProblemIsHiddenWhenAheadAndBehindAreBothZero() {
    let problem = ProjectGitRemoteFetchProblem(remote: "origin", message: "boom", failedAt: "t")
    XCTAssertNil(ProjectGitRemoteFetchProblem.visible(problem, ahead: 0, behind: 0))
    XCTAssertEqual(ProjectGitRemoteFetchProblem.visible(problem, ahead: 1, behind: 0), problem)
    XCTAssertEqual(ProjectGitRemoteFetchProblem.visible(problem, ahead: 0, behind: 3), problem)
    XCTAssertNil(ProjectGitRemoteFetchProblem.visible(nil, ahead: 2, behind: 2))
  }

  func testFetchProblemLabelNamesTheRemoteAndMessageIsCapped() {
    let long = String(repeating: "x", count: 500)
    let problem = ProjectGitRemoteFetchProblem(remote: "upstream", message: long, failedAt: "t")
    XCTAssertTrue(problem.accessibilityLabel.contains("upstream"))
    XCTAssertFalse(problem.accessibilityLabel.hasPrefix("workspace.git."))
    XCTAssertEqual(problem.displayMessage.count, ProjectGitRemoteFetchProblem.maximumMessageLength)
    XCTAssertTrue(problem.displayMessage.hasSuffix("…"))
    let short = ProjectGitRemoteFetchProblem(remote: "o", message: " short \n", failedAt: "t")
    XCTAssertEqual(short.displayMessage, "short")
  }

  private func status(
    ahead: Int, behind: Int, hasRemote: Bool = true, withProblem: Bool = true
  ) throws -> ProjectGitStatus {
    let problem =
      #"{"remote":"origin","message":"fatal: unable to access","failedAt":"2026-12-06T10:00:00.000Z"}"#
    var status = try JSONDecoder().decode(
      ProjectGitStatus.self,
      from: statusJSON(problem: withProblem ? problem : nil, ahead: ahead, behind: behind)
    )
    if !hasRemote {
      var object = try XCTUnwrap(
        JSONSerialization.jsonObject(with: JSONEncoder().encode(status)) as? [String: Any]
      )
      object["hasRemote"] = false
      status = try JSONDecoder().decode(
        ProjectGitStatus.self, from: JSONSerialization.data(withJSONObject: object)
      )
    }
    return status
  }

  func testDetailSurfaceShowsFetchProblemEvenWithZeroCounts() throws {
    let zero = try XCTUnwrap(ProjectGitRemoteFetchProblem.detail(for: status(ahead: 0, behind: 0)))
    XCTAssertTrue(zero.replacesCounts)
    XCTAssertEqual(zero.problem.remote, "origin")
    XCTAssertTrue(zero.problem.accessibilityLabel.contains("origin"))

    let counted = try XCTUnwrap(
      ProjectGitRemoteFetchProblem.detail(for: status(ahead: 2, behind: 0))
    )
    XCTAssertFalse(counted.replacesCounts)
  }

  func testDetailSurfaceHidesFetchProblemWithoutProblemOrRemote() throws {
    XCTAssertNil(ProjectGitRemoteFetchProblem.detail(for: try status(ahead: 1, behind: 1, withProblem: false)))
    XCTAssertNil(ProjectGitRemoteFetchProblem.detail(for: try status(ahead: 0, behind: 0, hasRemote: false)))
  }

  func testThreadBarStillHidesFetchProblemAtZeroCounts() throws {
    let zero = try status(ahead: 0, behind: 0)
    let summary = GitThreadSummary(status: zero)
    XCTAssertNotNil(summary.remoteFetchProblem)
    XCTAssertNil(
      ProjectGitRemoteFetchProblem.visible(
        summary.remoteFetchProblem, ahead: summary.ahead, behind: summary.behind
      )
    )
  }

  func testBadgePresentationCarriesFetchProblemLabelOnlyBesideACount() throws {
    let counted = ThreadGitSummaryPresentation(summary: GitThreadSummary(status: try status(ahead: 2, behind: 0)))
    XCTAssertNotNil(counted.divergence)
    XCTAssertEqual(
      counted.fetchProblemLabel,
      ProjectWorkspaceStrings.remoteFetchProblem(remote: "origin")
    )
    XCTAssertTrue(try XCTUnwrap(counted.fetchProblemLabel).contains("origin"))

    let zero = ThreadGitSummaryPresentation(summary: GitThreadSummary(status: try status(ahead: 0, behind: 0)))
    XCTAssertNil(zero.divergence)
    XCTAssertNil(zero.fetchProblemLabel)

    let healthy = ThreadGitSummaryPresentation(
      summary: GitThreadSummary(status: try status(ahead: 2, behind: 1, withProblem: false))
    )
    XCTAssertNil(healthy.fetchProblemLabel)
    XCTAssertNil(ThreadGitSummaryPresentation(summary: nil).fetchProblemLabel)
  }
}
