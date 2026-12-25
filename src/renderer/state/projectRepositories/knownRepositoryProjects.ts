import { readStoredJson, writeStoredJson } from "@/renderer/utils/localStorage";

/**
 * Projects last seen with several repositories. It outlives a restart, so a
 * failed search does not make such a project look like one with a single
 * repository. Losing it only loses that protection until the next search.
 */
const STORAGE_KEY = "poracode-multi-repository-projects";

let known: Set<string> | undefined;

function read(): Set<string> {
  if (!known) {
    const stored = readStoredJson(STORAGE_KEY);
    known = new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : []);
  }
  return known;
}

export function wasSeenWithRepositories(projectId: string): boolean {
  return read().has(projectId);
}

export function rememberRepositories(projectId: string, hasSeveral: boolean): void {
  const projects = read();
  if (projects.has(projectId) === hasSeveral) return;
  if (hasSeveral) projects.add(projectId);
  else projects.delete(projectId);
  writeStoredJson(STORAGE_KEY, [...projects]);
}

/** Reads the stored value again, as a restart does. */
export function __reloadKnownRepositoriesForTest(options: { clear?: boolean } = {}): void {
  known = undefined;
  if (options.clear) writeStoredJson(STORAGE_KEY, []);
}
