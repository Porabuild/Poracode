import type { ProjectLocation } from "@/shared/contracts";
import { gitStatusResultSchema } from "@/shared/contracts/gitResults";
import {
  projectRepositoriesSchema,
  ROOT_REPOSITORY_ID,
  worktreeRepositoriesSchema,
  type LaunchRepositories,
  type ProjectRepositories,
} from "@/shared/contracts/repositories";
import { isHomeProjectId } from "@/shared/homeScope";
import { RemoteClientError, type RemoteDesktopClient } from "@/shared/remote/client";
import type { RemoteProject } from "@/shared/remote";
import { REPOSITORY_ARGS_UNSUPPORTED, resolveRepositoryArguments } from "@/shared/repositoryArgs";
import { threadId } from "../ids";
import type { RouterContext } from "./context";

/** What `--repo` chose for every new thread of the launch project. */
export type LaunchRepositoryChoice = {
  readonly projectId: string;
  readonly names: readonly string[];
  readonly repositories: LaunchRepositories;
};

export type RepositoryStatus = {
  readonly name: string;
  /** Undefined for a detached HEAD. */
  readonly branch?: string;
  /** Undefined when the host could not read the repository. */
  readonly changedFiles?: number;
};

const STATUS_READS = 4;

const isUnsupported = (error: unknown) =>
  error instanceof RemoteClientError && error.code === "git_procedure_not_allowed";

/**
 * The names a new thread shows. The repository at the project folder is part of
 * every thread: it comes first among repositories added next to it, and is left
 * out when it only holds the others.
 */
function launchNames(project: ProjectRepositories, chosen: LaunchRepositories): string[] {
  const others = chosen.flatMap(({ repositoryId }) =>
    project.repositories.filter(
      (entry) => entry.id === repositoryId && entry.id !== ROOT_REPOSITORY_ID,
    ),
  );
  const holdsOthers = project.repositories.some(
    (entry) => entry.source === "found" && !entry.hidden,
  );
  const root = project.repositories.filter((entry) => entry.id === ROOT_REPOSITORY_ID);
  return [...(holdsOthers && others.length > 0 ? [] : root), ...others].map((entry) => entry.name);
}

/** Resolves `--repo` before the TUI opens. An older host would ignore the choice. */
export async function resolveLaunchRepositories(
  client: Pick<RemoteDesktopClient, "callRemoteProcedure">,
  project: RemoteProject,
  values: readonly string[],
): Promise<LaunchRepositoryChoice> {
  if (isHomeProjectId(project.id))
    throw new Error("--repo requires a project. This folder belongs to none on the host.");
  const listed = await client
    .callRemoteProcedure("listProjectRepositories", { projectId: project.id })
    .catch((error: unknown) => {
      throw isUnsupported(error) ? new Error(REPOSITORY_ARGS_UNSUPPORTED) : error;
    });
  const known = projectRepositoriesSchema.parse(listed);
  const { repositories } = resolveRepositoryArguments(values, known);
  return { projectId: project.id, names: launchNames(known, repositories), repositories };
}

export function createRepositories(ctx: RouterContext) {
  const read = async (name: string, location: ProjectLocation): Promise<RepositoryStatus> => {
    try {
      const status = gitStatusResultSchema.parse(
        await ctx.input.client.callRemoteProcedure("getGitStatus", { projectLocation: location }),
      );
      if (!status.isRepo) return { name };
      const files = [...status.staged, ...status.unstaged, ...(status.conflictFiles ?? [])];
      return {
        name,
        ...(status.branch ? { branch: status.branch } : {}),
        changedFiles: new Set(files.map((file) => file.path)).size,
      };
    } catch {
      return { name };
    }
  };

  /** The thread's repositories, or undefined when there is only one. */
  const threadRepositories = async (session: string): Promise<RepositoryStatus[] | undefined> => {
    const thread = await ctx.cachedThreadById(threadId(session));
    if (!thread || isHomeProjectId(thread.projectId)) return undefined;
    const call = (procedure: string, payload: Record<string, unknown>) =>
      ctx.input.client.callRemoteProcedure(procedure, { projectId: thread.projectId, ...payload });
    let repositories: {
      name: string;
      location: ProjectLocation;
      root: boolean;
      gone?: boolean | undefined;
    }[];
    try {
      repositories = thread.worktreePath
        ? worktreeRepositoriesSchema
            .parse(await call("listWorktreeRepositories", { worktreePath: thread.worktreePath }))
            .map((entry) => ({
              ...entry,
              root: entry.repositoryId === ROOT_REPOSITORY_ID,
              gone: entry.missing,
            }))
        : projectRepositoriesSchema
            .parse(await call("listProjectRepositories", {}))
            .repositories.filter((entry) => !entry.hidden)
            .map((entry) => ({
              ...entry,
              root: entry.id === ROOT_REPOSITORY_ID,
              gone: entry.state !== "ready",
            }));
    } catch (error) {
      if (isUnsupported(error)) return undefined;
      throw error;
    }
    if (repositories.length < 2) return undefined;
    repositories.sort((left, right) => Number(right.root) - Number(left.root));
    const rows: RepositoryStatus[] = [];
    for (let at = 0; at < repositories.length; at += STATUS_READS)
      rows.push(
        ...(await Promise.all(
          repositories
            .slice(at, at + STATUS_READS)
            .map((entry) => (entry.gone ? { name: entry.name } : read(entry.name, entry.location))),
        )),
      );
    return rows;
  };
  return { threadRepositories };
}
