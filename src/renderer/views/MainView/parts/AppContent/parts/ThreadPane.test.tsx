import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/components/providers/bootstrap";
import { AppProvider } from "@/renderer/components/ui/provider";
import { AppDndProvider } from "@/renderer/dnd";
import { useAppStore } from "@/renderer/state/appStore";
import {
  composerDraftStorage,
  resetComposerDraftStorageForTest,
} from "@/renderer/state/composerDraftStorage";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useThreadTodoDockStore } from "@/renderer/state/threadTodoDockStore";
import { useThreadStickyPromptStore } from "@/renderer/state/threadStickyPromptStore";
import { buildPaneLayoutFromLegacy } from "@/shared/paneLayout";
import type { Project, Thread } from "@/shared/contracts";
import {
  PaneDropRegistryProbe,
  PaneRegistrySnapshotProbe,
  type PaneRegistrySnapshot,
  expectNoDisabledDraggableAncestor,
  queryDndActivatorArtifacts,
  settleDndAttributes,
} from "./paneDragTestUtils";
import { ThreadPane } from "./ThreadPane";

const { bridge, captureFileCheckpoint, runtimeActions, layoutState, windowActions } = vi.hoisted(
  () => ({
    bridge: {
      startThread: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      interruptThread: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      setPendingSteer: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      clearPendingSteer: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      writeTerminal: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      searchProjectFiles: vi
        .fn<() => Promise<{ entries: unknown[]; totalIndexed: number }>>()
        .mockResolvedValue({ entries: [], totalIndexed: 0 }),
      dbGetThreadRuntimeItems: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      dbGetThreadRuntimeItemsPage: vi
        .fn<() => Promise<{ items: unknown[]; hasMoreBefore: boolean }>>()
        .mockResolvedValue({ items: [], hasMoreBefore: false }),
      dbGetLatestThreadGoalItem: vi.fn<() => Promise<unknown | null>>().mockResolvedValue(null),
      listFileCheckpoints: vi
        .fn<() => Promise<{ checkpoints: unknown[]; turns: unknown[] }>>()
        .mockResolvedValue({ checkpoints: [], turns: [] }),
      dbGetThreadCompletedTurns: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      dbGetThreadContextUsage: vi.fn<() => Promise<unknown | null>>().mockResolvedValue(null),
      getProviderUsage: vi.fn<() => Promise<null>>().mockResolvedValue(null),
      setRendererEventInterests: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    },
    captureFileCheckpoint: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    runtimeActions: {
      changeThreadConfig: vi.fn<() => void>(),
      resolveThreadServerRequest: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      submitThreadInput: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    },
    layoutState: { compact: false },
    windowActions: {
      capability: false,
      openThreadWindow: vi.fn<(thread: Thread) => void>(),
    },
  }),
);

vi.mock("@/renderer/actions/threadWindowActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/actions/threadWindowActions")>();
  return {
    ...actual,
    canOpenThreadWindow: () => windowActions.capability,
    openThreadWindow: windowActions.openThreadWindow,
  };
});

vi.mock("@/renderer/actions/threadRuntimeActions", () => ({
  changeThreadConfig: runtimeActions.changeThreadConfig,
  resolveThreadServerRequest: runtimeActions.resolveThreadServerRequest,
  submitThreadInput: runtimeActions.submitThreadInput,
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridge,
  isRemoteSession: () => false,
  isCompactClientSurface: () => layoutState.compact,
  isDevApp: () => false,
}));

vi.mock("@/renderer/actions/fileCheckpointActions", () => ({
  captureFileCheckpoint,
  hydrateFileCheckpoints: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  finalizeFileCheckpoint: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

vi.mock("@/renderer/components/thread/TerminalPane", () => ({
  TerminalPane: (props: { onTerminalResize?: (size: { cols: number; rows: number }) => void }) => (
    <div>
      terminal pane
      <button onClick={() => props.onTerminalResize?.({ cols: 120, rows: 40 })} type="button">
        report terminal size
      </button>
    </div>
  ),
}));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => layoutState.compact,
}));

const THREAD: Thread = {
  id: "thread-pane-a11y",
  projectId: "project-1",
  title: "Pane accessibility",
  agentKind: "codex",
  config: { model: "gpt-5.4" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const PROJECT: Project = {
  id: "project-1",
  name: "Pane Accessibility Project",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: new Date().toISOString(),
};

function getPaneElement(container: HTMLElement): HTMLElement {
  const pane = container.querySelector("[data-poracode-thread-pane]");
  expect(pane).not.toBeNull();
  return pane as HTMLElement;
}

function getDragTarget(container: HTMLElement): HTMLElement {
  const target = container.querySelector("[data-poracode-thread-drag-target]");
  expect(target).not.toBeNull();
  return target as HTMLElement;
}

const POINTER = { button: 0, isPrimary: true, pointerType: "mouse", pointerId: 1 } as const;

function startPaneDrag(element: Element) {
  fireEvent.pointerDown(element, {
    ...POINTER,
    clientX: 10,
    clientY: 10,
    screenX: 10,
    screenY: 10,
  });
  fireEvent.pointerMove(document, {
    ...POINTER,
    clientX: 30,
    clientY: 30,
    screenX: 30,
    screenY: 30,
  });
}

function makeUi(paneCount: number, snapshotRef?: { current: () => string | null }) {
  return (
    <AppProvider>
      <AppDndProvider
        onSidebarSortEnd={() => undefined}
        onPaneDrop={() => undefined}
        onMainPanelDrop={() => undefined}
        onPanelDockDrop={() => undefined}
        paneLayout={buildPaneLayoutFromLegacy([THREAD.id])}
      >
        {snapshotRef ? (
          <PaneDropRegistryProbe paneId={THREAD.id} snapshotRef={snapshotRef} />
        ) : null}
        <ThreadPane
          threadId={THREAD.id}
          paneCount={paneCount}
          paneAlign="center"
          onClose={() => undefined}
        />
      </AppDndProvider>
    </AppProvider>
  );
}

describe("ThreadPane drag registration accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    layoutState.compact = false;
    windowActions.capability = false;
    useSharedSettings.setState({
      agentSettings: {},
      collapseTerminalComposer: false,
      threadDocksPlacement: "composer",
    });
    useThreadTodoDockStore.setState({ defaultCollapsed: false, byThreadId: {} });
    useAppStore.setState({
      threads: [THREAD],
      projects: [PROJECT],
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeRequestsByThread: {},
      provisioningWorktreeThreadIds: {},
      connectingThreadIds: {},
    });
  });

  afterEach(async () => {
    cleanup();
    try {
      await composerDraftStorage()?.flushRequired();
    } finally {
      resetComposerDraftStorageForTest();
    }
  });

  it("uses the provider icon and title as the single-pane drag target when detach is available", async () => {
    windowActions.capability = true;
    const { container } = render(makeUi(1));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();
    const pane = getPaneElement(container);
    expect(queryDndActivatorArtifacts(pane)).toEqual([target]);
    expectNoDisabledDraggableAncestor(pane);
    expect(target).toHaveAttribute("role", "button");
    expect(target).toHaveClass("poracode-content-over-drag-region");
    // The old separate grip is gone from thread panes; both identity pieces
    // start the drag.
    expect(container.querySelector("[data-poracode-thread-drag-handle]")).toBeNull();
    expect(target.querySelector("[data-poracode-thread-status]")).not.toBeNull();
    expect(target.querySelector(".poracode-thread-pane-title")).not.toBeNull();
    // Outside the identity target, the single-pane header remains the macOS
    // native window drag region instead of turning the title strip into a dnd
    // surface.
    const header = pane.querySelector("[data-poracode-thread-header]")!;
    expect(header.querySelector(".poracode-content-over-drag-region--drag")).not.toBeNull();
  });

  it("hides the single-pane drag target in compact layout even when detach is available", async () => {
    windowActions.capability = true;
    layoutState.compact = true;
    const { container } = render(makeUi(1));
    await settleDndAttributes();
    expect(container.querySelector("[data-poracode-thread-drag-target]")).toBeNull();
    expect(container.querySelector("[data-poracode-thread-drag-handle]")).toBeNull();
    expect(queryDndActivatorArtifacts(getPaneElement(container))).toEqual([]);
  });

  it("exposes a single-pane thread as a clean menu button without drag-button semantics", async () => {
    const { container } = render(makeUi(1));
    await settleDndAttributes();
    const pane = getPaneElement(container);
    expect(queryDndActivatorArtifacts(pane)).toEqual([]);
    expectNoDisabledDraggableAncestor(pane);
    expect(container.querySelector("[data-poracode-thread-drag-target]")).toBeNull();
    expect(container.querySelector("[data-poracode-thread-drag-handle]")).toBeNull();
    // Without a drag target the breadcrumb button opens the Thread actions menu
    // cleanly without any dnd-kit attributes or nested buttons.
    const actionsButton = screen.getByRole("button", { name: /^Thread actions:/ });
    expect(actionsButton).toHaveAttribute("data-poracode-thread-actions", "");
    expect(actionsButton).toHaveAttribute("aria-haspopup", "menu");
    expect(actionsButton).not.toHaveAttribute("aria-roledescription");
    expect(actionsButton).not.toHaveAttribute("aria-disabled");
    expect(actionsButton).not.toHaveAttribute("aria-describedby");
    expect(actionsButton.querySelectorAll("button")).toHaveLength(0);
    expect(pane.hasAttribute("role")).toBe(false);
    expect(pane.hasAttribute("aria-disabled")).toBe(false);

    fireEvent.click(actionsButton);
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("exposes clean semantics in compact layout where pane dragging is unavailable", async () => {
    layoutState.compact = true;
    const { container } = render(makeUi(1));
    await settleDndAttributes();
    const pane = getPaneElement(container);
    expect(queryDndActivatorArtifacts(pane)).toEqual([]);
    expectNoDisabledDraggableAncestor(pane);
    expect(container.querySelector("[data-poracode-thread-drag-target]")).toBeNull();
  });

  it("activates multi-pane dragging on the icon + title target", async () => {
    const { container } = render(makeUi(2));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();
    const pane = getPaneElement(container);
    expect(target).toHaveAttribute("role", "button");
    expect(target).toHaveAttribute("aria-haspopup", "menu");
    expect(target).toHaveAttribute("data-poracode-thread-actions", "");
    expect(target).toHaveAttribute("aria-roledescription", "draggable");
    expect(target).toHaveAttribute("aria-disabled", "false");
    expect(target).toHaveAttribute("tabindex", "0");
    expect(target).toHaveClass("h-6", "rounded-[5px]", "text-xs", "font-normal", "text-foreground");
    // The accessible name is the actions label, title, live status, and move cue;
    // dnd-kit's keyboard instructions keep their own aria-describedby.
    const labelledBy = target.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    const labelText = labelledBy!
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(labelText).toContain("Thread actions");
    expect(labelText).toContain("Pane accessibility");
    expect(labelText).toContain("codex: Idle");
    expect(labelText).toContain("Move pane");
    expect(
      screen.getByRole("button", {
        name: "Thread actions: Pane accessibility · codex: Idle · Move pane",
      }),
    ).toBe(target);
    expect(target.getAttribute("aria-describedby")).toMatch(/^dnd-kit-description/);
    expect(target.querySelector("[data-poracode-thread-status]")).not.toBeNull();
    expect(target.querySelectorAll("[data-poracode-thread-status]")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Hover for status details/ })).toBeNull();
    expect(pane.querySelectorAll("[data-poracode-thread-status-label]")).toHaveLength(1);
    const statusLabelId = labelledBy!.split(" ")[2]!;
    const statusLabel = document.getElementById(statusLabelId);
    expect(statusLabel).toHaveClass("sr-only");
    expect(statusLabel).toHaveTextContent("codex: Idle");
    expect(target.querySelectorAll('button, [tabindex="0"]')).toHaveLength(0);
    const titleTrigger = target.querySelector(".poracode-thread-pane-title");
    expect(titleTrigger).not.toBeNull();
    expect(titleTrigger!.querySelector("span")).toHaveClass("truncate");
    // The hit region is exactly the rendered icon + title. It must not grow to
    // fill the header; the actions claim the remaining space so the blank area
    // stays outside dnd (and keeps native window dragging).
    expect(target).toHaveClass("min-w-0");
    expect(target).toHaveClass("max-w-full");
    expect(target).not.toHaveClass("flex-1");
    expect(titleTrigger).toHaveClass("min-w-0");
    expect(titleTrigger).not.toHaveClass("flex-1");
    const project = pane.querySelector<HTMLElement>(".poracode-thread-pane-project");
    expect(project).not.toBeNull();
    expect(project).toHaveClass("h-6");
    expect(project).toHaveClass("@max-[400px]:w-6");
    // The project breadcrumb is a real button before the drag target (Variant A
    // breadcrumb order): never inside it, and not grouped with right-side actions.
    expect(target.contains(project)).toBe(false);
    expect(
      (project!.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true);
    expect(project!.closest("[data-poracode-thread-header-controls]")).toBeNull();
    const controls = pane.querySelector<HTMLElement>("[data-poracode-thread-header-controls]");
    expect(controls).not.toBeNull();
    expect(controls).toHaveClass("ml-auto");
    expect(
      (target.compareDocumentPosition(controls!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true);
    expect(controls?.contains(project)).toBe(false);
    expect(controls!.querySelector("[data-poracode-thread-close]")).not.toBeNull();
    // The activator is one named control wrapping passive identity pieces —
    // never a nested button, and never an ancestor of the header controls.
    expect(target.querySelectorAll("button")).toHaveLength(0);
    expect(target.querySelector("[data-poracode-thread-close]")).toBeNull();
    expect(target.querySelector("[data-poracode-thread-actions]")).toBeNull();
    expect(target.querySelector(".poracode-thread-pane-project")).toBeNull();
    // The pane itself must never become the activator, and nothing else inside
    // the pane may pick up activator branding (composer included).
    expect(pane.hasAttribute("role")).toBe(false);
    expect(pane.hasAttribute("aria-disabled")).toBe(false);
    expect(pane.hasAttribute("aria-roledescription")).toBe(false);
    expect(queryDndActivatorArtifacts(pane)).toEqual([target]);
    // Multi-pane headers stay no-drag; only single-pane headers are window
    // drag regions outside their identity target.
    const header = pane.querySelector("[data-poracode-thread-header]")!;
    expect(header.querySelector(".poracode-content-over-drag-region--drag")).toBeNull();
  });

  it("starts and cancels a keyboard pane drag from the target", async () => {
    const { container } = render(makeUi(2));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();
    fireEvent.keyDown(target, { key: " ", code: "Space" });
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBe("true");
    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBeUndefined();
  });

  it("reveals the same status details on activator keyboard focus and closes on Escape", async () => {
    const { container } = render(makeUi(2));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();

    target.focus();
    expect(document.activeElement).toBe(target);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Status:");
    expect(tooltip).toHaveTextContent("Support:");

    // The passive identity adds no nested tab stop or button inside the
    // activator; focus stays on the one drag control.
    expect(target.querySelectorAll('button, [tabindex="0"]')).toHaveLength(0);

    fireEvent.keyDown(target, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(document.activeElement).toBe(target);
    expect(container.querySelectorAll("[data-poracode-thread-status-label]")).toHaveLength(1);
  });

  it("starts a mouse pane drag from the provider icon", async () => {
    const { container } = render(makeUi(2));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();
    const icon = target.querySelector("[data-poracode-thread-status]");
    expect(icon).not.toBeNull();
    startPaneDrag(icon as Element);
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBe("true");
    // Pointer drags bind Escape to the press target (and body), not document.
    fireEvent.keyDown(icon as Element, { key: "Escape", code: "Escape" });
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBeUndefined();
  });

  it("starts a mouse pane drag from the title", async () => {
    const { container } = render(makeUi(2));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();
    const title = target.querySelector(".poracode-thread-pane-title");
    expect(title).not.toBeNull();
    startPaneDrag(title as Element);
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBe("true");
    fireEvent.keyDown(title as Element, { key: "Escape", code: "Escape" });
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBeUndefined();
  });

  it("does not start a pane drag from the header space after the title", async () => {
    windowActions.capability = true;
    const { container } = render(makeUi(1));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();
    // The free space belongs to the header row (a native window drag region),
    // not to the content-sized activator.
    const headerRow = target.parentElement;
    expect(headerRow).not.toBeNull();
    fireEvent.pointerDown(headerRow as Element, {
      ...POINTER,
      clientX: 10,
      clientY: 10,
      screenX: 10,
      screenY: 10,
    });
    fireEvent.pointerMove(document, {
      ...POINTER,
      clientX: 30,
      clientY: 30,
      screenX: 30,
      screenY: 30,
    });
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBeUndefined();
  });

  it("opens the Thread actions menu on click and Enter without triggering drag, while Space starts drag", async () => {
    const { container } = render(makeUi(2));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();

    fireEvent.click(target);
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(document.documentElement.dataset.poracodeDragActive).toBeUndefined();

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    target.focus();
    fireEvent.keyDown(target, { key: "Enter", code: "Enter" });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(document.documentElement.dataset.poracodeDragActive).toBeUndefined();

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    target.focus();
    fireEvent.keyDown(target, { key: " ", code: "Space" });
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBe("true");
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.keyDown(target, { key: "ArrowDown", code: "ArrowDown" });
    await settleDndAttributes();
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.keyDown(target, { key: "Enter", code: "Enter" });
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBeUndefined();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not open the Thread actions menu from a trailing click after dragging the title", async () => {
    const { container } = render(makeUi(2));
    const target = await waitFor(() => {
      const element = container.querySelector("[data-poracode-thread-drag-target]");
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    await settleDndAttributes();
    const title = target.querySelector(".poracode-thread-pane-title");
    expect(title).not.toBeNull();

    startPaneDrag(title as Element);
    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBe("true");

    fireEvent.pointerUp(document, { ...POINTER, clientX: 30, clientY: 30 });
    fireEvent.click(title as Element, POINTER);
    expect(screen.queryByRole("menu")).toBeNull();

    await settleDndAttributes();
    expect(document.documentElement.dataset.poracodeDragActive).toBeUndefined();

    fireEvent.pointerDown(title as Element, POINTER);
    fireEvent.click(title as Element, POINTER);
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("withdraws drag semantics while renaming so the input stays selectable", async () => {
    windowActions.capability = true;
    const { container } = render(makeUi(1));
    await waitFor(() => {
      expect(container.querySelector("[data-poracode-thread-drag-target]")).not.toBeNull();
    });
    await settleDndAttributes();

    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Rename thread" });
    await settleDndAttributes();

    const pane = getPaneElement(container);
    expect(container.querySelector("[data-poracode-thread-drag-target]")).toBeNull();
    expect(input.closest("[data-poracode-thread-drag-target]")).toBeNull();
    expect(input.closest('[role="button"][aria-roledescription="draggable"]')).toBeNull();
    expect(queryDndActivatorArtifacts(pane)).toEqual([]);
    // Renaming also drops the native window drag region so the field can take
    // pointer selection, and marks data-renaming while preserving the header.
    const header = pane.querySelector("[data-poracode-thread-header]")!;
    expect(header).toHaveAttribute("data-renaming", "true");
    expect(header.querySelector(".poracode-content-over-drag-region--drag")).toBeNull();

    input.focus();
    expect(document.activeElement).toBe(input);
    input.setSelectionRange(0, 4);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(4);
  });

  it("keeps the pane registered as a live drop target while single", async () => {
    const snapshotRef = { current: () => null as string | null };
    render(makeUi(1, snapshotRef));
    await settleDndAttributes();
    await waitFor(() => expect(snapshotRef.current()).toBe("attached"));
  });

  it("keeps pane content mounted across 1→2→1 while restoring clean semantics", async () => {
    const snapshotRef = { current: () => null as string | null };
    const ui = (count: number) => makeUi(count, snapshotRef);
    const { container, rerender } = render(ui(1));
    await settleDndAttributes();
    const paneBefore = getPaneElement(container);
    const terminalBefore = screen.getByText("terminal pane");
    expect(container.querySelector("[data-poracode-thread-drag-target]")).toBeNull();

    rerender(ui(2));
    await waitFor(() => {
      expect(container.querySelector("[data-poracode-thread-drag-target]")).not.toBeNull();
    });
    await settleDndAttributes();
    // No pane or content remount on split: composer, transcript, and scroll
    // state live in these nodes. The identity subtree remounts by design
    // (see below), so it is not part of this identity check.
    expect(getPaneElement(container)).toBe(paneBefore);
    expect(screen.getByText("terminal pane")).toBe(terminalBefore);
    expect(getDragTarget(container).querySelector(".poracode-thread-pane-title")).not.toBeNull();
    expect(snapshotRef.current()).toBe("attached");
    const dragTargetBefore = getDragTarget(container);

    rerender(ui(1));
    await settleDndAttributes();
    expect(getPaneElement(container)).toBe(paneBefore);
    expect(screen.getByText("terminal pane")).toBe(terminalBefore);
    expect(screen.getByText("Pane accessibility")).toBeInTheDocument();
    // dnd-kit cannot remove activator branding, so the identity wrapper is
    // keyed by drag availability: the branded node must be replaced, not reused
    // with stale role/tabindex attributes.
    expect(dragTargetBefore.isConnected).toBe(false);
    expect(container.querySelector("[data-poracode-thread-drag-target]")).toBeNull();
    expect(queryDndActivatorArtifacts(getPaneElement(container))).toEqual([]);
    expectNoDisabledDraggableAncestor(getPaneElement(container));
    await waitFor(() => expect(snapshotRef.current()).toBe("attached"));
  });

  it("unregisters prior pane entities across in-place thread switches and releases DOM on unmount", async () => {
    const secondThread: Thread = {
      ...THREAD,
      id: "thread-pane-2",
      title: "Second thread",
      presentationMode: "gui",
    };
    const thirdThread: Thread = {
      ...THREAD,
      id: "thread-pane-3",
      title: "Third thread",
      presentationMode: "gui",
    };
    useAppStore.setState({
      threads: [{ ...THREAD, presentationMode: "gui" }, secondThread, thirdThread],
    });

    const registryRef = {
      current: (): PaneRegistrySnapshot => ({ draggables: [], droppables: [] }),
    };

    const slotUi = (activeThreadId: string | null) => (
      <AppProvider>
        <AppDndProvider
          onSidebarSortEnd={() => undefined}
          onPaneDrop={() => undefined}
          onMainPanelDrop={() => undefined}
          onPanelDockDrop={() => undefined}
          paneLayout={buildPaneLayoutFromLegacy(
            activeThreadId ? [activeThreadId, "peer"] : ["peer"],
          )}
        >
          <PaneRegistrySnapshotProbe snapshotRef={registryRef} />
          {activeThreadId ? (
            <ThreadPane
              key="pane-slot:slot-1"
              threadId={activeThreadId}
              paneCount={2}
              paneAlign="center"
              onClose={() => undefined}
            />
          ) : null}
        </AppDndProvider>
      </AppProvider>
    );

    const { container, rerender } = render(slotUi(THREAD.id));
    await settleDndAttributes();
    const initialPaneElement = getPaneElement(container);
    expect(registryRef.current()).toEqual({
      draggables: [
        {
          id: `pane:${THREAD.id}`,
          hasElement: true,
          hasHandle: true,
          elementConnected: true,
        },
      ],
      droppables: [
        {
          id: `pane-drop:${THREAD.id}`,
          hasElement: true,
          elementConnected: true,
        },
      ],
    });

    // Switch threadId in place on the same `pane-slot:slot-1` instance.
    rerender(slotUi(secondThread.id));
    await settleDndAttributes();
    expect(getPaneElement(container)).toBe(initialPaneElement);
    expect(registryRef.current()).toEqual({
      draggables: [
        {
          id: `pane:${secondThread.id}`,
          hasElement: true,
          hasHandle: true,
          elementConnected: true,
        },
      ],
      droppables: [
        {
          id: `pane-drop:${secondThread.id}`,
          hasElement: true,
          elementConnected: true,
        },
      ],
    });

    rerender(slotUi(thirdThread.id));
    await settleDndAttributes();
    expect(getPaneElement(container)).toBe(initialPaneElement);
    expect(registryRef.current()).toEqual({
      draggables: [
        {
          id: `pane:${thirdThread.id}`,
          hasElement: true,
          hasHandle: true,
          elementConnected: true,
        },
      ],
      droppables: [
        {
          id: `pane-drop:${thirdThread.id}`,
          hasElement: true,
          elementConnected: true,
        },
      ],
    });

    // Unmount the pane after multiple in-place id transitions and verify zero
    // leaked entities or detached DOM references remain in the live registry.
    rerender(slotUi(null));
    await settleDndAttributes();
    expect(initialPaneElement.isConnected).toBe(false);
    expect(registryRef.current()).toEqual({
      draggables: [],
      droppables: [],
    });
  });

  it("registers and unregisters the secondary scrolled-prompt pane draggable cleanly", async () => {
    useThreadStickyPromptStore.setState({ entries: {} });
    const registryRef: { current: () => PaneRegistrySnapshot } = {
      current: () => ({ draggables: [], droppables: [] }),
    };

    const { rerender } = render(
      <AppProvider>
        <AppDndProvider
          onSidebarSortEnd={() => undefined}
          onPaneDrop={() => undefined}
          onMainPanelDrop={() => undefined}
          onPanelDockDrop={() => undefined}
          paneLayout={buildPaneLayoutFromLegacy([THREAD.id, "peer"])}
        >
          <PaneRegistrySnapshotProbe snapshotRef={registryRef} />
          <ThreadPane
            threadId={THREAD.id}
            paneCount={2}
            paneAlign="center"
            onClose={() => undefined}
          />
        </AppDndProvider>
      </AppProvider>,
    );
    await settleDndAttributes();
    expect(registryRef.current().draggables.map((entry) => entry.id)).toEqual([
      `pane:${THREAD.id}`,
    ]);

    const owner = Symbol("prompt-owner");
    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(THREAD.id, owner, {
        itemId: "prompt-1",
        preview: "Scroll me",
        pieces: [],
        promptNumber: 1,
        totalPrompts: 2,
        onScrollToPrompt: () => {},
      });
    });
    await settleDndAttributes();
    expect(registryRef.current().draggables).toEqual([
      {
        id: `pane:${THREAD.id}`,
        hasElement: true,
        hasHandle: true,
        elementConnected: true,
      },
      {
        id: `pane-prompt:${THREAD.id}`,
        hasElement: true,
        hasHandle: true,
        elementConnected: true,
      },
    ]);

    act(() => {
      useThreadStickyPromptStore.setState({ entries: {} });
    });
    await settleDndAttributes();
    expect(registryRef.current().draggables.map((entry) => entry.id)).toEqual([
      `pane:${THREAD.id}`,
    ]);

    rerender(
      <AppProvider>
        <AppDndProvider
          onSidebarSortEnd={() => undefined}
          onPaneDrop={() => undefined}
          onMainPanelDrop={() => undefined}
          onPanelDockDrop={() => undefined}
          paneLayout={buildPaneLayoutFromLegacy(["peer"])}
        >
          <PaneRegistrySnapshotProbe snapshotRef={registryRef} />
        </AppDndProvider>
      </AppProvider>,
    );
    await settleDndAttributes();
    expect(registryRef.current()).toEqual({ draggables: [], droppables: [] });
  });
});
