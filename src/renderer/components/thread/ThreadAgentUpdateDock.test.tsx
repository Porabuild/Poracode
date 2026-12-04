import type { ReactNode } from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { msg } from "@lingui/core/macro";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type {
  AcpRegistryListResult,
  AgentCapability,
  AgentStatusesResponse,
  AgentStatus,
  Project,
} from "@/shared/contracts";

const toastMock = vi.hoisted(() => ({
  danger: vi.fn<(message: string) => void>(),
  success: vi.fn<(message: string) => void>(),
}));

vi.mock("@heroui/react", () => ({
  Button: (props: {
    children?: ReactNode | ((state: { isPending?: boolean | undefined }) => ReactNode);
    isDisabled?: boolean;
    isPending?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" disabled={props.isDisabled} onClick={props.onPress}>
      {typeof props.children === "function"
        ? props.children({ isPending: props.isPending })
        : props.children}
    </button>
  ),
  toast: toastMock,
}));

const bridgeMock = vi.hoisted(() => ({
  getLatestAgentVersion:
    vi.fn<(payload: unknown) => Promise<{ version?: string; source?: string }>>(),
  listAcpRegistry: vi.fn<() => Promise<AcpRegistryListResult>>(),
  refreshAgentStatuses: vi.fn<(...args: unknown[]) => Promise<AgentStatusesResponse>>(),
  updateAcpRegistryAgent: vi.fn<() => Promise<{ installed: [] }>>(),
  updateAgentBinary: vi.fn<(payload: unknown) => Promise<{ ok: boolean; output?: string }>>(),
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridgeMock,
}));

const runAgentInstallCommandMock = vi.hoisted(() =>
  vi.fn<
    (input: {
      command: string;
      label: string;
      onCommandComplete?: (exitCode: number) => void;
      purpose?: string;
    }) => boolean
  >(),
);

vi.mock("@/renderer/actions/agentLoginActions", () => ({
  runAgentInstallCommand: runAgentInstallCommandMock,
}));

import "@/renderer/components/providers/grok";
import "@/renderer/components/providers/antigravity";
import { registerCombinedRuntimeUpdates } from "@/renderer/components/providers/providerComposer";
import { resetAcpRegistryListingCache } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import { ThreadAgentUpdateDock } from "./ThreadAgentUpdateDock";

const project: Project = {
  id: "project",
  name: "Project",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: "2026-07-31T00:00:00.000Z",
};

const wslProject: Project = {
  ...project,
  location: {
    kind: "wsl",
    distro: "OtherDistro",
    linuxPath: "/home/demo/repo",
    uncPath: "\\\\wsl.localhost\\OtherDistro\\home\\demo\\repo",
  },
};

const capabilities: AgentCapability = {
  models: [{ id: "auto", label: "Auto" }],
  efforts: [],
  modelEfforts: {},
  modes: ["agent"],
  approvalPolicies: [],
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "server",
  presentationMode: "gui",
  settingDefs: [],
};

const sdkStatus: AgentStatus = {
  kind: "grok",
  label: "Grok Build SDK",
  installed: true,
  version: "2026.07.09-a3815c0",
  update: { builtIn: { binary: "cursor-agent", args: ["update"] } },
  authState: "authenticated",
  envKind: "windows",
  capabilities: { ...capabilities, runtimeLabel: "SDK" },
  runtimeVariants: {
    acp: {
      presentationMode: "gui",
      installed: true,
      version: "2026.07.09-a3815c0",
      authState: "authenticated",
      authUsesProviderLogin: true,
      capabilities: { ...capabilities, runtimeLabel: "ACP" },
    },
    sdk: {
      presentationMode: "gui",
      installed: true,
      version: "1.0.38",
      installationSource: "global-npm",
      authState: "authenticated",
      authUsesProviderLogin: false,
      capabilities: { ...capabilities, runtimeLabel: "SDK" },
    },
  },
};

function antigravityStatus(cliVersion: string, acpVersion: string): AgentStatus {
  return {
    kind: "antigravity",
    label: "Antigravity",
    installed: true,
    version: cliVersion,
    authState: "authenticated",
    envKind: "windows",
    capabilities,
    runtimeVariants: {
      cli: {
        presentationMode: "terminal",
        installed: true,
        version: cliVersion,
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities: { ...capabilities, presentationMode: "terminal", liveInputMode: "terminal" },
      },
      acp: {
        presentationMode: "gui",
        installed: true,
        version: acpVersion,
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities,
      },
    },
  };
}

describe("ThreadAgentUpdateDock", () => {
  beforeEach(() => {
    resetAcpRegistryListingCache();
    bridgeMock.getLatestAgentVersion
      .mockReset()
      .mockResolvedValue({ version: "1.0.40", source: "npm" });
    bridgeMock.listAcpRegistry.mockReset().mockResolvedValue({
      version: "1.0.0",
      agents: [
        {
          id: "fixture-acp-runtime",
          name: "Fixture ACP Runtime",
          version: "1.1.0",
          description: "Registry runtime fixture",
          distribution: { npx: { package: "fixture-acp-runtime" } },
        },
      ],
    });
    bridgeMock.refreshAgentStatuses.mockReset().mockResolvedValue({
      windows: [],
      wsl: [],
      fromCache: false,
    });
    bridgeMock.updateAcpRegistryAgent.mockReset().mockResolvedValue({ installed: [] });
    bridgeMock.updateAgentBinary.mockReset().mockResolvedValue({ ok: true });
    runAgentInstallCommandMock.mockReset().mockReturnValue(true);
    toastMock.danger.mockReset();
    toastMock.success.mockReset();
  });

  it("shows and updates the selected Cursor SDK runtime instead of Cursor ACP", async () => {
    const updatedSdk = {
      ...sdkStatus,
      runtimeVariants: {
        ...sdkStatus.runtimeVariants,
        sdk: {
          ...sdkStatus.runtimeVariants!.sdk!,
          version: "1.0.40",
        },
      },
    };
    bridgeMock.refreshAgentStatuses.mockResolvedValue({
      windows: [updatedSdk],
      wsl: [],
      fromCache: false,
    });
    render(<ThreadAgentUpdateDock agentStatus={sdkStatus} project={project} />);

    expect(
      await screen.findByText(/Grok Build SDK: Local · v1\.0\.38 → v1\.0\.40/u),
    ).toBeInTheDocument();
    expect(screen.queryByText(/2026\.07\.09/u)).toBeNull();
    expect(bridgeMock.getLatestAgentVersion).toHaveBeenCalledWith({
      agentKind: "grok",
      npmPackage: {
        name: "@cursor/sdk",
        minVersion: "1.0.38",
        maxExclusiveMajor: 2,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "Grok Build SDK",
        command: expect.stringContaining("npm install -g '@cursor/sdk@1.0.40'"),
        purpose: "update",
      }),
    );
    expect(bridgeMock.updateAgentBinary).not.toHaveBeenCalled();

    await act(async () => {
      runAgentInstallCommandMock.mock.calls[0]?.[0].onCommandComplete?.(0);
    });

    expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledWith([], {
      agentKinds: ["grok"],
      envs: [{ kind: "native" }],
    });
    expect(toastMock.success).toHaveBeenCalledWith("Grok Build SDK updated to v1.0.40.");
    expect(toastMock.danger).not.toHaveBeenCalled();
  });

  it("does not report a Cursor SDK update that left the installed version unchanged", async () => {
    bridgeMock.refreshAgentStatuses.mockResolvedValue({
      windows: [sdkStatus],
      wsl: [],
      fromCache: false,
    });
    render(<ThreadAgentUpdateDock agentStatus={sdkStatus} project={project} />);

    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await act(async () => {
      runAgentInstallCommandMock.mock.calls[0]?.[0].onCommandComplete?.(0);
    });

    expect(toastMock.danger).toHaveBeenCalledWith("Unable to update Grok Build SDK.");
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("reports a Cursor SDK background update that exits non-zero", async () => {
    render(<ThreadAgentUpdateDock agentStatus={sdkStatus} project={project} />);

    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await act(async () => {
      runAgentInstallCommandMock.mock.calls[0]?.[0].onCommandComplete?.(1);
    });

    expect(toastMock.danger).toHaveBeenCalledWith("Unable to update Grok Build SDK.");
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(bridgeMock.refreshAgentStatuses).not.toHaveBeenCalled();
  });

  it("updates the Grok binary behind the selected ACP presentation", async () => {
    bridgeMock.getLatestAgentVersion.mockResolvedValue({
      version: "2.0.9",
      source: "version-url",
    });
    render(
      <ThreadAgentUpdateDock
        agentStatus={{
          kind: "grok",
          label: "Grok Build",
          installed: true,
          authState: "authenticated",
          version: "2.0.8",
          envKind: "windows",
          capabilities: { ...capabilities, runtimeLabel: "ACP" },
          update: { builtIn: { binary: "grok", args: ["update"] } },
        }}
        project={project}
      />,
    );

    expect(await screen.findByText(/Grok Build: Local · v2\.0\.8 → v2\.0\.9/u)).toBeInTheDocument();
    expect(bridgeMock.getLatestAgentVersion).toHaveBeenCalledWith({ agentKind: "grok" });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await vi.waitFor(() =>
      expect(bridgeMock.updateAgentBinary).toHaveBeenCalledWith({
        agentKind: "grok",
        envKind: "windows",
      }),
    );
    expect(runAgentInstallCommandMock).not.toHaveBeenCalled();
  });

  it("rechecks the selected composer project distro even when its installed version matches", async () => {
    const status: AgentStatus = {
      kind: "grok",
      label: "Grok Build",
      installed: true,
      authState: "authenticated",
      version: "1.0.98",
      capabilities,
      envKind: "windows",
      update: { builtIn: { binary: "grok", args: ["update"] } },
    };
    bridgeMock.getLatestAgentVersion
      .mockResolvedValueOnce({ version: "2.0.9", source: "version-url" })
      .mockResolvedValueOnce({ version: "1.0.100", source: "version-url" });
    const view = render(<ThreadAgentUpdateDock agentStatus={status} project={project} />);
    expect(await screen.findByText(/→ v2\.0\.9/u)).toBeInTheDocument();
    view.rerender(<ThreadAgentUpdateDock agentStatus={status} project={wslProject} />);
    expect(screen.queryByText(/→ v2\.0\.9/u)).toBeNull();
    expect(await screen.findByText(/→ v1\.0\.100/u)).toBeInTheDocument();
    expect(bridgeMock.getLatestAgentVersion).toHaveBeenNthCalledWith(2, {
      agentKind: "grok",
      wslDistro: "OtherDistro",
    });
  });

  it("surfaces an error instead of claiming success when a binary update exits 0 without advancing the version", async () => {
    const geminiStatus: AgentStatus = {
      kind: "gemini",
      label: "Gemini",
      installed: true,
      authState: "authenticated",
      version: "0.69.0",
      executablePath: "/opt/homebrew/bin/gemini",
      envKind: "posix",
      capabilities,
      update: { npm: "@google/gemini-cli", brew: "gemini-cli" },
    };
    bridgeMock.getLatestAgentVersion.mockResolvedValue({ version: "0.70.0", source: "npm" });
    bridgeMock.updateAgentBinary.mockResolvedValue({
      ok: true,
      output: "Warning: gemini-cli 0.69.0 already installed",
    });
    bridgeMock.refreshAgentStatuses.mockResolvedValue({
      windows: [geminiStatus],
      wsl: [],
      fromCache: false,
    });

    render(<ThreadAgentUpdateDock agentStatus={geminiStatus} project={project} />);

    expect(await screen.findByText(/v0\.69\.0 → v0\.70\.0/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await vi.waitFor(() =>
      expect(toastMock.danger).toHaveBeenCalledWith(
        "Unable to update Gemini: Warning: gemini-cli 0.69.0 already installed",
      ),
    );
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("shows and updates the Antigravity CLI runtime through one composer action", async () => {
    // Antigravity Chat ships inside the agy CLI, so the combined update is the
    // single binary row — the retired registry artifact never joins the action.
    const installed = antigravityStatus("1.2.0", "1.0.0");
    bridgeMock.getLatestAgentVersion.mockResolvedValue({ version: "1.3.0", source: "npm" });
    bridgeMock.refreshAgentStatuses.mockResolvedValue({
      windows: [antigravityStatus("1.3.0", "1.3.0")],
      wsl: [],
      fromCache: false,
    });

    render(<ThreadAgentUpdateDock agentStatus={installed} project={project} />);

    expect(await screen.findByText(/Antigravity v1\.2\.0 → v1\.3\.0/u)).toBeInTheDocument();
    expect(screen.queryByText(/Antigravity ACP/u)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Update" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await vi.waitFor(() => {
      expect(bridgeMock.updateAgentBinary).toHaveBeenCalledWith({
        agentKind: "antigravity",
        envKind: "windows",
      });
    });
    expect(bridgeMock.updateAcpRegistryAgent).not.toHaveBeenCalled();
    expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledWith([], {
      agentKinds: ["antigravity"],
      envs: [{ kind: "native" }],
    });
    await vi.waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Antigravity updated."));
  });

  it("keeps Updating visible until combined runtime probing finishes after a streamed version update", async () => {
    const installed = antigravityStatus("1.2.0", "1.0.0");
    delete installed.envKind;
    const refreshed = antigravityStatus("1.3.0", "1.1.0");
    const onUpdatingChange = vi.fn<(updating: boolean) => void>();
    let finishProbe!: (result: AgentStatusesResponse) => void;
    bridgeMock.getLatestAgentVersion.mockResolvedValue({ version: "1.3.0", source: "npm" });
    bridgeMock.refreshAgentStatuses.mockReturnValue(
      new Promise((resolve) => {
        finishProbe = resolve;
      }),
    );
    const view = render(
      <ThreadAgentUpdateDock
        agentStatus={installed}
        project={project}
        onUpdatingChange={onUpdatingChange}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await vi.waitFor(() => expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledOnce());
    view.rerender(
      <ThreadAgentUpdateDock
        agentStatus={refreshed}
        project={project}
        onUpdatingChange={onUpdatingChange}
      />,
    );

    expect(screen.getByRole("button", { name: /Updating/u })).toBeDisabled();
    expect(onUpdatingChange).toHaveBeenLastCalledWith(true);
    expect(toastMock.success).not.toHaveBeenCalled();
    await act(async () => {
      view.rerender(
        <ThreadAgentUpdateDock
          agentStatus={{ ...refreshed, envKind: "wsl", envDistro: "OtherDistro" }}
          project={wslProject}
          onUpdatingChange={onUpdatingChange}
        />,
      );
    });
    expect(screen.queryByRole("button", { name: /Updating/u })).not.toBeInTheDocument();
    view.rerender(
      <ThreadAgentUpdateDock
        agentStatus={refreshed}
        project={project}
        onUpdatingChange={onUpdatingChange}
      />,
    );
    expect(screen.getByRole("button", { name: /Updating/u })).toBeDisabled();
    await act(async () => finishProbe({ windows: [refreshed], wsl: [], fromCache: false }));
    expect(screen.queryByRole("button", { name: /Updating/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update" })).not.toBeInTheDocument();
    expect(onUpdatingChange).toHaveBeenLastCalledWith(false);
    expect(toastMock.success).toHaveBeenCalledWith("Antigravity updated.");
  });

  it("keeps Updating visible until single runtime probing finishes after a streamed version update", async () => {
    const installed = { ...sdkStatus };
    delete installed.envKind;
    const refreshed = {
      ...sdkStatus,
      runtimeVariants: {
        ...sdkStatus.runtimeVariants,
        sdk: { ...sdkStatus.runtimeVariants!.sdk!, version: "1.0.40" },
      },
    };
    const onUpdatingChange = vi.fn<(updating: boolean) => void>();
    let finishProbe!: (result: AgentStatusesResponse) => void;
    bridgeMock.refreshAgentStatuses.mockReturnValue(
      new Promise((resolve) => {
        finishProbe = resolve;
      }),
    );
    const view = render(
      <ThreadAgentUpdateDock
        agentStatus={installed}
        project={project}
        onUpdatingChange={onUpdatingChange}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await act(async () => runAgentInstallCommandMock.mock.calls[0]?.[0].onCommandComplete?.(0));
    expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledOnce();
    view.rerender(
      <ThreadAgentUpdateDock
        agentStatus={refreshed}
        project={project}
        onUpdatingChange={onUpdatingChange}
      />,
    );

    expect(screen.getByRole("button", { name: /Updating/u })).toBeDisabled();
    expect(onUpdatingChange).toHaveBeenLastCalledWith(true);
    expect(toastMock.success).not.toHaveBeenCalled();
    await act(async () => {
      view.rerender(
        <ThreadAgentUpdateDock
          agentStatus={{ ...refreshed, envKind: "wsl", envDistro: "OtherDistro" }}
          project={wslProject}
          onUpdatingChange={onUpdatingChange}
        />,
      );
    });
    expect(screen.queryByRole("button", { name: /Updating/u })).not.toBeInTheDocument();
    view.rerender(
      <ThreadAgentUpdateDock
        agentStatus={refreshed}
        project={project}
        onUpdatingChange={onUpdatingChange}
      />,
    );
    expect(screen.getByRole("button", { name: /Updating/u })).toBeDisabled();
    await act(async () => finishProbe({ windows: [refreshed], wsl: [], fromCache: false }));
    expect(screen.queryByRole("button", { name: /Updating/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update" })).not.toBeInTheDocument();
    expect(onUpdatingChange).toHaveBeenLastCalledWith(false);
    expect(toastMock.success).toHaveBeenCalledWith("Grok Build SDK updated to v1.0.40.");
  });

  it("surfaces no Antigravity update when the CLI is current but a cached Chat version is behind", async () => {
    // Statuses cached before the registry artifact's retirement can carry a
    // separately versioned Chat runtime variant. There is no separate Chat
    // artifact left to update, so the stale variant must not raise a row.
    bridgeMock.getLatestAgentVersion.mockResolvedValue({ version: "1.3.0", source: "npm" });

    render(
      <ThreadAgentUpdateDock agentStatus={antigravityStatus("1.3.0", "1.0.0")} project={project} />,
    );

    await vi.waitFor(() => expect(bridgeMock.getLatestAgentVersion).toHaveBeenCalled());
    // Flush the probe resolution and the re-render it triggers before reading
    // the empty outcome — absence assertions are meaningless before that.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.queryByText(/Antigravity v1\./u)).toBeNull();
    expect(screen.queryByText(/Antigravity ACP/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  });

  it("reuses one registry listing across dock remounts", async () => {
    // listAcpRegistry runs the supervisor's registry auto-update sweep, so it
    // must not fire again every time the composer dock mounts. No built-in
    // provider still probes a registry channel here — Antigravity's retired
    // with the artifact — so a fixture provider carries one for this test.
    const kind = "fixture-registry-runtime";
    registerCombinedRuntimeUpdates(kind, () => [
      {
        id: "acp",
        label: msg`Fixture ACP`,
        installed: true,
        installedVersion: "1.0.0",
        channel: { kind: "acp-registry", agentId: "fixture-acp-runtime" },
      },
    ]);
    const registryRuntimeStatus: AgentStatus = {
      kind,
      label: "Fixture Runtime",
      installed: true,
      version: "1.0.0",
      authState: "authenticated",
      envKind: "windows",
      capabilities,
    };

    const first = render(
      <ThreadAgentUpdateDock agentStatus={registryRuntimeStatus} project={project} />,
    );
    await screen.findByText(/Fixture ACP v1\.0\.0 → v1\.1\.0/u);
    await vi.waitFor(() => expect(bridgeMock.listAcpRegistry).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<ThreadAgentUpdateDock agentStatus={registryRuntimeStatus} project={project} />);
    await screen.findByText(/Fixture ACP v1\.0\.0 → v1\.1\.0/u);

    expect(bridgeMock.listAcpRegistry).toHaveBeenCalledTimes(1);
  });

  it("clears the composer updating state when a combined update dock unmounts", async () => {
    const onUpdatingChange = vi.fn<(updating: boolean) => void>();
    bridgeMock.getLatestAgentVersion.mockResolvedValue({ version: "1.3.0", source: "npm" });
    bridgeMock.updateAgentBinary.mockImplementation(() => new Promise(() => {}));
    const view = render(
      <ThreadAgentUpdateDock
        agentStatus={antigravityStatus("1.2.0", "1.0.0")}
        project={project}
        onUpdatingChange={onUpdatingChange}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await vi.waitFor(() => expect(onUpdatingChange).toHaveBeenLastCalledWith(true));

    view.unmount();

    expect(onUpdatingChange).toHaveBeenLastCalledWith(false);
  });
});
