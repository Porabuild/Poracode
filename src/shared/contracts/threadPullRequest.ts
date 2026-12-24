import { z } from "zod";
import {
  prMergeQueueEntrySchema,
  prMergeStateStatusSchema,
  prMergeableSchema,
  prStackMembershipSchema,
  prStateSchema,
} from "./githubResults";

export const threadPullRequestLinkSourceSchema = z.enum([
  "manual",
  "created",
  "agent",
  "branch",
  "stack",
]);
export type ThreadPullRequestLinkSource = z.infer<typeof threadPullRequestLinkSourceSchema>;

export const threadPullRequestLinkSchema = z.object({
  projectId: z.string().min(1),
  repository: z.string().min(1),
  number: z.number().int().positive(),
  url: z.string().min(1),
  source: threadPullRequestLinkSourceSchema,
  headBranch: z.string().min(1).optional(),
  baseBranch: z.string().min(1).optional(),
  title: z.string().optional(),
  state: prStateSchema.optional(),
  isDraft: z.boolean().optional(),
  isInMergeQueue: z.boolean().optional(),
  mergeQueue: prMergeQueueEntrySchema.optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  checksStatus: z.string().optional(),
  reviewDecision: z.string().optional(),
  mergeable: prMergeableSchema.optional(),
  mergeStateStatus: prMergeStateStatusSchema.optional(),
  stack: prStackMembershipSchema.optional(),
  linkedAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ThreadPullRequestLink = z.infer<typeof threadPullRequestLinkSchema>;

export const threadPullRequestSnapshotPatchSchema = z.object({
  projectId: z.string().min(1),
  repository: z.string().min(1).optional(),
  prNumber: z.number().int().positive(),
  threadId: z.string().min(1).optional(),
  headBranch: z.string().min(1).optional(),
  baseBranch: z.string().min(1).optional(),
  title: z.string().optional(),
  state: prStateSchema.optional(),
  isDraft: z.boolean().optional(),
  isInMergeQueue: z.boolean().optional(),
  mergeQueue: prMergeQueueEntrySchema.nullable().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  checksStatus: z.string().optional(),
  reviewDecision: z.string().optional(),
  mergeable: prMergeableSchema.optional(),
  mergeStateStatus: prMergeStateStatusSchema.optional(),
  stack: prStackMembershipSchema.nullable().optional(),
  updatedAt: z.string().min(1).optional(),
});
export type ThreadPullRequestSnapshotPatch = z.infer<typeof threadPullRequestSnapshotPatchSchema>;

export const linkThreadPullRequestPayloadSchema = z.object({
  threadId: z.string().min(1),
  link: threadPullRequestLinkSchema,
  force: z.boolean().optional(),
});
export type LinkThreadPullRequestPayload = z.infer<typeof linkThreadPullRequestPayloadSchema>;

export const unlinkThreadPullRequestPayloadSchema = z.object({
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  repository: z.string().min(1),
  prNumber: z.number().int().positive(),
});
export type UnlinkThreadPullRequestPayload = z.infer<typeof unlinkThreadPullRequestPayloadSchema>;

export const syncThreadPullRequestSnapshotsPayloadSchema = z.object({
  snapshots: z.array(threadPullRequestSnapshotPatchSchema).max(200),
});
export type SyncThreadPullRequestSnapshotsPayload = z.infer<
  typeof syncThreadPullRequestSnapshotsPayloadSchema
>;
