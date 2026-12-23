import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Description, Dropdown, Label, Tooltip } from "@heroui/react";
import {
  FileDiff,
  FolderOpen,
  Info,
  NotebookPen,
  PanelRightOpen,
  Smartphone,
  TerminalSquare,
} from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { isHomeProjectId } from "@/shared/homeScope";
import {
  closeAllPanels,
  dismissRightOverlay,
  openFilesPanel,
  openNotesPanel,
  showGitReviewPanel,
  toggleThreadInfoPanel,
} from "@/renderer/actions/panelActions";
import { openTerminal, openWorktreeTerminal } from "@/renderer/actions/terminalActions";
import { selectFocusedThreadId, useFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import { useAppStore } from "@/renderer/state/appStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePanelVisibility } from "@/renderer/views/MainView/parts/AppShell/parts/usePanelVisibility";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { floatingGlassSurfaceClass } from "@/renderer/components/layout/floatingGlass";
import { useThreadToolRailDrag } from "./useThreadToolRailDrag";
import { ThreadActionIconButton } from "./ThreadActionIconButton";
import { ThreadInfoTooltipContent } from "./ThreadInfoButton";
import {
  HOVER_CLOSE_DELAY_MS,
  HOVER_OPEN_DELAY_MS,
  isAppDragActive,
  RailPreviewButton,
  RailPreviewGroup,
  useMouseHoverHandlers,
  type RailTool,
} from "./ThreadToolRailButton";
import { ThreadToolPreview } from "./ThreadToolRailPreviews";

/**
 * Floating side rail: translucent blurred surface with a barely-there hairline
 * edge. Radii match the composer shell (`--radius-4xl`) and its HeroUI buttons
 * (`rounded-3xl`) so the two floating surfaces read as one family.
 */
const railClass = `${floatingGlassSurfaceClass} flex flex-col items-center gap-0.5 rounded-4xl p-1`;

/**
 * Pane width from which an always-open rail clears the chat column instead of
 * covering it: the column is centered and capped at 920px (inside a 1040px
 * shell with 12px side padding), and the rail needs 36px plus an 8px gap on
 * each side — 920 + 2 × 44.
 */
const ALWAYS_OPEN_MIN_PANE_WIDTH = 1008;

function ToolItemBody({ tool }: { tool: RailTool }) {
  const { t } = useLingui();
  const Icon = tool.icon;
  return (
    <>
      <Icon className="size-4 shrink-0 text-muted" />
      <Label>
        {tool.label}
        {tool.active ? (
          <>
            {" "}
            <span className="sr-only">{t`Active`}</span>
          </>
        ) : null}
      </Label>
      {tool.disabledReason ? <Description>{tool.disabledReason}</Description> : null}
      {tool.active ? (
        <span
          aria-hidden="true"
          data-tool-active=""
          className="ml-auto size-1.5 shrink-0 rounded-full bg-accent"
        />
      ) : null}
    </>
  );
}

/**
 * The Thread info menu entry is its own row, not a nested control. Hovering
 * or focusing the item previews this thread's facts without taking the panel;
 * activating it (mouse or keyboard) opens the panel for this thread.
 */
function ThreadInfoMenuItem(props: { tool: RailTool; threadId: string }) {
  const { tool, threadId } = props;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const previewOpen = hovered || focused;
  const tooltipId = useId();
  return (
    <Dropdown.Item
      id={tool.id}
      textValue={tool.label}
      {...(previewOpen ? { "aria-describedby": tooltipId } : {})}
      onHoverStart={() => setHovered(true)}
      onHoverEnd={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <Tooltip delay={150} isOpen={previewOpen}>
        <Tooltip.Trigger
          className="flex min-w-0 flex-1 items-center gap-3"
          role="none"
          tabIndex={-1}
        >
          <ToolItemBody tool={tool} />
        </Tooltip.Trigger>
        <ThreadInfoTooltipContent threadId={threadId} placement="left" id={tooltipId} />
      </Tooltip>
    </Dropdown.Item>
  );
}

/**
 * Header launcher: a standard dropdown of the tools. While one of this thread's
 * tools holds the right panel (`hidesPanel`) the same icon is a hide toggle
 * instead, so it never opens the menu then. Pointer dwell opens the menu in
 * show-tools mode; moving into the portaled menu keeps it open. The open state
 * is local on purpose: it resets when the side rail takes over and this
 * component unmounts.
 */
function HeaderToolMenu(props: {
  threadId: string;
  tools: RailTool[];
  hidesPanel: boolean;
  threadInfoActive: boolean;
  onHidePanel: () => void;
}) {
  const { t } = useLingui();
  const { threadId, tools, hidesPanel, threadInfoActive, onHidePanel } = props;
  const [open, setOpen] = useState(false);
  const [openedBy, setOpenedBy] = useState<"hover" | "explicit">("explicit");
  const openedByRef = useRef<"hover" | "explicit">("explicit");
  const launcherRef = useRef<HTMLButtonElement>(null);
  const hoverOpeningRef = useRef(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  // The pane shell focuses this pane from its focus-capture listener before a
  // press reaches the tools launcher. Capture the panel state that was true
  // when interaction began so switching panes opens this thread's panel instead
  // of reading the freshly focused pane as an active toggle.
  const infoPressRef = useRef<{ wasFocused: boolean; wasActive: boolean } | null>(null);
  const captureInfoPressState = () => {
    if (infoPressRef.current === null) {
      infoPressRef.current = {
        wasFocused: selectFocusedThreadId(useAppStore.getState()) === threadId,
        wasActive: threadInfoActive,
      };
    }
  };
  const endInfoPressState = () => {
    infoPressRef.current = null;
  };
  const activateThreadInfo = () => {
    const initial = infoPressRef.current;
    infoPressRef.current = null;
    toggleThreadInfoPanel(threadId, {
      wasActive: initial?.wasActive ?? threadInfoActive,
      ...(initial ? { wasFocused: initial.wasFocused } : {}),
    });
  };
  // The capture exists only for the current menu interaction; do not let a
  // dismissed menu leak its pre-focus panel state into the next open. A closed
  // menu also forgets which interaction opened it: the next open is classified
  // from its own trigger, not from the previous hover.
  useEffect(() => {
    if (open) return;
    hoverOpeningRef.current = false;
    infoPressRef.current = null;
  }, [open]);

  const clearOpenTimer = () => {
    if (openTimerRef.current === null) return;
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = null;
  };
  const clearCloseTimer = () => {
    if (closeTimerRef.current === null) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  };
  useEffect(
    () => () => {
      if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    },
    [],
  );

  // A tool taking the panel while the menu is open must not leave `open` set, or
  // the menu would resurface when the panel is released.
  const blocked = hidesPanel;
  const blockedRef = useRef(blocked);
  useEffect(() => {
    blockedRef.current = blocked;
  }, [blocked]);
  if (blocked && open) setOpen(false);
  const disabledKeys = tools.filter((tool) => tool.disabled).map((tool) => tool.id);

  const scheduleOpen = () => {
    if (blocked) return;
    if (isAppDragActive()) return;
    clearCloseTimer();
    if (open || openTimerRef.current !== null) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      if (blockedRef.current) return;
      if (isAppDragActive()) return;
      captureInfoPressState();
      hoverOpeningRef.current = true;
      openedByRef.current = "hover";
      setOpenedBy("hover");
      setOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };
  const scheduleClose = () => {
    // Leaving always cancels a pending hover-open, but only a menu that hover
    // itself opened is dismissed on leave. An explicitly clicked or keyboard
    // opened menu stays until Escape, a press, or an action closes it.
    clearOpenTimer();
    if (openedByRef.current !== "hover") return;
    if (closeTimerRef.current !== null) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };
  const handlePointerLeave = () => {
    scheduleClose();
    // A press that never opened the menu must not leave pre-focus panel state
    // behind for the next interaction.
    if (!open) endInfoPressState();
  };
  const hoverHandlers = useMouseHoverHandlers(scheduleOpen);
  const handleOpenChange = (next: boolean) => {
    clearOpenTimer();
    clearCloseTimer();
    if (next) captureInfoPressState();
    if (next && !hoverOpeningRef.current) {
      openedByRef.current = "explicit";
      setOpenedBy("explicit");
    }
    hoverOpeningRef.current = false;
    setOpen(next && !blocked);
  };
  // The tooltip trigger stops Escape in its own document capture listener, so
  // close the menu (and the preview it unmounts) for both hover and explicit opens.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      if (openedBy === "explicit") launcherRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, openedBy]);
  return (
    <div
      data-poracode-thread-tool-rail=""
      data-placement="header"
      className="poracode-overlay-header__controls relative flex shrink-0 items-center"
      onPointerDownCapture={captureInfoPressState}
      onFocusCapture={captureInfoPressState}
    >
      <Dropdown isOpen={open && !blocked} onOpenChange={handleOpenChange}>
        <ThreadActionIconButton
          ref={launcherRef}
          id={`thread-tools-${threadId}`}
          aria-label={t`Show thread tools`}
          {...(hidesPanel ? { "aria-expanded": true } : {})}
          className="text-muted/60 hover:text-foreground"
          {...hoverHandlers}
          onPointerLeave={handlePointerLeave}
          onMouseLeave={handlePointerLeave}
          onPress={() => {
            if (hidesPanel) {
              onHidePanel();
              return;
            }
            // A hover-open menu is already showing; the press is a hide action
            // even though no press opened the menu in the first place.
            if (open) {
              clearOpenTimer();
              clearCloseTimer();
              setOpen(false);
            }
          }}
        >
          <PanelRightOpen className="size-3.5" />
        </ThreadActionIconButton>
        <Dropdown.Popover
          placement="bottom end"
          isNonModal={openedBy === "hover"}
          className="min-w-36"
          onMouseEnter={clearCloseTimer}
          onMouseLeave={scheduleClose}
        >
          <Dropdown.Menu
            aria-label={t`Show thread tools`}
            {...(disabledKeys.length > 0 ? { disabledKeys } : {})}
            autoFocus={openedBy === "explicit" ? "first" : false} // eslint-disable-line jsx-a11y/no-autofocus -- React Aria Menu prop
            onMouseEnter={clearCloseTimer}
            onMouseLeave={scheduleClose}
            onAction={(key) => {
              const tool = tools.find((candidate) => candidate.id === key);
              if (!tool || tool.disabled) return;
              if (key === "thread-info") {
                activateThreadInfo();
                return;
              }
              tool.activate();
            }}
          >
            {tools.map((tool) =>
              tool.id === "thread-info" ? (
                <ThreadInfoMenuItem key={tool.id} threadId={threadId} tool={tool} />
              ) : (
                <Dropdown.Item key={tool.id} id={tool.id} textValue={tool.label}>
                  <ToolItemBody tool={tool} />
                </Dropdown.Item>
              ),
            )}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </div>
  );
}

/**
 * Per-pane launcher for the thread-scoped right-panel tools (git, files,
 * terminal, notes, devices, thread info) pointed at *this* thread's project +
 * worktree. Panel-wide tools that are not tied to a thread (usage, browser)
 * stay in the right panel header only.
 *
 * - The tools launcher is omitted while the side rail is rendered; Thread info
 *   is the final icon in that rail instead of a separate header control.
 * - Single pane wide enough that the rail lands beside the centered chat column
 *   instead of over it: permanently open and visible.
 * - Anything narrower (or split panes): a header icon that opens a standard
 *   dropdown of the tools. While one of this thread's tools holds the right
 *   panel, the icon hides the panel instead of opening the menu.
 */
export function ThreadToolRail(props: {
  threadId: string;
  projectId: string;
  worktreePath?: string | undefined;
  worktreePending?: boolean | undefined;
  paneCount: number;
}) {
  const { t } = useLingui();
  const { threadId, projectId, worktreePath, worktreePending = false, paneCount } = props;
  const compactLayout = useCompactLayout();
  const focusedThreadId = useFocusedThreadId();

  const rightPanelTab = usePanelStore((s) => s.rightPanelTab);
  const deviceWorkspaceThreadId = usePanelStore((s) => s.deviceWorkspaceThreadId);
  const gitScoped = usePanelStore(
    (s) =>
      !worktreePending &&
      s.gitReviewAsPanel &&
      s.gitReviewContext?.projectId === projectId &&
      s.gitReviewContext?.worktreePath === worktreePath,
  );
  const filesScoped = usePanelStore(
    (s) =>
      !worktreePending &&
      s.filesPanelContext?.projectId === projectId &&
      s.filesPanelContext?.worktreePath === worktreePath,
  );
  const notesPanelOpen = usePanelStore((s) => s.notesPanelOpen);
  const threadInfoOpen = usePanelStore((s) => s.threadDocksPanelOpen);
  const terminalScoped = useDevTerminalStore(
    (s) =>
      !worktreePending &&
      s.isOpen &&
      s.activeProjectId === projectId &&
      (s.activeWorktreePath ?? undefined) === worktreePath,
  );
  const terminalOnRight = useSharedSettings((s) => s.terminalPosition === "right");
  const { sidePanelOpen } = usePanelVisibility();

  const paneAnchorRef = useRef<HTMLSpanElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const [paneElement, setPaneElement] = useState<HTMLElement | null>(null);
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const [paneHeight, setPaneHeight] = useState<number | null>(null);
  const [railHeight, setRailHeight] = useState<number | null>(null);
  const alwaysOpen =
    paneCount === 1 && paneWidth !== null && paneWidth >= ALWAYS_OPEN_MIN_PANE_WIDTH;
  const sideRailVisible = alwaysOpen && paneElement !== null && !sidePanelOpen;

  useLayoutEffect(() => {
    if (paneCount !== 1 || sidePanelOpen) return;
    // The pane width decides whether the rail clears the centered chat column;
    // its height and the rail height bound rail dragging.
    const pane = paneAnchorRef.current?.closest("[data-poracode-thread-pane]");
    if (!(pane instanceof HTMLElement)) return;
    setPaneElement(pane);
    const rail = railRef.current;

    const skipIfClose = (prev: number | null, next: number) =>
      prev !== null && Math.abs(prev - next) < 0.5 ? prev : next;

    const paneRect = pane.getBoundingClientRect();
    setPaneWidth((prev) => skipIfClose(prev, paneRect.width));
    if (alwaysOpen) {
      setPaneHeight((prev) => skipIfClose(prev, paneRect.height));
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === pane) {
          const rect = entry.contentRect;
          setPaneWidth((prev) => skipIfClose(prev, rect.width));
          if (alwaysOpen) {
            setPaneHeight((prev) => skipIfClose(prev, rect.height));
          }
        } else if (entry.target === rail) {
          setRailHeight((prev) => skipIfClose(prev, entry.contentRect.height));
        }
      }
    });
    observer.observe(pane);
    if (alwaysOpen && rail) observer.observe(rail);
    return () => observer.disconnect();
  }, [alwaysOpen, paneCount, sidePanelOpen]);

  const { offset, isDragging, dragHandlers } = useThreadToolRailDrag({ paneHeight, railHeight });

  // Home-scope "projects" have no repository or file root, matching the tabs
  // the right panel itself hides for that scope.
  const isHomeScope = isHomeProjectId(projectId);
  const gitActive = gitScoped && rightPanelTab === "git";
  const terminalActive = terminalScoped && (!terminalOnRight || rightPanelTab === "terminal");
  const threadInfoActive =
    sidePanelOpen && threadInfoOpen && rightPanelTab === "docks" && focusedThreadId === threadId;

  const pendingWorktreeReason = worktreePending
    ? { disabled: true as const, disabledReason: t`Creating worktree…` }
    : {};
  const tools: RailTool[] = [
    ...(isHomeScope
      ? []
      : [
          {
            id: "git",
            label: t`Git`,
            icon: FileDiff,
            active: gitActive,
            ...pendingWorktreeReason,
            activate: () => {
              if (gitActive) {
                closeAllPanels();
                return;
              }
              showGitReviewPanel(projectId, worktreePath, threadId);
            },
          },
          {
            id: "files",
            label: t`Files`,
            icon: FolderOpen,
            active: filesScoped && rightPanelTab === "files",
            ...pendingWorktreeReason,
            activate: () => {
              openFilesPanel(projectId, worktreePath);
            },
          },
        ]),
    {
      id: "terminal",
      label: t`Terminal`,
      icon: TerminalSquare,
      active: terminalActive,
      ...pendingWorktreeReason,
      activate: () => {
        if (worktreePath) {
          openWorktreeTerminal(projectId, worktreePath);
          return;
        }
        openTerminal(projectId);
      },
    },
    {
      id: "notes",
      label: t`Notes`,
      icon: NotebookPen,
      active: notesPanelOpen && rightPanelTab === "notes",
      activate: openNotesPanel,
    },
    {
      id: "devices",
      label: t`Devices`,
      icon: Smartphone,
      active: deviceWorkspaceThreadId === threadId && rightPanelTab === "devices",
      activate: () => usePanelStore.getState().setDeviceWorkspaceThreadId(threadId),
    },
    {
      id: "thread-info",
      label: t`Thread info`,
      icon: Info,
      active: threadInfoActive,
      activate: () => toggleThreadInfoPanel(threadId, { wasActive: threadInfoActive }),
    },
  ];
  // The header icon hides the right panel while a tool holds it. Notes is
  // panel-wide, so any pane's launcher hides it. Thread info keeps the menu
  // available so its entry can toggle the panel. A bottom-docked terminal does
  // not use the right panel, so it never counts. Compact layout keeps
  // tap-to-open: its panels are full-screen pages, not a side panel.
  const hidesPanel =
    !compactLayout &&
    sidePanelOpen &&
    tools.some(
      (tool) =>
        tool.active && tool.id !== "thread-info" && (tool.id !== "terminal" || terminalOnRight),
    );
  // A right-docked terminal keeps the panel open on its own; a bottom one is not
  // part of the right panel and must survive.
  const hideRightPanel = () => (terminalOnRight ? dismissRightOverlay() : closeAllPanels());
  const railButtons = tools.map((tool) => (
    <RailPreviewButton
      key={tool.id}
      tool={tool}
      id={tool.id === "devices" ? `thread-tool-devices-${threadId}` : undefined}
      preview={
        <ThreadToolPreview
          toolId={tool.id}
          threadId={threadId}
          projectId={projectId}
          worktreePath={worktreePath}
          {...(worktreePending ? { worktreePending: true } : {})}
        />
      }
    />
  ));

  return (
    <>
      {sideRailVisible && paneElement
        ? createPortal(
            <div className="poracode-overlay-header__controls pointer-events-none absolute inset-y-0 right-0 z-20 flex items-start">
              {/* Positioned with a transform, not layout: the rail carries a
                `backdrop-blur` layer, and re-laying it out every drag frame
                makes the compositor flash a stale copy of that backdrop. */}
              <div
                className="pointer-events-auto flex items-start py-3 pl-1.5 pr-1.5"
                style={{ transform: `translateY(${offset}px)` }}
              >
                <div
                  ref={railRef}
                  data-poracode-thread-tool-rail=""
                  data-placement="side"
                  className={`${railClass} ${
                    isDragging ? "cursor-grabbing" : "cursor-default"
                  } touch-none select-none`}
                  {...dragHandlers}
                >
                  <RailPreviewGroup suppressed={isDragging}>{railButtons}</RailPreviewGroup>
                </div>
              </div>
            </div>,
            paneElement,
          )
        : null}
      {sideRailVisible ? null : (
        <HeaderToolMenu
          threadId={threadId}
          tools={tools}
          hidesPanel={hidesPanel}
          threadInfoActive={threadInfoActive}
          onHidePanel={hideRightPanel}
        />
      )}
      <span
        ref={paneAnchorRef}
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 size-0"
      />
    </>
  );
}
