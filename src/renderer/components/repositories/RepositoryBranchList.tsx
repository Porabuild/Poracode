import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  BranchListBox,
  branchOptionDomId,
  type BranchListBoxHandle,
} from "@/renderer/components/common/BranchSelector/parts/BranchListBox";
import { useBranchList } from "@/renderer/components/common/BranchSelector/parts/useBranchList";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useResponsiveMenu } from "@/renderer/components/common/ResponsiveMenuSurface";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  loadRepositoryBranches,
  useRepositoryBranchErrors,
} from "@/renderer/state/projectRepositories/repositoryBranches";
import { PickerBackButton } from "./PickerBackButton";
import { PickerSearch } from "./PickerSearch";
import type { RepositoryChoice } from "./useRepositoryChoices";

/** The branches of one repository, in place of the repository list. */
export function RepositoryBranchList(props: {
  choice: RepositoryChoice;
  onSelect: (branch: string) => void;
  onBack: () => void;
}) {
  const { choice, onSelect, onBack } = props;
  const { project, repository, base } = choice;
  const { t } = useLingui();
  const { mobile } = useResponsiveMenu();
  const [search, setSearch] = useState("");
  const [activeBranch, setActiveBranch] = useState<string | null>(null);
  const listRef = useRef<BranchListBoxHandle>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const list = useBranchList({ projectId: project.id, search });
  const isKnown = useGitStore((state) => state.branches[project.id] !== undefined);
  const failed = useRepositoryBranchErrors((state) => state.errors[project.id] !== undefined);

  // A fresh list each time: this is where a branch that just appeared is looked for.
  const open = useEffectEvent(() => {
    void loadRepositoryBranches([project], { refresh: true });
    if (!mobile) searchRef.current?.focus();
  });
  useEffect(() => open(), []);

  return (
    <>
      <PickerBackButton title={repository.name} onBack={onBack} />
      <PickerSearch
        ref={searchRef}
        label={t`Search branches`}
        value={search}
        onValueChange={setSearch}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded
        aria-controls={listboxId}
        aria-activedescendant={
          activeBranch ? branchOptionDomId(listboxId, activeBranch) : undefined
        }
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            listRef.current?.selectActive();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            listRef.current?.moveActive(event.key === "ArrowDown" ? 1 : -1);
          }
        }}
      />
      {isKnown ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <BranchListBox
            ref={listRef}
            listboxId={listboxId}
            projectId={project.id}
            items={list.items}
            hasLocal={list.hasLocal}
            hasRemote={list.hasRemote}
            currentBranch={repository.currentBranch ?? ""}
            value={base.name}
            baseBranch={base.name}
            isWorktree
            worktreeMode
            deletingBranch={null}
            worktreeBranches={list.worktreeBranches}
            branchWorktreePath={list.branchWorktreePath}
            threadsByBranch={list.threadsByBranch}
            selectionOnly
            defaultWorktreeBranch={undefined}
            onDefaultWorktreeBranchChange={undefined}
            pinnedBranches={list.pinnedBranches}
            onTogglePinned={undefined}
            onSelect={onSelect}
            onDelete={() => undefined}
            onOpenPrReview={() => undefined}
            onActiveChange={setActiveBranch}
          />
        </div>
      ) : failed ? (
        <div role="alert" className="flex items-center gap-2 px-2 py-2 text-xs text-muted">
          <span className="min-w-0 flex-1">
            <Trans>Couldn&apos;t read the branches.</Trans>
          </span>
          <Button
            size="sm"
            variant="tertiary"
            onPress={() => void loadRepositoryBranches([project], { refresh: true })}
          >
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : (
        <div role="status" aria-label={t`Loading…`} className="flex justify-center py-6">
          <PixelLoader size="sm" className="text-muted" />
        </div>
      )}
    </>
  );
}
