import Foundation
import Observation

enum RichChatTranscriptLoadState: Equatable, Sendable {
  case idle
  case loading
  case loaded
  case empty
  case failed(RichChatControllerFailure)
}

/// WS7 P1-19: one projection per transcript value. The timeline is read
/// several times per view update; `RichTimeline.project` is O(items) and
/// JSON-decodes payloads, so recompute only when the transcript changed.
struct RichTimelineProjectionCache {
  private(set) var transcript: RichTranscriptState?
  private(set) var projection: RichTimelineProjection?
  /// Number of full timeline projections. Exposed through the controller for
  /// tests proving metadata-only updates never rebuild the history projection.
  private(set) var rebuildCount = 0

  init() {}

  mutating func projection(for transcript: RichTranscriptState?) -> RichTimelineProjection? {
    if transcript != self.transcript {
      let previousItems = self.transcript?.itemsInOrder
      self.transcript = transcript
      if let transcript, let existing = projection, let previousItems,
        let patched = RichTimeline.updatingStreamOnly(
          in: existing,
          previousItems: previousItems,
          newItems: transcript.itemsInOrder
        )
      {
        projection = patched
      } else {
        projection = transcript.map { RichTimeline.project($0.itemsInOrder) }
      }
      rebuildCount += 1
    }
    return projection
  }
}

struct RichChatTranscriptControllerState: Equatable, Sendable {
  var access: RichChatSessionAccess?
  var target: RichChatThreadTarget?
  var transcript: RichTranscriptState?
  /// Live background-work roster for the selected thread. Deliberately outside
  /// `transcript` so task progress only invalidates this metadata, never the
  /// memoized timeline projection. `nil` means no live list (the generated
  /// reduce drains an empty replacement list to nil).
  var backgroundTasks: [RemoteBackgroundTaskIdentity]? = nil
  /// Sequence of the newest applied background-task level (including drains).
  /// Background tasks have their own high-water mark: an in-flight history
  /// snapshot older than this must not resurrect a retired roster, while
  /// unrelated newer transcript events must not block an authoritative snapshot
  /// drain. Reset with selection/lease/runtime replacement.
  var backgroundTaskSequence: Int? = nil
  var completedTurns: [RichCompletedTurn] = []
  var contextUsage: RichContextUsage?
  var pendingSteer: RichPendingSteer?
  var followUpQueue: RichFollowUpQueue?
  var terminalScrollback: String?
  /// Mirrored from `RichChatOlderPaging` (the single writer): both opaque
  /// continuations, the spinner and the last page failure.
  var olderCursor: Int?
  var olderTurnsCursor: String?
  var runtimeResumeCursor: String?
  var snapshotSequence: Int?
  var liveSequence: Int = -1
  var loadState: RichChatTranscriptLoadState = .idle
  var requiresAuthoritativeRefresh = false
  var isLoadingOlder = false
  var pageFailure: RichChatControllerFailure?

  var timeline: RichTimelineProjection? {
    transcript.map { RichTimeline.project($0.itemsInOrder) }
  }

  func canDisplayHistory(for lease: RichChatHostLease?) -> Bool {
    guard let lease, target?.lease == lease else { return false }
    switch loadState {
    case .loaded: return true
    case .idle, .loading:
      return snapshotSequence != nil && (transcript?.itemsInOrder.isEmpty == false || !completedTurns.isEmpty)
    case .empty, .failed: return false
    }
  }

  func displayedCompletedTurns(in projection: RichTimelineProjection?) -> [RichCompletedTurn] {
    guard !completedTurns.isEmpty, let projection else { return completedTurns }
    return RichTimeline.resolveCompletedTurnAnchors(completedTurns, in: projection)
  }
}

private struct RichChatBufferedRuntimeBatch: Sendable {
  let sequence: Int
  let events: [RichRuntimeEvent]
  /// Wire timestamp used when applying the batch to the transcript.
  let receivedAtMilliseconds: Int64
  /// Monotonic arrival used only for the retained-age budget; shares its base
  /// with `clock` and `RecoveryClock`.
  let arrivalMonotonicMilliseconds: Int64
  let byteCount: Int
}

/// Owns one selected host/thread transcript. History is installed authoritatively and
/// only newer, uniquely-sequenced live batches are replayed over it.
@MainActor
@Observable
final class RichChatTranscriptController {
  private(set) var state = RichChatTranscriptControllerState()
  @ObservationIgnored private var projectionCache = RichTimelineProjectionCache()

  /// Memoized over `state.transcript`; read this instead of `state.timeline`
  /// so repeated reads within one update never re-project.
  var timeline: RichTimelineProjection? {
    projectionCache.projection(for: state.transcript)
  }

  /// Revision of the cached projection after reading `timeline`. Metadata-only
  /// updates leave it unchanged, so transcript Find can reuse its results.
  var timelineProjectionRebuildCount: Int { projectionCache.rebuildCount }

  /// Retained history-read batches (accounting; exposed for tests). B6/F-D1:
  /// every terminal path of a history read releases the window, so this is
  /// nonzero only while an authoritative read is actually in flight.
  var retainedHistoryBatchCount: Int { bufferedBatches.count }

  private let gateway: any RichChatHistoryGateway
  private let refreshRequester: any RichChatAuthoritativeRefreshRequesting
  /// B1: authoritative notices observed by this controller are projected to
  /// their own owner (retention, descriptor read, acknowledgement). Nil in
  /// tests that construct the transcript alone.
  private weak var noticeProjection: (any RichChatNoticeProjecting)?
  /// Monotonic clock for retained-age accounting (never wall-clock).
  private let clock: () -> Int64
  private let refreshTask = RichChatControllerTaskSlot()
  private let historyTask = RichChatControllerTaskSlot()
  private let cacheRefreshTask = RichChatControllerTaskSlot()
  /// Owns older-paging state, task and epoch fences; the controller mirrors it
  /// into `state` after every paging mutation (`syncOlderPagingState`).
  private let olderPaging = RichChatOlderPaging()
  private var revision: UInt64 = 0
  /// Monotonic count of raised authoritative-refresh demands. The refresh loop
  /// compares it around its request so a demand raised while the request was
  /// awaiting (e.g. a delivered replacement fencing the request's own read)
  /// gets its own bounded attempt instead of being lost.
  private var refreshDemandRevision: UInt64 = 0
  private var isBackgrounded = false
  private var bufferedBatches: [RichChatBufferedRuntimeBatch] = []
  private var bufferedSequences: Set<Int> = []
  /// Count/byte/age accounting for `bufferedBatches`; any eviction loses
  /// replay coverage and forces the same authoritative refresh as a merge-time
  /// catchup (WS7 P1-14).
  private var bufferedBatchLedger: RecoveryBufferLedger
  /// Queue broadcasts are replace-on-event and sequence-tagged by the host
  /// session; ones arriving mid-history-read record in a single replacement
  /// slot and replay over the installed snapshot (only a sequence newer than
  /// it), mirroring the batch buffer's baseline rule. B6: one retained state,
  /// not an append-all list, so queue churn cannot grow recovery memory.
  private var followUpQueueReplay = RichChatFollowUpQueueReplaySlot()
  /// A cap drop while buffering lost replay coverage; must survive until the
  /// history install folds it into `requiresAuthoritativeRefresh` (WS7 P1-14).
  private var bufferOverflowed = false
  private let warmCache = RichChatWarmThreadCache()
  private var memoryWarningSubscription: MemoryWarningSubscription?

  init(
    gateway: any RichChatHistoryGateway,
    refreshRequester: any RichChatAuthoritativeRefreshRequesting = RichChatNoopRefreshRequester(),
    transcriptBatchBudget: RecoveryBufferBudget = .transcriptBatches,
    noticeProjection: (any RichChatNoticeProjecting)? = nil,
    clock: @escaping () -> Int64 = { RecoveryClock.nowMilliseconds() }
  ) {
    self.gateway = gateway
    self.refreshRequester = refreshRequester
    self.noticeProjection = noticeProjection
    self.clock = clock
    bufferedBatchLedger = RecoveryBufferLedger(budget: transcriptBatchBudget)
    memoryWarningSubscription = MemoryWarningSubscription { [weak self] in
      Task { @MainActor [weak self] in
        self?.warmCache.clear()
      }
    }
  }

  func activate(access: RichChatSessionAccess, threadID: String) {
    if let previousTarget = state.target,
       previousTarget.lease == access.lease,
       previousTarget.threadID != threadID
    {
      warmCache.store(from: state)
    }
    warmCache.evictMismatchedLease(access.lease)
    revision &+= 1
    refreshTask.cancel()
    historyTask.cancel()
    cacheRefreshTask.cancel()
    olderPaging.reset()
    bufferedBatches.removeAll(keepingCapacity: true)
    bufferedSequences.removeAll(keepingCapacity: true)
    bufferedBatchLedger.reset()
    followUpQueueReplay.reset()
    bufferOverflowed = false
    isBackgrounded = false
    let target = RichChatThreadTarget(lease: access.lease, threadID: threadID)
    if let warm = warmCache.entry(for: access.lease, threadID: threadID) {
      olderPaging.noteAuthoritativeTail(
        runtimeCursor: warm.olderCursor,
        turnsCursor: warm.olderTurnsCursor,
        bufferedTruncation: false
      )
      state = RichChatTranscriptControllerState(
        access: access,
        target: target,
        transcript: warm.transcript,
        backgroundTasks: warm.backgroundTasks,
        backgroundTaskSequence: warm.backgroundTaskSequence,
        completedTurns: warm.completedTurns,
        contextUsage: warm.contextUsage,
        followUpQueue: warm.followUpQueue,
        terminalScrollback: warm.terminalScrollback,
        olderCursor: warm.olderCursor,
        olderTurnsCursor: warm.olderTurnsCursor,
        runtimeResumeCursor: warm.runtimeResumeCursor,
        snapshotSequence: warm.snapshotSequence,
        liveSequence: warm.liveSequence,
        loadState: warm.transcript.itemsInOrder.isEmpty && warm.completedTurns.isEmpty ? .empty : .loaded
      )
    } else {
      state = RichChatTranscriptControllerState(
        access: access,
        target: target,
        transcript: RichTranscriptState(threadID: threadID)
      )
    }
    syncOlderPagingState()
  }

  func updateAccess(_ access: RichChatSessionAccess) {
    guard state.target?.lease == access.lease else {
      deactivate()
      return
    }
    state.access = access
  }

  func deactivate() {
    revision &+= 1
    refreshTask.cancel()
    historyTask.cancel()
    cacheRefreshTask.cancel()
    olderPaging.reset()
    warmCache.clear()
    bufferedBatches.removeAll(keepingCapacity: false)
    bufferedSequences.removeAll(keepingCapacity: false)
    bufferedBatchLedger.reset()
    followUpQueueReplay.reset()
    bufferOverflowed = false
    isBackgrounded = false
    state = RichChatTranscriptControllerState()
  }

  func enterBackground() {
    revision &+= 1
    refreshTask.cancel()
    cacheRefreshTask.cancel()
    warmCache.clear()
    isBackgrounded = true
    historyTask.cancel()
    olderPaging.beginEpoch()
    bufferedBatches.removeAll(keepingCapacity: false)
    bufferedSequences.removeAll(keepingCapacity: false)
    bufferedBatchLedger.reset()
    followUpQueueReplay.reset()
    bufferOverflowed = false
    syncOlderPagingState()
    if state.loadState == .loading { state.loadState = .idle }
  }

  func leaveBackground(access: RichChatSessionAccess) {
    guard state.target?.lease == access.lease else { return }
    state.access = access
    isBackgrounded = false
  }

  func loadHistory(targetEntryCount: Int? = RemoteBoundedReads.interactiveTargetTimelineEntryCount) async {
    guard let target = state.target, let access = state.access else { return }
    if let failure = access.controllerGate(.sessionRead) {
      state.loadState = .failed(failure)
      return
    }
    revision &+= 1
    let owner = revision
    olderPaging.beginEpoch()
    syncOlderPagingState()
    bufferedBatches.removeAll(keepingCapacity: true)
    bufferedSequences.removeAll(keepingCapacity: true)
    bufferedBatchLedger.reset()
    followUpQueueReplay.reset()
    bufferOverflowed = false
    state.loadState = .loading
    historyTask.launch { [weak self] in
      await self?.performHistoryLoad(
        target: target,
        targetEntryCount: targetEntryCount,
        owner: owner
      )
    }
    await historyTask.wait()
  }

  func waitForCurrentHistoryRead() async { await historyTask.wait() }

  /// One user action advances both older continuations; owned by
  /// `RichChatOlderPaging` (epoch/task/cursor fences) with page loading and
  /// transcript merging supplied by this controller.
  func loadOlder(limit: Int = 100, targetEntryCount: Int? = 40) async {
    guard let target = state.target, state.access != nil else { return }
    await olderPaging.loadOlder(
      target: target,
      limit: limit,
      targetEntryCount: targetEntryCount,
      host: self,
      onStateChange: { [weak self] in self?.syncOlderPagingState() }
    )
    syncOlderPagingState()
  }

  /// Drops the completed-turn continuation and fences any in-flight older page.
  /// Called by an applied live `runtime.truncated` frame: the host renumbered
  /// the turn indices, so a held cursor is no longer meaningful. A subsequent
  /// authoritative tail read restores a fresh cursor through the tail field.
  func invalidateOlderTurns() {
    olderPaging.invalidateTurns()
    syncOlderPagingState()
  }

  /// F2: a delivered reset/gap/recovery replaced the host's runtime, so the
  /// retained older-turn level and both continuations are no longer provable.
  /// Fences held pages through the paging owner, clears the untrustworthy
  /// level, and fences any in-flight authoritative history read: a payload
  /// served before the delivered replacement must never install after it
  /// (F2-L). `requiresRefresh` then demands one authoritative read through the
  /// existing requester regardless of `loadState` — the fenced read cannot
  /// install, so the fresh read is the only baseline.
  func invalidateForDeliveredReplacement(requiresRefresh: Bool) {
    olderPaging.invalidateAll()
    syncOlderPagingState()
    state.runtimeResumeCursor = nil
    state.completedTurns.removeAll(keepingCapacity: true)
    // A delivered replacement installs a new host runtime; the session-scoped
    // background roster from the retired runtime is no longer provable, and the
    // new runtime's snapshot must be free to set a fresh level.
    state.backgroundTasks = nil
    state.backgroundTaskSequence = nil
    // A delivered replacement fences the in-flight read even when the caller
    // (the resync engine) supplies its own follow-up refresh: the held payload
    // was served before the replacement and its commit must not win.
    revision &+= 1
    historyTask.cancel()
    releaseRetainedHistoryRead()
    if state.loadState == .loading { state.loadState = .idle }
    guard requiresRefresh, !isBackgrounded else { return }
    demandAuthoritativeRefresh()
    scheduleAuthoritativeRefresh()
  }

  /// A committed `thread-exited` replay event ends this session. The live
  /// background roster is session-scoped, so it drains immediately; the
  /// transcript history remains readable and no refresh is implied. The replay
  /// sequence becomes the roster high-water mark so an older in-flight snapshot
  /// cannot resurrect the retired tasks.
  func drainBackgroundTasks(sequence: Int? = nil) {
    // A boundary/replay drain may be older than a background level that already
    // arrived live while that frame waited. Never let the older drain erase the
    // newer level; an unsequenced drain keeps its unconditional meaning.
    if let sequence, let highWater = state.backgroundTaskSequence,
      sequence < highWater
    {
      return
    }
    if state.backgroundTasks != nil {
      state.backgroundTasks = nil
    }
    if let sequence {
      state.backgroundTaskSequence = max(state.backgroundTaskSequence ?? sequence, sequence)
    }
  }

  /// Legacy hosts may return delegated child history in the subscribe reply.
  /// Merge it through the same scoped reducer only before any live batch for
  /// the selected thread and only when none of its items are already known;
  /// otherwise the caller performs one authoritative refresh instead of
  /// duplicating deltas.
  @discardableResult
  func applyLegacyDelegatedHistory(
    _ events: [RichRuntimeEvent],
    target: RichChatThreadTarget
  ) -> Bool {
    guard !isBackgrounded, target == state.target, state.liveSequence < 0,
      !events.isEmpty, var transcript = state.transcript
    else { return false }
    let itemIDs = events.compactMap(Self.itemID)
    guard itemIDs.allSatisfy({ transcript.itemsByID[$0] == nil }) else { return false }
    for event in events where event.threadID == target.threadID {
      transcript.apply(event)
    }
    state.transcript = transcript
    return true
  }

  private static func itemID(_ event: RichRuntimeEvent) -> String? {
    switch event {
    case .itemStarted(_, let itemID, _, _, _), .itemUpdated(_, let itemID, _),
      .itemCompleted(_, let itemID, _), .contentDelta(_, let itemID, _, _, _),
      .runtimeTruncated(_, let itemID, _):
      itemID
    case .turnStarted, .turnCompleted, .requestOpened, .requestResolved, .contextUpdated,
      .backgroundTasksChanged, .sessionExited, .usageSpent, .warning:
      nil
    }
  }

  func receiveLiveEvents(
    _ events: [RichRuntimeEvent],
    sequence: Int,
    receivedAtMilliseconds: Int64 = 0,
    target: RichChatThreadTarget
  ) {
    guard !isBackgrounded, target == state.target, sequence >= 0,
      events.allSatisfy({ $0.threadID == target.threadID })
    else { return }
    if state.loadState == .loading {
      guard bufferedSequences.insert(sequence).inserted else { return }
      let monotonicNow = clock()
      let arrivalMilliseconds =
        receivedAtMilliseconds > 0 ? receivedAtMilliseconds : monotonicNow
      let batch = RichChatBufferedRuntimeBatch(
        sequence: sequence,
        events: events,
        receivedAtMilliseconds: arrivalMilliseconds,
        arrivalMonotonicMilliseconds: monotonicNow,
        byteCount: events.reduce(0) { $0 + $1.recoveryByteCount }
      )
      bufferedBatches.append(batch)
      bufferedBatchLedger.recordRetained(bytes: batch.byteCount)
      // WS7 P1-14: count/byte/retained-age bounds over the history-load
      // buffer. Dropping the oldest batch loses replay coverage, so the flag
      // drives the same authoritative refresh that a merge-time catchup would;
      // a single oversized batch is never retained.
      var evicted = false
      while let head = bufferedBatches.first,
        bufferedBatchLedger.mustEvictHead(
          retainedCount: bufferedBatches.count,
          oldestArrivalMilliseconds: head.arrivalMonotonicMilliseconds,
          nowMilliseconds: monotonicNow
        )
      {
        let dropped = bufferedBatches.removeFirst()
        bufferedSequences.remove(dropped.sequence)
        bufferedBatchLedger.recordDropped(bytes: dropped.byteCount)
        evicted = true
      }
      if evicted {
        bufferOverflowed = true
        demandAuthoritativeRefresh()
      }
      return
    }
    guard sequence > state.liveSequence else { return }
    let alreadyRequiresRefresh = state.requiresAuthoritativeRefresh
    apply(events, sequence: sequence, receivedAtMilliseconds: receivedAtMilliseconds)
    state.liveSequence = sequence
    if state.requiresAuthoritativeRefresh && !alreadyRequiresRefresh {
      scheduleAuthoritativeRefresh()
    }
  }

  func receivePendingSteer(
    _ envelope: RichPendingSteerEnvelope,
    target: RichChatThreadTarget
  ) {
    guard !isBackgrounded, target == state.target else { return }
    var pending = RichPendingSteerState(threadID: target.threadID, pending: state.pendingSteer)
    pending.apply(envelope)
    state.pendingSteer = pending.pending
  }

  /// Replace-on-event for the selected thread's queue. While a history read is
  /// in flight the broadcast records into a single newest-state slot, then
  /// replays over the installed snapshot only when its sequence is newer (same
  /// baseline rule as batches).
  func receiveFollowUpQueue(
    _ envelope: RichFollowUpQueueEnvelope,
    sequence: Int,
    target: RichChatThreadTarget
  ) {
    guard !isBackgrounded, target == state.target else { return }
    switch RemoteFollowUpQueueReduce.action(
      sameThread: envelope.threadID == target.threadID,
      queueKeyPresent: true,
      queueIsNull: envelope.queue == nil
    ) {
    case .ignore:
      return
    case .clear, .replace:
      if state.loadState == .loading {
        followUpQueueReplay.record(envelope, sequence: sequence, target: target)
        return
      }
      state.followUpQueue = envelope.queue
    }
  }

  private func performHistoryLoad(
    target: RichChatThreadTarget,
    targetEntryCount: Int?,
    owner: UInt64
  ) async {
    do {
      let history: RemoteThreadSnapshot
      if let resumeCursor = state.runtimeResumeCursor,
        !resumeCursor.isEmpty,
        let baselineSeq = state.snapshotSequence,
        state.transcript != nil
      {
        let afterSeq = max(baselineSeq, state.liveSequence)
        do {
          let outcome = try await gateway.loadRichHistoryChanges(
            target: target,
            cursor: resumeCursor,
            afterSeq: afterSeq,
            targetEntryCount: targetEntryCount
          )
          try Task.checkCancellation()
          switch outcome {
          case .events(let resumed):
            try applyHistoryResumeEvents(resumed, target: target, owner: owner)
            return
          case .snapshot(let snapshot):
            history = snapshot
          }
        } catch is CancellationError {
          throw CancellationError()
        } catch {
          // Any other resume failure (unsupported route, 404, or a resume body
          // the client cannot decode/apply) falls back to the full snapshot
          // read exactly once; a snapshot failure takes the normal `.failed`
          // path below. A body that cannot be applied would otherwise repeat
          // on every reopen and retry because the resume cursor never moves.
          history = try await gateway.loadRichHistory(
            target: target,
            targetEntryCount: targetEntryCount
          )
        }
      } else {
        history = try await gateway.loadRichHistory(
          target: target,
          targetEntryCount: targetEntryCount
        )
      }
      try Task.checkCancellation()
      let items = try RichChatRemoteModelBridge.items(history.runtimeItems)
      var turns = try RichChatRemoteModelBridge.completedTurns(history.completedTurns)
      let context = try RichChatRemoteModelBridge.contextUsage(history.contextUsage)
      // F-D1: a completed read whose snapshot names another thread is a host
      // contract violation. Failing silently would strand `.loading` (and the
      // retained buffer) with no read in flight and no recovery path, so it
      // takes the same terminal path as any other read failure.
      guard owns(target: target, revision: owner) else { return }
      guard history.thread.id == target.threadID else {
        state.loadState = .failed(.invalidResponse)
        noticeProjection?.noticeProjectionReadFailed(.invalidResponse)
        releaseRetainedHistoryRead()
        return
      }
      var transcript = RichTranscriptState(threadID: target.threadID, items: items)
      // A snapshot carries no open-turn fact (only completed turns persist), so
      // `history.thread.status` is the authoritative baseline for a mid-turn
      // install. Seed it BEFORE replaying newer buffered batches so a buffered
      // `turn.completed`/`turn.started` newer than the snapshot wins. Mirrors
      // the web snapshot arbitration (`isThreadTurnActive` +
      // `syncRuntimeTurnBoundaryFromSnapshot`).
      transcript.apply(
        Self.baselineTurnEvent(status: history.thread.status, threadID: target.threadID)
      )
      var needsCatchup = false
      var mergedContext = context
      var liveSequence = history.snapshotSeq
      // Queue install is tri-state: absent field = the supervisor read failed,
      // so preserve the projected queue (never silently clear the strip);
      // explicit null clears; an object installs. A buffered replacement state
      // newer than the snapshot then wins, so a replace during the read always
      // beats the failed/older snapshot value.
      var installedQueue = state.followUpQueue
      if history.followUpQueuePresent {
        installedQueue = try history.followUpQueue.map { rawQueue in
          try RichFollowUpQueueDecoder.decodeQueue(try RichChatRemoteModelBridge.json(rawQueue))
        }
      }
      installedQueue = followUpQueueReplay.replay(
        over: installedQueue,
        snapshotSequence: history.snapshotSeq,
        target: target
      )
      // The snapshot roster is authoritative only when the host reported the
      // field. An old host omits it entirely, so the retained live level is
      // preserved; a malformed list is likewise never allowed to clear it.
      // Valid lists follow the generated include/no-op/drain semantics, and a
      // newer buffered metadata event then replaces them below. A snapshot older
      // than an already-applied background level (its own sequence high-water)
      // must not resurrect retired tasks; unrelated transcript sequences never
      // participate in this fence.
      var installedBackgroundTasks = state.backgroundTasks
      var installedBackgroundTaskSequence = state.backgroundTaskSequence
      let snapshotIsAtLeastBackgroundHighWater =
        state.backgroundTaskSequence.map { history.snapshotSeq >= $0 } ?? true
      if history.backgroundTasksPresent, let rawTasks = history.backgroundTasks,
        let decodedTasks = RuntimeEventDecoder.decodeBackgroundTasks(.array(rawTasks)),
        snapshotIsAtLeastBackgroundHighWater {
        installedBackgroundTasks = RemoteBackgroundTaskReduce.apply(
          eventType: "background_tasks.changed",
          incoming: decodedTasks,
          previous: installedBackgroundTasks
        )
        installedBackgroundTaskSequence = max(
          installedBackgroundTaskSequence ?? history.snapshotSeq,
          history.snapshotSeq
        )
      }
      // Retained age is evaluated again at commit: a history read that
      // outlived the budget releases its payload and demands the same
      // authoritative refresh as any other coverage loss instead of replaying
      // an arbitrarily stale batch (WS7 P1-14).
      let commitNow = clock()
      var expired = false
      while let head = bufferedBatches.first,
        bufferedBatchLedger.isExpired(
          arrivalMilliseconds: head.arrivalMonotonicMilliseconds,
          nowMilliseconds: commitNow
        )
      {
        let dropped = bufferedBatches.removeFirst()
        bufferedSequences.remove(dropped.sequence)
        bufferedBatchLedger.recordDropped(bytes: dropped.byteCount)
        expired = true
      }
      if expired { bufferOverflowed = true }
      var bufferedTruncation = false
      for batch in bufferedBatches.sorted(by: { $0.sequence < $1.sequence })
      where batch.sequence > history.snapshotSeq {
        bufferedTruncation =
          Self.containsRuntimeTruncation(batch.events, threadID: target.threadID)
          || bufferedTruncation
        needsCatchup =
          Self.applyEvents(
            batch.events, to: &transcript, turns: &turns,
            receivedAtMilliseconds: batch.receivedAtMilliseconds
          ) || needsCatchup
        mergedContext = Self.mergeContextUsage(
          batch.events,
          threadID: target.threadID,
          into: mergedContext
        )
        let appliesBackgroundMetadata =
          installedBackgroundTaskSequence.map { batch.sequence > $0 } ?? true
        if appliesBackgroundMetadata,
          Self.applyBackgroundTaskEvents(
            batch.events,
            threadID: target.threadID,
            to: &installedBackgroundTasks
          ) {
          installedBackgroundTaskSequence = max(
            installedBackgroundTaskSequence ?? batch.sequence,
            batch.sequence
          )
        }
        liveSequence = max(liveSequence, batch.sequence)
      }
      state.transcript = transcript
      // B1: an authoritative snapshot's notice (absent never clears the
      // retained one) is projected to its own owner before any transcript
      // write is observable.
      noticeProjection?.noticeProjectionSnapshotNotice(history.runtimeNotice)
      // F2: an authoritative COMPLETE tail (no continuation) is the host's
      // full remaining turn set and replaces the retained level, so a turn the
      // host removed cannot survive a reload. A partial tail cannot prove
      // which loaded older turns remain, so it merges by `(startedAt, endedAt)`
      // identity and keeps the proven older pages.
      if history.completedTurnsNextCursor == nil {
        state.completedTurns = CompletedTurnsMerge.replaceTail(tail: turns)
      } else {
        state.completedTurns = CompletedTurnsMerge.mergeTail(
          existing: state.completedTurns, tail: turns
        )
      }
      state.contextUsage = mergedContext
      state.followUpQueue = installedQueue
      state.backgroundTasks = installedBackgroundTasks
      state.backgroundTaskSequence = installedBackgroundTaskSequence
      state.terminalScrollback = history.terminalScrollback
      // A truncation replayed from the buffer invalidates the cursor the
      // snapshot carried: no continuation until a fresh authoritative tail.
      olderPaging.noteAuthoritativeTail(
        runtimeCursor: history.runtimeNextCursor,
        turnsCursor: history.completedTurnsNextCursor,
        bufferedTruncation: bufferedTruncation
      )
      syncOlderPagingState()
      state.runtimeResumeCursor = history.runtimeResumeCursor
      state.snapshotSequence = history.snapshotSeq
      state.liveSequence = liveSequence
      // An item-less transcript of completed turns is a loaded transcript: the
      // timeline (and its older-turn action) must render, not the empty state.
      state.loadState =
        transcript.itemsInOrder.isEmpty && state.completedTurns.isEmpty ? .empty : .loaded
      if needsCatchup || bufferOverflowed {
        demandAuthoritativeRefresh()
      } else {
        state.requiresAuthoritativeRefresh = false
      }
      releaseRetainedHistoryRead()
      if state.requiresAuthoritativeRefresh { scheduleAuthoritativeRefresh() }
    } catch is CancellationError {
      // F-D2: an owner-valid cancellation (caller teardown or a gateway
      // `requireCurrent` after the socket dropped) ends the read, so it must
      // release the retained window exactly like the generic error path
      // instead of leaving batches and ledger open with no read in flight.
      guard owns(target: target, revision: owner) else { return }
      state.loadState = .idle
      releaseRetainedHistoryRead()
    } catch {
      guard owns(target: target, revision: owner) else { return }
      let failure = RichChatControllerFailure.map(error)
      state.loadState = .failed(failure)
      // B1: only a retryable host refusal can be a durable gap; the notice
      // owner decides whether the capability-gated descriptor read is allowed.
      noticeProjection?.noticeProjectionReadFailed(failure)
      releaseRetainedHistoryRead()
    }
  }

  /// Applies an incremental `thread-history-changes` replay over the already-loaded
  /// warm transcript without discarding older paged items or re-decoding the full tail.
  private func applyHistoryResumeEvents(
    _ resumed: RemoteHistoryResumeEvents,
    target: RichChatThreadTarget,
    owner: UInt64
  ) throws {
    let turns = try RichChatRemoteModelBridge.completedTurns(resumed.completedTurns)
    let context = try RichChatRemoteModelBridge.contextUsage(resumed.contextUsage)
    guard owns(target: target, revision: owner), var transcript = state.transcript else { return }
    guard resumed.thread.id == target.threadID else {
      state.loadState = .failed(.invalidResponse)
      noticeProjection?.noticeProjectionReadFailed(.invalidResponse)
      releaseRetainedHistoryRead()
      return
    }
    var updatedTurns = turns
    var mergedContext = context ?? state.contextUsage
    var liveSequence = max(state.liveSequence, resumed.snapshotSeq)
    var needsCatchup = false
    var sawTruncation = false
    let resumeAppliedThrough = max(state.snapshotSequence ?? -1, state.liveSequence)

    for batch in resumed.batches where batch.seq > resumeAppliedThrough {
      sawTruncation =
        Self.containsRuntimeTruncation(batch.events, threadID: target.threadID) || sawTruncation
      needsCatchup =
        Self.applyEvents(
          batch.events, to: &transcript, turns: &updatedTurns,
          receivedAtMilliseconds: 0
        ) || needsCatchup
      mergedContext = Self.mergeContextUsage(
        batch.events,
        threadID: target.threadID,
        into: mergedContext
      )
      liveSequence = max(liveSequence, batch.seq)
    }

    var installedQueue = state.followUpQueue
    if resumed.followUpQueuePresent {
      installedQueue = try resumed.followUpQueue.map { rawQueue in
        try RichFollowUpQueueDecoder.decodeQueue(try RichChatRemoteModelBridge.json(rawQueue))
      }
    }
    installedQueue = followUpQueueReplay.replay(
      over: installedQueue,
      snapshotSequence: resumed.snapshotSeq,
      target: target
    )

    var installedBackgroundTasks = state.backgroundTasks
    var installedBackgroundTaskSequence = state.backgroundTaskSequence
    let resumeIsAtLeastBackgroundHighWater =
      state.backgroundTaskSequence.map { resumed.snapshotSeq >= $0 } ?? true
    if resumed.backgroundTasksPresent, let rawTasks = resumed.backgroundTasks,
      let decodedTasks = RuntimeEventDecoder.decodeBackgroundTasks(.array(rawTasks)),
      resumeIsAtLeastBackgroundHighWater
    {
      installedBackgroundTasks = RemoteBackgroundTaskReduce.apply(
        eventType: "background_tasks.changed",
        incoming: decodedTasks,
        previous: installedBackgroundTasks
      )
      installedBackgroundTaskSequence = max(
        installedBackgroundTaskSequence ?? resumed.snapshotSeq,
        resumed.snapshotSeq
      )
    }

    let commitNow = clock()
    var expired = false
    while let head = bufferedBatches.first,
      bufferedBatchLedger.isExpired(
        arrivalMilliseconds: head.arrivalMonotonicMilliseconds,
        nowMilliseconds: commitNow
      )
    {
      let dropped = bufferedBatches.removeFirst()
      bufferedSequences.remove(dropped.sequence)
      bufferedBatchLedger.recordDropped(bytes: dropped.byteCount)
      expired = true
    }
    if expired { bufferOverflowed = true }
    for batch in bufferedBatches.sorted(by: { $0.sequence < $1.sequence })
    where batch.sequence > resumed.snapshotSeq {
      sawTruncation =
        Self.containsRuntimeTruncation(batch.events, threadID: target.threadID) || sawTruncation
      needsCatchup =
        Self.applyEvents(
          batch.events, to: &transcript, turns: &updatedTurns,
          receivedAtMilliseconds: batch.receivedAtMilliseconds
        ) || needsCatchup
      mergedContext = Self.mergeContextUsage(
        batch.events,
        threadID: target.threadID,
        into: mergedContext
      )
      let appliesBackgroundMetadata =
        installedBackgroundTaskSequence.map { batch.sequence > $0 } ?? true
      if appliesBackgroundMetadata,
        Self.applyBackgroundTaskEvents(
          batch.events,
          threadID: target.threadID,
          to: &installedBackgroundTasks
        )
      {
        installedBackgroundTaskSequence = max(
          installedBackgroundTaskSequence ?? batch.sequence,
          batch.sequence
        )
      }
      liveSequence = max(liveSequence, batch.sequence)
    }

    state.transcript = transcript
    noticeProjection?.noticeProjectionSnapshotNotice(resumed.runtimeNotice)
    if resumed.completedTurnsNextCursor == nil {
      state.completedTurns = CompletedTurnsMerge.replaceTail(tail: updatedTurns)
    } else {
      state.completedTurns = CompletedTurnsMerge.mergeTail(
        existing: state.completedTurns, tail: updatedTurns
      )
    }
    state.contextUsage = mergedContext
    state.followUpQueue = installedQueue
    state.backgroundTasks = installedBackgroundTasks
    state.backgroundTaskSequence = installedBackgroundTaskSequence
    if sawTruncation {
      olderPaging.invalidateTurns()
    } else {
      olderPaging.noteAuthoritativeTail(
        runtimeCursor: state.olderCursor,
        turnsCursor: resumed.completedTurnsNextCursor,
        bufferedTruncation: false
      )
    }
    syncOlderPagingState()
    state.runtimeResumeCursor = resumed.runtimeResumeCursor
    state.snapshotSequence = resumed.snapshotSeq
    state.liveSequence = liveSequence
    state.loadState =
      transcript.itemsInOrder.isEmpty && state.completedTurns.isEmpty ? .empty : .loaded
    if needsCatchup || bufferOverflowed {
      demandAuthoritativeRefresh()
    } else {
      state.requiresAuthoritativeRefresh = false
    }
    releaseRetainedHistoryRead()
    if state.requiresAuthoritativeRefresh { scheduleAuthoritativeRefresh() }
  }

  /// Debounced best-effort refresh of the durable recent-history cache after a
  /// live turn settles so the next cold open validates with `unchanged: true`.
  private func scheduleRecentHistoryCacheRefresh() {
    guard !isBackgrounded, let target = state.target else { return }
    let owner = revision
    cacheRefreshTask.launch { [weak self] in
      try? await Task.sleep(for: .milliseconds(250))
      guard !Task.isCancelled, let self, self.owns(target: target, revision: owner) else { return }
      await self.gateway.refreshRichHistoryCache(
        target: target,
        targetEntryCount: RemoteBoundedReads.interactiveTargetTimelineEntryCount
      )
    }
  }

  /// Releases every payload retained for the in-flight history read. Called on
  /// commit and on every terminal path (failure, cancellation, wrong-thread
  /// response) so the rewrite window never outlives its read; a later
  /// `loadHistory` clears again before opening a fresh window.
  private func releaseRetainedHistoryRead() {
    bufferedBatches.removeAll(keepingCapacity: false)
    bufferedSequences.removeAll(keepingCapacity: false)
    bufferedBatchLedger.reset()
    followUpQueueReplay.reset()
    bufferOverflowed = false
  }

  /// Mirrors the paging helper's single-writer state into the observable
  /// projection. Called after every mutation of `olderPaging` (including from
  /// the helper's own completion paths).
  private func syncOlderPagingState() {
    state.olderCursor = olderPaging.state.olderCursor
    state.olderTurnsCursor = olderPaging.state.olderTurnsCursor
    state.isLoadingOlder = olderPaging.state.isLoadingOlder
    state.pageFailure = olderPaging.state.pageFailure
  }

  private func apply(
    _ events: [RichRuntimeEvent],
    sequence: Int,
    receivedAtMilliseconds: Int64
  ) {
    guard var transcript = state.transcript else { return }
    if Self.containsRuntimeTruncation(events, threadID: transcript.threadID) {
      // A live truncation renumbers the host's turn indices: the held cursor is
      // no longer meaningful and any older page in flight is fenced.
      state.runtimeResumeCursor = nil
      invalidateOlderTurns()
    }
    let turnCompleted = events.contains { event in
      if case .turnCompleted(let tid, _, _) = event {
        return tid == transcript.threadID
      }
      return false
    }
    var turns = state.completedTurns
    let needsCatchup = Self.applyEvents(
      events, to: &transcript, turns: &turns,
      receivedAtMilliseconds: receivedAtMilliseconds
    )
    state.completedTurns = turns
    if needsCatchup { demandAuthoritativeRefresh() }
    state.transcript = transcript
    if turnCompleted { scheduleRecentHistoryCacheRefresh() }
    state.contextUsage = Self.mergeContextUsage(
      events,
      threadID: transcript.threadID,
      into: state.contextUsage
    )
    var backgroundTasks = state.backgroundTasks
    if Self.applyBackgroundTaskEvents(
      events,
      threadID: transcript.threadID,
      to: &backgroundTasks
    ) {
      // Any applied task level or drain advances the background-specific
      // high-water mark, including equal no-op replacements and session exits.
      state.backgroundTaskSequence = max(
        state.backgroundTaskSequence ?? sequence,
        sequence
      )
    }
    if backgroundTasks != state.backgroundTasks {
      state.backgroundTasks = backgroundTasks
    }
  }

  /// Applies the generated background-task reduce over the events for exactly
  /// this thread. `background_tasks.changed` replaces (empty drains, an equal
  /// list is a no-op) and `session.exited` drains; other events cannot touch the
  /// roster. Metadata-only: no transcript item or working state is mutated.
  /// Returns true when a background event for this thread was consumed, so the
  /// caller can advance the background-specific sequence high-water mark.
  @discardableResult
  private static func applyBackgroundTaskEvents(
    _ events: [RichRuntimeEvent],
    threadID: String,
    to tasks: inout [RemoteBackgroundTaskIdentity]?
  ) -> Bool {
    var applied = false
    for event in events {
      switch event {
      case .backgroundTasksChanged(let eventThreadID, let incoming)
      where eventThreadID == threadID:
        tasks = RemoteBackgroundTaskReduce.apply(
          eventType: "background_tasks.changed",
          incoming: incoming,
          previous: tasks
        )
        applied = true
      case .sessionExited(let eventThreadID) where eventThreadID == threadID:
        tasks = RemoteBackgroundTaskReduce.apply(
          eventType: "session.exited",
          incoming: nil,
          previous: tasks
        )
        applied = true
      default:
        break
      }
    }
    return applied
  }

  /// True when the batch contains an applied `runtime.truncated` for this
  /// thread (the reducer event carries the thread id).
  private static func containsRuntimeTruncation(
    _ events: [RichRuntimeEvent],
    threadID: String
  ) -> Bool {
    events.contains { event in
      if case .runtimeTruncated(let eventThreadID, _, _) = event {
        return eventThreadID == threadID
      }
      return false
    }
  }

  private static func applyEvents(
    _ events: [RichRuntimeEvent],
    to transcript: inout RichTranscriptState,
    turns: inout [RichCompletedTurn],
    receivedAtMilliseconds: Int64
  ) -> Bool {
    var needsCatchup = false
    for event in events {
      if case .runtimeTruncated(_, let itemID, let anchors) = event {
        needsCatchup = needsCatchup || transcript.itemsByID[itemID] == nil
        let removed = Set(anchors)
        turns.removeAll { turn in
          turn.anchorItemID.map { removed.contains($0) } ?? false
        }
      }
      transcript.apply(event, receivedAtMilliseconds: receivedAtMilliseconds)
    }
    return needsCatchup
  }

  /// Raises the authoritative-refresh demand and advances its monotonic
  /// revision so a refresh already awaiting a request can observe it.
  private func demandAuthoritativeRefresh() {
    state.requiresAuthoritativeRefresh = true
    refreshDemandRevision &+= 1
  }

  private func scheduleAuthoritativeRefresh() {
    guard !refreshTask.isRunning, !isBackgrounded,
      let target = state.target, state.requiresAuthoritativeRefresh
    else { return }
    refreshTask.launch { [weak self] in
      guard let self else { return }
      for _ in 0..<3 {
        guard !Task.isCancelled, self.state.target == target,
          !self.isBackgrounded, self.state.requiresAuthoritativeRefresh
        else { return }
        let previousSnapshot = self.state.snapshotSequence
        let previousDemand = self.refreshDemandRevision
        await self.refreshRequester.requestRichChatRefresh(
          target: target, reason: .transcriptInvalidated)
        // A new installed baseline continues only while it still needs
        // catchup. A request that installed nothing may continue when a newer
        // delivered replacement raised a fresh demand while it awaited (its
        // own read was fenced); failed/no-op requesters must not retry.
        if self.state.snapshotSequence != previousSnapshot { continue }
        guard self.state.requiresAuthoritativeRefresh,
          self.refreshDemandRevision != previousDemand
        else { return }
      }
    }
  }

  /// Whether a snapshot's `thread.status` implies a live turn: running
  /// (`launching`/`working`) or blocked on the user (`needs_approval`/
  /// `needs_reply`). Same domain as the host's `isThreadTurnActive`
  /// (`src/shared/contracts/common.ts`); every other status (`idle`,
  /// `finished`, `error`, `inactive`, …) authoritatively closes the marker.
  private static func isTurnActiveStatus(_ status: String) -> Bool {
    status == "launching" || status == "working"
      || status == "needs_approval" || status == "needs_reply"
  }

  /// Synthetic reducer input pinning `openTurn` to the status baseline without
  /// touching transcript items (`.completed` never prunes trailing reasoning).
  private static func baselineTurnEvent(status: String, threadID: String) -> RichRuntimeEvent {
    if isTurnActiveStatus(status) {
      return .turnStarted(threadID: threadID, turnID: "history-baseline")
    }
    return .turnCompleted(threadID: threadID, turnID: "history-baseline", state: .completed)
  }

  /// Shallow-merges every `context.updated` report for this exact thread in wire
  /// order. Events for other threads cannot touch the selected thread's context.
  private static func mergeContextUsage(
    _ events: [RichRuntimeEvent],
    threadID: String,
    into previous: RichContextUsage?
  ) -> RichContextUsage? {
    var context = previous
    for event in events {
      guard case .contextUpdated(let eventThreadID, let usage) = event,
        eventThreadID == threadID
      else { continue }
      context = usage.merged(onto: context)
    }
    return context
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
}

// MARK: - Older paging host

extension RichChatTranscriptController: RichChatOlderPagingHost {
  var olderPagingRevision: UInt64 { revision }

  func olderPagingGate(_ capability: RichChatCapability) -> RichChatControllerFailure? {
    state.access?.controllerGate(capability)
  }

  func olderPagingLoadItems(
    target: RichChatThreadTarget,
    before: Int,
    limit: Int,
    targetEntryCount: Int?
  ) async throws -> RemoteRuntimeItemsPage {
    try await gateway.loadRichHistoryPage(
      target: target,
      beforePosition: before,
      limit: limit,
      targetEntryCount: targetEntryCount
    )
  }

  func olderPagingLoadTurns(
    target: RichChatThreadTarget,
    cursor: String,
    limit: Int
  ) async throws -> RemoteBoundedTurnsPage {
    try await gateway.loadRichTurns(
      target: target,
      cursor: cursor,
      limit: RemoteBoundedReads.defaultCompletedTurnsLimit
    )
  }

  /// Prepends the older page over the loaded items, preserving open requests
  /// and the open-turn marker exactly as the pre-extraction path did.
  func olderPagingApplyItems(
    _ page: RemoteRuntimeItemsPage,
    target: RichChatThreadTarget
  ) throws {
    // B1: an item page may carry the notice; absence never clears it, and an
    // unacknowledged gap makes the page route refuse instead.
    noticeProjection?.noticeProjectionItemPageNotice(page.runtimeNotice)
    let older = try RichChatRemoteModelBridge.items(page.items)
    guard let current = state.transcript else { return }
    var seen: Set<String> = []
    let merged = (older + current.itemsInOrder).filter { seen.insert($0.id).inserted }
    var transcript = RichTranscriptState(threadID: target.threadID, items: merged)
    for request in current.openRequests {
      transcript.apply(
        .requestOpened(
          threadID: target.threadID,
          requestID: request.requestID,
          requestType: request.type,
          payload: request.payload
        ),
        receivedAtMilliseconds: request.receivedAtMilliseconds
      )
    }
    if current.openTurn == true {
      transcript.apply(.turnStarted(threadID: target.threadID, turnID: "page-preserved"))
    }
    state.transcript = transcript
    if !merged.isEmpty { state.loadState = .loaded }
  }

  func olderPagingApplyTurns(
    _ page: RemoteBoundedTurnsPage,
    target _: RichChatThreadTarget
  ) throws {
    let older = try CompletedTurnsMerge.decode(page.turns)
    state.completedTurns = CompletedTurnsMerge.mergeOlder(
      existing: state.completedTurns, older: older
    )
    if state.loadState == .empty && !state.completedTurns.isEmpty {
      state.loadState = .loaded
    }
  }
}
