import Foundation
import Observation

/// The watch id, selected-host lease, thread id, and terminal cursor generation jointly own
/// terminal output. Any mismatch is ignored, including late frames after backgrounding.
@MainActor
@Observable
final class RichChatTerminalController {
  private(set) var state = RichChatTerminalControllerState()

  private let gateway: any RichChatTerminalGateway
  private let watchIDGenerator: any RichChatWatchIDGenerating
  private let refreshRequester: any RichChatAuthoritativeRefreshRequesting
  /// Answers device queries in live PTY output; replies bypass `.watching` (see `TerminalQueryResponder`).
  @ObservationIgnored lazy var queryResponder = TerminalQueryResponder {
    [weak self] reply in
    guard let self, !reply.isEmpty, let target = self.state.target else { return }
    Task { try? await self.gateway.writeRichTerminal(target: target, data: reply) }
  }
  private let watchTask = RichChatControllerTaskSlot()
  private let streamTask = RichChatControllerTaskSlot()
  private let resyncTask = RichChatControllerTaskSlot()
  private let operationTask = RichChatControllerTaskSlot()
  private let resizeTask = RichChatControllerTaskSlot()
  private var pendingResize: RichChatTerminalSize?
  private var revision: UInt64 = 0
  private var isBackgrounded = false

  init(
    gateway: any RichChatTerminalGateway,
    watchIDGenerator: any RichChatWatchIDGenerating = RichChatUUIDWatchIDGenerator(),
    refreshRequester: any RichChatAuthoritativeRefreshRequesting =
      RichChatNoopRefreshRequester()
  ) {
    self.gateway = gateway
    self.watchIDGenerator = watchIDGenerator
    self.refreshRequester = refreshRequester
  }

  func activate(access: RichChatSessionAccess, threadID: String) {
    let previousTarget = state.target
    cancelOwnedWork()
    revision &+= 1
    isBackgrounded = false
    let nextTarget = RichChatThreadTarget(lease: access.lease, threadID: threadID)
    state = RichChatTerminalControllerState(
      access: access,
      target: nextTarget
    )
    if let previousTarget, previousTarget != nextTarget {
      Task { [gateway] in await gateway.stopRichTerminalTransport(target: previousTarget) }
    }
  }

  func updateAccess(_ access: RichChatSessionAccess) {
    guard state.target?.lease == access.lease else {
      deactivate()
      return
    }
    state.access = access
  }

  func deactivate() {
    let target = state.target
    cancelOwnedWork()
    revision &+= 1
    isBackgrounded = false
    state = RichChatTerminalControllerState()
    if let target {
      Task { [gateway] in await gateway.stopRichTerminalTransport(target: target) }
    }
  }

  func enterBackground() {
    let target = state.target
    cancelOwnedWork()
    revision &+= 1
    isBackgrounded = true
    state.enterBackground()
    if let target {
      Task { [gateway] in await gateway.stopRichTerminalTransport(target: target) }
    }
  }

  func leaveBackground(access: RichChatSessionAccess) {
    guard state.target?.lease == access.lease else { return }
    state.access = access
    isBackgrounded = false
  }

  func acknowledgeAuthoritativeRefresh() {
    state.requiresAuthoritativeRefresh = false
    if state.failure == .ambiguousOutcome { state.failure = nil }
  }

  func applyHostStreamGeneration(threadID: String, generation: String, fromCursor: Int64) {
    guard !isBackgrounded, let target = state.target, target.threadID == threadID,
      let terminalID = state.terminalID, terminalID == threadID,
      state.cursor?.generation != generation, state.lastStreamBoundaryGeneration != generation,
      fromCursor >= (state.cursor?.toCursor ?? 0)
    else { return }
    cancelOwnedWork()
    revision &+= 1
    state.lastStreamBoundaryGeneration = generation
    state.streamBoundaryRevision += 1
    state.lifecycle = .starting
    state.connectionState = .connecting
    state.operation = nil
    state.watchID = nil
    scheduleFreshBaseline(terminalID: terminalID, target: target)
  }

  /// Applies an accepted, contiguous `thread-reset` for the exact watched thread.
  ///
  /// Canonical semantics (`resetForNewPty` in `XTermSurface.tsx`): the PTY restarted,
  /// so this watch generation's transcript, cursor, and baseline are dropped, while
  /// the watch *intent* survives — the surface re-hydrates once against the new
  /// generation. When the session is no longer scope-authorized, online, or ready,
  /// the stale transcript is still dropped but no fresh watch is requested.
  @discardableResult
  func applyHostThreadReset(threadID: String) -> Bool {
    guard !isBackgrounded, let target = state.target, target.threadID == threadID,
      let terminalID = state.terminalID
    else { return false }
    // Any in-flight watch or pending rebaseline belongs to the dead generation.
    cancelResize()
    watchTask.cancel()
    resyncTask.cancel()
    state.watchID = nil
    state.cursor = nil
    state.exit = nil
    state.failure = nil
    state.requiresAuthoritativeRefresh = false
    guard let access = state.access, access.controllerGate(.terminalRead) == nil else {
      state.lifecycle = .inactive
      state.connectionState = .idle
      return false
    }
    state.lifecycle = .starting
    state.connectionState = .connecting
    let owner = revision
    // Exactly one fresh watch: the slot cancels any predecessor before launching,
    // and a cancelled rebaseline (exit, dismissal, host switch) never reaches the
    // gateway — cancellation is not an error and is never retried.
    resyncTask.launch { [weak self] in
      guard !Task.isCancelled, let self, self.owns(target: target, revision: owner),
        self.state.terminalID == terminalID
      else { return }
      await self.watch(terminalID: terminalID)
    }
    return true
  }

  /// Applies an accepted `thread-exited` for the exact watched thread.
  ///
  /// The authority marks the PTY exited and never re-opens it, so the transcript,
  /// the watch intent, and the lifecycle are all left alone and no fresh watch is
  /// requested.
  @discardableResult
  func applyHostThreadExit(threadID: String, exitCode: Int?) -> Bool {
    guard !isBackgrounded, let target = state.target, target.threadID == threadID,
      let terminalID = state.terminalID
    else { return false }
    // A pending rebaseline would re-open a terminal the host just reported gone.
    resyncTask.cancel()
    cancelResize()
    state.exit = RichChatTerminalExit(terminalID: terminalID, exitCode: exitCode)
    return true
  }

  func start(_ input: RichChatTerminalStartInput) async {
    guard !input.shellID.isEmpty,
      input.initialSize.map(RichChatTerminalWatchPolicy.isValidSize) ?? true
    else {
      state.failure = .invalidRequest
      return
    }
    await runOperation(.start) { gateway, target in
      try await gateway.startRichTerminal(target: target, input: input)
    }
  }

  /// Adaptive remounts and repeated foreground/access callbacks share the
  /// current watch. Explicit retries and PTY resets can still replace it.
  func ensureWatching(terminalID: String) async {
    if state.terminalID == terminalID,
      state.lifecycle == .starting || state.lifecycle == .watching
    {
      return
    }
    await watch(terminalID: terminalID)
  }

  func watch(terminalID: String) async {
    guard !terminalID.isEmpty else {
      state.failure = .invalidRequest
      return
    }
    guard let context = context(capability: .terminalRead) else { return }
    let watchID = watchIDGenerator.makeRichChatWatchID()
    guard !watchID.isEmpty else {
      state.failure = .invalidRequest
      return
    }
    watchTask.cancel()
    cancelResize()
    resetQueryResponder()
    let resume = state.beginWatch(terminalID: terminalID, watchID: watchID)
    do {
      try await ensureEventStream(context)
    } catch is CancellationError {
      return
    } catch {
      guard owns(context) else { return }
      state.applyWatchFailure(RichChatControllerFailure.map(error))
      return
    }
    watchTask.launch { [weak self] in
      guard let self else { return }
      do {
        try await self.gateway.watchRichTerminal(
          target: context.target,
          terminalID: terminalID,
          watchID: watchID,
          resume: resume
        )
        try Task.checkCancellation()
        guard self.owns(context), self.state.terminalID == terminalID,
          self.state.watchID == watchID
        else { return }
        self.state.lifecycle = .watching
        self.state.connectionState = .watching
      } catch is CancellationError {
        guard self.owns(context), self.state.watchID == watchID else { return }
        self.clearWatch()
        return
      } catch {
        guard self.owns(context), self.state.watchID == watchID else { return }
        self.state.applyWatchFailure(RichChatControllerFailure.map(error))
      }
    }
    await watchTask.wait()
  }

  func unwatch() async {
    guard let target = state.target, let access = state.access,
      let terminalID = state.terminalID
    else { return }
    if let failure = access.controllerGate(.terminalRead) {
      state.failure = failure
      return
    }
    watchTask.cancel()
    let owner = revision
    watchTask.launch { [weak self] in
      guard let self else { return }
      do {
        try await self.gateway.unwatchRichTerminal(target: target, terminalID: terminalID)
        try Task.checkCancellation()
        guard self.owns(target: target, revision: owner) else { return }
        self.clearWatch()
      } catch is CancellationError {
        return
      } catch {
        guard self.owns(target: target, revision: owner) else { return }
        self.state.failure = .map(error)
      }
    }
    await watchTask.wait()
  }

  func receive(
    _ frame: RichChatTerminalServerFrame,
    target: RichChatThreadTarget
  ) async {
    guard !isBackgrounded, target == state.target else { return }
    switch frame {
    case .cursor(let cursorFrame):
      guard cursorFrame.terminalID == state.terminalID,
        cursorFrame.watchID == state.watchID,
        let cursor = state.cursor
      else { return }
      offerCursorFrameToQueryResponder(cursorFrame)
      let result = TerminalCursorReconciler.reconcile(state: cursor, frame: cursorFrame)
      state.cursor = result.state
      if result.action == .resync, !state.requiresAuthoritativeRefresh {
        state.requiresAuthoritativeRefresh = true
        await refreshRequester.requestRichChatRefresh(
          target: target,
          reason: .terminalCursorInvalidated
        )
        scheduleFreshBaseline(terminalID: cursorFrame.terminalID, target: target)
      }
    case .legacyOutput(let terminalID, _):
      guard terminalID == state.terminalID else { return }
      state.failure = .invalidResponse
    case .baselineChunk:
      // Raw chunks never cross the transport boundary — the transport
      // assembles them into one synthesized baseline cursor frame.
      return
    case .watchError(let error):
      guard error.terminalID == state.terminalID, error.watchID == state.watchID else { return }
      state.applyWatchFailure(
        RichChatTerminalWatchPolicy.failure(forWatchErrorCode: error.code),
        retryable: error.retryable
      )
      if error.retryable {
        scheduleFreshBaseline(terminalID: error.terminalID, target: target)
      }
    }
  }

  func write(_ data: String) async {
    guard !data.isEmpty else { return }
    guard state.lifecycle == .watching else {
      state.failure = .unavailable
      return
    }
    await runOperation(.input) { gateway, target in
      try await gateway.writeRichTerminal(target: target, data: data)
    }
  }

  /// Geometry is latest-value intent, not a user command. Keep one pending
  /// viewport while input is in flight and drain it under the same host/watch.
  func resize(_ size: RichChatTerminalSize) {
    guard RichChatTerminalWatchPolicy.isValidSize(size) else {
      state.failure = .invalidRequest
      return
    }
    guard state.lifecycle == .watching, state.exit == nil,
      let context = context(capability: .terminalOperate), let watchID = state.watchID else { return }
    pendingResize = size
    guard !resizeTask.isRunning else { return }
    resizeTask.launch { [weak self] in
      guard let self else { return }
      while !Task.isCancelled, self.owns(context), self.state.watchID == watchID,
        self.state.lifecycle == .watching, self.state.exit == nil {
        if self.state.operation != nil {
          await self.operationTask.join()
          continue
        }
        guard let next = self.pendingResize else { return }
        self.pendingResize = nil
        await self.runOperation(.resize) { gateway, target in
          try await gateway.resizeRichTerminal(target: target, size: next)
        }
      }
    }
  }

  func close() async {
    await runOperation(.close, clearWatchOnSuccess: true, stopTransportOnSuccess: true) {
      gateway, target in
      try await gateway.closeRichTerminal(target: target)
    }
  }

  func suspendTransport() async {
    guard let target = state.target else { return }
    await gateway.stopRichTerminalTransport(target: target)
  }

  private struct Context: Sendable {
    let target: RichChatThreadTarget
    let revision: UInt64
  }

  private func runOperation(
    _ operation: RichChatTerminalOperation,
    clearWatchOnSuccess: Bool = false,
    stopTransportOnSuccess: Bool = false,
    call:
      @escaping @Sendable (
        any RichChatTerminalGateway, RichChatThreadTarget
      ) async throws -> Void
  ) async {
    guard state.operation == nil else {
      state.failure = .busy
      return
    }
    guard let context = context(capability: .terminalOperate) else { return }
    state.operation = operation
    state.failure = nil
    operationTask.launch { [weak self] in
      guard let self else { return }
      do {
        try await call(self.gateway, context.target)
        try Task.checkCancellation()
        guard self.owns(context) else { return }
        self.state.operation = nil
        if clearWatchOnSuccess { self.clearWatch() }
        if stopTransportOnSuccess {
          await self.gateway.stopRichTerminalTransport(target: context.target)
        }
      } catch is CancellationError {
        guard self.owns(context) else { return }
        self.state.operation = nil
        return
      } catch {
        guard self.owns(context) else { return }
        let failure = RichChatControllerFailure.map(error)
        self.state.operation = nil
        self.state.failure = failure
        if failure == .ambiguousOutcome {
          self.state.requiresAuthoritativeRefresh = true
          await self.refreshRequester.requestRichChatRefresh(
            target: context.target,
            reason: .ambiguousMutation
          )
        }
      }
    }
    await operationTask.wait()
  }

  private func context(capability: RichChatCapability) -> Context? {
    guard !isBackgrounded, let target = state.target, let access = state.access else {
      state.failure = .unavailable
      return nil
    }
    if let failure = access.controllerGate(capability) {
      state.failure = failure
      return nil
    }
    return Context(target: target, revision: revision)
  }

  private func owns(_ context: Context) -> Bool {
    owns(target: context.target, revision: context.revision)
  }

  private func owns(target: RichChatThreadTarget, revision: UInt64) -> Bool {
    richChatOwns(
      target: target,
      revision: revision,
      currentTarget: state.target,
      currentRevision: self.revision,
      isBackgrounded: isBackgrounded
    )
  }

  private func clearWatch() {
    cancelResize()
    state.clearWatch()
  }

  private func cancelOwnedWork() {
    cancelResize()
    watchTask.cancel()
    streamTask.cancel()
    resyncTask.cancel()
    operationTask.cancel()
  }

  private func cancelResize() {
    pendingResize = nil
    resizeTask.cancel()
  }

  private func ensureEventStream(_ context: Context) async throws {
    guard !streamTask.isRunning else { return }
    let events = try await gateway.richTerminalEvents(target: context.target)
    guard owns(context) else { throw CancellationError() }
    streamTask.launch { [weak self] in
      guard let self else { return }
      for await event in events {
        guard !Task.isCancelled, self.owns(context) else { return }
        await self.receive(event, target: context.target)
      }
    }
  }

  private func receive(
    _ event: RichChatTerminalTransportEvent,
    target: RichChatThreadTarget
  ) async {
    guard target == state.target, !isBackgrounded else { return }
    switch event {
    case .frame(let frame):
      await receive(frame, target: target)
    case .connection(let connection):
      state.applyConnection(connection)
    }
  }

  private func scheduleFreshBaseline(
    terminalID: String,
    target: RichChatThreadTarget
  ) {
    let owner = revision
    resyncTask.launch { [weak self] in
      do {
        try await Task.sleep(for: .milliseconds(250))
        try Task.checkCancellation()
      } catch { return }
      guard let self, self.owns(target: target, revision: owner),
        self.state.terminalID == terminalID
      else { return }
      await self.watch(terminalID: terminalID)
    }
  }

}
