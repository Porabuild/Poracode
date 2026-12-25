import SwiftUI

extension ThreadDetailActionMenuHostState {
  func ownedTarget(
    session: AppSession,
    owningConnectionID: ClientConnectionID?,
    thread: RemoteThread?
  ) -> ThreadLifecycleTarget? {
    guard let owningConnectionID, let thread, session.selectedConnectionId == owningConnectionID else {
      return nil
    }
    return session.threadLifecycleTarget(threadID: thread.id)
  }

  func canOperateLifecycle(
    session: AppSession,
    owningConnectionID: ClientConnectionID?,
    thread: RemoteThread?
  ) -> Bool {
    ownedTarget(session: session, owningConnectionID: owningConnectionID, thread: thread) != nil
      && session.currentThreadSessionAccess?.isReady == true
      && session.currentThreadSessionAccess?.isOnline == true
      && session.currentThreadSessionAccess?.isForeground == true
      && session.currentThreadSessionAccess?.scopes.contains("session:operate") == true
  }

  func canMoveToWorktree(
    session: AppSession,
    owningConnectionID: ClientConnectionID?,
    thread: RemoteThread?
  ) -> Bool {
    guard let thread else { return false }
    return canOperateLifecycle(session: session, owningConnectionID: owningConnectionID, thread: thread)
      && thread.status != "launching"
      && !lifecycle.isBusy
      && !worktreeMover.isMoving
  }

  func handoffTarget(session: AppSession, thread: RemoteThread?) -> ThreadProviderHandoffTarget? {
    guard let thread else { return nil }
    return ThreadProviderHandoffPresentation.initialTarget(
      agents: session.state.replay.agentStatuses.ordered,
      sourceAgentKind: thread.agentKind,
      sourceMode: ThreadPresentationFilter.isTerminalPresentation(thread.presentationMode)
        ? .terminal : .gui,
      sourceRuntime: ThreadProviderHandoffPresentation.runtime(of: thread)
    )
  }
}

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
    menuState.ownedTarget(session: session, owningConnectionID: owningConnectionID, thread: thread)
  }

  var canOperateLifecycle: Bool {
    menuState.canOperateLifecycle(session: session, owningConnectionID: owningConnectionID, thread: thread)
  }

  var canMoveToWorktree: Bool {
    menuState.canMoveToWorktree(session: session, owningConnectionID: owningConnectionID, thread: thread)
  }

  var handoffTarget: ThreadProviderHandoffTarget? {
    menuState.handoffTarget(session: session, thread: thread)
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
    menuState.lifecycle.activate(target)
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
      menuState.renameIntent = ThreadRenameIntent(
        id: thread.id,
        thread: thread,
        target: target,
        title: thread.title
      )
    case .relaunch:
      menuState.relaunchIntent = ThreadRelaunchIntent(id: thread.id, thread: thread, target: target)
    case .setPinned(let pinned):
      Task { await menuState.lifecycle.setPinned(pinned, target: target) }
    case .setDone(let done):
      Task { await menuState.lifecycle.setDone(done, target: target) }
    case .acknowledge:
      Task { await menuState.lifecycle.acknowledge(target: target) }
    case .removeFromGroup:
      Task { await menuState.lifecycle.clearGroup(target: target) }
    case .archive:
      menuState.lifecycle.archive()
    case .unarchive:
      Task { await menuState.lifecycle.unarchive(target: target) }
    case .delete:
      menuState.lifecycle.delete()
    }
  }

  func requestMoveToWorktree(_ mode: ThreadWorktreeMoveMode) {
    if RepositorySelectionRules.controlKind(session.repositories.list(project.id)) == .none {
      menuState.worktreeMoveIntent = mode
    } else {
      menuState.repositoryMoveIntent = mode
    }
  }
}

extension ThreadDetailActionMenuPresentation {
  var ownedTarget: ThreadLifecycleTarget? {
    menuState.ownedTarget(session: session, owningConnectionID: owningConnectionID, thread: thread)
  }

  var canOperateLifecycle: Bool {
    menuState.canOperateLifecycle(session: session, owningConnectionID: owningConnectionID, thread: thread)
  }

  var canMoveToWorktree: Bool {
    menuState.canMoveToWorktree(session: session, owningConnectionID: owningConnectionID, thread: thread)
  }

  var handoffTarget: ThreadProviderHandoffTarget? {
    menuState.handoffTarget(session: session, thread: thread)
  }

  var handoffSummary: String? {
    guard let thread else { return nil }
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
      get: { menuState.failureMessage ?? menuState.worktreeMover.failureMessage },
      set: { if $0 == nil { clearFailure() } }
    )
  }

  func submitRename() {
    guard let intent = menuState.renameIntent, ownedTarget == intent.target else { return }
    let title = intent.title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !title.isEmpty else { return }
    menuState.lifecycle.activate(intent.target)
    menuState.renameIntent = nil
    Task { await menuState.lifecycle.rename(to: title, target: intent.target) }
  }

  func submitRelaunch(intent: ThreadRelaunchIntent, prompt: String) {
    guard ownedTarget == intent.target,
      let request = session.threadStartExistingRequest(
        threadID: intent.thread.id,
        prompt: prompt
      )
    else { return }
    menuState.lifecycle.activate(intent.target)
    Task { await menuState.lifecycle.start(request, target: intent.target) }
  }

  func prepareHandoff(_ mode: ThreadProviderHandoffMode) {
    guard let thread, handoffTarget != nil, canOperateLifecycle, let source = ownedTarget else { return }
    let forksConversation = mode == .fork
    menuState.handoffIntent = ThreadProviderHandoffIntent(
      mode: mode,
      source: source,
      groupID: forksConversation ? thread.groupId ?? UUID().uuidString.lowercased() : nil,
      groupName: forksConversation ? thread.groupName ?? thread.title : nil
    )
  }

  func finishHandoff(threadID: String, intent: ThreadProviderHandoffIntent) {
    menuState.handoffIntent = nil
    guard let thread, intent.owns(ownedTarget) else { return }
    if threadID == intent.source.threadID {
      refresh()
      return
    }
    menuState.openedThreadID = threadID
    let target = intent.source
    menuState.lifecycle.activate(target)
    Task {
      switch intent.mode {
      case .fork:
        if thread.groupId == nil, let groupID = intent.groupID, let groupName = intent.groupName {
          await menuState.lifecycle.setGroup(id: groupID, name: groupName, target: target)
        }
      case .move:
        await menuState.lifecycle.setDone(true, target: target)
      }
      if intent.owns(ownedTarget) { await session.refreshSnapshot() }
    }
  }

  func confirmMoveToWorktree(_ mode: ThreadWorktreeMoveMode) {
    menuState.worktreeMoveIntent = nil
    guard let thread, let project, canMoveToWorktree else { return }
    Task {
      _ = await menuState.worktreeMover.move(
        session: session,
        thread: thread,
        project: project,
        mode: mode
      )
      if menuState.worktreeMover.needsRepositoryChoice { menuState.repositoryMoveIntent = mode }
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
      menuState.failureMessage = ThreadLifecycleStrings.failureMessage(failure)
    case nil:
      break
    }
  }

  func clearFailure() {
    menuState.failureMessage = nil
    menuState.worktreeMover.clearFailure()
    menuState.lifecycle.clearLastOutcome()
  }
}
