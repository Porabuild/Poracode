import { useState } from "react";
import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronRight, Copy, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { desktopTitle } from "@/shared/remote/desktopLabel";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import {
  RemoteServerStatusDot,
  useRemoteServerStatusLabel,
} from "@/renderer/components/common/RemoteServerStatusDot";
import { useAsyncOperation } from "@/renderer/hooks/useAsyncOperation";
import { formatMessageTimestamp } from "@/renderer/utils/formatTime";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { selectableRemoteProjects } from "@/renderer/state/remoteServers/projectSync";
import {
  isEnvironmentServer,
  remoteConnectionKey,
  type RemoteServerRecord,
} from "@/renderer/state/remoteServers/types";
import { EnvironmentSettingsSection } from "./EnvironmentSettingsSection";
import { RemotePermissionList, useRemoteConnectionFacts } from "./RemoteConnectionDetails";
import { RemoteHostUpdateControl } from "./RemoteHostUpdateControl";
import { RemoteProjectsSection } from "./RemoteProjectsSection";
import { RemoteServerBreadcrumb } from "./RemoteServerBreadcrumb";
import { RemoteServerNameEditor } from "./RemoteServerNameEditor";
import { SETTINGS_PAGE_MAX_WIDTH_CLASS, SettingsPage } from "./SettingsForm";
import { useCopyValue } from "./useCopyValue";
import { useSettingsEscapeBack } from "./useSettingsEscapeBack";
import { useRemoveRemoteServer } from "./useRemoveRemoteServer";

function ConnectionSection(props: {
  readonly server: RemoteServerRecord;
  readonly isOnline: boolean;
}) {
  const { t } = useLingui();
  const { server } = props;
  const facts = useRemoteConnectionFacts(server);
  const copyValue = useCopyValue();
  const canUpdate =
    !isEnvironmentServer(server) &&
    server.hostCapabilities?.autoUpdate === true &&
    server.scopes.includes("projects:manage");

  return (
    <section aria-label={t`Connection details`} className="flex flex-col gap-2">
      <h2 className="text-sm font-semibold text-foreground">
        <Trans>Connection details</Trans>
      </h2>
      <ContentSurface variant="group" className="text-xs">
        {facts.map(({ id, label, value, code }) => (
          <div key={id} className="flex min-h-11 items-center gap-4 px-4 py-2">
            <span className="shrink-0 text-muted">{label}</span>
            <span
              className={`ml-auto min-w-0 break-all text-right text-foreground select-text ${code ? "font-mono" : ""}`}
            >
              {value}
            </span>
            {code ? (
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                aria-label={t`Copy ${label}`}
                className="-mr-2 -ml-2 size-7 min-h-7 min-w-7 shrink-0 text-muted"
                onPress={() => void copyValue(value, label, t`Unable to copy ${label}.`)}
              >
                <Copy className="size-3.5" />
              </Button>
            ) : null}
          </div>
        ))}
        {canUpdate ? (
          <RemoteHostUpdateControl server={server} isOnline={props.isOnline} />
        ) : server.appVersion ? (
          <div className="flex min-h-11 items-center gap-4 px-4 py-2">
            <span className="shrink-0 text-muted">
              <Trans>Version</Trans>
            </span>
            <span className="ml-auto min-w-0 break-all text-right text-foreground select-text">
              {server.appVersion}
            </span>
          </div>
        ) : null}
        <details className="group/permissions">
          <summary className="flex min-h-11 cursor-default list-none items-center gap-4 px-4 py-2 [&::-webkit-details-marker]:hidden">
            <span className="text-muted">
              <Trans>Granted permissions</Trans>
            </span>
            <span className="ml-auto tabular-nums text-foreground">{server.scopes.length}</span>
            <ChevronRight className="-ml-2 size-3.5 shrink-0 text-muted transition-transform group-open/permissions:rotate-90" />
          </summary>
          <div className="px-4 pb-3">
            <RemotePermissionList scopes={server.scopes} />
          </div>
        </details>
      </ContentSurface>
    </section>
  );
}

/** One saved connection: its projects, environments, and connection record. */
export function RemoteServerPage(props: {
  readonly server: RemoteServerRecord;
  readonly onBack: () => void;
  /** Switches to another saved connection from the breadcrumb. */
  readonly onSelect: (connectionKey: string) => void;
}) {
  const { i18n } = useLingui();
  const { server } = props;
  const connectionKey = remoteConnectionKey(server);
  const runtime = useRemoteServersStore((state) => state.runtime[connectionKey]);
  const reconnectServer = useRemoteServersStore((state) => state.reconnectServer);
  const renameServer = useRemoteServersStore((state) => state.renameServer);
  const { busy, error, run } = useAsyncOperation();
  const [renaming, setRenaming] = useState(false);
  const { requestRemove, confirmDialog } = useRemoveRemoteServer(server);

  const status = runtime?.status ?? "offline";
  const statusLabel = useRemoteServerStatusLabel(status);
  const isOnline = status === "online";
  // A brief reconnect must not drop a half-filled form, so sections stay until the host is down.
  const [hostLive, setHostLive] = useState(isOnline);
  if (status !== "connecting" && hostLive !== isOnline) setHostLive(isOnline);
  useSettingsEscapeBack(props.onBack);
  const connecting = busy || status === "connecting";
  const title = desktopTitle(server.label);
  const projects = runtime?.projects ?? [];
  const lastConnected =
    (status === "offline" || status === "error") && server.lastConnectedAt !== undefined
      ? formatMessageTimestamp(server.lastConnectedAt, i18n.locale)
      : null;
  const problem =
    error ?? (status === "error" || status === "offline" ? runtime?.message : undefined);

  return (
    <div className={`mx-auto ${SETTINGS_PAGE_MAX_WIDTH_CLASS}`}>
      <RemoteServerBreadcrumb
        connectionKey={connectionKey}
        title={title}
        onBack={props.onBack}
        onSelect={props.onSelect}
      />
      <SettingsPage
        title={title}
        description={
          <span className="flex min-w-0 items-center gap-2">
            {status === "offline" ? null : <RemoteServerStatusDot status={status} />}
            <span>{statusLabel}</span>
            {lastConnected ? (
              <span>
                · <Trans>Last connected {lastConnected}</Trans>
              </span>
            ) : null}
          </span>
        }
        actions={
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              isDisabled={renaming}
              onPress={() => setRenaming(true)}
            >
              <Pencil className="size-3.5" />
              <Trans>Rename</Trans>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              isDisabled={connecting}
              onPress={() => run(() => reconnectServer(connectionKey))}
            >
              <RefreshCw className={`size-3.5 ${connecting ? "animate-spin" : ""}`} />
              <Trans>Reconnect</Trans>
            </Button>
          </div>
        }
        bodyClassName="space-y-8"
      >
        {renaming ? (
          <RemoteServerNameEditor
            name={title}
            onSave={(name) => renameServer(connectionKey, name)}
            onClose={() => setRenaming(false)}
          />
        ) : null}
        {problem ? <InlineAlert tone="danger">{problem}</InlineAlert> : null}

        {/* The host owns both lists; while it is away only already known projects are shown. */}
        {hostLive || selectableRemoteProjects(projects).length > 0 ? (
          <RemoteProjectsSection
            desktopId={connectionKey}
            projects={projects}
            isOnline={isOnline}
            canManage={server.scopes.includes("projects:manage")}
          />
        ) : null}
        {isEnvironmentServer(server) || !hostLive ? null : (
          <EnvironmentSettingsSection
            parent={{ kind: "connection", connectionId: connectionKey }}
            parentScopes={server.scopes}
          />
        )}

        <ConnectionSection server={server} isOnline={isOnline} />

        <Button variant="danger-soft" size="sm" onPress={requestRemove}>
          <Trash2 className="size-3.5" />
          <Trans>Remove connection</Trans>
        </Button>
        {confirmDialog}
      </SettingsPage>
    </div>
  );
}
