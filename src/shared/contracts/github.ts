import { z } from "zod";
import { projectLocationSchema } from "./common";
import type { ForgeRepository } from "./forge";

/** Identifies a signed-in account so the supervisor can scope `gh` to it. */
export const gitHubAccountRefSchema = z.object({
  host: z.string().min(1),
  login: z.string().min(1),
});
export type GitHubAccountRef = z.infer<typeof gitHubAccountRefSchema>;

export type PrState = "open" | "draft" | "merged" | "closed";
export const prMergeMethodSchema = z.enum(["merge", "squash", "rebase"]);
export type PrMergeMethod = z.infer<typeof prMergeMethodSchema>;

export interface PrMergeQueueEntry {
  /** Normalized state: "queued" | "awaiting-checks" | "mergeable" | "unmergeable" | "locked". */
  state: string;
  position?: number | undefined;
  estimatedTimeToMerge?: number | undefined;
}

export interface PrMergeQueueRemoval {
  id: string;
  removedAt: string;
  reason?: string | null | undefined;
}

export interface PrStackLayer {
  number: number;
  headBranch: string;
  baseBranch?: string | undefined;
  headSha?: string | undefined;
  title?: string | undefined;
  state: PrState;
  isDraft?: boolean | undefined;
  isInMergeQueue?: boolean | undefined;
  url?: string | undefined;
}

export interface PrStackInfo {
  /** "native" (host-managed stack) | "derived" (branch chain). */
  kind: string;
  number?: number | undefined;
  id?: string | undefined;
  url?: string | undefined;
  base: string;
  layers: PrStackLayer[];
}

export interface PrStackMembership {
  /** "native" | "derived". */
  kind: string;
  number?: number | undefined;
  position: number;
  size: number;
  base: string;
}

export interface PrData {
  /** Absent on pre-forge hosts; those results retain the GitHub semantics. */
  source?: ForgeRepository;
  number: number;
  state: PrState;
  /** Last commit that belonged to this pull request's head branch. */
  headSha?: string;
  isCrossRepository?: boolean;
  title: string;
  url: string;
  baseBranch: string;
  isDraft: boolean;
  reviewDecision?: string;
  checksStatus?: string;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus?:
    | "BEHIND"
    | "BLOCKED"
    | "CLEAN"
    | "DIRTY"
    | "DRAFT"
    | "HAS_HOOKS"
    | "UNKNOWN"
    | "UNSTABLE";
  /** True when the authenticated `gh` user authored this PR (can't review own PR). */
  viewerDidAuthor?: boolean;
  /** Additive merge-queue and stack metadata; absent on older hosts or unsupported forges. */
  isMergeQueueEnabled?: boolean;
  isInMergeQueue?: boolean;
  mergeQueue?: PrMergeQueueEntry;
  stack?: PrStackMembership;
  updatedAt: string;
}

export interface PrCheck {
  name: string;
  state: string;
  conclusion: string;
  url?: string;
  workflowName?: string;
  startedAt?: string;
  completedAt?: string;
}

export const PR_CHECK_FAILURE_CONCLUSIONS: ReadonlySet<string> = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

export interface PrFile {
  path: string;
  additions: number;
  deletions: number;
}

export type PrReviewDecision = "approve" | "request-changes" | "comment";

export interface PrAuthor {
  login: string;
  avatarUrl?: string;
}

export interface PrCommitSummary {
  oid: string;
  abbreviatedOid: string;
  messageHeadline: string;
  messageBody?: string;
  authoredDate: string;
  author?: PrAuthor;
  url?: string;
}

/** Host-defined label; `color` is a six-digit hex value without `#`. */
export interface PrLabel {
  name: string;
  color?: string;
  description?: string;
}

/** A requested reviewer. `id` is the host's own request identity, opaque to clients. */
export interface PrReviewer {
  id: string;
  login: string;
  name?: string;
  avatarUrl?: string;
  /** A group request (GitHub team, GitLab group). */
  team?: boolean;
}

/** `content` is the host's reaction name; clients skip names they cannot render. */
export interface PrReaction {
  content: string;
  count: number;
  viewerReacted: boolean;
}

/**
 * One lifecycle or metadata change. `kind` is an open string so a new kind
 * never invalidates an older client's whole response; clients skip unknown kinds.
 * Known kinds are listed in `PR_TIMELINE_EVENT_KINDS`.
 */
export interface PrTimelineEvent {
  id: string;
  kind: string;
  createdAt: string;
  actor?: PrAuthor;
  label?: PrLabel;
  reviewer?: PrReviewer;
  fromRef?: string;
  toRef?: string;
  /** Host-authored text for `system` events the host does not structure. */
  text?: string;
}

/**
 * Reaction names on the wire. Adapters translate host vocabularies (GitLab award
 * emoji, for example) to these names; clients skip names they do not know.
 */
export const PR_REACTION_CONTENTS = [
  "+1",
  "-1",
  "laugh",
  "hooray",
  "confused",
  "heart",
  "rocket",
  "eyes",
] as const;
export type PrReactionContent = (typeof PR_REACTION_CONTENTS)[number];

export const PR_TIMELINE_EVENT_KINDS = [
  "opened",
  "closed",
  "reopened",
  "merged",
  "ready",
  "draft",
  "labeled",
  "unlabeled",
  "review-requested",
  "review-request-removed",
  "force-pushed",
  "base-changed",
  "renamed",
  "queued",
  "dequeued",
  "system",
] as const;
export type PrTimelineEventKind = (typeof PR_TIMELINE_EVENT_KINDS)[number];

export interface PrComment {
  id: string;
  author: PrAuthor;
  body: string;
  createdAt: string;
  url?: string;
  reactions?: PrReaction[];
}

export interface PrReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path?: string;
  /** Line number on the diff side given by `side`; absent when the host has no current anchor. */
  line?: number;
  /**
   * Diff side that `line` belongs to: "LEFT" is the old file (a removed or
   * context line), "RIGHT" is the new file. Open string, like `PrTimelineEvent.kind`:
   * native decoders reject unknown enum literals, and clients treat any value other
   * than "LEFT" as "RIGHT". Absent on hosts that predate it and when the host does
   * not say; clients then draw the thread on the new side.
   */
  side?: string;
  comments: PrComment[];
}

export type PrReviewState =
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "COMMENTED"
  | "DISMISSED"
  | "PENDING";

export interface PrReviewSummary {
  id: string;
  author: PrAuthor;
  state: PrReviewState;
  body: string;
  submittedAt?: string;
  url?: string;
}

export interface PrDetails {
  source?: ForgeRepository;
  number: number;
  title: string;
  body: string;
  author?: PrAuthor;
  baseBranch: string;
  headBranch: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt?: string;
  mergedAt?: string | null;
  mergedBy?: PrAuthor | null;
  closedAt?: string | null;
  commits: PrCommitSummary[];
  comments: PrComment[];
  reviews: PrReviewSummary[];
  checks: PrCheck[];
  reviewThreads?: PrReviewThread[];
  /** Absent on hosts that predate labels; clients then show no label row. */
  labels?: PrLabel[];
  /** Outstanding review requests; absent on hosts that predate them. */
  requestedReviewers?: PrReviewer[];
  /** Lifecycle and metadata events; commits, comments, and reviews stay in their own arrays. */
  timeline?: PrTimelineEvent[];
  /** Reactions on the description itself. */
  reactions?: PrReaction[];
  isMergeQueueEnabled?: boolean;
  isInMergeQueue?: boolean;
  mergeQueue?: PrMergeQueueEntry;
  mergeQueueRemoval?: PrMergeQueueRemoval;
  stack?: PrStackInfo;
}

export interface GhCheckAvailableResult {
  available: boolean;
}

export const ghCreatePrPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  title: z.string().min(1),
  body: z.string().default(""),
  isDraft: z.boolean().default(false),
});
export type GhCreatePrPayload = z.infer<typeof ghCreatePrPayloadSchema>;

export const ghGetPrForBranchPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  branch: z.string().min(1),
});
export type GhGetPrForBranchPayload = z.infer<typeof ghGetPrForBranchPayloadSchema>;

export const ghListPrsPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
});
export type GhListPrsPayload = z.infer<typeof ghListPrsPayloadSchema>;

export const ghPollPullRequestsPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  branch: z.string().min(1).optional(),
  state: z.enum(["all", "open"]).optional(),
  retry: z.boolean().optional(),
});
export type GhPollPullRequestsPayload = z.infer<typeof ghPollPullRequestsPayloadSchema>;

export interface GhListPrsResult {
  /** Latest PR per head branch, keyed by head branch name. */
  prs: Record<string, PrData>;
}

export interface PullRequestSummary {
  /** Overlay-ready PR data for this row. */
  pr: PrData;
  headBranch: string;
  author?: PrAuthor;
  additions: number;
  deletions: number;
  /** "owner/repository", derived from the canonical PR URL. */
  repository: string;
  /** True when the authenticated viewer is currently requested to review. */
  reviewRequested: boolean;
  /** Absent on hosts that predate labels. */
  labels?: PrLabel[];
}

export const ghListPullRequestsPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
});
export type GhListPullRequestsPayload = z.infer<typeof ghListPullRequestsPayloadSchema>;

export interface GhListPullRequestsResult {
  pullRequests: PullRequestSummary[];
  /** The account active in this project's native or WSL runtime. */
  viewerLogin?: string;
}

export interface GitHubActionsWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

export type GitHubActionsWorkflowInputType =
  | "boolean"
  | "choice"
  | "environment"
  | "number"
  | "string";

export interface GitHubActionsWorkflowInput {
  name: string;
  description: string;
  required: boolean;
  type: GitHubActionsWorkflowInputType;
  defaultValue?: string | number | boolean;
  options: string[];
}

export interface GitHubActionsWorkflowDefinition {
  workflowId: number;
  ref: string;
  defaultBranch: string;
  dispatchable: boolean;
  triggers: string[];
  inputs: GitHubActionsWorkflowInput[];
}

export interface GitHubActionsStep {
  number: number;
  name: string;
  status: string;
  conclusion: string;
  startedAt?: string;
  completedAt?: string;
}

export interface GitHubActionsJob {
  id: number;
  name: string;
  status: string;
  conclusion: string;
  startedAt?: string;
  completedAt?: string;
  url?: string;
  steps: GitHubActionsStep[];
}

export interface GitHubActionsRun {
  id: number;
  workflowId: number;
  workflowName: string;
  name: string;
  number: number;
  attempt: number;
  title: string;
  event: string;
  headBranch: string;
  headSha: string;
  status: string;
  conclusion: string;
  createdAt: string;
  startedAt: string;
  updatedAt: string;
  url: string;
  jobs: GitHubActionsJob[];
}

export const ghListWorkflowsPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhListWorkflowsPayload = z.infer<typeof ghListWorkflowsPayloadSchema>;

export interface GhListWorkflowsResult {
  workflows: GitHubActionsWorkflow[];
  /** The account the supervisor scoped these calls to (override or detected). */
  account?: GitHubAccountRef;
}

export const ghListWorkflowRunsPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  workflowId: z.number().int().min(1).optional(),
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhListWorkflowRunsPayload = z.infer<typeof ghListWorkflowRunsPayloadSchema>;

export interface GhListWorkflowRunsResult {
  runs: GitHubActionsRun[];
}

export const ghGetWorkflowDefinitionPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  workflowId: z.number().int().min(1),
  ref: z.string().min(1).optional(),
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhGetWorkflowDefinitionPayload = z.infer<typeof ghGetWorkflowDefinitionPayloadSchema>;

export interface GhGetWorkflowDefinitionResult {
  definition: GitHubActionsWorkflowDefinition;
}

export const ghGetWorkflowRunPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  runId: z.number().int().min(1),
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhGetWorkflowRunPayload = z.infer<typeof ghGetWorkflowRunPayloadSchema>;

export interface GhGetWorkflowRunResult {
  run: GitHubActionsRun;
}

export const ghDispatchWorkflowPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  workflowId: z.number().int().min(1),
  ref: z.string().min(1).optional(),
  inputs: z.record(z.string().min(1), z.string()).default({}),
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhDispatchWorkflowPayload = z.infer<typeof ghDispatchWorkflowPayloadSchema>;

export const ghRerunWorkflowRunPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  runId: z.number().int().min(1),
  failedOnly: z.boolean().default(false),
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhRerunWorkflowRunPayload = z.infer<typeof ghRerunWorkflowRunPayloadSchema>;

export const ghCancelWorkflowRunPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  runId: z.number().int().min(1),
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhCancelWorkflowRunPayload = z.infer<typeof ghCancelWorkflowRunPayloadSchema>;

export const ghDeleteWorkflowRunPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  runId: z.number().int().min(1),
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhDeleteWorkflowRunPayload = z.infer<typeof ghDeleteWorkflowRunPayloadSchema>;

export const GH_RUN_LOG_DEFAULT_CHARS = 40_000;
export const GH_RUN_LOG_MAX_CHARS = 200_000;

/** The log of a workflow run or one of its jobs; `failedOnly` keeps the failed steps. */
export const ghGetWorkflowRunLogPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  runId: z.number().int().min(1),
  jobId: z.number().int().min(1).optional(),
  failedOnly: z.boolean().default(true),
  maxChars: z.number().int().min(1_000).max(GH_RUN_LOG_MAX_CHARS).default(GH_RUN_LOG_DEFAULT_CHARS),
  ghAccount: gitHubAccountRefSchema.optional(),
});
export type GhGetWorkflowRunLogPayload = z.infer<typeof ghGetWorkflowRunLogPayloadSchema>;

export const ghMergePrPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
  method: prMergeMethodSchema.default("merge"),
  admin: z.boolean().default(false),
});
export type GhMergePrPayload = z.infer<typeof ghMergePrPayloadSchema>;

/** Separate internal name so older supervisors reject rather than drop the head precondition. */
export const ghMergePrAtHeadPayloadSchema = ghMergePrPayloadSchema.extend({
  expectedHeadSha: z.string().regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/),
});
export type GhMergePrAtHeadPayload = z.infer<typeof ghMergePrAtHeadPayloadSchema>;

export const ghClosePrPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
});
export type GhClosePrPayload = z.infer<typeof ghClosePrPayloadSchema>;

export const ghReopenPrPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
});
export type GhReopenPrPayload = z.infer<typeof ghReopenPrPayloadSchema>;

export const ghMarkPrReadyPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
});
export type GhMarkPrReadyPayload = z.infer<typeof ghMarkPrReadyPayloadSchema>;

export const ghUpdatePrBranchPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
  rebase: z.boolean().default(false),
});
export type GhUpdatePrBranchPayload = z.infer<typeof ghUpdatePrBranchPayloadSchema>;

export const ghGetPrChecksPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  branch: z.string().min(1),
});
export type GhGetPrChecksPayload = z.infer<typeof ghGetPrChecksPayloadSchema>;

export interface GhGetPrChecksResult {
  checks: PrCheck[];
}

export const ghGetPrFilesPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
});
export type GhGetPrFilesPayload = z.infer<typeof ghGetPrFilesPayloadSchema>;

export interface GhGetPrFilesResult {
  files: PrFile[];
}

export const ghGetPrDiffPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
});
export type GhGetPrDiffPayload = z.infer<typeof ghGetPrDiffPayloadSchema>;

export interface GhGetPrDiffResult {
  diff: string;
}

export const ghSubmitPrReviewPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
  decision: z.enum(["approve", "request-changes", "comment"]),
  body: z.string().default(""),
});
export type GhSubmitPrReviewPayload = z.infer<typeof ghSubmitPrReviewPayloadSchema>;

export const ghGetPrDetailsPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
});
export type GhGetPrDetailsPayload = z.infer<typeof ghGetPrDetailsPayloadSchema>;

export interface GhGetPrDetailsResult {
  details: PrDetails;
  /** Live membership for this base and head. Older hosts and cached details omit it. */
  isMergeQueueEnabled?: boolean;
  isInMergeQueue?: boolean;
  mergeQueue?: PrMergeQueueEntry;
  mergeQueueRemoval?: PrMergeQueueRemoval;
  stack?: PrStackInfo;
  /** Core state from the same reading; absent on older hosts. */
  pr?: PrData;
}

export interface GhGetPrReviewThreadsResult {
  comments: PrComment[];
  threads: PrReviewThread[];
}

export const ghPostPrCommentPayloadSchema = z.object({
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
  body: z.string().min(1),
});
export type GhPostPrCommentPayload = z.infer<typeof ghPostPrCommentPayloadSchema>;

// --- Clone a repository ---------------------------------------------------
// "Add project → Clone a repository" browses the GitHub CLI's signed-in
// accounts and the repositories each can reach, then clones into a local
// folder. Listing and cloning run wherever `gh`/`git` live for the chosen
// runtime, so every payload carries a `ProjectLocation` to anchor the cwd and
// (for WSL) the bridge.

/** One account the GitHub CLI is signed in to (from `gh auth status`). */
export interface GitHubAccount {
  host: string;
  login: string;
  /** The host's currently active account — used as the default selection. */
  active: boolean;
}

export interface GhListAccountsResult {
  accounts: GitHubAccount[];
}

/** A repository the selected account can clone, shaped for the picker. */
export interface GitHubRepoSummary {
  /** "owner/name". */
  nameWithOwner: string;
  owner: string;
  name: string;
  description: string;
  isPrivate: boolean;
  isFork: boolean;
  sshUrl: string;
  httpsUrl: string;
  /** ISO timestamp of the last push; the list is sorted by this descending. */
  pushedAt: string;
}

export interface GhListReposResult {
  repos: GitHubRepoSummary[];
}

export interface CloneRepoResult {
  /** Absolute path of the freshly cloned project folder. */
  path: string;
}

export const cloneRepoResultSchema = z.object({
  path: z.string().min(1),
});

export const ghListAccountsPayloadSchema = z.object({
  /** Runtime context (cwd / WSL distro) the `gh` CLI should run in. */
  runtime: projectLocationSchema,
});
export type GhListAccountsPayload = z.infer<typeof ghListAccountsPayloadSchema>;

export const ghListReposPayloadSchema = z.object({
  runtime: projectLocationSchema,
  account: gitHubAccountRefSchema,
});
export type GhListReposPayload = z.infer<typeof ghListReposPayloadSchema>;

export const cloneRepoSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("url"), url: z.string().min(1) }),
  z.object({
    kind: z.literal("github"),
    nameWithOwner: z.string().min(1),
    account: gitHubAccountRefSchema,
  }),
]);
export type CloneRepoSource = z.infer<typeof cloneRepoSourceSchema>;

export const cloneRepoPayloadSchema = z.object({
  /** The existing parent folder to clone into; its kind drives the runtime. */
  parentLocation: projectLocationSchema,
  /** New folder name for the clone (already validated by the renderer). */
  name: z.string().min(1),
  source: cloneRepoSourceSchema,
});
export type CloneRepoPayload = z.infer<typeof cloneRepoPayloadSchema>;
