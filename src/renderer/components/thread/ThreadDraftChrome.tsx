import type { RefCallback } from "react";
import { TerminalSquare, X } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { macosTrafficLightPadClass } from "@/renderer/components/layout/sidebarChrome";
import { BrandWordmark } from "@/renderer/components/common/BrandWordmark";
import { PaneDragHandle } from "./PaneDragAndDrop";
import { PROJECT_CONTROL_LABEL_CLASS } from "./ProjectEnvironmentMenu";
import { ProjectSwitchMenu } from "./ProjectSwitchMenu";
import { ThreadActionIconButton } from "./ThreadActionIconButton";

export type ThreadDraftDropIndicator =
  | false
  | "replace"
  | "insert-left"
  | "insert-right"
  | "insert-top"
  | "insert-bottom";

export function ThreadDraftCompactHeader({
  dragHandleRef,
  ...props
}: {
  alignClass: string;
  dragHandleRef?: RefCallback<Element> | undefined;
  headerNeedsTrafficLightPad: boolean;
  onClose?: (() => void) | undefined;
  projectId: string;
  scopeLabel?: string | undefined;
  paneId?: string | undefined;
  showCloseButton?: boolean | undefined;
}) {
  const { t } = useLingui();
  return (
    <div
      data-draft-compact-header=""
      className={`px-2 ${props.headerNeedsTrafficLightPad ? macosTrafficLightPadClass : ""}`}
    >
      <div
        className={`${dragHandleRef ? "poracode-content-over-drag-region" : "poracode-content-over-drag-region--drag"} ${props.alignClass} poracode-top-row-drag-inner flex w-full max-w-[var(--poracode-chat-max-width,920px)] items-center gap-2 py-1`}
      >
        {/* Dedicated drag element — see PaneDragHandle for why the persistent
            header strip must not be the dnd activator. */}
        {dragHandleRef ? <PaneDragHandle handleRef={dragHandleRef} /> : null}
        <TerminalSquare className="size-3.5 shrink-0 text-muted/60" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium leading-tight text-muted">
          <Trans>New thread</Trans>
        </span>
        <div className="poracode-overlay-header__controls flex shrink-0 items-center">
          {props.scopeLabel ? (
            <span className={PROJECT_CONTROL_LABEL_CLASS}>{props.scopeLabel}</span>
          ) : (
            <ProjectSwitchMenu
              currentProjectId={props.projectId}
              variant="compact"
              {...(props.paneId ? { paneId: props.paneId } : {})}
            />
          )}
          {props.showCloseButton && props.onClose && (
            <ThreadActionIconButton
              data-poracode-thread-close=""
              aria-label={t`Close pane`}
              className="text-muted/60 hover:text-foreground"
              onPress={props.onClose}
            >
              <X className="size-3.5" />
            </ThreadActionIconButton>
          )}
        </div>
      </div>
    </div>
  );
}

export function ThreadDraftDropIndicators(props: {
  dropIndicator?: ThreadDraftDropIndicator | undefined;
}) {
  return (
    <>
      {props.dropIndicator === "replace" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-20 rounded-2xl bg-accent/10 ring-1 ring-inset ring-accent/30"
        />
      )}
      {props.dropIndicator === "insert-left" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 left-0 z-20 w-0.5 rounded-full bg-accent"
        />
      )}
      {props.dropIndicator === "insert-right" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 right-0 bottom-0 z-20 w-0.5 rounded-full bg-accent"
        />
      )}
      {props.dropIndicator === "insert-top" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 right-0 left-0 z-20 h-0.5 rounded-full bg-accent"
        />
      )}
      {props.dropIndicator === "insert-bottom" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute right-0 bottom-0 left-0 z-20 h-0.5 rounded-full bg-accent"
        />
      )}
    </>
  );
}

export function ThreadDraftHero(props: { compact?: boolean | undefined }) {
  return (
    <div data-draft-hero="" className="flex flex-1 flex-col items-center justify-center">
      <div className="w-full max-w-[var(--poracode-chat-max-width,920px)] overflow-visible pb-3 text-center">
        <h1
          className={`inline-flex items-baseline gap-3 overflow-visible pb-[0.12em] leading-[1.28] font-semibold tracking-normal ${props.compact ? "text-[clamp(1.375rem,2.75vw,1.875rem)]" : "text-[clamp(1.875rem,4.25vw,3.125rem)]"}`}
        >
          <BrandWordmark className="inline-block pr-[0.04em] pb-[0.12em]" />
        </h1>
      </div>
    </div>
  );
}
