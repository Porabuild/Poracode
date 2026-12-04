import { Button } from "@heroui/react";
import { Trans } from "@lingui/react/macro";
import { useLayoutEffect, useState } from "react";
import { floatingBubblePillClass } from "@/renderer/components/layout/floatingGlass";
import { HISTORY_START_EDGE_PX } from "./underfilledHistory";

export function HistoryPagingFeedback({
  scrollElement,
  bottomInset,
  phase,
  onLoadingChange,
  onRetry,
}: {
  scrollElement: HTMLDivElement;
  bottomInset: number;
  phase: "loading" | "retry";
  onLoadingChange?: (loading: boolean) => void;
  onRetry: () => void;
}) {
  const [atStart, setAtStart] = useState(false);
  useLayoutEffect(() => {
    const update = () => setAtStart(scrollElement.scrollTop <= HISTORY_START_EDGE_PX);
    update();
    scrollElement.addEventListener("scroll", update, { passive: true });
    return () => scrollElement.removeEventListener("scroll", update);
  }, [scrollElement]);

  const loading = atStart && phase === "loading";
  useLayoutEffect(() => {
    if (!loading || !onLoadingChange) return;
    onLoadingChange(true);
    return () => onLoadingChange(false);
  }, [loading, onLoadingChange]);

  if (!atStart || phase !== "retry") return null;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-3"
      style={{ bottom: bottomInset + 8 }}
    >
      <div
        className={`${floatingBubblePillClass} h-auto min-h-7 max-w-full gap-2 px-3 text-foreground`}
        data-chat-history-status="retry"
      >
        <span role="status">
          <Trans>Couldn’t load earlier messages</Trans>
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="pointer-events-auto h-8 min-w-0 shrink-0 px-2"
          onPress={onRetry}
        >
          <Trans>Retry</Trans>
        </Button>
      </div>
    </div>
  );
}
