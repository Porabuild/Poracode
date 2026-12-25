import Observation
import SwiftUI

/// Stable host-owned state for `ThreadDetailActionMenu` so modal sheets,
/// dialogs, alerts, and `.navigationDestination` mount on the page container
/// rather than inside `ToolbarItemGroup` (where SwiftUI can drop presentations
/// across toolbar rebuilds).
@MainActor
@Observable
final class ThreadDetailActionMenuHostState {
  var lifecycle: ThreadLifecycleController
  var worktreeMover = ThreadWorktreeMoveController()
  var renameIntent: ThreadRenameIntent?
  var relaunchIntent: ThreadRelaunchIntent?
  var worktreeComposeIntent: ThreadWorktreeComposeIntent?
  var worktreeMoveIntent: ThreadWorktreeMoveMode?
  var repositoryMoveIntent: ThreadWorktreeMoveMode?
  var repositoryMoveResult: RepositoryMoveNotice?
  var repositoryMoveNotice: RepositoryMoveNotice?
  var isChoosingHandoffMode = false
  var handoffIntent: ThreadProviderHandoffIntent?
  var openedThreadID: String?
  var failureMessage: String?

  init(session: AppSession) {
    self.lifecycle = session.makeThreadLifecycleController()
  }
}

/// Native thread-page counterpart to the compact PWA action drawer and
/// workspace bar. One toolbar menu keeps secondary project destinations and
/// thread lifecycle mutations reachable without crowding the navigation bar.
struct ThreadDetailActionMenu<InformationControls: View>: View {
  @Bindable var session: AppSession
  @Bindable var menuState: ThreadDetailActionMenuHostState
  @Environment(HomeThreadLifecycleCoordinator.self) var homeLifecycle: HomeThreadLifecycleCoordinator?
  let owningConnectionID: ClientConnectionID?
  let thread: RemoteThread
  let project: RemoteProject
  let workspaceLocation: ProjectLocation
  let canRefresh: Bool
  let canClose: Bool
  let selectDestination: (ThreadDetailDestination) -> Void
  let refresh: () -> Void
  let requestClose: () -> Void
  let informationControls: InformationControls

  init(
    session: AppSession,
    menuState: ThreadDetailActionMenuHostState,
    owningConnectionID: ClientConnectionID?,
    thread: RemoteThread,
    project: RemoteProject,
    workspaceLocation: ProjectLocation,
    canRefresh: Bool,
    canClose: Bool,
    selectDestination: @escaping (ThreadDetailDestination) -> Void,
    refresh: @escaping () -> Void,
    requestClose: @escaping () -> Void,
    @ViewBuilder informationControls: () -> InformationControls
  ) {
    self.session = session
    self.menuState = menuState
    self.owningConnectionID = owningConnectionID
    self.thread = thread
    self.project = project
    self.workspaceLocation = workspaceLocation
    self.canRefresh = canRefresh
    self.canClose = canClose
    self.selectDestination = selectDestination
    self.refresh = refresh
    self.requestClose = requestClose
    self.informationControls = informationControls()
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
      isBusy: menuState.lifecycle.isBusy || menuState.worktreeMover.isMoving,
      selectDestination: selectDestination,
      composeInWorktree: { worktree in
        menuState.worktreeComposeIntent = ThreadWorktreeComposeIntent(
          projectID: project.id,
          worktreePath: worktree.path,
          worktreeBranch: worktree.branch
        )
      },
      moveToWorktree: requestMoveToWorktree,
      chooseHandoff: { menuState.isChoosingHandoffMode = true },
      refresh: refresh,
      perform: perform,
      requestClose: requestClose,
      informationControls: { informationControls },
      lifecycleButtons: { lifecycleButtons }
    )
    .disabled(!canUseMenu || menuState.worktreeMover.isMoving)
    .accessibilityLabel(ThreadLifecycleStrings.actions)
    .accessibilityIdentifier("native-e2e.thread.actions")
  }
}

/// Container-level presentation host for `ThreadDetailActionMenu` sheets,
/// confirmation dialogs, alerts, and `.navigationDestination`.
struct ThreadDetailActionMenuPresentation: ViewModifier {
  @Bindable var session: AppSession
  @Bindable var menuState: ThreadDetailActionMenuHostState
  let owningConnectionID: ClientConnectionID?
  let thread: RemoteThread?
  let project: RemoteProject?
  let handoffItems: [RichRuntimeItem]
  let terminalScrollback: String?
  let externalHandoffRequest: Binding<ThreadProviderHandoffRequest?>?
  let refresh: () -> Void
  let onThreadRemoved: () -> Void

  func body(content: Content) -> some View {
    content
      .sheet(item: $menuState.relaunchIntent) { intent in
        ThreadRelaunchSheet(
          intent: Binding(
            get: { menuState.relaunchIntent ?? intent },
            set: { menuState.relaunchIntent = $0 }
          ),
          isBusy: menuState.lifecycle.isBusy,
          submit: { submitRelaunch(intent: intent, prompt: $0) }
        )
      }
      .sheet(item: $menuState.worktreeComposeIntent) { intent in
        ThreadWorktreeComposeSheet(
          session: session,
          projectID: intent.projectID,
          worktreePath: intent.worktreePath,
          worktreeBranch: intent.worktreeBranch
        ) { threadID in
          menuState.worktreeComposeIntent = nil
          menuState.openedThreadID = threadID
        }
      }
      .sheet(
        item: $menuState.repositoryMoveIntent,
        onDismiss: {
          menuState.repositoryMoveNotice = menuState.repositoryMoveResult
          menuState.repositoryMoveResult = nil
        }
      ) { mode in
        if let thread, let project {
          RepositoryMoveSheet(session: session, thread: thread, project: project, mode: mode) {
            menuState.repositoryMoveResult = $0
          }
        }
      }
      .repositoryMoveNotice($menuState.repositoryMoveNotice)
      .sheet(item: $menuState.handoffIntent) { intent in
        if let thread, let project, intent.owns(ownedTarget), let target = handoffTarget {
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
          get: { menuState.openedThreadID != nil },
          set: { if !$0 { menuState.openedThreadID = nil } }
        )
      ) {
        if let openedThreadID = menuState.openedThreadID {
          RichChatThreadView(
            session: session,
            threadID: openedThreadID,
            title: HomeStrings.newThread
          )
        }
      }
      .threadRenameSheet(intent: $menuState.renameIntent) {
        submitRename()
      }
      .threadLifecycleDestructiveConfirmation(controller: menuState.lifecycle) { intent in
        Task { await menuState.lifecycle.confirmDestructiveIntent(intent) }
      }
      .confirmationDialog(
        RichChatStrings.continueInProvider,
        isPresented: $menuState.isChoosingHandoffMode,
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
          get: { menuState.worktreeMoveIntent != nil },
          set: { if !$0 { menuState.worktreeMoveIntent = nil } }
        ),
        titleVisibility: .visible,
        presenting: menuState.worktreeMoveIntent
      ) { mode in
        Button(ThreadLifecycleStrings.moveToWorktreeConfirm) {
          confirmMoveToWorktree(mode)
        }
        Button(ThreadLifecycleStrings.cancel, role: .cancel) {
          menuState.worktreeMoveIntent = nil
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
      .onChange(of: menuState.lifecycle.lastOutcome) { _, outcome in
        consume(outcome)
      }
      .onChange(of: externalHandoffRequest?.wrappedValue, initial: true) { _, request in
        guard let request, let thread else { return }
        externalHandoffRequest?.wrappedValue = nil
        guard request.target == ownedTarget,
          request.owner == RichChatSessionActionOwner(thread: thread), canOperateLifecycle,
          handoffTarget != nil, !menuState.lifecycle.isBusy, !menuState.worktreeMover.isMoving
        else { return }
        menuState.isChoosingHandoffMode = true
      }
      .onChange(of: ownedTarget) { _, target in
        if menuState.handoffIntent?.owns(target) == false { menuState.handoffIntent = nil }
      }
      .onDisappear { menuState.lifecycle.deactivate() }
  }
}
