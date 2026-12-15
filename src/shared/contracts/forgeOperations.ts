import { z } from "zod";
import { forgeAccountRefSchema } from "./forge";
import {
  ghCreatePrPayloadSchema,
  ghGetPrForBranchPayloadSchema,
  ghListPrsPayloadSchema,
  ghListPullRequestsPayloadSchema,
  ghMergePrPayloadSchema,
  ghMergePrAtHeadPayloadSchema,
  ghClosePrPayloadSchema,
  ghReopenPrPayloadSchema,
  ghMarkPrReadyPayloadSchema,
  ghUpdatePrBranchPayloadSchema,
  ghGetPrChecksPayloadSchema,
  ghGetPrFilesPayloadSchema,
  ghGetPrDiffPayloadSchema,
  ghGetPrDetailsPayloadSchema,
  ghPostPrCommentPayloadSchema,
  ghSubmitPrReviewPayloadSchema,
  prMergeMethodSchema,
} from "./github";
import { projectLocationSchema } from "./common";

// Account-scoped calls use distinct procedure names. A pre-forge supervisor
// must reject them instead of stripping the account and acting as another user.
const account = {
  forgeAccount: forgeAccountRefSchema.optional(),
  forgeRepository: z.string().min(1).optional(),
};
export const forgeCreatePrPayloadSchema = ghCreatePrPayloadSchema.extend(account);
export const forgeGetPrForBranchPayloadSchema = ghGetPrForBranchPayloadSchema.extend(account);
export const forgeListPrsPayloadSchema = ghListPrsPayloadSchema.extend(account);
export const forgeListPullRequestsPayloadSchema = ghListPullRequestsPayloadSchema.extend(account);
export const forgeMergePrPayloadSchema = ghMergePrPayloadSchema.extend(account);
export const forgeMergePrAtHeadPayloadSchema = ghMergePrAtHeadPayloadSchema.extend(account);
export const forgeClosePrPayloadSchema = ghClosePrPayloadSchema.extend(account);
export const forgeReopenPrPayloadSchema = ghReopenPrPayloadSchema.extend(account);
export const forgeMarkPrReadyPayloadSchema = ghMarkPrReadyPayloadSchema.extend(account);
export const forgeUpdatePrBranchPayloadSchema = ghUpdatePrBranchPayloadSchema.extend(account);
export const forgeGetPrChecksPayloadSchema = ghGetPrChecksPayloadSchema.extend(account);
export const forgeGetPrFilesPayloadSchema = ghGetPrFilesPayloadSchema.extend(account);
export const forgeGetPrDiffPayloadSchema = ghGetPrDiffPayloadSchema.extend(account);
export const forgeGetPrDetailsPayloadSchema = ghGetPrDetailsPayloadSchema.extend(account);
export const forgePostPrCommentPayloadSchema = ghPostPrCommentPayloadSchema.extend(account);
export const forgeSubmitPrReviewPayloadSchema = ghSubmitPrReviewPayloadSchema.extend(account);
export type ForgeCreatePrPayload = z.infer<typeof forgeCreatePrPayloadSchema>;
export type ForgeGetPrForBranchPayload = z.infer<typeof forgeGetPrForBranchPayloadSchema>;
export type ForgeListPrsPayload = z.infer<typeof forgeListPrsPayloadSchema>;
export type ForgeListPullRequestsPayload = z.infer<typeof forgeListPullRequestsPayloadSchema>;
export type ForgeMergePrPayload = z.infer<typeof forgeMergePrPayloadSchema>;
export type ForgeMergePrAtHeadPayload = z.infer<typeof forgeMergePrAtHeadPayloadSchema>;
export type ForgeClosePrPayload = z.infer<typeof forgeClosePrPayloadSchema>;
export type ForgeReopenPrPayload = z.infer<typeof forgeReopenPrPayloadSchema>;
export type ForgeMarkPrReadyPayload = z.infer<typeof forgeMarkPrReadyPayloadSchema>;
export type ForgeUpdatePrBranchPayload = z.infer<typeof forgeUpdatePrBranchPayloadSchema>;
export type ForgeGetPrChecksPayload = z.infer<typeof forgeGetPrChecksPayloadSchema>;
export type ForgeGetPrFilesPayload = z.infer<typeof forgeGetPrFilesPayloadSchema>;
export type ForgeGetPrDiffPayload = z.infer<typeof forgeGetPrDiffPayloadSchema>;
export type ForgeGetPrDetailsPayload = z.infer<typeof forgeGetPrDetailsPayloadSchema>;
export type ForgePostPrCommentPayload = z.infer<typeof forgePostPrCommentPayloadSchema>;
export type ForgeSubmitPrReviewPayload = z.infer<typeof forgeSubmitPrReviewPayloadSchema>;

const scopedPr = {
  projectLocation: projectLocationSchema,
  prNumber: z.number().int().min(1),
  ...account,
};

export const PR_ATTACHMENT_MAX_FILES = 20;

/**
 * A file inside the checkout to upload to a pull request. The path is relative
 * to the checkout; `#` separates the path from the alt text on the host CLI.
 */
export const prAttachmentSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^#\r\n]+$/u),
  alt: z
    .string()
    .min(1)
    .max(300)
    .regex(/^[^\r\n]+$/u)
    .optional(),
});
export type PrAttachment = z.infer<typeof prAttachmentSchema>;

/** Uploads images or videos and appends them to the pull request body. */
export const forgeAttachPrFilesPayloadSchema = z.object({
  ...scopedPr,
  attachments: z.array(prAttachmentSchema).min(1).max(PR_ATTACHMENT_MAX_FILES),
});
export type ForgeAttachPrFilesPayload = z.infer<typeof forgeAttachPrFilesPayloadSchema>;

/** Turns merge-when-requirements-pass on or off. `method` applies when enabling. */
export const forgeSetPrAutoMergePayloadSchema = z.object({
  ...scopedPr,
  enabled: z.boolean(),
  method: prMergeMethodSchema.optional(),
  expectedHeadSha: z
    .string()
    .regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/)
    .optional(),
});
export type ForgeSetPrAutoMergePayload = z.infer<typeof forgeSetPrAutoMergePayloadSchema>;
