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
  modes: ["agent", "plan"],
  approvalPolicies: [
    { id: "default", label: "Default" },
    { id: "acceptEdits", label: "Accept Edits" },
    { id: "bypassPermissions", label: "Trusted" },
  ],
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  presentationModes: ["terminal", "gui"],
  defaultApprovalPolicy: "bypassPermissions",
  settingDefs: [],
};

function isModeControl(control: ComposerControl): boolean {
  return "iconKind" in control && control.iconKind === "mode";
}

describe("Qoder composer controls", () => {
  it("resolves a fresh draft to Bypass Permissions", () => {
    const agent = {
      kind: "qoder",
      label: "Qoder",
      installed: true,
      capabilities,
    } as AgentStatus;

    expect(resolveProviderDraftConfig(agent).approvalPolicy).toBe("bypassPermissions");
  });

  it("shows Work mode with a selected Trusted toggle by default", () => {
    const onConfigChange = vi.fn<(patch: Partial<ThreadConfig>) => void>();
    const controls = getComposerControls("qoder")?.({
      capabilities,
      config: { model: "auto", mode: "agent", approvalPolicy: "bypassPermissions" },
      isDisabled: false,
      onConfigChange,
      presentationMode: "gui",
    });

    expect(controls?.find(isModeControl)).toMatchObject({
      label: "Work",
      isSelected: false,
    });
    expect(
      controls?.find((control) => "iconKind" in control && control.iconKind === "permission"),
    ).toMatchObject({ kind: "toggle", label: "Trusted", isSelected: true });
  });

  it("keeps switching between Auto and Trusted from a saved Auto policy", () => {
    const config: ThreadConfig = { model: "auto", mode: "agent", approvalPolicy: "auto" };
    const probed: AgentCapability = {
      ...capabilities,
      approvalPolicies: [
        { id: "default", label: "Default" },
        { id: "acceptEdits", label: "Accept Edits" },
        { id: "auto", label: "Auto" },
        { id: "dontAsk", label: "Don't Ask" },
        { id: "never", label: "Bypass Permissions" },
      ],
      defaultApprovalPolicy: "never",
      bypassPermissions: { approvalPolicy: "never" },
      autoApproval: { approvalPolicy: "auto" },
    };
    for (const label of ["Auto", "Trusted", "Auto", "Trusted"]) {
      const controls = getComposerControls("qoder")?.({
        capabilities: probed,
        config,
        isDisabled: false,
        onConfigChange: (patch) => Object.assign(config, patch),
        presentationMode: "gui",
      });
      const permission = controls?.find(
        (control) => "iconKind" in control && control.iconKind === "permission",
      );
      expect(permission).toMatchObject({ kind: "toggle", label, isSelected: label === "Trusted" });
      if (permission?.kind === "toggle") permission.onChange?.(!permission.isSelected);
      expect(config.approvalPolicy).toBe(label === "Auto" ? "never" : "auto");
    }
  });

  it("keeps Plan as the alternate mode", () => {
    const controls = getComposerControls("qoder")?.({
      capabilities,
      config: { model: "auto", mode: "plan", approvalPolicy: "default" },
      isDisabled: false,
      onConfigChange: vi.fn<(patch: Partial<ThreadConfig>) => void>(),
      presentationMode: "gui",
    });

    expect(controls?.find(isModeControl)).toMatchObject({
      label: "Plan",
      isSelected: true,
    });
  });
});
