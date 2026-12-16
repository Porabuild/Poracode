import { isDeepStrictEqual } from "node:util";
import {
  resolveProviderRuntimeStart,
  savedProviderRuntimeRefusal,
} from "@/shared/providerRuntimeSelection";
import { isHostResourceAdmissionRefusal } from "@/shared/hostResourceAdmission";
import {
  THREAD_LAUNCH_FAILED_REFUSAL_CODE,
  THREAD_READ_UNAVAILABLE_REFUSAL_CODE,
  isThreadLaunchFailedRefusal,
  isThreadReadUnavailableRefusal,
} from "@/shared/threadLaunchRefusal";
import { WorkspaceLaunchUnavailableError } from "@/shared/threadWorkspaceRefusal";
import type {
  RemoteThreadCommand,
  StartThreadPayload,
  StartThreadResult,
  Thread,
  ThreadStatusSource,
} from "@/shared/contracts";
import { dbRetargetThread } from "@/host/db";
import { RemoteHttpError } from "../auth";
import type { RemoteServerContext } from "./context";

const remoteThreadSwitchTails = new Map<string, Promise<void>>();

async function serializeRemoteThreadSwitch<Result>(
  threadId: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  const previous = remoteThreadSwitchTails.get(threadId) ?? Promise.resolve();
  const run = previous.then(operation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  remoteThreadSwitchTails.set(threadId, tail);
  try {
    return await run;
  } finally {
    if (remoteThreadSwitchTails.get(threadId) === tail) {
      remoteThreadSwitchTails.delete(threadId);
    }
  }
}

/**
 * Continue an existing thread under a different provider (the `providerSwitch`
 * variant of `/api/threads/start`). The durable row must name the new provider
 * BEFORE the supervisor call: the supervisor emits the new session's first
 * state events during the awaited call, and `persistThreadStateEvent` drops
 * any state whose `agentKind` disagrees with the row. The renderer retarget
 * follows the durable change. The caller runs this inside its idempotent
 * closure, so a replayed command id returns the stored response without
 * repeating any of it.
 * `markDispatched` is invoked at the first real effect — after the pre-effect
 * validation below, immediately before the row retarget — so a pure rejection
 * never marks the command dispatched.
 */
export async function applyRemoteThreadSwitch(
  ctx: RemoteServerContext,
  supervisorPayload: StartThreadPayload & { threadId: string },
  markDispatched: () => void,
  prepared?: {
    admit: () => Promise<void>;
    assertCheckoutCurrent: () => Promise<unknown>;
  },
  trustedUserPrompt = false,
): Promise<StartThreadResult> {
  const { threadId } = supervisorPayload;
  const run = async () => {
    if (prepared) await prepared.admit();
    const controlIsCurrent = ctx.options.captureThreadControlState?.(threadId, 0);
    const { previous, switched } = await retargetRemoteThreadForSwitch(
      supervisorPayload,
      markDispatched,
      prepared !== undefined,
    );
    const target = {
      ...supervisorPayload,
      agentKind: switched.agentKind,
      config: switched.config,
      presentationMode: switched.presentationMode,
    };
    await Promise.resolve()
      .then(() =>
        ctx.options.dispatchThreadCommand?.(switchRetargetCommand(target, previous.projectId)),
      )
      .catch((error: unknown) => {
        console.warn("[remote] provider switch projection failed:", error);
      });
    let result: StartThreadResult;
    let refusedBeforeLaunch = false;
    const reviewLaunch = prepared
      ? async () => {
          try {
            await prepared.assertCheckoutCurrent();
          } catch (error) {
            refusedBeforeLaunch = true;
            throw error;
          }
        }
      : undefined;
    const admitLaunch = () => {
      try {
        if (controlIsCurrent && !controlIsCurrent()) {
          throw new Error("A newer thread control cancelled the switch.");
        }
      } catch (error) {
        refusedBeforeLaunch = true;
        throw error;
      }
    };
    try {
      const launch = prepared
        ? {
            ...target,
            ...ctx.options.resolveMcpLaunchSnapshot?.(
              previous.projectId,
              target.config.mcpServerOverrides,
            ),
          }
        : target;
      if (ctx.options.runThreadMutation) {
        result = await ctx.options.callSupervisor("startThread", launch, {
          skipThreadMutation: true,
          assertLaunchCurrent: admitLaunch,
          ...(reviewLaunch ? { reviewLaunch } : {}),
          ...(trustedUserPrompt ? { trustedUserPrompt: true } : {}),
        });
      } else {
        await reviewLaunch?.();
        admitLaunch();
        result = await ctx.options.callSupervisor(
          "startThread",
          launch,
          trustedUserPrompt ? { trustedUserPrompt: true } : undefined,
        );
      }
    } catch (error) {
      // The MCP receipt must retain the target row when the supervisor could
      // have accepted the launch before its reply was lost.
      if (
        prepared &&
        !refusedBeforeLaunch &&
        !(error instanceof WorkspaceLaunchUnavailableError) &&
        !isPlainThreadStartPreEffectFailure(error)
      ) {
        try {
          ctx.publishThreadsChanged([threadId]);
        } catch (publishError) {
          console.warn(
            "[remote] uncertain provider switch catalog publication failed:",
            publishError,
          );
        }
        throw error;
      }
      await restoreFailedSwitch(
        ctx,
        previous,
        switched,
        supervisorPayload.prompt,
        refusedBeforeLaunch ||
          error instanceof WorkspaceLaunchUnavailableError ||
          isPlainThreadStartPreEffectFailure(error),
      ).catch((restoreError: unknown) =>
        console.warn("[remote] provider switch restore failed:", restoreError),
      );
      throw error;
    }
    try {
      ctx.publishThreadsChanged([threadId]);
    } catch (error) {
      console.warn("[remote] provider switch committed but catalog publication failed:", error);
    }
    return result;
  };
  return ctx.options.runThreadMutation
    ? ctx.options.runThreadMutation(threadId, run)
    : serializeRemoteThreadSwitch(threadId, run);
}

async function restoreFailedSwitch(
  ctx: RemoteServerContext,
  previous: Thread,
  switched: Thread,
  prompt: string,
  launchRefused: boolean,
): Promise<void> {
  const restored = await dbRetargetThread(switched.id, (current) => {
    if (
      current.createdAt !== switched.createdAt ||
      current.agentKind !== switched.agentKind ||
      current.agentInstanceId !== switched.agentInstanceId ||
      current.presentationMode !== switched.presentationMode ||
      current.sessionRef !== undefined ||
      !isDeepStrictEqual(current.config, switched.config)
    )
      return undefined;
    const {
      agentInstanceId: _discardedInstance,
      slashCommands: _discardedCommands,
      sessionConfigOptions: _discardedOptions,
      errorMessage: _discardedError,
      threadStatusSource: _discardedStatusSource,
      presentationMode: _discardedPresentation,
      activeTurnStartedAt: _closedTurn,
      interruptedTurn: _interruptedTurn,
      ...metadata
    } = current;
    // A confirmed refusal leaves the source session alone. A retired reference
    // remains evidence of the original session even when it cannot be resumed.
    const retainReference = launchRefused || savedProviderRuntimeRefusal(previous) !== undefined;
    return {
      ...metadata,
      agentKind: previous.agentKind,
      ...(previous.agentInstanceId !== undefined
        ? { agentInstanceId: previous.agentInstanceId }
        : {}),
      config: previous.config,
      ...(retainReference && previous.sessionRef ? { sessionRef: previous.sessionRef } : {}),
      ...(previous.threadStatusSource ? { threadStatusSource: previous.threadStatusSource } : {}),
      ...(previous.presentationMode ? { presentationMode: previous.presentationMode } : {}),
      status:
        current.archived ||
        current.status === "inactive" ||
        previous.status === "working" ||
        previous.status === "launching"
          ? "inactive"
          : previous.status,
      attention: "none",
      canResumeWithConfig: retainReference && previous.canResumeWithConfig,
    };
  });
  if (!restored) return;
  ctx.publishThreadsChanged([restored.id]);
  await ctx.options.dispatchThreadCommand?.({
    kind: "start",
    threadId: restored.id,
    projectId: restored.projectId,
    agentKind: restored.agentKind,
    ...(restored.agentInstanceId !== undefined
      ? { agentInstanceId: restored.agentInstanceId }
      : {}),
    config: restored.config,
    prompt,
    ...(restored.presentationMode ? { presentationMode: restored.presentationMode } : {}),
    launchRuntime: false,
    providerSwitch: { fromAgentKind: switched.agentKind, previousStatus: restored.status },
  });
}

function switchRetargetCommand(
  payload: StartThreadPayload & { threadId: string },
  projectId: string,
): Extract<RemoteThreadCommand, { kind: "start" }> {
  return {
    kind: "start",
    threadId: payload.threadId,
    projectId,
    agentKind: payload.agentKind,
    ...(payload.agentInstanceId !== undefined ? { agentInstanceId: payload.agentInstanceId } : {}),
    config: payload.config,
    prompt: payload.prompt,
    ...(payload.presentationMode ? { presentationMode: payload.presentationMode } : {}),
    launchRuntime: false,
    ...(payload.providerSwitch ? { providerSwitch: payload.providerSwitch } : {}),
  };
}

/** Validate and replace the saved owner within the same database transaction. */
export async function retargetRemoteThreadForSwitch(
  payload: StartThreadPayload & { threadId: string },
  markDispatched: () => void,
  prepared: boolean,
): Promise<{ previous: Thread; switched: Thread }> {
  let previous: Thread | undefined;
  const switched = await dbRetargetThread(payload.threadId, (current) => {
    if (
      current.presentationMode !== "gui" &&
      !(prepared && current.presentationMode === undefined)
    ) {
      throw new RemoteHttpError(
        "provider_switch_requires_gui",
        "Only GUI threads can switch provider in place.",
        409,
      );
    }
    const { selection, refusal } = resolveProviderRuntimeStart(payload, current, true);
    if (
      current.agentKind !== payload.providerSwitch?.fromAgentKind ||
      current.agentKind === selection.agentKind
    ) {
      throw new RemoteHttpError(
        "provider_switch_stale",
        "The thread provider changed before this switch could start.",
        409,
      );
    }
    if (payload.sessionRef || refusal) {
      throw new RemoteHttpError(
        "unsupported_runtime_selection",
        refusal ?? "A provider switch must start a fresh session.",
        400,
      );
    }
    const {
      sessionRef: _droppedSessionRef,
      agentInstanceId: _droppedInstanceId,
      slashCommands: _droppedSlashCommands,
      sessionConfigOptions: _droppedSessionOptions,
      errorMessage: _droppedError,
      doneAt: _droppedDoneAt,
      threadStatusSource: _droppedStatusSource,
      interruptedTurn: _interruptedTurn,
      ...rest
    } = current;
    const now = new Date().toISOString();
    const presentationMode = selection.presentationMode ?? current.presentationMode ?? "terminal";
    previous = current;
    markDispatched();
    return {
      ...rest,
      agentKind: selection.agentKind,
      ...(selection.agentInstanceId !== undefined
        ? { agentInstanceId: selection.agentInstanceId }
        : {}),
      config: selection.config,
      presentationMode,
      ...(presentationMode !== "terminal"
        ? { threadStatusSource: "server" as ThreadStatusSource }
        : {}),
      status: "launching",
      attention: "none",
      canResumeWithConfig: false,
      done: false,
      updatedAt: now,
      activeTurnStartedAt: now,
    };
  });
  if (!previous || !switched) {
    throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
  }
  return { previous, switched };
}

export function isPlainThreadStartPreEffectFailure(error: unknown): boolean {
  return (
    isHostResourceAdmissionRefusal(error) ||
    isThreadLaunchFailedRefusal(error) ||
    isThreadReadUnavailableRefusal(error)
  );
}

export function rethrowPlainThreadStartRefusal(error: unknown, providerSwitch: unknown): never {
  if (!providerSwitch && isThreadReadUnavailableRefusal(error)) {
    throw new RemoteHttpError(
      THREAD_READ_UNAVAILABLE_REFUSAL_CODE,
      error instanceof Error ? error.message : "The thread read tool is unavailable.",
      422,
    );
  }
  if (!providerSwitch && isThreadLaunchFailedRefusal(error)) {
    throw new RemoteHttpError(
      THREAD_LAUNCH_FAILED_REFUSAL_CODE,
      error instanceof Error && error.message.length > 0
        ? error.message
        : "The thread could not be started.",
      422,
    );
  }
  throw error;
}
