import { Tooltip } from "@heroui/react";
import { X } from "lucide-react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { createPortal } from "react-dom";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import {
  cancelAgentDiscovery,
  useRemoteAgentRefreshes,
} from "@/renderer/actions/agentDiscoveryActions";
import {
  floatingBubblePillClass,
  floatingGlassBubbleElevatedClass,
} from "@/renderer/components/layout/floatingGlass";
import { countDiscoveredAgentGroups } from "./agentDiscoveryGroups";
import { AgentDiscoveryScreen } from "./AgentDiscoveryScreen";
import { useDiscoveryIndicatorAutoHide } from "./useDiscoveryIndicatorAutoHide";

const indicatorShellClass = `${floatingBubblePillClass} ${floatingGlassBubbleElevatedClass} agent-discovery-indicator text-foreground`;

/** Mini radar: a sweeping beam while a scan runs, a still scope once it ends. */
function DiscoveryScanner({ scanning }: { scanning: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="agent-discovery-scanner"
      {...(scanning ? { "data-scanning": "" } : {})}
    >
      <span className="agent-discovery-scanner__beam" />
      <span className="agent-discovery-scanner__dot" />
    </span>
  );
}

/** Clears the finished, still-hidden scan the pill's timer was started for. */
function dismissFinishedDiscovery() {
  const state = useAgentStatusesStore.getState();
  // The timer can fire before React re-renders after a store change (a new
  // scan, Show, or a manual refresh), so re-check the live state first.
  if (
    state.inFirstLaunchDiscovery &&
    state.discoveryHidden &&
    !state.discoveryScanning &&
    !state.discoveryAutoHideCancelled
  )
    state.resetDiscoveredAgents();
}

/** The background pill for an active scan; mounting fresh keeps each timer new. */
function DiscoveryIndicatorPill() {
  const { t } = useLingui();
  const scanning = useAgentStatusesStore((s) => s.discoveryScanning);
  const autoHideCancelled = useAgentStatusesStore((s) => s.discoveryAutoHideCancelled);
  // Profiles and extra environments nest in their agent's card, so the pill
  // counts cards (agents), matching the discovery screen's status line.
  const foundCount = useAgentStatusesStore((s) => countDiscoveredAgentGroups(s.discoveredAgents));
  const setHidden = useAgentStatusesStore((s) => s.setDiscoveryHidden);
  // A finished scan's pill clears itself; a running scan keeps its only handle.
  const { ref, leaving, pauseProps } = useDiscoveryIndicatorAutoHide(
    !scanning && !autoHideCancelled,
    dismissFinishedDiscovery,
  );
  return (
    <div
      ref={ref}
      className={`${indicatorShellClass} gap-0.5 p-0.5`}
      data-agent-discovery-indicator=""
      {...(leaving ? { "data-leaving": "" } : {})}
      {...pauseProps}
    >
      {/* Must stay the first button: the discovery screen focuses
          `[data-agent-discovery-indicator] button` when it hides. */}
      <button
        type="button"
        onClick={() => setHidden(false)}
        aria-label={t`Show agent discovery`}
        className="agent-discovery-indicator__action flex h-6 items-center gap-2 rounded-full ps-1 pe-2.5 transition-colors hover:bg-foreground/10"
      >
        <DiscoveryScanner scanning={scanning} />
        <span aria-live="polite" className="tabular-nums">
          {foundCount > 0 ? (
            <Plural value={foundCount} one="# agent found" other="# agents found" />
          ) : (
            <Trans>Discovering agents…</Trans>
          )}
        </span>
      </button>
      <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-foreground/10" />
      <Tooltip delay={150}>
        <Tooltip.Trigger>
          <button
            type="button"
            aria-label={t`Cancel agent discovery`}
            onClick={cancelAgentDiscovery}
            className="agent-discovery-indicator__action agent-discovery-indicator__action--end grid size-6 place-items-center rounded-full text-muted transition-colors hover:bg-foreground/10 hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </Tooltip.Trigger>
        <Tooltip.Content>
          <Trans>Cancel agent discovery</Trans>
        </Tooltip.Content>
      </Tooltip>
    </div>
  );
}

/** One owner for discovery, including its background indicator across pages. */
export function AgentDiscoveryOverlay() {
  const active = useAgentStatusesStore((s) => s.inFirstLaunchDiscovery);
  const hidden = useAgentStatusesStore((s) => s.discoveryHidden);
  const remoteRefreshes = useRemoteAgentRefreshes();
  if (!active && remoteRefreshes.size === 0) return null;
  if (active && !hidden)
    return (
      <AgentDiscoveryScreen
        onHide={() => {
          // A running scan hides into the background pill; a finished scan
          // dismisses outright (its rows live only for this session).
          const state = useAgentStatusesStore.getState();
          if (state.discoveryScanning) state.setDiscoveryHidden(true);
          else state.resetDiscoveredAgents();
        }}
        onCancel={cancelAgentDiscovery}
      />
    );
  return createPortal(
    <div className="fixed bottom-5 right-5 z-[60] flex flex-col items-end gap-2">
      {[...remoteRefreshes].map(([id, label]) => (
        <div
          key={id}
          role="status"
          className={`${indicatorShellClass} max-w-[calc(100vw-2.5rem)] gap-2 ps-1.5 pe-3`}
        >
          <DiscoveryScanner scanning />
          <span className="truncate">
            <Trans>Discovering agents…</Trans>
          </span>
          <span className="truncate text-muted">{label}</span>
        </div>
      ))}
      {active ? <DiscoveryIndicatorPill /> : null}
    </div>,
    document.body,
  );
}
