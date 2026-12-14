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
/** Stable English identity of the Trusted toggle (`ComposerControl.label`). */
export const TRUSTED_PERMISSION_CONTROL_LABEL = "Trusted";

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
 * - With "Show all permission modes" off, a provider with an Auto mode gets a
 *   menu of Auto and Trusted (plus the current restricted policy); one with
 *   only Trusted gets a single Trusted toggle whose off state is the current
 *   restricted policy, or the provider's restricted fallback.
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
    return { ...record, label: permissionModeLabel(kind, record.label), kind };
  });
  const strip = ({ kind: _kind, ...option }: (typeof options)[number]) => option;
  if (showAllPermissionModes) return { ...control, options: options.map(strip) };

  const trusted = options.find((option) => option.kind === "trusted");
  const hasAuto = options.some((option) => option.kind === "auto");
  if (!trusted && !hasAuto) return { ...control, options: options.map(strip) };
  if (trusted && !hasAuto) {
    const fallback = restrictedFallback(capabilities.defaultApprovalPolicy, options);
    if (!fallback) return { ...control, options: options.map(strip) };
    const isTrusted = control.value === trusted.id;
    const current = options.find((option) => option.id === control.value);
    return {
      kind: "toggle",
      label: isTrusted ? TRUSTED_PERMISSION_CONTROL_LABEL : (current ?? fallback).label,
      ...(isTrusted ? { displayLabel: TRUSTED_PERMISSION_LABEL } : {}),
      iconKind: "permission",
      isSelected: isTrusted,
      isCurrentState: true,
      ...(control.hideLabelOnWrap !== undefined
        ? { hideLabelOnWrap: control.hideLabelOnWrap }
        : {}),
      ...(control.isDisabled !== undefined ? { isDisabled: control.isDisabled } : {}),
      ...(control.tier !== undefined ? { tier: control.tier } : {}),
      ...(control.onChange
        ? {
            onChange: (isSelected: boolean) =>
              control.onChange?.(isSelected ? trusted.id : fallback.id),
          }
        : {}),
    };
  }
  return {
    ...control,
    options: options
      .filter((option) => isPermissionModeVisible(option.kind, option.id === control.value, false))
      .map(strip),
  };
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
