/**
 * Centralized user-facing message catalog.
 *
 * Every string shown to the user (toasts, dialogs, inline errors) should come
 * from here so we have a single source of truth that is easy to translate later.
 *
 * Templates use `{param}` placeholders, resolved at call time by `msg()`.
 */

const messages = {
  "thread.permission.persistentUnavailable":
    "This request has no matching persistent approval. Choose Allow once.",
  "thread.execution.owned":
    "Another client is running this thread. Stop that run before replacing the thread or sending more input.",
  "forge.commentNotEditable": "Only your own comments on this pull request can be edited.",
  "forge.commentChanged": "This comment changed while you were editing it. Refresh before saving.",
  "forge.guideInvalid":
    "The guide did not cover every changed file or contained an invalid excerpt. Rewrite the guide.",
  "forge.guideWriterUnsupported":
    "Select a guide writer that supports an enforced read-only workspace.",
  "forge.unsupported":
    "This operation is not supported by the {forge} integration. Open the review on its source host.",
  "forge.credentials":
    "Configure credentials scoped to this exact source host in the project's runtime.",
  "forge.accountMismatch":
    "The source credential belongs to a different account. Select the correct account and retry.",
  "forge.hostMismatch": "The selected source account does not match the project's remote.",
  "forge.hostInvalid": "Source host must be an HTTPS URL without credentials.",
  "forge.noRemote": "This project has no supported source-host remote.",
  "forge.remotesAmbiguous":
    "Multiple source remotes are configured. Set the branch upstream before reviewing.",
  "forge.responseInvalid":
    "The source host returned an invalid response. Update the integration or open the review on its source host.",
  "forge.headChanged":
    "The pull request head changed or is unavailable. Refresh and review it before merging.",
  "forge.reviewHeadChanged":
    "The pull request changed after these line comments were drafted. Refresh and check them before submitting.",
  "forge.reviewDraftPartial":
    "Some line comments were posted, but the review did not finish. Refresh before submitting again.",
  "forge.labelUnknown":
    "That label does not exist in this repository. Refresh the label list and try again.",
  "forge.reviewDraftExists":
    "You have an unfinished review on the source host. Submit or discard it there before submitting this one.",
  "forge.commitNotInReview":
    "That commit is not part of this pull request. Refresh and choose a commit from its history.",
  "forge.outsideApi": "The source host returned a link outside the selected API.",
  "forge.http": "Source host {host} returned HTTP {status}.",
  "forge.pagination": "Source host pagination did not complete. Narrow the review query.",
  "forge.diffUnavailable":
    "The source host omitted this file's diff content. Open the review on its source host.",
  "forge.reviewPartial":
    "The review was submitted, but its comment failed. Refresh before posting the comment separately.",
  "forge.draftPartial":
    "Pull request #{number} was created, but marking it as draft failed. Refresh before changing its state.",
  "forge.mergeFailed":
    "The source host rejected the merge. Refresh the pull request before retrying.",
  "forge.commandFailed":
    "Source control command {command} failed. Check its installation and host login.",
  "forge.configUnreadable": "Source host login configuration could not be read.",
  "forge.wslUnavailable": "WSL bridge unavailable for source control.",
  "forge.bodyRequired": "A review or comment body is required.",
  "forge.autoMergeUnavailable": "This source host does not support safe automatic merge.",
  "forge.watchChanged": "The watched pull request changed. Review the watch before continuing.",
  "forge.autoFixUnavailable": "Automation requires a branch in this repository.",
  "forge.networkFailed": "Source host request failed. Check its connection and login.",
  "forge.watchScopeMissing":
    "This saved review watch has no source scope. Review the pull request and enable automation again.",
  "forge.watchScopeUnsupported":
    "This review watch uses an unsupported source-scope version. Update the app before changing it.",
  "forge.watchScopeUnavailable":
    "Scoped review watches are unavailable on this host. Update the host before enabling automation.",
  "forge.repositoryChanged":
    "The selected repository no longer matches this project's source remote. Refresh before continuing.",

  "thread.forkSourceUnavailable": "The source conversation is unavailable.",
  "thread.forkSourceActive": "Wait for the source conversation to finish before forking.",
  "thread.forkBoundaryUnavailable": "Choose a completed turn to fork from.",
  "thread.forkBoundaryActive": "The selected turn still contains active work.",
  "thread.forkContextUnavailable": "The fork's saved conversation is unavailable.",
  "thread.forkRevertUnavailable": "Inherited history cannot be reverted in this fork.",
  "thread.transferNotChat": "Only chat threads can move to another machine.",
  "thread.transferBusy": "Wait for the agent to finish before moving this thread.",
  "thread.transferNoHistory": "This thread has no conversation to move yet.",
  "thread.transferUnsupportedLocation":
    "Threads in WSL projects can't move to another machine yet.",
  "thread.transferNoCommits": "Commit at least once before moving this thread.",
  "thread.transferTargetNotGit": "The selected project isn't a Git repository.",
  "thread.transferHistoryMissing":
    "The selected project is missing commits this thread needs. Fetch its latest changes and try again.",
  "thread.transferTooLarge":
    "The changes are too large to move ({size}). Commit or ignore large files first.",
  "thread.transferBranchUnavailable": "No free branch name is left for {branch}.",
  "thread.transferBranchInvalid": "The thread's branch name can't be used on this machine.",
  "thread.transferExpired": "The move expired. Start it again.",
  "thread.transferPackageInvalid": "The moved thread could not be read. Start the move again.",
  "thread.transferLimit": "Too many moves are in progress. Try again shortly.",
  "thread.transferProjectUnavailable": "The selected project is unavailable.",
  "agent.updateQueueTimeout": "The update waited too long for another installation. Try again.",
  "provider.signInDataUnavailable":
    "The provider's sign-in data could not be read. Try again or update Poracode.",
  "provider.unavailable": "The provider is unavailable. Install or update it in provider settings.",
  "provider.credentialRequired": "Choose a saved credential to sign out.",
  "provider.credentialsBusy":
    "Another Poracode process is updating these credentials. Wait and try again.",
  "provider.previousSessionCredential": "Previous sessions; sign in again for new threads.",
  "provider.versionUnsupported":
    "The installed provider version is unsupported. Update it in provider settings.",
  "profile.executionUnavailable":
    "This profile cannot launch with its current login and configuration. Review the profile settings and try again.",
  "profile.dependencyUnavailable":
    'Profile "{profile}" needs account owner "{dependency}". Reassign its account before changing or removing the owner.',
  "thread.configSelectionRejected":
    "The session rejected the requested configuration. Review the selected settings and try again.",
  "thread.workspaceLaunchUnavailable":
    "This thread cannot open with its approved folders. Update the host or review the folder permissions, then try again.",
  "thread.projectLaunchStale":
    "The project moved or was removed before the thread could launch. Review the project and try again.",
  "thread.alreadyExists": "Thread already exists.",
  "thread.sessionActionFailed": "The session action failed. Try again or reopen the session.",
  "thread.sessionActionUnavailable": "Session actions are unavailable for this thread.",
  "thread.backgroundTaskStopUnconfirmed": "The task has not confirmed that it stopped. Try again.",
  "thread.backgroundTaskReportMissing": "The task ended without a completion report.",
  "voice.unavailable": "Live voice is unavailable for this thread.",
  "voice.alreadyConnected": "A voice conversation is already active.",
  "voice.subscriptionRequired": "Live voice requires a subscription sign-in for this provider.",
  "voice.connectionTimeout": "The voice connection timed out. Try again.",
  "voice.connectionFailed": "The voice connection failed. Try again.",
  "voice.cancelled": "The voice connection was cancelled.",
  "supervisor.sendTerminalInput": "Send terminal input",
  // ── App startup ───────────────────────────────────────────
  "startup.failure.title": "Poracode could not start",
  "startup.failure.body":
    "Poracode failed to start:\n\n{detail}\n\nRetry (for example, once the other owner has finished starting) or quit.",
  "startup.failure.retry": "Retry",
  "startup.failure.quit": "Quit",
  // ── Git: general ──────────────────────────────────────────
  "git.commandFailed": "Git {command} failed: {detail}",
  "github.accountUnavailable":
    'Couldn\'t access the GitHub account "{login}". Run "gh auth login" and try again.',
  "github.accountHostMismatch":
    'The GitHub account "{login}" belongs to {host}, which does not match this project\'s GitHub remote.',
  "github.noAccountAccess":
    'None of the signed-in GitHub accounts can access {repository}. Run "gh auth login" with an account that can, or check the remote.',
  "github.rateLimited": "GitHub's rate limit was reached. Try again later.",
  "github.repositoryNotVisible":
    "The current GitHub account can't access {repository}, or it doesn't exist.",

  // ── Git: branch / switch ──────────────────────────────────
  "git.switch.dirtyWorktree": "Cannot switch branches — commit or stash your changes first",

  // ── Git: commit ───────────────────────────────────────────
  "git.commit.failed": "Commit failed: {detail}",
  "git.commit.hookFailed": "Pre-commit hook failed",
  "git.hook.failed": "{hook} hook failed",

  // ── Git: push / sync ──────────────────────────────────────
  "git.push.failed": "Push failed: {detail}",
  "git.sync.failed": "Sync failed: {detail}",

  // ── Git: merge ────────────────────────────────────────────
  "git.merge.failed": "Merge failed",
  "git.merge.conflicts": "Merge has conflicts",
  "git.merge.conflictsDetail": "Merge has conflicts:\n{files}",
  "git.merge.finishFailed": "Could not complete the merge",
  "git.merge.abortFailed": "Could not abort the merge: {detail}",

  // ── Git: pull from source ─────────────────────────────────
  "git.pull.failed": "Pull failed: {detail}",
  "git.pull.localChanges": "Local changes need to be stashed before pulling from {branch}",
  "git.pull.reapplyConflicts": "Re-applying local changes has conflicts",
  "git.pull.stashPreserved":
    "Pull did not complete. Your local changes remain in a Poracode stash.",
  "git.pull.reapplyAfterMerge":
    "Your local changes were stashed and will be re-applied once the merge is resolved.",
  "git.pull.stashReapplied": "Your stashed local changes were re-applied.",

  // ── Git: worktree ─────────────────────────────────────────
  "git.worktree.noBranch": "Cannot create a default worktree path without a branch name",
  "git.worktree.dirtySource":
    "Branch '{branch}' has uncommitted changes in '{path}' — commit or stash them before merging",
  "git.worktree.cleanupFailed": "{original}\nWorktree cleanup also failed: {cleanup}",
  "git.detachedHead": "detached HEAD",

  // ── Experiments ──────────────────────────────────────────
  "experiment.diff.baseFullCommit": "Experiment diff base must be a full commit hash",
  "experiment.candidate.changedDuringDiff":
    "Experiment candidate changed while its diff was being captured",
  "experiment.candidate.statusFailed": "Unable to read experiment candidate status",
  "experiment.candidate.tooManyUntracked":
    "Experiment candidate has too many untracked files ({count}; maximum {maximum})",
  "experiment.candidate.diffTooLarge": "Experiment candidate diff is too large to compare safely",
  "experiment.candidate.untrackedReadFailed": "Unable to read untracked candidate file: {path}",
  "experiment.candidate.changedDuringStats":
    "Experiment candidate changed while its stats were being captured",
  "experiment.candidate.commitResolveFailed": "Unable to resolve the experiment candidate commit",
  "experiment.candidate.notDescendant":
    "Experiment candidate no longer descends from its frozen base commit",
  "experiment.merge.branchTipsFailed": "Unable to resolve branch tips for fast-forward merge",
  "experiment.merge.sourceBranchMismatch":
    "Expected source worktree branch {expected}, but found {actual}",
  "experiment.merge.worktreeDirty": "Worktree {path} has uncommitted changes",
  "experiment.merge.worktreeBranchMismatch":
    "Expected worktree branch {expected}, but found {actual}",
  "experiment.merge.worktreeHeadMismatch": "Expected worktree HEAD {expected}, but found {actual}",
  "experiment.merge.branchHeadMismatch":
    "Expected branch {branch} at {expected}, but found {actual}",
  "experiment.worktree.ownerNeedsFrozenSource": "A worktree owner requires a frozen branch source",
  "experiment.worktree.creationRollbackFailed":
    "Failed to create owned worktree: {detail}. Rollback left branch {branch}: {rollback}",
  "experiment.worktree.expectedOwnerNeedsBranch": "An expected worktree owner requires a branch",
  "experiment.worktree.metadataRollbackFailed":
    "Failed to record owned branch metadata: {detail}. Rollback left branch {branch}: {rollback}",
  "experiment.worktree.sourceMetadataRollbackFailed":
    "Failed to record frozen source metadata: {detail}. Rollback left {rollback}",
  "experiment.worktree.rollbackWorktree": "worktree at {path}: {detail}",
  "experiment.worktree.rollbackBranch": "branch {branch}: {detail}",
  "experiment.worktree.frozenSourceNeedsCommit":
    "A frozen worktree source requires a full commit hash",
  "experiment.worktree.frozenSourceNotLocal":
    "Frozen worktree source is not a local branch: {branch}",
  "experiment.worktree.sourceMoved": "Source branch {branch} moved before the worktree was created",
  "experiment.worktree.ownerMismatch": "Expected worktree owner {expected}, but found {actual}",
  "experiment.worktree.noOwner": "none",
  "experiment.worktree.unavailable": "The experiment candidate worktree is unavailable.",
  "experiment.judge.atLeastTwo": "Experiment judge requires at least two candidates",
  "experiment.judge.invalidJson": "Experiment judge returned invalid JSON",
  "experiment.judge.invalidShape": "Experiment judge returned an invalid response shape",
  "experiment.judge.winnerRange": "Experiment judge winner must be between 1 and {candidateCount}",
  "experiment.judge.emptyRationale": "Experiment judge returned an empty rationale",
  "experiment.judge.noChanges": "The candidates have not made any changes yet.",
  "experiment.judge.noResponse":
    "No chat response is available for experiment candidate {threadId}.",
  "experiment.judge.promptBlank": "Experiment prompt must not be blank",
  "experiment.judge.uniqueThreadIds": "Experiment candidate thread ids must be unique",
  "experiment.judge.noDefaultModel": "No default one-shot model configured for {provider}",
  "experiment.judge.oneShotUnsupported": "{provider} does not support one-shot generation",

  // ── Git: WSL ──────────────────────────────────────────────
  "git.wsl.homeNotFound": 'Unable to resolve home directory for WSL distro "{distro}"',
  "git.wsl.mkdirFailed": 'Unable to create WSL worktree directory "{path}"',

  // ── Git: PR ───────────────────────────────────────────────
  "git.pr.createFailed": "Failed to create pull request: {detail}",
  "git.pr.mergeFailed": "Failed to merge pull request: {detail}",
  "git.pr.closeFailed": "Failed to close pull request: {detail}",

  // ── Git: generate message ─────────────────────────────────
  "git.generateMessage.failed": "Could not generate commit message: {detail}",

  // ── Supervisor ────────────────────────────────────────────
  "supervisor.restarted": "Background process restarted",
  "supervisor.exited": "Background process exited unexpectedly",
  "supervisor.notRunning": "Background process is not running",
  "supervisor.proposedPlan": "Proposed plan",
  "runtime.delegatedAgentInterrupted": "Interrupted: agent session ended before completion.",
  "supervisor.handoffTranscriptUnavailable":
    "This thread switched provider without transferring context: {agent} started without Poracode's read_thread tool, so it cannot read the earlier conversation. Re-enable the app-controls MCP tool, or summarize what it needs.",
  "supervisor.forkTranscriptUnavailable":
    "This thread was forked without transferring context: {agent} started without Poracode's read_thread tool, so it cannot read the original conversation. Re-enable the app-controls MCP tool, or summarize what it needs.",
  "supervisor.followUpQueue.guiOnly": "Queued follow-ups are only supported for chat threads.",
  "supervisor.followUpQueue.sessionUnavailable":
    "The thread session is not available for queued follow-ups.",
  "supervisor.followUpQueue.unsupported": "This thread does not support queued follow-ups.",
  "supervisor.followUpQueue.itemNotFound": "Queued follow-up not found: {id}.",
  "supervisor.followUpQueue.itemChanged": "This queued follow-up changed. Reopen it before saving.",
  "supervisor.followUpQueue.itemInFlight": "This queued follow-up is already being sent.",
  "supervisor.steer.cleared": "Steer was cancelled before the message was sent.",
  "supervisor.steer.replaced": "Steer was replaced by a newer message.",
  "supervisor.steer.notAdmitted": "The replacement message could not be sent.",
  "supervisor.steer.notReady": "This thread is not ready for Steer.",

  // ── Claude ────────────────────────────────────────────────

  // ── ACP ───────────────────────────────────────────────────
  "acp.authenticationUnverified":
    "{agent} reported authentication success, but Poracode could not verify it. Configure {agent} directly, then try again.",
  "acp.taskNotification.task": "Task {id}",

  // ── Session import ────────────────────────────────────────
  "codex.sessionInUse":
    "This Codex session is open in another Codex app (Codex Desktop or the CLI). Close it there and try again.",
  "sessionImport.unsupported": "This agent does not support importing sessions.",
  "sessionImport.unknownTranscript": "This transcript is not in the agent's session store.",
  "sessionImport.inProgress": "This session is already being imported.",
  "sessionImport.changedOnDisk": "This session changed on disk. Refresh the list and try again.",

  // ── Gemini ────────────────────────────────────────────────
  "gemini.emptyResponse":
    "Gemini ended the turn without returning a response. Check authentication or quota and try again.",
  "gemini.authFailed":
    "Gemini authentication failed. Sign in again or verify your API key in settings.",
  "gemini.quotaExceeded":
    "Gemini quota or rate limit was exceeded. Wait and try again, or switch models.",
  "gemini.responseBlocked":
    "Gemini did not return a response because the output was filtered or blocked.",

  // ── Kimi Code ─────────────────────────────────────────────
  "kimi.credentialsLocked":
    "Kimi Code could not update its credentials because another process is using the credential file. Close other Poracode or Kimi Code processes, then retry.",
  "kimi.emptyResponse":
    "Kimi Code ended the turn without returning a response. Restart the thread and try again.",

  // ── OpenCode ──────────────────────────────────────────
  "opencode.retryFallback": "OpenCode request failed, retrying...",

  // ── Codex ─────────────────────────────────────────────────
  "codex.compactUnavailableDuringTurn":
    "Codex can't compact the conversation while a turn is running. Send /compact again once it finishes.",
  "codex.compactFailed": "Codex could not compact the conversation: {detail}",
  "codex.modelRerouted": "Model rerouted from {fromModel} to {toModel}.",

  // ── Grok Build SDK ────────────────────────────────────────────────
  "grok.runtimeUnavailable": "The selected Grok Build runtime is unavailable.",
  "cursor.apiKeyRequired":
    "The Grok Build SDK requires an API key. Configure it in Poracode or set CURSOR_API_KEY.",
  "supervisor.sdkProfileKeyRequired": "The selected SDK profile requires {variable}.",
  "supervisor.mcpUnsupportedByVersion":
    "This {agent} version cannot use MCP servers, so this chat started without them: {servers}.",
  "cursor.retiredSession":
    "This conversation uses the retired Cursor CLI or ACP runtime and cannot be resumed. Its history is still available.",
  "cursor.terminalUnavailable":
    "Grok Build SDK only supports Chat. Use Grok Build CLI for new terminal threads.",
  "cursor.summarizeUnavailableDuringTurn":
    "Grok Build SDK can't summarize the conversation while a turn is running. Send /summarize again once it finishes.",
  "cursor.compactFailed":
    "Grok Build SDK couldn't summarize the conversation, so it was left unchanged.",
  "cursor.compactFallback":
    "Grok Build SDK couldn't write a summary, so it saved a trimmed copy of the conversation instead.",

  // ── App update ────────────────────────────────────────────
  "update.error": "Update error: {detail}",
  "update.serviceUnavailable": "The update service is temporarily unavailable.",
  "update.operationFailed": "The update operation failed.",
  "update.devUnavailable": "Update checks are not available in development mode.",

  // ── Remote hosts ─────────────────────────────────────────
  "remote.helper.invalidResponse": "Poracode Helper returned an invalid response.",
  "remote.helper.wrongHost": "The SSH tunnel reached an incompatible Poracode server.",
  "remote.helper.probeFailed": "Poracode Helper is not ready yet (HTTP {status}).",
  "remote.helper.timeout": "Timed out waiting for Poracode Helper.",
  "remote.helper.startFailed":
    "Poracode Helper failed to start. Check that Node 24.10 or newer and npm are installed on the remote machine.",
  "remote.helper.ownerUnverified":
    "The remote host has a Poracode Helper this client cannot verify. Stop the remote helper, then reconnect.",
  "remote.helper.ownerUnresponsive":
    "A Poracode Helper owns this connection but is not responding. Stop the remote helper, then reconnect.",
  "remote.helper.ownerIncompatible":
    "The remote host runs an incompatible Poracode Helper ({version}). Stop the remote helper, then reconnect to install this app's version.",
  "remote.helper.ownerConflict":
    "Another Poracode owner already holds this connection's data root. Stop it on the remote host, then reconnect.",
  "remote.helper.busy":
    "Another Poracode client is preparing this connection. Try again in a moment.",
  "remote.helper.drainTimeout":
    "The remote helper did not stop within its shutdown window and was left running. Stop it on the remote host, then try again.",
  "ssh.runtimeManifest.invalid": "Poracode SSH runtime manifest is missing or invalid: {path}",
  "remote.project.invalidName": "Enter a valid project name.",
  "remote.project.invalidPath": "Enter a valid absolute project path.",
  "remote.project.invalidCloneUrl":
    "Enter a safe repository URL using HTTPS, HTTP, SSH, Git, FTP, FTPS, or scp syntax.",
  "remote.project.directoryFailed": "Could not create the project folder.",
  "remote.project.notFound": "Project not found.",
  "project.locationConflict": "This folder is already registered as a project.",
  "remote.project.runningThreads": "Stop the project's running threads before changing its folder.",
  "remote.project.experimentsOwned":
    "Remove the project's experiments before removing the project.",
  "remote.worktree.threadsChanged":
    "The threads linked to this worktree changed. Refresh and try again.",
  "remote.session.expired": "Pairing expired — pair again to reconnect.",
  "remote.server.unreachable":
    "Can't reach the remote server. Check that it is online, then reconnect it.",
  "remote.server.busy": "Too many remote requests are in progress. Try again in a moment.",

  // ── Model family selectors ────────────────────────────────
  "modelSelection.lead": "Lead",
  "modelSelection.sidekick": "Sidekick",
  "modelSelection.unsupportedOptions":
    "This agent does not support the selected model options. Choose different options and try again.",
  "modelSelection.unsupportedStoredData":
    "These model settings contain unsupported selection data. Update the app before changing them.",
  "settings.dataNotPrepared":
    "The app's data is not ready for these settings. Restart or update the app and try again.",
  // ── Device schedules ──────────────────────────────────────
  "automation.heartbeat.archived": "The heartbeat conversation is archived.",
  "automation.heartbeat.busy": "The heartbeat conversation is currently busy.",
  "automation.heartbeat.cannotResume": "The heartbeat conversation cannot be resumed.",
  "automation.heartbeat.differentAgent": "The heartbeat conversation uses a different agent.",
  "automation.heartbeat.differentProject":
    "The heartbeat conversation belongs to a different project.",
  "automation.heartbeat.missing": "The heartbeat conversation no longer exists.",
  "automation.heartbeat.nativeChatRequired":
    "Heartbeat automations require a native chat conversation.",
  "automation.heartbeat.unavailable": "Heartbeat execution is unavailable.",
  "automation.retry.cancelled": "Scheduled retry was cancelled.",
  "automation.retry.taskDeleted": "Scheduled task was deleted before retrying.",

  // ── App update ────────────────────────────────────────────
  "automation.run.approvalRequired": "The automation needs approval before it can continue.",
  "automation.run.completionFailed": "Completion evaluation failed: {detail}",
  "automation.run.completionUnavailable": "Completion evaluation is unavailable.",
  "automation.run.exited": "The automation conversation exited before the turn completed.",
  "automation.run.failed": "The scheduled automation failed.",
  "automation.run.projectMissing": "Project no longer exists.",
  "automation.run.replyRequired": "The automation needs a reply before it can continue.",
  "automation.run.targetInUse": "Another automation is already using this conversation.",
  "automation.run.timeLimit": "The automation exceeded its time limit.",
  "schedule.executionStale":
    "This scheduled task changed or was removed before it could run. Review the schedule and try again.",
  "prWatch.retirementUnconfirmed":
    'Could not confirm that the Auto Fix thread "{id}" was stopped. Poracode keeps it recorded and will retry stopping it.',

  // ── Thread runtime notices ────────────────────────────────
  "thread.compact.noop": "Nothing to compact yet — the conversation is still small.",
  "thread.goal.none": "No active goal in this session.",
  "thread.goal.invalidState": "The goal can't do that in its current state.",
  "thread.goal.editUsage": "Usage: /goal edit <objective>",
  "thread.goal.unsupported":
    "This version of Muse Code does not support session goals. Update Muse Code and try again.",
  "desktop.promotion.progress.title": "Poracode",
  "desktop.promotion.progress.body": "Promoting this profile into the owned data root…",
} as const;

// ---------------------------------------------------------------------------

/** Union of every known message key. */
export type MessageKey = keyof typeof messages;

/** Whether `value` is a key of the shared message catalog. */
export function isMessageKey(value: string): value is MessageKey {
  return Object.prototype.hasOwnProperty.call(messages, value);
}

/**
 * Optional locale-aware resolver. The renderer installs one (via
 * `setMessageResolver`) so `msg()` returns translated text; the supervisor and
 * any other macro-less process leave it unset and fall back to English. This
 * keeps this module free of Lingui macros so it stays importable everywhere.
 */
export type MessageResolver = (
  key: MessageKey,
  params?: Record<string, string | number>,
) => string | undefined;

let messageResolver: MessageResolver | undefined;

/** Install (or clear, with `undefined`) the locale-aware message resolver. */
export function setMessageResolver(resolver: MessageResolver | undefined): void {
  messageResolver = resolver;
}

/** Interpolate `{param}` placeholders in an English template. */
function interpolate(text: string, params?: Record<string, string | number>): string {
  if (!params) return text;
  let out = text;
  for (const [k, v] of Object.entries(params)) {
    out = out.replaceAll(`{${k}}`, String(v));
  }
  return out;
}

/**
 * Look up a user-facing message by key with optional `{param}` interpolation.
 * Returns the active locale's translation when a resolver is installed,
 * otherwise the English source.
 *
 * ```ts
 * msg("git.merge.conflictsDetail", { files: "src/index.ts\nREADME.md" })
 * // → "Merge has conflicts:\nsrc/index.ts\nREADME.md"
 * ```
 */
export function msg(key: MessageKey, params?: Record<string, string | number>): string {
  const resolved = messageResolver?.(key, params);
  if (resolved != null) return resolved;
  return interpolate(messages[key], params);
}

/** Translate an exact static catalog source received from another process. */
export function localizeMessageSource(
  source: string,
  resolve: MessageResolver = msg,
): string | undefined {
  for (const key of Object.keys(messages) as MessageKey[]) {
    if (source === messages[key]) return resolve(key);
  }
  return undefined;
}

/**
 * Extract the raw message string from an unknown caught value.
 *
 * Use this for `console.error` logging or when you need the unmodified detail.
 * For user-facing toasts, prefer {@link friendlyError} instead.
 */
export function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Pattern → friendly message mapping (for user-facing toasts)
// ---------------------------------------------------------------------------

/**
 * Each entry is a regex tested against the raw error string and the
 * message key (+ optional param extractor) to use when it matches.
 * Order matters — first match wins.
 */
const pullDirtyWorktreePattern =
  /(?:\bgit\s+pull\b[\s\S]*(?:local changes|unstaged changes|would be overwritten)|cannot pull\b[\s\S]*(?:changes|stash)|local changes[\s\S]*(?:before|during)[\s\S]*(?:merge|pull)|please commit or stash[\s\S]*(?:merge|pull))/i;
const acpAuthenticationUnverifiedPattern =
  /^(.+) reported authentication success, but Poracode could not verify it\. Configure \1 directly, then try again\.$/;
const followUpQueueItemNotFoundPattern = /^Queued follow-up not found: (.+)\.$/;
const sdkProfileKeyPattern = /^The selected SDK profile requires ([A-Z0-9_]+)\.$/;
const mcpUnsupportedPattern =
  /^This (.+) version cannot use MCP servers, so this chat started without them: (.+)\.$/;

function mcpUnsupportedParams(raw: string): Record<string, string> {
  const [, agent = "", servers = ""] = raw.match(mcpUnsupportedPattern) ?? [];
  return { agent, servers };
}

const errorPatterns: Array<{
  test: RegExp;
  key: MessageKey;
  params?: (raw: string) => Record<string, string>;
}> = [
  {
    test: /^Couldn't access the GitHub account "[^"]+"\. Run "gh auth login"/,
    key: "github.accountUnavailable",
    params: (raw) => ({ login: raw.match(/account "([^"]+)"/)?.[1] ?? "" }),
  },
  {
    test: /^None of the signed-in GitHub accounts can access \S+\. Run "gh auth login"/,
    key: "github.noAccountAccess",
    params: (raw) => ({ repository: raw.match(/can access (\S+)\. Run/)?.[1] ?? "" }),
  },
  {
    test: /^The current GitHub account can't access \S+, or it doesn't exist\.$/,
    key: "github.repositoryNotVisible",
    params: (raw) => ({ repository: raw.match(/can't access (\S+), or/)?.[1] ?? "" }),
  },
  { test: /^GitHub's rate limit was reached\. Try again later\.$/, key: "github.rateLimited" },
  {
    test: /^Source host request failed\. Check its connection and login\.$/,
    key: "forge.networkFailed",
  },
  {
    test: /Could not resolve to a Repository with the name '[^']+'/,
    key: "github.repositoryNotVisible",
    params: (raw) => ({ repository: raw.match(/with the name '([^']+)'/)?.[1] ?? "" }),
  },
  {
    test: /^Profile "([\s\S]*)" needs account owner "([\s\S]*)"\. Reassign its account before changing or removing the owner\.$/,
    key: "profile.dependencyUnavailable",
    params: (raw) => {
      const match = raw.match(/^Profile "([\s\S]*)" needs account owner "([\s\S]*)"\. Reassign/);
      return { profile: match?.[1] ?? "", dependency: match?.[2] ?? "" };
    },
  },

  {
    test: sdkProfileKeyPattern,
    key: "supervisor.sdkProfileKeyRequired",
    params: (raw) => ({ variable: raw.match(sdkProfileKeyPattern)?.[1] ?? "" }),
  },
  {
    test: mcpUnsupportedPattern,
    key: "supervisor.mcpUnsupportedByVersion",
    params: mcpUnsupportedParams,
  },
  { test: /^Steer was cancelled before the message was sent\.$/, key: "supervisor.steer.cleared" },
  { test: /^Steer was replaced by a newer message\.$/, key: "supervisor.steer.replaced" },
  { test: /^The replacement message could not be sent\.$/, key: "supervisor.steer.notAdmitted" },
  { test: /^This thread is not ready for Steer\.$/, key: "supervisor.steer.notReady" },
  {
    test: /^Queued follow-ups are only supported for chat threads\.$/,
    key: "supervisor.followUpQueue.guiOnly",
  },
  {
    test: /^The thread session is not available for queued follow-ups\.$/,
    key: "supervisor.followUpQueue.sessionUnavailable",
  },
  {
    test: /^This thread does not support queued follow-ups\.$/,
    key: "supervisor.followUpQueue.unsupported",
  },
  {
    test: followUpQueueItemNotFoundPattern,
    key: "supervisor.followUpQueue.itemNotFound",
    params: (raw) => ({ id: raw.match(followUpQueueItemNotFoundPattern)?.[1] ?? "?" }),
  },
  {
    test: /^This queued follow-up changed\. Reopen it before saving\.$/,
    key: "supervisor.followUpQueue.itemChanged",
  },
  {
    test: /^This queued follow-up is already being sent\.$/,
    key: "supervisor.followUpQueue.itemInFlight",
  },
  {
    test: acpAuthenticationUnverifiedPattern,
    key: "acp.authenticationUnverified",
    params: (raw) => ({ agent: raw.slice(0, raw.indexOf(" reported authentication success")) }),
  },
  {
    test: pullDirtyWorktreePattern,
    key: "git.pull.localChanges",
    params: (raw) => ({
      branch:
        raw.match(/Command failed:\s+git\s+pull(?:\s+--[^\s]+)*\s+([^\s]+)/i)?.[1] ??
        raw.match(/\bgit\s+pull(?:\s+--[^\s]+)*\s+([^\s]+)/i)?.[1] ??
        "remote",
    }),
  },
  {
    test: /local changes.*would be overwritten/i,
    key: "git.switch.dirtyWorktree",
  },
  {
    test: /not fully merged/i,
    key: "git.merge.failed",
  },
  {
    test: /CONFLICT|Merge conflict/,
    key: "git.merge.conflicts",
  },
  {
    test: /remote Poracode command returned no JSON result|Poracode Helper returned (?:an invalid port|no pairing URL|an invalid environment descriptor)|remote Poracode pairing URL contained no credential/i,
    key: "remote.helper.invalidResponse",
  },
  {
    test: /Expected a Poracode Helper, but the endpoint is hosted by/i,
    key: "remote.helper.wrongHost",
  },
  {
    test: /Poracode Helper probe returned HTTP \d+/i,
    key: "remote.helper.probeFailed",
    params: (raw) => ({ status: raw.match(/HTTP (\d+)/i)?.[1] ?? "?" }),
  },
  {
    test: /^Poracode SSH runtime manifest is missing or invalid: .+$/i,
    key: "ssh.runtimeManifest.invalid",
    params: (raw) => ({
      path: raw.match(/^Poracode SSH runtime manifest is missing or invalid: (.+)$/i)?.[1] ?? "?",
    }),
  },
  {
    test: /Timed out waiting for the SSH tunnel to reach Poracode Helper/i,
    key: "remote.helper.timeout",
  },
  {
    test: /Poracode Helper failed to start|Poracode SSH requires (?:Node 24\.10 or newer|npm)|Uploaded Poracode runtime archive was not found|No remote loopback port is available for Poracode/i,
    key: "remote.helper.startFailed",
  },
  {
    test: /^The remote host has a Poracode Helper this client cannot verify\./,
    key: "remote.helper.ownerUnverified",
  },
  {
    test: /^A Poracode Helper owns this connection but is not responding\./,
    key: "remote.helper.ownerUnresponsive",
  },
  {
    test: /^The remote host runs an incompatible Poracode Helper \(/,
    key: "remote.helper.ownerIncompatible",
    params: (raw) => ({ version: raw.match(/\(([^)]*)\)/)?.[1] ?? "unknown" }),
  },
  {
    test: /^Another Poracode owner already holds this connection's data root\./,
    key: "remote.helper.ownerConflict",
  },
  {
    test: /^Another Poracode client is (?:preparing this connection|installing the remote runtime)\./,
    key: "remote.helper.busy",
  },
  {
    test: /^The remote helper did not stop within its shutdown window/,
    key: "remote.helper.drainTimeout",
  },
  {
    // undici and browser fetch collapse transport failures into these opaque
    // messages. Anchored so longer errors that mention fetching keep their text.
    test: /^(?:fetch failed|failed to fetch)\.?$/i,
    key: "remote.server.unreachable",
  },
  {
    // Errno codes that unambiguously mean "the host was not reachable".
    test: /\b(?:ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)\b/,
    key: "remote.server.unreachable",
  },
  {
    // The thread_transfer_too_large refusal and supervisor variants arrive with
    // this interpolated English source; re-localize with the reported size.
    test: /^The changes are too large to move \(([\s\S]*)\)\. Commit or ignore large files first\.$/,
    key: "thread.transferTooLarge",
    params: (raw) => ({
      size:
        raw.match(
          /^The changes are too large to move \(([\s\S]*)\)\. Commit or ignore large files first\.$/,
        )?.[1] ?? "",
    }),
  },
  {
    // Same for a branch-name refusal the supervisor throws as thread_transfer_failed.
    test: /^No free branch name is left for ([\s\S]*)\.$/,
    key: "thread.transferBranchUnavailable",
    params: (raw) => ({
      branch: raw.match(/^No free branch name is left for ([\s\S]*)\.$/)?.[1] ?? "",
    }),
  },
];

const remoteErrorMessageKeys: Readonly<Record<string, MessageKey>> = {
  invalid_project_name: "remote.project.invalidName",
  invalid_project_path: "remote.project.invalidPath",
  invalid_clone_url: "remote.project.invalidCloneUrl",
  project_directory_failed: "remote.project.directoryFailed",
  project_not_found: "remote.project.notFound",
  thread_already_exists: "thread.alreadyExists",
  project_location_conflict: "project.locationConflict",
  project_has_running_threads: "remote.project.runningThreads",
  experiment_owned: "remote.project.experimentsOwned",
  worktree_threads_changed: "remote.worktree.threadsChanged",
  follow_up_queue_unsupported: "supervisor.followUpQueue.unsupported",
  thread_transfer_not_chat: "thread.transferNotChat",
  thread_transfer_busy: "thread.transferBusy",
  thread_transfer_no_history: "thread.transferNoHistory",
  thread_transfer_unsupported_location: "thread.transferUnsupportedLocation",
  thread_transfer_no_commits: "thread.transferNoCommits",
  thread_transfer_target_not_git: "thread.transferTargetNotGit",
  thread_transfer_history_missing: "thread.transferHistoryMissing",
  thread_transfer_branch_invalid: "thread.transferBranchInvalid",
  thread_transfer_expired: "thread.transferExpired",
  thread_transfer_invalid_package: "thread.transferPackageInvalid",
  thread_transfer_mismatch: "thread.transferPackageInvalid",
  thread_transfer_out_of_order: "thread.transferPackageInvalid",
  thread_transfer_incomplete: "thread.transferPackageInvalid",
  thread_transfer_chunk_too_large: "thread.transferPackageInvalid",
  thread_transfer_limit: "thread.transferLimit",
  // Admission refusals from the desktop bridge, the host's per-client budget,
  // and the host settings authority.
  overloaded: "remote.server.busy",
  principal_busy: "remote.server.busy",
  host_busy: "remote.server.busy",
  settings_overloaded: "remote.server.busy",
  git_repository_busy: "remote.server.busy",
};

function remoteErrorMessageKey(error: unknown): MessageKey | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? remoteErrorMessageKeys[code] : undefined;
}

/**
 * Strip Electron IPC wrapper noise from error messages. The wrapped class name
 * varies (`Error:`, `TypeError:` from undici's `fetch failed`, …) and may be
 * absent, so match any of them rather than plain `Error:`.
 */
function stripIpcPrefix(raw: string): string {
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/i, "");
}

/**
 * Sentinel used to ferry an extra "details" block (typically full stderr)
 * inside the single-string error channel between supervisor → main → renderer.
 * Null bytes do not appear in legitimate error messages, so the marker is
 * collision-safe against real content.
 */
const DETAILS_SENTINEL = "\0__LC_DETAILS__\0";

/** Append a details block to an error summary so the renderer can disclose it. */
export function attachErrorDetails(summary: string, details: string): string {
  if (!details) return summary;
  return `${summary}${DETAILS_SENTINEL}${details}`;
}

/** Split a raw error string into `{ summary, details }`. */
function splitErrorDetails(raw: string): { summary: string; details: string } {
  const idx = raw.indexOf(DETAILS_SENTINEL);
  if (idx < 0) return { summary: raw, details: "" };
  return {
    summary: raw.slice(0, idx),
    details: raw.slice(idx + DETAILS_SENTINEL.length),
  };
}

/** Error text without the attached details block, for logs. */
export function stripErrorDetails(raw: string): string {
  const { summary, details } = splitErrorDetails(raw);
  return summary || details;
}

export function isPullDirtyWorktreeError(err: unknown): boolean {
  const raw = stripIpcPrefix(errorDetail(err));
  const { summary } = splitErrorDetails(raw);
  return pullDirtyWorktreePattern.test(summary);
}

const HOOK_PATH_RX = /\.husky\/([\w.-]+)|\.git\/hooks\/([\w.-]+)/;

/**
 * Detect whether a stderr blob looks like output from a failed git hook.
 * Husky prints `husky - <hook> hook exited with code N` on failure, and
 * git itself emits paths under `.husky/` or `.git/hooks/` when invoking
 * scripts.
 */
function detectHookFailure(stderr: string): { hook: string } | null {
  if (!stderr) return null;
  const huskyMatch = stderr.match(/husky\s*-\s*([\w.-]+)\s+hook/i);
  if (huskyMatch?.[1]) return { hook: huskyMatch[1] };
  const pathMatch = stderr.match(HOOK_PATH_RX);
  if (pathMatch) return { hook: pathMatch[1] ?? pathMatch[2] ?? "pre-commit" };
  if (/hook .* (failed|exited)/i.test(stderr)) return { hook: "pre-commit" };
  return null;
}

/**
 * Turn an unknown caught error into a short, user-friendly toast string.
 *
 * 1. Extracts the raw message.
 * 2. Strips Electron IPC wrapper noise.
 * 3. Drops any attached details block (use {@link friendlyErrorWithDetail} to keep it).
 * 4. Matches against known patterns → returns a catalog message.
 * 5. Falls back to the stripped raw string for unknown errors.
 */
export function friendlyError(err: unknown): string {
  return friendlyErrorWithDetail(err).summary;
}

/**
 * Same as {@link friendlyError} but also returns any attached stderr/details
 * block so callers can render it in a toast description or "Show details"
 * disclosure. Hook failures are summarized as "Pre-commit hook failed" with
 * the raw bash noise kept in `details`.
 */
export function friendlyErrorWithDetail(err: unknown): { summary: string; details: string } {
  const raw = stripIpcPrefix(errorDetail(err));
  const { summary: rawSummary, details } = splitErrorDetails(raw);
  const remoteKey = remoteErrorMessageKey(err);
  if (remoteKey) {
    const summary = msg(remoteKey);
    return {
      summary,
      details: details || (rawSummary === summary ? "" : rawSummary),
    };
  }

  const hook = detectHookFailure(details || rawSummary);
  if (hook) {
    const summary =
      hook.hook === "pre-commit" || !hook.hook
        ? msg("git.commit.hookFailed")
        : msg("git.hook.failed", { hook: hook.hook });
    return { summary, details: details || rawSummary };
  }

  for (const pattern of errorPatterns) {
    if (pattern.test.test(rawSummary)) {
      return { summary: msg(pattern.key, pattern.params?.(rawSummary)), details };
    }
  }

  return { summary: localizeCatalogMessage(rawSummary), details };
}

/**
 * Translate a host refusal that is shown as stored text (a thread's error or a
 * chat error row), preserving unmatched provider prose.
 */
export function localizeHostMessage(raw: string, resolve: MessageResolver = msg): string {
  const variable = raw.match(sdkProfileKeyPattern)?.[1];
  if (variable) return resolve("supervisor.sdkProfileKeyRequired", { variable }) ?? raw;
  if (mcpUnsupportedPattern.test(raw)) {
    return resolve("supervisor.mcpUnsupportedByVersion", mcpUnsupportedParams(raw)) ?? raw;
  }
  return localizeMessageSource(raw, resolve) ?? raw;
}

/** Translate static catalog sources, preserving unmatched provider prose. */
export function localizeCatalogMessage(raw: string): string {
  return localizeMessageSource(raw) ?? raw;
}
