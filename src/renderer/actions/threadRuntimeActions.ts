import { withThreadConfigSubmission } from "./threadConfigSubmission";
import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";
import type {
  ProjectLocation,
  PromptSegment,
  QuestionAnswerItemPayload,
  RequestOutcome,
  SendThreadInputPayload,
  Thread,
  ThreadConfig,
  ThreadServerRequestId,
  TurnClientContext,
} from "@/shared/contracts";
import { toast } from "@heroui/react";
import { DEFAULT_TERMINAL_SIZE } from "@/shared/contracts";
import { isHomeProjectId } from "@/shared/homeScope";
import { friendlyError } from "@/shared/messages";
import { isUnknownThreadSessionError } from "@/shared/threadRelaunch";
import { resolveProjectLocation } from "@/shared/worktree";
import { buildPromptContentBlocks, hasSendablePromptContent } from "@/shared/promptContent";
import { readBridge } from "@/renderer/bridge";
import {
  captureThreadPromptSubmitted,
  threadProductProperties,
} from "@/renderer/analytics/posthog";
import { captureProductEvent } from "@/renderer/analytics/productAnalytics";
import { useAppStore } from "@/renderer/state/appStore";
import {
  notePendingThreadInputMessage,
  retainPendingThreadInput,
  threadInterruptedTurnStatements,
} from "@/renderer/state/pendingThreadInput";
import { captureFileCheckpoint } from "@/renderer/state/fileCheckpointActions";
import { hostRunsOnThisMachine } from "@/renderer/state/hostLocality";
import { bridgeThreadInputSegments } from "@/renderer/state/remoteProjection";
import {
  isRemoteCommandOutcomeUncertainError,
  notifyThreadCommandOutcomeUncertain,
  reconcileThreadCommandOutcome,
} from "./threadCommandOutcomeActions";
import { peekPendingThreadLaunch } from "@/renderer/state/threadLaunchIntents";
import { performInitialThreadLaunch } from "./threadLaunchActions";
import {
  paintOptimisticModelSwitch,
  takePreparedOptimisticThreadInput,
  type PreparedOptimisticThreadInput,
} from "./optimisticThreadInput";
import type { ThreadInputDelivery } from "@/renderer/state/threadInputDelivery";

/** Resolve a thread and its on-disk project location from the store. */
function resolveThreadProjectLocation(
  threadId: string,
): { thread: Thread; projectLocation: ProjectLocation } | undefined {
  const state = useAppStore.getState();
  const thread = state.threads.find((item) => item.id === threadId);
  if (!thread) return undefined;
  const project = state.projects.find((item) => item.id === thread.projectId);
  if (!project) return undefined;
  return { thread, projectLocation: resolveProjectLocation(project.location, thread.worktreePath) };
}

/** Minimal transport a prompt submit needs; runtime adapters inject either the
 * local IPC bridge or the authenticated remote client. */
export interface ThreadInputTransport {
  sendThreadInput: (payload: SendThreadInputPayload) => Promise<unknown>;
}

/**
 * Submit a prompt to a running thread — the single implementation behind the
 * local action ({@link submitThreadInput}) and remote browser prompt sends.
 * Optimistically paints the user_message for GUI threads (the
 * supervisor reuses the same item id, so the live event dedupes), flips the
 * runtime to "working", runs the injected checkpoint capture (desktop-only),
 * then forwards the prompt over the injected transport. A definite failure
 * rolls back the optimistic working-state flip and forces the active turn
 * closed. An uncertain outcome (the host's typed `command_outcome_uncertain`
 * 409, i.e. the command may have committed) keeps the optimistic paint and
 * working state, runs exactly one bounded authoritative read, never resends,
 * and still rejects with the original error so promise-chained UI can tell the
 * two apart and never paints a definite failure.
 */
export async function performThreadInputSubmit(input: {
  thread: Thread;
  prompt: string;
  segments?: PromptSegment[];
  questionAnswer?: QuestionAnswerItemPayload;
  /**
   * The app sends this prompt on the user's behalf because they typed nothing
   * (the resume after a machine move). The painted user_message carries
   * `automatic: true` so no client shows it as a chat bubble.
   */
  automaticPrompt?: boolean;
  /** Per-turn context the submitting surface captured (never painted). */
  clientContext?: TurnClientContext;
  /** Pre-painted optimistic input created synchronously when the user hit Send. */
  optimisticInput?: PreparedOptimisticThreadInput;
  transport: ThreadInputTransport;
  /** Desktop-only: capture a file checkpoint keyed to the optimistic user message. */
  captureCheckpoint?: (checkpointItemId: string) => Promise<void>;
  /**
   * Relaunch the thread and deliver this prompt as the resumed session's first
   * input. Called only when the host has no session left for a thread that is
   * still resumable, so the prompt is never dropped.
   */
  resumeLaunch?: (args: {
    prompt: string;
    segments?: PromptSegment[];
    userMessageItemId?: string;
    modelSwitchItemId?: string;
    previousTurnModel?: string;
    questionAnswer?: QuestionAnswerItemPayload;
    automaticPrompt?: boolean;
    clientContext?: TurnClientContext;
  }) => Promise<void>;
}): Promise<void> {
  const releasePendingInput = input.optimisticInput
    ? input.optimisticInput.releasePendingInput
    : input.thread.presentationMode === "gui" &&
        hasSendablePromptContent(input.prompt, input.segments)
      ? retainPendingThreadInput(input.thread)
      : undefined;
  try {
    await performThreadInputSubmitPending(input, releasePendingInput);
  } catch (error) {
    releasePendingInput?.();
    throw error;
  }
}

async function performThreadInputSubmitPending(
  input: Parameters<typeof performThreadInputSubmit>[0],
  releasePendingInput: (() => Thread | undefined) | undefined,
): Promise<void> {
  const { thread, prompt, segments, questionAnswer, clientContext, transport } = input;
  const automaticPrompt = input.automaticPrompt === true;
  // The composer can paint "working" before this action resolves the current row.
  const threadBeforeSubmit = input.optimisticInput?.threadBeforeSubmit ?? thread;

  // Optimistic user_message for GUI threads: paint the typed prompt
  // into the chat pane synchronously so it shows before the IPC
  // round-trip + (for first prompts) ACP handshake completes. The
  // supervisor reuses the same item id end-to-end so duplicates are
  // dropped by the renderer's per-id dedupe in `applyRuntimeEvent`.
  const presentation = thread.presentationMode ?? "terminal";
  let optimisticUserMessageItemId = input.optimisticInput?.userMessageItemId;
  let optimisticModelSwitchItemId = input.optimisticInput?.modelSwitchItemId;
  let optimisticPreviousTurnModel = input.optimisticInput?.previousTurnModel;
  let markedWorking = input.optimisticInput !== undefined;
  const interruptedTurnStatementsAtSend =
    input.optimisticInput?.interruptedTurnStatementsAtSend ??
    threadInterruptedTurnStatements(thread.id);
  const store = useAppStore.getState();
  if (input.optimisticInput) {
    if (segments !== undefined) {
      store.applyRuntimeEvent(thread.id, {
        type: "item.updated",
        threadId: thread.id,
        itemId: input.optimisticInput.userMessageItemId,
        payload: {
          content: buildPromptContentBlocks(prompt, segments),
          ...(questionAnswer ? { questionAnswer } : {}),
          ...(thread.config.model?.trim() ? { model: thread.config.model } : {}),
          clientInputDelivery: "pending",
        },
      });
    }
  } else if (presentation === "gui" && hasSendablePromptContent(prompt, segments)) {
    optimisticUserMessageItemId = `user-${crypto.randomUUID()}`;
    notePendingThreadInputMessage(thread.id, optimisticUserMessageItemId);
    const modelSwitch = paintOptimisticModelSwitch(thread);
    optimisticModelSwitchItemId = modelSwitch?.itemId;
    optimisticPreviousTurnModel = modelSwitch?.fromModel;
    store.applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: optimisticUserMessageItemId,
      itemType: "user_message",
      payload: {
        content: buildPromptContentBlocks(prompt, segments),
        ...(questionAnswer ? { questionAnswer } : {}),
        ...(thread.config.model?.trim() ? { model: thread.config.model } : {}),
        ...(automaticPrompt ? { automatic: true } : {}),
        clientInputDelivery: "pending",
      },
    });
    store.applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: optimisticUserMessageItemId,
    });
    store.updateThreadRuntime(thread.id, {
      status: "working",
      attention: "working",
      canResumeWithConfig: thread.canResumeWithConfig,
      ...(thread.sessionRef ? { sessionRef: thread.sessionRef } : {}),
    });
    markedWorking = true;
  }
  const markDelivery = (delivery: ThreadInputDelivery): void => {
    if (!optimisticUserMessageItemId) return;
    store.applyRuntimeEvent(thread.id, {
      type: "item.updated",
      threadId: thread.id,
      itemId: optimisticUserMessageItemId,
      payload: { clientInputDelivery: delivery },
    });
  };
  const rollbackOptimisticWorking = (previous: Thread, resumeFailed = false): void => {
    if (!markedWorking) return;
    markDelivery("failed");
    // A Stop, or a turn that did start, makes the host state the marker while
    // this send is pending; that decides whether the turn can be resumed.
    const hostStatedMarker =
      threadInterruptedTurnStatements(thread.id) !== interruptedTurnStatementsAtSend;
    store.updateThreadRuntime(thread.id, {
      status: resumeFailed ? "error" : previous.status,
      attention: resumeFailed ? "error" : previous.attention,
      canResumeWithConfig: thread.canResumeWithConfig,
      // The message never became a turn, so it can still be resumed.
      ...(!hostStatedMarker
        ? { interruptedTurn: resumeFailed ? "error" : (previous.interruptedTurn ?? null) }
        : {}),
      forceCloseActiveTurn: true,
      ...(thread.sessionRef ? { sessionRef: thread.sessionRef } : {}),
    });
  };
  const updatedAtBeforeSend =
    useAppStore.getState().threads.find((row) => row.id === thread.id)?.updatedAt ??
    thread.updatedAt;
  const pendingInitialLaunch =
    input.resumeLaunch !== undefined &&
    thread.sessionRef === undefined &&
    peekPendingThreadLaunch(thread.id) !== undefined;
  if (pendingInitialLaunch && input.resumeLaunch) {
    const connectionToken =
      presentation === "gui" ? store.beginThreadConnecting(thread.id) : undefined;
    try {
      releasePendingInput?.();
      await input.resumeLaunch({
        prompt,
        ...(segments ? { segments } : {}),
        ...(optimisticUserMessageItemId ? { userMessageItemId: optimisticUserMessageItemId } : {}),
        ...(optimisticModelSwitchItemId ? { modelSwitchItemId: optimisticModelSwitchItemId } : {}),
        ...(optimisticPreviousTurnModel ? { previousTurnModel: optimisticPreviousTurnModel } : {}),
        ...(clientContext ? { clientContext } : {}),
        ...(questionAnswer ? { questionAnswer } : {}),
        ...(automaticPrompt ? { automaticPrompt: true } : {}),
      });
    } catch (resumeError) {
      if (isRemoteCommandOutcomeUncertainError(resumeError)) {
        markDelivery("uncertain");
        throw resumeError;
      }
      rollbackOptimisticWorking(threadBeforeSubmit, true);
      throw resumeError;
    } finally {
      if (connectionToken) store.finishThreadConnecting(thread.id, connectionToken);
    }
    markDelivery("accepted");
    const currentAfterResume = useAppStore.getState().threads.find((row) => row.id === thread.id);
    if ((currentAfterResume?.updatedAt ?? thread.updatedAt) === updatedAtBeforeSend) {
      store.touchThread(thread.id);
    }
    return;
  }
  try {
    if (optimisticUserMessageItemId && input.captureCheckpoint) {
      await input.captureCheckpoint(optimisticUserMessageItemId);
    }
    const wireSegments = bridgeThreadInputSegments(thread, segments);
    await withThreadConfigSubmission(thread.id, thread.config, () =>
      transport.sendThreadInput({
        threadId: thread.id,
        prompt,
        ...(wireSegments ? { segments: wireSegments } : {}),
        config: thread.config,
        ...(optimisticUserMessageItemId ? { userMessageItemId: optimisticUserMessageItemId } : {}),
        ...(optimisticModelSwitchItemId ? { modelSwitchItemId: optimisticModelSwitchItemId } : {}),
        ...(questionAnswer ? { questionAnswer } : {}),
        ...(automaticPrompt ? { automaticPrompt: true } : {}),
        ...(clientContext ? { clientContext } : {}),
      }),
    );
  } catch (error) {
    // The host could not establish whether the command committed. Keep the
    // optimistic paint and working state, explain the uncertainty, and run
    // exactly one bounded authoritative read — never a resend. The original
    // error still propagates so callers classify it instead of painting a
    // definite failure.
    if (isRemoteCommandOutcomeUncertainError(error)) {
      markDelivery("uncertain");
      releasePendingInput?.();
      notifyThreadCommandOutcomeUncertain();
      await reconcileThreadCommandOutcome(thread);
      throw error;
    }
    // The host session is gone (thread unloaded, supervisor restarted) but the
    // thread can still be resumed: relaunch it with this prompt instead of
    // dropping it. The optimistic paint stays — the relaunch reuses its item id.
    if (
      input.resumeLaunch &&
      isUnknownThreadSessionError(error) &&
      (thread.sessionRef || thread.canResumeWithConfig)
    ) {
      const connectionToken =
        presentation === "gui" ? store.beginThreadConnecting(thread.id) : undefined;
      try {
        // The relaunch owns the same prompt's admission from this point.
        releasePendingInput?.();
        await input.resumeLaunch({
          prompt,
          ...(segments ? { segments } : {}),
          ...(optimisticUserMessageItemId
            ? { userMessageItemId: optimisticUserMessageItemId }
            : {}),
          ...(optimisticModelSwitchItemId
            ? { modelSwitchItemId: optimisticModelSwitchItemId }
            : {}),
          ...(optimisticPreviousTurnModel
            ? { previousTurnModel: optimisticPreviousTurnModel }
            : {}),
          ...(clientContext ? { clientContext } : {}),
          ...(questionAnswer ? { questionAnswer } : {}),
          ...(automaticPrompt ? { automaticPrompt: true } : {}),
        });
      } catch (resumeError) {
        // The relaunch already reconciled an uncertain start (and never
        // resends); rolling back here would force-close a turn that may exist.
        if (isRemoteCommandOutcomeUncertainError(resumeError)) {
          markDelivery("uncertain");
          throw resumeError;
        }
        rollbackOptimisticWorking(threadBeforeSubmit, true);
        throw resumeError;
      } finally {
        if (connectionToken) store.finishThreadConnecting(thread.id, connectionToken);
      }
      // The relaunch captures its own prompt-submitted event.
      markDelivery("accepted");
      const currentAfterResume = useAppStore.getState().threads.find((row) => row.id === thread.id);
      if ((currentAfterResume?.updatedAt ?? thread.updatedAt) === updatedAtBeforeSend) {
        store.touchThread(thread.id);
      }
      return;
    }
    // Admission must settle before the rollback notifies store subscribers.
    const rollback = releasePendingInput?.();
    if (rollback) rollbackOptimisticWorking(rollback);
    else markDelivery("failed");
    throw error;
  }
  markDelivery("accepted");
  if (threadBeforeSubmit.status === "working") {
    // Native in-place input may keep the same turn and emit no new working
    // admission. Release only this accepted input, then read live state so a
    // completion that raced the send acknowledgement can settle the renderer.
    releasePendingInput?.();
    await reconcileThreadCommandOutcome(thread);
  }
  captureThreadPromptSubmitted(thread, prompt, segments);
  const currentAfterSend = useAppStore.getState().threads.find((row) => row.id === thread.id);
  if ((currentAfterSend?.updatedAt ?? thread.updatedAt) === updatedAtBeforeSend) {
    store.touchThread(thread.id);
  }
}

/**
 * Desktop entry point: resolves the thread and its project location from the
 * store, then submits over the host-routed bridge with checkpoint capture.
 *
 * Extracted byte-for-byte from the former ThreadPane.onSubmitInput inline
 * handler — this is the app's most critical action.
 */
export async function submitThreadInput(
  threadId: string,
  prompt: string,
  segments?: PromptSegment[],
  options: {
    clientContext?: TurnClientContext | undefined;
    questionAnswer?: QuestionAnswerItemPayload;
    /** The app sends this prompt for the user; see {@link performThreadInputSubmit}. */
    automaticPrompt?: boolean;
  } = {},
): Promise<void> {
  const optimisticInput = takePreparedOptimisticThreadInput(threadId);
  const resolved = resolveThreadProjectLocation(threadId);
  if (!resolved) {
    optimisticInput?.abortBeforeDispatch();
    throw new Error(i18n._(msg`Thread not found.`));
  }
  const { thread, projectLocation } = resolved;
  await performThreadInputSubmit({
    thread,
    prompt,
    ...(segments ? { segments } : {}),
    ...(options.clientContext ? { clientContext: options.clientContext } : {}),
    ...(options.questionAnswer ? { questionAnswer: options.questionAnswer } : {}),
    ...(options.automaticPrompt ? { automaticPrompt: true } : {}),
    ...(optimisticInput ? { optimisticInput } : {}),
    transport: readBridge(),
    resumeLaunch: async (resume) => {
      // Re-resolve the thread: the pre-send snapshot can miss a sessionRef
      // discovered since, and the resume payload must carry the latest one.
      // Abort if the thread or project disappeared (or changed ownership)
      // between send and resume — relaunching a deleted row would recreate it.
      const latest = resolveThreadProjectLocation(threadId);
      if (!latest || hostRunsOnThisMachine(latest.thread) !== hostRunsOnThisMachine(thread))
        throw new Error(i18n._(msg`Thread not found.`));
      await performInitialThreadLaunch({
        thread: latest.thread,
        projectLocation: latest.projectLocation,
        prompt: resume.prompt,
        ...(resume.segments ? { segments: resume.segments } : {}),
        ...(resume.userMessageItemId ? { userMessageItemId: resume.userMessageItemId } : {}),
        ...(resume.modelSwitchItemId ? { modelSwitchItemId: resume.modelSwitchItemId } : {}),
        ...(resume.previousTurnModel ? { previousTurnModel: resume.previousTurnModel } : {}),
        ...(resume.questionAnswer ? { questionAnswer: resume.questionAnswer } : {}),
        ...(resume.automaticPrompt ? { automaticPrompt: true } : {}),
        ...(resume.clientContext ? { clientContext: resume.clientContext } : {}),
        initialSize: DEFAULT_TERMINAL_SIZE,
      });
    },
    // `createFileCheckpoint` is routed to the thread's owning host like every
    // other thread operation, so the snapshot is taken wherever the files live.
    captureCheckpoint: async (checkpointItemId: string) => {
      if (isHomeProjectId(thread.projectId)) return;
      await captureFileCheckpoint({
        threadId: thread.id,
        checkpointItemId,
        projectLocation,
      });
    },
  });
}

/**
 * Forward a runtime approval/elicitation response to the supervisor, then mark
 * the thread as recently touched so it stays sorted at the top of the sidebar.
 */
export async function resolveThreadServerRequest(
  threadId: string,
  input: {
    requestId: ThreadServerRequestId;
    method: string;
    response: unknown;
    analytics?: {
      outcome: RequestOutcome;
      requestType: string;
    };
  },
): Promise<void> {
  const store = useAppStore.getState();
  const thread = store.threads.find((candidate) => candidate.id === threadId);
  await readBridge().resolveThreadServerRequest({
    threadId,
    requestId: input.requestId,
    method: input.method,
    response: input.response,
  });
  if (input.analytics) {
    captureProductEvent("thread.request_resolved", {
      ...(thread ? threadProductProperties(thread) : {}),
      outcome: input.analytics.outcome,
      request_type: input.analytics.requestType,
    });
  }
  store.touchThread(threadId);
}

/**
 * Apply a config change (model, mode, effort, MCP toggles, …) to a thread. If
 * the thread was in an error state, clearing it now lets the user see the
 * header status return to normal (non-red) as they've taken action to address
 * the failure (e.g. by switching models).
 */
export function changeThreadConfig(threadId: string, config: ThreadConfig): void {
  const state = useAppStore.getState();
  const thread = state.threads.find((item) => item.id === threadId);
  if (!thread) return;
  state.updateThreadConfig(thread.id, config);
  if (thread.status === "error") {
    state.updateThreadRuntime(thread.id, {
      status: "idle",
      attention: "none",
      canResumeWithConfig: thread.canResumeWithConfig,
      ...(thread.sessionRef ? { sessionRef: thread.sessionRef } : {}),
    });
  }
}

/**
 * Drop a queued steer message through either local or remote transport. The
 * strip disappears immediately; a failed request puts the message back unless
 * the host has since staged a different one.
 */
const provisionalSteerTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearProvisionalSteerTimer(threadId: string): void {
  const timer = provisionalSteerTimers.get(threadId);
  if (timer !== undefined) {
    clearTimeout(timer);
    provisionalSteerTimers.delete(threadId);
  }
}

export function clearThreadPendingSteer(threadId: string): void {
  clearProvisionalSteerTimer(threadId);
  const state = useAppStore.getState();
  const previous = state.pendingSteerByThreadId[threadId];
  state.clearAllPendingSteer(threadId);
  void readBridge()
    .clearPendingSteer({ threadId })
    .catch((error: unknown) => {
      console.error("[thread] failed to clear pending steer", error);
      const current = useAppStore.getState();
      if (previous && !current.pendingSteerByThreadId[threadId]) {
        current.setPendingSteer(threadId, previous);
      }
      toast.danger(friendlyError(error));
    });
}

let optimisticSteerSequence = 0;
/** Drops a provisional steer strip if the host never sends its own event. */
const PROVISIONAL_STEER_FALLBACK_MS = 3_000;

export async function setThreadPendingSteer(
  thread: Thread,
  prompt: string,
  segments: PromptSegment[] | undefined,
  clientContext?: TurnClientContext,
): Promise<void> {
  clearProvisionalSteerTimer(thread.id);
  const wireSegments = bridgeThreadInputSegments(thread, segments);
  // Show the staged strip before the round trip. The host's `thread-pending-steer`
  // event replaces this provisional entry (it carries the real id).
  const provisionalId = `optimistic-steer-${++optimisticSteerSequence}`;
  const state = useAppStore.getState();
  const previous = state.pendingSteerByThreadId[thread.id];
  state.setPendingSteer(thread.id, {
    id: provisionalId,
    prompt,
    ...(wireSegments ? { segments: wireSegments } : {}),
    stagedAt: Date.now(),
  });
  try {
    await readBridge().setPendingSteer({
      threadId: thread.id,
      prompt,
      ...(wireSegments ? { segments: wireSegments } : {}),
      config: thread.config,
      ...(clientContext ? { clientContext } : {}),
    });
  } catch (error) {
    const current = useAppStore.getState();
    if (current.pendingSteerByThreadId[thread.id]?.id === provisionalId) {
      current.setPendingSteer(thread.id, previous ?? null);
    }
    throw error;
  }
  // The host's event may arrive after this reply on a remote connection; keep
  // the provisional strip until it does, and drop it only if it never comes.
  const timer = setTimeout(() => {
    if (provisionalSteerTimers.get(thread.id) === timer) {
      provisionalSteerTimers.delete(thread.id);
    }
    const current = useAppStore.getState();
    if (current.pendingSteerByThreadId[thread.id]?.id === provisionalId) {
      current.setPendingSteer(thread.id, null);
    }
  }, PROVISIONAL_STEER_FALLBACK_MS);
  provisionalSteerTimers.set(thread.id, timer);
}
