import { z } from "zod";
import { forgeAttachPrFilesPayloadSchema } from "@/shared/contracts";
import { defineAppControlTool } from "../defineTools";
import type { GhGetPrDetailsResult, PrCheck, ProjectLocation } from "@/shared/contracts";
import {
  APP_CONTROLS_PR_CHECKS_WAIT_DEFAULT_SECONDS,
  APP_CONTROLS_PR_CHECKS_WAIT_MAX_SECONDS,
} from "@/shared/appControlsMcpTiming";
import { branchNameFromRemoteRef } from "@/shared/gitUtils";
import {
  capDiff,
  projectIdProp,
  requireAppRuntime,
  requireProject,
  resolveLocation,
  worktreePathProp,
  type AppControlsToolContext,
  type ToolDomain,
} from "./types";

const listPrsArgsSchema = z.object({ projectId: z.string().min(1) });
const getPrArgsSchema = z.object({
  projectId: z.string().min(1),
  prNumber: z.number().int().min(1),
  include: z.array(z.enum(["details", "checks", "files", "diff"])).optional(),
  waitForChecks: z.boolean().optional(),
  waitForMergeQueue: z.boolean().optional(),
  waitTimeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(APP_CONTROLS_PR_CHECKS_WAIT_MAX_SECONDS)
    .optional(),
});

/** How often a waiting `gh_get_pr` re-reads the checks. */
const PR_CHECKS_POLL_MS = 15_000;
/** How long a wait allows the forge to register the first check of a new head. */
const PR_CHECKS_REGISTRATION_GRACE_MS = 90_000;

interface PrChecksSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  skipped: number;
  cancelled: number;
}

function summarizePrChecks(checks: readonly PrCheck[]): PrChecksSummary {
  const summary = {
    total: checks.length,
    passed: 0,
    failed: 0,
    pending: 0,
    skipped: 0,
    cancelled: 0,
  };
  for (const check of checks) {
    if (check.state !== "COMPLETED") summary.pending += 1;
    else if (check.conclusion === "SUCCESS") summary.passed += 1;
    else if (check.conclusion === "SKIPPED") summary.skipped += 1;
    else if (check.conclusion === "CANCELLED") summary.cancelled += 1;
    else summary.failed += 1;
  }
  return summary;
}

function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Re-reads the checks until none is pending, one fails, or the budget ends.
 * A head with no checks gets a short grace period for the forge to register them.
 */
async function waitForPrChecks(
  ctx: AppControlsToolContext,
  read: () => Promise<PrCheck[]>,
  timeoutMs: number,
): Promise<{ checks: PrCheck[]; note?: string }> {
  const startedAt = Date.now();
  for (;;) {
    const checks = await read();
    const summary = summarizePrChecks(checks);
    if (summary.total > 0 && (summary.pending === 0 || summary.failed > 0)) return { checks };
    const elapsed = Date.now() - startedAt;
    if (summary.total === 0 && elapsed >= PR_CHECKS_REGISTRATION_GRACE_MS) {
      return {
        checks,
        note: "No checks were reported for this pull request head. The repository may not run checks on it.",
      };
    }
    const remaining = timeoutMs - elapsed;
    if (remaining <= 0) {
      return {
        checks,
        note: "Checks are still running. Call gh_get_pr with waitForChecks again to keep waiting.",
      };
    }
    await abortableDelay(Math.min(PR_CHECKS_POLL_MS, remaining), ctx.requestSignal);
    if (ctx.requestSignal?.aborted) return { checks, note: "The wait was cancelled." };
  }
}

type MergeQueueWaitOutcome =
  | "merged"
  | "closed"
  | "removed"
  | "not_enabled"
  | "head_changed"
  | "timeout"
  | "cancelled";

function classifyMergeQueueState(
  current: GhGetPrDetailsResult,
  observedHead: string | undefined,
  observedBranch: string,
  wasInitiallyQueued: boolean,
): { settled: boolean; outcome: MergeQueueWaitOutcome; note?: string } | null {
  if (current.pr?.headSha !== observedHead || current.details.headBranch !== observedBranch) {
    return {
      settled: false,
      outcome: "head_changed",
      note: "PR head changed while waiting on the merge queue. Verify the new head before checking or re-queueing.",
    };
  }
  if (current.pr?.state === "merged") return { settled: true, outcome: "merged" };
  if (current.pr?.state === "closed") return { settled: true, outcome: "closed" };
  if (current.isMergeQueueEnabled === false) {
    return {
      settled: true,
      outcome: "not_enabled",
      note: "This pull request's base branch does not report an active merge queue.",
    };
  }
  if (current.isInMergeQueue === false) {
    return {
      settled: true,
      outcome: "removed",
      note: "PR is no longer in the merge queue and remains open (ejected due to failed merge-group checks, a merge conflict, or manual removal). Inspect merge-group runs and PR mergeability before re-queueing.",
    };
  }
  if (!wasInitiallyQueued && current.isInMergeQueue === undefined) {
    return {
      settled: true,
      outcome: "not_enabled",
      note: "This pull request does not report merge-queue membership on the current forge.",
    };
  }
  return null;
}

/**
 * Polls PR state until a queued PR merges, closes, leaves the merge queue,
 * changes head, or the wait budget ends.
 */
async function waitForPrMergeQueue(
  ctx: AppControlsToolContext,
  observe: () => Promise<GhGetPrDetailsResult>,
  initial: GhGetPrDetailsResult,
  observedHead: string | undefined,
  observedBranch: string,
  timeoutMs: number,
): Promise<{
  result: GhGetPrDetailsResult;
  settled: boolean;
  outcome: MergeQueueWaitOutcome;
  note?: string;
}> {
  const startedAt = Date.now();
  const wasInitiallyQueued = initial.isInMergeQueue === true;
  let current = initial;
  for (;;) {
    const decision = classifyMergeQueueState(
      current,
      observedHead,
      observedBranch,
      wasInitiallyQueued,
    );
    if (decision) return { result: current, ...decision };
    if (ctx.requestSignal?.aborted) {
      return {
        result: current,
        settled: false,
        outcome: "cancelled",
        note: "The merge queue wait was cancelled.",
      };
    }
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      return {
        result: current,
        settled: false,
        outcome: "timeout",
        note:
          current.isInMergeQueue === true
            ? "PR is still in the merge queue. Call gh_get_pr with waitForMergeQueue again to keep waiting."
            : "Merge queue state could not be confirmed before the wait budget ended. Call gh_get_pr again to inspect the pull request.",
      };
    }
    await abortableDelay(Math.min(PR_CHECKS_POLL_MS, remaining), ctx.requestSignal);
    if (ctx.requestSignal?.aborted) {
      return {
        result: current,
        settled: false,
        outcome: "cancelled",
        note: "The merge queue wait was cancelled.",
      };
    }
    current = await observe();
  }
}

const attachmentsSchema = forgeAttachPrFilesPayloadSchema.shape.attachments;
const attachTool = defineAppControlTool({
  name: "gh_attach_pr_files",
  description:
    "Publish checkout-relative images or videos on an existing GitHub PR. Check the body before retrying partial uploads.",
  input: forgeAttachPrFilesPayloadSchema
    .pick({ prNumber: true, attachments: true })
    .extend({ projectId: z.string().min(1), worktreePath: z.string().min(1).optional() }),
  run: async ({ projectId, worktreePath, prNumber, attachments }, ctx) => {
    const projectLocation = await resolveLocation(ctx, projectId, worktreePath);
    await requireAppRuntime(ctx).call("forgeAttachPrFiles", {
      ...ctx.reviewScope,
      projectLocation,
      prNumber,
      attachments,
    });
    return { projectId, prNumber, ...(await syncPullRequest(ctx, projectId, prNumber)) };
  },
});
const createPrArgsSchema = z.object({
  projectId: z.string().min(1),
  worktreePath: z.string().min(1).optional(),
  branch: z.string().min(1),
  baseBranch: z.string().min(1).optional(),
  title: z.string().min(1),
  body: z.string(),
  draft: z.boolean().optional(),
  attachments: attachmentsSchema.optional(),
});
const commentArgsSchema = z.object({
  projectId: z.string().min(1),
  prNumber: z.number().int().min(1),
  body: z.string().min(1),
});
const mergePrArgsSchema = z.object({
  auto: z.enum(["enable", "disable"]).optional(),
  projectId: z.string().min(1),
  prNumber: z.number().int().min(1),
  method: z.enum(["merge", "squash", "rebase"]).optional(),
  expectedHeadSha: z
    .string()
    .regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/)
    .optional(),
});
const updatePrArgsSchema = z.object({
  projectId: z.string().min(1),
  prNumber: z.number().int().min(1),
  action: z.enum(["close", "reopen", "ready", "update_branch"]),
  rebase: z.boolean().optional(),
});

export const githubTools: ToolDomain = {
  specs: [
    attachTool.spec,
    {
      name: "gh_list_prs",
      description:
        "List the project's GitHub pull requests (with author, additions/deletions, review status, and the viewer's login) via the `gh` CLI and refresh Poracode's open PR list. Read-only.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: { projectId: projectIdProp },
      },
    },
    {
      name: "gh_get_pr",
      description:
        "Read one pull request and synchronize its current state and checks with Poracode's UI. Returns core pr state, details, and merge-queue flags (isMergeQueueEnabled, isInMergeQueue) when available; pass include to add checks, files, and/or the unified diff (diff is capped at 80000 characters). Checks come with a checksSummary count. Set waitForChecks: true to block until no check is pending or one fails (waitTimeoutSeconds, default 600), instead of polling or watching from a shell; checksSettled reports whether every check finished. Set waitForMergeQueue: true while a PR is queued to block until it merges, closes, leaves the merge queue (e.g. failed merge-group checks or conflict), or changes head, instead of polling or calling `gh event listen`; mergeQueueOutcome reports the terminal or stop reason. Older hosts may omit pr. Read-only.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "prNumber"],
        properties: {
          projectId: projectIdProp,
          prNumber: { type: "integer", minimum: 1 },
          include: {
            type: "array",
            items: { type: "string", enum: ["details", "checks", "files", "diff"] },
          },
          waitForChecks: { type: "boolean" },
          waitForMergeQueue: { type: "boolean" },
          waitTimeoutSeconds: {
            type: "integer",
            minimum: 1,
            maximum: APP_CONTROLS_PR_CHECKS_WAIT_MAX_SECONDS,
          },
        },
      },
    },
    {
      name: "gh_create_pr",
      description:
        "Pass attachments with checkout-relative path and optional alt for images or videos. Create a GitHub pull request from branch into baseBranch (defaults to the repo default). Consequential — this publishes a pull request others can see; explain it to the user first. Pass worktreePath to run from one of the project's worktrees.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "branch", "title", "body"],
        properties: {
          projectId: projectIdProp,
          worktreePath: worktreePathProp,
          branch: { type: "string", minLength: 1 },
          baseBranch: { type: "string", minLength: 1 },
          title: { type: "string", minLength: 1 },
          body: { type: "string" },
          draft: { type: "boolean" },
          attachments: z.toJSONSchema(attachmentsSchema, { io: "input", target: "draft-07" }),
        },
      },
    },
    {
      name: "gh_pr_comment",
      description:
        "Post a comment on a pull request. Consequential — the comment is publicly visible; explain it to the user first.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "prNumber", "body"],
        properties: {
          projectId: projectIdProp,
          prNumber: { type: "integer", minimum: 1 },
          body: { type: "string", minLength: 1 },
        },
      },
    },
    {
      name: "gh_merge_pr",
      description:
        "Set auto to enable (may merge immediately) or disable auto-merge, or omit it to merge now. Merge a pull request into its base branch (method: merge, squash, or rebase; defaults to the user's Poracode setting). The user must explicitly request the merge, including by invoking finalize through merge; that request is authorization without another confirmation. Pass expectedHeadSha from the verified head to atomically reject a concurrent push. Never bypass branch protection. Read back pr.state: GitHub may queue a merge instead of completing it immediately.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "prNumber"],
        properties: {
          projectId: projectIdProp,
          prNumber: { type: "integer", minimum: 1 },
          auto: { type: "string", enum: ["enable", "disable"] },
          method: { type: "string", enum: ["merge", "squash", "rebase"] },
          expectedHeadSha: { type: "string", pattern: "^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$" },
        },
      },
    },
    {
      name: "gh_update_pr",
      description:
        "Change a pull request's state: close, reopen, ready (mark a draft ready for review), or update_branch (merge/rebase the base into the PR branch; set rebase: true to rebase). Consequential — explain it to the user first.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "prNumber", "action"],
        properties: {
          projectId: projectIdProp,
          prNumber: { type: "integer", minimum: 1 },
          action: { type: "string", enum: ["close", "reopen", "ready", "update_branch"] },
          rebase: { type: "boolean" },
        },
      },
    },
  ],
  handlers: {
    gh_attach_pr_files: attachTool.handler,
    gh_list_prs: async (args, ctx) => {
      const { projectId } = listPrsArgsSchema.parse(args);
      const projectLocation = requireProject(ctx, projectId).location;
      await requireGh(ctx, projectLocation);
      await ctx.gitState?.refreshProjectPullRequests(projectId, { afterMutation: true });
      const result = await ctx.supervisor.ghListPullRequests({ projectLocation });
      return { projectId, count: result.pullRequests.length, ...result };
    },
    gh_get_pr: async (args, ctx) => {
      const { projectId, prNumber, include, waitForChecks, waitForMergeQueue, waitTimeoutSeconds } =
        getPrArgsSchema.parse(args);
      const projectLocation = requireProject(ctx, projectId).location;
      await requireGh(ctx, projectLocation);
      const want = new Set(include ?? ["details"]);
      const observe = async () => {
        const result = await ctx.supervisor.ghGetPrDetails({ projectLocation, prNumber });
        if (result.pr)
          ctx.gitState?.applyObservedPullRequest(
            { projectId, headBranch: result.details.headBranch },
            result.pr,
            result.details,
          );
        return result;
      };
      let observed = await observe();
      const observedHead = observed.pr?.headSha;
      const observedBranch = observed.details.headBranch;
      const timeoutMs = (waitTimeoutSeconds ?? APP_CONTROLS_PR_CHECKS_WAIT_DEFAULT_SECONDS) * 1_000;
      const deadline = Date.now() + timeoutMs;
      const waiting = Boolean(waitForChecks || waitForMergeQueue);
      const readChecks = async () =>
        (
          await ctx.supervisor.ghGetPrChecks({
            projectLocation,
            branch: observed.details.headBranch,
          })
        ).checks;
      // Details land the head branch checks need; non-waiting includes run concurrently.
      const [checks, prefetchedFiles, prefetchedDiff] = await Promise.all([
        waitForChecks
          ? waitForPrChecks(ctx, readChecks, timeoutMs)
          : want.has("checks")
            ? readChecks().then((list) => ({ checks: list, note: undefined }))
            : undefined,
        !waiting && want.has("files")
          ? ctx.supervisor.ghGetPrFiles({ projectLocation, prNumber })
          : undefined,
        !waiting && want.has("diff")
          ? ctx.supervisor.ghGetPrDiff({ projectLocation, prNumber })
          : undefined,
      ]);
      // The pull request state read before a wait is stale once the checks settle.
      if (waitForChecks && !ctx.requestSignal?.aborted) observed = await observe();
      const checksSummary = checks ? summarizePrChecks(checks.checks) : undefined;
      const checksSettled = Boolean(
        checksSummary && checksSummary.total > 0 && checksSummary.pending === 0,
      );
      const headUnchanged =
        observedHead === observed.pr?.headSha && observedBranch === observed.details.headBranch;
      const shouldWaitForMergeQueue =
        Boolean(waitForMergeQueue) &&
        !ctx.requestSignal?.aborted &&
        headUnchanged &&
        (!waitForChecks || (checksSettled && checksSummary?.failed === 0));
      const queueWait = shouldWaitForMergeQueue
        ? await waitForPrMergeQueue(
            ctx,
            observe,
            observed,
            observedHead,
            observedBranch,
            Math.max(0, deadline - Date.now()),
          )
        : undefined;
      if (queueWait) observed = queueWait.result;
      const { details, pr, isMergeQueueEnabled, isInMergeQueue } = observed;
      const out: Record<string, unknown> = {
        projectId,
        prNumber,
        details,
        ...(pr ? { pr } : {}),
        ...(typeof isMergeQueueEnabled === "boolean" ? { isMergeQueueEnabled } : {}),
        ...(typeof isInMergeQueue === "boolean" ? { isInMergeQueue } : {}),
      };
      if (waiting && (observedHead !== pr?.headSha || observedBranch !== details.headBranch)) {
        return {
          ...out,
          ...(waitForChecks
            ? {
                checks: [],
                checksSummary: summarizePrChecks([]),
                checksSettled: false,
                checksNote:
                  "PR head changed during the wait. Verify the new head before checking CI again.",
              }
            : {}),
          ...(queueWait
            ? {
                mergeQueueSettled: queueWait.settled,
                mergeQueueOutcome: queueWait.outcome,
                ...(queueWait.note ? { mergeQueueNote: queueWait.note } : {}),
              }
            : {}),
        };
      }
      if (checks && checksSummary) {
        out.checks = checks.checks;
        out.checksSummary = checksSummary;
        if (waitForChecks) {
          out.checksSettled = checksSettled;
          if (checks.note) out.checksNote = checks.note;
        }
      }
      if (queueWait) {
        out.mergeQueueSettled = queueWait.settled;
        out.mergeQueueOutcome = queueWait.outcome;
        if (queueWait.note) out.mergeQueueNote = queueWait.note;
      }
      const [files, diff] = waiting
        ? await Promise.all([
            want.has("files")
              ? ctx.supervisor.ghGetPrFiles({ projectLocation, prNumber })
              : undefined,
            want.has("diff")
              ? ctx.supervisor.ghGetPrDiff({ projectLocation, prNumber })
              : undefined,
          ])
        : [prefetchedFiles, prefetchedDiff];
      if (files) out.files = files.files;
      if (diff) {
        const capped = capDiff(diff.diff);
        out.diff = capped.diff;
        if (capped.truncated) {
          out.diffTruncated = true;
          out.diffNote = capped.note;
        }
      }
      return out;
    },
    gh_create_pr: async (args, ctx) => {
      const { projectId, worktreePath, branch, baseBranch, title, body, draft, attachments } =
        createPrArgsSchema.parse(args);
      const project = requireProject(ctx, projectId);
      // Validates worktreePath against the project's worktree set before use.
      const projectLocation = await resolveLocation(ctx, projectId, worktreePath);
      await requireGh(ctx, projectLocation);
      // The gh RPC needs a concrete base branch. When the caller omits it and the
      // PR is from a worktree, infer it from the worktree's source branch.
      let resolvedBase = baseBranch;
      if (!resolvedBase && worktreePath) {
        const [{ sourceBranch }, branches] = await Promise.all([
          ctx.supervisor.gitGetWorktreeSourceBranch({
            projectLocation: project.location,
            branch,
          }),
          ctx.supervisor.gitListBranches({
            projectLocation: project.location,
            includeRemote: true,
          }),
        ]);
        resolvedBase = sourceBranch
          ? branchNameFromRemoteRef(sourceBranch, branches.branches)
          : undefined;
      }
      if (!resolvedBase) {
        throw new Error(
          "baseBranch is required: could not infer the base branch to open the PR against. Pass baseBranch explicitly.",
        );
      }
      const pr = await ctx.supervisor.ghCreatePr({
        projectLocation,
        branch,
        baseBranch: resolvedBase,
        title,
        body,
        isDraft: draft ?? false,
      });
      ctx.gitState?.applyObservedPullRequest({ projectId, headBranch: branch }, pr, undefined, {
        replaceBranch: true,
      });
      let attachmentWarning;
      if (attachments) {
        try {
          await requireAppRuntime(ctx).call("forgeAttachPrFiles", {
            ...ctx.reviewScope,
            projectLocation,
            prNumber: pr.number,
            attachments,
          });
        } catch (error) {
          attachmentWarning =
            `PR created. Check its body and retry missing uploads with ${ctx.reviewScope ? "review_attach_pr_files" : "gh_attach_pr_files"} in the same scope. ` +
            String(error);
        }
      }
      return {
        projectId,
        ...(attachmentWarning ? { attachmentWarning } : {}),
        created: true,
        pr,
        ...(await syncPullRequest(ctx, projectId, pr.number)),
      };
    },
    gh_pr_comment: async (args, ctx) => {
      const { projectId, prNumber, body } = commentArgsSchema.parse(args);
      const projectLocation = requireProject(ctx, projectId).location;
      await requireGh(ctx, projectLocation);
      const comment = await ctx.supervisor.ghPostPrComment({ projectLocation, prNumber, body });
      return {
        projectId,
        prNumber,
        posted: true,
        comment,
        ...(await syncPullRequest(ctx, projectId, prNumber)),
      };
    },
    gh_merge_pr: async (args, ctx) => {
      const { projectId, prNumber, method, expectedHeadSha, auto } = mergePrArgsSchema.parse(args);
      const projectLocation = requireProject(ctx, projectId).location;
      await requireGh(ctx, projectLocation);
      const mergeMethod = method ?? ctx.settings.read().prMergeMethod;
      const payload = {
        projectLocation,
        prNumber,
        method: mergeMethod,
        admin: false,
      };
      if (auto)
        await requireAppRuntime(ctx).call("forgeSetPrAutoMerge", {
          ...ctx.reviewScope,
          projectLocation,
          prNumber,
          enabled: auto === "enable",
          method: mergeMethod,
          ...(expectedHeadSha ? { expectedHeadSha } : {}),
        });
      else if (expectedHeadSha)
        await ctx.supervisor.ghMergePrAtHead({ ...payload, expectedHeadSha });
      else await ctx.supervisor.ghMergePr(payload);
      const state = await syncPullRequest(ctx, projectId, prNumber);
      return {
        projectId,
        prNumber,
        method: mergeMethod,
        ...(state.pr ? { merged: state.pr.state === "merged" } : {}),
        ...state,
      };
    },
    gh_update_pr: async (args, ctx) => {
      const { projectId, prNumber, action, rebase } = updatePrArgsSchema.parse(args);
      const projectLocation = requireProject(ctx, projectId).location;
      await requireGh(ctx, projectLocation);
      switch (action) {
        case "close":
          await ctx.supervisor.ghClosePr({ projectLocation, prNumber });
          break;
        case "reopen":
          await ctx.supervisor.ghReopenPr({ projectLocation, prNumber });
          break;
        case "ready":
          await ctx.supervisor.ghMarkPrReady({ projectLocation, prNumber });
          break;
        case "update_branch":
          await ctx.supervisor.ghUpdatePrBranch({
            projectLocation,
            prNumber,
            rebase: rebase ?? false,
          });
          break;
      }
      return {
        projectId,
        prNumber,
        action,
        done: true,
        ...(await syncPullRequest(ctx, projectId, prNumber)),
      };
    },
  },
};

export async function syncPullRequest(
  ctx: AppControlsToolContext,
  projectId: string,
  prNumber: number,
): Promise<Partial<GhGetPrDetailsResult> & { syncWarning?: string }> {
  let syncWarning: string | undefined;
  try {
    await ctx.gitState?.refreshProjectPullRequests(projectId, { afterMutation: true });
  } catch (error) {
    ctx.reportError?.(error);
    syncWarning =
      "The PR operation completed, but refreshing Poracode's open PR list failed. Refresh the review list without repeating the operation.";
  }
  try {
    const result = await ctx.supervisor.ghGetPrDetails({
      projectLocation: requireProject(ctx, projectId).location,
      prNumber,
    });
    if (result.pr) {
      ctx.gitState?.applyObservedPullRequest(
        { projectId, headBranch: result.details.headBranch },
        result.pr,
        result.details,
      );
    }
    return { ...result, ...(syncWarning ? { syncWarning } : {}) };
  } catch (error) {
    ctx.reportError?.(error);
    return {
      syncWarning:
        "The operation completed, but refreshing Poracode's PR state failed. Refresh the review without repeating the operation.",
    };
  }
}

/** Legacy tool names also dispatch through the host's review integration. */
async function requireGh(
  ctx: AppControlsToolContext,
  projectLocation: ProjectLocation,
): Promise<void> {
  const { available } = await ctx.supervisor.ghCheckAvailable({ projectLocation });
  if (!available) {
    throw new Error(
      "The source host integration is unavailable or not authenticated in this project's runtime. Configure the matching source host CLI or scoped credentials.",
    );
  }
}
