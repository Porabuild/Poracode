import SwiftUI

struct ProjectWorkspaceView: View {
  @Environment(\.dismiss) var dismiss
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.poracodeEmbeddedInInspector) private var embeddedInInspector
  let context: ProjectWorkspaceContext?
  @Bindable var fileController: ProjectFileWorkspaceController
  @Bindable var gitController: ProjectGitReadController
  let gitOperationsContext: ProjectWorkspaceContext?
  @Bindable var gitOperationsController: GitOperationsController
  let gitHubOperationsContext: GitHubControllerContext?
  let gitHubOperationsControllers: GitHubOperationsControllerSuite
  let reviewDestination: ProjectReviewDetailsView?
  let enqueueReviewComment: ((RichPromptSegment) -> Void)?
  let generatePullRequestSummary:
    @MainActor (_ branch: String, _ baseBranch: String, _ lease: GitHubProjectLease) async throws
      -> AdvancedGeneratedPrSummary
  let showsModePicker: Bool
  let externalMode: Binding<ProjectWorkspaceMode>?
  let closeFromKeyboard: (() -> Void)?
  let linkedFile: ProjectWorkspaceFileTarget?
  let linkedSocketOnline: Bool?
  /// Set for a thread or project with several repositories.
  let repositoryReview: RepositoryReviewModel?
  let restoreRepositoryBranch: @MainActor (String) async throws -> Void

  @State var repositoryGitUnit: RepositoryReviewUnit?
  @State var mode: ProjectWorkspaceMode
  @State var selectedFile: ProjectWorkspaceEntry?
  @State var selectedLine: Int?
  @State var selectedChange: ProjectGitFileChange?
  @State var preferredCompactColumn = NavigationSplitViewColumn.sidebar
  @State var currentDirectory = ""
  @State var editor = ProjectWorkspaceEditorState()
  @State var pendingAction: ProjectWorkspacePendingAction?
  @State var presentedAlert: ProjectWorkspaceAlert?
  @State var activeLease: ProjectWorkspaceLease?
  @State var linkedEditorLease: ProjectWorkspaceLease?
  @State var linkedNeedsRefresh = false
  @State var linkedSaveInFlight: ProjectWorkspaceEditorState.Save?
  @State private var isFileSearchPresented = false
  @State private var hasVerticalBar = false
  @State private var fileQuery = ""
  @State private var requestedCreationType: AdvancedProjectEntryType?
  @State var gitDestination: ProjectGitDestination?
  @State private var pullRequestCreation = ProjectGitPullRequestCreation()

  init(
    context: ProjectWorkspaceContext?,
    fileController: ProjectFileWorkspaceController,
    gitController: ProjectGitReadController,
    gitOperationsContext: ProjectWorkspaceContext?,
    gitOperationsController: GitOperationsController,
    gitHubOperationsContext: GitHubControllerContext?,
    gitHubOperationsControllers: GitHubOperationsControllerSuite,
    reviewDestination: ProjectReviewDetailsView?,
    enqueueReviewComment: ((RichPromptSegment) -> Void)? = nil,
    generatePullRequestSummary:
      @escaping @MainActor (
        _ branch: String, _ baseBranch: String, _ lease: GitHubProjectLease
      ) async throws -> AdvancedGeneratedPrSummary,
    initialMode: ProjectWorkspaceMode = .files,
    initialFile: ProjectWorkspaceFileTarget? = nil,
    linkedSocketOnline: Bool? = nil,
    showsModePicker: Bool = true,
    externalMode: Binding<ProjectWorkspaceMode>? = nil,
    closeFromKeyboard: (() -> Void)? = nil,
    repositoryReview: RepositoryReviewModel? = nil,
    restoreRepositoryBranch: @escaping @MainActor (String) async throws -> Void = { _ in }
  ) {
    self.context = context
    self.fileController = fileController
    self.gitController = gitController
    self.gitOperationsContext = gitOperationsContext
    self.gitOperationsController = gitOperationsController
    self.gitHubOperationsContext = gitHubOperationsContext
    self.gitHubOperationsControllers = gitHubOperationsControllers
    self.reviewDestination = reviewDestination
    self.enqueueReviewComment = enqueueReviewComment
    self.generatePullRequestSummary = generatePullRequestSummary
    self.showsModePicker = showsModePicker
    self.externalMode = externalMode
    self.closeFromKeyboard = closeFromKeyboard
    self.repositoryReview = repositoryReview
    self.restoreRepositoryBranch = restoreRepositoryBranch
    linkedFile = initialFile
    self.linkedSocketOnline = linkedSocketOnline
    _mode = State(initialValue: externalMode?.wrappedValue ?? initialMode)
  }

  var showsLinkedFile: Bool { linkedFile != nil }

  var body: some View {
    workspacePage
      .toolbar(!showsLinkedFile && usesSidebarControls ? .hidden : .automatic, for: .navigationBar)
      .toolbar {
        if showsLinkedFile {
          ToolbarItem(placement: .cancellationAction) {
            PoracodeToolbarIconButton(
              title: AdvancedOperationsStrings.close,
              systemImage: "xmark",
              color: .primary
            ) { request(.closeWorkspace) }
              .accessibilityIdentifier("native-e2e.source-file.close")
          }
        }
      }
      .poracodeObserveVerticalBar($hasVerticalBar, isEnabled: !embeddedInInspector)
      .task(id: ProjectWorkspaceActivationID(context, linkedSocketOnline: linkedSocketOnline)) {
        await activateAndLoad()
      }
      .onChange(of: externalMode?.wrappedValue) { _, updated in
        if let updated, updated != mode {
          request(.mode(updated))
        }
      }
      .onChange(of: gitOperationsController.state.completedMutationCount) { _, completed in
        guard completed > 0 else { return }
        Task { await refreshGitAfterMutation() }
      }
      .alert(
        presentedAlert?.title ?? "",
        isPresented: Binding(
          get: { presentedAlert != nil },
          set: { if !$0 { presentedAlert = nil } }
        ),
        presenting: presentedAlert
      ) { alert in
        switch alert {
        case .discardChanges:
          Button(ProjectWorkspaceStrings.discard, role: .destructive) {
            confirmPendingWorkspaceAction()
          }
          Button(AdvancedOperationsStrings.cancel, role: .cancel) {
            pendingAction = nil
            externalMode?.wrappedValue = mode
          }
        case .reloadAfterSave:
          Button(ProjectWorkspaceStrings.reload) {
            Task { await reloadSelectedFile() }
          }
          Button(ProjectWorkspaceStrings.keepEditing, role: .cancel) {}
        }
      } message: { alert in
        Text(alert.message(path: editor.path ?? selectedFile?.path ?? ""))
      }
      .sheet(item: $gitDestination) { destination in
        ProjectGitDestinationSheet(
          destination: destination,
          context: gitOperationsContext,
          operationsController: gitOperationsController,
          gitHubContext: gitHubOperationsContext,
          gitHubControllers: gitHubOperationsControllers,
          reviewDestination: reviewDestination,
          creation: pullRequestCreation,
          refreshGit: refreshGitAfterMutation
        )
      }
      .confirmationDialog(
        GitOperationsStrings.destructiveTitle,
        isPresented: gitConfirmationPresented,
        titleVisibility: .visible
      ) {
        Button(GitOperationsStrings.confirm, role: .destructive) {
          Task { await gitOperationsController.confirmPendingMutation() }
        }
        Button(GitOperationsStrings.cancel, role: .cancel) {
          gitOperationsController.cancelPendingMutation()
        }
      } message: {
        Text(GitOperationsStrings.destructiveMessage)
      }
      .modifier(RepositoryReviewPresentation(review: repositoryReview, gitOperationsUnit: $repositoryGitUnit))
      .nativeCommands(identity: "workspace:\(mode)", actions: keyboardCloseActions)
  }

  @ViewBuilder
  private var workspacePage: some View {
    if showsLinkedFile {
      if selectedFile == nil, activeLease != nil {
        ProjectWorkspaceLoadingView()
      } else {
        detail(mode: .files)
      }
    } else {
      projectWorkspacePage
    }
  }

  private var hasBottomControls: Bool {
    !usesSidebarControls && (showsModePicker || (mode == .files && !usesSystemFileActions))
  }

  private var projectWorkspacePage: some View {
    let controls = workspaceControls
    return ProjectWorkspacePage(
      mode: $mode,
      preferredCompactColumn: $preferredCompactColumn,
      hasBottomControls: hasBottomControls
    ) {
      workspaceSidebar(mode: .files, controls: controls)
    } filesDetail: {
      detail(mode: .files)
    } gitSidebar: {
      workspaceSidebar(mode: .git, controls: controls)
    } gitDetail: {
      detail(mode: .git)
    } bottomControls: {
      if access.permitsRead { controls }
    } fileToolbar: {
      if usesSystemFileActions && access.permitsRead && mode == .files {
        controls.fileToolbar
      }
    }
  }

  private var keyboardCloseActions: [String: NativeCommandRegistry.Action] {
    guard closeFromKeyboard != nil else { return [:] }
    let close = NativeCommandRegistry.Action(
      enabled: fileController.fileWrite.loadState != .loading
    ) { _ in
      request(.closeWorkspace)
    }
    return mode == .files ? ["files.open": close, "files.toggle": close] : ["git.open": close]
  }

  // The software keyboard can cover the rail's lower group while the search field is active.
  private var usesSystemFileActions: Bool {
    !embeddedInInspector && hasVerticalBar && !isFileSearchPresented
  }

  private var usesSidebarControls: Bool {
    !embeddedInInspector && !hasVerticalBar && horizontalSizeClass == .regular
  }

  private var workspaceControls: ProjectWorkspaceBottomControls {
    ProjectWorkspaceBottomControls(
      canCreate: access.permitsWrite,
      mode: Binding(
        get: { mode },
        set: { requestMode($0) }
      ),
      isSearchPresented: $isFileSearchPresented,
      query: $fileQuery,
      requestedCreationType: $requestedCreationType,
      showsModePicker: showsModePicker,
      usesSystemFileActions: usesSystemFileActions
    )
  }

  private func workspaceSidebar(
    mode: ProjectWorkspaceMode,
    controls: ProjectWorkspaceBottomControls
  ) -> some View {
    ProjectWorkspaceSidebarPane(
      usesSidebarControls: usesSidebarControls,
      permitsRead: access.permitsRead,
      mode: mode,
      controls: controls,
      closeWorkspace: { request(.closeWorkspace) }
    ) {
      sidebar(mode: mode)
    }
  }

  var access: ProjectWorkspaceAccessState {
    .resolve(
      context: context,
      fileContext: fileController.context,
      gitContext: gitController.context
    )
  }

  @ViewBuilder
  private func sidebar(mode: ProjectWorkspaceMode) -> some View {
    if access.permitsRead {
      switch mode {
      case .files:
        ProjectFileBrowserView(
          controller: fileController,
          currentDirectory: currentDirectory,
          selectedEntry: selectedFile,
          canMutate: access.permitsWrite,
          query: $fileQuery,
          requestedCreationType: $requestedCreationType,
          onOpen: requestEntry,
          onOpenDirectory: requestDirectory,
          onRefresh: { await fileController.listTree(directoryPath: currentDirectory) },
          onEntryMutated: entryMutated
        )
      case .git where activeReview != nil:
        if let review = activeReview, let location = context?.lease.location {
          RepositoryReviewSidebar(
            review: review,
            workspaceLocation: location,
            openChange: { preferredCompactColumn = .detail },
            openInEditor: { request(.openEditor($0)) },
            openGitOperations: { repositoryGitUnit = $0 },
            restoreBranch: restoreRepositoryBranch
          )
        }
      case .git:
        ProjectGitSidebarView(
          controller: gitController,
          context: gitOperationsContext,
          operationsController: gitOperationsController,
          gitHubContext: gitHubOperationsContext,
          gitHubControllers: gitHubOperationsControllers,
          canOpenReview: reviewDestination != nil,
          onOpenDestination: { gitDestination = $0 },
          creation: pullRequestCreation,
          usesCompactLayout: horizontalSizeClass == .compact,
          showsBottomModeBar: hasBottomControls,
          selectedChange: selectedChange,
          onSelect: selectChange,
          onOpenInEditor: openChangeInEditor,
          onRefresh: { await gitController.loadStatus(detail: .full) },
          generatePullRequestSummary: generatePullRequestSummary
        )
      }
    } else {
      ProjectWorkspaceAccessView(state: access)
    }
  }

  @ViewBuilder
  private func detail(mode: ProjectWorkspaceMode) -> some View {
    if access.permitsRead {
      switch mode {
      case .files:
        ProjectFileDetailView(
          controller: fileController,
          editor: $editor,
          selectedEntry: selectedFile,
          selectedLine: selectedLine,
          showsEmptyTitle: !usesSidebarControls,
          access: access,
          onDiscard: { request(.discardOnly) },
          onSave: { Task { await saveSelectedFile() } },
          onReload: { Task { await retrySelectedRead() } }
        )
      case .git where activeReview != nil:
        if let review = activeReview, let location = context?.lease.location {
          RepositoryReviewDetail(
            review: review, workspaceLocation: location, enqueueReviewComment: enqueueReviewComment)
        }
      case .git:
        ProjectGitDetailView(
          controller: gitController,
          context: gitOperationsContext,
          operationsController: gitOperationsController,
          selectedChange: selectedChange,
          enqueueReviewComment: enqueueReviewComment,
          onReload: { Task { await reloadSelectedDiff() } }
        )
      }
    } else {
      ProjectWorkspaceAccessView(state: access)
    }
  }

  private var activeReview: RepositoryReviewModel? {
    repositoryReview?.isActive == true ? repositoryReview : nil
  }

  private var gitConfirmationPresented: Binding<Bool> {
    Binding(
      get: {
        gitDestination?.ownsGitConfirmation != true
          && gitOperationsController.state.pendingConfirmation != nil
      },
      set: {
        if !$0 && gitDestination?.ownsGitConfirmation != true {
          gitOperationsController.cancelPendingMutation()
        }
      }
    )
  }

  private func openChangeInEditor(_ change: ProjectGitFileChange) {
    request(.openEditor(ProjectWorkspaceFileTarget(path: change.path)))
  }
}
