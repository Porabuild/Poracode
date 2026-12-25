import { useLingui } from "@lingui/react/macro";
import { TriangleAlert } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useEffect, useState } from "react";
import type { RemoteTerminalWatchResultError } from "@/shared/remote/protocol";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { TERMINAL_FEED_STATUS_GRACE_MS } from "./terminalFeedStatusGrace";

/**
 * States a healthy feed passes through while it connects: the initial load, a
 * retrying watch, and `not-found` before the host registers the shell (its
 * `thread-reset` clears it). Failed input, denied access, and output that is
 * unavailable after retries are real failures and show at once.
 */
export function isConnectingTerminalFeedStatus({
  error,
  loading,
  inputFailed,
}: {
  error: RemoteTerminalWatchResultError | null;
  loading: boolean;
  inputFailed: boolean;
}): boolean {
  if (inputFailed) return false;
  if (!error) return loading;
  return loading || error.retryable || error.code === "not-found";
}

/**
 * Rendered only while the surface has a status, so a status that clears
 * unmounts this component and restarts the grace window for the next one.
 */
export function TerminalFeedStatus({
  error,
  loading = false,
  inputFailed = false,
  clearScrollButton = false,
}: {
  error: RemoteTerminalWatchResultError | null;
  loading?: boolean;
  inputFailed?: boolean;
  /** Lift the card above the terminal's centered scroll-to-bottom button. */
  clearScrollButton?: boolean;
}) {
  const { t } = useLingui();
  const connecting = isConnectingTerminalFeedStatus({ error, loading, inputFailed });
  const [graceElapsed, setGraceElapsed] = useState(TERMINAL_FEED_STATUS_GRACE_MS <= 0);
  useEffect(() => {
    if (graceElapsed) return;
    const timer = setTimeout(() => setGraceElapsed(true), TERMINAL_FEED_STATUS_GRACE_MS);
    return () => clearTimeout(timer);
  }, [graceElapsed]);
  if (connecting && !graceElapsed) return null;
  const message = inputFailed
    ? t`Terminal input failed. Some input may not have reached the shell. Reopen the terminal before typing again.`
    : loading
      ? t`Loading terminal…`
      : error?.retryable
        ? t`Reconnecting to terminal…`
        : error?.code === "forbidden"
          ? t`Terminal access denied.`
          : t`Terminal output is unavailable. Reconnect to try again.`;
  const pending = !inputFailed && (loading || Boolean(error?.retryable));
  // A system message in the terminal's bottom-right corner, on the shared
  // raised surface, so the output stays readable; it clears the scrollbar
  // gutter. Clicks pass through the empty area so the terminal stays focusable.
  return (
    <div
      className={`pointer-events-none absolute inset-0 z-10 flex items-end justify-end pl-2 pr-[calc(var(--poracode-terminal-scrollbar-width,0px)+0.5rem)] ${
        clearScrollButton ? "pb-14" : "pb-2"
      }`}
    >
      <ContentSurface
        role="status"
        className="pointer-events-auto flex max-w-sm items-center gap-2 px-3 py-2 text-xs text-muted shadow-sm"
      >
        {pending ? (
          <PixelLoader size="xs" aria-hidden />
        ) : (
          <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
        )}
        <span>{message}</span>
      </ContentSurface>
    </div>
  );
}
