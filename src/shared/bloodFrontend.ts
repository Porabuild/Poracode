import { z } from "zod";
import { settingsMutationSchema } from "./settingsTransactions";

export const BLOOD_FRONTEND_NAME = "poracode-blood-frontend" as const;
export const BLOOD_FRONTEND_MANIFEST_FORMAT_VERSION = 1 as const;
// v1 keeps the original handshake. Bootstrap additions are optional, and
// older peers ignore unknown updateStatus/updateAction lines after ready.
// PORACODE_BLOOD_PRIVACY_V1=1 enables private privacy-v1 and picker-v1
// messages after ready. Only the initial picker push uses id 0. Each settings
// line is bounded to 16 KiB, updateAction retains its 1024-character cap.
// A child without this capability keeps desktop consent locked.
export const BLOOD_FRONTEND_PROTOCOL_VERSION = 1 as const;
export const BLOOD_FRONTEND_MAX_BYTES = 256 * 1024 * 1024;
export const BLOOD_FRONTEND_SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
export const BLOOD_FRONTEND_STDIN_LINE_MAX = 16384;
export const BLOOD_FRONTEND_HELLO_TIMEOUT_MS = 4500;
export const BLOOD_FRONTEND_HANDSHAKE_TIMEOUT_MS = 5000;
export const BLOOD_FRONTEND_STABILITY_WINDOW_MS = 5000;

export const BLOOD_FRONTEND_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "darwin-universal",
  "linux-x64",
  "linux-arm64",
  "win32-x64",
] as const;

export const bloodFrontendTargetSchema = z.enum(BLOOD_FRONTEND_TARGETS);
export type BloodFrontendTarget = z.infer<typeof bloodFrontendTargetSchema>;

export const bloodFrontendArtifactSchema = z.object({
  relativePath: z.string().min(1),
  bytes: z.number().int().positive().max(BLOOD_FRONTEND_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type BloodFrontendArtifact = z.infer<typeof bloodFrontendArtifactSchema>;

export const bloodFrontendManifestSchema = z
  .object({
    formatVersion: z.literal(BLOOD_FRONTEND_MANIFEST_FORMAT_VERSION),
    frontend: z.literal(BLOOD_FRONTEND_NAME),
    frontendVersion: z.string().regex(BLOOD_FRONTEND_SEMVER_RE),
    protocolVersion: z.literal(BLOOD_FRONTEND_PROTOCOL_VERSION),
    targets: z.array(bloodFrontendTargetSchema).min(1),
    artifacts: z.record(z.string(), bloodFrontendArtifactSchema),
    builtAt: z.string().optional(),
    gitSha: z.string().optional(),
  })
  .refine(
    ({ targets, artifacts }) =>
      new Set(targets).size === targets.length &&
      Object.keys(artifacts).length === targets.length &&
      targets.every(
        (target) =>
          artifacts[target]?.relativePath ===
          `${target}/${BLOOD_FRONTEND_NAME}${target === "win32-x64" ? ".exe" : ""}`,
      ),
    "Expected one canonical artifact path per target",
  );
export type BloodFrontendManifest = z.infer<typeof bloodFrontendManifestSchema>;

export const bloodFrontendHelloSchema = z.object({
  frontend: z.literal(BLOOD_FRONTEND_NAME),
  frontendVersion: z.string().regex(BLOOD_FRONTEND_SEMVER_RE),
  protocolVersion: z.literal(BLOOD_FRONTEND_PROTOCOL_VERSION),
  platform: z.string().min(1),
  arch: z.string().min(1),
});
export type BloodFrontendHello = z.infer<typeof bloodFrontendHelloSchema>;

export const bloodFrontendReadyMessageSchema = z.object({
  type: z.literal("ready"),
  protocolVersion: z.literal(BLOOD_FRONTEND_PROTOCOL_VERSION),
  pid: z.number().int().positive().optional(),
});
export type BloodFrontendReadyMessage = z.infer<typeof bloodFrontendReadyMessageSchema>;

export const bloodFrontendUpdateActionSchema = z.strictObject({
  type: z.literal("updateAction"),
  action: z.enum(["check", "download", "install"]),
});

export const bloodFrontendUpdateStatusSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("checking") }),
  z.object({ type: z.literal("update-not-available") }),
  z.object({ type: z.literal("update-available"), version: z.string().min(1) }),
  z.object({ type: z.literal("downloaded"), version: z.string().min(1) }),
  z.object({
    type: z.literal("downloading"),
    percent: z.number().finite().min(0).max(100),
    bytesPerSecond: z.number().finite().min(0).max(1e15),
    transferred: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal("error"), messageKey: z.string().default("update.operationFailed") }),
]);

export const bloodFrontendCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("bootstrap"),
    protocolVersion: z.literal(BLOOD_FRONTEND_PROTOCOL_VERSION),
    appVersion: z.string().min(1).optional(),
    electronVersion: z.string().min(1).optional(),
    channel: z.enum(["stable", "nightly"]).optional(),
    updateStatus: bloodFrontendUpdateStatusSchema.optional(),
    // Additive in v1. The delegated child can project only its own desktop
    // status onto settings. Older clients ignore unknown bootstrap fields.
    experimentalRuntime: z
      .object({
        frontendAvailable: z.literal(true),
        activeFrontend: z.literal("blood"),
        requestedFrontend: z.literal("blood"),
        frontendEnvironmentOverride: z.boolean(),
        frontendVersion: z.string().regex(BLOOD_FRONTEND_SEMVER_RE).optional(),
      })
      .optional(),
    desktopControl: z
      .object({
        version: z.literal(1),
        port: z.number().int().min(1).max(65535),
        token: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .optional(),
    pairingUrl: z
      .string()
      .max(BLOOD_FRONTEND_STDIN_LINE_MAX)
      .refine((value) => {
        // Match shell_desktop's loopback_pairing. Never delegate a remote link.
        const url = URL.parse(value);
        if (!url || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?#/u.test(value))
          return false;
        const params = new URLSearchParams(url.hash.slice(1));
        return (
          !!params.get("token")?.trim() &&
          params.getAll("token").length === 1 &&
          !params.has("host")
        );
      }),
  }),
  z.object({ type: z.literal("updateStatus"), status: bloodFrontendUpdateStatusSchema }),
  z.object({
    type: z.literal("focus"),
  }),
]);
export type BloodFrontendCommand = z.infer<typeof bloodFrontendCommandSchema>;

export function bloodFrontendBinaryName(platform: NodeJS.Platform): string {
  return platform === "win32" ? `${BLOOD_FRONTEND_NAME}.exe` : BLOOD_FRONTEND_NAME;
}

export function bloodFrontendCandidateTargets(
  platform: NodeJS.Platform,
  arch: string,
): readonly BloodFrontendTarget[] {
  if (platform === "darwin") {
    if (arch === "arm64") return ["darwin-arm64", "darwin-universal"];
    if (arch === "x64") return ["darwin-x64", "darwin-universal"];
    return [];
  }
  if (platform === "linux") {
    if (arch === "x64") return ["linux-x64"];
    if (arch === "arm64") return ["linux-arm64"];
    return [];
  }
  if (platform === "win32") {
    if (arch === "x64") return ["win32-x64"];
    return [];
  }
  return [];
}

export function isCompatibleBloodFrontendHello(
  hello: BloodFrontendHello,
  platform: NodeJS.Platform,
  arch: string,
): boolean {
  return (
    hello.platform === platform &&
    (hello.arch === arch || (platform === "darwin" && hello.arch === "universal"))
  );
}

export const bloodFrontendConsentSchema = z
  .object({
    productAnalytics: z.boolean(),
    crashReports: z.boolean(),
    nativeCrashDumps: z.boolean(),
    consentDecided: z.literal(true),
  })
  .strict();
export const bloodFrontendPrivacyRequestSchema = z
  .object({
    type: z.literal("privacy-v1"),
    id: z.number().int().positive(),
    mutation: settingsMutationSchema.nullable(),
  })
  .strict();

export const bloodFrontendPickerRequestSchema = z
  .object({
    type: z.literal("picker-v1"),
    id: z.number().int().nonnegative(),
    change: z
      .object({
        key: z.enum(["favoriteModels", "commitDefaultAction"]),
        revision: z.number().int().positive(),
        base: z.string(),
        patch: z.record(z.string(), z.unknown()),
      })
      .strict()
      .nullable(),
  })
  .strict();
