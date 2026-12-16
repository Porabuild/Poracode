import { z } from "zod";
import type { GitWorktreeInfo, Project } from "@/shared/contracts";
import { getAsyncDatabaseWrites, type AsyncDatabaseWrites } from "./asyncWrites";
import { writeCatalog } from "./catalogIntents";

export interface DbWorktreeObservation {
  readonly owner: AsyncDatabaseWrites;
  readonly projectId: string;
  readonly location?: Project["location"] | undefined;
}
const observations = new WeakMap<AsyncDatabaseWrites, Map<string, DbWorktreeObservation>>();

/** Register before Git runs. An older response cannot reverse a newer listing
 * or apply its path repairs to a reopened profile. */
export function dbBeginWorktreeObservation(
  projectId: string,
  location?: Project["location"],
): DbWorktreeObservation {
  const owner = getAsyncDatabaseWrites();
  if (!owner) throw new Error("Worktree observations require the native host.");
  let projects = observations.get(owner);
  if (!projects) {
    projects = new Map();
    observations.set(owner, projects);
  }
  const observation = { owner, projectId, location };
  projects.set(projectId, observation);
  return observation;
}

export async function dbReconcileProjectWorktrees(
  projectId: string,
  worktrees: readonly GitWorktreeInfo[],
  observation = dbBeginWorktreeObservation(projectId),
): Promise<string[] | null> {
  const { owner, location } = observation;
  if (owner !== getAsyncDatabaseWrites() || observations.get(owner)?.get(projectId) !== observation)
    return null;
  return writeCatalog(
    "reconcile_worktree_links",
    { projectId, location, worktrees },
    z.array(z.string()).nullable(),
    (ids) => !!ids?.length,
  );
}
