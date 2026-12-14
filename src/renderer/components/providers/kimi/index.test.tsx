// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { ComposerControl } from "@/renderer/components/thread/ThreadComposer";
import type { AgentCapability, ThreadConfig } from "@/shared/contracts";
import { getComposerControls } from "../providerComposer";
import "./index";

const capabilities: AgentCapability = {
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: ["agent", "plan"],
  approvalPolicies: [
    { id: "default", label: "Default" },
    { id: "yolo", label: "Ask When Needed" },
    { id: "auto", label: "Trusted" },
  ],
  bypassPermissions: { approvalPolicy: "auto", preferDeclaredApprovalPolicy: true },
  autoApproval: { approvalPolicy: "yolo" },
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  presentationModes: ["terminal", "gui"],
  settingDefs: [],
};

function isMenuControl(
  control: ComposerControl,
): control is Extract<ComposerControl, { kind?: "menu" }> {
  return control.kind === undefined || control.kind === "menu";
}

function isPermissionMenuControl(
  control: ComposerControl,
): control is Extract<ComposerControl, { kind?: "menu" }> {
  return isMenuControl(control) && control.iconKind === "permission";
}

describe("Kimi composer controls", () => {
  it("labels Ask When Needed as Auto and Never Ask as Trusted", () => {
    const onConfigChange = vi.fn<(patch: Partial<ThreadConfig>) => void>();
    const controls = getComposerControls("kimi")?.({
      capabilities,
      config: { model: "", mode: "agent", approvalPolicy: "default" },
      isDisabled: false,
      onConfigChange,
      presentationMode: "gui",
    });

    // Default stays visible because it is the thread's current mode.
    const permission = controls?.find(isPermissionMenuControl);
    expect(permission).toMatchObject({
      value: "default",
      options: [
        { id: "default", label: "Default" },
        { id: "yolo", label: "Auto" },
        { id: "auto", label: "Trusted" },
      ],
    });

    permission?.onChange?.("auto");
    expect(onConfigChange).toHaveBeenCalledWith({ approvalPolicy: "auto" });
  });
});
