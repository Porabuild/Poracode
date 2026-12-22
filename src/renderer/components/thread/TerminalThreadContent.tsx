import { useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/react/shallow";
import { PixelLoader } from "../common/PixelLoader";
import { useAppStore } from "@/renderer/state/appStore";
import { useThread } from "@/renderer/state/useThread";
import { TerminalPane } from "./TerminalPane";
import { threadRuntimeStatusLabel } from "./ThreadHeaderStatus";
import { ThreadComposerSection } from "./ThreadComposerSection";
import { ThreadErrorDock } from "./ThreadErrorDock";
import { selectThreadErrorDockStates } from "./threadErrorState";
import type { ThreadContentCommonProps } from "./ThreadContent";

const emptyTodoComposerProps = {
  todoDockCollapsed: false,
  docksPlacement: "composer" as const,
  todoDockState: null,
  goalDockState: null,
  errorDockStates: [],
  onGoalDockDismiss: () => undefined,
  onTodoDockCollapsedChange: () => undefined,
  onDismissError: () => undefined,
};

/**
 * Host warnings about this launch. A CLI's own errors are in its terminal, but
 * these never reach it, and the composer that holds chat notices starts
 * collapsed here.
 */
function TerminalThreadNotices({ threadId }: { threadId: string }) {
  const states = useAppStore(useShallow((state) => selectThreadErrorDockStates(state, threadId)));
  const [dismissed, setDismissed] = useState<readonly string[]>([]);
  const notices = states.filter(
    (state) => state.severity === "warning" && !dismissed.includes(state.sourceItemId),
  );
  if (notices.length === 0) return null;
  return (
    <div className="shrink-0">
      {notices.map((state) => (
        <ThreadErrorDock
          key={state.sourceItemId}
          state={state}
          onDismiss={() => setDismissed((ids) => [...ids, state.sourceItemId])}
        />
      ))}
    </div>
  );
}

export function TerminalThreadContent({
  terminalPaneRef,
  ...props
}: ThreadContentCommonProps & {
  onTerminalResize: (size: { cols: number; rows: number }) => void;
  /** Mounted but hidden for keep-alive. */
  hidden?: boolean;
}) {
  const thread = useThread(props.threadId) ?? props.fallbackThread;
  const { t } = useLingui();
  const awaitingWorktree = useAppStore(
    (state) =>
      state.provisioningWorktreeThreadIds[thread.id] === true && thread.status === "launching",
  );

  return (
    <>
      <TerminalThreadNotices key={thread.id} threadId={thread.id} />
      <div className="relative min-h-0 flex-1 overflow-visible">
        <TerminalPane
          ref={terminalPaneRef}
          key={thread.id}
          onTerminalResize={props.onTerminalResize}
          status={thread.status}
          threadId={thread.id}
          {...(props.hidden ? { hidden: true } : {})}
        />
        {thread.status === "launching" ? (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-sm text-foreground-muted"
            aria-live="polite"
          >
            <PixelLoader size="md" />
            <span>
              {awaitingWorktree ? t`Creating worktree…` : threadRuntimeStatusLabel(thread, t)}
            </span>
          </div>
        ) : null}
      </div>
      <ThreadComposerSection
        {...props}
        terminalPaneRef={terminalPaneRef}
        {...emptyTodoComposerProps}
      />
    </>
  );
}
