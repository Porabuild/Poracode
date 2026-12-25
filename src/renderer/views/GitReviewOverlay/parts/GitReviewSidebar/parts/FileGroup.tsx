import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { GitFileChange, Project } from "@/shared/contracts";
import { DiffStat } from "@/renderer/components/common/DiffStat";
import { compareFilesByDirThenName } from "@/renderer/utils/gitHelpers";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import { StackedFileCard } from "../../GitStackedDiff";
import { useGitReviewRowPadX } from "../gitReviewPadXContext";
import { useGitTouch } from "../gitTouchContext";
import { FileGroupActions } from "./FileGroupActions";
import { FileRow } from "./FileRow";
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
  /** Set when the project has several repositories. */
  repositoryName?: string | undefined;
  /** Something above the files already names and counts this group. */
  hideHeader?: boolean;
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
  const rowPadX = useGitReviewRowPadX();
  const touch = useGitTouch();
  const openGroupMenu = () => touch?.openGroupMenu({ title, staged });
  const longPressHandlers = useLongPress(touch ? openGroupMenu : null);
  const [expanded, setExpanded] = useState(true);
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(() => new Set());
  const inlineDiffs = mode === "panel";
  const totalInsertions = files.reduce((s, f) => s + f.insertions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);

  const sorted = files.toSorted(compareFilesByDirThenName);

  return (
    <div>
      {/* min-h-7 reserves the height of the hover action buttons, so revealing
          them never shifts the rows below. */}
      {props.hideHeader ? null : (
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
                <FileGroupActions
                  staged={staged}
                  project={project}
                  storeKey={storeKey}
                  isWorktree={isWorktree}
                  repositoryName={props.repositoryName}
                  onRefresh={onRefresh}
                />
              </>
            )}
          </span>
        </div>
      )}
      {(expanded || props.hideHeader) && (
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
