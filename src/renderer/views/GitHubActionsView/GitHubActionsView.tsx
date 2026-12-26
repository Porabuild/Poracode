import { useEffect, useState } from "react";
import { Button, Dropdown, Label, Tabs, Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronsUpDown, FileCode2, GitBranch, Play, RefreshCw, Workflow } from "lucide-react";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { ConfirmDialog } from "@/renderer/components/common";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import {
  consumeTopMobileBackHandler,
  useMobileBackHandler,
} from "@/renderer/components/common/mobileSheetStack";
import { PageLayout } from "@/renderer/components/layout/PageLayout";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { ActionsSearchInput } from "./ActionsSearchInput";
import {
  distinctBranches,
  filterRuns,
  summarizeRuns,
  type RunStatusFilter,
} from "./gitHubActionsFormat";
import { GitHubActionsDispatchPopover } from "./GitHubActionsDispatchPopover";
import { GitHubActionsMobileWorkflowList } from "./GitHubActionsMobileWorkflowList";
import { GitHubActionsRunDetail } from "./GitHubActionsRunDetail";
import { GitHubActionsRunList } from "./GitHubActionsRunList";
import { GitHubActionsSidebar } from "./GitHubActionsSidebar";
import { useGitHubActionsViewModel } from "./useGitHubActionsViewModel";

const EMPTY_PINNED_WORKFLOWS: number[] = [];
const RUN_PANEL_EXIT_MS = 200;
type CompactActionsPage = "workflows" | "runs" | "run";

function accountRefsEqual(
  first: { host: string; login: string } | undefined,
  second: { host: string; login: string } | undefined,
): boolean {
  return first?.host === second?.host && first?.login === second?.login;
}

export function GitHubActionsView(props: {
  projectId?: string;
  runId?: number;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const compactLayout = useCompactLayout();
  const {
    accounts,
    activeProjects,
    definition,
    definitionError,
    deleteRun,
    dispatching,
    loadError,
    loadingDefinition,
    loadingRun,
    loadingRuns,
    loadingWorkflows,
    openGitHubActions,
    pendingRunId,
    resolvedAccount,
    runs,
    selectedAccount,
    selectedProject,
    selectedRun,
    selectedRunId,
    selectedWorkflow,
    selectedWorkflowId,
    workflows,
    cancelWorkflow,
    confirmDeleteRun,
    dispatchWorkflow,
    refresh,
    refreshRun,
    refreshRuns,
    rerunWorkflow,
    selectDefinitionRef,
    resetDefinitionRef,
    selectRun,
    selectWorkflow,
    setDeleteRun,
  } = useGitHubActionsViewModel(props);
  const pinnedByProject = useSidebarUiStore((state) => state.pinnedGitHubWorkflows);
  const togglePinnedWorkflow = useSidebarUiStore((state) => state.togglePinnedGitHubWorkflow);
  const pinnedWorkflowIds = selectedProject
    ? (pinnedByProject[selectedProject.id] ?? EMPTY_PINNED_WORKFLOWS)
    : EMPTY_PINNED_WORKFLOWS;
  const [dispatchWorkflowId, setDispatchWorkflowId] = useState<number | null>(null);
  const [displayedRun, setDisplayedRun] = useState(selectedRun);
  const [compactPage, setCompactPage] = useState<CompactActionsPage>(
    props.runId ? "run" : "workflows",
  );
  const [statusFilter, setStatusFilter] = useState<RunStatusFilter>("all");
  const [branchFilter, setBranchFilter] = useState("");
  const [runQuery, setRunQuery] = useState("");
  const selectedDefinition = definition?.workflowId === selectedWorkflowId ? definition : null;
  const dispatchOpen = dispatchWorkflowId !== null && dispatchWorkflowId === selectedWorkflowId;

  // Reset run list filters when switching projects or workflows so no stale filter hides new runs.
  const filterScopeKey = `${selectedProject?.id ?? ""}\0${selectedWorkflowId ?? ""}`;
  const [prevFilterScopeKey, setPrevFilterScopeKey] = useState(filterScopeKey);
  if (prevFilterScopeKey !== filterScopeKey) {
    setPrevFilterScopeKey(filterScopeKey);
    setStatusFilter("all");
    setBranchFilter("");
    setRunQuery("");
  }

  // Keep the detail panel mounted for its exit animation after deselect: the
  // run clears here only when a new run is picked or the account changes.
  // Otherwise displayedRun survives and the timeout effect below clears it.
  const [prevRunForDisplay, setPrevRunForDisplay] = useState(selectedRun);
  const [prevAccountForDisplay, setPrevAccountForDisplay] = useState(selectedAccount);
  if (selectedRun) {
    if (prevRunForDisplay !== selectedRun) {
      setPrevRunForDisplay(selectedRun);
      setDisplayedRun(selectedRun);
    }
  } else {
    if (!accountRefsEqual(prevAccountForDisplay, selectedAccount)) {
      setPrevAccountForDisplay(selectedAccount);
      setPrevRunForDisplay(selectedRun);
      setDisplayedRun(null);
    } else if (prevRunForDisplay !== selectedRun) {
      setPrevRunForDisplay(selectedRun);
    }
  }

  useEffect(() => {
    if (selectedRun || displayedRun === null) return;
    const timeout = window.setTimeout(() => setDisplayedRun(null), RUN_PANEL_EXIT_MS);
    return () => window.clearTimeout(timeout);
  }, [selectedRun, displayedRun]);

  // A project switch closes any open dispatch popover.
  const [prevDispatchProjectId, setPrevDispatchProjectId] = useState(selectedProject?.id);
  if (prevDispatchProjectId !== selectedProject?.id) {
    setPrevDispatchProjectId(selectedProject?.id);
    setDispatchWorkflowId(null);
  }

  // A deep link or project switch resets the compact page. Both inputs are
  // consumed by the reset during render so it lands on the same frame.
  const [prevCompactRunId, setPrevCompactRunId] = useState(props.runId);
  const [prevCompactProjectId, setPrevCompactProjectId] = useState(selectedProject?.id);
  if (prevCompactRunId !== props.runId || prevCompactProjectId !== selectedProject?.id) {
    setPrevCompactRunId(props.runId);
    setPrevCompactProjectId(selectedProject?.id);
    setCompactPage(props.runId ? "run" : "workflows");
  }

  // Close the popover when it no longer targets the selected workflow. Applied during
  // render so it never paints a frame for the wrong workflow. A workflow that cannot be
  // started manually keeps it open: the popover says so, and another branch may differ.
  if (dispatchWorkflowId !== null && dispatchWorkflowId !== selectedWorkflowId) {
    setDispatchWorkflowId(null);
  }

  function setDispatchOpen(isOpen: boolean) {
    setDispatchWorkflowId(isOpen ? selectedWorkflowId : null);
    // Do not leave the page on a branch that cannot run the workflow.
    if (!isOpen && !selectedDefinition?.dispatchable) resetDefinitionRef();
  }

  function selectWorkflowPage(workflowId: number) {
    setDispatchWorkflowId(null);
    selectWorkflow(workflowId);
    if (compactLayout) setCompactPage("runs");
  }

  function selectRunPage(runId: number | null) {
    selectRun(runId);
    if (compactLayout && runId !== null) setCompactPage("run");
  }

  const internalBackDepth = compactLayout
    ? compactPage === "run"
      ? 2
      : compactPage === "runs"
        ? 1
        : 0
    : 0;

  function stepInternalActionsBack() {
    if (compactPage === "run") {
      selectRun(null);
      setCompactPage("runs");
      return;
    }
    if (compactPage === "runs") {
      setCompactPage("workflows");
    }
  }

  useMobileBackHandler(internalBackDepth > 0, stepInternalActionsBack, internalBackDepth);

  function compactBack() {
    if (internalBackDepth > 0 && consumeTopMobileBackHandler()) return;
    props.onClose();
  }

  function requestWorkflowDispatch(workflowId: number) {
    setDispatchWorkflowId(workflowId);
    if (workflowId !== selectedWorkflowId) selectWorkflow(workflowId);
  }

  function toggleWorkflowPin(workflowId: number) {
    if (selectedProject) togglePinnedWorkflow(selectedProject.id, workflowId);
  }

  const runSummary = summarizeRuns(runs);
  const branches = distinctBranches(runs);
  const activeBranchFilter = branches.includes(branchFilter) ? branchFilter : "";
  const hasActiveFilters =
    statusFilter !== "all" || activeBranchFilter !== "" || runQuery.trim() !== "";
  const visibleRuns = filterRuns(runs, {
    status: statusFilter,
    branch: activeBranchFilter,
    query: runQuery,
  });

  function clearRunFilters() {
    setStatusFilter("all");
    setBranchFilter("");
    setRunQuery("");
  }

  const sidebar = (
    <GitHubActionsSidebar
      projects={activeProjects}
      selectedProjectId={selectedProject?.id ?? null}
      accounts={accounts}
      {...(selectedAccount ? { selectedAccount } : {})}
      {...(resolvedAccount ? { resolvedAccount } : {})}
      workflows={workflows}
      selectedWorkflowId={selectedWorkflowId}
      pinnedWorkflowIds={pinnedWorkflowIds}
      loading={loadingWorkflows}
      onClose={props.onClose}
      onSelectProject={openGitHubActions}
      onSelect={selectWorkflowPage}
      onRun={requestWorkflowDispatch}
      onTogglePin={toggleWorkflowPin}
    />
  );

  const errorBanner = loadError ? (
    <div
      className={`m-page-content shrink-0 ${
        compactLayout ? "px-5 pt-[calc(var(--m-page-header-safe-zone)+0.5rem)]" : "px-6 pt-3"
      }`}
    >
      <InlineAlert
        tone="danger"
        density="compact"
        className="flex items-center justify-between gap-3 text-xs"
      >
        <span className="min-w-0 flex-1">{loadError}</span>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onPress={refresh}>
          <Trans>Retry</Trans>
        </Button>
      </InlineAlert>
    </div>
  ) : null;

  const content = (
    <div className="relative flex h-full min-h-0 flex-col bg-[var(--content-background)]">
      {errorBanner}

      {activeProjects.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6">
          <EmptyState
            density="spacious"
            icon={<Workflow className="size-8" />}
            title={<Trans>Add a project to use GitHub Actions.</Trans>}
          />
        </div>
      ) : selectedWorkflow ? (
        <>
          <div
            className={`m-page-content @container min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] ${
              compactLayout
                ? `px-5 pb-[calc(var(--m-floating-control-height)+1.75rem+env(safe-area-inset-bottom))] ${
                    loadError ? "pt-3" : "pt-[calc(var(--m-page-header-safe-zone)+0.5rem)]"
                  }`
                : "px-6 pb-8 pt-3"
            }`}
          >
            <div className={compactLayout ? "space-y-4" : "mx-auto max-w-5xl space-y-5"}>
              <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
                <div className="min-w-0 flex-1 basis-60 space-y-1.5">
                  {!compactLayout ? (
                    <h1 className="truncate text-xl font-semibold leading-snug text-foreground">
                      {selectedWorkflow.name}
                    </h1>
                  ) : null}
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px]">
                      <FileCode2 className="size-3.5 shrink-0 opacity-70" aria-hidden />
                      <span className="truncate">{selectedWorkflow.path}</span>
                    </span>
                    {selectedDefinition?.triggers.length ? (
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {selectedDefinition.triggers.map((triggerName) => (
                          <span
                            key={triggerName}
                            className="inline-flex items-center rounded-2xl border border-[var(--hairline)] bg-[var(--content-surface-fill)] px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted"
                          >
                            {triggerName}
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </div>
                </div>

                {!compactLayout ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {selectedProject &&
                    (selectedDefinition?.dispatchable || dispatchOpen || definitionError) ? (
                      <GitHubActionsDispatchPopover
                        key={selectedWorkflow.id}
                        definitionError={definitionError}
                        workflow={selectedWorkflow}
                        definition={selectedDefinition}
                        projectId={selectedProject.id}
                        isOpen={dispatchOpen}
                        isDefinitionLoading={loadingDefinition && !selectedDefinition?.dispatchable}
                        isPending={dispatching}
                        onOpenChange={setDispatchOpen}
                        onRefChange={selectDefinitionRef}
                        onRun={dispatchWorkflow}
                      />
                    ) : loadingDefinition || !selectedDefinition ? (
                      <Button size="sm" variant="tertiary" isDisabled>
                        <Play className="size-3.5" />
                        <Trans>Run workflow</Trans>
                      </Button>
                    ) : (
                      <span className="text-xs text-muted">
                        <Trans>This workflow cannot be started manually.</Trans>
                      </span>
                    )}
                    <Tooltip delay={300}>
                      <Button
                        isIconOnly
                        size="sm"
                        variant="ghost"
                        className="size-8 min-w-0 text-muted hover:text-foreground"
                        isDisabled={loadingRuns}
                        aria-label={t`Refresh workflow runs`}
                        onPress={refreshRuns}
                      >
                        <RefreshCw
                          className={`size-3.5 ${loadingRuns && runs.length > 0 ? "animate-spin" : ""}`}
                        />
                      </Button>
                      <Tooltip.Content placement="bottom">
                        <Trans>Refresh workflow runs</Trans>
                      </Tooltip.Content>
                    </Tooltip>
                  </div>
                ) : selectedDefinition && !selectedDefinition.dispatchable ? (
                  <p className="text-xs text-muted">
                    <Trans>This workflow cannot be started manually.</Trans>
                  </p>
                ) : null}
              </header>

              <section className="space-y-3">
                {!compactLayout && (runs.length > 0 || hasActiveFilters) ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Tabs
                      selectedKey={statusFilter}
                      onSelectionChange={(key) => {
                        if (
                          key === "all" ||
                          key === "failed" ||
                          key === "active" ||
                          key === "succeeded"
                        ) {
                          setStatusFilter(key);
                        }
                      }}
                    >
                      <Tabs.ListContainer className="form-tablist form-tablist-inline w-fit max-w-full shrink-0">
                        <Tabs.List aria-label={t`Filter workflow runs by status`}>
                          <Tabs.Tab id="all" className="whitespace-nowrap">
                            <Trans>All</Trans>
                            <span className="ml-1.5 text-[11px] tabular-nums text-muted">
                              {runSummary.total}
                            </span>
                            <Tabs.Indicator />
                          </Tabs.Tab>
                          {runSummary.active > 0 || statusFilter === "active" ? (
                            <Tabs.Tab id="active" className="whitespace-nowrap">
                              <Trans>Active</Trans>
                              <span className="ml-1.5 text-[11px] tabular-nums text-accent">
                                {runSummary.active}
                              </span>
                              <Tabs.Indicator />
                            </Tabs.Tab>
                          ) : null}
                          {runSummary.failed > 0 || statusFilter === "failed" ? (
                            <Tabs.Tab id="failed" className="whitespace-nowrap">
                              <Trans>Failed</Trans>
                              <span className="ml-1.5 text-[11px] tabular-nums text-danger">
                                {runSummary.failed}
                              </span>
                              <Tabs.Indicator />
                            </Tabs.Tab>
                          ) : null}
                          {runSummary.succeeded > 0 || statusFilter === "succeeded" ? (
                            <Tabs.Tab id="succeeded" className="whitespace-nowrap">
                              <Trans>Succeeded</Trans>
                              <span className="ml-1.5 text-[11px] tabular-nums text-muted">
                                {runSummary.succeeded}
                              </span>
                              <Tabs.Indicator />
                            </Tabs.Tab>
                          ) : null}
                        </Tabs.List>
                      </Tabs.ListContainer>
                    </Tabs>

                    <div className="flex min-w-[220px] flex-1 items-center justify-end gap-1.5">
                      {branches.length > 1 ? (
                        <Dropdown>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-8 max-w-44 shrink-0 gap-1.5 rounded-3xl px-2.5 text-xs text-muted hover:text-foreground"
                            aria-label={t`Filter by branch`}
                          >
                            <GitBranch className="size-3.5 shrink-0" aria-hidden />
                            <span className="min-w-0 truncate font-mono">
                              {activeBranchFilter || <Trans>All branches</Trans>}
                            </span>
                            <ChevronsUpDown className="size-3 shrink-0 opacity-70" aria-hidden />
                          </Button>
                          <Dropdown.Popover placement="bottom end">
                            <Dropdown.Menu
                              aria-label={t`Filter by branch`}
                              className="poracode-menu max-h-72 overflow-y-auto"
                              selectionMode="single"
                              selectedKeys={[activeBranchFilter || "__all__"]}
                              onAction={(key) => {
                                const value = String(key);
                                setBranchFilter(value === "__all__" ? "" : value);
                              }}
                            >
                              <Dropdown.Item id="__all__" textValue={t`All branches`}>
                                <Label>
                                  <Trans>All branches</Trans>
                                </Label>
                                <Dropdown.ItemIndicator />
                              </Dropdown.Item>
                              {branches.map((branch) => (
                                <Dropdown.Item key={branch} id={branch} textValue={branch}>
                                  <Label className="font-mono text-xs">{branch}</Label>
                                  <Dropdown.ItemIndicator />
                                </Dropdown.Item>
                              ))}
                            </Dropdown.Menu>
                          </Dropdown.Popover>
                        </Dropdown>
                      ) : null}

                      <ActionsSearchInput
                        value={runQuery}
                        onChange={setRunQuery}
                        ariaLabel={t`Filter runs`}
                        placeholder={t`Filter runs`}
                        clearLabel={t`Clear run filter`}
                        className="min-w-36 flex-1 @2xl:max-w-56"
                      />
                    </div>
                  </div>
                ) : compactLayout ? (
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-foreground">
                      <Trans>Workflow runs</Trans>
                    </h2>
                    <span className="text-[11px] tabular-nums text-muted">
                      {runs.length === 1 ? <Trans>1 run</Trans> : <Trans>{runs.length} runs</Trans>}
                    </span>
                  </div>
                ) : null}

                <GitHubActionsRunList
                  runs={compactLayout ? runs : visibleRuns}
                  selectedRunId={selectedRunId}
                  loading={loadingRuns}
                  pendingRunId={pendingRunId}
                  hasActiveFilters={!compactLayout && hasActiveFilters}
                  onClearFilters={clearRunFilters}
                  onSelectRun={selectRunPage}
                  onRerun={(run, failedOnly) => void rerunWorkflow(run, failedOnly)}
                  onCancel={(run) => void cancelWorkflow(run)}
                  onDelete={setDeleteRun}
                />
              </section>
            </div>
          </div>

          {compactLayout && selectedProject ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] z-10 flex justify-between gap-[var(--m-floating-control-gap)] px-[var(--m-page-inline)]">
              <MobileCircleButton
                className="pointer-events-auto"
                aria-label={t`Refresh workflow runs`}
                isDisabled={loadingRuns}
                onPress={refreshRuns}
              >
                <RefreshCw
                  className={`size-4 ${loadingRuns && runs.length > 0 ? "animate-spin" : ""}`}
                />
              </MobileCircleButton>
              {selectedDefinition?.dispatchable || dispatchOpen || definitionError ? (
                <GitHubActionsDispatchPopover
                  key={selectedWorkflow.id}
                  definitionError={definitionError}
                  workflow={selectedWorkflow}
                  definition={selectedDefinition}
                  projectId={selectedProject.id}
                  isOpen={dispatchOpen}
                  isDefinitionLoading={loadingDefinition && !selectedDefinition?.dispatchable}
                  isPending={dispatching}
                  trigger={
                    <MobileCircleButton
                      className="pointer-events-auto"
                      aria-label={t`Run workflow`}
                      onPress={() => setDispatchWorkflowId(selectedWorkflowId)}
                    >
                      <Play className="size-4" />
                    </MobileCircleButton>
                  }
                  onOpenChange={setDispatchOpen}
                  onRefChange={selectDefinitionRef}
                  onRun={dispatchWorkflow}
                />
              ) : loadingDefinition || !selectedDefinition ? (
                <MobileCircleButton
                  className="pointer-events-auto"
                  aria-label={t`Run workflow`}
                  isDisabled
                >
                  <Play className="size-4" />
                </MobileCircleButton>
              ) : null}
            </div>
          ) : null}
        </>
      ) : loadingWorkflows && workflows.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-muted">
          <PixelLoader size="md" aria-label={t`Loading workflows`} role="status" />
        </div>
      ) : workflows.length === 0 && !loadingWorkflows && !loadError ? (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6">
          <EmptyState
            density="spacious"
            icon={<Workflow className="size-8" />}
            title={<Trans>No active workflows in this repository.</Trans>}
            description={<Trans>Workflows added under .github/workflows will appear here.</Trans>}
          />
        </div>
      ) : workflows.length === 0 && !loadingWorkflows && loadError ? (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6">
          <EmptyState
            density="spacious"
            icon={<Workflow className="size-8" />}
            title={<Trans>Could not load workflows.</Trans>}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6">
          <EmptyState
            density="spacious"
            icon={<Workflow className="size-8" />}
            title={<Trans>Select a workflow to see its runs.</Trans>}
          />
        </div>
      )}
    </div>
  );

  const mobileContent = (
    <div className="flex h-full min-h-0 flex-col bg-[var(--content-background)]">
      {compactPage !== "runs" ? errorBanner : null}

      {compactPage === "workflows" ? (
        activeProjects.length === 0 ? (
          <div className="flex min-h-0 flex-1 items-center justify-center px-6">
            <EmptyState
              density="spacious"
              icon={<Workflow className="size-8" />}
              title={<Trans>Add a project to use GitHub Actions.</Trans>}
            />
          </div>
        ) : (
          <>
            <GitHubActionsMobileWorkflowList
              projects={activeProjects}
              selectedProjectId={selectedProject?.id ?? null}
              workflows={workflows}
              pinnedWorkflowIds={pinnedWorkflowIds}
              loading={loadingWorkflows}
              onSelectProject={openGitHubActions}
              onSelectWorkflow={selectWorkflowPage}
              onRunWorkflow={requestWorkflowDispatch}
              onTogglePin={toggleWorkflowPin}
            />
            {dispatchOpen && selectedProject && selectedWorkflow ? (
              <GitHubActionsDispatchPopover
                key={selectedWorkflow.id}
                definitionError={definitionError}
                workflow={selectedWorkflow}
                definition={selectedDefinition}
                projectId={selectedProject.id}
                isOpen
                isDefinitionLoading={loadingDefinition && !selectedDefinition?.dispatchable}
                isPending={dispatching}
                trigger={null}
                onOpenChange={setDispatchOpen}
                onRefChange={selectDefinitionRef}
                onRun={dispatchWorkflow}
              />
            ) : null}
          </>
        )
      ) : compactPage === "run" ? (
        displayedRun ? (
          <GitHubActionsRunDetail
            run={displayedRun}
            loading={loadingRun}
            isPending={pendingRunId === displayedRun.id}
            hasTopBanner={loadError !== null}
            onClose={compactBack}
            onRefresh={refreshRun}
            onRerun={(failedOnly) => void rerunWorkflow(displayedRun, failedOnly)}
            onCancel={() => void cancelWorkflow(displayedRun)}
            onDelete={() => setDeleteRun(displayedRun)}
          />
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center text-muted">
            <Workflow className="size-8" />
          </div>
        )
      ) : (
        content
      )}
    </div>
  );

  const compactTitle =
    compactPage === "runs"
      ? (selectedWorkflow?.name ?? t`GitHub Actions`)
      : compactPage === "run"
        ? displayedRun
          ? `#${displayedRun.number}`
          : t`Workflow run`
        : t`CI Actions: Workflows`;

  return (
    <>
      <PageLayout
        title={t`GitHub Actions`}
        compactTitle={compactTitle}
        compactBackLabel={compactPage === "workflows" ? t`Return to app` : t`Back`}
        onCompactBack={compactBack}
        mobileNavigation
        sidebarHeaderChildren={
          <div className="poracode-overlay-header__controls flex items-center">
            <Tooltip delay={150}>
              <Tooltip.Trigger>
                <Button
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  className="size-6 min-w-0 text-muted hover:text-foreground"
                  aria-label={t`Refresh workflows`}
                  isDisabled={loadingWorkflows}
                  onPress={refresh}
                >
                  <RefreshCw className={`size-3.5 ${loadingWorkflows ? "animate-spin" : ""}`} />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content placement="bottom">
                <Trans>Refresh workflows</Trans>
              </Tooltip.Content>
            </Tooltip>
          </div>
        }
        sidebar={sidebar}
        content={compactLayout ? mobileContent : content}
        rightPanel={
          !compactLayout && displayedRun ? (
            <GitHubActionsRunDetail
              run={displayedRun}
              loading={loadingRun}
              isPending={pendingRunId === displayedRun.id}
              onClose={() => selectRunPage(null)}
              onRefresh={refreshRun}
              onRerun={(failedOnly) => void rerunWorkflow(displayedRun, failedOnly)}
              onCancel={() => void cancelWorkflow(displayedRun)}
              onDelete={() => setDeleteRun(displayedRun)}
            />
          ) : null
        }
        rightPanelOpen={!compactLayout && selectedRun !== null}
        rightPanelPlacement="right"
        rightPanelResizeLabel={t`Resize run details`}
        onRequestClosePanels={() => selectRunPage(null)}
      />

      <ConfirmDialog
        isOpen={deleteRun !== null}
        title={t`Delete workflow run?`}
        body={
          <Trans>This permanently deletes run #{deleteRun?.number} and its logs from GitHub.</Trans>
        }
        confirmLabel={t`Delete run`}
        onClose={() => setDeleteRun(null)}
        onConfirm={() => void confirmDeleteRun()}
      />
    </>
  );
}
