import { readDatabaseAsync } from "@/host/db/asyncReads";
import { bindCheckpointStore, type CheckpointStore } from "@/host/db/nativeCheckpointStore";
import { notifyProjectThreadDataChanged } from "@/host/db/projectThreadChanges";
import { computeDatabaseRegistryDigest, LATEST_SCHEMA_VERSION } from "@/host/db/databaseRegistry";
import { resolveProviderRuntimeStart } from "@/shared/providerRuntimeSelection";
import { join, resolve } from "node:path";
import {
  pendingInterruptedTurn,
  pendingThreadStopRequested,
  pendingThreadActivity,
  retirePendingThreadState,
} from "@/host/remote/server/pendingInterruptedTurns";
import {
  closeAsyncDatabaseWrites,
  startManagedDatabase,
  getAsyncDatabaseWrites,
} from "@/host/db/asyncWrites";
import {
  closeDatabase,
  dbGetThread,
  dbRecoverLiveThreads,
  acknowledgeRuntimeThreadGap,
  armRuntimeThreadForLaunch,
  getRuntimeThreadGapDescriptor,
  type CheckpointRevertFilesPhase,
  type CheckpointRevertOperationRow,
  type CheckpointRevertProviderPhase,
  type CheckpointRevertTruncatePhase,
  getRuntimePersistenceShutdownReport,
  type RuntimeProducerSignal,
  type RuntimeShutdownReport,
} from "@/host/db";
import {
  drainManagedRuntimeWrites,
  runtimePersistenceController,
} from "@/host/db/runtimePersistenceRuntime";
import {
  capturePreparedDatabaseWriteAdmission,
  PreparedDatabaseUnavailableError,
} from "@/host/db/preparedDatabaseWriteAdmission";
import type {
  RuntimeHistoryGapAcknowledgeResult,
  RuntimeHistoryGapDescriptor,
} from "@/shared/runtimeHistoryNotice";
import { tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import { SupervisorClient, type SupervisorClientOptions } from "@/host/supervisor/SupervisorClient";
import { ensureHomeProjectRow } from "@/host/schedules/homeProject";
import { readWorkspaceLaunchSelection } from "@/host/threads/workspaceLaunchScope";
import { msg } from "@/shared/messages";
import { acknowledgeThreadForkInitialInstructions, readThreadLaunch } from "@/host/db/threadForks";
import { prepareLaunchMemory, recordMemoryUsage } from "@/host/memory/runtime";
import { acquireNativeWriter } from "./ownership/nativeProfile";
import { HOST_ROOT_SUFFIX, resolveDesktopHostRootPaths } from "@/backend/ownership/hostRootPaths";
import { ExecutionCustodyJournal } from "@/backend/executionCustody/ExecutionCustodyJournal";
import { nativeHostStorage, type HostStorageSession } from "./hostStorageSession";
import { EXECUTION_CUSTODY_ERROR } from "@/host/db/projectsThreads";
import {
  persistSupervisorEvent,
  persistAdmittedSupervisorEvent,
} from "@/host/remote/server/runtimePersistence";
import { TerminalScrollbackPersistence } from "@/host/remote/server/terminalScrollbackPersistence";
import { assertWriterHandoffFence } from "@/host/db/profileConnection";
import { RuntimeUsageRecorder } from "@/host/profile/runtimeUsageRecorder";
import { HostPersistenceProducerControl } from "@/backend/hostPersistenceProducerControl";
import { NativeRuntimeEpoch } from "@/host/db/nativeRuntimeEpoch";
import { HostRuntimeIngress } from "./HostRuntimeIngress";
import { HostCanonicalAdmissionControl } from "@/backend/HostCanonicalAdmissionControl";
import { WriterQuiesceController, type WriterQuiesceResult } from "@/backend/quiesce/writerQuiesce";
import { type DelegatedAgentBootSettleReport } from "@/backend/delegatedAgentBootSettle";
import { DelegatedAgentSettlementRecovery } from "@/backend/delegatedAgentSettlementRecovery";
import type { SupervisorEvent } from "@/shared/ipc";
import { stripRuntimePayloadOriginMetadata } from "@/shared/runtimePayloadOriginProtocol";
import type { ProjectLocation } from "@/shared/contracts/common";
import { resolveProjectLocation } from "@/shared/worktree";
import { runCheckpointEffect } from "./checkpointEffects";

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
  nativeProfile?: import("./ownership/nativeProfile").NativeProfile | undefined;
  assertOwnerActive?(): void;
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
  onWriterLost?: () => void;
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
    | "prepareRuntimeLaunch"
    | "pendingRuntimeIngress"
    | "confirmThreadStop"
  >;
  onEvent(event: SupervisorEvent): void;
  onReset(): void | Promise<void>;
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

interface WriterFence {
  readonly generation: string;
  assertActive(expected?: string): void;
  release(): void | Promise<void>;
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
  private preparedDatabaseWriteAdmission: ReturnType<
    typeof capturePreparedDatabaseWriteAdmission
  > | null = null;
  private closing = false;
  private supervisorJoined = false;
  private readonly ingress: HostRuntimeIngress;
  private supervisorRetirement: Promise<void> | null = null;
  private supervisorDisposal: Promise<void> | null = null;

  private disposal: Promise<void> | null = null;
  /** Shutdown joins accepted reverts, including those still queued by the supervisor. */
  private readonly pendingReverts = new Set<Promise<void>>();
  private dataFence: WriterFence | null = null;
  private fenceReleased: Promise<void> | undefined;

  private releaseFence() {
    const releaseJoin = this.dataFence?.release();
    if (releaseJoin) this.fenceReleased = releaseJoin;
    this.dataFence = null;
  }
  private executionCustody: ExecutionCustodyJournal | null = null;
  private readonly delegatedAgentRecovery: DelegatedAgentSettlementRecovery | null = null;

  /** Production entry point. No listeners or supervisor until the native
   * owner has proved custody and committed any pending migrations. */
  static async open(options: BackendHostCoreOptions): Promise<BackendHostCore> {
    const { baseDir, dbPath, ownerGeneration, dataFencePath } = options;
    if (
      !ownerGeneration ||
      !baseDir.endsWith(HOST_ROOT_SUFFIX) ||
      dbPath !== join(baseDir, "state.sqlite") ||
      options.databaseSchemaMode === "validate"
    )
      throw new Error("Native host requires an owned profile and its state.sqlite.");
    const binary = tryResolveHostdBinary();
    if (!binary)
      throw new Error(
        "poracode-hostd is required. Run bun run prepare:hostd or reinstall Poracode.",
      );
    options.assertOwnerActive?.();
    const paths = dataFencePath
      ? resolveDesktopHostRootPaths(baseDir.slice(0, -HOST_ROOT_SUFFIX.length))
      : undefined;
    if (
      paths &&
      (paths.dataFencePath !== dataFencePath || paths.dataRoot !== baseDir || options.nativeProfile)
    )
      throw new Error("The native writer requires the matching desktop profile.");
    const fence = paths
      ? await acquireNativeWriter(paths, ownerGeneration, options.onWriterLost)
      : null;
    try {
      assertWriterHandoffFence(dbPath);
      await startManagedDatabase(
        dbPath,
        binary,
        [
          "--managed-stdio-v2",
          baseDir,
          ownerGeneration,
          String(LATEST_SCHEMA_VERSION),
          computeDatabaseRegistryDigest(),
        ],
        options.databaseReadImagePreviews,
        fence?.attach() ?? options.nativeProfile?.attach(ownerGeneration),
      );
    } catch (error) {
      await fence?.release();
      throw error;
    }
    let storage: ReturnType<typeof nativeHostStorage>;
    let core: BackendHostCore;
    let failedCore: BackendHostCore | undefined;
    try {
      const writer = getAsyncDatabaseWrites();
      if (!writer?.required) throw new Error("Missing managed database owner.");
      storage = nativeHostStorage(dbPath, writer, await NativeRuntimeEpoch.arm(writer));
      const writerGeneration = fence?.generation ?? ownerGeneration;
      const custodyOptions = {
        path: join(baseDir, "execution-custody.sqlite"),
        ownerGeneration,
        writerGeneration,
        assertActive: () => {
          fence?.assertActive(writerGeneration);
          options.assertOwnerActive?.();
        },
      };
      const executionCustody = await ExecutionCustodyJournal.openManaged(custodyOptions, writer);
      core = new BackendHostCore(
        options,
        ownerGeneration,
        fence,
        storage,
        executionCustody,
        (partial) => {
          failedCore = partial;
        },
      );
    } catch (error) {
      // The managed child also holds the namespace lease. Join storage before
      // any synchronous database close hook can tear down that child.
      await closeAsyncDatabaseWrites();
      if (failedCore) {
        failedCore.closeFailedConstruction();
        await failedCore.fenceReleased;
      } else {
        await fence?.release();
      }
      throw error;
    }
    try {
      await storage.boot((report) => core.publishSettledRuns("boot", report));
      if (options.markLiveThreadsInactiveOnOpen) {
        if (!core.executionCustody) throw new Error("Execution custody is unavailable.");
        await dbRecoverLiveThreads([], await core.executionCustody.recoveryBlockedThreadIds());
        options.assertOwnerActive?.();
      }
      await ensureHomeProjectRow();
      options.assertOwnerActive?.();
      return core;
    } catch (error) {
      try {
        await core.dispose();
      } catch (closeError) {
        options.onStartupCustodyRetained?.({ retryCloseDatabase: () => core.closeDatabase() });
        throw new AggregateError([error, closeError], "Managed recovery and cleanup failed.", {
          cause: closeError,
        });
      }
      throw error;
    }
  }

  async readTerminalBaseline(threadId: string) {
    const assertOpen = () => {
      if (this.closing || !this.databaseOpen) throw new Error("Terminal storage is closed.");
    };
    assertOpen();
    await this.terminalScrollbackPersistence.drain(threadId);
    assertOpen();
    const result = await this.storage.readTerminalBaseline(threadId);
    assertOpen();
    return result;
  }

  /** Applications enter through open(). A session is mandatory, including
   * for the isolated subclass used by synchronous database fixtures. */
  protected constructor(
    private readonly options: BackendHostCoreOptions,
    ownerGeneration: string,
    fence: WriterFence | null,
    private readonly storage: HostStorageSession,
    executionCustody: ExecutionCustodyJournal,
    deferFailedClose?: (partial: BackendHostCore) => void,
  ) {
    if (!storage || !ownerGeneration)
      throw new Error("Use BackendHostCore.open with an owned native profile.");
    const { epoch } = storage;
    this.ingress = new HostRuntimeIngress(epoch);
    this.dataFence = fence;
    this.executionCustody = executionCustody;
    try {
      if (epoch) options.assertOwnerActive?.();
      this.databaseOpen = true;
      const database = storage.open();
      this.preparedDatabaseWriteAdmission = capturePreparedDatabaseWriteAdmission(
        database,
        options.baseDir,
        options.dbPath,
      );
      this.delegatedAgentRecovery = new DelegatedAgentSettlementRecovery(
        (threadId, events) => options.onEvent({ type: "thread-runtime-events", threadId, events }),
        storage.settleDeferred,
      );
      const blocked = (id: string) => this.isExecutionScopeBlocked(id);
      storage.attach(blocked, (report) => this.publishSettledRuns("boot", report));
      const refreshCustody = storage.custody(
        blocked,
        () => this.recoveryBlockedThreadIds(),
        (event) => options.onEvent(event),
      );

      this.terminalScrollbackPersistence = new TerminalScrollbackPersistence({
        writer: storage.terminalWriter,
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
        appendUsageEvents: (events) => {
          if (!this.databaseOpen) return;
          storage.appendUsage(events);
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
        ...(epoch
          ? {
              prepareRuntimeLaunch: (id: string) => epoch.prepareLaunch(id),
              pendingRuntimeIngress: () => this.ingress.pending,
            }
          : {}),
        baseDir: options.baseDir,
        executorStateDir: options.executorStateDir ?? `${namespace}.host-executor-v1`,
        executionCustody: this.executionCustody,
        recoverExecutorSession: async (threadId, executionId) => {
          if (this.closing || !this.databaseOpen) return undefined;
          await this.terminalScrollbackPersistence.drain(threadId);
          if (this.closing) return undefined;
          return storage.recoverTerminal(threadId, executionId);
        },
        confirmThreadStop: async (threadId) => {
          if (!epoch) return;
          if (this.ingress.pending) await this.ingress.drain();
          await runtimePersistenceController.drainControlOperations("thread-state:" + threadId);
          const thread = await readDatabaseAsync("thread", [threadId]);
          if (thread && pendingThreadStopRequested(thread)) {
            throw new Error("The native host did not confirm the Stop marker.");
          }
        },
        onExecutionCustodyChanged: (scopes) => {
          refreshCustody(scopes);
        },
        // SupervisorClient waits for durable launch admission and checks the
        // launch epoch again after the native profile read.
        prepareStartThread: async (payload, assertCurrent) => {
          if (this.closing) throw new Error("Backend host is shutting down.");
          const requested = options.supervisor.prepareStartThread
            ? await options.supervisor.prepareStartThread(payload)
            : payload;
          assertCurrent?.();
          if (this.closing) throw new Error("Backend host is shutting down.");
          const launch = requested.threadId
            ? await readThreadLaunch(requested.threadId)
            : undefined;
          assertCurrent?.();
          if (this.closing) throw new Error("Backend host is shutting down.");
          const saved = launch?.thread;
          const selected = saved
            ? resolveProviderRuntimeStart(requested, saved, requested.providerSwitch !== undefined)
            : undefined;
          if (selected?.refusal) throw new Error(selected.refusal);
          const prepared = selected?.selection ?? requested;
          // A launch that lets the supervisor allocate the id (no threadId yet)
          // cannot be touched before dispatch; its first canonical event still
          // arms and touches before acceptance through admission.
          const threadId = prepared.threadId;
          const forkInstructions = launch?.instructions;
          let preparedMemory: Awaited<ReturnType<typeof prepareLaunchMemory>>;
          try {
            if (prepared.presentationMode !== "terminal") {
              preparedMemory = await prepareLaunchMemory(
                threadId,
                saved?.projectId,
                prepared.projectLocation,
              );
            }
          } catch (error) {
            console.error("[memory] launch instructions skipped:", error);
          }
          assertCurrent?.();
          if (this.closing) throw new Error("Backend host is shutting down.");
          if (typeof threadId === "string" && threadId.length > 0) {
            armRuntimeThreadForLaunch(threadId);
          }
          try {
            this.runtimeUsageRecorder.observeThreadLaunch(prepared, saved);
          } catch (error) {
            console.error("[backend] thread launch usage capture failed:", error);
          }
          if (threadId) {
            if (preparedMemory?.entryIds.length)
              this.pendingMemoryEntryIdsByThread.set(threadId, preparedMemory.entryIds);
            else this.pendingMemoryEntryIdsByThread.delete(threadId);
          }
          const memoryInstructions = preparedMemory?.instructions;
          const initialInstructions = [forkInstructions, memoryInstructions]
            .filter((part): part is string => typeof part === "string" && part.length > 0)
            .join("\n\n");
          return initialInstructions ? { ...prepared, initialInstructions } : prepared;
        },
        // Only the owning host database supplies grant-bearing launch intent.
        // A composition-provided callback or replica cannot replace this authority.
        prepareWorkspaceLaunch: readWorkspaceLaunchSelection,
        onEvent: this.ingress.events((event, custody) => {
          // Persistence must never throw into the supervisor IPC handler: the
          // bounded controller classifies storage failures and raises producer
          // backpressure instead. This try/catch is the last line of defense.
          try {
            if (event.type === "thread-state" && event.initialInstructionsApplied) {
              const delivery = acknowledgeThreadForkInitialInstructions(event.threadId);
              void delivery?.catch((error: unknown) =>
                console.error("[backend] fork instruction receipt failed:", error),
              );
              const entryIds = this.pendingMemoryEntryIdsByThread.get(event.threadId);
              if (entryIds) {
                this.pendingMemoryEntryIdsByThread.delete(event.threadId);
                void recordMemoryUsage(entryIds).catch((error: unknown) =>
                  console.error("[memory] usage persistence failed:", error),
                );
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
            this.ingress.acknowledge(event, () =>
              this.persistenceProducerControl?.acknowledgeCanonicalFlow(event),
            );
            if (outcome.kind !== "withhold") {
              if (outcome.event.type === "thread-reset")
                this.delegatedAgentRecovery?.forget(outcome.event.threadId);
              options.onEvent(outcome.event);
              if (
                outcome.event.type === "thread-exited" &&
                this.isExecutionScopeBlocked(outcome.event.threadId)
              ) {
                // Clients use the exit to close terminal resources; publish the
                // still-blocked state after it so their catalog stays fenced.
                if (!refreshCustody([outcome.event.threadId])) {
                  const thread = dbGetThread(outcome.event.threadId, "activity");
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
        }),
        onOutputShed: (threadIds) => options.onSupervisorOutputShed?.(threadIds),
        onCanonicalAdmission: this.ingress.admission((message) =>
          this.canonicalAdmissionControl?.handle(message),
        ),
        onReset: () => {
          if (!this.databaseOpen) return;
          const reset = () => {
            this.pendingMemoryEntryIdsByThread.clear();
            // SupervisorClient reset follows positive close/termination join.
            this.canonicalAdmissionControl?.retireOwner();
            // The supervisor process that owned every delegated-agent run just died;
            // its replacement spawns with an empty run tracker. Settle the
            // orphaned running rows now — before the respawn accepts a
            // startThread, with every pending prefix committed so the dying
            // generation's last admitted events cannot land after the sweep.
            return storage.reset(
              (report) => this.publishSettledRuns("supervisor-reset", report),
              () => options.onReset(),
            );
          };
          return this.ingress.pending ? this.ingress.drain().then(reset) : reset();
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
        this.ingress.admissionClient(this.supervisorClient),
        // Admission2 stays events-only/UNKNOWN. Its alternate publication
        // path must obey the same private-field erasure as flow1 persistence.
        (event) => {
          const sanitized = stripRuntimePayloadOriginMetadata(event);
          options.onEvent(sanitized);
        },
      );
    } catch (error) {
      void this.delegatedAgentRecovery?.dispose();
      if (deferFailedClose) deferFailedClose(this);
      else this.closeFailedConstruction();
      throw error;
    }
  }

  private closeFailedConstruction(): void {
    // A refused close leaves the database open. Keep the fence and journal
    // until the composition retries the close or the owner process exits.
    const retryCloseDatabase = () => {
      if (this.databaseOpen) {
        closeDatabase();
        this.databaseOpen = false;
      }
      this.executionCustody?.close();
      this.executionCustody = null;
      this.preparedDatabaseWriteAdmission = null;
      this.releaseFence();
    };
    try {
      retryCloseDatabase();
    } catch (closeError) {
      console.error(
        this.databaseOpen
          ? "[backend] database close refused during failed startup; custody retained:"
          : "[backend] execution custody close refused during failed startup; custody retained:",
        getRuntimePersistenceShutdownReport() ?? closeError,
      );
      try {
        this.options.onStartupCustodyRetained?.({ retryCloseDatabase });
      } catch (handoffError) {
        console.error("[backend] failed-startup custody handoff failed:", handoffError);
      }
    }
  }

  /** Last persistence producer signal, for diagnostics and tests. */
  getPersistenceSignal(): RuntimeProducerSignal | null {
    return this.persistenceProducerControl?.getLastSignal() ?? null;
  }

  /** Settlement commits before publication. Never forward a late report
   * to clients once this host has begun shutting down. */
  private publishSettledRuns(
    when: "boot" | "supervisor-reset",
    report: DelegatedAgentBootSettleReport,
  ): void {
    if (this.closing) return;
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
  }

  /** Read-only custody capability for services sharing this backend's root.
   * The core remains the sole owner of acquisition and release. */
  assertDesktopOwnerActive(): void {
    if (!this.options.assertOwnerActive) throw new Error("Missing desktop control authority.");
    this.options.assertOwnerActive();
  }

  getDataCustody(): Pick<WriterFence, "generation" | "assertActive"> | null {
    const fence = this.dataFence;
    return fence
      ? {
          generation: fence.generation,
          assertActive: (expectedGeneration) => fence.assertActive(expectedGeneration),
        }
      : null;
  }

  recoveryBlockedThreadIds() {
    if (!this.executionCustody) throw new Error("Execution custody is unavailable.");
    return this.executionCustody.recoveryBlockedThreadIds();
  }

  isExecutionScopeBlocked(threadId: string): boolean {
    if (!this.executionCustody) throw new Error("Execution custody is unavailable.");
    return this.executionCustody.isScopeRecoveryBlocked(threadId);
  }

  async executionRetirementStatus(
    threadId: string,
    operationId: string,
  ): Promise<"untracked" | "confirmed" | "unresolved"> {
    if (!this.executionCustody) throw new Error("Execution custody is unavailable.");
    const evidence = await this.executionCustody.getLaunchEvidence(operationId);
    if (!evidence) return "untracked";
    return evidence.kind === "launch" &&
      evidence.scopeKey === threadId &&
      evidence.claimScopeKey === threadId &&
      evidence.claimScopeKind === evidence.scopeKind &&
      !evidence.quarantined &&
      evidence.outcome
      ? "confirmed"
      : "unresolved";
  }

  /** Revalidate the successfully prepared connection and root at every write checkpoint.
   * Headless callers additionally hold their outer kernel lease. */
  assertPreparedDatabaseForWrite(dataRoot: string): void | Promise<void> {
    this.dataFence?.assertActive();
    if (!this.preparedDatabaseWriteAdmission)
      throw new PreparedDatabaseUnavailableError("connection");
    return this.preparedDatabaseWriteAdmission(dataRoot);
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
   * the native truncate gate just flushed.
   *
   * Publication is gated on an actual truncation: a missing checkpoint or an
   * already-last checkpoint touches no rows at all, so no event is emitted —
   * a broadcast no-op rollback could destructively delete newer client items
   * when replayed. An actual truncation always publishes exactly one event,
   * even when no completed turns were anchored on the removed items (an empty
   * `removedCompletedTurnAnchors`).
   */
  async truncateThreadRuntime(threadId: string, itemId: string) {
    const store = bindCheckpointStore();
    return this.serializeRevert(threadId, async () => {
      store.assertOwner();
      const context = await this.readRevertContext(store, threadId, itemId);
      const guard = () => this.assertRevertAllowed(context);
      const receipt = await store.truncate(threadId, itemId, guard);
      store.assertOwner();
      if ("inherited" in receipt) this.refuseInheritedRevert();
      if ("activeStatus" in receipt) this.refuseActiveRevert(threadId, receipt.activeStatus);
      this.publishTruncation(threadId, itemId, receipt, receipt.removedCompletedTurnAnchors);
      return {
        truncated: receipt.truncated,
        removedCompletedTurnAnchors: receipt.removedCompletedTurnAnchors,
      };
    });
  }

  /** Guard for entry points that mutate a thread's checkpointed history: a
   * turn-active thread can append items mid-operation, so a truncate here
   * would delete a live turn's items or land under late provider events. */
  private async readRevertContext(store: CheckpointStore, threadId: string, itemId: string) {
    const context = await store.context(threadId, itemId);
    store.assertOwner();
    this.assertRevertAllowed(context);
    return context;
  }

  private refuseInheritedRevert(): never {
    throw new RevertCheckpointRefusedError(
      "INHERITED_FORK_HISTORY",
      msg("thread.forkRevertUnavailable"),
    );
  }

  private assertRevertAllowed({
    thread,
    inherited,
  }: Awaited<ReturnType<CheckpointStore["context"]>>) {
    if (!thread) return;
    if (inherited) this.refuseInheritedRevert();
    const threadId = thread.id;
    // Admission may have published the new turn before its native row write.
    // A stale idle row must not allow a destructive revert through that gap.
    const pendingStatus = pendingThreadActivity(thread)?.status;
    for (const status of [thread.status, pendingStatus]) {
      if (status === "working" || status === "launching") this.refuseActiveRevert(threadId, status);
    }
    return thread;
  }

  private refuseActiveRevert(threadId: string, status: string): never {
    throw new RevertCheckpointRefusedError(
      "THREAD_TURN_ACTIVE",
      `Thread "${threadId}" is ${status}; checkpoint reverts are refused until the turn settles.`,
    );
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
  private isRevertFileTargetIntact(
    { thread, project }: Awaited<ReturnType<CheckpointStore["context"]>>,
    frozenLocation: ProjectLocation,
  ): boolean {
    if (!thread) return false;
    if (!project?.location) return false;
    return (
      JSON.stringify(resolveProjectLocation(project.location, thread.worktreePath)) ===
      JSON.stringify(frozenLocation)
    );
  }

  private publishTruncation(
    threadId: string,
    itemId: string,
    receipt: { truncated: boolean; clearedInterruptedTurn: boolean },
    removedAnchors: string[],
  ) {
    if (!receipt.truncated) return;
    if (receipt.clearedInterruptedTurn) notifyProjectThreadDataChanged();
    retirePendingThreadState(threadId);
    this.options.onEvent({
      type: "thread-runtime-event",
      threadId,
      event: {
        type: "runtime.truncated",
        threadId,
        itemId,
        removedCompletedTurnAnchors: [...removedAnchors],
      },
    });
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
   * - Rust records an absolute anchor or reserves a relative rollback before
   *   dispatch. Its next instruction follows the durable phase receipt.
   * - The whole operation is serialized per thread; a concurrent second
   *   revert waits, then finds its checkpoint already removed (noop).
   * - Provider failure on a capability-less provider keeps the established
   *   `local_only` contract (files + transcript still revert); a timed-out
   *   provider call settles `ambiguous` — the provider state is unknown, so
   *   retries deliberately do not re-issue it.
   */
  async revertCheckpoint(input: RevertCheckpointInput): Promise<RevertCheckpointResult> {
    const store = bindCheckpointStore();
    return this.serializeRevert(input.threadId, () => this.runRevertCheckpoint(input, store));
  }

  private async serializeRevert<T>(threadId: string, body: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Backend host is shutting down.");
    // The supervisor serializes all mutations per thread. Track every admission
    // separately: a rejection before queuing must not hide an older restore.
    const done = Promise.withResolvers<void>();
    this.pendingReverts.add(done.promise);
    try {
      return await this.supervisorClient.runThreadMutation(threadId, async () => {
        if (this.closing) throw new Error("Backend host is shutting down.");
        return body();
      });
    } finally {
      this.pendingReverts.delete(done.promise);
      done.resolve();
    }
  }

  private async runRevertCheckpoint(
    input: RevertCheckpointInput,
    store: CheckpointStore,
  ): Promise<RevertCheckpointResult> {
    const read = () => this.readRevertContext(store, input.threadId, input.checkpointItemId);
    store.assertOwner();
    await read();
    await store.flush(input.threadId);
    let context = await read();
    const { thread, project } = context;
    // The project location is resolved SERVER-SIDE from durable state when the
    // caller omits it (the compound wire route never trusts a client-supplied
    // path) and frozen into the journal at claim time either way. Only an
    // explicitly supplied location participates in same-ID conflict detection;
    // server-resolved drift never invalidates a legitimate replay.
    const resolvedLocation =
      input.projectLocation ??
      (project ? resolveProjectLocation(project.location, thread?.worktreePath) : undefined);
    const claim = await store.begin({
      operationKey: input.operationKey,
      threadId: input.threadId,
      checkpointItemId: input.checkpointItemId,
      projectLocationJson: resolvedLocation ? JSON.stringify(resolvedLocation) : null,
      configJson: thread?.config ? JSON.stringify(thread.config) : null,
      ...(input.projectLocation !== undefined
        ? { explicitProjectLocationJson: JSON.stringify(input.projectLocation) }
        : {}),
    });
    store.assertOwner();
    if (!claim) {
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
    let { step, row } = claim;
    while (step !== "finish") {
      if (step === "replay" || step === "failed") return this.resultFromRow(row, step === "replay");
      try {
        context = await read();
      } catch (error) {
        // Rust reserved the relative dispatch before returning it. No
        // provider call has happened yet, so this refusal is retryable.
        if (step === "rollback") await store.advance(row, { kind: "rollbackRefused" });
        throw error;
      }
      const event = await runCheckpointEffect(this.supervisorClient, step, row, (location) =>
        this.isRevertFileTargetIntact(context, location),
      );
      ({ step, row } = await store.advance(row, event));
      store.assertOwner();
    }

    // The journal and the tail are one SQLite transaction. Publication is
    // downstream of its receipt, so loss of a reply cannot replay a rewind.
    const receipt = await store.finish(row, () => this.assertRevertAllowed(context));
    store.assertOwner();
    if ("inherited" in receipt) this.refuseInheritedRevert();
    if ("activeStatus" in receipt) this.refuseActiveRevert(input.threadId, receipt.activeStatus);
    this.publishTruncation(
      input.threadId,
      input.checkpointItemId,
      receipt,
      receipt.row.removedAnchors,
    );
    return this.resultFromRow(receipt.row, false);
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

  startSupervisor(): Promise<void> {
    if (this.closing) throw new Error("Backend host is shutting down.");
    return this.supervisorClient.start();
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

  /** The managed writer also owns network admission and authentication.
   * Keep it alive while sibling services drain their accepted work. */
  retireSupervisor(): Promise<void> {
    if (this.supervisorRetirement) return this.supervisorRetirement;
    // Snapshot every accepted continuation after closing admission.
    this.closing = true;
    const delegatedRecoveryDisposal = this.delegatedAgentRecovery?.dispose();
    const continuations = [...this.pendingReverts];
    this.supervisorRetirement = (async () => {
      await this.supervisorClient.dispose();
      await this.ingress.retire();
      this.canonicalAdmissionControl?.retireOwner();
      await Promise.all(continuations);
      await delegatedRecoveryDisposal;
    })();
    return this.supervisorRetirement;
  }

  disposeSupervisor(): Promise<void> {
    this.supervisorDisposal ??= this.retireSupervisor().then(async () => {
      await runtimePersistenceController.drainControlOperations();
      const writer = getAsyncDatabaseWrites();
      if (writer) this.runtimeUsageRecorder.flush();
      await this.terminalScrollbackPersistence.drain();
      if (writer) await drainManagedRuntimeWrites();
      await closeAsyncDatabaseWrites();
      this.supervisorJoined = true;
    });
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
          await this.retireSupervisor();
          await options.retireProducers?.();
        },
        flushPersistence: () => {
          this.terminalScrollbackPersistence.flush();
          this.runtimeUsageRecorder.flush();
        },
        closeAsyncWriters: () => this.disposeSupervisor(),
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
      this.releaseFence();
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
    this.releaseFence();
  }

  async closeDatabaseAndJoin(): Promise<void> {
    this.closeDatabase();
    await this.fenceReleased;
  }

  dispose(): Promise<void> {
    this.disposal ??= this.disposeSupervisor().then(() => this.closeDatabaseAndJoin());
    return this.disposal;
  }
}
