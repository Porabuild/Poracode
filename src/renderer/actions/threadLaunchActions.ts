import { getProviderManifest } from "@/renderer/components/providers/providerManifest";
import {
  settleClientSubmission,
  materializeDraftSegments,
  draftTargetCurrentGuard,
  draftSubmissionUploadScope,
  hasStagedClientDraftAsset,
  clientDraftRetirementError,
  markDraftLaunchErrorNotified,
} from "./clientDraftSubmission";
import {
  dropPendingThreadLaunch,
  peekPendingThreadLaunch,
  rearmPendingThreadLaunch,
  retainPendingThreadLaunch,
} from "@/renderer/state/threadLaunchIntents";
import { withThreadConfigSubmission } from "./threadConfigSubmission";
import { msg } from "@lingui/core/macro";
import { toast } from "@heroui/react";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { parsePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import {
  THREAD_LAUNCH_FAILED_REFUSAL_CODE,
  THREAD_READ_UNAVAILABLE_REFUSAL_CODE,
} from "@/shared/threadLaunchRefusal";
import type {
  Project,
  ProjectLocation,
  PromptSegment,
  QuestionAnswerItemPayload,
  TerminalSize,
  Thread,
  TurnClientContext,
  WorktreeRepository,
} from "@/shared/contracts";
import { DEFAULT_TERMINAL_SIZE, resolveMcpLaunchSnapshot } from "@/shared/contracts";
import { isHomeProject, isHomeProjectId } from "@/shared/homeScope";
import { threadWorktreeCreationOptions } from "@/shared/threadWorktreeLaunch";
import { resolveProjectLocation } from "@/shared/worktree";
import { friendlyError } from "@/shared/messages";
import { hasSendablePromptContent } from "@/shared/promptContent";
import {
  allocateInitialUserMessageItemId,
  appendOptimisticInitialInput,
  appendOptimisticInitialUserMessage,
  previousTurnModelForThread,
  updateOptimisticUserMessageContent,
} from "./optimisticThreadInput";
export { appendOptimisticInitialUserMessage } from "./optimisticThreadInput";
import { captureThreadPromptSubmitted, captureThreadStarted } from "@/renderer/analytics/posthog";
import { readBridge } from "@/renderer/bridge";
import { getRemoteBridgeClient } from "@/renderer/browser/remoteBridge";
import type {
  DraftStartInput,
  DraftStartOutcome,
} from "@/renderer/components/thread/ThreadDraftComposerArea";
import { i18n } from "@/renderer/i18n/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import {
  notePendingThreadInputMessage,
  retainPendingProviderSwitch,
  retainPendingThreadInput,
} from "@/renderer/state/pendingThreadInput";
import { captureFileCheckpoint } from "@/renderer/state/fileCheckpointActions";
import { refreshGitProject } from "@/renderer/state/gitRefresh";
import { unprojectProjectLocation } from "@/renderer/remoteProcedureRouter";
import { downgradeProjectedThreadMentionSegments } from "@/renderer/state/remoteProjection";
import { entityHost } from "@/renderer/state/entityHost";
import { hostSupportsLaunchMetadata, startHostThread } from "@/renderer/state/hostThreadLaunch";
import { findExperimentByThreadId } from "@/renderer/state/experimentStore";
import { isRemoteProjectUnreachable } from "@/renderer/state/remoteServers/reachability";
import {
  dispatchProjectDraftConfig,
  dispatchManagedRootThreadWorkspace,
} from "@/renderer/state/managedRootCatalog/rootCatalogIntents";
import type { PendingLaunchProviderSwitch } from "@/renderer/state/slices/launchSlice";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { threadCrewBinding } from "@/shared/crew";
import { LOCAL_NATIVE_MACHINE_KEY, machineKeyForLocation } from "@/shared/machines";
import { crewLibraryActions, readCrewLibrary } from "@/renderer/state/crewLibrary";
import { buildProjectDraftConfig } from "@/renderer/views/MainView/parts/AppContent/draftConfig";
import {
  isRemoteCommandOutcomeAuthoritativelyResolved,
  isRemoteCommandOutcomeUncertainError,
  notifyThreadCommandOutcomeUncertain,
  reconcileThreadCommandOutcome,
} from "./threadCommandOutcomeActions";
import { createWorktree, primeWorktreeGitState } from "./worktreeLaunchActions";
import {
  createThreadRepositoryWorktree,
  initializeRepositoryWorktree,
} from "./repositoryWorktreeActions";
import { initializeCreatedWorktree } from "./worktreeInitialization";
import { performWorktreeRemoval } from "./worktreeActions";
import { setThreadWorktree } from "./threadActions";
import {
  createDraftThread,
  prepareDraftThread,
  type ThreadLaunchRequest,
} from "./threadDraftCreation";

/** How a draft launch uploads its staged attachments once the new thread is visible. */
interface DraftLaunchMaterialization {
  readonly project: Project;
  readonly attachmentThreadId: string;
  readonly isTargetCurrent: () => boolean;
  readonly options: Parameters<typeof materializeDraftSegments>[4];
  /** Receives the uploaded segments so a retry never uploads the same bytes twice. */
  readonly onMaterialized?: (segments: PromptSegment[]) => void;
}

export async function performInitialThreadLaunch(input: {
  thread: Thread;
  projectLocation: ProjectLocation;
  prompt: string;
  segments?: PromptSegment[];
  userMessageItemId?: string;
  /** Optimistic `model_switch` divider already painted for this launch's prompt. */
  modelSwitchItemId?: string;
  /** Model that answered the previous turn, seeding the supervisor baseline. */
  previousTurnModel?: string;
  questionAnswer?: QuestionAnswerItemPayload;
  providerSwitch?: PendingLaunchProviderSwitch;
  mentionHandoff?: true;
  /**
   * The app sends this prompt on the user's behalf because they typed nothing.
   * A queued launch carries it explicitly, so a target that paints no row
   * (a CLI provider) still marks the prompt automatic.
   */
  automaticPrompt?: boolean;
  /** Per-turn context for the initial prompt (never painted or persisted). */
  clientContext?: TurnClientContext;
  /**
   * A draft launch uploads its staged attachments here, after the pane has
   * already switched to the new thread, under the draft's own upload scope.
   */
  draftMaterialization?: DraftLaunchMaterialization;
  initialSize: TerminalSize;
}): Promise<void> {
  const releasePendingInput =
    input.thread.presentationMode === "gui" &&
    hasSendablePromptContent(input.prompt, input.segments)
      ? retainPendingThreadInput(input.thread)
      : undefined;
  const releasePendingSwitch =
    input.thread.presentationMode === "gui" && input.providerSwitch
      ? retainPendingProviderSwitch(input.thread.id, input.providerSwitch.fromAgentKind)
      : undefined;
  try {
    if (hasStagedClientDraftAsset(input.segments)) {
      const draft = input.draftMaterialization;
      let segments: PromptSegment[];
      if (draft) {
        try {
          segments = await materializeDraftSegments(
            draft.project,
            input.segments!,
            draft.attachmentThreadId,
            draft.isTargetCurrent,
            draft.options,
          );
        } catch (error) {
          throw definiteAttachmentUploadFailure(error);
        }
        draft.onMaterialized?.(segments);
      } else {
        segments = await materializeDraftSegments(
          input.thread,
          input.segments!,
          entityHost(input.thread)?.hostId ?? input.thread.id,
        );
      }
      input = { ...input, segments };
      if (input.userMessageItemId) {
        updateOptimisticUserMessageContent(
          input.thread.id,
          input.userMessageItemId,
          input.prompt,
          segments,
        );
      }
    }
    await performInitialThreadLaunchPending(input, releasePendingInput, releasePendingSwitch);
  } catch (error) {
    releasePendingInput?.();
    throw error;
  } finally {
    releasePendingSwitch?.();
  }
}

/**
 * An upload failure happens before the launch has any effect, so it must stay
 * a definite failure (retryable draft) even when the transport could not tell
 * whether the upload request itself reached the host.
 */
function definiteAttachmentUploadFailure(error: unknown): unknown {
  return isRemoteCommandOutcomeUncertainError(error) ? new Error(friendlyError(error)) : error;
}

/** Retry one confirmed draft refusal using the already-created thread and checkout. */
async function performDraftInitialThreadLaunch(
  project: Project,
  input: Parameters<typeof performInitialThreadLaunch>[0],
): Promise<void> {
  const bridgeClient = entityHost(input.thread) ? null : getRemoteBridgeClient();
  let uploadedSegments: PromptSegment[] | undefined;
  const { draftMaterialization, ...launchInput } = input;
  try {
    await performInitialThreadLaunch({
      ...launchInput,
      ...(draftMaterialization
        ? {
            draftMaterialization: {
              ...draftMaterialization,
              onMaterialized: (segments) => {
                uploadedSegments = segments;
              },
            },
          }
        : {}),
    });
  } catch (error) {
    const host = entityHost(input.thread);
    const pending = peekPendingThreadLaunch(input.thread.id);
    const sourceSegments = pending?.replay?.segments ?? uploadedSegments ?? input.segments;
    if (
      !(error instanceof RemoteClientError) ||
      error.status !== 422 ||
      error.code !== THREAD_READ_UNAVAILABLE_REFUSAL_CODE ||
      error.requestMayHaveCommitted === true ||
      isRemoteCommandOutcomeUncertainError(error) ||
      (host ? !pending?.metadataCreated : !bridgeClient || !!pending?.replay) ||
      (!host && (input.thread.remoteServerId || getRemoteBridgeClient() !== bridgeClient)) ||
      !sourceSegments?.some((segment) => segment.kind === "thread")
    )
      throw error;
    if (pending?.removal && (await pending.removal)) throw error;
    const isCurrent = () =>
      (host
        ? host.isCurrent()
        : getRemoteBridgeClient() === bridgeClient && !entityHost(input.thread)) &&
      useAppStore.getState().threads.some((row) => row.id === input.thread.id && !row.archived);
    // Retained replay segments are in the target host's namespace; project
    // same-host mentions back before asking the renderer for snapshots.
    const snapshotSegments =
      pending?.replay && host?.kind === "paired"
        ? sourceSegments.map((segment) =>
            segment.kind === "thread" && !parsePortableCrossHostThreadReference(segment.threadId)
              ? { ...segment, threadId: host.projectThreadRow(segment.threadId).threadId }
              : segment,
          )
        : sourceSegments;
    const segments = await materializeDraftSegments(
      project,
      snapshotSegments,
      host?.hostId ?? input.thread.id,
      isCurrent,
      { forceSnapshot: true },
    );
    if (peekPendingThreadLaunch(input.thread.id) !== pending || !isCurrent()) throw error;
    if (pending?.replay && host) {
      // The confirmed refusal resolves this exact retained operation. Replace
      // its body only after the snapshot is ready, using a fresh command id.
      retainPendingThreadLaunch(input.thread.id, {
        ...pending,
        commandId: crypto.randomUUID(),
        replay: { ...pending.replay, segments: host.toHostSegments(segments) },
      });
    }
    await performInitialThreadLaunch({
      ...launchInput,
      ...(pending?.replay
        ? {
            prompt: pending.replay.prompt,
            ...(pending.replay.userMessageItemId
              ? { userMessageItemId: pending.replay.userMessageItemId }
              : {}),
          }
        : {}),
      segments,
    });
  }
}

async function performInitialThreadLaunchPending(
  input: Parameters<typeof performInitialThreadLaunch>[0],
  releasePendingInput: (() => void) | undefined,
  releasePendingSwitch: (() => void) | undefined,
): Promise<void> {
  const { thread, projectLocation, prompt, segments, userMessageItemId, initialSize } = input;
  const clientContext = input.clientContext;
  const automaticPrompt = input.automaticPrompt === true;
  const providerSwitch = input.providerSwitch;
  // A switched thread starts a brand-new session under the new provider; the
  // previous provider's ref must not reach either the optimistic state or launch.
  const resumableSessionRef = providerSwitch ? undefined : thread.sessionRef;
  const presentation = thread.presentationMode ?? "terminal";
  const crewId = threadCrewBinding(thread.config)?.crewId;
  const crewKey = machineKeyForLocation({
    ...projectLocation,
    ...(thread.remoteServerId ? { remoteServerId: thread.remoteServerId } : {}),
  });
  if (
    crewId &&
    crewKey !== LOCAL_NATIVE_MACHINE_KEY &&
    readCrewLibrary(crewKey).some((crew) => crew.id === crewId)
  ) {
    crewLibraryActions(crewKey).setCrewLastUsedAt(crewId, Date.now());
  }
  if (thread.config.model) {
    const runtimeVariant = getProviderManifest(thread.agentKind)?.groupPickerRuntimes
      ? presentation === "terminal"
        ? "cli"
        : thread.config.runtimeVariant
      : undefined;
    useSharedSettings
      .getState()
      .pushRecentModel(
        thread.agentKind,
        thread.config.model,
        presentation,
        thread.config.effort,
        thread.config.fast,
        crewKey === LOCAL_NATIVE_MACHINE_KEY ? crewId : undefined,
        ...(runtimeVariant ? ([runtimeVariant] as const) : []),
      );
  }

  // An uncertain-retry replay reuses the operation's original optimistic item
  // id instead of painting a second local copy of the same user message.
  // Every thread launches on its own host. Spawning elsewhere would apply that
  // host's projectLocation on this machine (posix path → `spawn /bin/bash
  // ENOENT` on Windows) and never reach the owning supervisor.
  const host = entityHost(thread);
  const retainedReplay =
    host && !providerSwitch && !resumableSessionRef
      ? peekPendingThreadLaunch(thread.id)
      : undefined;
  // Read the previous turn's model before the local paint below adds this
  // launch's own rows: it seeds the supervisor's model-switch baseline for
  // threads this host has not run since startup.
  const previousTurnModel =
    input.previousTurnModel ??
    (!providerSwitch && presentation === "gui" && hasSendablePromptContent(prompt, segments)
      ? previousTurnModelForThread(thread.id)
      : undefined);
  const paintedInitialInput =
    userMessageItemId === undefined && !providerSwitch && !retainedReplay?.replay?.userMessageItemId
      ? appendOptimisticInitialInput(
          thread,
          prompt,
          segments,
          automaticPrompt ? { automatic: true } : undefined,
        )
      : undefined;
  const optimisticUserMessageItemId =
    userMessageItemId ??
    (providerSwitch
      ? allocateInitialUserMessageItemId(thread, prompt, segments)
      : (retainedReplay?.replay?.userMessageItemId ?? paintedInitialInput?.userMessageItemId));
  const modelSwitchItemId = input.modelSwitchItemId ?? paintedInitialInput?.modelSwitch?.itemId;
  if (optimisticUserMessageItemId)
    notePendingThreadInputMessage(thread.id, optimisticUserMessageItemId);
  if (optimisticUserMessageItemId && !providerSwitch) {
    useAppStore.getState().updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: thread.canResumeWithConfig,
      ...(resumableSessionRef ? { sessionRef: resumableSessionRef } : {}),
    });
  }

  if (optimisticUserMessageItemId && !isHomeProjectId(thread.projectId)) {
    await captureFileCheckpoint({
      threadId: thread.id,
      checkpointItemId: optimisticUserMessageItemId,
      projectLocation,
    });
  }

  const sharedSettings = useSharedSettings.getState();
  const launchProject = useAppStore
    .getState()
    .projects.find((project) => project.id === thread.projectId);
  const mcpLaunchSnapshot = resolveMcpLaunchSnapshot(
    sharedSettings,
    launchProject,
    thread.config.mcpServerOverrides,
  );
  useAppStore.getState().setThreadMcpLaunchCustomServerNames(
    thread.id,
    mcpLaunchSnapshot.mcpServers.map((server) => server.name),
  );

  // Local and remote launches share one payload; only the transport differs.
  const startInput = {
    agentKind: thread.agentKind,
    ...(thread.agentInstanceId ? { agentInstanceId: thread.agentInstanceId } : {}),
    config: thread.config,
    prompt,
    ...(segments ? { segments } : {}),
    initialSize,
    ...(resumableSessionRef ? { sessionRef: resumableSessionRef } : {}),
    ...(thread.presentationMode ? { presentationMode: thread.presentationMode } : {}),
    ...(optimisticUserMessageItemId ? { userMessageItemId: optimisticUserMessageItemId } : {}),
    ...(previousTurnModel ? { previousTurnModel } : {}),
    ...(modelSwitchItemId ? { modelSwitchItemId } : {}),
    ...(input.questionAnswer ? { questionAnswer: input.questionAnswer } : {}),
    ...(automaticPrompt ? { automaticPrompt: true } : {}),
    ...(providerSwitch ? { providerSwitch } : {}),
    ...(input.mentionHandoff ? { mentionHandoff: true as const } : {}),
    ...(clientContext ? { clientContext } : {}),
  };

  // A new row's first launch retains its receipt and cancellation intent.
  // Acknowledged draft metadata uses the existing-thread endpoint; other
  // creators use the host's create+launch command. Resumes and switches follow
  // the existing runtime path.
  const pendingRootLaunch =
    host && !providerSwitch && !resumableSessionRef
      ? peekPendingThreadLaunch(thread.id)
      : undefined;
  // An empty ensure-running reopen is an automatic reconciliation, not a
  // user-initiated mutation: an unconfirmed start carries no user content to
  // retry or duplicate, so it must not raise the "command may have been
  // applied — check the thread" warning.
  let automaticReopen = false;
  try {
    if (pendingRootLaunch?.removal && (await pendingRootLaunch.removal)) return;
    if (pendingRootLaunch && host) {
      // An uncertain retry reuses the retained body VERBATIM; a new episode
      // derives it once from the thread and the launch inputs. The metadata
      // fields are capability-gated: an unadvertised host would strip them and
      // answer success, so they are omitted rather than falsely claimed.
      let launchInput = pendingRootLaunch.replay;
      if (!launchInput) {
        const supportsLaunchMetadata =
          pendingRootLaunch.metadataCreated === true || (await hostSupportsLaunchMetadata(host));
        const parentThreadId = thread.parentThreadId
          ? host.hostThreadId(thread.parentThreadId)
          : undefined;
        launchInput = {
          threadId: host.hostId,
          ...(pendingRootLaunch.metadataCreated
            ? { projectLocation: unprojectProjectLocation(projectLocation) }
            : {}),
          projectId: host.hostProjectId(thread.projectId) ?? thread.projectId,
          agentKind: thread.agentKind,
          ...(thread.agentInstanceId ? { agentInstanceId: thread.agentInstanceId } : {}),
          config: thread.config,
          prompt,
          ...(segments ? { segments: host.toHostSegments(segments) } : {}),
          ...(thread.presentationMode ? { presentationMode: thread.presentationMode } : {}),
          ...(optimisticUserMessageItemId
            ? { userMessageItemId: optimisticUserMessageItemId }
            : {}),
          ...(automaticPrompt ? { automaticPrompt: true } : {}),
          ...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {}),
          ...(thread.worktreeBranch ? { worktreeBranch: thread.worktreeBranch } : {}),
          ...(pendingRootLaunch.isNewWorktree ? { isNewWorktree: true } : {}),
          ...(thread.groupId ? { groupId: thread.groupId } : {}),
          ...(thread.groupName ? { groupName: thread.groupName } : {}),
          // An explicit title (fork/handoff inherit the source's) is
          // authoritative host-side; without it the host derives a new one.
          ...(thread.title ? { title: thread.title } : {}),
          ...(clientContext ? { clientContext } : {}),
          ...(supportsLaunchMetadata
            ? {
                ...(thread.workspaceId && host.sharesClientWorkspaces
                  ? { workspaceId: thread.workspaceId }
                  : {}),
                initialSize,
                ...(parentThreadId ? { parentThreadId } : {}),
                ...(thread.prNumber ? { prNumber: thread.prNumber } : {}),
              }
            : {}),
        };
      }
      // The exact operation is retained BEFORE it is sent, so an uncertain
      // outcome (which may already have started the provider) keeps the same
      // id and body for an explicit retry; the host receipt then replays or
      // refuses that exact operation instead of running a second launch.
      retainPendingThreadLaunch(thread.id, {
        isNewWorktree: pendingRootLaunch.isNewWorktree,
        commandId: pendingRootLaunch.commandId,
        ...(pendingRootLaunch.metadataCreated ? { metadataCreated: true } : {}),
        replay: launchInput,
      });
      try {
        const captured = launchInput;
        await withThreadConfigSubmission(
          thread.id,
          captured.config,
          () => startHostThread(host, captured, { commandId: pendingRootLaunch.commandId }),
          (error) =>
            !isRemoteCommandOutcomeUncertainError(error) &&
            (pendingRootLaunch.replay === undefined ||
              isRemoteCommandOutcomeAuthoritativelyResolved(error)),
        );
      } catch (error) {
        // The operation is retired ONLY when the host authoritatively resolved
        // it as a definite failure for this same command id (a recorded
        // `failed` receipt, answered as `command_failed`) or when this was a
        // first-ever attempt whose failure is classified definite (proven
        // pre-effect) — only then is a fresh operation genuinely new work.
        // While an uncertain episode exists, a locally raised error (e.g. the
        // loopback leg being down) or a generic 404/403 says nothing about the
        // earlier external effect, so the exact id and body stay retained.
        const hadUncertainEpisode = pendingRootLaunch.replay !== undefined;
        if (
          !isRemoteCommandOutcomeUncertainError(error) &&
          (!hadUncertainEpisode || isRemoteCommandOutcomeAuthoritativelyResolved(error))
        ) {
          rearmPendingThreadLaunch(thread.id, {
            metadataCreated: pendingRootLaunch.metadataCreated === true,
          });
        }
        throw error;
      }
      // The operation completed (or its recorded outcome replayed): the row is
      // host-owned now, so the create+launch intent is retired and a later
      // message on this thread is an ordinary send, never a relaunch.
      // Deletion can begin while provider startup awaits acknowledgement.
      // Join that cancellation before retiring its marker so the creator can
      // remove the completed worktree after confirmed host deletion.
      const removal = peekPendingThreadLaunch(thread.id)?.removal;
      if (removal && (await removal)) return;
      dropPendingThreadLaunch(thread.id);
      // Workspace assignment is a follow-up narrow command only when the start
      // body could not carry it (an unadvertised capability); Home threads keep
      // the workspace they were started in instead of becoming unfiled.
      if (
        !pendingRootLaunch.metadataCreated &&
        host.sharesClientWorkspaces &&
        thread.workspaceId &&
        launchInput.workspaceId === undefined
      ) {
        dispatchManagedRootThreadWorkspace(thread.id, thread.workspaceId);
      }
    } else if (host && !findExperimentByThreadId(thread.id)) {
      // The thread's host starts it through its host contract, whichever host
      // that is: the host resolves the MCP launch snapshot from its own
      // settings, and an empty relaunch only asks it to keep the thread
      // running (another client may already have brought it back). An
      // experiment candidate is started only by the experiment's executing
      // client, over the receipt-guarded procedure route below; the host
      // contract's thread start refuses candidates by design.
      const isEmptyRelaunch =
        !prompt && !segments?.length && !providerSwitch && !optimisticUserMessageItemId;
      automaticReopen = isEmptyRelaunch;
      await withThreadConfigSubmission(thread.id, startInput.config, () =>
        host.withClient((client) =>
          client.startThread({
            threadId: host.hostId,
            projectLocation: unprojectProjectLocation(projectLocation),
            ...startInput,
            ...(isEmptyRelaunch ? { ensureRunning: true as const } : {}),
            ...(startInput.segments ? { segments: host.toHostSegments(startInput.segments) } : {}),
          }),
        ),
      );
    } else {
      // An experiment candidate, or a row no host owns (a client runtime
      // without a host connection): start it through the bridge's
      // receipt-guarded procedure route.
      const isEmptyReconnect =
        !prompt &&
        !segments?.length &&
        !providerSwitch &&
        !optimisticUserMessageItemId &&
        (resumableSessionRef !== undefined ||
          (presentation === "gui" && thread.canResumeWithConfig));
      const bridge = readBridge();
      const payload = {
        threadId: thread.id,
        projectLocation,
        ...startInput,
        ...(startInput.segments
          ? { segments: downgradeProjectedThreadMentionSegments(startInput.segments) }
          : {}),
        ...mcpLaunchSnapshot,
      };
      automaticReopen = isEmptyReconnect;
      await withThreadConfigSubmission(thread.id, startInput.config, () =>
        isEmptyReconnect ? bridge.ensureThreadRunning(payload) : bridge.startThread(payload),
      );
    }
  } catch (error) {
    // The host may have started the session without being able to confirm it.
    // Reconcile once before surfacing uncertainty: if a fresh launch's host
    // row authoritatively settled into `status === "error"`, report that
    // definite failure directly instead of claiming the outcome is unknown.
    if (isRemoteCommandOutcomeUncertainError(error)) {
      releasePendingInput?.();
      releasePendingSwitch?.();
      const didReconcile = await reconcileThreadCommandOutcome(thread);
      const reconciled = useAppStore.getState().threads.find((row) => row.id === thread.id);
      if (
        didReconcile &&
        !providerSwitch &&
        !resumableSessionRef &&
        thread.status !== "error" &&
        reconciled?.status === "error" &&
        reconciled.sessionRef === undefined
      ) {
        rearmPendingThreadLaunch(thread.id, { metadataCreated: true });
        throw new RemoteClientError(
          reconciled.errorMessage || friendlyError(error),
          422,
          THREAD_LAUNCH_FAILED_REFUSAL_CODE,
          { cause: error, requestMayHaveCommitted: false },
        );
      }
      if (!automaticReopen) {
        notifyThreadCommandOutcomeUncertain();
        markDraftLaunchErrorNotified(error);
      }
    }
    throw error;
  }
  if (useAppStore.getState().provisioningWorktreeThreadIds?.[thread.id]) {
    useAppStore.getState().finishWorktreeProvisioning(thread.id);
  }
  captureThreadStarted(thread);
  if (prompt.length > 0 || (segments?.length ?? 0) > 0) {
    captureThreadPromptSubmitted(thread, prompt, segments, "initial");
  }
}

export async function startThreadFromDraft(
  project: Project,
  input: DraftStartInput,
  options: { replacePaneId?: string; preserveActiveGroup?: boolean } = {},
): Promise<DraftStartOutcome> {
  let result: "accepted" | "cancelled";
  try {
    result = await startThreadFromDraftPending(project, input, options);
  } catch (error) {
    await settleClientSubmission(
      input.clientSubmissionId,
      isRemoteCommandOutcomeUncertainError(error) ? "uncertain" : "failed",
    ).catch(() => undefined);
    throw error;
  }
  try {
    await settleClientSubmission(
      input.clientSubmissionId,
      result === "accepted" ? "accepted" : "failed",
    );
  } catch (error) {
    // The provider effect is already known. A client storage failure cannot
    // turn that accepted launch into a new retryable launch episode.
    await settleClientSubmission(input.clientSubmissionId, "uncertain").catch(() => undefined);
    throw clientDraftRetirementError(error, result === "accepted");
  }
  return result;
}

function draftLaunchMaterialization(
  project: Project,
  input: DraftStartInput,
): DraftLaunchMaterialization | undefined {
  const submissionId = input.clientSubmissionId;
  if (!submissionId || !hasStagedClientDraftAsset(input.segments)) return undefined;
  return {
    project,
    isTargetCurrent: draftTargetCurrentGuard(project),
    ...draftSubmissionUploadScope(submissionId),
  };
}

async function startThreadFromDraftPending(
  project: Project,
  input: DraftStartInput,
  options: { replacePaneId?: string; preserveActiveGroup?: boolean } = {},
): Promise<"accepted" | "cancelled"> {
  const {
    agentKind,
    config,
    prompt,
    segments,
    existingWorktreePath,
    worktreeBranch: requestedBranch,
    worktreeBaseBranch,
    worktreeIsNewBranch,
    worktreeTransferUncommitted,
    presentationMode,
    clientContext,
    repositoryLaunch,
  } = input;
  let worktreeBranch = requestedBranch;
  // Everything below runs on the project's host, so a mirrored remote project
  // can't launch while its server is unreachable. Bail before creating a
  // worktree we would then have to unwind.
  if (isRemoteProjectUnreachable(project)) {
    const message = i18n._(
      msg`This project's remote server is offline. Reconnect it to start a thread.`,
    );
    toast.danger(message);
    const offlineError = new Error(message);
    markDraftLaunchErrorNotified(offlineError);
    throw offlineError;
  }

  // A staged attachment of a durable draft submission uploads inside the launch,
  // after the pane has switched to the new thread, never before it.
  const draftMaterialization = draftLaunchMaterialization(project, input);

  const isHomeScope = isHomeProject(project);
  // The new row's identity on the project's host (a paired host's rows carry
  // projected ids). A project no host owns keeps the client-chosen id.
  const projectHost = entityHost(project);
  const rowIdentity = projectHost
    ? projectHost.projectThreadRow(input.threadId ?? crypto.randomUUID())
    : input.threadId
      ? { threadId: input.threadId }
      : {};

  const nextDraftConfig = buildProjectDraftConfig({
    agentKind,
    config,
    worktreeMode: !isHomeScope && worktreeIsNewBranch === true,
  });
  useAppStore.getState().updateProjectDraftConfig(project.id, nextDraftConfig);
  dispatchProjectDraftConfig(project.id, nextDraftConfig);

  let worktreePath = isHomeScope ? undefined : existingWorktreePath;
  let isNewWorktree = false;
  let worktreeRepositories: readonly WorktreeRepository[] | undefined;
  const createsWorktree = !isHomeScope && !worktreePath && !!requestedBranch;
  const pendingThread = createsWorktree
    ? createDraftThread({
        ...rowIdentity,
        project,
        agentKind,
        config,
        prompt,
        ...(segments ? { segments } : {}),
        ...(presentationMode ? { presentationMode } : {}),
        worktreeBranch: requestedBranch,
        worktreeProvisioning: true,
        isNewWorktree: true,
        options,
      })
    : undefined;
  const pendingUserMessageItemId = pendingThread
    ? (peekPendingThreadLaunch(pendingThread.id)?.replay?.userMessageItemId ??
      appendOptimisticInitialUserMessage(pendingThread, prompt, segments))
    : undefined;
  if (pendingThread) {
    try {
      if (!(await prepareDraftThread(pendingThread, project, prompt, segments))) return "cancelled";
    } catch (error) {
      markThreadLaunchFailed(pendingThread.id, error);
      toast.danger(friendlyError(error));
      markDraftLaunchErrorNotified(error);
      throw error;
    }
  }
  if (!isHomeScope && !worktreePath && worktreeBranch) {
    try {
      if (repositoryLaunch && pendingThread) {
        const result = await createThreadRepositoryWorktree(
          project,
          pendingThread.id,
          repositoryLaunch,
        );
        worktreePath = result.worktreePath;
        worktreeBranch = result.branch;
        worktreeRepositories = result.repositories;
      } else {
        const result = await createWorktree(project, {
          ...threadWorktreeCreationOptions({
            ...(worktreeBaseBranch ? { startPoint: worktreeBaseBranch } : {}),
            createBranch: worktreeIsNewBranch ?? false,
            transferUncommitted: worktreeTransferUncommitted ?? false,
          }),
          branch: worktreeBranch,
        });
        worktreePath = result.path;
        if (worktreeTransferUncommitted && result.changesTransferred === false) {
          toast.danger(
            i18n._(
              msg`Couldn't copy your uncommitted changes into the new worktree — they remain on the current branch.`,
            ),
          );
        }
      }
      isNewWorktree = true;
    } catch (error) {
      console.error("[renderer] failed to create worktree:", error);
      const message = friendlyError(error);
      if (pendingThread) {
        const store = useAppStore.getState();
        store.applyRuntimeEvent(pendingThread.id, {
          type: "error",
          threadId: pendingThread.id,
          message,
        });
        store.updateThreadRuntime(pendingThread.id, {
          status: "error",
          attention: "error",
          errorMessage: message,
          canResumeWithConfig: false,
        });
      }
      if (isRemoteCommandOutcomeUncertainError(error)) {
        notifyThreadCommandOutcomeUncertain();
      } else {
        toast.danger(message);
      }
      markDraftLaunchErrorNotified(error);
      throw error;
    }
  }

  if (pendingThread && worktreePath) {
    const store = useAppStore.getState();
    const preparationRemoval = peekPendingThreadLaunch(pendingThread.id)?.removal;
    if (preparationRemoval && (await preparationRemoval)) {
      await performWorktreeRemoval(project, worktreePath, worktreeBranch);
      return "cancelled";
    }
    const currentThread = store.threads.find((thread) => thread.id === pendingThread.id);
    if (!currentThread) {
      await performWorktreeRemoval(project, worktreePath, worktreeBranch);
      return "cancelled";
    }
    {
      // Launch inline, never via the view-consumed launch queue: a queued
      // launch fires only when a mounted ThreadView consumes it, so switching
      // or closing the pane while the worktree provisions would leave the
      // agent silently never started. The launch must not depend on the view.
      try {
        await setThreadWorktree(pendingThread.id, worktreePath, worktreeBranch, {
          preserveProvisioning: true,
        });
        const removal = peekPendingThreadLaunch(pendingThread.id)?.removal;
        if (removal && (await removal)) {
          await performWorktreeRemoval(project, worktreePath, worktreeBranch);
          return "cancelled";
        }
        const launchThread = useAppStore
          .getState()
          .threads.find((thread) => thread.id === pendingThread.id);
        if (!launchThread) {
          await performWorktreeRemoval(project, worktreePath, worktreeBranch);
          return "cancelled";
        }
        if (launchThread.archived) {
          useAppStore.getState().finishWorktreeProvisioning(pendingThread.id);
          useAppStore.getState().updateThreadRuntime(pendingThread.id, {
            status: "inactive",
            attention: "none",
            canResumeWithConfig: false,
          });
          return "cancelled";
        }
        await performDraftInitialThreadLaunch(project, {
          thread: launchThread,
          projectLocation: resolveProjectLocation(project.location, worktreePath),
          prompt,
          ...(segments ? { segments } : {}),
          ...(pendingUserMessageItemId ? { userMessageItemId: pendingUserMessageItemId } : {}),
          ...(clientContext ? { clientContext } : {}),
          ...(draftMaterialization ? { draftMaterialization } : {}),
          initialSize: DEFAULT_TERMINAL_SIZE,
        });
        if (!useAppStore.getState().threads.some((row) => row.id === pendingThread.id)) {
          await performWorktreeRemoval(project, worktreePath, worktreeBranch);
          return "cancelled";
        }
      } catch (error) {
        // Uncertain: the launch may have committed — keep the optimistic row
        // and the worktree; the launch action already reconciled once.
        if (isRemoteCommandOutcomeUncertainError(error)) throw error;
        const removal = peekPendingThreadLaunch(pendingThread.id)?.removal;
        if (
          (removal && (await removal)) ||
          !useAppStore.getState().threads.some((thread) => thread.id === pendingThread.id)
        ) {
          await performWorktreeRemoval(project, worktreePath, worktreeBranch);
          return "cancelled";
        }
        markThreadLaunchFailed(pendingThread.id, error);
        throw error;
      }
    }
  } else {
    const result = await launchDraftThread(
      {
        ...rowIdentity,
        project,
        agentKind,
        config,
        prompt,
        ...(segments ? { segments } : {}),
        ...(presentationMode ? { presentationMode } : {}),
        ...(worktreePath ? { worktreePath } : {}),
        ...(worktreeBranch ? { worktreeBranch } : {}),
        ...(clientContext ? { clientContext } : {}),
        isNewWorktree,
        options,
      },
      draftMaterialization,
    );
    if (result === "cancelled") return "cancelled";
  }

  if (worktreePath) {
    if (isNewWorktree) {
      if (worktreeRepositories) {
        initializeRepositoryWorktree(project, worktreePath, worktreeRepositories);
      } else {
        initializeCreatedWorktree(project, worktreePath);
      }
      // Let the new file panel submit its reads before the full refresh's
      // worktree and PR fan-out fills the host's HTTP connection slots.
      setTimeout(() => {
        const currentProject = useAppStore
          .getState()
          .projects.find((item) => item.id === project.id);
        if (currentProject) {
          void refreshGitProject(currentProject, "manual", "full");
        }
      }, 250);
    } else {
      void primeWorktreeGitState(project, worktreePath);
      void refreshGitProject({ id: project.id, location: project.location }, "manual", "full");
    }
  }
  return "accepted";
}

/**
 * Creates a draft's thread row and launches it on the project's host, whichever
 * host that is: the first prompt paints before host persistence, the row is
 * created on the host, then its first runtime launches inline (never via the
 * view-consumed launch queue, so the launch never depends on a mounted pane).
 */
async function launchDraftThread(
  launch: ThreadLaunchRequest,
  draftMaterialization?: DraftLaunchMaterialization,
): Promise<"started" | "cancelled"> {
  const thread = createDraftThread(launch);
  // Paint the first prompt before host persistence, exactly like the
  // worktree-provisioning path: a slow create round trip must not leave
  // the new pane empty while its first turn is already starting.
  const userMessageItemId =
    peekPendingThreadLaunch(thread.id)?.replay?.userMessageItemId ??
    launch.userMessageItemId ??
    appendOptimisticInitialUserMessage(thread, launch.prompt, launch.segments);
  // Launch inline, never via the view-consumed launch queue — the launch
  // must not depend on which pane is mounted (see the worktree path above).
  try {
    if (!(await prepareDraftThread(thread, launch.project, launch.prompt, launch.segments))) {
      return "cancelled";
    }
    const currentThread = useAppStore.getState().threads.find((row) => row.id === thread.id);
    if (!currentThread || currentThread.archived) return "cancelled";
    await performDraftInitialThreadLaunch(launch.project, {
      thread: currentThread,
      projectLocation: resolveProjectLocation(launch.project.location, launch.worktreePath),
      prompt: launch.prompt,
      ...(launch.segments ? { segments: launch.segments } : {}),
      ...(userMessageItemId ? { userMessageItemId } : {}),
      ...(launch.clientContext ? { clientContext: launch.clientContext } : {}),
      ...(draftMaterialization ? { draftMaterialization } : {}),
      initialSize: DEFAULT_TERMINAL_SIZE,
    });
  } catch (error) {
    // Uncertain: the launch may have committed — the launch action already
    // reconciled once; keep the optimistic row instead of an error status.
    if (isRemoteCommandOutcomeUncertainError(error)) throw error;
    if (useAppStore.getState().threads.some((row) => row.id === thread.id)) {
      markThreadLaunchFailed(thread.id, error);
    }
    throw error;
  }
  const remaining = useAppStore.getState().threads.find((row) => row.id === thread.id);
  return remaining && !remaining.archived ? "started" : "cancelled";
}

/** Surface a failed launch on the thread row (error item + error status). */
export function markThreadLaunchFailed(threadId: string, error: unknown): void {
  const store = useAppStore.getState();
  // The pending create+launch intent survives every failure: a definite
  // pre-effect failure was already re-armed as a fresh attempt by the launch
  // path, and an uncertain outcome keeps the SAME operation id and exact body
  // for an explicit retry. Only an authoritative removal drops the intent.
  const thread = store.threads.find((row) => row.id === threadId);
  const message = friendlyError(error);
  const existingIds = store.runtimeItemIdsByThread?.[threadId];
  const existingItems = store.runtimeItemsByIdByThread?.[threadId];
  let hasMatchingCurrentTurnError = false;
  if (existingIds && existingItems) {
    for (let index = existingIds.length - 1; index >= 0; index -= 1) {
      const item = existingItems[existingIds[index]!];
      if (!item) continue;
      if (item.type === "user_message") break;
      if (item.type === "error") {
        const payload = item.payload as { message?: string; severity?: string } | undefined;
        if (payload?.severity !== "warning" && payload?.message?.trim() === message.trim()) {
          hasMatchingCurrentTurnError = true;
          break;
        }
      }
    }
  }
  if (!hasMatchingCurrentTurnError) {
    store.applyRuntimeEvent(threadId, {
      type: "error",
      threadId,
      message,
    });
  }
  store.updateThreadRuntime(threadId, {
    status: "error",
    attention: "error",
    errorMessage: message,
    // A host-confirmed reference can arrive before the rejected launch RPC.
    // Preserve that earned recovery path instead of clearing it locally.
    canResumeWithConfig: thread?.canResumeWithConfig === true && thread.sessionRef !== undefined,
  });
}
