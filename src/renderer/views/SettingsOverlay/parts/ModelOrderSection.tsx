import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { DragDropProvider, type DragEndEvent } from "@dnd-kit/react";
import { isSortable, useSortable } from "@dnd-kit/react/sortable";
import { Button } from "@heroui/react";
import { ArrowUpCircle, Clock, GripVertical, RotateCcw } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentStatus } from "@/shared/contracts";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { getSettingsInstalledAgents } from "@/shared/agentStatus";
import { PixelLoader, ToggleSwitch } from "@/renderer/components/common";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import {
  getProviderModelPickerRank,
  isRetiredPickerKind,
} from "@/renderer/components/providers/providerManifest";
import { agentManagementHostForMachine } from "@/renderer/components/providers/settings/agentManagementHost";
import {
  useProviderUpdates,
  type ProviderUpdateEntry,
} from "../../../components/providers/settings/useProviderUpdates";
import {
  machineIdForStatus,
  useAgentsScopeMachines,
  useMachines,
  useSelectedMachine,
} from "@/renderer/state/machines";
import { localMachineKey } from "@/shared/machines";
import { effectiveProviderOrder } from "@/shared/machineSettings";

function resolveDisplayedKinds(
  installed: readonly AgentStatus[],
  providerOrder: readonly string[],
): string[] {
  const installedKinds = installed.map((a) => a.kind);
  const installedSet = new Set(installedKinds);
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const kind of providerOrder) {
    if (installedSet.has(kind) && !seen.has(kind)) {
      ordered.push(kind);
      seen.add(kind);
    }
  }
  const missingKinds = installedKinds
    .filter((kind) => !seen.has(kind))
    .toSorted(
      (left, right) => getProviderModelPickerRank(left) - getProviderModelPickerRank(right),
    );
  for (const kind of missingKinds) {
    if (!seen.has(kind)) {
      ordered.push(kind);
      seen.add(kind);
    }
  }
  return ordered;
}

function SortableProviderRow(props: {
  agent: AgentStatus;
  index: number;
  update: ProviderUpdateEntry;
  isBulkUpdating: boolean;
  onUpdate: (kind: string) => void;
  onOpenAgentSettings: (kind: string) => void;
}) {
  const { agent, index, update, isBulkUpdating, onUpdate, onOpenAgentSettings } = props;
  const { t } = useLingui();
  const { ref, handleRef, isDragging } = useSortable({
    id: `provider-order:${agent.kind}`,
    index,
    type: "provider-order",
    accept: ["provider-order"],
    group: "provider-order",
    data: { kind: agent.kind },
  });
  const installedRuntimes =
    update.runtimeUpdate?.runtimes.filter((runtime) => runtime.installed) ?? [];
  const showRuntimeLedger = installedRuntimes.length > 1;
  const runtimeLedgerLines = installedRuntimes.map((runtime) => ({
    label: runtime.label,
    current: runtime.installedVersion ? `v${runtime.installedVersion}` : "—",
    target:
      showRuntimeLedger && runtime.updateAvailable && runtime.latestVersion
        ? `→ v${runtime.latestVersion}`
        : "",
  }));
  const runtimeSummary = runtimeLedgerLines
    .map((line) =>
      showRuntimeLedger
        ? `${line.label} ${line.current}${line.target ? ` ${line.target}` : ""}`
        : line.current,
    )
    .join(" · ");
  const updateLabel = update.targetVersion ? `v${update.targetVersion}` : "";

  return (
    <ContentSurface
      variant="row"
      ref={ref}
      className={`flex h-9 shrink-0 items-center gap-2 px-2 text-xs ${
        isDragging ? "opacity-40" : ""
      }`}
    >
      <button
        ref={handleRef}
        type="button"
        aria-label={t`Reorder ${agent.label}`}
        className="flex size-4 shrink-0 cursor-grab items-center justify-center text-muted/60 transition-colors hover:text-foreground active:cursor-grabbing"
      >
        <GripVertical className="size-3.5" />
      </button>
      <ProviderIcon
        kind={agent.kind}
        {...(agent.icon ? { icon: agent.icon } : {})}
        fallbackLabel={agent.label}
        className="size-3.5 shrink-0"
      />
      <Button
        size="sm"
        variant="ghost"
        className="-mx-1 h-7 min-w-0 px-1 py-0 text-xs font-normal text-foreground hover:underline"
        onPress={() => onOpenAgentSettings(agent.kind)}
      >
        <span className="truncate">{agent.label}</span>
      </Button>
      {showRuntimeLedger ? (
        <div
          className="ml-auto flex min-w-0 max-w-[45%] flex-col items-end text-[11px] leading-[13px] tabular-nums text-muted/60"
          {...(runtimeSummary ? { title: runtimeSummary } : {})}
        >
          {installedRuntimes.map((runtime, lineIndex) => {
            const line = runtimeLedgerLines[lineIndex];
            if (!line) return null;
            return (
              <span
                key={runtime.id}
                className="flex w-full min-w-0 items-center justify-end gap-[3px] overflow-hidden"
              >
                <span className="min-w-0 shrink-[0.25] truncate">{line.label}</span>
                <span className="min-w-0 shrink-[4] truncate">{line.current}</span>
                {line.target ? (
                  <span className="shrink-0 whitespace-nowrap text-muted/80">{line.target}</span>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : (
        <span
          className="ml-auto min-w-0 max-w-[45%] truncate tabular-nums text-muted/60"
          {...(runtimeSummary ? { title: runtimeSummary } : {})}
        >
          {runtimeSummary ||
            (update.environments.length > 0
              ? update.environments
                  .map((env) => `${env.label} ${env.version ? `v${env.version}` : "—"}`.trim())
                  .join(" · ")
              : update.installedVersion
                ? `v${update.installedVersion}`
                : "—")}
        </span>
      )}
      {update.updatePhase ? (
        <div
          className="flex h-6 min-w-[6.5rem] max-w-[45%] shrink-0 items-center gap-1.5 text-[11px] text-muted"
          role="status"
          {...(isBulkUpdating ? { "aria-live": "off" as const } : {})}
          aria-label={
            !update.targetVersion
              ? update.updatePhase === "queued"
                ? t`Queued`
                : t`Updating ${agent.label}`
              : update.updatePhase === "queued"
                ? t`${agent.label} queued for update to v${update.targetVersion}`
                : update.updatePhase === "probing"
                  ? t`Probing ${agent.label} v${update.targetVersion}`
                  : t`Updating ${agent.label} to v${update.targetVersion}`
          }
        >
          {update.updatePhase === "queued" ? (
            <Clock className="size-3 shrink-0 text-muted/70" aria-hidden="true" />
          ) : (
            <span aria-hidden="true" className="inline-flex shrink-0 items-center">
              <PixelLoader size="xxs" />
            </span>
          )}
          {update.targetVersion ? (
            <span className="truncate">
              {update.updatePhase === "queued" ? (
                <Trans>Queued for v{update.targetVersion}</Trans>
              ) : update.updatePhase === "probing" ? (
                <Trans>Probing v{update.targetVersion}</Trans>
              ) : (
                <Trans>Updating to v{update.targetVersion}</Trans>
              )}
            </span>
          ) : (
            <span className="truncate">
              {update.updatePhase === "queued" ? <Trans>Queued</Trans> : <Trans>Updating</Trans>}
            </span>
          )}
        </div>
      ) : update.targetVersion || update.runtimeUpdate?.updateAvailable ? (
        <Button
          size="sm"
          variant="ghost"
          className="h-6 min-h-6 shrink-0 gap-1.5 px-1.5 py-0 text-[11px] text-muted hover:text-foreground"
          aria-label={
            update.targetVersion
              ? t`Update ${agent.label} to ${updateLabel}`
              : t`Update ${agent.label}`
          }
          isDisabled={isBulkUpdating}
          onPress={() => onUpdate(agent.kind)}
        >
          <ArrowUpCircle className="size-3 shrink-0" />
          {update.targetVersion ? (
            <Trans>Update to v{update.targetVersion}</Trans>
          ) : (
            <Trans>Update</Trans>
          )}
        </Button>
      ) : null}
    </ContentSurface>
  );
}

export function ModelOrderSection(props: { onOpenAgentSettings: (kind: string) => void }) {
  const { t } = useLingui();
  const providerOrder = useSharedSettings((s) => s.providerOrder);
  const machineScopeModes = useSharedSettings((s) => s.machineScopeModes);
  const machineSettings = useSharedSettings((s) => s.machineSettings);
  const setProviderOrder = useSharedSettings((s) => s.setProviderOrder);
  const setMachineScopeMode = useSharedSettings((s) => s.setMachineScopeMode);
  const setMachineProviderOrder = useSharedSettings((s) => s.setMachineProviderOrder);
  const lockProviderOrderToMachine = useSharedSettings((s) => s.lockProviderOrderToMachine);

  const machines = useAgentsScopeMachines(useMachines());
  const selectedMachine = useSelectedMachine();
  const pools = useHostAgentStatusPools(
    agentManagementHostForMachine(selectedMachine).connectionKey,
  );
  const orderLocked = machineScopeModes.providerOrder === "synced";
  const activeOrder = effectiveProviderOrder(
    { machineScopeModes, machineSettings, providerOrder },
    selectedMachine.id,
  );

  const machineEnvId = localMachineKey(selectedMachine.ref.env);
  const installedAgents = getSettingsInstalledAgents(
    pools.windows.filter((status) => machineIdForStatus(status) === machineEnvId),
    pools.wsl.filter((status) => machineIdForStatus(status) === machineEnvId),
  ).filter((status) => !isRetiredPickerKind(status.kind));
  const displayedKinds = resolveDisplayedKinds(installedAgents, activeOrder);
  const byKind = new Map(installedAgents.map((a) => [a.kind, a]));
  const orderedAgents = displayedKinds
    .map((kind) => byKind.get(kind))
    .filter((a): a is AgentStatus => a !== undefined);

  const isCustomized = orderLocked
    ? providerOrder.length > 0
    : (machineSettings[selectedMachine.id]?.providerOrder?.length ?? 0) > 0;
  const applyOrder = (next: string[]) => {
    if (orderLocked) setProviderOrder(next);
    else setMachineProviderOrder(selectedMachine.id, next);
  };
  // Update actions run on the selected machine's host.
  const updates = useProviderUpdates(orderedAgents, selectedMachine);
  const outdatedCount = updates.outdatedKinds.length;
  const updateAllProgress = updates.updateAllProgress;
  const updateAllProgressAriaLabel = updateAllProgress
    ? t`Updating providers (${updateAllProgress.completed} of ${updateAllProgress.total} complete)`
    : "";

  function handleDragEnd(event: DragEndEvent) {
    if (event.canceled) return;
    const src = event.operation.source;
    if (!src || !isSortable(src)) return;
    const fromIndex = src.initialIndex;
    const toIndex = src.index;
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    const next = [...displayedKinds];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    applyOrder(next);
  }

  if (orderedAgents.length === 0) return null;

  return (
    <div
      id="agentsGeneral.modelOrder"
      data-settings-anchor="agentsGeneral.modelOrder"
      className="scroll-mt-4 space-y-2"
    >
      <div className="flex h-6 items-center gap-2 [html[data-compact-layout]_&]:h-11">
        <p className="text-sm font-medium text-foreground">
          <Trans>Providers</Trans>
        </p>
        {isCustomized ? (
          <button
            type="button"
            onClick={() => applyOrder([])}
            aria-label={t`Reset model order`}
            className="flex size-5 items-center justify-center rounded text-muted/70 transition-colors hover:bg-surface hover:text-foreground"
          >
            <RotateCcw className="size-3" />
          </button>
        ) : null}
        {updateAllProgress || outdatedCount > 0 ? (
          <div
            className="ml-auto flex min-w-0 justify-end"
            {...(updateAllProgress
              ? {
                  role: "status",
                  "aria-live": "polite" as const,
                  "aria-label": updateAllProgressAriaLabel,
                }
              : {})}
          >
            <Button
              size="sm"
              variant="ghost"
              className="h-6 min-h-6 max-w-full gap-1.5 px-2 text-[11px]"
              aria-label={
                updateAllProgress ? updateAllProgressAriaLabel : t`Update all (${outdatedCount})`
              }
              {...(updates.isUpdatingAll
                ? { "aria-disabled": true }
                : { onPress: updates.updateAll })}
            >
              {updateAllProgress ? (
                <>
                  <span aria-hidden="true" className="inline-flex shrink-0 items-center">
                    <PixelLoader size="xxs" />
                  </span>
                  <span className="truncate">
                    <Trans>
                      Updating ({updateAllProgress.completed}/{updateAllProgress.total})
                    </Trans>
                  </span>
                </>
              ) : (
                <>
                  <ArrowUpCircle className="size-3 shrink-0" />
                  <Trans>Update all ({outdatedCount})</Trans>
                </>
              )}
            </Button>
          </div>
        ) : null}
      </div>
      <p className="text-xs text-muted">
        {orderLocked || machines.length <= 1 ? (
          <Trans>Drag to reorder how providers appear in the model picker.</Trans>
        ) : (
          <Trans>Drag to reorder providers on {selectedMachine.label}.</Trans>
        )}
      </p>
      {machines.length > 1 ? (
        <div
          id="agentsGeneral.providerOrderLock"
          data-settings-anchor="agentsGeneral.providerOrderLock"
          className="flex scroll-mt-4 items-center justify-between gap-4 py-1"
        >
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">
              <Trans>Same provider order on all machines</Trans>
            </p>
            <p className="text-[11px] text-muted">
              {orderLocked ? (
                <Trans>Keep one provider order everywhere. Turn off to arrange per machine.</Trans>
              ) : (
                <Trans>Locking keeps this machine's order and applies it everywhere.</Trans>
              )}
            </p>
          </div>
          <ToggleSwitch
            size="sm"
            aria-label={t`Same provider order on all machines`}
            isSelected={orderLocked}
            onChange={(selected) => {
              if (selected) lockProviderOrderToMachine(selectedMachine.id);
              else setMachineScopeMode("providerOrder", "per-machine");
            }}
          />
        </div>
      ) : null}
      <DragDropProvider onDragEnd={handleDragEnd}>
        <div className="flex flex-col gap-1">
          {orderedAgents.map((agent, index) => (
            <SortableProviderRow
              key={agent.kind}
              agent={agent}
              index={index}
              update={updates.entryFor(agent.kind)}
              isBulkUpdating={updates.isUpdatingAll}
              onUpdate={updates.updateKind}
              onOpenAgentSettings={props.onOpenAgentSettings}
            />
          ))}
        </div>
      </DragDropProvider>
    </div>
  );
}
