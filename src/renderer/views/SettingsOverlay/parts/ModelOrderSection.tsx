import { useState } from "react";
import { DragDropProvider, type DragEndEvent } from "@dnd-kit/react";
import { isSortable } from "@dnd-kit/react/sortable";
import { Button, toast } from "@heroui/react";
import { ArrowUpCircle, Search } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { friendlyError } from "@/shared/messages";
import { PixelLoader, ToggleSwitch } from "@/renderer/components/common";
import { CARD_SORT_SENSORS } from "@/renderer/components/common/cardSortSensors";
import { setHostAgentDisabled } from "@/renderer/state/pairedHostSettings";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useAgentsScopeMachines, useMachines, useSelectedMachine } from "@/renderer/state/machines";
import { useProviderUpdates } from "../../../components/providers/settings/useProviderUpdates";
import {
  matchesProviderQuery,
  useMachineOrderedProviders,
} from "./machineScope/useMachineProviders";
import { DisabledProviderRow, SortableProviderRow } from "./ProviderOrderRows";

export function ProviderOrderLockRow() {
  const { t } = useLingui();
  const machineScopeModes = useSharedSettings((s) => s.machineScopeModes);
  const setMachineScopeMode = useSharedSettings((s) => s.setMachineScopeMode);
  const lockProviderOrderToMachine = useSharedSettings((s) => s.lockProviderOrderToMachine);
  const machines = useAgentsScopeMachines(useMachines());
  const selectedMachine = useSelectedMachine();
  const orderLocked = machineScopeModes.providerOrder === "synced";

  if (machines.length <= 1) return null;

  return (
    <div
      id="agentsGeneral.providerOrderLock"
      data-settings-anchor="agentsGeneral.providerOrderLock"
      className="flex scroll-mt-4 items-center justify-between gap-4 px-3.5 py-2.5"
    >
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">
          <Trans>Same provider order on all machines</Trans>
        </p>
        <p className="text-xs text-muted">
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
  );
}

export function ModelOrderSection(props: {
  onOpenAgentSettings: (kind: string) => void;
  refreshToken?: number;
}) {
  const { t } = useLingui();
  const {
    selectedMachine,
    agentHost,
    orderedAgents,
    activeAgents,
    disabledAgents: disabledOrderedAgents,
    attentionKinds,
    orderLocked,
    providerOrder,
    machineSettings,
    setProviderOrder,
    setMachineProviderOrder,
    canToggleDisabled,
  } = useMachineOrderedProviders();

  const isCustomized = orderLocked
    ? providerOrder.length > 0
    : (machineSettings[selectedMachine.id]?.providerOrder?.length ?? 0) > 0;
  const applyOrder = (next: string[]) => {
    if (orderLocked) setProviderOrder(next);
    else setMachineProviderOrder(selectedMachine.id, next);
  };

  // Update actions run on the selected machine's host and exclude disabled providers.
  const updates = useProviderUpdates(activeAgents, selectedMachine, {
    ...(props.refreshToken !== undefined ? { refreshToken: props.refreshToken } : {}),
  });
  const outdatedCount = updates.outdatedKinds.length;
  const updateAllProgress = updates.updateAllProgress;
  const updateAllProgressAriaLabel = updateAllProgress
    ? t`Updating providers (${updateAllProgress.completed} of ${updateAllProgress.total} complete)`
    : "";

  const [filterQuery, setFilterQuery] = useState("");
  const normalizedQuery = filterQuery.trim().toLowerCase();
  const isFiltered = normalizedQuery !== "";
  const showFilterInput = orderedAgents.length >= 6 || filterQuery !== "";

  const visibleActiveAgents = activeAgents.filter((agent) =>
    matchesProviderQuery(agent, normalizedQuery),
  );
  const visibleDisabledAgents = disabledOrderedAgents.filter((agent) =>
    matchesProviderQuery(agent, normalizedQuery),
  );

  function handleDragEnd(event: DragEndEvent) {
    if (event.canceled || isFiltered) return;
    const src = event.operation.source;
    if (!src || !isSortable(src)) return;
    const fromIndex = src.initialIndex;
    const toIndex = src.index;
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    const nextActive = activeAgents.map((agent) => agent.kind);
    const [moved] = nextActive.splice(fromIndex, 1);
    if (!moved) return;
    nextActive.splice(toIndex, 0, moved);
    applyOrder([...nextActive, ...disabledOrderedAgents.map((agent) => agent.kind)]);
  }

  function handleMoveToTop(kind: string) {
    if (isFiltered) return;
    const nextActive = activeAgents.map((agent) => agent.kind).filter((item) => item !== kind);
    nextActive.unshift(kind);
    applyOrder([...nextActive, ...disabledOrderedAgents.map((agent) => agent.kind)]);
  }

  function handleSetDisabled(kind: string, disabled: boolean) {
    if (!canToggleDisabled) return;
    const targetHost = agentHost;
    const targetMachine = selectedMachine;
    void Promise.resolve(setHostAgentDisabled(targetHost.connectionKey, kind, disabled))
      .then(() => {
        if (!disabled && targetMachine.status === "online") {
          const wslDistros =
            targetMachine.ref.env.kind === "wsl" ? [targetMachine.ref.env.distro] : [];
          return targetHost
            .rediscoverAgents(wslDistros, { agentKinds: [kind] })
            .catch(() => undefined);
        }
        return undefined;
      })
      .catch((error) => toast.danger(friendlyError(error)));
  }

  if (orderedAgents.length === 0) return null;

  return (
    <div
      id="agentsGeneral.modelOrder"
      data-settings-anchor="agentsGeneral.modelOrder"
      className="scroll-mt-4 space-y-2"
    >
      <div className="flex min-h-6 flex-wrap items-center gap-2 [html[data-compact-layout]_&]:min-h-11">
        <p className="text-sm font-medium text-foreground">
          <Trans>Providers</Trans>
        </p>

        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2 gap-y-1">
          {showFilterInput ? (
            <label className="flex h-6 items-center gap-1.5 rounded-3xl border border-[var(--hairline)] bg-[var(--field-background)] px-2 text-muted focus-within:border-[var(--hairline-strong)] focus-within:text-foreground [html[data-compact-layout]_&]:min-h-9">
              <Search className="size-3 shrink-0" />
              <input
                type="search"
                aria-label={t`Filter providers`}
                placeholder={t`Filter…`}
                value={filterQuery}
                onChange={(event) => setFilterQuery(event.target.value)}
                {...(filterQuery ? { "data-overlay-escape-owner": "" } : {})}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && filterQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    setFilterQuery("");
                  }
                }}
                className="poracode-borderless-field w-24 bg-transparent text-[11px] text-foreground outline-none placeholder:text-muted sm:w-32"
              />
            </label>
          ) : null}

          {updates.isChecking ? (
            <span
              role="status"
              className="inline-flex h-6 shrink-0 items-center gap-1.5 text-[11px] text-muted"
            >
              <span aria-hidden="true" className="inline-flex shrink-0 items-center">
                <PixelLoader size="xxs" />
              </span>
              <span className="truncate">
                {outdatedCount > 0 || updateAllProgress ? (
                  <Trans>Checking…</Trans>
                ) : (
                  <Trans>Checking for updates…</Trans>
                )}
              </span>
            </span>
          ) : null}

          {updateAllProgress || outdatedCount > 0 ? (
            <div
              className="flex min-w-0 justify-end"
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
                className="h-6 min-h-6 max-w-full gap-1.5 px-2 text-[11px] [html[data-compact-layout]_&]:min-h-9"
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

          {isCustomized ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t`Reset order`}
              className="h-6 min-h-6 px-1.5 text-[11px] text-muted hover:text-foreground [html[data-compact-layout]_&]:min-h-9"
              onPress={() => applyOrder([])}
            >
              <Trans>Reset order</Trans>
            </Button>
          ) : null}
        </div>
      </div>

      {visibleActiveAgents.length === 0 && visibleDisabledAgents.length === 0 ? (
        <p className="py-4 text-center text-xs text-muted">
          <Trans>No matching providers.</Trans>
        </p>
      ) : null}

      {visibleActiveAgents.length > 0 ? (
        <DragDropProvider sensors={CARD_SORT_SENSORS} onDragEnd={handleDragEnd}>
          <div className="flex flex-col gap-1">
            {visibleActiveAgents.map((agent, index) => (
              <SortableProviderRow
                key={agent.kind}
                agent={agent}
                index={index}
                reorderEnabled={!isFiltered}
                canDisable={canToggleDisabled}
                update={updates.entryFor(agent.kind)}
                needsLogin={attentionKinds.has(agent.kind)}
                isBulkUpdating={updates.isUpdatingAll}
                onUpdate={updates.updateKind}
                onOpenAgentSettings={props.onOpenAgentSettings}
                onDisable={(kind) => handleSetDisabled(kind, true)}
                onMoveToTop={handleMoveToTop}
              />
            ))}
          </div>
        </DragDropProvider>
      ) : null}

      {visibleDisabledAgents.length > 0 ? (
        <div className="space-y-1.5 pt-2">
          <p className="text-xs font-medium text-muted">
            <Trans>Disabled ({visibleDisabledAgents.length})</Trans>
          </p>
          <div className="flex flex-col gap-1">
            {visibleDisabledAgents.map((agent) => (
              <DisabledProviderRow
                key={agent.kind}
                agent={agent}
                canEnable={canToggleDisabled}
                onOpenAgentSettings={props.onOpenAgentSettings}
                onEnable={(kind) => handleSetDisabled(kind, false)}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
