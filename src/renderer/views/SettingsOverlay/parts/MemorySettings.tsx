import { useEffect, useState } from "react";
import { toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { RefreshCw, Sparkles } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { Button } from "@/renderer/components/common";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { buildProviderModelMenuProviders } from "@/renderer/components/thread/buildModelPickerControls";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useAppStore } from "@/renderer/state/appStore";
import { runMemoryCatalogCommand } from "@/renderer/state/memoryCatalog";
import {
  syncMemoryAcrossEnvironments,
  syncMemoryAcrossEnvironmentsDetailed,
  useMemoryOperationsStore,
} from "@/renderer/state/memorySync";
import { editPairedHostSettings } from "@/renderer/state/pairedHostSettings";
import { isProjectedRemoteEntityId, remoteOwner } from "@/renderer/state/remoteProjection";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSettingsHostServer, useSettingsHostStore } from "@/renderer/state/settingsHostStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  defaultMemorySettings,
  memorySettingsSchema,
  type MemorySettings as MemorySettingsValue,
  type MemoryStatus,
} from "@/shared/memory";
import { friendlyError } from "@/shared/messages";
import { MemoryCatalogDialog } from "./MemoryCatalogDialog";
import { MemorySettingsFields } from "./MemorySettingsFields";
import { SettingsPage, SettingsSection } from "./SettingsForm";
import { useScopedHostSettings, type SettingsHostTarget } from "./useScopedHostSettings";

type MemorySettingsProps = SettingsHostTarget & {
  projectId?: string;
  onOpenGlobalSettings?: () => void;
};

export function MemorySettings(props: MemorySettingsProps) {
  const project = useAppStore((state) =>
    state.projects.find((item) => item.id === props.projectId),
  );
  const owner = remoteOwner(project);
  const projectHost = useRemoteServersStore((state) =>
    state.servers.find((server) => remoteConnectionKey(server) === owner?.desktopId),
  );
  const scopedHost = useRemoteServersStore((state) =>
    props.connectionKey
      ? state.servers.find((server) => remoteConnectionKey(server) === props.connectionKey)
      : undefined,
  );
  const settingsHost = useSettingsHostServer();
  const remoteSession = isRemoteSession();
  const pairedHost = Boolean(props.connectionKey || props.unavailable);
  const remote =
    remoteSession ||
    pairedHost ||
    Boolean(project?.remoteServerId) ||
    isProjectedRemoteEntityId(props.projectId ?? "", "project");
  const server = remote
    ? props.connectionKey
      ? scopedHost
      : props.projectId
        ? projectHost
        : settingsHost
    : undefined;
  const connectionKey = props.connectionKey ?? (server && remoteConnectionKey(server));
  const ownerProjectId = remote ? owner?.remoteId : props.projectId;
  const canManage =
    !remote || Boolean(server?.memoryCatalogAvailable && server.scopes.includes("session:operate"));
  const scopeKey = JSON.stringify([
    remote,
    pairedHost,
    props.unavailable ?? false,
    props.projectId,
    connectionKey,
    server?.desktopId,
    server?.endpoint,
    server?.recentHistoryCacheId,
    ownerProjectId,
  ]);
  return (
    <MemorySettingsView
      key={scopeKey}
      {...props}
      remote={remote}
      pairedHost={pairedHost}
      remoteSession={remoteSession}
      canManage={canManage}
      connectionKey={connectionKey}
      ownerProjectId={ownerProjectId}
    />
  );
}

function MemorySettingsView(
  props: Omit<MemorySettingsProps, "connectionKey"> & {
    remote: boolean;
    pairedHost: boolean;
    remoteSession: boolean;
    canManage: boolean;
    connectionKey: string | undefined;
    ownerProjectId: string | undefined;
  },
) {
  const { t } = useLingui();
  const localMemory = useSharedSettings((state) => state.memory);
  const localDisabledAgents = useSharedSettings((state) => state.disabledAgents);
  const localHiddenModels = useSharedSettings((state) => state.hiddenModels);
  const localSetMemorySettings = useSharedSettings((state) => state.setMemorySettings);
  const localAgentStatuses = useAgentStatusesStore((state) => state.agentStatuses);
  const localWslAgentStatuses = useAgentStatusesStore((state) => state.wslAgentStatuses);
  const scopedHost = useScopedHostSettings({
    ...(props.pairedHost && props.connectionKey ? { connectionKey: props.connectionKey } : {}),
    ...(props.unavailable ? { unavailable: true } : {}),
  });
  const pairedHostStatus = useRemoteServersStore((state) =>
    props.pairedHost && props.connectionKey
      ? state.runtime[props.connectionKey]?.status
      : undefined,
  );
  const pairedHostAgents = useRemoteServersStore((state) =>
    props.pairedHost && props.connectionKey
      ? state.runtime[props.connectionKey]?.agentStatuses
      : undefined,
  );
  const memory: MemorySettingsValue | undefined = props.pairedHost
    ? scopedHost.settings?.memory
    : localMemory;
  const disabledAgents = props.pairedHost
    ? (scopedHost.settings?.disabledAgents ?? [])
    : localDisabledAgents;
  const hiddenModels = props.pairedHost
    ? (scopedHost.settings?.hiddenModels ?? {})
    : localHiddenModels;
  const agentStatuses = props.pairedHost ? (pairedHostAgents?.windows ?? []) : localAgentStatuses;
  const wslAgentStatuses = props.pairedHost ? (pairedHostAgents?.wsl ?? []) : localWslAgentStatuses;

  function setMemorySettings(patch: Partial<MemorySettingsValue>) {
    if (props.pairedHost) {
      if (!props.connectionKey) return;
      void editPairedHostSettings(props.connectionKey, (current) => ({
        memory: memorySettingsSchema.parse({
          ...(current.memory ?? defaultMemorySettings),
          ...patch,
        }),
      }))
        .then(() => {
          if (patch.enabled === true || patch.syncEnabled === true) {
            void syncMemoryAcrossEnvironments()
              .then((result) => (result.changed ? reloadStatus() : undefined))
              .catch(() => undefined);
          }
        })
        .catch((err: unknown) => toast.danger(friendlyError(err)));
      return;
    }
    localSetMemorySettings(patch);
  }

  const isEligible = (agent: (typeof agentStatuses)[number]) =>
    agent.installed &&
    agent.authState !== "missing" &&
    !disabledAgents.includes(agent.kind) &&
    agent.capabilities.supportsOneShot === true &&
    agent.capabilities.models.length > 0;
  const hostOneShot = agentStatuses.filter(isEligible);
  const oneShotAgents = hostOneShot.length > 0 ? hostOneShot : wslAgentStatuses.filter(isEligible);
  const modelProviders = buildProviderModelMenuProviders(oneShotAgents, {
    hiddenModelsByAgent: hiddenModels,
  }).map((provider) => {
    if (provider.capabilities.models.length > 0) return provider;
    const raw = oneShotAgents.find((agent) => agent.kind === provider.kind);
    return raw ? { ...provider, capabilities: raw.capabilities } : provider;
  });
  const { remote, pairedHost, canManage, connectionKey, ownerProjectId } = props;
  const childDisabled = !memory?.enabled;
  const [status, setStatus] = useState<MemoryStatus | undefined>();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [statusError, setStatusError] = useState(false);
  const syncing = useMemoryOperationsStore((state) => state.syncing);
  const syncProgress = useMemoryOperationsStore((state) => state.syncProgress);
  const dreaming = useMemoryOperationsStore((state) => state.dreaming);
  const dreamStartedAt = useMemoryOperationsStore((state) => state.dreamStartedAt);
  const undoing = useMemoryOperationsStore((state) => state.undoing);
  const notice = useMemoryOperationsStore((state) => state.notice);
  const setDreaming = useMemoryOperationsStore((state) => state.setDreaming);
  const setUndoing = useMemoryOperationsStore((state) => state.setUndoing);
  const setNotice = useMemoryOperationsStore((state) => state.setNotice);
  const [dreamTickMs, setDreamTickMs] = useState(0);

  useEffect(() => {
    if (!dreaming || dreamStartedAt === null) return;
    const timer = window.setInterval(() => setDreamTickMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [dreaming, dreamStartedAt]);

  const dreamElapsedSec =
    dreaming && dreamStartedAt !== null && dreamTickMs > dreamStartedAt
      ? Math.floor((dreamTickMs - dreamStartedAt) / 1000)
      : 0;

  useEffect(() => {
    if (!canManage) return;
    let active = true;
    void runMemoryCatalogCommand(connectionKey, {
      action: "status",
      ...(ownerProjectId ? { projectId: ownerProjectId } : {}),
    })
      .then((next) => {
        if (active) setStatus(next as MemoryStatus);
      })
      .catch(() => {
        if (active) setStatusError(true);
      });
    return () => {
      active = false;
    };
  }, [canManage, connectionKey, ownerProjectId]);

  async function reloadStatus() {
    const nextStatus = await runMemoryCatalogCommand(connectionKey, {
      action: "status",
      ...(ownerProjectId ? { projectId: ownerProjectId } : {}),
    });
    setStatus(nextStatus as MemoryStatus);
  }

  function refreshStatusBestEffort() {
    void reloadStatus().catch(() => setStatusError(true));
  }

  function syncAfterChange() {
    void syncMemoryAcrossEnvironments()
      .then((result) => (result.changed ? reloadStatus() : undefined))
      .catch(() => setStatusError(true));
  }

  const loadingPairedSettings =
    pairedHost &&
    memory === undefined &&
    pairedHostStatus === "online" &&
    scopedHost.settings === undefined &&
    scopedHost.error === undefined;

  const isLocalActions = !props.projectId && !remote;
  const activeProgressText = (() => {
    if (!isLocalActions) return null;
    if (dreaming) {
      return dreamElapsedSec > 0
        ? t`Consolidating memories… (${dreamElapsedSec}s)`
        : t`Consolidating memories…`;
    }
    if (undoing) return t`Undoing last Dream run…`;
    if (syncing) {
      if (syncProgress?.phase === "syncing" && syncProgress.hostLabel) {
        return t`Syncing with ${syncProgress.hostLabel} (${syncProgress.current}/${syncProgress.total})…`;
      }
      if (syncProgress?.phase === "propagating" && syncProgress.hostLabel) {
        return t`Updating ${syncProgress.hostLabel} (${syncProgress.current}/${syncProgress.total})…`;
      }
      return t`Preparing local memories…`;
    }
    return null;
  })();

  const syncProgressFraction =
    syncing && syncProgress && syncProgress.total > 0
      ? Math.min(1, Math.max(0.08, syncProgress.current / syncProgress.total))
      : null;

  return (
    <SettingsPage
      title={t`Memory`}
      description={<Trans>Remember preferences and corrections across providers.</Trans>}
    >
      {props.onOpenGlobalSettings ? (
        !remote || (props.remoteSession && connectionKey) ? (
          <Button
            size="sm"
            variant="tertiary"
            onPress={() => {
              if (connectionKey) useSettingsHostStore.getState().choose(connectionKey);
              props.onOpenGlobalSettings?.();
            }}
          >
            <Trans>Memory settings</Trans>
          </Button>
        ) : null
      ) : memory === undefined ? (
        loadingPairedSettings ? (
          <div role="status" className="flex items-center gap-2 text-xs text-muted">
            <PixelLoader size="xs" aria-hidden="true" />
            <Trans>Loading memory settings…</Trans>
          </div>
        ) : (
          <p role="status" className="text-xs text-muted">
            <Trans>Settings unavailable</Trans>
          </p>
        )
      ) : (
        <MemorySettingsFields
          memory={memory}
          isDisabled={childDisabled}
          agents={oneShotAgents}
          providers={modelProviders}
          onChange={setMemorySettings}
        />
      )}
      {!canManage ? (
        <InlineAlert tone="info">
          <Trans>Memory catalog management is unavailable on this connection.</Trans>
        </InlineAlert>
      ) : (
        <SettingsSection title={t`Catalog`}>
          <ContentSurface className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Button size="sm" variant="secondary" onPress={() => setCatalogOpen(true)}>
                <Trans>Manage memories</Trans>
              </Button>
              {isLocalActions ? (
                <div className="flex flex-wrap items-center gap-2">
                  {status?.lastDreamRunId ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      isPending={undoing}
                      isDisabled={undoing || dreaming}
                      onPress={() => {
                        const runId = status.lastDreamRunId;
                        if (!runId) return;
                        setUndoing(true);
                        setStatusError(false);
                        setNotice(null);
                        void readBridge()
                          .memoryCommand({ action: "undo", runId })
                          .then(() => {
                            syncAfterChange();
                            setNotice({ kind: "info", text: t`Undid the last Dream run.` });
                            refreshStatusBestEffort();
                          })
                          .catch((err: unknown) =>
                            setNotice({
                              kind: "error",
                              text: t`Couldn't undo the last Dream run: ${friendlyError(err)}`,
                            }),
                          )
                          .finally(() => setUndoing(false));
                      }}
                    >
                      {undoing ? <PixelLoader size="xs" aria-hidden="true" /> : null}
                      {undoing ? <Trans>Undoing…</Trans> : <Trans>Undo</Trans>}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    isPending={syncing}
                    isDisabled={childDisabled || !memory?.syncEnabled || syncing}
                    onPress={() => {
                      setStatusError(false);
                      setNotice(null);
                      void syncMemoryAcrossEnvironmentsDetailed({ force: true })
                        .then((details) => {
                          const skippedList = details.skippedDisabledHosts.join(", ");
                          const failedList = details.failedHosts
                            .map((host) => host.label)
                            .join(", ");
                          if (details.onlineHosts === 0) {
                            setNotice({
                              kind: "info",
                              text: t`No online paired hosts to sync with.`,
                            });
                          } else if (
                            details.syncedHosts === 0 &&
                            details.skippedDisabledHosts.length > 0
                          ) {
                            setNotice({
                              kind: "warning",
                              text: t`Skipped ${skippedList} — memory or sync is turned off there.`,
                            });
                          } else if (details.syncedHosts > 0) {
                            const count = details.syncedHosts;
                            const parts = [
                              details.changed
                                ? count === 1
                                  ? t`Synced with 1 host; memories updated.`
                                  : t`Synced with ${count} hosts; memories updated.`
                                : count === 1
                                  ? t`Up to date with 1 host.`
                                  : t`Up to date across ${count} hosts.`,
                            ];
                            if (skippedList) {
                              parts.push(t`Skipped ${skippedList} (memory or sync off).`);
                            }
                            if (failedList) {
                              parts.push(t`Failed: ${failedList}.`);
                            }
                            setNotice({
                              kind: skippedList || failedList ? "warning" : "success",
                              text: parts.join(" "),
                            });
                          }
                          refreshStatusBestEffort();
                        })
                        .catch((err: unknown) =>
                          setNotice({
                            kind: "error",
                            text: t`Couldn't sync memories: ${friendlyError(err)}`,
                          }),
                        );
                    }}
                  >
                    <RefreshCw
                      className={`size-3.5 ${syncing ? "animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    {syncing ? <Trans>Syncing…</Trans> : <Trans>Sync now</Trans>}
                  </Button>
                  <Button
                    size="sm"
                    variant="tertiary"
                    isPending={dreaming}
                    isDisabled={childDisabled || dreaming || undoing}
                    onPress={() => {
                      setDreaming(true);
                      setStatusError(false);
                      setNotice(null);
                      void readBridge()
                        .memoryCommand({ action: "dream" })
                        .then((raw) => {
                          const report =
                            raw && typeof raw === "object" && "report" in raw
                              ? (raw as { report?: unknown }).report
                              : undefined;
                          syncAfterChange();
                          setNotice({
                            kind: "success",
                            text:
                              typeof report === "string" && report.length > 0
                                ? t`Dream finished: ${report}`
                                : t`Dream finished.`,
                          });
                          refreshStatusBestEffort();
                        })
                        .catch((err: unknown) =>
                          setNotice({
                            kind: "error",
                            text: t`Dream failed: ${friendlyError(err)}`,
                          }),
                        )
                        .finally(() => setDreaming(false));
                    }}
                  >
                    {dreaming ? (
                      <PixelLoader size="xs" aria-hidden="true" />
                    ) : (
                      <Sparkles className="size-3.5" aria-hidden="true" />
                    )}
                    {dreaming ? <Trans>Dreaming…</Trans> : <Trans>Dream now</Trans>}
                  </Button>
                </div>
              ) : null}
            </div>
            {activeProgressText ? (
              <div role="status" aria-live="polite" className="space-y-1.5 pt-0.5">
                <div className="flex items-center gap-2 text-xs text-muted">
                  <PixelLoader size="xs" aria-hidden="true" />
                  <span>{activeProgressText}</span>
                </div>
                {syncProgressFraction !== null ? (
                  <div className="h-1 w-full max-w-xs overflow-hidden rounded-full bg-default">
                    <div
                      className="h-full rounded-full bg-accent transition-[width] duration-200"
                      style={{ width: `${Math.round(syncProgressFraction * 100)}%` }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
            {isLocalActions && !activeProgressText && notice ? (
              <p
                role={notice.kind === "error" ? "alert" : "status"}
                className={`text-xs ${
                  notice.kind === "error"
                    ? "text-danger"
                    : notice.kind === "warning"
                      ? "text-warning"
                      : "text-muted"
                }`}
              >
                {notice.text}
              </p>
            ) : null}
            {status ? (
              <p className="text-xs text-muted">
                {t`${status.entryCount} memories · ${status.pendingCandidates} waiting · ${status.suggestionCount} skill suggestions`}
                {status.lastDreamSummary ? ` · ${status.lastDreamSummary}` : ""}
              </p>
            ) : null}
            {statusError ? (
              <p className="text-xs text-danger">
                <Trans>Couldn't load memory.</Trans>
              </p>
            ) : null}
          </ContentSurface>

          {catalogOpen && (
            <MemoryCatalogDialog
              connectionKey={connectionKey}
              {...(ownerProjectId ? { projectId: ownerProjectId } : {})}
              onChanged={reloadStatus}
              onClose={() => setCatalogOpen(false)}
            />
          )}
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
