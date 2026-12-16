import { describe, expect, it, vi } from "vitest";
import {
  agentCapabilitySchema,
  type AgentStatus,
  type AgentStatusesResponse,
} from "@/shared/contracts";
import {
  resolveHostThreadLaunchDefaults,
  resolveHostThreadTitlePrompt,
} from "./threadLaunchConfig";

const LOCATION = { kind: "posix", path: "/repo" } as const;

function statuses(threadTitleCommands?: AgentStatus["capabilities"]["threadTitleCommands"]) {
  return {
    windows: [
      {
        kind: "fixture-agent",
        capabilities: threadTitleCommands ? { threadTitleCommands } : {},
      } as unknown as AgentStatus,
    ],
    wsl: [],
  } as unknown as AgentStatusesResponse;
}

describe("resolveHostThreadTitlePrompt", () => {
  it("applies the agent's declared title commands", async () => {
    const getAgentStatuses = vi.fn<(wslDistros: string[]) => Promise<AgentStatusesResponse>>(
      async () => statuses([{ command: "task" }]),
    );
    await expect(
      resolveHostThreadTitlePrompt(getAgentStatuses, "fixture-agent", LOCATION, "/task Ship it"),
    ).resolves.toBe("Ship it");
    expect(getAgentStatuses).toHaveBeenCalledWith([]);
  });

  it("skips the status read for ordinary prompts", async () => {
    const getAgentStatuses = vi.fn<(wslDistros: string[]) => Promise<AgentStatusesResponse>>(
      async () => statuses([{ command: "task" }]),
    );
    await expect(
      resolveHostThreadTitlePrompt(getAgentStatuses, "fixture-agent", LOCATION, "Ship it"),
    ).resolves.toBe("Ship it");
    expect(getAgentStatuses).not.toHaveBeenCalled();
  });

  it("keeps the prompt for undeclared agents and failed lookups", async () => {
    await expect(
      resolveHostThreadTitlePrompt(
        async () => statuses(),
        "fixture-agent",
        LOCATION,
        "/task Ship it",
      ),
    ).resolves.toBe("/task Ship it");
    await expect(
      resolveHostThreadTitlePrompt(
        async () => {
          throw new Error("supervisor down");
        },
        "fixture-agent",
        LOCATION,
        "/task Ship it",
      ),
    ).resolves.toBe("/task Ship it");
  });
});

describe("resolveHostThreadLaunchDefaults", () => {
  it("seeds surface default permissions when unattended is false and uses unrestricted bypass when omitted", async () => {
    const capabilities = agentCapabilitySchema.parse({
      presentationModes: ["gui"],
      presentationMode: "gui",
      approvalPolicies: [
        { id: "on-request", label: "On Request" },
        { id: "never", label: "Trusted" },
      ],
      sandboxModes: [
        { id: "workspace-write", label: "Workspace" },
        { id: "danger-full-access", label: "Full Access" },
      ],
      defaultApprovalPolicy: "never",
      defaultSandboxMode: "danger-full-access",
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
    });
    const getStatuses = async () =>
      ({
        fromCache: true,
        wsl: [],
        windows: [
          {
            kind: "fixture-agent",
            label: "Fixture",
            installed: true,
            authState: "authenticated",
            capabilities,
          },
        ],
      }) as unknown as AgentStatusesResponse;

    await expect(
      resolveHostThreadLaunchDefaults(getStatuses, "fixture-agent", LOCATION, undefined, {
        unattended: false,
      }),
    ).resolves.toEqual({
      presentationMode: "gui",
      config: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
    });

    await expect(
      resolveHostThreadLaunchDefaults(getStatuses, "fixture-agent", LOCATION),
    ).resolves.toEqual({
      presentationMode: "gui",
      config: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
    });
  });

  it("distinguishes declared Auto defaults from bypass permissions and resolves GUI surface capabilities when unattended", async () => {
    const autoDefaultCaps = agentCapabilitySchema.parse({
      presentationModes: ["terminal", "gui"],
      presentationMode: "terminal",
      approvalPolicies: [
        { id: "auto", label: "Auto" },
        { id: "bypassPermissions", label: "Trusted" },
      ],
      defaultApprovalPolicy: "auto",
      bypassPermissions: { approvalPolicy: "bypassPermissions" },
      autoApproval: { approvalPolicy: "auto" },
    });
    const dualSurfaceCaps = agentCapabilitySchema.parse({
      presentationModes: ["terminal", "gui"],
      presentationMode: "terminal",
      approvalPolicies: [{ id: "yolo", label: "YOLO" }],
      defaultApprovalPolicy: "yolo",
      bypassPermissions: { approvalPolicy: "yolo" },
      presentationCapabilities: {
        gui: {
          approvalPolicies: [{ id: "never", label: "Trusted" }],
          defaultApprovalPolicy: "never",
          bypassPermissions: { approvalPolicy: "never" },
        },
      },
    });
    const makeStatuses = (kind: string, caps: typeof autoDefaultCaps) => async () =>
      ({
        fromCache: true,
        wsl: [],
        windows: [
          {
            kind,
            label: "Fixture",
            installed: true,
            authState: "authenticated",
            capabilities: caps,
          },
        ],
      }) as unknown as AgentStatusesResponse;

    await expect(
      resolveHostThreadLaunchDefaults(
        makeStatuses("auto-agent", autoDefaultCaps),
        "auto-agent",
        LOCATION,
        undefined,
        { unattended: false },
      ),
    ).resolves.toEqual({
      presentationMode: "gui",
      config: { approvalPolicy: "auto" },
    });

    await expect(
      resolveHostThreadLaunchDefaults(
        makeStatuses("auto-agent", autoDefaultCaps),
        "auto-agent",
        LOCATION,
      ),
    ).resolves.toEqual({
      presentationMode: "gui",
      config: { approvalPolicy: "bypassPermissions" },
    });

    await expect(
      resolveHostThreadLaunchDefaults(
        makeStatuses("dual-agent", dualSurfaceCaps),
        "dual-agent",
        LOCATION,
      ),
    ).resolves.toEqual({
      presentationMode: "gui",
      config: { approvalPolicy: "never" },
    });
  });
});
