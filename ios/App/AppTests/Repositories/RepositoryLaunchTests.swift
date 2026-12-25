import XCTest

@testable import App

@MainActor
final class RepositoryLaunchTests: XCTestCase {
  private let project = RepositorySamples.list(
    .folder, [RepositorySamples.repository("api"), RepositorySamples.repository("web-app")])
  private let created = RepositoryWorktree(
    worktreePath: "/worktrees/feature", branch: "feature",
    repositories: [RepositorySamples.checkout("api"), RepositorySamples.checkout("web-app")])

  private func draft() -> RepositoryLaunchDraft {
    RepositoryLaunchDraft { _ in RepositorySamples.branches(["main"], remote: ["main"]) }
  }

  // MARK: Routing

  func testOneRepositoryKeepsTheExistingLaunchInEveryMode() throws {
    for mode in HomeComposerWorktree.allCases {
      XCTAssertEqual(try RepositoryLaunchRoute.resolve(entry: nil, mode: mode), .oneBranch)
      XCTAssertEqual(
        try RepositoryLaunchRoute.resolve(
          entry: .init(value: .single(projectID: "project-1")), mode: mode), .oneBranch)
    }
  }

  func testSeveralRepositoriesRouteByMode() throws {
    XCTAssertEqual(
      try RepositoryLaunchRoute.resolve(entry: .init(value: project), mode: .branch), .mainCheckout)
    XCTAssertEqual(
      try RepositoryLaunchRoute.resolve(entry: .init(value: project), mode: .worktree),
      .repositoryWorktree)
    let separate = RepositorySamples.list(.separate, project.repositories)
    XCTAssertEqual(
      try RepositoryLaunchRoute.resolve(entry: .init(value: separate), mode: .branch),
      .repositoryWorktree)
  }

  func testFailedSearchDoesNotFallBackToOneBranch() {
    let entry = RepositoriesStore.Entry<ProjectRepositoryList>(failure: .unavailable)
    XCTAssertThrowsError(try RepositoryLaunchRoute.resolve(entry: entry, mode: .worktree)) {
      XCTAssertEqual($0 as? RepositoryLaunchProblem, .searchFailed)
    }
  }

  // MARK: Creating

  func testCreatesEverySelectedRepositoryFromItsBase() async throws {
    let api = RepositoriesAPIFake()
    await api.set(creations: [.success(created)])
    let result = try await draft().createWorktree(
      project: project, branch: "feature", withChanges: false, store: makeRepositoriesStore(api))
    XCTAssertEqual(result, created)
    let requests = await api.createRequests
    XCTAssertEqual(requests.count, 1)
    XCTAssertEqual(
      requests.first?.selections,
      [
        .init(repositoryId: "api", baseBranch: "origin/main"),
        .init(repositoryId: "web-app", baseBranch: "origin/main"),
      ])
    XCTAssertNil(requests.first?.transferUncommitted)
  }

  /// The host runs the repositories' setup scripts only for a new worktree.
  func testLaunchTellsTheHostThatItsWorktreeIsNew() throws {
    func sent(_ worktree: ThreadLaunchWorktree) throws -> [String: Any]? {
      var request = ThreadLifecycleTestValues.relaunch()
      request.use(worktree)
      let prepared = try GeneratedRemoteV3Contract.threadCommandRequest(
        threadID: "thread-1", command: .start(request), commandID: nil)
      return try JSONSerialization.jsonObject(with: prepared.body) as? [String: Any]
    }
    let new = try sent(ThreadLaunchWorktree(created))
    XCTAssertEqual(new?["isNewWorktree"] as? Bool, true)
    XCTAssertEqual(new?["worktreePath"] as? String, "/worktrees/feature")
    XCTAssertEqual(new?["worktreeBranch"] as? String, "feature")
    let existing = try sent(.init(path: "/worktrees/feature", branch: "feature", isNew: false))
    XCTAssertNil(existing?["isNewWorktree"])
  }

  func testUncertainAnswerRepeatsTheSameOperation() async throws {
    let api = RepositoriesAPIFake()
    await api.set(creations: [
      .failure(URLError(.networkConnectionLost)), .success(created),
    ])
    let draft = draft(), store = makeRepositoriesStore(api)
    do {
      _ = try await draft.createWorktree(
        project: project, branch: "feature", withChanges: false, store: store)
      XCTFail("The first answer was lost")
    } catch {
      XCTAssertEqual(error as? RepositoryFailure, .uncertain)
    }
    _ = try await draft.createWorktree(
      project: project, branch: "feature", withChanges: false, store: store)
    // A failed thread start repeats neither the worktree nor its operation.
    _ = try await draft.createWorktree(
      project: project, branch: "feature", withChanges: false, store: store)
    let keys = await api.createRequests.map(\.operationKey)
    XCTAssertEqual(keys.count, 2)
    XCTAssertEqual(Set(keys).count, 1)
  }

  func testRejectionKeepsTheHostMessageAndStartsANewOperation() async throws {
    let api = RepositoriesAPIFake()
    let message = "web-app: feature already exists"
    await api.set(creations: [
      .failure(
        RemoteClientError(message: message, status: 409, code: "repository_branch_exists")),
      .success(created),
    ])
    let draft = draft(), store = makeRepositoriesStore(api)
    do {
      _ = try await draft.createWorktree(
        project: project, branch: "feature", withChanges: false, store: store)
      XCTFail("The host refused")
    } catch {
      XCTAssertEqual(RepositoriesStrings.message(error), message)
    }
    _ = try await draft.createWorktree(
      project: project, branch: "feature", withChanges: false, store: store)
    let keys = await api.createRequests.map(\.operationKey)
    XCTAssertEqual(Set(keys).count, 2)
  }

  func testUnreadableBranchNamesItsRepositoryAndSendsNothing() async {
    let api = RepositoriesAPIFake()
    let draft = RepositoryLaunchDraft { repository in
      if repository.id == "web-app" { throw RepositoryFailure.unavailable }
      return RepositorySamples.branches(["main"])
    }
    do {
      _ = try await draft.createWorktree(
        project: project, branch: "feature", withChanges: false, store: makeRepositoriesStore(api))
      XCTFail("One repository has no base branch")
    } catch {
      XCTAssertEqual(
        RepositoriesStrings.message(error), RepositoriesStrings.problemUnreadable("web-app"))
    }
    let requests = await api.createRequests
    XCTAssertTrue(requests.isEmpty)
  }

  func testBranchListsAreReadFourAtATime() async {
    var running = 0, most = 0, total = 0
    let choices = RepositoryChoices { _ in
      running += 1
      total += 1
      most = max(most, running)
      try await Task.sleep(for: .milliseconds(5))
      running -= 1
      return RepositorySamples.branches(["main"])
    }
    let repositories = (1...12).map { RepositorySamples.repository("repo-\($0)") }
    await choices.load(repositories)
    XCTAssertEqual(total, 12)
    XCTAssertEqual(most, 4)
    XCTAssertEqual(choices.branches.count, 12)
  }

  func testChangesStartOnTheCurrentBranchesWithoutReadingLists() async throws {
    let choices = RepositoryChoices { _ in
      XCTFail("No base is chosen")
      throw RepositoryFailure.unavailable
    }
    let selections = try await choices.selections(in: project, withChanges: true)
    XCTAssertEqual(selections.map(\.baseBranch), ["main", "main"])
  }

  func testProjectBaseBranchIsUsedForTheRoot() async throws {
    let list = RepositorySamples.list(
      .superproject,
      [RepositorySamples.repository(""), RepositorySamples.repository("api", source: "added")])
    let draft = RepositoryLaunchDraft(projectBase: { "develop" }) { _ in
      RepositorySamples.branches(["main", "develop"])
    }
    let selections = try await draft.choices.selections(in: list, withChanges: false)
    XCTAssertEqual(selections.map(\.baseBranch), ["develop", "main"])
  }

  // MARK: Adding

  func testAddingSendsOnlyNewRepositories() async {
    let api = RepositoriesAPIFake()
    await api.set(worktree: created.repositories)
    let addition = RepositoryAddition { _ in RepositorySamples.branches(["main"]) }
    let store = makeRepositoriesStore(api)
    let added = await addition.add(
      to: project, worktreePath: "/worktrees/feature", locked: ["api"], store: store)
    XCTAssertFalse(added, "Nothing is preselected for a running thread")
    addition.choices.toggle(project.repositories[1], in: project, isNew: false)
    let second = await addition.add(
      to: project, worktreePath: "/worktrees/feature", locked: ["api"], store: store)
    XCTAssertTrue(second)
    let requests = await api.addRequests
    XCTAssertEqual(requests.map { $0.selections.map(\.repositoryId) }, [["web-app"]])
  }
}
