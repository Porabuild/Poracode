import { z } from "zod";

// Read-only export child protocol: `poracode-hostdb-writer --export-session`
// streams the export JSON document to stdout and reports progress as one
// JSON object per stderr line. No provider or public remote protocol.
export const sessionExportReadySchema = z.strictObject({
  kind: z.literal("ready"),
});
export const sessionExportCompleteSchema = z.strictObject({
  kind: z.literal("complete"),
  bytes: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const sessionExportErrorSchema = z.strictObject({
  kind: z.literal("error"),
  code: z.enum(["not_found", "export_failed", "bad_request"]),
  message: z.string().min(1),
});
export const sessionExportStderrSchema = z.discriminatedUnion("kind", [
  sessionExportReadySchema,
  sessionExportCompleteSchema,
  sessionExportErrorSchema,
]);
export type SessionExportStderrMessage = z.infer<typeof sessionExportStderrSchema>;
