import { RemoteClientThreadTransferApi } from "./clientApiThreadTransfer";

export {
  REMOTE_COMMAND_OUTCOME_UNCERTAIN_CODE,
  REMOTE_REQUEST_CANCELLED_STATUS,
  RemoteClientError,
  isUnauthorizedRemoteError,
  isRefusedRefreshGrantError,
  isRemoteThreadNotFoundError,
  isRemoteTransportFailure,
  remoteMutationMayHaveCommitted,
} from "./clientErrors";
export type { RemoteClientErrorOptions, RemoteRequestPhase } from "./clientErrors";
export {
  REMOTE_BOUNDED_READ_DECODE_BUDGET_LABEL,
  REMOTE_BOUNDED_READ_DEFAULT_MAX_DECODE_BYTES,
  REMOTE_BOUNDED_READ_DEFAULT_MAX_WIRE_BYTES,
  REMOTE_BOUNDED_READ_PROTOCOL_ERROR_CODE,
  REMOTE_BOUNDED_READ_WIRE_BUDGET_LABEL,
  RemoteBoundedReadProtocolError,
  isRemoteBoundedReadProtocolError,
  isThreadConversationReadsUnsupported,
} from "./clientBoundedReads";
export type {
  RemoteBoundedHistoryItemsInput,
  RemoteBoundedConversationItemsInput,
  RemoteBoundedHistoryItemsPage,
  RemoteBoundedHistoryItemsResult,
  RemoteBoundedProjectListPage,
  RemoteBoundedProjectPageOptions,
  RemoteBoundedReadByteBudget,
  RemoteBoundedReadFirst,
  RemoteBoundedReadsProof,
  RemoteBoundedReadViolation,
  RemoteBoundedShellSnapshotOptions,
  RemoteBoundedShellSnapshotPage,
  RemoteBoundedShellSnapshotResult,
  RemoteBoundedThreadHistoryOptions,
  RemoteBoundedThreadHistoryPage,
  RemoteBoundedThreadHistoryResult,
  RemoteBoundedThreadListPage,
  RemoteBoundedThreadListResult,
  RemoteBoundedThreadPageOptions,
  RemoteBoundedTurnsInput,
  RemoteBoundedTurnsPage,
} from "./clientBoundedReads";
export type {
  ThreadHistoryOptions,
  StartRemoteThreadInput,
  StartRemoteNewThreadInput,
  RemoteFetch,
  RemoteDesktopClientOptions,
  RemoteTokenSnapshot,
  RemoteTokenLifecycle,
  RemoteCertFingerprintProbe,
} from "./clientTypes";
export {
  DEFAULT_REMOTE_OVERLOAD_MAX_RETRIES,
  DEFAULT_REMOTE_REQUEST_SCHEDULER_LIMITS,
  RemoteRequestScheduler,
  __resetDefaultRemoteRequestSchedulerForTest,
  classifyRemoteRequestPriority,
  defaultRemoteRequestScheduler,
} from "./requestScheduler";
export type {
  RemoteRequestLease,
  RemoteRequestPriority,
  RemoteRequestSchedulerLimits,
  RemoteRequestSchedulerOptions,
} from "./requestScheduler";

export class RemoteDesktopClient extends RemoteClientThreadTransferApi {}
