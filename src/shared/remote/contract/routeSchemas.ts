import { z } from "zod";
import { experimentalRuntimeSchema } from "../../experimentalRuntime";
import {
  agentInstanceConfigMapSchema,
  agentInstanceConfigSchema,
  agentInstanceEnvVarSchema,
  agentInstanceIdSchema,
  createProfilePayloadSchema,
  profileIdentitySchema,
  profileStatsRequestSchema,
  mcpOauthBeginResultSchema,
  mcpOauthWaitResultSchema,
  mcpProbeResultSchema,
  mcpServerSchema,
  projectNotesSchema,
  prWatchInputSchema,
  forgePrWatchInputSchema,
  prWatchAgentSyncSchema,
  prWatchKeySchema,
  prWatchSchema,
  startThreadPayloadSchema,
  startThreadResultSchema,
  startShellPayloadSchema,
  providerUsageResponseSchema,
  remoteThreadCommandSchema,
} from "../../contracts";
import { dbTruncateRuntimeItemsPayloadSchema } from "../../ipc/schemas";
import {
  profileCoreStatsSchema,
  profileDevicesResponseSchema,
  profileIdentityResponseSchema,
  profileTokenStatsSchema,
} from "../../contracts/profileResults";
import { sharedSettingsSchema } from "../../settings";
import { hostResourceAdmissionStatusSchema } from "../../hostResourceAdmission";
import { gitStateSnapshotWireSchema } from "./gitStateWire";
import {
  remoteAgentStatusesSchema,
  remoteBrowserCommandSchema,
  remoteBrowserStateSchema,
  remoteEnvironmentDescriptorSchema,
  remoteGitCallPayloadSchema,
  remoteHostUpdateStateSchema,
  remotePortEnterRequestSchema,
  remotePortEnterResultSchema,
  remotePortForwardRequestSchema,
  remotePortForwardResultSchema,
  remotePortUnforwardRequestSchema,
  remotePortsStateSchema,
  remoteProjectCommandResponseSchema,
  remoteProjectCommandResultSchema,
  remoteProjectCommandSchema,
  remoteProjectSettingsSchema,
  remotePushRegistrationResultSchema,
  remotePushRegistrationSchema,
  remotePushUnregisterSchema,
  remoteRuntimeItemsPageRequestSchema,
  remoteRuntimeItemsPageSchema,
  remoteScheduleCommandSchema,
  remoteAutomationsSnapshotSchema,
  remoteScheduleRunInboxQuerySchema,
  remoteScheduleRunCommandSchema,
  remoteScheduleRunCommandResponseSchema,
  remoteScheduleRunsQuerySchema,
  remoteScheduleRunsResponseSchema,
  remoteSchedulesResponseSchema,
  remoteSettingsPatchSchema,
  remoteSettingsSchema,
  remoteShellSnapshotSchema,
  remoteThreadListPageSchema,
  remoteThreadSnapshotSchema,
  remoteTokenExchangePayloadSchema,
  remoteAccessTokenResultSchema,
  remoteWebPushConfigResultSchema,
  remoteWebSocketTicketResultSchema,
} from "../protocol";
import { MAX_CHUNKED_ATTACHMENT_BYTES } from "@/shared/attachmentUpload";
import { emptyJsonObjectSchema, remoteOkResponseSchema } from "./helpers";
import {
  decodedAttachmentUploadChunkQuerySchema,
  decodedAttachmentUploadQuerySchema,
  decodedForwardEnterQuerySchema,
  decodedLocalImageQuerySchema,
  decodedPrWatchReadQuerySchema,
  decodedRuntimeImageQuerySchema,
  decodedThreadHistoryItemsQuerySchema,
  decodedThreadHistoryQuerySchema,
} from "./queryCodecs";
import {
  projectNotesReadResultSchema,
  projectNotesWriteBodySchema,
  projectNotesWriteResultSchema,
} from "./routeBodies";

export const remoteEnvironmentQuerySchema = z.object({});

export const forwardEnterQuerySchema = decodedForwardEnterQuerySchema;
export const localImageQuerySchema = decodedLocalImageQuerySchema;
export const runtimeImageQuerySchema = decodedRuntimeImageQuerySchema;
export const attachmentUploadQuerySchema = decodedAttachmentUploadQuerySchema;
export const attachmentUploadChunkQuerySchema = decodedAttachmentUploadChunkQuerySchema;

/** Body of `POST /api/files/image-ticket` (B5b ticket flow). */
export const imageTicketRequestBodySchema = z.object({
  path: z.string().min(1).max(4096),
});

/**
 * Response of `POST /api/files/image-ticket`: the one-time path-bound ticket.
 * The field is `expiresAt`, matching the host's `ImageTicketStore.issue` mint
 * and the TS client's parser (the schema previously said `expires`, which no
 * producer ever wrote).
 */
export const imageTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  /** ISO expiry so the client knows when to re-mint. */
  expiresAt: z.string().min(1),
});

/**
 * Operability routes (V5 plan item 4.9 rider): `/healthz` answers a fixed
 * literal so the unauthenticated probe discloses nothing, and `/metrics`
 * carries the minimal host snapshot. Kept deliberately tiny — richer
 * operability surfaces belong to the 4.9 owner.
 */
export const healthzResponseSchema = z.object({
  ok: z.literal(true),
});

export const metricsResponseSchema = z.object({
  process: z.object({
    /** Processor uptime in whole seconds. */
    uptimeSeconds: z.number().int().nonnegative(),
    rssBytes: z.number().int().nonnegative(),
    heapUsedBytes: z.number().int().nonnegative(),
  }),
  remote: z.object({
    /** Currently authenticated WebSocket clients. */
    activeWebSocketClients: z.number().int().nonnegative(),
    /** Entries in the replayable event buffer. */
    eventBufferEntries: z.number().int().nonnegative(),
    /** Sequence of the last published replayable event (0 = none yet). */
    lastEventSeq: z.number().int().nonnegative(),
  }),
  /**
   * Additive on-demand supervisor admission snapshot (logical execution-slot
   * counts, never OS processes or RSS). Omitted when the supervisor is
   * stopped, unknown or older, so an unavailable count is never fabricated as
   * zero. Optional on the wire: old readers ignore it, the loopback handler
   * includes it only when the peek answered.
   */
  hostResourceAdmission: hostResourceAdmissionStatusSchema.optional(),
});

export const attachmentUploadResultSchema = z.object({
  path: z.string().min(1),
});

export const attachmentUploadCreateBodySchema = z.object({
  threadId: z.string().min(1),
  name: z.string().min(1).max(255),
  size: z.number().int().min(1).max(MAX_CHUNKED_ATTACHMENT_BYTES),
});

export const attachmentUploadCreateResultSchema = z.object({
  uploadId: z.string().min(1),
  chunkBytes: z.number().int().min(1),
});

export const attachmentUploadChunkResultSchema = z.object({
  received: z.number().int().nonnegative(),
  path: z.string().min(1).optional(),
});

export { projectNotesReadResultSchema, projectNotesWriteBodySchema, projectNotesWriteResultSchema };

export const settingsReadResultSchema = z.object({
  settings: remoteSettingsSchema,
});

export const settingsWriteResultSchema = z.object({
  settings: remoteSettingsSchema,
});

const remoteMcpProjectScopeSchema = z.object({
  kind: z.literal("project"),
  projectId: z.string().min(1),
});

export const remoteMcpSettingsScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global") }),
  remoteMcpProjectScopeSchema,
]);

export const remoteMcpSettingsReadResultSchema = z.object({
  servers: z.array(mcpServerSchema),
});

export const remoteMcpSettingsCommandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("upsert"),
    scope: remoteMcpSettingsScopeSchema,
    server: mcpServerSchema,
  }),
  z.object({
    kind: z.literal("remove"),
    scope: remoteMcpSettingsScopeSchema,
    serverId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("move"),
    source: remoteMcpSettingsScopeSchema,
    destination: remoteMcpSettingsScopeSchema,
    serverId: z.string().min(1),
  }),
  // A separate discriminator lets older hosts refuse before applying any write.
  z.object({
    kind: z.literal("compare-and-set-project"),
    scope: remoteMcpProjectScopeSchema,
    serverId: z.string().min(1),
    expected: mcpServerSchema.nullable(),
    desired: mcpServerSchema.nullable(),
  }),
]);

export const remoteMcpSettingsOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("probe"),
    scope: remoteMcpSettingsScopeSchema,
    serverId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("oauth-status"),
    scope: remoteMcpSettingsScopeSchema,
  }),
  z.object({
    kind: z.literal("oauth-begin"),
    scope: remoteMcpSettingsScopeSchema,
    serverId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("oauth-wait"),
    scope: remoteMcpSettingsScopeSchema,
    flowId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("oauth-complete"),
    scope: remoteMcpSettingsScopeSchema,
    serverId: z.string().min(1),
    flowId: z.string().min(1),
    callbackUrl: z.string().min(1).max(8192),
  }),
  z.object({
    kind: z.literal("oauth-clear"),
    scope: remoteMcpSettingsScopeSchema,
    serverId: z.string().min(1),
  }),
]);

export const remoteMcpSettingsOperationResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("probe"), result: mcpProbeResultSchema }),
  z.object({
    kind: z.literal("oauth-status"),
    authenticatedServerIds: z.array(z.string().min(1)),
  }),
  z.object({ kind: z.literal("oauth-begin"), result: mcpOauthBeginResultSchema }),
  z.object({ kind: z.literal("oauth-wait"), result: mcpOauthWaitResultSchema }),
  z.object({ kind: z.literal("oauth-complete"), result: mcpOauthWaitResultSchema }),
  z.object({ kind: z.literal("oauth-clear") }),
]);

export type RemoteMcpSettingsScope = z.infer<typeof remoteMcpSettingsScopeSchema>;
export type RemoteMcpSettingsCommand = z.infer<typeof remoteMcpSettingsCommandSchema>;
export type RemoteMcpSettingsOperation = z.infer<typeof remoteMcpSettingsOperationSchema>;

export const remoteAgentProfilesReadResultSchema = z.object({
  profiles: agentInstanceConfigMapSchema,
});

export const remoteAgentProfilesCommandResultSchema = z.object({
  profiles: agentInstanceConfigMapSchema,
  instance: agentInstanceConfigSchema.optional(),
});

export const remoteAgentProfilesCommandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("create"),
    payload: createProfilePayloadSchema,
  }),
  z.object({
    kind: z.literal("update"),
    instanceId: agentInstanceIdSchema,
    displayName: z.string().min(1).max(120).optional(),
    config: z.unknown().optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("set-environment"),
    instanceId: agentInstanceIdSchema,
    environment: z.record(z.string().min(1).max(200), agentInstanceEnvVarSchema),
  }),
  z.object({
    kind: z.literal("remove"),
    instanceId: agentInstanceIdSchema,
  }),
]);

export type RemoteAgentProfilesReadResult = z.infer<typeof remoteAgentProfilesReadResultSchema>;
export type RemoteAgentProfilesCommand = z.infer<typeof remoteAgentProfilesCommandSchema>;
export type RemoteAgentProfilesCommandResult = z.infer<
  typeof remoteAgentProfilesCommandResultSchema
>;

export const prWatchReadQuerySchema = decodedPrWatchReadQuerySchema;

export const prWatchReadResultSchema = z.object({
  watch: prWatchSchema.nullable(),
});

export const prWatchUpsertResultSchema = z.object({
  watch: prWatchSchema,
});

export const browserStateResultSchema = z.object({
  state: remoteBrowserStateSchema,
});

export const threadHistoryQuerySchema = decodedThreadHistoryQuerySchema;
export { decodedAgentStatusesQuerySchema as agentStatusesQuerySchema } from "./queryCodecs";
export { decodedShellSnapshotQuerySchema as shellSnapshotQuerySchema } from "./queryCodecs";
export { decodedThreadListQuerySchema as threadListQuerySchema } from "./queryCodecs";
export { decodedThreadTurnsQuerySchema as threadTurnsQuerySchema } from "./queryCodecs";
export { decodedProjectListQuerySchema as projectListQuerySchema } from "./queryCodecs";
export { decodedRuntimeGapQuerySchema as runtimeGapQuerySchema } from "./queryCodecs";
export { decodedRuntimeGapAcknowledgeQuerySchema as runtimeGapAcknowledgeQuerySchema } from "./queryCodecs";
export { remoteAgentSlashCommandsSchema } from "../protocol";
export const threadHistoryItemsQuerySchema = decodedThreadHistoryItemsQuerySchema;

/**
 * B1 runtime-gap recovery wire shapes. Declared-only: a client reaches these
 * routes only after `capabilities.runtimeHistoryNotices` is advertised, and
 * every request must echo `notices=v1`.
 */
export {
  remoteRuntimeGapAcknowledgeBodySchema,
  remoteRuntimeGapAcknowledgeResultSchema,
  remoteRuntimeGapReadResultSchema,
} from "../protocol";

/**
 * B4 bounded-read response schemas owned by the shared contract modules. The
 * registry references these directly so the generated contract and the host
 * builders share ONE definition.
 */
export {
  boundedShellSnapshotSchema,
  boundedThreadListPageSchema,
  catalogProjectListPageSchema,
} from "../catalogReadSchemas";
export {
  catalogMembershipRequestSchema,
  catalogMembershipResponseSchema,
} from "../catalogReadContract";
export { historyTurnPageSchema } from "../historyReadContract";

export const remoteShellSnapshotWireSchema = remoteShellSnapshotSchema
  .omit({ gitState: true })
  .extend({
    gitState: gitStateSnapshotWireSchema.optional(),
  });

const remoteSettingsKeys = [
  "agentSettings",
  "hiddenModels",
  "disabledAgents",
  "providerOrder",
  "usage",
  "followUpBehavior",
  "enabledMcpServers",
  "disabledBuiltInMcpServers",
  "titleGenProvider",
  "titleGenModel",
  "titleGenEffort",
  "titleGenFast",
  "commitGenProvider",
  "commitGenModel",
  "commitGenEffort",
  "commitGenFast",
  "conflictResolverProvider",
  "conflictResolverModel",
  "conflictResolverEffort",
  "conflictResolverFast",
  "conflictResolverPresentationMode",
  "wslTitleGenProvider",
  "wslTitleGenModel",
  "wslTitleGenEffort",
  "wslTitleGenFast",
  "wslCommitGenProvider",
  "wslCommitGenModel",
  "wslCommitGenEffort",
  "wslCommitGenFast",
  "wslConflictResolverProvider",
  "wslConflictResolverModel",
  "wslConflictResolverEffort",
  "wslConflictResolverFast",
  "wslConflictResolverPresentationMode",
  // Canonical complete utility selections (selectionBinding contract).
  // Optional/defaultless in the shared schema: absent keeps the legacy scalar
  // reads above as the compatibility projection; a present object rides the
  // wire exactly, including falsy carriers and a recognized binding.
  "commitGenSelection",
  "titleGenSelection",
  "conflictResolverSelection",
  "experimentJudgeSelection",
  "wslCommitGenSelection",
  "wslTitleGenSelection",
  "wslConflictResolverSelection",
  "worktreeStorageMode",
  "worktreeBasePath",
  "wslWorktreeBasePath",
  "searchUseIgnoreFiles",
  "searchExclude",
  "prAutomationDefault",
  "prMergeMethod",
  "installedPlugins",
] as const;

const remoteSettingsWireBaseSchema = sharedSettingsSchema.pick(
  Object.fromEntries(remoteSettingsKeys.map((key) => [key, true])) as {
    [K in (typeof remoteSettingsKeys)[number]]: true;
  },
);

// These preferences were added to remote-v3 after the original settings route.
// Keep reads from older v3 hosts valid while new hosts include the complete object.
export const remoteSettingsWireSchema = remoteSettingsWireBaseSchema.extend({
  usage: sharedSettingsSchema.shape.usage.optional(),
  crews: sharedSettingsSchema.shape.crews.removeDefault().optional(),
  crossagentPausedProviders: sharedSettingsSchema.shape.crossagentPausedProviders
    .removeDefault()
    .optional(),
  crossagentHiddenModels: sharedSettingsSchema.shape.crossagentHiddenModels
    .removeDefault()
    .optional(),
  wslCrews: sharedSettingsSchema.shape.wslCrews.removeDefault().optional(),
  autoArchiveDoneAfterDays: sharedSettingsSchema.shape.autoArchiveDoneAfterDays.optional(),
  autoMarkDoneOnPrMerge: sharedSettingsSchema.shape.autoMarkDoneOnPrMerge.optional(),
  // Additive: older hosts omit it and clients then show only Auto/Trusted.
  showAllPermissionModes: sharedSettingsSchema.shape.showAllPermissionModes.optional(),
  staleThreadUnloadMinutes: sharedSettingsSchema.shape.staleThreadUnloadMinutes.optional(),
  hostResourceAdmission: sharedSettingsSchema.shape.hostResourceAdmission.optional(),
  bloodHelpersBackend: sharedSettingsSchema.shape.bloodHelpersBackend.removeDefault().optional(),
  bloodFrontend: sharedSettingsSchema.shape.bloodFrontend.removeDefault().optional(),
  experimentalRuntime: experimentalRuntimeSchema.optional(),
  windowsShellPath: sharedSettingsSchema.shape.windowsShellPath.optional(),
  windowsInternalShellPath: sharedSettingsSchema.shape.windowsInternalShellPath.optional(),
  windowsShellArguments: sharedSettingsSchema.shape.windowsShellArguments.optional(),
  prCreateMode: sharedSettingsSchema.shape.prCreateMode.optional(),
  followUpBehavior: sharedSettingsSchema.shape.followUpBehavior.optional().default("steer"),
  searchUseIgnoreFiles: sharedSettingsSchema.shape.searchUseIgnoreFiles.optional(),
  searchExclude: sharedSettingsSchema.shape.searchExclude.optional(),
  memory: sharedSettingsSchema.shape.memory.removeDefault().optional(),
  installedPlugins: sharedSettingsSchema.shape.installedPlugins.removeDefault().optional(),
  newsLineEnabled: sharedSettingsSchema.shape.newsLineEnabled.optional(),
  newsLineActivity: sharedSettingsSchema.shape.newsLineActivity.optional(),
});

export const settingsReadResultWireSchema = z.object({
  settings: remoteSettingsWireSchema,
});

export const settingsWriteResultWireSchema = z.object({
  settings: remoteSettingsWireSchema,
});

export const remoteSettingsPatchWireSchema = remoteSettingsWireSchema
  .omit({
    enabledMcpServers: true,
    disabledBuiltInMcpServers: true,
    newsLineEnabled: true,
    newsLineActivity: true,
    experimentalRuntime: true,
  })
  .partial()
  .extend({
    followUpBehavior: sharedSettingsSchema.shape.followUpBehavior.optional(),
    enabledMcpServers: sharedSettingsSchema.shape.enabledMcpServers.removeDefault().optional(),
    disabledBuiltInMcpServers: sharedSettingsSchema.shape.disabledBuiltInMcpServers
      .removeDefault()
      .optional(),
  });

export {
  dbTruncateRuntimeItemsPayloadSchema,
  emptyJsonObjectSchema,
  profileCoreStatsSchema,
  profileDevicesResponseSchema,
  profileIdentityResponseSchema,
  profileIdentitySchema,
  profileStatsRequestSchema,
  profileTokenStatsSchema,
  projectNotesSchema,
  providerUsageResponseSchema,
  prWatchInputSchema,
  forgePrWatchInputSchema,
  prWatchAgentSyncSchema,
  prWatchKeySchema,
  remoteAccessTokenResultSchema,
  remoteAgentStatusesSchema,
  remoteBrowserCommandSchema,
  remoteEnvironmentDescriptorSchema,
  remoteGitCallPayloadSchema,
  remoteHostUpdateStateSchema,
  remoteOkResponseSchema,
  remotePortEnterRequestSchema,
  remotePortEnterResultSchema,
  remotePortForwardRequestSchema,
  remotePortForwardResultSchema,
  remotePortUnforwardRequestSchema,
  remotePortsStateSchema,
  remoteProjectCommandResponseSchema,
  remoteProjectCommandResultSchema,
  remoteProjectCommandSchema,
  remoteProjectSettingsSchema,
  remotePushRegistrationResultSchema,
  remotePushRegistrationSchema,
  remotePushUnregisterSchema,
  remoteRuntimeItemsPageRequestSchema,
  remoteRuntimeItemsPageSchema,
  remoteScheduleCommandSchema,
  remoteAutomationsSnapshotSchema,
  remoteScheduleRunInboxQuerySchema,
  remoteScheduleRunCommandSchema,
  remoteScheduleRunCommandResponseSchema,
  remoteScheduleRunsQuerySchema,
  remoteScheduleRunsResponseSchema,
  remoteSchedulesResponseSchema,
  remoteSettingsPatchSchema,
  remoteShellSnapshotSchema,
  remoteThreadCommandSchema,
  remoteThreadListPageSchema,
  remoteThreadSnapshotSchema,
  remoteTokenExchangePayloadSchema,
  remoteWebPushConfigResultSchema,
  remoteWebSocketTicketResultSchema,
  startShellPayloadSchema,
  startThreadPayloadSchema,
  startThreadResultSchema,
};
