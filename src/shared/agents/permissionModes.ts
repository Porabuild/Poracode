import type { AgentCapability, AutoApproval } from "@/shared/contracts";
import { resolveUnrestrictedPermissionConfig } from "./unrestrictedPermissions";

/**
 * Provider-agnostic classification behind the composer permission picker.
 *
 * - `trusted`: the provider's full-bypass approval policy (never asks), as
 *   resolved by `resolveUnrestrictedPermissionConfig`.
 * - `auto`: the provider's declared `capabilities.autoApproval` posture, where
 *   the agent or an automatic reviewer approves safe actions and escalates
 *   only risky ones.
 * - `restricted`: every other mode (Default, Accept Edits, Read-only, …).
 *
 * With the "Show all permission modes" setting off (the default), pickers show
 * only Auto and Trusted, plus the thread's current policy when it is a
 * restricted one, so an existing thread never silently changes posture.
 * Native clients mirror these rules; keep them data-driven.
 */
export type PermissionModeKind = "auto" | "trusted" | "restricted";

export type PermissionModeCapabilities = Pick<
  AgentCapability,
  | "approvalPolicies"
  | "sandboxModes"
  | "bypassPermissions"
  | "autoApproval"
  | "defaultApprovalPolicy"
>;

function advertises(capabilities: PermissionModeCapabilities, id: string | undefined): boolean {
  return id !== undefined && capabilities.approvalPolicies.some((policy) => policy.id === id);
}

/** The advertised full-bypass ("Trusted") approval-policy id, if any. */
export function resolveTrustedApprovalPolicy(
  capabilities: PermissionModeCapabilities,
): string | undefined {
  const policy = resolveUnrestrictedPermissionConfig(capabilities).approvalPolicy;
  return advertises(capabilities, policy) ? policy : undefined;
}

/** The provider's declared Auto posture when its approval policy is advertised. */
export function resolveAutoApproval(
  capabilities: PermissionModeCapabilities,
): AutoApproval | undefined {
  const auto = capabilities.autoApproval;
  if (!auto || !advertises(capabilities, auto.approvalPolicy)) return undefined;
  // A provider that declares the same id for both postures keeps it Trusted.
  if (auto.approvalPolicy === resolveTrustedApprovalPolicy(capabilities)) return undefined;
  return auto;
}

/**
 * Classify one approval-policy id. Providers whose Auto posture also pins a
 * reviewer or sandbox classify complete configs with
 * {@link classifyPermissionConfig}; a bare id only matches its policy.
 */
export function classifyApprovalPolicy(
  capabilities: PermissionModeCapabilities,
  policy: string | undefined,
): PermissionModeKind {
  if (policy !== undefined && policy === resolveTrustedApprovalPolicy(capabilities)) {
    return "trusted";
  }
  if (policy !== undefined && policy === resolveAutoApproval(capabilities)?.approvalPolicy) {
    return "auto";
  }
  return "restricted";
}

/**
 * Classify a complete permission config (approval policy plus the optional
 * reviewer and sandbox layers). Declared Auto/Trusted companion fields must
 * match; an absent reviewer counts as the provider's default reviewer.
 */
export function classifyPermissionConfig(
  capabilities: PermissionModeCapabilities &
    Pick<AgentCapability, "defaultApprovalsReviewer" | "defaultSandboxMode">,
  config: { approvalPolicy?: string; approvalsReviewer?: string; sandboxMode?: string },
): PermissionModeKind {
  const sandbox = config.sandboxMode || capabilities.defaultSandboxMode;
  const trusted = resolveTrustedApprovalPolicy(capabilities);
  const trustedSandbox = capabilities.bypassPermissions?.sandboxMode;
  if (
    trusted !== undefined &&
    config.approvalPolicy === trusted &&
    (!trustedSandbox || capabilities.sandboxModes.length === 0 || sandbox === trustedSandbox)
  ) {
    return "trusted";
  }
  const auto = resolveAutoApproval(capabilities);
  if (auto && config.approvalPolicy === auto.approvalPolicy) {
    const reviewer = config.approvalsReviewer || capabilities.defaultApprovalsReviewer;
    const reviewerMatches = !auto.approvalsReviewer || reviewer === auto.approvalsReviewer;
    const sandboxMatches =
      !auto.sandboxMode || capabilities.sandboxModes.length === 0 || sandbox === auto.sandboxMode;
    if (reviewerMatches && sandboxMatches) return "auto";
  }
  return "restricted";
}

/**
 * Whether a picker option stays visible. Auto and Trusted always do; a
 * restricted option only when the user enabled "Show all permission modes" or
 * it is the thread's current choice.
 */
export function isPermissionModeVisible(
  kind: PermissionModeKind,
  isCurrent: boolean,
  showAllPermissionModes: boolean,
): boolean {
  return showAllPermissionModes || isCurrent || kind !== "restricted";
}

/**
 * Approval policies a picker offers. Keeps the advertised order. When neither
 * an Auto nor a Trusted policy is advertised the list is returned unchanged,
 * so a provider without either never loses its picker.
 */
export function visibleApprovalPolicies<T extends { id: string }>(
  capabilities: PermissionModeCapabilities,
  policies: readonly T[],
  currentPolicy: string | undefined,
  showAllPermissionModes: boolean,
): T[] {
  if (showAllPermissionModes) return [...policies];
  const kinds = policies.map((policy) => classifyApprovalPolicy(capabilities, policy.id));
  if (!kinds.some((kind) => kind !== "restricted")) return [...policies];
  return policies.filter((policy, index) =>
    isPermissionModeVisible(kinds[index]!, policy.id === currentPolicy, false),
  );
}

/**
 * The approval policy a new composer starts with. With the setting off, a
 * provider default that would be hidden becomes Auto when declared, otherwise
 * Trusted. Host-side unattended defaults (schedules, subagents, Home scope)
 * resolve their own posture and do not read this.
 */
export function resolveComposerDefaultApprovalPolicy(
  capabilities: PermissionModeCapabilities,
  showAllPermissionModes: boolean,
): string | undefined {
  const declared = capabilities.defaultApprovalPolicy;
  if (showAllPermissionModes) return declared;
  if (capabilities.approvalPolicies.length === 0) return declared;
  if (declared !== undefined && classifyApprovalPolicy(capabilities, declared) !== "restricted") {
    return declared;
  }
  return (
    resolveAutoApproval(capabilities)?.approvalPolicy ??
    resolveTrustedApprovalPolicy(capabilities) ??
    declared
  );
}

function supportsSandboxMode(
  capabilities: PermissionModeCapabilities,
  sandboxMode: string | undefined,
): sandboxMode is string {
  return (
    sandboxMode !== undefined &&
    (capabilities.sandboxModes.length === 0 ||
      capabilities.sandboxModes.some((mode) => mode.id === sandboxMode))
  );
}

/**
 * Capabilities as the composer should see them: the default approval policy
 * follows {@link resolveComposerDefaultApprovalPolicy}. When the Auto posture
 * becomes the default, its declared reviewer and sandbox become the defaults
 * too, so the pair stays consistent.
 */
export function composerPermissionCapabilities<T extends PermissionModeCapabilities>(
  capabilities: T & Pick<AgentCapability, "defaultApprovalsReviewer" | "defaultSandboxMode">,
  showAllPermissionModes: boolean,
): T {
  const defaultApprovalPolicy = resolveComposerDefaultApprovalPolicy(
    capabilities,
    showAllPermissionModes,
  );
  const currentDefaultConfig = {
    ...(capabilities.defaultApprovalPolicy !== undefined
      ? { approvalPolicy: capabilities.defaultApprovalPolicy }
      : {}),
    ...(capabilities.defaultApprovalsReviewer !== undefined
      ? { approvalsReviewer: capabilities.defaultApprovalsReviewer }
      : {}),
    ...(capabilities.defaultSandboxMode !== undefined
      ? { sandboxMode: capabilities.defaultSandboxMode }
      : {}),
  };
  const declaredCompanionsMatch =
    showAllPermissionModes ||
    classifyPermissionConfig(capabilities, currentDefaultConfig) !== "restricted";
  if (defaultApprovalPolicy === capabilities.defaultApprovalPolicy && declaredCompanionsMatch) {
    return capabilities;
  }
  const auto = resolveAutoApproval(capabilities);
  const trusted = defaultApprovalPolicy === resolveTrustedApprovalPolicy(capabilities);
  const autoSandbox =
    auto &&
    defaultApprovalPolicy === auto.approvalPolicy &&
    supportsSandboxMode(capabilities, auto.sandboxMode)
      ? auto.sandboxMode
      : undefined;
  const trustedSandbox =
    trusted && supportsSandboxMode(capabilities, capabilities.bypassPermissions?.sandboxMode)
      ? capabilities.bypassPermissions?.sandboxMode
      : undefined;
  return {
    ...capabilities,
    ...(defaultApprovalPolicy !== undefined ? { defaultApprovalPolicy } : {}),
    ...(auto && defaultApprovalPolicy === auto.approvalPolicy
      ? {
          ...(auto.approvalsReviewer ? { defaultApprovalsReviewer: auto.approvalsReviewer } : {}),
          ...(autoSandbox ? { defaultSandboxMode: autoSandbox } : {}),
        }
      : {}),
    ...(trustedSandbox ? { defaultSandboxMode: trustedSandbox } : {}),
  };
}
