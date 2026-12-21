import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Monaco } from "@monaco-editor/react";
import { Dropdown, Label, toast } from "@heroui/react";
import { ChevronDown } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { FileIcon } from "@/renderer/components/common";
import { useIsAnyEditorTabDragging } from "@/renderer/dnd";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import {
  macosTrafficLightPadClass,
  nativeTitlebarHeight,
  panelHeaderIconButtonClass,
  rightWindowControlsPadClass,
} from "@/renderer/components/layout/sidebarChrome";
import {
  useActiveBufferStatus,
  useActiveTabPath,
  useIsActiveBufferDirty,
  useIsTabDirty,
  useIsTabPreview,
  useTabParentLabel,
  useTabPaths,
} from "@/renderer/state/fileEditorSelectors";
import { isSvgFile } from "@/shared/fileMedia";
import { getBasename, isMarkdownFile } from "@/shared/pathUtils";
import { useResolvedTheme } from "./parts/monacoThemes";
import { SortableTab } from "./parts/SortableTab";
import { EditorToolbar } from "./parts/EditorToolbar";
import { MobileFileEditorActions } from "./parts/MobileFileEditorActions";
import { useHorizontalTabStrip } from "./parts/useHorizontalTabStrip";
import { useLspLifecycle } from "./parts/useLspSync";
import { EditorBody } from "./parts/EditorBody";

export { getLanguageFromPath } from "./parts/langMap";

function handleEditorTabArrowKeys(
  event: ReactKeyboardEvent<HTMLElement>,
  paths: readonly string[],
  currentPath: string,
  onSelect: (path: string) => void,
) {
  const index = paths.indexOf(currentPath);
  if (index === -1 || paths.length < 2) return;

  let nextIndex: number;
  if (event.key === "ArrowLeft") nextIndex = (index - 1 + paths.length) % paths.length;
  else if (event.key === "ArrowRight") nextIndex = (index + 1) % paths.length;
  else if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = paths.length - 1;
  else return;

  const nextPath = paths[nextIndex];
  if (nextPath === undefined) return;
  event.preventDefault();
  onSelect(nextPath);
  const tabs = event.currentTarget
    .closest('[role="tablist"]')
    ?.querySelectorAll<HTMLElement>('[role="tab"]');
  tabs?.[nextIndex]?.focus();
}

export function FileEditorPane(props: {
  showTabs: boolean;
  headerNeedsTrafficLightPad?: boolean;
  headerNeedsWindowControlsPad?: boolean;
  onOpenFullscreen?: () => void;
  onClose?: () => void;
  mobileControls?: boolean;
}) {
  const { t } = useLingui();
  const activePath = useFileEditorStore((state) => state.activePath);
  const rootProjectLocation = useFileEditorStore(
    (state) => state.rootContext?.projectLocation ?? null,
  );
  const isDirty = useIsActiveBufferDirty();
  const bufferStatus = useActiveBufferStatus();
  const markdownPreviewPath = useFileEditorStore((state) => state.markdownPreviewPath);
  const [monacoInstance, setMonacoInstance] = useState<Monaco | null>(null);
  const theme = useResolvedTheme();

  const hasSourcePreview = activePath ? isMarkdownFile(activePath) || isSvgFile(activePath) : false;

  const { notifyDidSave } = useLspLifecycle(monacoInstance);

  // Derived from the store so the eye button, the shortcut, and fresh mounts
  // always agree on the preview state.
  const showPreview = Boolean(activePath && hasSourcePreview && markdownPreviewPath === activePath);

  async function handleSave(path: string) {
    try {
      await useFileEditorStore.getState().saveFile(path);
      notifyDidSave(path);
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : String(error));
    }
  }

  function togglePreview() {
    useFileEditorStore.getState().toggleMarkdownPreview();
  }

  function handleCloseMultipleTabs(targetPaths: readonly string[]) {
    const store = useFileEditorStore.getState();
    const pathsToClose = targetPaths.filter((path) => store.tabs.includes(path));
    if (pathsToClose.length === 0) return;

    const dirtyPaths = pathsToClose.filter((path) => {
      const tabBuffer = store.buffers[path];
      return tabBuffer?.status === "ready" && tabBuffer.isDirty;
    });

    if (dirtyPaths.length > 0) {
      const path = dirtyPaths[0];
      const count = dirtyPaths.length;
      const message =
        count === 1 && path !== undefined
          ? t`Discard unsaved changes in ${path}?`
          : t`Discard unsaved changes in ${count} files?`;
      if (!window.confirm(message)) {
        return;
      }
      for (const dirtyPath of dirtyPaths) {
        store.discardFileChanges(dirtyPath);
      }
    }

    store.closeTabs(pathsToClose);
  }

  function handleCloseTab(path: string) {
    handleCloseMultipleTabs([path]);
  }

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === "w") {
        const path = useFileEditorStore.getState().activePath;
        if (path) {
          e.preventDefault();
          handleCloseTab(path);
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "s" && showPreview) {
        const path = useFileEditorStore.getState().activePath;
        if (path) {
          e.preventDefault();
          void handleSave(path);
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  const monacoTheme = theme === "dark" ? "poracode-dark" : "poracode-light";

  return (
    <div
      className={`flex h-full min-h-0 flex-col bg-[var(--content-background)] ${
        props.mobileControls ? "pt-[var(--m-page-header-safe-zone)]" : ""
      }`}
    >
      {props.mobileControls && activePath ? (
        <MobileFileEditorActions
          isDirty={isDirty}
          isMarkdown={hasSourcePreview}
          showPreview={showPreview}
          onSave={() => void handleSave(activePath)}
          onTogglePreview={togglePreview}
        />
      ) : null}

      {props.showTabs ? (
        <TabStripHeader
          isDirty={isDirty}
          hasRenderedView={hasSourcePreview}
          showPreview={showPreview}
          onTogglePreview={togglePreview}
          activePath={activePath}
          headerNeedsTrafficLightPad={props.headerNeedsTrafficLightPad ?? false}
          headerNeedsWindowControlsPad={props.headerNeedsWindowControlsPad ?? false}
          onSave={(path) => void handleSave(path)}
          handleCloseTab={handleCloseTab}
          handleCloseMultipleTabs={handleCloseMultipleTabs}
          {...(props.onOpenFullscreen ? { onOpenFullscreen: props.onOpenFullscreen } : {})}
          {...(props.onClose ? { onClose: props.onClose } : {})}
        />
      ) : null}

      {activePath && bufferStatus ? (
        <>
          {!props.showTabs && !props.mobileControls ? (
            <div
              className={`flex shrink-0 items-center gap-1.5 border-b border-[var(--hairline)] px-3 ${
                props.headerNeedsTrafficLightPad ? macosTrafficLightPadClass : ""
              } ${props.headerNeedsWindowControlsPad ? `poracode-top-row-drag ${rightWindowControlsPadClass}` : ""}`}
              style={{ height: nativeTitlebarHeight() }}
            >
              <span className="min-w-0 truncate text-xs font-medium text-foreground">
                {getBasename(activePath)}
                {isDirty ? " *" : ""}
              </span>
              <div className="flex-1" />
              <div className="poracode-content-over-drag-region flex items-center gap-0.5">
                <EditorToolbar
                  hasRenderedView={hasSourcePreview}
                  showPreview={showPreview}
                  onTogglePreview={togglePreview}
                  isDirty={isDirty}
                  activePath={activePath}
                  onSave={() => void handleSave(activePath)}
                  {...(props.onOpenFullscreen ? { onOpenFullscreen: props.onOpenFullscreen } : {})}
                  {...(props.onClose ? { onClose: props.onClose } : {})}
                />
              </div>
            </div>
          ) : null}

          <EditorBody
            activePath={activePath}
            projectLocation={rootProjectLocation}
            bufferStatus={bufferStatus}
            monacoTheme={monacoTheme}
            onMonacoReady={setMonacoInstance}
            showPreview={showPreview}
            isMarkdown={hasSourcePreview}
            onSave={(path) => void handleSave(path)}
          />
        </>
      ) : (
        <div className="flex h-full items-center justify-center px-8 text-center text-sm text-muted">
          <Trans>Select a file to start editing.</Trans>
        </div>
      )}
    </div>
  );
}

function OverflowTabRowContent(props: { path: string }) {
  const isDirty = useIsTabDirty(props.path);
  const isPreview = useIsTabPreview(props.path);
  const parentLabel = useTabParentLabel(props.path);
  const basename = getBasename(props.path);

  return (
    <>
      <FileIcon path={props.path} className="size-3.5 shrink-0" />
      <Label className="flex min-w-0 flex-1 items-center gap-1 text-xs">
        <span className={`min-w-0 truncate ${isPreview ? "italic" : ""}`}>{basename}</span>
        {parentLabel ? (
          <span className="max-w-[120px] shrink-0 truncate text-[11px] font-normal text-muted/75">
            {parentLabel}
          </span>
        ) : null}
      </Label>
      {isDirty ? (
        <span aria-hidden className="ml-auto size-1.5 shrink-0 rounded-full bg-accent" />
      ) : null}
    </>
  );
}

function EditorTabsOverflowMenu(props: { paths: readonly string[]; activePath: string | null }) {
  const { t } = useLingui();

  return (
    <Dropdown>
      <Dropdown.Trigger aria-label={t`Open files`} className={panelHeaderIconButtonClass}>
        <ChevronDown className="size-3.5" />
      </Dropdown.Trigger>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu
          aria-label={t`Open files`}
          className="poracode-menu max-h-72 min-w-52 overflow-y-auto"
          onAction={(key) => {
            useFileEditorStore.getState().setActivePath(String(key));
          }}
        >
          {props.paths.map((path) => {
            const isActive = path === props.activePath;
            return (
              <Dropdown.Item
                key={path}
                id={path}
                textValue={getBasename(path)}
                className={isActive ? "bg-[var(--row-active)] font-medium text-foreground" : ""}
              >
                <OverflowTabRowContent path={path} />
              </Dropdown.Item>
            );
          })}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

function TabStripHeader(props: {
  isDirty: boolean;
  hasRenderedView: boolean;
  showPreview: boolean;
  onTogglePreview: () => void;
  activePath: string | null;
  headerNeedsTrafficLightPad: boolean;
  headerNeedsWindowControlsPad: boolean;
  onSave: (path: string) => void;
  handleCloseTab: (path: string) => void;
  handleCloseMultipleTabs: (paths: readonly string[]) => void;
  onOpenFullscreen?: () => void;
  onClose?: () => void;
}) {
  const { t } = useLingui();
  const paths = useTabPaths();
  const activeTabPath = useActiveTabPath();
  const isAnyTabDragging = useIsAnyEditorTabDragging();
  const tabOrderKey = paths.join("\0");
  const { scrollerRef, trackRef, indicator, isOverflowing } = useHorizontalTabStrip({
    activePath: activeTabPath,
    tabOrderKey,
    isAnyTabDragging,
  });

  if (paths.length === 0) return null;

  const useStaticActiveBg = !indicator.visible || isAnyTabDragging;

  return (
    <div
      className={`flex shrink-0 items-center gap-1.5 border-b border-[var(--hairline)] pl-1.5 pr-2.5 ${
        props.headerNeedsTrafficLightPad ? macosTrafficLightPadClass : ""
      } ${props.headerNeedsWindowControlsPad ? `poracode-top-row-drag ${rightWindowControlsPadClass}` : ""}`}
      style={{ height: nativeTitlebarHeight() }}
    >
      <div
        ref={scrollerRef}
        className="poracode-editor-tab-scroller no-scrollbar flex h-full min-w-0 flex-1 items-center overflow-x-auto"
        onWheel={(event) => {
          // Map vertical wheel to horizontal scrolling so overflowed tabs are reachable.
          if (event.deltaY !== 0) event.currentTarget.scrollLeft += event.deltaY;
        }}
      >
        <div
          ref={trackRef}
          className="relative flex items-center gap-0.5 px-0.5"
          role="tablist"
          aria-label={t`Editor tabs`}
        >
          <span
            aria-hidden
            data-editor-tab-indicator=""
            className={`poracode-editor-tab-indicator ${
              indicator.animate ? "poracode-editor-tab-indicator--animate" : ""
            }`}
            style={{
              transform: `translate3d(${indicator.x}px, 0, 0)`,
              width: indicator.width,
              opacity: indicator.visible ? 1 : 0,
            }}
          />
          {paths.map((path, index) => (
            <SortableTab
              key={path}
              path={path}
              index={index}
              tabCount={paths.length}
              useStaticActiveBg={useStaticActiveBg}
              onSelect={() => useFileEditorStore.getState().setActivePath(path)}
              onClose={() => props.handleCloseTab(path)}
              onCloseOthers={() =>
                props.handleCloseMultipleTabs(paths.filter((candidate) => candidate !== path))
              }
              onCloseToRight={() => props.handleCloseMultipleTabs(paths.slice(index + 1))}
              onDoubleClick={() => useFileEditorStore.getState().pinTab(path)}
              onArrowKey={(event) =>
                handleEditorTabArrowKeys(event, paths, path, (nextPath) =>
                  useFileEditorStore.getState().setActivePath(nextPath),
                )
              }
            />
          ))}
        </div>
      </div>

      <div className="poracode-content-over-drag-region flex shrink-0 items-center gap-1">
        {isOverflowing ? <EditorTabsOverflowMenu paths={paths} activePath={activeTabPath} /> : null}
        <span aria-hidden className="mx-0.5 h-3.5 w-px bg-[var(--hairline)]" />
        <div className="flex items-center gap-0.5">
          <EditorToolbar
            hasRenderedView={props.hasRenderedView}
            showPreview={props.showPreview}
            onTogglePreview={props.onTogglePreview}
            isDirty={props.isDirty}
            activePath={props.activePath}
            onSave={() => props.activePath && props.onSave(props.activePath)}
            {...(props.onOpenFullscreen ? { onOpenFullscreen: props.onOpenFullscreen } : {})}
            {...(props.onClose ? { onClose: props.onClose } : {})}
          />
        </div>
      </div>
    </div>
  );
}
