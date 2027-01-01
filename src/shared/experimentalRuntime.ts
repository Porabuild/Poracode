import { z } from "zod";

export const helperBackendSchema = z.enum(["rust", "blood"]);
export type HelperBackend = z.infer<typeof helperBackendSchema>;

export const frontendRuntimeSchema = z.enum(["electron", "blood"]);
export type FrontendRuntime = z.infer<typeof frontendRuntimeSchema>;

export const frontendFallbackReasonSchema = z.enum([
  "missing",
  "invalid",
  "timeout",
  "unavailable",
  "handshake",
  "crashed",
]);
export type FrontendFallbackReason = z.infer<typeof frontendFallbackReasonSchema>;

// This is an additive, read-only projection of one running host. It never
// participates in settings persistence, client cache writeback or patches.
export const experimentalRuntimeSchema = z.object({
  requestedBackend: helperBackendSchema,
  activeBackend: helperBackendSchema,
  available: z.boolean(),
  environmentOverride: z.boolean(),
  experimentalBuild: z.boolean().optional(),
  frontendAvailable: z.boolean(),
  requestedFrontend: frontendRuntimeSchema.optional(),
  activeFrontend: frontendRuntimeSchema.optional(),
  frontendEnvironmentOverride: z.boolean().optional(),
  frontendFallbackReason: frontendFallbackReasonSchema.optional(),
  frontendFallbackDetail: z.string().optional(),
  frontendVersion: z.string().optional(),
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

export function pendingFrontendRestart(saved: boolean, status: ExperimentalRuntime): boolean {
  if (status.frontendEnvironmentOverride) return false;
  const active: FrontendRuntime = status.activeFrontend ?? "electron";
  const desired: FrontendRuntime = saved ? "blood" : "electron";
  if (desired === active) return false;
  return desired === "electron" || (status.frontendAvailable && !status.frontendFallbackReason);
}

const defaultExperimentalRuntime: ExperimentalRuntime = {
  requestedBackend: "rust",
  activeBackend: "rust",
  available: false,
  environmentOverride: false,
  frontendAvailable: false,
  helpers: [],
};

/** Earlier delegated hosts may supply only a subset of the launch report. */
export function readExperimentalRuntime(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  return experimentalRuntimeSchema.safeParse({ ...defaultExperimentalRuntime, ...value }).data;
}

export interface BloodFrontendRuntimeStatus {
  readonly frontendAvailable: boolean;
  readonly requestedFrontend: FrontendRuntime;
  readonly activeFrontend: FrontendRuntime;
  readonly frontendEnvironmentOverride: boolean;
  readonly frontendFallbackReason?: FrontendFallbackReason;
  readonly frontendFallbackDetail?: string;
  readonly frontendVersion?: string;
}

/**
 * Merges desktop-owned Blood Frontend runtime projection onto the hostd-returned
 * `experimentalRuntime` without overwriting any backend helper fields.
 */
export function mergeBloodFrontendRuntime(
  base: ExperimentalRuntime | undefined,
  frontend: BloodFrontendRuntimeStatus | null | undefined,
): ExperimentalRuntime | undefined {
  if (!frontend) return base;
  const shouldSynthesize =
    frontend.frontendAvailable ||
    frontend.frontendFallbackReason !== undefined ||
    frontend.activeFrontend === "blood" ||
    frontend.frontendEnvironmentOverride;
  if (!base && !shouldSynthesize) return undefined;

  const {
    frontendAvailable: _fa,
    requestedFrontend: _rf,
    activeFrontend: _af,
    frontendEnvironmentOverride: _feo,
    frontendFallbackReason: _ffr,
    frontendFallbackDetail: _ffd,
    frontendVersion: _fv,
    ...backendFields
  } = base ?? defaultExperimentalRuntime;

  return {
    ...backendFields,
    frontendAvailable: frontend.frontendAvailable,
    requestedFrontend: frontend.requestedFrontend,
    activeFrontend: frontend.activeFrontend,
    frontendEnvironmentOverride: frontend.frontendEnvironmentOverride,
    ...(frontend.frontendFallbackReason
      ? { frontendFallbackReason: frontend.frontendFallbackReason }
      : {}),
    ...(frontend.frontendFallbackDetail
      ? { frontendFallbackDetail: frontend.frontendFallbackDetail }
      : {}),
    ...(frontend.frontendVersion ? { frontendVersion: frontend.frontendVersion } : {}),
  };
}
