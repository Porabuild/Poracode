import { z } from "zod";
import { catalogItemTooLargeBodySchema } from "@/shared/remote/catalogReadContract";
import { historyItemTooLargeBodySchema } from "@/shared/remote/historyReadContract";
import { legacyReadTooLargeBodySchema } from "@/shared/remote/legacyReadContract";
import { IMAGE_PREVIEW_MAX_ENTRY_BYTES } from "../remote/server/imagePreview";

const nativeImagePath = z.array(z.union([z.string(), z.number().int().nonnegative()]));
const nativeImage = z.object({
  path: nativeImagePath,
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive(),
});
export const nativeVerifiedImagesSchema = z.array(
  nativeImage.extend({
    mime: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  }),
);
export const nativePreviewRequestsSchema = z
  .array(
    nativeImage.extend({
      key: z.string().min(1).max(IMAGE_PREVIEW_MAX_ENTRY_BYTES),
      threadId: z.string().min(1),
      itemId: z.string().min(1),
    }),
  )
  .max(32);

export class DatabaseReadUnavailableError extends Error {
  readonly retryAfterMs = 250;
  constructor(message: string) {
    super(message);
    this.name = "DatabaseReadUnavailableError";
  }
}

const errorMessage = z.string().max(8192);
export const databaseReadFailureSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("legacy-too-large"), body: legacyReadTooLargeBodySchema }),
  z.strictObject({ kind: z.literal("history-too-large"), body: historyItemTooLargeBodySchema }),
  z.strictObject({ kind: z.literal("catalog-too-large"), body: catalogItemTooLargeBodySchema }),
  z.strictObject({
    kind: z.literal("catalog-cursor"),
    resource: z.enum(["thread", "project"]),
    message: errorMessage,
  }),
  z.strictObject({ kind: z.literal("history-cursor"), message: errorMessage }),
  z.strictObject({
    kind: z.literal("http"),
    code: z.string(),
    status: z.number().int().min(400).max(599),
    message: errorMessage,
    retryAfterMs: z.number().nonnegative().optional(),
  }),
  z.strictObject({
    kind: z.literal("error"),
    name: z.string(),
    message: errorMessage,
    code: z.string().optional(),
  }),
]);
export type DatabaseReadFailure = z.infer<typeof databaseReadFailureSchema>;
