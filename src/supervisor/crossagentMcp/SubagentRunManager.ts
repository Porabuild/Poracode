import { randomBytes } from "node:crypto";
import { authoritativeAssistantText } from "@/shared/assistantMessageText";
import { toError } from "@/shared/errorMessage";
import type {
  AgentCapability,
  AgentKind,
  ProjectLocation,
  RuntimeEvent,
  SessionRef,
  ThreadConfig,
  ThreadServerRequestId,
  ToolCallPayload,
} from "@/shared/contracts";
import type { AgentAdapter, StructuredSessionHandle } from "@/supervisor/agents/base";
import type { HostResourceAdmission } from "@/supervisor/runtime/hostResourceAdmission";
import { ForwardedRuntimeItemTracker } from "./ForwardedRuntimeItemTracker";
import {
  SubagentAttemptRunner,
  type AttemptExecutionState,
  type SubagentAttemptEnvironment,
} from "./SubagentAttemptRunner";
import { MAX_RETAINED_TRANSCRIPT_CHARS, SubagentTranscript } from "./SubagentTranscript";
import { SubagentCapabilityChangeError, SubagentSpawnError } from "./errors";
import { prepareSubagentRun, type PreparedSubagentRun } from "./spawnPlan";
import type { parseCompactResult } from "./compactResult";
import { parseCompactRunReport } from "./compactRunResult";
import { readRunResult } from "./runResult";
import {
  canContinueRun,
  prepareContinuation,
  prepareWorkerTurn,
  type ContinuableRun,
} from "./continuationPlan";
export { MAX_RUNNING_OUTPUT_TAIL_CHARS } from "./runResult";
import { RunLifecycle, type RunLifecycleEvent } from "./RunLifecycle";
import { waitForRuns } from "./waitForRuns";
export { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS } from "./waitTiming";
import type {
  SubagentAttemptResult,
  SubagentRunSummary,
  SpawnAgentRequest,
  SubagentRunHost,
  SubagentRunStatus,
  SubagentWaitOptions,
  SubagentWaitResult,
} from "./types";

/** Max concurrent live children per parent thread. */
export const MAX_CONCURRENT_CHILDREN_PER_PARENT = 128;
/**
 * Bound terminal result retention for long-lived parent threads. Sized to a
 * full concurrent fan-out plus its follow-ups, so a lead that waits only after
 * every helper finished still finds each result.
 */
export const MAX_RETAINED_RUNS_PER_PARENT = 2 * MAX_CONCURRENT_CHILDREN_PER_PARENT;

export interface SubagentRunManagerDeps {
  adapters: Map<AgentKind, AgentAdapter>;
  host: SubagentRunHost;
  /**
   * Optional: the supervisor's one host execution-slot owner. Every child
   * attempt (structured and one-shot) holds one `agent-session` slot from
   * before its process starts until disposal/exit is observed.
   */
  admission?: HostResourceAdmission;
  /**
   * Settings-filtered provider capabilities from the same status pipeline that
   * serves the roster. `null` explicitly denies a provider; `undefined` falls
   * back to live adapter capabilities when no cached status exists.
   */
  getDefaultRuntimeVariant?: (kind: AgentKind) => string | null | undefined;
  getStatusCapabilities?: (
    kind: AgentKind,
    runtimeVariant?: string,
  ) => AgentCapability | null | undefined;
  /**
   * Optional join deadline for the whole child teardown, including creation,
   * startup and interrupt. Production uses the shared lifecycle constant.
   */
  structuredDisposalTimeoutMs?: number;
  environment?: SubagentAttemptEnvironment;
}

interface RunRecord extends AttemptExecutionState, ContinuableRun {
  continuedFrom?: string;
  report: ReturnType<typeof parseCompactResult> | undefined;
  runId: string;
  createdAt: number;
  parentThreadId: string;
  childThreadId: string;
  label: string;
  background: boolean;
  plan: PreparedSubagentRun;
  attemptIndex: number;
  attemptSettled: boolean;
  /** Latest provider error for this attempt; a later failed turn carries no detail. */
  attemptErrorMessage?: string;
  steering: SteerState | undefined;
  steerGeneration: number;
  attemptResults: SubagentAttemptResult[];
  status: SubagentRunStatus;
  /** Assistant text accumulated for the current attempt. */
  readonly output: string;
  /** Assistant text accumulated across every fallback attempt. */
  readonly cursorOutput: string;
  readonly transcript: SubagentTranscript;
  /** Authoritative replacements indexed against append-only `cursorOutput`. */
  readonly cursorOutputEdits: SubagentTranscript["cursorOutputEdits"];
  /** Direct child items started under the synthetic Agent row. */
  stepCount: number;
  /**
   * Child-side ids and incarnation markers for forwarded `request.opened` events awaiting a
   * resolution. Drained on settle/cancel via synthetic `request.resolved`
   * events so the parent's request panel doesn't show a stale prompt.
   */
  pendingRequestIds: Map<string, symbol>;
  forwardedRuntimeItems: ForwardedRuntimeItemTracker;
  cancelRequested: boolean;
  turnStarted: boolean;
  turnDispatched: boolean;
  error:
    | {
        message: string;
        may_have_side_effects: boolean;
      }
    | undefined;
  settled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
  /**
   * True once the lead has received this run's terminal result (wait/status)
   * or continued/steered it. Retention evicts collected runs before any
   * result the lead has not yet seen.
   */
  collected?: true;
}

export { SubagentSpawnError } from "./errors";

/**
 * Bookkeeping for one in-flight steer. `completion` records whether the child
 * reported a turn end during the steer (`pending`) and whether a follow-up
 * turn then started (`resumed`). `onDrained` is armed only by the
 * interrupt-and-restart fallback, which must wait for the interrupted turn to
 * settle before it can open the replacement turn.
 */
interface SteerState {
  completion: "none" | "pending" | "resumed";
  onDrained?: () => void;
  onStarted?: () => void;
}

/** Upper bound for a child to acknowledge a steer interrupt before the steer fails. */
const STEER_INTERRUPT_DRAIN_TIMEOUT_MS = 30_000;

/**
 * Whether a live child can accept a steer: natively via `steerTurn`, or via
 * the shared interrupt-and-restart path every structured session supports as
 * long as it can interrupt and start turns.
 */
function handleSupportsSteer(handle: StructuredSessionHandle | undefined): boolean {
  if (!handle) return false;
  return !!handle.steerTurn || (!!handle.interruptTurn && !!handle.startTurn);
}

/** Prefix used for a child's re-tagged item ids inside the parent stream. */
function childItemPrefix(runId: string, attemptIndex: number): string {
  return `${runId}:${attemptIndex + 1}:`;
}

/** Synthetic parent tool_call item id that hosts the subagent's child items. */
function syntheticItemId(runId: string): string {
  return `sub:${runId}`;
}

/**
 * Delimiter joining a runId to a child's server-request id when a forwarded
 * `request.opened` is namespaced into the parent stream. A double-colon can't
 * appear in a hex runId, and parsing splits on the FIRST occurrence, so an
 * original request id that itself contains "::" still round-trips intact.
 */
const REQUEST_ID_SEPARATOR = "::";

/** Namespace a child request id under its run for the parent stream. */
function namespacedRequestId(runId: string, requestId: string): string {
  return `${runId}${REQUEST_ID_SEPARATOR}${requestId}`;
}

/**
 * Recover `{ runId, requestId }` from a namespaced id. Returns `undefined` when
 * the id isn't a namespaced subagent request (non-string, or no delimiter),
 * signalling the caller to fall through to the normal session resolve path.
 */
function parseNamespacedRequestId(
  namespaced: ThreadServerRequestId,
): { runId: string; requestId: string } | undefined {
  if (typeof namespaced !== "string") return undefined;
  const idx = namespaced.indexOf(REQUEST_ID_SEPARATOR);
  if (idx <= 0) return undefined;
  return {
    runId: namespaced.slice(0, idx),
    requestId: namespaced.slice(idx + REQUEST_ID_SEPARATOR.length),
  };
}

/**
 * Owns cross-provider subagent child runs. Each child is a real provider
 * structured session created directly from the adapter registry (NOT a
 * thread-store thread), whose item-level runtime events are re-tagged and
 * merged into the spawning parent thread's stream under a synthetic sub-agent
 * tool_call tile.
 */
export class SubagentRunManager {
  private readonly runs = new Map<string, RunRecord>();
  /** Runs ever started per parent thread; see {@link memberRunActivity}. */
  private readonly startedRunCounts = new Map<string, number>();
  private readonly lifecycle = new RunLifecycle();
  private readonly attemptRunner: SubagentAttemptRunner;

  constructor(private readonly deps: SubagentRunManagerDeps) {
    this.attemptRunner = new SubagentAttemptRunner(
      deps.host,
      deps.admission,
      deps.structuredDisposalTimeoutMs,
      (parentThreadId) => {
        // Actual retirement is separate from logical turn settlement. Late
        // confirmation makes records prunable and wakes queued capacity users.
        this.pruneSettledRuns(parentThreadId);
        this.lifecycle.emit(parentThreadId, "changed");
      },
      deps.environment,
    );
  }

  /**
   * Join/retry every child retirement still holding capacity (bounded per
   * child). Used by cancellation retries and supervisor shutdown; custody is
   * retained, never cancelled, when a disposal is still hanging.
   */
  async retryRetirements(): Promise<void> {
    await this.attemptRunner.retryRetirements();
  }

  /** Validate every workflow stage before any process is launched. */
  validateRequests(parentThreadId: string, requests: readonly SpawnAgentRequest[]): void {
    const parent = this.requireParent(parentThreadId);
    for (const request of requests) {
      const plan = prepareSubagentRun(this.deps, parent, request);
      if (
        process.platform === "win32" ||
        plan.projectLocation.kind === "wsl" ||
        plan.attempts.some((attempt) => attempt.config.executionEnvironment?.kind === "wsl")
      ) {
        throw new SubagentSpawnError(
          "run_workflow currently requires native macOS or Linux execution. Windows and WSL worker shutdown cannot yet guarantee write ownership release; use standalone compact spawn_agent runs instead.",
        );
      }
    }
  }

  subscribe(parentThreadId: string, listener: (event: RunLifecycleEvent) => void): () => void {
    return this.lifecycle.subscribe(parentThreadId, listener);
  }

  /**
   * Member runs of a parent thread: how many are running or still hold child
   * resources, and how many were ever started (continuations included). The
   * start count only grows while the thread is open, so comparing two reads
   * reveals a run that started and finished in between.
   */
  memberRunActivity(parentThreadId: string): {
    active: number;
    started: number;
  } {
    return {
      active: this.activeCountForParent(parentThreadId),
      started: this.startedRunCounts.get(parentThreadId) ?? 0,
    };
  }

  roleRunningCount(parentThreadId: string, roleId: string): number {
    let count = 0;
    for (const record of this.runs.values()) {
      if (
        record.parentThreadId === parentThreadId &&
        record.status === "running" &&
        record.plan.crewRole?.id === roleId
      ) {
        count += 1;
      }
    }
    return count;
  }

  /** Host-only join without MCP transport deadlines or parent model polling. */
  async waitForSettlement(parentThreadId: string, runId: string): Promise<SubagentWaitResult> {
    const record = this.ownedRun(runId, parentThreadId);
    if (!record) return { status: "failed", output: `Unknown run_id: ${runId}` };
    await record.settledPromise;
    // A cancelled turn can settle before its process stops. Keep workflow
    // ownership until teardown confirms that the worker has released it.
    await this.teardown(record);
    return this.collectResult(record);
  }

  /** Validate and start one child run, returning its id immediately. */
  spawn(parentThreadId: string, request: SpawnAgentRequest): { runId: string } {
    return this.spawnMany(parentThreadId, [request])[0]!;
  }

  /**
   * Atomically validate and start several runs. Every child is launched before
   * control returns, so callers can fan out without serial MCP round trips.
   */
  spawnMany(
    parentThreadId: string,
    requests: readonly SpawnAgentRequest[],
  ): Array<{ runId: string }> {
    if (requests.length === 0) throw new SubagentSpawnError("tasks must not be empty");
    const parent = this.requireParent(parentThreadId);
    const active = this.activeCountForParent(parentThreadId);
    if (active + requests.length > MAX_CONCURRENT_CHILDREN_PER_PARENT) {
      throw new SubagentSpawnError(
        `Too many concurrent subagents (max ${MAX_CONCURRENT_CHILDREN_PER_PARENT}, ${active} already running).`,
      );
    }
    const plans = requests.map((request) => prepareSubagentRun(this.deps, parent, request));
    this.assertCrewRoleParallelLimits(parentThreadId, plans);
    return plans.map((plan) => this.startRun(parentThreadId, plan));
  }

  private assertCrewRoleParallelLimits(
    parentThreadId: string,
    plans: readonly PreparedSubagentRun[],
  ): void {
    const requestedByRole = new Map<
      string,
      { count: number; role: NonNullable<PreparedSubagentRun["crewRole"]> }
    >();
    for (const plan of plans) {
      const role = plan.crewRole;
      if (!role) continue;
      const request = requestedByRole.get(role.id);
      requestedByRole.set(role.id, { role, count: (request?.count ?? 0) + 1 });
    }
    for (const { role, count } of requestedByRole.values()) {
      const running = this.roleRunningCount(parentThreadId, role.id);
      if (count > role.parallel) {
        throw new SubagentSpawnError(
          `Role ${role.label} allows ${role.parallel} run(s) at once; this call asked for ${count}.`,
        );
      }
      if (running + count > role.parallel) {
        throw new SubagentSpawnError(
          `Role ${role.label} allows ${role.parallel} run(s) at once and ${running} are running. Wait for one to finish.`,
        );
      }
    }
  }

  private startRun(
    parentThreadId: string,
    plan: PreparedSubagentRun,
    continuation?: { sessionRef: SessionRef; fromRunId: string },
  ): { runId: string } {
    const runId = randomBytes(6).toString("hex");
    const firstAttempt = plan.attempts[0]!;
    const childThreadId = this.childThreadId(parentThreadId, runId, 0);

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const transcript = new SubagentTranscript();
    const record: RunRecord = {
      report: undefined,
      runId,
      createdAt: Date.now(),
      parentThreadId,
      childThreadId,
      label: firstAttempt.label,
      background: plan.background,
      plan,
      attemptIndex: 0,
      attemptSettled: false,
      steering: undefined,
      steerGeneration: 0,
      attemptResults: [],
      status: "running",
      transcript,
      get output() {
        return transcript.output;
      },
      get cursorOutput() {
        return transcript.cursorOutput;
      },
      get cursorOutputEdits() {
        return transcript.cursorOutputEdits;
      },
      stepCount: 0,
      handle: undefined,
      oneShot: undefined,
      pendingRequestIds: new Map<string, symbol>(),
      forwardedRuntimeItems: new ForwardedRuntimeItemTracker(),
      cancelRequested: false,
      turnStarted: false,
      turnDispatched: false,
      steerReady: false,
      ...(continuation
        ? {
            resumeSessionRef: continuation.sessionRef,
            continuedFrom: continuation.fromRunId,
          }
        : {}),
      error: undefined,
      settled: false,
      settledPromise,
      resolveSettled,
    };
    this.runs.set(runId, record);
    this.startedRunCounts.set(parentThreadId, (this.startedRunCounts.get(parentThreadId) ?? 0) + 1);

    // Emit the synthetic parent tile so the delegated-agent renderer picks it up.
    const startPayload: ToolCallPayload = {
      name: firstAttempt.label,
      ...(plan.title ? { title: plan.title } : {}),
      status: "running",
      isCrossagent: true,
      crossagentStatus: "running",
      crossagentProvider: firstAttempt.provider,
      ...(record.continuedFrom ? { isSubAgentResume: true } : {}),
      ...(plan.crewRole ? { subAgentType: plan.crewRole.label } : {}),
    };
    this.deps.host.appendRuntimeEvent(parentThreadId, {
      type: "item.started",
      threadId: parentThreadId,
      itemId: syntheticItemId(runId),
      itemType: "tool_call",
      payload: startPayload,
    });

    void this.runAttempt(record, 0);

    return { runId };
  }

  /** Block until the run settles, needs input, or the timeout elapses. */
  async waitFor(
    runId: string,
    timeoutMs: number,
    parentThreadId?: string,
    options?: SubagentWaitOptions,
  ): Promise<SubagentWaitResult> {
    const record = this.ownedRun(runId, parentThreadId);
    if (!record) {
      return { status: "failed", output: `Unknown run_id: ${runId}` };
    }
    await waitForRuns([record], timeoutMs, this.lifecycle);
    return this.collectResult(record, options);
  }

  /** Wait for several already-running children concurrently under one deadline. */
  async waitForMany(
    runIds: readonly string[],
    timeoutMs: number,
    parentThreadId?: string,
    options?: SubagentWaitOptions | ((runId: string) => SubagentWaitOptions),
    mode: "all" | "any" = "all",
  ): Promise<Array<{ run_id: string } & SubagentWaitResult>> {
    const records = runIds.map((runId) => this.ownedRun(runId, parentThreadId));
    await waitForRuns(records, timeoutMs, this.lifecycle, mode);
    return runIds.map((runId, index) => ({
      run_id: runId,
      ...(records[index]
        ? this.collectResult(
            records[index],
            typeof options === "function" ? options(runId) : options,
          )
        : { status: "failed" as const, output: `Unknown run_id: ${runId}` }),
    }));
  }

  getStatus(
    runId: string,
    parentThreadId?: string,
    options?: SubagentWaitOptions,
  ): SubagentWaitResult {
    const record = this.ownedRun(runId, parentThreadId);
    if (!record) return { status: "failed", output: `Unknown run_id: ${runId}` };
    return this.collectResult(record, options);
  }

  listRuns(parentThreadId: string): SubagentRunSummary[] {
    const out: SubagentRunSummary[] = [];
    for (const record of this.runs.values()) {
      if (record.parentThreadId !== parentThreadId) continue;
      out.push({
        run_id: record.runId,
        name: record.label,
        status: record.status,
        background: record.background,
        attempt: record.attemptIndex + 1,
        attempt_count: record.plan.attempts.length,
        ...(record.plan.crewRole ? { role: record.plan.crewRole.id } : {}),
        can_steer:
          canContinueRun(record) ||
          (record.status === "running" &&
            record.steerReady &&
            !record.steering &&
            handleSupportsSteer(record.handle)),
        ...(record.continuedBy ? { continued_by: record.continuedBy } : {}),
      });
    }
    return out;
  }

  getCapacity(parentThreadId: string): {
    running: number;
    stopping?: number;
    limit: number;
    available_slots: number;
  } {
    const occupied = this.activeCountForParent(parentThreadId);
    const running = [...this.runs.values()].filter(
      (record) => record.parentThreadId === parentThreadId && record.status === "running",
    ).length;
    return {
      running,
      ...(occupied > running ? { stopping: occupied - running } : {}),
      limit: MAX_CONCURRENT_CHILDREN_PER_PARENT,
      available_slots: MAX_CONCURRENT_CHILDREN_PER_PARENT - occupied,
    };
  }

  /**
   * Refuse a live steer whose provider would need a fresh process for the
   * currently effective settings. Contributor-mode consent is a per-process
   * posture, so steering an opted-out child into more work would run it under
   * the posture it launched with. The live child is left running; a genuine
   * continuation opens a fresh writer through the ordinary path instead.
   */
  private assertSteerPostureCurrent(record: RunRecord, attemptIndex: number): void {
    const handle = record.handle;
    const attempt = record.plan.attempts[attemptIndex];
    if (!handle?.requiresRestartForConfig || !attempt) return;
    const resolveSettings = this.deps.host.resolveAgentSettings;
    if (!resolveSettings) return;
    const location = record.resolvedProjectLocation ?? record.plan.projectLocation;
    const settings = resolveSettings(attempt.adapter, location);
    if (handle.requiresRestartForConfig(attempt.config, settings)) {
      throw new SubagentSpawnError(
        "This subagent's provider settings changed; start a fresh continuation instead of steering the running child",
      );
    }
  }

  /**
   * Continue a completed provider session, or correct a live child. Sessions with a native
   * `steerTurn` enqueue it onto the running turn. Every other structured
   * session takes the same interrupt-and-restart path the main thread uses:
   * preserve provider work, interrupt, wait for the turn to settle, then open
   * the correction as a fresh turn on the same session. `name` labels a
   * completed worker's next task; a live correction keeps its current label.
   */
  async steer(
    runId: string,
    prompt: string,
    parentThreadId: string,
    background = false,
    name?: string,
    roleRequest?: SpawnAgentRequest,
  ): Promise<{ runId: string; continuedFrom?: string }> {
    const record = this.ownedRun(runId, parentThreadId);
    if (!record) throw new SubagentSpawnError(`Unknown run_id: ${runId}`);
    if (!prompt.trim()) throw new SubagentSpawnError("prompt is required");
    if (record.status !== "running")
      return this.continueCompletedRun(record, prompt, background, roleRequest, name);
    if (!record.steerReady)
      throw new SubagentSpawnError("Subagent is still starting; try again once it is ready");
    const handle = record.handle;
    if (!handleSupportsSteer(handle) || !handle)
      throw new SubagentSpawnError("This subagent cannot receive messages");
    if (record.steering)
      throw new SubagentSpawnError(
        "The previous message to this subagent is still being delivered",
      );
    const nextPlan =
      !handle.steerTurn && roleRequest
        ? prepareWorkerTurn(
            this.deps,
            this.requireParent(parentThreadId),
            record,
            prompt,
            record.background,
            roleRequest,
          )
        : undefined;
    const attemptIndex = record.attemptIndex;
    this.assertSteerPostureCurrent(record, attemptIndex);
    const steering: SteerState = { completion: "none" };
    record.steerGeneration += 1;
    record.steering = steering;
    const config = record.plan.attempts[attemptIndex]!.config;
    try {
      if (handle.steerTurn) {
        await handle.steerTurn(prompt, config);
      } else {
        await this.interruptAndRestartTurn(
          record,
          attemptIndex,
          steering,
          handle,
          prompt,
          config,
          nextPlan,
        );
      }
      if (!this.isCurrentAttempt(record, attemptIndex)) {
        throw new SubagentSpawnError("Subagent stopped before the message was delivered");
      }
    } catch (error) {
      if (record.steering === steering && steering.completion === "resumed") {
        this.finishAttempt(
          record,
          attemptIndex,
          "failed",
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    } finally {
      if (record.steering === steering) {
        record.steering = undefined;
        if (steering.completion === "pending") {
          this.finishAttempt(record, attemptIndex, "completed");
        }
      }
    }
    return { runId };
  }

  /**
   * A crew role keeps one helper conversation: a new task for a role whose
   * latest run completed on the same winning configured option continues that
   * provider session, so the helper keeps its context instead of rediscovering
   * the repo. The role's current reasoning and Fast apply to the continued
   * turn. Returns undefined - the caller spawns fresh - when the role still has
   * an active run, its configured identity changed, or the session cannot
   * resume. A provider capability failure propagates instead of starting a
   * fresh default-context helper.
   */
  async continueRole(
    parentThreadId: string,
    request: SpawnAgentRequest,
    background: boolean,
  ): Promise<{ runId: string; continuedFrom: string } | undefined> {
    const roleId = request.crewRole?.id;
    if (!roleId) return undefined;
    let latest: RunRecord | undefined;
    for (const record of this.runs.values()) {
      if (record.parentThreadId !== parentThreadId || record.plan.crewRole?.id !== roleId) continue;
      if (!record.settled) return undefined;
      // `runs` iterates in creation order. `createdAt` is a millisecond clock, so
      // a continuation can tie with its predecessor and must still win.
      latest = record;
    }
    if (!latest || latest.status !== "completed" || latest.continuedBy || latest.resuming)
      return undefined;
    // Internal/manually constructed plans without snapshot metadata preserve
    // the previous raw requested-context precheck. Provider/model identity is
    // checked by the shared prepareWorkerTurn comparison inside the guarded
    // flow below.
    if (latest.plan.crewRole?.selection === undefined) {
      const internalAttempt = latest.plan.attempts[latest.attemptIndex];
      if (
        !internalAttempt ||
        (internalAttempt.config.contextSize || undefined) !== (request.contextSize || undefined)
      ) {
        return undefined;
      }
    }
    try {
      return await this.continueCompletedRun(
        latest,
        request.prompt,
        background,
        request,
        request.name,
      );
    } catch (error) {
      if (error instanceof SubagentCapabilityChangeError) throw error;
      if (error instanceof SubagentSpawnError) return undefined;
      throw error;
    }
  }

  private async continueCompletedRun(
    record: RunRecord,
    prompt: string,
    background: boolean,
    selectionUpdate?: SpawnAgentRequest,
    name?: string,
  ): Promise<{ runId: string; continuedFrom: string }> {
    const parentThreadId = record.parentThreadId;
    if (record.resuming)
      throw new SubagentSpawnError("This worker's follow-up is already starting");
    record.resuming = { cancelled: false };
    try {
      const previous = record.continuedBy ? this.runs.get(record.continuedBy) : undefined;
      if (previous?.status === "failed" && !previous.turnDispatched) {
        // An explicit retry can arrive before failed startup cleanup finishes.
        await this.teardown(previous);
      }
      const plan = prepareContinuation(
        this.deps,
        this.requireParent(parentThreadId),
        record,
        prompt,
        background,
        selectionUpdate,
        name,
      );
      // Completion releases readers before process disposal. Join it before
      // reopening the same provider session; concurrent use can corrupt history.
      await this.teardown(record);
      if (
        record.resuming.cancelled ||
        record.cancelRequested ||
        this.ownedRun(record.runId, parentThreadId) !== record
      ) {
        throw new SubagentSpawnError("Parent or worker closed before the follow-up started");
      }
      this.requireParent(parentThreadId);
      if (this.activeCountForParent(parentThreadId) >= MAX_CONCURRENT_CHILDREN_PER_PARENT) {
        throw new SubagentSpawnError("Too many concurrent subagents to start a follow-up");
      }
      this.assertCrewRoleParallelLimits(parentThreadId, [plan]);
      // Keep completed reports, workflow joins and transcript cursors immutable.
      // Only the run receipt is new: the provider conversation keeps its identity.
      const next = this.startRun(parentThreadId, plan, {
        sessionRef: record.sessionRef!,
        fromRunId: record.runId,
      });
      record.continuedBy = next.runId;
      record.collected = true;
      return { ...next, continuedFrom: record.runId };
    } finally {
      delete record.resuming;
      this.pruneSettledRuns(parentThreadId);
    }
  }

  /**
   * Interrupt-and-restart steer for sessions without native `steerTurn`.
   * The interrupted turn surfaces as a normal completion, which
   * {@link finishAttempt} parks as `pending` while `record.steering` is set;
   * this waits for that signal, then starts the replacement turn so the child
   * reports `working`/`turn.started` again and the run stays alive.
   */
  private async interruptAndRestartTurn(
    record: RunRecord,
    attemptIndex: number,
    steering: SteerState,
    handle: StructuredSessionHandle,
    prompt: string,
    config: ThreadConfig,
    nextPlan?: PreparedSubagentRun,
  ): Promise<void> {
    const generation = record.steerGeneration;
    const drained = new Promise<void>((resolve) => {
      steering.onDrained = resolve;
    });
    await handle.prepareSteerInterrupt?.();
    if (!this.isCurrentAttempt(record, attemptIndex)) return;
    await handle.interruptTurn!();
    if (steering.completion !== "pending" && this.isCurrentAttempt(record, attemptIndex)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new SubagentSpawnError("Subagent did not accept the message in time")),
          STEER_INTERRUPT_DRAIN_TIMEOUT_MS,
        );
      });
      try {
        await Promise.race([drained, timedOut]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (!this.isCurrentAttempt(record, attemptIndex)) return;
    // Consume only the interrupted turn's completion, before the replacement
    // can complete synchronously or hold startTurn open for its entire reply.
    if (steering.completion === "pending") steering.completion = "resumed";
    delete steering.onDrained;
    const started = new Promise<void>((resolve) => {
      steering.onStarted = resolve;
    });
    record.turnStarted = false;
    if (nextPlan) {
      const nextAttempt = nextPlan.attempts[0]!;
      const { crewRole: previousRole, ...previousPlan } = record.plan;
      const nextWinningIndex = nextPlan.crewRole?.optionIndices?.[0];
      const previousOptionIndices = previousRole?.optionIndices;
      const mergedOptionIndices =
        previousOptionIndices && nextWinningIndex !== undefined
          ? Array.from({ length: attemptIndex + 1 }, (_, index) =>
              index === attemptIndex ? nextWinningIndex : previousOptionIndices[index],
            )
          : undefined;
      const optionIndices =
        mergedOptionIndices &&
        mergedOptionIndices.every((value): value is number => value !== undefined)
          ? mergedOptionIndices
          : undefined;
      let nextCrewRole: PreparedSubagentRun["crewRole"];
      if (nextPlan.crewRole) {
        const { optionIndices: _nextOptionIndices, ...rest } = nextPlan.crewRole;
        nextCrewRole = { ...rest, ...(optionIndices ? { optionIndices } : {}) };
      }
      record.plan = {
        ...previousPlan,
        ...(nextCrewRole ? { crewRole: nextCrewRole } : {}),
        prompt: nextPlan.prompt,
        attempts: record.plan.attempts
          .slice(0, attemptIndex + 1)
          .map((attempt, index) => (index === attemptIndex ? nextAttempt : attempt)),
      };
      record.label = nextAttempt.label;
      prompt = nextPlan.prompt;
      config = nextAttempt.config;
    }
    const turn = handle.startTurn!(prompt, config).catch((error: unknown) => {
      // A later correction can interrupt this prompt after delivery returns.
      if (record.steerGeneration === generation) {
        this.finishAttempt(
          record,
          attemptIndex,
          "failed",
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    });
    // Handles may resolve at dispatch or at turn completion. A working/started
    // signal acknowledges delivery without leaving the full-turn promise unobserved.
    await Promise.race([started, turn, record.settledPromise]);
  }

  /** Interrupt + dispose a single run. */
  async cancel(runId: string, parentThreadId?: string): Promise<void> {
    const record = this.ownedRun(runId, parentThreadId);
    if (!record) return;
    record.cancelRequested = true;
    this.settle(record, "cancelled", undefined, { teardown: false });
    await this.teardown(record);
  }

  /**
   * Route a resolution for a forwarded child request back to its handle.
   * `namespacedRequestId` is the `${runId}::${requestId}` id the parent stream
   * carried. Returns `false` when it isn't a subagent request (no delimiter, or
   * an unknown run) so the caller can fall through to the normal session path;
   * `true` once the owning run is found. Resolution errors propagate so clients
   * keep the request available for retry.
   */
  async resolveChildServerRequest(
    requestId: ThreadServerRequestId,
    response: unknown,
    parentThreadId: string,
    requirePending = false,
  ): Promise<boolean> {
    const parsed = parseNamespacedRequestId(requestId);
    if (!parsed) return false;
    const record = this.runs.get(parsed.runId);
    if (!record) return false;
    if (record.parentThreadId !== parentThreadId)
      throw new SubagentSpawnError("This request belongs to another parent thread.");
    const handle = record.handle;
    const pending = record.pendingRequestIds.get(parsed.requestId);
    if (!pending || !handle?.resolveServerRequest) {
      if (requirePending)
        throw new SubagentSpawnError("The forwarded request is no longer pending.");
      return true;
    }
    await handle.resolveServerRequest(parsed.requestId, response);
    // An adapter can open a new request under the same id before the
    // acknowledgement for this reply comes back.
    if (record.handle === handle && record.pendingRequestIds.get(parsed.requestId) === pending) {
      record.pendingRequestIds.delete(parsed.requestId);
      this.lifecycle.emit(record.parentThreadId, "changed");
    }
    return true;
  }

  /**
   * Explicit parent Stop: cancel every live child of the parent — foreground,
   * detached background, and any follow-up still joining disposal — without
   * evicting run receipts or unregistering the parent. `interrupted` also
   * fences queued workflow stages. Future delegation (including continuing a
   * completed run) stays available; close owns eviction through
   * {@link cancelAllForThread}.
   *
   * Stop joins teardown for every live or unretired run of this parent,
   * including a custody retained from an earlier failed disposal, so a real
   * cleanup failure reaches the caller and a later Stop retries that same
   * custody. Other parents' runs and retirements are never touched.
   */
  async interruptForThread(parentThreadId: string): Promise<void> {
    this.lifecycle.emit(parentThreadId, "interrupted");
    for (const record of this.runs.values()) {
      if (record.parentThreadId !== parentThreadId) continue;
      // A continuation that is already joining disposal has no live attempt:
      // stop it before it opens the next writer. Clearing `resuming` (in the
      // continuation flow) leaves a later explicit continuation available.
      if (record.resuming) record.resuming.cancelled = true;
      if (record.status !== "running") continue;
      record.cancelRequested = true;
      this.settle(record, "cancelled");
    }
    // `settle` starts teardown without blocking, so collect every join now and
    // await them together: parent Stop itself is not serialized behind any one
    // child, but its result still reports a failed retirement.
    const joins = [...this.runs.values()].flatMap((record) =>
      record.parentThreadId === parentThreadId && this.attemptRunner.hasLiveResources(record)
        ? [this.teardown(record)]
        : [],
    );
    // Retirements retained from an earlier failed disposal may no longer be
    // reachable through a current record; retry only this parent's custody.
    joins.push(this.attemptRunner.retryRetirements(parentThreadId));
    const outcomes = await Promise.allSettled(joins);
    const failure = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    if (failure) throw toError(failure.reason);
  }

  /**
   * Cancel every live child of a parent and evict all of its run records.
   * Called on parent thread close.
   *
   * A record whose teardown has not confirmed still keeps reachable
   * {lease, handle/cleanup} custody: the attempt runner retains each generation
   * from cleanup start. Late exit/disposal releases automatically; shutdown
   * joins pending cleanup or retries a rejection through `retryRetirements`.
   */
  cancelAllForThread(parentThreadId: string): void {
    this.lifecycle.emit(parentThreadId, "closed");
    this.startedRunCounts.delete(parentThreadId);
    for (const record of [...this.runs.values()]) {
      if (record.parentThreadId !== parentThreadId) continue;
      record.cancelRequested = true;
      this.settle(record, "cancelled");
      this.runs.delete(record.runId);
    }
  }

  private ownedRun(runId: string, parentThreadId?: string): RunRecord | undefined {
    const record = this.runs.get(runId);
    return record && (!parentThreadId || record.parentThreadId === parentThreadId)
      ? record
      : undefined;
  }

  private requireParent(parentThreadId: string): {
    projectLocation: ProjectLocation;
    config: ThreadConfig;
  } {
    const parent = this.deps.host.getParentContext(parentThreadId);
    if (!parent) throw new SubagentSpawnError("Parent thread is no longer active");
    return parent;
  }

  private activeCountForParent(parentThreadId: string): number {
    let count = 0;
    for (const record of this.runs.values()) {
      if (
        record.parentThreadId === parentThreadId &&
        (record.status === "running" || this.attemptRunner.hasLiveResources(record))
      )
        count += 1;
    }
    return count;
  }

  private childThreadId(parentThreadId: string, runId: string, attemptIndex: number): string {
    return `${parentThreadId}::sub::${runId}::attempt::${attemptIndex + 1}`;
  }

  private runAttempt(record: RunRecord, attemptIndex: number): void {
    if (record.cancelRequested || record.settled) return;
    const attempt = record.plan.attempts[attemptIndex];
    if (!attempt) {
      this.settle(record, "failed", "No subagent attempt is available");
      return;
    }

    record.attemptIndex = attemptIndex;
    record.attemptSettled = false;
    delete record.attemptErrorMessage;
    record.steering = undefined;
    record.childThreadId = this.childThreadId(record.parentThreadId, record.runId, attemptIndex);
    record.label = attempt.label;
    record.transcript.resetAttempt();
    record.error = undefined;
    record.turnStarted = false;
    record.turnDispatched = false;
    record.steerReady = false;
    delete record.sessionRef;
    record.handle = undefined;
    record.oneShot = undefined;

    if (attemptIndex > 0) {
      this.deps.host.appendRuntimeEvent(record.parentThreadId, {
        type: "item.updated",
        threadId: record.parentThreadId,
        itemId: syntheticItemId(record.runId),
        payload: {
          name: attempt.label,
          ...(record.plan.title ? { title: record.plan.title } : {}),
          status: "running",
          isCrossagent: true,
          crossagentProvider: attempt.provider,
          ...(record.continuedFrom ? { isSubAgentResume: true } : {}),
          ...(record.plan.crewRole ? { subAgentType: record.plan.crewRole.label } : {}),
          progress: { stepCount: record.stepCount },
        },
      });
    }

    this.attemptRunner.run(record, attemptIndex, attempt, {
      isActive: () => this.isCurrentAttempt(record, attemptIndex),
      onWorking: () => {
        if (record.steering?.completion === "pending") record.steering.completion = "resumed";
        record.steering?.onStarted?.();
      },
      onRuntimeEvent: (event) => this.onChildEvent(record, attemptIndex, event),
      onSettle: (status, errorMessage) =>
        this.finishAttempt(record, attemptIndex, status, errorMessage),
    });
  }

  /**
   * A final-display hook delivers its rewrite as an authoritative item.updated
   * payload after the text already streamed into `output`.
   * Replace that item's span so waitResult/settle report the final text (or
   * drop suppressed text) instead of the superseded stream.
   */
  private applyAuthoritativeOutput(
    record: RunRecord,
    attemptIndex: number,
    event: Extract<RuntimeEvent, { type: "item.updated" }>,
  ): void {
    const authoritative = authoritativeAssistantText(event.payload);
    if (authoritative === null) return;
    record.transcript.replace(event.itemId, authoritative, attemptIndex);
  }

  /**
   * Consume a child event: accumulate assistant output, drive lifecycle from
   * turn completion, and forward item-level + server-request events onto the
   * parent stream. Server requests are re-tagged (threadId → parent, requestId
   * namespaced under the run) so a child asking for permission/user input
   * surfaces in the parent's request panel and its resolution routes back via
   * {@link resolveChildServerRequest}. Turn/session/context events are NOT
   * forwarded — they belong to the child's own lifecycle and would corrupt the
   * parent thread's turn state if replayed under the parent threadId.
   */
  private onChildEvent(record: RunRecord, attemptIndex: number, event: RuntimeEvent): void {
    if (record.settled || record.attemptSettled || record.attemptIndex !== attemptIndex) {
      return;
    }
    switch (event.type) {
      case "error":
        record.attemptErrorMessage = event.message;
        return;
      case "turn.started":
        delete record.attemptErrorMessage;
        record.steerReady = true;
        // A native steer can start a follow-up turn if the original finished
        // during its round-trip. Keep that new turn alive until it completes.
        if (record.steering?.completion === "pending") record.steering.completion = "resumed";
        record.steering?.onStarted?.();
        break;
      case "content.delta":
        if (event.stream === "assistant_text") {
          if (event.replace) {
            this.applyAuthoritativeOutput(record, attemptIndex, {
              type: "item.updated",
              threadId: event.threadId,
              itemId: event.itemId,
              payload: {
                content: [{ kind: "text", text: event.delta }],
                displayAuthoritative: true,
              },
            });
          } else {
            record.transcript.append(event.itemId, event.delta);
          }
        }
        this.deps.host.appendRuntimeEvent(
          record.parentThreadId,
          this.retag(record, attemptIndex, event),
        );
        return;
      case "item.started":
        if (!event.parentItemId) {
          record.stepCount += 1;
          this.deps.host.appendRuntimeEvent(record.parentThreadId, {
            type: "item.updated",
            threadId: record.parentThreadId,
            itemId: syntheticItemId(record.runId),
            payload: {
              progress: { stepCount: record.stepCount },
              ...(record.plan.crewRole ? { subAgentType: record.plan.crewRole.label } : {}),
            },
          });
        }
        {
          const forwarded = this.retag(record, attemptIndex, event) as Extract<
            RuntimeEvent,
            { type: "item.started" }
          >;
          record.forwardedRuntimeItems.start(forwarded);
          this.deps.host.appendRuntimeEvent(record.parentThreadId, forwarded);
        }
        return;
      case "item.updated": {
        this.applyAuthoritativeOutput(record, attemptIndex, event);
        const forwarded = this.retag(record, attemptIndex, event) as Extract<
          RuntimeEvent,
          { type: "item.updated" }
        >;
        record.forwardedRuntimeItems.update(forwarded);
        this.deps.host.appendRuntimeEvent(record.parentThreadId, forwarded);
        return;
      }
      case "item.completed": {
        const forwarded = this.retag(record, attemptIndex, event) as Extract<
          RuntimeEvent,
          { type: "item.completed" }
        >;
        record.forwardedRuntimeItems.complete(forwarded.itemId);
        this.deps.host.appendRuntimeEvent(record.parentThreadId, forwarded);
        return;
      }
      case "request.opened":
        record.pendingRequestIds.set(event.requestId, Symbol());
        this.lifecycle.emit(record.parentThreadId, "changed");
        this.deps.host.appendRuntimeEvent(
          record.parentThreadId,
          this.retag(record, attemptIndex, event),
        );
        return;
      case "request.resolved":
        record.pendingRequestIds.delete(event.requestId);
        this.lifecycle.emit(record.parentThreadId, "changed");
        this.deps.host.appendRuntimeEvent(
          record.parentThreadId,
          this.retag(record, attemptIndex, event),
        );
        return;
      case "turn.completed": {
        record.turnStarted = false;
        // An interrupt-and-restart steer expects the running turn to end as
        // interrupted/cancelled; that is the drain signal, not a failure.
        const expectedInterrupt =
          record.steering?.onDrained !== undefined &&
          (event.state === "interrupted" || event.state === "cancelled");
        const ok = event.state === "completed" || expectedInterrupt;
        this.finishAttempt(
          record,
          attemptIndex,
          ok ? "completed" : "failed",
          ok ? undefined : (record.attemptErrorMessage ?? `Subagent turn ${event.state}`),
        );
        return;
      }
      case "usage.spent": {
        // Helper consumption is recorded on the parent thread, attributed to
        // the helper's provider (and crew role) so ledgers never bill it to the
        // lead. scopeId stays the helper's provider session, keeping its
        // counter scope separate from the lead's.
        const provider = record.plan.attempts[attemptIndex]?.provider;
        if (!provider) return;
        this.deps.host.appendRuntimeEvent(record.parentThreadId, {
          type: "usage.spent",
          threadId: record.parentThreadId,
          usage: {
            ...event.usage,
            helper: {
              agentKind: provider,
              ...(record.plan.crewRole ? { crewRoleId: record.plan.crewRole.id } : {}),
            },
          },
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * Re-tag a child event so it merges into the parent stream: point threadId at
   * the parent, prefix every child itemId, nest top-level child items under the
   * synthetic tile (deeper items keep their prefixed parent), and namespace
   * server-request ids under the run so resolutions route back to the child.
   */
  private retag(record: RunRecord, attemptIndex: number, event: RuntimeEvent): RuntimeEvent {
    const prefix = childItemPrefix(record.runId, attemptIndex);
    if (event.type === "request.opened" || event.type === "request.resolved") {
      return {
        ...event,
        threadId: record.parentThreadId,
        requestId: namespacedRequestId(record.runId, event.requestId),
      };
    }
    if (event.type === "item.started") {
      return {
        ...event,
        threadId: record.parentThreadId,
        itemId: prefix + event.itemId,
        parentItemId: event.parentItemId
          ? prefix + event.parentItemId
          : syntheticItemId(record.runId),
      };
    }
    if (
      event.type === "item.updated" ||
      event.type === "item.completed" ||
      event.type === "content.delta"
    ) {
      return {
        ...event,
        threadId: record.parentThreadId,
        itemId: prefix + event.itemId,
      };
    }
    return { ...event, threadId: record.parentThreadId };
  }

  private isCurrentAttempt(record: RunRecord, attemptIndex: number): boolean {
    return !record.settled && !record.attemptSettled && record.attemptIndex === attemptIndex;
  }

  private finishAttempt(
    record: RunRecord,
    attemptIndex: number,
    status: Exclude<SubagentRunStatus, "running">,
    errorMessage?: string,
  ): void {
    if (!this.isCurrentAttempt(record, attemptIndex)) return;
    if (record.steering && status === "completed") {
      record.steering.completion = "pending";
      record.steering.onDrained?.();
      record.steering.onStarted?.();
      return;
    }
    // A failed/cancelled attempt can never resume; release a waiting steer so
    // it observes the settled attempt instead of hanging until its timeout.
    record.steering?.onDrained?.();
    record.attemptSettled = true;
    this.drainPendingRequests(record);
    this.completeOpenForwardedItems(record);

    const attempt = record.plan.attempts[attemptIndex]!;
    record.attemptResults.push({
      attempt: attemptIndex + 1,
      provider: attempt.provider,
      model: attempt.model,
      status,
      output: record.output,
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(record.turnDispatched ? { may_have_side_effects: true } : {}),
    });

    const nextAttemptIndex = attemptIndex + 1;
    const mayRetry =
      status === "failed" &&
      !record.cancelRequested &&
      nextAttemptIndex < record.plan.attempts.length &&
      (record.plan.retryMode === "any-failure" || !record.turnDispatched);
    if (mayRetry) {
      void this.teardown(record).then(
        () => {
          if (record.cancelRequested || record.settled) {
            this.settle(record, "cancelled");
            return;
          }
          this.runAttempt(record, nextAttemptIndex);
        },
        (error: unknown) =>
          this.settle(record, "failed", `Subagent cleanup failed: ${String(error)}`),
      );
      return;
    }

    this.settle(record, status, errorMessage);
  }

  private drainPendingRequests(record: RunRecord): void {
    for (const requestId of record.pendingRequestIds.keys()) {
      this.deps.host.appendRuntimeEvent(record.parentThreadId, {
        type: "request.resolved",
        threadId: record.parentThreadId,
        requestId: namespacedRequestId(record.runId, requestId),
        outcome: "cancelled",
      });
    }
    record.pendingRequestIds.clear();
  }

  /**
   * Terminal transition (idempotent): mark settled, tear the child down, emit
   * the synthetic tile completion (which drains buffered child events in the
   * router), and release waiters.
   */
  private settle(
    record: RunRecord,
    status: SubagentRunStatus,
    errorMessage?: string,
    options?: { teardown?: boolean },
  ): void {
    if (record.settled) return;
    record.settled = true;
    if (record.status === "running") record.status = status;

    this.drainPendingRequests(record);
    this.completeOpenForwardedItems(record);
    // S5: freeze the settled transcript to its bounded tail before any consumer
    // (attempt results, compact report handoff, result payload) retains it.
    if (record.plan.resultMode === "compact") {
      record.report = parseCompactRunReport(record.transcript.displayMessages());
    }
    const attemptOutput =
      record.output.length > MAX_RETAINED_TRANSCRIPT_CHARS
        ? record.output.slice(-MAX_RETAINED_TRANSCRIPT_CHARS)
        : record.output;
    record.transcript.releaseSegments(
      errorMessage ? `${record.output}\n${errorMessage}`.trim() : record.output,
    );
    // Read the bounded tail back so the result payload retains the capped text
    // rather than the pre-release full transcript.
    const text = record.output;
    if (
      status !== "running" &&
      !record.attemptResults.some((attempt) => attempt.attempt === record.attemptIndex + 1)
    ) {
      const attempt = record.plan.attempts[record.attemptIndex];
      if (attempt) {
        record.attemptResults.push({
          attempt: record.attemptIndex + 1,
          provider: attempt.provider,
          model: attempt.model,
          status,
          output: attemptOutput,
          ...(errorMessage ? { error: errorMessage } : {}),
          ...(record.turnDispatched ? { may_have_side_effects: true } : {}),
        });
      }
    }

    if (options?.teardown !== false) {
      // Cancellation and host joins await this promise; legacy reads still settle with the turn.
      void this.teardown(record).catch(() => {});
    }

    if (errorMessage) {
      // Preserve the legacy failed-run output shape while also exposing the
      // structured error metadata added for retry safety.
      record.error = {
        message: errorMessage,
        may_have_side_effects: record.turnDispatched,
      };
    }
    const settlingProvider = record.plan.attempts[record.attemptIndex]?.provider;
    const payload: ToolCallPayload = {
      name: record.label,
      ...(record.plan.title ? { title: record.plan.title } : {}),
      status: record.status === "completed" ? "success" : "error",
      isCrossagent: true,
      crossagentStatus: record.status,
      ...(settlingProvider ? { crossagentProvider: settlingProvider } : {}),
      ...(record.continuedFrom ? { isSubAgentResume: true } : {}),
      ...(record.plan.crewRole ? { subAgentType: record.plan.crewRole.label } : {}),
      ...(record.stepCount > 0 ? { progress: { stepCount: record.stepCount } } : {}),
      ...(text ? { result: text } : {}),
    };
    this.deps.host.appendRuntimeEvent(record.parentThreadId, {
      type: "item.completed",
      threadId: record.parentThreadId,
      itemId: syntheticItemId(record.runId),
      payload,
    });

    record.resolveSettled();
    this.pruneSettledRuns(record.parentThreadId);
    this.lifecycle.emit(record.parentThreadId, "changed");
  }

  /**
   * Complete every child item whose provider never emitted a terminal event.
   * Descendants are closed before ancestors, matching normal nested-tool
   * teardown and preventing an open child from being stranded under a closed
   * provider-native Agent row.
   */
  private completeOpenForwardedItems(record: RunRecord): void {
    for (const event of record.forwardedRuntimeItems.drainTerminalEvents(record.parentThreadId)) {
      this.deps.host.appendRuntimeEvent(record.parentThreadId, event);
    }
  }

  private async teardown(record: RunRecord): Promise<void> {
    try {
      await this.attemptRunner.teardown(record);
      if (record.continuedFrom && record.status === "failed" && !record.turnDispatched) {
        const predecessor = this.runs.get(record.continuedFrom);
        if (predecessor?.continuedBy === record.runId) delete predecessor.continuedBy;
      }
    } catch (error) {
      record.error ??= {
        message: `Subagent cleanup failed: ${String(error)}`,
        may_have_side_effects: record.turnDispatched,
      };
      throw error;
    } finally {
      this.pruneSettledRuns(record.parentThreadId);
      this.lifecycle.emit(record.parentThreadId, "changed");
    }
  }

  /** Read a run's result for the lead; a terminal read marks it collected. */
  private collectResult(record: RunRecord, options?: SubagentWaitOptions): SubagentWaitResult {
    const result = readRunResult(record, options);
    if (record.status !== "running") record.collected = true;
    return result;
  }

  /**
   * Evicts settled runs beyond the retention cap. Runs whose results the lead
   * already collected go first, oldest first; uncollected terminal runs go only
   * once no collected run is left.
   */
  private pruneSettledRuns(parentThreadId: string): void {
    const settled = [...this.runs.values()].filter(
      (record) =>
        record.parentThreadId === parentThreadId &&
        record.status !== "running" &&
        !record.resuming &&
        !this.attemptRunner.hasLiveResources(record),
    );
    let excess = settled.length - MAX_RETAINED_RUNS_PER_PARENT;
    if (excess <= 0) return;
    const oldestFirst = (a: RunRecord, b: RunRecord) => a.createdAt - b.createdAt;
    const evictionOrder = [
      ...settled.filter((record) => record.collected).sort(oldestFirst),
      ...settled.filter((record) => !record.collected).sort(oldestFirst),
    ];
    for (const record of evictionOrder) {
      if (excess-- <= 0) break;
      this.runs.delete(record.runId);
    }
  }
}
