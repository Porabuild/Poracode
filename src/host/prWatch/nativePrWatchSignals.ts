import { z } from "zod";
import type { PrData, PrDetails, PrReviewThread } from "@/shared/contracts";
import { bindManagedHost } from "@/host/managedHost";
import type {
  PrWatchSignalEvaluation,
  PrWatchSignalEvaluator,
  WatchSignals,
} from "./prWatchSignals";

const issueSchema = z.enum(["BEHIND", "DIRTY", "REVIEW"]).nullable();
const passiveReplySchema = z.strictObject({ passiveBlockerKey: z.string().nullable() });
const indicesSchema = z.array(z.number().int().nonnegative()).max(20_000);
const fullReplySchema = z.strictObject({
  passiveBlockerKey: z.string().nullable(),
  failedCheckIndices: indicesSchema,
  unresolvedThreadIndices: indicesSchema,
  blockingReviewIndices: indicesSchema,
  mergeIssue: issueSchema,
  issueKey: z.string().nullable().optional(),
  autoMergeReady: z.boolean(),
});

export function createNativePrWatchSignalEvaluator(managedRoot: string): PrWatchSignalEvaluator {
  const invoke = bindManagedHost(managedRoot);
  return {
    async evaluatePassiveBlockerKey(pr) {
      const result = passiveReplySchema.parse(
        await invoke<unknown>("host.prWatch.evaluate", { pr: compactPr(pr) }),
      );
      return result.passiveBlockerKey;
    },
    async evaluate(
      pr,
      details,
      reviewThreads,
      queueEnabled = false,
    ): Promise<PrWatchSignalEvaluation> {
      const result = fullReplySchema.parse(
        await invoke<unknown>("host.prWatch.evaluate", {
          pr: compactPr(pr),
          details: compactDetails(details),
          reviewThreads: compactThreads(reviewThreads),
          queueEnabled,
        }),
      );
      validateIndices(result.failedCheckIndices, details.checks.length);
      validateIndices(result.unresolvedThreadIndices, reviewThreads.length);
      validateIndices(result.blockingReviewIndices, details.reviews.length);
      const signals: WatchSignals = {
        failedChecks: result.failedCheckIndices.map((index) => details.checks[index]!),
        unresolvedThreads: result.unresolvedThreadIndices.map((index) => reviewThreads[index]!),
        blockingReviews: result.blockingReviewIndices.map((index) => details.reviews[index]!),
        mergeIssue: result.mergeIssue,
        issueKey: result.issueKey,
      };
      return { signals, autoMergeReady: result.autoMergeReady };
    },
  };
}

function compactPr(pr: PrData): Record<string, unknown> {
  return {
    state: pr.state,
    updatedAt: pr.updatedAt,
    isDraft: pr.isDraft,
    ...(pr.headSha === undefined ? {} : { headSha: pr.headSha }),
    ...(pr.source
      ? {
          source: {
            capabilities: {
              autoMerge: pr.source.capabilities.autoMerge,
              expectedHeadMerge: pr.source.capabilities.expectedHeadMerge,
            },
          },
        }
      : {}),
    ...(pr.reviewDecision === undefined ? {} : { reviewDecision: pr.reviewDecision }),
    ...(pr.checksStatus === undefined ? {} : { checksStatus: pr.checksStatus }),
    ...(pr.mergeable === undefined ? {} : { mergeable: pr.mergeable }),
    ...(pr.mergeStateStatus === undefined ? {} : { mergeStateStatus: pr.mergeStateStatus }),
  };
}

function compactDetails(details: PrDetails): Record<string, unknown> {
  return {
    commits: details.commits.map(({ oid }) => ({ oid })),
    checks: details.checks.map(({ name, state, conclusion, completedAt }) => ({
      name,
      state,
      conclusion,
      ...(completedAt === undefined ? {} : { completedAt }),
    })),
    reviews: details.reviews.map(({ id, state }) => ({ id, state })),
  };
}

function compactThreads(reviewThreads: PrReviewThread[]): Record<string, unknown>[] {
  return reviewThreads.map((thread) => ({
    id: thread.id,
    isResolved: thread.isResolved,
    isOutdated: thread.isOutdated,
    comments: thread.comments.map(({ id }) => ({ id })),
  }));
}

function validateIndices(indices: readonly number[], length: number): void {
  let previous = -1;
  for (const index of indices) {
    if (index <= previous || index >= length)
      throw new Error("Invalid native PR watch signal indices.");
    previous = index;
  }
}
