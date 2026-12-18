import { z } from "zod";
import {
  RUNTIME_CAPTURE_PROTOCOL_VERSION,
  runtimeCodeFilesSchema,
  runtimeDigestSchema,
} from "./runtimeCodeManifest.ts";

// v4 declares source, captured code and resource identities. v5 retires
// `supervisor` in favor of the on-demand `sidecarEntry` runtime entry; v6
// retires `claudeSdkProbeWorker`. Older v5 readers reject unknown entries and
// v6 readers reject retired `claudeSdkProbeWorker` / v5 manifests before
// staging or capture.
export const SSH_RUNTIME_MANIFEST_VERSION = 6 as const;

/** The production sidecar does not activate the settings reverse service. */
export const SUPERVISOR_SETTINGS_SERVICE_VERSION = 0 as const;

export const SSH_RUNTIME_ENTRY_CONFIG = {
  server: [],
  sidecarEntry: ["@sentry/node"],
  cursorSdkWorker: [],
} as const satisfies Record<string, readonly string[]>;

export type SshRuntimeEntryName = keyof typeof SSH_RUNTIME_ENTRY_CONFIG;
export const SSH_RUNTIME_ENTRY_NAMES = Object.keys(
  SSH_RUNTIME_ENTRY_CONFIG,
) as SshRuntimeEntryName[];

export const runtimeResourceIdentitySchema = z.strictObject({
  kind: z.enum(["agent-plugins", "bundled-plugins", "pty-job-owner", "execd"]),
  sha256: runtimeDigestSchema,
});
export type RuntimeResourceIdentity = z.infer<typeof runtimeResourceIdentitySchema>;

export const sshRuntimeBuildManifestSchema = z
  .strictObject({
    version: z.literal(SSH_RUNTIME_MANIFEST_VERSION),
    entry: z.enum(SSH_RUNTIME_ENTRY_NAMES as [SshRuntimeEntryName, ...SshRuntimeEntryName[]]),
    sourceHash: runtimeDigestSchema,
    captureProtocolVersion: z.literal(RUNTIME_CAPTURE_PROTOCOL_VERSION),
    settingsServiceVersion: z.union([z.literal(0), z.literal(1)]),
    files: runtimeCodeFilesSchema,
    dependencies: z.array(z.string().min(1)).max(256),
    resources: z.array(runtimeResourceIdentitySchema).max(4),
  })
  .superRefine((manifest, context) => {
    const entryExtension = manifest.entry.endsWith("Worker") ? "mjs" : "cjs";
    if (!manifest.files.some((file) => file.path === `${manifest.entry}.${entryExtension}`))
      context.addIssue({
        code: "custom",
        message: "Runtime entry is absent from its code closure.",
      });
    if (
      new Set(manifest.resources.map((resource) => resource.kind)).size !==
      manifest.resources.length
    )
      context.addIssue({ code: "custom", message: "Duplicate runtime resource declaration." });
  });

export type SshRuntimeBuildManifest = z.infer<typeof sshRuntimeBuildManifestSchema>;

export function sshRuntimeManifestFileName(entry: SshRuntimeEntryName): string {
  return `${entry}.ssh-runtime-manifest.json`;
}
