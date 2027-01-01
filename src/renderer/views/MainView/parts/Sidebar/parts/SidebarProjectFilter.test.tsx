import { useState } from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as terminalActions from "@/renderer/actions/terminalActions";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { Project, Workspace } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { useAppStore } from "@/renderer/state/appStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { SidebarProjectFilter } from "./SidebarProjectFilter";

const responsiveMenuState = vi.hoisted(() => ({ mobile: false }));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({}),
  isRemoteSession: () => responsiveMenuState.mobile,
}));

vi.mock("@/renderer/components/common/ResponsiveMenuSurface", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/components/common/ResponsiveMenuSurface")>()),
  useResponsiveMenu: () => ({ mobile: responsiveMenuState.mobile }),
}));

function project(id: string, name: string): Project {
  return {
    id,
    name,
    location: { kind: "windows", path: `C:\\${id}` },
    createdAt: "2026-07-01T00:00:00.000Z",
  } as Project;
}

const projects = [project("a", "Alpha"), project("b", "Beta"), project("c", "Gamma")];
const homeProject = project(HOME_PROJECT_ID, "Home");
const threadCounts = new Map([
  ["a", 2],
  ["b", 1],
  ["c", 0],
]);

function renderFilter(
  value: ReadonlySet<string> | null,
  onChange = vi.fn<(next: string[] | null) => void>(),
  list: readonly Project[] = projects,
) {
  render(
    <SidebarProjectFilter
      projects={list}
      filterableProjectIds={new Set(list.map((candidate) => candidate.id))}
      threadCounts={threadCounts}
      value={value}
      onChange={onChange}
    />,
  );
  return onChange;
}

function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
  return screen.findByRole("menu");
}

describe("SidebarProjectFilter", () => {
  beforeEach(() => {
    responsiveMenuState.mobile = false;
  });

  afterEach(() => {
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useAppStore.setState({ projects: [] });
  });

  it("moves the hosting machine into a connection tooltip while preserving the selected label", async () => {
    const mirrored = {
      ...project("r", "Alpha"),
      remoteServerId: "desktop-1",
      remoteId: "rp-1",
    } as Project;
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);

    // Two projects named "Alpha": only the mirrored one carries the machine.
    renderFilter(new Set(["r"]), vi.fn(), [projects[0]!, mirrored]);
    expect(screen.getByRole("button", { name: "Filter by project" })).toHaveTextContent(
      "Alpha · MacBook 16",
    );

    const menu = await openMenu();
    const rows = [...menu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
    expect(
      rows.every(
        (row) => !row.querySelector('[data-slot="label"]')?.textContent?.includes("MacBook 16"),
      ),
    ).toBe(true);
    const connection = within(menu).getByRole("img", { name: "MacBook 16" });
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(connection, { pointerType: "mouse" });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("MacBook 16");
    expect(within(tooltip).getByTitle("Online")).toHaveClass("bg-success", "right-0", "bottom-0");
    expect(tooltip).not.toHaveTextContent("Online");
    fireEvent.pointerLeave(connection, { pointerType: "mouse" });
  });

  it("lists a project on several environments as one row that toggles every environment", async () => {
    const mirrored = {
      ...project("r", "Alpha"),
      remoteServerId: "desktop-1",
      remoteId: "rp-1",
      location: { kind: "posix", path: "/Users/me/alpha", remoteServerId: "desktop-1" },
    } as Project;
    const list = [projects[0]!, mirrored, projects[1]!];
    useAppStore.setState({ projects: list });
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    const onChange = renderFilter(null, vi.fn(), list);

    const menu = await openMenu();
    const rows = [...menu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
    // One Alpha row for both machines, without per-environment badges.
    expect(rows).toHaveLength(3);
    expect(within(rows[1]!).getByText("Alpha")).toBeInTheDocument();
    expect(within(rows[1]!).queryByText("Local")).toBeNull();
    expect(within(rows[1]!).queryByText("MacBook 16")).toBeNull();
    // The combined row uses the project identity icon, not the local Windows glyph.
    expect(rows[1]!.querySelector(".lucide-monitor")).toBeNull();
    expect(rows[1]!.querySelector(".lucide-folder-open")).not.toBeNull();
    expect(within(rows[2]!).getByText("Beta")).toBeInTheDocument();

    const connection = within(rows[1]!).getByRole("img", { name: "Local, MacBook 16" });
    expect(connection.querySelector(".lucide-server")).toBeInTheDocument();
    expect(within(connection).getByTitle("Online")).toHaveClass("bg-success");
    expect(rows[2]!.querySelector("[data-project-connection]")).toBeNull();
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(connection, { pointerType: "mouse" });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Local");
    expect(tooltip).toHaveTextContent("MacBook 16");
    expect(tooltip).toHaveTextContent("/Users/me/alpha");
    // Only the paired machine has a connection status; Local stays unmarked.
    expect(within(tooltip).getAllByTitle("Online")).toHaveLength(1);
    await act(async () => {
      useRemoteServersStore.setState({
        runtime: { "desktop-1": { status: "offline", projects: [], threads: [] } },
      } as never);
    });
    expect(within(tooltip).getByTitle("Offline")).toBeInTheDocument();
    expect(within(connection).getByTitle("Offline")).not.toHaveClass("bg-success");
    expect(within(tooltip).queryByTitle("Online")).toBeNull();
    expect(tooltip).not.toHaveTextContent(/Online|Offline/);
    fireEvent.pointerLeave(connection, { pointerType: "mouse" });

    // Unchecking Alpha in the all state filters out both environments.
    fireEvent.click(rows[1]!);
    expect(onChange).toHaveBeenLastCalledWith(["b"]);
  });

  it("dismisses keyboard connection details before closing the project filter", async () => {
    const mirrored = {
      ...project("r", "Alpha"),
      remoteServerId: "desktop-1",
      remoteId: "remote-a",
    } as Project;
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "MacBook" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    const list = [projects[0]!, mirrored, projects[1]!];
    useAppStore.setState({ projects: list });
    renderFilter(null, vi.fn(), list);
    const menu = await openMenu();
    fireEvent.keyDown(menu, { key: "Home" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    const alpha = within(menu).getByRole("menuitemcheckbox", { name: /^Alpha/ });
    await waitFor(() => expect(alpha).toHaveFocus());
    expect(alpha).toHaveAccessibleDescription(/Local.*MacBook/);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("MacBook");
    fireEvent.keyDown(alpha, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(menu).toBeInTheDocument();
    fireEvent.keyDown(alpha, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("uses the same Home, local, remote ordering as the new-thread pickers", async () => {
    const mirrored = {
      ...project("r", "Remote"),
      remoteServerId: "desktop-1",
      remoteId: "rp-1",
    } as Project;
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "MacBook" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    const list = [mirrored, projects[0]!, homeProject, projects[1]!];
    useAppStore.setState({ projects: list });
    renderFilter(null, vi.fn(), list);
    const menu = await openMenu();
    expect(
      within(menu)
        .getAllByRole("menuitemcheckbox")
        .map((row) => row.querySelector('[data-slot="label"]')?.textContent),
    ).toEqual(["All projects", "Home", "Alpha", "Beta", "Remote"]);
  });

  it("keeps Home first without disturbing the other projects' order", async () => {
    const list = [projects[0]!, projects[1]!, projects[2]!, homeProject];
    useAppStore.setState({ projects: list });
    renderFilter(null, vi.fn(), list);

    const menu = await openMenu();
    const rows = [...menu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];

    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveTextContent("All projects");
    expect(within(rows[1]!).getByText("Home")).toBeInTheDocument();
    expect(within(rows[2]!).getByText("Alpha")).toBeInTheDocument();
    expect(within(rows[3]!).getByText("Beta")).toBeInTheDocument();
    expect(within(rows[4]!).getByText("Gamma")).toBeInTheDocument();
  });

  it("keeps Home first in the mobile project sheet", async () => {
    responsiveMenuState.mobile = true;
    const list = [projects[0]!, projects[1]!, projects[2]!, homeProject];
    useAppStore.setState({ projects: list });
    renderFilter(null, vi.fn(), list);

    fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
    const dialog = await screen.findByRole("dialog", { name: "Filter by project" });
    const labels = within(dialog)
      .getAllByRole("button")
      .map((button) => button.textContent?.trim() ?? "")
      .filter((text) => text.length > 0);

    expect(labels[0]).toContain("All projects");
    expect(labels[1]).toContain("Home");
    expect(labels[2]).toContain("Alpha");
    expect(labels[3]).toContain("Beta");
    expect(labels[4]).toContain("Gamma");
  });

  it("offers Active and Done views above the projects in the compact sheet", async () => {
    responsiveMenuState.mobile = true;
    const onViewChange = vi.fn<(showDone: boolean) => void>();
    render(
      <SidebarProjectFilter
        projects={projects}
        filterableProjectIds={new Set(projects.map((candidate) => candidate.id))}
        threadCounts={threadCounts}
        value={null}
        onChange={vi.fn<(next: string[] | null) => void>()}
        mobileIconTrigger
        statusView={{ showDone: false, doneCount: 7, onChange: onViewChange }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Filter threads" }));
    const dialog = await screen.findByRole("dialog", { name: "Filter threads" });
    const labels = within(dialog)
      .getAllByRole("button")
      .map((button) => button.textContent?.trim() ?? "")
      .filter((text) => text.length > 0);
    expect(labels.slice(0, 4)).toEqual(["Active", "Done7", "All projects", expect.any(String)]);
    expect(within(dialog).getByRole("button", { name: "Active" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(within(dialog).getByRole("button", { name: /^Done/ }));
    expect(onViewChange).toHaveBeenCalledWith(true);
  });

  it("marks the compact filter trigger active while Done is selected", () => {
    responsiveMenuState.mobile = true;
    render(
      <SidebarProjectFilter
        projects={projects}
        filterableProjectIds={new Set(projects.map((candidate) => candidate.id))}
        threadCounts={threadCounts}
        value={null}
        onChange={vi.fn<(next: string[] | null) => void>()}
        mobileIconTrigger
        statusView={{
          showDone: true,
          doneCount: 1,
          onChange: vi.fn<(showDone: boolean) => void>(),
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "Filter threads" })).toHaveClass("text-accent");
  });

  it("keeps connection details out of the mobile sheet's dialog description", async () => {
    responsiveMenuState.mobile = true;
    const mirrored = {
      ...project("r", "Alpha"),
      remoteServerId: "desktop-1",
      remoteId: "rp-1",
      location: { kind: "posix", path: "/Users/me/alpha", remoteServerId: "desktop-1" },
    } as Project;
    const list = [projects[0]!, mirrored, projects[1]!];
    useAppStore.setState({ projects: list });
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    renderFilter(null, vi.fn(), list);

    fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
    const dialog = await screen.findByRole("dialog", { name: "Filter by project" });

    const row = within(dialog).getByRole("button", { name: /^Alpha/ });
    expect(within(row).getByRole("img", { name: "Local, MacBook 16" })).toBeInTheDocument();
    expect(dialog).not.toHaveAccessibleDescription(/MacBook/);
    expect(row.querySelector('[slot="description"]')).toBeNull();
  });

  it("keeps the machine name on a single-machine row in the mobile sheet", async () => {
    responsiveMenuState.mobile = true;
    const remoteOnly = {
      ...project("r2", "RemoteOnly"),
      remoteServerId: "desktop-1",
      remoteId: "rp-9",
      location: { kind: "posix", path: "/srv/only", remoteServerId: "desktop-1" },
    } as Project;
    const list = [remoteOnly];
    useAppStore.setState({ projects: list });
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    renderFilter(null, vi.fn(), list);

    fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
    const dialog = await screen.findByRole("dialog", { name: "Filter by project" });

    const row = within(dialog).getByRole("button", { name: /^RemoteOnly/ });
    expect(row).toHaveTextContent("MacBook 16");
    expect(row.querySelector("[data-project-connection]")).toBeNull();
  });

  it("groups canonical and mirrored Home into one row", async () => {
    const mirroredHome = {
      ...homeProject,
      id: "remote:desktop-1:project:__lightcode_home__",
      remoteId: HOME_PROJECT_ID,
      remoteServerId: "desktop-1",
      location: { kind: "posix", path: "/Users/me", remoteServerId: "desktop-1" },
    } as Project;
    const list = [projects[0]!, homeProject, mirroredHome, projects[1]!];
    useAppStore.setState({ projects: list });
    renderFilter(null, vi.fn(), list);

    const menu = await openMenu();
    const rows = [...menu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];

    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent("All projects");
    expect(rows[1]).toHaveTextContent("Home");
    expect(within(rows[1]!).queryByText("Local")).toBeNull();
    expect(rows.filter((row) => row.textContent?.includes("Home"))).toHaveLength(1);
  });

  it("keeps unavailable combined rows compact with connection details on hover", async () => {
    const mirrored = {
      ...project("r", "Alpha"),
      remoteServerId: "desktop-1",
      remoteId: "rp-1",
      location: { kind: "posix", path: "/Users/me/alpha", remoteServerId: "desktop-1" },
    } as Project;
    const list = [projects[0]!, mirrored, projects[1]!];
    useAppStore.setState({ projects: list });
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
      runtime: { "desktop-1": { status: "offline", projects: [], threads: [] } },
    } as never);
    render(
      <SidebarProjectFilter
        projects={list}
        filterableProjectIds={new Set(["b"])}
        threadCounts={threadCounts}
        value={null}
        onChange={vi.fn<(next: string[] | null) => void>()}
      />,
    );

    const menu = await openMenu();
    const alpha = within(menu).getByText("Alpha").closest<HTMLElement>('[data-slot="menu-item"]');
    expect(alpha).not.toBeNull();
    expect(within(alpha!).queryByText("Local")).toBeNull();
    expect(within(alpha!).queryByText("MacBook 16")).toBeNull();
    expect(alpha!.querySelector(".lucide-monitor")).toBeNull();
    expect(alpha!.querySelector(".lucide-folder-open")).not.toBeNull();
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(within(alpha!).getByRole("img", { name: "Local, MacBook 16" }), {
      pointerType: "mouse",
    });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("MacBook 16");
    expect(within(tooltip).getByTitle("Offline")).toBeInTheDocument();
    expect(within(tooltip).queryByTitle("Online")).toBeNull();
    expect(tooltip).not.toHaveTextContent(/Online|Offline/);
  });

  it("shows a project selected when a saved filter holds one of its machines", async () => {
    const mirrored = {
      ...project("r", "Alpha"),
      remoteServerId: "desktop-1",
      remoteId: "rp-1",
      location: { kind: "posix", path: "/Users/me/alpha", remoteServerId: "desktop-1" },
    } as Project;
    const list = [projects[0]!, mirrored, projects[1]!];
    useAppStore.setState({ projects: list });
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    const counts = new Map([
      ["a", 2],
      ["r", 3],
      ["b", 1],
    ]);
    const onChange = vi.fn<(next: string[] | null) => void>();
    render(
      <SidebarProjectFilter
        projects={list}
        filterableProjectIds={new Set(list.map((candidate) => candidate.id))}
        threadCounts={counts}
        value={new Set(["r"])}
        onChange={onChange}
      />,
    );
    expect(screen.getByRole("button", { name: "Filter by project" })).toHaveTextContent("Alpha");

    const menu = await openMenu();
    const alpha = [...menu.querySelectorAll('[role="menuitemcheckbox"]')][1]!;
    expect(alpha).toHaveAttribute("aria-checked", "true");
    // The count covers both machines.
    expect(alpha).toHaveTextContent("5");
    // Toggling the half-selected row clears both of its machines.
    fireEvent.click(alpha);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("labels the trigger with the current selection", () => {
    renderFilter(null);
    const trigger = screen.getByRole("button", { name: "Filter by project" });
    expect(trigger).toHaveTextContent("All projects");
    expect(trigger).toHaveClass("h-8");
  });

  it("labels the trigger with the project name when one project is selected", () => {
    renderFilter(new Set(["b"]));
    expect(screen.getByRole("button", { name: "Filter by project" })).toHaveTextContent("Beta");
  });

  it("labels the trigger with the count when several projects are selected", () => {
    renderFilter(new Set(["a", "c"]));
    expect(screen.getByRole("button", { name: "Filter by project" })).toHaveTextContent(
      "2 projects",
    );
  });

  it("unchecking a project in the all state filters to the remaining projects", async () => {
    const onChange = renderFilter(null);
    await openMenu();

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Beta/ }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(["a", "c"]);
  });

  it("toggling a project adds it to an active filter", async () => {
    const onChange = renderFilter(new Set(["a"]));
    await openMenu();

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Gamma/ }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(["a", "c"]);
  });

  it("resetting via All projects clears the filter", async () => {
    const onChange = renderFilter(new Set(["a"]));
    await openMenu();

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "All projects" }));

    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("deselecting the last selected project collapses back to all projects", async () => {
    const onChange = renderFilter(new Set(["b"]));
    await openMenu();

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Beta/ }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("selecting every project individually collapses back to all projects", async () => {
    const onChange = renderFilter(new Set(["a", "b"]));
    await openMenu();

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Gamma/ }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("keeps the mobile project drawer open while the controlled selection changes", async () => {
    responsiveMenuState.mobile = true;

    function ControlledFilter() {
      const [value, setValue] = useState<ReadonlySet<string> | null>(null);
      return (
        <SidebarProjectFilter
          projects={projects}
          filterableProjectIds={new Set(projects.map((candidate) => candidate.id))}
          threadCounts={threadCounts}
          value={value}
          onChange={(next) => setValue(next ? new Set(next) : null)}
        />
      );
    }

    render(<ControlledFilter />);
    fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
    const beta = (await screen.findByText("Beta")).closest("button");
    expect(beta).not.toBeNull();
    fireEvent.pointerDown(beta!, { pointerType: "touch" });
    fireEvent.click(beta!);

    expect(screen.getByRole("dialog", { name: "Filter by project" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filter by project", hidden: true })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(beta).not.toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Alpha").closest("button")).toHaveAttribute("aria-pressed", "true");
  });

  it("animates the mobile project drawer before unmounting it", async () => {
    responsiveMenuState.mobile = true;
    renderFilter(null);
    fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
    const dialog = await screen.findByRole("dialog", { name: "Filter by project" });

    fireEvent.keyDown(dialog, { key: "Escape" });

    expect(screen.getByRole("dialog", { name: "Filter by project" })).toBeInTheDocument();
    expect(document.querySelector(".m-sheet-backdrop")).toHaveAttribute("data-closing", "true");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Filter by project" })).toBeNull(),
    );
  });

  it("closes when the trigger is pressed again", async () => {
    renderFilter(null);
    await openMenu();

    // The popover is non-modal, so it renders no underlay to swallow this press
    // and React Aria's trigger would only ever re-open the menu.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Filter by project" }));

    expect(screen.queryByRole("menuitemcheckbox")).not.toBeInTheDocument();
  });

  it("shows per-project thread counts in the menu", async () => {
    renderFilter(null);
    await openMenu();

    expect(screen.getByRole("menuitemcheckbox", { name: /Alpha/ })).toHaveTextContent("2");
    expect(screen.getByRole("menuitemcheckbox", { name: /Gamma/ })).toHaveTextContent("0");
  });

  it("renders one divider when every listed project is unavailable", async () => {
    render(
      <SidebarProjectFilter
        projects={projects}
        filterableProjectIds={new Set()}
        threadCounts={threadCounts}
        value={null}
        onChange={vi.fn<(next: string[] | null) => void>()}
      />,
    );
    const menu = await openMenu();

    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Project actions for Beta" })).toHaveClass("ms-auto");
  });

  it("keeps a single divider between All projects and a filterable-only list", async () => {
    renderFilter(null);
    const menu = await openMenu();

    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1);
  });

  it("separates filterable and unavailable projects with one extra divider", async () => {
    render(
      <SidebarProjectFilter
        projects={projects}
        filterableProjectIds={new Set(["a"])}
        threadCounts={threadCounts}
        value={null}
        onChange={vi.fn<(next: string[] | null) => void>()}
      />,
    );
    const menu = await openMenu();

    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(2);
  });

  describe("project overflow menu", () => {
    beforeEach(() => {
      usePanelStore.setState({ settingsOpen: false, projectSettingsId: null });
      useAppStore.setState({ projects: [...projects], threads: [] });
      useRemoteServersStore.setState({ servers: [], runtime: {} });
    });

    it("stacks the project context menu on top of the open filter menu", async () => {
      const onChange = renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));

      // The overflow menu opens while the filter menu stays open beneath it.
      expect(await screen.findByRole("menuitem", { name: "Project Settings" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Open terminal" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Disable Project" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Remove Project" })).toBeInTheDocument();
      expect(screen.getByRole("menuitemcheckbox", { name: "All projects" })).toBeInTheDocument();
      expect(screen.getByRole("menuitemcheckbox", { name: /Beta/ })).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
    });

    it("opens the project terminal from the overflow menu", async () => {
      useDevTerminalStore.setState({
        isOpen: false,
        explicitlyOpened: false,
        activeProjectId: null,
        activeWorktreePath: null,
        tabs: [],
        activeTabId: null,
      });
      renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      using showTerminalPanel = vi.spyOn(terminalActions, "showTerminalPanel");
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open terminal" }));

      expect(showTerminalPanel).toHaveBeenCalledExactlyOnceWith("b");

      expect(useDevTerminalStore.getState().isOpen).toBe(true);
      expect(useDevTerminalStore.getState().activeProjectId).toBe("b");
    });

    it("keeps a disabled project available for re-enabling", async () => {
      const disabledProject = { ...projects[1]!, disabled: true };
      useAppStore.setState({ projects: [projects[0]!, disabledProject], threads: [] });
      render(
        <SidebarProjectFilter
          projects={[projects[0]!, disabledProject]}
          filterableProjectIds={new Set(["a"])}
          threadCounts={threadCounts}
          value={null}
          onChange={vi.fn<(next: string[] | null) => void>()}
        />,
      );
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));

      fireEvent.click(await screen.findByRole("menuitem", { name: "Enable Project" }));

      expect(
        useAppStore.getState().projects.find((candidate) => candidate.id === "b"),
      ).toStrictEqual(projects[1]);
    });

    it("stacks project and nested action drawers on mobile", async () => {
      responsiveMenuState.mobile = true;
      render(
        <SidebarProjectFilter
          projects={projects}
          filterableProjectIds={new Set(["a", "c"])}
          threadCounts={threadCounts}
          value={null}
          onChange={vi.fn<(next: string[] | null) => void>()}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
      fireEvent.click(await screen.findByRole("button", { name: "Project actions for Beta" }));

      expect(await screen.findByRole("dialog", { name: "Beta" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Project Settings" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Project Settings" })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Git" }));

      expect(await screen.findByRole("dialog", { name: "Git" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Review Changes" })).toBeInTheDocument();
      expect(document.querySelectorAll(".m-sheet")).toHaveLength(3);
    });

    it("opens settings for a selectable project on mobile without changing the filter", async () => {
      responsiveMenuState.mobile = true;
      const onChange = renderFilter(null);

      fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
      const projectActions = await screen.findByRole("button", {
        name: "Project actions for Beta",
      });
      expect(projectActions.className).not.toContain("hover:bg-");
      fireEvent.click(projectActions);
      fireEvent.click(await screen.findByRole("button", { name: "Project Settings" }));

      expect(usePanelStore.getState().projectSettingsId).toBe("b");
      expect(onChange).not.toHaveBeenCalled();
    });

    it("hides host actions while a project is disabled", async () => {
      const disabledProject = { ...projects[1]!, disabled: true };
      useAppStore.setState({ projects: [projects[0]!, disabledProject], threads: [] });
      render(
        <SidebarProjectFilter
          projects={[projects[0]!, disabledProject]}
          filterableProjectIds={new Set(["a"])}
          threadCounts={threadCounts}
          value={null}
          onChange={vi.fn<(next: string[] | null) => void>()}
        />,
      );
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));

      expect(await screen.findByRole("menuitem", { name: "Enable Project" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Open terminal" })).not.toBeInTheDocument();
    });

    it("keeps a disabled project available for re-enabling on mobile", async () => {
      responsiveMenuState.mobile = true;
      const disabledProject = { ...projects[1]!, disabled: true };
      useAppStore.setState({ projects: [projects[0]!, disabledProject], threads: [] });
      render(
        <SidebarProjectFilter
          projects={[projects[0]!, disabledProject]}
          filterableProjectIds={new Set(["a"])}
          threadCounts={threadCounts}
          value={null}
          onChange={vi.fn<(next: string[] | null) => void>()}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
      fireEvent.click(await screen.findByRole("button", { name: "Project actions for Beta" }));
      expect(await screen.findByRole("dialog", { name: "Beta" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Enable Project" }));

      expect(
        useAppStore.getState().projects.find((candidate) => candidate.id === "b"),
      ).toStrictEqual(projects[1]);
    });

    it("keeps host actions disabled for an unreachable remote project", async () => {
      const mirrored = {
        ...projects[1]!,
        remoteServerId: "desktop-1",
        remoteId: "remote-b",
      } as Project;
      useRemoteServersStore.setState({
        servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
        runtime: { "desktop-1": { status: "offline", projects: [], threads: [] } },
      } as never);
      useAppStore.setState({ projects: [mirrored], threads: [] });
      render(
        <SidebarProjectFilter
          projects={[mirrored]}
          filterableProjectIds={new Set()}
          threadCounts={threadCounts}
          value={null}
          onChange={vi.fn<(next: string[] | null) => void>()}
        />,
      );
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));

      expect(await screen.findByRole("menuitem", { name: "Remove Project" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(screen.getByRole("menuitem", { name: "Open terminal" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(screen.getByRole("menuitem", { name: "Disable Project" })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
    });

    it("offers only the local sync action for a mirrored project on mobile", async () => {
      responsiveMenuState.mobile = true;
      const mirrored = {
        ...projects[1]!,
        remoteServerId: "desktop-1",
        remoteId: "remote-b",
      } as Project;
      useRemoteServersStore.setState({
        servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
        runtime: { "desktop-1": { status: "online", projects: [mirrored], threads: [] } },
      } as never);
      useAppStore.setState({ projects: [mirrored], threads: [] });
      renderFilter(null, vi.fn(), [mirrored]);

      fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
      fireEvent.click(await screen.findByRole("button", { name: "Project actions for Beta" }));

      expect(await screen.findByRole("button", { name: "Stop syncing" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Disable Project" })).not.toBeInTheDocument();
    });

    it("right-aligns the overflow button on unavailable rows like the selectable ones", async () => {
      const mirrored = {
        ...projects[1]!,
        remoteServerId: "desktop-1",
        remoteId: "remote-b",
      } as Project;
      useRemoteServersStore.setState({
        servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
        runtime: { "desktop-1": { status: "offline", projects: [], threads: [] } },
      } as never);
      useAppStore.setState({ projects: [projects[0]!, mirrored], threads: [] });
      render(
        <SidebarProjectFilter
          projects={[projects[0]!, mirrored]}
          filterableProjectIds={new Set(["a"])}
          threadCounts={threadCounts}
          value={null}
          onChange={vi.fn<(next: string[] | null) => void>()}
        />,
      );
      await openMenu();

      // The unavailable row pushes its overflow button to the right edge…
      const unavailableButton = screen.getByRole("button", {
        name: "Project actions for Beta",
      });
      expect(unavailableButton).toHaveClass("ms-auto");
      // …and keeps the indicator so the row gets the same left inset
      // (:has(.menu-item__indicator) → ps-7) as the selectable rows.
      expect(
        unavailableButton
          .closest('[data-slot="menu-item"]')
          ?.querySelector('[data-slot="menu-item-indicator"]'),
      ).not.toBeNull();
      // Selectable rows right-align through the thread-count hint instead.
      expect(screen.getByRole("button", { name: "Project actions for Alpha" })).not.toHaveClass(
        "ms-auto",
      );
    });

    it("closes both menus once an action is picked", async () => {
      renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Project Settings" }));

      // The project settings overlay is keyed off projectSettingsId alone.
      expect(usePanelStore.getState().projectSettingsId).toBe("b");
      expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
      expect(screen.queryByRole("menuitemcheckbox")).not.toBeInTheDocument();
    });

    it("dismisses the overflow menu when a filter checkbox is toggled", async () => {
      renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      expect(await screen.findByRole("menuitem", { name: "Project Settings" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Alpha/ }));

      expect(screen.queryByRole("menuitem", { name: "Project Settings" })).not.toBeInTheDocument();
      // The filter menu itself stays open — selection changes never close it.
      expect(screen.getByRole("menuitemcheckbox", { name: /Beta/ })).toBeInTheDocument();
    });

    it("does not blur-close the overflow menu when hover moves focus into the filter menu", async () => {
      renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      const projectSettings = await screen.findByRole("menuitem", { name: "Project Settings" });

      // React Aria menu items take DOM focus on hover, and RAC popovers close
      // on blur by default — without the interact-outside guard, wandering
      // back over the filter menu dismisses the project menu. (jsdom: real
      // .focus() so React Aria's focus-within tracking engages before blur.)
      projectSettings.focus();
      fireEvent.blur(projectSettings, {
        relatedTarget: screen.getByRole("menuitemcheckbox", { name: /Alpha/ }),
      });

      expect(screen.getByRole("menuitem", { name: "Project Settings" })).toBeInTheDocument();
    });

    it("blur-closes the overflow menu when focus leaves all menus", async () => {
      renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      const projectSettings = await screen.findByRole("menuitem", { name: "Project Settings" });

      projectSettings.focus();
      fireEvent.blur(projectSettings, {
        // The open filter is modal, so aria-hidden covers the trigger behind it.
        relatedTarget: screen.getByRole("button", { name: "Filter by project", hidden: true }),
      });

      expect(screen.queryByRole("menuitem", { name: "Project Settings" })).not.toBeInTheDocument();
    });

    it("dismisses both menus on a press outside them", async () => {
      renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      expect(await screen.findByRole("menuitem", { name: "Project Settings" })).toBeInTheDocument();

      fireEvent.mouseDown(document.body);
      fireEvent.pointerDown(document.body, { button: 0, pointerType: "mouse" });
      fireEvent.mouseUp(document.body);
      await vi.waitFor(() => {
        expect(screen.queryByRole("menuitemcheckbox")).not.toBeInTheDocument();
      });
      expect(screen.queryByRole("menuitem", { name: "Project Settings" })).not.toBeInTheDocument();
    });

    it("swallows the overflow press so the row neither toggles nor takes focus", async () => {
      const onChange = renderFilter(null);
      await openMenu();

      const button = screen.getByRole("button", { name: "Project actions for Beta" });
      // The press-down defaults are cancelled, which is what stops the row from
      // taking DOM focus and rendering as focus-visible. React Aria menu items
      // also select on press *up*, so the whole gesture is dispatched here; that
      // half only shows up against real React Aria press handling, not in jsdom.
      const pointerDown = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
      const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      button.dispatchEvent(pointerDown);
      button.dispatchEvent(mouseDown);
      fireEvent.pointerUp(button);
      fireEvent.mouseUp(button);
      fireEvent.click(button);

      expect(pointerDown.defaultPrevented).toBe(true);
      expect(mouseDown.defaultPrevented).toBe(true);
      expect(await screen.findByRole("menuitem", { name: "Project Settings" })).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
      expect(button).not.toHaveFocus();
    });

    it("dismisses through its backdrop without disturbing the filter", async () => {
      const onChange = renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      expect(await screen.findByRole("menuitem", { name: "Project Settings" })).toBeInTheDocument();

      const backdrop = document.querySelector("[data-poracode-menu-backdrop]");
      expect(backdrop).not.toBeNull();
      fireEvent.pointerDown(backdrop!);

      // Only the menu on top goes; the filter it stacked over stays open and
      // unchanged, because the backdrop absorbed the press.
      expect(screen.queryByRole("menuitem", { name: "Project Settings" })).not.toBeInTheDocument();
      expect(document.querySelector("[data-poracode-menu-backdrop]")).toBeNull();
      expect(screen.getByRole("menuitemcheckbox", { name: /Beta/ })).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
    });

    it("lets Git consume its own Escape before closing project actions", async () => {
      renderFilter(null);
      await openMenu();
      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      const git = await screen.findByRole("menuitem", { name: "Git" });
      act(() => git.focus());
      fireEvent.keyDown(git, { key: "ArrowRight" });
      const review = await screen.findByRole("menuitem", { name: "Review Changes" });
      act(() => review.focus());
      fireEvent.keyDown(review, { key: "Escape" });
      await waitFor(() => expect(review).not.toBeInTheDocument());
      await waitFor(() => expect(git).toHaveFocus());
      fireEvent.keyDown(git, { key: "Escape" });
      expect(git).not.toBeInTheDocument();
      expect(screen.getByRole("menuitemcheckbox", { name: /Beta/ })).toBeVisible();
    });

    it("peels the stack top-down on Escape, wherever focus sits", async () => {
      renderFilter(null);
      await openMenu();

      fireEvent.click(screen.getByRole("button", { name: "Project actions for Beta" }));
      expect(await screen.findByRole("menuitem", { name: "Project Settings" })).toBeInTheDocument();

      // A non-modal popover never takes focus on a mouse press, so Escape is
      // handled at the window rather than by React Aria's popover.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("menuitem", { name: "Project Settings" })).not.toBeInTheDocument();
      expect(screen.getByRole("menuitemcheckbox", { name: /Beta/ })).toBeInTheDocument();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("menuitemcheckbox")).not.toBeInTheDocument();
    });

    it("offers no overflow button for the Home project", async () => {
      renderFilter(null, vi.fn<(next: string[] | null) => void>(), [homeProject, projects[0]!]);
      await openMenu();

      expect(screen.getByRole("button", { name: "Project actions for Alpha" })).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Project actions for Home" }),
      ).not.toBeInTheDocument();
    });
  });

  describe("mobile workspace filter", () => {
    const workspaces: Workspace[] = [
      { id: "w1", name: "Work", createdAt: "2026-01-01T00:00:00.000Z", icon: "briefcase" },
      { id: "w2", name: "Side Hustle", createdAt: "2026-01-01T00:00:00.000Z", icon: "rocket" },
    ];

    it("renders All workspaces and workspace rows in the mobile filter drawer and highlights when filtered", async () => {
      responsiveMenuState.mobile = true;
      const onWorkspaceChange = vi.fn<(workspaceId: string | null) => void>();
      const { rerender } = render(
        <SidebarProjectFilter
          projects={projects}
          filterableProjectIds={new Set(projects.map((candidate) => candidate.id))}
          threadCounts={threadCounts}
          value={null}
          onChange={vi.fn<(next: string[] | null) => void>()}
          mobileIconTrigger
          statusView={{
            showDone: false,
            doneCount: 0,
            onChange: vi.fn<(showDone: boolean) => void>(),
          }}
          workspaceFilter={{
            workspaces,
            value: null,
            onChange: onWorkspaceChange,
          }}
        />,
      );

      const trigger = screen.getByRole("button", { name: "Filter threads" });
      expect(trigger).toHaveClass("text-muted");
      fireEvent.click(trigger);

      const dialog = await screen.findByRole("dialog", { name: "Filter threads" });
      expect(within(dialog).getByRole("button", { name: "All workspaces" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(within(dialog).getByRole("button", { name: "Work" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );

      fireEvent.click(within(dialog).getByRole("button", { name: "Side Hustle" }));
      expect(onWorkspaceChange).toHaveBeenCalledWith("w2");

      rerender(
        <SidebarProjectFilter
          projects={[]}
          filterableProjectIds={new Set()}
          threadCounts={new Map()}
          value={null}
          onChange={vi.fn<(next: string[] | null) => void>()}
          mobileIconTrigger
          statusView={{
            showDone: false,
            doneCount: 0,
            onChange: vi.fn<(showDone: boolean) => void>(),
          }}
          workspaceFilter={{
            workspaces,
            value: "w2",
            onChange: onWorkspaceChange,
          }}
        />,
      );
      expect(screen.getByRole("button", { name: "Filter threads", hidden: true })).toHaveClass(
        "text-accent",
      );
      expect(
        within(dialog).queryByRole("button", { name: "All projects" }),
      ).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "All workspaces" }));
      expect(onWorkspaceChange).toHaveBeenLastCalledWith(null);
    });
  });
});
