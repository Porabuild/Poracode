import { z } from "zod";

export const helperBackendSchema = z.enum(["rust", "blood"]);
export type HelperBackend = z.infer<typeof helperBackendSchema>;

// This is an additive, read-only projection of one running host. It never
// participates in settings persistence, client cache writeback or patches.
export const experimentalRuntimeSchema = z.object({
  requestedBackend: helperBackendSchema,
  activeBackend: helperBackendSchema,
  available: z.boolean(),
  environmentOverride: z.boolean(),
  experimentalBuild: z.boolean().optional(),
  frontendAvailable: z.boolean(),
  fallbackReason: z
    .enum(["missing", "invalid", "timeout", "unavailable", "credentials", "initialization"])
    .optional(),
  failedHelper: z.string().optional(),
  helpers: z.array(
    z.object({
      helper: z.string(),
      helperVersion: z.string(),
      protocolVersion: z.number().int(),
      arch: z.string(),
      platform: z.string(),
    }),
  ),
});
export type ExperimentalRuntime = z.infer<typeof experimentalRuntimeSchema>;

export function pendingHelperRestart(saved: HelperBackend, status: ExperimentalRuntime): boolean {
  return (
    !status.environmentOverride &&
    saved !== status.activeBackend &&
    (saved === "rust" || (status.available && !status.fallbackReason))
  );
}
