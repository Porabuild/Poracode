import XCTest

@testable import App

@MainActor
final class RepositorySelectionRulesTests: XCTestCase {
  private typealias Rules = RepositorySelectionRules
  private let repository = RepositorySamples.repository

  func testPreselectsUpToEightRepositoriesAndNoneAbove() {
    let eight = (1...8).map { RepositorySamples.repository("repo-\($0)") }
    XCTAssertEqual(Rules.defaultSelection(RepositorySamples.list(.folder, eight)).count, 8)
    let nine = eight + [RepositorySamples.repository("repo-9")]
    XCTAssertTrue(Rules.defaultSelection(RepositorySamples.list(.folder, nine)).isEmpty)
  }

  func testLastSelectionWinsAndDropsWhatIsNoLongerUsable() {
    let repositories = [
      RepositorySamples.repository("api"), RepositorySamples.repository("web-app"),
      RepositorySamples.repository("docs", state: .missing),
    ]
    XCTAssertEqual(
      Rules.defaultSelection(RepositorySamples.list(.folder, repositories, last: ["web-app", "docs"])),
      ["web-app"])
    XCTAssertEqual(
      Rules.defaultSelection(RepositorySamples.list(.folder, repositories, last: ["docs"])),
      ["api", "web-app"])
  }

  func testControlAppearsOnlyWithSeveralUsableRepositories() {
    let api = RepositorySamples.repository("api"), root = RepositorySamples.repository("")
    let missing = RepositorySamples.repository("web-app", state: .notDownloaded)
    XCTAssertEqual(Rules.controlKind(nil), .none)
    XCTAssertEqual(Rules.controlKind(.single(projectID: "project-1")), .none)
    XCTAssertEqual(Rules.controlKind(RepositorySamples.list(.superproject, [root, missing])), .none)
    XCTAssertEqual(Rules.controlKind(RepositorySamples.list(.superproject, [root, api])), .choose)
    XCTAssertEqual(Rules.controlKind(RepositorySamples.list(.folder, [api, missing])), .branchOnly)
    XCTAssertEqual(Rules.controlKind(RepositorySamples.list(.separate, [api])), .choose)
  }

  func testSeparateFoldersUseOnlyWorktrees() {
    let separate = RepositorySamples.list(.separate, [RepositorySamples.repository("api")])
    let one = RepositorySamples.list(.folder, [RepositorySamples.repository("api")])
    XCTAssertEqual(Rules.worktreeMode(.branch, in: separate), .worktree)
    XCTAssertEqual(Rules.worktreeMode(.worktreeWithChanges, in: separate), .worktreeWithChanges)
    XCTAssertEqual(Rules.worktreeMode(.worktree, in: one), .branch)
    XCTAssertEqual(Rules.worktreeMode(.worktree, in: nil), .worktree)
    XCTAssertEqual(Rules.worktreeMode(.branch, in: .single(projectID: "project-1")), .branch)
  }

  func testNamesLabelKeepsWithinItsBudget() {
    XCTAssertEqual(Rules.namesLabel(["api", "web-app"]), "api, web-app")
    XCTAssertEqual(Rules.namesLabel(["api", "web-app", "a-very-long-repository"]), "api, web-app +1")
    XCTAssertEqual(Rules.namesLabel([]), "")
  }

  func testBaseResolvesToTheRemoteCopyAndReportsProblems() {
    let api = RepositorySamples.repository("api", base: "develop")
    let branches = RepositorySamples.branches(["main", "develop"], remote: ["develop"])
    func base(_ list: ProjectGitBranchList?, chosen: String? = nil, error: Bool = false, changes: Bool = false)
      -> RepositoryBase
    {
      .resolve(
        repository: api, chosen: chosen, branches: list, hasReadError: error, withChanges: changes)
    }
    XCTAssertEqual(base(branches), .ready(name: "develop", ref: "origin/develop"))
    XCTAssertEqual(base(branches, chosen: "main"), .ready(name: "main", ref: "main"))
    XCTAssertEqual(base(branches, chosen: "gone"), .missing(name: "gone"))
    XCTAssertEqual(base(nil), .loading(name: "develop"))
    XCTAssertTrue(base(nil, error: true).isBroken)
    XCTAssertEqual(base(branches, changes: true), .ready(name: "main", ref: "main"))
  }

  func testRootUsesTheProjectBaseBranchUnlessItIsGone() {
    let branches = RepositorySamples.branches(["main", "develop"], remote: ["develop"])
    func base(
      _ repository: ProjectRepository, _ projectBase: String, chosen: String? = nil,
      list: ProjectGitBranchList?
    ) -> RepositoryBase {
      .resolve(
        repository: repository, chosen: chosen, branches: list, hasReadError: false,
        withChanges: false, projectBase: projectBase)
    }
    let root = RepositorySamples.repository("")
    let develop = RepositoryBase.ready(name: "develop", ref: "origin/develop")
    let main = RepositoryBase.ready(name: "main", ref: "main")
    XCTAssertEqual(base(root, "develop", list: branches), develop)
    XCTAssertEqual(base(root, "origin/develop", list: branches), develop)
    XCTAssertEqual(base(root, "develop", list: nil), .loading(name: "develop"))
    XCTAssertEqual(base(root, "gone", list: branches), main)
    XCTAssertEqual(base(root, "develop", chosen: "main", list: branches), main)
    XCTAssertEqual(
      base(RepositorySamples.repository("", base: "main"), "develop", list: branches), main)
    XCTAssertEqual(base(RepositorySamples.repository("api"), "develop", list: branches), main)
  }

  func testDetachedHeadIsNoBranch() {
    for name in ["HEAD", "detached", "(detached)"] {
      let api = RepositorySamples.repository("api", current: name)
      let list = RepositorySamples.branches(["main"], current: name)
      for withChanges in [true, false] {
        XCTAssertEqual(
          RepositoryBase.resolve(
            repository: api, chosen: nil, branches: list, hasReadError: false,
            withChanges: withChanges), .none, name)
      }
    }
  }

  func testOneBranchChangesOnlyRepositoriesThatHaveIt() async {
    let lists = [
      "api": RepositorySamples.branches(["main", "release"]),
      "web-app": RepositorySamples.branches(["main"]),
    ]
    let choices = RepositoryChoices { lists[$0.id]! }
    let repositories = ["api", "web-app"].map { RepositorySamples.repository($0) }
    await choices.load(repositories)
    XCTAssertEqual(
      Rules.sharedBranches(repositories.map { choices.branches[$0.id]?.list }).map(\.count), [2, 1])
    choices.useOneBranch("release", for: repositories)
    XCTAssertEqual(choices.bases, ["api": "release"])
  }

  func testLaunchSummary() {
    let ready = RepositoryBase.ready(name: "main", ref: "main")
    let other = RepositoryBase.ready(name: "develop", ref: "develop")
    XCTAssertEqual(
      RepositorySummary.worktree(names: ["api", "web-app"], bases: [ready, ready]).text,
      RepositoriesStrings.namesFrom("api, web-app", "main"))
    XCTAssertEqual(
      RepositorySummary.worktree(names: ["api", "web-app"], bases: [ready, other]).text,
      RepositoriesStrings.namesFromCount("api, web-app", "2"))
    let blocked = RepositorySummary.worktree(names: ["api", "web-app"], bases: [ready, .none])
    XCTAssertTrue(blocked.isProblem)
    XCTAssertEqual(blocked.text, RepositoriesStrings.needsBranch("web-app"))
  }
}
