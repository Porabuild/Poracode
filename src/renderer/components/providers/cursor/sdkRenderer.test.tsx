// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { AgentCapability, ThreadConfig } from "@/shared/contracts";
import { getComposerControls } from "../providerComposer";
import "../grok";

const sdkCapabilities: AgentCapability = {
  runtimeLabel: "SDK",
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: ["agent", "plan"],
  approvalPolicies: [
    { id: "default", label: "Auto-review" },
    { id: "never", label: "Allow All Tools" },
  ],
  sandboxModes: [
    { id: "workspace-write", label: "Workspace Sandbox" },
    { id: "danger-full-access", label: "No Sandbox" },
  ],
  defaultApprovalPolicy: "never",
  defaultSandboxMode: "danger-full-access",
  bypassPermissions: {
    approvalPolicy: "never",
    sandboxMode: "danger-full-access",
  },
  supportsResume: true,
  supportsDirectInput: false,
  liveInputMode: "server",
  presentationMode: "gui",
  settingDefs: [],
};

function permissionToggle(
  config: ThreadConfig,
  onConfigChange: (patch: Partial<ThreadConfig>) => void,
) {
  const controls = getComposerControls("grok")?.({
    capabilities: sdkCapabilities,
    config,
    isDisabled: false,
    onConfigChange,
    presentationMode: "gui",
  });
  const permission = controls?.find(
    (control) => "iconKind" in control && control.iconKind === "permission",
  );
  if (!permission || permission.kind !== "toggle") {
    throw new Error("Grok Build SDK permission toggle was not registered.");
  }
  return permission;
}

describe("Grok Build SDK composer controls", () => {
  it("does not duplicate the active structured runtime in the composer", () => {
    const controls = getComposerControls("grok")?.({
      capabilities: sdkCapabilities,
      config: { model: "auto" },
      isDisabled: false,
      onConfigChange: () => undefined,
      presentationMode: "gui",
    });

    expect(controls?.some((control) => control.kind === "static")).toBe(false);
  });

  it("enables and displays full access only when both SDK safety controls bypass", () => {
    const onConfigChange = vi.fn<(patch: Partial<ThreadConfig>) => void>();
    const supervised = permissionToggle(
      {
        model: "auto",
        approvalPolicy: "never",
        sandboxMode: "workspace-write",
      },
      onConfigChange,
    );

    expect(supervised.isSelected).toBe(false);
    expect(supervised.label).toBe("Auto-review");
    supervised.onChange?.(true);
    expect(onConfigChange).toHaveBeenCalledWith({
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
    });

    const unrestricted = permissionToggle(
      {
        model: "auto",
        approvalPolicy: "never",
        sandboxMode: "danger-full-access",
      },
      onConfigChange,
    );
    expect(unrestricted.isSelected).toBe(true);
    expect(unrestricted.label).toBe("Full access");
  });

  it("restores the SDK's safe defaults when full access is disabled", () => {
    const onConfigChange = vi.fn<(patch: Partial<ThreadConfig>) => void>();
    const permission = permissionToggle(
      {
        model: "auto",
        approvalPolicy: "never",
        sandboxMode: "danger-full-access",
      },
      onConfigChange,
    );

    permission.onChange?.(false);
    expect(onConfigChange).toHaveBeenCalledWith({
      approvalPolicy: "default",
      sandboxMode: "workspace-write",
    });
  });
});
