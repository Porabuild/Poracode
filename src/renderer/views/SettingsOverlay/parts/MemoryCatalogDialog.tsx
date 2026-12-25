import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Brain, Folder, Globe, Plus, Search, X } from "lucide-react";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { isRemoteSession } from "@/renderer/bridge";
import { Button, Select, type SelectOption } from "@/renderer/components/common";
import { iconButtonClass } from "@/renderer/components/common/IconButton";
import { BottomSheet } from "@/renderer/components/common/BottomSheet";
import { Input } from "@/renderer/components/common/Input";
import { MobileMachineToolbar } from "@/renderer/components/common/MobileMachineToolbar";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import { useAppStore } from "@/renderer/state/appStore";
import { runMemoryCatalogCommand } from "@/renderer/state/memoryCatalog";
import { syncMemoryAcrossEnvironments } from "@/renderer/state/memorySync";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import type { Project } from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import type { MemoryCategory, MemoryEntry, MemoryScope } from "@/shared/memory";
import { MemoryCatalogRow } from "./MemoryCatalogRow";
import {
  GLOBAL_MEMORY_SCOPE,
  MemoryEditorDialog,
  type MemoryEditorSubmitPayload,
  type MemoryScopeProjectOption,
} from "./MemoryEditorDialog";

const ALL_MEMORY_SCOPE_FILTER = "__all__";
const OTHER_PROJECT_SCOPE_FILTER = "__project_other__";
const CATALOG_PAGE_SIZE = 100;

function entryScopeFilterKey(entry: MemoryEntry): string {
  if (entry.scope === "global") return GLOBAL_MEMORY_SCOPE;
  if (entry.projectId) return `project:${entry.projectId}`;
  if (entry.repoKey) return `repo:${entry.repoKey}`;
  return OTHER_PROJECT_SCOPE_FILTER;
}

function projectIdFromScopeFilter(scopeFilter: string): string | undefined {
  return scopeFilter.startsWith("project:") ? scopeFilter.slice("project:".length) : undefined;
}

function readCatalog(connectionKey: string | undefined, projectId: string | undefined) {
  return runMemoryCatalogCommand(connectionKey, {
    action: "list",
    ...(projectId ? { projectId } : {}),
  });
}

function formatRepoKeyLabel(repoKey: string): string {
  const trimmed = repoKey.trim().replace(/^\/+|\/+$/g, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length >= 3 && parts[0]?.includes(".")) {
    return parts.slice(1).join("/");
  }
  return trimmed;
}

function resolveHostProjects(
  appProjects: readonly Project[],
  remoteRuntimeProjects: readonly Project[] | undefined,
  connectionKey: string | undefined,
  remoteSession: boolean,
): {
  options: MemoryScopeProjectOption[];
  namesById: Map<string, string>;
} {
  const options: MemoryScopeProjectOption[] = [];
  const namesById = new Map<string, string>();

  function add(id: string, name: string) {
    if (!id || namesById.has(id)) return;
    namesById.set(id, name);
    options.push({ id, name });
  }

  if (connectionKey === undefined) {
    for (const project of appProjects) {
      if (isHomeProject(project) || project.remoteServerId) continue;
      add(project.id, project.name);
    }
    return { options, namesById };
  }

  for (const project of appProjects) {
    if (isHomeProject(project)) continue;
    if (project.remoteServerId === connectionKey && project.remoteId) {
      add(project.remoteId, project.name);
    } else if (!project.remoteServerId && remoteSession) {
      add(project.id, project.name);
    }
  }

  if (remoteRuntimeProjects) {
    for (const project of remoteRuntimeProjects) {
      if (isHomeProject(project)) continue;
      add(project.id, project.name);
    }
  }

  return { options, namesById };
}

function resolveEntryProjectLabel(
  entry: MemoryEntry,
  projectNamesById: ReadonlyMap<string, string>,
): string | undefined {
  if (entry.scope !== "project") return undefined;
  if (entry.projectId) {
    const matched = projectNamesById.get(entry.projectId);
    if (matched) return matched;
  }
  if (entry.repoKey) {
    const label = formatRepoKeyLabel(entry.repoKey);
    if (label) return label;
  }
  return undefined;
}

function resolveCategoryForSave(
  existing: MemoryEntry | undefined,
  nextScope: MemoryScope,
): MemoryCategory {
  if (!existing) {
    return nextScope === "project" ? "project" : "user";
  }
  if (nextScope === "global" && existing.category === "project") {
    return "user";
  }
  if (nextScope === "project" && existing.category === "user" && existing.scope === "global") {
    return "project";
  }
  return existing.category;
}

type EditorState = { kind: "add" } | { kind: "edit"; entry: MemoryEntry };
type EditorReturnFocus = { kind: "add" } | { kind: "edit"; id: string };

export function MemoryCatalogDialog(props: {
  connectionKey: string | undefined;
  projectId?: string;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const compact = useCompactLayout();
  const appProjects = useAppStore((state) => state.projects);
  const remoteRuntimeProjects = useRemoteServersStore((state) =>
    props.connectionKey ? state.runtime[props.connectionKey]?.projects : undefined,
  );
  const remoteSession = isRemoteSession();
  const { options: hostProjects, namesById: projectNamesById } = useMemo(
    () =>
      resolveHostProjects(appProjects, remoteRuntimeProjects, props.connectionKey, remoteSession),
    [appProjects, remoteRuntimeProjects, props.connectionKey, remoteSession],
  );
  const editorProjects = props.projectId
    ? hostProjects.filter((project) => project.id === props.projectId)
    : hostProjects;

  const [entries, setEntries] = useState<MemoryEntry[] | undefined>();
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState(ALL_MEMORY_SCOPE_FILTER);
  const [pageState, setPageState] = useState({ key: "", limit: CATALOG_PAGE_SIZE });
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [editorState, setEditorState] = useState<EditorState | null>(null);
  const [returnFocus, setReturnFocus] = useState<EditorReturnFocus | null>(null);
  const [savingEditor, setSavingEditor] = useState(false);
  const [editorError, setEditorError] = useState(false);
  const [error, setError] = useState(false);

  const addButtonRef = useRef<HTMLButtonElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusRevealedIndexRef = useRef<number | null>(null);

  const scopeFilterOptions: SelectOption[] = (() => {
    const options: SelectOption[] = [
      { id: ALL_MEMORY_SCOPE_FILTER, label: t`All` },
      {
        id: GLOBAL_MEMORY_SCOPE,
        label: t`Global`,
        icon: <Globe className="size-3.5 shrink-0 text-muted" aria-hidden="true" />,
      },
    ];
    const seen = new Set<string>([ALL_MEMORY_SCOPE_FILTER, GLOBAL_MEMORY_SCOPE]);

    function addProjectOption(id: string, label: string) {
      if (seen.has(id)) return;
      seen.add(id);
      options.push({
        id,
        label,
        icon: <Folder className="size-3.5 shrink-0 text-muted" aria-hidden="true" />,
      });
    }

    if (props.projectId) {
      addProjectOption(
        `project:${props.projectId}`,
        projectNamesById.get(props.projectId) ?? t`Project`,
      );
    } else {
      for (const project of hostProjects) {
        addProjectOption(`project:${project.id}`, project.name);
      }
    }

    if (entries) {
      for (const entry of entries) {
        if (entry.scope !== "project") continue;
        addProjectOption(
          entryScopeFilterKey(entry),
          resolveEntryProjectLabel(entry, projectNamesById) ?? t`Project`,
        );
      }
    }

    return options;
  })();

  const showScopeFilter = scopeFilterOptions.length > 2;
  const activeScopeFilter = scopeFilterOptions.some((option) => option.id === scopeFilter)
    ? scopeFilter
    : ALL_MEMORY_SCOPE_FILTER;
  const searchTerm = query.trim().toLowerCase();
  const isFiltered = searchTerm.length > 0 || activeScopeFilter !== ALL_MEMORY_SCOPE_FILTER;
  const filterKey = `${props.connectionKey ?? ""}\0${props.projectId ?? ""}\0${activeScopeFilter}\0${searchTerm}`;
  const visibleLimit = pageState.key === filterKey ? pageState.limit : CATALOG_PAGE_SIZE;

  const visibleEntries = entries?.filter((entry) => {
    if (
      activeScopeFilter !== ALL_MEMORY_SCOPE_FILTER &&
      entryScopeFilterKey(entry) !== activeScopeFilter
    ) {
      return false;
    }
    if (!searchTerm) return true;
    const projectLabel = resolveEntryProjectLabel(entry, projectNamesById) ?? "";
    return `${entry.summary}\n${entry.body}\n${projectLabel}`.toLowerCase().includes(searchTerm);
  });

  useEffect(() => {
    let active = true;
    void readCatalog(props.connectionKey, props.projectId).then(
      (next) => {
        if (active) setEntries(next as MemoryEntry[]);
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [props.connectionKey, props.projectId]);

  useEffect(() => {
    if (editorState !== null || !returnFocus) return;
    if (returnFocus.kind === "edit") {
      editButtonRef.current?.focus();
    } else {
      addButtonRef.current?.focus();
    }
  }, [editorState, returnFocus]);

  useEffect(() => {
    if (compact && mobileSearchOpen) searchInputRef.current?.focus();
  }, [compact, mobileSearchOpen]);

  useEffect(() => {
    const revealIndex = focusRevealedIndexRef.current;
    if (revealIndex === null || visibleLimit <= revealIndex) return;
    focusRevealedIndexRef.current = null;
    const item = listRef.current?.children[revealIndex];
    const focusable = item?.querySelector<HTMLElement>("button, [tabindex]");
    focusable?.focus();
  }, [visibleLimit]);

  async function refreshCatalog() {
    const [next] = await Promise.all([
      readCatalog(props.connectionKey, props.projectId),
      props.onChanged(),
    ]);
    setEntries(next as MemoryEntry[]);
  }

  async function refreshAfterChange() {
    await refreshCatalog();
    if (props.connectionKey !== undefined) return;
    void syncMemoryAcrossEnvironments()
      .then((result) => (result.changed ? refreshCatalog() : undefined))
      .catch(() => setError(true));
  }

  function openAddModal() {
    setEditorError(false);
    setReturnFocus({ kind: "add" });
    setEditorState({ kind: "add" });
  }

  function openEditModal(entry: MemoryEntry) {
    setEditorError(false);
    setReturnFocus({ kind: "edit", id: entry.id });
    setEditorState({ kind: "edit", entry });
  }

  function closeEditorModal() {
    setEditorError(false);
    setEditorState(null);
  }

  function handleEditorSubmit(payload: MemoryEditorSubmitPayload) {
    if (!editorState || savingEditor) return;
    setSavingEditor(true);
    setEditorError(false);
    setError(false);

    const isEdit = editorState.kind === "edit";
    const existing = isEdit ? editorState.entry : undefined;
    const category = resolveCategoryForSave(existing, payload.scope);

    void runMemoryCatalogCommand(props.connectionKey, {
      action: "save",
      entry: existing
        ? {
            id: existing.id,
            scope: payload.scope,
            projectId: payload.scope === "project" ? payload.projectId : null,
            category,
            summary: payload.summary,
            body: existing.body === existing.summary ? payload.summary : existing.body,
            polarity: existing.polarity,
            pinned: payload.pinned,
            quote: existing.quote,
          }
        : {
            scope: payload.scope,
            ...(payload.scope === "project" && payload.projectId
              ? { projectId: payload.projectId }
              : {}),
            category,
            summary: payload.summary,
            body: payload.summary,
            polarity: "positive",
            pinned: payload.pinned,
          },
    })
      .then(() => {
        if (!isEdit) {
          setQuery("");
          const createdScopeKey =
            payload.scope === "global"
              ? GLOBAL_MEMORY_SCOPE
              : payload.projectId
                ? `project:${payload.projectId}`
                : OTHER_PROJECT_SCOPE_FILTER;
          if (
            activeScopeFilter !== ALL_MEMORY_SCOPE_FILTER &&
            activeScopeFilter !== createdScopeKey
          ) {
            setScopeFilter(ALL_MEMORY_SCOPE_FILTER);
          }
        }
        setEditorState(null);
        return refreshAfterChange();
      })
      .catch(() => setEditorError(true))
      .finally(() => setSavingEditor(false));
  }

  function togglePin(entry: MemoryEntry) {
    setError(false);
    void runMemoryCatalogCommand(props.connectionKey, {
      action: "save",
      entry: {
        id: entry.id,
        scope: entry.scope,
        projectId: entry.projectId,
        category: entry.category,
        summary: entry.summary,
        body: entry.body,
        polarity: entry.polarity,
        pinned: !entry.pinned,
        quote: entry.quote,
      },
    })
      .then(refreshAfterChange)
      .catch(() => setError(true));
  }

  const searchInput = (
    <div className="relative min-w-0 flex-1">
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted"
        aria-hidden="true"
      />
      <Input
        ref={searchInputRef}
        aria-label={t`Search memories`}
        type="search"
        size="sm"
        className="w-full pl-8 pr-8 [&::-webkit-search-cancel-button]:hidden"
        placeholder={t`Search memories`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (compact && event.key === "Enter") setMobileSearchOpen(false);
        }}
      />
      {query.length > 0 ? (
        <button
          type="button"
          aria-label={t`Clear search`}
          onClick={() => {
            setQuery("");
            searchInputRef.current?.focus();
          }}
          className={`absolute right-1.5 top-1/2 -translate-y-1/2 ${iconButtonClass({ iconSize: "xs" })}`}
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );

  const listContent =
    entries === undefined ? (
      error ? null : (
        <p className="px-2.5 py-4 text-sm text-muted" role="status">
          <Trans>Loading…</Trans>
        </p>
      )
    ) : entries.length === 0 ? (
      <div className="flex min-h-full flex-col items-center justify-center gap-3 px-4 py-12 text-center">
        <div className="flex size-10 items-center justify-center rounded-full bg-foreground/[0.06] text-muted">
          <Brain className="size-5" aria-hidden="true" />
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">
            <Trans>No memories yet.</Trans>
          </p>
          <p className="max-w-xs text-xs text-muted">
            <Trans>
              Save preferences, workflows, or project conventions to share across threads.
            </Trans>
          </p>
        </div>
        <Button size="sm" variant="tertiary" onPress={openAddModal}>
          <Plus className="size-3.5" aria-hidden="true" />
          <Trans>Add a memory</Trans>
        </Button>
      </div>
    ) : visibleEntries?.length === 0 ? (
      <div
        className="flex min-h-full flex-col items-center justify-center gap-3 px-4 py-12 text-center"
        role="status"
      >
        <div className="flex size-10 items-center justify-center rounded-full bg-foreground/[0.06] text-muted">
          <Search className="size-5" aria-hidden="true" />
        </div>
        <p className="text-sm font-medium text-foreground">
          <Trans>No results</Trans>
        </p>
        <Button
          size="sm"
          variant="tertiary"
          onPress={() => {
            setQuery("");
            setScopeFilter(ALL_MEMORY_SCOPE_FILTER);
          }}
        >
          {activeScopeFilter !== ALL_MEMORY_SCOPE_FILTER ? (
            <Trans>Clear filters</Trans>
          ) : (
            <Trans>Clear search</Trans>
          )}
        </Button>
      </div>
    ) : (
      <div className="space-y-3 pb-1">
        <ul ref={listRef} className="space-y-2">
          {visibleEntries?.slice(0, visibleLimit).map((entry) => (
            <MemoryCatalogRow
              key={entry.id}
              entry={entry}
              projectLabel={resolveEntryProjectLabel(entry, projectNamesById)}
              compact={compact}
              editButtonRef={
                returnFocus?.kind === "edit" && returnFocus.id === entry.id
                  ? editButtonRef
                  : undefined
              }
              onPin={() => togglePin(entry)}
              onEdit={() => openEditModal(entry)}
              onDelete={() => {
                setError(false);
                void runMemoryCatalogCommand(props.connectionKey, {
                  action: "delete",
                  id: entry.id,
                  ...(props.projectId ? { projectId: props.projectId } : {}),
                })
                  .then(refreshAfterChange)
                  .catch(() => setError(true));
              }}
            />
          ))}
        </ul>
        {visibleEntries && visibleEntries.length > visibleLimit ? (
          <div className="flex justify-center pt-1">
            <Button
              size="sm"
              variant="tertiary"
              onPress={() => {
                const nextLimit = visibleLimit + CATALOG_PAGE_SIZE;
                if (nextLimit >= visibleEntries.length) {
                  focusRevealedIndexRef.current = visibleLimit;
                }
                setPageState({ key: filterKey, limit: nextLimit });
              }}
            >
              <Trans>Show more</Trans>
            </Button>
          </div>
        ) : null}
      </div>
    );

  const defaultAddProjectId = props.projectId ?? projectIdFromScopeFilter(activeScopeFilter);
  const unresolvedEditLabel =
    editorState?.kind === "edit"
      ? resolveEntryProjectLabel(editorState.entry, projectNamesById)
      : defaultAddProjectId
        ? projectNamesById.get(defaultAddProjectId)
        : undefined;

  return (
    <>
      <Modal.Backdrop
        isOpen
        isKeyboardDismissDisabled={editorState !== null}
        onOpenChange={(open) => {
          if (!open && editorState === null) props.onClose();
        }}
      >
        <Modal.Container placement="center" scroll="inside" size="lg">
          <Modal.Dialog className="sm:h-[min(44rem,80vh)] sm:max-w-[880px]">
            <Modal.CloseTrigger />
            <Modal.Header>
              <div className="flex items-center gap-2">
                <Modal.Heading>
                  <Trans>Memories</Trans>
                </Modal.Heading>
                {entries !== undefined ? (
                  <span
                    data-testid="memory-count"
                    className="rounded-full bg-foreground/10 px-2 py-0.5 text-xs font-normal tabular-nums text-muted"
                  >
                    {isFiltered && visibleEntries
                      ? `${visibleEntries.length} / ${entries.length}`
                      : entries.length}
                  </span>
                ) : null}
              </div>
            </Modal.Header>
            <Modal.Body
              className={
                compact
                  ? "space-y-3 p-1 pb-[var(--m-floating-dock-clearance)]"
                  : "flex min-h-0 flex-1 flex-col gap-3 !overflow-hidden p-1"
              }
            >
              {error && (
                <p className="shrink-0 text-xs text-danger" role="alert">
                  <Trans>Couldn't load memory.</Trans>
                </p>
              )}
              {!compact ? (
                <div className="flex shrink-0 items-center gap-2">
                  {searchInput}
                  {showScopeFilter ? (
                    <Select
                      aria-label={t`Filter by scope`}
                      className="w-44 shrink-0 [&_button]:h-9 [&_button]:min-h-0 [&_button]:items-center [&_button]:py-0 md:[&_button]:h-8"
                      options={scopeFilterOptions}
                      value={activeScopeFilter}
                      onChange={setScopeFilter}
                    />
                  ) : null}
                  <Button
                    ref={addButtonRef}
                    size="sm"
                    variant="tertiary"
                    className="shrink-0"
                    onPress={openAddModal}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    <Trans>Add</Trans>
                  </Button>
                </div>
              ) : showScopeFilter || searchTerm ? (
                <div className="flex flex-col gap-2">
                  {showScopeFilter ? (
                    <Select
                      aria-label={t`Filter by scope`}
                      fullWidth
                      options={scopeFilterOptions}
                      value={activeScopeFilter}
                      onChange={setScopeFilter}
                    />
                  ) : null}
                  {searchTerm ? (
                    <div className="content-surface-row flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-muted">
                      <span className="min-w-0 truncate">
                        <Trans>Search: {query.trim()}</Trans>
                      </span>
                      <button
                        type="button"
                        aria-label={t`Clear search`}
                        onClick={() => setQuery("")}
                        className={iconButtonClass({ iconSize: "xs" })}
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {compact ? (
                listContent
              ) : (
                <div className="scrollbar -mx-2 min-h-0 flex-1 overflow-y-auto px-2">
                  {listContent}
                </div>
              )}
            </Modal.Body>
            {compact && (
              <MobileMachineToolbar
                leading={
                  <MobileCircleButton
                    aria-label={t`Search memories`}
                    aria-haspopup="dialog"
                    aria-expanded={mobileSearchOpen}
                    onPress={() => setMobileSearchOpen(true)}
                  >
                    <Search className="size-5" />
                  </MobileCircleButton>
                }
                trailing={
                  <MobileCircleButton
                    ref={addButtonRef}
                    aria-label={t`Add a memory`}
                    aria-haspopup="dialog"
                    aria-expanded={editorState?.kind === "add"}
                    onPress={openAddModal}
                  >
                    <Plus className="size-5" />
                  </MobileCircleButton>
                }
              />
            )}
            {compact && mobileSearchOpen && (
              <BottomSheet label={t`Search memories`} onClose={() => setMobileSearchOpen(false)}>
                <div className="px-1 pb-2 pt-1">{searchInput}</div>
              </BottomSheet>
            )}
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
      {editorState && (
        <MemoryEditorDialog
          key={editorState.kind === "edit" ? editorState.entry.id : "add"}
          mode={editorState.kind}
          {...(editorState.kind === "edit" ? { entry: editorState.entry } : {})}
          {...(defaultAddProjectId ? { defaultProjectId: defaultAddProjectId } : {})}
          {...(unresolvedEditLabel ? { unresolvedProjectLabel: unresolvedEditLabel } : {})}
          projects={editorProjects}
          saving={savingEditor}
          error={editorError}
          onSubmit={handleEditorSubmit}
          onClose={closeEditorModal}
        />
      )}
    </>
  );
}
