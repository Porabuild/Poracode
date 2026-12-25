import { Fragment, useEffect, useState, type ReactNode } from "react";
import { toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Bot,
  Check,
  CircleAlert,
  CirclePause,
  CircleSlash,
  CornerDownRight,
  GitBranch,
  X,
} from "lucide-react";
import { useShallow } from "zustand/shallow";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useThreadRuntimeItem } from "@/renderer/state/useThreadRuntimeItem";
import { showSubAgentPanel } from "@/renderer/actions/panelActions";
import { useThreadSubAgentDockStore } from "@/renderer/state/threadSubAgentDockStore";
import { useThreadLiveWorkflowStore } from "@/renderer/state/threadLiveWorkflowStore";
import { useWorkflowRun } from "@/renderer/state/useWorkflowRun";
import { useHostAgentStatuses } from "@/renderer/hooks/useHostAgentStatuses";
import {
  selectActiveSubAgentParentItemIds,
  selectTerminalSubAgentParentItemsInView,
} from "@/renderer/state/subAgentSelectors";
import { useThreadHistoryIndexEntry } from "@/renderer/state/threadHistoryIndex";
import { selectFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import { getChildItemIdsStoreSelector, getRuntimeItemStoreSelector } from "../../chatPaneSelectors";
import { loadRuntimeItemThroughHistory } from "../../loadRuntimeItemThroughHistory";
import { getRuntimeItemPayload } from "@/renderer/state/slices/runtimeEventSlice";
import {
  extractAcpGenericInstanceId,
  extractAgentProfileInstanceId,
  isWorkflowRunLive,
  type ProjectLocation,
  type Thread,
  type ToolCallPayload,
  type WorkflowRun,
} from "@/shared/contracts";
import type { ThreadDocksPlacement } from "@/shared/settings";
import type { ThreadCrewBinding } from "@/shared/crew";
import { ThreadDocksPlacementToggle } from "../../../ThreadDocksPlacementToggle";
import {
  deriveToolDisplay,
  isCrossagentTool,
  isWorkflowTool,
  readSubAgentType,
  settledAgentToolStatus,
} from "./toolDisplay";
import { AnimatedFraction } from "@/renderer/components/common/AnimatedNumber";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { getProviderManifest } from "@/renderer/components/providers/providerManifest";
import { formatTokenCount } from "@/renderer/components/thread/formatTokenCount";
import { CountBadge } from "@/renderer/components/common/CountBadge";
import {
  ThreadDockActionRow,
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockList,
  ThreadDockOlderRows,
  ThreadDockSection,
  partitionOlderDockRows,
} from "../../../ThreadDockUI";
import { CrewDockSection } from "../../../CrewDockSection";
import { parseWorkflowInfo } from "./workflowDisplay";
import {
  SubAgentProgressMeta,
  buildSubAgentRowText,
  hasSubAgentProgressMeta,
  readSubAgentLiveLabel,
  splitAgentTitleMeta,
} from "./subAgentProgressMeta";

const EMPTY_VISIBLE_IDS = Object.freeze([]) as readonly string[];
const EMPTY_VISIBLE_KINDS = Object.freeze([]) as readonly TerminalAgentKind[];
const EMPTY_VISIBLE_FAILED = Object.freeze([]) as readonly boolean[];

// Latest dock-row open request. A pending history hydration only opens the
// panel while it is still the newest click, so last intent wins when two
// Older rows race their paging.
let latestAgentRowOpenRequest = 0;

export type ActiveAgentKind = "subagent" | "crossagent" | "workflow";
type TerminalAgentKind = Exclude<ActiveAgentKind, "workflow">;

/**
 * Visible (non-dismissed) settled agent rows with their dock kind. Scans the
 * merged runtime view — hydrated window plus the loaded history index — so
 * sessions older than the window still surface in the right-panel dock.
 */
function useVisibleTerminalAgents(threadId: string): {
  visibleIds: readonly string[];
  kinds: readonly TerminalAgentKind[];
  /** Parallel to `visibleIds`: settled-run failure flags from the merged view. */
  failed: readonly boolean[];
} {
  const entry = useThreadHistoryIndexEntry(threadId);
  const dismissed = useThreadSubAgentDockStore((s) => s.dismissedByThread[threadId]);
  const selection = useAppStore((s) =>
    selectTerminalSubAgentParentItemsInView(
      threadId,
      s.runtimeItemIdsByThread[threadId],
      s.runtimeItemsByIdByThread[threadId],
      s.runtimeStructuralVersionByThread?.[threadId] ?? 0,
      entry,
    ),
  );
  if (!dismissed) {
    return { visibleIds: selection.itemIds, kinds: selection.kinds, failed: selection.failed };
  }
  const visibleIds: string[] = [];
  const kinds: TerminalAgentKind[] = [];
  const failed: boolean[] = [];
  selection.itemIds.forEach((id, index) => {
    if (dismissed[id]) return;
    visibleIds.push(id);
    kinds.push(selection.kinds[index]!);
    failed.push(selection.failed[index]!);
  });
  return { visibleIds, kinds, failed };
}

/** Visible (non-dismissed) active agent item ids with their dock kind. */
function useVisibleActiveAgents(threadId: string): {
  visibleIds: readonly string[];
  kinds: readonly ActiveAgentKind[];
} {
  const ids = useAppStore((s) => selectActiveSubAgentParentItemIds(s, threadId));
  const dismissed = useThreadSubAgentDockStore((s) => s.dismissedByThread[threadId]);
  const visibleIds = dismissed ? ids.filter((id) => !dismissed[id]) : ids;
  const kinds = useAppStore(
    useShallow((s) =>
      visibleIds.map((id) => {
        const item = getRuntimeItemStoreSelector(threadId, id)(s);
        const payload = item
          ? getRuntimeItemPayload<ToolCallPayload>(item, "tool_call")
          : undefined;
        if (isWorkflowTool(payload)) return "workflow" as const;
        return isCrossagentTool(payload) ? ("crossagent" as const) : ("subagent" as const);
      }),
    ),
  );
  return { visibleIds, kinds };
}

function countAgentKinds(
  ...kindLists: readonly (readonly ActiveAgentKind[])[]
): Record<ActiveAgentKind, number> {
  const counts: Record<ActiveAgentKind, number> = { subagent: 0, crossagent: 0, workflow: 0 };
  for (const list of kindLists) {
    for (const kind of list) counts[kind] += 1;
  }
  return counts;
}

/** Per-kind counts of the visible active agents — drives the mobile info chips. */
export function useActiveAgentKindCounts(threadId: string): Record<ActiveAgentKind, number> {
  const { kinds } = useVisibleActiveAgents(threadId);
  return countAgentKinds(kinds);
}

/** Per-kind counts of visible active and settled agent rows in the right-panel docks. */
export function useRightPanelAgentKindCounts(threadId: string): Record<ActiveAgentKind, number> {
  const { kinds: activeKinds } = useVisibleActiveAgents(threadId);
  const { kinds: olderKinds } = useVisibleTerminalAgents(threadId);
  return countAgentKinds(activeKinds, olderKinds);
}

interface ActiveSubAgentTileProps {
  threadId: string;
  projectLocation?: ProjectLocation;
  crewBinding?: ThreadCrewBinding;
  thread?: Thread;
  /** Restrict to these dock kinds (default: all). */
  kinds?: readonly ActiveAgentKind[];
  /** Where the sections render; drives section chrome and the placement toggle. */
  placement?: ThreadDocksPlacement;
  /** Show the global placement action on the first rendered agent section. */
  showPlacementToggle?: boolean;
}

export function ActiveSubAgentTile({
  threadId,
  projectLocation,
  crewBinding,
  thread,
  kinds: kindFilter,
  placement = "composer",
  showPlacementToggle = false,
}: ActiveSubAgentTileProps) {
  const { visibleIds, kinds } = useVisibleActiveAgents(threadId);
  const terminalAgents = useVisibleTerminalAgents(threadId);

  const showCrewDock = placement === "right" && crewBinding !== undefined && thread !== undefined;
  // Settled runs only resurface in the right-panel dock; the composer strip
  // stays active-only.
  const olderIds = placement === "right" ? terminalAgents.visibleIds : EMPTY_VISIBLE_IDS;
  const olderKinds = placement === "right" ? terminalAgents.kinds : EMPTY_VISIBLE_KINDS;
  const olderFailed = placement === "right" ? terminalAgents.failed : EMPTY_VISIBLE_FAILED;
  if (visibleIds.length === 0 && olderIds.length === 0 && !showCrewDock) return null;

  const sectionOrder = showCrewDock
    ? (["crossagent", "subagent", "workflow"] as const)
    : (["subagent", "crossagent", "workflow"] as const);
  const sectionKinds = sectionOrder.filter(
    (kind) =>
      (!kindFilter || kindFilter.includes(kind)) &&
      (kinds.some((activeKind) => activeKind === kind) ||
        olderKinds.some((olderKind) => olderKind === kind) ||
        (kind === "crossagent" && showCrewDock)),
  );

  return (
    <>
      {sectionKinds.map((kind, index) => {
        const sectionIds = visibleIds.filter((_, itemIndex) => kinds[itemIndex] === kind);
        const sectionOlderIds: string[] = [];
        const sectionOlderFailed: boolean[] = [];
        let sectionOlderFailedCount = 0;
        olderIds.forEach((id, itemIndex) => {
          if (olderKinds[itemIndex] !== kind) return;
          const failed = olderFailed[itemIndex] ?? false;
          sectionOlderIds.push(id);
          sectionOlderFailed.push(failed);
          if (failed) sectionOlderFailedCount += 1;
        });
        return kind === "crossagent" && showCrewDock && thread && crewBinding ? (
          <CrewDockSection
            key={kind}
            threadId={threadId}
            thread={thread}
            binding={crewBinding}
            runIds={sectionIds}
            {...(sectionOlderIds.length > 0
              ? { olderRunIds: sectionOlderIds, olderFailedCount: sectionOlderFailedCount }
              : {})}
            showPlacementToggle={showPlacementToggle && index === 0}
            renderRun={(id, taskOnly) => (
              <ActiveSubAgentRow
                key={id}
                threadId={threadId}
                itemId={id}
                placement="right"
                taskOnly={taskOnly}
                alignWithCrewRows
                {...(projectLocation ? { projectLocation } : {})}
              />
            )}
          />
        ) : (
          <ActiveAgentSection
            key={`${threadId}:${kind}`}
            kind={kind}
            threadId={threadId}
            ids={sectionIds}
            olderIds={sectionOlderIds}
            olderFailed={sectionOlderFailed}
            {...(crewBinding ? { crewBinding } : {})}
            placement={placement}
            showPlacementToggle={showPlacementToggle && index === 0}
            {...(projectLocation ? { projectLocation } : {})}
          />
        );
      })}
    </>
  );
}

function ActiveAgentSection({
  kind,
  threadId,
  ids,
  olderIds,
  olderFailed,
  crewBinding,
  placement,
  showPlacementToggle,
  projectLocation,
}: {
  kind: "subagent" | "crossagent" | "workflow";
  threadId: string;
  ids: readonly string[];
  /** Settled runs kept in the right-panel dock (up to 4 inline when idle). */
  olderIds: readonly string[];
  /** Parallel to `olderIds`: whether each settled run failed, resolved by the merged view. */
  olderFailed: readonly boolean[];
  crewBinding?: ThreadCrewBinding;
  placement: ThreadDocksPlacement;
  showPlacementToggle: boolean;
  projectLocation?: ProjectLocation;
}) {
  const { t } = useLingui();
  const isRightCard = placement === "right";
  const hasActive = ids.length > 0;
  const isOlderOnly = isRightCard && !hasActive && olderIds.length > 0;
  const [collapsed, setCollapsed] = useState(isRightCard && !hasActive);
  const [prevHasActive, setPrevHasActive] = useState(hasActive);
  if (hasActive !== prevHasActive) {
    setPrevHasActive(hasActive);
    setCollapsed(isRightCard && !hasActive);
  }
  const isCollapsed = isRightCard && collapsed;
  const completedCount = useAppStore(
    (s) =>
      ids.filter((id) => {
        const item = getRuntimeItemStoreSelector(threadId, id)(s);
        if (!item) return false;
        const payload = getRuntimeItemPayload<ToolCallPayload>(item, "tool_call");
        return item.state === "completed" && payload?.status !== "running";
      }).length,
  );
  const label =
    kind === "workflow"
      ? t`Workflows`
      : kind === "crossagent"
        ? crewBinding
          ? (crewBinding.name ?? t`Crew`)
          : t`Crossagents`
        : t`Subagents`;
  const {
    inlineItems: inlineOlderIds,
    hiddenItems: hiddenOlderIds,
    hiddenFailedCount,
    disclosureVariant,
  } = partitionOlderDockRows(ids.length > 0, olderIds, (_, index) => Boolean(olderFailed[index]));
  const visibleListIds = ids.length > 0 ? ids : inlineOlderIds;
  // The fraction tracks live rows only; with nothing active the badge falls
  // back to the settled-row count so an Older-only section still shows a total.
  const countContent = hasActive ? (
    <AnimatedFraction value={completedCount} total={ids.length} />
  ) : (
    olderIds.length
  );
  const olderFailedCount = olderFailed.filter(Boolean).length;
  const showHeaderFailureWhisper = isOlderOnly && isCollapsed && olderFailedCount > 0;

  const renderRow = (id: string) => (
    <ActiveSubAgentRow
      key={id}
      threadId={threadId}
      itemId={id}
      placement={placement}
      {...(crewBinding ? { crewBinding } : {})}
      {...(projectLocation ? { projectLocation } : {})}
    />
  );

  return (
    <ThreadDockSection placement={placement} collapsed={isCollapsed}>
      <ThreadDockHeader
        icon={kind === "workflow" ? GitBranch : Bot}
        title={label}
        {...(isRightCard
          ? { collapse: { collapsed: isCollapsed, onToggle: () => setCollapsed(!collapsed) } }
          : { countLabel: countContent })}
        actions={
          <>
            {showPlacementToggle ? <ThreadDocksPlacementToggle placement="composer" /> : null}
            {isRightCard ? (
              <ThreadDockCollapseButton
                collapsed={isCollapsed}
                label={isCollapsed ? t`Expand ${label}` : t`Collapse ${label}`}
                onPress={() => setCollapsed(!collapsed)}
              />
            ) : null}
          </>
        }
      >
        {isRightCard ? (
          showHeaderFailureWhisper ? (
            <span className="ml-auto inline-flex shrink-0 items-center gap-1.5">
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-danger/70">
                <CircleAlert aria-hidden className="size-3" />
                <span aria-hidden="true" className="tabular-nums">
                  {olderFailedCount}
                </span>
                <span className="sr-only">{t`${String(olderFailedCount)} failed`}</span>
              </span>
              <CountBadge>{countContent}</CountBadge>
            </span>
          ) : (
            <CountBadge className="ml-auto">{countContent}</CountBadge>
          )
        ) : null}
      </ThreadDockHeader>
      {!isCollapsed && visibleListIds.length > 0 ? (
        <ThreadDockList placement={placement} collapsed={false} gap={hasActive ? "1" : "0.5"}>
          {visibleListIds.map(renderRow)}
          {hiddenOlderIds.length > 0 ? (
            <li className="list-none pt-1">
              <ThreadDockOlderRows
                key={disclosureVariant}
                variant={disclosureVariant}
                count={hiddenOlderIds.length}
                failedCount={hiddenFailedCount}
              >
                {hiddenOlderIds.map(renderRow)}
              </ThreadDockOlderRows>
            </li>
          ) : null}
        </ThreadDockList>
      ) : null}
    </ThreadDockSection>
  );
}

function useWorkflowTrackerEffects({
  threadId,
  itemId,
  item,
  payload,
  projectLocation,
}: {
  threadId: string;
  itemId: string;
  item: ReturnType<typeof useThreadRuntimeItem>;
  payload: ToolCallPayload | undefined;
  projectLocation: ProjectLocation | undefined;
}) {
  const dismiss = useThreadSubAgentDockStore((s) => s.dismiss);
  const registerLiveWorkflow = useThreadLiveWorkflowStore((s) => s.register);
  const markWorkflowTerminal = useThreadLiveWorkflowStore((s) => s.markTerminal);

  const workflow = payload && isWorkflowTool(payload) ? parseWorkflowInfo(payload) : null;
  const workflowRunResult = useWorkflowRun(
    workflow?.manifestPath ? itemId : null,
    workflow?.manifestPath ?? null,
    projectLocation ?? null,
    workflow?.transcriptDir ?? null,
  );
  const workflowRun = workflowRunResult.run;
  // A background workflow is "live" from the moment the SDK reports its
  // launch tool call as completed (because the work is in flight in a
  // separate process). The manifest takes a few seconds to appear on disk,
  // during which `workflowRun` is null - we MUST NOT flip the row to done
  // in that gap, otherwise the composer dock shows ✓ while the chat row
  // still says "starting…".
  const workflowIsBackground = workflow !== null && !!workflow.manifestPath;
  // A detached background workflow only keeps running while THIS app session's
  // process is alive. Opening a thread whose workflow was launched in a prior
  // session (or before a restart) must not show it as live - that process is
  // gone, even if the manifest is still pinned "running" on disk. `observedLive`
  // is set only on items that streamed in live this session, so it tells us
  // whether this session is the one that launched the workflow.
  const workflowOwnedThisSession = item?.observedLive === true;
  const workflowIsTerminal = workflowRun !== null && !isWorkflowRunLive(workflowRun);
  const workflowIsLive = workflowIsBackground && workflowOwnedThisSession && !workflowIsTerminal;

  // Auto-dismiss workflows once their manifest reports a terminal status. We
  // intentionally leave the row visible for one render cycle so the user
  // sees the final stats before the dock collapses.
  const hasWorkflow = workflow !== null;
  useEffect(() => {
    if (!hasWorkflow) return;
    if (!workflowIsTerminal) return;
    const timer = setTimeout(() => dismiss(threadId, itemId), 1500);
    return () => clearTimeout(timer);
  }, [hasWorkflow, workflowIsTerminal, dismiss, threadId, itemId]);

  // Publish this workflow's liveness to the thread-level tracker so the sidebar
  // row and chat header keep showing the working spinner after the foreground
  // turn ends - and even after this dock unmounts (the tracker polls on its
  // own). We register (not unregister) on unmount: the tracker clears the entry
  // when its own poll sees a terminal status, so dismissing the dock or
  // switching threads doesn't drop a still-running workflow.
  const liveWorkflowManifestPath = workflow?.manifestPath;
  const liveWorkflowTranscriptDir = workflow?.transcriptDir;
  useEffect(() => {
    if (!liveWorkflowManifestPath || !projectLocation) return;
    // Never light the thread spinner for a workflow this session didn't launch
    // (replayed from history on thread open) - it's already dead.
    if (!workflowOwnedThisSession) return;
    if (workflowIsTerminal) {
      markWorkflowTerminal(threadId, itemId);
      return;
    }
    registerLiveWorkflow({
      threadId,
      itemId,
      manifestPath: liveWorkflowManifestPath,
      location: projectLocation,
      ...(liveWorkflowTranscriptDir ? { transcriptDir: liveWorkflowTranscriptDir } : {}),
    });
  }, [
    liveWorkflowManifestPath,
    liveWorkflowTranscriptDir,
    projectLocation,
    workflowOwnedThisSession,
    workflowIsTerminal,
    threadId,
    itemId,
    registerLiveWorkflow,
    markWorkflowTerminal,
  ]);

  return { workflow, workflowRun, workflowIsLive };
}

export function ActiveSubAgentRow({
  threadId,
  itemId,
  projectLocation,
  placement = "composer",
  taskOnly = false,
  alignWithCrewRows = false,
  crewBinding,
}: {
  threadId: string;
  itemId: string;
  projectLocation?: ProjectLocation;
  placement?: ThreadDocksPlacement;
  /** Selection metadata is already shown by the containing crew member. */
  taskOnly?: boolean;
  /**
   * Opt into the crew dock's aligned leading slot — the delegated provider's icon — so "Other agents" runs line up with crew
   * member rows. Only the CrewDockSection renderRun path sets this; plain
   * right-panel Crossagents sections keep the legacy status glyph.
   */
  alignWithCrewRows?: boolean;
  crewBinding?: ThreadCrewBinding;
}) {
  const { t, i18n } = useLingui();
  const item = useThreadRuntimeItem(threadId, itemId);
  const childCount = useAppStore(getChildItemIdsStoreSelector(threadId, itemId)).length;
  const openSubAgent = useAppStore((s) => s.openSubAgent);
  const dismiss = useThreadSubAgentDockStore((s) => s.dismiss);

  const payload = item ? getRuntimeItemPayload<ToolCallPayload>(item, "tool_call") : undefined;
  const { workflow, workflowRun, workflowIsLive } = useWorkflowTrackerEffects({
    threadId,
    itemId,
    item,
    payload,
    projectLocation,
  });

  const isRunning = item?.state !== "completed" || payload?.status === "running" || workflowIsLive;
  // Crew-dock "Other agents" rows reuse the crew member row's leading geometry —
  // the 14px icon slot after the row's 8px inset — so runs align with crew rows
  // instead of sitting under a fake indent. Only those opted-in rows resolve
  // the delegated provider's host status; every other row passes no location,
  // which keeps the hook unconditional while returning no statuses.
  const crewRowLeading =
    alignWithCrewRows && placement === "right" && !taskOnly && isCrossagentTool(payload);
  const agentStatuses = useHostAgentStatuses(
    projectLocation?.remoteServerId,
    crewRowLeading ? projectLocation : undefined,
  );
  if (!item || !payload?.name) return null;
  const isFollowUp = isCrossagentTool(payload) && payload.isSubAgentResume === true;

  // The dock groups rows under kind headers (Subagents/Crossagents), so the
  // per-row "Agent:"/"Crossagent:" prefix would just repeat the header.
  const display = deriveToolDisplay(payload, { bareAgentTitle: true });
  const args =
    payload.args && typeof payload.args === "object" && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : undefined;
  const description = typeof args?.description === "string" ? args.description.trim() : undefined;
  const rowTitle = description || display.title;
  const namedTask = splitAgentTitleMeta(rowTitle);
  const taskTitle =
    description ||
    payload.title?.trim() ||
    payload.progress?.description?.trim() ||
    (namedTask.meta ? namedTask.title : rowTitle.includes(" · ") ? t`Crossagent` : rowTitle);
  const role = (payload.subAgentType ?? readSubAgentType(args))?.trim();
  const crewRole = crewBinding?.roles.find(
    (candidate) => candidate.label.trim().toLowerCase() === role?.toLowerCase(),
  );
  const dockTitle = taskOnly
    ? taskTitle
    : placement === "composer" && isCrossagentTool(payload) && crewRole && rowTitle !== role
      ? `${crewRole.label}: ${rowTitle}`
      : rowTitle;
  const isDone = !isRunning;
  const progress = payload?.progress;
  const stepCount = progress?.stepCount ?? childCount;
  const liveLabel = readSubAgentLiveLabel(progress, display.title);
  // The right panel has the vertical room for full info: name on the first
  // line, agent/model metadata as a smaller muted second line. The composer
  // strip stays one line. Workflow rows keep their inline stats layout.
  const twoLineText =
    placement === "right" && !workflow && !taskOnly
      ? buildSubAgentRowText({
          // A task title overrides the display name, but the synthetic name
          // still owns the route shown when this run has no crew member row.
          rowTitle: isCrossagentTool(payload) && payload.title ? payload.name : rowTitle,
          titleIsDescription: description !== undefined,
          isCrossagent: isCrossagentTool(payload),
          subAgentType: role,
          progress,
          liveLabel,
          stepCount,
          isRunning,
        })
      : undefined;
  const metaLine = twoLineText?.meta;
  // Terminal semantics live in settledAgentToolStatus: the payload's
  // crossagent status wins; rows persisted before it existed fall back to the
  // tool-call status, with native subAgentStatus read first so cancelled and
  // paused runs keep their own outcome.
  const iconStatus = isRunning ? "running" : settledAgentToolStatus(payload);
  const iconStatusLabel =
    iconStatus === "running"
      ? t`running`
      : iconStatus === "completed"
        ? t`completed`
        : iconStatus === "failed"
          ? t`failed`
          : iconStatus === "paused"
            ? t`paused`
            : t`cancelled`;
  const iconStatusTone =
    iconStatus === "running"
      ? "working"
      : iconStatus === "completed"
        ? "done"
        : iconStatus === "failed"
          ? "error"
          : "inactive";
  const providerStatus = payload.crossagentProvider
    ? agentStatuses.find((status) => status.kind === payload.crossagentProvider)
    : undefined;
  // The delegated provider joins the accessible name — the icon alone is
  // aria-hidden to the button — unless a route segment already carries that
  // provider. Segment matching avoids hiding "Zed" inside words like
  // "optimized"; instance ids are the closest fallback when host detection is
  // unavailable (`acp-generic:zed` reads as "zed", not a second identity).
  const providerKind = payload.crossagentProvider;
  const providerManifestLabel = providerKind ? getProviderManifest(providerKind)?.label : undefined;
  const localizedProviderLabel = providerManifestLabel ? i18n._(providerManifestLabel) : undefined;
  const profileInstanceId = providerKind ? extractAgentProfileInstanceId(providerKind) : undefined;
  const fallbackProviderLabel = providerKind
    ? profileInstanceId !== undefined
      ? `${localizedProviderLabel ?? providerKind.split(":", 1)[0]} ${profileInstanceId}`
      : (extractAcpGenericInstanceId(providerKind) ?? localizedProviderLabel ?? providerKind)
    : undefined;
  const providerLabel = providerStatus?.label ?? fallbackProviderLabel;
  const normalizedProvider = providerLabel?.trim().toLocaleLowerCase();
  const providerInText = (text: string | undefined) =>
    normalizedProvider !== undefined &&
    text !== undefined &&
    text.split(/[·—]/).some((segment) => segment.trim().toLocaleLowerCase() === normalizedProvider);
  const ariaProvider =
    normalizedProvider !== undefined && !providerInText(taskTitle) && !providerInText(metaLine)
      ? providerLabel
      : undefined;
  const rowAriaLabel = [
    taskTitle,
    ...(ariaProvider ? [ariaProvider] : []),
    ...(metaLine ? [metaLine] : []),
    iconStatusLabel,
  ].join(" · ");
  // A paired host's poracode-local:// icon points into the remote filesystem,
  // which the client browser's CSS mask cannot load; drop it so ProviderIcon
  // falls back to its generic/profile badge. Local managed-host icons stay.
  const providerIconSrc =
    projectLocation?.remoteServerId !== undefined &&
    providerStatus?.icon?.startsWith("poracode-local://") === true
      ? undefined
      : providerStatus?.icon;

  // Settled rows only appear in the right-panel dock (active ids never
  // include completed items), so extending the composed name to them cannot
  // change any active row's accessible name. Workflow rows keep their
  // transient auto-dismiss rendering untouched.
  const settledRowAriaLabel = isDone && !workflow;

  // Status-distinct leading glyph shared by the legacy slot and the
  // crew-aligned no-provider fallback (pre-upgrade rows persisted before
  // crossagentProvider existed): failed → danger alert, cancelled/paused →
  // soft slash/pause, completed → soft check, running → loader.
  const statusGlyph = isDone ? (
    iconStatus === "failed" ? (
      <CircleAlert aria-label={iconStatusLabel} className="size-3.5 shrink-0 text-danger" />
    ) : iconStatus === "cancelled" ? (
      <CircleSlash
        aria-label={iconStatusLabel}
        className="size-3.5 shrink-0 text-[color:var(--dock-settled-glyph-soft)]"
      />
    ) : iconStatus === "paused" ? (
      <CirclePause
        aria-label={iconStatusLabel}
        className="size-3.5 shrink-0 text-[color:var(--dock-settled-glyph-soft)]"
      />
    ) : (
      <Check
        aria-label={iconStatusLabel}
        className="size-3.5 shrink-0 text-[color:var(--dock-settled-glyph)]"
      />
    )
  ) : (
    <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
      <PixelLoader size="xxs" className="text-foreground" />
    </span>
  );

  return (
    <ThreadDockActionRow
      title={dockTitle}
      {...(crewRowLeading || settledRowAriaLabel ? { ariaLabel: rowAriaLabel } : {})}
      onClick={() => {
        const requestId = ++latestAgentRowOpenRequest;
        // Last click wins, and only while this row's thread is still the
        // focused one — the same thread the panel gate compares against. A
        // pending hydration also aborts its paging once the user navigates
        // away, and a superseded click must not open or complain.
        const isCurrent = () =>
          latestAgentRowOpenRequest === requestId &&
          selectFocusedThreadId(useAppStore.getState()) === threadId;
        const open = () => {
          if (placement === "right") {
            showSubAgentPanel(threadId, item.id, projectLocation);
          } else {
            openSubAgent(threadId, item.id);
          }
        };
        // Older rows can reference index-only items that never hydrated into
        // the bounded window; the panel gate and the overlay's child reads
        // both need the parent in the window, so page history until it lands.
        // In-window rows skip paging entirely.
        if (useAppStore.getState().runtimeItemsByIdByThread[threadId]?.[item.id] !== undefined) {
          open();
          return;
        }
        void loadRuntimeItemThroughHistory(threadId, item.id, isCurrent)
          .catch(() => false)
          .then((loaded) => {
            if (!isCurrent()) return;
            if (!loaded) {
              // History exhausted before the parent landed (deep sessions can
              // out-paging the 2MB protected window) — the panel gate would
              // reject the open anyway, so report instead of failing silently.
              toast.danger(t`Failed to load earlier messages.`);
              return;
            }
            if (placement === "right") {
              // Hydration can take seconds; the user's latest intent wins. A
              // tab switch or panel close during the wait means the docks
              // surface that owned this click is gone — abort silently rather
              // than yanking them into the subagent.
              const panel = usePanelStore.getState();
              const docksStillShowing =
                panel.threadDocksPanelOpen &&
                (panel.rightPanelTab === "docks" || panel.rightPanelSplit?.tab === "docks");
              if (!docksStillShowing) return;
            }
            open();
          });
      }}
      className={`${!isDone && placement === "composer" ? "bg-accent/10" : ""}`}
      action={<X className="size-3" />}
      actionLabel={t`Remove ${rowTitle} from panel`}
      actionTitle={t`Remove from panel`}
      onAction={() => dismiss(threadId, itemId)}
    >
      {crewRowLeading && payload.crossagentProvider ? (
        // The row's px-2/gap-2 reproduce CrewMemberRow's 8px inset + 14px icon
        // + 8px gap exactly, so the text lands on the same x.
        <span
          role="img"
          aria-label={iconStatusLabel}
          className="inline-flex size-3.5 shrink-0 items-center justify-center"
        >
          <ProviderIcon
            kind={payload.crossagentProvider}
            tone={iconStatusTone}
            className="size-3.5 shrink-0"
            {...(providerIconSrc ? { icon: providerIconSrc } : {})}
            {...(providerStatus ? { fallbackLabel: providerStatus.label } : {})}
          />
        </span>
      ) : (
        statusGlyph
      )}
      {isFollowUp ? (
        <span
          role="img"
          aria-label={t`Follow-up in the same session`}
          title={t`Follow-up in the same session`}
          className="inline-flex shrink-0 text-muted"
        >
          <CornerDownRight className="size-3" />
        </span>
      ) : null}
      {metaLine && twoLineText ? (
        <span className="flex min-w-0 flex-1 flex-col justify-center">
          <span
            className={`truncate leading-tight ${isDone ? "text-[color:var(--dock-settled-title)]" : "text-foreground"}`}
          >
            {description || payload.title?.trim() || twoLineText.title}
          </span>
          <span
            className={`truncate text-[0.6875rem] leading-tight ${isDone ? "text-[color:var(--dock-settled-meta)]" : "text-muted"}`}
          >
            {metaLine}
          </span>
        </span>
      ) : (
        <span
          className={`min-w-0 flex-1 truncate leading-5 ${isDone ? "text-[color:var(--dock-settled-title)]" : "text-foreground"}`}
        >
          {dockTitle}
        </span>
      )}
      {workflow && workflowRun ? (
        <WorkflowDockStats run={workflowRun} />
      ) : workflowIsLive ? (
        <span className="shrink-0 text-foreground-muted opacity-80">
          <Trans>starting…</Trans>
        </span>
      ) : metaLine || taskOnly ? null : isRunning ? (
        <SubAgentProgressMeta
          progress={progress}
          liveLabel={liveLabel}
          stepCount={stepCount}
          includeStepCount
          className="max-w-[45%] shrink-0 text-foreground-muted opacity-80"
          liveMaxClassName="max-w-[20ch]"
        />
      ) : hasSubAgentProgressMeta(progress) ? (
        <SubAgentProgressMeta
          progress={progress}
          className={`max-w-[45%] shrink-0 ${isDone ? "text-[color:var(--dock-settled-meta)]" : "text-foreground-muted opacity-80"}`}
        />
      ) : null}
    </ThreadDockActionRow>
  );
}

function WorkflowTrackerRow({
  threadId,
  itemId,
  projectLocation,
}: {
  threadId: string;
  itemId: string;
  projectLocation: ProjectLocation;
}) {
  const item = useThreadRuntimeItem(threadId, itemId);
  const payload = item ? getRuntimeItemPayload<ToolCallPayload>(item, "tool_call") : undefined;
  useWorkflowTrackerEffects({ threadId, itemId, item, payload, projectLocation });
  return null;
}

export function ThreadLiveWorkflowTracker({
  threadId,
  projectLocation,
}: {
  threadId: string;
  projectLocation: ProjectLocation;
}) {
  const { visibleIds, kinds } = useVisibleActiveAgents(threadId);
  return visibleIds.map((id, index) =>
    kinds[index] === "workflow" ? (
      <WorkflowTrackerRow
        key={id}
        threadId={threadId}
        itemId={id}
        projectLocation={projectLocation}
      />
    ) : null,
  );
}

function WorkflowDockStats({ run }: { run: WorkflowRun }) {
  const completed = countDoneWorkflowAgents(run);
  // The done/total pair animates because it ticks up while the run streams; the
  // token and duration strings stay plain text — they are pre-formatted labels,
  // not bare numbers.
  const parts: ReactNode[] = [];
  if (run.agentCount > 0) {
    parts.push(<AnimatedFraction key="progress" value={completed} total={run.agentCount} />);
  }
  if (run.totalTokens !== undefined) parts.push(`${formatTokenCount(run.totalTokens)} tok`);
  if (run.durationMs !== undefined) parts.push(formatDockDuration(run.durationMs));
  return (
    <span className="flex shrink-0 items-center gap-1 tabular-nums text-foreground-muted opacity-80">
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? <span aria-hidden="true">·</span> : null}
          {part}
        </Fragment>
      ))}
    </span>
  );
}

function countDoneWorkflowAgents(run: WorkflowRun): number {
  let total = 0;
  for (const phase of run.phases) {
    for (const agent of phase.agents) {
      if (agent.state === "done" || agent.state === "failed" || agent.state === "cancelled") {
        total += 1;
      }
    }
  }
  for (const agent of run.unphasedAgents) {
    if (agent.state === "done" || agent.state === "failed" || agent.state === "cancelled") {
      total += 1;
    }
  }
  return total;
}

function formatDockDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m${seconds.toString().padStart(2, "0")}s`;
}
