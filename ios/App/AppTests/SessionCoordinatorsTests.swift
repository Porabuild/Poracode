import XCTest

@testable import App

// MARK: - Global cursor ownership

final class GlobalCursorOwnershipTests: XCTestCase {
  func testResyncReconnectUsesShellSnapshotOnly() {
    XCTAssertEqual(GlobalCursorOwnership.resyncReconnectSeq(shellSnapshotSeq: 42), 42)
    XCTAssertEqual(GlobalCursorOwnership.resyncReconnectSeq(shellSnapshotSeq: -3), 0)
    // History seq must not be mixed into the reconnect decision.
    let shell = 100
    let history = 250
    let reconnect = GlobalCursorOwnership.resyncReconnectSeq(shellSnapshotSeq: shell)
    XCTAssertEqual(reconnect, 100)
    XCTAssertNotEqual(reconnect, history)
  }

  func testAuthoritativeCursorOnlyFromShellNotHistory() {
    var cursor = EventStreamCursor(appliedSeq: 50)
    // Simulate live events advancing applied.
    cursor.markEventApplied(51)
    cursor.markEventApplied(52)
    // The removed per-thread history reader never touched the global cursor;
    // only an authoritative shell snapshot advances it (with max).
    XCTAssertEqual(cursor.appliedSeq, 52, "history must not touch global cursor")
    cursor.noteAuthoritativeSnapshot(60)
    XCTAssertEqual(cursor.appliedSeq, 60)
  }
}

// MARK: - Background / live session lifecycle

final class LiveSessionLifecycleTests: XCTestCase {
  func testSocketStartDeferredWhileBackground() {
    var life = LiveSessionLifecycle()
    life.noteEnteredBackground(sessionExpired: false, resyncPending: false)
    XCTAssertEqual(life.decideSocketStart(), .deferUntilForeground)
    XCTAssertTrue(life.pendingLiveStart)

    let actions = life.noteForeground()
    XCTAssertTrue(actions.startLiveSession)
    XCTAssertFalse(life.isInBackground)
    XCTAssertEqual(life.decideSocketStart(), .startNow)
  }

  func testUnauthorizedRetryDeferredAndRescheduledOnForeground() {
    var life = LiveSessionLifecycle()
    life.noteEnteredBackground(sessionExpired: true, resyncPending: false)
    XCTAssertTrue(life.pendingUnauthorizedRetry)

    // 60s fire while still backgrounded parks again (idempotent).
    life.noteUnauthorizedRetryFiresWhileBackgrounded()
    XCTAssertTrue(life.pendingUnauthorizedRetry)

    let actions = life.noteForeground()
    XCTAssertTrue(actions.rescheduleUnauthorizedRetry)
    XCTAssertFalse(life.pendingUnauthorizedRetry)
  }

  func testResyncRetryBlockedByBackground() {
    var life = LiveSessionLifecycle()
    life.noteEnteredBackground(sessionExpired: false, resyncPending: true)
    XCTAssertTrue(life.pendingResyncRetry)
    life.noteResyncRetryBlockedByBackground()
    let actions = life.noteForeground()
    XCTAssertTrue(actions.rescheduleResync)
  }

  func testClearAllPending() {
    var life = LiveSessionLifecycle()
    life.noteEnteredBackground(sessionExpired: true, resyncPending: true)
    _ = life.decideSocketStart()
    life.clearAllPending()
    XCTAssertFalse(life.pendingLiveStart)
    XCTAssertFalse(life.pendingUnauthorizedRetry)
    XCTAssertFalse(life.pendingResyncRetry)
  }

  func testForegroundWithoutPendingDoesNotStartLive() {
    var life = LiveSessionLifecycle()
    life.noteEnteredBackground(sessionExpired: false, resyncPending: false)
    // No decideSocketStart → no pending live start.
    let actions = life.noteForeground()
    XCTAssertFalse(actions.startLiveSession)
  }
}

// MARK: - Stale socket identity

final class SocketDelegateIdentityTests: XCTestCase {
  func testStaleClientIgnored() {
    let decision = SocketDelegateIdentity.decision(
      activeSocketMatches: false,
      currentWorkGeneration: 7
    )
    XCTAssertEqual(decision, .ignoreStaleClient)
  }

  func testMatchingClientCapturesGeneration() {
    let decision = SocketDelegateIdentity.decision(
      activeSocketMatches: true,
      currentWorkGeneration: 9
    )
    XCTAssertEqual(decision, .proceed(generation: 9))
  }

  func testExpiryMustNotUseUnverifiedGeneration() {
    // Host A expires after host B is active → identity fails; generation 5 is never used.
    let hostAMatches = false
    let currentGenForHostB = 5
    let decision = SocketDelegateIdentity.decision(
      activeSocketMatches: hostAMatches,
      currentWorkGeneration: currentGenForHostB
    )
    if case .proceed = decision {
      XCTFail("stale host A must not proceed with host B generation")
    }
    XCTAssertEqual(decision, .ignoreStaleClient)
  }
}

// MARK: - Pair persistence rollback

final class PairPersistenceCoordinatorTests: XCTestCase {
  func testRollbackRestoresPriorWhenPresent() {
    let profile = ConnectionProfile(
      desktopId: "d",
      label: "L",
      httpBaseURL: "https://desktop.example",
      wsBaseURL: "wss://desktop.example",
      appVersion: "1",
      hostMode: nil,
      platform: nil,
      scopes: ["session:read"],
      tokenExpiresAt: nil,
      pairedAt: Date(timeIntervalSince1970: 1)
    )
    let action = PairPersistenceCoordinator.rollbackAction(
      priorProfile: profile,
      priorToken: "old-token"
    )
    guard case .restorePrior(let p, let t) = action else {
      return XCTFail("expected restorePrior")
    }
    XCTAssertEqual(p.desktopId, "d")
    XCTAssertEqual(t, "old-token")
  }

  func testRollbackClearsPartialWhenNoPrior() {
    XCTAssertEqual(
      PairPersistenceCoordinator.rollbackAction(priorProfile: nil, priorToken: nil),
      .clearPartial
    )
    XCTAssertEqual(
      PairPersistenceCoordinator.rollbackAction(priorProfile: nil, priorToken: ""),
      .clearPartial
    )
  }

  func testNeedsStoreRollbackOnlyAfterTokenBeforeMetadata() {
    XCTAssertFalse(
      PairPersistenceCoordinator.needsStoreRollback(phase: .beforeTokenWrite)
    )
    XCTAssertTrue(
      PairPersistenceCoordinator.needsStoreRollback(phase: .afterTokenWriteBeforeMetadata)
    )
    XCTAssertFalse(
      PairPersistenceCoordinator.needsStoreRollback(phase: .committed)
    )
  }

  func testInMemoryStoreFakeRollbackTransaction() async throws {
    // Injectable store fakes: simulate token write then metadata failure → rollback.
    final class TokenBox: @unchecked Sendable {
      var token: String?
    }
    final class ProfileBox: @unchecked Sendable {
      var profile: ConnectionProfile?
    }
    let tokens = TokenBox()
    let profiles = ProfileBox()

    let prior = ConnectionProfile(
      desktopId: "prior",
      label: "Prior",
      httpBaseURL: "https://prior.example",
      wsBaseURL: "wss://prior.example",
      appVersion: "1",
      hostMode: nil,
      platform: nil,
      scopes: ["session:read"],
      tokenExpiresAt: nil,
      pairedAt: Date(timeIntervalSince1970: 1)
    )
    tokens.token = "prior-token"
    profiles.profile = prior

    var phase = PairPersistenceCoordinator.WritePhase.beforeTokenWrite
    // New token write succeeds.
    tokens.token = "new-token"
    phase = .afterTokenWriteBeforeMetadata
    // Metadata save fails.
    let saveFailed = true
    if saveFailed, PairPersistenceCoordinator.needsStoreRollback(phase: phase) {
      switch PairPersistenceCoordinator.rollbackAction(
        priorProfile: prior,
        priorToken: "prior-token"
      ) {
      case .restorePrior(let p, let t):
        tokens.token = t
        profiles.profile = p
      case .clearPartial:
        tokens.token = nil
        profiles.profile = nil
      }
    }
    XCTAssertEqual(tokens.token, "prior-token")
    XCTAssertEqual(profiles.profile?.desktopId, "prior")
  }
}

// MARK: - Deep-link fingerprint / idempotency

final class RemotePairingCandidateTrackerTests: XCTestCase {
  func testFingerprintIsStableAndNonSecret() {
    let a = RemotePairingMachine.fingerprint(
      endpoint: "https://desktop.example",
      credential: "lc_pair_secret"
    )
    let b = RemotePairingMachine.fingerprint(
      endpoint: "https://desktop.example",
      credential: "lc_pair_secret"
    )
    XCTAssertEqual(a, b)
    XCTAssertEqual(a.count, 64, "sha256 hex")
    XCTAssertFalse(a.contains("lc_pair_secret"))
    XCTAssertFalse(a.contains("desktop.example"))
  }

  func testDuplicateInFlightAndSucceededIgnored() {
    var tracker = RemotePairingCandidateTracker()
    let digest = RemotePairingMachine.fingerprint(
      endpoint: "https://h",
      credential: "tok1"
    )
    XCTAssertEqual(tracker.decide(digest: digest), .proceed)
    tracker.markInFlight(digest)
    XCTAssertEqual(tracker.decide(digest: digest), .ignoreDuplicate)

    tracker.markSucceeded(digest)
    XCTAssertEqual(tracker.decide(digest: digest), .ignoreDuplicate)
  }

  func testFailedAllowsRetryOfSameCandidate() {
    var tracker = RemotePairingCandidateTracker()
    let digest = RemotePairingMachine.fingerprint(
      endpoint: "https://h",
      credential: "tok1"
    )
    tracker.markInFlight(digest)
    tracker.markFailed(digest)
    XCTAssertEqual(tracker.decide(digest: digest), .proceed)
  }

  func testFreshTokenSameHostStillWorks() {
    var tracker = RemotePairingCandidateTracker()
    let first = RemotePairingMachine.fingerprint(
      endpoint: "https://h",
      credential: "tok-old"
    )
    let second = RemotePairingMachine.fingerprint(
      endpoint: "https://h",
      credential: "tok-new"
    )
    XCTAssertNotEqual(first, second)
    tracker.markSucceeded(first)
    XCTAssertEqual(tracker.decide(digest: second), .proceed)
  }
}

// MARK: - Terminal presentation filter

final class ThreadPresentationFilterTests: XCTestCase {
  func testNativeListsIncludeGUIAndTerminalButRejectUnknownModes() {
    let gui = RemoteThread(
      id: "g1",
      remoteServerId: nil,
      remoteId: nil,
      projectId: "p1",
      title: "Chat",
      agentKind: "claude",
      agentInstanceId: nil,
      config: .empty,
      status: "idle",
      attention: "none",
      canResumeWithConfig: nil,
      worktreePath: nil,
      worktreeBranch: nil,
      archived: false,
      done: false,
      starred: false,
      presentationMode: "gui",
      createdAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-02T00:00:00.000Z",
      activeTurnStartedAt: nil,
      lastTurnStartedAt: nil,
      lastTurnEndedAt: nil,
      errorMessage: nil,
      parentThreadId: nil
    )
    let terminal = RemoteThread(
      id: "t1",
      remoteServerId: nil,
      remoteId: nil,
      projectId: "p1",
      title: "PTY",
      agentKind: "claude",
      agentInstanceId: nil,
      config: .empty,
      status: "idle",
      attention: "none",
      canResumeWithConfig: nil,
      worktreePath: nil,
      worktreeBranch: nil,
      archived: false,
      done: false,
      starred: true,
      presentationMode: "terminal",
      createdAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-03T00:00:00.000Z",
      activeTurnStartedAt: nil,
      lastTurnStartedAt: nil,
      lastTurnEndedAt: nil,
      errorMessage: nil,
      parentThreadId: nil
    )
    let otherProject = RemoteThread(
      id: "g2",
      remoteServerId: nil,
      remoteId: nil,
      projectId: "p2",
      title: "Other",
      agentKind: "claude",
      agentInstanceId: nil,
      config: .empty,
      status: "idle",
      attention: "none",
      canResumeWithConfig: nil,
      worktreePath: nil,
      worktreeBranch: nil,
      archived: false,
      done: false,
      starred: false,
      presentationMode: nil,
      createdAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-01T00:00:00.000Z",
      activeTurnStartedAt: nil,
      lastTurnStartedAt: nil,
      lastTurnEndedAt: nil,
      errorMessage: nil,
      parentThreadId: nil
    )

    var unknown = terminal
    unknown.id = "future"
    unknown.presentationMode = "spatial"

    XCTAssertTrue(ThreadPresentationFilter.isVisibleInNativeList(gui))
    XCTAssertTrue(ThreadPresentationFilter.isVisibleInNativeList(terminal))
    // Authoritative default: missing presentationMode is terminal.
    XCTAssertTrue(ThreadPresentationFilter.isVisibleInNativeList(otherProject))
    XCTAssertFalse(ThreadPresentationFilter.isVisibleInNativeList(unknown))
    XCTAssertFalse(ThreadPresentationFilter.isGUIPresentation(nil))
    XCTAssertTrue(ThreadPresentationFilter.isGUIPresentation("gui"))
    XCTAssertTrue(ThreadPresentationFilter.isTerminalPresentation(nil))
    XCTAssertTrue(ThreadPresentationFilter.isTerminalPresentation("TERMINAL"))
    XCTAssertFalse(ThreadPresentationFilter.isNativePresentation("spatial"))

    let visible = ThreadPresentationFilter.visibleThreads(
      from: [gui, terminal, otherProject, unknown],
      projectId: "p1"
    )
    XCTAssertEqual(visible.map(\.id), ["g1", "t1"])
  }
}

final class UnifiedThreadPresentationTests: XCTestCase {
  func testMixesHostsWithCollisionFreeIDsAndGlobalSort() {
    let first = ClientConnectionID()
    let second = ClientConnectionID()
    let firstSnapshot = snapshot(title: "First", updatedAt: "2026-08-01T00:00:00Z")
    let secondSnapshot = snapshot(
      title: "Second",
      updatedAt: "2026-07-01T00:00:00Z",
      starred: true
    )

    let entries = UnifiedThreadPresentation.entries(
      hosts: [host(first, label: "MacBook"), host(second, label: "Studio")],
      selectedConnectionID: first,
      selectedSnapshot: firstSnapshot,
      hostSnapshots: [first: firstSnapshot, second: secondSnapshot]
    )

    XCTAssertEqual(entries.map(\.thread.title), ["Second", "First"])
    XCTAssertNotEqual(entries[0].id, entries[1].id)
    XCTAssertEqual(CompositeRemoteID(rawValue: entries[0].id).decode()?.connectionId, second)
  }

  func testIncludesTerminalPresentationThreadsInTheNativeHomeProjection() {
    let connection = ClientConnectionID()
    let terminalSnapshot = snapshot(
      title: "CLI session",
      updatedAt: "2026-08-02T00:00:00Z",
      presentationMode: "terminal"
    )

    let entries = UnifiedThreadPresentation.entries(
      hosts: [host(connection, label: "MacBook")],
      selectedConnectionID: connection,
      selectedSnapshot: terminalSnapshot,
      hostSnapshots: [connection: terminalSnapshot]
    )

    XCTAssertEqual(entries.map(\.thread.title), ["CLI session"])
    XCTAssertTrue(
      ThreadPresentationFilter.isTerminalPresentation(entries.first?.thread.presentationMode)
    )
  }

  func testHomePresentationGroupsThreadsOnlyWithinOneHostProjectAndWorktree() {
    let connection = ClientConnectionID()
    let project = project(id: "project", name: "Poracode")
    let items = [
      item(
        connection: connection,
        hostName: "MacBook",
        project: project,
        thread: thread(id: "one", title: "One", worktreePath: "/repo/worktree")
      ),
      item(
        connection: connection,
        hostName: "MacBook",
        project: project,
        thread: thread(id: "two", title: "Two", worktreePath: "/repo/worktree")
      ),
    ]

    let entries = HomeThreadListPresentation.entries(from: items)

    guard case .worktree(let group) = entries.first else {
      return XCTFail("Expected a worktree group")
    }
    XCTAssertEqual(entries.count, 1)
    XCTAssertEqual(group.threads.map(\.thread.id), ["one", "two"])
  }

  func testKeyboardThreadOrderExpandsGroupsWithinTheCurrentHostAndProject() {
    let first = ClientConnectionID(), second = ClientConnectionID()
    let currentProject = project(id: "project", name: "Poracode")
    let otherProject = project(id: "elsewhere", name: "Poracode")
    let current = item(connection: first, hostName: "MacBook", project: currentProject,
      thread: thread(id: "current", title: "Current", worktreePath: "/repo/worktree"))
    let grouped = item(connection: first, hostName: "MacBook", project: currentProject,
      thread: thread(id: "grouped", title: "Grouped", worktreePath: "/repo/worktree"))
    let ungrouped = item(connection: first, hostName: "MacBook", project: currentProject,
      thread: thread(id: "ungrouped", title: "Ungrouped", worktreePath: nil))
    let differentHost = item(connection: second, hostName: "Studio", project: currentProject, thread: current.thread)
    let differentProject = item(connection: first, hostName: "MacBook", project: otherProject,
      thread: thread(id: "different-project", title: "Other project", worktreePath: "/repo/worktree"))

    let order = HomeThreadListPresentation.keyboardOrder(
      from: [current, ungrouped, differentHost, differentProject, grouped], currentID: current.id)
    XCTAssertEqual(order, [current.id, grouped.id, ungrouped.id])
    XCTAssertEqual(HomeThreadStep.next.target(in: order, from: ungrouped.id), current.id)
    XCTAssertEqual(HomeThreadStep.previous.target(in: order, from: current.id), ungrouped.id)
    XCTAssertNil(HomeThreadStep.next.target(in: order, from: differentHost.id))

    let workspaceOrder = HomeThreadListPresentation.keyboardOrder(
      from: [current, ungrouped, differentHost, differentProject, grouped],
      currentID: current.id, workspaceWide: true)
    XCTAssertEqual(workspaceOrder, [current.id, grouped.id, ungrouped.id, differentHost.id, differentProject.id])
    XCTAssertEqual(HomeThreadStep.next.target(in: workspaceOrder, from: ungrouped.id), differentHost.id)
    XCTAssertEqual(HomeThreadStep.previous.target(in: workspaceOrder, from: current.id), differentProject.id)
  }

  func testHomeWorktreeCollapsedStatusPrefersFinishedThenWorking() {
    let connection = ClientConnectionID()
    let project = project(id: "project", name: "Poracode")
    let worktreePath = "/repo/worktree"
    let items = [
      item(
        connection: connection,
        hostName: "MacBook",
        project: project,
        thread: thread(
          id: "working", title: "Working", worktreePath: worktreePath, status: "working")
      ),
      item(
        connection: connection,
        hostName: "MacBook",
        project: project,
        thread: thread(
          id: "finished", title: "Finished", worktreePath: worktreePath, status: "finished")
      ),
    ]

    guard case .worktree(let group) = HomeThreadListPresentation.entries(from: items).first else {
      return XCTFail("Expected a worktree group")
    }
    XCTAssertEqual(group.collapsedStatusTone, .finished)

    let withoutFinished = HomeWorktreeThreadGroup(
      id: group.id,
      connectionID: group.connectionID,
      hostName: group.hostName,
      project: group.project,
      worktreePath: group.worktreePath,
      worktreeBranch: group.worktreeBranch,
      threads: [items[0]]
    )
    XCTAssertEqual(withoutFinished.collapsedStatusTone, .working)
  }

  func testPinnedGapSitsBeforeFirstUnpinnedEntryOnlyWhenBothKindsAreListed() {
    let connection = ClientConnectionID()
    let project = project(id: "project", name: "Poracode")
    var pinnedThread = thread(id: "pin", title: "Pin", worktreePath: nil, status: "idle")
    pinnedThread.starred = true
    let pinned = HomeThreadListEntry.thread(
      item(connection: connection, hostName: "MacBook", project: project, thread: pinnedThread))
    let other = HomeThreadListEntry.thread(
      item(
        connection: connection, hostName: "MacBook", project: project,
        thread: thread(id: "other", title: "Other", worktreePath: nil, status: "idle")))

    XCTAssertEqual(HomeThreadListPresentation.pinnedGapEntryID(in: [pinned, other]), other.id)
    XCTAssertNil(HomeThreadListPresentation.pinnedGapEntryID(in: [pinned]))
    XCTAssertNil(HomeThreadListPresentation.pinnedGapEntryID(in: [other]))
    XCTAssertNil(HomeThreadListPresentation.pinnedGapEntryID(in: []))
  }

  func testHomePresentationGroupsProviderHandoffsAfterWorktreePass() {
    let connection = ClientConnectionID()
    let rootProject = project(id: "project", name: "Poracode")
    let groupedItems = [
      item(
        connection: connection,
        hostName: "MacBook",
        project: rootProject,
        thread: thread(
          id: "codex", title: "Original", worktreePath: nil,
          groupID: "handoff", groupName: "Fix tests")
      ),
      item(
        connection: connection,
        hostName: "MacBook",
        project: rootProject,
        thread: thread(
          id: "gemini", title: "Continuation", worktreePath: nil,
          groupID: "handoff", groupName: "Fix tests")
      ),
    ]

    guard
      case .conversation(let group) =
        HomeThreadListPresentation.entries(from: groupedItems).first
    else { return XCTFail("Expected a provider-handoff group") }
    XCTAssertEqual(group.groupID, "handoff")
    XCTAssertEqual(group.groupName, "Fix tests")
    XCTAssertEqual(group.threads.map(\.thread.id), ["codex", "gemini"])

    let worktreeItems = groupedItems.map { value in
      var updated = value
      updated.thread.worktreePath = "/repo/worktree"
      updated.thread.worktreeBranch = "feature"
      return updated
    }
    guard case .worktree = HomeThreadListPresentation.entries(from: worktreeItems).first else {
      return XCTFail("Worktree grouping must take precedence")
    }
  }

  func testHomePresentationDoesNotMergeHandoffGroupIDsAcrossHosts() {
    let first = ClientConnectionID()
    let second = ClientConnectionID()
    let rootProject = project(id: "project", name: "Poracode")
    let entries = HomeThreadListPresentation.entries(from: [
      item(
        connection: first,
        hostName: "MacBook",
        project: rootProject,
        thread: thread(id: "one", title: "One", worktreePath: nil, groupID: "same")
      ),
      item(
        connection: second,
        hostName: "Studio",
        project: rootProject,
        thread: thread(id: "two", title: "Two", worktreePath: nil, groupID: "same")
      ),
    ])

    XCTAssertEqual(entries.count, 2)
    XCTAssertTrue(entries.allSatisfy { if case .thread = $0 { true } else { false } })
  }

  func testHomePresentationDoesNotGroupSamePathAcrossHostsOrProjects() {
    let firstConnection = ClientConnectionID()
    let secondConnection = ClientConnectionID()
    let firstProject = project(id: "first", name: "First")
    let secondProject = project(id: "second", name: "Second")
    let items = [
      item(
        connection: firstConnection,
        hostName: "MacBook",
        project: firstProject,
        thread: thread(id: "one", title: "One", worktreePath: "/shared/path")
      ),
      item(
        connection: secondConnection,
        hostName: "Studio",
        project: firstProject,
        thread: thread(id: "two", title: "Two", worktreePath: "/shared/path")
      ),
      item(
        connection: firstConnection,
        hostName: "MacBook",
        project: secondProject,
        thread: thread(id: "three", title: "Three", worktreePath: "/shared/path")
      ),
    ]

    let entries = HomeThreadListPresentation.entries(from: items)

    XCTAssertEqual(entries.count, 3)
    XCTAssertTrue(entries.allSatisfy { if case .thread = $0 { true } else { false } })
  }

  func testHomePresentationFiltersByCompositeProjectAndVisibleMetadata() {
    let connection = ClientConnectionID()
    let firstProject = project(id: "first", name: "Poracode")
    let secondProject = project(id: "second", name: "Docs")
    let first = item(
      connection: connection,
      hostName: "MacBook",
      project: firstProject,
      thread: thread(id: "one", title: "Compose redesign", worktreePath: "/repo/feature")
    )
    let second = item(
      connection: connection,
      hostName: "MacBook",
      project: secondProject,
      thread: thread(id: "two", title: "Release notes", worktreePath: nil)
    )

    XCTAssertEqual(
      HomeThreadListPresentation.filter(
        [first, second],
        searchText: "feature",
        projectIDs: []
      ).map(\.thread.id),
      ["one"]
    )
    XCTAssertEqual(
      HomeThreadListPresentation.filter(
        [first, second],
        searchText: "",
        projectIDs: [HomeThreadListPresentation.projectIdentity(second)]
      ).map(\.thread.id),
      ["two"]
    )
  }

  func testHomeStatusViewsUseTheChosenDesktopProjectAndKeepCompletedRecency() {
    let a = ClientConnectionID()
    let b = ClientConnectionID()
    let sharedProject = project(id: "shared", name: "Poracode")
    let active = item(connection: a, hostName: "MacBook", project: sharedProject,
      thread: thread(id: "same", title: "Still active", worktreePath: nil))
    let old = item(connection: a, hostName: "MacBook", project: sharedProject,
      thread: thread(id: "old", title: "Older", worktreePath: nil, done: true, starred: true))
    let done = item(connection: a, hostName: "MacBook", project: sharedProject,
      thread: thread(id: "recent", title: "Recent", worktreePath: nil, done: true, updatedAt: "2026-04-01T00:00:00Z"))
    let other = item(connection: b, hostName: "Studio", project: sharedProject,
      thread: thread(id: "same", title: "Completed on Studio", worktreePath: nil, done: true))
    let visible = HomeThreadListScope(workspaceThreads: [old, active, other, done],
      projectIDs: [HomeThreadListPresentation.projectIdentity(active)])
    XCTAssertEqual(visible[.active], [active])
    XCTAssertEqual(visible[.done], [done, old])
    let otherProject = HomeThreadListScope(workspaceThreads: [old, active, other, done],
      projectIDs: [HomeThreadListPresentation.projectIdentity(other)])
    XCTAssertTrue(otherProject[.active].isEmpty)
    XCTAssertEqual(otherProject[.done], [other])
    XCTAssertEqual(otherProject.emptyMessage(status: .active, isSplit: false).title, HomeStrings.noMatchingThreads)
  }

  func testHomeThreadSearchMatchesPWAStarredRecencyTitleAndLimitRules() {
    let connection = ClientConnectionID()
    let rootProject = project(id: "project", name: "Poracode")
    let olderStarred = item(
      connection: connection,
      hostName: "MacBook",
      project: rootProject,
      thread: thread(
        id: "starred",
        title: "Native search",
        worktreePath: nil,
        starred: true,
        updatedAt: "2026-01-01T00:00:00Z"
      )
    )
    let newer = item(
      connection: connection,
      hostName: "Studio",
      project: rootProject,
      thread: thread(
        id: "newer",
        title: "Native layout",
        worktreePath: nil,
        updatedAt: "2026-02-01T00:00:00Z"
      )
    )
    let projectOnlyMatch = item(
      connection: connection,
      hostName: "Studio",
      project: project(id: "native-project", name: "Native search"),
      thread: thread(id: "other", title: "Unrelated", worktreePath: nil)
    )

    XCTAssertEqual(
      HomeThreadSearchPresentation.results(
        from: [newer, projectOnlyMatch, olderStarred],
        query: "native",
        limit: 2
      ).map(\.thread.id),
      ["starred", "newer"]
    )
    XCTAssertEqual(
      HomeThreadSearchPresentation.results(
        from: [newer, projectOnlyMatch, olderStarred],
        query: "search"
      ).map(\.thread.id),
      ["starred", "other"]
    )
    XCTAssertEqual(
      HomeThreadSearchPresentation.results(
        from: [newer, projectOnlyMatch, olderStarred],
        query: "studio"
      ).map(\.thread.id),
      ["newer", "other"]
    )
  }

  func testHomeProjectFilterIncludesSyncedProjectsWithoutThreadsAcrossHosts() throws {
    let first = ClientConnectionID()
    let second = ClientConnectionID()
    let zeroThreadProject = project(id: "zero", name: "Brand New")
    let excludedProject = project(id: "excluded", name: "Excluded")
    let firstSnapshot = RemoteShellSnapshot(
      snapshotSeq: 1,
      projects: [project(id: "project", name: "Poracode"), zeroThreadProject, excludedProject],
      threads: [thread(id: "thread", title: "Existing", worktreePath: nil)],
      runtimeSummariesByThread: [:],
      updatedAt: "2026-01-01T00:00:00Z"
    )
    let secondSnapshot = snapshot(title: "Other host", updatedAt: "2026-01-02T00:00:00Z")

    let options = HomeProjectOptionsPresentation.options(
      hosts: [host(first, label: "MacBook"), host(second, label: "Studio")],
      selectedConnectionID: first,
      selectedSnapshot: firstSnapshot,
      hostSnapshots: [first: firstSnapshot, second: secondSnapshot],
      isSynced: { _, projectID in projectID != "excluded" },
      isOnline: { $0 == first }
    )

    XCTAssertEqual(options.count, 3)
    XCTAssertEqual(try XCTUnwrap(options.first { $0.project.id == "zero" }).threadCount, 0)
    XCTAssertEqual(options.filter { $0.project.id == "project" }.count, 2)
    XCTAssertEqual(Set(options.map(\.id)).count, options.count)
    XCTAssertTrue(options.contains { $0.connectionID == first && $0.online })
    XCTAssertTrue(options.contains { $0.connectionID == second && !$0.online })
    XCTAssertFalse(options.contains { $0.project.id == "excluded" })

    let withoutAuxiliary = HomeProjectOptionsPresentation.options(
      hosts: [host(first, label: "MacBook"), host(second, label: "Studio")],
      selectedConnectionID: first, selectedSnapshot: firstSnapshot,
      hostSnapshots: [first: firstSnapshot, second: secondSnapshot],
      isSynced: { _, projectID in projectID != "excluded" },
      isThreadVisible: { connection, _ in connection != first },
      isOnline: { $0 == first })
    XCTAssertEqual(try XCTUnwrap(options.first { $0.connectionID == first && $0.project.id == "project" }).threadCount, 1)
    XCTAssertEqual(try XCTUnwrap(withoutAuxiliary.first { $0.connectionID == first && $0.project.id == "project" }).threadCount, 0)
    XCTAssertEqual(withoutAuxiliary.count, options.count, "Hiding an auxiliary row must not hide its workspace")
    XCTAssertEqual(firstSnapshot.threads.count, 1, "Visibility must not alter the authoritative host catalog")
  }

  func testProjectActionMetadataUsesTheOwningHostWhenProjectIDsCollide() {
    let selectedConnection = ClientConnectionID()
    let targetConnection = ClientConnectionID()
    let selectedProject = project(id: "shared", name: "Selected Host Project")
    let targetProject = project(id: "shared", name: "Target Host Project")
    let selectedSnapshot = RemoteShellSnapshot(
      snapshotSeq: 10,
      projects: [selectedProject],
      threads: [],
      runtimeSummariesByThread: [:],
      updatedAt: "2026-08-20T00:00:00Z"
    )
    let targetSnapshot = RemoteShellSnapshot(
      snapshotSeq: 11,
      projects: [targetProject],
      threads: [],
      runtimeSummariesByThread: [:],
      updatedAt: "2026-08-21T00:00:00Z"
    )

    let resolved = HomeProjectSnapshotResolver.project(
      connectionID: targetConnection,
      projectID: "shared",
      selectedConnectionID: selectedConnection,
      selectedSnapshot: selectedSnapshot,
      hostSnapshots: [
        selectedConnection: selectedSnapshot,
        targetConnection: targetSnapshot,
      ],
      fallback: targetProject
    )

    XCTAssertEqual(resolved.name, "Target Host Project")
    XCTAssertEqual(resolved.location, targetProject.location)
  }

  func testHomeProjectFilterTreatsAllAsEveryProjectSelected() {
    let available: Set<String> = ["one", "two", "three"]

    let excludingOne = HomeProjectFilterSelection.toggling(
      "one",
      selection: [],
      available: available
    )
    XCTAssertEqual(excludingOne, ["two", "three"])

    let allAgain = HomeProjectFilterSelection.toggling(
      "one",
      selection: excludingOne,
      available: available
    )
    XCTAssertTrue(allAgain.isEmpty)
  }

  func testHomeDeviceNameRemovesPoracodeConnectionPrefix() {
    XCTAssertEqual(HomeDeviceName.display("Poracode on H1FCM6T4GX"), "H1FCM6T4GX")
    XCTAssertEqual(HomeDeviceName.display("Pora.code on Studio"), "Studio")
    XCTAssertEqual(HomeDeviceName.display("MacBook Pro"), "MacBook Pro")
  }

  private func host(_ id: ClientConnectionID, label: String) -> HostRecord {
    HostRecord(
      connectionId: id,
      profile: ConnectionProfile(
        desktopId: label.lowercased(),
        label: label,
        httpBaseURL: "https://\(label.lowercased()).test",
        wsBaseURL: "wss://\(label.lowercased()).test",
        appVersion: "1",
        scopes: ["session:read"],
        pairedAt: Date(timeIntervalSince1970: 0)
      )
    )
  }

  private func project(id: String, name: String) -> RemoteProject {
    RemoteProject(
      id: id,
      remoteServerId: nil,
      remoteId: nil,
      name: name,
      location: .posix(path: "/repo/\(id)"),
      workspaceId: nil,
      disabled: false,
      createdAt: "2026-01-01T00:00:00Z"
    )
  }

  private func item(
    connection: ClientConnectionID,
    hostName: String,
    project: RemoteProject,
    thread: RemoteThread
  ) -> UnifiedThreadListItem {
    UnifiedThreadListItem(
      connectionID: connection,
      hostName: hostName,
      project: project,
      thread: thread
    )
  }

  private func thread(
    id: String,
    title: String,
    worktreePath: String?,
    status: String = "idle",
    done: Bool = false,
    starred: Bool = false,
    groupID: String? = nil,
    groupName: String? = nil,
    updatedAt: String = "2026-01-01T00:00:00Z"
  ) -> RemoteThread {
    RemoteThread(
      id: id,
      remoteServerId: nil,
      remoteId: nil,
      projectId: "project",
      title: title,
      agentKind: "codex",
      agentInstanceId: nil,
      config: .empty,
      status: status,
      attention: "none",
      canResumeWithConfig: nil,
      worktreePath: worktreePath,
      worktreeBranch: worktreePath.map { _ in "feature" },
      archived: false,
      done: done,
      starred: starred,
      presentationMode: "gui",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: updatedAt,
      activeTurnStartedAt: nil,
      lastTurnStartedAt: nil,
      lastTurnEndedAt: nil,
      errorMessage: nil,
      parentThreadId: nil,
      groupId: groupID,
      groupName: groupName
    )
  }

  private func snapshot(
    title: String,
    updatedAt: String,
    starred: Bool = false,
    presentationMode: String? = "gui"
  ) -> RemoteShellSnapshot {
    RemoteShellSnapshot(
      snapshotSeq: 1,
      projects: [
        RemoteProject(
          id: "project",
          remoteServerId: nil,
          remoteId: nil,
          name: "lightcode",
          location: .posix(path: "/repo"),
          workspaceId: nil,
          disabled: false,
          createdAt: "2026-01-01T00:00:00Z"
        )
      ],
      threads: [
        RemoteThread(
          id: "same-thread-id",
          remoteServerId: nil,
          remoteId: nil,
          projectId: "project",
          title: title,
          agentKind: "codex",
          agentInstanceId: nil,
          config: .empty,
          status: "idle",
          attention: "none",
          canResumeWithConfig: nil,
          worktreePath: nil,
          worktreeBranch: nil,
          archived: false,
          done: false,
          starred: starred,
          presentationMode: presentationMode,
          createdAt: updatedAt,
          updatedAt: updatedAt,
          activeTurnStartedAt: nil,
          lastTurnStartedAt: nil,
          lastTurnEndedAt: nil,
          errorMessage: nil,
          parentThreadId: nil
        )
      ],
      runtimeSummariesByThread: [:],
      updatedAt: updatedAt
    )
  }
}
