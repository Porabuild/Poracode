import XCTest

@testable import App

/// The repository at the project folder: a peer of added repositories, and
/// unlisted where it contains the others.
@MainActor
final class RepositoryRootTests: XCTestCase {
  private typealias Rules = RepositorySelectionRules
  private let superproject = RepositorySamples.list(
    .superproject,
    [
      RepositorySamples.repository("", base: "develop"), RepositorySamples.repository("api"),
      RepositorySamples.repository("web-app", source: "added"),
    ])

  private func choices() -> RepositoryChoices {
    RepositoryChoices { _ in
      RepositorySamples.branches(["main", "develop", "release"], remote: ["main", "develop"])
    }
  }

  // MARK: Peers

  func testPeerRootIsListedFirst() {
    let peers = RepositorySamples.peers()
    let listed = Rules.choosable(peers)
    XCTAssertEqual(listed.map(\.name), ["acme-workspace", "web-app", "api"])
    XCTAssertEqual(
      Rules.pickerOrder(listed, locked: ["api"], selected: ["", "web-app"]).map(\.id),
      ["", "api", "web-app"])
    // A hidden repository inside the root does not count.
    var hidden = peers
    hidden.repositories.append(RepositorySamples.repository("docs", hidden: true))
    XCTAssertNotNil(Rules.peerRoot(hidden))
  }

  func testPeerRootCannotBeCleared() {
    let peers = RepositorySamples.peers(), choices = choices()
    choices.toggle(peers.repositories[1], in: peers)
    XCTAssertEqual(choices.selected(in: peers), ["", "web-app", "api"])
    choices.choose([])
    XCTAssertEqual(choices.selected(in: peers), [""])
    // Adding to a running thread checks nothing by itself.
    XCTAssertTrue(choices.selected(in: peers, isNew: false).isEmpty)
  }

  func testFixedRowIsSelectedAndOffersNoAction() {
    XCTAssertTrue(RepositoryPickerRow.State.fixed.isChecked)
    XCTAssertFalse(RepositoryPickerRow.State.fixed.canToggle)
    XCTAssertTrue(RepositoryPickerRow.State.selected.canToggle)
  }

  func testPeerRootSendsItsOwnBaseBranch() async throws {
    let peers = RepositorySamples.peers(), choices = choices()
    choices.toggle(peers.repositories[0], in: peers)
    var selections = try await choices.selections(in: peers, withChanges: false)
    XCTAssertEqual(
      selections,
      [
        .init(repositoryId: "", baseBranch: "origin/develop"),
        .init(repositoryId: "api", baseBranch: "origin/main"),
      ])
    choices.setBase("release", for: "")
    selections = try await choices.selections(in: peers, withChanges: false)
    XCTAssertEqual(selections.first, .init(repositoryId: "", baseBranch: "release"))
  }

  func testPeerRootIsNamedFirstInTheControlAndTheThread() async {
    let peers = RepositorySamples.peers(), choices = choices()
    await choices.load(Rules.choosable(peers))
    let summary = RepositorySummary.launch(list: peers, choices: choices, mode: .worktree)
    XCTAssertTrue(summary.text.contains("acme-workspace, web-app"), summary.text)

    let api = RepositoriesAPIFake()
    await api.set(list: .success(peers))
    await api.set(worktree: [RepositorySamples.checkout("api"), RepositorySamples.checkout("")])
    let store = makeRepositoriesStore(api)
    await store.loadScope(projectID: "project-1", worktreePath: "/worktrees/feature")
    let scope = store.scope(projectID: "project-1", worktreePath: "/worktrees/feature")
    XCTAssertEqual(scope.names, ["acme-workspace", "api"])
    XCTAssertEqual(scope.repositories.map(\.id), ["", "api"])
  }

  // MARK: Root alone

  func testAnyProjectWithARootStartsOnItAlone() async throws {
    for list in [RepositorySamples.peers(), superproject] {
      let api = RepositoriesAPIFake()
      await api.set(creations: [
        .success(
          RepositoryWorktree(
            worktreePath: "/worktrees/feature", branch: "feature",
            repositories: [RepositorySamples.checkout("")]))
      ])
      let draft = RepositoryLaunchDraft { _ in
        RepositorySamples.branches(["develop"], remote: ["develop"])
      }
      draft.choices.choose([])
      _ = try await draft.createWorktree(
        project: list, branch: "feature", withChanges: false, store: makeRepositoriesStore(api))
      let requests = await api.createRequests
      XCTAssertEqual(
        requests.first?.selections, [.init(repositoryId: "", baseBranch: "origin/develop")])
      XCTAssertEqual(
        RepositorySummary.launch(list: list, choices: draft.choices, mode: .worktree).text,
        RepositoriesStrings.namesFrom("acme-workspace", "develop"))
    }
  }

  func testRootAloneIsRemembered() {
    XCTAssertTrue(Rules.defaultSelection(RepositorySamples.peers(last: [""])).isEmpty)
    XCTAssertEqual(Rules.defaultSelection(RepositorySamples.peers(last: ["", "api"])), ["api"])
  }

  func testFoldersWithoutARootNeedASelection() async {
    for layout in [ProjectRepositoryList.Layout.folder, .separate] {
      let list = RepositorySamples.list(
        layout, [RepositorySamples.repository("api"), RepositorySamples.repository("web-app")])
      let choices = choices()
      choices.choose([])
      do {
        _ = try await choices.selections(in: list, withChanges: false)
        XCTFail("Nothing is selected")
      } catch {
        XCTAssertEqual(error as? RepositoryLaunchProblem, .nothingSelected)
      }
    }
  }

  // MARK: Unchanged

  func testRootWithFoundRepositoriesStaysUnlisted() async throws {
    XCTAssertEqual(Rules.choosable(superproject).map(\.id), ["api", "web-app"])
    let choices = choices()
    XCTAssertEqual(choices.selected(in: superproject), ["api", "web-app"])
    let selections = try await choices.selections(in: superproject, withChanges: false)
    XCTAssertEqual(selections.map(\.repositoryId), ["api", "web-app"])
    let api = RepositoriesAPIFake()
    await api.set(list: .success(superproject))
    await api.set(worktree: [RepositorySamples.checkout(""), RepositorySamples.checkout("api")])
    let store = makeRepositoriesStore(api)
    await store.loadScope(projectID: "project-1", worktreePath: "/worktrees/feature")
    XCTAssertEqual(
      store.scope(projectID: "project-1", worktreePath: "/worktrees/feature").names, ["api"])
  }

  func testBranchCountLeavesOutDetachedRepositories() {
    let list = RepositorySamples.list(
      .folder,
      [
        RepositorySamples.repository("api"), RepositorySamples.repository("web-app", current: "develop"),
        RepositorySamples.repository("docs", current: nil),
      ])
    XCTAssertEqual(
      RepositorySummary.mainCheckout(list).text, RepositoriesStrings.reposOnBranches("2", "2"))
    func summary(_ branches: [String?]) -> String {
      let repositories = zip(["api", "web-app", "docs"], branches)
        .map { RepositorySamples.repository($0, current: $1) }
      return RepositorySummary.mainCheckout(RepositorySamples.list(.folder, repositories)).text
    }
    XCTAssertEqual(summary(["main", "main", nil]), "2 repos on main")
    XCTAssertEqual(summary(["main", "(detached)", "HEAD"]), "1 repo on main")
    XCTAssertEqual(summary(["main", "main", "main"]), "main")
    XCTAssertEqual(summary([nil, nil, nil]), "api, web-app, docs")
  }
}
