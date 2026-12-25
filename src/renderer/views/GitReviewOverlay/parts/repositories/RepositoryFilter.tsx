import { useLingui } from "@lingui/react/macro";
import { OptionMenu } from "@/renderer/components/common/OptionMenu";
import { changedFileCount, type RepositoryChanges } from "@/renderer/hooks/useThreadRepositories";

/** Never a repository id: those are paths or `added:` ids. */
const ALL_ID = "\u0000all";

/** Shows every repository's changes, or one repository. */
export function RepositoryFilter(props: {
  repositories: readonly RepositoryChanges[];
  value: string | null;
  onChange: (repositoryId: string | null) => void;
}) {
  const { t } = useLingui();
  return (
    <OptionMenu
      placeholder={t`Repository`}
      buttonVariant="ghost"
      className="h-6 min-h-0 max-w-24 min-w-0 shrink-0 gap-1 px-2 text-xs font-normal text-muted"
      value={props.value === null ? ALL_ID : optionId(props.value)}
      options={[
        { id: ALL_ID, label: t`All repos` },
        ...props.repositories.map((entry) => {
          const count = changedFileCount(entry.status);
          return {
            id: optionId(entry.repository.id),
            label: entry.repository.name,
            ...(count > 0 ? { hint: String(count) } : {}),
          };
        }),
      ]}
      onChange={(id) => props.onChange(id === ALL_ID ? null : id.slice(OPTION_PREFIX.length))}
    />
  );
}

/** The project's own repository has an empty id, which a menu cannot select. */
const OPTION_PREFIX = "repo:";
const optionId = (repositoryId: string) => `${OPTION_PREFIX}${repositoryId}`;
