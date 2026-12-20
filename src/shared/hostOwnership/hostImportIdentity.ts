import { statSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import type { HostRootPaths } from "./hostRootPaths";
import { EXECUTION_CUSTODY_DATABASE_FILE } from "./hostImportFiles";

function existingIdentity(path: string): BigIntStats | undefined {
  try {
    return statSync(path, { bigint: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

/** Path canonicalization cannot distinguish bind mounts. Inspect identities
 * without opening any descriptor on a protected or SQLite-locked file. The
 * automatic desktop promotion (`promoteProfileNamespaceSource`) is the one
 * caller allowed to stage its own profile namespace; the owned root, client
 * root and lease inode stay protected in every case. */
export function assertDistinctHostImportSource(
  paths: HostRootPaths,
  source: string,
  options: { readonly promoteProfileNamespaceSource?: true } = {},
): void {
  const roots = [
    ...(options.promoteProfileNamespaceSource ? [] : [paths.profileNamespace]),
    paths.dataRoot,
    paths.electronUserDataRoot,
  ];
  // File IDs on Windows Dev Drives can exceed Number.MAX_SAFE_INTEGER.
  const directory = statSync(source, { bigint: true });
  const database = statSync(join(source, "state.sqlite"), { bigint: true });
  const executionCustody = existingIdentity(join(source, EXECUTION_CUSTODY_DATABASE_FILE));
  const protectedDatabases = roots.flatMap((root) => [
    join(root, "state.sqlite"),
    join(root, EXECUTION_CUSTODY_DATABASE_FILE),
  ]);
  if (
    executionCustody &&
    executionCustody.dev === database.dev &&
    executionCustody.ino === database.ino
  ) {
    throw new Error("Offline backup databases physically alias each other.");
  }
  const comparisons = [
    { source: directory, protected: roots },
    {
      source: database,
      protected: [...protectedDatabases, paths.leasePath, paths.dataFencePath],
    },
    ...(executionCustody
      ? [
          {
            source: executionCustody,
            protected: [...protectedDatabases, paths.leasePath, paths.dataFencePath],
          },
        ]
      : []),
  ];
  for (const comparison of comparisons) {
    for (const path of comparison.protected) {
      const target = existingIdentity(path);
      if (target && target.dev === comparison.source.dev && target.ino === comparison.source.ino) {
        throw new Error(
          "Offline backup physically aliases protected Poracode state; copy it to an independent directory first.",
        );
      }
    }
  }
}
