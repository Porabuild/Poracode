import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/shallow";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useResponsiveMenu } from "@/renderer/components/common/ResponsiveMenuSurface";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  loadRepositoryBranches,
  useRepositoryBranchErrors,
} from "@/renderer/state/projectRepositories/repositoryBranches";
import { sharedBranches } from "@/renderer/state/projectRepositories/repositorySelection";
import { PickerBackButton } from "./PickerBackButton";
import { PickerSearch } from "./PickerSearch";
import { handleRowKeys } from "./rowKeys";
import type { RepositoryChoice } from "./useRepositoryChoices";

const MAX_LISTED = 200;

/** One branch for every repository that has it. The others keep their own. */
export function SharedBranchList(props: {
  choices: readonly RepositoryChoice[];
  onSelect: (branch: string, repositoryIds: readonly string[]) => void;
  onBack: () => void;
}) {
  const { choices, onSelect, onBack } = props;
  const { t } = useLingui();
  const { mobile } = useResponsiveMenu();
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const lists = useGitStore(
    useShallow((state) => choices.map((choice) => state.branches[choice.project.id])),
  );
  const errors = useRepositoryBranchErrors((state) => state.errors);
  const unread = choices.filter((choice) => errors[choice.project.id] !== undefined);
  const isLoading = choices.some(
    (choice, index) => lists[index] === undefined && errors[choice.project.id] === undefined,
  );
  const start = useEffectEvent(() => {
    void loadRepositoryBranches(choices.map((choice) => choice.project));
    if (!mobile) searchRef.current?.focus();
  });
  useEffect(() => start(), []);

  const wanted = search.trim().toLowerCase();
  const branches = sharedBranches(lists)
    .filter((branch) => branch.name.toLowerCase().includes(wanted))
    .slice(0, MAX_LISTED);
  const total = choices.length;

  function select(name: string) {
    onSelect(
      name,
      choices.flatMap((choice, index) =>
        lists[index]?.branches.some((branch) => branch.name === name) ? [choice.repository.id] : [],
      ),
    );
  }

  return (
    <>
      <PickerBackButton title={t`Use one branch`} onBack={onBack} />
      <PickerSearch
        ref={searchRef}
        label={t`Search branches`}
        value={search}
        onValueChange={setSearch}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && branches[0]) {
            event.preventDefault();
            select(branches[0].name);
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            rowsRef.current?.querySelector<HTMLElement>("[data-picker-row] button")?.focus();
          }
        }}
      />
      <div
        ref={rowsRef}
        role="presentation"
        className={`min-h-0 flex-1 overflow-y-auto ${mobile ? "" : "max-h-72"}`}
        onKeyDown={(event) => handleRowKeys(event, searchRef.current)}
      >
        {branches.map((branch) => {
          const { count } = branch;
          return (
            <div key={branch.name} data-picker-row="">
              <button
                type="button"
                className={`flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl px-2 text-left text-sm outline-none transition-colors hover:bg-[var(--row-hover)] focus-visible:focus-ring ${mobile ? "min-h-11" : "min-h-9"}`}
                onClick={() => select(branch.name)}
              >
                <span className="min-w-0 flex-1 truncate text-foreground">{branch.name}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted">
                  <Trans>
                    in {count} of <Plural value={total} one="# repo" other="# repos" />
                  </Trans>
                </span>
              </button>
            </div>
          );
        })}
        {isLoading ? (
          <div role="status" aria-label={t`Loading…`} className="flex justify-center py-3">
            <PixelLoader size="sm" className="text-muted" />
          </div>
        ) : branches.length === 0 ? (
          <p className="px-2 py-3 text-center text-sm text-muted">
            <Trans>No branches found</Trans>
          </p>
        ) : null}
        {unread.map((choice) => {
          const { name } = choice.repository;
          return (
            <p key={choice.repository.id} role="alert" className="px-2 py-1 text-xs text-danger">
              {t`${name}: couldn't read the branches`}
            </p>
          );
        })}
      </div>
    </>
  );
}
