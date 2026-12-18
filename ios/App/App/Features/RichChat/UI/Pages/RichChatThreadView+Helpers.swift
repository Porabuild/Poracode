import SwiftUI

extension RichChatThreadView {
  func openPullRequestLink(_ link: GitHubPullRequestLink) -> Bool {
    guard GitHubPullRequestLinkPreference.isEnabled(),
      pullRequestDestination == nil,
      let connectionId = pageState.owningConnectionID,
      connectionId == session.selectedConnectionId,
      let match = link.match(
        projects: session.activeWorkspaceProjects,
        gitProjects: session.state.replay.gitState.projects,
        connectionId: connectionId,
        preferredProjectID: pageState.project?.id
      )
    else { return false }
    pullRequestDestination = match
    return true
  }

  func confirmClose() {
    isConfirmingClose = false
    guard pageState.canCloseThread else { return }
    Task { await suite.conversation.close() }
  }

  func closeAndDismiss() {
    pageState.draft.discard()
    closeThreadDetail?()
    dismiss()
  }

  func editPendingSteerInComposer(_ pending: RichPendingSteer) {
    pageState.insertIntoComposerDraft(pending.prompt)
    composerExpanded = true
    Task { await suite.conversation.clearPendingSteer() }
  }

  var hasNavigablePrompts: Bool {
    pageState.canDisplayHistory
      && !RichChatPromptIndexEntry.extract(from: suite.transcript.timeline?.visibleEntries ?? []).isEmpty
  }
}
