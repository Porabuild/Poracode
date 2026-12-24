import { Tooltip } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Thread, ThreadStatusSource } from "@/shared/contracts";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { getStatusTone } from "@/renderer/components/providers/statusTone";
import { useHostMessage } from "@/renderer/i18n/useHostMessage";
import {
  useThreadHasBackgroundActivity,
  useThreadIsWaitingForBackground,
} from "@/renderer/hooks/uiSelectors";
import { useAppStore } from "@/renderer/state/appStore";
import { useThread } from "@/renderer/state/useThread";
import type { TranslateFn } from "@/renderer/i18n/i18n";
import { ThreadActionIconButton } from "./ThreadActionIconButton";

export function threadRuntimeStatusLabel(
  thread: Thread,
  t: TranslateFn,
  opts?: {
    hasBackgroundActivity?: boolean;
    isConnecting?: boolean;
    isWaitingForBackground?: boolean;
  },
): string {
  if (opts?.isConnecting) return t(msg`Resuming session…`);
  const { status, attention } = thread;
  if (status === "launching")
    return thread.sessionRef ? t(msg`Resuming session…`) : t(msg`Starting agent…`);
  if (status === "inactive") return t(msg`Inactive`);
  if (status === "error") return t(msg`Error`);
  if (status === "needs_approval" || attention === "needs_approval") return t(msg`Needs approval`);
  if (status === "needs_reply" || attention === "needs_reply") return t(msg`Needs reply`);
  if (opts?.isWaitingForBackground) return t(msg`Waiting for background tasks`);
  if (status === "finished")
    return opts?.hasBackgroundActivity ? t(msg`Working`) : t(msg`Finished`);
  if (status === "working" || attention === "working") return t(msg`Working`);
  if (status === "idle") return opts?.hasBackgroundActivity ? t(msg`Working`) : t(msg`Idle`);
  return status;
}

function activeSupportLabel(source: ThreadStatusSource | undefined, t: TranslateFn): string {
  switch (source) {
    case "cli_hook":
      return t(msg`Enhanced (Hooks)`);
    case "terminal_parse":
      return t(msg`Basic (CLI)`);
    case "server":
      return t(msg`ACP`);
    default:
      return t(msg`Basic (CLI)`);
  }
}

function supportSourceDotClass(source: ThreadStatusSource | undefined): string {
  switch (source) {
    case "cli_hook":
      return "bg-[oklch(0.72_0.12_145)]";
    case "terminal_parse":
      return "bg-[oklch(0.72_0.11_75)]";
    case "server":
      return "bg-[oklch(0.68_0.12_265)]";
    default:
      return "bg-muted/70";
  }
}

function ThreadStatusSupportDetail({ source }: { source: ThreadStatusSource | undefined }) {
  switch (source) {
    case "cli_hook":
      return <Trans>Status updates come from the CLI hook plugin.</Trans>;
    case "terminal_parse":
      return (
        <Trans>
          Status is inferred from terminal output (L2). Install the hook plugin in settings for
          structured updates.
        </Trans>
      );
    case "server":
      return <Trans>Status is provided by the agent control protocol (ACP).</Trans>;
    default:
      return <Trans>Support mode appears once the session connects.</Trans>;
  }
}

function ThreadHeaderStatusTooltipBody(props: {
  thread: Thread;
  hasBackgroundActivity: boolean;
  isWaitingForBackground: boolean;
  isConnecting: boolean;
}) {
  const { thread, hasBackgroundActivity, isWaitingForBackground, isConnecting } = props;
  const { t } = useLingui();
  const hostMessage = useHostMessage();
  const runtime = threadRuntimeStatusLabel(thread, t, {
    hasBackgroundActivity,
    isWaitingForBackground,
    isConnecting,
  });
  const source = thread.threadStatusSource;
  const isServer = source === "server";
  const errorMessage = thread.status === "error" ? thread.errorMessage?.trim() : undefined;

  return (
    <div className="w-[min(20rem,calc(100vw-2rem))] space-y-2 [overflow-wrap:break-word] [word-break:normal] hyphens-none">
      <div className="space-y-1.5">
        <p className="text-xs leading-snug">
          <span className="text-muted">
            <Trans>Status:</Trans>{" "}
          </span>
          <span className="font-semibold text-foreground">{runtime}</span>
        </p>
        {!isServer && (
          <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-snug">
            <span className="text-muted">
              <Trans>Support:</Trans>
            </span>
            <span
              className={`relative top-px size-1.5 shrink-0 rounded-full ring-1 ring-[var(--hairline-strong)] ${supportSourceDotClass(source)}`}
              aria-hidden
            />
            <span className="font-semibold text-foreground">{activeSupportLabel(source, t)}</span>
          </p>
        )}
      </div>
      {errorMessage ? (
        <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words border-t border-[var(--hairline-soft)] pt-2 text-xs leading-relaxed text-danger">
          {hostMessage(errorMessage)}
        </p>
      ) : (
        <p className="border-t border-[var(--hairline-soft)] pt-2 text-xs leading-relaxed text-muted [overflow-wrap:break-word] [word-break:normal] hyphens-none">
          <ThreadStatusSupportDetail source={source} />
        </p>
      )}
    </div>
  );
}

/** Live thread, status label and tone inputs for the pane header identity. */
export function useThreadHeaderStatus(threadId: string, fallbackThread: Thread) {
  const thread = useThread(threadId) ?? fallbackThread;
  const hasBackgroundActivity = useThreadHasBackgroundActivity(threadId);
  const isWaitingForBackground = useThreadIsWaitingForBackground(threadId);
  const isConnecting = useAppStore((state) => state.connectingThreadIds[threadId] !== undefined);
  const { t } = useLingui();
  const statusLabel = threadRuntimeStatusLabel(thread, t, {
    hasBackgroundActivity,
    isWaitingForBackground,
    isConnecting,
  });
  return {
    thread,
    hasBackgroundActivity,
    isWaitingForBackground,
    isConnecting,
    statusLabel,
  };
}

export function ThreadHeaderStatusButton(props: {
  threadId: string;
  fallbackThread: Thread;
  fallbackAgentKind: string;
  agentLabel?: string | undefined;
  agentIcon?: string | undefined;
  /**
   * Renders the icon as a passive tooltip trigger instead of a button. Used
   * inside the header's single drag activator: a nested button would be
   * invalid, so the activator owns the name and the description below.
   */
  passive?: boolean;
  /**
   * Id for the passive mode's screen-reader status label. The drag activator
   * references it through `aria-labelledby`; the live status subscription
   * stays here, in the only component that renders it.
   */
  statusLabelId?: string | undefined;
  /**
   * Controlled tooltip state for passive mode. The activator is the single
   * tab stop, so its focus/blur and Escape drive the same details hover shows.
   */
  tooltipOpen?: boolean | undefined;
  tooltipDisabled?: boolean | undefined;
  onTooltipOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const { t } = useLingui();
  const status = useThreadHeaderStatus(props.threadId, props.fallbackThread);
  const { thread, hasBackgroundActivity, isWaitingForBackground, isConnecting, statusLabel } =
    status;
  const agentLabel = props.agentLabel ?? props.fallbackAgentKind;
  // Named local (not `status.statusLabel`) keeps the existing catalog msgid;
  // the passive label below composes already-localized text without adding one.
  const accessibleLabel = t`${agentLabel}: ${statusLabel}. Hover for status details.`;
  const controlledTooltip =
    props.passive && props.tooltipOpen !== undefined && props.onTooltipOpenChange
      ? { isOpen: props.tooltipOpen, onOpenChange: props.onTooltipOpenChange }
      : {};

  const icon = (
    <ProviderIcon
      kind={thread.agentKind}
      {...(props.agentIcon ? { icon: props.agentIcon } : {})}
      fallbackLabel={props.agentLabel}
      tone={getStatusTone(thread, { hasBackgroundActivity, isWaitingForBackground })}
      className="size-3.5 shrink-0"
    />
  );

  return (
    <>
      <Tooltip
        delay={0}
        {...(props.tooltipDisabled ? { isDisabled: true } : {})}
        {...controlledTooltip}
      >
        {props.passive ? (
          <Tooltip.Trigger
            data-poracode-thread-status=""
            role="none"
            tabIndex={-1}
            className="inline-flex size-4 shrink-0 items-center justify-center"
          >
            {icon}
          </Tooltip.Trigger>
        ) : (
          <Tooltip.Trigger>
            <ThreadActionIconButton aria-label={accessibleLabel}>{icon}</ThreadActionIconButton>
          </Tooltip.Trigger>
        )}
        <Tooltip.Content
          placement="bottom start"
          offset={6}
          className="max-w-[min(22rem,calc(100vw-2rem))] px-3.5 py-2.5 text-left [overflow-wrap:break-word] [word-break:normal] hyphens-none"
        >
          <ThreadHeaderStatusTooltipBody
            thread={thread}
            hasBackgroundActivity={hasBackgroundActivity}
            isWaitingForBackground={isWaitingForBackground}
            isConnecting={isConnecting}
          />
        </Tooltip.Content>
      </Tooltip>
      {props.passive && props.statusLabelId ? (
        <span id={props.statusLabelId} data-poracode-thread-status-label="" className="sr-only">
          {" · "}
          {agentLabel}: {statusLabel}
        </span>
      ) : null}
    </>
  );
}
