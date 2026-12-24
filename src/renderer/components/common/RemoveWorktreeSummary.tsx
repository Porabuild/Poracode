import { Plural, Trans } from "@lingui/react/macro";

/** What removing a worktree takes with it; the body of every such confirmation. */
export function RemoveWorktreeSummary(props: { branchName: string; threadCount: number }) {
  return props.threadCount > 0 ? (
    <Trans>
      This removes the worktree on "{props.branchName}" and closes{" "}
      <Plural value={props.threadCount} one="# linked thread" other="# linked threads" />, then
      deletes the branch.
    </Trans>
  ) : (
    <Trans>This removes the worktree on "{props.branchName}", then deletes the branch.</Trans>
  );
}
