import { useRef, useState } from "react";
import { Tooltip } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { Activity } from "lucide-react";
import { ThreadBackgroundTasksPreview } from "@/renderer/components/thread/ThreadBackgroundTasksPreview";
import { useAppStore } from "@/renderer/state/appStore";

const CARD_GAP = 8;
/** Card width plus padding; without this much room the card stays next to the icon. */
const CARD_MIN_SPACE = 300;

/** Offset that moves the card from the icon to just past the sidebar's right edge. */
function sidebarEdgeOffset(icon: HTMLElement | null): number {
  const sidebar = icon?.closest(".poracode-sidebar-aside");
  if (!icon || !sidebar) return CARD_GAP;
  const sidebarRight = sidebar.getBoundingClientRect().right;
  if (window.innerWidth - sidebarRight < CARD_MIN_SPACE) return CARD_GAP;
  return Math.max(0, sidebarRight - icon.getBoundingClientRect().right) + CARD_GAP;
}

/** Keeps detached tasks discoverable after the thread's Working indication ends. */
export function ThreadBackgroundTaskIndicator({
  threadId,
  isWorking,
}: {
  threadId: string;
  isWorking: boolean;
}) {
  const { t } = useLingui();
  const iconRef = useRef<HTMLSpanElement>(null);
  const [offset, setOffset] = useState(CARD_GAP);
  // Dock dismissal only hides its content; the live roster still owns this cue.
  const count = useAppStore((s) => s.runtimeBackgroundTasksByThread[threadId]?.length ?? 0);
  if (isWorking || count === 0) return null;

  return (
    <Tooltip
      delay={150}
      onOpenChange={(open) => {
        if (open) setOffset(sidebarEdgeOffset(iconRef.current));
      }}
    >
      <Tooltip.Trigger tabIndex={-1} role="none" className="inline-flex shrink-0">
        <span
          ref={iconRef}
          role="img"
          aria-label={t`Running background tasks: ${count}`}
          className="poracode-background-task-icon"
        >
          <Activity aria-hidden="true" className="size-3 text-muted" />
          <span aria-hidden="true" className="poracode-background-task-icon__sweep">
            <Activity className="size-3 text-foreground" />
          </span>
        </span>
      </Tooltip.Trigger>
      {/* pointer-events-none: the card is a React child of the thread row, so a
          click on it would otherwise open the thread. */}
      <Tooltip.Content
        placement="right top"
        offset={offset}
        className="pointer-events-none overflow-hidden px-3 py-2 text-xs"
      >
        <ThreadBackgroundTasksPreview threadId={threadId} />
      </Tooltip.Content>
    </Tooltip>
  );
}
