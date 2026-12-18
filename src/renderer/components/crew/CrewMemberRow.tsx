import type { ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { PencilOff, SlidersHorizontal, Zap } from "lucide-react";
import { ToggleButton, Tooltip } from "@heroui/react";
import { CrewRolePill } from "./CrewRolePill";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { ProviderModelMenu } from "@/renderer/components/common/ProviderModelMenu/ProviderModelMenu";
import { distinctSubProviderLabel } from "@/renderer/components/common/ProviderModelMenu";
import { modelFamilyMemberDisplay } from "@/renderer/components/common/ProviderModelMenu/parts/modelFamilyDisplay";
import { splitModelLabel } from "@/renderer/components/common/ProviderModelMenu/parts/splitModelLabel";
import { EffortContextMenu } from "@/renderer/components/common/EffortContextMenu/EffortContextMenu";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { canonicalProviderModelId } from "@/renderer/components/providers/modelConfig";
import { ThreadDockIconButton } from "@/renderer/components/thread/ThreadDockUI";
import type { AgentCapability, AgentStatus } from "@/shared/contracts";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import type { CrewMemberSelection, CrewRole } from "@/shared/crew";
import { formatEffortLabel } from "@/renderer/components/thread/threadDraftViewHelpers";
import { CrewRoleDetails } from "./CrewRoleDetails";
import { crewMemberDisplayState, resolveCrewMemberSelectionEdit } from "./crewMemberSelection";
import type { CrewRosterModel } from "./crewComposerModel";
import type { ProviderModelSelection } from "@/renderer/components/common/ProviderModelMenu/parts/types";

/** Context lengths a member's model offers; empty unless there is a choice (2+). */
export function contextSizesFor(
  capabilities: AgentCapability | undefined,
  model: string,
): NonNullable<AgentCapability["contextSizes"]> {
  const ids = capabilities?.modelContextSizes?.[model];
  const sizes = ids
    ? (capabilities?.contextSizes?.filter((size) => ids.includes(size.id)) ?? [])
    : [];
  return sizes.length > 1 ? sizes : [];
}

/** The member's context length, or the model's default when unset or no longer offered. */
export function contextSizeValueFor(
  capabilities: AgentCapability | undefined,
  model: string,
  preferred: string | undefined,
): string | undefined {
  const allowed = capabilities?.modelContextSizes?.[model];
  if (!allowed?.length) return undefined;
  if (preferred && allowed.includes(preferred)) return preferred;
  const fallback = capabilities?.defaultContextSize;
  return fallback && allowed.includes(fallback) ? fallback : allowed[0];
}

export function CrewMemberRow(props: {
  model: CrewRosterModel;
  selection: CrewMemberSelection;
  role?: CrewRole;
  isLead: boolean;
  isEdited: boolean;
  isEditing: boolean;
  onEditToggle: () => void;
  onSelectionChange: (selection: CrewMemberSelection) => void;
  onRoleChange: (patch: Partial<CrewRole>) => void;
  onRemoveRole: () => void;
  /** Optional extra trailing action (e.g. stop running subagents for this role). */
  extraTrailing?: ReactNode;
  /** Provider icon tone; defaults to "inactive" in popovers and "active" in Thread Info. */
  providerTone?: "active" | "inactive" | "working";
  /** Show the subprovider beside reasoning on the secondary line instead of after the name. */
  subProviderInMeta?: boolean;
  /** Optional host status fallback when a provider is absent from helperOptions.providers. */
  fallbackStatus?: AgentStatus | undefined;
}) {
  const { t } = useLingui();
  const { model, selection, role, isLead } = props;
  const providers = isLead
    ? model.leadProviders
    : (model.helperOptions.providersFor?.(selection) ?? model.helperOptions.providers);
  const provider = providers.find(
    (candidate) =>
      candidate.kind === selection.agentKind &&
      (!selection.runtimeVariant || candidate.runtimeVariant === selection.runtimeVariant),
  );
  const selectedModel = provider?.capabilities.models.find(
    (candidate) => candidate.id === selection.model,
  );
  const modelLabel = model.helperOptions.modelLabelOf(selection);
  const modelFamily = provider
    ? modelFamilyMemberDisplay(provider.capabilities, selection.model)
    : undefined;
  const fallbackCaps = props.fallbackStatus
    ? capabilitiesForPresentation(props.fallbackStatus.capabilities, "gui")
    : undefined;
  const resolvedCapabilities = provider?.capabilities ?? fallbackCaps;
  const resolvedProviderLabel =
    provider?.label ?? props.fallbackStatus?.label ?? selection.agentKind;
  const resolvedProviderIcon = provider?.icon ?? props.fallbackStatus?.icon;
  const subProviderLabel =
    resolvedCapabilities && !modelFamily
      ? distinctSubProviderLabel(
          selection.model,
          resolvedCapabilities,
          resolvedProviderLabel,
          splitModelLabel(modelLabel).name,
        )
      : undefined;
  const displayState = provider
    ? crewMemberDisplayState(provider.capabilities, selection)
    : undefined;
  const efforts = displayState?.efforts.map((id) => ({ id, label: formatEffortLabel(id) })) ?? [];
  const effortValue = displayState?.effortValue ?? selection.effort;
  const reasoning = effortValue ? formatEffortLabel(effortValue) : undefined;
  const memberLabel = isLead ? t`Lead` : (role?.label ?? "");
  const contextSizes = contextSizesFor(provider?.capabilities, selection.model);
  const contextValue = contextSizeValueFor(
    provider?.capabilities,
    selection.model,
    selection.contextSize,
  );
  const fastAvailable = displayState?.fastAvailable === true;
  const leadFastControl = isLead ? model.leadFastControl : undefined;
  // The producer descriptor owns encoded Fast (the saved carrier stays inert)
  // and the canonical family-resolved edit; helpers keep the local fallback.
  const fastSelected = leadFastControl
    ? leadFastControl.isSelected
    : displayState?.fastSelected === true;
  const fastDisabled = leadFastControl
    ? leadFastControl.isDisabled === true ||
      Boolean(leadFastControl.disabledReason) ||
      leadFastControl.onChange === undefined ||
      model.isDisabled
    : !fastAvailable || model.isDisabled;
  const fastDisabledReason =
    leadFastControl?.disabledReason ??
    displayState?.fastDisabledReason ??
    t`Fast is unavailable for this model.`;

  // QUICK settings go through the same model-family edit resolution as the
  // composer: encoded effort/Fast become exact member UIDs, while independent
  // carriers are kept only when the target model still accepts them.
  function changeModel(next: ProviderModelSelection) {
    const nextProvider = providers.find(
      (candidate) =>
        candidate.kind === next.agentKind &&
        (!next.runtimeVariant || candidate.runtimeVariant === next.runtimeVariant),
    );
    if (!nextProvider) return;
    const canonicalModel = canonicalProviderModelId(
      next.agentKind,
      next.model,
      nextProvider.capabilities.models,
    );
    if (!nextProvider.capabilities.models.some((candidate) => candidate.id === canonicalModel)) {
      return;
    }
    const resolved = resolveCrewMemberSelectionEdit(
      nextProvider.capabilities,
      selection,
      {
        kind: "model",
        model: next.model,
        ...(next.selectionIntent ? { selectionIntent: next.selectionIntent } : {}),
      },
      next.agentKind,
    );
    if (resolved) {
      const { runtimeVariant: _previous, ...rest } = resolved;
      props.onSelectionChange({
        ...rest,
        ...(nextProvider.runtimeVariant ? { runtimeVariant: nextProvider.runtimeVariant } : {}),
      });
    }
  }

  function changeEffort(effort: string) {
    if (!provider) return;
    const resolved = resolveCrewMemberSelectionEdit(provider.capabilities, selection, {
      kind: "effort",
      value: effort,
    });
    if (resolved) props.onSelectionChange(resolved);
  }

  function changeFast(fast: boolean) {
    if (!provider) return;
    const resolved = resolveCrewMemberSelectionEdit(provider.capabilities, selection, {
      kind: "fast",
      value: fast,
    });
    if (resolved) props.onSelectionChange(resolved);
  }

  const modelButton = (
    <ProviderModelMenu
      triggerAppearance="label"
      triggerLabel={modelLabel}
      menuLabel={t`Model for ${memberLabel}`}
      providers={providers}
      currentAgentKind={selection.agentKind}
      currentModel={selection.model}
      {...(selection.runtimeVariant ? { currentRuntimeVariant: selection.runtimeVariant } : {})}
      isDisabled={model.isDisabled}
      onChange={changeModel}
    />
  );

  const reasoningControl =
    efforts.length > 1 || contextSizes.length > 0 ? (
      <EffortContextMenu
        triggerAppearance="label"
        label={t`Reasoning for ${memberLabel}`}
        efforts={efforts.length > 1 ? efforts : []}
        {...(effortValue !== undefined ? { effortValue } : {})}
        onEffortChange={changeEffort}
        contextSizes={contextSizes}
        {...(contextValue !== undefined ? { contextValue } : {})}
        onContextChange={(contextSize) => props.onSelectionChange({ ...selection, contextSize })}
        // The lead's context length applies to the running session, which
        // reloads; helpers pick it up on their next run.
        confirmContextChange={isLead && !model.isDraft}
        isDisabled={model.isDisabled}
      />
    ) : reasoning ? (
      <span className="inline-flex h-3.5 min-w-0 items-center px-1 text-[11px] leading-[14px] text-muted">
        <span className="min-w-0 truncate">{reasoning}</span>
      </span>
    ) : null;

  const noEditsIcon = role?.noEdits ? (
    <Tooltip delay={0}>
      <Tooltip.Trigger role="none" tabIndex={-1}>
        <PencilOff
          className="ml-1 size-3 shrink-0 text-muted/80"
          role="img"
          aria-label={t`Told not to edit files. Not enforced.`}
        />
      </Tooltip.Trigger>
      <Tooltip.Content placement="top">{t`Told not to edit files. Not enforced.`}</Tooltip.Content>
    </Tooltip>
  ) : null;

  const fastToggle = (
    <Tooltip delay={0} isDisabled={!fastDisabled}>
      <ToggleButton
        aria-label={t`Fast for ${memberLabel}`}
        aria-pressed={fastSelected}
        aria-disabled={fastDisabled}
        isSelected={fastSelected && !fastDisabled}
        isDisabled={model.isDisabled}
        size="sm"
        variant="ghost"
        className={`size-5 min-h-5 min-w-5 shrink-0 rounded p-0 text-muted hover:text-foreground ${
          fastSelected ? "text-foreground" : ""
        }${fastDisabled && !model.isDisabled ? " cursor-not-allowed opacity-50" : ""}`}
        onChange={(fast) => {
          if (fastDisabled) return;
          if (leadFastControl?.onChange) leadFastControl.onChange(fast);
          else changeFast(fast);
        }}
      >
        <Zap className="size-3" fill={fastSelected ? "currentColor" : "none"} />
      </ToggleButton>
      {fastDisabled ? (
        <Tooltip.Content placement="top">{fastDisabledReason}</Tooltip.Content>
      ) : null}
    </Tooltip>
  );

  // The compact layout gives every button a 44px touch target (styles.css).
  const compact = useCompactLayout();
  // The lead has no trailing action, but keeps its column so its pill and
  // Fast toggle line up with the helper rows'.
  const trailing = isLead ? (
    <span aria-hidden="true" className={`${compact ? "w-11" : "w-5"} h-5 shrink-0`} />
  ) : (
    <ThreadDockIconButton
      compact
      label={t`Role details`}
      ariaExpanded={props.isEditing}
      isDisabled={model.isDisabled}
      onPress={props.onEditToggle}
    >
      <SlidersHorizontal className="size-3" />
    </ThreadDockIconButton>
  );

  const rolePill = <CrewRolePill role={role} isLead={isLead} leadLabel={t`Lead`} />;
  // With 44px compact touch targets a row with a reasoning label cannot keep
  // the two 16px lines of a desktop row: the name takes one line and the label
  // a second, full-width one. The controls stay in the first line's trailing
  // column either way, so a stacked row's pill lines up with a single-line row's.
  // Without a label the row stays on a single, taller line.
  const stacked = compact && (reasoningControl !== null || noEditsIcon !== null);
  // The desktop row centers its controls across both text lines; the compact
  // row keeps them on its first line, stacked or not.
  const controlsRows = compact ? "row-start-1" : "row-span-2";
  const editedDot = props.isEdited ? (
    <Tooltip delay={0}>
      <Tooltip.Trigger aria-label={t`Changed for this thread`} className="flex shrink-0">
        <span className="size-1.5 rounded-full bg-accent" aria-hidden="true" />
      </Tooltip.Trigger>
      <Tooltip.Content placement="top">{t`Changed for this thread`}</Tooltip.Content>
    </Tooltip>
  ) : null;
  const nameLine = (
    <span
      data-crew-member-line="text"
      className={`truncate ${
        subProviderLabel && !props.subProviderInMeta
          ? "grid min-w-0 max-w-full grid-cols-[minmax(0,max-content)_minmax(0,1fr)] items-center gap-x-0.5"
          : "flex min-w-0 max-w-full items-center"
      } ${selectedModel ? "text-foreground" : "text-muted"}`}
    >
      <span className="flex min-w-0 max-w-full items-center gap-0.5">
        {modelButton}
        {editedDot}
      </span>
      {subProviderLabel && !props.subProviderInMeta ? (
        <span title={subProviderLabel} className="min-w-0 truncate text-[9px] leading-4 text-muted">
          {subProviderLabel}
        </span>
      ) : null}
    </span>
  );
  const reasoningLine = (
    <span
      data-crew-member-line="meta"
      className="flex min-w-0 max-w-full items-center gap-1 truncate text-[11px] leading-[14px] text-muted"
    >
      {props.subProviderInMeta && subProviderLabel ? (
        // pl-1 matches the label triggers' px-1 so this text starts under the model name.
        <span className="min-w-0 truncate pl-1">
          {subProviderLabel}
          {reasoningControl ? <span> · </span> : null}
        </span>
      ) : null}
      {reasoningControl}
      {noEditsIcon}
    </span>
  );

  return (
    <>
      <div
        data-crew-member-row={memberLabel}
        className={`group grid grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-x-2 py-1 pl-2 ${
          stacked
            ? "grid-rows-[minmax(44px,auto)_minmax(44px,auto)]"
            : compact
              ? "grid-rows-[minmax(44px,auto)]"
              : "grid-rows-2"
        }`}
      >
        <ProviderIcon
          kind={selection.agentKind}
          {...(resolvedProviderIcon ? { icon: resolvedProviderIcon } : {})}
          fallbackLabel={resolvedProviderLabel}
          tone={props.providerTone ?? "inactive"}
          className={`col-start-1 size-3.5 shrink-0 ${compact ? "row-start-1" : "row-span-2"}`}
        />
        {stacked ? (
          <>
            <span className="col-start-2 row-start-1 flex min-w-0 max-w-full items-center">
              {nameLine}
            </span>
            <span className="col-span-2 col-start-2 row-start-2 flex min-w-0 max-w-full items-center">
              {reasoningLine}
            </span>
          </>
        ) : compact ? (
          <span className="col-start-2 row-start-1 flex min-w-0 max-w-full items-center">
            {nameLine}
          </span>
        ) : (
          <div className="col-start-2 row-span-2 flex min-w-0 flex-col justify-center">
            {nameLine}
            {reasoningLine}
          </div>
        )}
        {/* The controls are one right-aligned trailing block in every layout, the
            row's last child, so the role pill, Fast toggle and trailing slot sit in
            the same column whether or not the text beside them is stacked. */}
        <span
          data-crew-member-controls=""
          className={`col-start-3 ${controlsRows} flex items-center justify-end gap-1`}
        >
          {props.extraTrailing}
          {rolePill}
          {fastToggle}
          {trailing}
        </span>
      </div>
      {props.isEditing && role ? (
        <CrewRoleDetails
          model={model}
          role={role}
          canRemove={model.binding.roles.length > 1}
          onRoleChange={props.onRoleChange}
          onRemoveRole={props.onRemoveRole}
        />
      ) : null}
    </>
  );
}
