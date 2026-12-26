import { startTransition, type ReactNode } from "react";
import { NumberField } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Button,
  EffortContextMenu,
  ProviderModelMenu,
  Select,
  ToggleSwitch,
} from "@/renderer/components/common";
import type { ProviderModelMenuProvider } from "@/renderer/components/common/ProviderModelMenu/parts/buildItems";
import { formatEffortLabel } from "@/renderer/components/common/effortLabel";
import { withModelVisible } from "@/shared/agentSelection";
import { resolveModelSelectionEdit } from "@/renderer/components/thread/buildModelPickerControls";
import { EffortIcon } from "@/renderer/components/providers/EffortIcon";
import { normalizeProviderModelConfig } from "@/renderer/components/providers/modelConfig";
import { getProviderUtilityRank } from "@/renderer/components/providers/providerManifest";
import type { AgentStatus } from "@/shared/contracts";
import type {
  MemoryCaptureTiming,
  MemoryDeletePolicy,
  MemoryDreamCadence,
  MemorySettings as MemorySettingsValue,
} from "@/shared/memory";
import { pickMemoryModel, type MemoryModelCandidate } from "@/shared/memoryModelChoice";
import {
  modelFamilyDisplayConfig,
  modelFamilyEfforts,
  modelFamilyForModel,
} from "@/shared/modelFamilySelection";
import { SettingRow, SettingsGroup, SettingsSection } from "./SettingsForm";

const DEFAULT_EFFORT = "__memory_default__";

function memoryModelCandidates(
  providers: readonly ProviderModelMenuProvider[],
): MemoryModelCandidate[] {
  return providers.flatMap((provider) =>
    provider.capabilities.models.map((model) => ({
      agentKind: provider.kind,
      model: model.id,
      label: model.label ?? model.id,
      rank: provider.capabilities.utilityRank ?? getProviderUtilityRank(provider.kind),
    })),
  );
}

function MemoryModelPicker(props: {
  anchorId: string;
  title: string;
  description: ReactNode;
  purpose: "capture" | "dream";
  provider: string;
  model: string;
  effort: string;
  fast: boolean;
  agents: readonly AgentStatus[];
  providers: readonly ProviderModelMenuProvider[];
  isDisabled?: boolean;
  onChange: (agentKind: string, model: string, effort: string, fast: boolean) => void;
  onReset: () => void;
}) {
  const { t } = useLingui();
  const candidates = memoryModelCandidates(props.providers);
  const scoped =
    props.provider === "auto"
      ? candidates
      : candidates.filter((candidate) => candidate.agentKind === props.provider);
  const fallback = pickMemoryModel(scoped.length > 0 ? scoped : candidates, props.purpose);
  const agentKind = props.model && props.provider !== "auto" ? props.provider : fallback?.agentKind;
  const model = props.model || fallback?.model;
  const customized = props.provider !== "auto" || props.model !== "";
  if (!agentKind || !model || props.providers.length === 0) return null;

  const capabilities = props.agents.find(
    (agent) =>
      agent.kind === agentKind && agent.capabilities.models.some((item) => item.id === model),
  )?.capabilities;
  const providers = props.providers.map((provider) => {
    if (provider.kind !== agentKind) return provider;
    const source = props.agents.find((agent) => agent.kind === provider.kind)?.capabilities;
    return source
      ? { ...provider, capabilities: withModelVisible(provider.capabilities, source, model) }
      : provider;
  });
  const config = { model, effort: props.effort, fast: props.fast };
  const efforts = capabilities ? modelFamilyEfforts(capabilities, config) : [];
  const family = capabilities && modelFamilyForModel(capabilities, model);
  const effortBoundToModel = family?.bindings.effort === "model";
  const shownEffort =
    (capabilities && modelFamilyDisplayConfig(capabilities, config)?.effort) ?? props.effort;

  return (
    <SettingRow
      anchorId={props.anchorId}
      title={props.title}
      description={props.description}
      className={props.isDisabled ? "opacity-55 transition-opacity" : "transition-opacity"}
    >
      <div
        role="group"
        aria-label={props.title}
        className="flex min-w-0 max-w-[65%] shrink-0 items-center gap-2"
      >
        {customized ? (
          <Button
            size="sm"
            variant="ghost"
            isDisabled={props.isDisabled ?? false}
            onPress={props.onReset}
          >
            <Trans>Reset</Trans>
          </Button>
        ) : null}
        <div className="min-w-0">
          <ProviderModelMenu
            triggerAppearance="field"
            menuLabel={props.title}
            providers={providers}
            currentAgentKind={agentKind}
            currentModel={model}
            isDisabled={props.isDisabled ?? false}
            onChange={(next) => {
              const targetModels =
                providers.find((provider) => provider.kind === next.agentKind)?.capabilities
                  .models ?? [];
              const picked = normalizeProviderModelConfig(
                next.agentKind,
                { model: next.model },
                targetModels,
              );
              const pickedModel = picked.model;
              const nextModel =
                next.selectionIntent === "family" &&
                next.agentKind === agentKind &&
                pickedModel === family?.model
                  ? model
                  : pickedModel;
              const sameModel = next.agentKind === agentKind && nextModel === model;
              props.onChange(
                next.agentKind,
                nextModel,
                sameModel ? props.effort : (picked.effort ?? ""),
                sameModel ? props.fast : (picked.fast ?? false),
              );
            }}
          />
        </div>
        {capabilities && efforts.length > 1 ? (
          <div className="min-w-0">
            <EffortContextMenu
              triggerAppearance="field"
              label={t`Reasoning`}
              efforts={[
                ...(effortBoundToModel ? [] : [{ id: DEFAULT_EFFORT, label: t`Default` }]),
                ...efforts.map((id) => ({ id, label: formatEffortLabel(id) })),
              ]}
              effortValue={shownEffort || (effortBoundToModel ? "" : DEFAULT_EFFORT)}
              icon={
                <EffortIcon className="size-4 shrink-0" effort={shownEffort} efforts={efforts} />
              }
              contextSizes={[]}
              isDisabled={props.isDisabled ?? false}
              onEffortChange={(value) => {
                const effort = value === DEFAULT_EFFORT ? "" : value;
                if (effort === shownEffort) return;
                const patch = resolveModelSelectionEdit(capabilities, config, {
                  kind: "effort",
                  value: effort,
                });
                if (!patch) return;
                // Keep the override attached to the model that advertised it, even in Auto.
                props.onChange(
                  agentKind,
                  patch.model ?? model,
                  patch.effort ?? props.effort,
                  patch.fast ?? props.fast,
                );
              }}
            />
          </div>
        ) : null}
      </div>
    </SettingRow>
  );
}

export function MemorySettingsFields(props: {
  memory: MemorySettingsValue;
  isDisabled: boolean;
  agents: readonly AgentStatus[];
  providers: readonly ProviderModelMenuProvider[];
  onChange: (patch: Partial<MemorySettingsValue>) => void;
}) {
  const { t } = useLingui();
  const { memory, isDisabled } = props;
  const rowClass = isDisabled ? "opacity-55 transition-opacity" : "transition-opacity";
  const timingOptions = [
    { id: "settle-2m", label: t`After the turn settles (2 min)` },
    { id: "settle-90s", label: t`After the turn settles (90 sec)` },
    { id: "custom", label: t`Custom idle delay` },
    { id: "lifecycle", label: t`Only when a thread is done or archived` },
  ];
  const deleteOptions = [
    { id: "spool", label: t`Save learnings before deleting` },
    { id: "lifecycle", label: t`Only on archive or done` },
    { id: "never", label: t`Never capture deleted threads` },
  ];
  const dreamOptions = [
    { id: "daily", label: t`Once per day` },
    { id: "3d", label: t`Every 3 days` },
    { id: "weekly", label: t`Weekly` },
    { id: "manual", label: t`Manual only` },
  ];

  return (
    <div className="space-y-5">
      <SettingsSection title={t`General`}>
        <SettingsGroup>
          <SettingRow
            anchorId="memory.enabled"
            title={t`Use memory`}
            description={<Trans>Include memory when a thread starts.</Trans>}
          >
            <ToggleSwitch
              aria-label={t`Use memory`}
              isSelected={memory.enabled}
              onChange={(selected) => startTransition(() => props.onChange({ enabled: selected }))}
            />
          </SettingRow>
          <SettingRow
            anchorId="memory.learning"
            title={t`Learn from chats`}
            description={<Trans>Capture new notes after turns finish.</Trans>}
            className={rowClass}
          >
            <ToggleSwitch
              aria-label={t`Learn from chats`}
              isSelected={memory.learning}
              isDisabled={isDisabled}
              onChange={(selected) => startTransition(() => props.onChange({ learning: selected }))}
            />
          </SettingRow>
          <SettingRow
            anchorId="memory.suggestSkills"
            title={t`Suggest skills`}
            description={<Trans>Suggest reusable skills from repeated workflows.</Trans>}
            className={rowClass}
          >
            <ToggleSwitch
              aria-label={t`Suggest skills`}
              isSelected={memory.suggestSkills}
              isDisabled={isDisabled}
              onChange={(selected) =>
                startTransition(() => props.onChange({ suggestSkills: selected }))
              }
            />
          </SettingRow>
          <SettingRow
            anchorId="memory.suppressNative"
            title={t`Prefer Poracode memory`}
            description={<Trans>Ask agents to use Poracode memory instead of their own.</Trans>}
            className={rowClass}
          >
            <ToggleSwitch
              aria-label={t`Prefer Poracode memory`}
              isSelected={memory.suppressNative}
              isDisabled={isDisabled}
              onChange={(selected) =>
                startTransition(() => props.onChange({ suppressNative: selected }))
              }
            />
          </SettingRow>
          <SettingRow
            anchorId="memory.syncEnabled"
            title={t`Sync across environments`}
            description={
              <Trans>Share global and linked-project memories with paired hosts and WSL.</Trans>
            }
            className={rowClass}
          >
            <ToggleSwitch
              aria-label={t`Sync across environments`}
              isSelected={memory.syncEnabled}
              isDisabled={isDisabled}
              onChange={(selected) =>
                startTransition(() => props.onChange({ syncEnabled: selected }))
              }
            />
          </SettingRow>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title={t`Capture & Dream`}>
        <SettingsGroup>
          <MemoryModelPicker
            anchorId="memory.captureModel"
            title={t`Capture model`}
            description={<Trans>Model that extracts notes from finished turns.</Trans>}
            purpose="capture"
            provider={memory.captureProvider}
            model={memory.captureModel}
            effort={memory.captureEffort}
            fast={memory.captureFast}
            agents={props.agents}
            providers={props.providers}
            isDisabled={isDisabled}
            onChange={(agentKind, model, effort, fast) =>
              startTransition(() =>
                props.onChange({
                  captureProvider: agentKind,
                  captureModel: model,
                  captureEffort: effort,
                  captureFast: fast,
                }),
              )
            }
            onReset={() =>
              startTransition(() =>
                props.onChange({
                  captureProvider: "auto",
                  captureModel: "",
                  captureEffort: "",
                  captureFast: false,
                }),
              )
            }
          />
          <SettingRow
            anchorId="memory.captureTiming"
            title={t`When to capture`}
            description={<Trans>Delay after a turn finishes before capturing notes.</Trans>}
            className={rowClass}
          >
            <Select
              aria-label={t`When to capture`}
              className="w-[240px] shrink-0"
              options={timingOptions}
              value={memory.captureTiming}
              isDisabled={isDisabled}
              onChange={(value) =>
                startTransition(() =>
                  props.onChange({ captureTiming: value as MemoryCaptureTiming }),
                )
              }
            />
          </SettingRow>
          {memory.captureTiming === "custom" ? (
            <SettingRow
              anchorId="memory.captureCustomMinutes"
              title={t`Custom idle minutes`}
              description={<Trans>Wait this long after a turn finishes.</Trans>}
              className={rowClass}
            >
              <NumberField
                aria-label={t`Custom idle minutes`}
                className="w-[140px] shrink-0"
                minValue={1}
                maxValue={240}
                value={memory.captureCustomMinutes}
                isDisabled={isDisabled}
                onChange={(value) => {
                  if (value === undefined || Number.isNaN(value)) return;
                  startTransition(() =>
                    props.onChange({ captureCustomMinutes: Math.max(1, Math.floor(value)) }),
                  );
                }}
              >
                <NumberField.Group>
                  <NumberField.DecrementButton />
                  <NumberField.Input />
                  <NumberField.IncrementButton />
                </NumberField.Group>
              </NumberField>
            </SettingRow>
          ) : null}
          <SettingRow
            anchorId="memory.deletePolicy"
            title={t`When a thread is deleted`}
            description={<Trans>Whether to save notes from deleted threads.</Trans>}
            className={rowClass}
          >
            <Select
              aria-label={t`When a thread is deleted`}
              className="w-[240px] shrink-0"
              options={deleteOptions}
              value={memory.deletePolicy}
              isDisabled={isDisabled}
              onChange={(value) =>
                startTransition(() => props.onChange({ deletePolicy: value as MemoryDeletePolicy }))
              }
            />
          </SettingRow>
          <MemoryModelPicker
            anchorId="memory.dreamModel"
            title={t`Dream model`}
            description={<Trans>Model that merges and consolidates notes.</Trans>}
            purpose="dream"
            provider={memory.dreamProvider}
            model={memory.dreamModel}
            effort={memory.dreamEffort}
            fast={memory.dreamFast}
            agents={props.agents}
            providers={props.providers}
            isDisabled={isDisabled}
            onChange={(agentKind, model, effort, fast) =>
              startTransition(() =>
                props.onChange({
                  dreamProvider: agentKind,
                  dreamModel: model,
                  dreamEffort: effort,
                  dreamFast: fast,
                }),
              )
            }
            onReset={() =>
              startTransition(() =>
                props.onChange({
                  dreamProvider: "auto",
                  dreamModel: "",
                  dreamEffort: "",
                  dreamFast: false,
                }),
              )
            }
          />
          <SettingRow
            anchorId="memory.dreamCadence"
            title={t`Dream schedule`}
            description={<Trans>How often to consolidate captured notes.</Trans>}
            className={rowClass}
          >
            <Select
              aria-label={t`Dream schedule`}
              className="w-[240px] shrink-0"
              options={dreamOptions}
              value={memory.dreamCadence}
              isDisabled={isDisabled}
              onChange={(value) =>
                startTransition(() => props.onChange({ dreamCadence: value as MemoryDreamCadence }))
              }
            />
          </SettingRow>
        </SettingsGroup>
      </SettingsSection>
    </div>
  );
}
