import XCTest

@testable import App

private actor ReviewReadFake: ProjectWorkspaceGateway {
  var status: Result<ProjectGitStatus, any Error>
  private(set) var diffs: [String] = []

  init(_ status: Result<ProjectGitStatus, any Error>) { self.status = status }

  func set(_ status: ProjectGitStatus) { self.status = .success(status) }

  func getGitStatus(detail: ProjectGitStatusDetail?, lease: ProjectWorkspaceLease) async throws
    -> ProjectGitStatus
  { try status.get() }

  func getGitDiff(filePath: String?, staged: Bool, lease: ProjectWorkspaceLease) async throws
    -> ProjectGitDiffResult
  {
    diffs.append("\(lease.location.displayPath):\(filePath ?? "")")
    return ProjectGitDiffResult(diff: "diff")
  }
}

private actor ReviewOperationsFake: GitOperationsGateway {
  private(set) var requests: [GitOperationRequest] = []

  func call(_ request: GitOperationRequest, lease: ProjectWorkspaceLease) async throws
    -> GitOperationResult
  {
    requests.append(request)
    if case .gitCommit = request {
      return .commit(GitCommitResult(hash: "abc", message: "Subject"))
    }
    return .omitted
  }
}

@MainActor
final class RepositoryReviewTests: XCTestCase {
  private var operations = ReviewOperationsFake()
  private var readers: [String: ReviewReadFake] = [:]

  private func review(_ statuses: [String: Result<ProjectGitStatus, any Error>], drift: String? = nil) async
    -> RepositoryReviewModel
  {
    operations = ReviewOperationsFake()
    readers = statuses.mapValues { ReviewReadFake($0) }
    let (operations, readers) = (operations, readers)
    let model = RepositoryReviewModel { repository in
      let context = makeGitOperationsContext(location: repository.location)
      return RepositoryReviewUnit(
        repository: repository, reader: ProjectGitReadController(gateway: readers[repository.id]!),
        operations: GitOperationsController(gateway: operations),
        readContext: { context }, operateContext: { context })
    }
    model.synchronize(.worktree(statuses.keys.sorted().map { RepositorySamples.checkout($0) }))
    await model.refresh()
    return model
  }

  // MARK: Moving a thread

  private let movable = RepositorySamples.list(
    .folder, [RepositorySamples.repository("api"), RepositorySamples.repository("web-app")])
  private let moved = MovedThread(
    threadId: "thread-1", worktreePath: "/worktrees/feature", branch: "feature")

  private func move(
    _ statuses: [String: Result<ProjectGitStatus, any Error>], withChanges: Bool
  ) async -> RepositoryMove {
    let review = await review(statuses)
    return RepositoryMove(withChanges: withChanges, review: review) { _ in
      RepositorySamples.branches(["main"], remote: ["main"])
    }
  }

  func testMoveWithChangesTakesTheChangedRepositoriesAndRepeatsAnUncertainMove() async throws {
    let api = RepositoriesAPIFake(), store = makeRepositoriesStore(api)
    let threads = ThreadLifecycleRemoteAPIFake(), setup = moveSetup(threads)
    await api.set(moves: [.failure(URLError(.networkConnectionLost)), .success(moved)])
    let move = await move(
      [
        "api": .success(RepositorySamples.status()),
        "web-app": .success(
          RepositorySamples.status(unstaged: [RepositorySamples.change("README.md")])),
      ], withChanges: true)
    await move.read(movable)
    XCTAssertFalse(move.isChoosing)
    XCTAssertEqual(move.changed.map(\.id), ["web-app"])
    let first = await move.move(threadID: "thread-1", in: movable, store: store, setup: setup)
    XCTAssertFalse(first)
    XCTAssertEqual(move.failure, RepositoriesStrings.uncertain)
    let commandsAfterFailure = await threads.commands()
    XCTAssertTrue(commandsAfterFailure.isEmpty)
    let second = await move.move(threadID: "thread-1", in: movable, store: store, setup: setup)
    XCTAssertTrue(second)
    let again = await move.move(threadID: "thread-1", in: movable, store: store, setup: setup)
    XCTAssertTrue(again)
    let commands = await threads.commands()
    XCTAssertEqual(
      commands, [.prepareWorktree(projectID: "project-1", worktreePath: "/worktrees/feature")])
    let requests = await api.moveRequests
    XCTAssertEqual(requests.map(\.selections), Array(
      repeating: [.init(repositoryId: "web-app", baseBranch: "feature")], count: 2),
      "The branch comes from the status that was just read, not from the older list")
    XCTAssertEqual(Set(requests.map(\.operationKey)).count, 1)
    let body = try RepositoriesRemoteV3Contract.request(
      "moveThreadToRepositoryWorktree", requests[0],
      codec: RemoteRootCodecs.procedureU2EMoveThreadToRepositoryWorktreeU2ERequest)
    XCTAssertTrue(String(decoding: body, as: UTF8.self).contains(#""withChanges":true"#))
  }

  @MainActor private final class LeaseBox { var lease = ThreadLifecycleTestValues.lease() }

  private func moveSetup(_ api: ThreadLifecycleRemoteAPIFake, lease: LeaseBox = LeaseBox())
    -> RepositoryMoveSetup
  {
    let selection = ThreadLifecycleTransportSelection(
      access: ThreadLifecycleTestValues.access(), api: api)
    return RepositoryMoveSetup(
      target: ThreadLifecycleTestValues.target(),
      lifecycle: ThreadLifecycleController(gateway: SelectedThreadSessionGateway { selection }),
      currentLease: { lease.lease })
  }

  private func cleanMove(_ api: RepositoriesAPIFake, setup: RepositoryMoveSetup) async
    -> (move: RepositoryMove, done: Bool)
  {
    let move = await move([:], withChanges: false)
    let done = await move.move(
      threadID: "thread-1", in: movable, store: makeRepositoriesStore(api), setup: setup)
    return (move, done)
  }

  func testRefusedMoveStartsNoSetup() async {
    let api = RepositoriesAPIFake(), threads = ThreadLifecycleRemoteAPIFake()
    await api.set(moves: [
      .failure(
        RemoteClientError(message: "refused", status: 409, code: "repository_worktree_failed"))
    ])
    let result = await cleanMove(api, setup: moveSetup(threads))
    XCTAssertFalse(result.done)
    XCTAssertEqual(result.move.failure, "refused")
    let commands = await threads.commands()
    XCTAssertTrue(commands.isEmpty)
  }

  func testSetupFailureKeepsTheMove() async {
    let api = RepositoriesAPIFake(), threads = ThreadLifecycleRemoteAPIFake()
    await api.set(moves: [.success(moved)])
    await threads.setOutcome(
      .transport(.http(statusCode: 502, code: "worktree_setup_failed")))
    let result = await cleanMove(api, setup: moveSetup(threads))
    XCTAssertTrue(result.done)
    XCTAssertNil(result.move.failure)
    XCTAssertNotNil(result.move.setupFailure)
    let commands = await threads.commands()
    XCTAssertEqual(commands.count, 1)
  }

  func testLeaseChangeDuringTheMoveStartsNoSetup() async {
    let api = RepositoriesAPIFake(), threads = ThreadLifecycleRemoteAPIFake()
    let lease = LeaseBox()
    await api.set(moves: [.success(moved)])
    await api.set(onMove: { @MainActor in
      lease.lease = ThreadLifecycleTestValues.lease(generation: 2)
    })
    let result = await cleanMove(api, setup: moveSetup(threads, lease: lease))
    XCTAssertTrue(result.done)
    XCTAssertNil(result.move.setupFailure)
    let commands = await threads.commands()
    XCTAssertTrue(commands.isEmpty)
  }

  func testMoveSaysWhereChangesAlsoStayed() async throws {
    let api = RepositoriesAPIFake()
    var answer = moved
    await api.set(moves: [.success(answer)])
    let plain = await cleanMove(api, setup: moveSetup(ThreadLifecycleRemoteAPIFake()))
    XCTAssertNil(plain.move.notice)

    answer = try RepositoriesRemoteV3Contract.result(
      "moveThreadToRepositoryWorktree",
      Data(
        """
        {"ok":true,"result":{"threadId":"thread-1","worktreePath":"/worktrees/feature",
        "branch":"feature","changesKeptIn":["api","web-app"]}}
        """.utf8),
      codec: RemoteRootCodecs.procedureU2EMoveThreadToRepositoryWorktreeU2EResult)
    await api.set(moves: [.success(answer)])
    let kept = await cleanMove(api, setup: moveSetup(ThreadLifecycleRemoteAPIFake()))
    XCTAssertEqual(
      kept.move.notice,
      .init(
        title: RepositoriesStrings.movedTo("feature"),
        message: "Changes also remain in the original folder of api, web-app."))

    // With a failed setup, one alert says both.
    let threads = ThreadLifecycleRemoteAPIFake()
    await threads.setOutcome(.transport(.http(statusCode: 502, code: "worktree_setup_failed")))
    let both = await cleanMove(api, setup: moveSetup(threads))
    XCTAssertEqual(both.move.notice?.title, ThreadLifecycleStrings.actionFailed)
    XCTAssertEqual(
      both.move.notice?.message,
      [both.move.setupFailure ?? "", RepositoriesStrings.changesKept("api, web-app")]
        .joined(separator: "\n\n"))
  }

  func testMoveNamesARepositoryWhoseChangesCouldNotBeRead() async {
    let move = await move(
      [
        "api": .failure(URLError(.timedOut)), "web-app": .success(RepositorySamples.status()),
      ], withChanges: true)
    await move.read(movable)
    XCTAssertTrue(move.isChoosing)
    XCTAssertEqual(move.unreadable, ["api"])
  }

  func testCleanMoveLetsTheUserChoose() async {
    let api = RepositoriesAPIFake()
    await api.set(moves: [.success(moved)])
    let move = await move([:], withChanges: false)
    XCTAssertTrue(move.isChoosing)
    move.choices.toggle(movable.repositories[0], in: movable)
    let done = await move.move(threadID: "thread-1", in: movable, store: makeRepositoriesStore(api), setup: nil)
    XCTAssertTrue(done)
    let requests = await api.moveRequests
    XCTAssertEqual(requests.first?.selections, [.init(repositoryId: "web-app", baseBranch: "origin/main")])
  }

  func testSamePathInTwoRepositoriesStaysApart() async {
    let change = RepositorySamples.change("README.md")
    let review = await review([
      "api": .success(RepositorySamples.status(unstaged: [change])),
      "web-app": .success(RepositorySamples.status(unstaged: [change])),
    ])
    XCTAssertEqual(review.listed.map(\.id), ["api", "web-app"])
    let web = review.unit("web-app")!
    await review.select(change, in: web)
    XCTAssertEqual(review.selection?.repositoryID, "web-app")
    let webDiffs = await readers["web-app"]!.diffs, apiDiffs = await readers["api"]!.diffs
    XCTAssertEqual(webDiffs, ["/worktrees/feature/web-app:README.md"])
    XCTAssertTrue(apiDiffs.isEmpty)

    await review.perform(.gitStage, on: change, in: web)
    let requests = await operations.requests
    XCTAssertEqual(requests.map(\.ownerLocation.displayPath), ["/worktrees/feature/web-app"])

    // A revert waits for its confirmation, in its own repository.
    await review.perform(.gitRevert, on: change, in: review.unit("api")!)
    XCTAssertEqual(review.pendingConfirmation?.id, "api")
    let afterRevert = await operations.requests
    XCTAssertEqual(afterRevert.count, 1)
  }

  func testCommitNeedsOneNamedRepository() async {
    let staged = RepositorySamples.change("main.swift", staged: true)
    let review = await review([
      "api": .success(RepositorySamples.status(staged: [staged])),
      "web-app": .success(RepositorySamples.status(staged: [staged])),
    ])
    review.commitMessage = "Subject"
    XCTAssertEqual(review.committable.count, 2)
    await review.commit()
    var requests = await operations.requests
    XCTAssertTrue(requests.isEmpty)
    review.filter = "web-app"
    await review.commit()
    requests = await operations.requests
    XCTAssertEqual(
      requests,
      [
        .gitCommit(
          .init(projectLocation: .posix(path: "/worktrees/feature/web-app"), message: "Subject"))
      ])
    XCTAssertEqual(review.commitMessage, "")
  }

  func testLeftBranchIsListedAndCannotBeCommitted() async {
    let staged = RepositorySamples.change("main.swift", staged: true)
    let review = await review([
      "api": .success(RepositorySamples.status(branch: "main", staged: [staged])),
      "web-app": .success(RepositorySamples.status()),
    ])
    XCTAssertEqual(review.listed.map(\.id), ["api"])
    XCTAssertTrue(review.committable.isEmpty)
    review.filter = "api"
    XCTAssertNil(review.commitTarget)
    var restored: [String] = []
    let reader = readers["api"]!
    await review.restoreBranch(of: review.unit("api")!) { id in
      restored.append(id)
      await reader.set(RepositorySamples.status(staged: [staged]))
    }
    XCTAssertEqual(restored, ["api"])
    XCTAssertEqual(review.commitTarget?.id, "api")
    XCTAssertEqual(
      RepositoriesStrings.drift(from: "feature", to: "HEAD"),
      RepositoriesStrings.detachedInstead("feature"))
  }

  func testUnreadableRepositoryIsAFailureNotAnEmptyOne() async {
    let review = await review([
      "api": .success(RepositorySamples.status()),
      "web-app": .failure(ProjectSessionGatewayError.transport(nil)),
    ])
    XCTAssertTrue(review.listed.isEmpty)
    XCTAssertEqual(review.failed.map(\.id), ["web-app"])
    XCTAssertFalse(review.isLoading)
  }

  func testPolicyHidesInitializeAndSingleCheckoutRemoval() {
    let policy = RepositoryGitPolicy(allowsInit: false, allowsWorktreeRemoval: false)
    XCTAssertFalse(policy.offers(.gitInit))
    XCTAssertFalse(policy.offers(.gitRemoveWorktree))
    XCTAssertTrue(policy.offers(.gitPruneWorktrees))
    XCTAssertTrue(RepositoryGitPolicy().offers(.gitInit))
  }

  func testFilePathInTheWorkspace() {
    let workspace = ProjectLocation.posix(path: "/worktrees/feature")
    XCTAssertEqual(
      ProjectLocation.posix(path: "/worktrees/feature/api").relativePath(of: "a.txt", in: workspace),
      "api/a.txt")
    XCTAssertNil(
      ProjectLocation.posix(path: "/worktrees/feature-2").relativePath(of: "a.txt", in: workspace))
  }

  // MARK: Rewind

  func testRewindGroupsFilesByRepository() {
    let files = [
      RichCheckpointChangedFile(path: "README.md", oldPath: nil, status: "modified", repositoryID: "web-app"),
      RichCheckpointChangedFile(path: "README.md", oldPath: nil, status: "modified", repositoryID: "api"),
      RichCheckpointChangedFile(path: "README.md", oldPath: nil, status: "modified", repositoryID: "api"),
      RichCheckpointChangedFile(path: "README.md", oldPath: nil, status: "modified"),
    ]
    let groups = RepositoryChangedFiles.group(
      files, repositories: ["api", "web-app"].map { RepositorySamples.repository($0) },
      projectName: "acme-workspace")
    XCTAssertEqual(groups.map(\.name), ["api", "web-app", "acme-workspace"])
    XCTAssertEqual(groups.map(\.files.count), [1, 1, 1])
  }

  private func turn(_ id: String, base: String, saved: [String]?, files: [String?] = [])
    -> RichCheckpoint
  {
    RichCheckpoint(
      threadID: "thread-1", checkpointItemID: id, ref: "refs/\(id)", commit: "abc",
      capturedAt: "2026-01-01T00:00:0\(id.suffix(1))Z", baseCheckpointItemID: base,
      baseRef: "refs/\(base)",
      changedFiles: files.map {
        .init(path: "README.md", oldPath: nil, status: "modified", repositoryID: $0)
      }, baseRepositoryIDs: saved)
  }

  func testRewindLeavesRepositoriesAddedLater() {
    let checkouts = ["", "api", "web-app"].map { RepositorySamples.checkout($0) }
    let rewind = RewindRepositories(
      repositories: ["", "api", "web-app"].map { RepositorySamples.repository($0) },
      projectName: "acme-workspace",
      current: ThreadRepositoryScope.worktree(checkouts).repositories)
    let files = [nil, "api", "web-app"].map {
      RichCheckpointChangedFile(path: "README.md", oldPath: nil, status: "modified", repositoryID: $0)
    }
    func lines(_ turns: [RichCheckpoint], _ files: [RichCheckpointChangedFile]) -> [String]? {
      rewind.message(to: "item-1", files: files, turns: turns)?.components(separatedBy: "\n")
    }
    let restored = [
      RepositoriesStrings.rewindSummary, "acme-workspace: 1 changed file", "api: 1 changed file",
    ]
    let known = turn("item-2", base: "item-1", saved: ["", "api"])
    let later = turn("item-3", base: "item-2", saved: ["", "api", "web-app"])
    XCTAssertEqual(
      lines([later, known], files), restored + ["Added later and left as they are: web-app"])
    XCTAssertEqual(lines([known], []), ["Added later and left as they are: web-app"])
    // Without the turn or its field, as before.
    let all = restored + ["web-app: 1 changed file"]
    XCTAssertEqual(lines([later], files), all)
    XCTAssertEqual(lines([turn("item-2", base: "item-1", saved: nil)], files), all)
    XCTAssertNil(lines([], []))
  }

  func testBothRewindsUseTheSavedRepositoriesOfTheirTarget() {
    let rewind = RewindRepositories(
      repositories: [RepositorySamples.repository("api")], projectName: "acme-workspace",
      current: [
        .init(id: "api", name: "api", location: .posix(path: "/worktrees/feature/api")),
        .init(id: "docs", name: "docs", location: .posix(path: "/worktrees/feature/docs")),
      ])
    let turns = [turn("item-2", base: "item-1", saved: ["api"], files: ["api", "docs"])]
    let expected = [
      RepositoriesStrings.rewindSummary, "api: 1 changed file",
      RepositoriesStrings.addedLater("docs"),
    ].joined(separator: "\n")
    let items = ["item-1", "item-2"].map {
      RichRuntimeItem(
        id: $0, type: RichItemType.userMessage, state: .completed, payload: nil, streams: [:],
        parentItemID: nil)
    }
    XCTAssertEqual(rewind.message(from: "item-1", items: items, turns: turns), expected)
    let checkpoint = RichCheckpoint(
      threadID: "thread-1", checkpointItemID: "item-1", ref: "refs/item-1", commit: "abc",
      capturedAt: "2026-01-01T00:00:01Z", baseCheckpointItemID: nil, baseRef: nil,
      changedFiles: nil)
    XCTAssertEqual(
      rewind.message(
        to: checkpoint.id, files: RepositoryChangedFiles.after(checkpoint, turns: turns),
        turns: turns), expected)
  }

  func testSavedRepositoriesAreAnOptionalTurnField() throws {
    var turn: [String: RichJSON] = [
      "threadId": .string("thread-1"), "checkpointItemId": .string("item-2"),
      "ref": .string("refs/2"), "commit": .string("abc"),
      "capturedAt": .string("2026-01-01T00:00:00Z"), "baseCheckpointItemId": .string("item-1"),
      "baseRef": .string("refs/1"), "changedFiles": .array([]),
    ]
    XCTAssertNil(try RichCheckpointDecoder.decode(.object(turn)).baseRepositoryIDs)
    turn["baseRepositoryIds"] = .array([.string(""), .string("api")])
    XCTAssertEqual(try RichCheckpointDecoder.decode(.object(turn)).baseRepositoryIDs, ["", "api"])
    // The generated host contract keeps the field.
    let list = RichJSON.object(["checkpoints": .array([]), "turns": .array([.object(turn)])])
    let answer = try GeneratedRemoteV3Contract.richProcedureResult(
      .listFileCheckpoints,
      envelope: try JSONEncoder().encode(RichJSON.object(["result": list])))
    let turns = try RichCheckpointDecoder.decodeList(
      try XCTUnwrap(answer?.objectValue?["turns"]))
    XCTAssertEqual(turns.first?.baseRepositoryIDs, ["", "api"])
    turn["baseRepositoryIds"] = .array([.bool(true)])
    XCTAssertThrowsError(try RichCheckpointDecoder.decode(.object(turn)))
    // The three older fields still come together or not at all.
    turn["baseRepositoryIds"] = nil
    turn["baseRef"] = nil
    XCTAssertThrowsError(try RichCheckpointDecoder.decode(.object(turn)))
  }

  // MARK: Approval

  private func request(_ details: RichJSON?) -> RichOpenRequest {
    RichOpenRequest(
      requestID: .text("r1"), threadID: "thread-1", type: .toolCallApproval,
      payload: .init(
        summary: "Add a repository", details: details,
        options: [
          .init(optionID: "allow_once", label: "Allow", description: nil),
          .init(optionID: "deny", label: "Deny", description: nil),
        ], multiSelect: nil),
      receivedAtMilliseconds: 0)
  }

  func testAddRepositoryApprovalMapsToItsOwnButtons() {
    let addition = AddRepositoryRequest(
      request(.object([
        "kind": .string("add_repository"), "name": .string("web-app"),
        "reason": .string("The client uses this endpoint."),
      ])))
    XCTAssertEqual(addition?.name, "web-app")
    XCTAssertEqual(addition?.reason, "The client uses this endpoint.")
    XCTAssertEqual(addition?.allowOptionID, "allow_once")
    XCTAssertEqual(addition?.denyOptionID, "deny")
    XCTAssertNil(AddRepositoryRequest(request(.object(["kind": .string("command")]))))
    XCTAssertNil(AddRepositoryRequest(request(nil)))
  }
}
