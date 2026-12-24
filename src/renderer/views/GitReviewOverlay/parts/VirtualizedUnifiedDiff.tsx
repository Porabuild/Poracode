import { useRef, useState, useSyncExternalStore } from "react";
import { DiffLineType, SplitSide, type DiffFile } from "@git-diff-view/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useLingui } from "@lingui/react/macro";
import { ChevronsUpDown, MessageSquarePlus } from "lucide-react";
import { DiffAnnotationEditor } from "./DiffAnnotationView";

type CommentTarget = { index: number; lineNumber: number; side: SplitSide };

type VirtualDiffRow =
  | { kind: "hunk"; key: string; index: number; text: string; expandable: boolean }
  | { kind: "editor"; key: string; target: CommentTarget }
  | {
      kind: "line";
      key: string;
      index: number;
      oldLineNumber: number | undefined;
      newLineNumber: number | undefined;
      diffType: DiffLineType;
      rawValue: string;
    };

/** Matches the compact gutter minimum in styles.css. */
const MIN_LINE_NUMBER_DIGITS = 3;

type BaseRows = { rows: VirtualDiffRow[]; lineNumberDigits: number };

function buildVisibleUnifiedRows(diffFile: DiffFile): BaseRows {
  const rows: VirtualDiffRow[] = [];
  let maxLineNumber = 0;
  const expandEnabled = diffFile.getExpandEnabled();
  const total = diffFile.unifiedLineLength;
  for (let i = 0; i < total; i++) {
    const hunk = diffFile.getUnifiedHunkLine(i);
    if (hunk?.unifiedInfo?.plainText) {
      rows.push({
        kind: "hunk",
        key: `h:${i}`,
        index: i,
        text: hunk.unifiedInfo.plainText,
        expandable:
          expandEnabled && hunk.unifiedInfo.endHiddenIndex > hunk.unifiedInfo.startHiddenIndex,
      });
    }
    const line = diffFile.getUnifiedLine(i);
    if (!line || line.isHidden) continue;
    const diffType = line.diff?.type ?? DiffLineType.Context;
    const shownLineNumber =
      diffType === DiffLineType.Delete ? line.oldLineNumber : line.newLineNumber;
    maxLineNumber = Math.max(maxLineNumber, shownLineNumber ?? 0);
    rows.push({
      kind: "line",
      key: `l:${i}`,
      index: i,
      oldLineNumber: line.oldLineNumber,
      newLineNumber: line.newLineNumber,
      diffType,
      rawValue: line.value ?? "",
    });
  }
  return { rows, lineNumberDigits: Math.max(MIN_LINE_NUMBER_DIGITS, String(maxLineNumber).length) };
}

// `DiffFile` is mutated in place (hunk expansion) and bumps its update counter;
// rows are rebuilt only when that counter changes, not on every scroll render.
const baseRowsCache = new WeakMap<DiffFile, { revision: number; base: BaseRows }>();

function getBaseRows(diffFile: DiffFile): BaseRows {
  const revision = diffFile.getUpdateCount();
  const cached = baseRowsCache.get(diffFile);
  if (cached?.revision === revision) return cached.base;
  const base = buildVisibleUnifiedRows(diffFile);
  baseRowsCache.set(diffFile, { revision, base });
  return base;
}

function withCommentEditor(rows: VirtualDiffRow[], target: CommentTarget | null): VirtualDiffRow[] {
  if (!target) return rows;
  const at = rows.findIndex((row) => row.kind === "line" && row.index === target.index);
  if (at === -1) return rows;
  return [
    ...rows.slice(0, at + 1),
    { kind: "editor", key: `e:${target.index}`, target },
    ...rows.slice(at + 1),
  ];
}

function renderSyntaxNodes(diffFile: DiffFile, row: Extract<VirtualDiffRow, { kind: "line" }>) {
  const syntaxLine =
    row.diffType === DiffLineType.Delete
      ? row.oldLineNumber !== undefined
        ? diffFile.getOldSyntaxLine(row.oldLineNumber)
        : undefined
      : row.newLineNumber !== undefined
        ? diffFile.getNewSyntaxLine(row.newLineNumber)
        : row.oldLineNumber !== undefined
          ? diffFile.getOldSyntaxLine(row.oldLineNumber)
          : undefined;

  if (!syntaxLine?.nodeList?.length) {
    return row.rawValue.replace(/\r?\n$/, "");
  }

  return syntaxLine.nodeList.map(({ node, wrapper }, idx) => {
    const value =
      idx === syntaxLine.nodeList.length - 1 ? node.value.replace(/\r?\n$/, "") : node.value;
    const rawClass = wrapper?.properties?.className;
    const className = Array.isArray(rawClass)
      ? rawClass.join(" ")
      : typeof rawClass === "string"
        ? rawClass
        : undefined;
    return className ? (
      <span key={idx} className={className}>
        {value}
      </span>
    ) : (
      value
    );
  });
}

/**
 * Windowed unified diff renderer for larger files in the docked Git panel.
 * Reads visible lines directly from `DiffFile` on demand and mounts only the
 * rows currently inside the viewport so diffs with thousands of lines open
 * without main-thread stalls.
 */
export function VirtualizedUnifiedDiff(props: {
  diffFile: DiffFile;
  theme: "light" | "dark";
  wrapLines: boolean;
  isNewFile?: boolean;
  filePath: string;
  projectId: string;
  staged: boolean;
  worktreePath: string | undefined;
}) {
  const { diffFile, theme, wrapLines, isNewFile = false } = props;
  const { t } = useLingui();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  const { rows: baseRows, lineNumberDigits } = useSyncExternalStore(
    diffFile.subscribe,
    () => getBaseRows(diffFile),
    () => getBaseRows(diffFile),
  );
  const rows = withCommentEditor(baseRows, commentTarget);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 20,
    overscan: 16,
    getItemKey: (index) => rows[index]?.key ?? index,
  });

  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div
      className={`diff-tailwindcss-wrapper font-mono text-[12px] leading-[1.55] ${isNewFile ? "diff-new-file" : ""}`}
      data-theme={theme}
    >
      <div
        ref={scrollRef}
        className="max-h-[min(62vh,520px)] overflow-auto"
        data-virtualized-unified-diff="true"
      >
        <div
          className="relative w-full min-w-max"
          style={{ height: `${virtualizer.getTotalSize()}px` }}
        >
          {virtualItems.map((virtualRow) => {
            const row = rows[virtualRow.index];
            if (!row) return null;

            if (row.kind === "editor") {
              return (
                <div
                  key={virtualRow.key}
                  ref={virtualizer.measureElement}
                  data-index={virtualRow.index}
                  className="absolute left-0 top-0 w-full"
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  <DiffAnnotationEditor
                    filePath={props.filePath}
                    lineNumber={row.target.lineNumber}
                    onClose={() => setCommentTarget(null)}
                    projectId={props.projectId}
                    side={row.target.side}
                    staged={props.staged}
                    worktreePath={props.worktreePath}
                  />
                </div>
              );
            }

            if (row.kind === "hunk") {
              return (
                <div
                  key={virtualRow.key}
                  ref={virtualizer.measureElement}
                  data-index={virtualRow.index}
                  className="absolute left-0 top-0 flex w-full items-center gap-1.5 bg-[var(--diff-hunk-content--)] px-2.5 text-[11px] text-muted/75"
                  style={{
                    transform: `translateY(${virtualRow.start}px)`,
                    minHeight: "20px",
                  }}
                >
                  {row.expandable && (
                    <button
                      type="button"
                      aria-label={t`Expand all`}
                      title={t`Expand all`}
                      className="shrink-0 rounded-3xl p-0.5 hover:bg-[var(--row-hover)] hover:text-foreground focus-visible:focus-ring"
                      onClick={() => diffFile.onUnifiedHunkExpand("all", row.index)}
                    >
                      <ChevronsUpDown className="size-3" />
                    </button>
                  )}
                  <span className="truncate">{row.text}</span>
                </div>
              );
            }

            const isAdd = row.diffType === DiffLineType.Add;
            const isDelete = row.diffType === DiffLineType.Delete;
            const rowBg = isAdd
              ? "bg-[var(--diff-add-content--)]"
              : isDelete
                ? "bg-[var(--diff-del-content--)]"
                : "";
            const gutterBg = isAdd
              ? "bg-[var(--diff-add-lineNumber--)]"
              : isDelete
                ? "bg-[var(--diff-del-lineNumber--)]"
                : "";
            const marker = isAdd ? "+" : isDelete ? "-" : " ";
            const markerColor = isAdd
              ? "text-success"
              : isDelete
                ? "text-danger"
                : "text-transparent";

            return (
              <div
                key={virtualRow.key}
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                className={`group/line absolute left-0 top-0 flex w-full items-baseline ${rowBg}`}
                style={{
                  transform: `translateY(${virtualRow.start}px)`,
                  minHeight: "20px",
                }}
              >
                <span
                  className={`flex shrink-0 select-none items-baseline px-1.5 text-right text-[11px] tabular-nums text-muted/45 ${gutterBg}`}
                >
                  <span style={{ width: `${lineNumberDigits}ch` }}>
                    {isDelete ? row.oldLineNumber : row.newLineNumber}
                  </span>
                </span>
                <span className={`relative w-4 shrink-0 select-none text-center ${markerColor}`}>
                  {marker}
                  <button
                    type="button"
                    aria-label={t`Leave a comment`}
                    title={t`Leave a comment`}
                    className="absolute -left-1 top-0 hidden size-4 items-center justify-center rounded-3xl bg-accent text-accent-foreground group-hover/line:flex focus-visible:flex focus-visible:focus-ring"
                    onClick={() => {
                      const side = isDelete ? SplitSide.old : SplitSide.new;
                      const lineNumber = isDelete ? row.oldLineNumber : row.newLineNumber;
                      if (lineNumber === undefined) return;
                      setCommentTarget({ index: row.index, lineNumber, side });
                    }}
                  >
                    <MessageSquarePlus className="size-3" />
                  </button>
                </span>
                <span
                  className={`min-w-0 flex-1 pr-3 ${wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre"}`}
                >
                  {renderSyntaxNodes(diffFile, row)}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
