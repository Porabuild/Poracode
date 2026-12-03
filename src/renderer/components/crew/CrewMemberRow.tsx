import type { ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { ArrowLeftRight, PencilOff, SlidersHorizontal, Zap } from "lucide-react";
import { ToggleButton, Tooltip } from "@heroui/react";
import { CrewRolePill } from "./CrewRolePill";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { ProviderModelMenu } from "@/renderer/components/common/ProviderModelMenu/ProviderModelMenu";
import { distinctSubProviderLabel } from "@/renderer/components/common/ProviderModelMenu";
import { modelFamilyMemberDisplay } from "@/renderer/components/common/ProviderModelMenu/parts/modelFamilyDisplay";
import { splitModelLabel } from "@/renderer/components/common/ProviderModelMenu/parts/splitModelLabel";
import { EffortContextMenu } from "@/renderer/components/common/EffortContextMenu/EffortContextMenu";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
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
  providerTone?: "active" | "inactive";
  /** Show provider label alongside reasoning on the secondary line. */
  showProviderInMeta?: boolean;
  /** Optional host status fallback when a provider is absent from helperOptions.providers. */
  fallbackStatus?: AgentStatus | undefined;
}) {
  const { t } = useLingui();
  const { model, selection, role, isLead } = props;
  const providers = isLead ? model.leadProviders : model.helperOptions.providers;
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
    if (!nextProvider?.capabilities.models.some((candidate) => candidate.id === next.model)) return;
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
      {...(!model.isDraft && isLead ? { lockedAgentKind: model.lead.agentKind } : {})}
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
      <span className="inline-flex h-4 min-w-0 items-center px-1 text-[11px] leading-4 text-muted">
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

  const trailing = isLead ? (
    !model.isDraft && model.onHandOff ? (
      <ThreadDockIconButton
        compact
        label={t`Hand off to another lead…`}
        isDisabled={model.isDisabled}
        onPress={model.onHandOff}
      >
        <ArrowLeftRight className="size-3" />
      </ThreadDockIconButton>
    ) : null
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
  // The compact layout gives every button a 44px touch target (styles.css), so
  // a row with a reasoning label cannot keep the two 16px lines of a desktop
  // row: the name and the role take one line, the label and the controls the
  // next. Without a label the row stays on a single, taller line.
  const compact = useCompactLayout();
  const stacked = compact && (reasoningControl !== null || noEditsIcon !== null);
  const providerLabel = resolvedProviderLabel;
  const nameLine = (
    <span
      data-crew-member-line="text"
      className={`truncate ${
        subProviderLabel && !props.showProviderInMeta
          ? "grid min-w-0 max-w-full grid-cols-[minmax(0,max-content)_minmax(0,1fr)] items-center gap-x-0.5"
          : "flex min-w-0 max-w-full items-center"
      } ${selectedModel ? "text-foreground" : "text-muted"}`}
    >
      {modelButton}
      {subProviderLabel && !props.showProviderInMeta ? (
        <span title={subProviderLabel} className="min-w-0 truncate text-[9px] leading-4 text-muted">
          {subProviderLabel}
        </span>
      ) : null}
    </span>
  );
  const reasoningLine = (
    <span
      data-crew-member-line="meta"
      className="flex min-w-0 max-w-full items-center gap-1 truncate text-[11px] leading-tight text-muted"
    >
      {props.showProviderInMeta ? (
        <span className="min-w-0 truncate">
          {providerLabel}
          {subProviderLabel ? <span> · {subProviderLabel}</span> : null}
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
        className={
          stacked
            ? "group grid grid-cols-[8px_14px_minmax(0,1fr)_auto] grid-rows-[minmax(44px,auto)_minmax(44px,auto)] items-center gap-x-2 py-1"
            : compact
              ? "group grid grid-cols-[8px_14px_minmax(0,1fr)_auto] grid-rows-[minmax(44px,auto)] items-center gap-x-2 py-1"
              : "group grid min-h-12 grid-cols-[8px_14px_minmax(0,1fr)_auto] grid-rows-2 items-center gap-x-2 gap-y-1 py-1"
        }
      >
        <span
          className={`col-start-1 ${
            compact ? "row-start-1" : "row-span-2"
          } flex size-2 items-center justify-center`}
        >
          {props.isEdited ? (
            <Tooltip delay={0}>
              <Tooltip.Trigger aria-label={t`Changed for this thread`}>
                <span className="size-1.5 rounded-full bg-accent" aria-hidden="true" />
              </Tooltip.Trigger>
              <Tooltip.Content placement="top">{t`Changed for this thread`}</Tooltip.Content>
            </Tooltip>
          ) : null}
        </span>
        <ProviderIcon
          kind={selection.agentKind}
          {...(resolvedProviderIcon ? { icon: resolvedProviderIcon } : {})}
          fallbackLabel={resolvedProviderLabel}
          tone={props.providerTone ?? "inactive"}
          className={`col-start-2 size-3.5 shrink-0 ${compact ? "row-start-1" : "row-span-2"}`}
        />
        {stacked ? (
          <>
            <span className="col-start-3 row-start-1 flex min-w-0 max-w-full items-center">
              {nameLine}
            </span>
            <span className="col-start-3 row-start-2 flex min-w-0 max-w-full items-center">
              {reasoningLine}
            </span>
            <span className="col-start-4 row-start-1 flex items-center justify-end">
              {rolePill}
            </span>
            <span className="col-start-4 row-start-2 flex items-center justify-end gap-1">
              {props.extraTrailing}
              {fastToggle}
              {trailing}
            </span>
          </>
        ) : compact ? (
          <>
            <span className="col-start-3 row-start-1 flex min-w-0 max-w-full items-center">
              {nameLine}
            </span>
            <span className="col-start-4 row-start-1 flex items-center justify-end gap-1">
              {props.extraTrailing}
              {rolePill}
              {fastToggle}
              {trailing}
            </span>
          </>
        ) : (
          <>
            <div className="col-start-3 row-span-2 grid min-w-0 grid-rows-2 gap-0">
              {nameLine}
              {reasoningLine}
            </div>
            <span className="col-start-4 row-span-2 flex items-center justify-end gap-1">
              {props.extraTrailing}
              {rolePill}
              {fastToggle}
              {trailing}
            </span>
          </>
        )}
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
