import { z } from "zod";
import { toolPresentationCatalogSlotSchema } from "../../contracts/toolPresentation";
import {
  prMergeQueueEntrySchema,
  terminalSizeSchema,
  terminalSnapshotSchema,
  threadContextUsageSchema,
  threadPullRequestLinkSchema,
} from "../../contracts";
import { gitStatePatchSchema } from "../../gitState";

// v11 adds the daily usage window. Older native bindings reject unknown
// window enum values, so exact-match pairing must prevent mixed generations.
// v12 combines that contract with authoritative content.delta.replace recovery.
// Previous V2 clients append replacement snapshots and must not pair with this host.
// v13 pairs the canonical strict selection-binding schemas (thread/project/
// provider draft configs and canonical utility generation selections) with
// per-route writer-generation admission: every route declared
// `requiresCurrentProtocol` must refuse an authenticated writer request that
// does not carry the exact current version header, so an old bearer minted
// before the bump can never write the new selection semantics. This is an
// UNSHIPPED protocol-13 REQUIREMENT pending host/client admission
// qualification: the declaration below and the route registry pin define the
// contract; host dispatcher/WS/IPC enforcement, old-bearer behavior, and
// previous-artifact retirement are separate admission work that has not landed
// yet, so no old-writer refusal is qualified today. Reads, the WS
// declaration/query surface, and auth-free or ticket/read-class POSTs stay
// open to old clients.
// v14 adds automation recurrence/status discriminators and run-result controls.
// Exact-match pairing prevents old closed-enum clients from partially decoding schedules.
// Optional pairing endpoints and session presence are additive; old payloads stay valid.
// Optional background-task timing/progress and opaque Stop actions remain additive
// within v14: old readers ignore them; old hosts omit them and keep tasks read-only.
// Task kinds, session actions, persisted data and compatibility ranges are unchanged.
// Optional review source/capability metadata and new forge procedure names are additive:
// old native readers ignore metadata; old hosts reject scoped operations before effects.
// Scoped watch writes use a distinct route and require v1 public source authority.
// An old watch remains readable but paused until explicitly re-armed; unknown scope
// versions are refused without replacing persisted bytes (host schema 64).
// Optional usage.spent tokens/cost and ProfileTokenStats.costs are additive:
// prior Zod and generated native readers strip unknown object fields. Old hosts
// omit them; the Costs tab reports unavailable. No discriminator meaning changes.
// Fork v1 is capability-negotiated before its new command is sent; lineage is
// optional and old thread rows remain valid. Older hosts never receive the kind.
// Optional thread tool overrides remain additive: absent maps keep old defaults,
// and the host retains durable choices when older clients omit them on mutation.
// Optional thread.interruptedTurn is additive: old readers ignore it and old hosts
// omit it, so no resume button shows. Only the host writes it (schema 70).
// Optional thread-state.turnStopRequested is host persistence input; older event
// readers ignore it. The private stored "stopped" value is never a Thread marker.
// The optional mediaFileRequest.disposition:"attachment" download option stays
// additive within v14: old clients never send it, an old host strips or rejects
// the field and keeps answering nonmedia with typed unsupported_media_type, and
// no request/response discriminator meaning changes, so no version bump.
// GitHub polling adds an opt-in read procedure and optional project status.
// Old snapshots stay valid; native Git state entries preserve unknown fields.
// v15 adds the `model_switch` canonical runtime item type. Older generated
// bindings decode item types through a closed enum, so exact-match pairing
// must prevent a v14 client from receiving snapshots containing the new
// literal. The optional `previousTurnModel` start field and the optional
// user-message `model` payload field ride along additively: old hosts strip
// them and simply never record a model-switch divider.
// `bulkThreadRemoval` v1 is capability-negotiated before its `remove-threads`
// command is sent; optional capability metadata is ignored by older readers
// and older hosts reject the unknown command kind before any effect.
// v16 raises crew roles 6->64, role parallel 4->32 and saved crews 24->500.
// Generated native validators compile those maxima in, so exact-match pairing
// must keep a v15 client from receiving larger crews. Over-limit thread bindings
// are written as crew binding v3, which v15 readers keep inert. Saved crews stay
// unversioned; an older app drops saved crews over its limits after a downgrade.
// v17 raises role parallel 32->64, moving the source hash and Kotlin shards
// 152->154 while the manifest hash and Swift shard count (182) stay unchanged.
// v17 also requires generation boundaries in terminal snapshots and live events;
// v16 readers cannot present a re-adopted stream without false continuity.
// PR queue flags are optional read metadata. Older hosts omit them and older
// clients ignore them without changing any merge command or watch record.
// File read results keep sizeBytes optional. Older hosts can omit it and
// older clients already ignore it on binary and oversized files.
export const PORACODE_REMOTE_PROTOCOL_VERSION = 17;
// Optional provider-usage ringLayouts adds display metadata only: v14 readers
// ignore unknown fields, and new readers accept previous responses without it.
// Optional UsageWindow.breakdown adds additive per-model/sub-bucket display
// metadata within v15: older wire readers ignore unknown fields, and new
// readers accept payloads without it (on-disk cache invalidation is tracked by
// USAGE_CACHE_VERSION).
// Optional Crossagents visibility preferences are additive within v14. Old
// hosts omit them; browser sync sends edits only after observing those keys.
// Older readers strip them, and unrelated sparse patches never inject defaults.
// Unifying Grok Build usage accounts onto canonical provider/profile IDs and
// normalizing `settings.usage` keys stays v17 wire-compatible
// (`USAGE_CACHE_VERSION` bumped from 20 to 21; clients retain legacy fallbacks).
export const REMOTE_COMMAND_ID_HEADER = "x-poracode-command-id";

/**
 * Per-request writer-generation admission header (protocol 13). A request
 * targeting a route declared `requiresCurrentProtocol` — or resolving to a
 * non-read procedure on the generic dispatch — must carry this header with the
 * EXACT current {@link PORACODE_REMOTE_PROTOCOL_VERSION} string; any other
 * value (including older or future versions) must be refused before any
 * effect. This refusal is an unshipped requirement pending host/client
 * admission qualification — current producers must send the header, but no
 * host gate is qualified to enforce it yet. The value is carried verbatim by
 * opaque proxies (bridge, relay): they never synthesize, strip, or upgrade it,
 * so an old client's unheadered request arrives unheadered and the host fence
 * fires once enforcement lands.
 */
export const REMOTE_PROTOCOL_VERSION_HEADER = "x-poracode-protocol-version";
/** Exact current header value; a range check is never sufficient. */
export const REMOTE_PROTOCOL_VERSION_HEADER_VALUE = String(PORACODE_REMOTE_PROTOCOL_VERSION);

export const remoteAccessScopeSchema = z.enum([
  "session:read",
  "session:operate",
  "terminal:read",
  "terminal:operate",
  "requests:resolve",
  // Create/clone/remove projects on the desktop or server. Sensitive: it writes
  // the project list and can clone arbitrary repos, so it gates its own routes.
  "projects:manage",
  // Discover local dev servers and open/close a raw TCP port forward from the
  // desktop's LAN-reachable interface to 127.0.0.1:<port>. Gates its own
  // routes (see RemotePortForwardGateway).
  "ports:forward",
]);
export type RemoteAccessScope = z.infer<typeof remoteAccessScopeSchema>;

export const REMOTE_STANDARD_SCOPES: readonly RemoteAccessScope[] = remoteAccessScopeSchema.options;

/**
 * Gate 6 item 4.3 (S2): named pairing-scope presets.
 *
 * `operator` is the pairing default and is exactly the historical full scope
 * set — every pre-existing pairing flow keeps granting what it granted before.
 * `viewer` is the read-only split, designed against the contract registry's
 * per-route scopes: it carries only the scopes whose routes are read-only
 * (`session:read` reads plus the POST read endpoints that only mint read-side
 * artifacts, and `terminal:read` for read-only WS terminal watches). Every
 * route whose registry scopes include `session:operate`, `terminal:operate`,
 * `requests:resolve`, `projects:manage`, or `ports:forward` denies a viewer
 * token at the dispatcher's central scope gate.
 */
export const REMOTE_OPERATOR_SCOPES: readonly RemoteAccessScope[] = REMOTE_STANDARD_SCOPES;
export const REMOTE_VIEWER_SCOPES: readonly RemoteAccessScope[] = ["session:read", "terminal:read"];

export const REMOTE_ACCESS_SCOPE_PRESETS = {
  operator: REMOTE_OPERATOR_SCOPES,
  viewer: REMOTE_VIEWER_SCOPES,
} as const satisfies Record<string, readonly RemoteAccessScope[]>;

export type RemoteAccessScopePreset = keyof typeof REMOTE_ACCESS_SCOPE_PRESETS;

const REMOTE_ACCESS_SCOPE_PRESET_NAMES: readonly RemoteAccessScopePreset[] = Object.keys(
  REMOTE_ACCESS_SCOPE_PRESETS,
) as RemoteAccessScopePreset[];

/** Narrow an arbitrary value to a preset name if it is one we know. */
export function isRemoteAccessScopePreset(value: string): value is RemoteAccessScopePreset {
  return (REMOTE_ACCESS_SCOPE_PRESET_NAMES as readonly string[]).includes(value);
}

export function remoteAccessScopesForPreset(
  preset: RemoteAccessScopePreset,
): readonly RemoteAccessScope[] {
  return REMOTE_ACCESS_SCOPE_PRESETS[preset];
}

const KNOWN_REMOTE_ACCESS_SCOPES: ReadonlySet<string> = new Set(remoteAccessScopeSchema.options);

/** Narrow an arbitrary string to a {@link RemoteAccessScope} if it is one we know. */
export function isKnownRemoteAccessScope(value: string): value is RemoteAccessScope {
  return KNOWN_REMOTE_ACCESS_SCOPES.has(value);
}

/**
 * Filter a server-advertised scope list down to the {@link RemoteAccessScope}
 * values this client build understands. A newer server may advertise scopes an
 * older client does not know (this is what happened when `projects:manage` was
 * added); those are dropped rather than rejected so parsing an advertised list
 * never throws and does not burn a one-time pairing credential.
 */
export function filterKnownRemoteAccessScopes(scopes: readonly string[]): RemoteAccessScope[] {
  return scopes.filter(isKnownRemoteAccessScope);
}

/**
 * Lenient wire schema for scope lists a **server advertises** (environment
 * descriptor, token-exchange echo). Parsed as raw strings so an unknown scope
 * from a newer server does not throw; callers narrow with
 * {@link filterKnownRemoteAccessScopes} before use. Use the strict
 * {@link remoteAccessScopeSchema} for scopes the **client itself sends**.
 */
export const advertisedRemoteAccessScopesSchema = z.array(z.string().min(1));

export const remoteHostModeSchema = z.enum(["desktop", "helper"]);
export type RemoteHostMode = z.infer<typeof remoteHostModeSchema>;

export const remoteHostUpdateStatusSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("checking") }),
  z.object({ type: z.literal("update-available"), version: z.string().min(1) }),
  z.object({ type: z.literal("update-not-available") }),
  z.object({
    type: z.literal("downloading"),
    percent: z.number(),
    bytesPerSecond: z.number(),
    transferred: z.number(),
    total: z.number(),
  }),
  z.object({ type: z.literal("downloaded"), version: z.string().min(1) }),
  z.object({
    type: z.literal("error"),
    message: z.string().optional(),
    messageKey: z.string().optional(),
  }),
]);
export type RemoteHostUpdateStatus = z.infer<typeof remoteHostUpdateStatusSchema>;

export const remoteHostUpdateStateSchema = z.object({
  currentVersion: z.string().min(1),
  status: remoteHostUpdateStatusSchema.nullable(),
});
export type RemoteHostUpdateState = z.infer<typeof remoteHostUpdateStateSchema>;

/** Derive the WebSocket base URL for a remote desktop's HTTP endpoint. */
export function toWebSocketUrl(httpUrl: string | URL): URL {
  const url = new URL(httpUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

export const remoteClientMetadataSchema = z.object({
  label: z.string().min(1).optional(),
  deviceType: z.enum(["desktop", "mobile", "tablet", "browser", "unknown"]).optional(),
  os: z.string().min(1).optional(),
});
export type RemoteClientMetadata = z.infer<typeof remoteClientMetadataSchema>;

/**
 * Additive, capability-gated remote features. Keep this object optional so
 * protocol-v3 clients that never opted into new capabilities stay byte-compatible
 * with older servers. Unknown capability keys from a newer server are stripped
 * by Zod (and ignored by older clients).
 */
export const TERMINAL_CURSOR_SYNC_VERSION = 1 as const;
/**
 * Cursor-sync v2: byte-budgeted chunked baseline delivery with resume and ACK
 * credit windows (see `terminalBaselineStream.ts` / `terminalFeedWatchV2.ts`).
 * Additive only — the per-watch `version` in `terminal-watch` is the framing
 * contract, so version-1 watches never receive v2 frames.
 */
export const TERMINAL_CURSOR_SYNC_V2_VERSION = 2 as const;

/**
 * Low-latency live PTY input over the already-open event WebSocket
 * (`terminal-input`). Additive within protocol v17: older hosts omit this
 * capability and keep receiving HTTP `POST /api/threads/{threadId}/terminal/write`.
 */
export const TERMINAL_WS_INPUT_VERSION = 1 as const;
export const MAX_TERMINAL_WS_INPUT_CHARS = 65_536 as const;

/** Positive capability version integers; unknown future versions are accepted. */
export const remoteCapabilityVersionsSchema = z.array(z.number().int().positive()).min(1);

/** Desktop-mediated foreign conversation reads; absent on standalone owners. */
export const REMOTE_CROSS_HOST_THREAD_READS_VERSION = 1 as const;
export function hostSupportsCrossHostThreadReads(
  capability: { readonly versions: readonly number[] } | undefined,
): boolean {
  return capability?.versions.includes(REMOTE_CROSS_HOST_THREAD_READS_VERSION) === true;
}

/** Additive route and capability: old hosts and clients remain valid on protocol v16. */
export const REMOTE_THREAD_CONVERSATION_READS_VERSION = 1 as const;
export function hostSupportsThreadConversationReads(
  capability: { readonly versions: readonly number[] } | undefined,
): boolean {
  return capability?.versions.includes(REMOTE_THREAD_CONVERSATION_READS_VERSION) === true;
}

export const remoteTerminalCursorSyncCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteTerminalCursorSyncCapability = z.infer<
  typeof remoteTerminalCursorSyncCapabilitySchema
>;

/**
 * Versioned native-push routing. Version 1 binds one mobile host-registry entry
 * to a stable client-generated UUID. `desktopId` remains part of the route for
 * validation and display, but is not unique enough to be the routing key.
 */
export const REMOTE_PUSH_ROUTING_VERSION = 1 as const;

export const remotePushRoutingCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemotePushRoutingCapability = z.infer<typeof remotePushRoutingCapabilitySchema>;

/** Origin-bound browser entry support, independent of raw TCP forwarding.
 * A supported host may still report that its DNS/TLS deployment is unconfigured. */
export const REMOTE_BROWSER_FORWARD_VERSION = 1 as const;
export const remoteBrowserForwardCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteBrowserForwardCapability = z.infer<typeof remoteBrowserForwardCapabilitySchema>;

/**
 * C1 server-owned environments capability (ADR §7). The host advertises this
 * ONLY when the environment gateway is composed and every management route is
 * usable; absent means clients hide the feature. Additive: older clients strip
 * the unknown key, and no host emits it until its composition wires the
 * runtime, so this schema addition advertises nothing on its own.
 */
export const REMOTE_SSH_ENVIRONMENTS_VERSION = 1 as const;
export const remoteSshEnvironmentsCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteSshEnvironmentsCapability = z.infer<typeof remoteSshEnvironmentsCapabilitySchema>;

/**
 * B1 durable history-incomplete notices capability. The host advertises this
 * ONLY when its composition wires the durable gap/notice store (same
 * composed-only rule as `sshEnvironments`): a client shows the recovery action
 * only when it is advertised, and an old client strips the unknown key.
 */
export const remoteRuntimeHistoryNoticesCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteRuntimeHistoryNoticesCapability = z.infer<
  typeof remoteRuntimeHistoryNoticesCapabilitySchema
>;

/**
 * Narrow catalog-mutation capability (managed-root mirror removal). Version 1
 * covers relative project/thread reorder, nullable project/thread workspace
 * assignment, and project `lastDraftConfig` persistence, all carried by the
 * existing project-command / thread-command routes.
 *
 * Hosts that advertise it execute the new command kinds and answer them with
 * the bounded mutation response; a host that predates the kinds rejects them
 * as an invalid request body (and strips an unknown `patch` key silently), so
 * a client MUST treat an absent capability as "keep the catalog local" and
 * never send these intents to that host. Old clients strip the unknown key.
 */
export const REMOTE_CATALOG_MUTATIONS_VERSION = 1 as const;
export const remoteCatalogMutationsCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteCatalogMutationsCapability = z.infer<
  typeof remoteCatalogMutationsCapabilitySchema
>;

/**
 * Flat Manual thread order, independent of project membership. Version 1
 * supports the receipt-guarded `reorder-flat` kind on the existing thread
 * command route. The source project is validated; the target may belong to
 * another project on the same host. Older hosts reject this new kind, and
 * clients must refuse before optimistic paint when the capability is absent.
 * Existing `reorder` remains project-only under catalogMutations v1.
 */
export const REMOTE_FLAT_THREAD_REORDER_VERSION = 1 as const;
export const remoteFlatThreadReorderCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteFlatThreadReorderCapability = z.infer<
  typeof remoteFlatThreadReorderCapabilitySchema
>;

/**
 * Bounded catalog-change notifications (managed-root catalog fix). Version 1
 * lets a connection declare (`catalogChanges=bounded-v1` on the WS upgrade)
 * that it consumes the membership event as a bounded signal and refreshes its
 * catalog through the bounded read routes. The capability is advertised
 * separately from `catalogMutations`: authority to mutate a catalog and the
 * ability to process its change notifications are independent, and the
 * declaration is per connection, not per token.
 */
export const REMOTE_BOUNDED_CATALOG_CHANGES_VERSION = 1 as const;
export const remoteBoundedCatalogChangesCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteBoundedCatalogChangesCapability = z.infer<
  typeof remoteBoundedCatalogChangesCapabilitySchema
>;

/**
 * Managed-root thread-launch metadata capability. Version 1 means a `start`
 * thread command's `workspaceId`, `initialSize`, `parentThreadId` and
 * `prNumber` fields are persisted on the durable row and honored by the
 * supervisor launch. A host that predates this strips those unknown object
 * keys silently and answers success, so a client MUST gate sending them on the
 * advertised capability instead of assuming they took effect.
 */
export const REMOTE_THREAD_LAUNCH_METADATA_VERSION = 1 as const;
// Optional runtimeStateCurrent snapshot metadata is additive: old readers
// ignore it and clients keep conservative completion proof when hosts omit it.
export const REMOTE_CONVERSATION_SNAPSHOTS_VERSION = 1 as const;
export const remoteThreadLaunchMetadataCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteThreadLaunchMetadataCapability = z.infer<
  typeof remoteThreadLaunchMetadataCapabilitySchema
>;

/**
 * Bounded project-command result capability (managed-root catalog fix).
 * Version 1 lets a client declare the bounded result mode on the existing
 * project-command HTTP route (exact declaration header) and receive only the
 * acknowledgement plus the affected row instead of the complete project list.
 * Advertised capability + exact per-request declaration are independent gates:
 * an old host ignores the unknown header and answers the complete legacy
 * result, so a client that needs the bounded guarantee must refuse that
 * fallback explicitly rather than claim it.
 */
export const REMOTE_PROJECT_COMMAND_RESULTS_VERSION = 1 as const;
export const remoteProjectCommandResultsCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteProjectCommandResultsCapability = z.infer<
  typeof remoteProjectCommandResultsCapabilitySchema
>;

/**
 * Experiment authority capability (desktop embedded authority only). Version 1
 * covers the `/api/experiments` state read and the three create/replace/remove
 * intents (atomic insert-only create without launch, narrow candidate-row
 * updates under custody, store-wide content-hash CAS).
 *
 * Advertised ONLY when the composition wires the experiment authority port —
 * the embedded desktop backend that owns the local-shell experiment worktree
 * driver. A headless/helper composition does not compose it: the routes answer
 * 501 and no capability is advertised. A client MUST treat an absent
 * capability as "experiments unsupported on this host" and refuse before any
 * local mutation, never falling back to a whole-map local writer. Old clients
 * strip the unknown key.
 *
 * The mutation locality rule (loopback peer check) is a documented LOCALITY
 * gate, not an authentication guarantee: an SSH forward/proxy or a co-located
 * paired client can satisfy it. All custody and input validation is correct
 * for any admitted authenticated caller.
 */
export const REMOTE_EXPERIMENTS_VERSION = 1 as const;
export const remoteExperimentsCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteExperimentsCapability = z.infer<typeof remoteExperimentsCapabilitySchema>;

/**
 * Bulk thread removal (`remove-threads` on the existing thread-command route).
 * Version 1 accepts an array of thread ids to archive or delete (optionally
 * removing worktrees exclusively owned by those threads) in one host request.
 * Clients gate on this capability and fall back to per-thread commands for
 * older hosts that do not advertise it.
 */
export const REMOTE_BULK_THREAD_REMOVAL_VERSION = 1 as const;
export const remoteBulkThreadRemovalCapabilitySchema = z.object({
  versions: remoteCapabilityVersionsSchema,
});
export type RemoteBulkThreadRemovalCapability = z.infer<
  typeof remoteBulkThreadRemovalCapabilitySchema
>;

export function hostSupportsBulkThreadRemoval(
  capability: { readonly versions: readonly number[] } | undefined,
): boolean {
  return capability?.versions.includes(REMOTE_BULK_THREAD_REMOVAL_VERSION) === true;
}

/**
 * Shell actions and end dates on schedules (`automation.action` and
 * `automation.endsAt`). Additive within protocol v17: an older host omits this
 * capability and would strip both fields, so clients MUST hide the controls
 * when it is absent. Older clients omit the fields and the host keeps what was
 * saved.
 */
export const REMOTE_AUTOMATION_OPTIONS_VERSION = 1 as const;

export function hostSupportsAutomationOptions(
  capability: { readonly versions: readonly number[] } | undefined,
): boolean {
  return capability?.versions.includes(REMOTE_AUTOMATION_OPTIONS_VERSION) === true;
}

export const remoteEnvironmentCapabilitiesSchema = z.object({
  crossHostThreadReads: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  crossHostReadRelay: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  threadConversationReads: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /** Device workspace v1. Optional so pre-feature readers strip it safely. */
  deviceWorkspace: z
    .object({
      versions: remoteCapabilityVersionsSchema,
      livePreview: z
        .object({
          versions: remoteCapabilityVersionsSchema,
          modes: z.array(z.string().min(1)).min(1).max(8),
        })
        .optional(),
    })
    .optional(),
  /** Saved user messages and final assistant text, with bounded cs1 pages. */
  conversationSearch: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /** Compact history rows with stored item details loaded on demand. */
  historyDetails: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /** Independent bounded replay cursors for one thread's canonical history. */
  threadHistoryResume: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /** Provider-only conversation snapshots in per-turn client context. */
  conversationSnapshots: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /** Independent completed-turn snapshots with durable first-prompt context. */
  threadForks: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /** Host transcript listing and the `import-session` thread command. */
  sessionImport: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /** Authenticated management of the owning host's saved memories. */
  memoryCatalog: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /** Thread transfer between hosts (`THREAD_TRANSFER_VERSION`): command and upload routes. */
  threadTransfer: z
    .object({
      versions: remoteCapabilityVersionsSchema,
      /**
       * The host keeps a moved thread's crew binding (see transferableThreadConfig).
       * Optional and additive: an older host omits it and strips the crew at commit.
       */
      carriesCrew: z.boolean().optional(),
    })
    .optional(),
  terminalCursorSync: remoteTerminalCursorSyncCapabilitySchema.optional(),
  /** Low-latency live PTY input over the event WebSocket (`terminal-input`). */
  terminalInput: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  /**
   * Chunked attachment uploads. Optional and additive on protocol 16: an older
   * host omits it and clients keep the single-request 20 MiB route. `maxBytes`
   * and `chunkBytes` are that host's limits. Version 2 lets a client keep up to
   * `maxParallelChunks` chunk requests in flight (absent means 1).
   */
  chunkedAttachmentUpload: z
    .object({
      versions: remoteCapabilityVersionsSchema,
      maxBytes: z.number().int().min(1),
      chunkBytes: z.number().int().min(1),
      maxParallelChunks: z.number().int().min(1).optional(),
    })
    .optional(),
  pushRouting: remotePushRoutingCapabilitySchema.optional(),
  browserForward: remoteBrowserForwardCapabilitySchema.optional(),
  sshEnvironments: remoteSshEnvironmentsCapabilitySchema.optional(),
  runtimeHistoryNotices: remoteRuntimeHistoryNoticesCapabilitySchema.optional(),
  catalogMutations: remoteCatalogMutationsCapabilitySchema.optional(),
  flatThreadReorder: remoteFlatThreadReorderCapabilitySchema.optional(),
  boundedCatalogChanges: remoteBoundedCatalogChangesCapabilitySchema.optional(),
  threadLaunchMetadata: remoteThreadLaunchMetadataCapabilitySchema.optional(),
  threadRuntimeSelection: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
  projectCommandResults: remoteProjectCommandResultsCapabilitySchema.optional(),
  experiments: remoteExperimentsCapabilitySchema.optional(),
  bulkThreadRemoval: remoteBulkThreadRemovalCapabilitySchema.optional(),
  /** Shell actions and end dates on schedules. */
  automationOptions: z.object({ versions: remoteCapabilityVersionsSchema }).optional(),
});
export type RemoteEnvironmentCapabilities = z.infer<typeof remoteEnvironmentCapabilitiesSchema>;

/** Opaque JS-string-unit absolute terminal cursor (safe nonnegative integer). */
export const remoteTerminalCursorSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
export type RemoteTerminalCursor = z.infer<typeof remoteTerminalCursorSchema>;

/**
 * Observed PTY width in columns for one homogeneous terminal span. Same
 * bounds as `terminalSize.cols`; absent when the width is unknown. Additive
 * within the cursor-sync framing versions — older readers strip it.
 */
const remoteTerminalColumnsSchema = terminalSizeSchema.shape.cols;

/**
 * Client opt-in on `terminal-watch`. Accepts any positive version so unsupported
 * future values are explicit server errors rather than silent schema drops.
 * Servers advertise supported versions via environment capabilities.
 *
 * v2 fields (`maxChunkBytes` / `maxWindowBytes` / `resume`) are ignored by
 * version-1 servers (Zod strips unknown object keys) and read only when
 * `version` is 2. `resume` presents the client's retained cache position so
 * the server can serve the uncovered suffix; absent means a cold baseline.
 */
export const remoteTerminalCursorSyncRequestSchema = z.object({
  version: z.number().int().positive(),
  watchId: z.string().min(1),
  /** Max ENCODED JSON envelope bytes per baseline chunk (v2). */
  maxChunkBytes: z.number().int().min(1).optional(),
  /** Max unacknowledged ENCODED baseline bytes in flight (v2). */
  maxWindowBytes: z.number().int().min(1).optional(),
  resume: z
    .object({
      generation: z.string().min(1),
      cursor: remoteTerminalCursorSchema,
    })
    .optional(),
});
export type RemoteTerminalCursorSyncRequest = z.infer<typeof remoteTerminalCursorSyncRequestSchema>;

/** @deprecated Prefer {@link remoteTerminalCursorSyncRequestSchema}; kept as v1 alias. */
export const remoteTerminalCursorSyncV1Schema = remoteTerminalCursorSyncRequestSchema;
export type RemoteTerminalCursorSyncV1 = RemoteTerminalCursorSyncRequest;

/**
 * Ready snapshot for a cursor-sync watch.
 *
 * `generation: null` is **snapshot/replace-only**: it is never append-compatible
 * with prior or subsequent ranges (including another null). Clients and helpers
 * must reset/replace on null rather than inventing a durable generation id.
 *
 * Range invariant (JS UTF-16 code units / `String.length`):
 * `fromCursor <= toCursor` and `toCursor - fromCursor === data.length`.
 */
export const remoteTerminalWatchResultReadySchema = z
  .object({
    status: z.literal("ready"),
    generation: z.string().min(1).nullable(),
    fromCursor: remoteTerminalCursorSchema,
    toCursor: remoteTerminalCursorSchema,
    data: z.string(),
    processState: z.enum(["running", "exited"]),
    terminalSize: terminalSizeSchema.nullable(),
    /**
     * `repliesFromCursor` — optional absolute output cursor (same JS UTF-16
     * code-unit space as fromCursor/toCursor). Baseline bytes at absolute
     * cursor >= repliesFromCursor were never streamed live to any client and
     * are recent, so the client parses them as live output (terminal query
     * replies enabled). Bytes before it are historical (replies suppressed).
     * Absent means legacy behavior: the whole baseline is historical. Clients
     * must clamp it to [fromCursor, toCursor].
     */
    repliesFromCursor: remoteTerminalCursorSchema.optional(),
    /**
     * Additive width history copied from the supervisor snapshot: each entry
     * marks the columns in effect from its `fromCursor` until the next entry,
     * with `columns: null` an unknown span. Same shape and bound as
     * `TerminalSnapshot.columnChanges`; absent when the host recorded no
     * widths (older snapshots, persisted fallback). Old readers strip it.
     */
    columnChanges: terminalSnapshotSchema.shape.columnChanges,
    generationBoundaries: terminalSnapshotSchema.shape.generationBoundaries,
  })
  .superRefine((value, ctx) => {
    if (value.fromCursor > value.toCursor) {
      ctx.addIssue({
        code: "custom",
        message: "fromCursor must be <= toCursor",
        path: ["fromCursor"],
      });
    }
    if (value.toCursor - value.fromCursor !== value.data.length) {
      ctx.addIssue({
        code: "custom",
        message: "toCursor - fromCursor must equal data.length (JS UTF-16 code units)",
        path: ["data"],
      });
    }
  });
export type RemoteTerminalWatchResultReady = z.infer<typeof remoteTerminalWatchResultReadySchema>;

export const remoteTerminalWatchResultErrorSchema = z.object({
  status: z.literal("error"),
  code: z.enum(["forbidden", "not-found", "unavailable"]),
  retryable: z.boolean(),
  /** Optional machine-readable cause, e.g. `unsupported-version` — lets a v2
   * client distinguish "downgrade host" from other non-retryable stops. */
  reason: z.string().min(1).optional(),
});
export type RemoteTerminalWatchResultError = z.infer<typeof remoteTerminalWatchResultErrorSchema>;

export const remoteTerminalWatchResultSchema = z.discriminatedUnion("status", [
  remoteTerminalWatchResultReadySchema,
  remoteTerminalWatchResultErrorSchema,
]);
export type RemoteTerminalWatchResult = z.infer<typeof remoteTerminalWatchResultSchema>;

/** Live `terminal-output` cursor metadata (server always emits supported version). */
export const remoteTerminalOutputCursorSyncV1Schema = z
  .object({
    version: z.literal(TERMINAL_CURSOR_SYNC_VERSION),
    watchId: z.string().min(1),
    generation: z.string().min(1),
    fromCursor: remoteTerminalCursorSchema,
    toCursor: remoteTerminalCursorSchema,
    /** Observed PTY width for this homogeneous output span; absent when unknown. */
    terminalColumns: remoteTerminalColumnsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.fromCursor > value.toCursor) {
      ctx.addIssue({
        code: "custom",
        message: "fromCursor must be <= toCursor",
        path: ["fromCursor"],
      });
    }
  });
export type RemoteTerminalOutputCursorSyncV1 = z.infer<
  typeof remoteTerminalOutputCursorSyncV1Schema
>;

/**
 * One ordered slice of a cursor-sync v2 baseline (see
 * `remoteTerminalCursorSyncRequestSchema` v2 fields). The last chunk
 * (`chunkIndex === chunkCount - 1`) completes the baseline — there is no
 * separate completion frame. Chunk ranges are contiguous and code-point
 * aligned: `chunk k+1.from === chunk k.to`, and a boundary never splits a
 * surrogate pair. A fully up-to-date resume is one chunk with empty `data`
 * and `fromCursor === toCursor === resume.cursor` ("you are current" plus a
 * processState/terminalSize refresh — distinct from v1's empty-terminal
 * baseline at the origin).
 */
export const remoteTerminalWatchBaselineChunkSchema = z
  .object({
    version: z.literal(TERMINAL_CURSOR_SYNC_V2_VERSION),
    watchId: z.string().min(1),
    /** Null = replace-only window (SQLite fallback), still chunked. */
    generation: z.string().min(1).nullable(),
    chunkIndex: z.number().int().nonnegative(),
    chunkCount: z.number().int().positive(),
    fromCursor: remoteTerminalCursorSchema,
    toCursor: remoteTerminalCursorSchema,
    data: z.string(),
    processState: z.enum(["running", "exited"]),
    terminalSize: terminalSizeSchema.nullable(),
    /**
     * `repliesFromCursor` — optional absolute output cursor (same JS UTF-16
     * code-unit space as fromCursor/toCursor). Baseline bytes at absolute
     * cursor >= repliesFromCursor were never streamed live to any client and
     * are recent, so the client parses them as live output (terminal query
     * replies enabled). Bytes before it are historical (replies suppressed).
     * Absent means legacy behavior: the whole baseline is historical. Clients
     * must clamp it to [fromCursor, toCursor].
     */
    repliesFromCursor: remoteTerminalCursorSchema.optional(),
    /** True = delta from the client's resume cursor; false = full window. */
    resumeServed: z.boolean(),
    generationBoundaries: terminalSnapshotSchema.shape.generationBoundaries,
    /**
     * Observed PTY width for this chunk's homogeneous span; absent when the
     * width is unknown. Chunks never mix widths: the host splits the baseline
     * at width transitions before budgeting, so every chunk carries at most
     * one width.
     */
    terminalColumns: remoteTerminalColumnsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.chunkIndex >= value.chunkCount) {
      ctx.addIssue({
        code: "custom",
        message: "chunkIndex must be < chunkCount",
        path: ["chunkIndex"],
      });
    }
    if (value.fromCursor > value.toCursor) {
      ctx.addIssue({
        code: "custom",
        message: "fromCursor must be <= toCursor",
        path: ["fromCursor"],
      });
    }
    if (value.toCursor - value.fromCursor !== value.data.length) {
      ctx.addIssue({
        code: "custom",
        message: "toCursor - fromCursor must equal data.length (JS UTF-16 code units)",
        path: ["data"],
      });
    }
  });
export type RemoteTerminalWatchBaselineChunk = z.infer<
  typeof remoteTerminalWatchBaselineChunkSchema
>;

export const remoteEnvironmentDescriptorSchema = z.object({
  protocolVersion: z.literal(PORACODE_REMOTE_PROTOCOL_VERSION),
  /**
   * Process hosting the shared remote-access server. Optional on the wire for
   * protocol-v1 servers released before standalone helpers advertised it.
   */
  hostMode: remoteHostModeSchema.optional(),
  desktopId: z.string().min(1),
  label: z.string().min(1),
  appVersion: z.string().min(1),
  /**
   * Host OS of the paired desktop (`win32` / `darwin` / `linux`). Optional for
   * older servers; clients that need host-gated features (Computer Use) should
   * treat a missing value as "unknown" rather than the mobile device's OS.
   */
  platform: z.enum(["win32", "darwin", "linux"]).optional(),
  auth: z.object({
    policy: z.literal("remote-reachable"),
    bootstrapMethods: z.array(z.literal("one-time-token")),
    sessionMethods: z.array(z.literal("bearer-access-token")),
    // Lenient on the wire: a newer server may advertise a scope this client
    // build does not know. Parsing must not throw (it precedes pairing on
    // desktop); the client filters to known scopes before use.
    scopes: advertisedRemoteAccessScopesSchema,
  }),
  endpoints: z.object({
    httpBaseUrl: z.string().url(),
    wsBaseUrl: z.string().url(),
  }),
  /**
   * Optional additive capabilities. `terminalCursorSync` version 1 is the
   * compatibility boundary for reliable terminal snapshot/live cursor sync —
   * emitted only by servers that implement it; clients must not opt in unless
   * version 1 is listed.
   */
  capabilities: remoteEnvironmentCapabilitiesSchema.optional(),
  /** Read-only canonical tool layouts, sent once rather than copied per row. */
  toolPresentation: toolPresentationCatalogSlotSchema.optional(),
});
export type RemoteEnvironmentDescriptor = z.infer<typeof remoteEnvironmentDescriptorSchema>;

export const remoteTokenExchangePayloadSchema = z.object({
  // Gate 6 item 4.6 (S6): the token endpoint now also serves the refresh
  // grant. `pairing-token` keeps its exact historical shape, so pre-refresh
  // clients and servers stay wire-compatible; the additive `refresh_token`
  // value only ever travels between peers that both understand it.
  //
  // The per-grant field requirements (pairing-token -> `credential`,
  // refresh_token -> `refreshToken`) are enforced by the server's grant
  // dispatch, not here: this schema feeds the generated native bindings,
  // which only accept the registry's portable validators (a `.superRefine`
  // cross-field check would fail `protocol:remote:v3:generate`). The server
  // answers a missing field with the same 401 shape as an unknown credential,
  // so nothing is looser in practice.
  grantType: z.union([z.literal("pairing-token"), z.literal("refresh_token")]),
  credential: z.string().min(1).optional(),
  refreshToken: z.string().min(1).optional(),
  scopes: z.array(remoteAccessScopeSchema).optional(),
  client: remoteClientMetadataSchema.optional(),
});
export type RemoteTokenExchangePayload = z.infer<typeof remoteTokenExchangePayloadSchema>;

export const remoteAccessTokenResultSchema = z.object({
  accessToken: z.string().min(1),
  tokenType: z.literal("Bearer"),
  expiresAt: z.string().min(1),
  // Server-echoed granted scopes: lenient on the wire (see descriptor). Token
  // exchange happens FIRST on desktop pairing, so a ZodError here would burn
  // the one-time credential; the client narrows to known scopes before use.
  scopes: advertisedRemoteAccessScopesSchema,
  // Gate 6 item 4.6 (S6): additive refresh lifecycle. Absent from hosts that
  // predate the 24-hour access-token window (those still mint 30-day
  // non-rotating bearers); older clients ignore both fields.
  refreshToken: z.string().min(1).optional(),
  /** Absolute ISO expiry of `refreshToken` when it is present. */
  refreshTokenExpiresAt: z.string().min(1).optional(),
  // The created access-session id; lets a re-pairing client revoke its own
  // previous session exactly (TUI session.json). Older hosts omit it.
  sessionId: z.string().min(1).optional(),
});
export type RemoteAccessTokenResult = z.infer<typeof remoteAccessTokenResultSchema>;

export const remoteAccessSessionSchema = z.object({
  id: z.string().min(1),
  scopes: z.array(remoteAccessScopeSchema),
  client: remoteClientMetadataSchema.optional(),
  issuedAt: z.string().min(1),
  expiresAt: z.string().min(1),
  connected: z.boolean().optional(),
  lastConnectedAt: z.string().datetime().optional(),
});
export type RemoteAccessSessionSummary = z.infer<typeof remoteAccessSessionSchema>;

export const remoteWebSocketTicketResultSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.string().min(1),
});
export type RemoteWebSocketTicketResult = z.infer<typeof remoteWebSocketTicketResultSchema>;

export const remoteRuntimeSummarySchema = z.object({
  itemCount: z.number().int().nonnegative(),
  latestItemId: z.string().min(1).optional(),
  latestItemType: z.string().min(1).optional(),
  latestItemState: z.enum(["started", "updated", "completed"]).optional(),
  contextUsage: threadContextUsageSchema.nullable().optional(),
});
export type RemoteRuntimeSummary = z.infer<typeof remoteRuntimeSummarySchema>;

/**
 * Read-only per-thread git/PR summary for remote clients. The desktop
 * renderer owns the live git state (gitStore); it publishes these compact
 * summaries to main, which serves them in the shell snapshot and streams
 * updates over the WebSocket as `remote-git-summaries` events.
 */
export const remoteThreadGitSummarySchema = z.object({
  isRepo: z.boolean(),
  branch: z.string(),
  totalInsertions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  pr: z
    .object({
      number: z.number().int(),
      state: z.enum(["open", "draft", "merged", "closed"]),
      title: z.string(),
      url: z.string(),
      isDraft: z.boolean(),
      checksStatus: z.string().optional(),
      isInMergeQueue: z.boolean().optional(),
      mergeQueue: prMergeQueueEntrySchema.optional(),
    })
    .nullable(),
  pullRequests: z.array(threadPullRequestLinkSchema).optional(),
  /** Last failed background fetch of a remote; absent while fetches succeed. */
  remoteFetchProblem: z
    .object({
      remote: z.string(),
      message: z.string().max(1000),
      failedAt: z.string(),
    })
    .optional(),
});
export type RemoteThreadGitSummary = z.infer<typeof remoteThreadGitSummarySchema>;

export const remoteGitSummariesSchema = z.record(z.string(), remoteThreadGitSummarySchema);
export type RemoteGitSummaries = z.infer<typeof remoteGitSummariesSchema>;

/** Out-of-band event broadcast on the WS event stream alongside supervisor
 * events whenever the desktop's git state changes. */
export const remoteGitSummariesEventSchema = z.object({
  type: z.literal("remote-git-summaries"),
  summaries: remoteGitSummariesSchema,
});
export type RemoteGitSummariesEvent = z.infer<typeof remoteGitSummariesEventSchema>;

export const remoteGitStateEventSchema = z.object({
  type: z.literal("remote-git-state"),
  patch: gitStatePatchSchema,
});
export type RemoteGitStateEvent = z.infer<typeof remoteGitStateEventSchema>;
