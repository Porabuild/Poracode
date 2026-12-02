import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { msg } from "@lingui/core/macro";
import type { AgentStatus, Project, UpdateAgentBinaryResult } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { toast } from "@heroui/react";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { ThreadRuntimeInstallDock } from "./ThreadRuntimeInstallDock";

const host = vi.hoisted(() => ({
  installAcpRegistryAgent: vi.fn<(input: unknown) => Promise<{ installed: [] }>>(),
  updateAgentBinary: vi.fn<(input: unknown) => Promise<UpdateAgentBinaryResult>>(),
  recordRegistryInstalls: vi.fn<(...args: unknown[]) => void>(),
  rediscoverAgents:
    vi.fn<(...args: unknown[]) => Promise<{ windows: AgentStatus[]; wsl: AgentStatus[] }>>(),
}));
const resolveHost = vi.hoisted(() => vi.fn<(key?: string) => typeof host>(() => host));
vi.mock("../providers/settings/agentManagementHost", () => ({
  agentManagementHostForConnection: resolveHost,
}));

afterEach(() => vi.clearAllMocks());
const requirement = {
  description: msg`Not installed`,
  installLabel: msg`Install ACP`,
  registryAgentId: "fixture-runtime",
};
const updateRequirement = {
  title: msg`Update required`,
  description: msg`Update Antigravity to 1.5.4 or newer to use GUI chats.`,
  updateAgentBinary: {
    label: msg`Update`,
    pendingLabel: msg`Updating`,
    minVersion: "1.5.4",
  },
};
const status = { kind: "fixture", label: "Fixture", envKind: "windows" } as AgentStatus;
const project = { id: "project", location: { kind: "windows", path: "C:\\repo" } } as Project;

describe("composer runtime installation", () => {
  it.each([undefined, "paired-host"])(
    "installs on project host %s, then detects the same environment",
    async (remoteServerId) => {
      host.installAcpRegistryAgent.mockResolvedValue({ installed: [] });
      host.rediscoverAgents.mockResolvedValue({ windows: [], wsl: [] });
      render(
        <ThreadRuntimeInstallDock
          requirement={requirement}
          agentStatus={status}
          project={{
            ...project,
            ...(remoteServerId ? { remoteServerId } : {}),
          }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Install ACP" }));
      await waitFor(() => expect(host.rediscoverAgents).toHaveBeenCalledOnce());
      expect(resolveHost).toHaveBeenCalledWith(remoteServerId);
      expect(host.installAcpRegistryAgent).toHaveBeenCalledExactlyOnceWith({
        agentId: "fixture-runtime",
        target: { kind: "native" },
      });
      expect(host.rediscoverAgents).toHaveBeenCalledWith([], {
        agentKinds: ["fixture"],
        envs: [{ kind: "native" }],
      });
    },
  );

  it("keeps pending through WSL detection and prevents duplicate installs", async () => {
    const detection = Promise.withResolvers<{ windows: AgentStatus[]; wsl: AgentStatus[] }>();
    host.installAcpRegistryAgent.mockResolvedValue({ installed: [] });
    host.rediscoverAgents.mockReturnValue(detection.promise);
    render(
      <ThreadRuntimeInstallDock
        requirement={requirement}
        agentStatus={{
          ...status,
          envKind: "wsl",
          envDistro: "Ubuntu",
        }}
        project={project}
      />,
    );
    const button = screen.getByRole("button", { name: "Install ACP" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() =>
      expect(host.rediscoverAgents).toHaveBeenCalledWith(["Ubuntu"], {
        agentKinds: ["fixture"],
        envs: [{ kind: "wsl", distro: "Ubuntu" }],
      }),
    );
    expect(host.installAcpRegistryAgent).toHaveBeenCalledOnce();
    expect(button).toBeDisabled();
    detection.resolve({ windows: [], wsl: [] });
    await waitFor(() => expect(button).not.toBeDisabled());
  });

  it("renders informational requirements as guidance without an action button", () => {
    render(
      <ThreadRuntimeInstallDock
        requirement={{
          title: msg`Update required`,
          description: msg`Update Antigravity to 1.5.4 or newer to use GUI chats.`,
        }}
        agentStatus={status}
        project={project}
      />,
    );
    expect(screen.getByText("Update required")).toBeInTheDocument();
    expect(
      screen.getByText("Update Antigravity to 1.5.4 or newer to use GUI chats."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(host.installAcpRegistryAgent).not.toHaveBeenCalled();
    expect(host.updateAgentBinary).not.toHaveBeenCalled();
  });

  it.each([undefined, "paired-host"])(
    "updates the agent binary on project host %s and refreshes the matching environment",
    async (remoteServerId) => {
      const success = vi.spyOn(toast, "success").mockImplementation(() => undefined as never);
      try {
        host.updateAgentBinary.mockResolvedValue({ ok: true, strategy: "built-in" });
        host.rediscoverAgents.mockResolvedValue({
          windows: [
            {
              ...status,
              installed: true,
              version: "1.5.18",
              runtimeVariants: {
                cli: { installed: true, version: "1.5.18" },
                acp: { installed: true },
              },
            } as unknown as AgentStatus,
          ],
          wsl: [],
        });
        render(
          <ThreadRuntimeInstallDock
            requirement={updateRequirement}
            agentStatus={status}
            project={{
              ...project,
              ...(remoteServerId ? { remoteServerId } : {}),
            }}
          />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Update" }));
        await waitFor(() => expect(host.rediscoverAgents).toHaveBeenCalledOnce());
        expect(resolveHost).toHaveBeenCalledWith(remoteServerId);
        expect(host.updateAgentBinary).toHaveBeenCalledExactlyOnceWith({
          agentKind: "fixture",
          envKind: "windows",
        });
        expect(host.rediscoverAgents).toHaveBeenCalledWith([], {
          agentKinds: ["fixture"],
          envs: [{ kind: "native" }],
        });
        expect(success).toHaveBeenCalledWith("Fixture updated to v1.5.18.");
      } finally {
        success.mockRestore();
      }
    },
  );

  it("keeps binary update pending through WSL rediscovery and prevents duplicate runs", async () => {
    const detection = Promise.withResolvers<{ windows: AgentStatus[]; wsl: AgentStatus[] }>();
    host.updateAgentBinary.mockResolvedValue({ ok: true, strategy: "built-in" });
    host.rediscoverAgents.mockReturnValue(detection.promise);
    render(
      <ThreadRuntimeInstallDock
        requirement={updateRequirement}
        agentStatus={{
          ...status,
          envKind: "wsl",
          envDistro: "Ubuntu",
        }}
        project={project}
      />,
    );
    const button = screen.getByRole("button", { name: "Update" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() =>
      expect(host.rediscoverAgents).toHaveBeenCalledWith(["Ubuntu"], {
        agentKinds: ["fixture"],
        envs: [{ kind: "wsl", distro: "Ubuntu" }],
      }),
    );
    expect(host.updateAgentBinary).toHaveBeenCalledExactlyOnceWith({
      agentKind: "fixture",
      envKind: "wsl",
      wslDistro: "Ubuntu",
    });
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Updating");
    detection.resolve({
      windows: [],
      wsl: [
        {
          ...status,
          envKind: "wsl",
          envDistro: "Ubuntu",
          installed: true,
          version: "1.5.18",
        } as AgentStatus,
      ],
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Update" })).not.toBeDisabled());
  });

  it("reports binary update failure and skips rediscovery", async () => {
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => undefined as never);
    try {
      host.updateAgentBinary.mockResolvedValue({
        ok: false,
        strategy: "built-in",
        output: "network offline",
      });
      render(
        <ThreadRuntimeInstallDock
          requirement={updateRequirement}
          agentStatus={status}
          project={project}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Update" }));
      await waitFor(() =>
        expect(danger).toHaveBeenCalledWith("Unable to update Fixture: network offline"),
      );
      expect(host.rediscoverAgents).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Update" })).not.toBeDisabled();
    } finally {
      danger.mockRestore();
    }
  });

  it("surfaces an error if the binary still sits below minVersion after an exit-0 update", async () => {
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => undefined as never);
    const success = vi.spyOn(toast, "success").mockImplementation(() => undefined as never);
    try {
      host.updateAgentBinary.mockResolvedValue({
        ok: true,
        strategy: "built-in",
        output: "Already on latest channel 1.5.2",
      });
      host.rediscoverAgents.mockResolvedValue({
        windows: [
          {
            ...status,
            installed: true,
            version: "1.5.2",
            runtimeVariants: {
              cli: { installed: true, version: "1.5.2" },
              acp: { installed: false },
            },
          } as unknown as AgentStatus,
        ],
        wsl: [],
      });
      render(
        <ThreadRuntimeInstallDock
          requirement={updateRequirement}
          agentStatus={status}
          project={project}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Update" }));
      await waitFor(() =>
        expect(danger).toHaveBeenCalledWith(
          "Unable to update Fixture: Already on latest channel 1.5.2",
        ),
      );
      expect(success).not.toHaveBeenCalled();
    } finally {
      danger.mockRestore();
      success.mockRestore();
    }
  });

  it("shows installation refusal and lets the user retry without claiming detection", async () => {
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => undefined as never);
    try {
      host.installAcpRegistryAgent.mockRejectedValue(new Error("Fixture settings refused"));
      render(
        <ThreadRuntimeInstallDock
          requirement={requirement}
          agentStatus={status}
          project={project}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Install ACP" }));
      await waitFor(() => expect(danger).toHaveBeenCalledWith("Fixture settings refused"));
      expect(host.rediscoverAgents).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Install ACP" })).not.toBeDisabled();
    } finally {
      danger.mockRestore();
    }
  });

  it("toasts danger instead of success when rediscovery omits the updated target status", async () => {
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => undefined as never);
    const success = vi.spyOn(toast, "success").mockImplementation(() => undefined as never);
    const onUpdatingChange = vi.fn<(updating: boolean) => void>();
    try {
      host.updateAgentBinary.mockResolvedValue({ ok: true, strategy: "built-in" });
      host.rediscoverAgents.mockResolvedValue({ windows: [], wsl: [] });
      render(
        <ThreadRuntimeInstallDock
          requirement={updateRequirement}
          agentStatus={status}
          project={project}
          onUpdatingChange={onUpdatingChange}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Update" }));
      await waitFor(() => expect(danger).toHaveBeenCalledWith("Unable to update Fixture."));
      expect(success).not.toHaveBeenCalled();
      expect(onUpdatingChange).toHaveBeenNthCalledWith(1, true);
      expect(onUpdatingChange).toHaveBeenLastCalledWith(false);
    } finally {
      danger.mockRestore();
      success.mockRestore();
    }
  });

  it("disables the action button when a paired remote host is offline", () => {
    useRemoteServersStore.setState((state) => ({
      ...state,
      runtime: {
        ...state.runtime,
        "offline-host": { status: "offline", projects: [], threads: [] },
      },
    }));
    try {
      render(
        <ThreadRuntimeInstallDock
          requirement={updateRequirement}
          agentStatus={status}
          project={{ ...project, remoteServerId: "offline-host" }}
        />,
      );
      expect(screen.getByRole("button", { name: "Update" })).toBeDisabled();
    } finally {
      useRemoteServersStore.setState((state) => {
        const nextRuntime = { ...state.runtime };
        delete nextRuntime["offline-host"];
        return { ...state, runtime: nextRuntime };
      });
    }
  });
});
