import { randomUUID } from "node:crypto";
import {
  BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH,
  backgroundTaskOutputSchema,
  type BackgroundTask,
  type BackgroundTaskCategory,
  type BackgroundTaskKind,
  type RuntimeEvent,
} from "@/shared/contracts";
import { msg } from "@/shared/messages";
import { backgroundTasksEqual } from "@/shared/remote/contract/backgroundTaskReduce";
import { BACKGROUND_TASK_OUTPUT_ACTION_ID } from "@/shared/remote/contract/backgroundTaskReduceSpec";
import type { AcpSessionActionInfo } from "../base";
import type { JobInfo, OpenCodeClient, V2Event } from "./clientTypes";
import { readOpenCodeRecord } from "./readers";

export const OPENCODE_BACKGROUND_TASK_STOP_ACTION_ID = "background-task.stop.v1";
export const OPENCODE_BACKGROUND_TASK_OUTPUT_ACTION_ID = BACKGROUND_TASK_OUTPUT_ACTION_ID;

const STOP_TIMEOUT_MS = 10_000;
const STOP_SETTLE_WAIT_MS = 500;
const OUTPUT_READ_TIMEOUT_MS = 10_000;
const JOB_SYNC_TIMEOUT_MS = 30_000;
const MAX_COMMAND_CHARS = 16_384;
const MAX_LABEL_CHARS = 256;
const MAX_TRACKED_LABELS = 64;
const MAX_OUTPUT_CHARS = BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH;
const SHELL_OUTPUT_PAGE_LIMIT = 65_536;

export interface OpenCodeBackgroundTasksRuntime {
  readonly client: OpenCodeClient;
  readonly sessionId: string;
  readonly directory: string;
}

export interface OpenCodeBackgroundTasksOptions {
  readonly now?: () => number;
}

interface TrackedJob {
  info: JobInfo;
  token: string;
  startedAt: number;
  locationDirectory?: string;
}

interface SyncObservation {
  info: JobInfo;
  locationDirectory?: string;
}

interface ActiveSync {
  seq: number;
  updates: Map<string, SyncObservation>;
}

interface PendingStop {
  resolve: () => void;
  reject: (error: Error) => void;
  promise: Promise<Record<string, unknown>>;
}

interface PendingOutputRead {
  promise: Promise<Record<string, unknown>>;
  cancel: (error: Error) => void;
}

interface ShellOutputPage {
  output: string;
  cursor: number;
  size: number;
  truncated: boolean;
}

/**
 * Tracks OpenCode V2 background jobs (`experimental.job.updated` +
 * `experimental.job.list`), translating non-subagent jobs into Poracode's
 * shared `BackgroundTask` contract and handling per-task Stop and shell output
 * tailing.
 */
export class OpenCodeBackgroundTasks {
  private readonly now: () => number;
  private readonly jobs = new Map<string, TrackedJob>();
  private readonly jobLabels = new Map<string, string>();
  private readonly activeSyncs = new Set<ActiveSync>();
  private nextSyncSeq = 0;
  private readonly stops = new Map<string, PendingStop>();
  private readonly outputReads = new Map<string, PendingOutputRead>();
  private lastPublishedTasks: readonly BackgroundTask[] = [];

  constructor(
    private readonly threadId: string,
    private readonly getRuntime: () => OpenCodeBackgroundTasksRuntime | undefined,
    private readonly onEvents?: (events: RuntimeEvent[]) => void,
    options: OpenCodeBackgroundTasksOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  /** Keep updates for already-tracked descendant jobs even before child sessions register. */
  accepts(event: V2Event): boolean {
    if (event.type !== "experimental.job.updated") return false;
    const info = readJobInfo(readOpenCodeRecord(event.data)?.info);
    return info !== undefined && this.jobs.has(info.id);
  }

  observe(rawInfo: unknown, locationDirectory?: string): RuntimeEvent[] {
    const info = readJobInfo(rawInfo);
    if (!info) return [];
    const dir = locationDirectory || undefined;
    for (const syncEntry of this.activeSyncs) {
      syncEntry.updates.set(info.id, { info, ...(dir ? { locationDirectory: dir } : {}) });
    }
    if (info.kind === "subagent") return [];
    if (info.status !== "running") {
      if (!this.removeTrackedJob(info.id)) return [];
      return this.publishIfChanged();
    }
    this.upsertRunningJob(info, dir);
    return this.publishIfChanged();
  }

  /**
   * Capture a readable label for a Code Mode background job from its
   * launching `execute` script before or after `experimental.job.updated` lands.
   */
  recordJobLabel(jobId: string, rawCodeOrLabel: string): RuntimeEvent[] {
    if (!jobId) return [];
    const label = extractFirstLineLabel(rawCodeOrLabel);
    if (!label) return [];
    const existing = this.jobLabels.get(jobId);
    if (existing === label) return [];
    this.jobLabels.delete(jobId);
    this.jobLabels.set(jobId, label);
    this.evictExcessLabels(jobId);
    if (!this.jobs.has(jobId)) return [];
    return this.publishIfChanged();
  }

  /**
   * Capture concurrent SSE job updates while an authoritative
   * `experimental.job.list` snapshot is in flight so a stale response can
   * neither resurrect ended work nor drop newly started jobs.
   */
  beginSync(): { finish: (listed: unknown) => RuntimeEvent[]; abort: () => void } {
    const entry: ActiveSync = { seq: (this.nextSyncSeq += 1), updates: new Map() };
    this.activeSyncs.add(entry);
    return {
      finish: (listed) => {
        if (!this.activeSyncs.delete(entry) || !Array.isArray(listed)) return [];
        for (const other of [...this.activeSyncs]) {
          if (other.seq < entry.seq) this.activeSyncs.delete(other);
        }
        const merged = new Map<string, SyncObservation>();
        for (const rawJob of listed) {
          const job = readJobInfo(rawJob);
          if (!job || job.kind === "subagent" || job.status !== "running") continue;
          merged.set(job.id, { info: job });
        }
        for (const [id, observation] of entry.updates) {
          if (observation.info.kind === "subagent" || observation.info.status !== "running") {
            merged.delete(id);
            continue;
          }
          merged.set(id, observation);
        }
        for (const id of [...this.jobs.keys()]) {
          if (!merged.has(id)) this.removeTrackedJob(id);
        }
        for (const observation of merged.values()) {
          this.upsertRunningJob(observation.info, observation.locationDirectory);
        }
        return this.publishIfChanged();
      },
      abort: () => {
        this.activeSyncs.delete(entry);
      },
    };
  }

  /** Reconcile tracked background jobs against the server's authoritative job list. */
  async sync(): Promise<void> {
    const runtime = this.getRuntime();
    if (!runtime || !canListJobs(runtime.client)) return;
    const sync = this.beginSync();
    let events: RuntimeEvent[] = [];
    try {
      const listed = await runtime.client.experimental.job.list(
        { sessionID: runtime.sessionId, descendants: true, status: "running" },
        { signal: AbortSignal.timeout(JOB_SYNC_TIMEOUT_MS) },
      );
      const current = this.getRuntime();
      if (
        !current ||
        current.client !== runtime.client ||
        current.sessionId !== runtime.sessionId
      ) {
        return;
      }
      if (Array.isArray(listed)) {
        events = sync.finish(listed);
      }
    } catch (error) {
      const current = this.getRuntime();
      if (current && current.client === runtime.client) {
        console.warn("[opencode] background job sync failed:", error);
      }
    } finally {
      sync.abort();
    }
    if (events.length > 0) {
      this.onEvents?.(events);
    }
  }

  getTasks(): readonly BackgroundTask[] {
    return this.buildTasks();
  }

  listActions(): readonly AcpSessionActionInfo[] {
    const runtime = this.getRuntime();
    if (!runtime) return [];
    return [
      ...(canCancelJob(runtime.client) ? [{ id: OPENCODE_BACKGROUND_TASK_STOP_ACTION_ID }] : []),
      ...(canReadShellOutput(runtime.client)
        ? [{ id: OPENCODE_BACKGROUND_TASK_OUTPUT_ACTION_ID }]
        : []),
    ];
  }

  async invoke(actionId: string, payload: unknown): Promise<Record<string, unknown>> {
    if (actionId === OPENCODE_BACKGROUND_TASK_STOP_ACTION_ID) return this.invokeStop(payload);
    if (actionId === OPENCODE_BACKGROUND_TASK_OUTPUT_ACTION_ID) return this.invokeOutput(payload);
    throw new Error(msg("thread.sessionActionUnavailable"));
  }

  reset(): RuntimeEvent[] {
    const unavailable = new Error(msg("thread.sessionActionUnavailable"));
    for (const stop of [...this.stops.values()]) {
      stop.reject(unavailable);
    }
    this.stops.clear();
    for (const read of [...this.outputReads.values()]) {
      read.cancel(unavailable);
    }
    this.outputReads.clear();
    this.activeSyncs.clear();
    this.jobs.clear();
    this.jobLabels.clear();
    return this.publishIfChanged();
  }

  private removeTrackedJob(jobId: string): boolean {
    const previous = this.jobs.get(jobId);
    if (!previous) return false;
    this.jobs.delete(jobId);
    this.jobLabels.delete(jobId);
    this.stops.get(previous.token)?.resolve();
    this.cancelOutputRead(previous.token);
    return true;
  }

  private upsertRunningJob(info: JobInfo, locationDirectory?: string): void {
    const existing = this.jobs.get(info.id);
    if (existing && isSameJobRun(existing, info)) {
      existing.info = info;
      if (locationDirectory) existing.locationDirectory = locationDirectory;
      return;
    }
    if (existing) {
      this.jobLabels.delete(info.id);
      const unavailable = new Error(msg("thread.sessionActionUnavailable"));
      this.stops.get(existing.token)?.reject(unavailable);
      this.cancelOutputRead(existing.token);
    }
    this.jobs.set(info.id, {
      info,
      token: randomUUID(),
      startedAt: validTimestamp(info.time?.started) ?? this.now(),
      ...(locationDirectory ? { locationDirectory } : {}),
    });
  }

  private evictExcessLabels(keepId: string): void {
    for (const existingId of this.jobLabels.keys()) {
      if (this.jobLabels.size <= MAX_TRACKED_LABELS) return;
      if (existingId === keepId || this.jobs.has(existingId)) continue;
      this.jobLabels.delete(existingId);
    }
  }

  private publishIfChanged(): RuntimeEvent[] {
    const next = this.buildTasks();
    if (backgroundTasksEqual(this.lastPublishedTasks, next)) return [];
    this.lastPublishedTasks = next;
    return [{ type: "background_tasks.changed", threadId: this.threadId, tasks: [...next] }];
  }

  private buildTasks(): BackgroundTask[] {
    const runtime = this.getRuntime();
    const client = runtime?.client;
    const canStop = canCancelJob(client);
    const canReadOutput = canReadShellOutput(client);
    const tasks: BackgroundTask[] = [];
    for (const tracked of this.jobs.values()) {
      tasks.push(this.toBackgroundTask(tracked, canStop, canReadOutput));
    }
    return tasks;
  }

  private toBackgroundTask(
    tracked: TrackedJob,
    canStop: boolean,
    canReadOutput: boolean,
  ): BackgroundTask {
    const { info, token } = tracked;
    const startedAt = validTimestamp(info.time?.started) ?? tracked.startedAt;
    const mapped = this.describeJob(info);
    const hasShellId =
      info.kind === "shell" && typeof info.shellID === "string" && info.shellID.length > 0;
    return {
      taskId: info.id,
      kind: mapped.kind,
      category: mapped.category,
      description: mapped.description,
      ...(mapped.command ? { command: mapped.command } : {}),
      startedAt,
      ...(canStop
        ? {
            stopAction: {
              id: OPENCODE_BACKGROUND_TASK_STOP_ACTION_ID,
              payload: { jobId: info.id, token },
            },
          }
        : {}),
      ...(canReadOutput && hasShellId
        ? {
            outputAction: {
              id: OPENCODE_BACKGROUND_TASK_OUTPUT_ACTION_ID,
              payload: { jobId: info.id, token },
            },
          }
        : {}),
    };
  }

  private describeJob(info: JobInfo): {
    kind: BackgroundTaskKind;
    category: BackgroundTaskCategory;
    description: string;
    command?: string;
  } {
    switch (info.kind) {
      case "shell": {
        const command = trimBounded(info.command, MAX_COMMAND_CHARS);
        const title = trimBounded(info.title, MAX_COMMAND_CHARS);
        return {
          kind: "command",
          category: "command",
          description: title ?? command ?? "",
          ...(command ? { command } : {}),
        };
      }
      case "codemode": {
        const title = trimBounded(info.title, MAX_LABEL_CHARS);
        const recorded = this.jobLabels.get(info.id);
        const description =
          (!title || title === "Code Mode script") && recorded
            ? recorded
            : (title ?? "Code Mode script");
        return { kind: "other", category: "tool", description };
      }
      case "image":
      case "video": {
        const prefix = `Generate ${info.kind}`;
        const title = trimBounded(info.title, MAX_LABEL_CHARS);
        const path = trimBounded(info.path, MAX_LABEL_CHARS);
        const description =
          title ?? (path ? boundHead(`${prefix}: ${path}`, MAX_LABEL_CHARS) : prefix);
        return { kind: "other", category: "tool", description };
      }
      default: {
        const title = trimBounded((info as { title?: unknown }).title, MAX_LABEL_CHARS);
        return { kind: "other", category: "other", description: title ?? "" };
      }
    }
  }

  private async invokeStop(payload: unknown): Promise<Record<string, unknown>> {
    const { jobId, token } = parseActionPayload(payload);
    const runtime = this.getRuntime();
    const tracked = this.jobs.get(jobId);
    if (!runtime || !canCancelJob(runtime.client) || !tracked || tracked.token !== token) {
      throw new Error(msg("thread.sessionActionUnavailable"));
    }
    const existing = this.stops.get(token);
    if (existing) return existing.promise;

    const abortController = new AbortController();
    const settled = Promise.withResolvers<void>();
    settled.promise.catch(() => {});
    const done = Promise.withResolvers<Record<string, unknown>>();
    done.promise.catch(() => {});
    let rejectedError: Error | undefined;
    const stopEntry: PendingStop = {
      resolve: () => settled.resolve(),
      reject: (error) => {
        rejectedError = error;
        abortController.abort(error);
        settled.reject(error);
      },
      promise: done.promise,
    };
    this.stops.set(token, stopEntry);

    void (async (): Promise<Record<string, unknown>> => {
      try {
        try {
          await Promise.race([
            runtime.client.experimental.job.cancel(
              { id: jobId },
              {
                signal: AbortSignal.any([
                  abortController.signal,
                  AbortSignal.timeout(STOP_TIMEOUT_MS),
                ]),
              },
            ),
            settled.promise,
          ]);
        } catch (error) {
          throw rejectedError ?? error;
        }
        if (this.getRuntime()?.client !== runtime.client) {
          throw new Error(msg("thread.sessionActionUnavailable"));
        }
        if (this.jobs.get(jobId)?.token !== token) {
          return {};
        }
        await this.waitForStopConfirmation({
          jobId,
          token,
          runtime,
          settledPromise: settled.promise,
          abortSignal: abortController.signal,
          getRejectedError: () => rejectedError,
        });
        return {};
      } finally {
        if (this.stops.get(token) === stopEntry) {
          this.stops.delete(token);
        }
      }
    })().then(done.resolve, done.reject);

    return done.promise;
  }

  private async waitForStopConfirmation(input: {
    jobId: string;
    token: string;
    runtime: OpenCodeBackgroundTasksRuntime;
    settledPromise: Promise<void>;
    abortSignal: AbortSignal;
    getRejectedError: () => Error | undefined;
  }): Promise<void> {
    const { jobId, token, runtime, settledPromise, abortSignal, getRejectedError } = input;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        settledPromise,
        new Promise<void>((resolve) => {
          settleTimer = setTimeout(resolve, STOP_SETTLE_WAIT_MS);
        }),
      ]);
    } finally {
      if (settleTimer !== undefined) clearTimeout(settleTimer);
    }

    if (this.getRuntime()?.client !== runtime.client) {
      throw new Error(msg("thread.sessionActionUnavailable"));
    }
    if (this.jobs.get(jobId)?.token !== token) {
      return;
    }

    if (canListJobs(runtime.client)) {
      const sync = this.beginSync();
      let syncEvents: RuntimeEvent[] = [];
      try {
        const listed = await Promise.race([
          runtime.client.experimental.job.list(
            { sessionID: runtime.sessionId, descendants: true, status: "running" },
            { signal: AbortSignal.any([abortSignal, AbortSignal.timeout(STOP_TIMEOUT_MS)]) },
          ),
          settledPromise,
        ]);
        if (this.getRuntime()?.client !== runtime.client) {
          throw new Error(msg("thread.sessionActionUnavailable"));
        }
        if (this.jobs.get(jobId)?.token !== token) {
          return;
        }
        if (Array.isArray(listed)) {
          syncEvents = sync.finish(listed);
        }
      } catch (error) {
        const rejected = getRejectedError();
        if (rejected) throw rejected;
        if (this.getRuntime()?.client !== runtime.client) {
          throw new Error(msg("thread.sessionActionUnavailable"), { cause: error });
        }
      } finally {
        sync.abort();
      }
      if (syncEvents.length > 0) {
        this.onEvents?.(syncEvents);
      }
      if (this.jobs.get(jobId)?.token !== token) {
        return;
      }
    }

    throw new Error(msg("thread.backgroundTaskStopUnconfirmed"));
  }

  private async invokeOutput(payload: unknown): Promise<Record<string, unknown>> {
    const { jobId, token } = parseActionPayload(payload);
    const runtime = this.getRuntime();
    const tracked = this.jobs.get(jobId);
    if (
      !runtime ||
      !canReadShellOutput(runtime.client) ||
      !tracked ||
      tracked.token !== token ||
      tracked.info.kind !== "shell" ||
      typeof tracked.info.shellID !== "string" ||
      tracked.info.shellID.length === 0
    ) {
      throw new Error(msg("thread.sessionActionUnavailable"));
    }
    const inflight = this.outputReads.get(token);
    if (inflight) return inflight.promise;

    const shellID = tracked.info.shellID;
    const directory = tracked.locationDirectory ?? runtime.directory;
    const abortController = new AbortController();
    const cancelled = Promise.withResolvers<never>();
    cancelled.promise.catch(() => {});
    const done = Promise.withResolvers<Record<string, unknown>>();
    done.promise.catch(() => {});
    let cancelledError: Error | undefined;
    const entry: PendingOutputRead = {
      promise: done.promise,
      cancel: (error) => {
        cancelledError = error;
        abortController.abort(error);
        cancelled.reject(error);
      },
    };
    this.outputReads.set(token, entry);

    const isCurrentTarget = (): boolean => {
      const currentRuntime = this.getRuntime();
      const currentTracked = this.jobs.get(jobId);
      return (
        currentRuntime !== undefined &&
        currentRuntime.client === runtime.client &&
        canReadShellOutput(currentRuntime.client) &&
        currentTracked !== undefined &&
        currentTracked.token === token &&
        currentTracked.info.kind === "shell" &&
        currentTracked.info.shellID === shellID
      );
    };

    const readShellPage = async (cursor: number, limit?: number): Promise<ShellOutputPage> => {
      const raw = await Promise.race([
        runtime.client.shell.output(
          {
            id: shellID,
            location: { directory },
            cursor,
            ...(limit !== undefined ? { limit } : {}),
          },
          {
            signal: AbortSignal.any([
              abortController.signal,
              AbortSignal.timeout(OUTPUT_READ_TIMEOUT_MS),
            ]),
          },
        ),
        cancelled.promise,
      ]).catch((error) => {
        if (cancelledError) throw cancelledError;
        if (isTimeoutError(error)) {
          throw new Error(msg("thread.sessionActionFailed"), { cause: error });
        }
        throw error;
      });
      return parseShellOutputPage(raw);
    };

    void (async (): Promise<Record<string, unknown>> => {
      try {
        const probe = await readShellPage(Number.MAX_SAFE_INTEGER);
        if (!isCurrentTarget()) {
          throw new Error(msg("thread.sessionActionUnavailable"));
        }
        if (probe.size === 0) {
          return { output: "", totalBytes: 0, truncated: false };
        }

        let start = Math.max(0, probe.size - MAX_OUTPUT_CHARS);
        let page = await readShellPage(start, SHELL_OUTPUT_PAGE_LIMIT);
        if (!isCurrentTarget()) {
          throw new Error(msg("thread.sessionActionUnavailable"));
        }
        if (page.cursor < page.size) {
          start = Math.max(0, page.size - MAX_OUTPUT_CHARS);
          page = await readShellPage(start, SHELL_OUTPUT_PAGE_LIMIT);
          if (!isCurrentTarget()) {
            throw new Error(msg("thread.sessionActionUnavailable"));
          }
        }

        const { text: boundedOutput, clipped } = boundTail(page.output, MAX_OUTPUT_CHARS);
        const truncated = start > 0 || page.truncated || page.cursor < page.size || clipped;
        try {
          const parsed = backgroundTaskOutputSchema.parse({
            output: boundedOutput,
            totalBytes: page.size,
            truncated,
          });
          return {
            output: parsed.output,
            totalBytes: parsed.totalBytes,
            truncated: parsed.truncated,
          };
        } catch (error) {
          throw new Error(msg("thread.sessionActionFailed"), { cause: error });
        }
      } finally {
        if (this.outputReads.get(token) === entry) this.outputReads.delete(token);
      }
    })().then(done.resolve, done.reject);

    return done.promise;
  }

  private cancelOutputRead(token: string): void {
    const entry = this.outputReads.get(token);
    if (!entry) return;
    this.outputReads.delete(token);
    entry.cancel(new Error(msg("thread.sessionActionUnavailable")));
  }
}

function canCancelJob(client: OpenCodeClient | undefined): boolean {
  return (
    typeof (client as { experimental?: { job?: { cancel?: unknown } } } | undefined)?.experimental
      ?.job?.cancel === "function"
  );
}

function canListJobs(client: OpenCodeClient | undefined): boolean {
  return (
    typeof (client as { experimental?: { job?: { list?: unknown } } } | undefined)?.experimental
      ?.job?.list === "function"
  );
}

function canReadShellOutput(client: OpenCodeClient | undefined): boolean {
  return (
    typeof (client as { shell?: { output?: unknown } } | undefined)?.shell?.output === "function"
  );
}

function readJobInfo(value: unknown): JobInfo | undefined {
  const record = readOpenCodeRecord(value);
  if (!record) return undefined;
  return typeof record.id === "string" && record.id.length > 0
    ? (record as unknown as JobInfo)
    : undefined;
}

function parseActionPayload(payload: unknown): { jobId: string; token: string } {
  const input = readOpenCodeRecord(payload);
  return {
    jobId: typeof input?.jobId === "string" ? input.jobId : "",
    token: typeof input?.token === "string" ? input.token : "",
  };
}

function parseShellOutputPage(value: unknown): ShellOutputPage {
  const outer = readOpenCodeRecord(value);
  const record = readOpenCodeRecord(outer?.data);
  if (
    !record ||
    typeof record.output !== "string" ||
    typeof record.size !== "number" ||
    !Number.isSafeInteger(record.size) ||
    record.size < 0 ||
    typeof record.cursor !== "number" ||
    !Number.isSafeInteger(record.cursor) ||
    record.cursor < 0 ||
    typeof record.truncated !== "boolean"
  ) {
    throw new Error(msg("thread.sessionActionFailed"));
  }
  return {
    output: record.output,
    cursor: record.cursor,
    size: record.size,
    truncated: record.truncated,
  };
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  return error.cause instanceof Error && error.cause.name === "TimeoutError";
}

function isSameJobRun(existing: TrackedJob, incoming: JobInfo): boolean {
  if (existing.info.kind !== incoming.kind) return false;
  const existingStarted = validTimestamp(existing.info.time?.started);
  const incomingStarted = validTimestamp(incoming.time?.started);
  if (existingStarted !== undefined && incomingStarted !== undefined) {
    return existingStarted === incomingStarted;
  }
  return true;
}

function validTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function trimBounded(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return boundHead(trimmed, maxChars);
}

function extractFirstLineLabel(raw: string): string | undefined {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine ? boundHead(firstLine, MAX_LABEL_CHARS) : undefined;
}

function boundHead(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const sliced = value.slice(0, maxChars);
  const lastUnit = sliced.charCodeAt(sliced.length - 1);
  return lastUnit >= 0xd800 && lastUnit <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

function boundTail(value: string, maxChars: number): { text: string; clipped: boolean } {
  if (value.length <= maxChars) return { text: value, clipped: false };
  let text = value.slice(-maxChars);
  const firstUnit = text.charCodeAt(0);
  if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff) text = text.slice(1);
  const lastUnit = text.charCodeAt(text.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) text = text.slice(0, -1);
  return { text, clipped: true };
}
