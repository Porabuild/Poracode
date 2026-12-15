// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { ComposerControl } from "@/renderer/components/thread/ThreadComposer";
import { resolveProviderDraftConfig } from "@/renderer/components/thread/threadDraftViewHelpers";
import type { AgentCapability, AgentStatus, ThreadConfig } from "@/shared/contracts";
import { getComposerControls } from "../providerComposer";
import "./index";

const capabilities: AgentCapability = {
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: ["agent"],
  approvalPolicies: [
    { id: "auto", label: "Auto" },
    { id: "ask", label: "Ask" },
    { id: "bypassPermissions", label: "Trusted" },
  ],
  bypassPermissions: { approvalPolicy: "bypassPermissions" },
  autoApproval: { approvalPolicy: "auto" },
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  presentationModes: ["terminal", "gui"],
  defaultApprovalPolicy: "bypassPermissions",
  settingDefs: [],
};

function isMenuControl(
  control: ComposerControl,
): control is Extract<ComposerControl, { kind?: "menu" }> {
  return control.kind === undefined || control.kind === "menu";
}

function isModeControl(control: ComposerControl): boolean {
  return "iconKind" in control && control.iconKind === "mode";
}

describe("fx composer controls", () => {
  it("resolves a fresh draft to Trusted", () => {
    const agent = {
      kind: "fx",
      label: "fx",
      installed: true,
      capabilities,
    } as AgentStatus;

    expect(resolveProviderDraftConfig(agent).approvalPolicy).toBe("bypassPermissions");
  });

  it("switches Auto and Trusted with a toggle by default", () => {
    const onConfigChange = vi.fn<(patch: Partial<ThreadConfig>) => void>();
    const controls = getComposerControls("fx")?.({
      capabilities,
      config: { model: "spacexai/grok-4.7", mode: "agent", approvalPolicy: "auto" },
      isDisabled: false,
      onConfigChange,
      presentationMode: "gui",
    });

    expect(controls?.find(isModeControl)).toBeUndefined();
    const permission = controls?.find(
      (control) => "iconKind" in control && control.iconKind === "permission",
    );
    expect(permission).toMatchObject({ kind: "toggle", label: "Auto", isSelected: false });
    if (permission?.kind === "toggle") permission.onChange?.(true);
    expect(onConfigChange).toHaveBeenLastCalledWith({ approvalPolicy: "bypassPermissions" });
  });

  it("shows every permission mode and no plan/mode toggle when all modes are on", () => {
    const controls = getComposerControls("fx")?.({
      capabilities,
      config: { model: "spacexai/grok-4.7", mode: "agent", approvalPolicy: "auto" },
      isDisabled: false,
      onConfigChange: vi.fn<(patch: Partial<ThreadConfig>) => void>(),
      presentationMode: "gui",
      showAllPermissionModes: true,
    });

    expect(controls?.find(isModeControl)).toBeUndefined();
    expect(
      controls?.find((control) => isMenuControl(control) && control.iconKind === "permission"),
    ).toMatchObject({
      value: "auto",
      options: [
        { id: "auto", label: "Auto" },
        { id: "ask", label: "Ask" },
        { id: "bypassPermissions", label: "Trusted" },
      ],
    });
  });
});
