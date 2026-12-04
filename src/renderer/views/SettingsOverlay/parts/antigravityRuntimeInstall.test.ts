// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { AgentCapability, AgentStatus } from "@/shared/contracts";
import { antigravityRuntimeSlots } from "./antigravityRuntimeInstall";
import { availableRuntimeInstallOptions } from "./nativeAgentRuntimes";

const capabilities: AgentCapability = {
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: ["agent"],
  approvalPolicies: [],
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  settingDefs: [],
};

function status(cli: boolean, acp: boolean): AgentStatus {
  return {
    kind: "antigravity",
    label: "Antigravity",
    installed: cli || acp,
    authState: "authenticated",
    capabilities,
    runtimeVariants: {
      cli: {
        presentationMode: "terminal",
        installed: cli,
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities,
      },
      acp: {
        presentationMode: "gui",
        installed: acp,
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities: { ...capabilities, presentationMode: "gui", liveInputMode: "server" },
      },
    },
  };
}

describe("Antigravity runtime install options", () => {
  it("offers only the CLI install when nothing is detected", () => {
    // Antigravity Chat ships inside the agy CLI (`agy acp`); the retired
    // registry artifact must never appear as an install offer again.
    const options = availableRuntimeInstallOptions(antigravityRuntimeSlots, undefined);
    expect(options.map((o) => o.id)).toEqual(["cli"]);
    expect(options.every((o) => o.registryAgentId === undefined)).toBe(true);
  });

  it("offers nothing when the CLI is already installed", () => {
    // A CLI older than the Chat minimum has no separate Chat install either:
    // the chat surface arrives by updating the CLI, not installing anything.
    expect(availableRuntimeInstallOptions(antigravityRuntimeSlots, status(true, false))).toEqual(
      [],
    );
  });

  it("offers only the CLI when a cached status still carries the Chat runtime", () => {
    // A status cached before the registry artifact's retirement can still read
    // as Chat-installed without the CLI. Detection like that must not resurrect
    // a registry install — the only offer is the CLI shell command.
    const options = availableRuntimeInstallOptions(antigravityRuntimeSlots, status(false, true));
    expect(options.map((o) => o.id)).toEqual(["cli"]);
    expect(options.every((o) => o.registryAgentId === undefined)).toBe(true);
  });
});
