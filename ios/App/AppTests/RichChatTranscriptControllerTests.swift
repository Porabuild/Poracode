import Observation
import XCTest

#if canImport(App)
  @testable import App
#elseif canImport(RichChatDomain)
  @testable import RichChatDomain
#endif

@MainActor
final class RichChatTranscriptControllerTests: XCTestCase {
  func testFixtureHistoryInstallsAuthoritativelyThenReplaysOneNewLiveBatch() async throws {
    let fixture = try loadRichChatFixture("rich-persisted-transcript.json")
    let persisted = try JSONDecoder().decode(
      [PersistedRuntimeItem].self,
      from: JSONEncoder().encode(try XCTUnwrap(fixture["runtimeItems"]))
    )
    let turns = try JSONDecoder().decode(
      [JSONValue].self,
      from: JSONEncoder().encode(try XCTUnwrap(fixture["completedTurns"]))
    )
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    let history = RemoteThreadSnapshot(
      snapshotSeq: 10,
      thread: RichChatControllerTestValues.thread(),
      runtimeItems: persisted,
      runtimeNextCursor: 3,
      completedTurns: turns,
      contextUsage: .object(["used": .number(12)]),
      terminalScrollback: "ready",
      updatedAt: "2026-08-12T00:00:00.000Z"
    )
    await gateway.configureHistory(.value(history), barrier: barrier)
    let controller = RichChatTranscriptController(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    controller.activate(access: access, threadID: target.threadID)

    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()
    let live: [RichRuntimeEvent] = [
      .itemStarted(
        threadID: target.threadID,
        itemID: "live",
        itemType: RichItemType.assistantMessage,
        payload: .omitted,
        parentItemID: nil
      ),
      .contentDelta(
        threadID: target.threadID,
        itemID: "live",
        stream: "assistant_text",
        delta: "new"
      ),
      .itemCompleted(
        threadID: target.threadID,
        itemID: "live",
        payload: .omitted
      ),
    ]
    controller.receiveLiveEvents(live, sequence: 11, target: target)
    controller.receiveLiveEvents(live, sequence: 11, target: target)
    controller.receiveLiveEvents(
      live,
      sequence: 12,
      target: RichChatControllerTestValues.target(host: RichChatControllerTestValues.hostB)
    )
    await barrier.release()
    await loading.value

    XCTAssertEqual(controller.state.transcript?.itemsInOrder.count, persisted.count + 1)
    XCTAssertEqual(controller.state.transcript?.itemsByID["live"]?.streams["assistant_text"], "new")
    XCTAssertEqual(controller.state.liveSequence, 11)
    XCTAssertEqual(controller.state.completedTurns.count, 2)
    XCTAssertEqual(controller.state.terminalScrollback, "ready")
    XCTAssertEqual(controller.state.loadState, .loaded)
  }

  func testHostSwitchCancelsGatedHistoryAndLateResultCannotInstall() async {
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(items: [
          RichChatControllerTestValues.persistedItem(id: "old-host")
        ])),
      barrier: barrier
    )
    let controller = RichChatTranscriptController(gateway: gateway)
    controller.activate(access: RichChatControllerTestValues.access(), threadID: "thread-rich")
    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()

    controller.activate(
      access: RichChatControllerTestValues.access(host: RichChatControllerTestValues.hostB),
      threadID: "replacement"
    )
    await barrier.release()
    await loading.value

    XCTAssertEqual(controller.state.target?.threadID, "replacement")
    XCTAssertTrue(controller.state.transcript?.itemsInOrder.isEmpty == true)
    XCTAssertEqual(controller.state.loadState, .idle)
  }

  func testPaginationPrependsUniqueItemsAndPreservesLiveRequestAndTurn() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history()))
    await gateway.configurePage(
      .value(
        RemoteRuntimeItemsPage(
          items: [
            RichChatControllerTestValues.persistedItem(id: "older"),
            RichChatControllerTestValues.persistedItem(id: "history"),
          ],
          nextCursor: nil
        )))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    let payload = RichRequestPayload(
      summary: "Allow?",
      details: nil,
      options: nil,
      multiSelect: nil
    )
    controller.receiveLiveEvents(
      [
        .turnStarted(threadID: target.threadID, turnID: "turn"),
        .requestOpened(
          threadID: target.threadID,
          requestID: .text("request"),
          requestType: .toolCallApproval,
          payload: payload
        ),
      ],
      sequence: 11,
      target: target
    )

    await controller.loadOlder()

    XCTAssertEqual(controller.state.transcript?.orderedItemIDs, ["older", "history"])
    XCTAssertEqual(controller.state.transcript?.openRequests.map(\.id), [.text("request")])
    XCTAssertEqual(controller.state.transcript?.openTurn, true)
    XCTAssertNil(controller.state.olderCursor)
  }

  func testOfflinePagingFailureClearsOnlyAfterSuccessfulAuthoritativeHistory() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history()))
    let controller = RichChatTranscriptController(gateway: gateway)
    controller.activate(access: RichChatControllerTestValues.access(), threadID: "thread-rich")
    await controller.loadHistory()

    controller.updateAccess(RichChatControllerTestValues.access(online: false))
    await controller.loadOlder()
    XCTAssertEqual(controller.state.pageFailure, .offline)

    controller.updateAccess(RichChatControllerTestValues.access())
    await gateway.configureHistory(.failure(.invalidResponse))
    await controller.loadHistory()
    XCTAssertEqual(controller.state.pageFailure, .offline)

    await gateway.configureHistory(.value(RichChatControllerTestValues.history()))
    await controller.loadHistory()
    XCTAssertEqual(controller.state.loadState, .loaded)
    XCTAssertNil(controller.state.pageFailure)
    XCTAssertEqual(controller.state.olderCursor, 4)
    XCTAssertEqual(controller.state.transcript?.orderedItemIDs, ["history"])
  }

  func testAuthoritativeHistoryDoesNotClearPagingDomainFailure() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history()))
    await gateway.configurePage(.failure(.http(statusCode: 403, code: "forbidden", missingScope: nil)))
    let controller = RichChatTranscriptController(gateway: gateway)
    controller.activate(access: RichChatControllerTestValues.access(), threadID: "thread-rich")
    await controller.loadHistory()
    await controller.loadOlder()
    let failure = controller.state.pageFailure
    XCTAssertNotNil(failure)
    XCTAssertNotEqual(failure, .offline)
    await controller.loadHistory()
    XCTAssertEqual(controller.state.pageFailure, failure)
  }

  // MARK: - context.updated / usage.spent / warning

  func testSnapshotContextHydratesThenBufferedAndLiveReportsMergeShallowly() async throws {
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    var history = RichChatControllerTestValues.history(sequence: 10)
    history.contextUsage = .object([
      "usedTokens": .number(100),
      "maxTokens": .number(8192),
      "breakdown": .array([
        .object([
          "id": .string("system"), "label": .string("System"), "tokens": .number(40),
        ])
      ]),
    ])
    await gateway.configureHistory(.value(history), barrier: barrier)
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()
    // Stale (<= snapshotSeq) batch must be discarded by the authoritative install.
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, usedTokens: 999, maxTokens: 4096)],
      sequence: 9,
      target: target
    )
    // Buffered newer batch replays over the snapshot and only replaces usedTokens.
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, usedTokens: 250)],
      sequence: 11,
      target: target
    )
    await barrier.release()
    await loading.value

    XCTAssertEqual(
      controller.state.contextUsage,
      RichContextUsage(
        usedTokens: 250,
        maxTokens: 8192,
        breakdown: [RichContextBreakdownEntry(id: "system", label: "System", tokens: 40)]
      ))
    XCTAssertEqual(controller.state.liveSequence, 11)

    // A later live batch reporting only maxTokens retains usedTokens + breakdown.
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, maxTokens: 16384)],
      sequence: 12,
      target: target
    )
    XCTAssertEqual(
      controller.state.contextUsage,
      RichContextUsage(
        usedTokens: 250,
        maxTokens: 16384,
        breakdown: [RichContextBreakdownEntry(id: "system", label: "System", tokens: 40)]
      ))
  }

  func testMalformedSnapshotContextInstallsNothingAndLeavesIndicatorHidden() async {
    let gateway = RichChatControllerGatewayFake()
    var history = RichChatControllerTestValues.history()
    history.contextUsage = .object(["usedTokens": .number(-1), "maxTokens": .number(8192)])
    await gateway.configureHistory(.value(history))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()

    XCTAssertNil(controller.state.contextUsage)
    XCTAssertNil(RichChatPresentation.contextUsage(controller.state.contextUsage))
    XCTAssertEqual(controller.state.loadState, .loaded)
  }

  func testDuplicateAndOutOfOrderContextSequencesStayIdempotentAndGapsStillApply() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()

    let first = [contextEvent(target.threadID, usedTokens: 100, maxTokens: 8192)]
    controller.receiveLiveEvents(first, sequence: 11, target: target)
    controller.receiveLiveEvents(first, sequence: 11, target: target)
    XCTAssertEqual(
      controller.state.contextUsage,
      RichContextUsage(usedTokens: 100, maxTokens: 8192, breakdown: nil),
      "a replayed seq must be a no-op, not a re-merge"
    )

    // A seq lower than the watermark cannot roll context back.
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, usedTokens: 1)],
      sequence: 10,
      target: target
    )
    XCTAssertEqual(controller.state.contextUsage?.usedTokens, 100)

    // A gap in the sequence still applies; the watermark jumps forward.
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, usedTokens: 400)],
      sequence: 30,
      target: target
    )
    XCTAssertEqual(controller.state.contextUsage?.usedTokens, 400)
    XCTAssertEqual(controller.state.liveSequence, 30)
  }

  func testStaleHostThreadAndBackgroundOwnershipCannotMutateContext() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    controller.activate(access: access, threadID: target.threadID)
    await controller.loadHistory()
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, usedTokens: 100, maxTokens: 8192)],
      sequence: 11,
      target: target
    )
    let installed = controller.state.contextUsage

    // Wrong host.
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, usedTokens: 1)],
      sequence: 12,
      target: RichChatControllerTestValues.target(host: RichChatControllerTestValues.hostB)
    )
    // Stale host generation.
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, usedTokens: 2)],
      sequence: 13,
      target: RichChatControllerTestValues.target(generation: 99)
    )
    // Wrong thread on the right host lease.
    controller.receiveLiveEvents(
      [contextEvent("thread-other", usedTokens: 3)],
      sequence: 14,
      target: RichChatControllerTestValues.target(threadID: "thread-other")
    )
    // Mixed batch whose event threadId disagrees with the target thread.
    controller.receiveLiveEvents(
      [contextEvent("thread-other", usedTokens: 4)],
      sequence: 15,
      target: target
    )
    XCTAssertEqual(controller.state.contextUsage, installed)
    XCTAssertEqual(controller.state.liveSequence, 11)

    // Backgrounded ownership drops live context entirely.
    controller.enterBackground()
    controller.receiveLiveEvents(
      [contextEvent(target.threadID, usedTokens: 5)],
      sequence: 16,
      target: target
    )
    controller.leaveBackground(access: access)
    XCTAssertEqual(controller.state.contextUsage, installed)
    XCTAssertEqual(controller.state.liveSequence, 11)
  }

  func testLiveUsageSpentAndWarningConsumeSequenceWithoutMutatingState() async throws {
    let fixture = try loadRichChatFixtureArray("runtime-events.json")
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    let before = controller.state

    // The shared fixture events name thread-fixture-001; retarget the controller
    // by decoding the fixture payload with the selected thread id substituted.
    var spentPayload = try richChatFixtureEvent("usage.spent", in: fixture)
    spentPayload["threadId"] = .string(target.threadID)
    var warningPayload = try richChatFixtureEvent("warning", in: fixture)
    warningPayload["threadId"] = .string(target.threadID)
    let events = [
      try RichRuntimeEventDecoder.decode(.object(spentPayload)),
      try RichRuntimeEventDecoder.decode(.object(warningPayload)),
    ]

    controller.receiveLiveEvents(events, sequence: 11, target: target)

    XCTAssertEqual(controller.state.transcript, before.transcript)
    XCTAssertEqual(controller.state.completedTurns, before.completedTurns)
    XCTAssertNil(controller.state.contextUsage)
    XCTAssertEqual(
      controller.state.liveSequence, 11,
      "intentional no-ops still consume the sequence exactly once"
    )
  }

  private func contextEvent(
    _ threadID: String,
    usedTokens: Int64? = nil,
    maxTokens: Int64? = nil
  ) -> RichRuntimeEvent {
    .contextUpdated(
      threadID: threadID,
      usage: RichContextUsage(usedTokens: usedTokens, maxTokens: maxTokens, breakdown: nil)
    )
  }

  func testBackgroundCancelsLoadAndDropsLiveEventsWithoutReplay() async {
    let gateway = RichChatControllerGatewayFake()
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    let access = RichChatControllerTestValues.access()
    controller.activate(access: access, threadID: target.threadID)
    controller.enterBackground()
    controller.receiveLiveEvents(
      [.turnStarted(threadID: target.threadID, turnID: "ignored")],
      sequence: 1,
      target: target
    )
    controller.leaveBackground(access: access)

    XCTAssertNil(controller.state.transcript?.openTurn)
    XCTAssertEqual(controller.state.liveSequence, -1)
  }

  // MARK: - history read terminal paths (F-D1/F-D2)

  /// F-D1: a completed read whose snapshot names another thread is a host
  /// contract violation. It must end `.loading` with a truthful error and
  /// release the retained window instead of stranding the buffer with no read
  /// in flight and never applying (or re-requesting) the buffered frames.
  func testWrongThreadHistoryResponseFailsAndReleasesBufferedBatches() async {
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(
      .value(RichChatControllerTestValues.history(threadID: "thread-other")),
      barrier: barrier
    )
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()
    controller.receiveLiveEvents(
      [.turnStarted(threadID: target.threadID, turnID: "buffered")],
      sequence: 11,
      target: target
    )
    XCTAssertEqual(controller.state.loadState, .loading)
    XCTAssertEqual(controller.retainedHistoryBatchCount, 1)

    await barrier.release()
    await loading.value

    XCTAssertEqual(controller.state.loadState, .failed(.invalidResponse))
    XCTAssertEqual(
      controller.retainedHistoryBatchCount, 0,
      "the wrong-thread response must release the retained window")
    XCTAssertEqual(controller.state.liveSequence, -1)
    XCTAssertNil(controller.state.transcript?.openTurn)

    // The failure is retryable: a correct snapshot recovers and the dropped
    // wrong-thread window never replays over it.
    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(items: [
          RichChatControllerTestValues.persistedItem(id: "recovered")
        ])))
    await controller.loadHistory()
    XCTAssertEqual(controller.state.loadState, .loaded)
    XCTAssertEqual(controller.state.transcript?.orderedItemIDs, ["recovered"])
    XCTAssertNotEqual(
      controller.state.transcript?.openTurn, true,
      "the dropped wrong-thread window must not replay over the recovered snapshot")

    // Once the read has ended, live events apply directly again.
    controller.receiveLiveEvents(
      [.turnStarted(threadID: target.threadID, turnID: "live")],
      sequence: 12,
      target: target
    )
    XCTAssertEqual(controller.state.transcript?.openTurn, true)
    XCTAssertEqual(controller.state.liveSequence, 12)
  }

  /// F-D2: an owner-valid cancellation of the history read (caller teardown
  /// cancels the awaiting task) releases the retained batches like any other
  /// terminal path, so the ledger is never left open with no read in flight.
  func testOwnerValidCancellationReleasesRetainedHistoryBatches() async {
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(
      .value(RichChatControllerTestValues.history()), barrier: barrier)
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()
    controller.receiveLiveEvents(
      [.turnStarted(threadID: target.threadID, turnID: "buffered")],
      sequence: 11,
      target: target
    )
    XCTAssertEqual(controller.retainedHistoryBatchCount, 1)

    loading.cancel()
    await barrier.release()
    await loading.value

    XCTAssertEqual(controller.state.loadState, .idle)
    XCTAssertEqual(
      controller.retainedHistoryBatchCount, 0,
      "owner-valid cancellation must release the retained window")

    // The cancelled window is gone: a fresh read installs only the snapshot.
    await controller.loadHistory()
    XCTAssertEqual(controller.state.loadState, .loaded)
    XCTAssertEqual(controller.state.transcript?.orderedItemIDs, ["history"])
    XCTAssertEqual(controller.state.liveSequence, 10)
    XCTAssertNotEqual(
      controller.state.transcript?.openTurn, true,
      "the cancelled window must not replay over the fresh snapshot")
  }

  /// Real production deadline evidence: a URLSession custom protocol that never
  /// answers stalls the actual `RemoteAPIClient` request, and the request's
  /// short configured timeout (the same `URLRequest.timeoutInterval` production
  /// derives from `RemoteSocketPolicy.requestTimeoutSeconds`) must end the read
  /// and release the buffered batches — no fake clock, no injected timer.
  func testRealTransportTimeoutFailsAndReleasesRetainedBatches() async throws {
    RichChatStallingURLProtocol.reset()
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [RichChatStallingURLProtocol.self]
    let api = GeneratedRichChatRemoteAPI(
      json: RemoteAPIClient(
        endpoint: "https://relay.test/prefix",
        accessToken: "access-secret",
        session: URLSession(configuration: configuration),
        requestTimeout: 0.4
      ))
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target(threadID: "thread-fixture-001")
    let selection = RichChatTransportSelection(access: access, api: api)
    let gateway = SelectedRichChatSessionGateway { selection }
    let controller = RichChatTranscriptController(gateway: gateway)
    controller.activate(access: access, threadID: target.threadID)

    let requestStarted = expectation(description: "history request reached the transport")
    RichChatStallingURLProtocol.onStart = { requestStarted.fulfill() }
    let loading = Task { await controller.loadHistory() }
    await fulfillment(of: [requestStarted], timeout: 5)
    XCTAssertEqual(controller.state.loadState, .loading)

    // Sequence 100 outranks the fixture's snapshotSeq 42, so retention would
    // be observable as a replay if the timeout path failed to release it.
    controller.receiveLiveEvents(
      [.turnStarted(threadID: target.threadID, turnID: "stalled")],
      sequence: 100,
      target: target
    )
    XCTAssertEqual(controller.retainedHistoryBatchCount, 1)

    let deadline = Date().addingTimeInterval(5)
    while controller.state.loadState == .loading, Date() < deadline {
      try? await Task.sleep(for: .milliseconds(25))
    }
    guard controller.state.loadState != .loading else {
      loading.cancel()
      await loading.value
      XCTFail("the transport request deadline did not end the history read")
      return
    }
    await loading.value

    XCTAssertEqual(controller.state.loadState, .failed(.transport))
    XCTAssertEqual(
      controller.retainedHistoryBatchCount, 0,
      "the real request timeout must release the retained window")

    // Serve the valid snapshot next; the released stalled batch must not replay.
    let history = try RichJSON.object(loadRichChatFixture("thread-history.json"))
    RichChatStallingURLProtocol.respond(with: try JSONDecoding.encoder.encode(history))
    await controller.loadHistory()

    XCTAssertEqual(controller.state.loadState, .loaded)
    XCTAssertEqual(controller.state.snapshotSequence, 42)
    XCTAssertEqual(controller.state.liveSequence, 42)
    XCTAssertNotEqual(
      controller.state.transcript?.openTurn, true,
      "the released sequence-100 batch must not replay over snapshotSeq 42")
    XCTAssertEqual(RichChatStallingURLProtocol.startedCount, 4,
      "Three bounded timeout attempts plus the explicit successful reload must reach the transport")
  }

  // MARK: - history turn baseline (status-derived openTurn)

  /// The snapshot status is the only authoritative open-turn evidence a history
  /// install has; every live-turn status must open the marker even though the
  /// persisted rows only carry completed turns.
  func testInitialHistoryLoadSeedsOpenTurnAcrossActiveStatusDomain() async throws {
    for status in ["launching", "working", "needs_approval", "needs_reply"] {
      let gateway = RichChatControllerGatewayFake()
      await gateway.configureHistory(.value(Self.history(status: status)))
      let controller = RichChatTranscriptController(gateway: gateway)
      let target = RichChatControllerTestValues.target()
      controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

      await controller.loadHistory()

      XCTAssertEqual(
        controller.state.transcript?.openTurn, true,
        "\(status) is a live-turn status and must open the marker on first open")
      XCTAssertEqual(controller.state.loadState, .loaded)
    }
  }

  func testInitialHistoryLoadClosesMarkerAcrossInactiveStatusDomain() async throws {
    for status in ["idle", "finished", "error", "inactive"] {
      let gateway = RichChatControllerGatewayFake()
      await gateway.configureHistory(.value(Self.history(status: status)))
      let controller = RichChatTranscriptController(gateway: gateway)
      let target = RichChatControllerTestValues.target()
      controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

      await controller.loadHistory()

      XCTAssertEqual(
        controller.state.transcript?.openTurn, false,
        "\(status) is a settled status and must not open the marker")
    }
  }

  func testForegroundHistoryRefreshKeepsActiveTurnOpen() async throws {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(Self.history(status: "idle")))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    controller.receiveLiveEvents(
      [.turnStarted(threadID: target.threadID, turnID: "live")],
      sequence: 11,
      target: target
    )
    XCTAssertEqual(controller.state.transcript?.openTurn, true)

    // Foreground refresh (`refreshAuthoritativeHistory`) mid-turn: the fresh
    // snapshot still reports a working thread, so the marker must survive the
    // authoritative rebuild instead of being reset with the transcript.
    await gateway.configureHistory(.value(Self.history(status: "working")))
    await controller.loadHistory()

    XCTAssertEqual(
      controller.state.transcript?.openTurn, true,
      "a working-status refresh must not close the live open turn")
  }

  func testFreshIdleHistoryClosesPreviouslyActiveTurn() async throws {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(Self.history(status: "working")))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    XCTAssertEqual(controller.state.transcript?.openTurn, true)

    // The turn genuinely ended while the marker was open: the fresh idle
    // status is authoritative and must close it (capturing the prior marker
    // would resurrect a finished turn).
    await gateway.configureHistory(.value(Self.history(status: "idle")))
    await controller.loadHistory()

    XCTAssertEqual(
      controller.state.transcript?.openTurn, false,
      "a settled-status refresh must close the stale open turn")
  }

  func testNewerBufferedTurnCompletedOverridesActiveBaseline() async throws {
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(Self.history(status: "working")), barrier: barrier)
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()
    // A stale (<= snapshotSeq) end is dropped by the authoritative install;
    // a buffered end newer than the snapshot wins over the working baseline.
    controller.receiveLiveEvents(
      [.turnCompleted(threadID: target.threadID, turnID: "stale", state: .completed)],
      sequence: 9,
      target: target
    )
    controller.receiveLiveEvents(
      [.turnCompleted(threadID: target.threadID, turnID: "fresh", state: .completed)],
      sequence: 11,
      target: target
    )
    await barrier.release()
    await loading.value

    XCTAssertEqual(
      controller.state.transcript?.openTurn, false,
      "a buffered turn end newer than the snapshot must override the active baseline")
    XCTAssertEqual(controller.state.liveSequence, 11)
  }

  func testNewerBufferedTurnStartedOverridesIdleBaseline() async throws {
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(Self.history(status: "idle")), barrier: barrier)
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()
    controller.receiveLiveEvents(
      [.turnStarted(threadID: target.threadID, turnID: "fresh")],
      sequence: 11,
      target: target
    )
    await barrier.release()
    await loading.value

    XCTAssertEqual(
      controller.state.transcript?.openTurn, true,
      "a buffered turn start newer than the snapshot must override the idle baseline")
    XCTAssertEqual(controller.state.liveSequence, 11)
  }

  func testPaginationKeepsClosedBaselineClosed() async throws {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(Self.history(status: "idle")))
    await gateway.configurePage(
      .value(
        RemoteRuntimeItemsPage(
          items: [RichChatControllerTestValues.persistedItem(id: "older")],
          nextCursor: nil
        )))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()

    await controller.loadOlder()

    XCTAssertEqual(controller.state.transcript?.orderedItemIDs, ["older", "history"])
    // The page response carries no status, so pagination preserves an open
    // marker but has nothing to derive a closed one from — it must simply
    // never fabricate one (every consumer gates on `openTurn == true`).
    XCTAssertNotEqual(
      controller.state.transcript?.openTurn, true,
      "pagination has no status evidence and must not fabricate an open turn")
  }

  // MARK: - Background task metadata

  func testSnapshotBackgroundTasksInstallThenNewerBufferedMetadataWins() async {
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 10,
          backgroundTasks: [Self.rawBackgroundTask("snapshot")],
          backgroundTasksPresent: true
        )),
      barrier: barrier
    )
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()
    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID,
          tasks: [Self.backgroundTask("live")]
        )
      ],
      sequence: 11,
      target: target
    )
    XCTAssertNil(controller.state.backgroundTasks, "buffered until the snapshot installs")
    await barrier.release()
    await loading.value

    XCTAssertEqual(controller.state.backgroundTasks?.map(\.taskId), ["live"])
    XCTAssertEqual(controller.state.liveSequence, 11)
    XCTAssertEqual(controller.state.loadState, .loaded)
  }

  func testMetadataOnlyUpdateKeepsTimelineProjectionAndTranscriptUnchanged() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()

    _ = controller.timeline
    let rebuilds = controller.timelineProjectionRebuildCount
    let transcript = controller.state.transcript

    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID,
          tasks: [Self.backgroundTask("metadata")]
        )
      ],
      sequence: 11,
      target: target
    )

    XCTAssertEqual(controller.state.backgroundTasks?.map(\.taskId), ["metadata"])
    XCTAssertEqual(controller.state.transcript, transcript)
    _ = controller.timeline
    XCTAssertEqual(
      controller.timelineProjectionRebuildCount,
      rebuilds,
      "background-task progress must not invalidate the timeline projection"
    )
  }

  /// Reading `timeline` must not invalidate its own observation through the
  /// projection cache, while real controller state changes still do.
  func testTimelineReadsDoNotInvalidateObservationButStateChangeDoes() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()

    let readInvalidations = RichChatObservationInvalidationCounter()
    withObservationTracking {
      _ = controller.timeline
    } onChange: {
      readInvalidations.record()
    }
    // Cache-hit reads after registration used to write the observed cache.
    for _ in 0..<4 {
      _ = controller.timeline
    }
    XCTAssertEqual(
      readInvalidations.count, 0,
      "timeline reads must not invalidate their own observation")

    let stateInvalidations = RichChatObservationInvalidationCounter()
    withObservationTracking {
      _ = controller.timeline
    } onChange: {
      stateInvalidations.record()
    }
    controller.deactivate()
    XCTAssertEqual(
      stateInvalidations.count, 1,
      "a real controller state change must still invalidate observation")
    XCTAssertNil(controller.timeline)
    XCTAssertNil(controller.state.transcript)
  }

  func testAbsentOldHostSnapshotPreservesRetainedBackgroundTasks() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("live")])
      ],
      sequence: 11,
      target: target
    )

    // An old host omits the field entirely; the live level must survive.
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 12)))
    await controller.loadHistory()

    XCTAssertEqual(controller.state.backgroundTasks?.map(\.taskId), ["live"])
  }

  func testOlderSnapshotCannotResurrectNewerLiveBackgroundTasks() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("live")])
      ],
      sequence: 11,
      target: target
    )
    XCTAssertEqual(controller.state.backgroundTaskSequence, Optional(11))

    // A stale in-flight snapshot with an older sequence must not replace the
    // newer live level, even though the transcript read still installs.
    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 10,
          backgroundTasks: [Self.rawBackgroundTask("stale")],
          backgroundTasksPresent: true
        )))
    await controller.loadHistory()

    XCTAssertEqual(controller.state.backgroundTasks?.map(\.taskId), ["live"])
    XCTAssertEqual(controller.state.backgroundTaskSequence, Optional(11))
  }

  func testNewerLiveDrainsSurviveAnOlderSnapshot() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("a")])
      ],
      sequence: 11,
      target: target
    )
    controller.receiveLiveEvents(
      [.backgroundTasksChanged(threadID: target.threadID, tasks: [])],
      sequence: 12,
      target: target
    )
    XCTAssertNil(controller.state.backgroundTasks)
    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("b")])
      ],
      sequence: 13,
      target: target
    )
    controller.receiveLiveEvents(
      [.sessionExited(threadID: target.threadID)],
      sequence: 14,
      target: target
    )
    XCTAssertNil(controller.state.backgroundTasks)
    XCTAssertEqual(controller.state.backgroundTaskSequence, Optional(14))

    // An older snapshot that still names the drained roster cannot revive it.
    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 13,
          backgroundTasks: [Self.rawBackgroundTask("b")],
          backgroundTasksPresent: true
        )))
    await controller.loadHistory()

    XCTAssertNil(controller.state.backgroundTasks)
    XCTAssertEqual(controller.state.backgroundTaskSequence, Optional(14))
  }

  func testExplicitEmptySnapshotDrainsTheRoster() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 10,
          backgroundTasks: [Self.rawBackgroundTask("a")],
          backgroundTasksPresent: true
        )))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    XCTAssertEqual(controller.state.backgroundTasks?.map(\.taskId), ["a"])

    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 12,
          backgroundTasks: [],
          backgroundTasksPresent: true
        )))
    await controller.loadHistory()

    XCTAssertNil(controller.state.backgroundTasks)
    XCTAssertEqual(controller.state.backgroundTaskSequence, Optional(12))
  }

  func testUnrelatedNewerTranscriptEventDoesNotBlockBackgroundDrain() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 10,
          backgroundTasks: [Self.rawBackgroundTask("a")],
          backgroundTasksPresent: true
        )))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    XCTAssertEqual(controller.state.backgroundTasks?.map(\.taskId), ["a"])

    // Unrelated transcript traffic is newer than the next snapshot but says
    // nothing about background tasks; it must not fence the authoritative [].
    controller.receiveLiveEvents(
      [.warning(threadID: target.threadID)],
      sequence: 20,
      target: target
    )
    XCTAssertEqual(controller.state.liveSequence, 20)
    XCTAssertEqual(controller.state.backgroundTaskSequence, Optional(10))

    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 15,
          backgroundTasks: [],
          backgroundTasksPresent: true
        )))
    await controller.loadHistory()

    XCTAssertNil(controller.state.backgroundTasks)
    XCTAssertEqual(controller.state.backgroundTaskSequence, Optional(15))
  }

  func testMalformedSnapshotBackgroundTasksNeverClearTheBaseline() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()
    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("live")])
      ],
      sequence: 11,
      target: target
    )

    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 12,
          // taskId is empty: the strict schema rejects the whole list.
          backgroundTasks: [.object(["taskId": .string(""), "kind": .string("command")])],
          backgroundTasksPresent: true
        )))
    await controller.loadHistory()

    XCTAssertEqual(controller.state.backgroundTasks?.map(\.taskId), ["live"])
  }

  func testEmptyReplacementDrainsAndSessionExitDrains() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()

    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("a")])
      ],
      sequence: 11,
      target: target
    )
    XCTAssertEqual(controller.state.backgroundTasks?.map(\.taskId), ["a"])

    controller.receiveLiveEvents(
      [.backgroundTasksChanged(threadID: target.threadID, tasks: [])],
      sequence: 12,
      target: target
    )
    XCTAssertNil(controller.state.backgroundTasks)

    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("b")])
      ],
      sequence: 13,
      target: target
    )
    controller.receiveLiveEvents(
      [.sessionExited(threadID: target.threadID)],
      sequence: 14,
      target: target
    )
    XCTAssertNil(controller.state.backgroundTasks)

    // A committed `thread-exited` replay event drains the same session scope.
    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("c")])
      ],
      sequence: 15,
      target: target
    )
    controller.drainBackgroundTasks()
    XCTAssertNil(controller.state.backgroundTasks)
  }

  func testBufferedEmptyDrainAppliesOverSnapshot() async {
    let barrier = RichChatControllerTestBarrier()
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(
      .value(
        RichChatControllerTestValues.history(
          sequence: 10,
          backgroundTasks: [Self.rawBackgroundTask("snapshot")],
          backgroundTasksPresent: true
        )),
      barrier: barrier
    )
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)

    let loading = Task { await controller.loadHistory() }
    await barrier.waitUntilReached()
    controller.receiveLiveEvents(
      [.backgroundTasksChanged(threadID: target.threadID, tasks: [])],
      sequence: 11,
      target: target
    )
    await barrier.release()
    await loading.value

    XCTAssertNil(controller.state.backgroundTasks)
  }

  func testSelectionReplacementAndDeliveredReplacementDropTheRoster() async {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureHistory(.value(RichChatControllerTestValues.history(sequence: 10)))
    let controller = RichChatTranscriptController(gateway: gateway)
    let target = RichChatControllerTestValues.target()
    controller.activate(access: RichChatControllerTestValues.access(), threadID: target.threadID)
    await controller.loadHistory()

    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("a")])
      ],
      sequence: 11,
      target: target
    )
    controller.invalidateForDeliveredReplacement(requiresRefresh: false)
    XCTAssertNil(controller.state.backgroundTasks)
    XCTAssertNil(controller.state.backgroundTaskSequence)

    controller.receiveLiveEvents(
      [
        .backgroundTasksChanged(
          threadID: target.threadID, tasks: [Self.backgroundTask("b")])
      ],
      sequence: 12,
      target: target
    )
    // A reconnect installs a new host lease; the old session's roster is gone.
    controller.updateAccess(RichChatControllerTestValues.access(generation: 2))
    XCTAssertNil(controller.state.backgroundTasks)
    XCTAssertNil(controller.state.backgroundTaskSequence)

    controller.deactivate()
    XCTAssertNil(controller.state.backgroundTasks)
    XCTAssertNil(controller.state.backgroundTaskSequence)

    controller.activate(
      access: RichChatControllerTestValues.access(host: RichChatControllerTestValues.hostB),
      threadID: "replacement"
    )
    XCTAssertNil(controller.state.backgroundTasks)
    XCTAssertNil(controller.state.backgroundTaskSequence)
  }

  func testLiveBackgroundTaskEventDecodesThroughTheSharedStrictParser() throws {
    let decoded = try RichRuntimeEventDecoder.decode(
      .object([
        "type": .string("background_tasks.changed"),
        "threadId": .string("thread-rich"),
        "tasks": .array([
          .object([
            "taskId": .string("task-a"),
            "kind": .string("command"),
            "description": .string("pnpm test"),
            "category": .string("command"),
            "command": .string("pnpm test"),
            "outputAction": .object([
              "id": .string("background-task.output.v1"),
              "payload": .object(["taskId": .string("task-a")]),
            ]),
          ])
        ]),
      ]))
    guard case .backgroundTasksChanged(let threadID, let tasks) = decoded else {
      return XCTFail("expected a typed background task event")
    }
    XCTAssertEqual(threadID, "thread-rich")
    XCTAssertEqual(tasks.map(\.taskId), ["task-a"])
    XCTAssertEqual(tasks.first?.outputAction?.payload["taskId"], "task-a")

    // The rich-chat bridge must reject exactly what the schema rejects.
    XCTAssertThrowsError(
      try RichRuntimeEventDecoder.decode(
        .object([
          "type": .string("background_tasks.changed"),
          "threadId": .string("thread-rich"),
          "tasks": .array([
            .object([
              "taskId": .string("task-a"),
              "kind": .string("command"),
              "description": .string("pnpm test"),
              "category": .string("watcher"),
            ])
          ]),
        ]))
    )

    let exited = try RichRuntimeEventDecoder.decode(
      .object(["type": .string("session.exited"), "threadId": .string("thread-rich")])
    )
    guard case .sessionExited(let exitedThreadID) = exited else {
      return XCTFail("expected a typed session exit")
    }
    XCTAssertEqual(exitedThreadID, "thread-rich")
  }

  func testSnapshotBackgroundTasksWirePresenceIsTriState() throws {
    let present = RichChatControllerTestValues.history(
      sequence: 10,
      backgroundTasks: [Self.rawBackgroundTask("wire")],
      backgroundTasksPresent: true
    )
    let decodedPresent = try JSONDecoder().decode(
      RemoteThreadSnapshot.self, from: JSONEncoder().encode(present)
    )
    XCTAssertTrue(decodedPresent.backgroundTasksPresent)
    XCTAssertEqual(decodedPresent.backgroundTasks?.count, 1)

    let absent = RichChatControllerTestValues.history(sequence: 10)
    let decodedAbsent = try JSONDecoder().decode(
      RemoteThreadSnapshot.self, from: JSONEncoder().encode(absent)
    )
    XCTAssertFalse(decodedAbsent.backgroundTasksPresent)
    XCTAssertNil(decodedAbsent.backgroundTasks)
  }

  func testDelegatedWatchStartsBothKindsAndStopsOnParentCompletion() async throws {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureDelegatedSubscribe(
      .value(RichChatDelegatedWatchResult(history: [], leaseMs: 90_000))
    )
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-sub", itemType: "tool_call",
          payload: .omitted, parentItemID: nil),
        .itemStarted(
          threadID: target.threadID, itemID: "parent-cross", itemType: "tool_call",
          payload: .omitted, parentItemID: nil),
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-sub")
    XCTAssertTrue(suite.delegatedWatch.isWatching("parent-sub"))
    let firstStarted = await waitUntil { await gateway.delegatedSubscriptions.count == 1 }
    XCTAssertTrue(firstStarted)
    let viewerID = await gateway.delegatedSubscriptions.first?.viewerID

    suite.delegatedWatch.start(parentItemID: "parent-cross")
    XCTAssertTrue(suite.delegatedWatch.isWatching("parent-cross"))
    let secondStarted = await waitUntil { await gateway.delegatedSubscriptions.count == 2 }
    XCTAssertTrue(secondStarted)
    let firstViewerAfterSwitch = await gateway.delegatedSubscriptions.first?.viewerID
    XCTAssertEqual(firstViewerAfterSwitch, viewerID)
    let releasedFirst = await waitUntil {
      await gateway.delegatedUnsubscriptions.contains { $0.parentItemID == "parent-sub" }
    }
    XCTAssertTrue(releasedFirst)

    suite.transcript.receiveLiveEvents(
      [
        .itemCompleted(
          threadID: target.threadID, itemID: "parent-cross", payload: .omitted)
      ],
      sequence: 1,
      target: target
    )
    suite.delegatedWatch.syncParentState()
    XCTAssertFalse(suite.delegatedWatch.isWatching("parent-cross"))
    let releasedCross = await waitUntil {
      await gateway.delegatedUnsubscriptions.contains { $0.parentItemID == "parent-cross" }
    }
    XCTAssertTrue(releasedCross)
  }

  func testDelegatedWatchStopReleasesTheSameViewerAfterALateReply() async throws {
    let gateway = RichChatControllerGatewayFake()
    let barrier = RichChatControllerTestBarrier()
    await gateway.configureDelegatedSubscribe(
      .value(RichChatDelegatedWatchResult(history: [], leaseMs: 90_000)),
      barrier: barrier
    )
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-late", itemType: "tool_call",
          payload: .omitted, parentItemID: nil)
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-late")
    await barrier.waitUntilReached()
    let viewerID = await gateway.delegatedSubscriptions.first?.viewerID
    suite.delegatedWatch.stop()
    await barrier.release()
    let released = await waitUntil {
      await gateway.delegatedUnsubscriptions.contains { $0.parentItemID == "parent-late" }
    }
    XCTAssertTrue(released)
    let releasedViewer = await gateway.delegatedUnsubscriptions.first?.viewerID
    XCTAssertEqual(releasedViewer, viewerID)
    XCTAssertFalse(suite.delegatedWatch.isWatching("parent-late"))
  }

  func testDelegatedWatchRetriesTransientFailureAndRenewsWithTheSameViewer() async throws {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureDelegatedSubscribe([
      .failure(.transport),
      .value(RichChatDelegatedWatchResult(history: [], leaseMs: 60)),
    ])
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-retry", itemType: "tool_call",
          payload: .omitted, parentItemID: nil)
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-retry")
    let retried = await waitUntil { await gateway.delegatedSubscriptions.count == 2 }
    XCTAssertTrue(retried)
    let viewerID = await gateway.delegatedSubscriptions.first?.viewerID
    let retriedViewer = await gateway.delegatedSubscriptions.last?.viewerID
    XCTAssertEqual(retriedViewer, viewerID)
    let renewed = await waitUntil { await gateway.delegatedSubscriptions.count >= 3 }
    XCTAssertTrue(renewed)
    let allSameViewer = await gateway.delegatedSubscriptions.allSatisfy { $0.viewerID == viewerID }
    XCTAssertTrue(allSameViewer)
    suite.delegatedWatch.stop()
  }

  func testDelegatedWatchStopWorksWhileRetrying() async throws {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureDelegatedSubscribe(.failure(.transport))
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-retrying", itemType: "tool_call",
          payload: .omitted, parentItemID: nil)
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-retrying")
    let retrying = await waitUntil { suite.delegatedWatch.state.phase == .retrying }
    XCTAssertTrue(retrying)
    let viewerID = await gateway.delegatedSubscriptions.first?.viewerID
    suite.delegatedWatch.stop()
    let released = await waitUntil { await gateway.delegatedUnsubscriptions.count == 1 }
    XCTAssertTrue(released)
    XCTAssertFalse(suite.delegatedWatch.isWatching("parent-retrying"))
    let releasedViewer = await gateway.delegatedUnsubscriptions.first?.viewerID
    XCTAssertEqual(releasedViewer, viewerID)
  }

  func testDelegatedWatchLegacyNoLeaseStaysWatchingUntilStopped() async throws {
    let gateway = RichChatControllerGatewayFake()
    await gateway.configureDelegatedSubscribe(
      .value(RichChatDelegatedWatchResult(history: [], leaseMs: nil))
    )
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-legacy", itemType: "tool_call",
          payload: .omitted, parentItemID: nil)
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-legacy")
    let subscribed = await waitUntil { await gateway.delegatedSubscriptions.count == 1 }
    XCTAssertTrue(subscribed)
    XCTAssertTrue(suite.delegatedWatch.isWatching("parent-legacy"))
    let unsubscribedEarly = await gateway.delegatedUnsubscriptions.isEmpty
    XCTAssertTrue(unsubscribedEarly)
    suite.delegatedWatch.stop()
    let released = await waitUntil { await gateway.delegatedUnsubscriptions.count == 1 }
    XCTAssertTrue(released)
    XCTAssertFalse(suite.delegatedWatch.isWatching("parent-legacy"))
  }

  func testDelegatedWatchSkipsLateLegacyReleaseForRemountedTarget() async throws {
    let gateway = RichChatControllerGatewayFake()
    let barrier = RichChatControllerTestBarrier()
    await gateway.configureDelegatedSubscribe(
      .value(RichChatDelegatedWatchResult(history: [], leaseMs: nil)),
      barrier: barrier
    )
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-remount", itemType: "tool_call",
          payload: .omitted, parentItemID: nil)
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-remount")
    await barrier.waitUntilReached()
    let firstViewerID = await gateway.delegatedSubscriptions.first?.viewerID
    await gateway.clearDelegatedSubscribeBarrier()
    suite.delegatedWatch.stop()
    suite.delegatedWatch.start(parentItemID: "parent-remount")
    let remounted = await waitUntil {
      await gateway.delegatedSubscriptions.count >= 2
        && suite.delegatedWatch.isWatching("parent-remount")
    }
    XCTAssertTrue(remounted)
    await barrier.release()

    try? await Task.sleep(for: .milliseconds(50))
    let releasedOld = await gateway.delegatedUnsubscriptions.contains {
      $0.viewerID == firstViewerID
    }
    XCTAssertFalse(releasedOld)
    XCTAssertTrue(suite.delegatedWatch.isWatching("parent-remount"))

    let secondViewerID = await gateway.delegatedSubscriptions.last?.viewerID
    suite.delegatedWatch.stop()
    let releasedNew = await waitUntil {
      await gateway.delegatedUnsubscriptions.contains { $0.viewerID == secondViewerID }
    }
    XCTAssertTrue(releasedNew)
  }

  func testDelegatedWatchLateScopedLeaseStillReleasesAfterRemount() async throws {
    let gateway = RichChatControllerGatewayFake()
    let barrier = RichChatControllerTestBarrier()
    await gateway.configureDelegatedSubscribe(
      .value(RichChatDelegatedWatchResult(history: [], leaseMs: 90_000)),
      barrier: barrier
    )
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-scoped-remount", itemType: "tool_call",
          payload: .omitted, parentItemID: nil)
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-scoped-remount")
    await barrier.waitUntilReached()
    let firstViewerID = await gateway.delegatedSubscriptions.first?.viewerID
    await gateway.clearDelegatedSubscribeBarrier()
    suite.delegatedWatch.stop()
    suite.delegatedWatch.start(parentItemID: "parent-scoped-remount")
    let remounted = await waitUntil {
      await gateway.delegatedSubscriptions.count >= 2
        && suite.delegatedWatch.isWatching("parent-scoped-remount")
    }
    XCTAssertTrue(remounted)
    await barrier.release()

    let releasedOld = await waitUntil {
      await gateway.delegatedUnsubscriptions.contains { $0.viewerID == firstViewerID }
    }
    XCTAssertTrue(releasedOld)
    XCTAssertTrue(suite.delegatedWatch.isWatching("parent-scoped-remount"))
    suite.delegatedWatch.stop()
  }

  func testDelegatedWatchLateLegacyReplyOnLastCloseReleases() async throws {
    let gateway = RichChatControllerGatewayFake()
    let barrier = RichChatControllerTestBarrier()
    await gateway.configureDelegatedSubscribe(
      .value(RichChatDelegatedWatchResult(history: [], leaseMs: nil)),
      barrier: barrier
    )
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-last", itemType: "tool_call",
          payload: .omitted, parentItemID: nil)
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-last")
    await barrier.waitUntilReached()
    let viewerID = await gateway.delegatedSubscriptions.first?.viewerID
    suite.delegatedWatch.stop()
    await barrier.release()
    let released = await waitUntil {
      await gateway.delegatedUnsubscriptions.contains { $0.viewerID == viewerID }
    }
    XCTAssertTrue(released)
    XCTAssertFalse(suite.delegatedWatch.isWatching("parent-last"))
  }

  func testDelegatedWatchStopsWhenTheSelectedLeaseChanges() async throws {
    let gateway = RichChatControllerGatewayFake()
    let barrier = RichChatControllerTestBarrier()
    await gateway.configureDelegatedSubscribe(
      .value(RichChatDelegatedWatchResult(history: [], leaseMs: 90_000)),
      barrier: barrier
    )
    let suite = RichChatControllerSuite(gateway: gateway)
    let access = RichChatControllerTestValues.access()
    let target = RichChatControllerTestValues.target()
    suite.select(access: access, threadID: target.threadID)
    suite.transcript.receiveLiveEvents(
      [
        .itemStarted(
          threadID: target.threadID, itemID: "parent-host", itemType: "tool_call",
          payload: .omitted, parentItemID: nil)
      ],
      sequence: 0,
      target: target
    )

    suite.delegatedWatch.start(parentItemID: "parent-host")
    await barrier.waitUntilReached()
    let viewerID = await gateway.delegatedSubscriptions.first?.viewerID
    suite.updateAccess(RichChatControllerTestValues.access(host: RichChatControllerTestValues.hostB))
    await barrier.release()
    let released = await waitUntil {
      await gateway.delegatedUnsubscriptions.contains { $0.parentItemID == "parent-host" }
    }
    XCTAssertTrue(released)
    let releasedViewer = await gateway.delegatedUnsubscriptions.first?.viewerID
    XCTAssertEqual(releasedViewer, viewerID)
    XCTAssertFalse(suite.delegatedWatch.isWatching("parent-host"))
  }

  private func waitUntil(
    _ condition: @escaping @MainActor () async -> Bool
  ) async -> Bool {
    for _ in 0..<200 {
      if await condition() { return true }
      try? await Task.sleep(for: .milliseconds(10))
    }
    return false
  }

  private static func backgroundTask(_ id: String) -> RemoteBackgroundTaskIdentity {
    RemoteBackgroundTaskIdentity(
      taskId: id,
      kind: "command",
      description: id,
      startedAt: 1_770_000_000_000,
      category: "command",
      command: "pnpm test"
    )
  }

  /// Raw wire shape for `RemoteThreadSnapshot.backgroundTasks`, which is
  /// intentionally `[JSONValue]` so the controller applies the shared strict
  /// parser. Live events use the typed `backgroundTask` helper above.
  private static func rawBackgroundTask(_ id: String) -> JSONValue {
    .object([
      "taskId": .string(id),
      "kind": .string("command"),
      "description": .string(id),
      "startedAt": .number(1_770_000_000_000),
      "category": .string("command"),
      "command": .string("pnpm test"),
    ])
  }

  private static func history(status: String, sequence: Int = 10) -> RemoteThreadSnapshot {
    var snapshot = RichChatControllerTestValues.history(sequence: sequence)
    snapshot.thread.status = status
    return snapshot
  }
}

/// Test-only transport stub that stalls every request until the test supplies a
/// body, so the production `URLRequest` timeout is the release trigger.
private final class RichChatStallingURLProtocol: URLProtocol {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var started = 0
  nonisolated(unsafe) private static var body: Data?
  nonisolated(unsafe) static var onStart: (() -> Void)?

  static var startedCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return started
  }

  static func respond(with data: Data) {
    lock.lock()
    body = data
    lock.unlock()
  }

  static func reset() {
    lock.lock()
    started = 0
    body = nil
    onStart = nil
    lock.unlock()
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    Self.lock.lock()
    Self.started += 1
    let responseBody = Self.body
    let onStart = Self.onStart
    Self.onStart = nil
    Self.lock.unlock()
    onStart?()
    guard let responseBody else { return }
    let response = HTTPURLResponse(
      url: request.url!, statusCode: 200, httpVersion: nil,
      headerFields: ["Content-Type": "application/json"]
    )!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: responseBody)
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

/// Lock-guarded count of observation invalidations.
private final class RichChatObservationInvalidationCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var invalidations = 0

  var count: Int {
    lock.withLock { invalidations }
  }

  func record() {
    lock.withLock { invalidations += 1 }
  }
}

/// A resumed read (`thread-history-changes`) replays buffered batches whose
/// `usage.spent.occurredAt` is an epoch-millisecond integer. It arrives as a
/// `Double`; a lossy `Decimal(Double)` conversion made the strict integer check
/// reject it, so the whole read failed as a transport error and the transcript
/// stuck on the "Something went wrong" banner (and a running turn).
final class RichChatHistoryResumeNumberFidelityTests: XCTestCase {
  func testBridgeKeepsEpochMillisecondIntegersExact() throws {
    let base: Int64 = 1_796_578_600_000
    for index in 0..<1_000 {
      let value = base + Int64(index) * 7_919
      let json = try RichChatRemoteModelBridge.json(.number(Double(value)))
      XCTAssertEqual(json.exactInt64Value, value, "lossy conversion of \(value)")
      XCTAssertEqual(RichJSON(jsonValue: .number(Double(value)))?.exactInt64Value, value)
    }
  }

  func testBridgeKeepsFractionsAndLargeMagnitudesFinite() throws {
    XCTAssertEqual(try RichChatRemoteModelBridge.json(.number(0.25)).decimalValue, Decimal(string: "0.25"))
    XCTAssertEqual(try RichChatRemoteModelBridge.json(.number(-12)).exactInt64Value, -12)
    XCTAssertNil(try RichChatRemoteModelBridge.json(.number(1.5)).exactInt64Value)
    XCTAssertNotNil(try RichChatRemoteModelBridge.json(.number(1e300)).decimalValue)
  }

  func testHistoryChangesReplayWithUsageSpentDecodes() throws {
    let threadID = "00000000-0000-4000-8000-000000000001"
    let outcome = try GeneratedRemoteV3Contract.threadHistoryChangesResponse(
      Data(Self.usageSpentReplay.utf8), expectedThreadID: threadID)
    guard case .events(let resumed) = outcome else { return XCTFail("expected an events outcome") }
    XCTAssertEqual(resumed.batches.map(\.seq), [303, 306])
    XCTAssertTrue(resumed.batches[0].events.contains { if case .usageSpent = $0 { true } else { false } })
    XCTAssertNoThrow(try RichChatRemoteModelBridge.completedTurns(resumed.completedTurns))
  }

  // Shape captured from a host while a turn finished with the thread closed;
  // identifiers are synthetic.
  private static let usageSpentReplay = #"""
  {"snapshotSeq":318,"thread":{"id":"00000000-0000-4000-8000-000000000001","projectId":"00000000-0000-4000-8000-000000000002","title":"Reply with OK only","agentKind":"claude","additionalDirectories":[],"workspaceGrantRevision":0,"config":{"model":"claude-haiku-4-5-20251001","approvalPolicy":"default","crossagentMcp":true},"status":"idle","attention":"none","canResumeWithConfig":true,"sessionRef":{"providerSessionId":"00000000-0000-4000-8000-000000000003","discoveredAt":"2026-12-06T17:17:49.834Z"},"archived":false,"done":false,"starred":false,"presentationMode":"gui","createdAt":"2026-12-06T17:17:49.615Z","updatedAt":"2026-12-06T17:37:54.259Z","lastTurnStartedAt":"2026-12-06T17:37:54.259Z","lastTurnEndedAt":"2026-12-06T17:37:55.206Z","threadStatusSource":"server","sessionConfigOptions":null},"runtimeStateCurrent":true,"completedTurns":[{"startedAt":"2026-12-06T17:17:49.615Z","endedAt":"2026-12-06T17:17:54.531Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000004"},{"startedAt":"2026-12-06T17:26:27.821Z","endedAt":"2026-12-06T17:26:29.303Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000005"},{"startedAt":"2026-12-06T17:27:06.753Z","endedAt":"2026-12-06T17:27:08.211Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000006"},{"startedAt":"2026-12-06T17:27:46.093Z","endedAt":"2026-12-06T17:27:47.490Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000007"},{"startedAt":"2026-12-06T17:28:57.440Z","endedAt":"2026-12-06T17:28:58.790Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000008"},{"startedAt":"2026-12-06T17:30:02.614Z","endedAt":"2026-12-06T17:30:03.989Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000009"},{"startedAt":"2026-12-06T17:32:42.546Z","endedAt":"2026-12-06T17:32:43.816Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000010"},{"startedAt":"2026-12-06T17:33:46.562Z","endedAt":"2026-12-06T17:33:48.005Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000011"},{"startedAt":"2026-12-06T17:35:54.311Z","endedAt":"2026-12-06T17:35:55.654Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000012"},{"startedAt":"2026-12-06T17:37:01.953Z","endedAt":"2026-12-06T17:37:03.169Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000013"},{"startedAt":"2026-12-06T17:37:54.261Z","endedAt":"2026-12-06T17:37:55.213Z","anchorItemId":"asst-00000000-0000-4000-8000-000000000014"}],"completedTurnsNextCursor":null,"contextUsage":{"usedTokens":61348,"maxTokens":200000,"breakdown":[{"id":"system-prompt-0","label":"System prompt","tokens":8698},{"id":"system-tools-1","label":"System tools","tokens":11399},{"id":"mcp-server-instructions-2","label":"MCP server instructions","tokens":3624},{"id":"memory-files-5","label":"Memory files","tokens":9714},{"id":"skills-6","label":"Skills","tokens":2327},{"id":"messages-7","label":"Messages","tokens":25586}]},"backgroundTasks":[],"followUpQueue":null,"kind":"events","runtimeResumeCursor":"hr1.test-cursor","batches":[{"seq":303,"events":[{"type":"usage.spent","threadId":"00000000-0000-4000-8000-000000000001","usage":{"counterKind":"per-call","counter":61351,"scopeId":"00000000-0000-4000-8000-000000000003","epoch":0,"sampleId":"msg_test:req_test","occurredAt":1796578675191,"model":"claude-haiku-4-5-20251001","tokens":{"input":10,"output":4,"cacheRead":61155,"cacheWrite":182,"cacheWrite1h":0}}},{"type":"item.completed","threadId":"00000000-0000-4000-8000-000000000001","itemId":"reason-00000000-0000-4000-8000-000000000015"},{"type":"item.started","threadId":"00000000-0000-4000-8000-000000000001","itemId":"asst-00000000-0000-4000-8000-000000000014","itemType":"assistant_message"},{"type":"content.delta","threadId":"00000000-0000-4000-8000-000000000001","itemId":"asst-00000000-0000-4000-8000-000000000014","stream":"assistant_text","delta":"OK"},{"type":"usage.spent","threadId":"00000000-0000-4000-8000-000000000001","usage":{"counterKind":"per-call","counter":61351,"scopeId":"00000000-0000-4000-8000-000000000003","epoch":0,"sampleId":"msg_test:req_test","occurredAt":1796578675191,"model":"claude-haiku-4-5-20251001","tokens":{"input":10,"output":4,"cacheRead":61155,"cacheWrite":182,"cacheWrite1h":0}}},{"type":"item.completed","threadId":"00000000-0000-4000-8000-000000000001","itemId":"asst-00000000-0000-4000-8000-000000000014"},{"type":"turn.completed","threadId":"00000000-0000-4000-8000-000000000001","turnId":"turn-00000000-0000-4000-8000-000000000016","state":"completed"}]},{"seq":306,"events":[{"type":"context.updated","threadId":"00000000-0000-4000-8000-000000000001","usage":{"usedTokens":61348,"maxTokens":200000,"breakdown":[{"id":"system-prompt-0","label":"System prompt","tokens":8698},{"id":"system-tools-1","label":"System tools","tokens":11399},{"id":"mcp-server-instructions-2","label":"MCP server instructions","tokens":3624},{"id":"memory-files-5","label":"Memory files","tokens":9714},{"id":"skills-6","label":"Skills","tokens":2327},{"id":"messages-7","label":"Messages","tokens":25586}]}}]}]}
  """#
}

/// A warm `thread-history-changes` read that cannot be applied must not strand
/// the transcript on the request-failed banner: the resume cursor never moves,
/// so every reopen and "Try Again" would repeat the same failing read. Any
/// non-cancellation resume failure falls back to the full snapshot read once.
@MainActor
final class RichChatHistoryResumeFallbackTests: XCTestCase {
  private func snapshot(itemID: String, sequence: Int, cursor: String) -> RemoteThreadSnapshot {
    RemoteThreadSnapshot(
      snapshotSeq: sequence,
      thread: RichChatControllerTestValues.thread(),
      runtimeItems: [
        PersistedRuntimeItem(
          id: itemID, type: "assistant_message", state: "completed",
          payload: .object(["text": .string(itemID)]), streams: [:])
      ],
      completedTurns: [],
      updatedAt: "2026-12-06T00:00:00.000Z",
      runtimeResumeCursor: cursor
    )
  }

  /// A controller whose first load installed a snapshot with a resume cursor,
  /// so the next `loadHistory` takes the warm `history/changes` path.
  private func warmController(
    _ gateway: RichChatControllerGatewayFake
  ) async -> RichChatTranscriptController {
    await gateway.configureHistory(
      .value(snapshot(itemID: "warm", sequence: 10, cursor: "hr1.warm")))
    let controller = RichChatTranscriptController(gateway: gateway)
    controller.activate(
      access: RichChatControllerTestValues.access(),
      threadID: RichChatControllerTestValues.target().threadID)
    await controller.loadHistory()
    XCTAssertEqual(controller.state.loadState, .loaded)
    XCTAssertEqual(controller.state.runtimeResumeCursor, "hr1.warm")
    return controller
  }

  func testUnappliableResumeFallsBackToSnapshotAndLoads() async throws {
    let failures: [any Error] = [
      RichChatGatewayError.transport,
      RichDomainDecodeError.invalidRuntimeEvent,
      RichChatGatewayError.http(statusCode: 500, code: nil, missingScope: nil),
    ]
    for failure in failures {
      let gateway = RichChatControllerGatewayFake()
      let controller = await warmController(gateway)
      await gateway.configureHistoryChanges { throw failure }
      await gateway.configureHistory(
        .value(snapshot(itemID: "fresh", sequence: 20, cursor: "hr1.fresh")))

      await controller.loadHistory()

      XCTAssertEqual(controller.state.loadState, .loaded, "\(failure)")
      XCTAssertEqual(controller.state.transcript?.itemsInOrder.map(\.id), ["fresh"], "\(failure)")
      XCTAssertEqual(controller.state.runtimeResumeCursor, "hr1.fresh", "\(failure)")
      let changes = await gateway.historyChangesCount
      let snapshots = await gateway.historyCount
      XCTAssertEqual(changes, 1, "\(failure)")
      XCTAssertEqual(snapshots, 2, "one warm install plus exactly one fallback: \(failure)")
    }
  }

  func testCancelledResumeDoesNotFallBack() async throws {
    let gateway = RichChatControllerGatewayFake()
    let controller = await warmController(gateway)
    await gateway.configureHistoryChanges { throw CancellationError() }

    await controller.loadHistory()

    XCTAssertEqual(controller.state.loadState, .idle)
    let snapshots = await gateway.historyCount
    XCTAssertEqual(snapshots, 1, "a cancelled resume must not issue a snapshot read")
  }

  func testFailingSnapshotAfterResumeFailureEndsFailedAfterOneAttempt() async throws {
    let gateway = RichChatControllerGatewayFake()
    let controller = await warmController(gateway)
    await gateway.configureHistoryChanges { throw RichChatGatewayError.transport }
    await gateway.configureHistory(.failure(.transport))

    await controller.loadHistory()

    XCTAssertEqual(controller.state.loadState, .failed(.transport))
    let changes = await gateway.historyChangesCount
    let snapshots = await gateway.historyCount
    XCTAssertEqual(changes, 1)
    XCTAssertEqual(snapshots, 2, "one warm install plus exactly one failed fallback attempt")

    // A later successful load clears the failed state.
    await gateway.configureHistoryChanges { throw RichChatGatewayError.transport }
    await gateway.configureHistory(
      .value(snapshot(itemID: "recovered", sequence: 30, cursor: "hr1.recovered")))
    await controller.loadHistory()
    XCTAssertEqual(controller.state.loadState, .loaded)
    XCTAssertEqual(controller.state.transcript?.itemsInOrder.map(\.id), ["recovered"])
  }
}
