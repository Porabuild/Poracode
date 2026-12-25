import { I18nProvider } from "@lingui/react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/renderer/i18n/i18n";
import { useSidebarOverlayStore } from "@/renderer/state/sidebarOverlayStore";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { OverlayShell } from "@/renderer/components/layout/OverlayShell";
import { AppShell } from "./AppShell";

vi.mock("@/renderer/bridge", () => ({ isMac: () => false, isWindows: () => false }));
const panelMock = vi.hoisted(() => ({ open: true }));
vi.mock("./parts/usePanelVisibility", () => ({
  usePanelVisibility: () => ({
    rightPanelOpen: panelMock.open,
    gitPanelOpen: panelMock.open,
    sidePanelOpen: panelMock.open,
  }),
}));
vi.mock("./parts/useSidebarOverlay", () => ({
  SIDEBAR_COLLAPSED_WIDTH: 48,
  useSidebarOverlayEffects: () => {},
}));
vi.mock("@/renderer/hooks/useTwoRafReady", () => ({ useTwoRafReady: (active: boolean) => active }));
vi.mock("@/renderer/hooks/useGlassState", () => ({ useSidebarGlassActive: () => false }));
const chromeMock = vi.hoisted(() => ({ rightWindowChrome: false, macWindowChrome: false }));
vi.mock("@/renderer/components/layout/windowChrome", () => ({
  hasMacWindowChrome: () => chromeMock.macWindowChrome,
  hasNativeWindowChrome: () => chromeMock.rightWindowChrome || chromeMock.macWindowChrome,
  hasRightWindowChrome: () => chromeMock.rightWindowChrome,
}));
const { handleSidebarResizeStart } = vi.hoisted(() => ({
  handleSidebarResizeStart: vi.fn<() => void>(),
}));

vi.mock("./parts/useResizablePanels", () => ({
  CONTENT_MIN_WIDTH: 400,
  SIDEBAR_MIN_WIDTH: 200,
  useResizablePanels: () => ({
    sidebarWidth: 250,
    panelWidth: 350,
    panelHeight: 250,
    gitPanelWidth: 350,
    handleSidebarResizeStart,
  }),
}));

beforeEach(() => {
  chromeMock.rightWindowChrome = false;
  chromeMock.macWindowChrome = false;
  handleSidebarResizeStart.mockClear();
  usePanelStore.setState({
    deviceWorkspaceThreadId: null,
    bottomPanelDocks: { left: null, right: null },
  });
  useSidebarOverlayStore.setState({
    shellWidth: 390,
    isCollapsed: true,
    isNarrow: false,
    closingOverlay: false,
  });
});

function shell(rightPanel?: ReactNode, gitPanel?: ReactNode) {
  return (
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebar={<div>sidebar</div>}
        content={<button type="button">Use page</button>}
        rightPanel={rightPanel}
        gitPanel={gitPanel}
        rightPanelPlacement="right"
        onDismissRightOverlay={() => {}}
      />
    </I18nProvider>
  );
}

// The backdrop is intentionally hidden from accessibility, but it still
// intercepts pointer input. No other overlay is enabled in this fixture.
function backdrop(container: HTMLElement) {
  return (
    [...container.querySelectorAll<HTMLElement>('[aria-hidden="true"].fixed')].find(
      (element) => getComputedStyle(element).display !== "none",
    ) ?? null
  );
}

it("does not cover a page when globally open panels have no content in this shell", () => {
  const { container } = render(shell());
  expect(screen.getByRole("button", { name: "Use page" })).toBeEnabled();
  expect(backdrop(container)).toBeNull();
});

it.each(["right", "git"])(
  "removes the %s backdrop immediately when responsive layout removes its panel",
  (slot) => {
    const panel = <div>Panel content</div>;
    const { container, rerender } = render(
      shell(slot === "right" ? panel : undefined, slot === "git" ? panel : undefined),
    );
    expect(screen.getByText("Panel content")).toBeInTheDocument();
    expect(backdrop(container)).not.toBeNull();
    rerender(shell());
    expect(screen.queryByText("Panel content")).toBeNull();
    expect(backdrop(container)).toBeNull();
  },
);

it("keeps Devices in the right panel at constrained width instead of docking it below chat", () => {
  usePanelStore.setState({ rightPanelTab: "devices", deviceWorkspaceThreadId: "thread-1" });
  render(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebar={<div>sidebar</div>}
        content={<button type="button">Use page</button>}
        rightPanel={<div>Bottom terminal</div>}
        gitPanel={<div>Devices panel</div>}
        rightPanelPlacement="bottom"
        onDismissRightOverlay={() => {}}
      />
    </I18nProvider>,
  );
  expect(usePanelStore.getState().bottomPanelDocks).toEqual({ left: null, right: null });
  expect(screen.getByText("Devices panel").closest("aside")).toHaveClass("fixed");
});

it.each(["right", "git"])("retains the %s aside when Devices is opened and closed", (slot) => {
  useSidebarOverlayStore.setState({ shellWidth: 1500 });
  const panel = <div>Panel content</div>;
  render(shell(slot === "right" ? panel : undefined, slot === "git" ? panel : undefined));
  const aside = screen.getByText("Panel content").closest("aside");
  act(() => {
    usePanelStore.setState({ deviceWorkspaceThreadId: "thread-1" });
  });
  expect(screen.getByText("Panel content").closest("aside")).toBe(aside);
  act(() => {
    usePanelStore.setState({ deviceWorkspaceThreadId: null });
  });
  expect(screen.getByText("Panel content").closest("aside")).toBe(aside);
});

it.each(["right", "git"])(
  "retains the Devices controller in the %s slot across responsive transitions",
  (slot) => {
    usePanelStore.setState({ deviceWorkspaceThreadId: "thread-1" });
    useSidebarOverlayStore.setState({ shellWidth: 1500 });
    const dispose = vi.fn<() => void>();
    const mount = vi.fn<() => void>();
    function Preview() {
      useEffect(() => {
        mount();
        return dispose;
      }, []);
      return <div>Active preview</div>;
    }
    render(
      shell(slot === "right" ? <Preview /> : undefined, slot === "git" ? <Preview /> : undefined),
    );
    act(() => {
      useSidebarOverlayStore.setState({ shellWidth: 390 });
    });
    act(() => {
      useSidebarOverlayStore.setState({ shellWidth: 1500 });
    });
    expect(mount).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
  },
);

it("flags the document root while its sidebar sits in a visible overlay", async () => {
  const flagged = () => document.documentElement.hasAttribute("data-glass-overlay-visible");
  const base = render(shell());
  expect(flagged()).toBe(false);

  const overlay = render(
    <OverlayShell open instantEnter>
      {shell()}
    </OverlayShell>,
  );
  expect(flagged()).toBe(true);

  // The fade-out starts: the sidebar is still mounted, the base app is back.
  overlay.rerender(
    <OverlayShell open={false} instantEnter>
      {null}
    </OverlayShell>,
  );
  await vi.waitFor(() => expect(flagged()).toBe(false));
  overlay.unmount();
  base.unmount();
  expect(flagged()).toBe(false);
});

it("reveals the sidebar resize handle pill on drag without accenting the sidebar border", () => {
  useSidebarOverlayStore.setState({ shellWidth: 1500, isCollapsed: false });
  const { container } = render(shell());
  const handle = screen.getByRole("separator", { name: "Resize sidebar" });
  expect(handle.className).toContain("poracode-resize-handle");

  const aside = container.querySelector("aside.poracode-sidebar-aside");
  const body = container.querySelector(".poracode-sidebar-body");
  expect(aside).not.toBeNull();
  expect(body).not.toBeNull();

  fireEvent.mouseEnter(handle);
  expect(aside?.className).not.toContain("border-[color:var(--accent)]");
  expect(body?.className).not.toContain("border-[color:var(--accent)]");

  expect(handle.dataset.dragging).toBeUndefined();
  fireEvent.mouseDown(handle);
  expect(handleSidebarResizeStart).toHaveBeenCalledTimes(1);
  expect(handle).toHaveAttribute("data-dragging", "true");

  fireEvent.mouseUp(window);
  expect(handle.dataset.dragging).toBeUndefined();
  expect(handle).not.toHaveAttribute("data-dragging");

  fireEvent.mouseDown(handle);
  expect(handle).toHaveAttribute("data-dragging", "true");
  fireEvent.blur(window);
  expect(handle.dataset.dragging).toBeUndefined();
  expect(handle).not.toHaveAttribute("data-dragging");
});

it("tracks right-chrome ownership between docked panel, overlay drawer, and content", () => {
  chromeMock.rightWindowChrome = true;
  useSidebarOverlayStore.setState({ shellWidth: 1500, isCollapsed: false });

  // Docked right panel owns the top-right window controls
  const { container, rerender } = render(shell(<div>Right panel</div>));
  const shellEl = container.querySelector(".poracode-shell");
  expect(shellEl).toHaveAttribute("data-right-window-chrome", "true");
  expect(shellEl).toHaveAttribute("data-right-chrome-owner", "panel");

  // When the panel switches to overlay mode on narrow width, overlay sits flush at y=0
  // and content/overlay share the top-right clearance contract cleanly
  act(() => {
    useSidebarOverlayStore.setState({ shellWidth: 700 });
  });
  expect(shellEl).toHaveAttribute("data-right-chrome-owner", "content");
  const aside = screen.getByText("Right panel").closest("aside");
  expect(aside).toHaveStyle({ paddingTop: "0px" });

  // Without any right panel, content owns the top-right controls
  rerender(shell());
  expect(shellEl).toHaveAttribute("data-right-chrome-owner", "content");

  // Bottom-docked panels keep content as the top-right owner
  rerender(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebar={<div>sidebar</div>}
        content={<button type="button">Use page</button>}
        rightPanel={<div>Bottom panel</div>}
        rightPanelPlacement="bottom"
      />
    </I18nProvider>,
  );
  expect(shellEl).toHaveAttribute("data-right-chrome-owner", "content");
});

it("scopes reclaimed drag strip and full-height sidebar divider to reclaimed headers", () => {
  chromeMock.rightWindowChrome = true;
  useSidebarOverlayStore.setState({ shellWidth: 1500, isCollapsed: false });

  // Unadapted overlay keeps contentHeader: no right-window-chrome marker, divider starts below header
  const { container, rerender } = render(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebarHeader={<div>sidebar header</div>}
        contentHeader={<div>overlay header</div>}
        sidebar={<div>sidebar</div>}
        content={<div>overlay content</div>}
      />
    </I18nProvider>,
  );
  const shellEl = container.querySelector(".poracode-shell");
  expect(shellEl).not.toHaveAttribute("data-right-window-chrome");
  expect(shellEl).not.toHaveAttribute("data-right-chrome-owner");
  expect(container.querySelector(".poracode-sidebar-body")?.className).toContain("border-r");
  expect(container.querySelector(".poracode-content-drag-region")).toBeNull();
  expect(container.querySelector("main")).not.toHaveAttribute("data-content-drag-region");

  // Reclaimed main shell drops contentHeader: full-height divider moves to aside + drag region mounts
  rerender(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebarHeader={<div>sidebar header</div>}
        sidebar={<div>sidebar</div>}
        content={<div>main content</div>}
      />
    </I18nProvider>,
  );
  expect(shellEl).toHaveAttribute("data-right-window-chrome", "true");
  expect(shellEl).toHaveAttribute("data-right-chrome-owner", "content");
  expect(container.querySelector(".poracode-sidebar-aside")?.className).toContain("border-r");
  expect(container.querySelector(".poracode-sidebar-body")?.className).not.toContain("border-r");
  const mainEl = container.querySelector("main");
  expect(mainEl).toHaveAttribute("data-content-drag-region", "");
  const mainDragRegion = mainEl?.querySelector(":scope > .poracode-content-drag-region");
  expect(mainDragRegion).not.toBeNull();
  const mainContentLayer = screen.getByText("main content").parentElement;
  expect(mainContentLayer?.className).toContain("z-[1]");
});

it("mounts a top drag region behind open vertical panels when no content header is present", () => {
  chromeMock.macWindowChrome = true;
  useSidebarOverlayStore.setState({ shellWidth: 1500, isCollapsed: false });

  const { container, rerender } = render(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebarHeader={<div>sidebar header</div>}
        sidebar={<div>sidebar</div>}
        content={<div>main content</div>}
        rightPanel={<div>panel content</div>}
        rightPanelOpen
        rightPanelPlacement="right"
      />
    </I18nProvider>,
  );

  const verticalAside = screen.getByText("panel content").closest("aside");
  expect(verticalAside).toHaveAttribute("data-content-drag-region", "");
  expect(verticalAside?.querySelector(":scope > .poracode-content-drag-region")).not.toBeNull();
  expect(screen.getByText("panel content").parentElement?.className).toContain("z-[1]");

  // Closing the panel immediately drops its drag region while animating closed.
  rerender(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebarHeader={<div>sidebar header</div>}
        sidebar={<div>sidebar</div>}
        content={<div>main content</div>}
        rightPanel={<div>panel content</div>}
        rightPanelOpen={false}
        rightPanelPlacement="right"
      />
    </I18nProvider>,
  );
  const closedAside = screen.getByText("panel content").closest("aside");
  expect(closedAside).not.toHaveAttribute("data-content-drag-region");
  expect(closedAside?.querySelector(":scope > .poracode-content-drag-region")).toBeNull();
  expect(screen.getByText("panel content").parentElement?.className).not.toContain("z-[1]");

  // Open gitPanel gets the same top drag region, and drops it when closed.
  panelMock.open = true;
  rerender(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebarHeader={<div>sidebar header</div>}
        sidebar={<div>sidebar</div>}
        content={<div>main content</div>}
        gitPanel={<div>git panel content</div>}
      />
    </I18nProvider>,
  );
  const openGitAside = screen.getByText("git panel content").closest("aside");
  expect(openGitAside).toHaveAttribute("data-content-drag-region", "");
  expect(openGitAside?.querySelector(":scope > .poracode-content-drag-region")).not.toBeNull();

  panelMock.open = false;
  rerender(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebarHeader={<div>sidebar header</div>}
        sidebar={<div>sidebar</div>}
        content={<div>main content</div>}
        gitPanel={<div>git panel content</div>}
      />
    </I18nProvider>,
  );
  const closedGitAside = screen.getByText("git panel content").closest("aside");
  expect(closedGitAside).not.toHaveAttribute("data-content-drag-region");
  expect(closedGitAside?.querySelector(":scope > .poracode-content-drag-region")).toBeNull();
  panelMock.open = true;

  // Bottom-docked panels do not touch the window's top edge, so they get no top drag region.
  rerender(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebarHeader={<div>sidebar header</div>}
        sidebar={<div>sidebar</div>}
        content={<div>main content</div>}
        rightPanel={<div>panel content</div>}
        rightPanelOpen
        rightPanelPlacement="bottom"
      />
    </I18nProvider>,
  );
  const horizontalAside = screen.getByText("panel content").closest("aside");
  expect(horizontalAside).not.toHaveAttribute("data-content-drag-region");
  expect(horizontalAside?.querySelector(":scope > .poracode-content-drag-region")).toBeNull();

  // Shells with a dedicated contentHeader already span the top edge above the panel.
  rerender(
    <I18nProvider i18n={i18n}>
      <AppShell
        sidebarHeader={<div>sidebar header</div>}
        contentHeader={<div>overlay header</div>}
        sidebar={<div>sidebar</div>}
        content={<div>main content</div>}
        rightPanel={<div>panel content</div>}
        rightPanelOpen
        rightPanelPlacement="right"
      />
    </I18nProvider>,
  );
  expect(container.querySelector(".poracode-content-drag-region")).toBeNull();
});

it("reopens a narrow overlay without motion when a thread switch opens it", () => {
  useAppStore.setState({ view: { kind: "draft", projectId: "project-1" }, focusedPaneId: null });
  panelMock.open = false;
  const { rerender } = render(shell(<div>Panel content</div>));
  panelMock.open = true;
  act(() => {
    useAppStore.setState({ view: { kind: "thread", panes: ["thread-1"] } });
    rerender(shell(<div>Panel content</div>));
  });
  const aside = screen.getByText("Panel content").closest("aside");
  expect(aside).toHaveClass("fixed", "translate-x-0");
  expect(aside?.style.transitionDuration).toBe("0ms");
});

it.each([
  { cause: "a thread switch", switches: true, duration: "0ms, 0ms, 0ms, 0ms, 200ms" },
  { cause: "the user", switches: false, duration: "150ms, 150ms, 150ms, 150ms, 200ms" },
])("closes the panel in $duration when $cause closes it", ({ switches, duration }) => {
  useSidebarOverlayStore.setState({ shellWidth: 1500 });
  useAppStore.setState({ view: { kind: "thread", panes: ["thread-1"] }, focusedPaneId: null });
  const { rerender } = render(shell(<div>Panel content</div>));
  const aside = screen.getByText("Panel content").closest("aside");
  try {
    act(() => {
      panelMock.open = false;
      if (switches) useAppStore.setState({ view: { kind: "draft", projectId: "project-1" } });
      rerender(shell(<div>Panel content</div>));
    });
    expect(aside?.style.transitionDuration).toBe(duration);
  } finally {
    panelMock.open = true;
  }
});
