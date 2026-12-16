// Wire format used only by the isolated parity and timeout workers.
import { z } from "zod";
import {
  IMAGE_PREVIEW_MAX_ENTRIES,
  IMAGE_PREVIEW_MAX_BYTES,
  IMAGE_PREVIEW_MAX_ENTRY_BYTES,
} from "../remote/server/imagePreview";
import { databaseReadFailureSchema } from "./databaseReadProtocol";
import { DATABASE_READ_WORKER_PROTOCOL_VERSION } from "./databaseReadVersion.testFixtures";
export { DATABASE_READ_WORKER_PROTOCOL_VERSION } from "./databaseReadVersion.testFixtures";
export const databaseImagePreviewSchema = z
  .strictObject({
    key: z.string().min(1).max(IMAGE_PREVIEW_MAX_ENTRY_BYTES),
    preview: z
      .string()
      .min(1)
      .max(IMAGE_PREVIEW_MAX_ENTRY_BYTES)
      .regex(/^data:image\//i),
  })
  .refine(
    (entry) =>
      Buffer.byteLength(entry.key, "utf8") <= IMAGE_PREVIEW_MAX_ENTRY_BYTES &&
      Buffer.byteLength(entry.preview, "utf8") <= IMAGE_PREVIEW_MAX_ENTRY_BYTES,
  );
export const databaseImagePreviewSnapshotSchema = z
  .array(databaseImagePreviewSchema)
  .max(IMAGE_PREVIEW_MAX_ENTRIES)
  .refine(
    (entries) =>
      entries.reduce(
        (sum, entry) =>
          sum + Buffer.byteLength(entry.key, "utf8") + Buffer.byteLength(entry.preview, "utf8"),
        0,
      ) <= IMAGE_PREVIEW_MAX_BYTES,
  );

const version = z.literal(DATABASE_READ_WORKER_PROTOCOL_VERSION);
const requestId = z.number().int().positive();
export const databaseReadWorkerMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ version, kind: z.literal("ready") }),
  z.strictObject({ version, kind: z.literal("image-preview"), entry: databaseImagePreviewSchema }),
  z.strictObject({ version, kind: z.literal("result"), id: requestId, value: z.unknown() }),
  z.strictObject({
    version,
    kind: z.literal("error"),
    id: requestId,
    error: databaseReadFailureSchema,
  }),
]);
