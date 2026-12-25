import XCTest

@testable import App

@MainActor
final class ThreadLifecycleControllerTests: XCTestCase {
  func testConcurrentOperationsExecuteInSubmissionOrder() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    await api.blockNextCall()
    let controller = makeController(api: api)
    controller.activate(ThreadLifecycleTestValues.target())

    let rename = Task { await controller.rename(to: "First") }
    await api.waitUntilBlocked()
    let done = Task { await controller.setDone(true) }
    await Task.yield()
    let blockedCommands = await api.commands()
    XCTAssertEqual(blockedCommands, [.rename(title: "First")])
    XCTAssertTrue(controller.isBusy)
    XCTAssertEqual(controller.queuedOperationCount, 2)

    await api.releaseBlockedCall()
    await rename.value
    await done.value

    let completedCommands = await api.commands()
    XCTAssertEqual(completedCommands, [.rename(title: "First"), .setDone(true)])
    XCTAssertFalse(controller.isBusy)
    XCTAssertEqual(controller.queuedOperationCount, 0)
    XCTAssertEqual(controller.lastOutcome, .succeeded(.setDone))
  }

  func testAmbiguityRefreshesExactlyOnceWithoutRetry() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    await api.setOutcome(.transport(.ambiguousOutcome))
    let refresh = ThreadLifecycleRefreshSpy()
    let controller = makeController(api: api, refresh: refresh)
    controller.activate(ThreadLifecycleTestValues.target())

    await controller.rename(to: "Possibly Renamed")

    let commands = await api.commands()
    XCTAssertEqual(commands.count, 1)
    XCTAssertEqual(refresh.leases, [ThreadLifecycleTestValues.lease()])
    XCTAssertEqual(
      controller.lastOutcome,
      .failed(.rename, .ambiguousOutcome)
    )
  }

  func testClosingAnUnconfirmedLaunchSerializesDeleteAfterCreate() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    await api.blockNextCall()
    let controller = makeController(api: api)
    let target = ThreadLifecycleTestValues.target()
    controller.activate(target)
    let request = ThreadLifecycleTestValues.relaunch()
    let launch = Task { await controller.relaunch(request, target: target, commandID: "original-launch") }
    await api.waitUntilBlocked()
    // Retiring a not-yet-adopted side chat reuses this owner while revoking
    // its launch completion. Cleanup must still wait behind its accepted write.
    controller.activate(target)
    controller.delete()
    let cleanup = Task { await controller.confirmDestructiveIntent() }
    await Task.yield()
    let pending = await api.commands()
    XCTAssertEqual(pending, [.start(request)])
    await api.releaseBlockedCall()
    await launch.value
    await cleanup.value
    let completed = await api.commands()
    XCTAssertEqual(completed, [.start(request), .delete])
    XCTAssertEqual(controller.lastOutcome, .succeeded(.delete))
    XCTAssertNil(controller.target)
  }

  func testSuccessAndDeterministicFailureDoNotForceRefresh() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    let refresh = ThreadLifecycleRefreshSpy()
    let controller = makeController(api: api, refresh: refresh)
    controller.activate(ThreadLifecycleTestValues.target())

    await controller.setPinned(true)
    XCTAssertTrue(refresh.leases.isEmpty)

    await api.setOutcome(.transport(.http(statusCode: 409, code: "conflict")))
    await controller.rename(to: "Rejected")
    XCTAssertTrue(refresh.leases.isEmpty)
    XCTAssertEqual(
      controller.lastOutcome,
      .failed(.rename, .rejected(statusCode: 409, code: "conflict"))
    )
  }

  func testThreadSwitchSuppressesStaleCompletionAndRefresh() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    await api.blockNextCall()
    let refresh = ThreadLifecycleRefreshSpy()
    let controller = makeController(api: api, refresh: refresh)
    controller.activate(ThreadLifecycleTestValues.target(threadID: "thread-old"))
    let mutation = Task { await controller.rename(to: "Old") }

    await api.waitUntilBlocked()
    controller.activate(ThreadLifecycleTestValues.target(threadID: "thread-new"))
    await api.releaseBlockedCall()
    await mutation.value

    XCTAssertEqual(controller.target, ThreadLifecycleTestValues.target(threadID: "thread-new"))
    XCTAssertNil(controller.lastOutcome)
    XCTAssertTrue(refresh.leases.isEmpty)
  }

  func testCapturedRowTargetCannotBeRetargetedBeforeTaskStarts() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    let controller = makeController(api: api)
    let first = ThreadLifecycleTestValues.target(threadID: "thread-first")
    let second = ThreadLifecycleTestValues.target(threadID: "thread-second")

    controller.activate(first)
    controller.activate(second)
    await controller.setPinned(true, target: first)
    await controller.setDone(true, target: second)

    let threadIDs = await api.threadIDs()
    XCTAssertEqual(threadIDs, ["thread-first", "thread-second"])
    XCTAssertEqual(controller.target, second)
    XCTAssertEqual(controller.lastOutcome, .succeeded(.setDone))
  }

  func testStaleAmbiguityDoesNotRefreshReplacementThread() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    await api.setOutcome(.transport(.ambiguousOutcome))
    await api.blockNextCall()
    let refresh = ThreadLifecycleRefreshSpy()
    let controller = makeController(api: api, refresh: refresh)
    controller.activate(ThreadLifecycleTestValues.target(threadID: "thread-old"))
    let mutation = Task { await controller.rename(to: "Old") }

    await api.waitUntilBlocked()
    controller.activate(ThreadLifecycleTestValues.target(threadID: "thread-new"))
    await api.releaseBlockedCall()
    await mutation.value

    XCTAssertTrue(refresh.leases.isEmpty)
    XCTAssertNil(controller.lastOutcome)
  }

  func testDestructiveActionsRequireExplicitIntentConfirmation() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    let controller = makeController(api: api)
    let target = ThreadLifecycleTestValues.target()
    controller.activate(target)

    controller.archive()
    XCTAssertEqual(controller.pendingDestructiveIntent, .archive(target: target))
    let commandsBeforeConfirmation = await api.commands()
    XCTAssertTrue(commandsBeforeConfirmation.isEmpty)
    let confirmed = try XCTUnwrap(controller.takePendingDestructiveIntent())
    controller.cancelDestructiveIntent()
    await controller.confirmDestructiveIntent(confirmed)
    let commandsAfterConfirmation = await api.commands()
    XCTAssertEqual(commandsAfterConfirmation, [.archive])
    XCTAssertNil(controller.pendingDestructiveIntent)

    controller.deleteWorktreeGroup(
      projectID: "project-1",
      worktreePath: "worktree",
      threadIDs: ["thread-1", "thread-2"]
    )
    controller.cancelDestructiveIntent()
    XCTAssertNil(controller.pendingDestructiveIntent)
    let commandsAfterCancellation = await api.commands()
    XCTAssertEqual(commandsAfterCancellation, [.archive])
  }

  func testStartAndRelaunchUseTheirTypedControllerPaths() async throws {
    let api = ThreadLifecycleRemoteAPIFake()
    let controller = makeController(api: api)
    controller.activate(ThreadLifecycleTestValues.target())

    await controller.start(ThreadLifecycleTestValues.startExisting())
    await controller.relaunch(ThreadLifecycleTestValues.relaunch())

    let starts = await api.starts()
    let commands = await api.commands()
    XCTAssertEqual(starts.count, 1)
    XCTAssertEqual(commands, [.start(ThreadLifecycleTestValues.relaunch())])
    XCTAssertEqual(controller.lastStartedThreadID, "thread-1")
  }

  func testLinkedWorktreeThreadIDsIncludesArchivedSiblingsAndNormalizesPaths() {
    func thread(_ id: String, projectID: String, worktreePath: String?, archived: Bool = false)
      -> RemoteThread
    {
      RemoteThread(
        id: id,
        projectId: projectID,
        title: id,
        agentKind: "codex",
        config: ThreadConfig(model: "default"),
        status: "inactive",
        attention: "none",
        worktreePath: worktreePath,
        archived: archived,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z"
      )
    }

    let threads = [
      thread("t1", projectID: "p-win", worktreePath: "C:\\Repo\\WT\\"),
      thread("t-archived", projectID: "p-win", worktreePath: "c:/repo/wt", archived: true),
      thread("t-other", projectID: "p-other", worktreePath: "C:\\Repo\\WT", archived: true),
      thread("t-posix", projectID: "p-posix", worktreePath: "/repo/WT/"),
      thread("t-posix-lower", projectID: "p-posix", worktreePath: "/repo/wt", archived: true),
    ]

    XCTAssertEqual(
      ProjectThreadsView.linkedWorktreeThreadIDs(
        in: threads,
        projectID: "p-win",
        worktreePath: "C:\\repo\\wt",
        caseInsensitive: true,
        seedIDs: ["t1"]
      ),
      ["t1", "t-archived"]
    )
    XCTAssertEqual(
      ProjectThreadsView.linkedWorktreeThreadIDs(
        in: threads,
        projectID: "p-posix",
        worktreePath: "/repo/WT",
        caseInsensitive: false
      ),
      ["t-posix"]
    )
  }

  func testWorktreeGroupDestructivePresentationDisclosesWorktreeAndThreadCount() {
    let target = ThreadLifecycleTestValues.target()
    let one = ThreadLifecycleDestructiveIntent.deleteWorktreeGroup(
      target: target,
      projectID: "p1",
      worktreePath: "/wt/a",
      threadIDs: ["t1"],
      findings: nil
    )
    let three = ThreadLifecycleDestructiveIntent.deleteWorktreeGroup(
      target: target,
      projectID: "p1",
      worktreePath: "/wt/a",
      threadIDs: ["t1", "t2", "t-archived"],
      findings: nil
    )

    XCTAssertEqual(
      ThreadLifecycleDestructivePresentation.title(three),
      ThreadLifecycleStrings.deleteWorktreeConfirmation
    )
    XCTAssertEqual(
      ThreadLifecycleDestructivePresentation.message(one),
      ThreadLifecycleStrings.deleteWorktreeMessage(threadCount: 1)
    )
    XCTAssertEqual(
      ThreadLifecycleDestructivePresentation.message(three),
      ThreadLifecycleStrings.deleteWorktreeMessage(threadCount: 3)
    )
    let atRisk = ThreadLifecycleDestructiveIntent.deleteWorktreeGroup(
      target: target,
      projectID: "p1",
      worktreePath: "/wt/a",
      threadIDs: ["t1"],
      findings: WorktreeRemovalFindings(failure: .init())
    )
    let message = ThreadLifecycleDestructivePresentation.message(atRisk) ?? ""
    XCTAssertTrue(message.hasPrefix(ThreadLifecycleStrings.deleteWorktreeMessage(threadCount: 1)))
    XCTAssertTrue(message.hasSuffix(RepositoriesStrings.unchecked))
    XCTAssertNil(ThreadLifecycleDestructivePresentation.message(.delete(target: target)))
  }

  private func makeController(
    api: any ThreadLifecycleRemoteAPI,
    refresh: ThreadLifecycleRefreshSpy? = nil,
    commandIDProvider: @escaping @Sendable () -> String = { "command-id" }
  ) -> ThreadLifecycleController {
    let box = ThreadLifecycleSelectionBox(
      selection: ThreadLifecycleTransportSelection(
        access: ThreadLifecycleTestValues.access(),
        api: api
      ))
    let gateway = SelectedThreadSessionGateway { box.selection }
    return ThreadLifecycleController(
      gateway: gateway,
      commandIDProvider: commandIDProvider,
      authoritativeRefresh: { lease in
        await refresh?.refresh(lease)
      }
    )
  }
}
