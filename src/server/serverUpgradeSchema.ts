import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { UpgradeRefusedError } from "./serverUpgradeContract";

export function readProfileSchemaVersion(paths: HostRootPaths): number | null {
  const databasePath = join(paths.dataRoot, "state.sqlite");
  if (!existsSync(databasePath)) return null;
  const binary = tryResolveHostdBinary();
  if (!binary) {
    throw new Error("poracode-hostd is required to read profile schema version.");
  }
  try {
    const stdout = execFileSync(binary, ["--read-schema-version", "--database", databasePath], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    const parsed = JSON.parse(stdout) as { schemaVersion?: unknown };
    const version = parsed.schemaVersion;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
      throw new UpgradeRefusedError("The profile database reports an invalid schema version.");
    }
    return version;
  } catch (error) {
    if (error instanceof UpgradeRefusedError) throw error;
    const stderr =
      error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr
        : "";
    if (stderr.includes("error[invalid-schema-version]:")) {
      throw new UpgradeRefusedError("The profile database reports an invalid schema version.", {
        cause: error,
      });
    }
    throw error;
  }
}
