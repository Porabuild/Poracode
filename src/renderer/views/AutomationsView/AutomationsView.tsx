import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button, TextField } from "@heroui/react";
import { Input } from "@/renderer/components/common/Input";
import { Trans, useLingui } from "@lingui/react/macro";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import type {
  ScheduledTask,
  ScheduledTaskRun,
  UpdateScheduleRunStatePayload,
} from "@/shared/contracts";
import { toErrorMessage } from "@/shared/errorMessage";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { isRemoteSession } from "@/renderer/bridge";
import { openThread } from "@/renderer/actions/threadActions";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { EmptyState as PanelEmptyState } from "@/renderer/components/common/EmptyState";
import {
  consumeTopMobileBackHandler,
  useMobileBackHandler,
} from "@/renderer/components/common/mobileSheetStack";
import { RemoteServerPicker } from "@/renderer/components/common/RemoteServerPicker";
import { sidebarRowClass } from "@/renderer/components/common/SidebarButton";
import { pushEscapeHandler } from "@/renderer/components/layout/overlayEscapeStack";
import { PageLayout } from "@/renderer/components/layout/PageLayout";
import {
  sidebarBodyScrollClass,
  sidebarControlStackClass,
} from "@/renderer/components/layout/sidebarChrome";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProjectIdsHiddenByWorkspace } from "@/renderer/state/workspaceSelectors";
import { AutomationsSidebar } from "./AutomationsSidebar";
import { AutomationDetail } from "./detail/AutomationDetail";
import { AutomationEditor } from "./editor/AutomationEditor";
import { PresetCards } from "./editor/PresetCards";
import { useAutomationHost } from "./hooks/useAutomationHost";
import { useAutomationMutations } from "./hooks/useAutomationMutations";
import { useAutomationPresets } from "./hooks/useAutomationPresets";
import { useAutomationSnapshot } from "./hooks/useAutomationSnapshot";
import { useScheduleRunDetails } from "./hooks/useScheduleRunDetails";
import { AutomationList } from "./list/AutomationList";
import { CompactToolbar } from "./list/CompactToolbar";
import { CreateMenu } from "./list/CreateMenu";
import { EmptyState } from "./list/EmptyState";
import { SectionTabs, type Section } from "./list/SectionTabs";
import {
  captureAutomationCreated,
  captureAutomationRunRequested,
} from "./model/automationAnalytics";
import { groupAutomations, isAutomationRunning } from "./model/automationGroups";
import { createAutomationWithAgent } from "./model/createWithAgent";
import {
  newScheduleDraft,
  scheduleDraftInput,
  scheduleDraftIsValid,
  scheduleDraftWithAction,
  taskScheduleDraft,
  type ScheduleDraft,
} from "./model/scheduleDraft";
import { ResultsFilterMenu, type ResultFilter } from "./results/ResultsFilterMenu";
import { ResultsList, withOpenRun } from "./results/ResultsList";
import { RunDetail } from "./results/RunDetail";

/** The draft being edited, and what it looked like when the form opened. */
interface Editing {
  draft: ScheduleDraft;
  initial: ScheduleDraft;
}

/**
 * With `onClose` this is the full-window overlay and draws its own page chrome.
 * Without it, it is the body of a phone page that already has a header.
 */
export function AutomationsView(props: {
  readonly onClose?: () => void;
  readonly remoteDesktopId?: string;
  readonly onRemoteDesktopChange?: (desktopId: string | null) => void;
}) {
  const { t } = useLingui();
  const compact = useCompactLayout();
  const host = useAutomationHost({ compact, remoteDesktopId: props.remoteDesktopId });
  const { agents } = host;
  const projects = useAppStore((state) => state.projects);
  const hiddenProjectIds = useProjectIdsHiddenByWorkspace();

  const [section, setSection] = useState<Section>("scheduled");
  const [query, setQuery] = useState("");
  const [resultFilter, setResultFilter] = useState<ResultFilter>("unread");
  const [resultQuery, setResultQuery] = useState("");
  const [resultSearch, setResultSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [openedRun, setOpenedRun] = useState<ScheduledTaskRun | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  /** The form open now, for a save that ends after the user has moved on. */
  const openForm = useRef<ScheduleDraft | null>(null);
  useEffect(() => {
    openForm.current = editing?.initial ?? null;
  }, [editing]);
  /** What to do once the user agrees to discard an edited form. */
  const [leaving, setLeaving] = useState<{ proceed: () => void } | null>(null);
  const [deleting, setDeleting] = useState<ScheduledTask | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    contentRef: scrollContentRef,
    maxFadePx: 10,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setResultSearch(resultQuery.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [resultQuery]);

  const snapshot = useAutomationSnapshot(
    host.scope,
    { filter: resultFilter, ...(resultSearch ? { search: resultSearch } : {}) },
    host.loadSnapshot,
    host.loadInbox,
    host.remoteKey,
  );
  const { schedules: tasks, runs, unreadCount, loading, loadError, refresh } = snapshot;
  const mutations = useAutomationMutations({
    machineId: host.machineId,
    hostKey: host.hostKey,
    setTasks: snapshot.setTasks,
    onError: setError,
  });
  const openRun = useScheduleRunDetails(
    host.scope,
    openedRun,
    runs.find((run) => run.id === openedRun?.id),
    host.loadRuns,
    host.remoteKey,
  );
  const presets = useAutomationPresets(agents[0], tasks);

  // Only projects the workspace hides are excluded, so automations without a
  // project, or whose project was deleted, stay visible.
  const workspaceTasks = tasks.filter(
    (task) => !task.projectId || !hiddenProjectIds.has(task.projectId),
  );
  const groups = groupAutomations(workspaceTasks, query);
  const selected =
    workspaceTasks.find((task) => task.id === selectedId) ??
    (compact ? undefined : groups[0]?.tasks[0]);
  // A shell command needs no agent.
  const canCreate = agents.length > 0 || host.supportsOptions;
  const initialLoading = loading && tasks.length === 0 && !loadError;

  function projectName(task: ScheduledTask): string {
    if (!task.projectId || task.projectId === HOME_PROJECT_ID) return t`Home`;
    return (
      projects.find((project) =>
        host.remoteKey
          ? project.remoteServerId === host.remoteKey && project.remoteId === task.projectId
          : project.id === task.projectId || project.remoteId === task.projectId,
      )?.name ?? t`Unavailable project`
    );
  }
  const automationName = (id: string) =>
    tasks.find((task) => task.id === id)?.name ?? t`Deleted automation`;

  /** Runs `proceed` now, or after the user agrees to drop an edited form. */
  function leaveEditor(proceed: () => void) {
    const dirty =
      editing !== null && JSON.stringify(editing.draft) !== JSON.stringify(editing.initial);
    if (dirty) {
      setLeaving({ proceed });
      return;
    }
    setEditing(null);
    proceed();
  }

  function edit(draft: ScheduleDraft, initial = draft) {
    leaveEditor(() => {
      setError("");
      setEditing({ draft, initial });
    });
  }
  const blankDraft = () => {
    const draft = newScheduleDraft(agents[0]);
    return agents.length === 0 && host.supportsOptions
      ? scheduleDraftWithAction(draft, "shell", undefined)
      : draft;
  };
  const startNew = () => edit(blankDraft());

  function select(id: string | null) {
    leaveEditor(() => {
      setSection("scheduled");
      setOpenedRun(null);
      setSelectedId(id);
    });
  }

  function switchMachine(id: string | null) {
    leaveEditor(() => {
      setOpenedRun(null);
      setSelectedId(null);
      setError("");
      snapshot.resetPages();
      host.selectMachine(id);
    });
  }

  function viewRun(run: ScheduledTaskRun) {
    leaveEditor(() => {
      setOpenedRun(run);
      if (run.result?.unread) void updateRun({ id: run.id, unread: false });
    });
  }

  async function updateRun(payload: UpdateScheduleRunStatePayload) {
    const updated = await mutations.updateRun(payload);
    if (!updated) return;
    const next = updated.value;
    if (!next) setError(t`The result is no longer available.`);
    else
      setOpenedRun((current) =>
        current?.id !== next.id ? current : payload.archived === undefined ? next : null,
      );
    await refresh().catch(() => undefined);
  }

  async function cancelRun(id: string) {
    const cancelled = await mutations.cancelRun(id);
    if (!cancelled) return;
    if (!cancelled.value) setError(t`The run could not be cancelled.`);
    await refresh().catch(() => undefined);
  }

  /** Uncover the app after sending the user to a conversation. */
  function leavePage() {
    props.onClose?.();
    if (compact) usePanelStore.getState().closeMobileUtilityPage();
  }

  function openRunThread(hostThreadId: string) {
    const threadId = host.resolveThreadId(hostThreadId);
    if (!useAppStore.getState().threads.some((thread) => thread.id === threadId)) {
      setError(t`That conversation is no longer available.`);
      return;
    }
    leavePage();
    openThread(threadId);
  }

  async function runNow(task: ScheduledTask) {
    if (await mutations.runNow(task.id)) captureAutomationRunRequested(task, agents);
  }

  async function save() {
    if (!editing || !scheduleDraftIsValid(editing.draft)) return;
    const { draft, initial } = editing;
    const input = scheduleDraftInput(draft);
    setSaving(true);
    const saved = draft.id
      ? await mutations.update(draft.id, input)
      : await mutations.create(input);
    setSaving(false);
    if (!saved) return;
    if (!draft.id) {
      const fromPreset = presets.some((preset) => preset.title === input.name);
      captureAutomationCreated(input, agents, fromPreset ? "preset" : "editor");
    }
    if (openForm.current !== initial) return;
    setEditing(null);
    setOpenedRun(null);
    setSection("scheduled");
    setSelectedId(saved.id);
  }

  function createWithAgent() {
    leaveEditor(() => {
      setError("");
      createAutomationWithAgent(host.remoteKey).then(leavePage, (failure: unknown) =>
        setError(toErrorMessage(failure)),
      );
    });
  }

  async function confirmDelete() {
    if (!deleting) return;
    const { id } = deleting;
    setDeleting(null);
    if (!(await mutations.remove(id))) return;
    setSelectedId((current) => (current === id ? null : current));
    await refresh().catch(() => undefined);
  }

  function goBack() {
    if (editing) leaveEditor(() => undefined);
    else if (openedRun) setOpenedRun(null);
    else setSelectedId(null);
  }
  const compactPane =
    compact && Boolean(editing || openedRun || (section === "scheduled" && selected));
  const { onClose } = props;
  const close = () => leaveEditor(() => onClose?.());
  const backOrClose = compactPane ? goBack : close;
  useMobileBackHandler(
    compact && (compactPane || onClose !== undefined),
    backOrClose,
    compactPane && onClose ? 2 : 1,
  );

  // Escape closes the overlay outright, so an open form has to catch it first.
  const escapeEditor = useEffectEvent(() => leaveEditor(() => undefined));
  const editorOpen = editing !== null;
  useEffect(() => {
    if (!onClose || !editorOpen) return;
    return pushEscapeHandler(() => escapeEditor());
  }, [onClose, editorOpen]);

  const errors = (
    <>
      {error ? (
        <p role="alert" className="text-sm whitespace-pre-wrap text-danger">
          {error}
        </p>
      ) : null}
      {loadError ? (
        <div role="alert" className="flex items-center gap-3 text-sm text-danger">
          <p className="flex-1 whitespace-pre-wrap">{loadError}</p>
          <Button variant="ghost" size="sm" onPress={() => void refresh().catch(() => undefined)}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
    </>
  );

  const toolbar =
    compact && props.remoteDesktopId && props.onRemoteDesktopChange ? (
      <CompactToolbar
        desktopId={props.remoteDesktopId}
        onDesktopChange={props.onRemoteDesktopChange}
        canCreate={canCreate}
        hasAgent={agents.length > 0}
        onCreate={startNew}
        onCreateWithAgent={createWithAgent}
      />
    ) : null;

  const listHeader = (
    <div className={compact ? "space-y-3" : sidebarControlStackClass}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionTabs
          value={section}
          unreadCount={unreadCount}
          onChange={(next) =>
            leaveEditor(() => {
              setOpenedRun(null);
              setSection(next);
            })
          }
        />
        {toolbar ? null : (
          <CreateMenu
            isDisabled={!canCreate}
            onCreate={startNew}
            onCreateWithAgent={createWithAgent}
          />
        )}
      </div>
      {!compact && host.hasPairedMachines ? (
        <RemoteServerPicker
          value={host.remoteKey ?? null}
          includeLocal={!isRemoteSession()}
          triggerClassName="flex w-full min-w-0"
          buttonClassName={`${sidebarRowClass({ size: "xs" })} h-8 justify-start [&>svg:last-child]:ml-auto`}
          onChange={switchMachine}
        />
      ) : null}
      {section === "scheduled" ? (
        tasks.length === 0 ? null : (
          <TextField
            aria-label={t`Search automations`}
            className="min-w-0 flex-1"
            value={query}
            onChange={setQuery}
          >
            <Input
              {...(compact ? {} : { className: "h-8 text-xs" })}
              placeholder={t`Search automations`}
            />
          </TextField>
        )
      ) : (
        <div className="flex items-center gap-1">
          <TextField
            aria-label={t`Search results`}
            className="min-w-0 flex-1"
            value={resultQuery}
            onChange={(value) => {
              setResultQuery(value);
              snapshot.resetPages();
            }}
          >
            <Input
              {...(compact ? {} : { className: "h-8 text-xs" })}
              placeholder={t`Search results`}
            />
          </TextField>
          <ResultsFilterMenu
            value={resultFilter}
            onChange={(filter) => {
              setResultFilter(filter);
              setOpenedRun(null);
              snapshot.resetPages();
            }}
          />
        </div>
      )}
    </div>
  );

  const list = (
    <div className={compact ? "space-y-3" : "flex h-full min-h-0 flex-col"}>
      {listHeader}
      <div
        {...(compact ? {} : { ref: setScrollContainer, style: scrollFadeStyle })}
        className={compact ? "" : `${sidebarBodyScrollClass()} pb-2`}
      >
        <div {...(compact ? {} : { ref: scrollContentRef })}>
          {section === "results" ? (
            <ResultsList
              runs={
                loading && runs.length === 0 && !loadError ? null : withOpenRun(runs, openRun.run)
              }
              filter={resultFilter}
              hasQuery={resultQuery.trim() !== ""}
              selectedId={openedRun?.id ?? null}
              automationName={automationName}
              hasMore={snapshot.hasMore}
              loadingMore={loading}
              onLoadMore={snapshot.loadMore}
              onOpen={viewRun}
            />
          ) : initialLoading ? (
            <div className="flex justify-center py-10 text-muted">
              <PixelLoader size="md" aria-label={t`Loading automations`} />
            </div>
          ) : tasks.length > 0 ? (
            <AutomationList
              groups={groups}
              selectedId={editing && !editing.draft.id ? null : (selected?.id ?? null)}
              hiddenByWorkspaceCount={tasks.length - workspaceTasks.length}
              projectName={projectName}
              onSelect={select}
            />
          ) : null}
        </div>
      </div>
    </div>
  );

  const emptyState = initialLoading ? null : (
    <EmptyState hasAgent={agents.length > 0}>
      <PresetCards
        presets={presets}
        isDisabled={agents.length === 0}
        onSelect={(draft) => edit(draft, newScheduleDraft(agents[0]))}
      />
    </EmptyState>
  );

  const pane = editing ? (
    <AutomationEditor
      {...(host.remoteKey ? { remoteMachineId: host.remoteKey } : {})}
      presets={presets}
      agents={agents}
      supportsOptions={host.supportsOptions}
      busy={saving}
      draft={editing.draft}
      onChange={(draft) => setEditing({ ...editing, draft })}
      onClose={() => leaveEditor(() => undefined)}
      onSave={() => void save()}
    />
  ) : openRun.run ? (
    <RunDetail
      key={openRun.run.id}
      run={openRun.run}
      loadError={openRun.loadError}
      automationName={automationName(openRun.run.scheduleId)}
      resolveThreadId={host.resolveThreadId}
      canRunAgain={tasks.some(
        (task) => task.id === openRun.run?.scheduleId && !isAutomationRunning(task),
      )}
      onBack={!compact && section === "scheduled" ? () => setOpenedRun(null) : undefined}
      onOpenThread={openRunThread}
      onRunAgain={(id) => {
        const task = tasks.find((candidate) => candidate.id === id);
        if (task) void runNow(task);
      }}
      onUpdate={updateRun}
      onCancel={cancelRun}
    />
  ) : section === "results" ? (
    compact ? null : (
      <PanelEmptyState density="spacious">
        <Trans>Select a result to read it.</Trans>
      </PanelEmptyState>
    )
  ) : selected ? (
    <AutomationDetail
      key={selected.id}
      task={selected}
      host={host}
      agent={agents.find((agent) => agent.kind === selected.agentKind)}
      projectName={projectName(selected)}
      onRunNow={(task) => void runNow(task)}
      onToggleEnabled={mutations.toggleEnabled}
      onEdit={(task) => edit(taskScheduleDraft(task))}
      onDelete={setDeleting}
      onOpenRun={viewRun}
    />
  ) : workspaceTasks.length === 0 ? (
    emptyState
  ) : null;

  const compactBody = (
    <div className="space-y-4">
      {errors}
      {compactPane ? (
        pane
      ) : (
        <>
          {list}
          {pane}
        </>
      )}
      {compactPane ? null : toolbar}
    </div>
  );

  return (
    <>
      {onClose ? (
        <PageLayout
          title={t`Automations`}
          compactTitle={t`Automations`}
          compactBackLabel={compactPane ? t`Back` : t`Return to app`}
          onCompactBack={() => {
            if (!consumeTopMobileBackHandler()) backOrClose();
          }}
          mobileNavigation
          sidebar={
            compact ? null : (
              <AutomationsSidebar
                tasks={groups.flatMap((group) => group.tasks)}
                selectedId={section === "scheduled" ? (selected?.id ?? null) : null}
                onSelect={select}
                onClose={close}
              >
                {list}
              </AutomationsSidebar>
            )
          }
          content={
            compact ? (
              <div className="m-utility-page h-full overflow-y-auto">{compactBody}</div>
            ) : (
              <main className="h-full overflow-y-auto [scrollbar-gutter:stable]">
                <div className="mx-auto max-w-6xl space-y-4 px-6 pb-8 pt-3">
                  {errors}
                  {pane}
                </div>
              </main>
            )
          }
        />
      ) : (
        compactBody
      )}

      <ConfirmDialog
        isOpen={leaving !== null}
        title={t`Discard changes?`}
        body={<Trans>Your edits to this automation have not been saved.</Trans>}
        confirmLabel={t`Discard`}
        onClose={() => setLeaving(null)}
        onConfirm={() => {
          const proceed = leaving?.proceed;
          setLeaving(null);
          setEditing(null);
          proceed?.();
        }}
      />
      <ConfirmDialog
        isOpen={deleting !== null}
        title={t`Delete automation?`}
        body={<Trans>This removes the automation and all its saved run results.</Trans>}
        confirmLabel={t`Delete`}
        onClose={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
      />
    </>
  );
}
