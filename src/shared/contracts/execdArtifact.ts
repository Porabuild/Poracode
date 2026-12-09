import { z } from "zod";
import { EXECD_SERVICE_HELPER_VERSION, EXECD_SERVICE_PROTOCOL_VERSION } from "./execd.ts";

// Independently staged experimental executor. Version fields declare the
// expected contract, not native qualification of every target. Cross targets
// may have only structural checks; the selected executor must still pass its
// runtime ready handshake. The artifact layout is unchanged for protocol v3;
// old protocol/helper versions are refused, not migrated or re-adopted.
export const EXECD_MANIFEST_VERSION = 1;
export const EXECD_MAX_BYTES = 8 * 1024 * 1024;
// v1 names the artifact layout, not the executor's wire protocol.
export const EXECD_FILENAME = "execd-v1.exe";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const artifact = (relativePath: string) =>
  z.strictObject({
    relativePath: z.literal(relativePath),
    bytes: z.int().positive().max(EXECD_MAX_BYTES),
    sha256: digest,
  });
export const execdManifestSchema = z.strictObject({
  formatVersion: z.literal(EXECD_MANIFEST_VERSION),
  protocolVersion: z.literal(EXECD_SERVICE_PROTOCOL_VERSION),
  helperVersion: z.literal(EXECD_SERVICE_HELPER_VERSION),
  sourceSha256: digest,
  targets: z
    .strictObject({
      "win32-x64": artifact(`win32-x64/${EXECD_FILENAME}`).optional(),
      "win32-arm64": artifact(`win32-arm64/${EXECD_FILENAME}`).optional(),
    })
    .refine((targets) => Object.values(targets).some(Boolean), "A staged target is required."),
});
export type ExecdManifest = z.infer<typeof execdManifestSchema>;
export type ExecdTarget = keyof ExecdManifest["targets"];
