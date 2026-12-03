import { useLocalUsageAccountInventory } from "@/renderer/components/providers/useLocalUsageAccountInventory";
import { startTransition, useState } from "react";
import { ChevronsDownUp, ChevronsUpDown, RefreshCw, Settings2 } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { openUsageSettings } from "@/renderer/actions/panelActions";
import { panelHeaderIconButtonClass } from "@/renderer/components/layout/sidebarChrome";
import {
  resolveDisplayedProviders,
  resolveHostUsageProviders,
} from "@/renderer/components/providers/usageProviders";
import { useUsagePanelScope } from "@/renderer/components/providers/useUsagePanelScope";
import { HostUsageInfo } from "@/renderer/components/providers/HostUsageInfo";
import { useHostUsage } from "@/renderer/state/hostUsageStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useUsageScopeStore } from "@/renderer/state/usageScopeStore";

/**
 * Usage-tab actions rendered in the shared right-panel header (so the panel
 * body needs no second header of its own). Reads the same settings the body
 * does, so collapse/order state stays in sync across the two.
 */
export function UsagePanelHeaderActions(props: { dragControlClass: string }) {
  const { dragControlClass } = props;
  const { t } = useLingui();
  const providerOrder = useSharedSettings((s) => s.usage.providerOrder);
  const disabledProviders = useSharedSettings((s) => s.usage.disabledProviders);
  const collapsedProviders = useSharedSettings((s) => s.usage.collapsedProviders);
  const agentInstances = useSharedSettings((s) => s.agentInstances);
  const setUsageSetting = useSharedSettings((s) => s.setUsageSetting);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const requestRefresh = useUsageScopeStore((s) => s.requestRefresh);

  const scope = useUsagePanelScope();
  const usage = useHostUsage(scope.effectiveId ?? "");
  const canRefresh =
    scope.server?.scopes.includes("session:read") &&
    scope.server.scopes.includes("session:operate");
  const refreshing = scope.remote ? usage.refreshing : isRefreshing;
  const disabled = scope.remote ? !canRefresh || usage.refreshing : isRefreshing;
  const usageInventory = useLocalUsageAccountInventory();
  const displayed = scope.remote
    ? resolveHostUsageProviders(
        scope.server?.scopes.includes("session:read") ? usage.snapshots : [],
        providerOrder,
        undefined,
      )
    : resolveDisplayedProviders(providerOrder, disabledProviders, agentInstances, usageInventory);
  const allCollapsed =
    displayed.length > 0 && displayed.every((p) => collapsedProviders.includes(p.id));

  const refreshNow = () => {
    if (disabled) return;
    setIsRefreshing(true);
    requestRefresh();
    window.setTimeout(() => setIsRefreshing(false), 450);
  };

  const toggleCollapseAll = () => {
    const displayedIds = new Set(displayed.map((p) => p.id));
    const next = allCollapsed
      ? collapsedProviders.filter((id) => !displayedIds.has(id))
      : [...new Set([...collapsedProviders, ...displayedIds])];
    startTransition(() => setUsageSetting("collapsedProviders", next));
  };

  const buttonClass = `${dragControlClass} ${panelHeaderIconButtonClass}`;

  return (
    <>
      {scope.remote ? <HostUsageInfo className={`${buttonClass} size-5 min-h-5 min-w-5`} /> : null}
      {displayed.length > 0 ? (
        <button
          type="button"
          className={buttonClass}
          title={allCollapsed ? t`Expand all` : t`Collapse all`}
          onClick={toggleCollapseAll}
        >
          {allCollapsed ? (
            <ChevronsUpDown className="size-3.5" />
          ) : (
            <ChevronsDownUp className="size-3.5" />
          )}
        </button>
      ) : null}
      <button
        type="button"
        className={buttonClass}
        title={t`Usage settings`}
        onClick={openUsageSettings}
      >
        <Settings2 className="size-3.5" />
      </button>
      <button
        type="button"
        className={buttonClass}
        title={t`Refresh`}
        disabled={disabled}
        onClick={refreshNow}
      >
        <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
      </button>
    </>
  );
}
