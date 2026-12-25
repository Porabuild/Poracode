import SwiftUI

enum RichChatTimelineScrollAnchor: Hashable {
  case bottom
}

/// Selection-bound timeline actions and confirmation-time command guards.
/// The view retains its UI state; these methods never own runtime state.
extension RichChatTimelineView {
  func timelineActions(for projection: RichTimelineProjection?) -> RichChatTimelineActions {
    let allowsActions = canOperate && !isRefreshing && !isBusy
    let rawItems = projection?.rawItems ?? []
    let boundaryIndex = rawItems.firstIndex { $0.id == forkBoundaryItemID }
    var inheritedIDs = forkBoundaryItemID == nil ? Set<String>() : Set(rawItems.prefix((boundaryIndex ?? (rawItems.count - 1)) + 1).map(\.id))
    for item in rawItems {
      if let parent = item.parentItemID, inheritedIDs.contains(parent) { inheritedIDs.insert(item.id) }
    }
    var actions = RichChatTimelineActions(
      lastVisibleItemID: projection?.visibleEntries.last?.lastItemID,
      rawItems: projection?.rawItems ?? [],
      completedTurns: controller.state.displayedCompletedTurns(in: projection),
      rawCompletedTurns: controller.state.completedTurns,
      userMessageStarts: RichChatTurnTiming.userMessageStarts(items: rawItems,
        turns: controller.state.displayedCompletedTurns(in: projection)),
      checkpoints: checkpointController.state.collection,
      isTurnActive: controller.state.transcript?.openTurn == true,
      inheritedItemIDs: inheritedIDs,
      requestRevert: allowsActions && allowsCheckpointRevert
        ? { plan in
          guard let target = conversation.state.target, controller.state.target == target else { return }
          revertIntent = RichChatRevertIntent(plan: plan, target: target)
        } : nil,
      requestTruncate: allowsActions
        ? { itemID in
          let eligible = RichChatTruncateEligibility.isEligible(
            itemID: itemID,
            lastVisibleItemID: lastItemID
          )
          guard eligible else { return }
          truncateIntent = RichChatTruncateIntent(id: itemID)
        } : nil,
      requestFork: allowsActions ? requestFork : nil,
      askInSideChat: askInSideChat
    )
    actions.bindMcpAppActions(conversation: conversation, config: config, canOperate: canOperate)
    return actions
  }

  var isBusy: Bool {
    conversation.state.activeMutation != nil
      || conversation.state.isSending
      || checkpointController.state.activeMutation != nil
  }

  /// The last *item* id, which is not always the last entry id: a trailing
  /// activity group's stable id is not addressable on the wire.
  var lastItemID: String? {
    controller.timeline?.visibleEntries.last?.lastItemID
  }

  /// Re-checks eligibility and availability at confirmation time, because the
  /// transcript can have moved on while the dialog was up.
  func confirmTruncate(_ intent: RichChatTruncateIntent) {
    truncateIntent = nil
    guard canOperate, !isRefreshing, !isBusy,
      RichChatTruncateEligibility.isEligible(
        itemID: intent.id,
        lastVisibleItemID: lastItemID
      )
    else { return }
    Task { await conversation.truncate(after: intent.id) }
  }

  func confirmRevert(_ intent: RichChatRevertIntent) {
    revertIntent = nil
    guard canOperate, !isRefreshing, !isBusy,
      conversation.state.target == intent.target, controller.state.target == intent.target,
      let currentPlan = timelineActions(for: controller.timeline).revertPlan(
        itemID: intent.plan.userItemID),
      currentPlan == intent.plan
    else { return }
    let prompt = controller.timeline?.rawItems.first { $0.id == currentPlan.userItemID }
      .flatMap(RichChatRevertedPrompt.init(item:))
    let target = intent.target
    let recordPrompt = recordRevertedPrompt
    Task {
      let outcome = await conversation.revertToCheckpoint(
        RichChatCheckpointRevertInput(checkpointItemID: currentPlan.checkpointItemID, expectedTarget: target),
        onConfirmed: { if let prompt { recordPrompt?(prompt, target) } }
      )
      guard conversation.state.target == target else { return }
      if outcome == .completedLocalOnly { showsLocalOnlyRevert = true }
      if outcome != nil, let projectLocation {
        await checkpointController.load(projectLocation: projectLocation)
      }
    }
  }

  func revertMessage(_ plan: RichChatMessageRevertPlan) -> String {
    var parts = [RichChatMessageActionStrings.revertMessage]
    if !plan.hasFileCheckpoint || projectLocation == nil {
      parts.append(RichChatMessageActionStrings.noFileCheckpoint)
    }
    if plan.hasFileCheckpoint, projectLocation != nil,
      let repositories = rewindRepositories?.message(
        from: plan.checkpointItemID, items: controller.timeline?.rawItems ?? [],
        checkpoints: checkpointController.state.collection.turns
          + checkpointController.state.collection.checkpoints)
    {
      parts.append(repositories)
    }
    if sharedTreeThreadCount > 0 {
      parts.append(RichChatMessageActionStrings.sharedTreeWarning(sharedTreeThreadCount))
    }
    return parts.joined(separator: "\n\n")
  }

  func jumpToBottom(_ proxy: ScrollViewProxy) {
    find.rememberLatestPosition()
    stopKeepingFindSelectionVisible()
    disclosures?.clearFocus()
    followsBottom = true
    withAnimation(.easeOut(duration: 0.2)) {
      proxy.scrollTo(RichChatTimelineScrollAnchor.bottom, anchor: .bottom)
    }
  }

  func restoreInitialScroll(_ proxy: ScrollViewProxy) {
    guard !completedInitialScroll, let projection = controller.timeline, !projection.rawItems.isEmpty else { return }
    // A rebuilt adaptive column already has expanded rows from the window
    // store. Let the scroll view place them before the next user gesture;
    // forcing a large lazy group to its top while it is being measured can
    // leave the lazy layout in a placement loop after rotation.
    if let target = find.viewportRevealTarget {
      revealFindMatch(target, proxy: proxy)
    } else if disclosures?.focusID != nil {
      followsBottom = false
    } else {
      proxy.scrollTo(RichChatTimelineScrollAnchor.bottom, anchor: .bottom)
    }
    completedInitialScroll = true
  }

  func revealFindMatch(_ target: RichChatFindTarget, proxy: ScrollViewProxy) {
    followsBottom = false
    keepsFindSelectionVisible = true
    pendingFindReveal = target
    proxy.scrollTo(target.match.rowID, anchor: .center)
  }

  var maintainedFindTarget: RichChatFindTarget? {
    keepsFindSelectionVisible ? find.viewportRevealTarget : nil
  }

  func findViewportWidthChanged(_ proxy: ScrollViewProxy) {
    guard completedInitialScroll else { return }
    if let target = maintainedFindTarget { revealFindMatch(target, proxy: proxy) }
    else { keepLatestVisibleAfterResize(proxy) }
  }

  func findViewportHeightChanged(_ proxy: ScrollViewProxy) {
    // The keyboard can resize the viewport after a button has already
    // revealed the match. Keep that line clear of the new viewport edge.
    if let target = maintainedFindTarget { pendingFindReveal = target }
    else { keepLatestVisibleAfterResize(proxy) }
  }

  func keepLatestVisibleAfterResize(_ proxy: ScrollViewProxy) {
    guard completedInitialScroll, followsBottom, find.isPresented, find.followsLatestOnRestore else { return }
    // The keyboard and transcript can settle at different times during a
    // display change. Pin against the final layout on the next main-loop turn.
    DispatchQueue.main.async {
      guard followsBottom, find.isPresented, find.followsLatestOnRestore else { return }
      proxy.scrollTo(RichChatTimelineScrollAnchor.bottom, anchor: .bottom)
    }
  }

  func stopKeepingFindSelectionVisible() {
    keepsFindSelectionVisible = false
    pendingFindReveal = nil
  }
}

struct RichChatCheckpointRevertPresentation: ViewModifier {
  @Binding var intent: RichChatRevertIntent?
  @Binding var showsLocalOnly: Bool
  let target: RichChatThreadTarget?
  let confirm: (RichChatRevertIntent) -> Void
  let message: (RichChatMessageRevertPlan) -> String

  func body(content: Content) -> some View {
    content
      .alert(
        RichChatMessageActionStrings.revertTitle,
        isPresented: Binding(
          get: { intent != nil },
          set: { if !$0 { intent = nil } }
        ),
        presenting: intent
      ) { confirmation in
        Button(RichChatMessageActionStrings.revert, role: .destructive) { confirm(confirmation) }
        Button(RichChatStrings.cancel, role: .cancel) { intent = nil }
      } message: { confirmation in
        Text(message(confirmation.plan))
      }
      .alert(RichChatMessageActionStrings.revertLocalOnlyTitle, isPresented: $showsLocalOnly) {
        Button(SettingsUIStrings.done, role: .cancel) {}
      } message: {
        Text(RichChatMessageActionStrings.revertLocalOnlyMessage)
      }
      .onChange(of: target) { _, target in
        if intent?.target != target { intent = nil }
        showsLocalOnly = false
      }
      .modifier(PoracodeRetainNavigationWhilePresented(isPresented: intent != nil || showsLocalOnly))
  }
}
