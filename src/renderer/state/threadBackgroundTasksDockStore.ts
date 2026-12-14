import { create } from "zustand";
import { persist, type PersistStorage } from "zustand/middleware";
import {
  backgroundTaskCategorySchema,
  type BackgroundTask,
  type BackgroundTaskCategory,
  type BackgroundTaskKind,
  type BackgroundTaskOutput,
  type RuntimeEvent,
} from "@/shared/contracts";
import { utf16SafeSliceEnd } from "@/shared/runtimeStreamRetentionPolicy";
import { createDbStorage } from "./dbStorage";

export type FinishedBackgroundTaskStatus = "completed" | "stopped";

export interface FinishedBackgroundTask {
  /** Unique per run instance so repeated `taskId` runs stay distinct. */
  readonly id: string;
  readonly taskId: string;
  readonly kind: BackgroundTaskKind;
  readonly category?: BackgroundTaskCategory | undefined;
  readonly description: string;
  readonly command?: string | undefined;
  readonly startedAt?: number | undefined;
  readonly finishedAt: number;
  readonly lastProgressAt?: number | undefined;
  readonly progress?: string | undefined;
  readonly status: FinishedBackgroundTaskStatus;
}

export interface FinishedBackgroundTaskInput {
  readonly task: BackgroundTask;
  readonly endedBy: "completed" | "exited";
}

export const MAX_FINISHED_TASKS_PER_THREAD = 25;
export const MAX_FINISHED_TASK_THREADS = 60;
const MAX_DESCRIPTION_CHARS = 512;
const MAX_COMMAND_CHARS = 1024;
const MAX_PROGRESS_CHARS = 512;
const MAX_STOP_REQUEST_MARKS = 64;
const MAX_CACHED_OUTPUTS = 24;

const VALID_CATEGORIES: ReadonlySet<string> = new Set(backgroundTaskCategorySchema.options);

interface CachedOutputEntry {
  readonly threadId: string;
  readonly output: BackgroundTaskOutput;
}

// Ephemeral module-level caches (non-reactive except finished output snapshots):
// keep live Stop intents and split live vs finished outputs cleanly.
const stopRequestedMarks = new Map<string, string>();
const liveCachedOutputs = new Map<string, CachedOutputEntry>();
const finishedCachedOutputs = new Map<string, CachedOutputEntry>();
const finishedOutputCacheListeners = new Set<() => void>();

function taskRunCacheKey(
  threadId: string,
  task: Pick<BackgroundTask, "taskId" | "startedAt">,
): string {
  return JSON.stringify([threadId, task.taskId, task.startedAt ?? null]);
}

function finishedOutputCacheKey(threadId: string, finishedId: string): string {
  return JSON.stringify([threadId, finishedId]);
}

function notifyFinishedOutputCacheListeners(): void {
  for (const listener of finishedOutputCacheListeners) listener();
}

export function subscribeFinishedBackgroundTaskOutputCache(listener: () => void): () => void {
  finishedOutputCacheListeners.add(listener);
  return () => {
    finishedOutputCacheListeners.delete(listener);
  };
}

function truncateUtf16Safe(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, utf16SafeSliceEnd(value, maxLength));
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

/**
 * Canonical action key for opaque provider action payloads. Sorted by key so
 * equivalent maps produce the same identity across re-encodes.
 */
export function backgroundTaskActionKey(action: {
  id: string;
  payload: Readonly<Record<string, string>>;
}): string {
  const entries = Object.keys(action.payload)
    .sort()
    .map((key) => [key, action.payload[key]]);
  return JSON.stringify([action.id, entries]);
}

export function markBackgroundTaskStopRequested(
  threadId: string,
  task: Pick<BackgroundTask, "taskId" | "startedAt">,
): void {
  setBoundedMapEntry(
    stopRequestedMarks,
    taskRunCacheKey(threadId, task),
    threadId,
    MAX_STOP_REQUEST_MARKS,
  );
}

export function clearBackgroundTaskStopRequested(
  threadId: string,
  task: Pick<BackgroundTask, "taskId" | "startedAt">,
): void {
  stopRequestedMarks.delete(taskRunCacheKey(threadId, task));
}

export function consumeBackgroundTaskStopRequested(
  threadId: string,
  task: Pick<BackgroundTask, "taskId" | "startedAt">,
): boolean {
  const exactKey = taskRunCacheKey(threadId, task);
  if (stopRequestedMarks.delete(exactKey)) return true;
  if (task.startedAt !== undefined) {
    const fallbackKey = taskRunCacheKey(threadId, { taskId: task.taskId });
    if (stopRequestedMarks.delete(fallbackKey)) return true;
  }
  return false;
}

function consumeCachedLiveOutput(
  threadId: string,
  task: Pick<BackgroundTask, "taskId" | "startedAt">,
): BackgroundTaskOutput | undefined {
  const exactKey = taskRunCacheKey(threadId, task);
  const exact = liveCachedOutputs.get(exactKey);
  if (exact) {
    liveCachedOutputs.delete(exactKey);
    return exact.output;
  }
  if (task.startedAt !== undefined) {
    const fallbackKey = taskRunCacheKey(threadId, { taskId: task.taskId });
    const fallback = liveCachedOutputs.get(fallbackKey);
    if (fallback) {
      liveCachedOutputs.delete(fallbackKey);
      return fallback.output;
    }
  }
  return undefined;
}

export function cacheBackgroundTaskOutput(
  threadId: string,
  task: Pick<BackgroundTask, "taskId" | "startedAt">,
  output: BackgroundTaskOutput,
  options?: { stillLive?: boolean },
): void {
  if (options?.stillLive !== false) {
    setBoundedMapEntry(
      liveCachedOutputs,
      taskRunCacheKey(threadId, task),
      { threadId, output },
      MAX_CACHED_OUTPUTS,
    );
    return;
  }
  const finishedList = useThreadBackgroundTasksDockStore.getState().finishedByThread[threadId];
  if (!finishedList || finishedList.length === 0) return;
  const match = finishedList.find(
    (entry) =>
      entry.taskId === task.taskId &&
      (task.startedAt === undefined ||
        entry.startedAt === undefined ||
        entry.startedAt === task.startedAt),
  );
  if (!match) return;
  setBoundedMapEntry(
    finishedCachedOutputs,
    finishedOutputCacheKey(threadId, match.id),
    { threadId, output },
    MAX_CACHED_OUTPUTS,
  );
  notifyFinishedOutputCacheListeners();
}

export function getCachedBackgroundTaskOutput(
  threadId: string,
  task: Pick<BackgroundTask, "taskId" | "startedAt">,
): BackgroundTaskOutput | undefined {
  return liveCachedOutputs.get(taskRunCacheKey(threadId, task))?.output;
}

export function getCachedFinishedBackgroundTaskOutput(
  threadId: string,
  finishedId: string,
): BackgroundTaskOutput | undefined {
  return finishedCachedOutputs.get(finishedOutputCacheKey(threadId, finishedId))?.output;
}

function clearMapEntriesForThread<V extends { readonly threadId: string }>(
  map: Map<string, V>,
  threadId: string,
): boolean {
  let removed = false;
  for (const [key, entry] of map) {
    if (entry.threadId === threadId) {
      map.delete(key);
      removed = true;
    }
  }
  return removed;
}

function clearMapEntriesByThreadPrefix<V extends { readonly threadId: string }>(
  map: Map<string, V>,
  prefix: string,
): boolean {
  let removed = false;
  for (const [key, entry] of map) {
    if (entry.threadId.startsWith(prefix)) {
      map.delete(key);
      removed = true;
    }
  }
  return removed;
}

export function isSameLiveBackgroundTaskRun(prev: BackgroundTask, next: BackgroundTask): boolean {
  if (prev.taskId !== next.taskId) return false;
  if (
    prev.startedAt !== undefined &&
    next.startedAt !== undefined &&
    prev.startedAt !== next.startedAt
  ) {
    return false;
  }
  if (
    prev.stopAction !== undefined &&
    next.stopAction !== undefined &&
    backgroundTaskActionKey(prev.stopAction) !== backgroundTaskActionKey(next.stopAction)
  ) {
    return false;
  }
  return true;
}

export function collectRemovedBackgroundTasks(
  previous: readonly BackgroundTask[] | undefined,
  next: readonly BackgroundTask[] | undefined,
): FinishedBackgroundTaskInput[] {
  if (!previous || previous.length === 0) return [];
  const nextList = next ?? [];
  const removed: FinishedBackgroundTaskInput[] = [];
  for (const prevTask of previous) {
    if (!nextList.some((nextTask) => isSameLiveBackgroundTaskRun(prevTask, nextTask))) {
      removed.push({ task: prevTask, endedBy: "completed" });
    }
  }
  return removed;
}

export function collectFinishedBackgroundTasksFromEvents(
  previous: readonly BackgroundTask[] | undefined,
  events: readonly RuntimeEvent[],
): FinishedBackgroundTaskInput[] {
  if (
    !events.some(
      (event) => event.type === "background_tasks.changed" || event.type === "session.exited",
    )
  ) {
    return [];
  }
  const finished: FinishedBackgroundTaskInput[] = [];
  let current: readonly BackgroundTask[] = previous ?? [];
  for (const event of events) {
    if (event.type === "session.exited") {
      for (const task of current) {
        finished.push({ task, endedBy: "exited" });
      }
      current = [];
      continue;
    }
    if (event.type === "background_tasks.changed") {
      finished.push(...collectRemovedBackgroundTasks(current, event.tasks));
      current = event.tasks;
    }
  }
  return finished;
}

export function backgroundTasksKey(tasks: readonly BackgroundTask[]): string {
  return JSON.stringify(
    tasks.map((task) => [task.taskId, task.kind, task.description, task.startedAt ?? null]),
  );
}

export function finishedTasksKey(tasks: readonly FinishedBackgroundTask[]): string {
  return JSON.stringify(tasks.map((task) => task.id));
}

function uniqueFinishedTaskId(
  existing: readonly FinishedBackgroundTask[],
  task: BackgroundTask,
  finishedAt: number,
): string {
  const base = `${task.taskId}:${task.startedAt ?? finishedAt}`;
  const used = new Set(existing.map((entry) => entry.id));
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}#${suffix}`)) {
    suffix += 1;
  }
  return `${base}#${suffix}`;
}

function buildFinishedTask(
  existing: readonly FinishedBackgroundTask[],
  task: BackgroundTask,
  status: FinishedBackgroundTaskStatus,
  finishedAt: number,
): FinishedBackgroundTask {
  const description = truncateUtf16Safe(task.description, MAX_DESCRIPTION_CHARS);
  const command =
    task.command !== undefined ? truncateUtf16Safe(task.command, MAX_COMMAND_CHARS) : undefined;
  const progress =
    task.progress !== undefined ? truncateUtf16Safe(task.progress, MAX_PROGRESS_CHARS) : undefined;
  const category = task.category && VALID_CATEGORIES.has(task.category) ? task.category : undefined;
  return {
    id: uniqueFinishedTaskId(existing, task, finishedAt),
    taskId: task.taskId,
    kind: task.kind,
    ...(category !== undefined ? { category } : {}),
    description,
    ...(command !== undefined ? { command } : {}),
    ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
    finishedAt,
    ...(task.lastProgressAt !== undefined ? { lastProgressAt: task.lastProgressAt } : {}),
    ...(progress !== undefined ? { progress } : {}),
    status,
  };
}

function pruneFinishedThreads(
  finishedByThread: Record<string, readonly FinishedBackgroundTask[]>,
): Record<string, readonly FinishedBackgroundTask[]> {
  const entries = Object.entries(finishedByThread).filter(([, list]) => list.length > 0);
  if (entries.length <= MAX_FINISHED_TASK_THREADS) {
    if (entries.length === Object.keys(finishedByThread).length) return finishedByThread;
    return Object.fromEntries(entries);
  }
  entries.sort(([, left], [, right]) => (right[0]?.finishedAt ?? 0) - (left[0]?.finishedAt ?? 0));
  return Object.fromEntries(entries.slice(0, MAX_FINISHED_TASK_THREADS));
}

function sanitizeFinishedTask(raw: unknown): FinishedBackgroundTask | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (typeof record.taskId !== "string" || record.taskId.length === 0) return null;
  if (record.kind !== "command" && record.kind !== "other") return null;
  if (typeof record.description !== "string") return null;
  if (
    typeof record.finishedAt !== "number" ||
    !Number.isFinite(record.finishedAt) ||
    record.finishedAt < 0
  ) {
    return null;
  }
  if (record.status !== "completed" && record.status !== "stopped") return null;

  const category =
    typeof record.category === "string" &&
    VALID_CATEGORIES.has(record.category as BackgroundTaskCategory)
      ? (record.category as BackgroundTaskCategory)
      : undefined;
  const command =
    typeof record.command === "string"
      ? truncateUtf16Safe(record.command, MAX_COMMAND_CHARS)
      : undefined;
  const startedAt =
    typeof record.startedAt === "number" &&
    Number.isFinite(record.startedAt) &&
    record.startedAt >= 0
      ? record.startedAt
      : undefined;
  const lastProgressAt =
    typeof record.lastProgressAt === "number" &&
    Number.isFinite(record.lastProgressAt) &&
    record.lastProgressAt >= 0
      ? record.lastProgressAt
      : undefined;
  const progress =
    typeof record.progress === "string"
      ? truncateUtf16Safe(record.progress, MAX_PROGRESS_CHARS)
      : undefined;

  return {
    id: record.id,
    taskId: record.taskId,
    kind: record.kind,
    ...(category !== undefined ? { category } : {}),
    description: truncateUtf16Safe(record.description, MAX_DESCRIPTION_CHARS),
    ...(command !== undefined ? { command } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    finishedAt: record.finishedAt,
    ...(lastProgressAt !== undefined ? { lastProgressAt } : {}),
    ...(progress !== undefined ? { progress } : {}),
    status: record.status,
  };
}

function sanitizeFinishedByThread(raw: unknown): Record<string, readonly FinishedBackgroundTask[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const next: Record<string, readonly FinishedBackgroundTask[]> = {};
  for (const [threadId, rawList] of Object.entries(raw as Record<string, unknown>)) {
    if (!threadId || !Array.isArray(rawList)) continue;
    const cleaned: FinishedBackgroundTask[] = [];
    const seenIds = new Set<string>();
    for (const entry of rawList) {
      const sanitized = sanitizeFinishedTask(entry);
      if (!sanitized || seenIds.has(sanitized.id)) continue;
      seenIds.add(sanitized.id);
      cleaned.push(sanitized);
      if (cleaned.length >= MAX_FINISHED_TASKS_PER_THREAD) break;
    }
    if (cleaned.length > 0) next[threadId] = cleaned;
  }
  return pruneFinishedThreads(next);
}

function mergeFinishedByThreadMaps(
  persisted: Record<string, readonly FinishedBackgroundTask[]>,
  current: Record<string, readonly FinishedBackgroundTask[]>,
): Record<string, readonly FinishedBackgroundTask[]> {
  const merged: Record<string, readonly FinishedBackgroundTask[]> = { ...persisted };
  for (const [threadId, currentList] of Object.entries(current)) {
    const persistedList = merged[threadId];
    if (!persistedList || persistedList.length === 0) {
      merged[threadId] = currentList;
      continue;
    }
    const seenIds = new Set(currentList.map((entry) => entry.id));
    const combined = [
      ...currentList,
      ...persistedList.filter((entry) => !seenIds.has(entry.id)),
    ].slice(0, MAX_FINISHED_TASKS_PER_THREAD);
    if (combined.length > 0) merged[threadId] = combined;
  }
  return pruneFinishedThreads(merged);
}

function omitThreadKey<T>(record: Record<string, T>, threadId: string): Record<string, T> {
  if (!(threadId in record)) return record;
  const { [threadId]: _dropped, ...rest } = record;
  return rest;
}

function omitThreadPrefix<T>(record: Record<string, T>, prefix: string): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith(prefix)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : record;
}

const DOCK_STORE_NAME = "poracode-thread-background-tasks-dock-v1";
const INITIAL_EMPTY_FINISHED: Record<string, readonly FinishedBackgroundTask[]> = {};

interface PersistedDockState {
  collapsed: boolean;
  finishedByThread: Record<string, readonly FinishedBackgroundTask[]>;
}

const baseDockStorage = createDbStorage<PersistedDockState>();
let activeHydrationToken = 0;
let hydrating = false;
let dirtyWhileHydrating = false;
let collapsedEditedWhileHydrating = false;
const clearedThreadsWhileHydrating = new Set<string>();
const clearedPrefixesWhileHydrating = new Set<string>();
const removedIdsWhileHydrating = new Map<string, Set<string>>();
let lastPersistedSnapshot: PersistedDockState = {
  collapsed: false,
  finishedByThread: INITIAL_EMPTY_FINISHED,
};

function resetHydrationTracking(): void {
  dirtyWhileHydrating = false;
  collapsedEditedWhileHydrating = false;
  clearedThreadsWhileHydrating.clear();
  clearedPrefixesWhileHydrating.clear();
  removedIdsWhileHydrating.clear();
}

function filterPreHydrationDeletions(
  persisted: Record<string, readonly FinishedBackgroundTask[]>,
): Record<string, readonly FinishedBackgroundTask[]> {
  if (
    clearedThreadsWhileHydrating.size === 0 &&
    clearedPrefixesWhileHydrating.size === 0 &&
    removedIdsWhileHydrating.size === 0
  ) {
    return persisted;
  }
  let changed = false;
  const filtered: Record<string, readonly FinishedBackgroundTask[]> = {};
  for (const [threadId, list] of Object.entries(persisted)) {
    let droppedByPrefix = false;
    for (const prefix of clearedPrefixesWhileHydrating) {
      if (threadId.startsWith(prefix)) {
        droppedByPrefix = true;
        break;
      }
    }
    if (droppedByPrefix || clearedThreadsWhileHydrating.has(threadId)) {
      changed = true;
      continue;
    }
    const removedIds = removedIdsWhileHydrating.get(threadId);
    if (removedIds && removedIds.size > 0) {
      const kept = list.filter((entry) => !removedIds.has(entry.id));
      if (kept.length !== list.length) {
        changed = true;
        if (kept.length > 0) filtered[threadId] = kept;
        continue;
      }
    }
    filtered[threadId] = list;
  }
  return changed ? filtered : persisted;
}

const hydrationSafeDockStorage: PersistStorage<PersistedDockState> = {
  getItem: (name) => baseDockStorage.getItem(name),
  setItem: (name, value) => {
    if (
      value.state.collapsed === lastPersistedSnapshot.collapsed &&
      value.state.finishedByThread === lastPersistedSnapshot.finishedByThread
    ) {
      return;
    }
    if (hydrating) {
      dirtyWhileHydrating = true;
      return;
    }
    lastPersistedSnapshot = {
      collapsed: value.state.collapsed,
      finishedByThread: value.state.finishedByThread,
    };
    return baseDockStorage.setItem(name, value);
  },
  removeItem: (name) => {
    activeHydrationToken += 1;
    hydrating = false;
    resetHydrationTracking();
    lastPersistedSnapshot = {
      collapsed: false,
      finishedByThread: INITIAL_EMPTY_FINISHED,
    };
    return baseDockStorage.removeItem(name);
  },
};

interface ThreadBackgroundTasksDockStore {
  /** Global (not per thread): the dock's collapsed state, like the Plan dock default. */
  collapsed: boolean;
  /** Session-only: dismissed active task-list fingerprint per thread. */
  dismissedTasksKeyByThread: Record<string, string>;
  /** Session-only: dismissed finished task-list fingerprint per thread when closed while active. */
  dismissedFinishedKeyByThread: Record<string, string>;
  /** Persisted newest-first finished background task history per thread. */
  finishedByThread: Record<string, readonly FinishedBackgroundTask[]>;
  setCollapsed: (collapsed: boolean) => void;
  dismiss: (
    threadId: string,
    tasks: readonly BackgroundTask[],
    finishedTasks?: readonly FinishedBackgroundTask[],
  ) => void;
  show: (threadId: string) => void;
  recordFinished: (
    threadId: string,
    entries: readonly FinishedBackgroundTaskInput[],
    finishedAt?: number,
  ) => void;
  removeFinished: (threadId: string, id: string) => void;
  clearFinished: (threadId: string) => void;
  clearThread: (threadId: string) => void;
  clearThreadsWithPrefix: (prefix: string) => void;
}

export const useThreadBackgroundTasksDockStore = create<ThreadBackgroundTasksDockStore>()(
  persist(
    (set, get) => ({
      collapsed: false,
      dismissedTasksKeyByThread: {},
      dismissedFinishedKeyByThread: {},
      finishedByThread: INITIAL_EMPTY_FINISHED,
      setCollapsed: (collapsed) => {
        if (hydrating) {
          collapsedEditedWhileHydrating = true;
          dirtyWhileHydrating = true;
        }
        if (get().collapsed === collapsed) return;
        set({ collapsed });
      },
      dismiss: (threadId, tasks, finishedTasks) =>
        set((state) => {
          const dismissedTasksKeyByThread = {
            ...state.dismissedTasksKeyByThread,
            [threadId]: backgroundTasksKey(tasks),
          };
          const dismissedFinishedKeyByThread =
            finishedTasks && finishedTasks.length > 0
              ? {
                  ...state.dismissedFinishedKeyByThread,
                  [threadId]: finishedTasksKey(finishedTasks),
                }
              : omitThreadKey(state.dismissedFinishedKeyByThread, threadId);
          return { dismissedTasksKeyByThread, dismissedFinishedKeyByThread };
        }),
      show: (threadId) => {
        const current = get();
        if (
          !(threadId in current.dismissedTasksKeyByThread) &&
          !(threadId in current.dismissedFinishedKeyByThread)
        ) {
          return;
        }
        set((state) => ({
          dismissedTasksKeyByThread: omitThreadKey(state.dismissedTasksKeyByThread, threadId),
          dismissedFinishedKeyByThread: omitThreadKey(state.dismissedFinishedKeyByThread, threadId),
        }));
      },
      recordFinished: (threadId, entries, finishedAt = Date.now()) => {
        if (entries.length === 0) return;
        let attachedOutput = false;
        set((state) => {
          const list = [...(state.finishedByThread[threadId] ?? [])];
          for (const entry of entries) {
            const stopped =
              consumeBackgroundTaskStopRequested(threadId, entry.task) ||
              entry.endedBy === "exited";
            const finishedItem = buildFinishedTask(
              list,
              entry.task,
              stopped ? "stopped" : "completed",
              finishedAt,
            );
            const liveOutput = consumeCachedLiveOutput(threadId, entry.task);
            if (liveOutput) {
              setBoundedMapEntry(
                finishedCachedOutputs,
                finishedOutputCacheKey(threadId, finishedItem.id),
                { threadId, output: liveOutput },
                MAX_CACHED_OUTPUTS,
              );
              attachedOutput = true;
            }
            list.unshift(finishedItem);
          }
          const bounded = list.slice(0, MAX_FINISHED_TASKS_PER_THREAD);
          const finishedByThread = pruneFinishedThreads({
            ...state.finishedByThread,
            [threadId]: bounded,
          });
          return { finishedByThread };
        });
        if (attachedOutput) notifyFinishedOutputCacheListeners();
      },
      removeFinished: (threadId, id) => {
        if (hydrating) {
          let removedSet = removedIdsWhileHydrating.get(threadId);
          if (!removedSet) {
            removedSet = new Set();
            removedIdsWhileHydrating.set(threadId, removedSet);
          }
          removedSet.add(id);
          dirtyWhileHydrating = true;
        }
        const outputDeleted = finishedCachedOutputs.delete(finishedOutputCacheKey(threadId, id));
        if (outputDeleted) notifyFinishedOutputCacheListeners();
        const current = get().finishedByThread[threadId];
        if (!current || !current.some((entry) => entry.id === id)) return;
        set((state) => {
          const existing = state.finishedByThread[threadId];
          if (!existing) return state;
          const next = existing.filter((entry) => entry.id !== id);
          if (next.length === existing.length) return state;
          if (next.length === 0) {
            return {
              finishedByThread: omitThreadKey(state.finishedByThread, threadId),
              dismissedFinishedKeyByThread: omitThreadKey(
                state.dismissedFinishedKeyByThread,
                threadId,
              ),
            };
          }
          return {
            finishedByThread: {
              ...state.finishedByThread,
              [threadId]: next,
            },
          };
        });
      },
      clearFinished: (threadId) => {
        if (hydrating) {
          clearedThreadsWhileHydrating.add(threadId);
          removedIdsWhileHydrating.delete(threadId);
          dirtyWhileHydrating = true;
        }
        if (clearMapEntriesForThread(finishedCachedOutputs, threadId)) {
          notifyFinishedOutputCacheListeners();
        }
        const current = get();
        if (
          !(threadId in current.finishedByThread) &&
          !(threadId in current.dismissedFinishedKeyByThread)
        ) {
          return;
        }
        set((state) => ({
          finishedByThread: omitThreadKey(state.finishedByThread, threadId),
          dismissedFinishedKeyByThread: omitThreadKey(state.dismissedFinishedKeyByThread, threadId),
        }));
      },
      clearThread: (threadId) => {
        if (hydrating) {
          clearedThreadsWhileHydrating.add(threadId);
          removedIdsWhileHydrating.delete(threadId);
          dirtyWhileHydrating = true;
        }
        clearMapEntriesForThread(liveCachedOutputs, threadId);
        if (clearMapEntriesForThread(finishedCachedOutputs, threadId)) {
          notifyFinishedOutputCacheListeners();
        }
        for (const [key, markedThreadId] of stopRequestedMarks) {
          if (markedThreadId === threadId) stopRequestedMarks.delete(key);
        }
        const current = get();
        if (
          !(threadId in current.finishedByThread) &&
          !(threadId in current.dismissedTasksKeyByThread) &&
          !(threadId in current.dismissedFinishedKeyByThread)
        ) {
          return;
        }
        set((state) => ({
          finishedByThread: omitThreadKey(state.finishedByThread, threadId),
          dismissedTasksKeyByThread: omitThreadKey(state.dismissedTasksKeyByThread, threadId),
          dismissedFinishedKeyByThread: omitThreadKey(state.dismissedFinishedKeyByThread, threadId),
        }));
      },
      clearThreadsWithPrefix: (prefix) => {
        if (!prefix) return;
        if (hydrating) {
          clearedPrefixesWhileHydrating.add(prefix);
          dirtyWhileHydrating = true;
        }
        clearMapEntriesByThreadPrefix(liveCachedOutputs, prefix);
        if (clearMapEntriesByThreadPrefix(finishedCachedOutputs, prefix)) {
          notifyFinishedOutputCacheListeners();
        }
        for (const [key, markedThreadId] of stopRequestedMarks) {
          if (markedThreadId.startsWith(prefix)) stopRequestedMarks.delete(key);
        }
        const current = get();
        const hasMatch =
          Object.keys(current.finishedByThread).some((id) => id.startsWith(prefix)) ||
          Object.keys(current.dismissedTasksKeyByThread).some((id) => id.startsWith(prefix)) ||
          Object.keys(current.dismissedFinishedKeyByThread).some((id) => id.startsWith(prefix));
        if (!hasMatch) return;
        set((state) => ({
          finishedByThread: omitThreadPrefix(state.finishedByThread, prefix),
          dismissedTasksKeyByThread: omitThreadPrefix(state.dismissedTasksKeyByThread, prefix),
          dismissedFinishedKeyByThread: omitThreadPrefix(
            state.dismissedFinishedKeyByThread,
            prefix,
          ),
        }));
      },
    }),
    {
      name: DOCK_STORE_NAME,
      // Kept at version 1: `finishedByThread` is additive and optional. Existing
      // `{ collapsed }` v1 payloads hydrate cleanly with `finishedByThread: {}`,
      // and older v1 readers ignore unknown keys on downgrade.
      version: 1,
      storage: hydrationSafeDockStorage,
      partialize: (state) => ({
        collapsed: state.collapsed,
        finishedByThread: state.finishedByThread,
      }),
      merge: (persistedState, currentState) => {
        if (!hydrating) return currentState;
        const raw =
          persistedState && typeof persistedState === "object"
            ? (persistedState as Record<string, unknown>)
            : {};
        const collapsed = collapsedEditedWhileHydrating
          ? currentState.collapsed
          : typeof raw.collapsed === "boolean"
            ? raw.collapsed
            : currentState.collapsed;
        const persistedFinished = filterPreHydrationDeletions(
          sanitizeFinishedByThread(raw.finishedByThread),
        );
        const finishedByThread =
          Object.keys(currentState.finishedByThread).length > 0
            ? mergeFinishedByThreadMaps(persistedFinished, currentState.finishedByThread)
            : persistedFinished;
        return {
          ...currentState,
          collapsed,
          finishedByThread,
        };
      },
      onRehydrateStorage: () => {
        const token = ++activeHydrationToken;
        if (!hydrating) resetHydrationTracking();
        hydrating = true;
        return (state, error) => {
          if (token !== activeHydrationToken) return;
          const shouldFlush = dirtyWhileHydrating;
          hydrating = false;
          resetHydrationTracking();
          if (error || !state) return;
          const snapshot: PersistedDockState = {
            collapsed: state.collapsed,
            finishedByThread: state.finishedByThread,
          };
          lastPersistedSnapshot = snapshot;
          if (shouldFlush) {
            void baseDockStorage.setItem(DOCK_STORE_NAME, {
              state: snapshot,
              version: 1,
            });
          }
        };
      },
    },
  ),
);

/** Reset store state and ephemeral caches for tests without emitting persistence writes. */
export function resetThreadBackgroundTasksDockStore(): void {
  activeHydrationToken += 1;
  hydrating = false;
  resetHydrationTracking();
  stopRequestedMarks.clear();
  liveCachedOutputs.clear();
  const hadFinishedOutputs = finishedCachedOutputs.size > 0;
  finishedCachedOutputs.clear();
  lastPersistedSnapshot = {
    collapsed: false,
    finishedByThread: INITIAL_EMPTY_FINISHED,
  };
  useThreadBackgroundTasksDockStore.setState({
    collapsed: false,
    dismissedTasksKeyByThread: {},
    dismissedFinishedKeyByThread: {},
    finishedByThread: INITIAL_EMPTY_FINISHED,
  });
  if (hadFinishedOutputs) notifyFinishedOutputCacheListeners();
}
