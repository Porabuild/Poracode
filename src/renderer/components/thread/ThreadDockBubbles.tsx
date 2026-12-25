import type { ReactNode } from "react";
import { Activity, ListChecks } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import {
  normalizeThreadDocksOrder,
  type ThreadDockKind,
  type ThreadDocksPlacement,
} from "@/shared/settings";
import { toggleThreadDocksPanel } from "@/renderer/actions/panelActions";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useThreadBackgroundTasksDockStore } from "@/renderer/state/threadBackgroundTasksDockStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { formatElapsed } from "@/renderer/utils/formatTime";
import type { ThreadGoalDockState } from "./threadGoalState";
import { ThreadDockBubble } from "./ThreadDockUI";
import { ThreadGoalStatusIcon } from "./ThreadGoalStatusIcon";
import { ThreadArtifactsBubble } from "./ThreadArtifactsBubble";
import { ThreadImagesBubble } from "./ThreadImagesBubble";
import { useGoalElapsedSeconds } from "./threadGoalTiming";
import { useRightPanelAgentKindCounts } from "./ChatPane/parts/items/ActiveSubAgentTile";
import {
  useThreadBackgroundTasks,
  useVisibleThreadBackgroundTasks,
  type ThreadDocksSummary,
} from "./useThreadDocksSummary";

/**
 * Compact stand-ins for the informational docks while they live in the right
 * panel: one 28px glass pill per dock with content, showing the single most
 * useful number (goal elapsed, plan progress, running agents, running tasks).
 * Clicking opens the Docks tab scrolled to that section; clicking the active
 * one closes the panel again.
 */
export function ThreadDockBubbles({
  summary,
  threadId,
}: {
  summary: ThreadDocksSummary;
  threadId: string;
}) {
  const { t } = useLingui();
  const panelShowing = usePanelStore((s) => s.threadDocksPanelOpen && s.rightPanelTab === "docks");
  // The bubbles are one group for one panel: while the Docks tab is showing,
  // every bubble is pressed and clicking any of them hides the panel, so the
  // "Hide <dock>" name always describes what the click does.
  const isActive = (_kind: ThreadDockKind) => panelShowing;
  const order = normalizeThreadDocksOrder(useSharedSettings((s) => s.threadDocksOrder));
  const agentKindCounts = useRightPanelAgentKindCounts(threadId);
  const agentBubbleAnchor: ThreadDockKind =
    order.find(
      (kind) =>
        (kind === "agents" && agentKindCounts.subagent > 0) ||
        (kind === "crossagents" && agentKindCounts.crossagent > 0) ||
        (kind === "workflows" && agentKindCounts.workflow > 0),
    ) ?? "agents";
  const agentBubble =
    summary.activeAgentCount > 0 ? (
      <DockBubble
        key="agents"
        kind="agents"
        threadId={threadId}
        label={t`Agents`}
        active={isActive("agents")}
        icon={<WorkingAgentsBubbleIcon />}
      >
        <span className="[font-variant-numeric:tabular-nums]">{summary.activeAgentCount}</span>
      </DockBubble>
    ) : null;

  const bubbles: Record<ThreadDockKind, ReactNode> = {
    vision: null,
    goal: summary.goal ? (
      <GoalBubble key="goal" threadId={threadId} state={summary.goal} active={isActive("goal")} />
    ) : null,
    plan: summary.plan ? (
      <DockBubble
        key="plan"
        kind="plan"
        threadId={threadId}
        label={t`Plan`}
        active={isActive("plan")}
        icon={<ListChecks className="size-3.5 shrink-0 text-muted" />}
      >
        <span className="[font-variant-numeric:tabular-nums]">
          {summary.plan.steps.filter((step) => step.status === "completed").length}/
          {summary.plan.steps.length}
        </span>
      </DockBubble>
    ) : null,
    agents: agentBubbleAnchor === "agents" ? agentBubble : null,
    crossagents: agentBubbleAnchor === "crossagents" ? agentBubble : null,
    workflows: agentBubbleAnchor === "workflows" ? agentBubble : null,
    backgroundTasks: (
      <ThreadBackgroundTasksBubble
        key="backgroundTasks"
        threadId={threadId}
        active={panelShowing}
      />
    ),
    images: <ThreadImagesBubble key="images" threadId={threadId} />,
    files: null,
    artifacts: <ThreadArtifactsBubble key="artifacts" threadId={threadId} />,
    changes: null,
    info: null,
    context: null,
    usage: null,
  };

  return <>{order.map((kind) => bubbles[kind])}</>;
}

/**
 * Live task count. Hiding the dock must not hide the only way to rediscover
 * still-running work, so a hidden dock keeps an unpressed recovery bubble whose
 * name describes the next click. With composer placement the bubble appears
 * only while the dock is hidden and restores it in place; there is no panel.
 */
export function ThreadBackgroundTasksBubble({
  threadId,
  placement = "right",
  active = false,
}: {
  threadId: string;
  placement?: ThreadDocksPlacement;
  /** Whether the Docks panel is showing; right placement only. */
  active?: boolean;
}) {
  const { t } = useLingui();
  const liveTaskCount = useThreadBackgroundTasks(threadId).length;
  const tasksHidden = useVisibleThreadBackgroundTasks(threadId).length === 0;
  const docksInComposer = placement === "composer";
  if (liveTaskCount === 0 || (docksInComposer && !tasksHidden)) return null;
  return (
    <DockBubble
      kind="backgroundTasks"
      label={t`Background tasks`}
      active={!tasksHidden && !docksInComposer && active}
      onPress={() => {
        useThreadBackgroundTasksDockStore.getState().show(threadId);
        if (docksInComposer) return;
        if (tasksHidden) usePanelStore.getState().openThreadDocksPanel("backgroundTasks", threadId);
        else toggleThreadDocksPanel("backgroundTasks", threadId);
      }}
      icon={<Activity className="size-3.5 shrink-0 text-muted" />}
    >
      <span className="[font-variant-numeric:tabular-nums]">{liveTaskCount}</span>
    </DockBubble>
  );
}

function GoalBubble({
  threadId,
  state,
  active,
}: {
  threadId: string;
  state: ThreadGoalDockState;
  active: boolean;
}) {
  const { t } = useLingui();
  const elapsedSeconds = useGoalElapsedSeconds(state);
  return (
    <DockBubble
      kind="goal"
      threadId={threadId}
      label={t`Goal`}
      tooltip={state.objective}
      active={active}
      icon={<ThreadGoalStatusIcon status={state.status} />}
    >
      {elapsedSeconds > 0 ? (
        <span className="[font-variant-numeric:tabular-nums]">{formatElapsed(elapsedSeconds)}</span>
      ) : null}
    </DockBubble>
  );
}

const BOT_SVG_PROPS = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

/**
 * Crisp 14px Lucide Bot composed onto separate SVG boxes for animated parts so
 * eye blinks and the transceiver antenna pulse run on GPU compositor layers
 * without rotating strokes or painting a hazy backdrop halo.
 */
function WorkingAgentsBubbleIcon() {
  return (
    <span
      className="poracode-agents-working-icon relative inline-flex size-3.5 shrink-0 items-center justify-center text-foreground"
      aria-hidden="true"
    >
      <svg {...BOT_SVG_PROPS} className="size-3.5">
        <rect width="16" height="12" x="4" y="8" rx="2" />
        <path d="M2 14h2" />
        <path d="M20 14h2" />
      </svg>
      <svg
        {...BOT_SVG_PROPS}
        className="poracode-agents-working-icon__eyes pointer-events-none absolute inset-0 size-3.5"
      >
        <path d="M9 13v2" />
        <path d="M15 13v2" />
      </svg>
      <svg
        {...BOT_SVG_PROPS}
        className="poracode-agents-working-icon__antenna pointer-events-none absolute inset-0 size-3.5"
      >
        <path d="M12 8V4H8" />
        <circle cx="8" cy="4" r="1.4" fill="currentColor" stroke="none" />
      </svg>
    </span>
  );
}

function DockBubble({
  kind,
  threadId,
  label,
  tooltip,
  active,
  icon,
  children,
  onPress,
}: {
  kind: ThreadDockKind;
  threadId?: string;
  label: string;
  tooltip?: string;
  active: boolean;
  icon: ReactNode;
  children?: ReactNode;
  onPress?: () => void;
}) {
  return (
    <ThreadDockBubble
      dataValue={kind}
      label={label}
      {...(tooltip ? { tooltip } : {})}
      active={active}
      icon={icon}
      onPress={onPress ?? (() => toggleThreadDocksPanel(kind, threadId))}
    >
      {children}
    </ThreadDockBubble>
  );
}
