import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostBuildIdentity } from "@/shared/hostControlProtocol";
import type { ServerInstallLayout } from "./serverInstallLayout";
import { resolveServerVersion } from "./serverVersion";

const SERVER_ARTIFACT_METADATA_FILE = "server-artifact.json";

function sha256File(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

function readSourceRevision(layout: ServerInstallLayout | undefined): string | null {
  if (layout === undefined) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(join(layout.root, SERVER_ARTIFACT_METADATA_FILE), "utf8"),
    ) as { sourceRevision?: unknown };
    return typeof parsed.sourceRevision === "string" && parsed.sourceRevision.length > 0
      ? parsed.sourceRevision.slice(0, 128)
      : null;
  } catch {
    return null;
  }
}

/**
 * The identity a running server publishes on the authenticated status call. An
 * upgrader admits a candidate only when this names the exact build it staged.
 */
export function resolveRunningBuildIdentity(layout?: ServerInstallLayout): HostBuildIdentity {
  return {
    version: resolveServerVersion(layout !== undefined ? { layout } : {}).version,
    sourceRevision: readSourceRevision(layout),
    entrypointSha256: layout === undefined ? null : sha256File(join(layout.libDir, "server.cjs")),
    root: layout?.root ?? process.cwd(),
    layoutKind: layout?.kind ?? "checkout",
  };
}
