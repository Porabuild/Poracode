import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";
import { useRef, useState, type ReactNode } from "react";
import { Tooltip, toast } from "@heroui/react";
import { Input } from "@/renderer/components/common/Input";
import {
  AppWindow,
  Download,
  Globe,
  LogOut,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  Upload,
  Users,
} from "lucide-react";
import { downloadTextFile } from "@/renderer/utils/downloadTextFile";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  BUILT_IN_MCP_SERVER_NAMES,
  BUILT_IN_MCP_SERVER_TOOL_NAMES,
  type BuiltInMcpServerDisabled,
  type BuiltInMcpDisabledTools,
  type BuiltInMcpServerId,
  type McpProbeResult,
  type McpServer,
  type ProjectLocation,
} from "@/shared/contracts";
import { Button, ToggleSwitch } from "@/renderer/components/common";
import { Modal } from "@/renderer/components/common/Modal";
import { McpExternalImportModal, type McpImportDestination } from "./McpExternalImportModal";
import {
  GLOBAL_MCP_DESTINATION_ID,
  mcpProjectDestinationId,
  type McpProjectDestination,
} from "./McpProjectDestinationDropdown";
import { McpServerEditor } from "./McpServerEditor";
import { mcpTransportSummary, parseMcpServersJson, serializeMcpServersJson } from "./mcpFormUtils";
import {
  readCurrentServers,
  removeServerRow,
  updateServerRow,
  type McpServersSink,
} from "./mcpServersMutation";
import { friendlyError } from "@/shared/messages";
import { REDACTED_SECRET_VALUE } from "@/shared/secretFormat";
import { type McpServerProbeState, useMcpServerProbes } from "./useMcpServerProbes";
import { useMcpServerOauth } from "./useMcpServerOauth";

const EMPTY_MCP_SERVERS: McpServer[] = [];
type McpServerScope = "user" | "workspace";

/** One toast per failed MCP mutation — never a silent destructive miss. */
const reportMutationError = (error: unknown): void => {
  toast.danger(friendlyError(error));
};

interface EditorState {
  key: string;
  server?: McpServer;
  sourceDestinationId?: string;
  selectedDestinationId: string;
}

interface McpServerSource extends Omit<McpServersSink, "saveServers"> {
  saveServers?: McpServersSink["saveServers"];
  projectId?: string;
  projectLocation?: ProjectLocation;
  projectName?: string;
  projectIcon?: string;
}

interface McpEditorDestination {
  id: string;
  project?: McpProjectDestination;
  source: McpServerSource;
}

/** Every app project the import modal can scan or import into. */
export interface McpImportProjectTarget extends McpServerSource {
  id: string;
  name: string;
  location: ProjectLocation;
  icon?: string;
}

interface BuiltInSettings {
  title: string;
  actionLabel: string;
  content: ReactNode;
  /** Overrides the default `sm:max-w-lg` dialog width for content-heavy settings. */
  dialogClassName?: string;
}

interface McpToolList {
  label: string;
  tools: readonly string[];
  disabledTools: readonly string[];
  onToolEnabledChange: (tool: string, enabled: boolean) => void;
}

interface RemoteMcpActions {
  upsert(projectId: string | undefined, server: McpServer): Promise<void>;
  /**
   * Shows a row edit before the host round trip. Call the returned function once
   * the write settles: `true` keeps the host's result, `false` undoes the edit.
   */
  optimisticUpdate?(
    projectId: string | undefined,
    serverId: string,
    update: (server: McpServer) => McpServer,
  ): (committed: boolean) => void;
  remove(projectId: string | undefined, serverId: string): Promise<void>;
  move(from: string | undefined, to: string | undefined, serverId: string): Promise<void>;
  probe(projectId: string | undefined, serverId: string): Promise<McpProbeResult>;
  oauth: {
    authenticated(projectId: string | undefined, serverId: string): boolean;
    busy(projectId: string | undefined, serverId: string): boolean;
    authenticate(projectId: string | undefined, server: McpServer): Promise<boolean>;
    signOut(projectId: string | undefined, server: McpServer): Promise<void>;
  };
}

function listSink(source: McpServerSource): McpServersSink {
  if (!source.saveServers) throw new Error("MCP list writes are not available for this source.");
  return { ...source, saveServers: source.saveServers };
}

async function removeConfirmedServer(source: McpServerSource, confirmed: McpServer) {
  const sink = listSink(source);
  const servers = await readCurrentServers(sink);
  const match = servers.find((server) => server.id === confirmed.id);
  if (!match) return;
  if (serverDefinition(match) !== serverDefinition(confirmed)) {
    throw new Error(i18n._(msg`Provider settings changed. Reload before saving.`));
  }
  await removeServerRow({ servers, saveServers: sink.saveServers }, confirmed.id);
}

function serverDefinition(server: McpServer): string {
  return JSON.stringify(server, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, (value as Record<string, unknown>)[key]]),
        )
      : value,
  );
}

export function McpServersManager(props: {
  sources: {
    user: McpServerSource;
    workspace?: McpServerSource;
  };
  importProjects?: McpImportProjectTarget[];
  defaultScope: McpServerScope;
  disabledBuiltIns?: BuiltInMcpServerDisabled;
  disabledBuiltInTools?: BuiltInMcpDisabledTools;
  onBuiltInDisabledChange?: (id: BuiltInMcpServerId, disabled: boolean) => void;
  onBuiltInToolEnabledChange?: (id: BuiltInMcpServerId, tool: string, enabled: boolean) => void;
  builtInSettings?: Partial<Record<BuiltInMcpServerId, BuiltInSettings>>;
  managedBuiltIns?: Partial<Record<BuiltInMcpServerId, string>>;
  remoteActions?: RemoteMcpActions;
  resolveOwnerMove?: (
    from: string | undefined,
    to: string | undefined,
  ) => ((serverId: string) => Promise<void>) | undefined;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<EditorState | undefined>();
  const [importOpen, setImportOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const importFile = useRef<HTMLInputElement>(null);
  const [builtInSettingsId, setBuiltInSettingsId] = useState<BuiltInMcpServerId>();
  const [toolList, setToolList] = useState<McpToolList>();
  const remote = props.remoteActions;
  const [deleting, setDeleting] = useState<{
    scope: McpServerScope;
    projectId: string | undefined;
    server: McpServer;
    remote: boolean;
  }>();
  const sourceToDelete = deleting && props.sources[deleting.scope];
  const currentServer = sourceToDelete?.servers.find((row) => row.id === deleting?.server.id);
  const serverName = deleting?.server.name;
  // A list refresh or a scope change invalidates consent immediately.
  if (
    deleting &&
    (!currentServer ||
      sourceToDelete?.projectId !== deleting.projectId ||
      Boolean(remote) !== deleting.remote ||
      serverDefinition(currentServer) !== serverDefinition(deleting.server))
  ) {
    setDeleting(undefined);
  }
  const confirmDelete = () => {
    if (!deleting || !sourceToDelete) return;
    setDeleting(undefined);
    const request = remote
      ? remote.remove(sourceToDelete.projectId, deleting.server.id)
      : removeConfirmedServer(sourceToDelete, deleting.server);
    void request.catch(reportMutationError);
  };
  const userOauth = useMcpServerOauth(undefined, !remote);
  // Each scope signs in on its own host: user servers on this one, workspace
  // servers on their project's host (the hook resolves which host a location names).
  const workspaceLocation = props.sources.workspace?.projectLocation;
  const workspaceOauth = useMcpServerOauth(
    workspaceLocation,
    !remote && props.sources.workspace !== undefined,
  );
  const userProbes = useMcpServerProbes(
    props.sources.user.servers,
    undefined,
    remote ? (server) => remote.probe(undefined, server.id) : undefined,
  );
  const workspaceProbes = useMcpServerProbes(
    props.sources.workspace?.servers ?? EMPTY_MCP_SERVERS,
    props.sources.workspace?.projectLocation,
    remote ? (server) => remote.probe(props.sources.workspace?.projectId, server.id) : undefined,
  );
  const defaultScope =
    props.defaultScope === "workspace" && !props.sources.workspace ? "user" : props.defaultScope;
  const defaultSource =
    defaultScope === "workspace"
      ? (props.sources.workspace ?? props.sources.user)
      : props.sources.user;
  const scopeOrder: McpServerScope[] =
    defaultScope === "user" ? ["user", "workspace"] : ["workspace", "user"];
  const sources = scopeOrder.flatMap((scope) => {
    const source = scope === "user" ? props.sources.user : props.sources.workspace;
    return source ? [{ scope, source }] : [];
  });
  const projectDestinations: McpEditorDestination[] = (props.importProjects ?? []).map(
    (project) => ({
      id: mcpProjectDestinationId(project.id),
      project: {
        id: project.id,
        name: project.name,
        location: project.location,
        ...(project.icon ? { icon: project.icon } : {}),
      },
      source: {
        ...project,
        projectId: project.id,
        projectLocation: project.location,
        projectName: project.name,
      },
    }),
  );
  const workspaceSource = props.sources.workspace;
  if (
    workspaceSource?.projectId &&
    !projectDestinations.some(
      (destination) => destination.id === mcpProjectDestinationId(workspaceSource.projectId!),
    )
  ) {
    projectDestinations.unshift({
      id: mcpProjectDestinationId(workspaceSource.projectId),
      ...(workspaceSource.projectLocation
        ? {
            project: {
              id: workspaceSource.projectId,
              name: workspaceSource.projectName ?? workspaceSource.projectId,
              location: workspaceSource.projectLocation,
              ...(workspaceSource.projectIcon ? { icon: workspaceSource.projectIcon } : {}),
            },
          }
        : {}),
      source: workspaceSource,
    });
  }
  const editorDestinations = [
    { id: GLOBAL_MCP_DESTINATION_ID, source: props.sources.user },
    ...projectDestinations,
  ];
  const defaultDestinationId =
    defaultScope === "workspace" && workspaceSource?.projectId
      ? mcpProjectDestinationId(workspaceSource.projectId)
      : GLOBAL_MCP_DESTINATION_ID;
  const normalizedQuery = query.trim().toLowerCase();
  const visibleServers = sources.flatMap(({ scope, source }) =>
    source.servers
      .filter((server) =>
        [server.name, server.description, mcpTransportSummary(server.transport)]
          .join(" ")
          .toLowerCase()
          .includes(normalizedQuery),
      )
      .map((server) => ({ scope, source, server })),
  );

  const builtInDescription = t`Provided and managed by Poracode for supported agents.`;
  const builtIns: BuiltInRow[] = [
    {
      id: "browser",
      name: BUILT_IN_MCP_SERVER_NAMES.browser,
      tools: BUILT_IN_MCP_SERVER_TOOL_NAMES.browser,
      label: t`Browser`,
      description: builtInDescription,
      icon: <Globe className="size-4" />,
    },
    {
      id: "crossagents",
      name: BUILT_IN_MCP_SERVER_NAMES.crossagents,
      tools: BUILT_IN_MCP_SERVER_TOOL_NAMES.crossagents,
      label: t`Crossagents`,
      description: builtInDescription,
      icon: <Users className="size-4" />,
      ...(props.builtInSettings?.crossagents !== undefined
        ? { settingsLabel: props.builtInSettings.crossagents.actionLabel }
        : {}),
    },
    {
      id: "chrome",
      name: BUILT_IN_MCP_SERVER_NAMES.chrome,
      tools: BUILT_IN_MCP_SERVER_TOOL_NAMES.chrome,
      label: t`Chrome`,
      description: builtInDescription,
      icon: <AppWindow className="size-4" />,
    },
    {
      id: "computer-use",
      name: BUILT_IN_MCP_SERVER_NAMES["computer-use"],
      tools: BUILT_IN_MCP_SERVER_TOOL_NAMES["computer-use"],
      label: t`Computer Use`,
      description: builtInDescription,
      icon: <Monitor className="size-4" />,
    },
    {
      id: "app-controls",
      name: BUILT_IN_MCP_SERVER_NAMES["app-controls"],
      tools: BUILT_IN_MCP_SERVER_TOOL_NAMES["app-controls"],
      label: t`Poracode`,
      description: builtInDescription,
      icon: <Settings2 className="size-4" />,
    },
  ];
  const visibleBuiltIns = builtIns.filter((server) =>
    [
      server.name,
      server.label,
      server.description,
      server.settingsLabel,
      props.managedBuiltIns?.[server.id],
      server.tools.join(" "),
    ]
      .join(" ")
      .toLowerCase()
      .includes(normalizedQuery),
  );

  const upsert = (server: McpServer) => {
    if (!editor) return;
    const destination = editorDestinations.find(
      (candidate) => candidate.id === editor.selectedDestinationId,
    );
    const targetSource = destination?.source;
    if (!targetSource) return;
    const editorKey = editor.key;
    const closeEditor = () =>
      setEditor((current) => (current?.key === editorKey ? undefined : current));
    const moving = editor.server && editor.sourceDestinationId !== editor.selectedDestinationId;
    const source = moving
      ? editorDestinations.find((candidate) => candidate.id === editor.sourceDestinationId)?.source
      : undefined;
    if (moving && !source) return;
    if (source && editor.server) {
      const ownerMove = remote
        ? (serverId: string) => remote.move(source.projectId, targetSource.projectId, serverId)
        : props.resolveOwnerMove?.(source.projectId, targetSource.projectId);
      // The move command copies the stored definition and its secrets on-host;
      // it does not take an edited definition. Keep an unsaved draft intact.
      if (ownerMove) {
        if (serializeMcpServersJson([server]) !== serializeMcpServersJson([editor.server])) {
          toast.danger(t`Save your edits before moving this MCP server.`);
          return;
        }
        void ownerMove(server.id).then(closeEditor, reportMutationError);
        return;
      }
      if (
        [server, editor.server].some(({ transport }) => {
          const serialized = JSON.stringify(transport);
          return (
            serialized.includes(REDACTED_SECRET_VALUE) ||
            serialized.includes(encodeURIComponent(REDACTED_SECRET_VALUE))
          );
        })
      ) {
        toast.danger(t`Provider settings changed. Reload before saving.`);
        return;
      }
    }
    if (remote) {
      const disabledTools = editor.server?.disabledTools;
      void remote
        .upsert(targetSource.projectId, {
          ...server,
          ...(disabledTools ? { disabledTools } : {}),
        })
        .then(closeEditor, reportMutationError);
      return;
    }
    // Project destinations commit against their authoritative list: a source
    // whose settings are not loaded yet must never be treated as empty. A move
    // preflights BOTH lists before the first write — a source read refused
    // after the target write would strand a half-applied move.
    //
    // Confirmation order: the destination save is awaited to confirmation
    // BEFORE the source loses the server. A refused destination save (e.g. the
    // host rejecting a «redacted» credential the target cannot restore) must
    // never delete the original copy. The two writes remain two independent,
    // per-destination saves — deliberately not an atomic move: if the source
    // removal fails after the destination confirmed, the server exists in both
    // lists until the user retries, which is the safe direction to fail in.
    void (async () => {
      const target = listSink(targetSource);
      const sourceSink = source ? listSink(source) : undefined;
      const targetServers = await readCurrentServers(target);
      const sourceServers = sourceSink ? await readCurrentServers(sourceSink) : targetServers;
      const conflict = () => new Error(t`Provider settings changed. Reload before saving.`);
      const name = server.name.trim().toLowerCase();
      if (
        targetServers.some(
          (item) => item.id !== server.id && item.name.trim().toLowerCase() === name,
        )
      ) {
        throw new Error(t`An MCP server with this name already exists.`);
      }

      const original = editor.server;
      const sourceRow = sourceServers.find((item) => item.id === server.id);
      const targetRow = targetServers.find((item) => item.id === server.id);
      const disabledTools = original?.disabledTools;
      const incoming = disabledTools ? { ...server, disabledTools } : server;
      const moveTarget = moving ? targetRow : undefined;
      if (moveTarget) {
        // A redacted credential cannot establish that the copies are identical.
        if (
          serverDefinition(moveTarget) !== serverDefinition(incoming) ||
          JSON.stringify(moveTarget.transport).includes(REDACTED_SECRET_VALUE)
        ) {
          throw conflict();
        }
      }

      // Check the row the editor opened against the current source, allowing
      // an already completed move to be retried if the destination still matches.
      if (original && (sourceRow || !moveTarget)) {
        if (!sourceRow || serverDefinition(sourceRow) !== serverDefinition(original)) {
          throw conflict();
        }
      }

      if (!moveTarget) {
        const nextTarget = targetRow
          ? targetServers.map((item) => (item.id === server.id ? incoming : item))
          : [...targetServers, incoming];
        await target.saveServers(nextTarget, targetServers);
      }
      try {
        if (!sourceSink || !sourceRow) return;
        const current = await readCurrentServers(sourceSink);
        const currentRow = current.find((item) => item.id === sourceRow.id);
        if (!currentRow) return;
        // The destination save can yield to another edit of the source row.
        if (serverDefinition(currentRow) !== serverDefinition(sourceRow)) throw conflict();
        await sourceSink.saveServers(
          current.filter((item) => item.id !== sourceRow.id),
          current,
        );
      } finally {
        // The destination holds the server from here on: close the editor even
        // when the source removal failed (the duplicate is surfaced below).
        closeEditor();
      }
    })().catch((error) => {
      // A destination refusal lands here with the source list untouched and
      // the editor still open; a source refusal lands here after the editor
      // closed with its copy retained. One truthful toast either way.
      reportMutationError(error);
    });
  };

  const updateRow = async (
    source: McpServerSource,
    serverId: string,
    update: (server: McpServer) => McpServer,
  ) => {
    if (!remote) return updateServerRow(listSink(source), serverId, update);
    const settle = remote.optimisticUpdate?.(source.projectId, serverId, update);
    let committed = false;
    try {
      const current = await readCurrentServers(source);
      const server = current.find((item) => item.id === serverId);
      if (server) {
        await remote.upsert(source.projectId, update(server));
        committed = true;
      }
    } finally {
      settle?.(committed);
    }
  };

  const importExternalServers = (destination: McpImportDestination, servers: McpServer[]) => {
    const target =
      destination.scope === "user"
        ? props.sources.user
        : props.importProjects?.find((project) => project.id === destination.projectId);
    if (!target) return;
    void (async () => {
      // Merge into the authoritative list: importing into another project must
      // preserve the configuration it already has, even when that
      // configuration was never projected into the catalog row.
      const sink = listSink(target);
      const current = await readCurrentServers(sink);
      const names = new Set(current.map((server) => server.name.toLowerCase()));
      const imported = servers.filter((server) => {
        const name = server.name.toLowerCase();
        if (names.has(name)) return false;
        names.add(name);
        return true;
      });
      if (imported.length > 0) await sink.saveServers([...current, ...imported], current);
    })().catch((error) => reportMutationError(error));
  };

  const exportServers = () => {
    downloadTextFile(
      "poracode-mcp-servers.json",
      `${serializeMcpServersJson(defaultSource.servers)}\n`,
      "application/json",
    );
  };

  const importRemoteFile = async (file: File) => {
    if (!remote || importing) return;
    setImporting(true);
    try {
      if (file.size > 1024 * 1024)
        throw new Error(t`The MCP server configuration is invalid or uses a reserved name.`);
      const parsed = parseMcpServersJson(await file.text());
      if (!parsed.ok)
        throw new Error(t`The MCP server configuration is invalid or uses a reserved name.`);
      if (
        parsed.servers.some((server) => JSON.stringify(server.transport).includes("<redacted>"))
      ) {
        throw new Error(t`Replace redacted values in the file before importing.`);
      }
      const current = await readCurrentServers(defaultSource);
      const names = new Set(current.map((server) => server.name.toLowerCase()));
      for (const server of parsed.servers) {
        const name = server.name.toLowerCase();
        if (names.has(name)) continue;
        // A file may define an arbitrary stdio command. Do not let importing
        // it start the process before the user reviews and enables the row.
        await remote.upsert(defaultSource.projectId, { ...server, enabled: false });
        names.add(name);
      }
    } catch (error) {
      reportMutationError(error);
    } finally {
      setImporting(false);
    }
  };

  const hasVisibleRows =
    visibleServers.length > 0 ||
    (props.disabledBuiltIns !== undefined && visibleBuiltIns.length > 0);
  const activeBuiltInSettings = builtInSettingsId
    ? props.builtInSettings?.[builtInSettingsId]
    : undefined;

  return (
    <div className="space-y-5">
      {editor ? (
        <McpServerEditor
          key={editor.key}
          {...(editor.server ? { server: editor.server } : {})}
          existingNames={
            new Set(
              editorDestinations
                .find((destination) => destination.id === editor.selectedDestinationId)
                ?.source.servers.filter((server) => server.id !== editor.server?.id)
                .map((server) => server.name.trim().toLowerCase()) ?? [],
            )
          }
          scopeId={editor.selectedDestinationId}
          projects={projectDestinations.flatMap((destination) =>
            destination.project ? [destination.project] : [],
          )}
          onScopeChange={(selectedDestinationId) =>
            setEditor((current) => (current ? { ...current, selectedDestinationId } : current))
          }
          onSave={upsert}
          onCancel={() => setEditor(undefined)}
        />
      ) : null}
      {activeBuiltInSettings ? (
        <Modal
          isOpen
          onClose={() => setBuiltInSettingsId(undefined)}
          size="md"
          {...(activeBuiltInSettings.dialogClassName
            ? { dialogClassName: activeBuiltInSettings.dialogClassName }
            : {})}
          title={activeBuiltInSettings.title}
          footer={
            <Modal.CancelButton aria-label={t`Close`}>
              <Trans>Close</Trans>
            </Modal.CancelButton>
          }
        >
          {activeBuiltInSettings.content}
        </Modal>
      ) : null}
      {toolList ? (
        <Modal
          isOpen
          onClose={() => setToolList(undefined)}
          size="md"
          title={toolList.label}
          description={<Plural value={toolList.tools.length} one="# tool" other="# tools" />}
          bodyFlush
          bodyClassName="max-h-[min(32rem,65vh)]"
          footer={
            <Modal.CancelButton aria-label={t`Close`}>
              <Trans>Close</Trans>
            </Modal.CancelButton>
          }
        >
          <ul className="divide-y divide-[var(--hairline-soft)]">
            {toolList.tools.map((tool, index) => {
              const enabled = !toolList.disabledTools.includes(tool);
              return (
                <li key={`${tool}:${index}`} className="flex items-center gap-3 px-4 py-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                    {tool}
                  </span>
                  <ToggleSwitch
                    size="sm"
                    aria-label={enabled ? t`Disable ${tool}` : t`Enable ${tool}`}
                    isSelected={enabled}
                    onChange={(selected) => toolList.onToolEnabledChange(tool, selected)}
                  />
                </li>
              );
            })}
          </ul>
        </Modal>
      ) : null}
      {!remote ? (
        <McpExternalImportModal
          isOpen={importOpen}
          onOpenChange={setImportOpen}
          {...(defaultScope === "workspace" && props.sources.workspace?.projectId
            ? { defaultProjectId: props.sources.workspace.projectId }
            : {})}
          userServers={props.sources.user.servers}
          projects={props.importProjects ?? []}
          onImport={importExternalServers}
        />
      ) : null}

      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 z-10 size-4 -translate-y-1/2 text-muted" />
          <Input
            aria-label={t`Search MCP servers`}
            className="w-full pl-9"
            placeholder={t`Search MCP servers...`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <Button
          size="sm"
          variant="tertiary"
          onPress={() =>
            setEditor({ key: crypto.randomUUID(), selectedDestinationId: defaultDestinationId })
          }
        >
          <Plus className="size-4" />
          <Trans>Add MCP server</Trans>
        </Button>
        {remote ? (
          <input
            ref={importFile}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void importRemoteFile(file);
            }}
          />
        ) : null}
        <Tooltip>
          <Tooltip.Trigger>
            <Button
              isIconOnly
              size="sm"
              variant="tertiary"
              aria-label={t`Import MCP servers`}
              isPending={importing}
              onPress={() => (remote ? importFile.current?.click() : setImportOpen(true))}
            >
              <Download className="size-4" />
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content>
            <Trans>Import MCP servers</Trans>
          </Tooltip.Content>
        </Tooltip>
        <Tooltip>
          <Tooltip.Trigger>
            <Button
              isIconOnly
              size="sm"
              variant="tertiary"
              aria-label={remote ? t`Export MCP servers without secrets` : t`Export MCP servers`}
              isDisabled={defaultSource.servers.length === 0}
              onPress={exportServers}
            >
              <Upload className="size-4" />
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content>
            {remote ? (
              <Trans>Export MCP servers without secrets</Trans>
            ) : (
              <Trans>Export MCP servers</Trans>
            )}
          </Tooltip.Content>
        </Tooltip>
      </div>

      {deleting ? (
        <ConfirmDialog
          isOpen
          title={t`Delete ${serverName}`}
          body={t`This cannot be undone.`}
          confirmLabel={t`Delete`}
          onClose={() => setDeleting(undefined)}
          onConfirm={confirmDelete}
        />
      ) : null}
      {visibleServers.length > 0 ? (
        <section className="space-y-2">
          <SectionHeading title={t`Configured MCP servers`} count={visibleServers.length} />
          <ContentSurface className="overflow-hidden">
            {visibleServers.map(({ scope, source, server }) => {
              const probes = scope === "user" ? userProbes : workspaceProbes;
              const oauth = scope === "user" ? userOauth : workspaceOauth;
              const destinationId =
                scope === "user"
                  ? GLOBAL_MCP_DESTINATION_ID
                  : source.projectId
                    ? mcpProjectDestinationId(source.projectId)
                    : GLOBAL_MCP_DESTINATION_ID;
              const serverUrl =
                server.transport.type === "http" || server.transport.type === "sse"
                  ? server.transport.url
                  : undefined;
              return (
                <ConfiguredServerRow
                  key={`${scope}:${server.id}`}
                  server={server}
                  scopeLabel={scope === "user" ? t`Global` : (source.projectName ?? t`Workspace`)}
                  oauth={{
                    supported: serverUrl !== undefined,
                    authenticated: remote
                      ? remote.oauth.authenticated(source.projectId, server.id)
                      : serverUrl !== undefined && oauth.authenticatedUrls.has(serverUrl),
                    busy: remote
                      ? remote.oauth.busy(source.projectId, server.id)
                      : oauth.busyServerIds.has(server.id),
                    onAuthenticate: () => {
                      const signIn = remote
                        ? remote.oauth.authenticate(source.projectId, server)
                        : oauth.authenticate(server);
                      void signIn.then((authenticated) => {
                        if (authenticated) probes.probe(server);
                      });
                    },
                    onSignOut: () => {
                      const signOut = remote
                        ? remote.oauth.signOut(source.projectId, server)
                        : oauth.signOut(server);
                      void signOut.then(() => probes.probe(server));
                    },
                  }}
                  probeState={
                    probes.states[server.id] ?? {
                      status: server.enabled ? (remote ? "idle" : "checking") : "disabled",
                    }
                  }
                  onProbe={() => probes.probe(server)}
                  onViewTools={(tools) =>
                    setToolList({
                      label: server.name,
                      tools,
                      disabledTools: server.disabledTools ?? [],
                      onToolEnabledChange: (tool, enabled) => {
                        // The modal updates optimistically from the visible
                        // row; the persist applies the same delta to the row's
                        // current fields on the source's fresh list.
                        const disabled = new Set(server.disabledTools ?? []);
                        if (enabled) disabled.delete(tool);
                        else disabled.add(tool);
                        const disabledTools = [...disabled];
                        void updateRow(source, server.id, (item) => {
                          const fresh = new Set(item.disabledTools ?? []);
                          if (enabled) fresh.delete(tool);
                          else fresh.add(tool);
                          return { ...item, disabledTools: [...fresh] };
                        }).catch(reportMutationError);
                        setToolList((current) =>
                          current ? { ...current, disabledTools } : current,
                        );
                      },
                    })
                  }
                  onToggle={(enabled) =>
                    void updateRow(source, server.id, (item) => ({
                      ...item,
                      enabled,
                    })).catch(reportMutationError)
                  }
                  onEdit={() =>
                    setEditor({
                      key: `${scope}:${server.id}`,
                      server,
                      sourceDestinationId: destinationId,
                      selectedDestinationId: destinationId,
                    })
                  }
                  onDelete={() =>
                    setDeleting({ scope, projectId: source.projectId, server, remote: !!remote })
                  }
                />
              );
            })}
          </ContentSurface>
        </section>
      ) : sources.every(({ source }) => source.servers.length === 0) && !normalizedQuery ? (
        <div className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-4 py-7 text-center">
          <p className="text-sm text-foreground">
            <Trans>No configured MCP servers yet</Trans>
          </p>
          <p className="mt-1 text-xs text-muted">
            <Trans>Add one manually or import from another agent.</Trans>
          </p>
        </div>
      ) : null}

      {props.disabledBuiltIns !== undefined ? (
        <section className="space-y-2">
          <div>
            <SectionHeading
              title={
                visibleBuiltIns.length > 0 &&
                visibleBuiltIns.every((server) => props.managedBuiltIns?.[server.id])
                  ? t`Plugin servers`
                  : t`Built-in MCP servers`
              }
              count={visibleBuiltIns.length}
            />
            <p className="mt-0.5 text-xs text-muted">
              {visibleBuiltIns.length > 0 &&
              visibleBuiltIns.every((server) => props.managedBuiltIns?.[server.id]) ? (
                <Trans>
                  These servers come from plugins. Enable or disable them from Plugins; they cannot
                  be edited here.
                </Trans>
              ) : (
                <Trans>
                  Built-in servers are managed by Poracode. They can be disabled globally but cannot
                  be edited or removed.
                </Trans>
              )}
            </p>
          </div>
          {visibleBuiltIns.length > 0 ? (
            <ContentSurface className="overflow-hidden">
              {visibleBuiltIns.map((server) => (
                <BuiltInServerRow
                  key={server.id}
                  server={server}
                  disabled={props.disabledBuiltIns?.[server.id] === true}
                  {...(props.managedBuiltIns?.[server.id]
                    ? { managedByPlugin: props.managedBuiltIns[server.id] }
                    : {})}
                  onToggle={(enabled) => props.onBuiltInDisabledChange?.(server.id, !enabled)}
                  onViewTools={() =>
                    setToolList({
                      label: server.label,
                      tools: server.tools,
                      disabledTools: props.disabledBuiltInTools?.[server.id] ?? [],
                      onToolEnabledChange: (tool, enabled) => {
                        props.onBuiltInToolEnabledChange?.(server.id, tool, enabled);
                        setToolList((current) => {
                          if (!current) return current;
                          const disabled = new Set(current.disabledTools);
                          if (enabled) disabled.delete(tool);
                          else disabled.add(tool);
                          return { ...current, disabledTools: [...disabled] };
                        });
                      },
                    })
                  }
                  {...(server.settingsLabel
                    ? { onSettings: () => setBuiltInSettingsId(server.id) }
                    : {})}
                />
              ))}
            </ContentSurface>
          ) : null}
        </section>
      ) : null}

      {!hasVisibleRows && normalizedQuery ? (
        <EmptyState density="compact">
          <Trans>No MCP servers match your search.</Trans>
        </EmptyState>
      ) : null}
    </div>
  );
}

function SectionHeading(props: { title: string; count: number }) {
  return (
    <div className="flex items-baseline gap-2">
      <h2 className="text-xs font-semibold text-foreground">{props.title}</h2>
      <span className="text-xs text-muted">{props.count}</span>
    </div>
  );
}

interface ConfiguredServerRowOauth {
  supported: boolean;
  authenticated: boolean;
  busy: boolean;
  onAuthenticate: () => void;
  onSignOut: () => void;
}

function ConfiguredServerRow(props: {
  server: McpServer;
  scopeLabel: string;
  probeState: McpServerProbeState;
  oauth: ConfiguredServerRowOauth;
  onProbe: () => void;
  onViewTools: (tools: readonly string[]) => void;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const server = props.server;
  const serverName = server.name;
  const showAuthenticate =
    props.oauth.supported &&
    !props.oauth.authenticated &&
    props.probeState.status === "auth-required";
  return (
    <div className="flex min-h-16 items-center gap-3 border-b border-[var(--hairline-soft)] px-3 py-2.5 last:border-b-0">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-full border border-[var(--hairline)] text-muted">
        <Settings2 className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{server.name}</span>
          <Badge>{props.scopeLabel}</Badge>
          <Badge>{server.transport.type.toUpperCase()}</Badge>
        </div>
        <p className="truncate font-mono text-xs text-muted">
          {mcpTransportSummary(server.transport)}
        </p>
        {server.description ? (
          <p className="truncate text-xs text-muted/80">{server.description}</p>
        ) : null}
        <McpServerProbeStatus state={props.probeState} onViewTools={props.onViewTools} />
      </div>
      {showAuthenticate ? (
        <Button
          size="sm"
          variant="tertiary"
          isDisabled={props.oauth.busy}
          onPress={props.oauth.onAuthenticate}
        >
          <Trans>Authenticate</Trans>
        </Button>
      ) : null}
      {props.oauth.authenticated ? (
        <Tooltip>
          <Tooltip.Trigger>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={t`Sign out of ${serverName}`}
              isDisabled={props.oauth.busy}
              onPress={props.oauth.onSignOut}
            >
              <LogOut className="size-3.5" />
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content>
            <Trans>Sign out</Trans>
          </Tooltip.Content>
        </Tooltip>
      ) : null}
      <Tooltip>
        <Tooltip.Trigger>
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            aria-label={
              props.probeState.status === "checking"
                ? t`Checking ${serverName}`
                : props.probeState.status === "auth-required" ||
                    props.probeState.status === "unavailable"
                  ? t`Retry ${serverName}`
                  : t`Check ${serverName} again`
            }
            isDisabled={!server.enabled || props.probeState.status === "checking"}
            onPress={props.onProbe}
          >
            <RefreshCw
              className={`size-3.5 ${props.probeState.status === "checking" ? "animate-spin" : ""}`}
            />
          </Button>
        </Tooltip.Trigger>
        <Tooltip.Content>
          {props.probeState.status === "checking" ? (
            <Trans>Checking</Trans>
          ) : props.probeState.status === "auth-required" ||
            props.probeState.status === "unavailable" ? (
            <Trans>Retry check</Trans>
          ) : (
            <Trans>Check again</Trans>
          )}
        </Tooltip.Content>
      </Tooltip>
      <ToggleSwitch
        aria-label={server.enabled ? t`Disable ${serverName}` : t`Enable ${serverName}`}
        isSelected={server.enabled}
        onChange={props.onToggle}
      />
      <Button
        isIconOnly
        size="sm"
        variant="ghost"
        aria-label={t`Edit ${serverName}`}
        onPress={props.onEdit}
      >
        <Pencil className="size-3.5" />
      </Button>
      <Button
        isIconOnly
        size="sm"
        variant="ghost"
        aria-label={t`Delete ${serverName}`}
        onPress={props.onDelete}
      >
        <Trash2 className="size-3.5 text-danger" />
      </Button>
    </div>
  );
}

function McpServerProbeStatus(props: {
  state: McpServerProbeState;
  onViewTools: (tools: readonly string[]) => void;
}) {
  const { t } = useLingui();
  const state = props.state;

  if (state.status === "idle") return null;
  if (state.status === "disabled") {
    return (
      <div className="mt-1 flex items-center gap-1.5 text-xs text-muted" role="status">
        <span className="size-2 shrink-0 rounded-full bg-muted/50" aria-hidden="true" />
        <Trans>Disabled</Trans>
      </div>
    );
  }
  if (state.status === "checking") {
    return (
      <div className="mt-1 flex items-center gap-1.5 text-xs text-muted" role="status">
        <span className="size-2 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden="true" />
        <Trans>Checking…</Trans>
      </div>
    );
  }
  if (state.status === "connected") {
    return (
      <div className="mt-1 flex items-center gap-1.5 text-xs text-muted" role="status">
        <span className="size-2 shrink-0 rounded-full bg-success" aria-hidden="true" />
        <span className="text-success">
          <Trans>Connected</Trans>
        </span>
        <span aria-hidden="true">·</span>
        <ToolCountButton
          count={state.toolCount}
          {...(state.tools.length > 0 ? { onPress: () => props.onViewTools(state.tools) } : {})}
        />
      </div>
    );
  }
  if (state.status === "auth-required") {
    return (
      <div
        className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-warning"
        role="status"
      >
        <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
        <Trans>Authentication required</Trans>
        <span aria-hidden="true">·</span>
        <Trans>This server requires authentication before Poracode can check it.</Trans>
      </div>
    );
  }

  let errorMessage: string;
  switch (state.errorCode) {
    case "timeout":
      errorMessage = t`Connection timed out.`;
      break;
    case "command-not-found":
      errorMessage = t`Command not found.`;
      break;
    case "connection-failed":
      errorMessage = t`Connection failed.`;
      break;
    case "protocol-error":
      errorMessage = t`The server returned an invalid MCP response.`;
      break;
    case "invalid-config":
      errorMessage = t`The server configuration is invalid.`;
      break;
    case "probe-unavailable":
      errorMessage = t`MCP server checking is unavailable.`;
      break;
  }
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-danger" role="status">
      <span className="size-2 shrink-0 rounded-full bg-danger" aria-hidden="true" />
      <Trans>Unavailable</Trans>
      <span aria-hidden="true">·</span>
      <span>{errorMessage}</span>
    </div>
  );
}

interface BuiltInRow {
  id: BuiltInMcpServerId;
  name: string;
  tools: readonly string[];
  label: string;
  description: string;
  icon: ReactNode;
  settingsLabel?: string;
}

function BuiltInServerRow(props: {
  server: BuiltInRow;
  disabled: boolean;
  onToggle: (enabled: boolean) => void;
  onViewTools: () => void;
  onSettings?: () => void;
  managedByPlugin?: string;
}) {
  const { t } = useLingui();
  const enabled = !props.disabled;
  const serverLabel = props.server.label;
  return (
    <div
      data-built-in-mcp-server={props.server.id}
      className="border-b border-[var(--hairline-soft)] last:border-b-0"
    >
      <div className="flex min-h-16 items-center gap-3 px-3 py-2.5">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-full border border-[var(--hairline)] text-muted">
          {props.server.icon}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">
              {props.server.label}
            </span>
            <Badge>{props.server.name}</Badge>
            {props.managedByPlugin ? (
              <Badge>{t`Managed by ${props.managedByPlugin}`}</Badge>
            ) : (
              <Badge>{t`Built-in`}</Badge>
            )}
          </div>
          <p className="truncate text-xs text-muted">{props.server.description}</p>
          <div className="mt-1 text-xs text-muted">
            <ToolCountButton count={props.server.tools.length} onPress={props.onViewTools} />
          </div>
        </div>
        {props.disabled ? (
          <span className="text-xs text-muted">
            <Trans>Disabled globally</Trans>
          </span>
        ) : null}
        {props.server.settingsLabel && props.onSettings ? (
          <Tooltip>
            <Tooltip.Trigger>
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                aria-label={props.server.settingsLabel}
                onPress={props.onSettings}
              >
                <Settings2 className="size-3.5" />
              </Button>
            </Tooltip.Trigger>
            <Tooltip.Content>{props.server.settingsLabel}</Tooltip.Content>
          </Tooltip>
        ) : null}
        {props.managedByPlugin ? null : (
          <ToggleSwitch
            aria-label={enabled ? t`Disable ${serverLabel}` : t`Enable ${serverLabel}`}
            isSelected={enabled}
            onChange={props.onToggle}
          />
        )}
      </div>
    </div>
  );
}

function ToolCountButton(props: { count: number; onPress?: () => void }) {
  if (!props.onPress) {
    return <Plural value={props.count} one="# tool" other="# tools" />;
  }
  return (
    <Button
      size="sm"
      variant="ghost"
      className="!h-auto min-w-0 !p-0 text-xs text-muted hover:underline"
      onPress={props.onPress}
    >
      <Plural value={props.count} one="# tool" other="# tools" />
    </Button>
  );
}

function Badge(props: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-md border border-[var(--hairline)] bg-surface-tertiary/60 px-1.5 py-0.5 text-[10px] font-medium text-muted">
      {props.children}
    </span>
  );
}
