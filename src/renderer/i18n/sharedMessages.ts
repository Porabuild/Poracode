import { msg } from "@lingui/core/macro";
import type { MessageDescriptor } from "@lingui/core";
import { setMessageResolver, type MessageKey } from "@/shared/messages";
import { i18n } from "./i18n";

/**
 * Lingui descriptors mirroring the shared `messages` catalog in
 * `@/shared/messages`. That module stays macro-free so it can be imported by
 * the supervisor process too; the renderer installs these translations at
 * runtime via {@link setMessageResolver}. `{param}` placeholders are ICU
 * arguments resolved with the values passed to `msg()`.
 */
export const SHARED_MESSAGE_DESCRIPTORS: Record<MessageKey, MessageDescriptor> = {
  "thread.permission.persistentUnavailable": msg({
    message: "This request has no matching persistent approval. Choose Allow once.",
  }),
  "thread.execution.owned": msg({
    message:
      "Another client is running this thread. Stop that run before replacing the thread or sending more input.",
  }),
  "forge.commentNotEditable": msg({
    message: "Only your own comments on this pull request can be edited.",
  }),
  "forge.guideInvalid": msg({
    message:
      "The guide did not cover every changed file or contained an invalid excerpt. Rewrite the guide.",
  }),
  "forge.guideWriterUnsupported": msg({
    message: "Select a guide writer that supports an enforced read-only workspace.",
  }),
  "forge.commentChanged": msg({
    message: "This comment changed while you were editing it. Refresh before saving.",
  }),
  "forge.unsupported": msg({
    message:
      "This operation is not supported by the {forge} integration. Open the review on its source host.",
  }),
  "forge.credentials": msg({
    message: "Configure credentials scoped to this exact source host in the project's runtime.",
  }),
  "forge.accountMismatch": msg({
    message:
      "The source credential belongs to a different account. Select the correct account and retry.",
  }),
  "forge.hostMismatch": msg({
    message: "The selected source account does not match the project's remote.",
  }),
  "forge.hostInvalid": msg({ message: "Source host must be an HTTPS URL without credentials." }),
  "forge.noRemote": msg({ message: "This project has no supported source-host remote." }),
  "forge.remotesAmbiguous": msg({
    message: "Multiple source remotes are configured. Set the branch upstream before reviewing.",
  }),
  "forge.responseInvalid": msg({
    message:
      "The source host returned an invalid response. Update the integration or open the review on its source host.",
  }),
  "forge.headChanged": msg({
    message:
      "The pull request head changed or is unavailable. Refresh and review it before merging.",
  }),
  "forge.reviewHeadChanged": msg({
    message:
      "The pull request changed after these line comments were drafted. Refresh and check them before submitting.",
  }),
  "forge.reviewDraftPartial": msg({
    message:
      "Some line comments were posted, but the review did not finish. Refresh before submitting again.",
  }),
  "forge.labelUnknown": msg({
    message: "That label does not exist in this repository. Refresh the label list and try again.",
  }),
  "forge.reviewDraftExists": msg({
    message:
      "You have an unfinished review on the source host. Submit or discard it there before submitting this one.",
  }),
  "forge.commitNotInReview": msg({
    message:
      "That commit is not part of this pull request. Refresh and choose a commit from its history.",
  }),
  "forge.outsideApi": msg({ message: "The source host returned a link outside the selected API." }),
  "forge.http": msg({ message: "Source host {host} returned HTTP {status}." }),
  "forge.pagination": msg({
    message: "Source host pagination did not complete. Narrow the review query.",
  }),
  "forge.diffUnavailable": msg({
    message:
      "The source host omitted this file's diff content. Open the review on its source host.",
  }),
  "forge.reviewPartial": msg({
    message:
      "The review was submitted, but its comment failed. Refresh before posting the comment separately.",
  }),
  "forge.draftPartial": msg({
    message:
      "Pull request #{number} was created, but marking it as draft failed. Refresh before changing its state.",
  }),
  "forge.mergeFailed": msg({
    message: "The source host rejected the merge. Refresh the pull request before retrying.",
  }),
  "forge.commandFailed": msg({
    message: "Source control command {command} failed. Check its installation and host login.",
  }),
  "forge.configUnreadable": msg({ message: "Source host login configuration could not be read." }),
  "forge.wslUnavailable": msg({ message: "WSL bridge unavailable for source control." }),
  "forge.bodyRequired": msg({ message: "A review or comment body is required." }),
  "forge.autoMergeUnavailable": msg({
    message: "This source host does not support safe automatic merge.",
  }),
  "forge.watchChanged": msg({
    message: "The watched pull request changed. Review the watch before continuing.",
  }),
  "forge.autoFixUnavailable": msg({ message: "Automation requires a branch in this repository." }),
  "forge.networkFailed": msg({
    message: "Source host request failed. Check its connection and login.",
  }),
  "forge.watchScopeMissing": msg({
    message:
      "This saved review watch has no source scope. Review the pull request and enable automation again.",
  }),
  "forge.watchScopeUnsupported": msg({
    message:
      "This review watch uses an unsupported source-scope version. Update the app before changing it.",
  }),
  "forge.watchScopeUnavailable": msg({
    message:
      "Scoped review watches are unavailable on this host. Update the host before enabling automation.",
  }),
  "forge.repositoryChanged": msg({
    message:
      "The selected repository no longer matches this project's source remote. Refresh before continuing.",
  }),

  "thread.forkSourceUnavailable": msg({ message: "The source conversation is unavailable." }),
  "thread.forkSourceActive": msg({
    message: "Wait for the source conversation to finish before forking.",
  }),
  "thread.forkBoundaryUnavailable": msg({ message: "Choose a completed turn to fork from." }),
  "thread.forkBoundaryActive": msg({ message: "The selected turn still contains active work." }),
  "thread.forkContextUnavailable": msg({
    message: "The fork's saved conversation is unavailable.",
  }),
  "thread.forkRevertUnavailable": msg({
    message: "Inherited history cannot be reverted in this fork.",
  }),
  "thread.transferNotChat": msg({ message: "Only chat threads can move to another machine." }),
  "thread.transferBusy": msg({
    message: "Wait for the agent to finish before moving this thread.",
  }),
  "thread.transferNoHistory": msg({ message: "This thread has no conversation to move yet." }),
  "thread.transferUnsupportedLocation": msg({
    message: "Threads in WSL projects can't move to another machine yet.",
  }),
  "thread.transferNoCommits": msg({ message: "Commit at least once before moving this thread." }),
  "thread.transferTargetNotGit": msg({ message: "The selected project isn't a Git repository." }),
  "thread.transferHistoryMissing": msg({
    message:
      "The selected project is missing commits this thread needs. Fetch its latest changes and try again.",
  }),
  "thread.transferTooLarge": msg({
    message: "The changes are too large to move ({size}). Commit or ignore large files first.",
  }),
  "thread.transferBranchUnavailable": msg({
    message: "No free branch name is left for {branch}.",
  }),
  "thread.transferBranchInvalid": msg({
    message: "The thread's branch name can't be used on this machine.",
  }),
  "thread.transferExpired": msg({ message: "The move expired. Start it again." }),
  "thread.transferPackageInvalid": msg({
    message: "The moved thread could not be read. Start the move again.",
  }),
  "thread.transferLimit": msg({ message: "Too many moves are in progress. Try again shortly." }),
  "thread.transferProjectUnavailable": msg({ message: "The selected project is unavailable." }),
  "agent.updateQueueTimeout": msg({
    message: "The update waited too long for another installation. Try again.",
  }),
  "provider.signInDataUnavailable": msg({
    message: "The provider's sign-in data could not be read. Try again or update Poracode.",
  }),
  "provider.unavailable": msg({
    message: "The provider is unavailable. Install or update it in provider settings.",
  }),
  "provider.credentialRequired": msg({ message: "Choose a saved credential to sign out." }),
  "provider.credentialsBusy": msg({
    message: "Another Poracode process is updating these credentials. Wait and try again.",
  }),
  "provider.previousSessionCredential": msg({
    message: "Previous sessions; sign in again for new threads.",
  }),
  "provider.versionUnsupported": msg({
    message: "The installed provider version is unsupported. Update it in provider settings.",
  }),
  "modelSelection.lead": msg({ message: "Lead" }),
  "modelSelection.sidekick": msg({ message: "Sidekick" }),
  "modelSelection.unsupportedOptions": msg({
    message:
      "This agent does not support the selected model options. Choose different options and try again.",
  }),
  "modelSelection.unsupportedStoredData": msg({
    message:
      "These model settings contain unsupported selection data. Update the app before changing them.",
  }),
  "automation.heartbeat.archived": msg({
    message: "The heartbeat conversation is archived.",
  }),
  "automation.heartbeat.busy": msg({
    message: "The heartbeat conversation is currently busy.",
  }),
  "automation.heartbeat.cannotResume": msg({
    message: "The heartbeat conversation cannot be resumed.",
  }),
  "automation.heartbeat.differentAgent": msg({
    message: "The heartbeat conversation uses a different agent.",
  }),
  "automation.heartbeat.differentProject": msg({
    message: "The heartbeat conversation belongs to a different project.",
  }),
  "automation.heartbeat.missing": msg({
    message: "The heartbeat conversation no longer exists.",
  }),
  "automation.heartbeat.nativeChatRequired": msg({
    message: "Heartbeat automations require a native chat conversation.",
  }),
  "automation.heartbeat.unavailable": msg({ message: "Heartbeat execution is unavailable." }),
  "automation.retry.cancelled": msg({ message: "Scheduled retry was cancelled." }),
  "automation.retry.taskDeleted": msg({ message: "Scheduled task was deleted before retrying." }),
  "automation.run.approvalRequired": msg({
    message: "The automation needs approval before it can continue.",
  }),
  "automation.run.completionFailed": msg({
    message: "Completion evaluation failed: {detail}",
  }),
  "automation.run.completionUnavailable": msg({
    message: "Completion evaluation is unavailable.",
  }),
  "automation.run.exited": msg({
    message: "The automation conversation exited before the turn completed.",
  }),
  "automation.run.failed": msg({ message: "The scheduled automation failed." }),
  "automation.run.projectMissing": msg({ message: "Project no longer exists." }),
  "automation.run.replyRequired": msg({
    message: "The automation needs a reply before it can continue.",
  }),
  "automation.run.targetInUse": msg({
    message: "Another automation is already using this conversation.",
  }),
  "automation.run.timeLimit": msg({ message: "The automation exceeded its time limit." }),
  "schedule.executionStale": msg({
    message:
      "This scheduled task changed or was removed before it could run. Review the schedule and try again.",
  }),
  "thread.projectLaunchStale": msg({
    message:
      "The project moved or was removed before the thread could launch. Review the project and try again.",
  }),
  "thread.alreadyExists": msg({ message: "Thread already exists." }),
  "prWatch.retirementUnconfirmed": msg({
    message:
      'Could not confirm that the Auto Fix thread "{id}" was stopped. Poracode keeps it recorded and will retry stopping it.',
  }),
  "settings.dataNotPrepared": msg({
    message:
      "The app's data is not ready for these settings. Restart or update the app and try again.",
  }),
  "profile.executionUnavailable": msg({
    message:
      "This profile cannot launch with its current login and configuration. Review the profile settings and try again.",
  }),
  "profile.dependencyUnavailable": msg({
    message:
      'Profile "{profile}" needs account owner "{dependency}". Reassign its account before changing or removing the owner.',
  }),
  "thread.configSelectionRejected": msg({
    message:
      "The session rejected the requested configuration. Review the selected settings and try again.",
  }),
  "thread.workspaceLaunchUnavailable": msg({
    message:
      "This thread cannot open with its approved folders. Update the host or review the folder permissions, then try again.",
  }),
  "thread.sessionActionFailed": msg({
    message: "The session action failed. Try again or reopen the session.",
  }),
  "thread.sessionActionUnavailable": msg({
    message: "Session actions are unavailable for this thread.",
  }),
  "thread.backgroundTaskStopUnconfirmed": msg({
    message: "The task has not confirmed that it stopped. Try again.",
  }),
  "thread.backgroundTaskReportMissing": msg({
    message: "The task ended without a completion report.",
  }),
  "voice.unavailable": msg({ message: "Live voice is unavailable for this thread." }),
  "voice.alreadyConnected": msg({ message: "A voice conversation is already active." }),
  "voice.subscriptionRequired": msg({
    message: "Live voice requires a subscription sign-in for this provider.",
  }),
  "voice.connectionTimeout": msg({ message: "The voice connection timed out. Try again." }),
  "voice.connectionFailed": msg({ message: "The voice connection failed. Try again." }),
  "voice.cancelled": msg({ message: "The voice connection was cancelled." }),
  "supervisor.sendTerminalInput": msg({ message: "Send terminal input" }),
  "startup.failure.title": msg({ message: "Poracode could not start" }),
  "startup.failure.body": msg({
    message:
      "Poracode failed to start:\n\n{detail}\n\nRetry (for example, once the other owner has finished starting) or quit.",
  }),
  "startup.failure.retry": msg({ message: "Retry" }),
  "startup.failure.quit": msg({ message: "Quit" }),
  "supervisor.followUpQueue.guiOnly": msg({
    message: "Queued follow-ups are only supported for chat threads.",
  }),
  "supervisor.followUpQueue.sessionUnavailable": msg({
    message: "The thread session is not available for queued follow-ups.",
  }),
  "supervisor.followUpQueue.unsupported": msg({
    message: "This thread does not support queued follow-ups.",
  }),
  "supervisor.followUpQueue.itemNotFound": msg({ message: "Queued follow-up not found: {id}." }),
  "supervisor.followUpQueue.itemChanged": msg({
    message: "This queued follow-up changed. Reopen it before saving.",
  }),
  "supervisor.followUpQueue.itemInFlight": msg({
    message: "This queued follow-up is already being sent.",
  }),
  "supervisor.steer.cleared": msg({ message: "Steer was cancelled before the message was sent." }),
  "supervisor.steer.replaced": msg({ message: "Steer was replaced by a newer message." }),
  "supervisor.steer.notAdmitted": msg({ message: "The replacement message could not be sent." }),
  "supervisor.steer.notReady": msg({ message: "This thread is not ready for Steer." }),
  "git.commandFailed": msg({ message: "Git {command} failed: {detail}" }),
  "github.accountUnavailable": msg({
    message: 'Couldn\'t access the GitHub account "{login}". Run "gh auth login" and try again.',
  }),
  "github.accountHostMismatch": msg({
    message:
      'The GitHub account "{login}" belongs to {host}, which does not match this project\'s GitHub remote.',
  }),
  "github.noAccountAccess": msg({
    message:
      'None of the signed-in GitHub accounts can access {repository}. Run "gh auth login" with an account that can, or check the remote.',
  }),
  "github.rateLimited": msg({ message: "GitHub's rate limit was reached. Try again later." }),
  "github.repositoryNotVisible": msg({
    message: "The current GitHub account can't access {repository}, or it doesn't exist.",
  }),
  "git.switch.dirtyWorktree": msg({
    message: "Cannot switch branches — commit or stash your changes first",
  }),
  "git.commit.failed": msg({ message: "Commit failed: {detail}" }),
  "git.commit.hookFailed": msg({ message: "Pre-commit hook failed" }),
  "git.hook.failed": msg({ message: "{hook} hook failed" }),
  "git.push.failed": msg({ message: "Push failed: {detail}" }),
  "git.sync.failed": msg({ message: "Sync failed: {detail}" }),
  "git.merge.failed": msg({ message: "Merge failed" }),
  "git.merge.conflicts": msg({ message: "Merge has conflicts" }),
  "git.merge.conflictsDetail": msg({ message: "Merge has conflicts:\n{files}" }),
  "git.merge.finishFailed": msg({ message: "Could not complete the merge" }),
  "git.merge.abortFailed": msg({ message: "Could not abort the merge: {detail}" }),
  "git.pull.failed": msg({ message: "Pull failed: {detail}" }),
  "git.pull.localChanges": msg({
    message: "Local changes need to be stashed before pulling from {branch}",
  }),
  "git.pull.reapplyConflicts": msg({ message: "Re-applying local changes has conflicts" }),
  "git.pull.stashPreserved": msg({
    message: "Pull did not complete. Your local changes remain in a Poracode stash.",
  }),
  "git.pull.reapplyAfterMerge": msg({
    message: "Your local changes were stashed and will be re-applied once the merge is resolved.",
  }),
  "git.pull.stashReapplied": msg({ message: "Your stashed local changes were re-applied." }),
  "git.worktree.noBranch": msg({
    message: "Cannot create a default worktree path without a branch name",
  }),
  "git.worktree.dirtySource": msg({
    message:
      "Branch '{branch}' has uncommitted changes in '{path}' — commit or stash them before merging",
  }),
  // NOTE: `lingui extract`'s PO writer mangles a translated `msgstr` that
  // leads with a placeholder immediately followed by a newline (`{original}\n…`),
  // dropping that leading segment on rewrite. The es/ru/uk `msgstr` for this key
  // is hand-maintained in the catalogs; if you re-run extract, re-apply it. The
  // `sharedMessages.test.ts` regression guard fails if it gets dropped.
  "git.worktree.cleanupFailed": msg({
    message: "{original}\nWorktree cleanup also failed: {cleanup}",
  }),
  "git.detachedHead": msg({ message: "detached HEAD" }),
  "experiment.diff.baseFullCommit": msg({
    message: "Experiment diff base must be a full commit hash",
  }),
  "experiment.candidate.changedDuringDiff": msg({
    message: "Experiment candidate changed while its diff was being captured",
  }),
  "experiment.candidate.statusFailed": msg({
    message: "Unable to read experiment candidate status",
  }),
  "experiment.candidate.tooManyUntracked": msg({
    message: "Experiment candidate has too many untracked files ({count}; maximum {maximum})",
  }),
  "experiment.candidate.diffTooLarge": msg({
    message: "Experiment candidate diff is too large to compare safely",
  }),
  "experiment.candidate.untrackedReadFailed": msg({
    message: "Unable to read untracked candidate file: {path}",
  }),
  "experiment.candidate.changedDuringStats": msg({
    message: "Experiment candidate changed while its stats were being captured",
  }),
  "experiment.candidate.commitResolveFailed": msg({
    message: "Unable to resolve the experiment candidate commit",
  }),
  "experiment.candidate.notDescendant": msg({
    message: "Experiment candidate no longer descends from its frozen base commit",
  }),
  "experiment.merge.branchTipsFailed": msg({
    message: "Unable to resolve branch tips for fast-forward merge",
  }),
  "experiment.merge.sourceBranchMismatch": msg({
    message: "Expected source worktree branch {expected}, but found {actual}",
  }),
  "experiment.merge.worktreeDirty": msg({
    message: "Worktree {path} has uncommitted changes",
  }),
  "experiment.merge.worktreeBranchMismatch": msg({
    message: "Expected worktree branch {expected}, but found {actual}",
  }),
  "experiment.merge.worktreeHeadMismatch": msg({
    message: "Expected worktree HEAD {expected}, but found {actual}",
  }),
  "experiment.merge.branchHeadMismatch": msg({
    message: "Expected branch {branch} at {expected}, but found {actual}",
  }),
  "experiment.worktree.ownerNeedsFrozenSource": msg({
    message: "A worktree owner requires a frozen branch source",
  }),
  "experiment.worktree.creationRollbackFailed": msg({
    message: "Failed to create owned worktree: {detail}. Rollback left branch {branch}: {rollback}",
  }),
  "experiment.worktree.expectedOwnerNeedsBranch": msg({
    message: "An expected worktree owner requires a branch",
  }),
  "experiment.worktree.metadataRollbackFailed": msg({
    message:
      "Failed to record owned branch metadata: {detail}. Rollback left branch {branch}: {rollback}",
  }),
  "experiment.worktree.sourceMetadataRollbackFailed": msg({
    message: "Failed to record frozen source metadata: {detail}. Rollback left {rollback}",
  }),
  "experiment.worktree.rollbackWorktree": msg({
    message: "worktree at {path}: {detail}",
  }),
  "experiment.worktree.rollbackBranch": msg({ message: "branch {branch}: {detail}" }),
  "experiment.worktree.frozenSourceNeedsCommit": msg({
    message: "A frozen worktree source requires a full commit hash",
  }),
  "experiment.worktree.frozenSourceNotLocal": msg({
    message: "Frozen worktree source is not a local branch: {branch}",
  }),
  "experiment.worktree.sourceMoved": msg({
    message: "Source branch {branch} moved before the worktree was created",
  }),
  "experiment.worktree.ownerMismatch": msg({
    message: "Expected worktree owner {expected}, but found {actual}",
  }),
  "experiment.worktree.noOwner": msg({ message: "none" }),
  "experiment.worktree.unavailable": msg({
    message: "The experiment candidate worktree is unavailable.",
  }),
  "experiment.judge.atLeastTwo": msg({
    message: "Experiment judge requires at least two candidates",
  }),
  "experiment.judge.invalidJson": msg({ message: "Experiment judge returned invalid JSON" }),
  "experiment.judge.invalidShape": msg({
    message: "Experiment judge returned an invalid response shape",
  }),
  "experiment.judge.winnerRange": msg({
    message: "Experiment judge winner must be between 1 and {candidateCount}",
  }),
  "experiment.judge.emptyRationale": msg({
    message: "Experiment judge returned an empty rationale",
  }),
  "experiment.judge.noChanges": msg({
    message: "The candidates have not made any changes yet.",
  }),
  "experiment.judge.noResponse": msg({
    message: "No chat response is available for experiment candidate {threadId}.",
  }),
  "experiment.judge.promptBlank": msg({ message: "Experiment prompt must not be blank" }),
  "experiment.judge.uniqueThreadIds": msg({
    message: "Experiment candidate thread ids must be unique",
  }),
  "experiment.judge.noDefaultModel": msg({
    message: "No default one-shot model configured for {provider}",
  }),
  "experiment.judge.oneShotUnsupported": msg({
    message: "{provider} does not support one-shot generation",
  }),
  "git.wsl.homeNotFound": msg({
    message: 'Unable to resolve home directory for WSL distro "{distro}"',
  }),
  "git.wsl.mkdirFailed": msg({ message: 'Unable to create WSL worktree directory "{path}"' }),
  "git.pr.createFailed": msg({ message: "Failed to create pull request: {detail}" }),
  "git.pr.mergeFailed": msg({ message: "Failed to merge pull request: {detail}" }),
  "git.pr.closeFailed": msg({ message: "Failed to close pull request: {detail}" }),
  "git.generateMessage.failed": msg({ message: "Could not generate commit message: {detail}" }),
  "supervisor.restarted": msg({ message: "Background process restarted" }),
  "supervisor.exited": msg({ message: "Background process exited unexpectedly" }),
  "supervisor.notRunning": msg({ message: "Background process is not running" }),
  "supervisor.proposedPlan": msg({ message: "Proposed plan" }),
  "runtime.delegatedAgentInterrupted": msg({
    message: "Interrupted: agent session ended before completion.",
  }),
  "supervisor.handoffTranscriptUnavailable": msg({
    message:
      "This thread switched provider without transferring context: {agent} started without Poracode's read_thread tool, so it cannot read the earlier conversation. Re-enable the app-controls MCP tool, or summarize what it needs.",
  }),
  "supervisor.forkTranscriptUnavailable": msg({
    message:
      "This thread was forked without transferring context: {agent} started without Poracode's read_thread tool, so it cannot read the original conversation. Re-enable the app-controls MCP tool, or summarize what it needs.",
  }),
  "opencode.retryFallback": msg({
    message: "OpenCode request failed, retrying...",
  }),
  "codex.compactUnavailableDuringTurn": msg({
    message:
      "Codex can't compact the conversation while a turn is running. Send /compact again once it finishes.",
  }),
  "codex.compactFailed": msg({
    message: "Codex could not compact the conversation: {detail}",
  }),
  "codex.modelRerouted": msg({
    message: "Model rerouted from {fromModel} to {toModel}.",
  }),
  "grok.runtimeUnavailable": msg({
    message: "The selected Grok Build runtime is unavailable.",
  }),
  "cursor.apiKeyRequired": msg({
    message:
      "The Grok Build SDK requires an API key. Configure it in Poracode or set CURSOR_API_KEY.",
  }),
  "supervisor.sdkProfileKeyRequired": msg({
    message: "The selected SDK profile requires {variable}.",
  }),
  "supervisor.mcpUnsupportedByVersion": msg({
    message:
      "This {agent} version cannot use MCP servers, so this chat started without them: {servers}.",
  }),
  "cursor.retiredSession": msg({
    message:
      "This conversation uses the retired Cursor CLI or ACP runtime and cannot be resumed. Its history is still available.",
  }),
  "cursor.terminalUnavailable": msg({
    message: "Grok Build SDK only supports Chat. Use Grok Build CLI for new terminal threads.",
  }),
  "cursor.summarizeUnavailableDuringTurn": msg({
    message:
      "Grok Build SDK can't summarize the conversation while a turn is running. Send /summarize again once it finishes.",
  }),
  "cursor.compactFailed": msg({
    message: "Grok Build SDK couldn't summarize the conversation, so it was left unchanged.",
  }),
  "cursor.compactFallback": msg({
    message:
      "Grok Build SDK couldn't write a summary, so it saved a trimmed copy of the conversation instead.",
  }),
  "acp.authenticationUnverified": msg({
    message:
      "{agent} reported authentication success, but Poracode could not verify it. Configure {agent} directly, then try again.",
  }),
  "acp.taskNotification.task": msg({ message: "Task {id}" }),
  "codex.sessionInUse": msg({
    message:
      "This Codex session is open in another Codex app (Codex Desktop or the CLI). Close it there and try again.",
  }),
  "sessionImport.unsupported": msg({
    message: "This agent does not support importing sessions.",
  }),
  "sessionImport.unknownTranscript": msg({
    message: "This transcript is not in the agent's session store.",
  }),
  "sessionImport.inProgress": msg({
    message: "This session is already being imported.",
  }),
  "sessionImport.changedOnDisk": msg({
    message: "This session changed on disk. Refresh the list and try again.",
  }),
  "gemini.emptyResponse": msg({
    message:
      "Gemini ended the turn without returning a response. Check authentication or quota and try again.",
  }),
  "gemini.authFailed": msg({
    message: "Gemini authentication failed. Sign in again or verify your API key in settings.",
  }),
  "gemini.quotaExceeded": msg({
    message: "Gemini quota or rate limit was exceeded. Wait and try again, or switch models.",
  }),
  "gemini.responseBlocked": msg({
    message: "Gemini did not return a response because the output was filtered or blocked.",
  }),
  "kimi.credentialsLocked": msg({
    message:
      "Kimi Code could not update its credentials because another process is using the credential file. Close other Poracode or Kimi Code processes, then retry.",
  }),
  "kimi.emptyResponse": msg({
    message:
      "Kimi Code ended the turn without returning a response. Restart the thread and try again.",
  }),
  "update.error": msg({ message: "Update error: {detail}" }),
  "update.serviceUnavailable": msg({
    message: "The update service is temporarily unavailable.",
  }),
  "update.operationFailed": msg({ message: "The update operation failed." }),
  "update.devUnavailable": msg({
    message: "Update checks are not available in development mode.",
  }),
  "remote.helper.invalidResponse": msg({
    message: "Poracode Helper returned an invalid response.",
  }),
  "remote.helper.wrongHost": msg({
    message: "The SSH tunnel reached an incompatible Poracode server.",
  }),
  "remote.helper.probeFailed": msg({
    message: "Poracode Helper is not ready yet (HTTP {status}).",
  }),
  "remote.helper.timeout": msg({
    message: "Timed out waiting for Poracode Helper.",
  }),
  "remote.helper.startFailed": msg({
    message:
      "Poracode Helper failed to start. Check that Node 24.10 or newer and npm are installed on the remote machine.",
  }),
  "remote.helper.ownerUnverified": msg({
    message:
      "The remote host has a Poracode Helper this client cannot verify. Stop the remote helper, then reconnect.",
  }),
  "remote.helper.ownerUnresponsive": msg({
    message:
      "A Poracode Helper owns this connection but is not responding. Stop the remote helper, then reconnect.",
  }),
  "remote.helper.ownerIncompatible": msg({
    message:
      "The remote host runs an incompatible Poracode Helper ({version}). Stop the remote helper, then reconnect to install this app's version.",
  }),
  "remote.helper.ownerConflict": msg({
    message:
      "Another Poracode owner already holds this connection's data root. Stop it on the remote host, then reconnect.",
  }),
  "remote.helper.busy": msg({
    message: "Another Poracode client is preparing this connection. Try again in a moment.",
  }),
  "remote.helper.drainTimeout": msg({
    message:
      "The remote helper did not stop within its shutdown window and was left running. Stop it on the remote host, then try again.",
  }),
  "ssh.runtimeManifest.invalid": msg({
    message: "Poracode SSH runtime manifest is missing or invalid: {path}",
  }),
  "remote.project.invalidName": msg({ message: "Enter a valid project name." }),
  "remote.project.invalidPath": msg({ message: "Enter a valid absolute project path." }),
  "remote.project.invalidCloneUrl": msg({
    message: "Enter a safe repository URL using HTTPS, HTTP, SSH, Git, FTP, FTPS, or scp syntax.",
  }),
  "remote.project.directoryFailed": msg({
    message: "Could not create the project folder.",
  }),
  "remote.project.notFound": msg({ message: "Project not found." }),
  "project.locationConflict": msg({ message: "This folder is already registered as a project." }),
  "remote.project.runningThreads": msg({
    message: "Stop the project's running threads before changing its folder.",
  }),
  "remote.project.experimentsOwned": msg({
    message: "Remove the project's experiments before removing the project.",
  }),
  "remote.worktree.threadsChanged": msg({
    message: "The threads linked to this worktree changed. Refresh and try again.",
  }),
  "remote.session.expired": msg({
    message: "Pairing expired — pair again to reconnect.",
  }),
  "remote.server.unreachable": msg({
    message: "Can't reach the remote server. Check that it is online, then reconnect it.",
  }),
  "remote.server.busy": msg({
    message: "Too many remote requests are in progress. Try again in a moment.",
  }),
  "thread.compact.noop": msg({
    message: "Nothing to compact yet — the conversation is still small.",
  }),
  "thread.goal.none": msg({ message: "No active goal in this session." }),
  "thread.goal.invalidState": msg({ message: "The goal can't do that in its current state." }),
  "thread.goal.editUsage": msg({ message: "Usage: /goal edit <objective>" }),
  "thread.goal.unsupported": msg({
    message:
      "This version of Muse Code does not support session goals. Update Muse Code and try again.",
  }),
  "desktop.promotion.progress.title": msg({ message: "Poracode" }),
  "desktop.promotion.progress.body": msg({
    message: "Promoting this profile into the owned data root…",
  }),
};

/**
 * Install the renderer's locale-aware resolver for `@/shared/messages`. Imported
 * for its side effect by the i18n runtime, so it is active as soon as i18n
 * loads (including in tests, which import the runtime via `testSetup`).
 */
setMessageResolver((key, params) => {
  const descriptor = SHARED_MESSAGE_DESCRIPTORS[key];
  // The catalog keys messages by their source text, so the descriptor's id
  // (or message) is the lookup key; `i18n._` interpolates the `{param}` values.
  return i18n._(descriptor.id ?? descriptor.message ?? key, params);
});
