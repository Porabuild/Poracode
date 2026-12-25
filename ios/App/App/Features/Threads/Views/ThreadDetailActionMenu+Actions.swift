import SwiftUI

extension ThreadDetailActionMenu {
  /// Rename, Mark Done and Pin are rendered inline in the shared PWA order by
  /// `ThreadDetailActionMenuContent`; this supplies only the remaining
  /// lifecycle extras (Relaunch, Acknowledge, Remove from group).
  var lifecycleButtons: some View {
    ThreadLifecyclePrimaryActionsContent(
      thread: thread,
      perform: perform,
      actions: [.relaunch, .acknowledge, .removeFromGroup]
    )
  }

  var canUseMenu: Bool {
    ownedTarget != nil
  }

  var ownedTarget: ThreadLifecycleTarget? {
    guard let owningConnectionID, session.selectedConnectionId == owningConnectionID else { return nil }
    return session.threadLifecycleTarget(threadID: thread.id)
  }

  var canOperateLifecycle: Bool {
    canUseMenu
      && session.currentThreadSessionAccess?.isReady == true
      && session.currentThreadSessionAccess?.isOnline == true
      && session.currentThreadSessionAccess?.isForeground == true
      && session.currentThreadSessionAccess?.scopes.contains("session:operate") == true
  }

  var canMoveToWorktree: Bool {
    canOperateLifecycle
      && thread.status != "launching"
      && !lifecycle.isBusy
      && !worktreeMover.isMoving
  }

  var handoffTarget: ThreadProviderHandoffTarget? {
    ThreadProviderHandoffPresentation.initialTarget(
      agents: session.state.replay.agentStatuses.ordered,
      sourceAgentKind: thread.agentKind,
      sourceMode: ThreadPresentationFilter.isTerminalPresentation(thread.presentationMode)
        ? .terminal : .gui,
      sourceRuntime: ThreadProviderHandoffPresentation.runtime(of: thread)
    )
  }

  var handoffSummary: String? {
    let sourceLabel =
      session.state.replay.agentStatuses.ordered.first {
        $0.kind == thread.agentKind
      }?.label ?? thread.agentKind
    return ThreadProviderHandoffPresentation.transcriptSummary(
      items: handoffItems,
      terminalScrollback: terminalScrollback,
      sourceLabel: sourceLabel
    )
  }

  var failureBinding: Binding<String?> {
    Binding(
      get: { failureMessage ?? worktreeMover.failureMessage },
      set: { if $0 == nil { clearFailure() } }
    )
  }

  var worktreeContext: ThreadDetailWorktreeContext? {
    guard let path = thread.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines),
      !path.isEmpty,
      let branch = (thread.worktreeBranch ?? session.gitSummary(forThread: thread.id)?.branch)?
        .trimmingCharacters(in: .whitespacesAndNewlines),
      !branch.isEmpty
    else { return nil }
    return ThreadDetailWorktreeContext(path: path, branch: branch)
  }

  func activate() -> ThreadLifecycleTarget? {
    guard canOperateLifecycle, let target = ownedTarget else { return nil }
    lifecycle.activate(target)
    return target
  }

  func perform(_ action: ThreadLifecycleMenuAction) {
    guard let target = activate() else { return }
    switch action {
    case .rename:
      if let homeLifecycle {
        homeLifecycle.requestRename(thread, target: target)
        return
      }
      renameIntent = ThreadRenameIntent(
        id: thread.id,
        thread: thread,
        target: target,
        title: thread.title
      )
    case .relaunch:
      relaunchIntent = ThreadRelaunchIntent(id: thread.id, thread: thread, target: target)
    case .setPinned(let pinned):
      Task { await lifecycle.setPinned(pinned, target: target) }
    case .setDone(let done):
      Task { await lifecycle.setDone(done, target: target) }
    case .acknowledge:
      Task { await lifecycle.acknowledge(target: target) }
    case .removeFromGroup:
      Task { await lifecycle.clearGroup(target: target) }
    case .archive:
      lifecycle.archive()
    case .unarchive:
      Task { await lifecycle.unarchive(target: target) }
    case .delete:
      lifecycle.delete()
    }
  }

  func submitRename() {
    guard let intent = renameIntent, ownedTarget == intent.target else { return }
    let title = intent.title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !title.isEmpty else { return }
    lifecycle.activate(intent.target)
    renameIntent = nil
    Task { await lifecycle.rename(to: title, target: intent.target) }
  }

  func submitRelaunch(intent: ThreadRelaunchIntent, prompt: String) {
    guard ownedTarget == intent.target,
      let request = session.threadStartExistingRequest(
        threadID: intent.thread.id,
        prompt: prompt
      )
    else { return }
    lifecycle.activate(intent.target)
    Task { await lifecycle.start(request, target: intent.target) }
  }

  func prepareHandoff(_ mode: ThreadProviderHandoffMode) {
    guard handoffTarget != nil, canOperateLifecycle, let source = ownedTarget else { return }
    let forksConversation = mode == .fork
    handoffIntent = ThreadProviderHandoffIntent(
      mode: mode,
      source: source,
      groupID: forksConversation ? thread.groupId ?? UUID().uuidString.lowercased() : nil,
      groupName: forksConversation ? thread.groupName ?? thread.title : nil
    )
  }

  func finishHandoff(threadID: String, intent: ThreadProviderHandoffIntent) {
    handoffIntent = nil
    guard intent.owns(ownedTarget) else { return }
    if threadID == intent.source.threadID {
      refresh()
      return
    }
    openedThreadID = threadID
    let target = intent.source
    lifecycle.activate(target)
    Task {
      switch intent.mode {
      case .fork:
        if thread.groupId == nil, let groupID = intent.groupID, let groupName = intent.groupName {
          await lifecycle.setGroup(id: groupID, name: groupName, target: target)
        }
      case .move:
        await lifecycle.setDone(true, target: target)
      }
      if intent.owns(ownedTarget) { await session.refreshSnapshot() }
    }
  }

  func requestMoveToWorktree(_ mode: ThreadWorktreeMoveMode) {
    if RepositorySelectionRules.controlKind(session.repositories.list(project.id)) == .none {
      worktreeMoveIntent = mode
    } else {
      repositoryMoveIntent = mode
    }
  }

  func confirmMoveToWorktree(_ mode: ThreadWorktreeMoveMode) {
    worktreeMoveIntent = nil
    guard canMoveToWorktree else { return }
    Task {
      _ = await worktreeMover.move(
        session: session,
        thread: thread,
        project: project,
        mode: mode
      )
      if worktreeMover.needsRepositoryChoice { repositoryMoveIntent = mode }
    }
  }

  func consume(_ outcome: ThreadLifecycleOutcome?) {
    switch outcome {
    case .succeeded(let action):
      guard let target = ownedTarget else { return }
      Task {
        guard ownedTarget == target else { return }
        await session.refreshSnapshot()
        if ownedTarget == target, action == .archive || action == .delete { onThreadRemoved() }
      }
    case .failed(_, let failure):
      failureMessage = ThreadLifecycleStrings.failureMessage(failure)
    case nil:
      break
    }
  }

  func clearFailure() {
    failureMessage = nil
    worktreeMover.clearFailure()
    lifecycle.clearLastOutcome()
  }
}
