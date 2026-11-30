import type { ReactNode } from "react";
import { useGitReviewSectionPadX } from "../gitReviewPadXContext";

/**
 * Padded action block at the bottom of the git review sidebar (commit, conflict
 * actions, PR, merge-to-source, etc.). Uses quiet vertical spacing instead of
 * stacked horizontal rules so consecutive action buttons read cleanly.
 */
export function GitReviewSection(props: {
  children: ReactNode;
  /** Row gap between direct children. Defaults to `space-y-2`; pass `1` for tight pairs. */
  gap?: 1 | 2;
}) {
  const sectionPadX = useGitReviewSectionPadX();
  const gap = props.gap === 1 ? "space-y-1" : "space-y-2";
  return <div className={`py-1.5 ${gap} ${sectionPadX}`}>{props.children}</div>;
}
