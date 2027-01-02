import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type {
  ComposerControl,
  OptionMenuOption,
} from "@/renderer/components/thread/ThreadComposer";
import { i18n } from "@/renderer/i18n/i18n";
import {
  classifyApprovalPolicy,
  isPermissionModeVisible,
  type PermissionModeKind,
} from "@/shared/agents/permissionModes";
import type { AgentCapability } from "@/shared/contracts";

/** Localized display label for the full-bypass permission option. */
export const TRUSTED_PERMISSION_LABEL = msg`Trusted`;
/** Localized display label for the provider's declared Auto permission option. */
export const AUTO_PERMISSION_LABEL = msg`Auto`;
/** Localized short posture hint for full-bypass ("Trusted"). */
export const TRUSTED_PERMISSION_HINT = msg`No prompts`;
/** Localized short posture hint for auto-reviewed ("Auto"). */
export const AUTO_PERMISSION_HINT = msg`Review on request`;
/** Stable English identity of the Trusted toggle (`ComposerControl.label`). */
export const TRUSTED_PERMISSION_CONTROL_LABEL = "Trusted";
/** Stable English identity of an Auto/Trusted toggle while Auto is selected. */
const AUTO_PERMISSION_CONTROL_LABEL = "Auto";

/** Unified, localized label for Auto/Trusted; restricted modes keep their native label. */
export function permissionModeLabel(kind: PermissionModeKind, nativeLabel: string): string {
  if (kind === "trusted") return i18n._(TRUSTED_PERMISSION_LABEL);
  if (kind === "auto") return i18n._(AUTO_PERMISSION_LABEL);
  return nativeLabel;
}

type PermissionMenuControl = Extract<ComposerControl, { options: readonly OptionMenuOption[] }>;

function optionId(option: OptionMenuOption): string {
  return typeof option === "string" ? option : option.id;
}

function optionRecord(option: OptionMenuOption): { id: string; label: string; hint?: string } {
  return typeof option === "string" ? { id: option, label: option } : option;
}

function isPermissionMenu(control: ComposerControl): control is PermissionMenuControl {
  return (
    (control.kind === undefined || control.kind === "menu") && control.iconKind === "permission"
  );
}

/**
 * The restricted policy a Trusted toggle falls back to when switched off: the
 * provider's declared default when it is restricted, then `default`, then the
 * first restricted option on offer.
 */
function restrictedFallback(
  defaultApprovalPolicy: string | undefined,
  options: readonly { id: string; label: string; kind: PermissionModeKind }[],
): { id: string; label: string } | undefined {
  const restricted = options.filter((option) => option.kind === "restricted");
  return (
    restricted.find((option) => option.id === defaultApprovalPolicy) ??
    restricted.find((option) => option.id === "default") ??
    restricted[0]
  );
}

/**
 * Apply the shared Auto/Trusted rule to an approval-policy menu a provider
 * built from `capabilities.approvalPolicies`. Menus whose options are not
 * advertised approval-policy ids (provider-owned presets such as Codex's)
 * pass through; their provider applies the same rule itself.
 *
 * - Auto/Trusted options always use the unified localized labels.
 * - With "Show all permission modes" off, a provider with Auto and Trusted
 *   gets a Trusted toggle whose off state is Auto, or a menu of both plus the
 *   current restricted policy while one is selected; one with only Trusted
 *   gets a single Trusted toggle whose off state is the current restricted
 *   policy, or the provider's restricted fallback.
 */
function reshapePermissionMenu(
  control: PermissionMenuControl,
  capabilities: AgentCapability,
  showAllPermissionModes: boolean,
): ComposerControl {
  const advertised = new Set(capabilities.approvalPolicies.map((policy) => policy.id));
  if (control.options.length === 0 || !control.options.every((o) => advertised.has(optionId(o)))) {
    return control;
  }
  const options = control.options.map((option) => {
    const record = optionRecord(option);
    const kind = classifyApprovalPolicy(capabilities, record.id);
    const defaultHint =
      kind === "trusted"
        ? i18n._(TRUSTED_PERMISSION_HINT)
        : kind === "auto"
          ? i18n._(AUTO_PERMISSION_HINT)
          : undefined;
    return {
      ...record,
      label: permissionModeLabel(kind, record.label),
      ...(record.hint !== undefined
        ? { hint: record.hint }
        : defaultHint !== undefined
          ? { hint: defaultHint }
          : {}),
      kind,
    };
  });
  const strip = ({ kind: _kind, ...option }: (typeof options)[number]) => option;
  if (showAllPermissionModes) return { ...control, options: options.map(strip) };

  const trusted = options.find((option) => option.kind === "trusted");
  const hasAuto = options.some((option) => option.kind === "auto");
  if (!trusted && !hasAuto) return { ...control, options: options.map(strip) };
  if (trusted && !hasAuto) {
    const fallback = restrictedFallback(capabilities.defaultApprovalPolicy, options);
    if (!fallback) return { ...control, options: options.map(strip) };
    const current = options.find((option) => option.id === control.value);
    return trustedToggle(control, trusted.id, fallback.id, { label: (current ?? fallback).label });
  }
  const visible = options.filter((option) =>
    isPermissionModeVisible(option.kind, option.id === control.value, false),
  );
  // Auto and Trusted alone are a binary choice: switch between them with one
  // click. A current restricted policy keeps the menu so it stays reachable.
  const auto = visible.find((option) => option.kind === "auto");
  if (trusted && auto && visible.length === 2) {
    return trustedToggle(control, trusted.id, auto.id, AUTO_PERMISSION_TOGGLE_OFF);
  }
  return { ...control, options: visible.map(strip) };
}

/** Off state of a Trusted toggle whose alternative is Auto. */
export const AUTO_PERMISSION_TOGGLE_OFF = {
  label: AUTO_PERMISSION_CONTROL_LABEL,
  displayLabel: AUTO_PERMISSION_LABEL,
  tooltip: AUTO_PERMISSION_HINT,
};

/**
 * A permission toggle that is on for Trusted and names `off` while unselected.
 * Providers that build their own preset menus share it with the reshaped menus.
 */
export function permissionToggle(input: {
  isTrusted: boolean;
  off: { label: string; displayLabel?: MessageDescriptor; tooltip?: MessageDescriptor };
  isDisabled?: boolean;
  hideLabelOnWrap?: boolean;
  tier?: number;
  onChange?: (isSelected: boolean) => void;
}): ComposerControl {
  const displayLabel = input.isTrusted ? TRUSTED_PERMISSION_LABEL : input.off.displayLabel;
  const tooltip = input.isTrusted ? TRUSTED_PERMISSION_HINT : input.off.tooltip;
  return {
    kind: "toggle",
    label: input.isTrusted ? TRUSTED_PERMISSION_CONTROL_LABEL : input.off.label,
    ...(displayLabel ? { displayLabel } : {}),
    ...(tooltip ? { tooltip } : {}),
    iconKind: "permission",
    isSelected: input.isTrusted,
    isCurrentState: true,
    ...(input.hideLabelOnWrap !== undefined ? { hideLabelOnWrap: input.hideLabelOnWrap } : {}),
    ...(input.isDisabled !== undefined ? { isDisabled: input.isDisabled } : {}),
    ...(input.tier !== undefined ? { tier: input.tier } : {}),
    ...(input.onChange ? { onChange: input.onChange } : {}),
  };
}

/** A Trusted toggle standing in for a permission menu: on selects `trustedId`, off `offId`. */
function trustedToggle(
  control: PermissionMenuControl,
  trustedId: string,
  offId: string,
  off: { label: string; displayLabel?: MessageDescriptor },
): ComposerControl {
  const { onChange } = control;
  return permissionToggle({
    isTrusted: control.value === trustedId,
    off,
    ...(control.isDisabled !== undefined ? { isDisabled: control.isDisabled } : {}),
    ...(control.hideLabelOnWrap !== undefined ? { hideLabelOnWrap: control.hideLabelOnWrap } : {}),
    ...(control.tier !== undefined ? { tier: control.tier } : {}),
    ...(onChange
      ? { onChange: (isSelected: boolean) => onChange(isSelected ? trustedId : offId) }
      : {}),
  });
}

/** Reshape every provider permission control by the shared Auto/Trusted rule. */
export function applyPermissionModeVisibility(
  controls: ComposerControl[],
  capabilities: AgentCapability,
  showAllPermissionModes: boolean,
): ComposerControl[] {
  return controls.map((control) =>
    isPermissionMenu(control)
      ? reshapePermissionMenu(control, capabilities, showAllPermissionModes)
      : control,
  );
}
