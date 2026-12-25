/** Says which repository an action changes: "Commit · api". */
export function withRepositoryName(label: string, repositoryName: string | undefined): string {
  return repositoryName ? `${label} · ${repositoryName}` : label;
}
