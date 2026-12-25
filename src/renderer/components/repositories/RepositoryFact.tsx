import type { ReactNode } from "react";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";

/** One repository and what a dialog says about it. */
export function RepositoryFact(props: { name: string; children: ReactNode }) {
  return (
    <ContentSurface
      variant="row"
      role="listitem"
      className="flex min-w-0 items-baseline justify-between gap-3 px-3 py-2 text-sm"
    >
      <span className="min-w-0 truncate font-medium text-foreground">{props.name}</span>
      <span className="shrink-0 text-xs text-muted">{props.children}</span>
    </ContentSurface>
  );
}
