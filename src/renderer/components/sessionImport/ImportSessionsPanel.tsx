import { useEffect, useRef, useState } from "react";
import { Checkbox, Tooltip, toast } from "@heroui/react";
import { plural } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  Download,
  EyeOff,
  FolderInput,
  History,
  RefreshCw,
  Search,
  SearchX,
  X,
} from "lucide-react";
import type {
  ImportSessionFacets,
  ImportableSession,
  ListImportableSessionsResult,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { isHomeProject } from "@/shared/homeScope";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { openThread } from "@/renderer/actions/threadActions";
import { Button, Input, PixelLoader, Select } from "@/renderer/components/common";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { iconButtonClass } from "@/renderer/components/common/IconButton";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSettingsHostServer } from "@/renderer/state/settingsHostStore";
import {
  ALL,
  applyImportFilters,
  computeImportFacets,
  EMPTY_FILTERS,
  folderBasename,
  hasActiveImportFilters,
  isUnfilteredImport,
  reconcileFilters,
  type ImportFilters,
} from "./importFilters";
import { findImportedThreadId, hostThreads, importSessions } from "./importSessionsActions";
import { getCachedSessionImportListing, setCachedSessionImportListing } from "./sessionImportCache";
import { SessionImportRow } from "./SessionImportRow";

const SEARCH_DEBOUNCE_MS = 250;
const LOADER_DELAY_MS = 150;
const EMPTY_FACETS: ImportSessionFacets = { agentKinds: [], folders: [] };

interface ListingState {
  sessions: ImportableSession[];
  facets: ImportSessionFacets;
  truncated: boolean;
  /** True when `sessions` holds every session on the host (`!truncated` unfiltered). */
  isComplete: boolean;
  hasLoaded: boolean;
}

/** An older host refuses the listing before any effect; it simply cannot import yet. */
function isUnsupportedOnHost(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "git_procedure_not_allowed"
  );
}

/** Delays showing a loading indicator so fast scans never flash a spinner. */
function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [visible, setVisible] = useState(false);
  if (!active && visible) setVisible(false);
  useEffect(() => {
    if (!active) return;
    const handle = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(handle);
  }, [active, delayMs]);
  return active && visible;
}

/** Lists CLI conversations found on disk and turns the chosen ones into threads. */
export function ImportSessionsPanel(props: { connectionKey?: string } = {}) {
  // Sessions are listed from, and imported into, the addressed host: an explicit
  // paired connectionKey on desktop, a browser client's bound host, else the
  // desktop's managed host (no key). Only that host's projects and threads apply.
  const settingsHost = useSettingsHostServer();
  const remoteSession = isRemoteSession();
  const hostKey =
    props.connectionKey ??
    (remoteSession && settingsHost ? remoteConnectionKey(settingsHost) : undefined);
  // Skip the SWR cache if a remote client has not resolved its host identity yet
  // so separate paired hosts never share a fallback key.
  const cacheKey = remoteSession && !hostKey ? undefined : (hostKey ?? "");

  return (
    <ImportSessionsPanelBody
      key={cacheKey ?? "__unresolved__"}
      {...(props.connectionKey ? { connectionKey: props.connectionKey } : {})}
      {...(hostKey !== undefined ? { hostKey } : {})}
      {...(cacheKey !== undefined ? { cacheKey } : {})}
    />
  );
}

function ImportSessionsPanelBody(props: {
  connectionKey?: string;
  hostKey?: string;
  cacheKey?: string;
}) {
  const { connectionKey, hostKey, cacheKey } = props;
  const { t } = useLingui();
  const allProjects = useAppStore((state) => state.projects);
  const allThreads = useAppStore((state) => state.threads);
  const projects = allProjects.filter(
    (project) => project.remoteServerId === hostKey && !isHomeProject(project),
  );
  const threads = hostThreads(allThreads, hostKey);
  const { windows: agentStatuses } = useHostAgentStatusPools(connectionKey);

  const [listing, setListing] = useState<ListingState>(() => {
    const cached = cacheKey !== undefined ? getCachedSessionImportListing(cacheKey) : undefined;
    if (!cached) {
      return {
        sessions: [],
        facets: EMPTY_FACETS,
        truncated: false,
        isComplete: false,
        hasLoaded: false,
      };
    }
    return {
      sessions: cached.sessions,
      facets: cached.facets,
      truncated: cached.truncated,
      isComplete: !cached.truncated,
      hasLoaded: true,
    };
  });
  const hasLoadedRef = useRef(listing.hasLoaded);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [filters, setFilters] = useState<ImportFilters>(EMPTY_FILTERS);
  const [hideImported, setHideImported] = useState(false);
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [refreshToken, setRefreshToken] = useState(() => (listing.hasLoaded ? 1 : 0));
  const [completedRefreshToken, setCompletedRefreshToken] = useState(0);
  const [settledScanKey, setSettledScanKey] = useState<string | undefined>(undefined);
  const [loadErrorState, setLoadErrorState] = useState<
    { scanKey: string; message: string } | undefined
  >(undefined);
  const [busy, setBusy] = useState(false);
  const [hostUnsupported, setHostUnsupported] = useState(false);
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");

  // Ensure a valid fallback project stays selected as the host's project list updates.
  const effectiveProjectId = projects.some((project) => project.id === projectId)
    ? projectId
    : (projects[0]?.id ?? "");

  const refreshPending = refreshToken !== completedRefreshToken;
  const canFilterLocally = listing.isComplete && !refreshPending;

  useEffect(() => {
    if (canFilterLocally) return;
    const handle = setTimeout(() => setDebouncedQuery(filters.query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [filters.query, canFilterLocally]);

  const effectiveQuery = canFilterLocally ? filters.query : debouncedQuery;

  // Only ask the host for a filtered scan when the unfiltered set was truncated
  // (or not yet known); complete hosts filter locally in 0ms and refresh unfiltered.
  const needsHostFilter = !listing.isComplete;
  const requestedAgentKind = needsHostFilter ? filters.agentKind : ALL;
  const requestedFolder = needsHostFilter ? filters.folder : ALL;
  const requestedQuery = needsHostFilter ? effectiveQuery : "";
  const shouldScanHost = needsHostFilter || refreshPending;
  const scanKey = JSON.stringify([
    hostKey ?? "",
    requestedAgentKind,
    requestedFolder,
    requestedQuery,
    refreshToken,
  ]);

  useEffect(() => {
    if (!shouldScanHost) return;

    let cancelled = false;
    const payload = {
      ...(requestedAgentKind === ALL ? {} : { agentKind: requestedAgentKind }),
      ...(requestedFolder === ALL ? {} : { cwd: requestedFolder }),
      ...(requestedQuery.trim() ? { query: requestedQuery } : {}),
    };
    const request: Promise<ListImportableSessionsResult> = connectionKey
      ? useRemoteServersStore
          .getState()
          .withClient(
            connectionKey,
            (client) =>
              client.callRemoteProcedure(
                "listImportableSessions",
                payload,
              ) as Promise<ListImportableSessionsResult>,
          )
      : readBridge().listImportableSessions(payload);

    void request
      .then((result) => {
        if (cancelled || result.superseded) return;
        const unfilteredRequest =
          requestedAgentKind === ALL && requestedFolder === ALL && requestedQuery.trim() === "";
        const isComplete = unfilteredRequest && !result.truncated;
        setListing({
          sessions: result.sessions,
          facets: result.facets,
          truncated: result.truncated,
          isComplete,
          hasLoaded: true,
        });
        setHostUnsupported(false);
        setLoadErrorState(undefined);
        if (unfilteredRequest && cacheKey !== undefined) {
          setCachedSessionImportListing(cacheKey, {
            sessions: result.sessions,
            facets: result.facets,
            truncated: result.truncated,
          });
        }
        setFilters((current) => {
          if (isComplete) {
            const agentKind = result.facets.agentKinds.includes(current.agentKind)
              ? current.agentKind
              : ALL;
            const folderFacets = computeImportFacets(result.sessions, { agentKind, folder: ALL });
            return reconcileFilters({ ...current, agentKind }, folderFacets);
          }
          return reconcileFilters(current, result.facets);
        });
        setSelected((current) => {
          const ids = new Set(result.sessions.map((session) => session.id));
          return new Set([...current].filter((id) => ids.has(id)));
        });
        hasLoadedRef.current = true;
        setCompletedRefreshToken(refreshToken);
        setSettledScanKey(scanKey);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (isUnsupportedOnHost(error)) {
          setHostUnsupported(true);
        } else {
          const message = friendlyError(error);
          setLoadErrorState({ scanKey, message });
          if (hasLoadedRef.current) toast.danger(message);
        }
        hasLoadedRef.current = true;
        setListing((current) => (current.hasLoaded ? current : { ...current, hasLoaded: true }));
        setCompletedRefreshToken(refreshToken);
        setSettledScanKey(scanKey);
      });
    return () => {
      cancelled = true;
    };
  }, [
    cacheKey,
    connectionKey,
    requestedAgentKind,
    requestedFolder,
    requestedQuery,
    refreshToken,
    scanKey,
    shouldScanHost,
  ]);

  const scanning = shouldScanHost && settledScanKey !== scanKey;
  const rescanning = scanning || (needsHostFilter && filters.query !== effectiveQuery);
  const loadError = loadErrorState?.scanKey === scanKey ? loadErrorState.message : undefined;
  const showInitialLoader = useDelayedFlag(!listing.hasLoaded && scanning, LOADER_DELAY_MS);
  const showRefreshIndicator = useDelayedFlag(listing.hasLoaded && rescanning, LOADER_DELAY_MS);

  if (!listing.hasLoaded) {
    return (
      <div
        className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted"
        role="status"
      >
        {showInitialLoader ? (
          <>
            <PixelLoader size="xs" aria-hidden />
            <Trans>Scanning sessions…</Trans>
          </>
        ) : null}
      </div>
    );
  }

  if (hostUnsupported) {
    return (
      <EmptyState
        framed
        icon={<History className="size-6" />}
        title={<Trans>Host update required</Trans>}
        description={<Trans>Update this host to import its sessions.</Trans>}
      />
    );
  }

  const agentLabel = (kind: string) =>
    agentStatuses.find((status) => status.kind === kind)?.label ?? kind;

  const baseSessions = listing.sessions;
  const activeFacets = listing.isComplete
    ? computeImportFacets(baseSessions, filters)
    : listing.facets;
  const filteredSessions = applyImportFilters(baseSessions, filters);
  const importedThreadBySessionId = new Map<string, string>();
  for (const session of filteredSessions) {
    const threadId = findImportedThreadId(session, threads);
    if (threadId !== undefined) importedThreadBySessionId.set(session.id, threadId);
  }
  const importedCount = importedThreadBySessionId.size;
  const visible = hideImported
    ? filteredSessions.filter((session) => !importedThreadBySessionId.has(session.id))
    : filteredSessions;
  const importable = visible.filter((session) => !importedThreadBySessionId.has(session.id));
  // Keep counts, "Select all", and import execution strictly scoped to currently
  // visible importable rows so filtering never silently imports hidden sessions.
  const selectedImportable = importable.filter(({ id }) => selected.has(id));
  const selectedCount = selectedImportable.length;
  const allSelected = importable.length > 0 && selectedCount === importable.length;
  const someSelected = selectedCount > 0 && !allSelected;
  const hasMissingFolder = importable.some((session) => !session.cwd || !session.cwdExists);
  const activeFilters = hasActiveImportFilters(filters, hideImported);

  const updateFilters = (patch: Partial<ImportFilters>) =>
    setFilters((current) => ({ ...current, ...patch }));

  const clearFilters = () => {
    setFilters(EMPTY_FILTERS);
    setHideImported(false);
  };

  const triggerRefresh = () => {
    setRefreshToken((token) => token + 1);
  };

  const toggle = (id: string, isSelected: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (isSelected) next.add(id);
      else next.delete(id);
      return next;
    });

  const handleOpenThread = (threadId: string) => {
    usePanelStore.getState().closeSettings();
    openThread(threadId, { switchWorkspace: true });
  };

  const runImport = async () => {
    setBusy(true);
    try {
      const { imported, failed } = await importSessions({
        sessions: selectedImportable,
        ...(effectiveProjectId ? { fallbackProjectId: effectiveProjectId } : {}),
        ...(hostKey !== undefined ? { hostKey } : {}),
      });
      if (imported > 0) {
        toast.success(
          t`${plural(imported, { one: "Imported # session.", other: "Imported # sessions." })}`,
        );
      }
      if (imported === 0 && failed > 0) toast.danger(t`No sessions could be imported.`);
      setSelected(new Set());
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="space-y-2.5">
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 z-10 size-4 -translate-y-1/2 text-muted"
              aria-hidden
            />
            <Input
              aria-label={t`Search sessions`}
              placeholder={t`Search titles, messages, and folders…`}
              className="w-full pl-9 pr-8"
              value={filters.query}
              onChange={(event) => updateFilters({ query: event.target.value })}
            />
            {filters.query ? (
              <button
                type="button"
                aria-label={t`Clear search`}
                className={`absolute right-1.5 top-1/2 z-10 -translate-y-1/2 ${iconButtonClass({ iconSize: "xs" })}`}
                onClick={() => updateFilters({ query: "" })}
              >
                <X className="size-3.5" aria-hidden />
              </button>
            ) : null}
          </div>
          <Tooltip>
            <Tooltip.Trigger>
              <Button
                isIconOnly
                size="md"
                variant="tertiary"
                aria-label={t`Refresh sessions`}
                isDisabled={rescanning || busy}
                onPress={triggerRefresh}
              >
                <RefreshCw
                  className={`size-4 ${showRefreshIndicator ? "animate-spin" : ""}`}
                  aria-hidden
                />
              </Button>
            </Tooltip.Trigger>
            <Tooltip.Content>
              <Trans>Refresh sessions</Trans>
            </Tooltip.Content>
          </Tooltip>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Select
            aria-label={t`Agent`}
            className="w-full sm:w-44 sm:shrink-0"
            value={filters.agentKind}
            options={[
              { id: ALL, label: t`All agents` },
              ...activeFacets.agentKinds.map((kind) => ({
                id: kind,
                label: agentLabel(kind),
                icon: (
                  <ProviderIcon
                    kind={kind}
                    tone="inactive"
                    className="size-3.5 shrink-0 text-muted"
                  />
                ),
              })),
            ]}
            onChange={(agentKind) => updateFilters({ agentKind: agentKind || ALL })}
          />
          <Select
            aria-label={t`Folder`}
            className="w-full sm:min-w-0 sm:flex-1"
            value={filters.folder}
            options={[
              { id: ALL, label: t`All folders` },
              ...activeFacets.folders.map((folder) => ({
                id: folder,
                label: folderBasename(folder),
                detail: folder,
              })),
            ]}
            onChange={(folder) => updateFilters({ folder: folder || ALL })}
          />
          {importedCount > 0 || hideImported ? (
            <Button
              size="md"
              variant={hideImported ? "secondary" : "tertiary"}
              className="shrink-0"
              aria-pressed={hideImported}
              onPress={() => setHideImported((current) => !current)}
            >
              <EyeOff className="size-3.5" aria-hidden />
              <Trans>Hide imported</Trans>
            </Button>
          ) : null}
        </div>
      </div>

      {loadError ? (
        <InlineAlert
          tone="danger"
          action={
            <Button size="sm" variant="tertiary" onPress={triggerRefresh}>
              <Trans>Retry</Trans>
            </Button>
          }
        >
          <p>{loadError}</p>
        </InlineAlert>
      ) : null}

      {hasMissingFolder ? (
        projects.length > 0 ? (
          <ContentSurface
            variant="row"
            className="flex flex-col gap-2.5 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <FolderInput className="size-4 shrink-0 text-warning" aria-hidden />
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">
                  <Trans>Missing folder destination</Trans>
                </p>
                <p className="text-xs text-muted">
                  <Trans>Sessions whose original folder no longer exists will import here.</Trans>
                </p>
              </div>
            </div>
            <Select
              aria-label={t`Fallback project`}
              className="w-full sm:w-52 sm:shrink-0"
              value={effectiveProjectId}
              options={projects.map((project) => ({
                id: project.id,
                label: project.name,
                detail:
                  project.location.kind === "wsl"
                    ? project.location.linuxPath
                    : project.location.path,
              }))}
              onChange={setProjectId}
            />
          </ContentSurface>
        ) : (
          <InlineAlert tone="warning">
            <Trans>
              Add a project first to import sessions whose original folder no longer exists.
            </Trans>
          </InlineAlert>
        )
      ) : null}

      {baseSessions.length > 0 || activeFilters ? (
        <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 bg-[var(--content-background)] py-2 pl-3.5 [[data-compact-layout]_&]:top-[var(--m-page-header-safe-zone)]">
          <div className="flex items-center gap-3">
            <Checkbox
              aria-label={t`Select all sessions`}
              isSelected={allSelected}
              isIndeterminate={someSelected}
              isDisabled={importable.length === 0 || busy}
              onChange={(isSelected) =>
                setSelected(isSelected ? new Set(importable.map(({ id }) => id)) : new Set())
              }
            >
              <Checkbox.Content className="items-center gap-2 text-xs text-foreground">
                <Checkbox.Control className="border border-[var(--hairline-strong)] bg-surface-secondary shadow-none">
                  <Checkbox.Indicator />
                </Checkbox.Control>
                <Trans>Select all</Trans>
              </Checkbox.Content>
            </Checkbox>

            <span className="text-xs tabular-nums text-muted" aria-live="polite">
              {selectedCount > 0 ? (
                <Plural value={selectedImportable.length} one="# selected" other="# selected" />
              ) : (
                <Plural value={visible.length} one="# session" other="# sessions" />
              )}
            </span>

            {selectedCount > 0 ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 min-w-0 px-2 text-xs"
                isDisabled={busy}
                onPress={() => setSelected(new Set())}
              >
                <Trans>Clear</Trans>
              </Button>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            {showRefreshIndicator ? <PixelLoader size="xs" aria-hidden /> : null}
            <Button
              size="sm"
              variant={selectedCount > 0 ? "primary" : "tertiary"}
              isPending={busy}
              isDisabled={selectedCount === 0 || busy || rescanning}
              onPress={() => void runImport()}
            >
              {!busy ? <Download className="size-3.5" aria-hidden /> : null}
              {selectedCount > 0 ? (
                <Plural
                  value={selectedImportable.length}
                  one="Import # session"
                  other="Import # sessions"
                />
              ) : (
                <Trans>Import</Trans>
              )}
            </Button>
          </div>
        </div>
      ) : null}

      {visible.length === 0 ? (
        loadError ? null : isUnfilteredImport(filters) &&
          !hideImported &&
          baseSessions.length === 0 ? (
          <EmptyState
            framed
            icon={<History className="size-6" />}
            title={<Trans>No importable sessions found on this computer.</Trans>}
            description={
              <Trans>
                Conversations you start in supported agent CLIs will appear here automatically.
              </Trans>
            }
          />
        ) : (
          <EmptyState
            framed
            icon={<SearchX className="size-6" />}
            title={<Trans>No sessions match the current filters.</Trans>}
            {...(activeFilters
              ? {
                  action: (
                    <Button size="sm" variant="tertiary" onPress={clearFilters}>
                      <Trans>Clear filters</Trans>
                    </Button>
                  ),
                }
              : {})}
          />
        )
      ) : (
        <ul aria-busy={rescanning} className="content-surface-group overflow-hidden">
          {visible.map((session) => (
            <SessionImportRow
              key={session.id}
              session={session}
              agentLabel={agentLabel(session.agentKind)}
              importedThreadId={importedThreadBySessionId.get(session.id)}
              isSelected={selected.has(session.id)}
              busy={busy}
              onToggle={toggle}
              onOpenThread={handleOpenThread}
            />
          ))}
        </ul>
      )}

      {listing.truncated && visible.length > 0 ? (
        <p className="px-1 text-xs text-muted">
          <Trans>
            Showing the most recent sessions. Narrow the search or filters to find older ones.
          </Trans>
        </p>
      ) : null}
    </div>
  );
}
