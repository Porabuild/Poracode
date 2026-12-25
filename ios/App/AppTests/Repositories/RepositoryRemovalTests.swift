import XCTest

@testable import App

private actor RemovalGatewayFake: GitOperationsGateway {
  private var refusals: Int
  private(set) var requests: [GitOperationRequest] = []

  init(refusals: Int) { self.refusals = refusals }

  func call(_ request: GitOperationRequest, lease: ProjectWorkspaceLease) async throws
    -> GitOperationResult
  {
    requests.append(request)
    guard refusals > 0 else { return .omitted }
    refusals -= 1
    throw ProjectSessionGatewayError.http(
      statusCode: 409, code: "repository_work_at_risk", missingScope: nil)
  }
}

@MainActor
final class RepositoryRemovalTests: XCTestCase {
  private let path = "/worktrees/feature"

  private func findings(_ uncommitted: Int, _ unpushed: Int = 2) -> WorktreeRemovalFindings {
    WorktreeRemovalFindings(atRisk: [
      .init(repositoryId: "web-app", name: "web-app", uncommitted: uncommitted, unpushed: unpushed)
    ])
  }

  private func work(_ uncommitted: Int, _ unpushed: Int = 2) -> [ConfirmedRepositoryWork] {
    [.init(repositoryId: "web-app", uncommitted: uncommitted, unpushed: unpushed)]
  }

  private func confirmed(_ body: Data, nested: Bool = false) throws -> NSArray? {
    let object = try JSONSerialization.jsonObject(with: body) as? [String: Any]
    let fields = nested ? (object?["payload"] as? [String: Any]) : object
    XCTAssertNotNil(fields)
    return fields?["confirmedRepositoryWork"] as? NSArray
  }

  // MARK: Encoding

  func testBothRemovalsSendExactlyTheListedWork() throws {
    let listed = WorktreeRemovalFindings(atRisk: [
      .init(repositoryId: "", name: "acme-workspace", uncommitted: 1, unpushed: 0),
      .init(repositoryId: "web-app", name: "web-app", uncommitted: 3, unpushed: 2),
    ])
    let expected: NSArray = [
      ["repositoryId": "", "uncommitted": 1, "unpushed": 0],
      ["repositoryId": "web-app", "uncommitted": 3, "unpushed": 2],
    ]
    let command = try GeneratedRemoteV3Contract.threadCommandRequest(
      threadID: "thread-1",
      command: .deleteWorktreeGroup(
        projectID: "project-1", worktreePath: path, threadIDs: ["thread-1"],
        confirmedRepositoryWork: listed.confirmation), commandID: nil)
    XCTAssertEqual(try confirmed(command.body), expected)
    let removal = try GitOperationsRemoteV3Contract.request(
      .gitRemoveWorktree(
        .init(
          projectLocation: .posix(path: "/acme-workspace"), path: path,
          confirmedRepositoryWork: listed.confirmation)))
    XCTAssertEqual(try confirmed(removal, nested: true), expected)
  }

  func testNothingListedConfirmsNothing() throws {
    XCTAssertNil(WorktreeRemovalFindings().confirmation)
    XCTAssertNil(WorktreeRemovalFindings(failure: .init()).confirmation)
    let command = try GeneratedRemoteV3Contract.threadCommandRequest(
      threadID: "thread-1",
      command: .deleteWorktreeGroup(
        projectID: "project-1", worktreePath: path, threadIDs: ["thread-1"]), commandID: nil)
    XCTAssertNil(try confirmed(command.body))
  }

  // MARK: Kept folders

  func testKeptIsReadFromTheHostAndAbsentMeansFalse() throws {
    let response = Data(
      """
      {"ok":true,"result":[
        {"repositoryId":"api","name":"api","uncommitted":1,"unpushed":0,"kept":true},
        {"repositoryId":"web-app","name":"web-app","uncommitted":1,"unpushed":0}
      ]}
      """.utf8)
    let entries: [WorktreeRemovalRepository] = try RepositoriesRemoteV3Contract.result(
      "inspectWorktreeRemoval", response,
      codec: RemoteRootCodecs.procedureU2EInspectWorktreeRemovalU2EResult)
    XCTAssertEqual(entries.map(\.kept), [true, false])
  }

  func testOnlyTheKeptRepositorySaysThatItsFolderStays() {
    let listed = WorktreeRemovalFindings(atRisk: [
      .init(repositoryId: "api", name: "api", uncommitted: 3, unpushed: 2, kept: true),
      .init(repositoryId: "web-app", name: "web-app", uncommitted: 3, unpushed: 2),
    ])
    XCTAssertEqual(
      RepositoriesStrings.removal(listed)?.components(separatedBy: "\n").dropFirst(),
      ["api: 2 commits, 3 changed files · Folder stays", "web-app: 2 commits, 3 changed files"])
  }

  func testKeptIsNotPartOfTheConfirmation() throws {
    let listed = WorktreeRemovalFindings(atRisk: [
      .init(repositoryId: "api", name: "api", uncommitted: 3, unpushed: 2, kept: true)
    ])
    let expected: NSArray = [["repositoryId": "api", "uncommitted": 3, "unpushed": 2]]
    let command = try GeneratedRemoteV3Contract.threadCommandRequest(
      threadID: "thread-1", command: command(listed.confirmation), commandID: nil)
    XCTAssertEqual(try confirmed(command.body), expected)
    let removal = try GitOperationsRemoteV3Contract.request(
      .gitRemoveWorktree(
        .init(
          projectLocation: .posix(path: "/acme-workspace"), path: path,
          confirmedRepositoryWork: listed.confirmation)))
    XCTAssertEqual(try confirmed(removal, nested: true), expected)
  }

  func testKeptWithoutWorkAsksNothing() async {
    let api = RepositoriesAPIFake()
    await api.set(removal: .success([
      .init(repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0, kept: true)
    ]))
    let findings = await makeRepositoriesStore(api).removalFindings("project-1", path: path)
    XCTAssertFalse(findings.needsAttention)
    XCTAssertNil(findings.confirmation)
  }

  func testCleanKeptRepositoryIsNamedButNotConfirmed() async throws {
    let api = RepositoriesAPIFake()
    await api.set(list: .success(RepositorySamples.list(
      .folder, ["api", "docs", "web-app"].map { RepositorySamples.repository($0) })))
    let kept = WorktreeRemovalRepository(
      repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0, kept: true)
    let clean = WorktreeRemovalRepository(
      repositoryId: "docs", name: "docs", uncommitted: 0, unpushed: 0)
    let risky = WorktreeRemovalRepository(
      repositoryId: "web-app", name: "web-app", uncommitted: 3, unpushed: 2)
    await api.set(removal: .success([kept, clean, risky]))
    let store = makeRepositoriesStore(api)
    let mixed = await store.removalRisk("project-1", path: path)
    XCTAssertEqual(mixed?.confirmation, work(3))
    XCTAssertEqual(
      mixed.flatMap(RepositoriesStrings.removal)?.components(separatedBy: "\n").dropFirst(),
      ["web-app: 2 commits, 3 changed files", "api: Folder stays"])

    await api.set(removal: .success([kept, clean]))
    let onlyKept = await store.removalRisk("project-1", path: path)
    XCTAssertEqual(onlyKept.flatMap(RepositoriesStrings.removal), "api: Folder stays")
    let gateway = RemovalGatewayFake(refusals: 0), prompt = WorktreeRemovalPrompt()
    let (controller, lease, request) = panel(gateway)
    await prompt.start(request, lease: lease, controller: controller) { _ in onlyKept }
    let question = try XCTUnwrap(prompt.question)
    XCTAssertEqual(question.message, "api: Folder stays")
    await prompt.confirm(question, controller: controller) { _ in nil }
    let sent = await confirmations(gateway)
    XCTAssertEqual(sent, [nil])
  }

  // MARK: Deleting the threads of a worktree

  private func lifecycle(
    _ api: ThreadLifecycleRemoteAPIFake, finds: WorktreeRemovalFindings?
  ) -> ThreadLifecycleController {
    let selection = ThreadLifecycleTransportSelection(
      access: ThreadLifecycleTestValues.access(), api: api)
    let controller = ThreadLifecycleController(
      gateway: SelectedThreadSessionGateway { selection }, inspectRemoval: { _, _, _ in finds })
    controller.activate(ThreadLifecycleTestValues.target())
    return controller
  }

  private func command(_ work: [ConfirmedRepositoryWork]?) -> ThreadRemoteCommand {
    .deleteWorktreeGroup(
      projectID: "project-1", worktreePath: path, threadIDs: ["thread-1"],
      confirmedRepositoryWork: work)
  }

  private func ask(_ controller: ThreadLifecycleController, _ findings: WorktreeRemovalFindings?) {
    controller.deleteWorktreeGroup(
      projectID: "project-1", worktreePath: path, threadIDs: ["thread-1"], findings: findings)
  }

  func testThreadRemovalSendsNothingBeforeConfirmation() async {
    let api = ThreadLifecycleRemoteAPIFake(), controller = lifecycle(api, finds: nil)
    ask(controller, findings(3))
    controller.cancelDestructiveIntent()
    await controller.confirmDestructiveIntent()
    let none = await api.commands()
    XCTAssertTrue(none.isEmpty)
    // A failed check and an unlisted worktree carry no confirmation.
    ask(controller, WorktreeRemovalFindings(failure: .init()))
    await controller.confirmDestructiveIntent()
    ask(controller, nil)
    await controller.confirmDestructiveIntent()
    let commands = await api.commands()
    XCTAssertEqual(commands, [command(nil), command(nil)])
  }

  func testRefusedThreadRemovalAsksAgainWithTheNewCounts() async throws {
    let api = ThreadLifecycleRemoteAPIFake(), controller = lifecycle(api, finds: findings(5))
    await api.setOutcome(.transport(.http(statusCode: 409, code: "repository_work_at_risk")))
    ask(controller, findings(3))
    await controller.confirmDestructiveIntent()
    XCTAssertNil(controller.lastOutcome)
    let message = ThreadLifecycleDestructivePresentation.message(controller.pendingDestructiveIntent)
    let atRisk = try XCTUnwrap(RepositoriesStrings.removal(findings(5)))
    XCTAssertEqual(message?.hasSuffix("\n\n" + atRisk), true)
    await api.setOutcome(.success)
    await controller.confirmDestructiveIntent()
    let commands = await api.commands()
    XCTAssertEqual(commands, [command(work(3)), command(work(5))])
    XCTAssertEqual(controller.lastOutcome, .succeeded(.deleteWorktreeGroup))
  }

  func testRefusalWithoutANewListIsReported() async {
    let api = ThreadLifecycleRemoteAPIFake()
    let controller = lifecycle(api, finds: WorktreeRemovalFindings(failure: .init()))
    await api.setOutcome(.transport(.http(statusCode: 409, code: "repository_work_at_risk")))
    ask(controller, findings(3))
    await controller.confirmDestructiveIntent()
    XCTAssertNil(controller.pendingDestructiveIntent)
    XCTAssertEqual(
      controller.lastOutcome,
      .failed(
        .deleteWorktreeGroup, .rejected(statusCode: 409, code: "repository_work_at_risk")))
  }

  // MARK: Git panel

  private func panel(_ gateway: RemovalGatewayFake)
    -> (GitOperationsController, ProjectWorkspaceLease, GitRemoveWorktreeRequest)
  {
    let context = makeGitOperationsContext(location: .posix(path: "/acme-workspace"))
    let controller = GitOperationsController(gateway: gateway)
    controller.activate(context)
    return (
      controller, context.lease, .init(projectLocation: context.lease.location, path: path)
    )
  }

  private func confirmations(_ gateway: RemovalGatewayFake) async -> [[ConfirmedRepositoryWork]?] {
    await gateway.requests.compactMap {
      guard case .gitRemoveWorktree(let request) = $0 else { return nil }
      return .some(request.confirmedRepositoryWork)
    }
  }

  func testPanelSendsTheListOnlyAfterItWasShownAndAsksAgain() async throws {
    let gateway = RemovalGatewayFake(refusals: 1), prompt = WorktreeRemovalPrompt()
    let (controller, lease, request) = panel(gateway)
    await prompt.start(request, lease: lease, controller: controller) { _ in self.findings(3) }
    let first = try XCTUnwrap(prompt.question)
    XCTAssertEqual(first.findings, findings(3))
    var sent = await confirmations(gateway)
    XCTAssertTrue(sent.isEmpty)
    await prompt.confirm(first, controller: controller) { _ in self.findings(5) }
    let second = try XCTUnwrap(prompt.question)
    XCTAssertEqual(second.message, RepositoriesStrings.removal(findings(5)))
    sent = await confirmations(gateway)
    XCTAssertEqual(sent, [work(3)])
    await prompt.confirm(second, controller: controller) { _ in nil }
    sent = await confirmations(gateway)
    XCTAssertEqual(sent, [work(3), work(5)])
    XCTAssertNil(prompt.question)
  }

  func testPanelShowsWorkThatAppearedAfterAnUnlistedConfirmation() async throws {
    let gateway = RemovalGatewayFake(refusals: 1), prompt = WorktreeRemovalPrompt()
    let (controller, lease, request) = panel(gateway)
    await prompt.start(request, lease: lease, controller: controller) { _ in nil }
    XCTAssertNil(prompt.question)
    let pending = try XCTUnwrap(controller.state.pendingConfirmation)
    await controller.confirmPendingMutation()
    await prompt.askAgainIfRefused(pending, controller: controller) { _ in self.findings(1) }
    let sent = await confirmations(gateway)
    XCTAssertEqual(sent, [nil])
    XCTAssertEqual(prompt.question?.findings, findings(1))
  }

  func testPanelConfirmsNothingAfterAFailedCheck() async throws {
    let gateway = RemovalGatewayFake(refusals: 0), prompt = WorktreeRemovalPrompt()
    let (controller, lease, request) = panel(gateway)
    await prompt.start(request, lease: lease, controller: controller) { _ in
      WorktreeRemovalFindings(failure: .init())
    }
    let question = try XCTUnwrap(prompt.question)
    await prompt.confirm(question, controller: controller) { _ in nil }
    let sent = await confirmations(gateway)
    XCTAssertEqual(sent, [nil])
  }
}
