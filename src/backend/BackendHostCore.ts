import { resolveProviderRuntimeStart } from "@/shared/providerRuntimeSelection";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  pendingInterruptedTurn,
  pendingThreadActivity,
  retirePendingThreadState,
} from "@/host/remote/server/pendingInterruptedTurns";
import {
  closeAsyncDatabaseReads,
  enableAsyncDatabaseReads,
  warmAsyncDatabaseReads,
} from "@/host/db/asyncReads";
import {
  closeAsyncDatabaseWrites,
  enableAsyncDatabaseWrites,
  getAsyncDatabaseWrites,
  isAsyncDatabaseWritesReady,
} from "@/host/db/asyncWrites";
import {
  closeDatabase,
  dbAppendUsageEvents,
  dbGetThread,
  dbFindProjectByLocation,
  dbGetProject,
  dbTruncateThreadRuntimeAfter,
  initDatabase,
  dbClaimCheckpointRevertOperation,
  dbGetCheckpointRevertOperation,
  assertCheckpointRevertOperationTargetMatches,
  dbHasThreadRuntimeItem,
  dbUpdateCheckpointRevertPhases,
  acknowledgeRuntimeThreadGap,
  attachRuntimePersistenceDurableGapFromCurrentConnection,
  armRuntimeThreadForLaunch,
  getRuntimeThreadGapDescriptor,
  type CheckpointRevertFilesPhase,
  type CheckpointRevertOperationRow,
  type CheckpointRevertOutcome,
  type CheckpointRevertProviderPhase,
  type CheckpointRevertTruncatePhase,
  type CheckpointRevertClaim,
  getRuntimePersistenceShutdownReport,
  type RuntimeProducerSignal,
  type RuntimeShutdownReport,
} from "@/host/db";
import {
  commitRuntimeThreadPrefixAsync,
  waitForAsyncRuntimeWrites,
} from "@/host/db/runtimePersistenceRuntime";
import {
  capturePreparedDatabaseWriteAdmission,
  PreparedDatabaseUnavailableError,
} from "@/host/db/preparedDatabaseWriteAdmission";
import type {
  RuntimeHistoryGapAcknowledgeResult,
  RuntimeHistoryGapDescriptor,
} from "@/shared/runtimeHistoryNotice";
import { HostdClient, tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import { SupervisorClient, type SupervisorClientOptions } from "@/host/supervisor/SupervisorClient";
import { ensureHomeProjectRow } from "@/host/schedules/homeProject";
import { readWorkspaceLaunchSelection } from "@/host/threads/workspaceLaunchScope";
import { msg } from "@/shared/messages";
import {
  acknowledgeThreadForkInitialInstructions,
  isInheritedThreadForkItem,
  readThreadForkInitialInstructions,
} from "@/host/db/threadForks";
import { prepareLaunchMemory, recordMemoryUsage } from "@/host/memory/runtime";
import { HostDataFence } from "@/backend/ownership/hostDataFence";
import { HOST_ROOT_SUFFIX } from "@/backend/ownership/hostRootPaths";
import { ExecutionCustodyJournal } from "@/backend/executionCustody/ExecutionCustodyJournal";
import { inactivateLiveThreads, refreshExecutionCustody } from "@/backend/inactivateLiveThreads";
import { EXECUTION_CUSTODY_ERROR } from "@/host/db/projectsThreads";
import {
  persistSupervisorEvent,
  persistAdmittedSupervisorEvent,
} from "@/host/remote/server/runtimePersistence";
import { TerminalScrollbackPersistence } from "@/host/remote/server/terminalScrollbackPersistence";
import { dbGetThreadTerminalScrollbackRecord } from "@/host/db/terminalScrollback";
import { getSqlite } from "@/host/db/connection";
import { terminalStreamLedgerStore } from "@/host/db/terminalStreamLedgerStore";
import { RuntimeUsageRecorder } from "@/host/profile/runtimeUsageRecorder";
import { HostPersistenceProducerControl } from "@/backend/hostPersistenceProducerControl";
import { HostCanonicalAdmissionControl } from "@/backend/HostCanonicalAdmissionControl";
import { WriterQuiesceController, type WriterQuiesceResult } from "@/backend/quiesce/writerQuiesce";
import { settleOrphanedDelegatedAgentRuns } from "@/backend/delegatedAgentBootSettle";
import { DelegatedAgentSettlementRecovery } from "@/backend/delegatedAgentSettlementRecovery";
import type { SupervisorEvent } from "@/shared/ipc";
import { stripRuntimePayloadOriginMetadata } from "@/shared/runtimePayloadOriginProtocol";
import type { ProjectLocation } from "@/shared/contracts/common";
import { resolveProjectLocation } from "@/shared/worktree";
import type { ThreadConfig } from "@/shared/contracts/config";
import type { ProviderRevertAnchor } from "@/shared/contracts";

function isTimedOutError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("timed out");
}

/** Anchor absence is the capability declaration of the ACP-style structured
 * sessions; the supervisor surfaces it as a plain IPC error message. */
function isAnchorUnsupportedError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("does not support revert anchors");
}

/**
 * Cluster 5 journal writes run on the Rust writer when a writer child owns the
 * database. The `{ kind: "claimed" | "resume" | "replay", row }` shape matches
 * `native/hostdb-writer/src/writer/cluster5.rs` exactly; without a writer the
 * synchronous owner-connection implementation stays authoritative.
 */
async function claimCheckpointRevertOperation(
  input: Parameters<typeof dbClaimCheckpointRevertOperation>[0],
): Promise<CheckpointRevertClaim> {
  const writer = getAsyncDatabaseWrites();
  if (!writer) return dbClaimCheckpointRevertOperation(input);
  return writer.executeOp<CheckpointRevertClaim>("claim_checkpoint_revert_operation", {
    operationKey: input.operationKey,
    threadId: input.threadId,
    checkpointItemId: input.checkpointItemId,
    projectLocationJson: input.projectLocationJson,
    configJson: input.configJson,
    ...(input.explicitProjectLocationJson !== undefined
      ? { explicitProjectLocationJson: input.explicitProjectLocationJson }
      : {}),
  });
}

async function updateCheckpointRevertPhases(
  operationKey: string,
  update: Parameters<typeof dbUpdateCheckpointRevertPhases>[1],
): Promise<void> {
  const writer = getAsyncDatabaseWrites();
  if (!writer) {
    dbUpdateCheckpointRevertPhases(operationKey, update);
    return;
  }
  await writer.executeOp("update_checkpoint_revert_phases", {
    operationKey,
    update,
  });
}

export type RevertCheckpointRefusalReason = "THREAD_TURN_ACTIVE" | "INHERITED_FORK_HISTORY";

/** Typed refusal for a revert the backend declined before any side effect. */
export class RevertCheckpointRefusedError extends Error {
  constructor(
    public readonly reason: RevertCheckpointRefusalReason,
    message: string,
  ) {
    super(message);
    this.name = "RevertCheckpointRefusedError";
  }
}

export interface RevertCheckpointInput {
  threadId: string;
  checkpointItemId: string;
  /** Client-generated idempotency key: retries of the same logical revert
   * replay the stored outcome instead of re-executing phases. */
  operationKey: string;
  /** Where the checkpoint's project lives; required for the file-restore
   * phase. Frozen into the journal at claim time. */
  projectLocation?: ProjectLocation;
}

export type RevertCheckpointOutcome =
  | "completed"
  | "completed_local_only"
  | "ambiguous"
  | "failed"
  | "noop";

export interface RevertCheckpointResult {
  outcome: RevertCheckpointOutcome;
  /** True when a settled journal row was replayed instead of re-executed. */
  replayed: boolean;
  numTurns: number;
  providerPhase: CheckpointRevertProviderPhase;
  filesPhase: CheckpointRevertFilesPhase;
  truncatePhase: CheckpointRevertTruncatePhase;
  removedCompletedTurnAnchors: string[];
}

/** Narrow retryable handle to a database a failed construction could not close. */
export interface RetainedStartupCustody {
  /**
   * Retry the refused close. While the before-close hook still refuses this
   * throws and custody is retained (`closeDatabase` keeps the handle open);
   * after a successful close it is a no-op, so a composition can join it from
   * a retryable dispose barrier.
   */
  retryCloseDatabase(): void;
}

export interface BackendHostCoreOptions {
  baseDir: string;
  /** Override for isolated executor-store fixtures. */
  executorStateDir?: string;
  dbPath: string;
  /** The owning host lease generation; direct database harnesses may omit it. */
  ownerGeneration?: string;
  assertOwnerActive?(): void;
  /** Packaged read-only worker; direct/offline database harnesses omit it. */
  databaseReadWorkerPath?: string;
  databaseReadImagePreviews?: boolean;
  databaseSchemaMode?: "migrate" | "validate";
  markLiveThreadsInactiveOnOpen?: boolean;
  /**
   * Data-custody fence path (`hostDataFence.ts`). Compositions that fork this
   * core into a backend child pass the fence resolved by their owner: the
   * child takes it before opening SQLite and releases it only after the
   * database closes, so a killed owner cannot leave its orphaned child writing
   * a root a successor owner already leases. In-process compositions (headless)
   * omit it: the owner process holds the lease directly.
   */
  dataFencePath?: string;
  /**
   * Failed-startup custody handoff. When the constructor's cleanup close is
   * refused (its drain hook threw; the handle stays open and the fence, if
   * any, stays held), this callback receives the only retryable path to that
   * close. In-process compositions that own the root directly register it on
   * their dispose barrier so a transient refusal can still close cleanly
   * before the owner lease is released; a refusal that persists keeps the
   * lease with the owner until process death. Compositions that retire the
   * failed process instead (desktop backend child) omit it.
   */
  onStartupCustodyRetained?(custody: RetainedStartupCustody): void;
  supervisor: Omit<
    SupervisorClientOptions,
    | "baseDir"
    | "executorStateDir"
    | "onEvent"
    | "onReset"
    | "onOutputShed"
    | "onExecutionCustodyChanged"
  >;
  onEvent(event: SupervisorEvent): void;
  onReset(): void;
  /**
   * The supervisor shed queued terminal-output batches for these threads
   * under backend-IPC backpressure. Compositions ask their clients to
   * resynchronize those threads' terminal output from the supervisor — the
   * shed events never reached persistence, so without this the loss would
   * be silent.
   */
  onSupervisorOutputShed?(threadIds: string[]): void;
  /**
   * B1 GUI durable-gap recovery post-commit hook: an acknowledgement applied
   * (the durable notice exists and the matching episode evidence is cleared).
   * Composition roots use this to mark the thread in their live/replay scoping
   * gate and broadcast `resync-required`. It runs after the commit, only on
   * `applied`, and a throwing hook never fails the acknowledgement.
   */
  onRuntimeGapAcknowledged?(threadId: string): void;
  /**
   * Phase-5.2 hostd bridge injection. Compositions omit it and the bridge
   * starts only when `PORACODE_HOSTD_FRAMED_IPC=1` and a staged
   * `poracode-hostd` binary resolves; tests inject a fake so startup and
   * teardown are proven without spawning the real process owner.
   */
  hostdClientFactory?(dataDir: string): Promise<HostdClient>;
}

/**
 * Phase-5 rehearsal composition hooks. They are additive: the normal dispose
 * path still owns shutdown, and no production caller is required to use these.
 */
export interface BackendHostQuiesceOptions {
  /** Stop command/remote admission before the asynchronous drain begins. */
  closeAdmission?(): void | Promise<void>;
  /** Stop timers, schedulers, pollers and background services owned by the composition. */
  stopBackgroundServices?(): void | Promise<void>;
  /** Additional producer joins after the supervisor has been disposed. */
  retireProducers?(): void | Promise<void>;
}

/**
 * Process-agnostic owner for Poracode's durable state and agent runtime.
 * Desktop and headless composition roots add their own UI/network adapters,
 * while this core keeps database lifecycle and supervisor-event durability in
 * one place so it can move behind a transport without changing those services.
 */
export class BackendHostCore {
  readonly supervisorClient: SupervisorClient;
  private readonly terminalScrollbackPersistence: TerminalScrollbackPersistence;
  private readonly runtimeUsageRecorder: RuntimeUsageRecorder;
  private readonly pendingMemoryEntryIdsByThread = new Map<string, string[]>();
  private persistenceProducerControl: HostPersistenceProducerControl | null = null;
  private canonicalAdmissionControl: HostCanonicalAdmissionControl | null = null;
  private databaseOpen = false;
  private preparedDatabaseWriteAdmission: ((settingsRoot: string) => void) | null = null;
  private closing = false;
  private supervisorJoined = false;
  private supervisorDisposal: Promise<void> | null = null;
  private hostdClient: HostdClient | null = null;
  private hostdBridgeStart: Promise<void> | null = null;
  private disposal: Promise<void> | null = null;
  /** Serializes checkpoint reverts per thread: two clients reverting the same
   * thread run one after the other, and the second recount happens only after
   * the first compound fully settles. */
  private readonly revertLocks = new Map<string, Promise<unknown>>();
  private dataFence: HostDataFence | null = null;
  private executionCustody: ExecutionCustodyJournal | null = null;
  private readonly delegatedAgentRecovery: DelegatedAgentSettlementRecovery | null = null;

  constructor(private readonly options: BackendHostCoreOptions) {
    // Custody order: the fence is taken before SQLite opens and released only
    // after it closes, so the database is never writable without the fence.
    if (options.dataFencePath) {
      this.dataFence = HostDataFence.acquire(options.dataFencePath);
    }
    try {
      const ownerGeneration = options.ownerGeneration ?? randomUUID();
      const fence = this.dataFence;
      const writerGeneration = fence?.generation ?? ownerGeneration;
      this.executionCustody = ExecutionCustodyJournal.open({
        path: join(options.baseDir, "execution-custody.sqlite"),
        ownerGeneration,
        writerGeneration,
        assertActive: () => {
          fence?.assertActive(writerGeneration);
          options.assertOwnerActive?.();
        },
      });
      this.databaseOpen = true;
      const database = options.databaseSchemaMode
        ? initDatabase(options.dbPath, {
            schemaMode: options.databaseSchemaMode,
          })
        : initDatabase(options.dbPath);
      if (options.databaseReadWorkerPath) {
        enableAsyncDatabaseReads(
          options.dbPath,
          options.databaseReadWorkerPath,
          options.databaseReadImagePreviews,
        );
        // Clients load projects and threads right after the host starts.
        warmAsyncDatabaseReads();
      }
      if (options.databaseSchemaMode !== "validate") {
        // The Rust hostdb writer serves runtime-event batches when its binary
        // resolves; without one the controller falls back to the sync writer.
        // Unit tests construct hosts over fake paths with a mocked database
        // layer and must not spawn the real writer process.
        if (!process.env.VITEST) {
          enableAsyncDatabaseWrites(options.dbPath);
        }
      }
      this.preparedDatabaseWriteAdmission = capturePreparedDatabaseWriteAdmission(
        database,
        options.baseDir,
        options.dbPath,
      );
      this.delegatedAgentRecovery = new DelegatedAgentSettlementRecovery((threadId, events) =>
        options.onEvent({ type: "thread-runtime-events", threadId, events }),
      );
      if (options.databaseSchemaMode !== "validate") {
        // Eager runtime-owned durable-gap arm: one write per boot, committed
        // before any canonical event can be admitted. Storage failure is
        // classified into the typed degraded state (every canonical batch is
        // then refused) instead of silently succeeding unarmed. A validate-only
        // open never arms; offline imports and validate/seed opens never call
        // this entry point.
        attachRuntimePersistenceDurableGapFromCurrentConnection();
        // Settle delegated-agent rows orphaned by the previous supervisor
        // process before any supervisor exists: a fresh supervisor tracks
        // nothing, so a row still reading "running" belonged to a run that
        // died without a settle tile. Keeping the database honest here is
        // what lets renderer hydration treat a running Crossagent row as
        // alive instead of force-failing it.
        this.settleOrphanedDelegatedAgentRuns("boot");
      }
      if (options.markLiveThreadsInactiveOnOpen)
        inactivateLiveThreads((threadId) => this.isExecutionScopeBlocked(threadId));
      if (options.databaseSchemaMode !== "validate") {
        // Canonical Home row before this host can serve its first catalog or
        // launch: a managed root launches Home threads against
        // `startRemoteThread`, which refuses HOME_PROJECT_ID while the row is
        // absent. The existing helper reuses any row a renderer already
        // created (same fixed id/shape) and never mints a renderer-random id;
        // a validate-only/offline open writes nothing.
        ensureHomeProjectRow();
      }

      this.terminalScrollbackPersistence = new TerminalScrollbackPersistence({
        onOverflow: (threadIds) => options.onSupervisorOutputShed?.(threadIds),
        // Lazy client reference: the persistence service is constructed before
        // the supervisor client, but commits only exist after both are live.
        // The acknowledgement is loss-tolerant by design (execd-r5 decision 3).
        onStreamCommitted: (_threadId, commit) => {
          this.supervisorClient?.sendExecdOutputAck({
            executionGenerationId: commit.executionGenerationId,
            streamGenerationId: commit.streamGenerationId,
            committedHighWaterByte: commit.highWaterByte,
          });
        },
      });
      this.runtimeUsageRecorder = new RuntimeUsageRecorder({
        getThread: dbGetThread,
        appendUsageEvents: (events) => {
          if (!this.databaseOpen) return;
          dbAppendUsageEvents(events);
        },
        onError: (error) => {
          console.error("[backend] runtime usage persistence failed:", error);
        },
      });
      const dataRoot = resolve(options.baseDir);
      const namespace = dataRoot.endsWith(HOST_ROOT_SUFFIX)
        ? dataRoot.slice(0, -HOST_ROOT_SUFFIX.length)
        : dataRoot;
      this.supervisorClient = new SupervisorClient({
        ...options.supervisor,
        baseDir: options.baseDir,
        executorStateDir: options.executorStateDir ?? `${namespace}.host-executor-v1`,
        executionCustody: this.executionCustody,
        recoverExecutorSession: (threadId) => {
          const thread = dbGetThread(threadId);
          const project = thread && dbGetProject(thread.projectId);
          if (!thread || !project?.location || thread.presentationMode === "gui") return undefined;
          const projectLocation = resolveProjectLocation(project.location, thread.worktreePath);
          if (
            projectLocation.kind !== "windows" &&
            projectLocation.kind !== "wsl" &&
            projectLocation.kind !== "posix"
          )
            return undefined;
          // A Windows project pinned to a WSL execution environment is not a
          // controlled WSL pty today (the pty factory requires a WSL location),
          // so it stays outside host-restart recovery instead of being handed
          // to the wrong executor transport.
          if (
            projectLocation.kind === "windows" &&
            thread.config.executionEnvironment?.kind === "wsl"
          )
            return undefined;
          this.terminalScrollbackPersistence.flush();
          const history = dbGetThreadTerminalScrollbackRecord(threadId);
          const fenced = thread.errorMessage === EXECUTION_CUSTODY_ERROR;
          const wasActive =
            thread.activeTurnStartedAt !== undefined || thread.interruptedTurn === "restart";
          return {
            threadId,
            agentKind: thread.agentKind,
            projectLocation,
            config: thread.config,
            status: fenced ? (wasActive ? "working" : "idle") : thread.status,
            attention: fenced ? (wasActive ? "working" : "none") : thread.attention,
            canResumeWithConfig: thread.canResumeWithConfig,
            scrollback: history?.transcript ?? "",
            outputLength: history?.outputLength ?? 0,
            ...(history?.generationBoundaries
              ? { generationBoundaries: history.generationBoundaries }
              : {}),
            ...(thread.sessionRef ? { sessionRef: thread.sessionRef } : {}),
          };
        },
        onExecutionCustodyChanged: (scopes) => {
          for (const event of refreshExecutionCustody(
            (threadId) => this.isExecutionScopeBlocked(threadId),
            scopes,
          ))
            options.onEvent(event);
        },
        // Durable write-back truth for re-adoption. recoverExecutorSession's
        // scrollback flush runs first in the re-adoption sequence, so pending
        // batches are already committed (with their ledger rows) when this
        // read happens; anything still uncommitted is correctly replayed.
        readStreamHighWater: (executionGenerationId) => {
          if (!this.databaseOpen) return undefined;
          const row =
            terminalStreamLedgerStore(getSqlite()).readLatestByExecution(executionGenerationId);
          if (!row) return undefined;
          return {
            highWaterByte: row.committedHighWaterByte,
            streamGenerationId: row.streamGenerationId,
          };
        },
        // B1 pre-launch bridge: every host launch funnels through
        // `SupervisorClient.call` for `startThread`/`ensureThreadRunning`, and
        // this hook runs before the request is built and sent. It composes any
        // existing preparation callback and then commits the durable per-thread
        // touch; an unknown thread or storage failure rejects the call before
        // `child.send`, so no provider process can run without a durable
        // marker.
        prepareStartThread: (payload) => {
          const requested = options.supervisor.prepareStartThread
            ? options.supervisor.prepareStartThread(payload)
            : payload;
          const saved = requested.threadId ? dbGetThread(requested.threadId) : undefined;
          const selected = saved
            ? resolveProviderRuntimeStart(requested, saved, requested.providerSwitch !== undefined)
            : undefined;
          if (selected?.refusal) throw new Error(selected.refusal);
          const prepared = selected?.selection ?? requested;
          // A launch that lets the supervisor allocate the id (no threadId yet)
          // cannot be touched before dispatch; its first canonical event still
          // arms and touches before acceptance through admission.
          const threadId = prepared.threadId;
          if (typeof threadId === "string" && threadId.length > 0) {
            armRuntimeThreadForLaunch(threadId);
          }
          try {
            this.runtimeUsageRecorder.observeThreadLaunch(prepared);
          } catch (error) {
            console.error("[backend] thread launch usage capture failed:", error);
          }
          const forkInstructions = threadId
            ? readThreadForkInitialInstructions(threadId)
            : undefined;
          let memoryInstructions: string | undefined;
          try {
            if (prepared.presentationMode !== "terminal") {
              const projectId =
                (threadId ? dbGetThread(threadId)?.projectId : undefined) ??
                dbFindProjectByLocation(prepared.projectLocation)?.id;
              const preparedMemory = prepareLaunchMemory(threadId, projectId);
              memoryInstructions = preparedMemory?.instructions;
              if (threadId && preparedMemory && preparedMemory.entryIds.length > 0) {
                this.pendingMemoryEntryIdsByThread.set(threadId, preparedMemory.entryIds);
              } else if (threadId) {
                this.pendingMemoryEntryIdsByThread.delete(threadId);
              }
            } else if (threadId) {
              this.pendingMemoryEntryIdsByThread.delete(threadId);
            }
          } catch (error) {
            console.error("[memory] launch instructions skipped:", error);
          }
          const initialInstructions = [forkInstructions, memoryInstructions]
            .filter((part): part is string => typeof part === "string" && part.length > 0)
            .join("\n\n");
          return initialInstructions ? { ...prepared, initialInstructions } : prepared;
        },
        // Only the owning host database supplies grant-bearing launch intent.
        // A composition-provided callback or replica cannot replace this authority.
        prepareWorkspaceLaunch: readWorkspaceLaunchSelection,
        onEvent: (event, custody) => {
          // Persistence must never throw into the supervisor IPC handler: the
          // bounded controller classifies storage failures and raises producer
          // backpressure instead. This try/catch is the last line of defense.
          try {
            if (event.type === "thread-state" && event.initialInstructionsApplied) {
              acknowledgeThreadForkInitialInstructions(event.threadId);
              const entryIds = this.pendingMemoryEntryIdsByThread.get(event.threadId);
              if (entryIds) {
                this.pendingMemoryEntryIdsByThread.delete(event.threadId);
                recordMemoryUsage(entryIds);
              }
            } else if (event.type === "thread-reset" || event.type === "thread-exited") {
              this.pendingMemoryEntryIdsByThread.delete(event.threadId);
            }
            this.terminalScrollbackPersistence.handle(event);
            const persistOptions = {
              publishDeferredEvent: (deferred) => {
                // Resets are withheld until their durable rebase completes.
                // The remote persistence API also accepts non-supervisor
                // events; only its reset completion belongs to this callback.
                if (deferred.type === "thread-reset") {
                  this.delegatedAgentRecovery?.forget(deferred.threadId);
                  options.onEvent(deferred);
                }
              },
            } satisfies import("@/host/remote/server/runtimePersistence").PersistSupervisorEventOptions;
            let projectedEvent = event;
            if (event.type === "thread-state" && this.isExecutionScopeBlocked(event.threadId)) {
              const blockedEvent = {
                ...event,
                status: "error" as const,
                attention: "error" as const,
                errorMessage: EXECUTION_CUSTODY_ERROR,
              };
              // The recovery marker belongs to the host, not this stale session.
              delete blockedEvent.interruptedTurn;
              delete blockedEvent.turnStopRequested;
              projectedEvent = blockedEvent;
            }
            const outcome = custody
              ? persistAdmittedSupervisorEvent(custody, persistOptions)
              : persistSupervisorEvent(projectedEvent, persistOptions);
            // The original envelope's credit is resolved even on an explicit
            // refusal. Publication uses only the accepted envelope/prefix.
            this.persistenceProducerControl?.acknowledgeCanonicalFlow(event);
            if (outcome.kind !== "withhold") {
              // Usage capture is best-effort telemetry: a database read failure
              // inside it must never withhold an already-persisted event from
              // every client.
              try {
                this.runtimeUsageRecorder.observeSupervisorEvent(outcome.event);
              } catch (error) {
                console.error("[backend] runtime usage capture failed:", error);
              }
              if (outcome.event.type === "thread-reset")
                this.delegatedAgentRecovery?.forget(outcome.event.threadId);
              options.onEvent(outcome.event);
              if (
                outcome.event.type === "thread-exited" &&
                this.isExecutionScopeBlocked(outcome.event.threadId)
              ) {
                // Clients use the exit to close terminal resources; publish the
                // still-blocked state after it so their catalog stays fenced.
                const updates = refreshExecutionCustody(
                  (threadId) => this.isExecutionScopeBlocked(threadId),
                  [outcome.event.threadId],
                );
                if (updates.length > 0) {
                  for (const update of updates) options.onEvent(update);
                } else {
                  const thread = dbGetThread(outcome.event.threadId);
                  if (thread) {
                    const activity = pendingThreadActivity(thread);
                    const interruptedTurn = pendingInterruptedTurn(thread);
                    options.onEvent({
                      type: "thread-state",
                      threadId: thread.id,
                      agentKind: thread.agentKind,
                      status: "error",
                      attention: "error",
                      errorMessage: EXECUTION_CUSTODY_ERROR,
                      canResumeWithConfig:
                        activity?.canResumeWithConfig ?? thread.canResumeWithConfig,
                      interruptedTurn:
                        interruptedTurn === undefined
                          ? (thread.interruptedTurn ?? null)
                          : interruptedTurn,
                    });
                  }
                }
              }
            }
          } catch (error) {
            console.error("[backend] supervisor event persistence failed:", error);
          }
        },
        onOutputShed: (threadIds) => options.onSupervisorOutputShed?.(threadIds),
        onCanonicalAdmission: (message) => this.canonicalAdmissionControl?.handle(message),
        onReset: () => {
          this.pendingMemoryEntryIdsByThread.clear();
          // SupervisorClient reset follows positive close/termination join.
          this.canonicalAdmissionControl?.retireOwner();
          // The supervisor process that owned every delegated-agent run just died;
          // its replacement spawns with an empty run tracker. Settle the
          // orphaned running rows now — before the respawn accepts a
          // startThread, with every pending prefix committed so the dying
          // generation's last admitted events cannot land after the sweep.
          this.settleOrphanedDelegatedAgentRuns("supervisor-reset");
          options.onReset();
        },
        // Reserve the advertised in-flight headroom before granting credit,
        // and re-raise current storage pressure for each supervisor generation.
        onFlowControlReady: () => {
          this.persistenceProducerControl?.refreshPeerCapabilities();
          this.canonicalAdmissionControl?.negotiate();
        },
      });
      // Producer backpressure plane: persistence health -> supervisor control.
      // SupervisorClient only sends the negotiated control to a peer that
      // advertised the capability, so a legacy supervisor is never misread.
      this.persistenceProducerControl = new HostPersistenceProducerControl(this.supervisorClient);
      this.canonicalAdmissionControl = new HostCanonicalAdmissionControl(
        this.supervisorClient,
        // Admission2 stays events-only/UNKNOWN. Its alternate publication
        // path must obey the same private-field erasure as flow1 persistence.
        (event) => {
          const sanitized = stripRuntimePayloadOriginMetadata(event);
          try {
            this.runtimeUsageRecorder.observeSupervisorEvent(sanitized);
          } catch (error) {
            console.error("[backend] runtime usage capture failed:", error);
          }
          options.onEvent(sanitized);
        },
      );
    } catch (error) {
      void this.delegatedAgentRecovery?.dispose();
      // A refused close (its drain hook threw; see `closeDatabase`) keeps the
      // SQLite handle open and writable, so this failed construction must keep
      // custody: `databaseOpen` stays true and the fence stays held, exactly
      // like the instance `closeDatabase()` below. The composition that owns a
      // failed backend child retires it with the bounded SIGTERM -> SIGKILL ->
      // confirmed-exit join (`BackendHostClient.retireChild`) and admits a
      // successor only after that exit; process death releases the fence. Until
      // then a successor acquisition must be refused instead of writing the
      // still-open root.
      try {
        if (this.databaseOpen) {
          closeDatabase();
          this.databaseOpen = false;
        }
        this.executionCustody?.close();
        this.executionCustody = null;
      } catch (closeError) {
        console.error(
          this.databaseOpen
            ? "[backend] database close refused during failed startup; custody retained:"
            : "[backend] execution custody close refused during failed startup; custody retained:",
          getRuntimePersistenceShutdownReport() ?? closeError,
        );
        // Hand the composition the only retryable path to the still-open
        // handle. A thrown handoff registration must never replace the
        // original construction failure.
        let retained = true;
        const custody: RetainedStartupCustody = {
          retryCloseDatabase: () => {
            if (!retained) return;
            if (this.databaseOpen) {
              closeDatabase();
              this.databaseOpen = false;
            }
            this.executionCustody?.close();
            this.executionCustody = null;
            this.preparedDatabaseWriteAdmission = null;
            this.dataFence?.release();
            this.dataFence = null;
            retained = false;
          },
        };
        try {
          options.onStartupCustodyRetained?.(custody);
        } catch (handoffError) {
          console.error("[backend] failed-startup custody handoff failed:", handoffError);
        }
        throw error;
      }
      this.databaseOpen = false;
      this.preparedDatabaseWriteAdmission = null;
      this.dataFence?.release();
      this.dataFence = null;
      throw error;
    }
  }

  /** Last persistence producer signal, for diagnostics and tests. */
  getPersistenceSignal(): RuntimeProducerSignal | null {
    return this.persistenceProducerControl?.getLastSignal() ?? null;
  }

  /**
   * Run the orphaned-delegated-agent settle pass. Called at boot (after the
   * durable-gap arm, before the first supervisor spawn) and on every
   * supervisor reset (after the old process is gone, before the respawn
   * accepts requests) — the only two moments when "running in the database"
   * provably means "owned by a dead supervisor generation". The pass commits
   * each pending thread's accepted prefix first, so the dying generation's
   * last admitted events cannot resurrect a running row after the sweep. The
   * settle events are forwarded like any canonical event (the durable effect
   * is the settle write itself, so like the truncate control path they
   * deliberately bypass persistSupervisorEvent) so attached local and remote
   * clients converge without waiting for a snapshot. A failure must never
   * take the host down: the rows stay running, which is the pre-sweep status
   * quo, and the next pass retries.
   */
  private settleOrphanedDelegatedAgentRuns(when: "boot" | "supervisor-reset"): void {
    try {
      if (this.closing) return;
      const report = settleOrphanedDelegatedAgentRuns(when === "boot");
      this.delegatedAgentRecovery?.capture(report);
      if (report.items > 0) {
        console.info(
          `[backend] settled ${report.items} orphaned delegated-agent row(s) across ${report.threads} thread(s) on ${when}`,
        );
        for (const batch of report.settledBatches) {
          this.options.onEvent({
            type: "thread-runtime-events",
            threadId: batch.threadId,
            events: batch.events,
          });
        }
      }
    } catch (error) {
      console.warn(`[backend] Delegated-agent orphan settle failed on ${when}:`, error);
    }
  }

  /** Read-only custody capability for services sharing this backend's root.
   * The core remains the sole owner of acquisition and release. */
  getDataCustody(): Pick<HostDataFence, "generation" | "assertActive"> | null {
    const fence = this.dataFence;
    return fence
      ? {
          generation: fence.generation,
          assertActive: (expectedGeneration) => fence.assertActive(expectedGeneration),
        }
      : null;
  }

  isExecutionScopeBlocked(threadId: string): boolean {
    if (!this.executionCustody) throw new Error("Execution custody is unavailable.");
    return this.executionCustody.isScopeRecoveryBlocked(threadId);
  }

  executionRetirementStatus(
    threadId: string,
    operationId: string,
  ): "untracked" | "confirmed" | "unresolved" {
    if (!this.executionCustody) throw new Error("Execution custody is unavailable.");
    const operation = this.executionCustody.getOperation(operationId);
    if (!operation) return "untracked";
    if (operation.kind !== "launch" || operation.scopeKey !== threadId) return "unresolved";
    return !this.executionCustody.hasUnresolvedScopeEvidence(threadId) &&
      this.executionCustody.hasExactRetirementEvidence(operationId)
      ? "confirmed"
      : "unresolved";
  }

  /** Revalidate the successfully prepared connection and root at every write checkpoint.
   * Headless callers additionally hold their outer kernel lease. */
  assertPreparedDatabaseForWrite(dataRoot: string): void {
    this.dataFence?.assertActive();
    if (!this.preparedDatabaseWriteAdmission)
      throw new PreparedDatabaseUnavailableError("connection");
    this.preparedDatabaseWriteAdmission(dataRoot);
  }

  /** Shutdown drain outcome from the last close attempt, if any. */
  getPersistenceShutdownReport(): RuntimeShutdownReport | null {
    return getRuntimePersistenceShutdownReport();
  }

  /**
   * B1 GUI durable-gap recovery: ordinary read-only descriptor of a thread's
   * current unacknowledged canonical episode, or null when the thread is
   * clean. Throws typed (fail closed) when the durable state is unavailable or
   * an episode identity is malformed; never writes and never arms.
   */
  getThreadRuntimeGap(threadId: string): RuntimeHistoryGapDescriptor | null {
    if (this.closing) throw new Error("Backend host is shutting down.");
    return getRuntimeThreadGapDescriptor(threadId);
  }

  /**
   * B1 GUI durable-gap recovery: acknowledge the exact/suspect episode token a
   * client read from `getThreadRuntimeGap`.
   *
   * Ordering: the supervisor per-thread dispatch lock (`runThreadMutation`)
   * orders this against launches/sends/compound operations, and the
   * persistence controller's per-thread mutation gate orders it against
   * fences/truncates/rebases. The episode precondition plus the
   * delete-matching-evidence + notice transaction is one synchronous SQL step;
   * the accepted-but-uncommitted prefix is superseded only on `applied` (its
   * count is folded into the notice), and committed transcript bytes are never
   * rewritten.
   *
   * On `applied` only: the GUI `thread-reset` (clients discard local gapped
   * state and re-hydrate) then the composition post-commit hook (live/replay
   * notice scoping + resync). `already`/`stale` return zero-write outcomes.
   */
  async acknowledgeThreadRuntimeGap(
    threadId: string,
    token: string,
  ): Promise<RuntimeHistoryGapAcknowledgeResult> {
    if (this.closing) throw new Error("Backend host is shutting down.");
    const result = await this.supervisorClient.runThreadMutation(threadId, async () => {
      const acknowledged = await acknowledgeRuntimeThreadGap(threadId, token);
      if (acknowledged.outcome === "applied") {
        // Keep launches ordered behind both recovery writes, so the reset's
        // rehydration cannot observe the dead generation still running.
        await this.delegatedAgentRecovery?.recoverAfterAcknowledgement(threadId);
      }
      return acknowledged;
    });
    if (result.outcome === "applied") {
      // The durable acknowledgement is committed; publication is best-effort
      // and each callback is guarded INDEPENDENTLY, so a throwing reset fan-out
      // cannot skip the composition hook (or vice versa), and neither can turn
      // committed success into a client-visible rejection. A retry after such
      // a failure would return `already` and never reach this branch again.
      try {
        this.options.onEvent({ type: "thread-reset", threadId });
      } catch (error) {
        console.error("[backend] runtime gap acknowledgement reset publication failed:", error);
      }
      try {
        this.options.onRuntimeGapAcknowledged?.(threadId);
      } catch (error) {
        console.error("[backend] runtime gap acknowledgement hook failed:", error);
      }
    }
    return result;
  }

  /**
   * Single-mutation owner for checkpoint truncates: the database is mutated
   * exactly once here, then one canonical `runtime.truncated` event is
   * published through the same funnel a supervisor event uses
   * (`options.onEvent` reaches renderer windows, the remote server relay, and
   * notification consumers in every composition). The event deliberately
   * bypasses `persistSupervisorEvent` — the durable effect IS the
   * transactional delete above, and routing a truncate back through
   * `dbApplyThreadRuntimeEvents` would re-enter the runtime write queue that
   * `dbTruncateThreadRuntimeAfter` just flushed.
   *
   * Publication is gated on an actual truncation: a missing checkpoint or an
   * already-last checkpoint touches no rows at all, so no event is emitted —
   * a broadcast no-op rollback could destructively delete newer client items
   * when replayed. An actual truncation always publishes exactly one event,
   * even when no completed turns were anchored on the removed items (an empty
   * `removedCompletedTurnAnchors`).
   */
  truncateThreadRuntime(
    threadId: string,
    itemId: string,
  ): {
    truncated: boolean;
    removedCompletedTurnAnchors: string[];
  } {
    if (this.closing) throw new Error("Backend host is shutting down.");
    this.assertRevertAllowed(threadId, itemId);
    return this.truncateThreadRuntimeOwned(threadId, itemId);
  }

  /** Guard for entry points that mutate a thread's checkpointed history: a
   * turn-active thread can append items mid-operation, so a truncate here
   * would delete a live turn's items or land under late provider events. */
  private assertRevertAllowed(threadId: string, itemId: string): void {
    const thread = dbGetThread(threadId);
    if (!thread) {
      // A missing thread row cascades to missing runtime items, so the
      // truncate below is already a natural no-op; keep that contract.
      return;
    }
    if (thread.forkedFrom && isInheritedThreadForkItem(threadId, itemId)) {
      throw new RevertCheckpointRefusedError(
        "INHERITED_FORK_HISTORY",
        msg("thread.forkRevertUnavailable"),
      );
    }
    if (thread.status === "working" || thread.status === "launching") {
      throw new RevertCheckpointRefusedError(
        "THREAD_TURN_ACTIVE",
        `Thread "${threadId}" is ${thread.status}; checkpoint reverts are refused until the turn settles.`,
      );
    }
  }

  /**
   * Between-phase revalidation for the compound revert's file restore: the
   * thread and its project must still exist and the project must still live
   * at the journal's frozen location. A delete racing the revert (a client
   * removing the thread or its project mid-compound) therefore skips the
   * destructive git restore instead of rewriting a directory the user already
   * removed; the frozen plan is compared through the same serialization the
   * claim froze, so any drift refuses the restore.
   */
  private isRevertFileTargetIntact(threadId: string, frozenLocation: ProjectLocation): boolean {
    const thread = dbGetThread(threadId);
    if (!thread) return false;
    const project = dbGetProject(thread.projectId);
    if (!project?.location) return false;
    return (
      JSON.stringify(resolveProjectLocation(project.location, thread.worktreePath)) ===
      JSON.stringify(frozenLocation)
    );
  }

  /** Single DB mutation + canonical event; callers own the entry guards. */
  private truncateThreadRuntimeOwned(
    threadId: string,
    itemId: string,
  ): {
    truncated: boolean;
    removedCompletedTurnAnchors: string[];
  } {
    const result = dbTruncateThreadRuntimeAfter(threadId, itemId);
    if (!result.truncated) {
      return result;
    }
    retirePendingThreadState(threadId);
    this.options.onEvent({
      type: "thread-runtime-event",
      threadId,
      event: {
        type: "runtime.truncated",
        threadId,
        itemId,
        removedCompletedTurnAnchors: [...result.removedCompletedTurnAnchors],
      },
    });
    return result;
  }

  /**
   * Backend-owned compound checkpoint revert: provider conversation rollback,
   * file checkpoint restore, and durable transcript truncation run as one
   * journaled operation instead of a client-orchestrated sequence.
   *
   * Invariants:
   * - The destructive provider restore runs at most once per `operationKey`,
   *   with a turn count derived server-side from durable state and frozen at
   *   claim time. Retries and crash resumes replay the stored count instead
   *   of recounting a transcript the first attempt may already have mutated
   *   (the over-rollback window).
   * - Settled (`completed`/`completed_local_only`/`ambiguous`) IDs always
   *   replay verbatim, even after later work arrived: a deliberate new action
   *   must mint a fresh ID to target current work. No `#N` supersession is
   *   created.
   * - Same-ID reuse for a different target (or a different explicit project
   *   location) conflicts before any side effect.
   * - Every phase write precedes its side effect, so the journal always
   *   describes what a resumed attempt must not redo.
   * - The whole operation is serialized per thread; a concurrent second
   *   revert waits, then finds its checkpoint already removed (noop).
   * - Provider failure on a capability-less provider keeps the established
   *   `local_only` contract (files + transcript still revert); a timed-out
   *   provider call settles `ambiguous` — the provider state is unknown, so
   *   retries deliberately do not re-issue it.
   */
  async revertCheckpoint(input: RevertCheckpointInput): Promise<RevertCheckpointResult> {
    if (this.closing) throw new Error("Backend host is shutting down.");
    const previous = this.revertLocks.get(input.threadId) ?? Promise.resolve();
    const accepted = Promise.withResolvers<RevertCheckpointResult>();
    // Register accepted work before handing it to the supervisor coordinator;
    // an immediate shutdown must join a queued revert even if its callback has
    // not started yet.
    const tracked = accepted.promise.then(
      () => undefined,
      () => undefined,
    );
    this.revertLocks.set(input.threadId, tracked);
    void tracked.then(() => {
      if (this.revertLocks.get(input.threadId) === tracked) {
        this.revertLocks.delete(input.threadId);
      }
    });
    const run = async (): Promise<RevertCheckpointResult> => {
      await previous.catch(() => {});
      if (this.closing) throw new Error("Backend host is shutting down.");
      return this.runRevertCheckpoint(input);
    };
    // SupervisorClient owns the cross-composition per-thread coordinator. The
    // optional fallback keeps the lightweight core unit-test double compatible
    // while production clients hold the lock across every compound phase.
    const operation =
      typeof this.supervisorClient.runThreadMutation === "function"
        ? this.supervisorClient.runThreadMutation(input.threadId, run)
        : run();
    void operation.then(accepted.resolve, accepted.reject);
    return operation;
  }

  private async runRevertCheckpoint(input: RevertCheckpointInput): Promise<RevertCheckpointResult> {
    this.assertRevertAllowed(input.threadId, input.checkpointItemId);
    if (isAsyncDatabaseWritesReady()) {
      await commitRuntimeThreadPrefixAsync(input.threadId);
    } else {
      await waitForAsyncRuntimeWrites(input.threadId);
    }
    if (!dbHasThreadRuntimeItem(input.threadId, input.checkpointItemId)) {
      // Nothing addressable to revert: no journal row, no side effects, and a
      // concurrent second client converges on this noop after the first
      // operation truncated the tail. A journal row left `running`/`failed` by
      // a crash after its truncate landed settles here, so the operation never
      // blocks a later thread deletion while nothing is left to do. Settled
      // rows replay their stored outcome; a missing row is a true noop.
      const existing = dbGetCheckpointRevertOperation(input.operationKey);
      if (!existing) {
        return {
          outcome: "noop",
          replayed: false,
          numTurns: 0,
          providerPhase: "skipped_missing_checkpoint",
          filesPhase: "skipped_missing_checkpoint",
          truncatePhase: "noop",
          removedCompletedTurnAnchors: [],
        };
      }
      assertCheckpointRevertOperationTargetMatches(existing, {
        threadId: input.threadId,
        checkpointItemId: input.checkpointItemId,
        ...(input.projectLocation !== undefined
          ? {
              explicitProjectLocationJson: JSON.stringify(input.projectLocation),
            }
          : {}),
      });
      if (
        existing.outcome === "completed" ||
        existing.outcome === "completed_local_only" ||
        existing.outcome === "ambiguous"
      ) {
        return {
          outcome: existing.outcome,
          replayed: true,
          numTurns: existing.numTurns,
          providerPhase: existing.providerPhase,
          filesPhase: existing.filesPhase,
          truncatePhase: existing.truncatePhase,
          removedCompletedTurnAnchors: existing.removedAnchors,
        };
      }
      await updateCheckpointRevertPhases(input.operationKey, {
        outcome: "completed",
        truncatePhase: "noop",
        removedAnchors: [],
      });
      return {
        outcome: "noop",
        replayed: false,
        numTurns: 0,
        providerPhase: "skipped_missing_checkpoint",
        filesPhase: "skipped_missing_checkpoint",
        truncatePhase: "noop",
        removedCompletedTurnAnchors: [],
      };
    }

    const thread = dbGetThread(input.threadId);
    // The project location is resolved SERVER-SIDE from durable state when the
    // caller omits it (the compound wire route never trusts a client-supplied
    // path) and frozen into the journal at claim time either way. Only an
    // explicitly supplied location participates in same-ID conflict detection;
    // server-resolved drift never invalidates a legitimate replay.
    const project = thread ? dbGetProject(thread.projectId) : null;
    const resolvedLocation =
      input.projectLocation ??
      (project ? resolveProjectLocation(project.location, thread?.worktreePath) : undefined);
    const claim = await claimCheckpointRevertOperation({
      operationKey: input.operationKey,
      threadId: input.threadId,
      checkpointItemId: input.checkpointItemId,
      projectLocationJson: resolvedLocation ? JSON.stringify(resolvedLocation) : null,
      configJson: thread?.config ? JSON.stringify(thread.config) : null,
      ...(input.projectLocation !== undefined
        ? { explicitProjectLocationJson: JSON.stringify(input.projectLocation) }
        : {}),
    });
    let row: CheckpointRevertOperationRow = claim.row;
    // Phase updates target the claimed row's exact key: settled rows replay,
    // running/failed rows resume, and no versioned `key#N` row is ever
    // created.
    const journalKey = claim.row.operationKey;
    const replayed = claim.kind === "replay";
    if (replayed) {
      return {
        outcome: row.outcome as RevertCheckpointResult["outcome"],
        replayed: true,
        numTurns: row.numTurns,
        providerPhase: row.providerPhase,
        filesPhase: row.filesPhase,
        truncatePhase: row.truncatePhase,
        removedCompletedTurnAnchors: row.removedAnchors,
      };
    }

    // Provider phase — at most once per operation key. WS2 stage 3: prefer an
    // absolute revert anchor, journalled BEFORE the restore side effect, so a
    // resumed attempt re-restores to the SAME provider position instead of
    // re-rolling a relative turn count against an already-mutated
    // conversation. Sessions without anchor support fall back to the legacy
    // relative rollback, whose failure keeps the established `local_only`
    // contract (files + transcript still revert).
    //
    // Re-attempt policy: a FAILED restore with a journalled anchor is retried
    // on an explicit retry (the absolute restore is idempotent, so the retry
    // cannot over-roll); a failed RELATIVE fallback is terminal (it is not
    // idempotent), and `ambiguous` is always terminal — the provider state is
    // unknown, so retries deliberately do not re-issue it.
    if (
      row.providerPhase === "pending" ||
      (row.providerPhase === "failed" && row.providerAnchorJson !== null)
    ) {
      if (row.numTurns === 0) {
        row = await this.bumpPhase(journalKey, row, {
          providerPhase: "skipped_no_turns",
        });
      } else {
        const config = row.configJson ? (JSON.parse(row.configJson) as ThreadConfig) : undefined;
        let anchorJson = row.providerAnchorJson;
        // Plan phase (fresh attempts only): create and journal the anchor.
        if (!anchorJson && row.providerPhase === "pending") {
          try {
            const created = await this.supervisorClient.call(
              "createRevertAnchor",
              {
                threadId: input.threadId,
                numTurns: row.numTurns,
                ...(config ? { config } : {}),
              },
              { skipThreadMutation: true },
            );
            anchorJson = JSON.stringify(created.anchor);
            // Freeze the absolute target durably before any restore runs.
            row = await this.bumpPhase(journalKey, row, {
              providerAnchorJson: anchorJson,
            });
          } catch (error) {
            if (!isAnchorUnsupportedError(error)) {
              row = await this.bumpPhase(journalKey, row, {
                providerPhase: isTimedOutError(error) ? "ambiguous" : "failed",
              });
            }
          }
        }
        // Restore phase.
        if (anchorJson && (row.providerPhase === "pending" || row.providerPhase === "failed")) {
          try {
            await this.supervisorClient.call(
              "restoreToRevertAnchor",
              {
                threadId: input.threadId,
                anchor: JSON.parse(anchorJson) as ProviderRevertAnchor,
                ...(config ? { config } : {}),
              },
              { skipThreadMutation: true },
            );
            row = await this.bumpPhase(journalKey, row, {
              providerPhase: "completed",
            });
          } catch (error) {
            row = await this.bumpPhase(journalKey, row, {
              providerPhase: isTimedOutError(error) ? "ambiguous" : "failed",
            });
          }
        } else if (!anchorJson && row.providerPhase === "pending") {
          // Anchor-unsupported fallback: the legacy relative rollback.
          row = await this.bumpPhase(journalKey, row, {
            providerPhase: "ambiguous",
          });
          try {
            await this.supervisorClient.call(
              "rollbackThreadConversation",
              {
                threadId: input.threadId,
                numTurns: row.numTurns,
                ...(config ? { config } : {}),
              },
              { skipThreadMutation: true },
            );
            row = await this.bumpPhase(journalKey, row, {
              providerPhase: "completed",
            });
          } catch (error) {
            row = await this.bumpPhase(journalKey, row, {
              providerPhase: isTimedOutError(error) ? "ambiguous" : "failed",
            });
          }
        }
      }
    }

    // File restore phase — idempotent (git reset to a fixed checkpoint ref),
    // so unlike the provider phase a `failed` attempt is re-attempted on an
    // explicit retry. The target is re-validated between phases: a thread or
    // project deleted while this compound was in flight must not receive a
    // git restore into a path the user already removed, and a project whose
    // location no longer matches the frozen plan must not be restored from a
    // stale anchor.
    if (row.filesPhase === "pending" || row.filesPhase === "failed") {
      const projectLocation = row.projectLocationJson
        ? (JSON.parse(row.projectLocationJson) as ProjectLocation)
        : null;
      if (!projectLocation || !this.isRevertFileTargetIntact(input.threadId, projectLocation)) {
        row = await this.bumpPhase(journalKey, row, {
          filesPhase: "skipped_no_location",
        });
      } else {
        try {
          await this.supervisorClient.call("restoreFileCheckpoint", {
            threadId: input.threadId,
            checkpointItemId: input.checkpointItemId,
            projectLocation,
          });
          row = await this.bumpPhase(journalKey, row, {
            filesPhase: "completed",
          });
        } catch {
          // Preserve the established contract: a failing file restore aborts
          // the compound before the transcript is truncated.
          row = await this.bumpPhase(journalKey, row, {
            filesPhase: "failed",
            outcome: "failed",
          });
          return this.resultFromRow(row, replayed);
        }
      }
    }

    // Transcript truncation — the single-mutation owner publishes the one
    // canonical `runtime.truncated` event; a replayed/resumed operation whose
    // truncate already landed skips straight to settle.
    let removedCompletedTurnAnchors = row.removedAnchors;
    if (row.truncatePhase === "pending") {
      const truncated = this.truncateThreadRuntimeOwned(input.threadId, input.checkpointItemId);
      removedCompletedTurnAnchors = [...truncated.removedCompletedTurnAnchors];
      row = await this.bumpPhase(journalKey, row, {
        truncatePhase: truncated.truncated ? "completed" : "noop",
        removedAnchors: truncated.removedCompletedTurnAnchors,
      });
    }

    const outcome: RevertCheckpointResult["outcome"] =
      row.providerPhase === "ambiguous"
        ? "ambiguous"
        : row.providerPhase === "failed"
          ? "completed_local_only"
          : "completed";
    await this.bumpPhase(journalKey, row, { outcome });
    return {
      outcome,
      replayed,
      numTurns: row.numTurns,
      providerPhase: row.providerPhase,
      filesPhase: row.filesPhase,
      truncatePhase: row.truncatePhase,
      removedCompletedTurnAnchors,
    };
  }

  private resultFromRow(
    row: CheckpointRevertOperationRow,
    replayed: boolean,
  ): RevertCheckpointResult {
    return {
      outcome: row.outcome as RevertCheckpointResult["outcome"],
      replayed,
      numTurns: row.numTurns,
      providerPhase: row.providerPhase,
      filesPhase: row.filesPhase,
      truncatePhase: row.truncatePhase,
      removedCompletedTurnAnchors: row.removedAnchors,
    };
  }

  private async bumpPhase(
    operationKey: string,
    current: CheckpointRevertOperationRow,
    update: {
      providerPhase?: CheckpointRevertProviderPhase;
      providerAnchorJson?: string;
      filesPhase?: CheckpointRevertFilesPhase;
      truncatePhase?: CheckpointRevertTruncatePhase;
      removedAnchors?: string[];
      outcome?: CheckpointRevertOutcome;
    },
  ): Promise<CheckpointRevertOperationRow> {
    await updateCheckpointRevertPhases(operationKey, update);
    return {
      ...current,
      providerPhase: update.providerPhase ?? current.providerPhase,
      providerAnchorJson: update.providerAnchorJson ?? current.providerAnchorJson,
      filesPhase: update.filesPhase ?? current.filesPhase,
      truncatePhase: update.truncatePhase ?? current.truncatePhase,
      removedAnchors: update.removedAnchors ?? current.removedAnchors,
      outcome: update.outcome ?? current.outcome,
    };
  }

  startSupervisor(): Promise<void> {
    if (this.closing) throw new Error("Backend host is shutting down.");
    return this.supervisorClient.start();
  }

  /**
   * Phase-5.2 opt-in: launch the Rust `poracode-hostd` owner for this host's
   * data root. Disabled unless `PORACODE_HOSTD_FRAMED_IPC=1` or the
   * composition injected `hostdClientFactory`; the environment path also
   * requires a resolvable staged binary, so an install without the helper
   * stays on the in-process owner. Idempotent: a second call joins the first.
   * `dispose()` and every quiesce path own the matching close.
   */
  startHostdBridge(): Promise<void> {
    if (this.closing) return Promise.reject(new Error("Backend host is shutting down."));
    if (this.hostdBridgeStart) return this.hostdBridgeStart;
    const factory = this.options.hostdClientFactory;
    const envOptIn = process.env.PORACODE_HOSTD_FRAMED_IPC === "1";
    if (!factory && !envOptIn) return Promise.resolve();
    // Only the environment path resolves a real binary; an injected factory
    // supplies its own client (tests) and must not require a staged artifact.
    if (!factory && !tryResolveHostdBinary()) return Promise.resolve();
    const dataDir = resolve(this.options.baseDir);
    const start = (async () => {
      const client = factory ? await factory(dataDir) : await HostdClient.launch({ dataDir });
      this.hostdClient = client;
      if (this.closing) {
        // Shutdown raced the launch: never retain a child the owner already
        // stopped waiting for.
        if (this.hostdClient === client) this.hostdClient = null;
        await client.close();
        throw new Error("Backend host is shutting down.");
      }
    })();
    this.hostdBridgeStart = start;
    void start.catch(() => {
      if (this.hostdBridgeStart === start) this.hostdBridgeStart = null;
    });
    return start;
  }

  /** The launched hostd owner, or null while the bridge is off/not started. */
  getHostdClient(): HostdClient | null {
    return this.hostdClient;
  }

  /**
   * Close the hostd child cleanly (stdin EOF, then bounded escalation inside
   * the client). Idempotent, and joins an in-flight launch first so a child
   * that was just spawned cannot outlive the host that owns it.
   */
  async closeHostdBridge(): Promise<void> {
    const start = this.hostdBridgeStart;
    if (start) {
      try {
        await start;
      } catch {
        // A failed or shutdown-refused launch retains no live client.
      }
    }
    const client = this.hostdClient;
    this.hostdClient = null;
    this.hostdBridgeStart = null;
    if (client) await client.close();
  }

  /**
   * WS5 P1-2: forward downstream renderer-stream pressure to the supervisor.
   * The supervisor sheds rebuildable terminal output at the source instead of
   * pausing PTYs, so agent processes never stall behind a slow consumer.
   */
  setSupervisorOutputBackpressured(paused: boolean): void {
    this.supervisorClient.setOutputBackpressured(paused);
  }

  restartSupervisor(): Promise<void> {
    if (this.closing) throw new Error("Backend host is shutting down.");
    return this.supervisorClient.restart();
  }

  disposeSupervisor(): Promise<void> {
    if (this.supervisorDisposal) return this.supervisorDisposal;
    // Close admission before taking the continuation snapshot. The last lock
    // for each thread includes every previously queued compound operation.
    this.closing = true;
    const delegatedRecoveryDisposal = this.delegatedAgentRecovery?.dispose();
    const continuations = [...this.revertLocks.values()];
    this.supervisorDisposal = (async () => {
      await this.supervisorClient.dispose();
      // hostd is an owner of the same data root: stop it before the database
      // writers/readers and the fence retire, and before `closeDatabase()`.
      await this.closeHostdBridge();
      this.canonicalAdmissionControl?.retireOwner();
      await Promise.all(continuations);
      await delegatedRecoveryDisposal;
      await closeAsyncDatabaseWrites();
      await closeAsyncDatabaseReads();
      this.supervisorJoined = true;
    })();
    return this.supervisorDisposal;
  }

  /**
   * Build the reusable source-side quiesce for this host. The rehearsal and a
   * future handoff use the same controller; this method only wires the core's
   * existing shutdown primitives into it and never changes normal disposal.
   * Like `dispose()`, this is terminal for the in-process host; recovery after
   * a handoff opens a new host rather than resuming this instance.
   */
  createWriterQuiesce(options: BackendHostQuiesceOptions = {}): WriterQuiesceController {
    return new WriterQuiesceController(
      {
        closeAdmission: async () => {
          this.closing = true;
          await options.closeAdmission?.();
        },
        stopBackgroundServices: async () => {
          await options.stopBackgroundServices?.();
        },
        retireProducers: async () => {
          await this.disposeSupervisor();
          await options.retireProducers?.();
        },
        flushPersistence: () => {
          this.terminalScrollbackPersistence.flush();
          this.runtimeUsageRecorder.flush();
        },
        closeAsyncWriters: closeAsyncDatabaseWrites,
        closeAsyncReaders: closeAsyncDatabaseReads,
        closeDatabase: () => this.closeDatabase(),
      },
      { databasePath: this.options.dbPath },
    );
  }

  /** Convenience wrapper for compositions that only need one rehearsal. */
  quiesceWrites(options: BackendHostQuiesceOptions = {}): Promise<WriterQuiesceResult> {
    return this.createWriterQuiesce(options).quiesce();
  }

  closeDatabase(): void {
    if (!this.databaseOpen && !this.executionCustody && !this.dataFence) return;
    if (!this.supervisorJoined)
      throw new Error("Cannot close the database before supervisor work has joined.");
    if (!this.databaseOpen) {
      this.executionCustody?.close();
      this.executionCustody = null;
      this.dataFence?.release();
      this.dataFence = null;
      return;
    }
    this.terminalScrollbackPersistence.flush();
    // Buffered usage must reach the database before it closes. The recorder
    // stays live through the close: a failed close keeps the handle open and
    // writable, so later events still record until shutdown is retried.
    this.runtimeUsageRecorder.flush();
    // Runs the runtime persistence drain hook. When accepted events remain
    // uncommitted the hook throws a typed error, `closeDatabase` keeps the
    // handle open (its documented failed-hook contract), and the report is
    // available through `getPersistenceShutdownReport()`; this method must not
    // mark the database closed or release custody in that case.
    try {
      closeDatabase();
    } catch (error) {
      console.error(
        "[backend] database close did not commit all accepted runtime events; custody retained:",
        getRuntimePersistenceShutdownReport() ?? error,
      );
      throw error;
    }
    this.runtimeUsageRecorder.dispose();
    this.databaseOpen = false;
    this.preparedDatabaseWriteAdmission = null;
    this.persistenceProducerControl?.dispose();
    this.persistenceProducerControl = null;
    this.canonicalAdmissionControl?.dispose();
    this.canonicalAdmissionControl = null;
    this.executionCustody?.close();
    this.executionCustody = null;
    // The fence outlives the database handle on purpose: custody ends only
    // when nothing can write anymore. Process death also releases it.
    this.dataFence?.release();
    this.dataFence = null;
  }

  dispose(): Promise<void> {
    this.disposal ??= this.disposeSupervisor().then(() => this.closeDatabase());
    return this.disposal;
  }
}
