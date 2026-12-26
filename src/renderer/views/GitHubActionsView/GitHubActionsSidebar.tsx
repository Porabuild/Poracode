import { useRef, useState } from "react";
import { Button, Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeft, PanelLeft, PanelLeftClose, Pin, Play, UserRound, Workflow } from "lucide-react";
import type {
  GitHubAccount,
  GitHubAccountRef,
  GitHubActionsWorkflow,
  Project,
} from "@/shared/contracts";
import { SidebarButton } from "@/renderer/components/common";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import {
  overlaySidebarColumnClass,
  overlaySidebarSurfaceClass,
  sidebarBodyScrollClass,
  sidebarControlStackClass,
  sidebarFooterNavClass,
  sidebarIconRailClass,
  sidebarIconRailFooterClass,
} from "@/renderer/components/layout/sidebarChrome";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { SIDEBAR_MIN_WIDTH } from "@/renderer/views/MainView/parts/AppShell/parts/useResizablePanels";
import { ActionsSearchInput } from "./ActionsSearchInput";
import { formatWorkflowPath, sortAndFilterWorkflows } from "./gitHubActionsFormat";
import { GitHubActionsProjectPicker } from "./GitHubActionsProjectPicker";

/* The ghost recipe's hover wash is tuned for raised surfaces and vanishes on
   dim idle rows, so revealed row actions get a stronger foreground-derived
   wash that stays visible on both idle and active rows. */
const workflowIconButtonHoverClass =
  "hover:bg-[color:color-mix(in_oklab,var(--foreground)_12%,transparent)]";
const hiddenWorkflowActionClass =
  "w-0 text-muted opacity-0 group-hover:w-6 group-hover:opacity-100 group-has-[:focus-visible]:w-6 group-has-[:focus-visible]:opacity-100 hover:text-foreground";

function WorkflowRow(props: {
  workflow: GitHubActionsWorkflow;
  selected: boolean;
  isPinned: boolean;
  onSelect: (workflowId: number) => void;
  onRun: (workflowId: number) => void;
  onTogglePin: (workflowId: number) => void;
}) {
  const { t } = useLingui();
  const { workflow, selected, isPinned } = props;
  const displayPath = formatWorkflowPath(workflow.path);

  return (
    <div
      className={`group relative flex w-full min-w-0 items-center rounded-3xl transition-colors ${
        selected
          ? "bg-[var(--row-active)] text-foreground"
          : "text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
      }`}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-default flex-col gap-0.5 rounded-3xl px-2 py-1 text-left outline-none focus-visible:focus-ring"
        {...(selected ? { "aria-current": "page" as const } : {})}
        onClick={() => props.onSelect(workflow.id)}
      >
        <span
          className={`block h-[18px] w-full truncate text-xs font-medium leading-[18px] ${
            selected ? "text-foreground" : ""
          }`}
        >
          {workflow.name}
        </span>
        <span
          className="block h-[18px] w-full truncate font-mono text-[10px] leading-[18px] text-muted"
          title={workflow.path}
        >
          {displayPath}
        </span>
      </button>

      <div
        className={`flex shrink-0 items-center gap-0 transition-[padding,gap] group-hover:gap-0.5 group-has-[:focus-visible]:gap-0.5 ${
          isPinned ? "pr-1" : "pr-0 group-hover:pr-1 group-has-[:focus-visible]:pr-1"
        }`}
      >
        <Tooltip delay={400}>
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            className={`h-6 min-w-0 overflow-hidden p-0 transition-[width,opacity,color,background-color] ${workflowIconButtonHoverClass} ${hiddenWorkflowActionClass}`}
            aria-label={t`Run workflow`}
            onPress={() => props.onRun(workflow.id)}
          >
            <Play className="size-3.5" />
          </Button>
          <Tooltip.Content placement="top">
            <Trans>Run workflow</Trans>
          </Tooltip.Content>
        </Tooltip>
        <Tooltip delay={400}>
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            className={`h-6 min-w-0 overflow-hidden p-0 transition-[width,opacity,color,background-color] ${workflowIconButtonHoverClass} ${
              isPinned ? "w-6 text-accent opacity-100" : hiddenWorkflowActionClass
            }`}
            aria-label={isPinned ? t`Unpin workflow` : t`Pin workflow`}
            onPress={() => props.onTogglePin(workflow.id)}
          >
            <Pin className={`size-3.5 ${isPinned ? "fill-current" : ""}`} />
          </Button>
          <Tooltip.Content placement="top">
            {isPinned ? <Trans>Unpin workflow</Trans> : <Trans>Pin workflow</Trans>}
          </Tooltip.Content>
        </Tooltip>
      </div>
    </div>
  );
}

export function GitHubActionsSidebar(props: {
  projects: Project[];
  selectedProjectId: string | null;
  accounts: GitHubAccount[];
  selectedAccount?: GitHubAccountRef;
  resolvedAccount?: GitHubAccountRef;
  workflows: GitHubActionsWorkflow[];
  selectedWorkflowId: number | null;
  pinnedWorkflowIds: number[];
  loading: boolean;
  onClose: () => void;
  onSelectProject: (projectId: string) => void;
  onSelect: (workflowId: number) => void;
  onRun: (workflowId: number) => void;
  onTogglePin: (workflowId: number) => void;
}) {
  const { t } = useLingui();
  const { isCollapsed, collapse, expand } = useSidebar();
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    contentRef: scrollContentRef,
    maxFadePx: 10,
  });
  const [query, setQuery] = useState("");
  const [prevProjectId, setPrevProjectId] = useState(props.selectedProjectId);
  if (prevProjectId !== props.selectedProjectId) {
    setPrevProjectId(props.selectedProjectId);
    setQuery("");
  }

  const pinned = new Set(props.pinnedWorkflowIds);
  const selectedProject = props.projects.find((project) => project.id === props.selectedProjectId);
  const { sorted: sortedWorkflows, filtered: filteredWorkflows } = sortAndFilterWorkflows(
    props.workflows,
    pinned,
    query,
  );

  const pinnedWorkflows = filteredWorkflows.filter((workflow) => pinned.has(workflow.id));
  const otherWorkflows = filteredWorkflows.filter((workflow) => !pinned.has(workflow.id));
  const railWorkflows = sortedWorkflows.slice(0, 10);

  // Informational only: account scoping is automatic (an explicit per-project
  // override wins, then whichever signed-in account can see the repository).
  const effectiveAccount =
    props.selectedAccount ??
    props.resolvedAccount ??
    (props.accounts.length === 1 ? props.accounts[0] : undefined);
  const accountHostIsAmbiguous = effectiveAccount
    ? props.accounts.some(
        (account) =>
          account.login === effectiveAccount.login && account.host !== effectiveAccount.host,
      )
    : false;

  return (
    <div className={`relative h-full ${overlaySidebarSurfaceClass}`}>
      {isCollapsed && (
        <div className={sidebarIconRailClass()}>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            {railWorkflows.length === 0 ? (
              <SidebarButton
                iconOnly
                icon={<Workflow className="size-4" />}
                label={t`Workflows`}
                isActive
              />
            ) : (
              railWorkflows.map((workflow) => {
                const selected = workflow.id === props.selectedWorkflowId;
                const isPinned = pinned.has(workflow.id);
                return (
                  <SidebarButton
                    key={workflow.id}
                    iconOnly
                    icon={
                      isPinned ? (
                        <Pin className="size-3.5 fill-current text-accent" />
                      ) : (
                        <Workflow className="size-4" />
                      )
                    }
                    label={workflow.name}
                    isActive={selected}
                    isCurrentPage={selected}
                    onPress={() => props.onSelect(workflow.id)}
                  />
                );
              })
            )}
          </div>
          <div className={sidebarIconRailFooterClass}>
            <SidebarButton
              iconOnly
              icon={<ArrowLeft className="size-4" />}
              label={t`Return to app`}
              onPress={props.onClose}
            />
            <SidebarButton
              iconOnly
              icon={<PanelLeft className="size-4" />}
              label={t`Show sidebar`}
              onPress={expand}
            />
          </div>
        </div>
      )}

      <div
        className={`${overlaySidebarColumnClass} transition-opacity duration-150 ${
          isCollapsed ? "invisible opacity-0" : "opacity-100 delay-100"
        }`}
        style={{ minWidth: SIDEBAR_MIN_WIDTH }}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {selectedProject ? (
            <div className={sidebarControlStackClass}>
              <GitHubActionsProjectPicker
                projects={props.projects}
                selectedProject={selectedProject}
                onSelectProject={props.onSelectProject}
              />

              {effectiveAccount ? (
                <div className="flex h-7 w-full min-w-0 items-center gap-2 rounded-3xl px-2 text-xs text-muted">
                  <UserRound className="size-3.5 shrink-0" aria-hidden />
                  <span className="min-w-0 truncate">{effectiveAccount.login}</span>
                  {accountHostIsAmbiguous ? (
                    <span className="min-w-0 shrink truncate text-[11px] text-muted/60">
                      {effectiveAccount.host}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {props.workflows.length > 0 ? (
                <ActionsSearchInput
                  value={query}
                  onChange={setQuery}
                  ariaLabel={t`Search workflows`}
                  placeholder={t`Search workflows`}
                  clearLabel={t`Clear workflow search`}
                />
              ) : null}
            </div>
          ) : null}

          <div
            ref={setScrollContainer}
            className={`${sidebarBodyScrollClass()} pb-2`}
            style={scrollFadeStyle}
          >
            <div ref={scrollContentRef}>
              {props.loading && props.workflows.length === 0 ? (
                <>
                  <div className="sr-only" role="status">
                    {t`Loading workflows`}
                  </div>
                  <div className="space-y-1.5 px-1 py-1" aria-hidden>
                    {Array.from({ length: 6 }, (_, index) => (
                      <div
                        key={index}
                        className="content-surface flex flex-col gap-1.5 px-2.5 py-2 opacity-60"
                      >
                        <div className="h-3 w-3/4 rounded bg-foreground/[0.08]" />
                        <div className="h-2.5 w-1/2 rounded bg-foreground/[0.05]" />
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <nav className="space-y-3" aria-label={t`Workflows`}>
                  {pinnedWorkflows.length > 0 ? (
                    <section className="space-y-0.5">
                      <h2 className="px-2 pb-0.5 text-[11px] font-medium text-muted">
                        <Trans>Pinned</Trans>{" "}
                        <span className="font-normal tabular-nums text-muted/70">
                          {pinnedWorkflows.length}
                        </span>
                      </h2>
                      {pinnedWorkflows.map((workflow) => (
                        <WorkflowRow
                          key={workflow.id}
                          workflow={workflow}
                          selected={workflow.id === props.selectedWorkflowId}
                          isPinned
                          onSelect={props.onSelect}
                          onRun={props.onRun}
                          onTogglePin={props.onTogglePin}
                        />
                      ))}
                    </section>
                  ) : null}

                  {otherWorkflows.length > 0 ? (
                    <section className="space-y-0.5">
                      {pinnedWorkflows.length > 0 ? (
                        <h2 className="px-2 pb-0.5 text-[11px] font-medium text-muted">
                          <Trans>All workflows</Trans>{" "}
                          <span className="font-normal tabular-nums text-muted/70">
                            {otherWorkflows.length}
                          </span>
                        </h2>
                      ) : null}
                      {otherWorkflows.map((workflow) => (
                        <WorkflowRow
                          key={workflow.id}
                          workflow={workflow}
                          selected={workflow.id === props.selectedWorkflowId}
                          isPinned={false}
                          onSelect={props.onSelect}
                          onRun={props.onRun}
                          onTogglePin={props.onTogglePin}
                        />
                      ))}
                    </section>
                  ) : null}
                </nav>
              )}

              {!props.loading && props.workflows.length === 0 ? (
                <EmptyState density="compact">
                  <Trans>No active workflows found.</Trans>
                </EmptyState>
              ) : props.workflows.length > 0 && filteredWorkflows.length === 0 ? (
                <EmptyState density="compact">
                  <Trans>No matching workflows.</Trans>
                </EmptyState>
              ) : null}
            </div>
          </div>
        </div>

        <div className={sidebarFooterNavClass}>
          <SidebarButton
            icon={<ArrowLeft className="size-4" />}
            label={t`Return to app`}
            onPress={props.onClose}
          />
          <SidebarButton
            icon={<PanelLeftClose className="size-4" />}
            label={t`Hide sidebar`}
            onPress={collapse}
          />
        </div>
      </div>
    </div>
  );
}
