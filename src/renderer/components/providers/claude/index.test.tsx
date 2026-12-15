// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { AgentCapability } from "@/shared/contracts";
import { getComposerControls } from "../providerComposer";
import type { ComposerControl } from "@/renderer/components/thread/ThreadComposer";
import "./index";

const capabilities = {
  models: [
    { id: "claude-fable-5-1", label: "Fable 5.1" },
    { id: "claude-opus-5", label: "Opus 5" },
    { id: "claude-fable-5", label: "Fable 5" },
    { id: "haiku", label: "Haiku" },
  ],
  efforts: ["low", "medium", "high", "xHigh", "max"],
  defaultEffort: "medium",
  modelEfforts: {
    "claude-fable-5-1": ["low", "medium", "high", "xHigh", "max"],
    "claude-opus-5": ["low", "medium", "high", "xHigh", "max"],
    "claude-fable-5": ["low", "medium", "high", "xHigh", "max"],
    haiku: [],
  },
  workflowModels: ["claude-fable-5-1", "claude-opus-5", "claude-fable-5"],
  workflowLabel: "Ultracode",
  modes: ["agent", "plan"],
  approvalPolicies: [
    { id: "default", label: "Default" },
    { id: "auto", label: "Auto mode" },
    { id: "bypassPermissions", label: "Trusted" },
  ],
  bypassPermissions: { approvalPolicy: "bypassPermissions" },
  autoApproval: { approvalPolicy: "auto" },
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  settingDefs: [],
} as AgentCapability;

function isPermissionControl(
  control: ComposerControl,
): control is ComposerControl & { iconKind: "permission" } {
  return "iconKind" in control && control.iconKind === "permission";
}

describe("Claude composer controls", () => {
  it("allows auto permissions for Opus 5", () => {
    const controls = getComposerControls("claude")?.({
      capabilities,
      config: { model: "claude-opus-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });

    const permission = controls?.find(isPermissionControl);
    expect(permission && "options" in permission ? permission.options : []).toContainEqual({
      id: "auto",
      label: "Auto",
    });
  });

  it("allows auto permissions for Fable 5.1 and future Fable 5.2", () => {
    for (const model of ["claude-fable-5-1", "claude-fable-5-2", "claude-opus-5-1"]) {
      const controls = getComposerControls("claude")?.({
        capabilities,
        config: { model },
        isDisabled: false,
        onConfigChange: () => undefined,
        showAllPermissionModes: true,
      });

      const permission = controls?.find(isPermissionControl);
      expect(permission && "options" in permission ? permission.options : []).toContainEqual({
        id: "auto",
        label: "Auto",
      });
    }
  });

  it("allows auto permissions for Fable 5", () => {
    const controls = getComposerControls("claude")?.({
      capabilities,
      config: { model: "claude-fable-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });

    const permission = controls?.find(isPermissionControl);
    expect(permission && "options" in permission ? permission.options : []).toContainEqual({
      id: "auto",
      label: "Auto",
    });
  });

  it("filters auto permissions for Haiku", () => {
    const controls = getComposerControls("claude")?.({
      capabilities,
      config: { model: "haiku", approvalPolicy: "auto" },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });

    const permission = controls?.find(isPermissionControl);
    expect(permission && "options" in permission ? permission.options : []).not.toContainEqual({
      id: "auto",
      label: "Auto",
    });
    expect(permission && "value" in permission ? permission.value : undefined).toBe(
      "bypassPermissions",
    );
  });

  it("shows a single Trusted toggle for Haiku when restricted modes are hidden", () => {
    const controls = getComposerControls("claude")?.({
      capabilities,
      config: { model: "haiku", approvalPolicy: "bypassPermissions" },
      isDisabled: false,
      onConfigChange: () => undefined,
    });

    expect(controls?.find(isPermissionControl)).toMatchObject({
      kind: "toggle",
      label: "Trusted",
      isSelected: true,
    });
  });

  it("honors defaultApprovalPolicy when config.approvalPolicy is unset", () => {
    const withDefault = { ...capabilities, defaultApprovalPolicy: "default" };
    const hidden = getComposerControls("claude")?.({
      capabilities: withDefault,
      config: { model: "claude-opus-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
    });
    expect(hidden?.find(isPermissionControl)).toMatchObject({
      kind: "toggle",
      label: "Auto",
      isSelected: false,
    });

    const shown = getComposerControls("claude")?.({
      capabilities: withDefault,
      config: { model: "claude-opus-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });
    expect(shown?.find(isPermissionControl)).toMatchObject({ value: "default" });
  });

  it("uses the Claude composer controls for profile-backed Claude providers", () => {
    const controls = getComposerControls("claude:work")?.({
      capabilities,
      config: { model: "claude-fable-5-1" },
      isDisabled: false,
      onConfigChange: () => undefined,
    });

    expect(controls?.some(isPermissionControl)).toBe(true);
  });
});
