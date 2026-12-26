// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GhCancelWorkflowRunPayload,
  GhDeleteWorkflowRunPayload,
  GhDispatchWorkflowPayload,
  GhGetWorkflowDefinitionPayload,
  GhGetWorkflowDefinitionResult,
  GhGetWorkflowRunPayload,
  GhGetWorkflowRunResult,
  GhListAccountsResult,
  GhListWorkflowRunsPayload,
  GhListWorkflowRunsResult,
  GhListWorkflowsPayload,
  GhListWorkflowsResult,
  GhRerunWorkflowRunPayload,
  GitHubActionsRun,
  Project,
} from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useProjectGroupStore } from "@/renderer/state/projectGroups/projectGroupStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";

const bridge = vi.hoisted(() => ({
  ghListWorkflows: vi.fn<(payload: GhListWorkflowsPayload) => Promise<GhListWorkflowsResult>>(),
  ghListWorkflowRuns:
    vi.fn<(payload: GhListWorkflowRunsPayload) => Promise<GhListWorkflowRunsResult>>(),
  ghGetWorkflowDefinition:
    vi.fn<(payload: GhGetWorkflowDefinitionPayload) => Promise<GhGetWorkflowDefinitionResult>>(),
  ghGetWorkflowRun: vi.fn<(payload: GhGetWorkflowRunPayload) => Promise<GhGetWorkflowRunResult>>(),
  ghDispatchWorkflow: vi.fn<(payload: GhDispatchWorkflowPayload) => Promise<void>>(),
  ghRerunWorkflowRun: vi.fn<(payload: GhRerunWorkflowRunPayload) => Promise<void>>(),
  ghCancelWorkflowRun: vi.fn<(payload: GhCancelWorkflowRunPayload) => Promise<void>>(),
  ghDeleteWorkflowRun: vi.fn<(payload: GhDeleteWorkflowRunPayload) => Promise<void>>(),
  ghListAccounts: vi.fn<() => Promise<GhListAccountsResult>>(),
  openExternal: vi.fn<() => Promise<void>>(),
}));
const layout = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => layout.compact,
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridge,
  isRemoteSession: () => false,
  isMac: () => false,
  isWindows: () => false,
}));

import { buildWorkflowDispatchInputs } from "./GitHubActionsDispatchPopover";
import { GitHubActionsView } from "./GitHubActionsView";
import { resetGitHubActionsCaches } from "./useGitHubActionsViewModel";

// Some cases replace this action to capture where the view navigates.
const realOpenGitHubActions = useAppStore.getState().openGitHubActions;

const project: Project = {
  id: "project-1",
  name: "Poracode",
  location: { kind: "windows", path: "E:\\work\\poracode" },
  createdAt: "2026-07-25T10:00:00.000Z",
};

const run: GitHubActionsRun = {
  id: 501,
  workflowId: 11,
  workflowName: "CI",
  name: "CI",
  number: 7,
  attempt: 1,
  title: "Test Actions dashboard",
  event: "workflow_dispatch",
  headBranch: "main",
  headSha: "abc123",
  status: "in_progress",
  conclusion: "",
  createdAt: "2026-07-25T10:00:00.000Z",
  startedAt: "2026-07-25T10:00:01.000Z",
  updatedAt: "2026-07-25T10:00:02.000Z",
  url: "https://github.com/owner/repo/actions/runs/501",
  jobs: [],
};

const definition: GhGetWorkflowDefinitionResult = {
  definition: {
    workflowId: 11,
    ref: "main",
    defaultBranch: "main",
    dispatchable: true,
    triggers: ["push", "workflow_dispatch"],
    inputs: [
      {
        name: "channel",
        description: "Release channel",
        required: true,
        type: "choice",
        defaultValue: "nightly",
        options: ["nightly", "stable"],
      },
      {
        name: "dry_run",
        description: "Skip publishing",
        required: false,
        type: "boolean",
        defaultValue: false,
        options: [],
      },
    ],
  },
};

describe("buildWorkflowDispatchInputs", () => {
  it("serializes declared workflow inputs without JSON", () => {
    expect(
      buildWorkflowDispatchInputs(definition.definition, {
        channel: "stable",
        dry_run: true,
      }),
    ).toEqual({
      inputs: { channel: "stable", dry_run: "true" },
      missing: [],
    });
  });
});

describe("GitHubActionsView", () => {
  beforeEach(() => {
    // The workflow/run/definition caches persist across mounts by design, so
    // each case has to start cold or it inherits the previous one's data.
    resetGitHubActionsCaches();
    layout.compact = false;
    bridge.ghListWorkflows.mockReset().mockResolvedValue({
      workflows: [{ id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
    });
    bridge.ghListWorkflowRuns.mockReset().mockResolvedValue({ runs: [run] });
    bridge.ghGetWorkflowDefinition.mockReset().mockResolvedValue(definition);
    bridge.ghGetWorkflowRun.mockReset().mockResolvedValue({
      run: {
        ...run,
        jobs: [
          {
            id: 9001,
            name: "Typecheck",
            status: "in_progress",
            conclusion: "",
            url: "https://github.com/owner/repo/actions/runs/501/job/9001",
            steps: [
              {
                number: 1,
                name: "Checkout",
                status: "completed",
                conclusion: "success",
              },
            ],
          },
        ],
      },
    });
    bridge.ghDispatchWorkflow.mockReset().mockResolvedValue(undefined);
    bridge.ghRerunWorkflowRun.mockReset().mockResolvedValue(undefined);
    bridge.ghCancelWorkflowRun.mockReset().mockResolvedValue(undefined);
    bridge.ghDeleteWorkflowRun.mockReset().mockResolvedValue(undefined);
    bridge.ghListAccounts.mockReset().mockResolvedValue({ accounts: [] });
    bridge.openExternal.mockReset().mockResolvedValue(undefined);
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useAppStore.setState({ projects: [project], openGitHubActions: realOpenGitHubActions });
    useProjectGroupStore.setState({ manualGroups: {}, lastUsedAt: {} });
    useSidebarUiStore.setState({ pinnedGitHubWorkflows: {} });
    useGitStore.setState({
      branches: {
        [project.id]: {
          current: "main",
          branches: [{ name: "main", current: true, commit: "abc123", isRemote: false }],
        },
      },
    });
  });

  it("filters runs by workflow and leaves details collapsed", async () => {
    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByText(run.title)).toBeInTheDocument();
    expect(bridge.ghListWorkflowRuns).toHaveBeenCalledWith({
      projectLocation: project.location,
      workflowId: 11,
    });
    expect(bridge.ghGetWorkflowRun).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("link", { name: new RegExp(run.title) }));
    const jobName = await screen.findByText("Typecheck");
    expect(bridge.ghGetWorkflowRun).toHaveBeenCalledWith({
      projectLocation: project.location,
      runId: run.id,
    });

    const jobDetails = jobName.closest("details");
    expect(jobDetails).not.toHaveAttribute("open");
    expect(jobName).toHaveClass("cursor-default");

    fireEvent.click(jobName);
    expect(jobDetails).toHaveAttribute("open");
    expect(bridge.openExternal).not.toHaveBeenCalled();

    fireEvent.click(within(jobDetails!).getByRole("button", { name: "Open job on GitHub" }));
    expect(bridge.openExternal).toHaveBeenCalledWith(
      "https://github.com/owner/repo/actions/runs/501/job/9001",
    );
    expect(jobDetails).toHaveAttribute("open");
  });

  it("selects the first active project by default", async () => {
    render(<GitHubActionsView onClose={() => {}} />);

    const trigger = await screen.findByRole("button", { name: "Project" });
    expect(trigger).toHaveTextContent(project.name);
    expect(trigger).toHaveClass("text-xs");
    expect(trigger).not.toHaveClass("font-mono");
    expect(trigger.querySelector(".lucide-folder-open")).not.toBeNull();
    expect(bridge.ghListWorkflows).toHaveBeenCalledWith({
      projectLocation: project.location,
    });
  });

  it("navigates workflows, runs, and run details as separate compact pages", async () => {
    layout.compact = true;

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    const main = screen.getByRole("main");
    expect(await within(main).findByRole("button", { name: /CI/ })).toBeInTheDocument();
    expect(screen.getByText("CI Actions: Workflows")).toBeInTheDocument();
    expect(within(main).queryByRole("heading", { name: "Workflows" })).not.toBeInTheDocument();
    expect(within(main).getByRole("button", { name: "Project" })).toHaveTextContent(project.name);
    expect(within(main).queryByText(run.title)).not.toBeInTheDocument();

    fireEvent.click(within(main).getByRole("button", { name: /CI/ }));
    const runRow = await within(main).findByRole("button", { name: new RegExp(run.title) });
    expect(runRow).toHaveClass("poracode-sidebar-thread-row");
    expect(within(main).queryByRole("heading", { name: "CI" })).not.toBeInTheDocument();
    expect(within(main).getByRole("button", { name: "Run workflow" })).toHaveClass(
      "m-home-compose-action",
    );
    expect(within(main).getByRole("button", { name: "Refresh workflow runs" })).toHaveClass(
      "m-home-compose-action",
    );

    fireEvent.click(runRow);
    expect(await within(main).findByText("Typecheck")).toBeInTheDocument();
    expect(within(main).getByRole("button", { name: "Run actions" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await within(main).findByText(run.title)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await within(main).findByRole("button", { name: /CI/ })).toBeInTheDocument();
    expect(within(main).queryByText(run.title)).not.toBeInTheDocument();
  });

  it("opens workflow pin and run actions from the compact long-press drawer", async () => {
    layout.compact = true;

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    const main = screen.getByRole("main");
    const workflow = await within(main).findByRole("button", { name: /CI/ });
    expect(workflow).toHaveClass("poracode-sidebar-thread-row");

    fireEvent.contextMenu(workflow);
    const pinDrawer = await screen.findByRole("dialog", { name: "CI" });
    fireEvent.click(within(pinDrawer).getByRole("button", { name: "Pin workflow" }));
    expect(useSidebarUiStore.getState().pinnedGitHubWorkflows[project.id]).toEqual([11]);
    expect(within(main).queryByText(run.title)).not.toBeInTheDocument();

    fireEvent.contextMenu(workflow);
    const runDrawer = await screen.findByRole("dialog", { name: "CI" });
    fireEvent.click(within(runDrawer).getByRole("button", { name: "Run workflow" }));

    const dispatchDrawer = await screen.findByRole("dialog", { name: "Run CI" });
    expect(
      within(dispatchDrawer).queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
    expect(within(main).queryByText(run.title)).not.toBeInTheDocument();
  });

  describe("projects on several environments", () => {
    const mirrored: Project = {
      ...project,
      id: "remote:desktop-1:project:project-1",
      remoteServerId: "desktop-1",
      remoteId: project.id,
      location: { ...project.location, remoteServerId: "desktop-1" },
    };
    const ubuntu: Project = {
      ...project,
      id: "project-ubuntu",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/dev/poracode",
        uncPath: "\\\\wsl$\\Ubuntu\\home\\dev\\poracode",
      },
    };
    const other: Project = { ...project, id: "project-2", name: "Other" };

    function pairMachine(status: "online" | "offline" = "online") {
      useRemoteServersStore.setState({
        servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
        runtime: { "desktop-1": { status, projects: [], threads: [] } },
      } as never);
    }

    function captureProjectSelection() {
      const onSelect = vi.fn<(projectId?: string, runId?: number) => void>();
      useAppStore.setState({ openGitHubActions: onSelect });
      return onSelect;
    }

    it("lists one row per logical project with the machine control beside it", async () => {
      pairMachine();
      useAppStore.setState({ projects: [project, mirrored, other] });

      render(<GitHubActionsView projectId={mirrored.id} onClose={() => {}} />);

      const projectTrigger = await screen.findByRole("button", { name: "Project" });
      const machineTrigger = screen.getByRole("button", { name: "Machine: MacBook 16" });
      expect(projectTrigger).toHaveTextContent("Poracode");
      expect(projectTrigger).not.toHaveTextContent("MacBook");
      expect(machineTrigger).toHaveTextContent("MacBook 16");
      // Side by side in one row, built from the same control recipe.
      expect(machineTrigger.parentElement).toBe(projectTrigger.parentElement);
      for (const name of ["h-8", "rounded-3xl", "text-xs", "text-muted"]) {
        expect(projectTrigger).toHaveClass(name);
        expect(machineTrigger).toHaveClass(name);
      }
      expect(machineTrigger.querySelector(".lucide-chevrons-up-down")).not.toBeNull();

      fireEvent.click(projectTrigger);
      expect(await screen.findAllByRole("menuitemradio")).toHaveLength(2);
      expect(screen.getByRole("menuitemradio", { name: /Poracode/ })).toBeInTheDocument();
      expect(screen.getByRole("menuitemradio", { name: /Other/ })).toBeInTheDocument();
    });

    it("switches between two machines with one press", async () => {
      pairMachine();
      useAppStore.setState({ projects: [project, mirrored] });
      const onSelect = captureProjectSelection();

      render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

      fireEvent.click(await screen.findByRole("button", { name: "Machine: Local" }));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(onSelect).toHaveBeenCalledWith(mirrored.id);
      // Remembered, so picking this project later reopens it on the MacBook.
      expect(useProjectGroupStore.getState().lastUsedAt[mirrored.id]).toBeTypeOf("number");
    });

    it("offers a menu of the machines from three on", async () => {
      pairMachine();
      useAppStore.setState({ projects: [project, ubuntu, mirrored] });
      const onSelect = captureProjectSelection();

      render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

      fireEvent.click(await screen.findByRole("button", { name: "Machine: Local" }));
      const rows = await screen.findAllByRole("menuitemradio");
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveTextContent("Local");
      expect(rows[1]).toHaveTextContent("Ubuntu");
      expect(rows[2]).toHaveTextContent("MacBook 16");
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Ubuntu/ }));
      expect(onSelect).toHaveBeenCalledWith(ubuntu.id);
    });

    it("offers only the machines the project can be opened on", async () => {
      pairMachine("offline");
      useAppStore.setState({ projects: [project, ubuntu, mirrored] });
      const onSelect = captureProjectSelection();

      render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

      // The offline MacBook leaves two machines, so the control toggles to Ubuntu.
      fireEvent.click(await screen.findByRole("button", { name: "Machine: Local" }));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(onSelect).toHaveBeenCalledWith(ubuntu.id);
      expect(screen.queryByText("MacBook 16")).not.toBeInTheDocument();
    });

    it("keeps the machine slot the same size across projects and machines", async () => {
      pairMachine();
      useAppStore.setState({ projects: [project, mirrored, other] });

      const { rerender } = render(<GitHubActionsView projectId={other.id} onClose={() => {}} />);

      // A project on this computer only still fills the slot, with its machine named.
      const projectTrigger = await screen.findByRole("button", { name: "Project" });
      const label = projectTrigger.parentElement?.querySelector("[data-project-environment]");
      expect(label).toHaveTextContent("Local");
      expect(label).toHaveClass("w-36", "shrink-0");

      rerender(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
      expect(await screen.findByRole("button", { name: "Machine: Local" })).toHaveClass(
        "w-36",
        "shrink-0",
      );

      rerender(<GitHubActionsView projectId={mirrored.id} onClose={() => {}} />);
      expect(await screen.findByRole("button", { name: "Machine: MacBook 16" })).toHaveClass(
        "w-36",
        "shrink-0",
      );
    });

    it("keeps the current machine when its own project is picked again", async () => {
      pairMachine();
      useAppStore.setState({ projects: [project, mirrored, other] });
      const onSelect = captureProjectSelection();

      render(<GitHubActionsView projectId={mirrored.id} onClose={() => {}} />);

      fireEvent.click(await screen.findByRole("button", { name: "Project" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Poracode/ }));
      expect(onSelect).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Project" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Other/ }));
      expect(onSelect).toHaveBeenCalledWith(other.id);
      expect(useProjectGroupStore.getState().lastUsedAt[other.id]).toBeTypeOf("number");
    });

    it("opens a logical project on its first machine before one is remembered", async () => {
      pairMachine();
      useAppStore.setState({ projects: [project, mirrored, other] });
      const onSelect = captureProjectSelection();

      render(<GitHubActionsView projectId={other.id} onClose={() => {}} />);

      fireEvent.click(await screen.findByRole("button", { name: "Project" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Poracode/ }));
      expect(onSelect).toHaveBeenCalledWith(project.id);
    });

    it("reopens a logical project on the machine last used", async () => {
      pairMachine();
      useAppStore.setState({ projects: [project, mirrored, other] });
      useProjectGroupStore.setState({ lastUsedAt: { [mirrored.id]: Date.now() } });
      const onSelect = captureProjectSelection();

      render(<GitHubActionsView projectId={other.id} onClose={() => {}} />);

      fireEvent.click(await screen.findByRole("button", { name: "Project" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Poracode/ }));
      expect(onSelect).toHaveBeenCalledWith(mirrored.id);
    });

    it("names the only machine of a project that lives on one paired machine", async () => {
      pairMachine();
      useAppStore.setState({ projects: [mirrored] });

      render(<GitHubActionsView projectId={mirrored.id} onClose={() => {}} />);

      const trigger = await screen.findByRole("button", { name: "Project" });
      expect(trigger).toHaveTextContent("Poracode");
      expect(trigger.querySelector(".lucide-folder-open")).not.toBeNull();
      expect(screen.queryByRole("button", { name: /^Machine:/ })).not.toBeInTheDocument();
      const label = trigger.parentElement?.querySelector("[data-project-environment]");
      expect(label).toHaveTextContent("MacBook 16");
    });

    it("shows no machine slot while every project lives only on this computer", async () => {
      pairMachine("offline");
      const offlineOnly: Project = {
        ...mirrored,
        id: "remote:desktop-1:project:offline-only",
        name: "Offline only",
        remoteId: "offline-only",
      };
      useAppStore.setState({ projects: [project, mirrored, offlineOnly, other] });

      render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

      const trigger = await screen.findByRole("button", { name: "Project" });
      expect(screen.queryByRole("button", { name: /^Machine:/ })).not.toBeInTheDocument();
      expect(trigger.parentElement?.querySelector("[data-project-environment]")).toBeNull();
      expect(trigger.parentElement?.children).toHaveLength(1);

      // A project that lives only on the offline machine is not offered at all.
      fireEvent.click(trigger);
      expect(await screen.findAllByRole("menuitemradio")).toHaveLength(2);
      expect(screen.queryByRole("menuitemradio", { name: /Offline only/ })).not.toBeInTheDocument();
    });

    it("reads the workflows of the machine that is open", async () => {
      pairMachine();
      useAppStore.setState({ projects: [project, mirrored] });
      const { rerender } = render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
      await waitFor(() =>
        expect(bridge.ghListWorkflows).toHaveBeenCalledWith({ projectLocation: project.location }),
      );

      rerender(<GitHubActionsView projectId={mirrored.id} onClose={() => {}} />);
      await waitFor(() =>
        expect(bridge.ghListWorkflows).toHaveBeenCalledWith({
          projectLocation: mirrored.location,
        }),
      );
    });

    it("puts the project and machine pills side by side in the compact layout", async () => {
      layout.compact = true;
      pairMachine();
      useAppStore.setState({ projects: [project, ubuntu, mirrored, other] });
      const onSelect = captureProjectSelection();

      render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

      const main = screen.getByRole("main");
      const projectPill = await within(main).findByRole("button", { name: "Project" });
      const machinePill = within(main).getByRole("button", { name: "Machine: Local" });
      expect(projectPill).toHaveTextContent("Poracode");
      expect(machinePill.parentElement).toBe(projectPill.parentElement);
      expect(projectPill).toHaveClass("m-floating-selector");
      expect(machinePill).toHaveClass("m-floating-selector", "w-40", "shrink-0");

      fireEvent.click(projectPill);
      const projectSheet = await screen.findByRole("dialog", { name: "Project" });
      expect(within(projectSheet).getAllByRole("button", { name: /Poracode|Other/ })).toHaveLength(
        2,
      );
      fireEvent.click(within(projectSheet).getByRole("button", { name: /Poracode/ }));

      fireEvent.click(machinePill);
      const machineSheet = await screen.findByRole("dialog", { name: "Select machine" });
      for (const name of [/Local/, /Ubuntu/, /MacBook 16/]) {
        expect(within(machineSheet).getByRole("button", { name })).toBeInTheDocument();
      }
      fireEvent.click(within(machineSheet).getByRole("button", { name: /MacBook 16/ }));
      expect(onSelect).toHaveBeenCalledWith(mirrored.id);
    });

    it("toggles between two machines from the compact pill", async () => {
      layout.compact = true;
      pairMachine();
      useAppStore.setState({ projects: [project, mirrored] });
      const onSelect = captureProjectSelection();

      render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

      const main = screen.getByRole("main");
      fireEvent.click(await within(main).findByRole("button", { name: "Machine: Local" }));
      expect(screen.queryByRole("dialog", { name: "Select machine" })).not.toBeInTheDocument();
      expect(onSelect).toHaveBeenCalledWith(mirrored.id);
    });
  });

  it("selects the first pinned workflow by default", async () => {
    bridge.ghListWorkflows.mockResolvedValue({
      workflows: [
        { id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
        { id: 22, name: "Zulu", path: ".github/workflows/zulu.yml", state: "active" },
        { id: 33, name: "Alpha", path: ".github/workflows/alpha.yml", state: "active" },
      ],
    });
    bridge.ghListWorkflowRuns.mockResolvedValue({ runs: [] });
    bridge.ghGetWorkflowDefinition.mockImplementation(async ({ workflowId }) => ({
      definition: { ...definition.definition, workflowId },
    }));
    useSidebarUiStore.setState({
      pinnedGitHubWorkflows: { [project.id]: [22, 33] },
    });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByRole("heading", { name: "Alpha" })).toBeInTheDocument();
    // The runs fetch is kicked off by an effect after the selection commits, so
    // under CI load it can lag the heading by a tick.
    await waitFor(() =>
      expect(bridge.ghListWorkflowRuns).toHaveBeenCalledWith({
        projectLocation: project.location,
        workflowId: 33,
      }),
    );
  });

  it("deep-links directly to a PR check run", async () => {
    render(<GitHubActionsView projectId={project.id} runId={run.id} onClose={() => {}} />);

    expect(await screen.findByText("Typecheck")).toBeInTheDocument();
    await waitFor(() =>
      expect(bridge.ghGetWorkflowRun).toHaveBeenCalledWith({
        projectLocation: project.location,
        runId: run.id,
      }),
    );
  });

  it("shows workflow-declared controls instead of a JSON field", async () => {
    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    await screen.findByText(run.title);

    fireEvent.click(screen.getAllByRole("button", { name: "Run workflow" })[1]!);

    expect(await screen.findByText("Release channel")).toBeInTheDocument();
    expect(screen.getByText("Skip publishing")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument();
    expect(screen.queryByText("Inputs (JSON)")).not.toBeInTheDocument();
  });

  it("opens dispatch controls after selecting another workflow from its run button", async () => {
    let resolveReleaseDefinition: ((result: GhGetWorkflowDefinitionResult) => void) | undefined;
    bridge.ghListWorkflows.mockResolvedValue({
      workflows: [
        { id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
        { id: 22, name: "Release", path: ".github/workflows/release.yml", state: "active" },
      ],
    });
    bridge.ghGetWorkflowDefinition.mockImplementation(({ workflowId }) =>
      workflowId === 22
        ? new Promise((resolve) => {
            resolveReleaseDefinition = resolve;
          })
        : Promise.resolve({
            definition: { ...definition.definition, workflowId },
          }),
    );

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    const releaseWorkflowButton = (await screen.findByText("Release")).closest("button");
    expect(releaseWorkflowButton).not.toBeNull();
    const releaseWorkflowRow = releaseWorkflowButton!.parentElement;
    expect(releaseWorkflowRow).not.toBeNull();

    fireEvent.click(
      within(releaseWorkflowRow!).getByRole("button", {
        name: "Run workflow",
      }),
    );

    expect(await screen.findByText("Run Release")).toBeInTheDocument();
    expect(screen.getByText("Loading workflow inputs")).toBeInTheDocument();
    await waitFor(() => expect(resolveReleaseDefinition).toBeDefined());
    await act(async () => {
      resolveReleaseDefinition!({
        definition: { ...definition.definition, workflowId: 22 },
      });
    });

    expect(await screen.findByText("Release channel")).toBeInTheDocument();
    expect(bridge.ghGetWorkflowDefinition).toHaveBeenCalledWith({
      projectLocation: project.location,
      workflowId: 22,
    });
  });

  it("keeps the run dialog and its branch picker when a branch cannot be read", async () => {
    bridge.ghGetWorkflowDefinition.mockRejectedValue(new Error("Workflow file not found"));
    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    await screen.findByText(run.title);
    const header = () => screen.getAllByRole("button", { name: "Run workflow" })[1]!;
    await waitFor(() => expect(header()).toBeEnabled());

    fireEvent.click(header());

    expect(await screen.findByText("Run CI")).toBeInTheDocument();
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("alert")).toHaveTextContent("Workflow file not found");
    expect(screen.queryByText("Loading workflow inputs")).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Run" })).toBeDisabled();
  });

  it("shows non-dispatchable state only after the workflow definition loads", async () => {
    let resolveDefinition: ((result: GhGetWorkflowDefinitionResult) => void) | undefined;
    bridge.ghGetWorkflowDefinition.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDefinition = resolve;
        }),
    );

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    await waitFor(() => expect(bridge.ghGetWorkflowDefinition).toHaveBeenCalled());

    expect(screen.queryByText("This workflow cannot be started manually.")).not.toBeInTheDocument();
    await act(async () => {
      resolveDefinition!({
        definition: {
          ...definition.definition,
          dispatchable: false,
          triggers: ["push"],
          inputs: [],
        },
      });
    });

    expect(
      await screen.findByText("This workflow cannot be started manually."),
    ).toBeInTheDocument();
  });

  it("keeps cached workflow runs visible while refreshing in the background", async () => {
    useAppStore.setState({
      projects: [{ ...project, ghAccount: { host: "github.com", login: "octocat" } }],
    });
    const ciRun = { ...run, title: "Cached CI run" };
    const releaseRun = {
      ...run,
      id: 502,
      workflowId: 22,
      workflowName: "Release",
      name: "Release",
      title: "Release run",
    };
    let ciRequestCount = 0;
    let resolveCiRefresh: ((result: GhListWorkflowRunsResult) => void) | undefined;
    let ciDefinitionRequestCount = 0;
    let resolveCiDefinitionRefresh: ((result: GhGetWorkflowDefinitionResult) => void) | undefined;
    bridge.ghListWorkflows.mockResolvedValue({
      workflows: [
        { id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
        { id: 22, name: "Release", path: ".github/workflows/release.yml", state: "active" },
      ],
    });
    bridge.ghListWorkflowRuns.mockImplementation(({ workflowId }) => {
      if (workflowId === 22) return Promise.resolve({ runs: [releaseRun] });
      ciRequestCount += 1;
      if (ciRequestCount === 1) return Promise.resolve({ runs: [ciRun] });
      return new Promise((resolve) => {
        resolveCiRefresh = resolve;
      });
    });
    bridge.ghGetWorkflowDefinition.mockImplementation(({ workflowId }) => {
      if (workflowId !== 11 || ciDefinitionRequestCount++ === 0) {
        return Promise.resolve({
          definition: { ...definition.definition, workflowId },
        });
      }
      return new Promise((resolve) => {
        resolveCiDefinitionRefresh = resolve;
      });
    });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    expect(await screen.findByText("Cached CI run")).toBeInTheDocument();

    fireEvent.click((await screen.findByText("Release")).closest("button")!);
    expect(await screen.findByText("Release run")).toBeInTheDocument();

    const ciWorkflowButton = screen
      .getAllByText("CI")
      .map((element) => element.closest("button"))
      .find((button) => button !== null);
    fireEvent.click(ciWorkflowButton!);

    expect(screen.getByText("Cached CI run")).toBeInTheDocument();
    const ciHeader = screen.getByRole("heading", { name: "CI" }).closest("header");
    const cachedRunButton = within(ciHeader!)
      .getAllByRole("button", { name: "Run workflow" })
      .find((element) => element.tagName === "BUTTON");
    expect(cachedRunButton).toBeEnabled();
    await waitFor(() => {
      expect(resolveCiRefresh).toBeDefined();
      expect(resolveCiDefinitionRefresh).toBeDefined();
    });
    await act(async () => {
      resolveCiRefresh!({ runs: [{ ...ciRun, title: "Refreshed CI run" }] });
      resolveCiDefinitionRefresh!({
        definition: { ...definition.definition, workflowId: 11 },
      });
    });
    expect(await screen.findByText("Refreshed CI run")).toBeInTheDocument();
  });

  it.each([
    ["a selected account", { ghAccount: { host: "github.com", login: "octocat" } }],
    ["the account the host picks", {}],
  ])("renders the cached page on the first frame after reopening with %s", async (_, account) => {
    useAppStore.setState({ projects: [{ ...project, ...account }] });
    const { unmount } = render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    expect(await screen.findByText(run.title)).toBeInTheDocument();

    // Closing the overlay unmounts the view; the caches must outlive it.
    unmount();

    let resolveWorkflows: ((result: GhListWorkflowsResult) => void) | undefined;
    bridge.ghListWorkflows.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWorkflows = resolve;
        }),
    );

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    // Synchronous — no findBy, no awaited fetch: the sidebar and run list are
    // painted from cache while the refetch is still pending.
    expect(screen.getByRole("heading", { name: "CI" })).toBeInTheDocument();
    expect(screen.getByText(run.title)).toBeInTheDocument();
    expect(resolveWorkflows).toBeDefined();

    await act(async () => {
      resolveWorkflows!({
        workflows: [{ id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
      });
    });
    expect(screen.getByText(run.title)).toBeInTheDocument();
  });

  it("keeps the runs on screen when a refresh outlives their cache entry and fails", async () => {
    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    expect(await screen.findByText(run.title)).toBeInTheDocument();

    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
    let failRuns: ((error: Error) => void) | undefined;
    bridge.ghListWorkflowRuns.mockImplementation(
      () => new Promise((_, reject) => (failRuns = reject)),
    );
    fireEvent.click(screen.getAllByRole("button", { name: /refresh/i })[0]!);
    await waitFor(() => expect(failRuns).toBeDefined());
    expect(screen.getByText(run.title)).toBeInTheDocument();
    await act(async () => failRuns!(new Error("offline")));
    expect(screen.getByText(run.title)).toBeInTheDocument();
    now.mockRestore();
  });

  it("seeds from cache when switching to a project with another account", async () => {
    const other = { ...project, id: "project-2", name: "Other" };
    useAppStore.setState({
      projects: [{ ...project, ghAccount: { host: "github.com", login: "octocat" } }, other],
    });
    const opened = render(<GitHubActionsView projectId={other.id} onClose={() => {}} />);
    expect(await screen.findByText(run.title)).toBeInTheDocument();
    opened.rerender(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    expect(await screen.findByText(run.title)).toBeInTheDocument();

    bridge.ghListWorkflows.mockReturnValue(new Promise(() => {}));
    opened.rerender(<GitHubActionsView projectId={other.id} onClose={() => {}} />);
    expect(screen.getByRole("heading", { name: "CI" })).toBeInTheDocument();
    expect(screen.getByText(run.title)).toBeInTheDocument();
  });

  it("drops the cached seed once its TTL lapses", async () => {
    useAppStore.setState({
      projects: [{ ...project, ghAccount: { host: "github.com", login: "octocat" } }],
    });
    const { unmount } = render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    expect(await screen.findByText(run.title)).toBeInTheDocument();
    unmount();

    // Runs expire after a minute; the workflow list lasts ten.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);

    let resolveWorkflows: ((result: GhListWorkflowsResult) => void) | undefined;
    bridge.ghListWorkflows.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWorkflows = resolve;
        }),
    );

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    // Sidebar still seeds from the workflow cache, but the stale run is gone.
    expect(screen.getByRole("heading", { name: "CI" })).toBeInTheDocument();
    expect(screen.queryByText(run.title)).not.toBeInTheDocument();

    await act(async () => {
      resolveWorkflows!({
        workflows: [{ id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
      });
    });
    expect(await screen.findByText(run.title)).toBeInTheDocument();
    vi.mocked(Date.now).mockRestore();
  });

  it("re-applies the pinned default after reopening with a cached list", async () => {
    bridge.ghListWorkflows.mockResolvedValue({
      workflows: [
        { id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
        { id: 33, name: "Alpha", path: ".github/workflows/alpha.yml", state: "active" },
      ],
    });
    bridge.ghListWorkflowRuns.mockResolvedValue({ runs: [] });
    bridge.ghGetWorkflowDefinition.mockImplementation(async ({ workflowId }) => ({
      definition: { ...definition.definition, workflowId },
    }));

    const { unmount } = render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    expect(await screen.findByRole("heading", { name: "CI" })).toBeInTheDocument();
    unmount();

    // Pinned while the overlay was closed — the cache seed must not pin the
    // stale selection in place once the fresh list arrives.
    useSidebarUiStore.setState({ pinnedGitHubWorkflows: { [project.id]: [33] } });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByRole("heading", { name: "Alpha" })).toBeInTheDocument();
  });

  it("does not expand or count jobs without steps", async () => {
    bridge.ghGetWorkflowRun.mockResolvedValue({
      run: {
        ...run,
        jobs: [
          {
            id: 9002,
            name: "cleanup",
            status: "completed",
            conclusion: "skipped",
            steps: [],
          },
        ],
      },
    });

    render(<GitHubActionsView projectId={project.id} runId={run.id} onClose={() => {}} />);

    const jobName = await screen.findByText("cleanup");
    expect(jobName.closest("summary")).toBeNull();
    expect(screen.queryByText("0 of 0 steps")).not.toBeInTheDocument();
  });

  it("groups failed-run rerun choices in a split button", async () => {
    bridge.ghGetWorkflowRun.mockResolvedValue({
      run: {
        ...run,
        status: "completed",
        conclusion: "failure",
        jobs: [],
      },
    });

    render(<GitHubActionsView projectId={project.id} runId={run.id} onClose={() => {}} />);

    const heading = await screen.findByRole("heading", { name: run.title });
    const detail = heading.closest("section");
    expect(detail).not.toBeNull();
    expect(within(detail!).getByRole("button", { name: "Re-run all jobs" })).toBeInTheDocument();
    expect(
      within(detail!).queryByRole("button", { name: "Re-run failed jobs" }),
    ).not.toBeInTheDocument();

    fireEvent.click(within(detail!).getByRole("button", { name: "Run actions" }));
    expect(screen.queryByRole("menuitem", { name: "Re-run all jobs" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Re-run failed jobs" }));

    await waitFor(() =>
      expect(bridge.ghRerunWorkflowRun).toHaveBeenCalledWith({
        projectLocation: project.location,
        runId: run.id,
        failedOnly: true,
      }),
    );
  });

  it("cancels an active workflow run", async () => {
    render(<GitHubActionsView projectId={project.id} runId={run.id} onClose={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel workflow" }));

    await waitFor(() =>
      expect(bridge.ghCancelWorkflowRun).toHaveBeenCalledWith({
        projectLocation: project.location,
        runId: run.id,
      }),
    );
  });

  it("clears the previous account's data when switching projects", async () => {
    const firstAccount = { host: "github.com", login: "first" };
    const secondAccount = { host: "github.com", login: "second" };
    useAppStore.setState({
      projects: [
        { ...project, ghAccount: firstAccount },
        { ...project, id: "project-2", name: "Other", ghAccount: secondAccount },
      ],
    });
    let resolveSecondWorkflows: ((result: GhListWorkflowsResult) => void) | undefined;
    bridge.ghListWorkflows.mockImplementation(({ ghAccount }) =>
      ghAccount?.login === firstAccount.login
        ? Promise.resolve({
            workflows: [{ id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
          })
        : new Promise((resolve) => {
            resolveSecondWorkflows = resolve;
          }),
    );

    const { rerender } = render(
      <GitHubActionsView projectId={project.id} runId={run.id} onClose={() => {}} />,
    );
    expect(await screen.findByRole("heading", { name: run.title })).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Project" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Other" }));

    // The overlay host re-renders the view with the picked project.
    rerender(<GitHubActionsView projectId="project-2" runId={run.id} onClose={() => {}} />);

    expect(screen.queryByRole("heading", { name: "CI" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: run.title })).not.toBeInTheDocument();
    expect(resolveSecondWorkflows).toBeDefined();

    await act(async () => {
      resolveSecondWorkflows!({
        workflows: [
          { id: 22, name: "Deploy", path: ".github/workflows/deploy.yml", state: "active" },
        ],
      });
    });
    expect(await screen.findByRole("heading", { name: "Deploy" })).toBeInTheDocument();
  });

  it("shows the signed-in account as read-only info", async () => {
    bridge.ghListAccounts.mockResolvedValue({
      accounts: [{ host: "github.com", login: "octocat", active: true }],
    });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByText("octocat")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "GitHub account" })).not.toBeInTheDocument();
  });

  it("shows a persisted account override in the account info", async () => {
    useAppStore.setState({
      projects: [{ ...project, ghAccount: { host: "github.com", login: "signed-out" } }],
    });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByText("signed-out")).toBeInTheDocument();
    await waitFor(() =>
      expect(bridge.ghListWorkflows).toHaveBeenCalledWith({
        projectLocation: project.location,
        ghAccount: { host: "github.com", login: "signed-out" },
      }),
    );
  });

  it("does not show the previous project's account while discovery is pending", async () => {
    useAppStore.setState({
      projects: [project, { ...project, id: "project-2", name: "Other" }],
    });
    let resolveNextAccounts: ((result: GhListAccountsResult) => void) | undefined;
    bridge.ghListAccounts
      .mockReset()
      .mockResolvedValueOnce({
        accounts: [{ host: "github.com", login: "first", active: true }],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNextAccounts = resolve;
          }),
      );
    bridge.ghListWorkflows.mockResolvedValue({ workflows: [] });

    const { rerender } = render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    expect(await screen.findByText("first")).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Project" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Other" }));
    rerender(<GitHubActionsView projectId="project-2" onClose={() => {}} />);

    expect(screen.queryByText("first")).not.toBeInTheDocument();
    expect(resolveNextAccounts).toBeDefined();
    await act(async () => {
      resolveNextAccounts!({ accounts: [] });
    });
  });

  it("shows the host when the same login is signed in on several hosts", async () => {
    useAppStore.setState({
      projects: [{ ...project, ghAccount: { host: "ghe.example.com", login: "octocat" } }],
    });
    bridge.ghListAccounts.mockResolvedValue({
      accounts: [
        { host: "github.com", login: "octocat", active: true },
        { host: "ghe.example.com", login: "octocat", active: false },
      ],
    });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    const login = await screen.findByText("octocat");
    await waitFor(() => expect(login.parentElement).toHaveTextContent("ghe.example.com"));
  });

  it("scopes Actions calls to the account configured for the project", async () => {
    const projectAccount = { host: "github.com", login: "ym-svecherenko" };
    useAppStore.setState({ projects: [{ ...project, ghAccount: projectAccount }] });
    bridge.ghListWorkflows.mockImplementation(({ ghAccount }) =>
      ghAccount?.login === projectAccount.login
        ? Promise.resolve({
            workflows: [{ id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
          })
        : Promise.reject(new Error("unexpected account")),
    );

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByRole("heading", { name: "CI" })).toBeInTheDocument();
    expect(bridge.ghListWorkflows).toHaveBeenCalledWith({
      projectLocation: project.location,
      ghAccount: projectAccount,
    });
  });

  it("shows a friendly empty state when the repository has no workflows", async () => {
    bridge.ghListWorkflows.mockResolvedValue({ workflows: [] });
    bridge.ghListWorkflowRuns.mockResolvedValue({ runs: [] });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByText("No active workflows in this repository.")).toBeInTheDocument();
    expect(
      screen.getByText("Workflows added under .github/workflows will appear here."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Select a workflow to see its runs.")).not.toBeInTheDocument();
  });

  it("searches workflows in the sidebar and groups pinned workflows separately", async () => {
    bridge.ghListWorkflows.mockResolvedValue({
      workflows: [
        { id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
        {
          id: 22,
          name: "Release nightly",
          path: ".github/workflows/release-nightly.yml",
          state: "active",
        },
        {
          id: 33,
          name: "Deploy Website",
          path: ".github/workflows/deploy-website.yml",
          state: "active",
        },
      ],
    });
    useSidebarUiStore.setState({ pinnedGitHubWorkflows: { [project.id]: [22] } });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByText("Pinned")).toBeInTheDocument();
    expect(screen.getByText("All workflows")).toBeInTheDocument();
    // Standard `.github/workflows/` prefix is stripped in sidebar rows.
    expect(screen.getByText("release-nightly.yml")).toBeInTheDocument();

    const searchInput = screen.getByRole("textbox", { name: "Search workflows" });
    fireEvent.change(searchInput, { target: { value: "deploy" } });

    expect(screen.getByText("Deploy Website")).toBeInTheDocument();
    expect(screen.queryByText("CI")).not.toBeInTheDocument();
    expect(screen.queryByText("Pinned")).not.toBeInTheDocument();
  });

  it("filters workflow runs by status, search query, and lets clicking anywhere on a row open details", async () => {
    const failedRun: GitHubActionsRun = {
      ...run,
      id: 602,
      number: 8,
      title: "Fix flaky parser test",
      headBranch: "fix/parser",
      headSha: "deadbeef1234",
      status: "completed",
      conclusion: "failure",
    };
    const passedRun: GitHubActionsRun = {
      ...run,
      id: 603,
      number: 9,
      title: "Release nightly build",
      headBranch: "master",
      headSha: "cafebabe5678",
      status: "completed",
      conclusion: "success",
    };
    bridge.ghListWorkflowRuns.mockResolvedValue({ runs: [passedRun, failedRun] });
    bridge.ghGetWorkflowRun.mockResolvedValue({
      run: {
        ...failedRun,
        jobs: [
          {
            id: 1,
            name: "Lint",
            status: "completed",
            conclusion: "success",
            steps: [{ number: 1, name: "Run lint", status: "completed", conclusion: "success" }],
          },
          {
            id: 2,
            name: "Unit tests",
            status: "completed",
            conclusion: "failure",
            steps: [{ number: 1, name: "Run tests", status: "completed", conclusion: "failure" }],
          },
        ],
      },
    });

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);

    expect(await screen.findByText("Release nightly build")).toBeInTheDocument();
    expect(screen.getByText("Fix flaky parser test")).toBeInTheDocument();

    // Filter to failed runs using status tab
    fireEvent.click(screen.getByRole("tab", { name: /Failed/ }));
    expect(screen.getByText("Fix flaky parser test")).toBeInTheDocument();
    expect(screen.queryByText("Release nightly build")).not.toBeInTheDocument();

    // Click the branch metadata inside the row (not just the link) to open run detail
    fireEvent.click(screen.getByText("fix/parser"));
    expect(await screen.findByText("Unit tests")).toBeInTheDocument();
    expect(screen.getByText("Lint")).toBeInTheDocument();

    // Failed-only toggle in run detail isolates the failing job
    fireEvent.click(screen.getByRole("button", { name: "Failed only" }));
    expect(screen.getByText("Unit tests")).toBeInTheDocument();
    expect(screen.queryByText("Lint")).not.toBeInTheDocument();
  });

  it("caches completed run details across selections and re-fetches on explicit refresh", async () => {
    const completedRunA: GitHubActionsRun = {
      ...run,
      id: 701,
      number: 10,
      title: "Completed run A",
      status: "completed",
      conclusion: "success",
    };
    const completedRunB: GitHubActionsRun = {
      ...run,
      id: 702,
      number: 11,
      title: "Completed run B",
      status: "completed",
      conclusion: "success",
    };
    bridge.ghListWorkflowRuns.mockResolvedValue({ runs: [completedRunA, completedRunB] });
    bridge.ghGetWorkflowRun.mockImplementation(async ({ runId }) => ({
      run: {
        ...(runId === 701 ? completedRunA : completedRunB),
        jobs: [
          {
            id: runId * 10,
            name: runId === 701 ? "Job A" : "Job B",
            status: "completed",
            conclusion: "success",
            steps: [],
          },
        ],
      },
    }));

    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Completed run A" }));
    expect(await screen.findByText("Job A")).toBeInTheDocument();
    expect(bridge.ghGetWorkflowRun).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("link", { name: "Completed run B" }));
    expect(await screen.findByText("Job B")).toBeInTheDocument();
    expect(bridge.ghGetWorkflowRun).toHaveBeenCalledTimes(2);

    // Returning to completed run A paints immediately from cache with no extra fetch
    fireEvent.click(screen.getByRole("link", { name: "Completed run A" }));
    expect(screen.getByText("Job A")).toBeInTheDocument();
    expect(bridge.ghGetWorkflowRun).toHaveBeenCalledTimes(2);

    // Explicit refresh invalidates cache and fetches fresh details
    fireEvent.click(screen.getByRole("button", { name: "Refresh run" }));
    await waitFor(() => expect(bridge.ghGetWorkflowRun).toHaveBeenCalledTimes(3));
  });

  it("expands and collapses all jobs without blocking individual disclosure toggles", async () => {
    bridge.ghGetWorkflowRun.mockResolvedValue({
      run: {
        ...run,
        status: "completed",
        conclusion: "success",
        jobs: [
          {
            id: 1,
            name: "Build",
            status: "completed",
            conclusion: "success",
            steps: [{ number: 1, name: "Compile", status: "completed", conclusion: "success" }],
          },
          {
            id: 2,
            name: "Test",
            status: "completed",
            conclusion: "success",
            steps: [{ number: 1, name: "Vitest", status: "completed", conclusion: "success" }],
          },
        ],
      },
    });

    render(<GitHubActionsView projectId={project.id} runId={run.id} onClose={() => {}} />);
    const buildDetails = (await screen.findByText("Build")).closest("details")!;
    const testDetails = screen.getByText("Test").closest("details")!;
    expect(buildDetails.open).toBe(false);
    expect(testDetails.open).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    expect(buildDetails.open).toBe(true);
    expect(testDetails.open).toBe(true);

    // Collapsing a single job manually still works natively after Expand all.
    fireEvent.click(screen.getByText("Build"));
    expect(buildDetails.open).toBe(false);
    expect(testDetails.open).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(buildDetails.open).toBe(false);
    expect(testDetails.open).toBe(false);
  });

  it("revalidates cached completed run details on deep-link and when the run list changes", async () => {
    const failedV1: GitHubActionsRun = {
      ...run,
      id: 801,
      number: 20,
      attempt: 1,
      title: "Flaky build",
      status: "completed",
      conclusion: "failure",
      updatedAt: "2026-12-25T10:05:00.000Z",
    };
    const succeededV2: GitHubActionsRun = {
      ...failedV1,
      attempt: 2,
      conclusion: "success",
      updatedAt: "2026-12-25T10:12:00.000Z",
    };
    bridge.ghListWorkflowRuns.mockResolvedValueOnce({ runs: [failedV1] });
    bridge.ghGetWorkflowRun.mockResolvedValueOnce({
      run: {
        ...failedV1,
        jobs: [
          {
            id: 1,
            name: "Old failed job",
            status: "completed",
            conclusion: "failure",
            steps: [],
          },
        ],
      },
    });

    const { unmount } = render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Flaky build" }));
    expect(await screen.findByText("Old failed job")).toBeInTheDocument();
    expect(bridge.ghGetWorkflowRun).toHaveBeenCalledTimes(1);

    // Refreshing runs while the completed detail is open detects the new attempt
    // and revalidates the open detail automatically.
    bridge.ghListWorkflowRuns.mockResolvedValueOnce({ runs: [succeededV2] });
    bridge.ghGetWorkflowRun.mockResolvedValueOnce({
      run: {
        ...succeededV2,
        jobs: [
          {
            id: 2,
            name: "Re-run passed job",
            status: "completed",
            conclusion: "success",
            steps: [],
          },
        ],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh workflow runs" }));
    expect(await screen.findByText("Re-run passed job")).toBeInTheDocument();
    expect(bridge.ghGetWorkflowRun).toHaveBeenCalledTimes(2);

    // Deep-linking to the cached completed run after the 1-minute runs cache
    // expires still paints the 10-minute cached detail immediately and revalidates.
    unmount();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
    try {
      bridge.ghListWorkflowRuns.mockReturnValue(new Promise(() => {}));
      bridge.ghGetWorkflowRun.mockResolvedValueOnce({
        run: {
          ...succeededV2,
          jobs: [
            {
              id: 3,
              name: "Deep-link fresh job",
              status: "completed",
              conclusion: "success",
              steps: [],
            },
          ],
        },
      });
      render(<GitHubActionsView projectId={project.id} runId={failedV1.id} onClose={() => {}} />);
      // Cached job paints immediately before the revalidation resolves.
      expect(screen.getByText("Re-run passed job")).toBeInTheDocument();
      expect(await screen.findByText("Deep-link fresh job")).toBeInTheDocument();
      expect(bridge.ghGetWorkflowRun).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("coalesces overlapping in-flight workflow fetches across unmount and remount", async () => {
    let resolveWorkflows: ((result: GhListWorkflowsResult) => void) | undefined;
    bridge.ghListWorkflows.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWorkflows = resolve;
        }),
    );

    const { unmount } = render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    await waitFor(() => expect(bridge.ghListWorkflows).toHaveBeenCalledTimes(1));

    // Closing and immediately reopening while the initial fetch is pending reuses
    // the in-flight request instead of spawning a second gh subprocess.
    unmount();
    render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
    expect(bridge.ghListWorkflows).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveWorkflows!({
        workflows: [{ id: 11, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
      });
    });
    expect(await screen.findByRole("heading", { name: "CI" })).toBeInTheDocument();
  });

  it("pauses active-run polling while hidden and refreshes immediately when visible", async () => {
    vi.useFakeTimers();
    let hidden = false;
    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    try {
      render(<GitHubActionsView projectId={project.id} onClose={() => {}} />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const initialCalls = bridge.ghListWorkflowRuns.mock.calls.length;
      expect(initialCalls).toBeGreaterThanOrEqual(1);

      hidden = true;
      await act(async () => {
        vi.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(bridge.ghListWorkflowRuns).toHaveBeenCalledTimes(initialCalls);

      hidden = false;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(bridge.ghListWorkflowRuns).toHaveBeenCalledTimes(initialCalls + 1);
    } finally {
      hiddenSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
