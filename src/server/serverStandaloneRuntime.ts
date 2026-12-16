import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  readStandaloneRuntimeMarker,
  standaloneNodeExecutable,
  standaloneRuntimeExecutable,
  type StandaloneRuntimeExecutable,
} from "../../scripts/server-release-install.mjs";

/**
 * The Node executable a release runs with. A legacy format-1 standalone
 * release carries its own pinned Node under `runtime/`; a native format-2
 * standalone release carries no bundled Node and falls back to `fallback`,
 * as does an ordinary npm-installed release.
 */
export function releaseNodeExecutable(
  releaseRoot: string,
  fallback: string = process.execPath,
): string {
  const marker = readStandaloneRuntimeMarker(releaseRoot);
  return (marker ? standaloneNodeExecutable(releaseRoot, marker) : null) ?? fallback;
}

/**
 * Resolved runtime executable (`native` CLI or `node` runtime) for a release,
 * falling back to `{ kind: "node", path: fallback }` for non-standalone releases.
 */
export function releaseRuntimeExecutable(
  releaseRoot: string,
  fallback: string = process.execPath,
): StandaloneRuntimeExecutable {
  const marker = readStandaloneRuntimeMarker(releaseRoot);
  return marker
    ? standaloneRuntimeExecutable(releaseRoot, marker)
    : { kind: "node", path: fallback };
}

/**
 * The Node a managed service registered under `prefix` must launch: the
 * release's own bundled Node for a legacy format-1 self-contained install, or
 * this process's Node otherwise.
 */
export function serviceNodeExecutable(prefix: string): string {
  return realpathSync.native(releaseNodeExecutable(join(prefix, "current")));
}
