import { describe, expect, it } from "vitest";
import type { AgentStatus, Project } from "@/shared/contracts";
import {
  canUpdateCursorSdk,
  cursorSdkInstallCommand,
  cursorRuntimeInstallState,
  cursorRuntimeSlots,
  cursorSdkUpdateCommand,
} from "./cursorRuntimeInstall";
import { availableRuntimeInstallOptions } from "./nativeAgentRuntimes";

function offeredRuntimes(agentStatus: AgentStatus | undefined): string[] {
  return availableRuntimeInstallOptions(cursorRuntimeSlots, agentStatus).map((option) => option.id);
}

function status(
  sdk: boolean,
  sdkOptions?: { version?: string; installationSource?: string },
): AgentStatus {
  const capabilities = {
    models: [],
    efforts: [],
    modelEfforts: {},
    modes: ["agent" as const],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: false,
    liveInputMode: "server" as const,
    presentationMode: "gui" as const,
    settingDefs: [],
  };
  return {
    kind: "cursor",
    label: "Grok Build SDK",
    installed: sdk,
    authState: "authenticated",
    capabilities,
    runtimeVariants: {
      sdk: {
        presentationMode: "gui",
        installed: sdk,
        ...(sdkOptions?.version ? { version: sdkOptions.version } : {}),
        ...(sdkOptions?.installationSource
          ? { installationSource: sdkOptions.installationSource }
          : {}),
        authState: "authenticated",
        authUsesProviderLogin: false,
        capabilities,
      },
    },
  };
}

const posixProject: Project = {
  id: "project",
  name: "Project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-07-27T00:00:00.000Z",
};

describe("Grok Build SDK installation", () => {
  it("offers only the SDK until installed", () => {
    expect(offeredRuntimes(undefined)).toEqual(["sdk"]);
    expect(offeredRuntimes(status(false))).toEqual(["sdk"]);
    expect(offeredRuntimes(status(true))).toEqual([]);
  });

  it("does not mistake an older installed CLI for an SDK package", () => {
    const legacy = { ...status(true), runtimeVariants: undefined };
    expect(cursorRuntimeInstallState(legacy)).toEqual({ sdkInstalled: false });
    expect(offeredRuntimes(legacy)).toEqual(["sdk"]);
  });

  it("installs the public SDK in the global package root discovered by the worker", () => {
    expect(cursorSdkInstallCommand(posixProject)).toContain("npm install -g '@cursor/sdk@^1.5.3'");
  });

  it("reports the detected SDK version and source", () => {
    const installed = status(true, { version: "1.0.31", installationSource: "global-npm" });
    expect(cursorRuntimeInstallState(installed)).toEqual({
      sdkInstalled: true,
      sdkVersion: "1.0.31",
      sdkInstallationSource: "global-npm",
    });
  });

  it("updates managed npm and pnpm SDK installs within the supported 1.x range", () => {
    const npmStatus = status(true, { installationSource: "global-npm" });
    const pnpmStatus = status(true, { installationSource: "global-pnpm" });
    const projectStatus = status(true, { installationSource: "project" });

    expect(canUpdateCursorSdk(npmStatus)).toBe(true);
    expect(cursorSdkUpdateCommand(npmStatus, posixProject, "1.5.3")).toContain(
      "npm install -g '@cursor/sdk@1.5.3'",
    );
    expect(canUpdateCursorSdk(pnpmStatus)).toBe(true);
    expect(cursorSdkUpdateCommand(pnpmStatus, posixProject, "v1.5.3")).toContain(
      "pnpm add -g '@cursor/sdk@1.5.3'",
    );
    expect(canUpdateCursorSdk(projectStatus)).toBe(false);
    expect(cursorSdkUpdateCommand(projectStatus, posixProject, "1.5.3")).toBeUndefined();
    // A range that the installed release already satisfies is not an update, and
    // a version outside the supported window must not be interpolated into a shell.
    expect(cursorSdkUpdateCommand(npmStatus, posixProject, "^1.0.38")).toBeUndefined();
    expect(cursorSdkUpdateCommand(npmStatus, posixProject, "1.0.37")).toBeUndefined();
    expect(cursorSdkUpdateCommand(npmStatus, posixProject, "2.0.0")).toBeUndefined();
    expect(cursorSdkUpdateCommand(npmStatus, posixProject, "1.5.3; rm -rf /")).toBeUndefined();
  });

  it("updates global installs the discovery reports as inferred or explicit", () => {
    // A Node prefix of its own (~/.local, nvm, fnm, volta, Homebrew) matches a
    // filesystem candidate before the `npm root -g` probe runs, so the source is
    // never "global-npm". Requiring the probe sources left the update action
    // dead and the agent updater refreshed the CLI instead of the SDK.
    for (const installationSource of ["global-inferred", "global-explicit"]) {
      const globalStatus = status(true, { installationSource });
      expect(canUpdateCursorSdk(globalStatus)).toBe(true);
      expect(cursorSdkUpdateCommand(globalStatus, posixProject, "1.5.3")).toContain(
        "npm install -g '@cursor/sdk@1.5.3'",
      );
    }

    for (const installationSource of ["configured", "node-path"]) {
      const scopedStatus = status(true, { installationSource });
      expect(canUpdateCursorSdk(scopedStatus)).toBe(false);
      expect(cursorSdkUpdateCommand(scopedStatus, posixProject, "1.5.3")).toBeUndefined();
    }
  });
});
