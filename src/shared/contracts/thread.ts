import {
  workspaceDirectoryProjectionSchema,
  workspaceGrantRevisionSchema,
} from "../workspaceDirectorySelection";
import { sessionConfigOptionsSchema, type SessionConfigOptions } from "./sessionConfigOptions";
import { z } from "zod";
import { catalogReorderPlacementSchema } from "../catalogOrder";
import {
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_COLUMN_CHANGES,
  MIN_TERMINAL_COLS,
  type TerminalColumnChange,
} from "../terminalColumnHistory";
import { agentSlashCommandSchema } from "./agent";
import { agentInstanceIdSchema } from "./agentInstance";
import {
  agentKindSchema,
  projectLocationSchema,
  sessionRefSchema,
  threadAttentionSchema,
  threadPresentationModeSchema,
  threadStatusSchema,
} from "./common";
import { pluginOverridesSchema, threadConfigSchema } from "./config";
import {
  BUILT_IN_MCP_SERVER_IDS,
  builtInMcpDisabledToolsSchema,
  mcpServerListSchema,
} from "./mcpServer";
import { confirmedRepositoryWorkSchema, launchRepositoriesSchema } from "./repositories";
import { goalControlActionSchema, questionAnswerItemPayloadSchema } from "./runtimeEvent";
import { turnClientContextSchema } from "./turnClientContext";
import { threadPullRequestLinkSchema } from "./threadPullRequest";

/** How thread status/attention is derived for terminal agents (supervisor → renderer). */
export const threadStatusSourceSchema = z.enum(["cli_hook", "terminal_parse", "server"]);
export type ThreadStatusSource = z.infer<typeof threadStatusSourceSchema>;

/**
 * Why the last turn ended unfinished without the user pressing Stop: the agent
 * failed (`error`), or the app or agent process restarted mid-turn (`restart`).
 * Host-owned; drives the composer's resume button and clears when a turn starts.
 */
export const threadTurnInterruptionSchema = z.enum(["error", "restart"]);
export type ThreadTurnInterruption = z.infer<typeof threadTurnInterruptionSchema>;

/**
 * Set when the inherited conversation was moved here from another host
 * (thread transfer v1). The fork source's `threadId` then names the
 * conversation on that other host, so it never resolves on this one. Additive:
 * older readers strip it and show the row as an ordinary fork.
 */
export const threadTransferLineageSchema = z.object({
  version: z.literal(1),
  transferId: z.string().min(1),
  sourceHostLabel: z.string().min(1),
  sourceHostId: z.string().min(1).optional(),
  /** The conversation's working directory on the source host, for path mapping. */
  sourceWorkingDirectory: z.string().min(1).optional(),
  /** The machine name of the host that saved the moved thread. */
  targetHostLabel: z.string().min(1).optional(),
  /** Set when the move also switched the thread to another provider. */
  fromAgentKind: z.string().min(1).optional(),
  transferredAt: z.string().min(1),
});
export type ThreadTransferLineage = z.infer<typeof threadTransferLineageSchema>;

export const threadForkSourceSchema = z.object({
  version: z.literal(1),
  threadId: z.string().min(1),
  title: z.string().min(1),
  throughItemId: z.string().min(1),
  inheritedTurnCount: z.number().int().positive(),
  contextStrategy: z.literal("transcript"),
  transfer: threadTransferLineageSchema.optional(),
});
export type ThreadForkSource = z.infer<typeof threadForkSourceSchema>;

export const threadSchema = z.object({
  id: z.string().min(1),
  /** Server-owned identity for a transient thread mirrored into a desktop client. */
  remoteServerId: z.string().min(1).optional(),
  remoteId: z.string().min(1).optional(),
  projectId: z.string().min(1),
  /**
   * Workspace the thread was created in. Only meaningful while `projectId` is
   * the Home project — threads in real projects scope through
   * `project.workspaceId` instead, so a stale tag here is inert. Absent
   * (legacy, headless, scheduled, remote-created) or dangling ⇒ the thread
   * stays visible in every workspace, mirroring `isProjectInWorkspace`'s
   * unfiled rule.
   */
  workspaceId: z.string().min(1).optional(),
  title: z.string().min(1),
  agentKind: agentKindSchema,
  /** Optional reference to a user-registered ACP instance (Phase 7). */
  agentInstanceId: agentInstanceIdSchema.optional(),
  /** Read-only host-owned committed projection; optional only for reads from older hosts. */
  additionalDirectories: workspaceDirectoryProjectionSchema.optional(),
  workspaceGrantRevision: workspaceGrantRevisionSchema.optional(),
  config: threadConfigSchema,
  status: threadStatusSchema,
  attention: threadAttentionSchema,
  canResumeWithConfig: z.boolean().default(false),
  sessionRef: sessionRefSchema.optional(),
  worktreePath: z.string().optional(),
  worktreeBranch: z.string().optional(),
  prNumber: z.number().optional(),
  /** All pull requests linked to this thread; omitted when empty. */
  pullRequests: z.array(threadPullRequestLinkSchema).optional(),
  groupId: z.string().optional(),
  groupName: z.string().optional(),
  archived: z.boolean().default(false),
  archivedAt: z.string().min(1).optional(),
  done: z.boolean().default(false),
  doneAt: z.string().min(1).optional(),
  starred: z.boolean().default(false),
  /** "terminal" → xterm-backed PTY (current default); "gui" → renderer-native chat. */
  presentationMode: threadPresentationModeSchema.optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  /** Start time of the currently live run window, if the thread is actively working. */
  activeTurnStartedAt: z.string().min(1).optional(),
  /** Start time of the most recently completed run window, if known. */
  lastTurnStartedAt: z.string().min(1).optional(),
  /** End time of the most recently completed run window, if known. */
  lastTurnEndedAt: z.string().min(1).optional(),
  /** Set by supervisor `thread-state`; not user-editable. */
  threadStatusSource: threadStatusSourceSchema.optional(),
  /** Latest error reason from the runtime, present when `status === "error"`. */
  errorMessage: z.string().optional(),
  /** Set while the last turn was cut off and can be resumed; absent from older hosts. */
  interruptedTurn: threadTurnInterruptionSchema.optional(),
  slashCommands: z.array(agentSlashCommandSchema).optional(),
  /** Live session inventory; null clears a retired inventory, absence supports older hosts. */
  sessionConfigOptions: sessionConfigOptionsSchema.nullable().optional(),
  /**
   * Id of the thread that created this thread as a child (e.g. via the
   * `poracode` MCP `create_thread` tool). Persisted so child threads render
   * grouped with their parent in the sidebar; absent for user-created threads.
   */
  parentThreadId: z.string().min(1).optional(),
  /** Independent snapshot lineage; source deletion never removes inherited history. */
  forkedFrom: threadForkSourceSchema.optional(),
});
export type Thread = z.infer<typeof threadSchema>;

export interface ThreadRuntimeSnapshot {
  threadId: string;
  /** Runtime owner; older hosts omit it. */
  agentKind?: string;
  status: z.infer<typeof threadStatusSchema>;
  attention: z.infer<typeof threadAttentionSchema>;
  config?: z.infer<typeof threadConfigSchema>;
  /** Effective launch-time config after plugin and global MCP policy is applied. */
  launchConfig?: z.infer<typeof threadConfigSchema>;
  /** Whether this live session launched with Poracode's read_thread tool available. */
  threadMentionToolsAvailable?: boolean;
  crossHostThreadReadsAvailable?: boolean;
  sessionRef?: z.infer<typeof sessionRefSchema>;
  canResumeWithConfig: boolean;
  errorMessage?: string;
  threadStatusSource?: ThreadStatusSource;
  slashCommands?: z.infer<typeof agentSlashCommandSchema>[];
  sessionConfigOptions?: SessionConfigOptions | null;
}

export interface TerminalShellSnapshot {
  terminalId: string;
  projectLocation: z.infer<typeof projectLocationSchema>;
  worktreePath?: string;
  outputLength: number;
}

export { MAX_TERMINAL_COLS };
export const MAX_TERMINAL_ROWS = 200;

/** A re-adoption boundary in the terminal's absolute UTF-16 cursor space. */
export const terminalGenerationBoundarySchema = z.object({
  fromCursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  generation: z.string().min(1),
  count: z.number().int().positive().max(256).optional(),
});
export type TerminalGenerationBoundary = z.infer<typeof terminalGenerationBoundarySchema>;
export const MAX_TERMINAL_GENERATION_BOUNDARIES = 256;

export function appendTerminalGenerationBoundary(
  previous: readonly TerminalGenerationBoundary[],
  boundary: TerminalGenerationBoundary,
): TerminalGenerationBoundary[] {
  const last = previous.at(-1);
  if (last?.fromCursor === boundary.fromCursor) {
    return [
      ...previous.slice(0, -1),
      { ...boundary, count: Math.min(256, (last.count ?? 1) + (boundary.count ?? 1)) },
    ];
  }
  return [...previous, boundary].slice(-MAX_TERMINAL_GENERATION_BOUNDARIES);
}

/**
 * Authoritative terminal transcript snapshot for remote cursor-sync watches.
 * Cursors are opaque JS-string-unit absolute offsets (`outputLength` space).
 * `generation` is the live/retained terminal instance id, or null for
 * persisted-thread fallback after the process is gone.
 *
 * **Null generation contract:** `generation: null` is snapshot/replace-only and
 * is never append-compatible (with a prior range or another null). Consumers
 * must reset/replace rather than invent a durable generation id.
 */
export interface TerminalSnapshot {
  generation: string | null;
  fromCursor: number;
  toCursor: number;
  data: string;
  processState: "running" | "exited";
  terminalSize: TerminalSize | null;
  /** Additive geometry for the retained transcript. Older snapshots omit it. */
  columnChanges?: TerminalColumnChange[];
  generationBoundaries?: TerminalGenerationBoundary[];
}

export const terminalSizeSchema = z.object({
  cols: z.number().int().min(MIN_TERMINAL_COLS).max(MAX_TERMINAL_COLS),
  rows: z.number().int().min(5).max(MAX_TERMINAL_ROWS),
});
export type TerminalSize = z.infer<typeof terminalSizeSchema>;

/** Fallback PTY geometry used when a terminal is launched before its surface has measured. */
export const DEFAULT_TERMINAL_SIZE: TerminalSize = { cols: 120, rows: 30 };

export const terminalSnapshotSchema = z.object({
  generation: z.string().nullable(),
  fromCursor: z.number().int().nonnegative(),
  toCursor: z.number().int().nonnegative(),
  data: z.string(),
  processState: z.enum(["running", "exited"]),
  terminalSize: terminalSizeSchema.nullable(),
  columnChanges: z
    .array(
      z.object({
        fromCursor: z.number().int().nonnegative(),
        columns: terminalSizeSchema.shape.cols.nullable(),
      }),
    )
    .max(MAX_TERMINAL_COLUMN_CHANGES)
    .optional(),
  generationBoundaries: z
    .array(terminalGenerationBoundarySchema)
    .max(MAX_TERMINAL_GENERATION_BOUNDARIES)
    .optional(),
});

export const promptSegmentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), content: z.string() }),
  z.object({ kind: z.literal("file"), path: z.string() }),
  z.object({ kind: z.literal("attachment"), path: z.string(), mimeType: z.string().optional() }),
  z.object({
    kind: z.literal("diff_comment"),
    path: z.string().min(1),
    lineNumber: z.number().int().positive(),
    side: z.enum(["old", "new"]),
    staged: z.boolean(),
    body: z.string().min(1),
  }),
  z.object({
    kind: z.literal("skill"),
    name: z.string().min(1),
    /**
     * Absolute path to the skill's SKILL.md. Absent for provider-native skills
     * the agent resolves by name (e.g. Claude's bundled skills reported through
     * the SDK), which have no on-disk file the app can read. Consumers must
     * treat a missing path as "nothing to read/inline/policy-match".
     */
    path: z.string().min(1).optional(),
    invocation: z.string().min(1),
    provider: z.string().min(1),
    scope: z.enum(["global", "project"]),
    pluginId: z.string().min(1).optional(),
    pluginName: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("mcp"), id: z.string().min(1), name: z.string().min(1) }),
  z.object({
    kind: z.literal("thread"),
    threadId: z.string().min(1),
    title: z.string(),
  }),
]);
// Selection metadata belongs to local drafts; the wire still carries ordinary text.
export const draftPromptSegmentSchema = z.union([
  z.object({ kind: z.literal("text"), content: z.string(), selection: z.literal(true) }),
  promptSegmentSchema,
]);
type WirePromptSegment = z.infer<typeof promptSegmentSchema>;
export type PromptSegment =
  | Exclude<WirePromptSegment, { kind: "text" }>
  | (Extract<WirePromptSegment, { kind: "text" }> & { selection?: true });

/**
 * How a handoff transfers the prior conversation to the incoming provider:
 *
 * - "thread-transcript": the new provider reads the stored rows itself — its
 *   own thread on a chat→chat switch, the source thread through a thread
 *   mention on a fork. Only chat sources qualify, because only they keep
 *   persisted rows.
 * - "context-file": the prior conversation travels with the prompt as a written
 *   context file (an extracted summary, or the stored transcript).
 *
 * Absent means "context-file": a client that predates this field always sends
 * its context with the prompt, so the supervisor must not assume otherwise.
 * See {@link resolveProviderHandoffStrategy} for the routing itself.
 */
export const providerHandoffContextStrategySchema = z.enum(["thread-transcript", "context-file"]);
export type ProviderHandoffContextStrategy = z.infer<typeof providerHandoffContextStrategySchema>;

/**
 * Set when a launch continues an existing thread under a different provider.
 * The supervisor records the switch as a `provider_handoff` divider ahead of
 * the prompt, reusing `handoffItemId` so a renderer's optimistic row dedupes
 * against it. `sessionRef` must be omitted alongside this — the new provider
 * has no session to resume.
 */
export const providerSwitchSchema = z.object({
  fromAgentKind: agentKindSchema,
  handoffItemId: z.string().min(1).optional(),
  /**
   * How the launching client transferred the prior conversation. Only
   * "thread-transcript" makes the supervisor attach the transcript-reading
   * instruction; anything else already carries its context in the prompt, and
   * adding the instruction on top would hand the provider two copies.
   */
  contextStrategy: providerHandoffContextStrategySchema.optional(),
  /**
   * Only set on the REVERT command the host sends after a failed switched
   * start: the status the durable row was restored to, which the renderer
   * mirror must apply after `applyProviderSwitch` (whose own status is always
   * "launching" — right for a live switch, wrong for a reverted one).
   */
  previousStatus: threadStatusSchema.optional(),
});
export type ProviderSwitch = z.infer<typeof providerSwitchSchema>;

export const startThreadPayloadSchema = z
  .object({
    threadId: z.string().min(1).optional(),
    projectLocation: projectLocationSchema,
    agentKind: agentKindSchema,
    agentInstanceId: agentInstanceIdSchema.optional(),
    config: threadConfigSchema,
    prompt: z.string().default(""),
    segments: z.array(promptSegmentSchema).optional(),
    initialSize: terminalSizeSchema,
    sessionRef: sessionRefSchema.optional(),
    presentationMode: threadPresentationModeSchema.optional(),
    /** Enabled custom MCP servers resolved by the renderer at launch time. */
    mcpServers: mcpServerListSchema.optional(),
    /** Built-in MCP ids hard-disabled when this launch snapshot was created. */
    disabledBuiltInMcpServerIds: z.array(z.enum(BUILT_IN_MCP_SERVER_IDS)).optional(),
    /** Supervisor-owned restrictions that must survive every restart of this thread. */
    invariantDisabledBuiltInMcpServerIds: z.array(z.enum(BUILT_IN_MCP_SERVER_IDS)).optional(),
    disabledBuiltInMcpTools: builtInMcpDisabledToolsSchema.optional(),
    /** The project's Agent Plugin switches, applied beneath `config.pluginOverrides`. */
    projectPluginOverrides: pluginOverridesSchema.optional(),
    /**
     * Renderer-allocated id for the user_message item the chat pane has already
     * painted optimistically. The supervisor reuses this id when emitting its
     * own canonical user_message events, so the renderer's per-id dedupe drops
     * the duplicate. Only set for GUI threads with a fresh prompt.
     */
    userMessageItemId: z.string().min(1).optional(),
    /** Optional display metadata; older hosts/clients retain the ordinary prompt. */
    questionAnswer: questionAnswerItemPayloadSchema.optional(),
    /**
     * The prompt was sent on the user's behalf; the painted user_message carries
     * `automatic: true`. Optional and additive: an older host ignores it and
     * shows the prompt.
     */
    automaticPrompt: z.boolean().optional(),
    /**
     * Set when this launch continues an existing thread under a different
     * provider. See {@link providerSwitchSchema}.
     */
    providerSwitch: providerSwitchSchema.optional(),
    /**
     * The model that answered this thread's previous turn, when the client
     * can still tell from its stored items (the latest `model_switch`
     * divider, else the model recorded on the latest user message). The
     * supervisor seeds its per-session baseline with it so a switch made
     * while the thread was stopped still records a `model_switch` divider
     * ahead of this launch's prompt. Optional and additive: older hosts
     * strip it, and a launch that omits it simply starts a fresh baseline.
     */
    previousTurnModel: z.string().min(1).optional(),
    /**
     * Renderer-allocated id for the `model_switch` divider the chat pane has
     * already painted optimistically ahead of this launch's prompt. The
     * supervisor reuses it for its own divider so per-id dedupe keeps the
     * painted position. Only set alongside `previousTurnModel` when it
     * differs from `config.model`.
     */
    modelSwitchItemId: z.string().min(1).optional(),
    /**
     * Set when the launch reads its context from a thread mention in its own
     * prompt — a forked chat thread (see `buildForkMentionLaunchInput`). If the
     * session cannot resolve `read_thread`, no mention is readable, so the
     * supervisor drops them all and starts with a transcript-unavailable note
     * instead of failing the launch. Launches without this marker — a mention
     * the user typed themselves — still fail loudly.
     */
    mentionHandoff: z.literal(true).optional(),
    /** Host-owned frozen history for a new conversation; never a visible user row. */
    initialInstructions: z.string().min(1).optional(),
    /** Per-turn client context for the initial prompt. See {@link turnClientContextSchema}. */
    clientContext: turnClientContextSchema.optional(),
  })
  .superRefine((payload, ctx) => {
    if (!payload.providerSwitch) return;
    if (payload.sessionRef) {
      ctx.addIssue({
        code: "custom",
        path: ["sessionRef"],
        message: "A provider switch cannot resume the previous provider's session.",
      });
    }
    if (payload.presentationMode !== "gui") {
      ctx.addIssue({
        code: "custom",
        path: ["presentationMode"],
        message: "An in-place provider switch requires GUI presentation.",
      });
    }
  });
export type StartThreadPayload = z.infer<typeof startThreadPayloadSchema>;

export const startThreadResultSchema = z.object({
  threadId: z.string().min(1),
});
export type StartThreadResult = z.infer<typeof startThreadResultSchema>;

/**
 * A submission needs typed text or an attachment: a screenshot sent on its own
 * arrives with an empty prompt and the attachment in `segments`. Applied as a
 * refinement so the payload's `prompt` stays a plain string for callers.
 */
export const sendableInput = {
  message: "prompt or an attachment is required",
  path: ["prompt"],
};
export function hasSendableInput(input: {
  prompt: string;
  segments?: readonly z.infer<typeof promptSegmentSchema>[] | undefined;
}): boolean {
  return (
    input.prompt.length > 0 ||
    (input.segments?.some((segment) => segment.kind === "attachment") ?? false)
  );
}

export const sendThreadInputPortableSchema = z.object({
  threadId: z.string().min(1),
  prompt: z.string(),
  segments: z.array(promptSegmentSchema).optional(),
  config: threadConfigSchema,
  /** See {@link startThreadPayloadSchema.userMessageItemId}. */
  userMessageItemId: z.string().min(1).optional(),
  /** See {@link startThreadPayloadSchema.modelSwitchItemId}. */
  modelSwitchItemId: z.string().min(1).optional(),
  /** See {@link startThreadPayloadSchema.questionAnswer}. */
  questionAnswer: questionAnswerItemPayloadSchema.optional(),
  /** See {@link startThreadPayloadSchema.automaticPrompt}. */
  automaticPrompt: z.boolean().optional(),
  /** Per-turn client context. See {@link turnClientContextSchema}. */
  clientContext: turnClientContextSchema.optional(),
});
export const sendThreadInputPayloadSchema = sendThreadInputPortableSchema.refine(
  hasSendableInput,
  sendableInput,
);
export type SendThreadInputPayload = z.infer<typeof sendThreadInputPayloadSchema>;

export const interruptThreadPayloadSchema = z.object({
  threadId: z.string().min(1),
});
export type InterruptThreadPayload = z.infer<typeof interruptThreadPayloadSchema>;

export const MAX_GOAL_OBJECTIVE_LENGTH = 4000;

const goalObjectiveSchema = z.string().trim().min(1).max(MAX_GOAL_OBJECTIVE_LENGTH);

export const threadGoalControlSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("edit"), objective: goalObjectiveSchema }),
  z.object({ action: goalControlActionSchema.exclude(["edit"]) }),
]);
export type ThreadGoalControl = z.infer<typeof threadGoalControlSchema>;

export const controlThreadGoalPayloadSchema = threadGoalControlSchema.and(
  z.object({ threadId: z.string().min(1) }),
);
export type ControlThreadGoalPayload = z.infer<typeof controlThreadGoalPayloadSchema>;

export const rollbackThreadConversationPayloadSchema = z.object({
  threadId: z.string().min(1),
  numTurns: z.number().int().min(0),
  config: threadConfigSchema.optional(),
});
export type RollbackThreadConversationPayload = z.infer<
  typeof rollbackThreadConversationPayloadSchema
>;

/**
 * WS2 stage 3: an absolute provider revert target. Shared/IPC/DB layers treat
 * the anchor as opaque — `data` is provider-specific JSON that only the
 * provider's own session code inspects, and `version` bumps when that payload
 * semantics change. Anchors are durable: the backend journals one before any
 * restore side effect and re-restores from the stored anchor on resume.
 */
export const providerRevertAnchorSchema = z.object({
  version: z.literal(1),
  data: z.unknown(),
});
export type ProviderRevertAnchor = z.infer<typeof providerRevertAnchorSchema>;

export const createRevertAnchorPayloadSchema = z.object({
  threadId: z.string().min(1),
  numTurns: z.number().int().min(1),
  config: threadConfigSchema.optional(),
});
export type CreateRevertAnchorPayload = z.infer<typeof createRevertAnchorPayloadSchema>;

export const createRevertAnchorResultSchema = z.object({ anchor: providerRevertAnchorSchema });
export type CreateRevertAnchorResult = z.infer<typeof createRevertAnchorResultSchema>;

export const restoreToRevertAnchorPayloadSchema = z.object({
  threadId: z.string().min(1),
  anchor: providerRevertAnchorSchema,
  config: threadConfigSchema.optional(),
});
export type RestoreToRevertAnchorPayload = z.infer<typeof restoreToRevertAnchorPayloadSchema>;

export const checkpointRevertProviderPhaseSchema = z.enum([
  "pending",
  "completed",
  "failed",
  "ambiguous",
  "skipped_no_turns",
  "skipped_missing_checkpoint",
]);
export const checkpointRevertFilesPhaseSchema = z.enum([
  "pending",
  "completed",
  "failed",
  "skipped_no_location",
  "skipped_missing_checkpoint",
]);
export const checkpointRevertTruncatePhaseSchema = z.enum(["pending", "completed", "noop"]);
export const checkpointRevertOutcomeSchema = z.enum([
  "completed",
  "completed_local_only",
  "ambiguous",
  "failed",
  "noop",
]);

/** Command-id prefix the remote transport prepends to the compound revert
 * operation key (see `RemoteClient.checkpointRevert`). */
export const CHECKPOINT_REVERT_COMMAND_ID_PREFIX = "checkpoint-revert:";
/**
 * The remote router (`remoteCommandId` in src/main/remote/server/httpRouter.ts)
 * admits at most 128 characters for the whole command-id header, and the
 * compound revert travels as `<prefix><operationKey>`. Budgeting the key as
 * gate minus prefix keeps this schema and the router gate from ever
 * disagreeing: a key that passes here can never be rejected for header length.
 */
export const CHECKPOINT_REVERT_OPERATION_KEY_MAX_LENGTH =
  128 - CHECKPOINT_REVERT_COMMAND_ID_PREFIX.length;

export const checkpointRevertPayloadSchema = z.object({
  threadId: z.string().min(1),
  checkpointItemId: z.string().min(1),
  /** Client-generated idempotency key; retries of the same logical revert
   * replay the journaled outcome instead of re-executing phases. */
  operationKey: z
    .string()
    .min(8)
    .max(CHECKPOINT_REVERT_OPERATION_KEY_MAX_LENGTH)
    .regex(/^[A-Za-z0-9._:-]+$/u),
});
export type CheckpointRevertPayload = z.infer<typeof checkpointRevertPayloadSchema>;

/** Result of the backend-owned compound checkpoint revert (wire shape). */
export const checkpointRevertResultSchema = z.object({
  outcome: checkpointRevertOutcomeSchema,
  replayed: z.boolean(),
  numTurns: z.number().int(),
  providerPhase: checkpointRevertProviderPhaseSchema,
  filesPhase: checkpointRevertFilesPhaseSchema,
  truncatePhase: checkpointRevertTruncatePhaseSchema,
  removedCompletedTurnAnchors: z.array(z.string()),
});
export type CheckpointRevertResult = z.infer<typeof checkpointRevertResultSchema>;

export const setPendingSteerPortableSchema = z.object({
  threadId: z.string().min(1),
  prompt: z.string(),
  segments: z.array(promptSegmentSchema).optional(),
  config: threadConfigSchema,
  /**
   * Per-turn client context, retained with the staged steer or queued
   * follow-up it was submitted with. See {@link turnClientContextSchema}.
   */
  clientContext: turnClientContextSchema.optional(),
});
export const setPendingSteerPayloadSchema = setPendingSteerPortableSchema.refine(
  hasSendableInput,
  sendableInput,
);
export type SetPendingSteerPayload = z.infer<typeof setPendingSteerPayloadSchema>;

export const clearPendingSteerPayloadSchema = z.object({
  threadId: z.string().min(1),
});
export type ClearPendingSteerPayload = z.infer<typeof clearPendingSteerPayloadSchema>;

export const removeQueuedThreadFollowUpPayloadSchema = z.object({
  threadId: z.string().min(1),
  id: z.string().min(1),
});
export type RemoveQueuedThreadFollowUpPayload = z.infer<
  typeof removeQueuedThreadFollowUpPayloadSchema
>;

/** Move one pending item before another, or to the tail (null). IDs prevent stale clients from replacing the FIFO. */
export const reorderQueuedThreadFollowUpPayloadSchema =
  removeQueuedThreadFollowUpPayloadSchema.extend({
    beforeId: z.string().min(1).nullable(),
  });
export type ReorderQueuedThreadFollowUpPayload = z.infer<
  typeof reorderQueuedThreadFollowUpPayloadSchema
>;

export const editQueuedThreadFollowUpPortableSchema =
  removeQueuedThreadFollowUpPayloadSchema.extend({
    /** Optional concurrency token; older clients can still edit without one. */
    expectedStagedAt: z.number().finite().optional(),
    prompt: z.string(),
    segments: z.array(promptSegmentSchema).optional(),
  });
export const editQueuedThreadFollowUpPayloadSchema = editQueuedThreadFollowUpPortableSchema.refine(
  hasSendableInput,
  sendableInput,
);
export type EditQueuedThreadFollowUpPayload = z.infer<typeof editQueuedThreadFollowUpPayloadSchema>;

export const resumeThreadFollowUpsPayloadSchema = z.object({
  threadId: z.string().min(1),
});
export type ResumeThreadFollowUpsPayload = z.infer<typeof resumeThreadFollowUpsPayloadSchema>;

export const getThreadFollowUpQueuePayloadSchema = z.object({
  threadId: z.string().min(1),
});
export type GetThreadFollowUpQueuePayload = z.infer<typeof getThreadFollowUpQueuePayloadSchema>;

/**
 * Renderer-visible representation of the single staged steer message that
 * sits in the supervisor between user submit-while-working and the agent
 * acknowledging the cancel. `null` (in IPC) clears the slot.
 */
export interface PendingSteerState {
  /** Stable id allocated by the supervisor at stage time. */
  id: string;
  /** Plaintext preview shown in the composer strip. */
  prompt: string;
  /** Optional structured segments (attachments, files, mentions). */
  segments?: PromptSegment[] | undefined;
  /** Wall-clock timestamp the slot was staged or last edited. */
  stagedAt: number;
}

/** Wire-safe representation of one staged follow-up in a structured thread. */
export const pendingSteerStateSchema = z.object({
  id: z.string().min(1),
  prompt: z.string(),
  segments: z.array(promptSegmentSchema).optional(),
  stagedAt: z.number().int().nonnegative(),
});

/** Ordered follow-up work retained by the supervisor for a GUI thread. */
export const threadFollowUpQueueStateSchema = z.object({
  items: z.array(pendingSteerStateSchema),
  paused: z.boolean(),
});
export interface ThreadFollowUpQueueState {
  items: PendingSteerState[];
  paused: boolean;
}

export const forkThreadCommandSchema = z.object({
  kind: z.literal("fork"),
  threadId: z.string().min(1),
  sourceThreadId: z.string().min(1),
  throughItemId: z.string().min(1).optional(),
  title: z.string().min(1),
});

// The host runs cleanup and removes the registered worktree and its threads.
export const deleteWorktreeGroupCommandSchema = z.object({
  kind: z.literal("delete-worktree-group"),
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  worktreePath: z.string().min(1),
  threadIds: z.array(z.string().min(1)).min(1),
  confirmedRepositoryWork: confirmedRepositoryWorkSchema.optional(),
});

// Bulk archive or delete of multiple threads on the owning host in one request.
// Gate on capabilities.bulkThreadRemoval v1; older hosts reject the kind.
export const removeThreadsCommandSchema = z.object({
  kind: z.literal("remove-threads"),
  threadId: z.string().min(1),
  threadIds: z.array(z.string().min(1)).min(1),
  action: z.enum(["archive", "delete"]),
  removeOwnedWorktrees: z.boolean().optional(),
  confirmedRepositoryWork: confirmedRepositoryWorkSchema.optional(),
});

export function isThreadRemovalCommandKind(kind: unknown): boolean {
  return (
    kind === "archive" ||
    kind === "delete" ||
    kind === "delete-worktree-group" ||
    kind === "remove-threads"
  );
}

/** Host thread commands shared by the interactive clients and app controls. */
export const reorderProjectThreadsCommandSchema = z.object({
  kind: z.literal("reorder"),
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  threadIds: z.array(z.string().min(1)).min(1),
  targetThreadId: z.string().min(1),
  placement: catalogReorderPlacementSchema,
});

export const reorderFlatThreadCommandSchema = z.object({
  kind: z.literal("reorder-flat"),
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  targetThreadId: z.string().min(1),
  placement: catalogReorderPlacementSchema,
});

/** Host command for replaying a CLI transcript into a resumable Chat thread. */
export const importSessionThreadCommandSchema = z.object({
  kind: z.literal("import-session"),
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  agentKind: z.string().min(1),
  model: z.string().min(1),
  title: z.string().min(1),
  path: z.string().min(1),
  providerSessionId: z.string().min(1),
});

export type ImportSessionThreadCommand = z.infer<typeof importSessionThreadCommandSchema>;

export const remoteThreadCommandSchema = z.discriminatedUnion("kind", [
  forkThreadCommandSchema,
  /**
   * Import one of the host's CLI transcripts into a new thread: the host saves
   * a resumable row and replays the transcript into it, or saves nothing.
   * Gate on capabilities.sessionImport v1; older hosts reject the kind.
   */
  importSessionThreadCommandSchema,
  /**
   * Host lifecycle preflight for a freshly-created worktree. The host primes
   * git watches and runs the project setup script before launching the thread.
   * The desktop renderer only mirrors UI state; it must not run setup again.
   */
  z.object({
    kind: z.literal("prepare-worktree"),
    threadId: z.string().min(1),
    projectId: z.string().min(1),
    worktreePath: z.string().min(1),
  }),
  z.object({
    kind: z.literal("start"),
    threadId: z.string().min(1),
    projectId: z.string().min(1),
    agentKind: agentKindSchema,
    agentInstanceId: agentInstanceIdSchema.optional(),
    config: threadConfigSchema,
    prompt: z.string(),
    /**
     * Explicit thread title (e.g. an orchestrator-provided ticket key). When
     * present the renderer uses it verbatim and skips AI title generation;
     * otherwise the title is derived from the prompt.
     */
    title: z.string().min(1).optional(),
    segments: z.array(promptSegmentSchema).optional(),
    presentationMode: threadPresentationModeSchema.optional(),
    userMessageItemId: z.string().min(1).optional(),
    /** See {@link startThreadPayloadSchema.automaticPrompt}. */
    automaticPrompt: z.boolean().optional(),
    worktreePath: z.string().min(1).optional(),
    worktreeBranch: z.string().optional(),
    prNumber: z.number().int().min(1).optional(),
    isNewWorktree: z.boolean().optional(),
    /**
     * The host makes the thread's folder with these repositories and runs their
     * setup scripts. Cannot be combined with `worktreePath`.
     */
    repositories: launchRepositoriesSchema.optional(),
    /**
     * Workspace the new thread belongs to (Home threads carry the workspace
     * they were created in; real projects scope through the project row).
     * New in `capabilities.threadLaunchMetadata` v1: an older host strips the
     * unknown key and answers success, so a client must not send it unless the
     * capability is advertised.
     */
    workspaceId: z.string().min(1).optional(),
    /**
     * Exact PTY geometry for the launch (initial terminal dimensions). New in
     * `capabilities.threadLaunchMetadata` v1, same gate as `workspaceId`: an
     * older host ignores it and launches at the host default.
     */
    initialSize: terminalSizeSchema.optional(),
    /**
     * Per-turn client context for the initial prompt (see
     * {@link turnClientContextSchema}). Forwarded to the supervisor launch
     * only; never persisted on the row or used for the derived title.
     */
    clientContext: turnClientContextSchema.optional(),
    /**
     * Desktop-renderer hint. Remote clients send `start` to the HTTP server;
     * the server creates metadata and launches the supervisor directly, then
     * forwards the command with this set to false so the renderer mirrors the
     * row without launching the same session again.
     */
    launchRuntime: z.boolean().optional(),
    /**
     * Desktop-renderer hint. `false` mirrors the thread row without switching
     * the active view to it — used by orchestrator-created child threads so a
     * fan-out of `create_thread` calls doesn't steal the user's focus.
     * Omitted/`true` keeps the existing focus-switch behavior.
     */
    focus: z.boolean().optional(),
    /**
     * Id of the orchestrator thread that created this thread (see
     * {@link threadSchema}'s `parentThreadId`).
     */
    parentThreadId: z.string().min(1).optional(),
    /**
     * Sidebar group the new thread belongs to (orchestrator children join a
     * group shared with their parent so families render together).
     */
    groupId: z.string().min(1).optional(),
    groupName: z.string().min(1).optional(),
    /**
     * Set when this start continues an existing thread under a different
     * provider (a remote "Continue in..." switch). The server retargets the
     * durable row and forwards the command so the desktop renderer's store
     * follows; see {@link providerSwitchSchema}.
     */
    providerSwitch: providerSwitchSchema.optional(),
  }),
  // Assigns an existing thread to a sidebar group, or removes it from one.
  // Used to pull an orchestrator parent into the group its children are
  // created in, and to undo that grouping. Omit groupId/groupName to ungroup;
  // the host commits group membership before mirroring it to the renderer.
  z.object({
    kind: z.literal("set-group"),
    threadId: z.string().min(1),
    groupId: z.string().min(1).optional(),
    groupName: z.string().min(1).optional(),
  }),
  // Removes an existing sidebar-group assignment. The host also dissolves a
  // one-thread remainder so snapshots preserve the renderer's group invariant.
  z.object({
    kind: z.literal("clear-group"),
    threadId: z.string().min(1),
  }),
  z.object({ kind: z.literal("rename"), threadId: z.string().min(1), title: z.string().min(1) }),
  z.object({ kind: z.literal("acknowledge"), threadId: z.string().min(1) }),
  z.object({ kind: z.literal("set-done"), threadId: z.string().min(1), done: z.boolean() }),
  z.object({
    kind: z.literal("set-starred"),
    threadId: z.string().min(1),
    starred: z.boolean(),
  }),
  // Tags a remotely-started thread with its worktree so it groups under that
  // worktree. The supervisor launches in the dir (via projectLocation) but
  // never records this metadata; the desktop renderer owns the sidebar row.
  // Setup for a new worktree is applied on the host via `prepare-worktree`.
  z.object({
    kind: z.literal("set-worktree"),
    threadId: z.string().min(1),
    worktreePath: z.string().min(1),
    worktreeBranch: z.string().optional(),
    isNewWorktree: z.boolean().optional(),
  }),
  deleteWorktreeGroupCommandSchema,
  removeThreadsCommandSchema,
  z.object({ kind: z.literal("archive"), threadId: z.string().min(1) }),
  z.object({ kind: z.literal("unarchive"), threadId: z.string().min(1) }),
  z.object({ kind: z.literal("delete"), threadId: z.string().min(1) }),
  // ── Narrow catalog mutations (capabilities.catalogMutations v1) ──────
  // Host-authoritative relative move of a contiguous block (one thread = a
  // one-entry block) within its project. The host applies the move over its
  // own complete `(sort_order, id)` order, so every thread the caller did not
  // name keeps its relative order. The path id is the block's first entry and
  // must equal `threadIds[0]`; the host refuses a mismatch before any effect.
  reorderProjectThreadsCommandSchema,
  // Flat Manual order over the host's complete thread catalog, without
  // changing project membership. Separate from project-only `reorder` so an
  // older host rejects the unknown kind instead of stripping an optional
  // scope and reporting success for a different move. Gate on
  // capabilities.flatThreadReorder v1; the source must still match projectId.
  reorderFlatThreadCommandSchema,
  // Single-column nullable workspace assignment (`null` clears). The host
  // writes only `workspace_id`; status, session, sort order, group, and config
  // are untouched.
  z.object({
    kind: z.literal("set-workspace"),
    threadId: z.string().min(1),
    workspaceId: z.string().min(1).nullable(),
  }),
  /** Save a new thread before workspace preparation, without starting an agent. */
  threadSchema
    .pick({
      projectId: true,
      workspaceId: true,
      title: true,
      agentKind: true,
      agentInstanceId: true,
      config: true,
      presentationMode: true,
      worktreePath: true,
      worktreeBranch: true,
      groupId: true,
      groupName: true,
      prNumber: true,
      parentThreadId: true,
    })
    .extend({ kind: z.literal("create"), threadId: z.string().min(1) }),
  z.object({
    kind: z.literal("link-pull-request"),
    threadId: z.string().min(1),
    link: threadPullRequestLinkSchema,
    force: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("unlink-pull-request"),
    threadId: z.string().min(1),
    projectId: z.string().min(1),
    repository: z.string().min(1),
    prNumber: z.number().int().positive(),
  }),
]);
export type RemoteThreadCommand = z.infer<typeof remoteThreadCommandSchema>;

export const writeTerminalPayloadSchema = z.object({
  threadId: z.string().min(1),
  data: z.string().min(1),
});
export type WriteTerminalPayload = z.infer<typeof writeTerminalPayloadSchema>;

/**
 * Type text into a terminal-native thread's PTY input line WITHOUT submitting
 * it (no trailing carriage return). Used to route a browser element-picker
 * selection straight into a CLI agent's input so the user can review/extend it
 * before pressing Enter. `segments` is formatted through the adapter (so image
 * attachments become `@path` references and WSL paths are rewritten) and then
 * collapsed to a single line to avoid an accidental newline submit.
 */
export const stageThreadInputPayloadSchema = z.object({
  threadId: z.string().min(1),
  prompt: z.string(),
  segments: z.array(promptSegmentSchema).optional(),
});
export type StageThreadInputPayload = z.infer<typeof stageThreadInputPayloadSchema>;

export const resizeTerminalPayloadSchema = terminalSizeSchema.extend({
  threadId: z.string().min(1),
});
export type ResizeTerminalPayload = z.infer<typeof resizeTerminalPayloadSchema>;

export const closeThreadPayloadSchema = z.object({
  threadId: z.string().min(1),
});
export type CloseThreadPayload = z.infer<typeof closeThreadPayloadSchema>;

/**
 * Result of the confirmed-retirement close: `confirmed` is true only when the
 * thread's live runtime is verifiably gone (every owned process effect of a
 * PTY/structured session observed retired), or when there was no live runtime
 * to retire. Destructive callers (host housekeeping) must not delete a row
 * whose retirement is unconfirmed — an unconfirmed kill may still be alive.
 */
export const closeThreadConfirmedResultSchema = z.object({
  confirmed: z.boolean(),
});
export type CloseThreadConfirmedResult = z.infer<typeof closeThreadConfirmedResultSchema>;

export const threadServerRequestIdSchema = z.union([z.string().min(1), z.number()]);
export type ThreadServerRequestId = z.infer<typeof threadServerRequestIdSchema>;

export const resolveThreadServerRequestPayloadSchema = z.object({
  threadId: z.string().min(1),
  requestId: threadServerRequestIdSchema,
  method: z.string().min(1),
  response: z.unknown(),
});
export type ResolveThreadServerRequestPayload = z.infer<
  typeof resolveThreadServerRequestPayloadSchema
>;

export const startShellPayloadSchema = z.object({
  shellId: z.string().min(1),
  projectLocation: projectLocationSchema,
  worktreePath: z.string().min(1).optional(),
  initialSize: terminalSizeSchema.optional(),
  /**
   * Start the shell in the user's home directory instead of the project path.
   * Used by one-shot installers that shouldn't run inside a (possibly
   * ephemeral) worktree.
   */
  startInHome: z.boolean().optional(),
  /**
   * Native Windows shells default to the user's interactive preference.
   * Login/install overlays emit PowerShell, so they request a PowerShell host
   * even when the preferred interactive shell is cmd.
   */
  windowsShellRuntime: z.enum(["preferred", "powershell"]).optional(),
});
export type StartShellPayload = z.infer<typeof startShellPayloadSchema>;
