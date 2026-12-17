import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapability,
  AgentStatus,
  ExtractContextResult,
  Experiment,
  Project,
  Thread,
} from "@/shared/contracts";
import type { SavedCrew, ThreadCrewBinding } from "@/shared/crew";
import { useAppStore } from "@/renderer/state/appStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { ActiveSubAgentRow } from "./ChatPane/parts/items/ActiveSubAgentTile";
import { CrewDockSection } from "./CrewDockSection";

const bridge = {
  cancelCrossagentRun: vi
    .fn<(payload: { threadId: string; runId: string }) => Promise<void>>()
    .mockResolvedValue(undefined),
  extractContext: vi.fn<(payload: Record<string, unknown>) => Promise<ExtractContextResult>>(),
  cancelExtractContext: vi
    .fn<(payload: { threadId: string }) => Promise<void>>()
    .mockResolvedValue(undefined),
};
const changeThreadConfig = vi.hoisted(() =>
  vi.fn<(threadId: string, config: Record<string, unknown>) => void>(),
);
vi.mock("@/renderer/actions/threadRuntimeActions", () => ({ changeThreadConfig }));
const switchThreadProviderInPlace = vi.hoisted(() =>
  vi.fn<(input: Record<string, unknown>) => Promise<void>>(() => Promise.resolve()),
);
vi.mock("@/renderer/actions/providerSwitchActions", () => ({ switchThreadProviderInPlace }));
let remoteSession = false;
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridge,
  isRemoteSession: () => remoteSession,
}));

const role = {
  id: "builder",
  label: "Builder",
  selection: { agentKind: "codex", model: "gpt-5.5" },
};
const binding: ThreadCrewBinding = {
  version: 1,
  crewId: "crew-1",
  name: "Night shift",
  policy: "crew-first",
  roles: [role],
};
const savedCrew: SavedCrew = {
  id: "crew-1",
  name: "Night shift",
  lead: { agentKind: "codex", model: "gpt-5.5" },
  roles: [role],
  policy: "crew-first",
  updatedAt: 1,
};
const thread = {
  id: "thread-1",
  projectId: "project-1",
  agentKind: "codex",
  title: "Thread",
  config: { model: "gpt-5.5", crew: binding },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  presentationMode: "gui",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
} as unknown as Thread;

const localProject = {
  id: "project-1",
  name: "Local repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-10-01T00:00:00.000Z",
} as Project;

function seedRuns() {
  const ids = ["run-trimmed", "run-case", "run-other"];
  useAppStore.setState({
    runtimeItemIdsByThread: { "thread-1": ids },
    runtimeItemsByIdByThread: {
      "thread-1": Object.fromEntries(
        ids.map((id, index) => [
          id,
          {
            id,
            type: "tool_call",
            state: "started",
            payload: {
              name: "Codex · GPT-5.5",
              title: `Task ${index + 1}`,
              status: "running",
              isCrossagent: true,
              subAgentType: [" builder ", "BUILDER", "Reviewer"][index],
            },
            streams: {},
          },
        ]),
      ),
    },
    runtimeStructuralVersionByThread: { "thread-1": 1 },
  } as never);
}

describe("CrewDockSection", () => {
  const originalProjects = useAppStore.getState().projects;
  const originalAgentStatuses = useAgentStatusesStore.getState().agentStatuses;
  const originalWslAgentStatuses = useAgentStatusesStore.getState().wslAgentStatuses;
  const originalRuntime = useRemoteServersStore.getState().runtime;
  const studioRuntime = { status: "online" as const, projects: [], threads: [] };
  const pairedThread = { ...thread, remoteServerId: "studio" } as Thread;
  const reviewerBinding: ThreadCrewBinding = {
    version: 1,
    name: "Review crew",
    policy: "crew-first",
    roles: [
      {
        id: "reviewer",
        label: "Reviewer",
        selection: { agentKind: "claude:z-ai", model: "glm-5.4[1m]", effort: "max" },
      },
    ],
  };

  function claudeStatus(label: string, modelLabel: string): AgentStatus {
    return {
      kind: "claude:z-ai",
      label,
      installed: true,
      authState: "authenticated",
      envKind: "windows",
      capabilities: {
        models: [{ id: "glm-5.4[1m]", label: modelLabel }],
      },
    } as unknown as AgentStatus;
  }

  afterEach(() => {
    cleanup();
    useAppStore.setState({ projects: originalProjects });
    useAgentStatusesStore.setState({
      agentStatuses: originalAgentStatuses,
      wslAgentStatuses: originalWslAgentStatuses,
    });
    useRemoteServersStore.setState({ runtime: originalRuntime });
  });

  it("nests trimmed case-insensitive role runs and puts unmatched runs under Other agents", () => {
    seedRuns();
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [savedCrew] });
    const view = renderWithI18n(
      <CrewDockSection
        threadId="thread-1"
        thread={thread}
        binding={binding}
        runIds={["run-trimmed", "run-case", "run-other"]}
        renderRun={(id, taskOnly) => (
          <div key={id} data-testid={`run-${id}`} data-task-only={taskOnly}>
            {id}
          </div>
        )}
        showPlacementToggle={false}
      />,
    );
    const builderRuns = view.container.querySelector('[data-crew-role-runs="builder"]');
    expect(within(builderRuns as HTMLElement).getByTestId("run-run-trimmed")).toBeInTheDocument();
    expect(within(builderRuns as HTMLElement).getByTestId("run-run-case")).toBeInTheDocument();
    expect(screen.getByTestId("run-run-case")).toHaveAttribute("data-task-only", "true");
    expect(screen.getByTestId("run-run-other")).toHaveAttribute("data-task-only", "false");
    const other = screen.getByText("Other agents").parentElement;
    expect(within(other as HTMLElement).getByTestId("run-run-other")).toBeInTheDocument();

    const member = view.container.querySelector('[data-crew-member-row="Builder"]');
    expect(member?.querySelector('[data-crew-member-line="text"]')).toHaveClass("truncate");
    expect(member?.querySelector('[data-crew-member-line="meta"]')).toHaveClass("truncate");
    // Builder has running runs, so its icon works; the idle lead stays active.
    expect(member?.querySelector(".poracode-provider-icon")).toHaveClass(
      "poracode-provider-icon--working",
    );
    const lead = view.container.querySelector('[data-crew-member-row="Lead"]');
    expect(lead?.querySelector(".poracode-provider-icon")).toHaveClass(
      "poracode-provider-icon--active",
    );
    // Role-matched runs stay nested under their member row; unmatched "Other
    // agents" runs sit flush so their rows align with the member rows.
    expect(builderRuns).toHaveClass("ml-[10px]");
    const otherRuns = view.container.querySelector('[data-crew-role-runs="other"]');
    expect(otherRuns).not.toBeNull();
    expect(otherRuns).not.toHaveClass("ml-[10px]");
    expect(otherRuns).toHaveClass("min-w-0");
  });

  it("shows the helper subprovider beside effort without the provider label", () => {
    useAppStore.setState({ projects: [localProject] });
    useAgentStatusesStore.setState({
      agentStatuses: [
        {
          kind: "codex",
          label: "Provider",
          installed: true,
          capabilities: {
            models: [{ id: "gpt-5.5", label: "Model" }],
            modelSubProvider: { "gpt-5.5": "route" },
            subProviders: [{ id: "route", label: "Route" }],
          },
        } as unknown as AgentStatus,
      ],
    });
    const view = renderWithI18n(
      <CrewDockSection
        threadId="thread-1"
        thread={thread}
        binding={{
          ...binding,
          roles: [{ ...role, selection: { ...role.selection, effort: "high" } }],
        }}
        runIds={[]}
        renderRun={() => null}
        showPlacementToggle={false}
      />,
    );
    const row = view.container.querySelector('[data-crew-member-row="Builder"]');
    expect(row?.querySelector('[data-crew-member-line="text"]')).toHaveTextContent("Model");
    expect(row?.querySelector('[data-crew-member-line="meta"]')).toHaveTextContent("Route · High");
  });

  it("shows the paired host's model labels instead of the client catalog", () => {
    useAppStore.setState({ projects: [localProject] });
    useAgentStatusesStore.setState({
      agentStatuses: [claudeStatus("Claude", "Client GLM 5.4")],
      wslAgentStatuses: [],
    });
    useRemoteServersStore.setState({ runtime: { studio: studioRuntime } });
    const view = renderWithI18n(
      <CrewDockSection
        threadId="thread-1"
        thread={pairedThread}
        binding={reviewerBinding}
        runIds={[]}
        renderRun={() => null}
        showPlacementToggle={false}
      />,
    );
    const row = () => view.container.querySelector('[data-crew-member-row="Reviewer"]');
    const text = () => row()?.querySelector('[data-crew-member-line="text"]');
    const meta = () => row()?.querySelector('[data-crew-member-line="meta"]');

    expect(text()).toHaveTextContent("glm-5.4[1m]");
    expect(text()).not.toHaveTextContent("Client GLM 5.4");
    expect(meta()?.textContent).toBe("Max");

    act(() => {
      useRemoteServersStore.setState({
        runtime: {
          studio: {
            ...studioRuntime,
            agentStatuses: {
              windows: [claudeStatus("Z.AI", "GLM 5.4")],
              wsl: [],
              updatedAt: "2026-11-04T00:00:00.000Z",
            },
          },
        },
      });
    });

    expect(text()).toHaveTextContent("GLM 5.4");
    expect(text()).not.toHaveTextContent("glm-5.4[1m]");
    expect(text()).not.toHaveTextContent("Client GLM 5.4");
    expect(meta()?.textContent).toBe("Max");
  });

  it("routes runs to Other agents after the role is renamed", () => {
    seedRuns();
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({
      crews: [{ ...savedCrew, roles: [{ ...role, label: "Builder QA" }] }],
    });
    const renamedBinding: ThreadCrewBinding = {
      ...binding,
      roles: [{ ...role, label: "Builder QA" }],
    };
    const view = renderWithI18n(
      <CrewDockSection
        threadId="thread-1"
        thread={thread}
        binding={renamedBinding}
        runIds={["run-case"]}
        renderRun={(id) => (
          <div key={id} data-testid={`run-${id}`}>
            {id}
          </div>
        )}
        showPlacementToggle={false}
      />,
    );
    expect(view.container.querySelector('[data-crew-role-runs="builder"]')).toBeNull();
    expect(screen.getByText("Other agents")).toBeInTheDocument();
    expect(screen.getByTestId("run-run-case")).toBeInTheDocument();
  });
});

describe("Crew follow-up rows", () => {
  const sidekickRole = {
    id: "sidekick",
    label: "Sidekick",
    selection: {
      agentKind: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "max",
    },
  };
  const sidekickBinding: ThreadCrewBinding = {
    version: 1,
    name: "Work Crew",
    policy: "crew-only",
    roles: [sidekickRole],
  };

  function seedFollowUpRuns() {
    const rows = [
      { id: "sub:run-first", title: "Reproduce paired thread delete flicker", isFollowUp: false },
      { id: "sub:run-follow", title: "Fence stale shell pages", isFollowUp: true },
    ];
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": rows.map((row) => row.id) },
      runtimeItemsByIdByThread: {
        "thread-1": Object.fromEntries(
          rows.map((row) => [
            row.id,
            {
              id: row.id,
              type: "tool_call",
              state: "started",
              payload: {
                name: "OpenCode · DeepSeek V4.1 Flash · Max",
                title: row.title,
                status: "running",
                isCrossagent: true,
                crossagentStatus: "running",
                subAgentType: "Sidekick",
                progress: { stepCount: 40 },
                ...(row.isFollowUp ? { isSubAgentResume: true } : {}),
              },
              streams: {},
            },
          ]),
        ),
      },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
    } as never);
  }

  function makeDock(
    runIds: string[],
    olderRunIds: string[] = [],
    olderFailedCount?: number,
    targetThreadId = "thread-1",
  ) {
    return (
      <CrewDockSection
        threadId={targetThreadId}
        thread={
          targetThreadId === "thread-1" ? thread : ({ ...thread, id: targetThreadId } as Thread)
        }
        binding={sidekickBinding}
        runIds={runIds}
        {...(olderRunIds.length > 0 ? { olderRunIds } : {})}
        {...(olderFailedCount !== undefined ? { olderFailedCount } : {})}
        renderRun={(id, taskOnly) => (
          <ActiveSubAgentRow
            key={id}
            threadId={targetThreadId}
            itemId={id}
            placement="right"
            taskOnly={taskOnly}
            alignWithCrewRows
          />
        )}
        showPlacementToggle={false}
      />
    );
  }

  function renderDock(
    runIds: string[],
    olderRunIds: string[] = [],
    olderFailedCount?: number,
    targetThreadId = "thread-1",
  ) {
    return renderWithI18n(makeDock(runIds, olderRunIds, olderFailedCount, targetThreadId));
  }

  it("marks a resumed Sidekick run row as a follow-up in the same session", () => {
    seedFollowUpRuns();
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [] });
    const view = renderDock(["sub:run-first", "sub:run-follow"]);
    expect(screen.getByText("Fence stale shell pages")).toBeInTheDocument();
    expect(
      view.container.querySelectorAll('[aria-label="Follow-up in the same session"]'),
    ).toHaveLength(1);
    const icon = view.container.querySelector('[aria-label="Follow-up in the same session"]');
    expect(icon?.closest("button")?.textContent).toContain("Fence stale shell pages");
  });

  it("does not mark a first run as a follow-up", () => {
    seedFollowUpRuns();
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [] });
    const view = renderDock(["sub:run-first"]);
    expect(screen.getByText("Reproduce paired thread delete flicker")).toBeInTheDocument();
    expect(view.container.querySelector('[aria-label="Follow-up in the same session"]')).toBeNull();
  });

  it("renders the delegated provider icon on an unmatched Other agents row", () => {
    const run = {
      id: "sub:run-other",
      type: "tool_call",
      state: "started",
      payload: {
        name: "OpenCode · DeepSeek V4.1 Flash · Max",
        title: "Triage crash report",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "opencode",
      },
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": [run.id] },
      runtimeItemsByIdByThread: { "thread-1": { [run.id]: run } },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
    } as never);
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [] });
    const view = renderDock([run.id]);

    const other = view.container.querySelector('[data-crew-role-runs="other"]');
    expect(other).not.toBeNull();
    expect(screen.getByText("Other agents")).toBeInTheDocument();
    const icon = other?.querySelector(".poracode-provider-icon");
    expect(icon).toHaveClass("poracode-provider-icon--working");
    // The provider icon sits in the crew row's aligned leading slot.
    const slot = icon?.closest('[role="img"]');
    expect(slot).toHaveAttribute("aria-label", "running");
    expect(slot?.previousElementSibling).toBeNull();
  });

  it("hides all settled crossagent runs behind collapsed More when idle", () => {
    const makeSettled = (id: string, title: string, failed = false) => ({
      id,
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title,
        status: failed ? "error" : "success",
        isCrossagent: true,
        crossagentStatus: failed ? "failed" : "completed",
        crossagentProvider: "codex",
      },
      streams: {},
    });
    const single = makeSettled("sub:run-old", "Audit the dock");
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": [single.id] },
      runtimeItemsByIdByThread: { "thread-1": { [single.id]: single } },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
    } as never);
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [] });
    const firstView = renderDock([], [single.id]);

    // Idle crew with 1 settled run: header badge shows 1, run stays hidden behind More until expanded.
    const header = screen.getByRole("button", { name: "Work Crew" });
    expect(within(header).getByText("1")).toBeInTheDocument();
    expect(screen.queryByText("Audit the dock")).not.toBeInTheDocument();
    const moreSingle = screen.getByRole("button", { name: "More, 1 run" });
    expect(moreSingle).toHaveAttribute("aria-expanded", "false");
    expect(moreSingle.closest("ul")).toBe(
      firstView.container.querySelector('[data-crew-member-row="Lead"]')?.closest("ul"),
    );

    fireEvent.click(moreSingle);
    const singleListId = moreSingle.getAttribute("aria-controls");
    expect(singleListId).toBeTruthy();
    expect(document.getElementById(singleListId!)?.tagName).toBe("UL");
    const row = screen.getByRole("button", {
      name: "Audit the dock · Codex · GPT-5.5 · completed",
    });
    expect(row).toBeInTheDocument();
    expect(row.closest("ul")?.id).toBe(singleListId);
    const icon = row.querySelector(".poracode-provider-icon");
    expect(icon).toHaveClass("poracode-provider-icon--done");
    const slot = icon?.closest('[role="img"]');
    expect(slot).toHaveAttribute("aria-label", "completed");
    expect(slot?.previousElementSibling).toBeNull();

    firstView.unmount();

    // 5 settled runs (newest-first): none show inline, all 5 hide behind More with total failure count.
    const runs = [
      makeSettled("sub:run-5", "Run five", true),
      makeSettled("sub:run-4", "Run four"),
      makeSettled("sub:run-3", "Run three"),
      makeSettled("sub:run-2", "Run two"),
      makeSettled("sub:run-1", "Run one", true),
    ];
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": runs.map((r) => r.id) },
      runtimeItemsByIdByThread: {
        "thread-1": Object.fromEntries(runs.map((r) => [r.id, r])),
      },
      runtimeStructuralVersionByThread: { "thread-1": 2 },
    } as never);
    const view = renderDock(
      [],
      runs.map((r) => r.id),
      2,
    );

    const headerCount = within(screen.getByRole("button", { name: "Work Crew" })).getByText("5");
    expect(headerCount).toBeInTheDocument();
    expect(headerCount.closest("span")).toHaveClass("rounded", "border", "bg-foreground/[0.04]");
    const crewList = view.container.querySelector('[data-crew-member-row="Lead"]')?.closest("ul");
    expect(crewList).not.toBeNull();
    expect(screen.queryByText("Run five")).not.toBeInTheDocument();
    expect(screen.queryByText("Run four")).not.toBeInTheDocument();
    expect(screen.queryByText("Run three")).not.toBeInTheDocument();
    expect(screen.queryByText("Run two")).not.toBeInTheDocument();
    expect(screen.queryByText("Run one")).not.toBeInTheDocument();

    const more = screen.getByRole("button", { name: "More, 5 runs, 2 failed" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(more.closest("ul")).toBe(crewList);
    expect(more.querySelector("span[class*='text-danger']")).not.toBeNull();

    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(more.querySelector("span[class*='text-danger']")).toBeNull();
    const listId = more.getAttribute("aria-controls");
    expect(listId).toBeTruthy();
    expect(document.getElementById(listId!)?.tagName).toBe("UL");
    for (const [title, status] of [
      ["Run five", "failed"],
      ["Run four", "completed"],
      ["Run three", "completed"],
      ["Run two", "completed"],
      ["Run one", "failed"],
    ] as const) {
      const revealed = screen.getByRole("button", {
        name: `${title} · Codex · GPT-5.5 · ${status}`,
      });
      expect(revealed.closest("ul")?.id).toBe(listId);
      expect(revealed.closest("li")?.parentElement?.id).toBe(listId);
    }

    // Collapsing the card header hides More and its runs while keeping the count.
    fireEvent.click(screen.getByRole("button", { name: "Collapse Work Crew" }));
    const collapsedHeaderCount = within(
      screen.getByRole("button", { name: "Work Crew" }),
    ).getByText("5");
    expect(collapsedHeaderCount).toBeInTheDocument();
    expect(collapsedHeaderCount.closest("span")).toHaveClass(
      "rounded",
      "border",
      "bg-foreground/[0.04]",
    );
    expect(screen.queryByText("Run five")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /More/ })).not.toBeInTheDocument();
  });

  it("keeps role-bound settled runs behind More across active transitions and resets when switching threads", () => {
    const settledRoleRun = {
      id: "sub:role-settled",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Role audit",
        status: "success",
        isCrossagent: true,
        crossagentStatus: "completed",
        crossagentProvider: "codex",
        subAgentType: "Sidekick",
      },
      streams: {},
    };
    const makeSettled = (id: string, title: string) => ({
      id,
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title,
        status: "success",
        isCrossagent: true,
        crossagentStatus: "completed",
        crossagentProvider: "codex",
      },
      streams: {},
    });
    const activeRun = {
      id: "sub:run-active",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Live review",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "codex",
      },
      streams: {},
    };
    const older = [
      settledRoleRun,
      makeSettled("sub:s4", "Older 4"),
      makeSettled("sub:s3", "Older 3"),
      makeSettled("sub:s2", "Older 2"),
      makeSettled("sub:s1", "Older 1"),
    ];
    const threadTwoRun = makeSettled("sub:t2-1", "Thread two settled");
    useAppStore.setState({
      runtimeItemIdsByThread: {
        "thread-1": older.map((r) => r.id),
        "thread-2": [threadTwoRun.id],
      },
      runtimeItemsByIdByThread: {
        "thread-1": Object.fromEntries(older.map((r) => [r.id, r])),
        "thread-2": { [threadTwoRun.id]: threadTwoRun },
      },
      runtimeStructuralVersionByThread: { "thread-1": 1, "thread-2": 1 },
    } as never);
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [] });

    const view = renderDock(
      [],
      older.map((r) => r.id),
    );

    expect(screen.queryByText("Role audit")).not.toBeInTheDocument();
    expect(screen.queryByText("Older 4")).not.toBeInTheDocument();
    expect(view.container.querySelector('[data-crew-role-runs="sidekick"]')).toBeNull();
    const more = screen.getByRole("button", { name: "More, 5 runs" });
    expect(more).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    const roleButton = screen.getByRole("button", {
      name: "Role audit · Codex · GPT-5.5 · completed",
    });
    expect(roleButton).toBeInTheDocument();
    // The disclosed row uses the aligned provider-icon treatment and stays out
    // of the role's live run slot.
    const icon = roleButton.querySelector(".poracode-provider-icon");
    expect(icon).toHaveClass("poracode-provider-icon--done");
    const slot = icon?.closest('[role="img"]');
    expect(slot).toHaveAttribute("aria-label", "completed");
    expect(slot?.previousElementSibling).toBeNull();
    expect(roleButton.closest('[data-crew-role-runs="sidekick"]')).toBeNull();
    expect(screen.getByText("Older 1")).toBeInTheDocument();

    act(() => {
      useAppStore.setState({
        runtimeItemIdsByThread: {
          "thread-1": [...older.map((r) => r.id), activeRun.id],
          "thread-2": [threadTwoRun.id],
        },
        runtimeItemsByIdByThread: {
          "thread-1": {
            ...Object.fromEntries(older.map((r) => [r.id, r])),
            [activeRun.id]: activeRun,
          },
          "thread-2": { [threadTwoRun.id]: threadTwoRun },
        },
        runtimeStructuralVersionByThread: { "thread-1": 2, "thread-2": 1 },
      } as never);
    });
    view.rerender(
      makeDock(
        [activeRun.id],
        older.map((r) => r.id),
      ),
    );

    expect(screen.getByRole("button", { name: "Work Crew" })).toHaveTextContent(/0\/1/);
    expect(screen.getByText("Live review")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More, 5 runs" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByText("Role audit")).toBeInTheDocument();

    // Switching threads resets the More disclosure to collapsed.
    view.rerender(makeDock([], [threadTwoRun.id], undefined, "thread-2"));
    expect(screen.queryByText("Thread two settled")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More, 1 run" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("keeps settled crossagent runs under the collapsed More disclosure while runs are active", () => {
    const active = {
      id: "sub:run-active",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Active audit",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "codex",
      },
      streams: {},
    };
    const oldFailed = {
      id: "sub:run-old-failed",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Audit the dock",
        status: "error",
        isCrossagent: true,
        crossagentStatus: "failed",
        crossagentProvider: "codex",
      },
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": [oldFailed.id, active.id] },
      runtimeItemsByIdByThread: { "thread-1": { [oldFailed.id]: oldFailed, [active.id]: active } },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
    } as never);
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [] });
    renderDock([active.id], [oldFailed.id], 1);

    expect(screen.getByText("Active audit")).toBeInTheDocument();
    expect(screen.queryByText("Audit the dock")).not.toBeInTheDocument();
    const more = screen.getByRole("button", { name: "More, 1 run, 1 failed" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(more.closest("li")?.parentElement?.tagName).toBe("UL");

    fireEvent.click(more);
    const listId = more.getAttribute("aria-controls");
    expect(listId).toBeTruthy();
    const row = screen.getByRole("button", {
      name: "Audit the dock · Codex · GPT-5.5 · failed",
    });
    expect(row).toBeInTheDocument();
    expect(row.closest("li")?.parentElement?.id).toBe(listId);
    const icon = row.querySelector(".poracode-provider-icon");
    expect(icon).toHaveClass("poracode-provider-icon--error");
    const slot = icon?.closest('[role="img"]');
    expect(slot).toHaveAttribute("aria-label", "failed");
    expect(slot?.previousElementSibling).toBeNull();
  });

  it("folds a settling role-bound run into collapsed More without leaving inline or role rows", () => {
    const oldSettled = {
      id: "sub:old-settled",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Prior exploration",
        status: "success",
        isCrossagent: true,
        crossagentStatus: "completed",
        crossagentProvider: "codex",
      },
      streams: {},
    };
    const liveRoleRun = {
      id: "sub:live-role",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Implement pagination",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "codex",
        subAgentType: "Sidekick",
      },
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": [oldSettled.id, liveRoleRun.id] },
      runtimeItemsByIdByThread: {
        "thread-1": { [oldSettled.id]: oldSettled, [liveRoleRun.id]: liveRoleRun },
      },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
    } as never);
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [] });

    const view = renderDock([liveRoleRun.id], [oldSettled.id]);
    expect(screen.getByRole("button", { name: "Work Crew" })).toHaveTextContent(/0\/1/);
    expect(view.container.querySelector('[data-crew-role-runs="sidekick"]')).not.toBeNull();
    expect(screen.getByText("Implement pagination")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More, 1 run" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    const settledRoleRun = {
      ...liveRoleRun,
      state: "completed",
      payload: {
        ...liveRoleRun.payload,
        status: "success",
        crossagentStatus: "completed",
      },
    };
    act(() => {
      useAppStore.setState({
        runtimeItemIdsByThread: { "thread-1": [oldSettled.id, settledRoleRun.id] },
        runtimeItemsByIdByThread: {
          "thread-1": { [oldSettled.id]: oldSettled, [settledRoleRun.id]: settledRoleRun },
        },
        runtimeStructuralVersionByThread: { "thread-1": 2 },
      } as never);
    });
    view.rerender(makeDock([], [settledRoleRun.id, oldSettled.id]));

    expect(
      within(screen.getByRole("button", { name: "Work Crew" })).getByText("2"),
    ).toBeInTheDocument();
    expect(view.container.querySelector('[data-crew-role-runs="sidekick"]')).toBeNull();
    expect(screen.queryByText("Implement pagination")).not.toBeInTheDocument();
    expect(screen.queryByText("Prior exploration")).not.toBeInTheDocument();

    const more = screen.getByRole("button", { name: "More, 2 runs" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(screen.getByText("Implement pagination")).toBeInTheDocument();
    expect(screen.getByText("Prior exploration")).toBeInTheDocument();
  });
});

describe("Member provider tone", () => {
  function seedToneRuns(
    items: {
      id: string;
      status: string;
      state: string;
      subAgentType?: string;
    }[],
  ) {
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": items.map((i) => i.id) },
      runtimeItemsByIdByThread: {
        "thread-1": Object.fromEntries(
          items.map((i) => [
            i.id,
            {
              id: i.id,
              type: "tool_call",
              state: i.state,
              payload: {
                name: "Codex · GPT-5.5",
                title: "Task",
                status: i.status,
                isCrossagent: true,
                subAgentType: i.subAgentType ?? "Builder",
              },
              streams: {},
            },
          ]),
        ),
      },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
    } as never);
  }

  function renderSection(
    threadPatch: Partial<Thread> = {},
    bindingOverride?: ThreadCrewBinding,
    ids: string[] = [],
  ) {
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [] });
    return renderWithI18n(
      <CrewDockSection
        threadId="thread-1"
        thread={{ ...thread, ...threadPatch } as Thread}
        binding={bindingOverride ?? binding}
        runIds={ids}
        renderRun={(id) => <div key={id}>{id}</div>}
        showPlacementToggle={false}
      />,
    );
  }

  function memberIcon(view: ReturnType<typeof renderWithI18n>, label: string) {
    return view.container
      .querySelector(`[data-crew-member-row="${label}"]`)
      ?.querySelector(".poracode-provider-icon");
  }

  it.each(["working", "launching"] as const)(
    "shows the lead provider icon working while the thread is %s",
    (status) => {
      const view = renderSection({ status });
      expect(memberIcon(view, "Lead")).toHaveClass("poracode-provider-icon--working");
    },
  );

  it("keeps the lead provider icon active while the thread is idle", () => {
    const view = renderSection({ status: "idle" });
    const icon = memberIcon(view, "Lead");
    expect(icon).toHaveClass("poracode-provider-icon--active");
    expect(icon).not.toHaveClass("poracode-provider-icon--working");
  });

  it("marks only roles with a running run as working", () => {
    const twoRoleBinding: ThreadCrewBinding = {
      ...binding,
      roles: [
        ...binding.roles,
        {
          id: "reviewer",
          label: "Reviewer",
          selection: { agentKind: "claude", model: "sonnet" },
        },
      ],
    };
    seedToneRuns([
      { id: "sub:run-live", status: "running", state: "started", subAgentType: "Builder" },
      { id: "sub:run-done", status: "success", state: "completed", subAgentType: "Reviewer" },
    ]);
    const view = renderSection({}, twoRoleBinding, ["sub:run-live", "sub:run-done"]);
    expect(memberIcon(view, "Builder")).toHaveClass("poracode-provider-icon--working");
    expect(memberIcon(view, "Reviewer")).toHaveClass("poracode-provider-icon--active");
    expect(memberIcon(view, "Lead")).toHaveClass("poracode-provider-icon--active");
  });

  it("keeps the working tone on remote sessions where the stop action is hidden", () => {
    remoteSession = true;
    try {
      seedToneRuns([{ id: "sub:run-live", status: "running", state: "started" }]);
      const view = renderSection({}, undefined, ["sub:run-live"]);
      expect(memberIcon(view, "Builder")).toHaveClass("poracode-provider-icon--working");
      expect(screen.queryByRole("button", { name: "Stop Builder runs" })).toBeNull();
    } finally {
      remoteSession = false;
    }
  });

  it("keeps the working tone when the matching run was dismissed from runIds", () => {
    // Dismissal hides the row from the dock (runIds) but the run is still
    // active in the runtime store, so the member icon must keep working.
    seedToneRuns([{ id: "sub:run-live", status: "running", state: "started" }]);
    const view = renderSection({}, undefined, []);
    expect(memberIcon(view, "Builder")).toHaveClass("poracode-provider-icon--working");
    expect(memberIcon(view, "Builder")).not.toHaveClass("poracode-provider-icon--active");
    expect(memberIcon(view, "Lead")).toHaveClass("poracode-provider-icon--active");
    expect(screen.queryByRole("button", { name: "Stop Builder runs" })).toBeNull();
  });
});

describe("Stop role runs", () => {
  function seedRoleRuns(items: { id: string; status: string; state: string }[]) {
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": items.map((i) => i.id) },
      runtimeItemsByIdByThread: {
        "thread-1": Object.fromEntries(
          items.map((i) => [
            i.id,
            {
              id: i.id,
              type: "tool_call",
              state: i.state,
              payload: {
                name: "Codex · GPT-5.5",
                title: "Task",
                status: i.status,
                isCrossagent: true,
                subAgentType: "Builder",
              },
              streams: {},
            },
          ]),
        ),
      },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
    } as never);
  }

  const section = (ids: string[]) => (
    <CrewDockSection
      threadId="thread-1"
      thread={thread}
      binding={binding}
      runIds={ids}
      renderRun={(id) => <div key={id}>{id}</div>}
      showPlacementToggle={false}
    />
  );

  it("cancels each running run of the role, stripping the sub: item prefix", () => {
    remoteSession = false;
    bridge.cancelCrossagentRun.mockClear();
    seedRoleRuns([
      { id: "sub:run-1", status: "running", state: "started" },
      { id: "sub:run-2", status: "running", state: "started" },
    ]);
    useSharedSettings.setState({ crews: [savedCrew] });
    renderWithI18n(section(["sub:run-1", "sub:run-2"]));
    fireEvent.click(screen.getByRole("button", { name: "Stop Builder runs" }));
    expect(bridge.cancelCrossagentRun).toHaveBeenCalledTimes(2);
    expect(bridge.cancelCrossagentRun).toHaveBeenCalledWith({
      threadId: "thread-1",
      runId: "run-1",
    });
    expect(bridge.cancelCrossagentRun).toHaveBeenCalledWith({
      threadId: "thread-1",
      runId: "run-2",
    });
  });

  it("hides the Stop action when the role has no running runs", () => {
    remoteSession = false;
    seedRoleRuns([{ id: "sub:run-1", status: "completed", state: "completed" }]);
    useSharedSettings.setState({ crews: [savedCrew] });
    renderWithI18n(section(["sub:run-1"]));
    expect(screen.queryByRole("button", { name: "Stop Builder runs" })).toBeNull();
  });

  it("hides the Stop action on remote clients", () => {
    remoteSession = true;
    seedRoleRuns([{ id: "sub:run-1", status: "running", state: "started" }]);
    useSharedSettings.setState({ crews: [savedCrew] });
    renderWithI18n(section(["sub:run-1"]));
    expect(screen.queryByRole("button", { name: "Stop Builder runs" })).toBeNull();
    remoteSession = false;
  });
  it("resets roles and lead in one config write", () => {
    changeThreadConfig.mockClear();
    useAgentStatusesStore.setState({ agentStatuses: [] });
    useSharedSettings.setState({ crews: [savedCrew] });
    const edited: ThreadCrewBinding = { ...binding, policy: "crew-only" };
    const editedThread = {
      ...thread,
      config: { model: "gpt-5.4", crew: edited },
    } as unknown as Thread;
    renderWithI18n(
      <CrewDockSection
        threadId="thread-1"
        thread={editedThread}
        binding={edited}
        runIds={[]}
        renderRun={(id) => <div key={id}>{id}</div>}
        showPlacementToggle={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reset to Night shift" }));
    expect(changeThreadConfig).toHaveBeenCalledTimes(1);
    expect(changeThreadConfig).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({
        model: "gpt-5.5",
        crew: expect.objectContaining({ policy: "crew-first" }),
      }),
    );
  });
});

describe("Lead handoff from the crew roster", () => {
  function leadCapabilities(models: { id: string; label: string }[]): AgentCapability {
    return {
      models,
      efforts: ["low", "high"],
      modelEfforts: Object.fromEntries(models.map((model) => [model.id, ["low", "high"]])),
      defaultEffort: "low",
      modes: ["agent"],
      approvalPolicies: [{ id: "on-request", label: "On request" }],
      defaultApprovalPolicy: "on-request",
      sandboxModes: [{ id: "workspace-write", label: "Workspace write" }],
      defaultSandboxMode: "workspace-write",
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["gui"],
      mcpScope: { gui: "launch", terminal: "none" },
      settingDefs: [],
    } as unknown as AgentCapability;
  }
  const codexStatus = {
    kind: "codex",
    label: "Codex",
    installed: true,
    authState: "authenticated",
    capabilities: leadCapabilities([
      { id: "gpt-5.5", label: "GPT-5.5" },
      { id: "gpt-5.4", label: "GPT-5.4" },
    ]),
  } as unknown as AgentStatus;
  const claudeLeadStatus = {
    kind: "claude",
    label: "Claude",
    installed: true,
    authState: "authenticated",
    capabilities: leadCapabilities([{ id: "opus-5.5", label: "Opus 5.5" }]),
  } as unknown as AgentStatus;

  const originalProjects = useAppStore.getState().projects;
  const originalAgentStatuses = useAgentStatusesStore.getState().agentStatuses;

  beforeEach(() => {
    changeThreadConfig.mockClear();
    switchThreadProviderInPlace.mockClear();
    bridge.extractContext.mockReset();
    bridge.cancelExtractContext.mockClear();
    useAppStore.setState({
      projects: [localProject],
      threadMentionToolsAvailableByThreadId: {},
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
    } as never);
    useAgentStatusesStore.setState({ agentStatuses: [codexStatus, claudeLeadStatus] });
    useSharedSettings.setState({ crews: [savedCrew], hiddenModels: {} });
  });

  afterEach(() => {
    cleanup();
    useExperimentStore.setState({ experiments: {} });
    useAppStore.setState({ projects: originalProjects });
    useAgentStatusesStore.setState({ agentStatuses: originalAgentStatuses });
  });

  function leadDock(leadThread: Thread) {
    return (
      <CrewDockSection
        threadId={leadThread.id}
        thread={leadThread}
        binding={binding}
        runIds={[]}
        renderRun={() => null}
        showPlacementToggle={false}
      />
    );
  }

  function renderLeadDock(leadThread: Thread = thread) {
    return renderWithI18n(leadDock(leadThread));
  }

  async function pickLeadModel(label: string) {
    fireEvent.click(screen.getByRole("button", { name: "Model for Lead" }));
    const listbox = await screen.findByRole("listbox", { name: "Models" });
    fireEvent.click(within(listbox).getByText(label).closest('[role="option"]')!);
  }

  it("changes a same-provider lead model in place without asking", async () => {
    renderLeadDock();
    await pickLeadModel("GPT-5.4");
    await vi.waitFor(() =>
      expect(changeThreadConfig).toHaveBeenCalledWith(
        "thread-1",
        expect.objectContaining({ model: "gpt-5.4" }),
      ),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(switchThreadProviderInPlace).not.toHaveBeenCalled();
  });

  it("asks before handing the crew to another provider's lead, and Cancel does nothing", async () => {
    renderLeadDock();
    await pickLeadModel("Opus 5.5");
    const dialog = await screen.findByRole("alertdialog");
    const heading = within(dialog).getByText("Hand off the lead?");
    expect(heading).toBeInTheDocument();
    // The heading is plain text; the new lead is named only in the description row.
    expect(heading.querySelector(".poracode-provider-icon")).toBeNull();
    const description = within(dialog).getByText(
      "Night shift stays, with Claude · Opus 5.5 as lead.",
    );
    expect(description).toBeInTheDocument();
    // The target provider's icon leads the description and stays out of its accessible name.
    expect(
      description.parentElement?.querySelector(
        ':scope > [aria-hidden="true"] .poracode-provider-icon',
      ),
    ).not.toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(switchThreadProviderInPlace).not.toHaveBeenCalled();
    expect(changeThreadConfig).not.toHaveBeenCalled();
  });

  it("switches the thread in place with its crew kept and an empty prompt on Hand off", async () => {
    renderLeadDock();
    await pickLeadModel("Opus 5.5");
    fireEvent.click(await screen.findByRole("button", { name: "Hand off" }));
    expect(switchThreadProviderInPlace).toHaveBeenCalledTimes(1);
    expect(switchThreadProviderInPlace).toHaveBeenCalledWith(
      expect.objectContaining({
        thread,
        targetAgentKind: "claude",
        targetLabel: "Claude",
        prompt: "",
        segments: undefined,
        handoffContext: { strategy: "context-file", extracted: null },
        targetConfig: expect.objectContaining({ model: "opus-5.5", crew: binding }),
      }),
    );
    expect(changeThreadConfig).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("lets the incoming lead read the thread when read_thread is available", async () => {
    useAppStore.setState({ threadMentionToolsAvailableByThreadId: { "thread-1": true } } as never);
    renderLeadDock();
    await pickLeadModel("Opus 5.5");
    fireEvent.click(await screen.findByRole("button", { name: "Hand off" }));
    expect(switchThreadProviderInPlace).toHaveBeenCalledWith(
      expect.objectContaining({ handoffContext: { strategy: "thread-transcript" } }),
    );
  });

  it("drops the confirm when its pane starts showing another thread", async () => {
    const view = renderLeadDock();
    await pickLeadModel("Opus 5.5");
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();

    view.rerender(leadDock({ ...thread, id: "thread-2" }));

    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(switchThreadProviderInPlace).not.toHaveBeenCalled();
  });

  describe("when the outgoing provider has to extract the history", () => {
    const sessionThread = {
      ...thread,
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-10-01T00:00:00.000Z" },
    } as unknown as Thread;
    const extracted: ExtractContextResult = {
      summary: "Where the work stands",
      sourceProvider: "codex",
      sourceSessionId: "session-1",
      extractedAt: "2026-10-01T00:00:00.000Z",
    };

    async function confirmHandoffToOpus() {
      renderLeadDock(sessionThread);
      await pickLeadModel("Opus 5.5");
      fireEvent.click(await screen.findByRole("button", { name: "Hand off" }));
    }

    it("extracts inside the confirm, then switches in place with the extracted context", async () => {
      let finishExtraction: (result: ExtractContextResult) => void = () => undefined;
      bridge.extractContext.mockReturnValue(
        new Promise<ExtractContextResult>((resolve) => {
          finishExtraction = resolve;
        }),
      );
      await confirmHandoffToOpus();

      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByText("Extracting context from Codex...")).toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "Hand off" })).toBeNull();
      expect(bridge.extractContext).toHaveBeenCalledWith({
        threadId: "thread-1",
        agentKind: "codex",
        sessionRef: sessionThread.sessionRef,
        projectLocation: localProject.location,
        selection: { model: "gpt-5.5", effort: "low" },
      });
      expect(switchThreadProviderInPlace).not.toHaveBeenCalled();

      await act(async () => finishExtraction(extracted));
      expect(switchThreadProviderInPlace).toHaveBeenCalledTimes(1);
      expect(switchThreadProviderInPlace).toHaveBeenCalledWith(
        expect.objectContaining({
          thread: sessionThread,
          targetAgentKind: "claude",
          targetLabel: "Claude",
          prompt: "",
          segments: undefined,
          handoffContext: { strategy: "context-file", extracted },
          targetConfig: expect.objectContaining({ model: "opus-5.5", crew: binding }),
        }),
      );
      await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it("offers Start Without Context when the extraction fails", async () => {
      bridge.extractContext.mockRejectedValue(new Error("Provider session is gone"));
      await confirmHandoffToOpus();

      const dialog = await screen.findByRole("alertdialog");
      expect(await within(dialog).findByText("Could not extract context.")).toBeInTheDocument();
      expect(within(dialog).getByText("Provider session is gone")).toBeInTheDocument();
      expect(switchThreadProviderInPlace).not.toHaveBeenCalled();

      fireEvent.click(within(dialog).getByRole("button", { name: "Start Without Context" }));
      expect(switchThreadProviderInPlace).toHaveBeenCalledTimes(1);
      expect(switchThreadProviderInPlace).toHaveBeenCalledWith(
        expect.objectContaining({
          targetAgentKind: "claude",
          prompt: "",
          segments: undefined,
          handoffContext: { strategy: "context-file", extracted: null },
          targetConfig: expect.objectContaining({ model: "opus-5.5", crew: binding }),
        }),
      );
      await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it("lets Cancel after a failure close without switching", async () => {
      bridge.extractContext.mockRejectedValue(new Error("Provider session is gone"));
      await confirmHandoffToOpus();

      const dialog = await screen.findByRole("alertdialog");
      await within(dialog).findByText("Could not extract context.");
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(switchThreadProviderInPlace).not.toHaveBeenCalled();
      expect(bridge.cancelExtractContext).not.toHaveBeenCalled();
    });

    it("cancels the extraction and ignores its late result when Cancel is pressed mid-run", async () => {
      let finishExtraction: (result: ExtractContextResult) => void = () => undefined;
      bridge.extractContext.mockReturnValue(
        new Promise<ExtractContextResult>((resolve) => {
          finishExtraction = resolve;
        }),
      );
      await confirmHandoffToOpus();

      const dialog = await screen.findByRole("alertdialog");
      await within(dialog).findByText("Extracting context from Codex...");
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(bridge.cancelExtractContext).toHaveBeenCalledWith({ threadId: "thread-1" });
      await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

      await act(async () => finishExtraction(extracted));
      expect(switchThreadProviderInPlace).not.toHaveBeenCalled();
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    function holdExtraction() {
      let finishExtraction: (result: ExtractContextResult) => void = () => undefined;
      bridge.extractContext.mockReturnValue(
        new Promise<ExtractContextResult>((resolve) => {
          finishExtraction = resolve;
        }),
      );
      return (result: ExtractContextResult) => finishExtraction(result);
    }

    it("cancels the extraction and never switches when the pane unmounts mid-run", async () => {
      const finishExtraction = holdExtraction();
      const view = renderLeadDock(sessionThread);
      await pickLeadModel("Opus 5.5");
      fireEvent.click(await screen.findByRole("button", { name: "Hand off" }));
      await screen.findByText("Extracting context from Codex...");

      view.unmount();

      expect(bridge.cancelExtractContext).toHaveBeenCalledWith({ threadId: "thread-1" });
      await act(async () => finishExtraction(extracted));
      expect(switchThreadProviderInPlace).not.toHaveBeenCalled();
    });

    it("cancels the extraction of the old thread when the pane starts showing another", async () => {
      const finishExtraction = holdExtraction();
      const view = renderLeadDock(sessionThread);
      await pickLeadModel("Opus 5.5");
      fireEvent.click(await screen.findByRole("button", { name: "Hand off" }));
      await screen.findByText("Extracting context from Codex...");

      view.rerender(leadDock({ ...sessionThread, id: "thread-2" }));

      expect(bridge.cancelExtractContext).toHaveBeenCalledWith({ threadId: "thread-1" });
      await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await act(async () => finishExtraction(extracted));
      expect(switchThreadProviderInPlace).not.toHaveBeenCalled();
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("does not cancel anything when the pane unmounts with no extraction running", async () => {
      const view = renderLeadDock(sessionThread);
      await pickLeadModel("Opus 5.5");
      await screen.findByRole("alertdialog");

      view.unmount();

      expect(bridge.cancelExtractContext).not.toHaveBeenCalled();
      expect(bridge.extractContext).not.toHaveBeenCalled();
    });
  });

  it("offers an experiment candidate only its own provider as lead", async () => {
    // `switchThreadProviderInPlace` ignores experiment threads, so no other
    // provider's lead may be offered or confirmed.
    useExperimentStore.getState().upsertExperiment({
      id: "experiment-1",
      projectId: "project-1",
      title: "Try two approaches",
      prompt: "Implement the feature",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      candidates: [
        {
          threadId: "thread-1",
          agentKind: "codex",
          worktreePath: "/repo/one",
          worktreeBranch: "poracode/one",
          worktreeOwnerToken: "experiment-1:thread-1",
          worktreeState: "owned",
        },
      ],
      status: "running",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    } as Experiment);
    renderLeadDock();
    fireEvent.click(screen.getByRole("button", { name: "Model for Lead" }));
    const listbox = await screen.findByRole("listbox", { name: "Models" });
    expect(within(listbox).getByText("GPT-5.4")).toBeInTheDocument();
    expect(within(listbox).queryByText("Opus 5.5")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(switchThreadProviderInPlace).not.toHaveBeenCalled();
  });

  it("renders no hand-off button on the lead row", () => {
    renderLeadDock();
    expect(screen.queryByRole("button", { name: "Hand off to another lead…" })).toBeNull();
  });
});
