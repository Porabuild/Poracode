import { Button, toast } from "@heroui/react";
import { FileEdit, Plus } from "lucide-react";
import { highlighter } from "@git-diff-view/react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { GitFileChange, Project } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";
import { FileIcon, FileStatusBadge, PathDisplay, PixelLoader } from "@/renderer/components/common";
import {
  owningProject,
  owningProjectPath,
  owningWorktreePath,
} from "@/renderer/state/projectRepositories/repositoryScope";
import { openFileInEditor } from "@/renderer/utils/gitHelpers";
import { handleKeyActivate } from "@/renderer/utils/a11y";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import {
  buildInWorker,
  diffFileFromBundle,
  extractDiffNames,
  getLang,
} from "../../diffBuildClient";
import { useGitReviewRowPadX } from "../gitReviewPadXContext";
import { useGitTouch } from "../gitTouchContext";
import { reconcileStagingStatus } from "./reconcileStagingStatus";
import { DiffAnnotationView } from "../../DiffAnnotationView";
import { useExpandableDiffLoad } from "../../useExpandableDiffLoad";

const LARGE_DIFF_THRESHOLD = 500;
const COMPOSER_FILE_DRAG_TYPE = "application/poracode-composer-file";

export function ConflictFileCard(props: {
  file: GitFileChange;
  project: Project;
  worktreePath: string | undefined;
  worktreeBranch: string | undefined;
  onRefresh: () => void;
  storeKey: string;
  isWorktree: boolean;
  theme: "light" | "dark";
  wrapLines: boolean;
  isExpanded: boolean;
  onExpandedChange: (isExpanded: boolean) => void;
}) {
  const {
    file,
    project,
    worktreePath,
    worktreeBranch,
    onRefresh,
    storeKey,
    isWorktree,
    theme,
    wrapLines,
    isExpanded,
    onExpandedChange,
  } = props;
  const { t } = useLingui();
  const touch = useGitTouch();
  const longPressHandlers = useLongPress(
    touch
      ? () =>
          touch.openFileMenu({
            path: file.path,
            staged: file.staged,
            status: file.status,
            insertions: file.insertions,
            deletions: file.deletions,
          })
      : null,
  );
  const rowPadX = useGitReviewRowPadX();
  const exceedsAutoThreshold = file.insertions + file.deletions > LARGE_DIFF_THRESHOLD;
  const fetchKey = `${file.path}|${file.insertions}|${file.deletions}`;

  const { body, retry } = useExpandableDiffLoad({
    isExpanded,
    exceedsAutoThreshold,
    fetchKey,
    load: async (isCancelled) => {
      const result = await readBridge().getGitDiff({
        projectLocation: project.location,
        filePath: file.path,
        staged: false,
      });
      if (isCancelled()) return null;

      const rawDiff = result.diff;
      if (!rawDiff.trim()) return null;

      const { oldName, newName } = extractDiffNames(rawDiff);
      const fileLang = getLang(newName || file.path);

      const results = await buildInWorker(
        [
          {
            key: `conflict:${file.path}`,
            diff: rawDiff,
            oldName,
            newName,
            fileLang,
          },
        ],
        theme,
      );
      if (isCancelled()) return null;

      const r = results[0];
      return r?.bundle ? diffFileFromBundle(r.data, r.bundle) : null;
    },
  });

  function handleOpenInEditor(e: React.MouseEvent | React.KeyboardEvent) {
    e.stopPropagation();
    void openFileInEditor(project, worktreePath, worktreeBranch, file.path);
  }

  async function handleStageConflict(e: React.MouseEvent | React.KeyboardEvent) {
    e.stopPropagation();
    useGitStore.getState().optimisticStageFile(storeKey, file.path, isWorktree);
    await readBridge()
      .gitStage({ projectLocation: project.location, filePath: file.path })
      .then(
        () => reconcileStagingStatus({ projectLocation: project.location, storeKey, isWorktree }),
        (error: unknown) => {
          toast.danger(friendlyError(error));
          onRefresh();
        },
      );
  }

  return (
    <div className="min-w-0">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        draggable={!touch}
        className={`${isExpanded ? "sticky top-0 z-10" : ""} group flex cursor-pointer select-none items-center gap-1.5 bg-[var(--content-background)] transition-colors ${
          touch
            ? "min-h-[2.75rem] py-2 text-sm active:bg-[linear-gradient(var(--row-hover),var(--row-hover))]"
            : "py-1 text-xs hover:bg-[linear-gradient(var(--row-hover),var(--row-hover))]"
        } ${rowPadX}`}
        onClick={() => onExpandedChange(!isExpanded)}
        {...longPressHandlers}
        onDragStart={(event) => {
          event.dataTransfer.setData(
            COMPOSER_FILE_DRAG_TYPE,
            JSON.stringify({ path: owningProjectPath(project, file.path), type: "file" }),
          );
          event.dataTransfer.effectAllowed = "copy";
        }}
        onKeyDown={(e) => handleKeyActivate(e, () => onExpandedChange(!isExpanded))}
      >
        <FileIcon path={file.path} />
        <PathDisplay
          path={file.path}
          measureOverflow={false}
          className="flex-1"
          basenameClassName="font-medium text-foreground"
          trailing={<FileStatusBadge status={file.status} />}
        />
        <span className="relative w-14 shrink-0">
          <span
            className={`flex items-center justify-end leading-4 font-medium tabular-nums transition-opacity ${
              touch
                ? "text-[11px]"
                : "text-[10px] group-hover:opacity-0 group-focus-within:opacity-0"
            }`}
          >
            {file.insertions > 0 && <span className="text-success">+{file.insertions}</span>}
            {file.deletions > 0 && <span className="ml-0.5 text-danger">-{file.deletions}</span>}
          </span>
          {touch ? null : (
            <span className="absolute inset-0 flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
              <div
                role="button"
                tabIndex={0}
                className="rounded-3xl p-0.5 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                title={t`Stage`}
                onClick={(event) => void handleStageConflict(event)}
                onKeyDown={(e) =>
                  handleKeyActivate(e, () => void handleStageConflict(e), { stopPropagation: true })
                }
              >
                <Plus className="size-3" />
              </div>
              <div
                role="button"
                tabIndex={0}
                className="rounded-3xl p-0.5 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                title={t`Open in editor`}
                onClick={handleOpenInEditor}
                onKeyDown={(e) =>
                  handleKeyActivate(e, () => handleOpenInEditor(e), { stopPropagation: true })
                }
              >
                <FileEdit className="size-3" />
              </div>
            </span>
          )}
        </span>
      </div>

      {body !== null && (
        <div className="border-t border-border">
          {body.kind === "loading" && (
            <div className="flex items-center justify-center py-6">
              <PixelLoader size="md" />
            </div>
          )}
          {body.kind === "too-large" && (
            <div className="px-4 py-3 text-xs text-muted">
              <Trans>
                File too large to display (
                <Plural
                  value={file.insertions + file.deletions}
                  one="# line changed"
                  other="# lines changed"
                />
                )
              </Trans>
            </div>
          )}
          {body.kind === "failed" && (
            <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs text-muted">
              <Trans>Unable to load diff.</Trans>
              <Button
                size="sm"
                variant="tertiary"
                isDisabled={body.pending}
                isPending={body.pending}
                onPress={retry}
              >
                {({ isPending }) => (
                  <>
                    {isPending && <PixelLoader size="xs" />}
                    <Trans>Retry</Trans>
                  </>
                )}
              </Button>
            </div>
          )}
          {body.kind === "empty" && (
            <div className="px-4 py-3 text-xs text-muted">
              <Trans>No changes to display</Trans>
            </div>
          )}
          {body.kind === "diff" && (
            <DiffAnnotationView
              diffFile={body.diffFile}
              filePath={owningProjectPath(project, file.path)}
              projectId={owningProject(project).id}
              staged={false}
              worktreePath={owningWorktreePath(project, worktreePath)}
              diffViewMode={4}
              diffViewTheme={theme}
              diffViewFontSize={12}
              registerHighlighter={highlighter}
              diffViewHighlight={true}
              diffViewWrap={wrapLines}
            />
          )}
        </div>
      )}
    </div>
  );
}
