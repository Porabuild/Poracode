import XCTest

@testable import App

@MainActor
final class RepositoriesStoreTests: XCTestCase {
  private let folder = RepositorySamples.list(
    .folder, [RepositorySamples.repository("api"), RepositorySamples.repository("web-app")])

  func testOlderHostCountsAsOneRepositoryWithoutAFailure() async {
    for error in [
      RemoteClientError(message: "Not found", status: 404, code: "not_found"),
      RemoteClientError(message: "Unknown", status: 403, code: "git_procedure_not_allowed"),
    ] {
      let api = RepositoriesAPIFake()
      await api.set(list: .failure(error))
      let store = makeRepositoriesStore(api)
      await store.loadProject("project-1")
      XCTAssertEqual(store.list("project-1")?.layout, .single)
      XCTAssertNil(store.entry("project-1")?.failure)
      XCTAssertFalse(store.scope(projectID: "project-1", worktreePath: nil).isMulti)
      XCTAssertTrue(store.gitPolicy(projectID: "project-1").offers(.gitInit))
    }
  }

  func testSavingSettingsNeedsPermissionToManageProjects() async throws {
    let api = RepositoriesAPIFake()
    await api.set(list: .success(folder))
    let patch = ProjectRepositoryPatch()
    let store = makeRepositoriesStore(api, canManageProjects: false)
    do {
      try await store.update("project-1", repositoryID: "api", patch: patch)
      XCTFail("Saved without permission")
    } catch { XCTAssertEqual(error as? RepositoryFailure, .unavailable) }
    var patches = await api.patches
    XCTAssertTrue(patches.isEmpty)
    // The same session may still add repositories to a thread.
    XCTAssertEqual(store.accessProvider()?.canOperate, true)

    try await makeRepositoriesStore(api).update("project-1", repositoryID: "api", patch: patch)
    patches = await api.patches
    XCTAssertEqual(patches.count, 1)
  }

  func testOtherFailuresStayFailures() async {
    let api = RepositoriesAPIFake()
    await api.set(list: .failure(RemoteClientError(message: "Busy", status: 500, code: "internal")))
    let store = makeRepositoriesStore(api)
    await store.loadProject("project-1")
    XCTAssertNil(store.list("project-1"))
    XCTAssertNotNil(store.entry("project-1")?.failure)
    XCTAssertFalse(store.gitPolicy(projectID: "project-1").offers(.gitInit))
  }

  func testChangeEventReadsTheListAgain() async {
    let api = RepositoriesAPIFake()
    let store = makeRepositoriesStore(api)
    await store.loadProject("project-1")
    await api.set(list: .success(folder))
    store.projectsChanged()
    await store.loadProject("project-1")
    XCTAssertEqual(store.list("project-1"), folder)
  }

  /// Change notices can be among the events that a resync replaces.
  func testResyncReadsTheListsAgain() async throws {
    BoundedCatalogURLProtocol.reset()
    defer { BoundedCatalogURLProtocol.reset() }
    let harness = try await BoundedCatalogSessionHarness.make(
      fixture: BoundedCatalogHostFixture(), threadCount: 1, projectCount: 1)
    let before = harness.session.repositories.changeCount
    harness.session.triggerResyncForTests(reason: "resync-required")
    await harness.waitUntil("the resync is committed") {
      harness.session.repositories.changeCount == before + 1
    }
  }

  func testRowsReadAWorktreeAgainOnlyAfterAChange() async {
    let api = RepositoriesAPIFake()
    await api.set(list: .success(folder))
    await api.set(worktree: [RepositorySamples.checkout("api")])
    let store = makeRepositoriesStore(api)
    await store.loadScopeIfNeeded(projectID: "project-1", worktreePath: "/worktrees/feature")
    await store.loadScopeIfNeeded(projectID: "project-1", worktreePath: "/worktrees/feature")
    var count = await api.worktreeCount
    XCTAssertEqual(count, 1)
    store.projectsChanged()
    await store.loadScopeIfNeeded(projectID: "project-1", worktreePath: "/worktrees/feature")
    count = await api.worktreeCount
    XCTAssertEqual(count, 2)
    XCTAssertEqual(
      store.scope(projectID: "project-1", worktreePath: "/worktrees/feature").names, ["api"])
  }

  // MARK: Removal

  func testSingleRepositoryWorktreeIsNotInspected() async {
    let api = RepositoriesAPIFake()
    let store = makeRepositoriesStore(api)
    let risk = await store.removalRisk("project-1", path: "/worktrees/feature")
    XCTAssertNil(risk)
    let count = await api.inspectCount
    XCTAssertEqual(count, 0)
  }

  func testRemovalListsOnlyRepositoriesWithWorkAtRisk() async {
    let api = RepositoriesAPIFake()
    await api.set(list: .success(folder))
    await api.set(removal: .success([
      .init(repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0),
      .init(repositoryId: "web-app", name: "web-app", uncommitted: 3, unpushed: 2),
    ]))
    let store = makeRepositoriesStore(api)
    let risk = await store.removalRisk("project-1", path: "/worktrees/feature")
    XCTAssertEqual(risk?.atRisk.map(\.name), ["web-app"])
    let message = risk.flatMap(RepositoriesStrings.removal)
    XCTAssertEqual(message?.contains("web-app"), true)
    XCTAssertEqual(message?.contains("api:"), false)
  }

  func testFailedInspectionIsNotNothingAtRisk() async {
    let api = RepositoriesAPIFake()
    await api.set(list: .success(folder))
    await api.set(removal: .failure(
      RemoteClientError(
        message: "web-app could not be checked", status: 409, code: "repository_check_failed")))
    let store = makeRepositoriesStore(api)
    let risk = await store.removalRisk("project-1", path: "/worktrees/feature")
    XCTAssertEqual(risk?.failure?.repositoryName, "web-app")
    XCTAssertEqual(
      risk.flatMap(RepositoriesStrings.removal), RepositoriesStrings.uncheckedNamed("web-app"))
  }

  // MARK: Settings

  func testSettingsPatchSendsOnlyChangesAndClearsWithNull() throws {
    var repository = RepositorySamples.repository("api", base: "develop")
    repository.description = "Public API"
    var draft = RepositorySettingsDraft(repository)
    XCTAssertTrue(draft.patch(from: repository).isEmpty)
    draft.description = " "
    draft.hidden = true
    let data = try JSONEncoder().encode(draft.patch(from: repository))
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(Set(body.keys), ["description", "hidden"])
    XCTAssertTrue(body["description"] is NSNull)
  }

  // MARK: Localization

  func testEveryTextIsTranslated() throws {
    let locales = [
      "en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "tr", "uk", "vi", "zh-Hans",
    ]
    for locale in locales {
      let path = try XCTUnwrap(Bundle.main.path(forResource: locale, ofType: "lproj"), locale)
      let bundle = try XCTUnwrap(Bundle(path: path))
      for key in [
        "useOneBranch", "folderStays", "removalRefused", "commits", "inRepositories", "addedLater",
        "changesKept", "movedTo", "reposOnBranch",
      ] {
        let value = bundle.localizedString(
          forKey: "repositories.\(key)", value: "missing", table: "Repositories")
        XCTAssertNotEqual(value, "missing", "\(locale) \(key)")
      }
    }
    XCTAssertEqual(RepositoriesStrings.inRepositories(2, of: 3), "in 2 of 3 repos")
    XCTAssertEqual(RepositoriesStrings.reposOnBranch(1, "main"), "1 repo on main")
    XCTAssertEqual(RepositoriesStrings.reposOnBranch(2, "main"), "2 repos on main")
    XCTAssertEqual(RepositoriesStrings.commits(1), "1 commit")
    XCTAssertEqual(RepositoriesStrings.changedFiles(2), "2 changed files")
  }
}
