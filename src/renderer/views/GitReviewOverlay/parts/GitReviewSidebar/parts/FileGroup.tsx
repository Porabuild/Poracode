import { useState } from "react";
import { AlertDialog, Button, toast } from "@heroui/react";
import { ChevronDown, ChevronRight, Minus, Plus, Undo2 } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { GitFileChange, Project } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { DiffStat } from "@/renderer/components/common/DiffStat";
import { useGitStore } from "@/renderer/state/gitStore";
import { compareFilesByDirThenName } from "@/renderer/utils/gitHelpers";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import { StackedFileCard } from "../../GitStackedDiff";
import { useGitReviewRowPadX } from "../gitReviewPadXContext";
import { useGitTouch } from "../gitTouchContext";
import { FileRow } from "./FileRow";
import { reconcileStagingStatus } from "./reconcileStagingStatus";
import { revertChanges } from "./revertChanges";
import { VirtualizedFileRows } from "./VirtualizedFileRows";

export function FileGroup(props: {
  title: string;
  count: number;
  staged: boolean;
  files: GitFileChange[];
  project: Project;
  selectedFile: string | null;
  onSelectFile: (path: string, staged: boolean) => void;
  onRefresh: () => void;
  storeKey: string;
  isWorktree: boolean;
  worktreePath: string | undefined;
  worktreeBranch: string | undefined;
  mode?: "overlay" | "panel";
  diffTheme?: "light" | "dark";
  wrapLines?: boolean;
  scrollElement: HTMLDivElement | null;
  scrollContentElement: HTMLDivElement | null;
}) {
  const {
    title,
    count,
    staged,
    files,
    project,
    selectedFile,
    onSelectFile,
    onRefresh,
    storeKey,
    isWorktree,
    worktreePath,
    worktreeBranch,
    mode,
    diffTheme,
    wrapLines,
    scrollElement,
    scrollContentElement,
  } = props;
  const { t } = useLingui();
  const rowPadX = useGitReviewRowPadX();
  const touch = useGitTouch();
  const openGroupMenu = () => touch?.openGroupMenu({ title, staged });
  const longPressHandlers = useLongPress(touch ? openGroupMenu : null);
  const [expanded, setExpanded] = useState(true);
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(() => new Set());
  const [revertAllOpen, setRevertAllOpen] = useState(false);
  const inlineDiffs = mode === "panel";
  const totalInsertions = files.reduce((s, f) => s + f.insertions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);

  async function handleStageAll() {
    useGitStore.getState().optimisticStageAll(storeKey, isWorktree);
    await readBridge()
      .gitStageAll({ projectLocation: project.location })
      .then(
        () => reconcileStagingStatus({ projectLocation: project.location, storeKey, isWorktree }),
        (error: unknown) => {
          toast.danger(friendlyError(error));
          onRefresh();
        },
      );
  }

  async function handleUnstageAll() {
    useGitStore.getState().optimisticUnstageAll(storeKey, isWorktree);
    await readBridge()
      .gitUnstageAll({ projectLocation: project.location })
      .then(
        () => reconcileStagingStatus({ projectLocation: project.location, storeKey, isWorktree }),
        (error: unknown) => {
          toast.danger(friendlyError(error));
          onRefresh();
        },
      );
  }

  function handleRevertAll() {
    setRevertAllOpen(false);
    void revertChanges({ projectLocation: project.location, storeKey, isWorktree, onRefresh });
  }

  const sorted = files.toSorted(compareFilesByDirThenName);

  return (
    <div>
      {/* min-h-7 reserves the height of the hover action buttons, so revealing
          them never shifts the rows below. */}
      <div
        className={`group/header flex w-full items-center gap-1 py-1 text-xs font-medium text-muted ${
          touch ? "" : "min-h-7"
        } ${rowPadX}`}
        {...longPressHandlers}
      >
        <button
          type="button"
          className="flex cursor-pointer items-center gap-1 text-muted transition-colors hover:text-foreground"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          <span>{title}</span>
          <span className="font-normal tabular-nums text-muted/60">{count}</span>
        </button>
        <span
          className={`ml-auto items-center justify-items-end gap-0.5 ${
            touch ? "flex" : "grid *:[grid-area:1/1] [@media(hover:none)]:flex"
          }`}
        >
          {touch ? (
            <DiffStat
              animated
              className="flex items-center gap-0.5 text-[11px] leading-4 font-medium tabular-nums"
              insertions={totalInsertions}
              deletions={totalDeletions}
            />
          ) : (
            <>
              {/* Faded out, the counts still paint over the buttons in the same
                  grid cell, so they must not take the pointer. */}
              <DiffStat
                animated
                className="pointer-events-none mr-1 flex items-center gap-0.5 text-[10px] leading-4 font-medium tabular-nums group-hover/header:opacity-0 group-focus-within/header:opacity-0 [@media(hover:none)]:opacity-100!"
                insertions={totalInsertions}
                deletions={totalDeletions}
              />
              <span className="flex items-center gap-0.5 opacity-0 group-hover/header:opacity-100 group-focus-within/header:opacity-100 [@media(hover:none)]:opacity-100">
                {staged ? (
                  <button
                    type="button"
                    className="rounded-3xl p-1 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                    title={t`Unstage all`}
                    onClick={() => void handleUnstageAll()}
                  >
                    <Minus className="size-3" />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="rounded-3xl p-1 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                      title={t`Stage all`}
                      onClick={() => void handleStageAll()}
                    >
                      <Plus className="size-3" />
                    </button>
                    <button
                      type="button"
                      className="rounded-3xl p-1 text-muted transition-colors hover:bg-danger/10 hover:text-danger"
                      title={t`Revert all`}
                      onClick={() => setRevertAllOpen(true)}
                    >
                      <Undo2 className="size-3" />
                    </button>
                  </>
                )}
              </span>
            </>
          )}
        </span>
      </div>

      {!staged && (
        <AlertDialog.Backdrop isOpen={revertAllOpen} onOpenChange={setRevertAllOpen}>
          <AlertDialog.Container>
            <AlertDialog.Dialog>
              <AlertDialog.Header data-direct-alert-icon="">
                <AlertDialog.Icon status="danger" />
                <AlertDialog.Heading>
                  <Trans>Revert all changes</Trans>
                </AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <Trans>
                  Are you sure you want to revert all unstaged changes? This cannot be undone.
                </Trans>
              </AlertDialog.Body>
              <AlertDialog.Footer>
                <Button slot="close" variant="tertiary">
                  <Trans>Cancel</Trans>
                </Button>
                <Button variant="danger" onPress={handleRevertAll}>
                  <Trans>Revert all</Trans>
                </Button>
              </AlertDialog.Footer>
            </AlertDialog.Dialog>
          </AlertDialog.Container>
        </AlertDialog.Backdrop>
      )}
      {expanded && (
        <VirtualizedFileRows
          items={sorted}
          getKey={(file) => `${file.staged ? "s" : "u"}:${file.path}`}
          scrollElement={scrollElement}
          scrollContentElement={scrollContentElement}
          estimateSize={touch ? (inlineDiffs ? 46 : 44) : inlineDiffs ? 26 : 24}
          gap={inlineDiffs ? 0 : 1}
          divided={false}
          persistentKeys={expandedFiles}
          renderItem={(file) =>
            inlineDiffs ? (
              <StackedFileCard
                file={file}
                project={project}
                theme={diffTheme ?? "dark"}
                wrapLines={wrapLines ?? false}
                onRefresh={onRefresh}
                storeKey={storeKey}
                isWorktree={isWorktree}
                worktreePath={worktreePath}
                worktreeBranch={worktreeBranch}
                isExpanded={expandedFiles.has(`${file.staged ? "s" : "u"}:${file.path}`)}
                onExpandedChange={(isExpanded) => {
                  const key = `${file.staged ? "s" : "u"}:${file.path}`;
                  setExpandedFiles((current) => {
                    const next = new Set(current);
                    if (isExpanded) next.add(key);
                    else next.delete(key);
                    return next;
                  });
                }}
              />
            ) : (
              <FileRow
                path={file.path}
                project={project}
                isSelected={selectedFile === file.path}
                onSelect={() => onSelectFile(file.path, file.staged)}
                onRefresh={onRefresh}
                storeKey={storeKey}
                isWorktree={isWorktree}
                worktreePath={worktreePath}
                worktreeBranch={worktreeBranch}
              />
            )
          }
        />
      )}
    </div>
  );
}
