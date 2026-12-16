import type { ReactNode } from "react";
import { useSortable } from "@dnd-kit/react/sortable";
import { Button } from "@heroui/react";
import { AlertTriangle, ArrowUpCircle, Clock } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { isAgentProfileKind, type AgentStatus } from "@/shared/contracts";
import { ContextMenu, PixelLoader, type ContextMenuEntry } from "@/renderer/components/common";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { usePostDragClickGuard } from "@/renderer/components/common/usePostDragClickGuard";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import type { ProviderUpdateEntry } from "../../../components/providers/settings/useProviderUpdates";

function formatRuntimeCurrent(version: string | undefined): string {
  return version ? `v${version}` : "—";
}

function formatRuntimeTarget(updateAvailable: boolean, latestVersion: string | undefined): string {
  return updateAvailable && latestVersion ? `→ v${latestVersion}` : "";
}

function InlineVersionDisplay(props: { update: ProviderUpdateEntry }) {
  const { update } = props;
  const installedRuntimes =
    update.runtimeUpdate?.runtimes.filter((runtime) => runtime.installed) ?? [];
  const showRuntimeLedger = installedRuntimes.length > 1;
  if (showRuntimeLedger) {
    const runtimeSummary = installedRuntimes
      .map((runtime) => {
        const current = formatRuntimeCurrent(runtime.installedVersion);
        const target = formatRuntimeTarget(runtime.updateAvailable, runtime.latestVersion);
        return `${runtime.label} ${current}${target ? ` ${target}` : ""}`;
      })
      .join(" · ");
    return (
      <div
        className="flex min-w-0 flex-1 flex-col items-start text-[11px] leading-[13px] tabular-nums text-muted/65"
        {...(runtimeSummary ? { title: runtimeSummary } : {})}
      >
        {installedRuntimes.map((runtime) => {
          const current = formatRuntimeCurrent(runtime.installedVersion);
          const target = formatRuntimeTarget(runtime.updateAvailable, runtime.latestVersion);
          return (
            <span
              key={runtime.id}
              className="flex w-full min-w-0 items-center justify-start gap-[3px] overflow-hidden"
            >
              <span className="min-w-0 shrink-[0.25] truncate">{runtime.label}</span>
              <span className="min-w-0 shrink-[4] truncate">{current}</span>
              {target ? (
                <span className="shrink-0 whitespace-nowrap text-muted/80">{target}</span>
              ) : null}
            </span>
          );
        })}
      </div>
    );
  }

  const singleSummary = installedRuntimes[0]
    ? formatRuntimeCurrent(installedRuntimes[0].installedVersion)
    : update.environments.length > 0
      ? update.environments
          .map((env) => `${env.label} ${env.version ? `v${env.version}` : "—"}`.trim())
          .join(" · ")
      : update.installedVersion
        ? `v${update.installedVersion}`
        : "—";

  return (
    <span
      className="min-w-0 shrink truncate text-[11px] tabular-nums text-muted/65"
      title={singleSummary}
    >
      {singleSummary}
    </span>
  );
}

function ProviderRowFrame(props: {
  agent: AgentStatus;
  dimmed?: boolean;
  isDragging?: boolean;
  sortableRef?: (element: Element | null) => void;
  handleRef?: (element: Element | null) => void;
  onPointerDown?: () => void;
  versionContent: ReactNode;
  actions?: ReactNode;
  contextItems: ContextMenuEntry[];
  onContextAction: (key: string) => void;
  onOpen: () => void;
}) {
  const {
    agent,
    dimmed = false,
    isDragging = false,
    sortableRef,
    handleRef,
    onPointerDown,
    versionContent,
    actions,
    contextItems,
    onContextAction,
    onOpen,
  } = props;
  const isProfile = isAgentProfileKind(agent.kind);

  return (
    <ContextMenu items={contextItems} onAction={onContextAction}>
      <ContentSurface
        variant="row"
        ref={sortableRef}
        className={`flex min-h-9 shrink-0 items-center text-xs transition-colors hover:bg-[var(--row-hover)] [html[data-compact-layout]_&]:min-h-11 ${
          isDragging ? "opacity-40" : ""
        }`}
      >
        <button
          type="button"
          ref={handleRef}
          aria-label={agent.label}
          onPointerDown={onPointerDown}
          onClick={onOpen}
          className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2 self-stretch py-0.5 pl-3 text-left focus-visible:focus-ring ${
            actions ? "pr-2" : "pr-3"
          } ${dimmed ? "opacity-55" : ""}`}
        >
          <ProviderIcon
            kind={agent.kind}
            {...(agent.icon ? { icon: agent.icon } : {})}
            fallbackLabel={agent.label}
            className="size-4 shrink-0"
          />
          <span className="truncate font-medium text-foreground">{agent.label}</span>
          {isProfile ? (
            <span className="shrink-0 rounded bg-[var(--surface-hover)] px-1.5 py-0.5 text-[10px] font-medium text-muted">
              <Trans>Profile</Trans>
            </span>
          ) : null}
          {versionContent}
        </button>

        {actions ? (
          <div
            data-row-actions=""
            className="ml-auto flex shrink-0 items-center gap-1.5 pr-3"
            onPointerDown={(event) => event.stopPropagation()}
          >
            {actions}
          </div>
        ) : null}
      </ContentSurface>
    </ContextMenu>
  );
}

export function SortableProviderRow(props: {
  agent: AgentStatus;
  index: number;
  reorderEnabled: boolean;
  canDisable: boolean;
  update: ProviderUpdateEntry;
  needsLogin: boolean;
  isBulkUpdating: boolean;
  onUpdate: (kind: string) => void;
  onOpenAgentSettings: (kind: string) => void;
  onDisable: (kind: string) => void;
  onMoveToTop: (kind: string) => void;
}) {
  const {
    agent,
    index,
    reorderEnabled,
    canDisable,
    update,
    needsLogin,
    isBulkUpdating,
    onUpdate,
    onOpenAgentSettings,
    onDisable,
    onMoveToTop,
  } = props;
  const { t } = useLingui();
  const { ref, handleRef, isDragging } = useSortable({
    id: `provider-order:${agent.kind}`,
    index,
    type: "provider-order",
    accept: ["provider-order"],
    group: "provider-order",
    data: { kind: agent.kind },
    disabled: !reorderEnabled,
  });
  const dragClickGuard = usePostDragClickGuard(isDragging);
  const updateLabel = update.targetVersion ? `v${update.targetVersion}` : "";
  const hasRightActions =
    needsLogin ||
    Boolean(update.updatePhase) ||
    Boolean(update.targetVersion || update.runtimeUpdate?.updateAvailable);
  const contextItems: ContextMenuEntry[] = [
    ...(reorderEnabled && index > 0 ? [{ id: "moveToTop", label: t`Move to top` }] : []),
    { id: "disable", label: t`Disable`, isDisabled: !canDisable },
  ];

  const actions = hasRightActions ? (
    <>
      {needsLogin ? (
        <span className="inline-flex h-5 items-center gap-1 rounded bg-warning/10 px-1.5 text-[11px] font-medium text-warning">
          <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
          <Trans>Login</Trans>
        </span>
      ) : null}

      {update.updatePhase ? (
        <div
          className="flex h-6 min-w-[6.5rem] max-w-[12rem] shrink-0 items-center gap-1.5 text-[11px] text-muted"
          role="status"
          {...(isBulkUpdating ? { "aria-live": "off" as const } : {})}
          aria-label={
            !update.targetVersion
              ? update.updatePhase === "queued"
                ? t`Queued`
                : t`Updating ${agent.label}`
              : update.updatePhase === "queued"
                ? t`${agent.label} queued for update to v${update.targetVersion}`
                : update.updatePhase === "probing"
                  ? t`Probing ${agent.label} v${update.targetVersion}`
                  : t`Updating ${agent.label} to v${update.targetVersion}`
          }
        >
          {update.updatePhase === "queued" ? (
            <Clock className="size-3 shrink-0 text-muted/70" aria-hidden="true" />
          ) : (
            <span aria-hidden="true" className="inline-flex shrink-0 items-center">
              <PixelLoader size="xxs" />
            </span>
          )}
          {update.targetVersion ? (
            <span className="truncate">
              {update.updatePhase === "queued" ? (
                <Trans>Queued for v{update.targetVersion}</Trans>
              ) : update.updatePhase === "probing" ? (
                <Trans>Probing v{update.targetVersion}</Trans>
              ) : (
                <Trans>Updating to v{update.targetVersion}</Trans>
              )}
            </span>
          ) : (
            <span className="truncate">
              {update.updatePhase === "queued" ? <Trans>Queued</Trans> : <Trans>Updating</Trans>}
            </span>
          )}
        </div>
      ) : update.targetVersion || update.runtimeUpdate?.updateAvailable ? (
        <Button
          size="sm"
          variant="ghost"
          className="h-6 min-h-6 shrink-0 gap-1.5 px-1.5 py-0 text-[11px] text-muted hover:text-foreground [html[data-compact-layout]_&]:min-h-9"
          aria-label={
            update.targetVersion
              ? t`Update ${agent.label} to ${updateLabel}`
              : t`Update ${agent.label}`
          }
          isDisabled={isBulkUpdating}
          onPress={() => onUpdate(agent.kind)}
        >
          <ArrowUpCircle className="size-3 shrink-0" />
          {update.targetVersion ? (
            <Trans>Update to v{update.targetVersion}</Trans>
          ) : (
            <Trans>Update</Trans>
          )}
        </Button>
      ) : null}
    </>
  ) : undefined;

  return (
    <ProviderRowFrame
      agent={agent}
      isDragging={isDragging}
      sortableRef={ref}
      {...(reorderEnabled ? { handleRef, onPointerDown: dragClickGuard.onPointerDown } : {})}
      versionContent={<InlineVersionDisplay update={update} />}
      actions={actions}
      contextItems={contextItems}
      onContextAction={(key) => {
        if (key === "moveToTop") onMoveToTop(agent.kind);
        else if (key === "disable" && canDisable) onDisable(agent.kind);
      }}
      onOpen={() => {
        if (dragClickGuard.consumeWasDragging()) return;
        onOpenAgentSettings(agent.kind);
      }}
    />
  );
}

export function DisabledProviderRow(props: {
  agent: AgentStatus;
  canEnable: boolean;
  onOpenAgentSettings: (kind: string) => void;
  onEnable: (kind: string) => void;
}) {
  const { agent, canEnable, onOpenAgentSettings, onEnable } = props;
  const { t } = useLingui();
  const versionLabel = agent.version ? `v${agent.version}` : "—";

  return (
    <ProviderRowFrame
      agent={agent}
      dimmed
      versionContent={
        <span
          className="min-w-0 shrink truncate text-[11px] tabular-nums text-muted/45"
          title={versionLabel}
        >
          {versionLabel}
        </span>
      }
      actions={
        <Button
          size="sm"
          variant="ghost"
          className="h-6 min-h-6 px-2 py-0 text-[11px] text-muted hover:text-foreground [html[data-compact-layout]_&]:min-h-9"
          aria-label={t`Enable ${agent.label}`}
          isDisabled={!canEnable}
          onPress={() => onEnable(agent.kind)}
        >
          <Trans>Enable</Trans>
        </Button>
      }
      contextItems={[{ id: "enable", label: t`Enable`, isDisabled: !canEnable }]}
      onContextAction={(key) => {
        if (key === "enable" && canEnable) onEnable(agent.kind);
      }}
      onOpen={() => onOpenAgentSettings(agent.kind)}
    />
  );
}
