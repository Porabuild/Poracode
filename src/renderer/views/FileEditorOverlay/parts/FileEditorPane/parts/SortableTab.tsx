import { useEffect, useRef, type KeyboardEvent } from "react";
import { Copy, Pin, X } from "lucide-react";
import { useSortable } from "@dnd-kit/react/sortable";
import { useLingui } from "@lingui/react/macro";
import { ContextMenu, FileIcon, type ContextMenuEntry } from "@/renderer/components/common";
import { useIsDraggingEditorTab, type DragSourceData } from "@/renderer/dnd";
import {
  useIsTabActive,
  useIsTabDirty,
  useIsTabPreview,
  useTabParentLabel,
} from "@/renderer/state/fileEditorSelectors";
import { getBasename } from "@/shared/pathUtils";
import { handleKeyActivate } from "@/renderer/utils/a11y";

export function SortableTab(props: {
  path: string;
  index: number;
  tabCount: number;
  useStaticActiveBg: boolean;
  onSelect: () => void;
  onClose: () => void;
  onCloseOthers: () => void;
  onCloseToRight: () => void;
  onDoubleClick: () => void;
  onArrowKey: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  const {
    path,
    index,
    tabCount,
    useStaticActiveBg,
    onSelect,
    onClose,
    onCloseOthers,
    onCloseToRight,
    onDoubleClick,
    onArrowKey,
  } = props;
  const { t } = useLingui();
  const isActive = useIsTabActive(path);
  const isPreview = useIsTabPreview(path);
  const isDirty = useIsTabDirty(path);
  const parentLabel = useTabParentLabel(path);
  const basename = getBasename(path);
  const nodeRef = useRef<HTMLDivElement | null>(null);

  const { ref: setSortableRef } = useSortable({
    id: `editor-tab:${path}`,
    index,
    type: "editor-tab",
    accept: "editor-tab",
    group: "editor-tabs",
    data: { type: "editor-tab", path } satisfies DragSourceData,
  });

  const isDragging = useIsDraggingEditorTab(path);

  // Keep the active tab visible in the overflow strip (new tabs append at the end).
  useEffect(() => {
    if (!isActive) return;
    nodeRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [isActive]);

  const menuItems: ContextMenuEntry[] = [
    ...(isPreview
      ? [
          {
            id: "pin",
            label: t`Pin tab`,
            icon: <Pin className="size-3.5" />,
          },
        ]
      : []),
    {
      id: "close",
      label: t`Close tab`,
      icon: <X className="size-3.5" />,
    },
    {
      id: "close-others",
      label: t`Close others`,
      isDisabled: tabCount <= 1,
    },
    {
      id: "close-right",
      label: t`Close to the right`,
      isDisabled: index >= tabCount - 1,
    },
    { type: "separator" },
    {
      id: "copy-relative-path",
      label: t`Copy Relative Path`,
      icon: <Copy className="size-3.5" />,
    },
  ];

  function handleMenuAction(key: string) {
    if (key === "pin") {
      onDoubleClick();
    } else if (key === "close") {
      onClose();
    } else if (key === "close-others") {
      onCloseOthers();
    } else if (key === "close-right") {
      onCloseToRight();
    } else if (key === "copy-relative-path") {
      void navigator.clipboard?.writeText(path);
    }
  }

  return (
    <ContextMenu items={menuItems} onAction={handleMenuAction}>
      <div
        ref={(node) => {
          nodeRef.current = node;
          setSortableRef(node);
        }}
        data-poracode-own-drag="true"
        data-tab-active={isActive ? "true" : undefined}
        role="tab"
        aria-selected={isActive}
        {...(isDirty ? { "aria-description": t`Unsaved changes` } : {})}
        // Roving tabindex: only the active tab sits in the tab order, matching
        // the sibling tablist container's expectations.
        tabIndex={isActive ? 0 : -1}
        title={path}
        // Constant font-medium, border, padding, height, and trailing slot keep
        // every tab's box geometry identical across active, hover, and dirty flips.
        className={`poracode-content-over-drag-region group relative z-[1] flex h-[26px] max-w-[230px] shrink-0 cursor-default select-none items-center gap-1.5 rounded-3xl border border-transparent pl-2.5 pr-1.5 text-xs font-medium outline-none transition-colors focus-visible:focus-ring ${
          isActive
            ? useStaticActiveBg
              ? "poracode-editor-tab--active-static text-foreground"
              : "text-foreground"
            : "text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
        } ${isDragging ? "opacity-60" : ""}`}
        onClick={onSelect}
        onMouseDown={(event) => {
          // Prevent browser auto-scroll cursor on middle-button press.
          if (event.button === 1) event.preventDefault();
        }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault();
            onClose();
          }
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          handleKeyActivate(event, onSelect);
          onArrowKey(event);
        }}
        onDoubleClick={onDoubleClick}
      >
        <FileIcon path={path} className="size-3.5 shrink-0" />
        <span className="flex min-w-0 items-center gap-1 overflow-hidden">
          <span className={`min-w-0 truncate ${isPreview ? "italic" : ""}`}>{basename}</span>
          {parentLabel ? (
            <span className="max-w-[96px] shrink-0 truncate text-[11px] font-normal text-muted/75">
              {parentLabel}
            </span>
          ) : null}
        </span>
        <span className="relative ml-0.5 flex size-4 shrink-0 items-center justify-center">
          {isDirty ? (
            <span
              aria-hidden
              data-editor-tab-dirty="true"
              className="pointer-events-none size-1.5 rounded-full bg-accent transition-[opacity,transform] duration-120 group-hover:scale-50 group-hover:opacity-0"
            />
          ) : null}
          <button
            className={`absolute inset-0 flex items-center justify-center rounded-2xl text-muted transition-[opacity,color,background-color] duration-120 hover:bg-[var(--row-hover)] hover:text-danger ${
              isActive && !isDirty
                ? "opacity-55 hover:opacity-100 focus-visible:opacity-100 group-hover:opacity-100"
                : "opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
            }`}
            aria-label={t`Close ${basename}`}
            tabIndex={-1}
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              event.preventDefault();
              onClose();
            }}
          >
            <X className="size-3" />
          </button>
        </span>
      </div>
    </ContextMenu>
  );
}
