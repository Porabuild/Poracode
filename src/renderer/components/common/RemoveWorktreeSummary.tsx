import { Plural, Trans } from "@lingui/react/macro";

/** What removing a worktree takes with it; the body of every such confirmation. */
export function RemoveWorktreeSummary(props: {
  branchName: string;
  threadCount: number;
  /** Poracode did not make any of its folders, so they stay. */
  keepsAll?: boolean;
}) {
  if (props.keepsAll) {
    return props.threadCount > 0 ? (
      <Trans>
        This closes{" "}
        <Plural value={props.threadCount} one="# linked thread" other="# linked threads" />. The
        folders and branches stay.
      </Trans>
    ) : (
      <Trans>The folders and branches stay.</Trans>
    );
  }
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
