import { lazy, Suspense, useEffect, useId, useState } from "react";
import { Button, Dropdown, Label } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  ChevronRight,
  Ellipsis,
  Laptop,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { hasClientCapability } from "@/renderer/clientRuntime";
import { useAsyncOperation } from "@/renderer/hooks/useAsyncOperation";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { remoteConnectionKey, type RemoteServerRecord } from "@/renderer/state/remoteServers/types";
import { desktopTitle } from "@/shared/remote/desktopLabel";
import { normalizePairingEndpoint, parsePairingUrlParts } from "@/shared/remote/pairingUrl";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import {
  RemoteServerStatusDot,
  useRemoteServerStatusLabel,
} from "@/renderer/components/common/RemoteServerStatusDot";
import { CompactInput } from "./CompactInput";
import { MobileRemoteServersSettings } from "./MobileRemoteServersSettings";
import { RemoteServerNameEditor } from "./RemoteServerNameEditor";
import { RemoteServerPage } from "./RemoteServerPage";
import { remoteServerAddress } from "./remoteServerAddress";
import { SettingsPage } from "./SettingsForm";
import { useRemoveRemoteServer } from "./useRemoveRemoteServer";

const SshConnectionForm = lazy(() =>
  import("./SshConnectionForm").then((module) => ({ default: module.SshConnectionForm })),
);

function RemoteServerRow({
  server,
  onOpen,
}: {
  readonly server: RemoteServerRecord;
  readonly onOpen: () => void;
}) {
  const { t } = useLingui();
  const metaId = useId();
  const connectionKey = remoteConnectionKey(server);
  const status = useRemoteServersStore((s) => s.runtime[connectionKey]?.status) ?? "offline";
  const reconnectServer = useRemoteServersStore((s) => s.reconnectServer);
  const renameServer = useRemoteServersStore((s) => s.renameServer);
  const { busy, run } = useAsyncOperation();
  const { requestRemove, confirmDialog } = useRemoveRemoteServer(server);
  const [renaming, setRenaming] = useState(false);

  const statusLabel = useRemoteServerStatusLabel(status);
  const title = desktopTitle(server.label);
  const address = remoteServerAddress(server) ?? t`Host-owned environment`;
  const Icon = server.transport?.kind === "ssh" ? Server : Laptop;

  if (renaming) {
    return (
      <div className="flex items-center gap-3 px-4 py-3">
        <Icon className="size-4 shrink-0 text-muted" />
        <RemoteServerNameEditor
          name={title}
          onSave={(name) => renameServer(connectionKey, name)}
          onClose={() => setRenaming(false)}
        />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-1 pr-3 transition-colors hover:bg-[var(--row-hover)]">
      <button
        type="button"
        aria-label={title}
        aria-describedby={metaId}
        className="flex min-w-0 flex-1 cursor-default items-center gap-3 py-3 pl-4 text-left outline-none focus-visible:focus-ring"
        onClick={onOpen}
      >
        <Icon className="size-4 shrink-0 text-muted" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{title}</span>
          <span id={metaId} className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
            {status === "offline" ? null : <RemoteServerStatusDot status={status} />}
            <span className="shrink-0">{statusLabel}</span>
            <span className="truncate">· {address}</span>
          </span>
        </span>
      </button>
      <Dropdown>
        <Button variant="ghost" size="sm" isIconOnly className="text-muted" aria-label={t`Actions`}>
          <Ellipsis className="size-4" />
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu
            aria-label={t`Actions`}
            disabledKeys={busy || status === "connecting" ? ["reconnect"] : []}
            onAction={(key) => {
              if (key === "rename") setRenaming(true);
              else if (key === "reconnect") run(() => reconnectServer(connectionKey));
              else if (key === "remove") requestRemove();
            }}
          >
            <Dropdown.Item id="rename" textValue={t`Rename`}>
              <Pencil className="size-4" />
              <Label>{t`Rename`}</Label>
            </Dropdown.Item>
            <Dropdown.Item id="reconnect" textValue={t`Reconnect`}>
              <RefreshCw className={`size-4 ${status === "connecting" ? "animate-spin" : ""}`} />
              <Label>{t`Reconnect`}</Label>
            </Dropdown.Item>
            <Dropdown.Item id="remove" textValue={t`Remove`} variant="danger">
              <Trash2 className="size-4" />
              <Label>{t`Remove`}</Label>
            </Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
      <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden="true" />
      {confirmDialog}
    </div>
  );
}

export interface RemoteServersPageProps {
  /** Connection whose page is open; `null` shows the list. */
  readonly openServerKey: string | null;
  readonly onOpenServer: (connectionKey: string | null) => void;
}

export function RemoteServersSettings(
  props: RemoteServersPageProps & {
    readonly onOpenDesktopSettings?: ((desktopId: string) => void) | undefined;
  },
) {
  const compactLayout = useCompactLayout();
  return compactLayout ? (
    <MobileRemoteServersSettings onOpenDesktopSettings={props.onOpenDesktopSettings} />
  ) : (
    <DesktopRemoteServersSettings
      openServerKey={props.openServerKey}
      onOpenServer={props.onOpenServer}
    />
  );
}

function DesktopRemoteServersSettings(props: RemoteServersPageProps) {
  const { t } = useLingui();
  const servers = useRemoteServersStore((s) => s.servers);
  const pairServer = useRemoteServersStore((s) => s.pairServer);
  const connectAll = useRemoteServersStore((s) => s.connectAll);

  // Reconnect persisted servers when the panel opens so their projects are live.
  useEffect(() => {
    void connectAll();
  }, [connectAll]);

  const [adding, setAdding] = useState<"direct" | "ssh" | null>(null);
  const [pairingUrl, setPairingUrl] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const { busy: pairing, error, run } = useAsyncOperation();
  const nativeSsh = hasClientCapability("nativeSsh");

  const canConnect = !pairing && pairingUrl.trim().length > 0;
  const onPair = () => {
    if (!canConnect) return;
    const parsed = parsePairingUrlParts(pairingUrl);
    if (!parsed) {
      setValidationError(t`Enter the pairing URL shown on your desktop.`);
      return;
    }
    setValidationError(null);
    run(async () => {
      await pairServer({
        endpoint: normalizePairingEndpoint(parsed.host ?? parsed.url.toString()),
        token: pairingUrl,
      });
      void connectAll();
      setPairingUrl("");
      setAdding(null);
    });
  };

  // A removed connection leaves a stale key behind; fall back to the list.
  const openServer = servers.find((server) => remoteConnectionKey(server) === props.openServerKey);
  if (openServer) {
    return (
      <RemoteServerPage
        key={props.openServerKey}
        server={openServer}
        onBack={() => props.onOpenServer(null)}
        onSelect={props.onOpenServer}
      />
    );
  }

  return (
    <SettingsPage
      title={t`Remote Environments`}
      actions={
        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            isDisabled={adding === "direct"}
            onPress={() => setAdding("direct")}
          >
            <Link2 className="size-4" />
            <Trans>Pair with Poracode</Trans>
          </Button>
          {nativeSsh ? (
            <Button
              variant="secondary"
              size="sm"
              isDisabled={adding === "ssh"}
              onPress={() => setAdding("ssh")}
            >
              <Plus className="size-4" />
              <Trans>Connect over SSH</Trans>
            </Button>
          ) : null}
        </div>
      }
      bodyClassName="space-y-3"
    >
      {adding === "direct" ? (
        <ContentSurface className="flex flex-col gap-2 p-3">
          <CompactInput
            value={pairingUrl}
            ariaLabel={t`Pairing URL`}
            placeholder={t`Paste pairing URL…`}
            inputMode="url"
            onChange={(value) => {
              setPairingUrl(value);
              setValidationError(null);
            }}
            onEnter={onPair}
          />
          <div className="flex items-center gap-2">
            <Button variant="tertiary" size="sm" isDisabled={!canConnect} onPress={onPair}>
              {pairing ? <PixelLoader size="sm" aria-hidden /> : <Link2 className="size-4" />}
              {pairing ? <Trans>Connecting…</Trans> : <Trans>Connect</Trans>}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted"
              isDisabled={pairing}
              onPress={() => setAdding(null)}
            >
              <Trans>Cancel</Trans>
            </Button>
            {validationError || error ? (
              <span role="alert" className="min-w-0 text-xs text-danger">
                {validationError ?? error}
              </span>
            ) : null}
          </div>
        </ContentSurface>
      ) : adding === "ssh" ? (
        <ContentSurface className="p-3">
          <Suspense fallback={<PixelLoader size="sm" aria-label={t`Loading`} />}>
            <SshConnectionForm
              onConnected={() => setAdding(null)}
              onCancel={() => setAdding(null)}
            />
          </Suspense>
        </ContentSurface>
      ) : null}

      {servers.length > 0 ? (
        <ContentSurface variant="group" className="overflow-hidden">
          {servers.map((server) => {
            const connectionKey = remoteConnectionKey(server);
            return (
              <RemoteServerRow
                key={connectionKey}
                server={server}
                onOpen={() => props.onOpenServer(connectionKey)}
              />
            );
          })}
        </ContentSurface>
      ) : adding === null ? (
        <EmptyState icon={<Server className="size-5" />} density="compact" framed>
          <Trans>No remote environments connected yet.</Trans>
        </EmptyState>
      ) : null}
    </SettingsPage>
  );
}
