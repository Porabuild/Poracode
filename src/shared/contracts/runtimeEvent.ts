import { z } from "zod";
import { usageMoneySchema, usageTokenCategoriesSchema } from "./costHistory";

/**
 * Canonical chat-runtime events.
 *
 * The renderer's chat UI consumes only these — never provider-native messages.
 * Each provider's adapter is responsible for translating its native protocol
 * into this vocabulary (`acp/canonicalMapping.ts`, `codex/canonicalMapping.ts`).
 *
 * A discriminated `type` union with `itemId`-addressed updates so streaming
 * deltas append to a known item rather than re-emitting the whole message.
 */

export const canonicalItemTypeSchema = z.enum([
  "user_message",
  "assistant_message",
  "reasoning",
  "plan",
  "goal",
  "command_execution",
  "file_change",
  "tool_call",
  "mcp_tool_call",
  "image_view",
  "dynamic_tool_call",
  "web_search",
  "question_answer",
  "provider_handoff",
  "model_switch",
  "error",
]);
export type CanonicalItemType = z.infer<typeof canonicalItemTypeSchema>;

export const canonicalRequestTypeSchema = z.enum([
  "command_execution_approval",
  "file_read_approval",
  "file_change_approval",
  "apply_patch_approval",
  "tool_call_approval",
  "tool_user_input",
  "auth_refresh",
]);
export type CanonicalRequestType = z.infer<typeof canonicalRequestTypeSchema>;

/**
 * Runtime item type used to persist an open agent request (approval/question)
 * alongside the transcript. Requests are ephemeral runtime state and never
 * render as a chat row, but persisting the open one lets a remote client
 * recover the pending prompt from a thread snapshot after it missed the live
 * `request.opened` broadcast. The type deliberately contains "request" so the
 * snapshot recovery path (`requestsFromRuntimeItems`) recognizes it.
 */
export const RUNTIME_REQUEST_ITEM_TYPE = "pending_request";

export const runtimeContentStreamKindSchema = z.enum([
  "assistant_text",
  "reasoning_text",
  "plan_text",
  "command_output",
  "file_change_output",
]);
export type RuntimeContentStreamKind = z.infer<typeof runtimeContentStreamKindSchema>;

export const canonicalContentBlockSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string() }),
  z.object({
    kind: z.literal("skill"),
    name: z.string(),
    invocation: z.string(),
    pluginId: z.string().min(1).optional(),
    pluginName: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("mcp"), name: z.string() }),
  z.object({
    kind: z.literal("thread"),
    threadId: z.string().min(1),
    title: z.string(),
  }),
  z.object({
    kind: z.literal("diff_comment"),
    path: z.string(),
    lineNumber: z.number().int().positive(),
    side: z.enum(["old", "new"]),
    staged: z.boolean(),
    body: z.string(),
  }),
  z.object({
    kind: z.literal("image"),
    mimeType: z.string(),
    dataUrl: z.string(),
    path: z.string().optional(),
    name: z.string().optional(),
    source: z.enum(["attachment", "mention"]).optional(),
  }),
  z.object({
    kind: z.literal("file"),
    path: z.string(),
    name: z.string().optional(),
    mimeType: z.string().optional(),
    source: z.enum(["attachment", "mention"]).optional(),
  }),
]);
export type CanonicalContentBlock = z.infer<typeof canonicalContentBlockSchema>;

// ── Per-item payload shapes ──────────────────────────────────────────

export const messageReplyFormSchema = z.object({
  questions: z
    .array(
      z.object({
        id: z.string(),
        question: z.string(),
        options: z.array(z.object({ optionId: z.string(), label: z.string() })).nullable(),
      }),
    )
    .min(1),
});
export type MessageReplyForm = z.infer<typeof messageReplyFormSchema>;

/**
 * Provider-agnostic record of a user's reply to a structured user-input request
 * (e.g. Claude's `AskUserQuestion`, Codex's user_input, ACP elicitation forms).
 * Renders as a compact inline module showing each question, the chosen options
 * with their descriptions, and any custom freeform answer the user typed.
 */
export const questionAnswerSelectionSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
});
export type QuestionAnswerSelection = z.infer<typeof questionAnswerSelectionSchema>;

export const questionAnswerEntrySchema = z.object({
  header: z.string(),
  question: z.string(),
  selected: z.array(questionAnswerSelectionSchema),
  customAnswer: z.string().optional(),
});
export type QuestionAnswerEntry = z.infer<typeof questionAnswerEntrySchema>;

export const questionAnswerItemPayloadSchema = z.object({
  /**
   * Canonical assistant-message id for an async reply. Optional and additive:
   * existing answers remain valid; older readers retain the ordinary prompt.
   * No storage or wire version bump is needed.
   */
  sourceItemId: z.string().min(1).optional(),
  questions: z.array(questionAnswerEntrySchema),
});
export type QuestionAnswerItemPayload = z.infer<typeof questionAnswerItemPayloadSchema>;

export const messageItemPayloadSchema = z.object({
  content: z.array(canonicalContentBlockSchema),
  /**
   * Self-contained reply-form answers survive history paging. Optional and
   * additive: previous messages remain valid, and older clients show content.
   * No storage or wire version bump is needed.
   */
  questionAnswer: questionAnswerItemPayloadSchema.optional(),
  /**
   * Non-blocking questions answered through ordinary thread input. Additive:
   * old persisted messages omit this field; older clients retain the text
   * fallback in content. No storage or wire version bump is needed.
   */
  replyForm: messageReplyFormSchema.optional(),
  // Marks `content` as the display source of truth for a completed message,
  // overriding any accumulated `assistant_text` stream — set only by provider
  // mappers whose final payload can legitimately differ from what streamed
  // (a final-display hook may rewrite the snapshot, including to empty text
  // that suppresses output). Versioning: optional on purpose —
  // items persisted before this field existed and stream-first providers have
  // no flag, and every reader falls back to the stream for them, which is the
  // pre-flag behaviour. Old data stays valid, so no version bump or migration.
  displayAuthoritative: z.boolean().optional(),
  /**
   * This message belongs to an independent conversation stream, not an agent
   * execution turn (for example a live audio transcript). Receiving it must
   * not reopen a settled turn or start its work timer. Optional so persisted
   * messages from older apps retain the normal turn-activity behavior.
   */
  turnIndependent: z.boolean().optional(),
  /**
   * The thread-config model selection this `user_message` was submitted
   * with, recorded by the supervisor when it paints the message. It is the
   * durable per-turn model record a later launch reads to tell whether the
   * answering model changed (see `model_switch`). Optional and additive:
   * messages persisted before this field existed, provider-imported history,
   * and assistant messages have no value, and older readers strip it. No
   * storage or wire version bump is needed for this field alone.
   */
  model: z.string().min(1).optional(),
  /**
   * Set on a user_message the app sent on the user's behalf because they typed
   * nothing (a provider handoff, or the resume after a machine move). It still
   * reaches the agent; clients do not show it as a chat bubble, in prompt
   * history, or as the sticky prompt. Optional and additive: older clients show
   * the text as before, so no storage or wire version bump.
   */
  automatic: z.boolean().optional(),
});
export type MessageItemPayload = z.infer<typeof messageItemPayloadSchema>;

export const reasoningItemPayloadSchema = z.object({
  summary: z.string().optional(),
  durationMs: z.number().int().optional(),
});
export type ReasoningItemPayload = z.infer<typeof reasoningItemPayloadSchema>;

export const toolCallStatusSchema = z.enum(["running", "success", "error"]);

export const planStepStatusSchema = z.enum(["pending", "in_progress", "completed"]);
export const planItemPayloadSchema = z.object({
  steps: z.array(
    z.object({
      step: z.string(),
      status: planStepStatusSchema,
    }),
  ),
});
export type PlanItemPayload = z.infer<typeof planItemPayloadSchema>;

export const goalStatusSchema = z.enum([
  "active",
  "paused",
  "budget_limited",
  "complete",
  "failed",
  "cancelled",
]);
export type GoalStatus = z.infer<typeof goalStatusSchema>;

export const goalControlActionSchema = z.enum(["edit", "pause", "resume", "clear"]);
export type GoalControlAction = z.infer<typeof goalControlActionSchema>;

export const goalItemPayloadSchema = z.object({
  action: z.enum(["set", "updated", "cleared", "viewed"]).optional(),
  objective: z.string().optional(),
  status: goalStatusSchema.optional(),
  availableActions: z.array(goalControlActionSchema).optional(),
  tokenBudget: z.number().int().nonnegative().nullable().optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
  timeUsedSeconds: z.number().nonnegative().optional(),
  /** Number of completed goal evaluations that reported "not yet met". */
  iterations: z.number().int().nonnegative().optional(),
  /** The goal evaluator's most recent reason for its met / not-met verdict. */
  lastReason: z.string().optional(),
  providerThreadId: z.string().optional(),
  updatedAt: z.number().optional(),
});
export type GoalItemPayload = z.infer<typeof goalItemPayloadSchema>;

/**
 * Provider-classified part of a shell command. `kind` is an open string
 * ("read" | "list" | "search"); readers skip kinds they don't know. Older
 * readers strip unknown keys, so no version bump is needed.
 */
export const commandActionSchema = z.object({
  kind: z.string(),
  path: z.string().optional(),
  name: z.string().optional(),
  query: z.string().optional(),
});
export type CommandAction = z.infer<typeof commandActionSchema>;

export const commandExecutionPayloadSchema = z.object({
  command: z.string(),
  cwd: z.string().optional(),
  exitCode: z.number().int().optional(),
  durationMs: z.number().int().optional(),
  status: toolCallStatusSchema.optional(),
  errorMessage: z.string().optional(),
  actions: z.array(commandActionSchema).optional(),
});
export type CommandExecutionPayload = z.infer<typeof commandExecutionPayloadSchema>;

export const fileChangeKindSchema = z.enum(["create", "edit", "delete"]);
export const fileChangePayloadSchema = z.object({
  path: z.string(),
  changeKind: fileChangeKindSchema,
  diffSummary: z
    .object({
      added: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(),
    })
    .optional(),
  status: toolCallStatusSchema.optional(),
  errorMessage: z.string().optional(),
});
export type FileChangePayload = z.infer<typeof fileChangePayloadSchema>;

/**
 * Live progress signal a sub-agent (e.g. Claude `Task`) emits while running.
 * Surfaced on the parent tool_call so a collapsed sub-agent row can still
 * show what the inner agent is doing without expanding.
 */
export const toolCallProgressSchema = z.object({
  description: z.string().optional(),
  lastToolName: z.string().optional(),
  /** Provider-reported model used by this sub-agent, when the provider exposes the actual sub-agent model. */
  model: z.string().min(1).optional(),
  /** Provider-reported reasoning effort used by this sub-agent, when available. */
  effort: z.string().min(1).optional(),
  summary: z.string().optional(),
  tokens: z.number().int().nonnegative().optional(),
  toolUses: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  /**
   * Number of child items the sub-agent has started so far. Surfaced on the
   * collapsed sub-agent pill so closing the overlay (which gates child events
   * off the IPC stream for perf) doesn't lose the live counter.
   */
  stepCount: z.number().int().nonnegative().optional(),
});
export type ToolCallProgress = z.infer<typeof toolCallProgressSchema>;

export const subAgentStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "cancelled",
  "paused",
]);
export type SubAgentStatus = z.infer<typeof subAgentStatusSchema>;

export const acpToolKindSchema = z.enum([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);
export type AcpToolKind = z.infer<typeof acpToolKindSchema>;

export const acpToolLocationSchema = z.object({
  path: z.string(),
  line: z.number().int().optional(),
});
export type AcpToolLocation = z.infer<typeof acpToolLocationSchema>;

/**
 * Structured launch metadata for an orchestration workflow (e.g. Claude Code's
 * `Workflow` tool). Normalized at the provider boundary from the provider's
 * structured tool result so the renderer can locate the run manifest and
 * transcripts without parsing free-form result text.
 */
export const toolCallWorkflowSchema = z.object({
  /** Workflow name from the script's meta block. */
  name: z.string().optional(),
  /** Run identifier (e.g. `wf_<hash>`), also the manifest file stem. */
  runId: z.string().optional(),
  /** Human summary/description of what the workflow does. */
  summary: z.string().optional(),
  /** Directory holding the per-agent transcript files for this run. */
  transcriptDir: z.string().optional(),
  /** Path to the persisted workflow script for this invocation. */
  scriptPath: z.string().optional(),
  /**
   * Ordered distinct live progress descriptions observed while the run is in
   * flight (e.g. "Verify: verify:file.ts"). The run manifest is only written
   * at completion, so these are the sole live source of agent labels/phases —
   * the renderer pairs them with journal-ordered agents until the manifest
   * takes over.
   */
  liveDescriptions: z.array(z.string()).optional(),
});
export type ToolCallWorkflow = z.infer<typeof toolCallWorkflowSchema>;

export const toolCallPayloadSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  kind: acpToolKindSchema.optional(),
  locations: z.array(acpToolLocationSchema).optional(),
  serverId: z.string().optional(),
  args: z.unknown().optional(),
  result: z.unknown().optional(),
  /**
   * Inline images produced by the tool, as renderable `data:` URLs. Populated by
   * the agent mappers when a tool result carries image content blocks (ACP
   * `{ type: "image", data, mimeType }`, Claude `{ type: "image", source: { … } }`)
   * so the renderer can show them inline. Codex's `imageGeneration` instead
   * carries its base64 on `result`; both are handled by the renderer.
   */
  images: z.array(z.string()).optional(),
  status: toolCallStatusSchema,
  progress: toolCallProgressSchema.optional(),
  isSubAgent: z.boolean().optional(),
  subAgentStatus: subAgentStatusSchema.optional(),
  /**
   * The host session owns this row's completion: the agent keeps working after
   * the call that launched it returned and after the turn that made the call,
   * and the host settles the row when that work ends. Reading such a row back
   * from storage therefore says nothing about whether its run ended, so a
   * reconcile that only suspects an orphan leaves it running; only one that
   * knows the session ended may terminate it. Optional and additive: rows
   * written before it existed have no marker and keep the orphan reconcile.
   */
  subAgentBackground: z.boolean().optional(),
  /**
   * This agent row CONTINUES an earlier run instead of launching a new agent —
   * e.g. Claude Code's `SendMessage` resuming a completed sub-agent from its
   * transcript, or a Crossagents follow-up that continues a completed run's
   * provider session. Without it a resume is indistinguishable from a fresh
   * launch in the transcript. Absent on rows persisted before resumes were
   * recognized; those keep rendering as plain agent rows, which is what they
   * were.
   */
  isSubAgentResume: z.boolean().optional(),
  /**
   * Provider-reported sub-agent type for rows whose own tool args don't carry
   * one (a resume names the agent, not its type).
   */
  subAgentType: z.string().min(1).optional(),
  isCrossagent: z.boolean().optional(),
  crossagentStatus: z.enum(["running", "completed", "failed", "cancelled"]).optional(),
  /**
   * The delegated Crossagents helper provider kind that owns this run — the
   * resolved attempt provider, including profile-scoped kinds — so the dock
   * row can show the helper's brand icon. Rows written before the field
   * existed omit it and readers fall back to the generic status glyph. A
   * reader applying a pre-upgrade schema strips or ignores the unknown key.
   * Optional and additive: no storage or wire version bump is needed.
   */
  crossagentProvider: z.string().min(1).optional(),
  workflow: toolCallWorkflowSchema.optional(),
});
export type ToolCallPayload = z.infer<typeof toolCallPayloadSchema>;

export const webSearchPayloadSchema = z.object({
  query: z.string(),
  resultCount: z.number().int().optional(),
  /**
   * Provider-reported action kind ("search" | "open_page" | "find_in_page");
   * open string so a reader skips a kind it does not know. Optional and
   * additive — older readers strip unknown keys, no version bump needed.
   */
  action: z.string().optional(),
  queries: z.array(z.string()).optional(),
  url: z.string().optional(),
  pattern: z.string().optional(),
});
export type WebSearchPayload = z.infer<typeof webSearchPayloadSchema>;

/**
 * Why a runtime error happened, when the provider can tell from its structured
 * payload. `"auth_required"`: the provider's own sign-in is missing or expired
 * (for example an expired refresh token), so the composer offers sign-in
 * instead of only the raw error. Optional and additive: older readers ignore
 * it and fall back to recognizing the message text. The wire value is an open
 * string so a reader skips a reason it does not know instead of rejecting the
 * event.
 */
export const runtimeErrorReasonSchema = z.string().min(1);
export type RuntimeErrorReason = "auth_required";

export const errorItemPayloadSchema = z.object({
  message: z.string(),
  /**
   * `"warning"` marks an advisory notice rather than a failure (a `warning`
   * event with `presentation: "notice"`). Absent means an error. Readers that
   * predate the field show such an item as an error.
   */
  severity: z.enum(["error", "warning"]).optional(),
  reason: runtimeErrorReasonSchema.optional(),
});
export type ErrorItemPayload = z.infer<typeof errorItemPayloadSchema>;

/**
 * Marks the point in a transcript where the thread changed provider in place.
 * Everything above the row was produced by `fromAgentKind`, everything below by
 * `toAgentKind`, which starts from a handed-off summary rather than the real
 * session — so the row is what explains the discontinuity in the history.
 */
export const providerHandoffItemPayloadSchema = z.object({
  fromAgentKind: z.string().min(1),
  toAgentKind: z.string().min(1),
  at: z.string(),
});
export type ProviderHandoffItemPayload = z.infer<typeof providerHandoffItemPayloadSchema>;

/**
 * Marks the point in a transcript where the model answering the thread
 * changed within the same provider. Unlike a provider handoff it is NOT an
 * era boundary: the session, its goals, and its plans continue across the
 * row — only the model that answers below it differs. Model values are the
 * selection ids from the thread config; clients resolve display labels from
 * the provider's model catalog and fall back to the raw id.
 */
export const modelSwitchItemPayloadSchema = z.object({
  fromModel: z.string().min(1),
  toModel: z.string().min(1),
  at: z.string(),
});
export type ModelSwitchItemPayload = z.infer<typeof modelSwitchItemPayloadSchema>;

export const contextUsageBreakdownEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  tokens: z.number().int().nonnegative(),
});
export type ContextUsageBreakdownEntry = z.infer<typeof contextUsageBreakdownEntrySchema>;

export const threadContextUsageSchema = z.object({
  usedTokens: z.number().int().nonnegative().optional(),
  maxTokens: z.number().int().positive().optional(),
  breakdown: z.array(contextUsageBreakdownEntrySchema).optional(),
});
export type ThreadContextUsage = z.infer<typeof threadContextUsageSchema>;

/**
 * One unit of provider-reported background work that outlives the turn that
 * launched it (a backgrounded shell command, a file watcher, a detached job).
 * Sub-agent runs are NOT reported here — they surface as running `tool_call`
 * items with their own dock. `kind` is the coarse, legacy two-value class the
 * first clients know; `category` is the additive, provider-agnostic display
 * capability (absent on older producers, where readers fall back to `kind`).
 * `description` is the provider's own human-readable label (typically the
 * task's stated purpose), never used as progress.
 */
export const backgroundTaskKindSchema = z.enum(["command", "other"]);
export type BackgroundTaskKind = z.infer<typeof backgroundTaskKindSchema>;
export const backgroundTaskCategorySchema = z.enum([
  "command",
  "monitor",
  "tool",
  "agent",
  "workflow",
  "other",
]);
export type BackgroundTaskCategory = z.infer<typeof backgroundTaskCategorySchema>;
/**
 * A provider-declared, instance-bound action using the existing session-action
 * transport. `stopAction` and `outputAction` share this shape; `id` is the
 * capability the client invokes, `payload` carries the opaque task token.
 */
export const backgroundTaskStopActionSchema = z.object({
  id: z.string().min(1).max(120),
  payload: z.record(z.string().max(120), z.string().max(512)),
});
export const backgroundTaskSchema = z.object({
  taskId: z.string().min(1),
  kind: backgroundTaskKindSchema,
  /** Additive display class; absent on older producers → fall back to `kind`. */
  category: backgroundTaskCategorySchema.optional(),
  description: z.string(),
  /** Bounded, already-trimmed launch command when the provider knows it. */
  command: z.string().max(16384).optional(),
  /** Host-observed task start, in Unix milliseconds; absent on older hosts. */
  startedAt: z.number().finite().nonnegative().optional(),
  /** Last provider-reported progress, excluding membership updates and heartbeats. */
  lastProgressAt: z.number().finite().nonnegative().optional(),
  progress: z.string().max(4096).optional(),
  /** Absent when the live provider cannot stop this task independently. */
  stopAction: backgroundTaskStopActionSchema.optional(),
  /** Read capability returning BackgroundTaskOutput; absent when unsupported. */
  outputAction: backgroundTaskStopActionSchema.optional(),
});
export type BackgroundTask = z.infer<typeof backgroundTaskSchema>;

/**
 * Maximum UTF-16 code-unit length of a background-task output tail. The
 * provider feature and every generated native validator render this same value.
 */
export const BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH = 16_384;

/**
 * Provider-normalized answer to a background-task output read: a bounded tail
 * (never a full unbounded capture), the native total byte count, and whether
 * the tail is only the end of longer output.
 */
export const backgroundTaskOutputSchema = z.object({
  // Zod's string maximum counts code points; this read contract budgets UTF-16 units.
  output: z
    .string()
    .max(BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH)
    .refine((value) => value.length <= BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH),
  totalBytes: z.number().finite().nonnegative().int().max(Number.MAX_SAFE_INTEGER),
  truncated: z.boolean(),
});
export type BackgroundTaskOutput = z.infer<typeof backgroundTaskOutputSchema>;

/**
 * Provider-reported token CONSUMPTION, kept strictly separate from
 * `context.updated` (which carries context-window occupancy for the dock).
 * Adapters normalize their native usage payloads into this shape; the
 * main-process usage ledger is the only consumer that persists it.
 *
 * - `counterKind: "cumulative"` — `counter` is an absolute, monotonically
 *   increasing total for the scope `(provider, scopeId, epoch)` (e.g. Codex
 *   `total_token_usage.total_tokens`). The ledger counts increases, ignores
 *   equal/lower values (out-of-order safe); resets are signalled by bumping
 *   `epoch`, never inferred from a counter decrease.
 * - `counterKind: "per-call"` — `counter` is one API call's total
 *   (e.g. Claude assistant-message usage). The ledger sums these; `sampleId`
 *   gives exact-once dedup across replays.
 * `scopeId` is the PROVIDER-side scope (session/thread id), not the Poracode
 * thread id, so resume/fork semantics stay explicit. `fresh: true` marks a
 * scope the adapter knows was just created (baseline 0); otherwise the first
 * sample in a scope+epoch establishes the baseline and counts nothing.
 */
export const usageSpentSchema = z.object({
  counterKind: z.enum(["cumulative", "per-call"]),
  counter: z.number().int().nonnegative(),
  scopeId: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  fresh: z.boolean().optional(),
  sampleId: z.string().min(1),
  turnId: z.string().optional(),
  occurredAt: z.number().int().nonnegative().optional(),
  model: z.string().optional(),
  /** Consumption categories with the same counter semantics as counter. Older producers omit them. */
  tokens: usageTokenCategoriesSchema.optional(),
  /** Provider-reported cost, not proof of an invoice or subscription charge. */
  cost: usageMoneySchema.optional(),
  /**
   * Set only on usage forwarded from a crossagents helper run into its parent
   * thread; absent = the thread's own (lead) usage. `agentKind` is the helper's
   * provider, so ledgers price and attribute the tokens to it, not the parent.
   */
  helper: z
    .object({
      agentKind: z.string().min(1).max(64),
      crewRoleId: z.string().min(1).max(64).optional(),
    })
    .optional(),
});
export type UsageSpent = z.infer<typeof usageSpentSchema>;

// ── Request payloads ─────────────────────────────────────────────────

export const userInputOptionSchema = z.object({
  optionId: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
export type UserInputOption = z.infer<typeof userInputOptionSchema>;

export const permissionUpdateDestinationSchema = z.enum([
  "userSettings",
  "projectSettings",
  "localSettings",
  "session",
  "cliArg",
]);
export type PermissionUpdateDestination = z.infer<typeof permissionUpdateDestinationSchema>;

export const permissionBehaviorSchema = z.enum(["allow", "deny", "ask"]);
export type PermissionBehavior = z.infer<typeof permissionBehaviorSchema>;

const permissionRuleSchema = z.object({
  toolName: z.string(),
  ruleContent: z.string().optional(),
});

export const permissionSuggestionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("addRules"),
    rules: z.array(permissionRuleSchema),
    behavior: permissionBehaviorSchema,
    destination: permissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal("replaceRules"),
    rules: z.array(permissionRuleSchema),
    behavior: permissionBehaviorSchema,
    destination: permissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal("removeRules"),
    rules: z.array(permissionRuleSchema),
    behavior: permissionBehaviorSchema,
    destination: permissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal("setMode"),
    mode: z.string(),
    destination: permissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal("addDirectories"),
    directories: z.array(z.string()),
    destination: permissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal("removeDirectories"),
    directories: z.array(z.string()),
    destination: permissionUpdateDestinationSchema,
  }),
]);
export type PermissionSuggestion = z.infer<typeof permissionSuggestionSchema>;

/**
 * Typed shape for `RequestPayload.details` when the request originates from a
 * tool-permission prompt (Claude SDK `canUseTool`, ACP equivalents). Renderers
 * may consume this directly when present; `details` itself stays `unknown` so
 * adapters can carry arbitrary shapes for non-permission requests.
 */
export const permissionRequestDetailsSchema = z.object({
  toolName: z.string(),
  displayName: z.string().optional(),
  description: z.string().optional(),
  blockedPath: z.string().optional(),
  decisionReason: z.string().optional(),
  toolUseID: z.string().optional(),
  input: z.unknown().optional(),
  suggestions: z.array(permissionSuggestionSchema).optional(),
});
export type PermissionRequestDetails = z.infer<typeof permissionRequestDetailsSchema>;

export const requestPayloadSchema = z.object({
  /** Human-readable summary of what is being asked. */
  summary: z.string(),
  /** Free-form details (path / command / patch text — depends on `requestType`). */
  details: z.unknown().optional(),
  /** When the request is a multi-option pick (tool_user_input). */
  options: z.array(userInputOptionSchema).optional(),
  multiSelect: z.boolean().optional(),
});
export type RequestPayload = z.infer<typeof requestPayloadSchema>;

/**
 * Decode `RequestPayload.details` as a permission-request shape. Returns
 * `undefined` if details is absent or doesn't conform — callers should fall
 * back to the raw `details` for non-permission requests.
 */
export function asPermissionRequestDetails(details: unknown): PermissionRequestDetails | undefined {
  if (!details || typeof details !== "object") return undefined;
  const parsed = permissionRequestDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data : undefined;
}

// ── Discriminated event union ────────────────────────────────────────

export const turnStateSchema = z.enum(["completed", "failed", "interrupted", "cancelled"]);
export type TurnState = z.infer<typeof turnStateSchema>;

export const requestOutcomeSchema = z.enum(["accepted", "declined", "answered", "cancelled"]);
export type RequestOutcome = z.infer<typeof requestOutcomeSchema>;

export const runtimeEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.started"),
    threadId: z.string(),
    turnId: z.string().optional(),
  }),
  z.object({
    type: z.literal("session.exited"),
    threadId: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("turn.started"),
    threadId: z.string(),
    turnId: z.string(),
  }),
  z.object({
    type: z.literal("turn.completed"),
    threadId: z.string(),
    turnId: z.string(),
    state: turnStateSchema,
  }),
  z.object({
    type: z.literal("item.started"),
    threadId: z.string(),
    itemId: z.string(),
    itemType: canonicalItemTypeSchema,
    payload: z.unknown().optional(),
    /**
     * Set when the item was emitted by a sub-agent (e.g. Claude `Task` tool use).
     * The renderer groups items with the same `parentItemId` under their parent
     * tool_call row instead of rendering them at the top of the chat timeline.
     */
    parentItemId: z.string().optional(),
  }),
  z.object({
    type: z.literal("item.updated"),
    threadId: z.string(),
    itemId: z.string(),
    payload: z.unknown(),
  }),
  z.object({
    type: z.literal("item.completed"),
    threadId: z.string(),
    itemId: z.string(),
    payload: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("content.delta"),
    threadId: z.string(),
    itemId: z.string(),
    stream: runtimeContentStreamKindSchema,
    delta: z.string(),
    /** Authoritative stream snapshot; omitted means append. */
    replace: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("context.updated"),
    threadId: z.string(),
    usage: threadContextUsageSchema,
  }),
  z.object({
    type: z.literal("usage.spent"),
    threadId: z.string(),
    usage: usageSpentSchema,
  }),
  /**
   * The complete set of live background tasks after a change — REPLACE
   * semantics, never merge. An empty `tasks` array means all background work
   * has drained. Not persisted: background work dies with the agent process,
   * so a reopened thread must not resurrect it.
   */
  z.object({
    type: z.literal("background_tasks.changed"),
    threadId: z.string(),
    tasks: z.array(backgroundTaskSchema),
  }),
  z.object({
    type: z.literal("request.opened"),
    threadId: z.string(),
    requestId: z.string(),
    requestType: canonicalRequestTypeSchema,
    payload: requestPayloadSchema,
  }),
  z.object({
    type: z.literal("request.resolved"),
    threadId: z.string(),
    requestId: z.string(),
    outcome: requestOutcomeSchema,
  }),
  /**
   * Host-issued checkpoint rollback: every runtime item after `itemId` was
   * deleted on the host and the completed turns anchored on those items went
   * with them. `removedCompletedTurnAnchors` lists exactly the anchor ids of
   * the completed turns the host deleted, computed in the same transaction as
   * the deletion — clients prune by this server-declared set instead of local
   * orphan detection, so turns anchored in older unloaded pages survive. The
   * host publishes this event only for an actual truncation (runtime items
   * were really deleted); a missing or already-last checkpoint removes
   * nothing and is never broadcast, so a replayed event can only roll back
   * state the host actually rolled back. An empty array is still meaningful:
   * items were removed but no completed turns were anchored on them.
   *
   * Remote protocol v10: destructive synchronization semantics require a
   * coordinated version; older exact-match peers cannot pair with a v10 host.
   */
  z.object({
    type: z.literal("runtime.truncated"),
    threadId: z.string(),
    /** Checkpoint item that stays; every item after it was rolled back. */
    itemId: z.string(),
    /** Anchor item ids of the completed turns the host deleted. */
    removedCompletedTurnAnchors: z.array(z.string()),
  }),
  z.object({
    type: z.literal("warning"),
    threadId: z.string(),
    message: z.string(),
    /**
     * How the warning reaches the user. Absent (the default, e.g. transient
     * retry statuses): not shown. `"notice"`: shown beside the thread's
     * errors in the composer notice dock with a warning treatment, for
     * advisories the user should read. Optional and additive: older readers
     * ignore it and keep the warning hidden.
     */
    presentation: z.literal("notice").optional(),
  }),
  z.object({
    type: z.literal("error"),
    threadId: z.string(),
    message: z.string(),
    reason: runtimeErrorReasonSchema.optional(),
  }),
]);
export type RuntimeEvent = z.infer<typeof runtimeEventSchema>;
