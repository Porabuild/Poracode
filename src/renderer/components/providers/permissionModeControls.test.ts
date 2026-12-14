// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { ComposerControl } from "@/renderer/components/thread/ThreadComposer";
import type { AgentCapability, ThreadConfig } from "@/shared/contracts";
import { isPlanModeControl } from "./composerControlBuilders";
import "./claude";
import "./codex";
import "./qoder";
import { getComposerControls } from "./providerComposer";

const base: AgentCapability = {
  models: [{ id: "model-a", label: "Model A" }],
  efforts: [],
  modelEfforts: {},
  modes: ["agent", "plan"],
  approvalPolicies: [],
  sandboxModes: [],
  supportsResume: false,
  supportsDirectInput: true,
  liveInputMode: "server",
  presentationMode: "gui",
  presentationModes: ["gui"],
  settingDefs: [],
};

// Claude-like: Auto plus Trusted plus restricted modes.
const claudeCaps: AgentCapability = {
  ...base,
  approvalPolicies: [
    { id: "default", label: "Default" },
    { id: "auto", label: "Auto mode" },
    { id: "acceptEdits", label: "Accept Edits" },
    { id: "dontAsk", label: "Don't Ask" },
    { id: "bypassPermissions", label: "Trusted" },
  ],
  defaultApprovalPolicy: "default",
  bypassPermissions: { approvalPolicy: "bypassPermissions" },
  autoApproval: { approvalPolicy: "auto" },
};

// Qoder-like: only Trusted outside the restricted modes.
const qoderCaps: AgentCapability = {
  ...base,
  modes: ["agent"],
  approvalPolicies: [
    { id: "default", label: "Default" },
    { id: "acceptEdits", label: "Accept Edits" },
    { id: "bypassPermissions", label: "Trusted" },
  ],
  defaultApprovalPolicy: "bypassPermissions",
  bypassPermissions: { approvalPolicy: "bypassPermissions" },
};

const codexCaps: AgentCapability = {
  ...base,
  approvalPolicies: [
    { id: "on-request", label: "On Request" },
    { id: "never", label: "Trusted" },
    { id: "untrusted", label: "Untrusted" },
  ],
  sandboxModes: [
    { id: "workspace-write", label: "Workspace Write" },
    { id: "read-only", label: "Read Only" },
    { id: "danger-full-access", label: "Full Access" },
  ],
  defaultApprovalPolicy: "on-request",
  defaultApprovalsReviewer: "auto_review",
  defaultSandboxMode: "workspace-write",
  bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
  autoApproval: {
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    sandboxMode: "workspace-write",
  },
};

type MenuControl = Extract<ComposerControl, { options: readonly unknown[] }>;
type ToggleControl = Extract<ComposerControl, { kind: "toggle" }>;

function build(
  kind: string,
  capabilities: AgentCapability,
  config: ThreadConfig,
  showAllPermissionModes?: boolean,
) {
  const onConfigChange = vi.fn<(patch: Partial<ThreadConfig>) => void>();
  const controls = getComposerControls(kind)!({
    capabilities,
    config,
    isDisabled: false,
    onConfigChange,
    presentationMode: "gui",
    ...(showAllPermissionModes !== undefined ? { showAllPermissionModes } : {}),
  });
  const permission = controls.find(
    (control) => "iconKind" in control && control.iconKind === "permission",
  );
  return { controls, permission, onConfigChange };
}

function menuOptions(control: ComposerControl | undefined) {
  const menu = control as MenuControl;
  return menu.options.map((option) =>
    typeof option === "string" ? { id: option, label: option } : option,
  );
}

describe("permission picker Auto/Trusted rule", () => {
  it("offers only Auto and Trusted with unified labels by default", () => {
    const { permission } = build("claude", claudeCaps, {
      model: "opus",
      approvalPolicy: "auto",
    });
    expect(menuOptions(permission)).toEqual([
      { id: "auto", label: "Auto" },
      { id: "bypassPermissions", label: "Trusted" },
    ]);
  });

  it("keeps the thread's current hidden policy with its native label", () => {
    const { permission } = build("claude", claudeCaps, {
      model: "opus",
      approvalPolicy: "acceptEdits",
    });
    expect(permission).toMatchObject({ value: "acceptEdits" });
    expect(menuOptions(permission).map((option) => option.label)).toEqual([
      "Auto",
      "Accept Edits",
      "Trusted",
    ]);
  });

  it("shows every native mode when the setting is on", () => {
    const { permission } = build(
      "claude",
      claudeCaps,
      { model: "opus", approvalPolicy: "auto" },
      true,
    );
    expect(menuOptions(permission).map((option) => option.label)).toEqual([
      "Default",
      "Auto",
      "Accept Edits",
      "Don't Ask",
      "Trusted",
    ]);
  });

  it("selects Auto when a new composer's provider default is hidden", () => {
    // Qoder uses the shared dropdown, which falls back to the declared default.
    const { permission } = build("qoder", claudeCaps, { model: "model-a" });
    expect(permission).toMatchObject({ value: "auto" });
    const shown = build("qoder", claudeCaps, { model: "model-a" }, true);
    expect(shown.permission).toMatchObject({ value: "default" });
  });

  it("keeps Plan reachable for the composer + menu after reshaping", () => {
    const { controls } = build("claude", claudeCaps, { model: "opus", mode: "plan" });
    expect(controls.filter(isPlanModeControl)).toHaveLength(1);
  });

  it("collapses Claude to a Trusted toggle on a model without Auto mode", () => {
    const { permission } = build("claude", claudeCaps, {
      model: "haiku",
      approvalPolicy: "bypassPermissions",
    });
    expect(permission).toMatchObject({ kind: "toggle", label: "Trusted", isSelected: true });
  });

  it("collapses a provider without Auto into a single Trusted toggle", () => {
    const { permission, onConfigChange } = build("qoder", qoderCaps, {
      model: "model-a",
      approvalPolicy: "bypassPermissions",
    });
    expect(permission).toMatchObject({
      kind: "toggle",
      label: "Trusted",
      isSelected: true,
      iconKind: "permission",
    });
    (permission as ToggleControl).onChange?.(false);
    expect(onConfigChange).toHaveBeenLastCalledWith({ approvalPolicy: "default" });
  });

  it("names the current hidden policy on an unselected Trusted toggle", () => {
    const { permission, onConfigChange } = build("qoder", qoderCaps, {
      model: "model-a",
      approvalPolicy: "acceptEdits",
    });
    expect(permission).toMatchObject({ kind: "toggle", label: "Accept Edits", isSelected: false });
    (permission as ToggleControl).onChange?.(true);
    expect(onConfigChange).toHaveBeenLastCalledWith({ approvalPolicy: "bypassPermissions" });
  });

  it("keeps the full dropdown for a provider without Auto when the setting is on", () => {
    const { permission } = build(
      "qoder",
      qoderCaps,
      { model: "model-a", approvalPolicy: "bypassPermissions" },
      true,
    );
    expect(menuOptions(permission).map((option) => option.label)).toEqual([
      "Default",
      "Accept Edits",
      "Trusted",
    ]);
  });

  it("limits Codex presets to Auto and Trusted plus the current preset", () => {
    const auto = build("codex", codexCaps, {
      model: "model-a",
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandboxMode: "workspace-write",
    });
    expect(menuOptions(auto.permission).map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "auto-review", label: "Auto" },
      { id: "full-access", label: "Trusted" },
    ]);

    const readOnly = build("codex", codexCaps, {
      model: "model-a",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxMode: "read-only",
    });
    expect(menuOptions(readOnly.permission).map((option) => option.id)).toEqual([
      "read-only",
      "auto-review",
      "full-access",
    ]);

    const all = build(
      "codex",
      codexCaps,
      { model: "model-a", approvalPolicy: "never", sandboxMode: "danger-full-access" },
      true,
    );
    expect(menuOptions(all.permission).map((option) => option.id)).toEqual([
      "default-permissions",
      "review-on-request",
      "read-only",
      "auto-review",
      "full-access",
    ]);
  });

  it("collapses Codex to a Trusted toggle when an older host omits autoApproval", () => {
    const legacyCodex = { ...codexCaps, autoApproval: undefined };
    const { permission, onConfigChange } = build("codex", legacyCodex, {
      model: "model-a",
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
    });
    expect(permission).toMatchObject({
      kind: "toggle",
      label: "Trusted",
      isSelected: true,
    });
    (permission as ToggleControl).onChange?.(false);
    expect(onConfigChange).toHaveBeenLastCalledWith({
      approvalPolicy: "",
      approvalsReviewer: "",
      sandboxMode: "",
    });
  });

  it("keeps all Codex presets when neither Auto nor Trusted is available", () => {
    const restrictedCodex = {
      ...codexCaps,
      autoApproval: undefined,
      sandboxModes: [
        { id: "read-only", label: "Read-only" },
        { id: "workspace-write", label: "Workspace" },
      ],
    };
    const { permission } = build("codex", restrictedCodex, {
      model: "model-a",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxMode: "read-only",
    });
    expect(menuOptions(permission).map((option) => option.id)).toEqual([
      "default-permissions",
      "review-on-request",
      "read-only",
      "auto-review",
    ]);
  });
});
