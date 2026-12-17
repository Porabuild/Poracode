import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpDown } from "lucide-react";
import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { overlaySidebarSurfaceClass } from "@/renderer/components/layout/sidebarChrome";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useNotesStore } from "@/renderer/state/notesStore";
import {
  readStoredBoolean,
  readStoredNumber,
  writeStoredBoolean,
  writeStoredNumber,
} from "@/renderer/utils/localStorage";
import { NotesEditor } from "./NotesEditor";
import { TodoList } from "./TodoList";

const RATIO_KEY = "lc.notes.topRatio";
const ORDER_KEY = "lc.notes.notesFirst";
const MIN_RATIO = 0.15;
const MAX_RATIO = 0.85;

const clampRatio = (n: number) => Math.min(MAX_RATIO, Math.max(MIN_RATIO, n));

/**
 * Per-project notes panel: a free-form notes editor and a structured to-do list,
 * stacked vertically with a draggable divider to resize and a swap control to
 * reorder which one sits on top (both persisted to localStorage). Loads the
 * project's notes lazily and flushes pending edits when it unmounts.
 */
export function NotesPanel(props: { projectId: string }) {
  const { projectId } = props;
  const { t } = useLingui();
  const compact = useCompactLayout();
  const refresh = useNotesStore((s) => s.refresh);
  const flush = useNotesStore((s) => s.flush);
  const status = useNotesStore((s) => s.byProject[projectId]?.status ?? "unloaded");
  const conflict = useNotesStore((s) => s.byProject[projectId]?.conflict);

  const containerRef = useRef<HTMLDivElement>(null);
  const [topRatio, setTopRatio] = useState(() =>
    clampRatio(readStoredNumber(RATIO_KEY, compact ? 0.48 : 0.6)),
  );
  const [notesFirst, setNotesFirst] = useState(() => readStoredBoolean(ORDER_KEY, true));

  useEffect(() => {
    refresh(projectId);
    return () => flush(projectId);
  }, [projectId, refresh, flush]);

  const onResizePointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      let latest = topRatio;
      const onMove = (ev: PointerEvent) => {
        latest = clampRatio((ev.clientY - rect.top) / rect.height);
        setTopRatio(latest);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        // Persist once at the end of the drag rather than on every pointermove.
        writeStoredNumber(RATIO_KEY, latest);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [topRatio],
  );

  if (status !== "ready") {
    return (
      <div
        className={`flex h-full min-h-0 items-center justify-center ${overlaySidebarSurfaceClass} text-xs text-muted`}
      >
        <Trans>Loading notes…</Trans>
      </div>
    );
  }

  // Both sections stay mounted; their vertical order is controlled with CSS
  // `order` so swapping never remounts the editor (which would risk clobbering
  // its content). The top section gets a fixed flex-basis (resizable); the
  // bottom one fills the remaining space.
  const sectionStyle = (isTop: boolean) =>
    isTop
      ? ({ order: 0, flexBasis: `${topRatio * 100}%`, flexGrow: 0, flexShrink: 0 } as const)
      : ({ order: 2, flexBasis: 0, flexGrow: 1, flexShrink: 1 } as const);

  return (
    <div
      ref={containerRef}
      className={`flex h-full min-h-0 flex-col ${overlaySidebarSurfaceClass}`}
    >
      {conflict && (
        <div
          role="status"
          className="order-first flex shrink-0 items-center gap-2 border-b border-[color:var(--border)] px-3 py-2 text-xs text-muted"
        >
          <span>
            <Trans>Project Notes changed elsewhere. Your draft is still here.</Trans>
          </span>
          <Button size="sm" variant="secondary" onPress={() => refresh(projectId, true)}>
            <Trans>Load saved notes</Trans>
          </Button>
        </div>
      )}
      <div className="min-h-0 overflow-hidden" style={sectionStyle(notesFirst)}>
        <NotesEditor projectId={projectId} />
      </div>
      <div
        className="lc-notes-divider group/divider relative z-10 flex h-3 shrink-0 items-center justify-center px-3"
        style={{ order: 1 }}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none h-px w-full bg-[color-mix(in_oklab,var(--foreground)_8%,transparent)] transition-colors group-hover/divider:bg-[color-mix(in_oklab,var(--foreground)_14%,transparent)]"
        />
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t`Resize notes and to-dos`}
          className="absolute inset-x-0 -top-1 z-0 flex h-5 cursor-row-resize items-center justify-center"
          onPointerDown={onResizePointerDown}
        >
          <span className="h-[3px] w-7 rounded-full bg-[color-mix(in_oklab,var(--foreground)_18%,transparent)] transition-all group-hover/divider:w-10 group-hover/divider:bg-[color-mix(in_oklab,var(--foreground)_32%,transparent)]" />
        </div>
        <button
          type="button"
          title={t`Swap notes and to-dos`}
          aria-label={t`Swap notes and to-dos`}
          className={`absolute z-10 flex items-center justify-center rounded-full border border-[color-mix(in_oklab,var(--foreground)_12%,transparent)] bg-[var(--content-background)] text-muted transition-opacity hover:text-foreground focus-visible:opacity-100 ${
            compact ? "size-7 opacity-100" : "size-5 opacity-0 group-hover/divider:opacity-100"
          }`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            const nextRatio = clampRatio(1 - topRatio);
            const nextNotesFirst = !notesFirst;
            setTopRatio(nextRatio);
            setNotesFirst(nextNotesFirst);
            writeStoredNumber(RATIO_KEY, nextRatio);
            writeStoredBoolean(ORDER_KEY, nextNotesFirst);
          }}
        >
          <ArrowUpDown className="size-3" />
        </button>
      </div>
      <div className="min-h-0 overflow-hidden" style={sectionStyle(!notesFirst)}>
        <TodoList projectId={projectId} />
      </div>
    </div>
  );
}
