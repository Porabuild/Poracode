import { Trans } from "@lingui/react/macro";

/** What reverting a group loses. Names the repository when the project has several. */
export function RevertAllBody(props: { repositoryName: string | undefined }) {
  const { repositoryName } = props;
  return repositoryName ? (
    <Trans>
      Are you sure you want to revert all unstaged changes in <strong>{repositoryName}</strong>?
      This cannot be undone.
    </Trans>
  ) : (
    <Trans>Are you sure you want to revert all unstaged changes? This cannot be undone.</Trans>
  );
}
