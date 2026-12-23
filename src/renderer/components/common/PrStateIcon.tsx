import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "lucide-react";
import type { PrState } from "@/shared/contracts";
import { PR_TONE_TEXT_CLASS, type PrStatusTone } from "@/renderer/utils/prStatus";

export interface PrStateIconProps {
  state?: PrState | undefined;
  isDraft?: boolean | undefined;
  isInMergeQueue?: boolean | undefined;
  tone?: PrStatusTone | undefined;
  size?: number | undefined;
  className?: string | undefined;
}

/**
 * Renders the canonical status glyph for a pull request.
 * When an open pull request is in a merge queue, renders an amber merge-queue
 * icon matching the sidebar badge and PR list/header surfaces.
 */
export function PrStateIcon({
  state,
  isDraft,
  isInMergeQueue,
  tone,
  size = 14,
  className = "",
}: PrStateIconProps) {
  if (isInMergeQueue && state === "open" && !isDraft) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={`shrink-0 ${tone ? PR_TONE_TEXT_CLASS[tone] : "text-warning"} ${className}`.trim()}
      >
        <circle cx="4" cy="4" r="1.75" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="4" cy="12" r="1.75" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="12" cy="8" r="1.75" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M4 5.75v4.5M5.75 4H7.5c1.38 0 2.5 1.12 2.5 2.5v1.5h.25M5.75 12H7.5c1.38 0 2.5-1.12 2.5-2.5V8"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  const style = { width: size, height: size };
  if (state === "merged") {
    return (
      <GitMerge
        style={style}
        aria-hidden="true"
        className={`shrink-0 text-[color:var(--pr-merged)] ${className}`.trim()}
      />
    );
  }
  if (state === "closed") {
    return (
      <GitPullRequestClosed
        style={style}
        aria-hidden="true"
        className={`shrink-0 text-danger ${className}`.trim()}
      />
    );
  }
  if (state === "draft" || isDraft) {
    return (
      <GitPullRequestDraft
        style={style}
        aria-hidden="true"
        className={`shrink-0 text-muted ${className}`.trim()}
      />
    );
  }
  return (
    <GitPullRequest
      style={style}
      aria-hidden="true"
      className={`shrink-0 ${tone ? PR_TONE_TEXT_CLASS[tone] : "text-success"} ${className}`.trim()}
    />
  );
}
