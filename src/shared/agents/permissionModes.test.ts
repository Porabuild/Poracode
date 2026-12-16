import { describe, expect, it } from "vitest";
import { agentCapabilitySchema, type AgentCapability } from "@/shared/contracts";
import {
  classifyApprovalPolicy,
  classifyPermissionConfig,
  composerPermissionCapabilities,
  resolveAutoApproval,
  resolveComposerDefaultApprovalPolicy,
  resolveTrustedApprovalPolicy,
  visibleApprovalPolicies,
} from "./permissionModes";

function caps(overrides: Partial<AgentCapability>): AgentCapability {
  return { ...agentCapabilitySchema.parse({}), ...overrides };
}

// A provider with restricted modes, an Auto mode, and a full bypass.
const withAuto = caps({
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
});

// A provider whose only non-restricted mode is the full bypass.
const trustedOnly = caps({
  approvalPolicies: [
    { id: "default", label: "Default" },
    { id: "acceptEdits", label: "Accept Edits" },
    { id: "bypassPermissions", label: "Trusted" },
  ],
  defaultApprovalPolicy: "acceptEdits",
  bypassPermissions: { approvalPolicy: "bypassPermissions" },
});

describe("permission mode classification", () => {
  it("classifies auto, trusted, and restricted policies", () => {
    expect(classifyApprovalPolicy(withAuto, "auto")).toBe("auto");
    expect(classifyApprovalPolicy(withAuto, "bypassPermissions")).toBe("trusted");
    // Don't Ask is in the shared bypass vocabulary but is not the provider's bypass.
    expect(classifyApprovalPolicy(withAuto, "dontAsk")).toBe("restricted");
    expect(classifyApprovalPolicy(withAuto, "default")).toBe("restricted");
    expect(classifyApprovalPolicy(withAuto, undefined)).toBe("restricted");
  });

  it("honors a declared bypass whose id looks like another provider's Auto", () => {
    // Kimi's Chat surface: `never` asks when needed, `auto` never asks.
    const kimiGui = caps({
      approvalPolicies: [
        { id: "default", label: "Default" },
        { id: "never", label: "Ask When Needed" },
        { id: "auto", label: "Trusted" },
      ],
      bypassPermissions: { approvalPolicy: "auto", preferDeclaredApprovalPolicy: true },
      autoApproval: { approvalPolicy: "never" },
    });
    expect(resolveTrustedApprovalPolicy(kimiGui)).toBe("auto");
    expect(classifyApprovalPolicy(kimiGui, "never")).toBe("auto");
    expect(classifyApprovalPolicy(kimiGui, "auto")).toBe("trusted");
  });

  it("ignores an Auto declaration the surface does not advertise", () => {
    const missing = caps({ ...trustedOnly, autoApproval: { approvalPolicy: "auto" } });
    expect(resolveAutoApproval(missing)).toBeUndefined();
    expect(classifyApprovalPolicy(missing, "auto")).toBe("restricted");
  });

  it("classifies complete configs against declared reviewer and sandbox layers", () => {
    const codexLike = caps({
      approvalPolicies: [
        { id: "on-request", label: "On Request" },
        { id: "never", label: "Trusted" },
      ],
      sandboxModes: [
        { id: "workspace-write", label: "Workspace Write" },
        { id: "read-only", label: "Read Only" },
        { id: "danger-full-access", label: "Full Access" },
      ],
      defaultApprovalsReviewer: "auto_review",
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
      autoApproval: {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxMode: "workspace-write",
      },
    });
    const auto = { approvalPolicy: "on-request", sandboxMode: "workspace-write" };
    expect(classifyPermissionConfig(codexLike, { ...auto, approvalsReviewer: "auto_review" })).toBe(
      "auto",
    );
    // An absent reviewer is the provider's default reviewer.
    expect(classifyPermissionConfig(codexLike, auto)).toBe("auto");
    expect(classifyPermissionConfig(codexLike, { ...auto, approvalsReviewer: "user" })).toBe(
      "restricted",
    );
    expect(classifyPermissionConfig(codexLike, { ...auto, sandboxMode: "read-only" })).toBe(
      "restricted",
    );
    expect(
      classifyPermissionConfig(codexLike, {
        approvalPolicy: "never",
        sandboxMode: "danger-full-access",
      }),
    ).toBe("trusted");
    expect(
      classifyPermissionConfig(codexLike, { approvalPolicy: "never", sandboxMode: "read-only" }),
    ).toBe("restricted");
    // An omitted sandboxModes list accepts any declared sandbox, so declared
    // Auto/Trusted sandboxes still have to match.
    const withoutSandboxList = caps({ ...codexLike, sandboxModes: [] });
    expect(
      classifyPermissionConfig(withoutSandboxList, {
        approvalPolicy: "never",
        sandboxMode: "danger-full-access",
      }),
    ).toBe("trusted");
    expect(
      classifyPermissionConfig(withoutSandboxList, {
        approvalPolicy: "never",
        sandboxMode: "read-only",
      }),
    ).toBe("restricted");
    expect(
      classifyPermissionConfig(withoutSandboxList, {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxMode: "read-only",
      }),
    ).toBe("restricted");
  });
});

describe("visible approval policies", () => {
  it("shows only Auto and Trusted by default, keeping advertised order", () => {
    expect(
      visibleApprovalPolicies(withAuto, withAuto.approvalPolicies, "auto", false).map((p) => p.id),
    ).toEqual(["auto", "bypassPermissions"]);
  });

  it("keeps the thread's current restricted policy so its posture stays visible", () => {
    expect(
      visibleApprovalPolicies(withAuto, withAuto.approvalPolicies, "acceptEdits", false).map(
        (p) => p.id,
      ),
    ).toEqual(["auto", "acceptEdits", "bypassPermissions"]);
  });

  it("shows every mode when the setting is on", () => {
    expect(
      visibleApprovalPolicies(withAuto, withAuto.approvalPolicies, "auto", true).map((p) => p.id),
    ).toEqual(withAuto.approvalPolicies.map((p) => p.id));
  });

  it("never empties a picker for a provider without Auto or Trusted", () => {
    const neither = caps({
      approvalPolicies: [
        { id: "default", label: "Default" },
        { id: "acceptEdits", label: "Accept Edits" },
      ],
    });
    expect(visibleApprovalPolicies(neither, neither.approvalPolicies, "default", false)).toEqual(
      neither.approvalPolicies,
    );
  });
});

describe("composer default approval policy", () => {
  it("moves a hidden default to Trusted when declared and falls back to Auto", () => {
    expect(resolveComposerDefaultApprovalPolicy(withAuto, false)).toBe("bypassPermissions");
    const autoOnly = caps({ ...withAuto, bypassPermissions: undefined });
    // Remove Trusted from approvalPolicies to verify fallback to Auto.
    expect(
      resolveComposerDefaultApprovalPolicy(
        {
          ...autoOnly,
          approvalPolicies: autoOnly.approvalPolicies.filter(
            (policy) => policy.id !== "bypassPermissions" && policy.id !== "dontAsk",
          ),
        },
        false,
      ),
    ).toBe("auto");
  });

  it("moves a hidden default to Trusted when there is no Auto", () => {
    expect(resolveComposerDefaultApprovalPolicy(trustedOnly, false)).toBe("bypassPermissions");
  });

  it("keeps the provider default when it is visible or the setting is on", () => {
    expect(resolveComposerDefaultApprovalPolicy(withAuto, true)).toBe("default");
    expect(
      resolveComposerDefaultApprovalPolicy({ ...withAuto, defaultApprovalPolicy: "auto" }, false),
    ).toBe("auto");
    expect(
      resolveComposerDefaultApprovalPolicy(
        { ...withAuto, defaultApprovalPolicy: "bypassPermissions" },
        false,
      ),
    ).toBe("bypassPermissions");
  });

  it("applies Trusted companions (dropping restricted reviewer) or Auto companions when Trusted is absent", () => {
    const layered = caps({
      approvalPolicies: [
        { id: "on-request", label: "On Request" },
        { id: "never", label: "Trusted" },
      ],
      defaultApprovalPolicy: "untrusted",
      defaultApprovalsReviewer: "user",
      defaultSandboxMode: "read-only",
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
      autoApproval: {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxMode: "workspace-write",
      },
    });
    const resolvedTrusted = composerPermissionCapabilities(layered, false);
    expect(resolvedTrusted).toMatchObject({
      defaultApprovalPolicy: "never",
      defaultSandboxMode: "danger-full-access",
    });
    expect(resolvedTrusted.defaultApprovalsReviewer).toBeUndefined();
    expect(composerPermissionCapabilities(layered, true)).toBe(layered);

    const autoOnlyLayered = caps({
      ...layered,
      approvalPolicies: [{ id: "on-request", label: "On Request" }],
      bypassPermissions: undefined,
    });
    expect(composerPermissionCapabilities(autoOnlyLayered, false)).toMatchObject({
      defaultApprovalPolicy: "on-request",
      defaultApprovalsReviewer: "auto_review",
      defaultSandboxMode: "workspace-write",
    });
  });

  it("does not classify a restricted sandbox as Trusted when danger-full-access is disallowed", () => {
    const enterprise = caps({
      approvalPolicies: [
        { id: "on-request", label: "On Request" },
        { id: "never", label: "Trusted" },
      ],
      sandboxModes: [
        { id: "read-only", label: "Read-only" },
        { id: "workspace-write", label: "Workspace" },
      ],
      defaultApprovalPolicy: "on-request",
      defaultApprovalsReviewer: "user",
      defaultSandboxMode: "read-only",
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
      autoApproval: {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxMode: "workspace-write",
      },
    });
    expect(
      classifyPermissionConfig(enterprise, {
        approvalPolicy: "never",
        sandboxMode: "read-only",
      }),
    ).toBe("restricted");
    // Omitted sandboxMode inherits defaultSandboxMode ("read-only").
    expect(
      classifyPermissionConfig(enterprise, {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
      }),
    ).toBe("restricted");
    // When defaultApprovalPolicy already matches auto.approvalPolicy but companions are restricted,
    // composerPermissionCapabilities still upgrades the companions to the Auto posture.
    expect(composerPermissionCapabilities(enterprise, false)).toMatchObject({
      defaultApprovalPolicy: "on-request",
      defaultApprovalsReviewer: "auto_review",
      defaultSandboxMode: "workspace-write",
    });
    expect(resolveTrustedApprovalPolicy(enterprise)).toBeUndefined();
    expect(
      resolveComposerDefaultApprovalPolicy(
        { ...enterprise, defaultApprovalPolicy: "untrusted" },
        false,
      ),
    ).toBe("on-request");
    // When trusted sandbox is not advertised, composerPermissionCapabilities does not inject it.
    const noAuto = { ...enterprise, autoApproval: undefined, defaultApprovalPolicy: "untrusted" };
    expect(composerPermissionCapabilities(noAuto, false).defaultSandboxMode).toBe("read-only");
  });
});
