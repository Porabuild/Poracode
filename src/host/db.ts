export { dbUpsertThread, dbRetargetThread, dbDeleteThread } from "./db/threadWrites";
export { dbRegisterProject, dbUpdateProject, dbDeleteProject } from "./db/projectWrites";
export { dbEditThread, dbUpdateThreadMetadata, dbArchiveThreads } from "./db/threadEdits";
// Barrel for the host SQLite layer. The implementation lives in `./db/*`.
// Keep module-level singleton state (the db handle and profile-data generation
// counter) inside its owning module so identity is preserved across consumers.
// Desktop and backend code import this barrel directly; the former
// `src/main/db` compatibility re-exports are gone.

export {
  getProfileDataGeneration,
  bumpProfileDataGeneration,
  closeDatabase,
} from "./db/profileConnection";
export { resolveBetterSqliteNativeBindingOptions } from "./db/nativeBinding";

export {
  dbGetProjects,
  dbGetProject,
  dbFindProjectByLocation,
  dbGetThreads,
  dbGetThread,
  dbRecoverLiveThreads,
  dbProjectRecovery,
  dbListThreadIds,
} from "./db/projectsThreads";

export {
  dbSetThreadGroup,
  dbSetThreadsDone,
  dbTouchThreadUpdatedAt,
  dbReorderProjectRelative,
  dbReorderThreadBlockRelative,
  dbSetProjectLastDraftConfig,
  dbSetProjectWorkspace,
  dbSetThreadWorkspace,
} from "./db/catalogIntents";
export type {
  CatalogIntentCommittedSignal,
  DbProjectReorderOutcome,
  DbThreadReorderOutcome,
} from "./db/catalogIntents";

export { dbBeginWorktreeObservation, dbReconcileProjectWorktrees } from "./db/worktreeLinks";

export { onProjectThreadDataChanged } from "./db/projectThreadChanges";
// Postcommit deleted-thread seam: the DB layer announces committed deletions;
// the composition's attachment reclaimer subscribes and rechecks live rows.
export { onThreadsDeleted } from "./db/deletedThreadNotifications";

export {
  dbGetThreadRuntimeItem,
  dbGetLatestThreadGoalItem,
  dbGetThreadPromptIndex,
  dbGetThreadRuntimeItems,
  dbGetThreadOpenRequestItems,
  dbGetThreadRuntimeItemCursor,
  dbGetThreadRuntimeItemsPage,
  dbGetThreadConversationItemsPage,
  dbApplyThreadRuntimeEvents,
  dbReplaceThreadRuntimeItems,
  dbReplaceThreadRuntimeSnapshot,
  dbFlushThreadRuntimeWrites,
  dbDiscardThreadRuntimeWrites,
  dbHasPendingThreadRuntimeWrites,
} from "./db/runtimeItems";
export type { PersistedRuntimeItem, PersistedCompletedTurn } from "./db/runtimeItems";

// B1: bounded runtime persistence health surface.
export {
  addRuntimePersistenceHealthListener,
  getRuntimePersistenceCapacity,
  acknowledgeRuntimeThreadGap,
  applyRuntimeEvents,
  armRuntimeThreadForLaunch,
  attachRuntimePersistenceDurableGapFromCurrentConnection,
  barrierRuntimeWrites,
  barrierRuntimeWritesOrThrow,
  beginRuntimeFence,
  discardRuntimeWrites,
  enqueueRuntimeControlOperation,
  flushRuntimeFence,
  forgetRuntimeThreadDurableGap,
  getRuntimeContamination,
  getRuntimeDurableGapPendingThreadIds,
  getRuntimeDurableGapRebaseEpoch,
  getRuntimePersistenceSample,
  getRuntimePersistenceShutdownReport,
  getRuntimePersistenceState,
  getRuntimeThreadGapDescriptor,
  getRuntimeThreadGapNotice,
  hasPendingRuntimeWrites,
  isRuntimeDurableGapReserveLatched,
  lookupRuntimeNotice,
  readRuntimeFence,
  readRuntimeFenceAsync,
  releaseRuntimeFence,
  runRuntimeControlWrite,
  runThreadRuntimeMutation,
  setRuntimePersistenceInFlightWindowBytes,
  tryRunThreadRuntimeMutation,
} from "./db/runtimePersistenceRuntime";
export type { RuntimePersistenceHealthListener } from "./db/runtimePersistenceRuntime";
export type {
  RuntimeQueueCapacityChange,
  RuntimeQueueCapacitySnapshot,
} from "./db/runtimeQueueCapacity";
export type { RuntimeControlOperation } from "./db/runtimeControlOperationQueue";
export type { RuntimeHistoryNoticeLookup } from "./db/runtimeHistoryNotice";
export {
  RuntimePersistenceBusyError,
  RuntimePersistenceContaminatedError,
  RuntimePersistenceDegradedError,
  RuntimePersistenceDrainIncompleteError,
  RuntimePersistenceDurableGapPendingError,
  RuntimePersistenceDurableStateUnavailableError,
  RuntimePersistenceGapIdentityError,
  RuntimePersistenceUnknownThreadError,
} from "./db/runtimePersistenceTypes";
export type {
  RuntimeAdmission,
  RuntimeAdmissionRefusalReason,
  RuntimeBarrierResult,
  RuntimeContaminationReason,
  RuntimeFenceResult,
  RuntimeFenceToken,
  RuntimePersistenceState,
  RuntimePersistenceStateInfo,
  RuntimeProducerSignal,
  RuntimeRefusalScope,
  RuntimeShutdownReport,
  RuntimeStorageErrorClass,
} from "./db/runtimePersistenceTypes";
export type { RuntimePersistenceSample } from "@/shared/diagnostics/runtimePersistenceSample";


export {
  dbAssertNoRunningCheckpointRevert,
  ThreadCheckpointRevertActiveError,
  type CheckpointRevertClaim,
  type CheckpointRevertFilesPhase,
  type CheckpointRevertOperationRow,
  type CheckpointRevertOutcome,
  type CheckpointRevertProviderPhase,
  type CheckpointRevertTruncatePhase,
} from "./db/checkpointRevertOperations";

export type { ScheduleRuntimePatch } from "./db/scheduleRuntimePatch";
export {
  ScheduleExecutionAdmissionError,
  type ScheduleExecutionRefusalReason,
} from "./db/scheduleAdmissionError";

export type { PrWatchRuntimePatch } from "./db/watchProjection";

export {
  PrWatchExecutionAdmissionError,
  type PrWatchExecutionSnapshot,
  type PrWatchExecutionRefusalReason,
} from "./db/watchAdmission";

export type { ScheduleRunPatch } from "./db/scheduleRuns";

// B4 bounded catalog/history reads and the legacy bulk-read charge (H1).
export {
  dbReadCatalogProjectPhase1,
  dbReadCatalogProjectSummaries,
  type CatalogPageRowMeta,
} from "./db/catalogReads";
export { dbReadCatalogMembership } from "./db/catalogMembershipReads";

// Experiment authority intents + the shared project-removal lifecycle guard.
export {
  dbApplyExperimentIntent,
  dbPreflightExperimentIntent,
  dbReconcileExperimentIntent,
  dbRemoveProjectExperiments,
  MAX_EXPERIMENT_CUSTODY_THREADS,
  type DbExperimentIntentCommand,
  type DbExperimentIntentOutcome,
  type DbExperimentIntentPlan,
  type DbExperimentIntentStage,
  type DbExperimentReconcileOutcome,
} from "./db/experimentIntents";
export {
  dbReadExperimentState,
  experimentStoreRevision,
  type DbExperimentStateReadOutcome,
} from "./db/experimentStore";
export {
  awaitProjectExperimentOperations,
  beginProjectExperimentOperation,
  beginProjectRemoval,
  isProjectRemoving,
  ProjectRemovingError,
  resetProjectLifecycleGuardForTests,
} from "./db/projectLifecycleGuard";
