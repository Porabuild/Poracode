import Foundation
import XCTest

@testable import App

final class PullRequestReviewTests: XCTestCase {
  @MainActor
  func testGuideRetainsPositionAcrossReentryAndResetsForANewGuideOrAccount() throws {
    let lease = GitHubOperationsSamples.lease
    let first = ForgeReviewTarget(lease: lease, source: try document(#"{"account":{"login":"first"}}"#), number: 12)
    let second = ForgeReviewTarget(lease: lease, source: try document(#"{"account":{"login":"second"}}"#), number: 12)
    let draft = PullRequestGuideDraft()
    draft.synchronize(target: first, fingerprint: "current")
    draft.instructions = "Preserve the review notes"
    draft.move(by: 1, count: 2)
    draft.synchronize(target: first, fingerprint: nil)
    draft.synchronize(target: first, fingerprint: "current")
    XCTAssertEqual(draft.index(for: 2), 1)
    XCTAssertEqual(draft.instructions, "Preserve the review notes")

    draft.synchronize(target: first, fingerprint: "new")
    XCTAssertEqual(draft.index(for: 2), 0)
    XCTAssertEqual(draft.instructions, "Preserve the review notes")
    draft.move(by: 1, count: 2)
    draft.synchronize(target: second, fingerprint: "new")
    XCTAssertEqual(draft.index(for: 2), 0)
    XCTAssertTrue(draft.instructions.isEmpty)
  }

  func testProjectsTypedReviewDetailsFilesAndConversation() throws {
    let details = try document(
      """
      {
        "details": {
          "number": 42,
          "title": "Ship native review",
          "body": "Review inside the app.",
          "author": { "login": "octocat" },
          "baseBranch": "main",
          "headBranch": "native-review",
          "additions": 14,
          "deletions": 3,
          "changedFiles": 2,
          "commits": [{
            "oid": "abcdef123456",
            "abbreviatedOid": "abcdef1",
            "messageHeadline": "Add review page",
            "authoredDate": "2026-08-22T00:00:00Z"
          }],
          "comments": [],
          "reviews": [],
          "checks": [{
            "name": "tests",
            "state": "COMPLETED",
            "conclusion": "success"
          }]
        }
      }
      """
    )
    let files = try document(
      """
      { "files": [{ "path": "Sources/Review.swift", "additions": 14, "deletions": 3 }] }
      """
    )
    let conversation = try document(
      """
      {
        "comments": [{
          "id": "comment-1",
          "author": { "login": "reviewer" },
          "body": "Looks good.",
          "createdAt": "2026-08-22T01:00:00Z"
        }],
        "threads": []
      }
      """
    )

    let projected = try XCTUnwrap(PullRequestReviewProjection.details(details))
    XCTAssertEqual(projected.number, 42)
    // Older hosts supply review content but no action state.
    XCTAssertNil(GitHubResultProjection.reviewSummary(details, number: projected.number))
    XCTAssertEqual(projected.author?.login, "octocat")
    XCTAssertEqual(projected.commits.map(\.abbreviatedOID), ["abcdef1"])
    XCTAssertEqual(projected.checks.map(\.name), ["tests"])
    XCTAssertEqual(PullRequestReviewProjection.files(files).map(\.path), ["Sources/Review.swift"])
    XCTAssertEqual(
      PullRequestReviewProjection.conversation(conversation).comments.map(\.body),
      ["Looks good."]
    )
  }

  func testUnifiedDiffSelectsTheRequestedFileChunk() {
    let diff = """
      diff --git a/one.swift b/one.swift
      --- a/one.swift
      +++ b/one.swift
      +one
      diff --git a/two.swift b/two.swift
      --- a/two.swift
      +++ b/two.swift
      +two
      """

    let selected = PullRequestUnifiedDiff.chunk(for: "two.swift", in: diff)

    XCTAssertTrue(selected.contains("+two"))
    XCTAssertFalse(selected.contains("+one"))
  }

  func testNativePullRequestSearchMatchesTheSameVisibleFieldsAsCompactPWA() {
    let project = RemoteProject(
      id: "project-1",
      name: "Poracode",
      location: .posix(path: "/work/poracode"),
      createdAt: "2026-08-22T00:00:00Z"
    )
    let entry = PullRequestsEntry(
      project: project,
      summary: GitHubPullRequestSummary(
        number: 42,
        title: "Native pull request review",
        state: "open",
        isDraft: false,
        url: "https://github.com/example/poracode/pull/42",
        baseBranch: "main",
        updatedAt: "2026-08-22T00:00:00Z",
        viewerDidAuthor: true,
        headBranch: "native-review",
        authorLogin: "octocat",
        repository: "example/poracode",
        additions: 14,
        deletions: 3,
        reviewRequested: false
      ),
      viewerLogin: "octocat"
    )

    for query in ["pull request", "example/poracode", "octocat", "Poracode", "42"] {
      XCTAssertTrue(PullRequestsPresentation.matches(entry, query: query), query)
    }
    XCTAssertFalse(PullRequestsPresentation.matches(entry, query: "unrelated"))

    let older = PullRequestsEntry(
      project: project,
      summary: GitHubPullRequestSummary(
        number: 10,
        title: "Older",
        state: "open",
        isDraft: false,
        createdAt: "2026-08-01T00:00:00Z",
        updatedAt: "2026-08-25T00:00:00Z",
        commentCount: 9
      ),
      viewerLogin: "octocat"
    )
    let newer = PullRequestsEntry(
      project: project,
      summary: GitHubPullRequestSummary(
        number: 20,
        title: "Newer",
        state: "open",
        isDraft: false,
        createdAt: "2026-08-20T00:00:00Z",
        updatedAt: "2026-08-21T00:00:00Z",
        commentCount: 2
      ),
      viewerLogin: "octocat"
    )
    XCTAssertEqual(PullRequestsPresentation.sorted([older, newer], by: .newest).map(\.summary.number), [20, 10])
    XCTAssertEqual(PullRequestsPresentation.sorted([older, newer], by: .oldest).map(\.summary.number), [10, 20])
    XCTAssertEqual(PullRequestsPresentation.sorted([older, newer], by: .recentlyUpdated).map(\.summary.number), [10, 20])
    XCTAssertEqual(PullRequestsPresentation.sorted([older, newer], by: .mostCommented).map(\.summary.number), [10, 20])
  }

  func testPullRequestRowsPushNativeReviewAndKeepSafariSecondary() throws {
    let list = try source("App/Features/PullRequests/PullRequestsPageView.swift")
    XCTAssertTrue(list.contains("NavigationLink"))
    XCTAssertTrue(list.contains("entryPoint: .pullRequest"))
    XCTAssertTrue(list.contains("PullRequestsStrings.openExternally"))
    XCTAssertTrue(list.contains("ToolbarItemGroup(placement: .bottomBar)"))
    XCTAssertTrue(list.contains("Menu {"))
    XCTAssertTrue(list.contains("native-e2e.pull-requests.filter"))
    XCTAssertTrue(list.contains("native-e2e.pull-requests.refresh"))
    XCTAssertFalse(list.contains("ToolbarItemGroup(placement: .topBarTrailing)"))

    let review = try source("App/Features/PullRequests/PullRequestReviewPageView.swift")
      + "\n"
      + source("App/Features/PullRequests/PullRequestReviewPageActions.swift")
    for token in [
      "ghGetPrDetails", "ghGetPrFiles", "ghGetPrDiff", "ghGetPrReviewComments",
      "ghSubmitPrReview", "ghPostPrComment", "ghMergePr", "ghUpdatePrBranch",
      "Button(PullRequestsStrings.refresh",
    ] {
      XCTAssertTrue(review.contains(token), token)
    }
  }

  func testLinkedReviewWaitsForItsOwnStateBeforeOfferingActions() throws {
    let route = PullRequestReviewRoute(
      number: 42, url: nil, location: .posix(path: "/repo", remoteServerId: nil))
    XCTAssertNil(route.state)
    for state in ["closed", "merged", "draft"] {
      let response = try document(
        """
        {"pr":{"number":42,"title":"Fix","state":"\(state)","isDraft":\(state == "draft")}}
        """)
      let summary = try XCTUnwrap(GitHubResultProjection.reviewSummary(response, number: route.number))
      XCTAssertEqual(summary.state, state)
      XCTAssertEqual(summary.isDraft, state == "draft")
      XCTAssertNil(GitHubResultProjection.reviewSummary(response, number: 43))
    }
    XCTAssertNil(GitHubResultProjection.reviewSummary(try document("{}"), number: route.number))
  }

  func testChatPullRequestLinksOnlyMatchPlainGitHubPullURLs() throws {
    let valid: [(String, String, Int64)] = [
      ("https://github.com/owner/repo/pull/1", "owner/repo", 1),
      ("http://github.com/Owner/repo.name/pull/42/", "Owner/repo.name", 42),
      ("https://GitHub.com/own-er/re_po/pull/7?diff=split", "own-er/re_po", 7),
      ("https://github.com/owner/repo/pull/42/?text=a%20b", "owner/repo", 42),
    ]
    for (string, repository, number) in valid {
      let url = try XCTUnwrap(URL(string: string))
      let link = try XCTUnwrap(GitHubPullRequestLink.parse(url), string)
      XCTAssertEqual(link.repository, repository, string)
      XCTAssertEqual(link.number, number, string)
      XCTAssertEqual(link.url, url, string)
    }
    for string in [
      "https://github.com/owner/repo/pull/0",
      "https://github.com/owner/repo/pull/01",
      "https://github.com/owner/repo/pull/-1",
      "https://github.com/owner/repo/pull/abc",
      "https://github.com/owner/repo/pull/999999999999999999999999",
      "https://github.com/owner/repo/pull/12/files",
      "https://github.com/owner/repo/pull/12#discussion_r1",
      "https://github.com/owner/repo/pull/12?x=1#issuecomment-1",
      "https://github.com/owner/repo/issues/12",
      "https://www.github.com/owner/repo/pull/12",
      "https://github.com.evil.test/owner/repo/pull/12",
      "https://user@github.com/owner/repo/pull/12",
      "https://github.com:443/owner/repo/pull/12",
      "https://github.com/owner/repo/pull/%31",
      "https://github.com//repo/pull/12",
      "https://github.com/-owner/repo/pull/12",
      "mailto:owner@example.com",
      "poracode://github.com/owner/repo/pull/12",
    ] {
      XCTAssertNil(GitHubPullRequestLink.parse(try XCTUnwrap(URL(string: string))), string)
    }
  }

  func testConfirmedGitHubRemoteOnlyAcceptsHTTPSGitHubOrigins() throws {
    let valid = [
      "https://github.com/Owner/Repo.git",
      "https://github.com/Owner/Repo",
      "http://github.com/owner/repo/",
      "https://GITHUB.com/owner/repo.git",
    ]
    for url in valid {
      let remote = try XCTUnwrap(
        GitHubConfirmedRemote(remoteInfo: remoteInfo(url: url, owner: "Owner", repo: "Repo")),
        url
      )
      XCTAssertEqual(remote.repositoryKey, "owner/repo", url)
      let link = try XCTUnwrap(
        GitHubPullRequestLink.parse(try XCTUnwrap(URL(string: "https://github.com/Owner/Repo/pull/42"))))
      XCTAssertTrue(remote.matches(link), url)
    }
    let invalid: [(String, String, String, String)] = [
      ("git@github.com:owner/repo.git", "github", "owner", "repo"),
      ("ssh://git@github.com/owner/repo.git", "github", "owner", "repo"),
      ("https://github.com-enterprise/owner/repo.git", "github", "owner", "repo"),
      ("https://github.com/owner/repo.git", "gitlab", "owner", "repo"),
      ("https://github.com/owner/repo.git", "github", " ", "repo"),
      ("https://github.com/owner/repo.git", "github", "owner", " "),
      ("https://user@github.com/owner/repo.git", "github", "owner", "repo"),
      ("https://github.com:443/owner/repo.git", "github", "owner", "repo"),
      ("https://github.com/owner/repo.git?x=1", "github", "owner", "repo"),
      ("https://github.com/owner/repo.git#frag", "github", "owner", "repo"),
      ("https://github.com/owner/repo/extra.git", "github", "owner", "repo"),
      ("https://gitlab.com/owner/repo.git", "github", "owner", "repo"),
    ]
    for (url, platform, owner, repo) in invalid {
      let info = remoteInfo(url: url, owner: owner, repo: repo, platform: platform)
      XCTAssertNil(GitHubConfirmedRemote(remoteInfo: info), url)
    }
  }

  @MainActor
  func testChatPullRequestMatchUsesCachedGitRemoteIdentitySynchronously() throws {
    let connection = ClientConnectionID(UUID(uuidString: "11111111-1111-1111-1111-111111111111")!)
    let link = try XCTUnwrap(
      GitHubPullRequestLink.parse(try XCTUnwrap(URL(string: "https://github.com/owner/repo/pull/42/"))))
    func project(_ id: String, disabled: Bool = false) -> RemoteProject {
      RemoteProject(
        id: id, remoteServerId: nil, remoteId: nil, name: id,
        location: .posix(path: "/work/\(id)"), workspaceId: nil, disabled: disabled,
        createdAt: "2026-12-16T00:00:00Z")
    }
    let projects = [
      project("disabled", disabled: true), project("no-gh"), project(RemoteProject.homeScopeID),
      project("remote-match"), project("preferred"), project("ssh-only"),
    ]
    let matchingInfo = remoteInfo(url: "https://github.com/Owner/Repo.git")
    let gitProjects: [String: GitProjectState] = [
      "disabled": try gitProject("disabled", remote: matchingInfo),
      "no-gh": try gitProject("no-gh", remote: matchingInfo, ghAvailable: false),
      RemoteProject.homeScopeID: try gitProject(RemoteProject.homeScopeID, remote: matchingInfo),
      "remote-match": try gitProject("remote-match", remote: matchingInfo),
      "preferred": try gitProject("preferred", remote: matchingInfo),
      "ssh-only": try gitProject(
        "ssh-only", remote: remoteInfo(url: "git@github.com:owner/repo.git")),
    ]

    let matched = try XCTUnwrap(
      link.match(
        projects: projects, gitProjects: gitProjects, connectionId: connection))
    XCTAssertEqual(matched.projectID, "remote-match")
    XCTAssertEqual(matched.connectionID, connection)
    XCTAssertEqual(matched.projectLocation, .posix(path: "/work/remote-match"))
    XCTAssertEqual(matched.route.number, 42)
    XCTAssertEqual(matched.route.title, "#42")
    XCTAssertEqual(matched.route.url, link.url.absoluteString)
    XCTAssertEqual(matched.route.location, .posix(path: "/work/remote-match", remoteServerId: nil))

    let preferred = try XCTUnwrap(
      link.match(
        projects: projects, gitProjects: gitProjects, connectionId: connection,
        preferredProjectID: "preferred"))
    XCTAssertEqual(preferred.projectID, "preferred")
    XCTAssertEqual(preferred.route.location, .posix(path: "/work/preferred", remoteServerId: nil))

    let otherLink = try XCTUnwrap(
      GitHubPullRequestLink.parse(try XCTUnwrap(URL(string: "https://github.com/other/repo/pull/42"))))
    XCTAssertNil(otherLink.match(projects: projects, gitProjects: gitProjects, connectionId: connection))

    let sshOnly = [project("ssh-only")]
    XCTAssertNil(
      link.match(
        projects: sshOnly,
        gitProjects: ["ssh-only": try gitProject("ssh-only", remote: remoteInfo(url: "git@github.com:owner/repo.git"))],
        connectionId: connection))
  }

  func testChatPullRequestPreferenceDefaultsOnAndPersists() throws {
    let name = "GitHubPullRequestLinkPreferenceTests-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
    defer { defaults.removePersistentDomain(forName: name) }
    XCTAssertTrue(GitHubPullRequestLinkPreference.isEnabled(in: defaults))
    defaults.set(false, forKey: GitHubPullRequestLinkPreference.storageKey)
    XCTAssertFalse(GitHubPullRequestLinkPreference.isEnabled(in: defaults))
    defaults.set(true, forKey: GitHubPullRequestLinkPreference.storageKey)
    XCTAssertTrue(GitHubPullRequestLinkPreference.isEnabled(in: defaults))
  }

  func testChatPullRequestStringsExistInEveryNativeLocale() throws {
    let settings = try catalog("App/Resources/Settings.xcstrings")
    let actions = try catalog("App/Resources/RichChatMessageActions.xcstrings")
    for key in [
      "settings.general.openGitHubPullRequests",
      "settings.general.openGitHubPullRequests.description",
    ] {
      try assertTranslated(settings, key: key)
    }
    for key in ["rich.link.copy", "rich.link.openInBrowser", "rich.links"] {
      try assertTranslated(actions, key: key)
    }
    let settingsView = try source("App/Features/Settings/UI/Pages/SettingsGitView.swift")
    XCTAssertTrue(settingsView.contains("GitHubPullRequestLinkPreference.storageKey"))
    XCTAssertTrue(settingsView.contains("SettingsUIStrings.openGitHubPullRequests"))
    let transcript = try source("App/Features/RichChat/UI/Views/RichChatTranscriptSurface.swift")
    XCTAssertTrue(transcript.contains("GitHubPullRequestLink.parse(url)"))
    XCTAssertTrue(transcript.contains("RichChatPullRequestPresentation"))
    let thread = try source("App/Features/RichChat/UI/Pages/RichChatThreadView.swift")
      + "\n"
      + source("App/Features/RichChat/UI/Pages/RichChatThreadView+Helpers.swift")
    XCTAssertTrue(thread.contains("session.state.replay.gitState.projects"))
    XCTAssertTrue(thread.contains("GitHubPullRequestLinkPreference.isEnabled"))
  }

  private func remoteInfo(
    url: String, owner: String = "Owner", repo: String = "Repo", platform: String = "github"
  ) -> [String: JSONValue] {
    ["url": .string(url), "platform": .string(platform), "owner": .string(owner), "repo": .string(repo)]
  }

  private func gitProject(
    _ id: String, remote: [String: JSONValue], ghAvailable: Bool? = true
  ) throws -> GitProjectState {
    var raw: [String: JSONValue] = [
      "ref": .object(["hostId": .string("host"), "projectId": .string(id)]),
      "refreshedAt": .string("2026-12-16T00:00:00Z"),
      "status": .object(["remoteInfo": .object(remote)]),
    ]
    if let ghAvailable { raw["ghAvailable"] = .bool(ghAvailable) }
    return try GitProjectState(raw: raw)
  }

  private func catalog(_ relative: String) throws -> [String: Any] {
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent(relative)
    let root = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    return try XCTUnwrap(root["strings"] as? [String: Any])
  }

  private func assertTranslated(_ strings: [String: Any], key: String) throws {
    let entry = try XCTUnwrap(strings[key] as? [String: Any], key)
    let localizations = try XCTUnwrap(entry["localizations"] as? [String: Any], key)
    for locale in [
      "en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "tr", "uk", "vi", "zh-Hans",
    ] {
      let unit = try XCTUnwrap(
        (localizations[locale] as? [String: Any])?["stringUnit"] as? [String: Any],
        "\(key)/\(locale)")
      let value = try XCTUnwrap(unit["value"] as? String, "\(key)/\(locale)")
      XCTAssertFalse(value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "\(key)/\(locale)")
    }
  }

  private func document(_ json: String) throws -> GitHubDocument {
    GitHubDocument(value: try JSONDecoder().decode(GitHubJSONValue.self, from: Data(json.utf8)))
  }

  private func source(_ relative: String) throws -> String {
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent(relative)
    return try String(contentsOf: url, encoding: .utf8)
  }
}
