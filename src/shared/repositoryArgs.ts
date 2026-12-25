import {
  ROOT_REPOSITORY_ID,
  type LaunchRepositories,
  type ProjectRepositories,
  type ProjectRepository,
} from "./contracts/repositories";

/**
 * `--repo NAME_OR_ID[@BASE_BRANCH]`, shared by the CLI and the TUI.
 *
 * Folder names, ids and branch names may all contain `@`, and ids of added
 * repositories contain `:`. So the value is matched against the repositories
 * the host lists: the longest name or id that is followed by nothing or by `@`
 * wins. `./FOLDER` means the id only, for a folder that is also another
 * repository's name; `.` is the repository at the project folder.
 */
const ROOT = ".";
const ID_PREFIX = "./";

export const REPOSITORY_ARGS_UNSUPPORTED =
  "This host does not support --repo. Update Poracode on the host and try again. No thread was started.";

/** Refuses values that no list of repositories can make valid. */
export function checkRepositoryArguments(values: readonly string[]) {
  if (values.some((value) => !value.trim() || value.startsWith("@")))
    throw new Error("--repo requires a repository name or id: --repo NAME_OR_ID[@BASE_BRANCH].");
}

const printable = (value: string) => value.replace(/\p{Cc}/gu, "?");

function printedId(repository: ProjectRepository) {
  if (repository.id === ROOT_REPOSITORY_ID) return ROOT;
  return repository.source === "added" ? repository.id : `${ID_PREFIX}${repository.id}`;
}

function matching(repositories: readonly ProjectRepository[], key: string) {
  const ids = repositories.filter((repository) => printedId(repository) === key);
  if (ids.length > 0) return ids;
  return repositories.filter(
    (repository) =>
      repository.name === key || (repository.id !== ROOT_REPOSITORY_ID && repository.id === key),
  );
}

function resolveOne(repositories: readonly ProjectRepository[], value: string) {
  for (let end = value.length; end > 0; end = value.lastIndexOf("@", end - 1)) {
    const found = matching(repositories, value.slice(0, end));
    if (found.length === 0) continue;
    if (found.length > 1)
      throw new Error(
        `--repo ${printable(value)} matches ${found.length} repositories. Use an id: ${found
          .map((repository) => printable(printedId(repository)))
          .join(", ")}`,
      );
    const baseBranch = end < value.length ? value.slice(end + 1) : undefined;
    if (baseBranch === "") throw new Error(`--repo ${printable(value)} has no branch after "@".`);
    return { repository: found[0]!, baseBranch };
  }
  const known = repositories.map((repository) => {
    const id = printedId(repository);
    return id === `${ID_PREFIX}${repository.name}`
      ? printable(repository.name)
      : `${printable(repository.name)} (${printable(id)})`;
  });
  throw new Error(
    `This project has no repository ${printable(value)}. Known repositories: ${known.join(", ")}`,
  );
}

export function resolveRepositoryArguments(
  values: readonly string[],
  project: ProjectRepositories,
): { readonly names: string[]; readonly repositories: LaunchRepositories } {
  checkRepositoryArguments(values);
  if (project.layout === "single")
    throw new Error("This project has one repository. Remove --repo.");
  const visible = project.repositories.filter((repository) => !repository.hidden);
  const chosen = values.map((value) => resolveOne(visible, value));
  const seen = new Set<string>();
  for (const { repository } of chosen) {
    const name = printable(repository.name);
    if (seen.has(repository.id)) throw new Error(`--repo names ${name} more than once.`);
    seen.add(repository.id);
    if (repository.state !== "ready")
      throw new Error(
        repository.state === "missing"
          ? `The folder of repository ${name} is missing.`
          : `Repository ${name} is not downloaded.`,
      );
  }
  return {
    names: chosen.map(({ repository }) => repository.name),
    repositories: chosen.map(({ repository, baseBranch }) => ({
      repositoryId: repository.id,
      ...(baseBranch !== undefined ? { baseBranch } : {}),
    })),
  };
}
