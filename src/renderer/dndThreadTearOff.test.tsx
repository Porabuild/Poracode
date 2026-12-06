import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDraggable, useDroppable } from "@dnd-kit/react";
import { AppDndProvider, type DragSourceData } from "@/renderer/dnd";
import { useAppStore } from "@/renderer/state/appStore";
import { buildPaneLayoutFromLegacy } from "@/shared/paneLayout";
import type { Thread } from "@/shared/contracts";
import { settleDndAttributes } from "@/renderer/views/MainView/parts/AppContent/parts/paneDragTestUtils";

const actions = vi.hoisted(() => ({
  canOpen: true,
  open: vi.fn<(thread: Thread) => void>(),
}));

vi.mock("@/renderer/actions/threadWindowActions", () => ({
  canOpenThreadWindow: () => actions.canOpen,
  openThreadWindow: actions.open,
}));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => false,
}));

const THREAD: Thread = {
  id: "thread-tear-off",
  projectId: "project-1",
  title: "Tear off me",
  agentKind: "codex",
  config: { model: "gpt-5.4" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: false,
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-09-08T10:00:00.000Z",
  updatedAt: "2026-09-08T10:00:00.000Z",
};

const VIEWPORT_RECT = {
  x: 0,
  y: 0,
  left: 0,
  top: 0,
  right: 1024,
  bottom: 768,
  width: 1024,
  height: 768,
  toJSON: () => ({}),
};

function ThreadSource() {
  const { ref, handleRef } = useDraggable({
    id: `thread:${THREAD.id}`,
    type: "thread",
    data: {
      type: "thread",
      threadId: THREAD.id,
      projectId: THREAD.projectId,
    } satisfies DragSourceData,
  });
  return (
    <div ref={ref}>
      <button ref={handleRef} type="button">
        drag thread
      </button>
    </div>
  );
}

function PaneSource(props: { paneId: string }) {
  const { ref, handleRef } = useDraggable({
    id: `pane:${props.paneId}`,
    type: "pane",
    data: { type: "pane", paneId: props.paneId } satisfies DragSourceData,
  });
  return (
    <div ref={ref}>
      <button ref={handleRef} type="button">
        drag pane
      </button>
    </div>
  );
}

function PaneDropTarget() {
  const { ref } = useDroppable({
    id: "pane-drop:target",
    accept: ["thread", "pane"],
    data: { type: "pane-drop-zone", paneId: "target" },
  });
  return (
    <div ref={ref} data-testid="pane-drop-target">
      target pane
    </div>
  );
}

function renderProvider(props: {
  source: "thread" | "pane";
  onPaneDrop?: (source: DragSourceData, target: unknown) => void;
  withDropTarget?: boolean;
}) {
  const paneId = props.source === "pane" ? THREAD.id : "thread-neighbor";
  return render(
    <AppDndProvider
      onSidebarSortEnd={() => undefined}
      onPaneDrop={props.onPaneDrop ?? (() => undefined)}
      onMainPanelDrop={() => undefined}
      onPanelDockDrop={() => undefined}
      paneLayout={buildPaneLayoutFromLegacy(["target"])}
    >
      {props.source === "thread" ? <ThreadSource /> : <PaneSource paneId={paneId} />}
      {props.withDropTarget ? <PaneDropTarget /> : null}
    </AppDndProvider>,
  );
}

const POINTER = { button: 0, isPrimary: true, pointerType: "mouse", pointerId: 1 } as const;

function startDrag(handle: HTMLElement) {
  fireEvent.pointerDown(handle, { ...POINTER, clientX: 10, clientY: 10, screenX: 10, screenY: 10 });
  fireEvent.pointerMove(document, {
    ...POINTER,
    clientX: 30,
    clientY: 30,
    screenX: 30,
    screenY: 30,
  });
}

function movePointer(clientX: number, clientY: number) {
  fireEvent.pointerMove(document, {
    ...POINTER,
    clientX,
    clientY,
    screenX: clientX,
    screenY: clientY,
  });
}

function releasePointer(
  clientX: number,
  clientY: number,
  screenPoint: { x: number; y: number } = { x: clientX, y: clientY },
) {
  fireEvent.pointerUp(document, {
    ...POINTER,
    clientX,
    clientY,
    screenX: screenPoint.x,
    screenY: screenPoint.y,
  });
}

describe("main-window thread tear-off", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.canOpen = true;
    useAppStore.setState({ threads: [THREAD] });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      VIEWPORT_RECT as unknown as DOMRect,
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("opens the dragged sidebar thread when the primary release is outside", async () => {
    renderProvider({ source: "thread" });
    startDrag(screen.getByRole("button", { name: "drag thread" }));
    await settleDndAttributes();
    movePointer(400, 300);
    await settleDndAttributes();
    releasePointer(1200, 300);

    await waitFor(() => expect(actions.open).toHaveBeenCalledExactlyOnceWith(THREAD));
  });

  it("uses the release's screen coordinates, not zoom-relative client coordinates", async () => {
    renderProvider({ source: "thread" });
    startDrag(screen.getByRole("button", { name: "drag thread" }));
    await settleDndAttributes();
    // Under page zoom the client point can still be inside the viewport while
    // the physical pointer is outside the window.
    releasePointer(500, 300, { x: 2000, y: 300 });

    await waitFor(() => expect(actions.open).toHaveBeenCalledExactlyOnceWith(THREAD));
  });

  it("keeps a release inside the window even when client coordinates look outside", async () => {
    renderProvider({ source: "thread" });
    startDrag(screen.getByRole("button", { name: "drag thread" }));
    await settleDndAttributes();
    releasePointer(1200, 300, { x: 500, y: 300 });

    await settleDndAttributes();
    expect(actions.open).not.toHaveBeenCalled();
  });

  it("keeps an inside release on the existing pane drop path", async () => {
    const onPaneDrop = vi.fn<(source: DragSourceData, target: unknown) => void>();
    renderProvider({ source: "thread", withDropTarget: true, onPaneDrop });
    startDrag(screen.getByRole("button", { name: "drag thread" }));
    await settleDndAttributes();
    movePointer(512, 384);
    await settleDndAttributes();
    releasePointer(512, 384);

    await waitFor(() =>
      expect(onPaneDrop).toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread", threadId: THREAD.id }),
        { kind: "replace", paneId: "target" },
      ),
    );
    expect(actions.open).not.toHaveBeenCalled();
  });

  it("prefers tear-off over a stale internal pane target when the release is outside", async () => {
    const onPaneDrop = vi.fn<(source: DragSourceData, target: unknown) => void>();
    renderProvider({ source: "thread", withDropTarget: true, onPaneDrop });
    startDrag(screen.getByRole("button", { name: "drag thread" }));
    await settleDndAttributes();
    // The pointer hovers the pane, so the internal indicator is armed; it is
    // then released outside without another dragover to clear it.
    movePointer(100, 100);
    await settleDndAttributes();
    releasePointer(1200, 300);

    await waitFor(() => expect(actions.open).toHaveBeenCalledExactlyOnceWith(THREAD));
    expect(onPaneDrop).not.toHaveBeenCalled();
  });

  it("tears off a multi-pane grip source", async () => {
    renderProvider({ source: "pane" });
    startDrag(screen.getByRole("button", { name: "drag pane" }));
    await settleDndAttributes();
    releasePointer(-20, 300);

    await waitFor(() => expect(actions.open).toHaveBeenCalledExactlyOnceWith(THREAD));
  });

  it("does nothing outside without the detach capability", async () => {
    actions.canOpen = false;
    const onPaneDrop = vi.fn<(source: DragSourceData, target: unknown) => void>();
    renderProvider({ source: "thread", withDropTarget: true, onPaneDrop });
    startDrag(screen.getByRole("button", { name: "drag thread" }));
    await settleDndAttributes();
    movePointer(100, 100);
    await settleDndAttributes();
    releasePointer(1200, 300);

    await settleDndAttributes();
    expect(actions.open).not.toHaveBeenCalled();
    expect(onPaneDrop).not.toHaveBeenCalled();
  });

  it("does not tear off a canceled pointer drag", async () => {
    renderProvider({ source: "thread" });
    startDrag(screen.getByRole("button", { name: "drag thread" }));
    await settleDndAttributes();
    fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
    await settleDndAttributes();
    expect(actions.open).not.toHaveBeenCalled();
  });
});
