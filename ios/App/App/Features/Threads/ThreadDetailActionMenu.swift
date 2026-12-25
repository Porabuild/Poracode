import SwiftUI

/// Native thread-page counterpart to the compact PWA action drawer and
/// workspace bar. One toolbar menu keeps secondary project destinations and
/// thread lifecycle mutations reachable without crowding the navigation bar.
struct ThreadDetailActionMenu<InformationControls: View>: View {
  @Bindable var session: AppSession
  @Environment(HomeThreadLifecycleCoordinator.self) var homeLifecycle: HomeThreadLifecycleCoordinator?
  let owningConnectionID: ClientConnectionID?
  let thread: RemoteThread
  let project: RemoteProject
  let workspaceLocation: ProjectLocation
  let handoffItems: [RichRuntimeItem]
  let terminalScrollback: String?
  let canRefresh: Bool
  let canClose: Bool
  let selectDestination: (ThreadDetailDestination) -> Void
  let externalHandoffRequest: Binding<ThreadProviderHandoffRequest?>?
  let refresh: () -> Void
  let requestClose: () -> Void
  let onThreadRemoved: () -> Void
  let informationControls: InformationControls

  @State var lifecycle: ThreadLifecycleController
  @State var worktreeMover = ThreadWorktreeMoveController()
  @State var renameIntent: ThreadRenameIntent?
  @State var relaunchIntent: ThreadRelaunchIntent?
  @State var worktreeComposeIntent: ThreadWorktreeComposeIntent?
  @State var worktreeMoveIntent: ThreadWorktreeMoveMode?
  @State var repositoryMoveIntent: ThreadWorktreeMoveMode?
  @State var repositoryMoveResult: RepositoryMoveNotice?
  @State var repositoryMoveNotice: RepositoryMoveNotice?
  @State var isChoosingHandoffMode = false
  @State var handoffIntent: ThreadProviderHandoffIntent?
  @State var openedThreadID: String?
  @State var failureMessage: String?

  init(
    session: AppSession,
    owningConnectionID: ClientConnectionID?,
    thread: RemoteThread,
    project: RemoteProject,
    workspaceLocation: ProjectLocation,
    handoffItems: [RichRuntimeItem],
    terminalScrollback: String?,
    canRefresh: Bool,
    canClose: Bool,
    selectDestination: @escaping (ThreadDetailDestination) -> Void,
    externalHandoffRequest: Binding<ThreadProviderHandoffRequest?>? = nil,
    refresh: @escaping () -> Void,
    requestClose: @escaping () -> Void,
    onThreadRemoved: @escaping () -> Void,
    @ViewBuilder informationControls: () -> InformationControls
  ) {
    self.session = session
    self.owningConnectionID = owningConnectionID
    self.thread = thread
    self.project = project
    self.workspaceLocation = workspaceLocation
    self.handoffItems = handoffItems
    self.terminalScrollback = terminalScrollback
    self.canRefresh = canRefresh
    self.canClose = canClose
    self.selectDestination = selectDestination
    self.externalHandoffRequest = externalHandoffRequest
    self.refresh = refresh
    self.requestClose = requestClose
    self.onThreadRemoved = onThreadRemoved
    self.informationControls = informationControls()
    _lifecycle = State(initialValue: session.makeThreadLifecycleController())
  }

  var body: some View {
    ThreadDetailActionMenuContent(
      thread: thread,
      worktree: worktreeContext,
      canMoveToWorktree: canMoveToWorktree,
      hasHandoffTarget: handoffTarget != nil,
      canOperateLifecycle: canOperateLifecycle,
      canRefresh: canRefresh,
      canClose: canClose,
      isBusy: lifecycle.isBusy || worktreeMover.isMoving,
      selectDestination: selectDestination,
      composeInWorktree: { worktree in
        worktreeComposeIntent = ThreadWorktreeComposeIntent(
          projectID: project.id,
          worktreePath: worktree.path,
          worktreeBranch: worktree.branch
        )
      },
      moveToWorktree: requestMoveToWorktree,
      chooseHandoff: { isChoosingHandoffMode = true },
      refresh: refresh,
      perform: perform,
      requestClose: requestClose,
      informationControls: { informationControls },
      lifecycleButtons: { lifecycleButtons }
    )
    .disabled(!canUseMenu || worktreeMover.isMoving)
    .accessibilityLabel(ThreadLifecycleStrings.actions)
    .accessibilityIdentifier("native-e2e.thread.actions")
    .sheet(item: $relaunchIntent) { intent in
      ThreadRelaunchSheet(
        intent: Binding(
          get: { relaunchIntent ?? intent },
          set: { relaunchIntent = $0 }
        ),
        isBusy: lifecycle.isBusy,
        submit: { submitRelaunch(intent: intent, prompt: $0) }
      )
    }
    .sheet(item: $worktreeComposeIntent) { intent in
      ThreadWorktreeComposeSheet(
        session: session,
        projectID: intent.projectID,
        worktreePath: intent.worktreePath,
        worktreeBranch: intent.worktreeBranch
      ) { threadID in
        worktreeComposeIntent = nil
        openedThreadID = threadID
      }
    }
    .sheet(
      item: $repositoryMoveIntent,
      onDismiss: {
        // An alert can only appear once the sheet is gone.
        repositoryMoveNotice = repositoryMoveResult
        repositoryMoveResult = nil
      }
    ) { mode in
      RepositoryMoveSheet(session: session, thread: thread, project: project, mode: mode) {
        repositoryMoveResult = $0
      }
    }
    .repositoryMoveNotice($repositoryMoveNotice)
    .sheet(item: $handoffIntent) { intent in
      if intent.owns(ownedTarget), let target = handoffTarget {
        ThreadProviderHandoffSheet(
          session: session,
          thread: thread,
          project: project,
          target: target,
          intent: intent,
          summary: handoffSummary,
          onStarted: finishHandoff
        )
      }
    }
    .navigationDestination(
      isPresented: Binding(
        get: { openedThreadID != nil },
        set: { if !$0 { openedThreadID = nil } }
      )
    ) {
      if let openedThreadID {
        RichChatThreadView(
          session: session,
          threadID: openedThreadID,
          title: HomeStrings.newThread
        )
      }
    }
    .threadRenameSheet(intent: $renameIntent) {
      submitRename()
    }
    .threadLifecycleDestructiveConfirmation(controller: lifecycle) { intent in
      Task { await lifecycle.confirmDestructiveIntent(intent) }
    }
    .confirmationDialog(
      RichChatStrings.continueInProvider,
      isPresented: $isChoosingHandoffMode,
      titleVisibility: .visible
    ) {
      Button(RichChatStrings.handoffFork) { prepareHandoff(.fork) }
        .accessibilityIdentifier("native-e2e.thread.handoff-fork")
      Button(RichChatStrings.handoffSwitch) { prepareHandoff(.move) }
        .accessibilityIdentifier("native-e2e.thread.handoff-move")
      Button(RichChatStrings.cancel, role: .cancel) {}
    }
    .confirmationDialog(
      ThreadLifecycleStrings.moveToWorktreeTitle,
      isPresented: Binding(
        get: { worktreeMoveIntent != nil },
        set: { if !$0 { worktreeMoveIntent = nil } }
      ),
      titleVisibility: .visible,
      presenting: worktreeMoveIntent
    ) { mode in
      Button(ThreadLifecycleStrings.moveToWorktreeConfirm) {
        confirmMoveToWorktree(mode)
      }
      Button(ThreadLifecycleStrings.cancel, role: .cancel) {
        worktreeMoveIntent = nil
      }
    } message: { mode in
      Text(
        mode == .withChanges
          ? ThreadLifecycleStrings.moveToWorktreeWithChangesMessage
          : ThreadLifecycleStrings.moveToCleanWorktreeMessage
      )
    }
    .threadLifecycleFailureAlert(message: failureBinding) {
      clearFailure()
    }
    .onChange(of: lifecycle.lastOutcome) { _, outcome in
      consume(outcome)
    }
    .onChange(of: externalHandoffRequest?.wrappedValue, initial: true) { _, request in
      guard let request else { return }
      externalHandoffRequest?.wrappedValue = nil
      guard request.target == ownedTarget,
        request.owner == RichChatSessionActionOwner(thread: thread), canOperateLifecycle,
        handoffTarget != nil, !lifecycle.isBusy, !worktreeMover.isMoving else { return }
      isChoosingHandoffMode = true
    }
    .onChange(of: ownedTarget) { _, target in
      if handoffIntent?.owns(target) == false { handoffIntent = nil }
    }
    .onDisappear { lifecycle.deactivate() }
  }
}
