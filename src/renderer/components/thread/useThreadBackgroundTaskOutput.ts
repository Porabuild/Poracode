import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useLingui } from "@lingui/react/macro";
import {
  backgroundTaskOutputSchema,
  type BackgroundTask,
  type BackgroundTaskOutput,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import {
  backgroundTaskActionKey,
  cacheBackgroundTaskOutput,
  getCachedFinishedBackgroundTaskOutput,
  isSameLiveBackgroundTaskRun,
  subscribeFinishedBackgroundTaskOutputCache,
} from "@/renderer/state/threadBackgroundTasksDockStore";

const OUTPUT_POLL_INTERVAL_MS = 2_000;
const IDLE_OUTPUT_STATE: ThreadBackgroundTaskOutputState = { status: "idle" };

/** Reactive snapshot of cached output attached to a finished background task row. */
export function useCachedFinishedBackgroundTaskOutput(
  threadId: string,
  finishedId: string | undefined,
): BackgroundTaskOutput | undefined {
  return useSyncExternalStore(
    subscribeFinishedBackgroundTaskOutputCache,
    () =>
      finishedId !== undefined
        ? getCachedFinishedBackgroundTaskOutput(threadId, finishedId)
        : undefined,
    () => undefined,
  );
}

export type ThreadBackgroundTaskOutputState =
  | { status: "idle" }
  | { status: "loading" }
  | ({ status: "ready"; refreshing: boolean } & BackgroundTaskOutput)
  | { status: "error"; message: string };

type OutputStateBox = {
  identity: string;
  value: ThreadBackgroundTaskOutputState;
};

type PendingOutputRead = {
  baseIdentity: string;
  promise: Promise<unknown>;
};

function updateOutputState(
  setBox: Dispatch<SetStateAction<OutputStateBox>>,
  identity: string,
  next:
    | ThreadBackgroundTaskOutputState
    | ((previous: ThreadBackgroundTaskOutputState) => ThreadBackgroundTaskOutputState),
): void {
  setBox((current) => ({
    identity,
    value:
      typeof next === "function"
        ? next(current.identity === identity ? current.value : IDLE_OUTPUT_STATE)
        : next,
  }));
}

function documentIsVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(documentIsVisible);
  useEffect(() => {
    const update = () => setVisible(documentIsVisible());
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/**
 * Polls one task's bounded output tail only while its details are open and the
 * document is visible. Reads are serialized per base task/action identity: a
 * collapse or hidden document never starts a second transport read while the
 * first is unresolved. Every response is fenced against the current base
 * identity, and a read failure stops the loop until the user retries or the
 * run changes. The action is read-only; it never starts a turn.
 */
export function useThreadBackgroundTaskOutput(
  threadId: string,
  task: BackgroundTask,
  expanded: boolean,
): { state: ThreadBackgroundTaskOutputState; retry: () => void } {
  const { t } = useLingui();
  const visible = useDocumentVisible();
  const [retryVersion, setRetryVersion] = useState(0);
  const action = task.outputAction;
  const actionId = action?.id;
  const actionKey = action ? backgroundTaskActionKey(action) : "";
  const actionPayload = action?.payload;
  const baseIdentity = JSON.stringify([threadId, task.taskId, actionKey]);
  const taskRef = useRef(task);
  const payloadRef = useRef(actionPayload);
  const pendingReadRef = useRef<PendingOutputRead | undefined>(undefined);
  const failedAttemptRef = useRef<{ baseIdentity: string; retryVersion: number } | undefined>(
    undefined,
  );
  useEffect(() => {
    taskRef.current = task;
    payloadRef.current = actionPayload;
  }, [actionPayload, task]);
  const [stateBox, setStateBox] = useState<OutputStateBox>({
    identity: baseIdentity,
    value: IDLE_OUTPUT_STATE,
  });
  const state = stateBox.identity === baseIdentity ? stateBox.value : IDLE_OUTPUT_STATE;

  useEffect(() => {
    if (!expanded || !visible || !actionId || !actionKey) return;
    const failed = failedAttemptRef.current;
    if (failed?.baseIdentity === baseIdentity && failed.retryVersion === retryVersion) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const payload = payloadRef.current;
    if (!payload) return;

    const read = async () => {
      if (cancelled) return;
      updateOutputState(setStateBox, baseIdentity, (previous) =>
        previous.status === "ready" ? { ...previous, refreshing: true } : { status: "loading" },
      );
      try {
        let pending = pendingReadRef.current;
        if (!pending || pending.baseIdentity !== baseIdentity) {
          const readTask = taskRef.current;
          const entry: PendingOutputRead = {
            baseIdentity,
            promise: readBridge().invokeThreadSessionAction({
              threadId,
              actionId,
              payload,
            }),
          };
          pendingReadRef.current = entry;
          void entry.promise.then(
            (resolved) => {
              if (pendingReadRef.current === entry) pendingReadRef.current = undefined;
              const resolvedParsed = backgroundTaskOutputSchema.safeParse(resolved);
              if (!resolvedParsed.success) return;
              const liveTasks = useAppStore.getState().runtimeBackgroundTasksByThread[threadId];
              const stillLive =
                liveTasks?.some((candidate) => isSameLiveBackgroundTaskRun(readTask, candidate)) ??
                false;
              cacheBackgroundTaskOutput(threadId, readTask, resolvedParsed.data, { stillLive });
            },
            () => {
              if (pendingReadRef.current === entry) pendingReadRef.current = undefined;
            },
          );
          pending = entry;
        }
        const result = await pending.promise;
        if (cancelled) return;
        const parsed = backgroundTaskOutputSchema.safeParse(result);
        if (!parsed.success) {
          failedAttemptRef.current = { baseIdentity, retryVersion };
          updateOutputState(setStateBox, baseIdentity, {
            status: "error",
            message: t`Background task output could not be read.`,
          });
          return;
        }
        failedAttemptRef.current = undefined;
        updateOutputState(setStateBox, baseIdentity, {
          status: "ready",
          refreshing: false,
          output: parsed.data.output,
          totalBytes: parsed.data.totalBytes,
          truncated: parsed.data.truncated,
        });
        timer = setTimeout(() => {
          void read();
        }, OUTPUT_POLL_INTERVAL_MS);
      } catch (failure) {
        if (cancelled) return;
        failedAttemptRef.current = { baseIdentity, retryVersion };
        updateOutputState(setStateBox, baseIdentity, {
          status: "error",
          message: friendlyError(failure),
        });
      }
    };

    void read();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [actionId, actionKey, baseIdentity, expanded, retryVersion, t, threadId, visible]);

  return {
    state,
    retry: () => setRetryVersion((version) => version + 1),
  };
}
