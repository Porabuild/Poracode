import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectRepositories } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  testRepositories,
  testRepository,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

const bridge = vi.hoisted(() => ({
  listProjectRepositories: vi.fn<(payload: unknown) => Promise<ProjectRepositories>>(),
  updateProjectRepository: vi.fn<(payload: unknown) => Promise<ProjectRepositories>>(),
  addProjectRepository: vi.fn<(payload: unknown) => Promise<ProjectRepositories>>(),
  removeProjectRepository: vi.fn<(payload: unknown) => Promise<ProjectRepositories>>(),
  gitListBranches: vi.fn<() => Promise<unknown>>(),
  pickFolder: vi.fn<(path: string) => Promise<string | null>>(),
}));
const locality = vi.hoisted(() => ({ local: true }));
const layout = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridge,
  isRemoteSession: () => false,
  isMac: () => false,
  isWindows: () => false,
}));
vi.mock(import("@/renderer/state/hostLocality"), async (importOriginal) => ({
  ...(await importOriginal()),
  projectHostRunsOnThisMachine: () => locality.local,
}));
vi.mock(import("@/renderer/adaptiveLayout"), async (importOriginal) => ({
  ...(await importOriginal()),
  useCompactLayout: () => layout.compact,
}));
vi.mock("@/renderer/views/SettingsOverlay/parts/RemoteHostFolderPicker", () => ({
  RemoteHostFolderPicker: (props: { desktopId: string; onSelect: (path: string) => void }) => (
    <button type="button" onClick={() => props.onSelect("/srv/api")}>
      {`Folders on ${props.desktopId}`}
    </button>
  ),
}));

import { RemoteClientError } from "@/shared/remote/clientErrors";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { __resetRepositoryBranchesForTest } from "@/renderer/state/projectRepositories/repositoryBranches";
import { __resetProjectRepositoriesForTest } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { ProjectSettingsOverlay } from "../ProjectSettingsOverlay";
import { AddRepositoryRow } from "./AddRepositoryRow";
import { RepositoriesSection } from "./RepositoriesSection";

const id = workspaceProject.id;
const folder = testRepositories("folder", [
  testRepository(""),
  testRepository("api", { baseBranch: "develop", description: "HTTP service" }),
  testRepository("web-app", { source: "added", id: "added:1", name: "web-app" }),
]);
const row = (name: RegExp) => screen.findByRole("button", { name });

describe("RepositoriesSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetProjectRepositoriesForTest();
    __resetRepositoryBranchesForTest();
    useGitStore.setState({ branches: {} });
    locality.local = true;
    layout.compact = false;
    bridge.listProjectRepositories.mockReset().mockResolvedValue(folder);
    bridge.updateProjectRepository.mockResolvedValue(folder);
    bridge.addProjectRepository.mockResolvedValue(folder);
    bridge.removeProjectRepository.mockResolvedValue(folder);
    bridge.gitListBranches.mockResolvedValue({ current: "main", branches: [] });
    useAppStore.setState({ projects: [workspaceProject] });
    useRemoteServersStore.setState({ servers: [], runtime: {} });
  });

  it("shows a loading state, then the repositories without the plain folder itself", async () => {
    render(<RepositoriesSection projectId={id} />);
    expect(screen.getByRole("status", { name: "Loading…" })).toBeInTheDocument();
    expect(await row(/api.*HTTP service.*develop/)).toBeInTheDocument();
    expect(await row(/web-app.*main/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /acme-workspace/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows a failed search as an error and searches again on retry", async () => {
    bridge.listProjectRepositories.mockRejectedValueOnce(new Error("permission denied"));
    render(<RepositoriesSection projectId={id} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("permission denied");
    expect(screen.queryByText("No repositories found")).not.toBeInTheDocument();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await row(/api/);
    expect(bridge.listProjectRepositories).toHaveBeenLastCalledWith({
      projectId: id,
      refresh: true,
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("offers nothing about repositories on an older host", async () => {
    bridge.listProjectRepositories.mockRejectedValue(
      new RemoteClientError("not available", 403, "git_procedure_not_allowed"),
    );
    render(<AddRepositoryRow projectId={id} />);
    await waitFor(() => expect(screen.queryByText("Repositories")).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says on the row what is wrong, and when the search was cut short", async () => {
    bridge.listProjectRepositories.mockResolvedValue(
      testRepositories(
        "folder",
        [
          testRepository("api", { state: "missing" }),
          testRepository("web-app", { state: "not_downloaded", submodule: true }),
          testRepository("docs", { hidden: true }),
        ],
        { truncated: true },
      ),
    );
    render(<RepositoriesSection projectId={id} />);
    expect(await row(/api.*Folder not found/)).toBeInTheDocument();
    const broken = await row(/web-app.*git submodule update/);
    expect(await row(/docs.*Hidden/)).toBeInTheDocument();
    expect(screen.getByText(/too large to search completely/)).toBeInTheDocument();
    fireEvent.click(broken);
    // Nothing is read from, or downloaded into, a repository that is not there.
    expect(bridge.gitListBranches).not.toHaveBeenCalled();
  });

  it("saves a setting when its field is left, and clears it when emptied", async () => {
    render(<RepositoriesSection projectId={id} />);
    fireEvent.click(await row(/^api/));
    const description = screen.getByRole("textbox", { name: "Description" });
    fireEvent.blur(description);
    expect(bridge.updateProjectRepository).not.toHaveBeenCalled();
    fireEvent.change(description, { target: { value: " " } });
    fireEvent.blur(description);
    const patterns = screen.getByRole("textbox", { name: "Copy ignored files" });
    fireEvent.change(patterns, { target: { value: ".env\n\n.env.*" } });
    fireEvent.blur(patterns);
    fireEvent.click(screen.getByRole("switch", { name: "Hide api" }));
    await waitFor(() => expect(bridge.updateProjectRepository).toHaveBeenCalledTimes(3));
    expect(bridge.updateProjectRepository.mock.calls.map(([payload]) => payload)).toEqual([
      { projectId: id, repositoryId: "api", patch: { description: null } },
      { projectId: id, repositoryId: "api", patch: { copyPatterns: [".env", ".env.*"] } },
      { projectId: id, repositoryId: "api", patch: { hidden: true } },
    ]);
  });

  it("shows the saved value again after a change was refused", async () => {
    bridge.updateProjectRepository.mockRejectedValueOnce(new Error("read-only"));
    render(<RepositoriesSection projectId={id} />);
    fireEvent.click(await row(/^api/));
    const description = screen.getByRole("textbox", { name: "Description" });
    fireEvent.change(description, { target: { value: "Other" } });
    fireEvent.blur(description);
    await waitFor(() => expect(description).toHaveValue("HTTP service"));
  });

  it("leaves setup of the project's own repository to the Worktrees section", async () => {
    bridge.listProjectRepositories.mockResolvedValue(
      testRepositories("superproject", [testRepository(""), testRepository("api")]),
    );
    render(<RepositoriesSection projectId={id} />);
    fireEvent.click(await row(/^acme-workspace/));
    expect(screen.getByText("Base branch")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Setup script" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Copy ignored files" })).not.toBeInTheDocument();
    fireEvent.click(await row(/^api/));
    expect(screen.getByRole("textbox", { name: "Setup script" })).toBeInTheDocument();
  });

  it("removes only an added repository, after confirming", async () => {
    render(<RepositoriesSection projectId={id} />);
    fireEvent.click(await row(/^api/));
    expect(screen.queryByRole("button", { name: "Remove from project" })).not.toBeInTheDocument();
    fireEvent.click(await row(/^web-app/));
    fireEvent.click(screen.getByRole("button", { name: "Remove from project" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("The folder stays on disk.");
    expect(bridge.removeProjectRepository).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(bridge.removeProjectRepository).toHaveBeenCalledWith({
        projectId: id,
        repositoryId: "added:1",
      }),
    );
  });

  it("adds a folder of this machine through the system dialog", async () => {
    bridge.pickFolder.mockResolvedValue("/work/api");
    render(<RepositoriesSection projectId={id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    await waitFor(() =>
      expect(bridge.addProjectRepository).toHaveBeenCalledWith({
        projectId: id,
        path: "/work/api",
      }),
    );
  });

  it("adds a folder of a paired host through that host's folder list", async () => {
    locality.local = false;
    useAppStore.setState({
      projects: [
        {
          ...workspaceProject,
          remoteServerId: "host-1",
          location: { ...workspaceProject.location, remoteServerId: "host-1" },
        },
      ],
    });
    useRemoteServersStore.setState({ runtime: { "host-1": { status: "online" } } as never });
    render(<RepositoriesSection projectId={id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    fireEvent.click(await screen.findByRole("button", { name: "Folders on host-1" }));
    await waitFor(() =>
      expect(bridge.addProjectRepository).toHaveBeenCalledWith({ projectId: id, path: "/srv/api" }),
    );
    expect(bridge.pickFolder).not.toHaveBeenCalled();
  });
});

describe("Repositories page in project settings", () => {
  beforeEach(() => {
    __resetProjectRepositoriesForTest();
    layout.compact = true;
    useAppStore.setState({ projects: [workspaceProject] });
    useRemoteServersStore.setState({ servers: [], runtime: {} });
  });

  it("is a page of its own on phones once the project has repositories", async () => {
    bridge.listProjectRepositories.mockReset().mockResolvedValue(folder);
    render(<ProjectSettingsOverlay projectId={id} onClose={() => undefined} />);
    const main = within(screen.getByRole("main"));
    fireEvent.click(await main.findByRole("button", { name: "Repositories" }));
    expect(await row(/^api/)).toBeInTheDocument();
  });

  it("is absent for one repository, which can still add another from General", async () => {
    bridge.listProjectRepositories
      .mockReset()
      .mockResolvedValue(testRepositories("single", [testRepository("")]));
    render(<ProjectSettingsOverlay projectId={id} onClose={() => undefined} />);
    await waitFor(() => expect(bridge.listProjectRepositories).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Repositories" })).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("main")).getByRole("button", { name: "General" }));
    expect(await screen.findByRole("button", { name: "Add repository" })).toBeInTheDocument();
  });
});
