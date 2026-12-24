import Foundation
import XCTest

@testable import App

@MainActor
final class RichChatTerminalControllerTests: XCTestCase {
  func testEnsuringTheSameWatchRetainsTheCursorAcrossAdaptiveRemounts() async {
    let gateway = TerminalControllerGateway()
    let controller = RichChatTerminalController(
      gateway: gateway,
      watchIDGenerator: TerminalSequenceWatchIDGenerator(["watch-1", "watch-2"])
    )
    let access = Self.access()
    let target = RichChatThreadTarget(lease: access.lease, threadID: "thread-1")
    controller.activate(access: access, threadID: target.threadID)
    await controller.ensureWatching(terminalID: target.threadID)
    await controller.receive(
      .cursor(TerminalCursorFrame(
        kind: .baseline, terminalID: target.threadID, watchID: "watch-1",
        generation: "generation-1", fromCursor: 0, toCursor: 3, data: "abc"
      )),
      target: target
    )

    await controller.ensureWatching(terminalID: target.threadID)
    await controller.ensureWatching(terminalID: target.threadID)
    let activeWatches = await gateway.watchIDs()
    XCTAssertEqual(activeWatches, ["watch-1"])
    XCTAssertEqual(controller.state.cursor?.transcript, "abc")

    await controller.watch(terminalID: target.threadID)
    let restartedWatches = await gateway.watchIDs()
    XCTAssertEqual(restartedWatches, ["watch-1", "watch-2"])
  }

  func testBaselineRepliesFromCursorAnswersOnlyTheLiveSuffix() {
    let controller = RichChatTerminalController(gateway: TerminalControllerGateway())
    controller.activate(access: Self.access(), threadID: "thread-1")
    var replies: [String] = []
    controller.queryResponder = TerminalQueryResponder { replies.append($0) }

    // The terminal query sits at the replies-from cursor: the historical
    // prefix replays silently and the suffix is answered as live output.
    controller.offerCursorFrameToQueryResponder(
      TerminalCursorFrame(
        kind: .baseline, terminalID: "thread-1", watchID: "watch-1",
        generation: "generation-1", fromCursor: 100, toCursor: 109,
        data: "hello\u{1b}[0c", repliesFromCursor: 105
      ))
    XCTAssertEqual(replies, ["\u{1b}[?1;2c"])

    // A query before the replies-from cursor stays historical: only the
    // suffix query is answered, exactly once.
    controller.resetQueryResponder()
    replies.removeAll()
    controller.offerCursorFrameToQueryResponder(
      TerminalCursorFrame(
        kind: .baseline, terminalID: "thread-1", watchID: "watch-1",
        generation: "generation-1", fromCursor: 0, toCursor: 8,
        data: "\u{1b}[0c\u{1b}[0c", repliesFromCursor: 4
      ))
    XCTAssertEqual(replies, ["\u{1b}[?1;2c"])

    // The same baseline without the field answers nothing at all.
    controller.resetQueryResponder()
    replies.removeAll()
    controller.offerCursorFrameToQueryResponder(
      TerminalCursorFrame(
        kind: .baseline, terminalID: "thread-1", watchID: "watch-1",
        generation: "generation-1", fromCursor: 100, toCursor: 109,
        data: "hello\u{1b}[0c"
      ))
    XCTAssertTrue(replies.isEmpty)

    // A replies-from cursor inside a surrogate pair rounds up past the low
    // surrogate, so a query following the astral character is answered.
    controller.resetQueryResponder()
    replies.removeAll()
    controller.offerCursorFrameToQueryResponder(
      TerminalCursorFrame(
        kind: .baseline, terminalID: "thread-1", watchID: "watch-1",
        generation: "generation-1", fromCursor: 0, toCursor: 6,
        data: "😀\u{1b}[0c", repliesFromCursor: 1
      ))
    XCTAssertEqual(replies, ["\u{1b}[?1;2c"])

    // A split between "\r" and "\n" is not a grapheme boundary but must
    // still answer the trailing query exactly once.
    controller.resetQueryResponder()
    replies.removeAll()
    controller.offerCursorFrameToQueryResponder(
      TerminalCursorFrame(
        kind: .baseline, terminalID: "thread-1", watchID: "watch-1",
        generation: "generation-1", fromCursor: 0, toCursor: 8,
        data: "ok\r\n\u{1b}[0c", repliesFromCursor: 3
      ))
    XCTAssertEqual(replies, ["\u{1b}[?1;2c"])
  }

  func testLatestViewportWaitsForAnInFlightCommandInsteadOfBeingDroppedAsBusy() async {
    let write = RichChatControllerTestBarrier()
    let resized = expectation(description: "Latest viewport reaches the host after input")
    let gateway = TerminalControllerGateway(writeBarrier: write, onResize: { resized.fulfill() })
    let controller = RichChatTerminalController(gateway: gateway)
    controller.activate(access: Self.access(), threadID: "thread-1")
    await controller.watch(terminalID: "thread-1")
    let input = Task { await controller.write("printf 'a\\nb'\n") }
    await write.waitUntilReached()

    // A wrapped command clears: the output gains rows while the write still
    // owns the operation. Only the final geometry needs to reach the PTY.
    controller.resize(.init(columns: 80, rows: 10))
    controller.resize(.init(columns: 80, rows: 20))
    controller.resize(.init(columns: 80, rows: 30))
    XCTAssertEqual(controller.state.operation, .input)
    XCTAssertNil(controller.state.failure)
    await write.release()
    await input.value
    await fulfillment(of: [resized], timeout: 5)
    let sizes = await gateway.resizeSizes()
    XCTAssertEqual(sizes, [.init(columns: 80, rows: 30)])
    XCTAssertNil(controller.state.failure)
  }

  func testReplacingAWatchDropsItsQueuedViewportWithoutCancellingUserInput() async {
    let write = RichChatControllerTestBarrier()
    let unexpected = expectation(description: "Retired watch must not resize")
    unexpected.isInverted = true
    let gateway = TerminalControllerGateway(writeBarrier: write, onResize: { unexpected.fulfill() })
    let controller = RichChatTerminalController(gateway: gateway)
    controller.activate(access: Self.access(), threadID: "thread-1")
    await controller.watch(terminalID: "thread-1")
    let input = Task { await controller.write("pwd\n") }
    await write.waitUntilReached()
    controller.resize(.init(columns: 90, rows: 40))
    await Task.yield()
    await controller.watch(terminalID: "thread-1")
    await write.release()
    await input.value
    await fulfillment(of: [unexpected], timeout: 0.2)
    let cancelled = await gateway.inputWasCancelled()
    XCTAssertFalse(cancelled, "Cancelling an obsolete resize cannot cancel an independent command")
  }

  func testGapInstallsFreshWatchBaselineWithNewWatchIdentity() async {
    let replacementWatch = RichChatControllerTestBarrier()
    let gateway = TerminalControllerGateway(secondWatchBarrier: replacementWatch)
    let controller = RichChatTerminalController(
      gateway: gateway,
      watchIDGenerator: TerminalSequenceWatchIDGenerator(["watch-1", "watch-2"])
    )
    let access = Self.access()
    let target = RichChatThreadTarget(lease: access.lease, threadID: "thread-1")
    controller.activate(access: access, threadID: target.threadID)
    await controller.watch(terminalID: target.threadID)
    await controller.receive(
      .cursor(
        TerminalCursorFrame(
          kind: .baseline,
          terminalID: target.threadID,
          watchID: "watch-1",
          generation: "generation-1",
          fromCursor: 0,
          toCursor: 3,
          data: "abc"
        )
      ),
      target: target
    )
    await controller.receive(
      .cursor(
        TerminalCursorFrame(
          kind: .output,
          terminalID: target.threadID,
          watchID: "watch-1",
          generation: "generation-1",
          fromCursor: 4,
          toCursor: 5,
          data: "x"
        )
      ),
      target: target
    )

    await replacementWatch.waitUntilReached()
    await replacementWatch.release()
    let watches = await gateway.watchIDs()
    XCTAssertEqual(watches, ["watch-1", "watch-2"])
    XCTAssertEqual(controller.state.watchID, "watch-2")
    // The v2 rewatch retains the durable position: the seeded cursor keeps
    // the baseline/transcript under the new watch id and presents resume, so
    // a served suffix APPENDS instead of replacing the history.
    XCTAssertEqual(controller.state.cursor?.baselineReceived, true)
    XCTAssertEqual(controller.state.cursor?.generation, "generation-1")
    XCTAssertEqual(controller.state.cursor?.transcript, "abc")
    let resumes = await gateway.recordedResumes()
    XCTAssertEqual(resumes.count, 2)
    XCTAssertNil(resumes[0])
    XCTAssertEqual(resumes[1], RichChatTerminalWatchResume(generation: "generation-1", cursor: 3))
  }

  func testOutputMissingBeforeTheBaselineRefreshesWithoutWaitingForMoreOutput() async {
    let gateway = TerminalControllerGateway()
    let refresh = RichChatRefreshRecorder()
    let controller = RichChatTerminalController(
      gateway: gateway,
      watchIDGenerator: TerminalSequenceWatchIDGenerator(["watch-1", "watch-2"]),
      refreshRequester: refresh
    )
    let access = Self.access()
    let target = RichChatThreadTarget(lease: access.lease, threadID: "thread-1")
    controller.activate(access: access, threadID: target.threadID)
    await controller.watch(terminalID: target.threadID)

    func deliver(
      _ kind: TerminalCursorFrameKind, _ from: Int64, _ to: Int64, _ data: String
    ) async {
      await controller.receive(
        .cursor(
          TerminalCursorFrame(
            kind: kind, terminalID: target.threadID, watchID: "watch-1",
            generation: "generation-1", fromCursor: from, toCursor: to, data: data
          )),
        target: target
      )
    }
    // [5, 6) never arrives, and the baseline is the last frame delivered.
    await deliver(.output, 3, 5, "de")
    await deliver(.output, 6, 7, "g")
    let whileBuffering = await refresh.requests.count
    XCTAssertEqual(whileBuffering, 0)
    await deliver(.baseline, 0, 3, "abc")

    let reasons = await refresh.requests.map(\.1)
    XCTAssertEqual(reasons, [.terminalCursorInvalidated])
    await controller.resyncTask.wait()
    let watches = await gateway.watchIDs()
    XCTAssertEqual(watches, ["watch-1", "watch-2"])
    let resumes = await gateway.recordedResumes()
    XCTAssertEqual(
      resumes.last, RichChatTerminalWatchResume(generation: "generation-1", cursor: 5))
    XCTAssertEqual(controller.state.cursor?.transcript, "abcde")
    XCTAssertFalse(controller.state.requiresAuthoritativeRefresh)
  }

  func testResumeSuffixAppendsOntoTheRetainedTranscriptAfterRewatch() async {
    let gateway = TerminalControllerGateway()
    let controller = RichChatTerminalController(
      gateway: gateway,
      watchIDGenerator: TerminalSequenceWatchIDGenerator(["watch-1", "watch-2"])
    )
    let access = Self.access()
    let target = RichChatThreadTarget(lease: access.lease, threadID: "thread-1")
    controller.activate(access: access, threadID: target.threadID)
    await controller.watch(terminalID: target.threadID)
    await controller.receive(
      .cursor(
        TerminalCursorFrame(
          kind: .baseline,
          terminalID: target.threadID,
          watchID: "watch-1",
          generation: "generation-1",
          fromCursor: 0,
          toCursor: 3,
          data: "abc"
        )
      ),
      target: target
    )

    // Rewatch: the seeded cursor keeps the established position under the
    // NEW watch id, so a served resume suffix APPENDS onto the transcript.
    await controller.watch(terminalID: target.threadID)
    XCTAssertEqual(controller.state.cursor?.watchID, "watch-2")
    XCTAssertEqual(controller.state.cursor?.transcript, "abc")
    let lastResume = await gateway.recordedResumes().last ?? nil
    XCTAssertEqual(
      lastResume,
      RichChatTerminalWatchResume(generation: "generation-1", cursor: 3)
    )

    await controller.receive(
      .cursor(
        TerminalCursorFrame(
          kind: .baseline,
          terminalID: target.threadID,
          watchID: "watch-2",
          generation: "generation-1",
          fromCursor: 3,
          toCursor: 6,
          data: "def"
        )
      ),
      target: target
    )
    XCTAssertEqual(controller.state.cursor?.transcript, "abcdef")
    XCTAssertEqual(controller.state.cursor?.toCursor, 6)
  }

  func testBackgroundStopsTransportAndLateFramesCannotPublish() async {
    let gateway = TerminalControllerGateway()
    let controller = RichChatTerminalController(
      gateway: gateway,
      watchIDGenerator: TerminalSequenceWatchIDGenerator(["watch-1"])
    )
    let access = Self.access()
    let target = RichChatThreadTarget(lease: access.lease, threadID: "thread-1")
    controller.activate(access: access, threadID: target.threadID)
    await controller.watch(terminalID: target.threadID)

    controller.enterBackground()
    await controller.suspendTransport()
    await controller.receive(
      .cursor(
        TerminalCursorFrame(
          kind: .baseline,
          terminalID: target.threadID,
          watchID: "watch-1",
          generation: "generation-1",
          fromCursor: 0,
          toCursor: 4,
          data: "late"
        )
      ),
      target: target
    )

    let stops = await gateway.stopCount()
    XCTAssertGreaterThanOrEqual(stops, 1)
    XCTAssertNil(controller.state.cursor)
    XCTAssertEqual(controller.state.lifecycle, .inactive)
  }

  func testInputTransportFailureIsAttemptedExactlyOnce() async {
    let gateway = TerminalControllerGateway(writeFailure: .transport)
    let controller = RichChatTerminalController(
      gateway: gateway,
      watchIDGenerator: TerminalSequenceWatchIDGenerator(["watch-1"])
    )
    controller.activate(access: Self.access(), threadID: "thread-1")
    // Input is only accepted by a watching terminal, so establish the watch first.
    await controller.watch(terminalID: "thread-1")
    XCTAssertEqual(controller.state.lifecycle, .watching)

    await controller.write("pwd\n")

    let writes = await gateway.writeCount()
    XCTAssertEqual(writes, 1)
    XCTAssertEqual(controller.state.failure, .transport)
  }

  func testInputIsRefusedWithoutAWatchingTerminal() async {
    let gateway = TerminalControllerGateway()
    let controller = RichChatTerminalController(gateway: gateway)
    controller.activate(access: Self.access(), threadID: "thread-1")

    await controller.write("pwd\n")

    let writes = await gateway.writeCount()
    XCTAssertEqual(writes, 0)
    XCTAssertEqual(controller.state.failure, .unavailable)
  }

  private static func access() -> RichChatSessionAccess {
    RichChatSessionAccess(
      lease: RichChatHostLease(
        connectionID: ClientConnectionID(
          UUID(uuidString: "88888888-8888-4888-8888-888888888888")!
        ),
        generation: 2
      ),
      isOnline: true,
      isReady: true,
      capabilities: [.terminalRead, .terminalOperate]
    )
  }
}

final class TerminalSequenceWatchIDGenerator: RichChatWatchIDGenerating, @unchecked Sendable {
  private let lock = NSLock()
  private var values: [String]

  init(_ values: [String]) { self.values = values }

  func makeRichChatWatchID() -> String {
    lock.withLock { values.isEmpty ? "fallback-watch" : values.removeFirst() }
  }
}

actor TerminalControllerGateway: RichChatTerminalGateway {
  private var watches: [String] = []
  private var resumes: [RichChatTerminalWatchResume?] = []
  private var writes = 0
  private var stops = 0
  private let writeFailure: RichChatGatewayError?
  private let secondWatchBarrier: RichChatControllerTestBarrier?
  private let writeBarrier: RichChatControllerTestBarrier?
  private let onResize: (@Sendable () -> Void)?
  private var sizes: [RichChatTerminalSize] = []
  private var cancelledInput = false

  init(
    writeFailure: RichChatGatewayError? = nil,
    secondWatchBarrier: RichChatControllerTestBarrier? = nil,
    writeBarrier: RichChatControllerTestBarrier? = nil,
    onResize: (@Sendable () -> Void)? = nil
  ) {
    self.writeFailure = writeFailure
    self.secondWatchBarrier = secondWatchBarrier
    self.writeBarrier = writeBarrier
    self.onResize = onResize
  }

  func watchRichTerminal(
    target _: RichChatThreadTarget,
    terminalID _: String,
    watchID: String,
    resume: RichChatTerminalWatchResume?
  ) async {
    watches.append(watchID)
    resumes.append(resume)
    if watches.count == 2 { await secondWatchBarrier?.suspend() }
  }

  func recordedResumes() -> [RichChatTerminalWatchResume?] { resumes }

  func unwatchRichTerminal(target _: RichChatThreadTarget, terminalID _: String) {}
  func startRichTerminal(target _: RichChatThreadTarget, input _: RichChatTerminalStartInput) {}

  func writeRichTerminal(target _: RichChatThreadTarget, data _: String) async throws {
    writes += 1
    await writeBarrier?.suspend()
    cancelledInput = Task.isCancelled
    if let writeFailure { throw writeFailure }
  }

  func resizeRichTerminal(target _: RichChatThreadTarget, size: RichChatTerminalSize) {
    sizes.append(size)
    onResize?()
  }
  func closeRichTerminal(target _: RichChatThreadTarget) {}

  func stopRichTerminalTransport(target _: RichChatThreadTarget) {
    stops += 1
  }

  func watchIDs() -> [String] { watches }
  func writeCount() -> Int { writes }
  func stopCount() -> Int { stops }
  func resizeSizes() -> [RichChatTerminalSize] { sizes }
  func inputWasCancelled() -> Bool { cancelledInput }
}
