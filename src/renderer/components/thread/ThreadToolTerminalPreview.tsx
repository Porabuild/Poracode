import { useShallow } from "zustand/shallow";
import { Play, Plus, Square, TerminalSquare } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import {
  openNewTerminalTab,
  runProjectAction,
  showTerminalPanel,
  stopProjectAction,
} from "@/renderer/actions/terminalActions";
import { useRunningProjectActionIds } from "@/renderer/hooks/uiSelectors";
import { isTerminalTabInScope, useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useProject } from "@/renderer/state/useThread";
import {
  ThreadToolPreviewAction,
  ThreadToolPreviewActions,
  ThreadToolPreviewCard,
  ThreadToolPreviewIconButton,
  ThreadToolPreviewItems,
  ThreadToolPreviewNote,
} from "./ThreadToolPreviewCard";
import { useCloseRailCard } from "./ThreadToolRailButton";

const MAX_TERMINAL_ROWS = 4;
const MAX_ACTION_ROWS = 3;

export function TerminalToolPreview(props: {
  projectId: string;
  worktreePath?: string | undefined;
}) {
  const { projectId, worktreePath } = props;
  const { t } = useLingui();
  const closeCard = useCloseRailCard();
  const scopedTabs = useDevTerminalStore(
    useShallow((s) => s.tabs.filter((tab) => isTerminalTabInScope(tab, projectId, worktreePath))),
  );
  const shownTabs = scopedTabs.slice(0, MAX_TERMINAL_ROWS);
  const hidden = scopedTabs.length - shownTabs.length;
  const shownRunning = useDevTerminalStore(
    useShallow((s) =>
      shownTabs.map((tab) =>
        Boolean(
          s.runningTabs[tab.id] ||
          s.streamingTabs[tab.id] ||
          (tab.splitId && s.streamingTabs[tab.splitId]),
        ),
      ),
    ),
  );
  // The project's Run menu actions, as the sidebar thread menu lists them.
  const runActions = useProject(projectId)?.scripts?.actions;
  const runningActionIds = useRunningProjectActionIds(projectId, worktreePath);
  const shownActions = (runActions ?? []).slice(0, MAX_ACTION_ROWS);
  return (
    <ThreadToolPreviewCard icon={TerminalSquare} title={t`Terminal`}>
      {scopedTabs.length === 0 ? (
        <ThreadToolPreviewNote>{t`No terminals open`}</ThreadToolPreviewNote>
      ) : null}
      <ThreadToolPreviewItems
        items={shownTabs.map((tab, index) => {
          const running = shownRunning[index];
          return {
            key: tab.id,
            label: tab.title,
            ariaLabel: running ? t`${tab.title}, Running` : tab.title,
            ...(running ? { detail: t`Running` } : {}),
            onPress: () => {
              showTerminalPanel(projectId, worktreePath, tab.id);
              closeCard();
            },
          };
        })}
      />
      {hidden > 0 ? <ThreadToolPreviewNote>{t`+${hidden} more`}</ThreadToolPreviewNote> : null}
      {/* A hairline keeps the project's run actions apart from the open tabs above. */}
      {shownActions.length > 0 ? (
        <div className="-mx-1 border-t border-[var(--hairline)]" aria-hidden="true" />
      ) : null}
      <ThreadToolPreviewItems
        items={shownActions.map((action) => {
          const running = runningActionIds.includes(action.id);
          return {
            key: `action:${action.id}`,
            label: action.name,
            trailing: running ? (
              <ThreadToolPreviewIconButton
                icon={Square}
                label={t`Stop ${action.name}`}
                onPress={() => stopProjectAction(projectId, action.id, worktreePath)}
              />
            ) : (
              <ThreadToolPreviewIconButton
                icon={Play}
                label={t`Run ${action.name}`}
                onPress={() => runProjectAction(projectId, action.id, worktreePath)}
              />
            ),
          };
        })}
      />
      <ThreadToolPreviewActions>
        <ThreadToolPreviewAction
          icon={Plus}
          label={t`New terminal`}
          onPress={() => {
            openNewTerminalTab(projectId, worktreePath);
            closeCard();
          }}
        />
      </ThreadToolPreviewActions>
    </ThreadToolPreviewCard>
  );
}
