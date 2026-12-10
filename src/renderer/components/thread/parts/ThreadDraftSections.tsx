import type { ReactNode, RefObject } from "react";
import { Trans } from "@lingui/react/macro";
import type { AgentStatus } from "@/shared/contracts";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { NewsLine } from "@/renderer/components/newsLine/NewsLine";
import { isRetiredPickerKind } from "@/renderer/components/providers/providerManifest";
import { formatAgentList } from "../threadDraftViewHelpers";
import { ThreadDraftHero } from "../ThreadDraftChrome";

export function ThreadDraftConnectingState() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <PixelLoader size="md" />
      <p className="text-sm text-muted">
        <Trans>Connecting to host…</Trans>
      </p>
    </div>
  );
}

export function ThreadDraftConnectionErrorState({ message }: { message?: ReactNode | undefined }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">
        <Trans>Connection error</Trans>
      </h1>
      <p className="text-muted">
        {message ?? (
          <Trans>This project's remote server is offline. Reconnect it to start a thread.</Trans>
        )}
      </p>
    </div>
  );
}

export function ThreadDraftDetectingState() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <PixelLoader size="md" />
      <p className="text-sm text-muted">
        <Trans>Detecting agents…</Trans>
      </p>
    </div>
  );
}

export function ThreadDraftNoAgentsState({ agentStatuses }: { agentStatuses: AgentStatus[] }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">
        <Trans>No supported agents detected</Trans>
      </h1>
      <p className="text-muted">
        <Trans>
          Install{" "}
          {formatAgentList(
            agentStatuses.filter((status) => !isRetiredPickerKind(status.kind)).map((s) => s.label),
          )}{" "}
          to create a thread.
        </Trans>
      </p>
    </div>
  );
}

export function ThreadDraftHeroSection({
  chatOnly,
  hideHero,
  quickComposer,
  compact,
  spacerRef,
}: {
  chatOnly?: boolean | undefined;
  hideHero?: boolean | undefined;
  quickComposer?: boolean | undefined;
  compact?: boolean | undefined;
  spacerRef: RefObject<HTMLDivElement | null>;
}) {
  if (chatOnly) {
    return hideHero ? (
      <div className="min-h-0 flex-1" />
    ) : (
      <div className="flex min-h-0 flex-1 text-muted opacity-40">
        <ThreadDraftHero compact />
      </div>
    );
  }
  if (quickComposer) return null;
  if (compact) return <ThreadDraftHero compact={compact} />;
  return (
    // Spacer whose height is driven by useStableComposerAnchor to keep the
    // composer centered initially, then anchored as it grows.
    <div
      ref={spacerRef}
      aria-hidden
      className="w-full shrink-0"
      data-draft-composer-anchor-spacer=""
    />
  );
}

export function ThreadDraftSlackSection({
  compactComposer,
  showNewsLine,
  blockMaxWidthClass,
  draftVisit,
}: {
  compactComposer: boolean;
  showNewsLine: boolean;
  blockMaxWidthClass: string;
  draftVisit: number;
}) {
  // Absorbs the slack below the anchored composer in the full draft view.
  // The news line lives here so it can never move the composer.
  if (compactComposer) return null;
  return (
    <div data-draft-slack="" className="flex min-h-0 w-full flex-1 flex-col items-center">
      {showNewsLine ? (
        <NewsLine
          key={draftVisit}
          visitKey={draftVisit}
          className={`mt-3 w-full ${blockMaxWidthClass}`}
        />
      ) : null}
    </div>
  );
}
