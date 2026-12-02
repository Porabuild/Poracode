import { describe, expect, it } from "vitest";
import type { AgentStatus } from "@/shared/contracts";
import { composerRuntimeRequirement } from "../composerRuntimeRequirement";
import "./index";

function statusWith(cli: { installed: boolean; version?: string }, acpInstalled = false) {
  return {
    kind: "antigravity",
    installed: true,
    runtimeVariants: {
      cli: { installed: cli.installed, ...(cli.version ? { version: cli.version } : {}) },
      acp: { installed: acpInstalled },
    },
  } as unknown as AgentStatus;
}

describe("Antigravity GUI runtime prerequisite", () => {
  it("offers an inline Antigravity update for users below the built-in ACP minimum", () => {
    for (const version of ["1.4.9", "1.5.0", "1.5.3"]) {
      const requirement = composerRuntimeRequirement(
        statusWith({ installed: true, version }),
        "gui",
      );
      expect(requirement).toBeDefined();
      expect(requirement?.registryAgentId).toBeUndefined();
      expect(requirement?.installLabel).toBeUndefined();
      expect(requirement?.updateAgentBinary?.minVersion).toBe("1.5.4");
      expect(requirement?.updateAgentBinary?.label.message).toBe("Update");
      expect(requirement?.updateAgentBinary?.pendingLabel?.message).toBe("Updating");
      expect(requirement?.description.message).toContain("Antigravity");
      expect(requirement?.description.message).not.toMatch(/\bagy\b/i);
      expect(requirement?.description.message).toContain("GUI chats");
      expect(requirement?.title?.message).toBe("Update required");
    }
  });

  it("offers no requirement once the CLI is new enough or Chat is already viable", () => {
    for (const version of ["1.5.4", "1.5.14", "2.0.0"]) {
      expect(
        composerRuntimeRequirement(statusWith({ installed: true, version }), "gui"),
      ).toBeUndefined();
    }
    expect(
      composerRuntimeRequirement(statusWith({ installed: true, version: "1.5.0" }, true), "gui"),
    ).toBeUndefined();
  });

  it("stays silent for terminal, a missing CLI, or an undetected CLI version", () => {
    expect(
      composerRuntimeRequirement(statusWith({ installed: true, version: "1.5.0" }), "terminal"),
    ).toBeUndefined();
    expect(composerRuntimeRequirement(statusWith({ installed: false }), "gui")).toBeUndefined();
    expect(composerRuntimeRequirement(statusWith({ installed: true }), "gui")).toBeUndefined();
  });
});
