import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronDown, GitBranch, GitFork, Search } from "lucide-react";
import { toast, Tooltip } from "@heroui/react";
import type { GitBranchInfo } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { refreshGitRefs } from "@/renderer/state/gitRefs";
import { useGitStore } from "@/renderer/state/gitStore";
import { prefetchBranchPrData, refreshGitProject } from "@/renderer/state/gitRefresh";
import { buildBranchNamePrKey } from "@/renderer/state/gitSelectors";
import { usePanelStore } from "@/renderer/state/panelStore";
import { openNewThreadInWorktree } from "@/renderer/actions/threadActions";
import { deleteWorktreeGroup, linkedWorktreeThreadIds } from "@/renderer/actions/worktreeActions";
import type { SwitchBranchOptions } from "@/renderer/actions/switchBranch";
import { toggleProjectPinnedBranch } from "@/renderer/actions/projectActions";
import { Button } from "../Button";
import { ConfirmDialog } from "../ConfirmDialog";
import type { RepositoryWorkConsent } from "@/renderer/state/projectRepositories/worktreeRemoval";
import { RemoveWorktreeDialog } from "@/renderer/components/repositories/RemoveWorktreeDialog";
import { ResponsiveMenuSurface } from "../ResponsiveMenuSurface";
import { useBranchList } from "./parts/useBranchList";
import {
  BranchListBox,
  branchOptionDomId,
  type BranchListBoxHandle,
  type OpenPrReviewArgs,
} from "./parts/BranchListBox";
import { BranchFooterActions } from "./parts/BranchFooterActions";
import { generateWorktreeBranch } from "@/shared/worktreeBranch";
import type { BranchSelection } from "./parts/types";
import { getBasename } from "@/shared/pathUtils";

export type { BranchSelection };

interface PendingDelete {
  branch: GitBranchInfo;
  worktreePath?: string;
  threadIds: string[];
}

/** A branch picked for this checkout while a linked worktree holds it. */
interface HeldBranch {
  branch: string;
  worktreePath: string;
}

export interface BranchSelectorProps {
  projectId: string;
  currentBranch: string;
  value: string;
  isWorktree?: boolean | undefined;
  baseBranch?: string | undefined;
  worktreeMode?: boolean;
  onWorktreeModeChange?: (value: boolean) => void;
  onSelect?: (selection: BranchSelection) => void;
  onSwitchBranch?: (branch: string, createNew: boolean, options?: SwitchBranchOptions) => void;
  isDisabled?: boolean;
  trigger?: ReactNode;
  hideWorktreeToggle?: boolean;
  /** Show the "Move changes to a new worktree" action in the popover footer. */
  showMoveBranchAction?: boolean;
  /** Project copy patterns to preserve when moving the current branch. */
  moveBranchCopyIgnoredPatterns?: string[];
  popoverPlacement?: "top" | "bottom";
  forceHideLabel?: boolean;
  collapseTier?: number;
  iconOnly?: boolean;
  /** Hide the leading branch/fork glyph on the trigger (e.g. when a sibling control already shows it). */
  hideTriggerIcon?: boolean;
  /** Render a shorter trigger for secondary control rows. */
  compact?: boolean;
  /** Override PR badge navigation when the selector is embedded outside the desktop shell. */
  onOpenPrReview?: (args: OpenPrReviewArgs) => void;
  /** Restrict the menu to searchable branch selection without PR, delete, create, or worktree actions. */
  selectionOnly?: boolean;
  /** Branch row set as the project's default worktree base. */
  defaultWorktreeBranch?: string | undefined;
  /** Shows a default toggle on each row while choosing a worktree base. */
  onDefaultWorktreeBranchChange?: ((branch: string | undefined) => void) | undefined;
  className?: string;
}

export function BranchSelector(props: BranchSelectorProps) {
  const {
    projectId,
    currentBranch,
    value,
    isWorktree,
    baseBranch,
    worktreeMode = false,
    onWorktreeModeChange,
    onSelect,
    onSwitchBranch,
    isDisabled,
    trigger,
    hideWorktreeToggle,
    showMoveBranchAction = false,
    moveBranchCopyIgnoredPatterns,
    popoverPlacement = "top",
    forceHideLabel = false,
    collapseTier,
    iconOnly = false,
    hideTriggerIcon = false,
    compact = false,
    onOpenPrReview,
    selectionOnly = false,
    defaultWorktreeBranch,
    onDefaultWorktreeBranchChange,
  } = props;
  const triggerIconSize = compact ? "size-3" : "size-3.5";
  const hideLabelOnWrap = collapseTier !== undefined;
  const { t } = useLingui();
  const isRemote = isRemoteSession();

  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [activeBranchName, setActiveBranchName] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [deletingBranch, setDeletingBranch] = useState<string | null>(null);
  const [isMovingBranch, setIsMovingBranch] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [heldBranch, setHeldBranch] = useState<HeldBranch | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const createRef = useRef<HTMLInputElement>(null);
  const branchListRef = useRef<BranchListBoxHandle>(null);
  const imeConfirmEventTimeStampRef = useRef<number | null>(null);
  const listboxId = useId();

  const {
    items,
    hasLocal,
    hasRemote,
    worktreeBranches,
    branchWorktreePath,
    threadsByBranch,
    projectLocation,
    pinnedBranches,
  } = useBranchList({ projectId, search });
  const hasBranches = hasLocal || hasRemote;

  // Reset the menu chrome whenever it opens; the focus + PR-prefetch side
  // effects below stay in an effect gated on the closed → open transition.
  const [wasOpen, setWasOpen] = useState(isOpen);
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setSearch("");
      setIsCreating(false);
      setNewBranchName("");
    }
  }

  const wasOpenRef = useRef(false);
  useEffect(() => {
    const opened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!opened) return;
    // On mobile, auto-focusing search would pop the keyboard over the drawer.
    if (!isRemote) setTimeout(() => searchRef.current?.focus(), 50);
    // Refresh PR status for all branches in the background; cached icons show
    // immediately (prefetch self-throttles + dedupes).
    if (projectLocation && !selectionOnly) {
      void prefetchBranchPrData({ id: projectId, location: projectLocation });
    }
  }, [isOpen, isRemote, projectId, projectLocation, selectionOnly]);

  useEffect(() => {
    if (isCreating) {
      setTimeout(() => createRef.current?.focus(), 0);
    }
  }, [isCreating]);

  function selectExistingWorktree({ branch, worktreePath }: HeldBranch) {
    onSelect?.({ branch, baseBranch: branch, isWorktree: true, worktreePath });
  }

  function handleSelectBranch(branch: string) {
    const holderPath = branchWorktreePath.get(branch);
    if (worktreeMode) {
      onSelect?.({
        branch,
        baseBranch: branch,
        isWorktree: true,
      });
    } else if (holderPath && branch !== currentBranch) {
      // Git keeps a branch in one checkout at a time, so taking it needs a yes.
      const held = { branch, worktreePath: holderPath };
      if (onSwitchBranch) setHeldBranch(held);
      else selectExistingWorktree(held);
    } else if (branch !== currentBranch && onSwitchBranch) {
      onSwitchBranch(branch, false);
      onSelect?.({ branch, isWorktree: false });
    } else {
      onSelect?.({ branch, isWorktree: false });
    }
    setIsOpen(false);
  }

  function takeHeldBranch({ branch }: HeldBranch) {
    setHeldBranch(null);
    onSwitchBranch?.(branch, false, { detachOtherWorktree: true });
    onSelect?.({ branch, isWorktree: false });
  }

  function handleCreateBranch() {
    const name = newBranchName.trim();
    if (!name) return;
    onWorktreeModeChange?.(false);
    if (onSwitchBranch) {
      onSwitchBranch(name, true);
    }
    onSelect?.({ branch: name, isWorktree: false });
    setIsOpen(false);
    setIsCreating(false);
    setNewBranchName("");
  }

  function handleRequestDelete(branch: GitBranchInfo) {
    const worktreePath = branch.isRemote ? undefined : branchWorktreePath.get(branch.name);
    const threadIds = worktreePath
      ? linkedWorktreeThreadIds(
          useAppStore.getState().threads,
          projectId,
          worktreePath,
          (threadsByBranch.get(branch.name) ?? []).map((thread) => thread.id),
          projectLocation?.kind === "windows",
        )
      : [];
    setIsOpen(false);
    setPendingDelete({
      branch,
      ...(worktreePath ? { worktreePath } : {}),
      threadIds,
    });
  }

  function handleOpenPrReview(args: OpenPrReviewArgs) {
    setIsOpen(false);
    if (onOpenPrReview) {
      onOpenPrReview(args);
      return;
    }
    usePanelStore.getState().setPrReviewContext({
      projectId,
      prNumber: args.prNumber,
      ...(args.worktreePath
        ? { worktreePath: args.worktreePath }
        : { prKey: buildBranchNamePrKey(projectId, args.branch) }),
    });
  }

  async function confirmDelete(consent: RepositoryWorkConsent = {}) {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!target || !projectLocation) return;
    const { branch, worktreePath, threadIds } = target;
    // Worktree branches reuse the sidebar's removal path (closes linked threads,
    // runs the cleanup script, removes the worktree, then deletes the branch).
    if (worktreePath) {
      deleteWorktreeGroup(projectId, worktreePath, threadIds, consent);
      return;
    }
    // Plain local or remote branch with no worktree — delete the ref directly.
    setDeletingBranch(branch.name);
    // The user already confirmed, so the row leaves the list now instead of after
    // the host round-trip and the two list refreshes below.
    const previousBranches = useGitStore.getState().branches[projectId];
    let optimisticBranches: typeof previousBranches;
    if (previousBranches) {
      useGitStore.getState().setBranches(projectId, {
        ...previousBranches,
        branches: previousBranches.branches.filter(
          (candidate) =>
            candidate.name !== branch.name ||
            candidate.isRemote !== branch.isRemote ||
            candidate.remote !== branch.remote,
        ),
      });
      optimisticBranches = useGitStore.getState().branches[projectId];
    }
    try {
      await readBridge().gitDeleteBranch({
        projectLocation,
        branch: branch.name,
        force: true,
        ...(branch.remote ? { remote: branch.remote } : {}),
      });
    } catch (error) {
      if (
        previousBranches &&
        optimisticBranches &&
        useGitStore.getState().branches[projectId] === optimisticBranches
      ) {
        useGitStore.getState().setBranches(projectId, previousBranches);
      }
      toast.danger(friendlyError(error));
    }
    await refreshGitRefs(projectId, projectLocation);
    setDeletingBranch(null);
  }

  async function handleMoveBranchToWorktree() {
    if (!projectLocation || isMovingBranch) return;
    setIsMovingBranch(true);
    setIsOpen(false);
    try {
      const newBranch = generateWorktreeBranch();
      const result = await readBridge().gitAddWorktree({
        projectLocation,
        branch: newBranch,
        createBranch: true,
        startPoint: currentBranch,
        transferUncommitted: true,
        // This action MOVES the changes — leave the current branch clean.
        keepChangesInSource: false,
        ...(moveBranchCopyIgnoredPatterns?.length
          ? { copyIgnoredPatterns: moveBranchCopyIgnoredPatterns }
          : {}),
      });
      await refreshGitProject({ id: projectId, location: projectLocation }, "manual", "full");
      openNewThreadInWorktree({
        projectId,
        worktreePath: result.path,
        worktreeBranch: newBranch,
      });
      if (result.changesTransferred === false) {
        toast.danger(
          t`Created a worktree on "${newBranch}", but the changes conflicted and remain in a git stash — resolve them in the worktree.`,
        );
      } else {
        toast.success(
          t`Moved your changes into a new worktree on "${newBranch}". "${currentBranch}" is now clean.`,
        );
      }
    } catch (error) {
      toast.danger(friendlyError(error));
    } finally {
      setIsMovingBranch(false);
    }
  }

  const defaultTriggerButton = (
    <Button
      aria-label={t`Select branch`}
      isDisabled={isDisabled ?? false}
      size="sm"
      variant="ghost"
      className={`poracode-composer-menu min-w-0 max-w-48 ${
        compact ? "poracode-composer-menu--compact px-2" : "px-2.5"
      }`}
      {...(isRemote ? { onPress: () => setIsOpen(true) } : {})}
    >
      {!hideTriggerIcon || iconOnly ? (
        isWorktree || worktreeMode ? (
          <GitFork className={`${triggerIconSize} text-muted`} />
        ) : (
          <GitBranch className={`${triggerIconSize} text-muted`} />
        )
      ) : null}
      {!iconOnly && (
        <span
          data-collapse-tier={collapseTier}
          className={
            hideLabelOnWrap
              ? `poracode-composer-label-hideable truncate${forceHideLabel ? " is-hidden" : ""}`
              : "truncate"
          }
        >
          {value}
        </span>
      )}
      {!iconOnly && (
        <ChevronDown
          data-collapse-tier={collapseTier}
          className={
            hideLabelOnWrap
              ? `poracode-composer-label-hideable ${triggerIconSize} text-muted${forceHideLabel ? " is-hidden" : ""}`
              : `${triggerIconSize} text-muted`
          }
        />
      )}
    </Button>
  );

  // On mobile a custom trigger has no press wiring, so intercept the tap to open
  // the drawer; the default trigger opens itself via onPress above.
  const triggerNode = trigger ? (
    isRemote ? (
      <span className="contents" onClickCapture={() => setIsOpen(true)}>
        {trigger}
      </span>
    ) : (
      trigger
    )
  ) : isRemote ? (
    defaultTriggerButton
  ) : (
    <Tooltip delay={0}>
      {defaultTriggerButton}
      <Tooltip.Content placement="top">{value}</Tooltip.Content>
    </Tooltip>
  );

  const menuBody = (
    <>
      {/* Search */}
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Search className="size-3.5 shrink-0 text-muted" />
        <input
          ref={searchRef}
          className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted outline-none"
          placeholder={t`Search branches...`}
          role="combobox"
          aria-autocomplete="list"
          aria-controls={hasBranches ? listboxId : undefined}
          aria-expanded={isOpen}
          aria-activedescendant={
            activeBranchName ? branchOptionDomId(listboxId, activeBranchName) : undefined
          }
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              if (e.key === "Enter") {
                const timeStamp = e.nativeEvent.timeStamp;
                imeConfirmEventTimeStampRef.current = timeStamp > 0 ? timeStamp : null;
              }
              return;
            }
            // An IME can replay its confirming Enter after composition ends
            // (macOS Korean does this) with the original timestamp and the
            // composition flags cleared. The next physical Enter has a
            // distinct timestamp.
            if (
              e.key === "Enter" &&
              e.nativeEvent.timeStamp === imeConfirmEventTimeStampRef.current
            ) {
              e.preventDefault();
              return;
            }
            imeConfirmEventTimeStampRef.current = null;
            if (e.key === "Escape") {
              if (isCreating) {
                setIsCreating(false);
                setNewBranchName("");
              } else {
                setIsOpen(false);
              }
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              branchListRef.current?.selectActive();
              return;
            }
            if (
              (e.key === "ArrowDown" || e.key === "ArrowUp") &&
              !e.altKey &&
              !e.ctrlKey &&
              !e.metaKey &&
              !e.shiftKey &&
              hasBranches
            ) {
              e.preventDefault();
              branchListRef.current?.moveActive(e.key === "ArrowDown" ? 1 : -1);
            }
          }}
        />
      </div>

      <div className="flex-1 overflow-hidden pb-1.5">
        <BranchListBox
          ref={branchListRef}
          listboxId={listboxId}
          projectId={projectId}
          items={items}
          hasLocal={hasLocal}
          hasRemote={hasRemote}
          currentBranch={currentBranch}
          value={value}
          baseBranch={baseBranch}
          isWorktree={isWorktree}
          worktreeMode={worktreeMode}
          deletingBranch={deletingBranch}
          worktreeBranches={worktreeBranches}
          branchWorktreePath={branchWorktreePath}
          threadsByBranch={threadsByBranch}
          allowWorktreeDelete={!isRemote}
          selectionOnly={selectionOnly}
          defaultWorktreeBranch={defaultWorktreeBranch}
          onDefaultWorktreeBranchChange={
            isWorktree || worktreeMode ? onDefaultWorktreeBranchChange : undefined
          }
          pinnedBranches={pinnedBranches}
          onTogglePinned={
            selectionOnly ? undefined : (branch) => toggleProjectPinnedBranch(projectId, branch)
          }
          onSelect={handleSelectBranch}
          onDelete={(b) => handleRequestDelete(b as GitBranchInfo)}
          onOpenPrReview={handleOpenPrReview}
          onActiveChange={setActiveBranchName}
        />
      </div>

      {selectionOnly ? null : (
        <BranchFooterActions
          isCreating={isCreating}
          setIsCreating={setIsCreating}
          newBranchName={newBranchName}
          setNewBranchName={setNewBranchName}
          createRef={createRef}
          searchRef={searchRef}
          handleCreateBranch={handleCreateBranch}
          hideWorktreeToggle={hideWorktreeToggle}
          worktreeMode={worktreeMode}
          onWorktreeModeChange={onWorktreeModeChange}
          baseBranch={baseBranch}
          value={value}
          isWorktree={isWorktree}
          branchWorktreePath={branchWorktreePath}
          onSelect={onSelect}
          showMoveBranch={showMoveBranchAction && !isRemote}
          isMovingBranch={isMovingBranch}
          onMoveBranchToWorktree={() => void handleMoveBranchToWorktree()}
        />
      )}
    </>
  );

  return (
    <div className={`flex items-center gap-1 ${props.className ?? ""}`}>
      {worktreeMode && (
        <span className="shrink-0 text-xs text-muted">
          <Trans comment="Before the base branch of a new worktree">from</Trans>
        </span>
      )}
      <ResponsiveMenuSurface
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        label={t`Select branch`}
        trigger={triggerNode}
        triggerClassName="flex flex-1 min-w-0 items-center"
        placement={popoverPlacement}
        contentClassName="w-80 p-0"
        dialogClassName="flex max-h-[24rem] flex-col overflow-hidden !p-0 !pb-1.5"
      >
        {menuBody}
      </ResponsiveMenuSurface>
      <ConfirmDialog
        isOpen={pendingDelete !== null && !pendingDelete.worktreePath}
        title={t`Delete branch?`}
        body={
          pendingDelete?.branch.isRemote ? (
            <Trans>
              This permanently deletes the branch "{pendingDelete.branch.name}" from its remote.
            </Trans>
          ) : (
            <Trans>This permanently deletes the branch "{pendingDelete?.branch.name ?? ""}".</Trans>
          )
        }
        confirmLabel={t`Delete`}
        onConfirm={() => void confirmDelete()}
        onClose={() => setPendingDelete(null)}
      />
      {heldBranch ? (
        <ConfirmDialog
          isOpen
          title={t`Switch the project to ${heldBranch.branch}?`}
          body={
            threadsByBranch.has(heldBranch.branch) ? (
              <Trans>
                Another worktree, "{getBasename(heldBranch.worktreePath)}", is using this branch, so
                its threads will continue without one.
              </Trans>
            ) : (
              <Trans>
                Another worktree, "{getBasename(heldBranch.worktreePath)}", is using this branch, so
                it will be detached and keep its files.
              </Trans>
            )
          }
          status="warning"
          confirmLabel={t`Switch branch`}
          confirmVariant="primary"
          secondaryAction={
            onSelect
              ? {
                  label: t`Use worktree`,
                  onPress: () => {
                    setHeldBranch(null);
                    selectExistingWorktree(heldBranch);
                  },
                }
              : undefined
          }
          onConfirm={() => takeHeldBranch(heldBranch)}
          onClose={() => setHeldBranch(null)}
        />
      ) : null}
      {pendingDelete?.worktreePath ? (
        <RemoveWorktreeDialog
          isOpen
          projectId={projectId}
          worktreePath={pendingDelete.worktreePath}
          branch={pendingDelete.branch.name}
          threadCount={pendingDelete.threadIds.length}
          onClose={() => setPendingDelete(null)}
          onConfirm={(consent) => void confirmDelete(consent)}
        />
      ) : null}
    </div>
  );
}

export { generateWorktreeBranch } from "@/shared/worktreeBranch";
