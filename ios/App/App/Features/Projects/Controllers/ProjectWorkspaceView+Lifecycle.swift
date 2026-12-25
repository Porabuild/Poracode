import SwiftUI

extension ProjectWorkspaceView {
  func activateAndLoad() async {
    if let linkedFile {
      await activateLinkedFile(linkedFile)
      return
    }
    guard let context, context.isConsistent else {
      fileController.deactivate()
      gitController.deactivate()
      clearSelection()
      activeLease = nil
      return
    }

    if activeLease != context.lease {
      clearSelection()
      currentDirectory = ""
      activeLease = context.lease
    }
    fileController.activate(context)
    gitController.activate(context)

    guard context.session.gate(.sessionRead) == nil else { return }
    switch mode {
    case .files:
      await fileController.listTree(directoryPath: currentDirectory)
    case .git:
      await gitController.loadStatus(detail: .full)
    }
  }

  func requestMode(_ nextMode: ProjectWorkspaceMode) {
    guard nextMode != mode else { return }
    request(.mode(nextMode))
  }

  func requestEntry(_ entry: ProjectWorkspaceEntry) {
    if entry.path == selectedFile?.path && editor.isDirty {
      // Reopen the existing draft after dismissing the embedded editor sheet.
      preferredCompactColumn = .detail
    } else if entry.type == .directory {
      request(.directory(entry.path))
    } else {
      request(.file(entry))
    }
  }

  func requestDirectory(_ path: String) {
    request(.directory(path))
  }

  func request(_ action: ProjectWorkspacePendingAction) {
    if editor.isDirty {
      pendingAction = action
      presentedAlert = .discardChanges
    } else {
      Task { await perform(action) }
    }
  }

  func confirmPendingWorkspaceAction() {
    editor.discardChanges()
    guard let pendingAction else { return }
    self.pendingAction = nil
    Task { await perform(pendingAction) }
  }

  func perform(_ action: ProjectWorkspacePendingAction) async {
    switch action {
    case .mode(let nextMode):
      mode = nextMode
      externalMode?.wrappedValue = nextMode
      preferredCompactColumn = .sidebar
      if nextMode == .git {
        await gitController.loadStatus(detail: .full)
        await repositoryReview?.refresh()
      } else {
        await fileController.listTree(directoryPath: currentDirectory)
      }
    case .directory(let path):
      selectedFile = nil
      selectedLine = nil
      editor.clear()
      currentDirectory = path
      await fileController.listTree(directoryPath: path)
    case .file(let entry):
      selectedFile = entry
      selectedLine = nil
      preferredCompactColumn = .detail
      editor.beginLoading(path: entry.path)
      await fileController.readFile(path: entry.path)
      guard selectedFile?.path == entry.path else { return }
      installSelectedRead(path: entry.path)
    case .openEditor(let target):
      let path = target.path
      let entry = ProjectWorkspaceEntry(
        path: path,
        name: path.split(separator: "/").last.map(String.init) ?? path,
        type: .file
      )
      mode = .files
      externalMode?.wrappedValue = .files
      selectedFile = entry
      selectedLine = target.line
      preferredCompactColumn = .detail
      editor.beginLoading(path: path)
      await fileController.readFile(path: path)
      guard selectedFile?.path == path else { return }
      installSelectedRead(path: path)
    case .discardOnly:
      if editor.requiresReload { await reloadSelectedFile() }
    case .closeWorkspace:
      if let closeFromKeyboard { closeFromKeyboard() }
      else { dismiss() }
    }
  }

  func selectChange(_ change: ProjectGitFileChange) {
    selectedChange = change
    preferredCompactColumn = .detail
    Task {
      await gitController.loadDiff(filePath: change.path, staged: change.staged)
    }
  }

  func reloadSelectedDiff() async {
    guard let selectedChange else { return }
    await gitController.loadDiff(
      filePath: selectedChange.path,
      staged: selectedChange.staged
    )
  }

  func refreshGitAfterMutation() async {
    await gitController.loadStatus(detail: .full)
    guard let selectedChange else { return }
    guard let status = gitController.status.value,
      let refreshed = (status.staged + status.unstaged).first(where: {
        $0.path == selectedChange.path
      })
    else {
      self.selectedChange = nil
      return
    }
    self.selectedChange = refreshed
    await gitController.loadDiff(filePath: refreshed.path, staged: refreshed.staged)
  }

  func clearSelection() {
    gitDestination = nil
    selectedFile = nil
    selectedLine = nil
    selectedChange = nil
    repositoryReview?.selection = nil
    pendingAction = nil
    presentedAlert = nil
    editor.clear()
    preferredCompactColumn = .sidebar
  }
}

enum ProjectWorkspacePendingAction: Hashable {
  case mode(ProjectWorkspaceMode)
  case directory(String)
  case file(ProjectWorkspaceEntry)
  case openEditor(ProjectWorkspaceFileTarget)
  case discardOnly
  case closeWorkspace
}
