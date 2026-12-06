import type { PromptSegment, StartThreadPayload } from "@/shared/contracts";
import type { SliceCreator } from "./shared";

export type PendingLaunchProviderSwitch = NonNullable<StartThreadPayload["providerSwitch"]>;

/** Launch-time marks a queued launch carries besides its prompt and segments. */
export interface PendingLaunchOptions {
  providerSwitch?: PendingLaunchProviderSwitch;
  /**
   * The launch reads its context from a thread mention in its own prompt (a
   * forked chat thread), so the supervisor degrades instead of failing when
   * the session cannot resolve `read_thread`. See `StartThreadPayload`.
   */
  mentionHandoff?: true;
  /**
   * The app sends this launch's prompt on the user's behalf because the user
   * typed nothing (see `MessageItemPayload.automatic`). Carried explicitly so
   * a CLI target, which paints no row, still sends it.
   */
  automaticPrompt?: true;
}

export interface LaunchSlice {
  pendingThreadLaunches: Record<string, string>;
  pendingLaunchSegments: Record<string, PromptSegment[]>;
  pendingLaunchUserMessageItemIds: Record<string, string>;
  /**
   * Marks a queued launch as continuing an existing thread under a new
   * provider, so the launch omits the stale `sessionRef` and the supervisor
   * records the handoff divider.
   */
  pendingLaunchProviderSwitches: Record<string, PendingLaunchProviderSwitch>;
  /** Marks a queued launch as a fork reading its source thread by mention. */
  pendingLaunchMentionHandoffs: Record<string, true>;
  /** Marks a queued launch whose prompt is the app's own default, not typed by the user. */
  pendingLaunchAutomaticPrompts: Record<string, true>;
  /** Renderer-only reconnect state. Kept separate from `ThreadStatus` so an
   * empty reconnect does not manufacture an active/completed turn. */
  connectingThreadIds: Record<string, string>;
  queueThreadLaunch: (
    threadId: string,
    prompt: string,
    segments?: PromptSegment[],
    userMessageItemId?: string,
    options?: PendingLaunchOptions,
  ) => void;
  consumeThreadLaunch: (threadId: string) => void;
  beginThreadConnecting: (threadId: string) => string;
  finishThreadConnecting: (threadId: string, token: string) => void;
}

function omitThreadKey<T>(map: Record<string, T>, threadId: string): Record<string, T> {
  if (!(threadId in map)) return map;
  const { [threadId]: _removed, ...rest } = map;
  return rest;
}

export const createLaunchSlice: SliceCreator<LaunchSlice> = (set) => ({
  pendingThreadLaunches: {},
  pendingLaunchSegments: {},
  pendingLaunchUserMessageItemIds: {},
  pendingLaunchProviderSwitches: {},
  pendingLaunchMentionHandoffs: {},
  pendingLaunchAutomaticPrompts: {},
  connectingThreadIds: {},
  queueThreadLaunch: (threadId, prompt, segments, userMessageItemId, options) =>
    set((state) => ({
      pendingThreadLaunches: {
        ...state.pendingThreadLaunches,
        [threadId]: prompt,
      },
      // Every per-launch field is set AND cleared here, so a requeue fully
      // replaces the previous launch's metadata. A typed requeue would
      // otherwise send the earlier launch's segments or reuse its hidden
      // automatic row.
      pendingLaunchSegments: segments
        ? { ...state.pendingLaunchSegments, [threadId]: segments }
        : omitThreadKey(state.pendingLaunchSegments, threadId),
      pendingLaunchUserMessageItemIds: userMessageItemId
        ? { ...state.pendingLaunchUserMessageItemIds, [threadId]: userMessageItemId }
        : omitThreadKey(state.pendingLaunchUserMessageItemIds, threadId),
      // A plain relaunch queued while a stale marker lingered would otherwise
      // drop its session ref and emit a second handoff divider for a switch
      // that already happened.
      pendingLaunchProviderSwitches: options?.providerSwitch
        ? { ...state.pendingLaunchProviderSwitches, [threadId]: options.providerSwitch }
        : omitThreadKey(state.pendingLaunchProviderSwitches, threadId),
      pendingLaunchMentionHandoffs: options?.mentionHandoff
        ? { ...state.pendingLaunchMentionHandoffs, [threadId]: true }
        : omitThreadKey(state.pendingLaunchMentionHandoffs, threadId),
      pendingLaunchAutomaticPrompts: options?.automaticPrompt
        ? { ...state.pendingLaunchAutomaticPrompts, [threadId]: true }
        : omitThreadKey(state.pendingLaunchAutomaticPrompts, threadId),
    })),
  consumeThreadLaunch: (threadId) =>
    set((state) => {
      if (!(threadId in state.pendingThreadLaunches)) {
        return {};
      }

      const { [threadId]: _removed, ...pendingThreadLaunches } = state.pendingThreadLaunches;
      const { [threadId]: _removedSeg, ...pendingLaunchSegments } = state.pendingLaunchSegments;
      const { [threadId]: _removedUserMessage, ...pendingLaunchUserMessageItemIds } =
        state.pendingLaunchUserMessageItemIds;
      return {
        pendingThreadLaunches,
        pendingLaunchSegments,
        pendingLaunchUserMessageItemIds,
        pendingLaunchProviderSwitches: omitThreadKey(state.pendingLaunchProviderSwitches, threadId),
        pendingLaunchMentionHandoffs: omitThreadKey(state.pendingLaunchMentionHandoffs, threadId),
        pendingLaunchAutomaticPrompts: omitThreadKey(state.pendingLaunchAutomaticPrompts, threadId),
      };
    }),
  beginThreadConnecting: (threadId) => {
    const token = crypto.randomUUID();
    set((state) => ({
      connectingThreadIds: { ...state.connectingThreadIds, [threadId]: token },
    }));
    return token;
  },
  finishThreadConnecting: (threadId, token) =>
    set((state) => {
      // A stale launch completion must not clear a newer reconnect for the
      // same persisted thread id.
      if (state.connectingThreadIds[threadId] !== token) return {};
      const { [threadId]: _removed, ...connectingThreadIds } = state.connectingThreadIds;
      return { connectingThreadIds };
    }),
});
