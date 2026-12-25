import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useChangelogStore } from "@/renderer/state/changelogStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSidebarOverlayStore } from "@/renderer/state/sidebarOverlayStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { CollapsedSidebarRail } from "./CollapsedSidebarRail";

let middleHeight = 450;
let notifyResize: (() => void) | undefined;
const originalResizeObserver = globalThis.ResizeObserver;

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  isDevApp: () => false,
  readBridge: () => ({ channel: "nightly" }),
}));

vi.mock("@/renderer/components/layout/windowChrome", () => ({
  hasMacWindowChrome: () => false,
  hasNativeWindowChrome: () => false,
}));

vi.mock("@/renderer/clientRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/clientRuntime")>()),
  hasClientCapability: () => true,
  isBrowserClientRuntime: () => false,
}));

vi.mock("@/renderer/components/providers/useProviderUsageHydration", () => ({
  useProviderUsageHydration: vi.fn<() => void>(),
}));

function makeThread(id: string): Thread {
  return {
    id,
    projectId: "project-1",
    title: id,
    agentKind: "codex",
    config: { model: "default" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-10-18T00:00:00.000Z",
    updatedAt: "2026-10-18T00:00:00.000Z",
  };
}

describe("CollapsedSidebarRail", () => {
  beforeEach(() => {
    middleHeight = 450;
    notifyResize = undefined;
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("flex-1") ? middleHeight : 32;
    });
    globalThis.ResizeObserver = class {
      constructor(readonly callback: () => void) {}
      observe(target: Element) {
        if (target.classList.contains("flex-1")) {
          notifyResize = this.callback;
        }
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    useSidebarOverlayStore.setState({ isCollapsed: true });
    useChangelogStore.setState({ whatsNewHidden: true, releases: [], lastSeenVersion: null });
    usePanelStore.setState({
      settingsOpen: false,
      settingsSection: "general",
      browserPanelOpen: false,
      githubActionsContext: null,
      pullRequestsOverlayOpen: false,
    });
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useProviderUsageStore.setState({ snapshots: {} });
    useSharedSettings.setState((state) => ({
      homeScopeEnabled: false,
      workspaces: [],
      sidebarHiddenShortcuts: [],
      sidebarShortcutOrder: ["pullRequests", "githubActions", "schedules"],
      usage: {
        ...state.usage,
        showInSidebar: false,
      },
    }));
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Project",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: "2026-10-18T00:00:00.000Z",
        },
      ],
      threads: [makeThread("thread-1")],
      view: { kind: "home" },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("keeps shortcuts, Settings, Remote Access, and Show sidebar visible when space fits", () => {
    render(
      <CollapsedSidebarRail
        remoteAccessStatus="off"
        showRemoteAccess
        onPreloadSettings={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Pull requests" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "GitHub Actions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Automations" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remote Access" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "More" })).not.toBeInTheDocument();
  });

  it("folds overflowing shortcuts into More while keeping Settings and Show sidebar pinned", async () => {
    middleHeight = 140;
    usePanelStore.setState({
      pullRequestsOverlayOpen: false,
      githubActionsContext: { projectId: "project-1" },
    });

    render(
      <CollapsedSidebarRail
        remoteAccessStatus="off"
        showRemoteAccess
        onPreloadSettings={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Automations" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remote Access" })).not.toBeInTheDocument();

    const more = screen.getByRole("button", { name: "More" });
    expect(more).toHaveClass("bg-[var(--row-active)]");

    fireEvent.click(more);
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: "Automations" })).toBeInTheDocument();
    const remoteItem = screen.getByRole("menuitemradio", { name: "Remote Access" });
    fireEvent.click(remoteItem);
    expect(usePanelStore.getState().settingsOpen).toBe(true);
    expect(usePanelStore.getState().settingsSection).toBe("remoteAccess");
  });

  it("responds dynamically when the middle zone grows back", () => {
    middleHeight = 120;
    render(
      <CollapsedSidebarRail
        remoteAccessStatus="off"
        showRemoteAccess
        onPreloadSettings={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remote Access" })).not.toBeInTheDocument();

    act(() => {
      middleHeight = 450;
      notifyResize?.();
    });

    expect(screen.queryByRole("button", { name: "More" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remote Access" })).toBeInTheDocument();
  });

  it("steps down usage circles dynamically while keeping core footer pinned", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "pc",
          desktopId: "pc",
          label: "Gaming PC",
          endpoint: "https://pc.test",
          accessToken: "fixture",
          scopes: ["session:read", "session:operate"],
        },
      ],
      runtime: {
        pc: { status: "online", projects: [], threads: [] },
      },
    });
    useProviderUsageStore.setState({
      snapshots: {
        codex: {
          providerId: "codex",
          status: "ok",
          fetchedAt: 1,
          windows: [{ id: "weekly", label: "Weekly", usedPercent: 30 }],
        },
        claude: {
          providerId: "claude",
          status: "ok",
          fetchedAt: 1,
          windows: [{ id: "weekly", label: "Weekly", usedPercent: 50 }],
        },
      },
    });
    useSharedSettings.setState((state) => ({
      usage: {
        ...state.usage,
        showInSidebar: true,
        disabledProviders: [],
        sidebarHiddenProviders: [],
        providerOrder: ["codex", "claude"],
      },
    }));

    middleHeight = 140;
    render(
      <CollapsedSidebarRail
        remoteAccessStatus="off"
        showRemoteAccess
        onPreloadSettings={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();
    const overflowChip = screen.getByRole("button", {
      name: "More usage providers — open usage panel",
    });
    const totalCount = Number(overflowChip.textContent?.replace("+", ""));
    expect(totalCount).toBeGreaterThan(4);
    expect(
      screen.queryByRole("button", { name: /usage — open usage panel$/ }),
    ).not.toBeInTheDocument();

    act(() => {
      middleHeight = 500;
      notifyResize?.();
    });

    expect(screen.getAllByRole("button", { name: /usage — open usage panel$/ })).toHaveLength(4);
    expect(
      screen.getByRole("button", { name: "More usage providers — open usage panel" }),
    ).toHaveTextContent(`+${totalCount - 4}`);
  });

  it("expands the sidebar when Show sidebar is pressed", () => {
    render(
      <CollapsedSidebarRail
        remoteAccessStatus="off"
        showRemoteAccess
        onPreloadSettings={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(useSidebarOverlayStore.getState().isCollapsed).toBe(false);
  });
});
