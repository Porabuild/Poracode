import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, Project, Thread } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useProjectGroupStore } from "@/renderer/state/projectGroups/projectGroupStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useWorkspaceStore } from "@/renderer/state/workspaceStore";
import { useThreadTransferStore } from "@/renderer/state/threadTransferStore";
import { MoveThreadDialog } from "./MoveThreadDialog";

const transfer = vi.hoisted(() => ({
  preview: vi.fn<(thread: unknown, target: unknown, projectId: string) => Promise<unknown>>(),
  move: vi.fn<(input: unknown) => Promise<unknown>>(),
}));
const layout = vi.hoisted(() => ({ compact: false }));
const hosts = vi.hoisted(() => ({
  resolve: undefined as
    | ((entity: { id: string; remoteServerId?: string; remoteId?: string }) => unknown)
    | undefined,
}));

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => layout.compact,
}));
vi.mock("@/renderer/actions/threadTransferActions", async (original) => ({
  ...(await original<typeof import("@/renderer/actions/threadTransferActions")>()),
  loadThreadTransferPreview: transfer.preview,
  moveThreadToHost: transfer.move,
}));
vi.mock("@/renderer/state/entityHost", async (original) => ({
  ...(await original<typeof import("@/renderer/state/entityHost")>()),
  entityHost: (entity: { id: string; remoteServerId?: string; remoteId?: string }) =>
    hosts.resolve?.(entity) ??
    (entity.remoteServerId
      ? {
          kind: "paired",
          connectionKey: entity.remoteServerId,
          hostId: entity.remoteId ?? entity.id,
          isConnected: () => true,
        }
      : { kind: "managed", connectionKey: undefined, hostId: entity.id, isConnected: () => true }),
}));
vi.mock("@heroui/react", async (original) => ({
  ...(await original<typeof import("@heroui/react")>()),
  toast: {
    success: vi.fn<(message: string) => void>(),
    danger: vi.fn<(message: string) => void>(),
  },
}));

const thread = {
  id: "thread-1",
  projectId: "project-1",
  title: "Picker",
  agentKind: "codex",
  config: { model: "gpt-5" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: false,
  archived: false,
  done: false,
  starred: false,
  presentationMode: "gui",
  createdAt: "2026-11-01T10:00:00Z",
  updatedAt: "2026-11-01T10:00:00Z",
} as Thread;

const stamp = "2026-11-01T10:00:00.000Z";

interface MoveAgent {
  kind: string;
  config: Record<string, unknown>;
}

function projectRow(id: string, name: string, remoteServerId?: string, remoteId?: string): Project {
  return {
    id,
    name,
    ...(remoteServerId ? { remoteServerId, remoteId } : {}),
    location: {
      kind: "posix",
      path: `/${id}`,
      ...(remoteServerId ? { remoteServerId } : {}),
    },
    createdAt: stamp,
  } as Project;
}

// The logical project "App": the local row the thread lives on plus one row
// per paired machine it is registered on. Grouping is by name here, exactly
// like the real three-machine fixture.
const LOCAL = projectRow("project-1", "App");
const MAC = projectRow("remote:mac:project:app", "App", "mac", "host-app-mac");
const MINI = projectRow("remote:mini:project:app", "App", "mini", "host-app-mini");
const STUDIO = projectRow("remote:studio:project:app", "App", "studio", "host-app-studio");
const ENV = projectRow("remote:env-1:project:app", "App", "env-1", "host-app-env");

function agent(
  kind: string,
  label: string,
  extraCapabilities: Record<string, unknown> = {},
): AgentStatus {
  return {
    kind,
    label,
    installed: true,
    authState: "authenticated",
    capabilities: {
      models: [{ id: `${kind}-model`, label: `${kind} model` }],
      efforts: [],
      modelEfforts: {},
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["gui"],
      ...extraCapabilities,
    },
  } as unknown as AgentStatus;
}

const CODEX = agent("codex", "Codex");
const CLAUDE = agent("claude", "Claude");
// Reads its MCP servers from its own settings and cannot route them across agents.
const NO_CREW_LEAD = agent("gemini", "Gemini", {
  mcpConfigSource: "agentSettings",
  crossagentMcpRouting: "none",
});

function preview(options?: {
  blocker?: string;
  project?: { projectId: string; name: string; matched: boolean; git: boolean } | null;
  agents?: AgentStatus[];
  /** Every status the target reports; defaults to its ready chat agents. */
  rosterAgents?: AgentStatus[] | null;
  sourceAgentReady?: boolean;
  targetCarriesCrew?: boolean;
}) {
  return {
    source: {
      threadId: "thread-1",
      title: "Picker",
      agentKind: "codex",
      presentationMode: "gui",
      ...(options?.blocker ? { blocker: options.blocker } : {}),
      git: { branch: "feature", changedFiles: 2, repoIdentities: [] },
    },
    project:
      options?.project === null
        ? undefined
        : (options?.project ?? {
            projectId: "host-app-mac",
            name: "App",
            matched: true,
            git: true,
          }),
    agents: options?.agents ?? [CODEX, CLAUDE],
    rosterAgents:
      options?.rosterAgents === null
        ? undefined
        : (options?.rosterAgents ?? options?.agents ?? [CODEX, CLAUDE]),
    sourceAgentReady: options?.sourceAgentReady ?? true,
    targetCarriesCrew: options?.targetCarriesCrew ?? true,
  };
}

const CREW = {
  version: 2 as const,
  crewId: "saved-crew",
  name: "Review crew",
  policy: "crew-first" as const,
  roles: [
    {
      id: "reviewer",
      label: "Reviewer",
      selection: { agentKind: "claude", model: "claude-model" },
    },
  ],
};

/** The orange warning lines the dialog shows. */
function warnings(): string[] {
  return Array.from(document.querySelectorAll("p.text-warning")).map(
    (element) => element.textContent ?? "",
  );
}

/** The agent the first move was sent with. */
function movedAgent(): MoveAgent {
  const call = transfer.move.mock.calls[0];
  if (!call) throw new Error("expected a move");
  return (call[0] as { agent: MoveAgent }).agent;
}

function movedOutcome() {
  return {
    thread: { ...thread, id: "moved" },
    targetLabel: "MacBook",
    branch: "feature",
    branchRenamed: false,
    continueFailed: false,
  };
}

function runtime(status: "online" | "offline", key: string) {
  return { [key]: { status, projects: [] as never[], threads: [] as never[] } };
}

describe("MoveThreadDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    layout.compact = false;
    useAppStore.setState({ threads: [thread], projects: [LOCAL, MAC, MINI] });
    useRemoteServersStore.setState({
      servers: [
        { desktopId: "mac", label: "MacBook" },
        { desktopId: "mini", label: "Mac mini" },
      ],
      runtime: { ...runtime("online", "mac"), ...runtime("online", "mini") },
    } as never);
    useGitStore.setState({ statuses: {} });
    useProjectGroupStore.setState({ manualGroups: {}, lastUsedAt: {} });
    useSharedSettings.setState({ workspaces: [], providerConfigs: {} });
    useWorkspaceStore.setState({ activeWorkspaceId: null, lastProjectIdByWorkspace: {} });
    hosts.resolve = (entity) =>
      entity.remoteServerId
        ? {
            kind: "paired",
            connectionKey: entity.remoteServerId,
            hostId: entity.remoteId ?? entity.id,
            isConnected: () =>
              useRemoteServersStore.getState().runtime[entity.remoteServerId!]?.status === "online",
          }
        : { kind: "managed", connectionKey: undefined, hostId: entity.id, isConnected: () => true };
    useThreadTransferStore.getState().request("thread-1");
  });

  it("defaults to the first online other-host member and moves with its host project id", async () => {
    transfer.preview.mockResolvedValue(preview());
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    // The draft composer's worktree row, read-only.
    expect(await screen.findByText("Worktree + changes")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Branch" }).textContent).toBe("feature");
    // The environment row sits above the composer: project label + machine menu.
    expect(screen.getByRole("button", { name: "Machine: MacBook" })).toBeTruthy();
    expect(screen.getByText("App")).toBeTruthy();
    await waitFor(() =>
      expect(transfer.preview).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ key: "mac" }),
        "host-app-mac",
      ),
    );
    // The composer is always shown, seeded on the source agent, with no section labels.
    const input = await screen.findByPlaceholderText("Tell Codex what to do next (optional)");
    expect(screen.getByRole("button", { name: "Select model" })).toBeTruthy();
    expect(screen.queryByText("Machine")).toBeNull();
    expect(screen.queryByText("Agent")).toBeNull();
    fireEvent.change(input, { target: { value: "carry on" } });
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(transfer.move).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "host-app-mac",
          continuePrompt: "carry on",
          agent: expect.objectContaining({ kind: "codex" }),
          target: expect.objectContaining({ key: "mac" }),
        }),
      ),
    );
    await waitFor(() => expect(useThreadTransferStore.getState().sourceThreadId).toBeNull());
  });

  it("reloads the preview when the two-candidate toggle switches machines", async () => {
    transfer.preview.mockResolvedValue(preview());
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    // The draft composer's worktree row, read-only.
    expect(await screen.findByText("Worktree + changes")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Branch" }).textContent).toBe("feature");
    // Two candidates make the environment control a direct toggle: one press
    // switches to the only other machine, with no menu in between.
    fireEvent.click(screen.getByRole("button", { name: "Machine: MacBook" }));
    await waitFor(() =>
      expect(transfer.preview).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ key: "mini" }),
        "host-app-mini",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(transfer.move).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "host-app-mini",
          target: expect.objectContaining({ key: "mini" }),
        }),
      ),
    );
  });

  it("lists only move candidates in the environment menu", async () => {
    useAppStore.setState({ projects: [LOCAL, MAC, MINI, STUDIO] });
    useRemoteServersStore.setState({
      servers: [
        { desktopId: "mac", label: "MacBook" },
        { desktopId: "mini", label: "Mac mini" },
        { desktopId: "studio", label: "Studio" },
      ],
      runtime: {
        ...runtime("online", "mac"),
        ...runtime("online", "mini"),
        ...runtime("online", "studio"),
      },
    } as never);
    transfer.preview.mockResolvedValue(preview());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Machine: MacBook" }));
    const menu = await screen.findByRole("menu");
    // The source machine is filtered out, not shown disabled.
    expect(within(menu).queryByRole("menuitemradio", { name: /Local/ })).toBeNull();
    expect(within(menu).getByRole("menuitemradio", { name: /MacBook/ })).toBeTruthy();
    expect(within(menu).getByRole("menuitemradio", { name: /Mac mini/ })).toBeTruthy();
    expect(within(menu).getByRole("menuitemradio", { name: /Studio/ })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /Studio/ }));
    await waitFor(() =>
      expect(transfer.preview).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ key: "studio" }),
        "host-app-studio",
      ),
    );
  });

  it("shows a single destination as a static machine label", async () => {
    useAppStore.setState({ projects: [LOCAL, MAC] });
    useRemoteServersStore.setState({
      servers: [{ desktopId: "mac", label: "MacBook" }],
      runtime: runtime("online", "mac"),
    } as never);
    transfer.preview.mockResolvedValue(preview());
    const { baseElement } = render(<MoveThreadDialog sourceThreadId="thread-1" />);
    await screen.findByText("Worktree + changes");
    // One candidate renders the environment menu's single-machine label —
    // same foreground treatment as the project label, never a disabled control.
    const label = baseElement.querySelector("[data-project-environment]");
    expect(label?.textContent).toContain("MacBook");
    expect(label?.className).toContain("poracode-project-control");
    expect(screen.queryByRole("button", { name: /Machine:/ })).toBeNull();
  });

  it("shows the not-set-up message and disables Move when no other environment exists", async () => {
    useAppStore.setState({ projects: [LOCAL] });
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(
      await screen.findByText(
        /isn't set up on another machine yet\. Add it there to move this thread\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Machine:/ })).toBeNull();
    expect(screen.queryByPlaceholderText(/what to do next/)).toBeNull();
    expect(transfer.preview).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Move" }).hasAttribute("disabled")).toBe(true);
  });

  it("warns and disables Move when the project is gone from the target", async () => {
    transfer.preview.mockResolvedValue(preview({ project: null }));
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(await screen.findByText("That project is no longer on MacBook.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move" }).hasAttribute("disabled")).toBe(true);
  });

  it("warns and disables Move when the target project is not a Git repository", async () => {
    transfer.preview.mockResolvedValue(
      preview({
        project: { projectId: "host-app-mac", name: "App", matched: true, git: false },
      }),
    );
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(
      await screen.findByText(
        "App on MacBook isn't a Git repository, so its code can't move there.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move" }).hasAttribute("disabled")).toBe(true);
  });

  it("offers to stop a working agent and resume it on the target", async () => {
    transfer.preview.mockResolvedValue(preview());
    useAppStore.setState({ threads: [{ ...thread, status: "working" }] });
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(
      await screen.findByText(
        "The agent is working. Moving stops it here and resumes the work on MacBook.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop and move" }));
    await waitFor(() =>
      expect(transfer.move).toHaveBeenCalledWith(expect.objectContaining({ stopFirst: true })),
    );
  });

  it("warns and opens on the first ready agent when the thread's agent is missing", async () => {
    transfer.preview.mockResolvedValue(preview({ agents: [CLAUDE], sourceAgentReady: false }));
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(
      await screen.findByText(
        "codex isn't set up on MacBook. Pick the agent that continues there.",
      ),
    ).toBeTruthy();
    expect(await screen.findByPlaceholderText(/what to do next/)).toBeTruthy();
    expect(warnings()).toEqual([
      "codex isn't set up on MacBook. Pick the agent that continues there.",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(transfer.move).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: expect.objectContaining({ kind: "claude", config: expect.anything() }),
        }),
      ),
    );
  });

  it("prompts a working agent's composer with the resume placeholder", async () => {
    transfer.preview.mockResolvedValue(preview());
    useAppStore.setState({ threads: [{ ...thread, status: "working" }] });
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(await screen.findByPlaceholderText("Continue where you left off")).toBeTruthy();
  });

  it("carries the thread's crew by default and shows its name on the agent selector", async () => {
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew: CREW } }] });
    transfer.preview.mockResolvedValue(preview({ targetCarriesCrew: true }));
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const picker = await screen.findByRole("button", { name: "Select model" });
    expect(picker.textContent).toContain("Review crew");
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    expect(movedAgent()).toMatchObject({ kind: "codex", config: { crew: CREW } });
  });

  it("leaves the crew behind when the agent selection changes", async () => {
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew: CREW } }] });
    transfer.preview.mockResolvedValue(preview());
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const picker = await screen.findByRole("button", { name: "Select model" });
    expect(picker.textContent).toContain("Review crew");
    fireEvent.click(picker);
    fireEvent.click(await screen.findByText("claude model"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Select model" }).textContent).not.toContain(
        "Review crew",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    const moved = movedAgent();
    expect(moved.kind).toBe("claude");
    expect(moved.config).not.toHaveProperty("crew");
  });

  it("keeps the crew when the source agent is missing and the replacement lead can lead one", async () => {
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew: CREW } }] });
    transfer.preview.mockResolvedValue(preview({ agents: [CLAUDE], sourceAgentReady: false }));
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const picker = await screen.findByRole("button", { name: "Select model" });
    expect(picker.textContent).toContain("Review crew");
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    expect(movedAgent()).toMatchObject({ kind: "claude", config: { crew: CREW } });
  });

  it("drops the crew when the replacement lead cannot lead a crew", async () => {
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew: CREW } }] });
    transfer.preview.mockResolvedValue(
      preview({ agents: [NO_CREW_LEAD], sourceAgentReady: false }),
    );
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const picker = await screen.findByRole("button", { name: "Select model" });
    expect(picker.textContent).not.toContain("Review crew");
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    const moved = movedAgent();
    expect(moved.kind).toBe("gemini");
    expect(moved.config).not.toHaveProperty("crew");
  });

  it("neither shows nor sends the crew for a target that does not carry crews", async () => {
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew: CREW } }] });
    transfer.preview.mockResolvedValue(preview({ targetCarriesCrew: false }));
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const picker = await screen.findByRole("button", { name: "Select model" });
    expect(picker.textContent).not.toContain("Review crew");
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    const moved = movedAgent();
    expect(moved.kind).toBe("codex");
    expect(moved.config).not.toHaveProperty("crew");
  });

  it("warns about crew roles that cannot run on the target and still moves", async () => {
    const crew = {
      ...CREW,
      roles: [
        ...CREW.roles,
        {
          id: "helper",
          label: "Helper",
          selection: { agentKind: "gemini", model: "gemini-model" },
          fallbacks: [{ agentKind: "gemini", model: "other-model" }],
        },
      ],
    };
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew } }] });
    transfer.preview.mockResolvedValue(preview());
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(await screen.findByText("Not set up on MacBook: Helper.")).toBeTruthy();
    expect(warnings()).toEqual(["Not set up on MacBook: Helper."]);
    expect(screen.queryByText(/Not available on/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    expect(movedAgent()).toMatchObject({ kind: "codex", config: { crew } });
  });

  describe("unavailable crew role names", () => {
    const unavailableRole = (label: string) => ({
      id: label.toLowerCase(),
      label,
      selection: { agentKind: "gemini", model: "gemini-model" },
    });
    const crewOf = (labels: string[]) => ({
      ...CREW,
      roles: [...CREW.roles, ...labels.map(unavailableRole)],
    });

    it("names three unavailable roles in full without a count", async () => {
      const crew = crewOf(["Builder", "Scout", "Tester"]);
      useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew } }] });
      transfer.preview.mockResolvedValue(preview());
      render(<MoveThreadDialog sourceThreadId="thread-1" />);
      const message = "Not set up on MacBook: Builder, Scout, Tester.";
      expect(await screen.findByText(message)).toBeTruthy();
      expect(warnings()).toEqual([message]);
    });

    it("names the first three and counts the rest when more roles are unavailable", async () => {
      const crew = crewOf(["Builder", "Scout", "Tester", "Writer", "Planner"]);
      useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew } }] });
      transfer.preview.mockResolvedValue(preview());
      transfer.move.mockResolvedValue(movedOutcome());
      render(<MoveThreadDialog sourceThreadId="thread-1" />);
      const message = "Not set up on MacBook: Builder, Scout, Tester, 2 more.";
      expect(await screen.findByText(message)).toBeTruthy();
      expect(warnings()).toEqual([message]);
      expect(screen.queryByText(/Writer/)).toBeNull();
      expect(screen.queryByText(/Planner/)).toBeNull();
      // The roles stay in the carried crew; only the warning is shortened.
      fireEvent.click(screen.getByRole("button", { name: "Move" }));
      await waitFor(() => expect(transfer.move).toHaveBeenCalled());
      expect(movedAgent()).toMatchObject({ kind: "codex", config: { crew } });
    });
  });

  it("names the missing lead and crew roles in one warning at the top", async () => {
    const crew = {
      ...CREW,
      roles: [
        ...CREW.roles,
        {
          id: "helper",
          label: "Helper",
          selection: { agentKind: "gemini", model: "gemini-model" },
        },
        {
          id: "scout",
          label: "Scout",
          selection: { agentKind: "gemini", model: "gemini-model" },
        },
      ],
    };
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew } }] });
    transfer.preview.mockResolvedValue(preview({ agents: [CLAUDE], sourceAgentReady: false }));
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const message =
      "Not set up on MacBook: codex, Helper, Scout. Pick the agent that continues there.";
    const warning = await screen.findByText(message);
    expect(warnings()).toEqual([message]);
    // The one warning sits above the composer, in the top slot.
    const composer = await screen.findByPlaceholderText(/what to do next/);
    expect(
      warning.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByText(/Not available on/)).toBeNull();
    expect(screen.queryByText(/isn't set up on MacBook/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    expect(movedAgent()).toMatchObject({ kind: "claude", config: { crew } });
  });

  it("does not warn about a helper on a provider the target has installed but not as a chat agent", async () => {
    const crew = {
      ...CREW,
      roles: [
        ...CREW.roles,
        {
          id: "helper",
          label: "Helper",
          selection: { agentKind: "gemini", model: "gemini-model" },
        },
      ],
    };
    const oneShot = agent("gemini", "Gemini", {
      presentationMode: "terminal",
      presentationModes: ["terminal"],
    });
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew } }] });
    transfer.preview.mockResolvedValue(preview({ rosterAgents: [CODEX, CLAUDE, oneShot] }));
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const picker = await screen.findByRole("button", { name: "Select model" });
    expect(picker.textContent).toContain("Review crew");
    expect(warnings()).toEqual([]);
  });

  it("shows no availability warning when the target roster could not be read", async () => {
    const crew = {
      ...CREW,
      roles: [
        {
          id: "helper",
          label: "Helper",
          selection: { agentKind: "gemini", model: "gemini-model" },
        },
      ],
    };
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew } }] });
    transfer.preview.mockResolvedValue(preview({ rosterAgents: null }));
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    await screen.findByRole("button", { name: "Select model" });
    expect(warnings()).toEqual([]);
  });

  it("shows no availability warning when every crew role can run on the target", async () => {
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew: CREW } }] });
    transfer.preview.mockResolvedValue(preview());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const picker = await screen.findByRole("button", { name: "Select model" });
    expect(picker.textContent).toContain("Review crew");
    expect(warnings()).toEqual([]);
  });

  it("drops the availability warning once the agent selection leaves the crew behind", async () => {
    const crew = {
      ...CREW,
      roles: [
        {
          id: "helper",
          label: "Helper",
          selection: { agentKind: "gemini", model: "gemini-model" },
        },
      ],
    };
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew } }] });
    transfer.preview.mockResolvedValue(preview());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(await screen.findByText("Not set up on MacBook: Helper.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Select model" }));
    fireEvent.click(await screen.findByText("claude model"));
    await waitFor(() => expect(warnings()).toEqual([]));
  });

  it("shows no availability warning for a target that does not carry crews", async () => {
    const crew = {
      ...CREW,
      roles: [
        {
          id: "helper",
          label: "Helper",
          selection: { agentKind: "gemini", model: "gemini-model" },
        },
      ],
    };
    useAppStore.setState({ threads: [{ ...thread, config: { model: "gpt-5", crew } }] });
    transfer.preview.mockResolvedValue(preview({ targetCarriesCrew: false }));
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    await screen.findByRole("button", { name: "Select model" });
    expect(warnings()).toEqual([]);
  });

  describe("layout", () => {
    function footerButtons() {
      return [
        screen.getByRole("button", { name: "Cancel" }),
        screen.getByRole("button", { name: "Move" }),
      ];
    }

    it("fills the compact body with the composer and shares the footer row equally", async () => {
      layout.compact = true;
      transfer.preview.mockResolvedValue(preview());
      render(<MoveThreadDialog sourceThreadId="thread-1" />);
      await screen.findByPlaceholderText(/what to do next/);
      const composer = document.querySelector("[data-poracode-composer]");
      expect(composer?.hasAttribute("data-fill-height")).toBe(true);
      expect(composer?.className).toContain("flex-1");
      expect(composer?.className).toContain("min-h-0");
      expect(document.querySelector(".modal__body")?.className).toContain("flex-1");
      expect(document.querySelector(".modal__body")?.className).toContain("min-h-0");
      for (const button of footerButtons()) expect(button.className).toContain("flex-1");
      // The machine row stays above the composer and the branch row below it.
      const worktree = document.querySelector("[data-move-worktree-row]");
      expect(composer?.compareDocumentPosition(worktree as Node)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    });

    it("keeps the desktop dialog at its natural height with content-sized footer buttons", async () => {
      transfer.preview.mockResolvedValue(preview());
      render(<MoveThreadDialog sourceThreadId="thread-1" />);
      await screen.findByPlaceholderText(/what to do next/);
      const composer = document.querySelector("[data-poracode-composer]");
      expect(composer).not.toBeNull();
      expect(composer?.hasAttribute("data-fill-height")).toBe(false);
      expect(composer?.hasAttribute("class")).toBe(false);
      expect(document.querySelector(".modal__body")?.className).not.toContain("flex-1");
      for (const button of footerButtons()) expect(button.className).not.toContain("flex-1");
    });
  });

  it("sends no crew for a thread without one", async () => {
    transfer.preview.mockResolvedValue(preview());
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    expect(movedAgent().config).not.toHaveProperty("crew");
  });

  it("never gains a crew from a saved provider config on a replacement lead", async () => {
    // An older app version could save a crew inside a provider config.
    useSharedSettings.setState({
      providerConfigs: { claude: { model: "claude-model", crew: CREW } },
    });
    transfer.preview.mockResolvedValue(preview({ agents: [CLAUDE], sourceAgentReady: false }));
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    const picker = await screen.findByRole("button", { name: "Select model" });
    expect(picker.textContent).not.toContain("Review crew");
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    const moved = movedAgent();
    expect(moved.kind).toBe("claude");
    expect(moved.config).not.toHaveProperty("crew");
  });

  it("never gains a crew from a saved provider config when the agent selection changes", async () => {
    useSharedSettings.setState({
      providerConfigs: { claude: { model: "claude-model", crew: CREW } },
    });
    transfer.preview.mockResolvedValue(preview());
    transfer.move.mockResolvedValue(movedOutcome());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Select model" }));
    fireEvent.click(await screen.findByText("claude model"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Select model" }).textContent).toContain(
        "claude model",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(transfer.move).toHaveBeenCalled());
    const moved = movedAgent();
    expect(moved.kind).toBe("claude");
    expect(moved.config).not.toHaveProperty("crew");
  });

  it("hides the composer and disables Move when no chat agent is ready", async () => {
    transfer.preview.mockResolvedValue(preview({ agents: [], sourceAgentReady: false }));
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(
      await screen.findByText(
        "codex isn't set up on MacBook, and no other chat agent is ready there. Set one up there first.",
      ),
    ).toBeTruthy();
    expect(screen.queryByPlaceholderText(/what to do next/)).toBeNull();
    expect(screen.getByRole("button", { name: "Move" }).hasAttribute("disabled")).toBe(true);
  });

  it("keeps Move disabled for a thread that cannot move", async () => {
    transfer.preview.mockResolvedValue(preview({ blocker: "no_history" }));
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(await screen.findByText("This thread has no conversation to move yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move" }).hasAttribute("disabled")).toBe(true);
  });

  it("warns that an environment reached through this computer needs it to stay on", async () => {
    useAppStore.setState({ projects: [LOCAL, ENV] });
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "env-child",
          connectionId: "env-1",
          label: "Poracode on GPU box",
          transport: { kind: "environment", environmentId: "e1", managedHostDesktopId: "me" },
        },
      ],
      runtime: runtime("online", "env-1"),
    } as never);
    transfer.preview.mockResolvedValue(
      preview({
        project: { projectId: "host-app-env", name: "App", matched: true, git: true },
      }),
    );
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(
      await screen.findByText(
        "GPU box is reached through this computer, so you can't open it while this computer is off.",
      ),
    ).toBeTruthy();
  });

  describe("one warning block", () => {
    const GPU_ENV = {
      servers: [
        {
          desktopId: "env-child",
          connectionId: "env-1",
          label: "Poracode on GPU box",
          transport: { kind: "environment", environmentId: "e1", managedHostDesktopId: "me" },
        },
      ],
    };
    const BLOCKER = "This thread has no conversation to move yet.";
    const VIA_COMPUTER =
      "GPU box is reached through this computer, so you can't open it while this computer is off.";
    const SETUP = "codex isn't set up on GPU box. Pick the agent that continues there.";
    const WORKING = "The agent is working. Moving stops it here and resumes the work on GPU box.";
    const OFFLINE = "GPU box is offline. Connect to it first.";

    it("joins the blocker, through-this-computer, setup and working warnings in priority order", async () => {
      useAppStore.setState({
        projects: [LOCAL, ENV],
        threads: [{ ...thread, status: "working" }],
      });
      useRemoteServersStore.setState({
        ...GPU_ENV,
        runtime: runtime("online", "env-1"),
      } as never);
      transfer.preview.mockResolvedValue(
        preview({
          blocker: "no_history",
          project: { projectId: "host-app-env", name: "App", matched: true, git: true },
          agents: [CLAUDE],
          sourceAgentReady: false,
        }),
      );
      render(<MoveThreadDialog sourceThreadId="thread-1" />);
      const message = [BLOCKER, VIA_COMPUTER, SETUP, WORKING].join(" ");
      expect(await screen.findByText(message)).toBeTruthy();
      expect(warnings()).toEqual([message]);
    });

    it("joins the offline, through-this-computer and working warnings in priority order", async () => {
      // An offline target has no preview, so its setup and crew warnings cannot show with it.
      useAppStore.setState({
        projects: [LOCAL, ENV],
        threads: [{ ...thread, status: "working" }],
      });
      useRemoteServersStore.setState({
        ...GPU_ENV,
        runtime: runtime("offline", "env-1"),
      } as never);
      transfer.preview.mockResolvedValue(preview());
      render(<MoveThreadDialog sourceThreadId="thread-1" />);
      const message = [OFFLINE, VIA_COMPUTER, WORKING].join(" ");
      expect(await screen.findByText(message)).toBeTruthy();
      expect(warnings()).toEqual([message]);
      expect(transfer.preview).not.toHaveBeenCalled();
    });

    it("leaves the muted Git note as its own line beside the warning", async () => {
      useAppStore.setState({ threads: [{ ...thread, status: "working" }] });
      const base = preview();
      transfer.preview.mockResolvedValue({ ...base, source: { ...base.source, git: undefined } });
      render(<MoveThreadDialog sourceThreadId="thread-1" />);
      const note = await screen.findByText(
        "Only the conversation moves: this folder isn't a Git repository.",
      );
      expect(note.classList.contains("text-muted")).toBe(true);
      expect(warnings()).toEqual([
        "The agent is working. Moving stops it here and resumes the work on MacBook.",
      ]);
    });
  });

  it("shows Stop and move from the live thread status, then flips back when it settles", async () => {
    transfer.preview.mockResolvedValue(preview());
    useAppStore.setState({ threads: [{ ...thread, status: "working" }] });
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(
      await screen.findByText(
        "The agent is working. Moving stops it here and resumes the work on MacBook.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop and move" })).toBeTruthy();
    // The turn ends while the dialog stays open: the live status flips it back.
    useAppStore.setState({ threads: [thread] });
    await waitFor(() => expect(screen.getByRole("button", { name: "Move" })).toBeTruthy());
    expect(screen.queryByText(/The agent is working/)).toBeNull();
  });

  it("loads the preview once an offline target comes online", async () => {
    useAppStore.setState({ projects: [LOCAL, MAC] });
    useRemoteServersStore.setState({
      servers: [{ desktopId: "mac", label: "MacBook" }],
      runtime: runtime("offline", "mac"),
    } as never);
    transfer.preview.mockResolvedValue(preview());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(await screen.findByText("MacBook is offline. Connect to it first.")).toBeTruthy();
    expect(transfer.preview).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Move" }).hasAttribute("disabled")).toBe(true);
    useRemoteServersStore.setState({
      servers: [{ desktopId: "mac", label: "MacBook" }],
      runtime: runtime("online", "mac"),
    } as never);
    await waitFor(() => expect(transfer.preview).toHaveBeenCalled());
    // The draft composer's worktree row, read-only.
    expect(await screen.findByText("Worktree + changes")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Branch" }).textContent).toBe("feature");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Move" }).hasAttribute("disabled")).toBe(false),
    );
  });

  it("retries a failed preview from the error row", async () => {
    transfer.preview
      .mockRejectedValueOnce(new Error("preview exploded"))
      .mockResolvedValue(preview());
    render(<MoveThreadDialog sourceThreadId="thread-1" />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("preview exploded")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(transfer.preview).toHaveBeenCalledTimes(2));
    // The composer is back and Move is enabled once the retry resolves.
    expect(await screen.findByText("Worktree + changes")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Move" }).hasAttribute("disabled")).toBe(false),
    );
  });
});
