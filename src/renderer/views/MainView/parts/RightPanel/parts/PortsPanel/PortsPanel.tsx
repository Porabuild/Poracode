import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button, toast } from "@heroui/react";
import { Input } from "@/renderer/components/common/Input";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Copy,
  Ellipsis,
  ExternalLink,
  Network,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Unplug,
} from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import type { ActivePortForward, DetectedPort } from "@/shared/remote";
import { isRemoteTransportFailure, RemoteClientError } from "@/shared/remote/client";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { hasClientCapability } from "@/renderer/clientRuntime";
import { ContextMenuSurface } from "@/renderer/components/common/ContextMenu";
import { BottomSheet } from "@/renderer/components/common/BottomSheet";
import { SidebarButton } from "@/renderer/components/common/SidebarButton";
import { panelHeaderIconButtonClass } from "@/renderer/components/layout/sidebarChrome";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { buildEnterUrl, buildRawTcpUrl, isDirectEndpoint } from "@/renderer/pwa/portForward";
import {
  selectBrowserBridgeServer,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import { usePortsPanelChromeStore } from "./portsPanelStore";
import { LocalPortsPanel } from "./LocalPortsPanel";

function EmptyState(props: {
  readonly icon: React.ReactNode;
  readonly title: React.ReactNode;
  readonly hint?: React.ReactNode;
  readonly action?: React.ReactNode;
}) {
  return (
    <div className="m-empty">
      <span className="m-empty__icon">{props.icon}</span>
      <strong>{props.title}</strong>
      {props.hint ? <p>{props.hint}</p> : null}
      {props.action}
    </div>
  );
}

function DetectedPortRow(props: {
  readonly port: DetectedPort;
  readonly busy: boolean;
  readonly compact: boolean;
  readonly onForward: () => void;
}) {
  const { t } = useLingui();
  const meta = props.port.label ?? (props.port.protocol === "http" ? t`Web server` : null);
  const title = `localhost:${props.port.port}`;
  if (!props.compact) {
    return (
      <SidebarButton
        className="poracode-sidebar-thread-row"
        size="xs"
        density="compact"
        isDisabled={props.busy}
        icon={
          props.busy ? (
            <PixelLoader size="xs" aria-hidden />
          ) : (
            <Plug className="size-3.5 shrink-0" />
          )
        }
        label={title}
        {...(meta ? { suffix: <span className="text-[11px] text-muted">{meta}</span> } : {})}
        onPress={props.onForward}
      />
    );
  }
  return (
    <button type="button" className="m-thread-row" disabled={props.busy} onClick={props.onForward}>
      <Plug className="size-4 shrink-0 text-muted" />
      <span className="m-thread-row__body">
        <span className="m-thread-row__title">{title}</span>
        {meta ? (
          <span className="m-thread-row__meta">
            <span className="m-thread-row__meta-item">{meta}</span>
          </span>
        ) : null}
      </span>
      <span className="m-thread-row__side">
        {props.busy ? <PixelLoader size="sm" aria-hidden /> : null}
      </span>
    </button>
  );
}

function ActiveForwardRow(props: {
  readonly forward: ActivePortForward;
  readonly meta: string;
  readonly opening: boolean;
  readonly compact: boolean;
  readonly onOpen: () => void;
  readonly onActions: (position?: { x: number; y: number }) => void;
}) {
  const { t } = useLingui();
  const longPressHandlers = useLongPress(props.onActions);
  if (!props.compact) {
    return (
      <SidebarButton
        className="poracode-sidebar-thread-row"
        size="xs"
        density="compact"
        icon={
          props.opening ? (
            <PixelLoader size="xs" aria-hidden />
          ) : (
            <PlugZap className="size-3.5 shrink-0" />
          )
        }
        label={<Trans>Port {props.forward.targetPort}</Trans>}
        suffix={
          <button
            type="button"
            className={panelHeaderIconButtonClass}
            aria-label={t`Actions`}
            onClick={(event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              props.onActions({ x: rect.right, y: rect.bottom });
            }}
          >
            <Ellipsis className="size-3.5" />
          </button>
        }
        onPress={props.onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onActions({ x: event.clientX, y: event.clientY });
        }}
      />
    );
  }
  return (
    <div className="m-thread-row">
      <button
        type="button"
        className="flex min-w-0 flex-1 self-stretch items-center gap-2.5 text-left"
        onClick={props.onOpen}
        {...longPressHandlers}
      >
        {props.opening ? (
          <PixelLoader size="sm" className="text-muted" aria-hidden />
        ) : (
          <PlugZap className="size-4 shrink-0 text-muted" />
        )}
        <span className="m-thread-row__body">
          <span className="m-thread-row__title">
            <Trans>Port {props.forward.targetPort}</Trans>
          </span>
          <span className="m-thread-row__meta">
            <span className="m-thread-row__meta-item">{props.meta}</span>
          </span>
        </span>
      </button>
      <span className="m-thread-row__side">
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          className="size-7 min-w-0"
          aria-label={t`Actions`}
          onPress={() => props.onActions()}
        >
          <Ellipsis className="size-3.5" />
        </Button>
      </span>
    </div>
  );
}

export function PortsPanel() {
  return hasClientCapability("nativeShell") ? <LocalPortsPanel /> : <ForwardedPortsPanel />;
}

function ForwardedPortsPanel() {
  const { t } = useLingui();
  const compact = useCompactLayout();
  const server = useRemoteServersStore(
    (state) => selectBrowserBridgeServer(state) ?? state.servers[0],
  );
  const withClient = useRemoteServersStore((state) => state.withClient);
  const [detected, setDetected] = useState<readonly DetectedPort[]>([]);
  const [forwards, setForwards] = useState<readonly ActivePortForward[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyPort, setBusyPort] = useState<number | null>(null);
  const [openingForwardId, setOpeningForwardId] = useState<string | null>(null);
  const [copyingForwardId, setCopyingForwardId] = useState<string | null>(null);
  const [stoppingForwardId, setStoppingForwardId] = useState<string | null>(null);
  const [actionForward, setActionForward] = useState<ActivePortForward | null>(null);
  const [actionPosition, setActionPosition] = useState<{ x: number; y: number } | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualPort, setManualPort] = useState("");
  const loadGeneration = useRef(0);
  const refreshVersion = usePortsPanelChromeStore((state) => state.refreshVersion);
  const manualForwardVersion = usePortsPanelChromeStore((state) => state.manualForwardVersion);

  const hasScope = server?.scopes.includes("ports:forward") ?? false;
  const canUse = server !== undefined && hasScope;
  const direct = server ? isDirectEndpoint(server.endpoint) : false;
  const host = server ? new URL(server.endpoint).hostname : "";

  const browserUnavailable = t`Browser forwarding isn't set up on this desktop.`;

  function describeError(error: unknown): string {
    if (error instanceof RemoteClientError) {
      if (error.status === 404) return t`Update Poracode on your desktop to use port forwarding.`;
      if (error.code === "ports_unavailable") {
        return t`Port forwarding isn't available on this desktop.`;
      }
      if (error.code === "forward_browser_unavailable") return browserUnavailable;
    }
    return friendlyError(error);
  }

  function load(attempt = 0) {
    if (!server || !canUse) return;
    const desktopId = remoteConnectionKey(server);
    const generation = ++loadGeneration.current;
    setLoading(true);
    usePortsPanelChromeStore.getState().setLoading(true);
    setNotice(null);
    void withClient(desktopId, (client) => client.listPorts())
      .then((next) => {
        if (loadGeneration.current !== generation) return;
        setDetected(next.detected);
        setForwards(next.forwards);
        setLoaded(true);
      })
      .catch((error: unknown) => {
        if (loadGeneration.current !== generation) return;
        if (attempt === 0 && isRemoteTransportFailure(error)) {
          setTimeout(() => {
            if (loadGeneration.current === generation) load(1);
          }, 500);
          return;
        }
        setNotice(describeError(error));
      })
      .finally(() => {
        if (loadGeneration.current !== generation) return;
        setLoading(false);
        usePortsPanelChromeStore.getState().setLoading(false);
      });
  }

  const serverConnectionKey = server ? remoteConnectionKey(server) : undefined;
  const resetAndLoadForServer = useEffectEvent((enabled: boolean) => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      setDetected([]);
      setForwards([]);
      setNotice(null);
      setLoaded(false);
      if (enabled) load();
    });
    return () => {
      cancelled = true;
      loadGeneration.current += 1;
    };
  });

  useEffect(() => {
    void serverConnectionKey;
    return resetAndLoadForServer(canUse);
  }, [serverConnectionKey, canUse]);

  const refreshPorts = useEffectEvent((version: number) => {
    if (version === 0) return undefined;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) load();
    });
    return () => {
      cancelled = true;
    };
  });

  useEffect(() => refreshPorts(refreshVersion), [refreshVersion]);

  useEffect(() => {
    if (manualForwardVersion === 0) return undefined;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) setManualOpen(true);
    });
    return () => {
      cancelled = true;
    };
  }, [manualForwardVersion]);

  useEffect(
    () => () => {
      usePortsPanelChromeStore.getState().setLoading(false);
    },
    [],
  );

  function openForwardUrl(url: string): void {
    void readBridge()
      .openExternal(url)
      .catch((error: unknown) => toast.danger(friendlyError(error)));
  }

  // Browser entry only ever opens the fresh server-issued enter URL. When the
  // host doesn't issue one there is no raw-HTTP fallback — the forward stays
  // active and the definitive reason is surfaced instead.
  function openForwardTarget(enterPath: string | undefined): void {
    if (!server) return;
    if (server.browserForwardAvailable === true && enterPath) {
      openForwardUrl(buildEnterUrl(server.endpoint, enterPath));
      return;
    }
    toast.warning(browserUnavailable);
  }

  function startForward(targetPort: number): void {
    if (!server) return;
    setBusyPort(targetPort);
    void withClient(remoteConnectionKey(server), (client) => client.startPortForward(targetPort))
      .then((result) => {
        loadGeneration.current++;
        setForwards((current) => [
          ...current.filter(
            (forward) => forward.id !== result.forward.id && forward.targetPort !== targetPort,
          ),
          result.forward,
        ]);
        openForwardTarget(result.enterPath);
        load();
      })
      .catch((error: unknown) => toast.danger(describeError(error)))
      .finally(() => setBusyPort(null));
  }

  function stopForward(forward: ActivePortForward): void {
    if (!server) return;
    setStoppingForwardId(forward.id);
    void withClient(remoteConnectionKey(server), (client) => client.stopPortForward(forward.id))
      .then(() => {
        loadGeneration.current++;
        setForwards((current) => current.filter((entry) => entry.id !== forward.id));
        setActionForward(null);
        load();
      })
      .catch((error: unknown) => toast.danger(describeError(error)))
      .finally(() => setStoppingForwardId(null));
  }

  function openActiveForward(forward: ActivePortForward): void {
    if (!server) return;
    if (server.browserForwardAvailable !== true) {
      toast.warning(browserUnavailable);
      return;
    }
    setOpeningForwardId(forward.id);
    void withClient(remoteConnectionKey(server), (client) => client.enterPortForward(forward.id))
      .then((result) => openForwardTarget(result.enterPath))
      .catch((error: unknown) => {
        if (error instanceof RemoteClientError && error.code === "forward_not_found") {
          load();
          return;
        }
        if (error instanceof RemoteClientError && error.code === "forward_browser_unavailable") {
          toast.warning(describeError(error));
          return;
        }
        toast.danger(describeError(error));
      })
      .finally(() => setOpeningForwardId(null));
  }

  function copyForwardUrl(forward: ActivePortForward): void {
    if (!server) return;
    if (server.browserForwardAvailable !== true) {
      toast.warning(browserUnavailable);
      return;
    }
    setCopyingForwardId(forward.id);
    void withClient(remoteConnectionKey(server), (client) => client.enterPortForward(forward.id))
      .then((result) =>
        navigator.clipboard.writeText(buildEnterUrl(server.endpoint, result.enterPath)),
      )
      .then(() => toast.success(t`Copied`))
      .catch((error: unknown) => {
        if (error instanceof RemoteClientError && error.code === "forward_not_found") {
          load();
          return;
        }
        if (error instanceof RemoteClientError && error.code === "forward_browser_unavailable") {
          toast.warning(describeError(error));
          return;
        }
        toast.danger(describeError(error));
      })
      .finally(() => setCopyingForwardId(null));
  }

  // Explicit, separately labeled raw-TCP copy. Never used by Open; only
  // meaningful on a direct endpoint where the desktop's LAN address is real.
  // The forwarded listener is ticket-gated (Gate 6), so the copy re-mints the
  // connect credential via the idempotent forward call and includes it on a
  // second line — a raw client presents it as its first LF-terminated line.
  function copyRawForwardAddress(forward: ActivePortForward): void {
    if (!server) return;
    setCopyingForwardId(forward.id);
    void withClient(remoteConnectionKey(server), (client) =>
      client.startPortForward(forward.targetPort),
    )
      .then((result) =>
        navigator.clipboard.writeText(
          `${buildRawTcpUrl(host, forward.listenPort)}\n${result.connectTicket}`,
        ),
      )
      .then(() =>
        toast.success(
          t`Copied raw TCP address + connect ticket (LAN only) — send the ticket as the first line.`,
        ),
      )
      .catch((error: unknown) => toast.danger(friendlyError(error)))
      .finally(() => setCopyingForwardId(null));
  }

  const visibleDetected = detected.filter(
    (port) => !forwards.some((forward) => forward.targetPort === port.port),
  );
  const showDetectedSection = visibleDetected.length > 0 || forwards.length === 0;
  const manualPortNumber = Number(manualPort);
  const manualPortValid =
    manualPort.trim() !== "" &&
    Number.isInteger(manualPortNumber) &&
    manualPortNumber >= 1 &&
    manualPortNumber <= 65535;

  return (
    <div
      className={`m-page-content relative flex h-full min-h-0 flex-col overflow-y-auto ${compact ? "px-3 pb-3 pt-1" : "p-2"}`}
    >
      <div className={`flex min-h-full flex-col ${compact ? "m-page--fab gap-3" : "gap-1"}`}>
        <p className={`text-xs text-muted ${compact ? "" : "px-2 pb-1"}`}>
          <Trans>Dev servers listening on your desktop's localhost.</Trans>
        </p>

        {!server ? (
          <EmptyState
            icon={<Plug className="size-5" />}
            title={<Trans>No desktop connection</Trans>}
            hint={<Trans>Pair a desktop from Connections to forward its ports.</Trans>}
          />
        ) : !hasScope ? (
          <EmptyState
            icon={<Plug className="size-5" />}
            title={<Trans>Port forwarding isn't enabled</Trans>}
            hint={<Trans>Re-pair this connection to grant access to port forwarding.</Trans>}
          />
        ) : notice ? (
          <EmptyState
            icon={<Plug className="size-5" />}
            title={<Trans>Can't load ports</Trans>}
            hint={notice}
            action={
              <Button size="sm" variant="secondary" onPress={() => load()}>
                <Trans>Retry</Trans>
              </Button>
            }
          />
        ) : loading && !loaded ? (
          <EmptyState
            icon={<PixelLoader size="md" aria-hidden />}
            title={<Trans>Looking for dev servers…</Trans>}
          />
        ) : (
          <>
            {forwards.length > 0 ? (
              <section className={`flex flex-col ${compact ? "gap-1.5" : "gap-0.5"}`}>
                <h2 className="px-2 text-[11px] font-semibold uppercase tracking-wide text-muted">
                  <Trans>Active forwards</Trans>
                </h2>
                {forwards.map((forward) => (
                  <ActiveForwardRow
                    key={forward.id}
                    forward={forward}
                    compact={compact}
                    meta={t`localhost:${forward.targetPort} on desktop`}
                    opening={openingForwardId === forward.id}
                    onOpen={() => openActiveForward(forward)}
                    onActions={(position) => {
                      setActionForward(forward);
                      setActionPosition(position ?? null);
                    }}
                  />
                ))}
              </section>
            ) : null}

            {showDetectedSection ? (
              <section className={`flex flex-col ${compact ? "gap-1.5" : "gap-0.5"}`}>
                <h2 className="px-2 text-[11px] font-semibold uppercase tracking-wide text-muted">
                  <Trans>Detected</Trans>
                </h2>
                {visibleDetected.length > 0 ? (
                  visibleDetected.map((port) => (
                    <DetectedPortRow
                      key={port.port}
                      port={port}
                      compact={compact}
                      busy={busyPort === port.port}
                      onForward={() => startForward(port.port)}
                    />
                  ))
                ) : (
                  <EmptyState
                    icon={<Plug className="size-5" />}
                    title={<Trans>No dev servers detected</Trans>}
                    hint={<Trans>Start a dev server on your desktop, then tap refresh.</Trans>}
                  />
                )}
              </section>
            ) : null}
          </>
        )}
      </div>

      {compact ? (
        <MobileCircleButton
          aria-label={t`Refresh`}
          className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] left-[var(--m-page-inline)] z-40"
          isDisabled={!canUse || loading}
          onPress={() => load()}
        >
          {loading ? <PixelLoader size="sm" aria-hidden /> : <RefreshCw className="size-4" />}
        </MobileCircleButton>
      ) : null}

      {compact && canUse ? (
        <MobileCircleButton
          aria-label={t`Forward a port`}
          className="m-page-edge-action fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-4 z-40"
          onPress={() => setManualOpen(true)}
        >
          <Plus className="size-5" />
        </MobileCircleButton>
      ) : null}

      {actionForward && !compact ? (
        <ContextMenuSurface
          position={actionPosition}
          items={[
            {
              id: "open",
              label: t`Open in browser`,
              icon: <ExternalLink className="size-4" />,
              isDisabled: openingForwardId === actionForward.id,
            },
            {
              id: "copy",
              label: t`Copy link`,
              icon: <Copy className="size-4" />,
              isDisabled: copyingForwardId === actionForward.id,
            },
            ...(direct
              ? [{ id: "raw", label: t`Copy raw address`, icon: <Network className="size-4" /> }]
              : []),
            {
              id: "stop",
              label: t`Stop forwarding`,
              icon: <Unplug className="size-4" />,
              variant: "danger",
              isDisabled: stoppingForwardId === actionForward.id,
            },
          ]}
          onClose={() => setActionForward(null)}
          onAction={(key) => {
            if (key === "open") openActiveForward(actionForward);
            if (key === "copy") copyForwardUrl(actionForward);
            if (key === "raw") copyRawForwardAddress(actionForward);
            if (key === "stop") stopForward(actionForward);
          }}
        />
      ) : null}

      {actionForward && compact ? (
        <BottomSheet
          label={t`Port ${actionForward.targetPort}`}
          closeLabel={t`Close forward actions`}
          onClose={() => setActionForward(null)}
        >
          <div className="m-sheet-head">
            <span>{t`Port ${actionForward.targetPort}`}</span>
          </div>
          <div className="m-sheet-list">
            <SidebarButton
              icon={<ExternalLink className="size-4" />}
              label={t`Open in browser`}
              isDisabled={openingForwardId === actionForward.id}
              onPress={() => {
                const forward = actionForward;
                setActionForward(null);
                openActiveForward(forward);
              }}
            />
            <SidebarButton
              icon={<Copy className="size-4" />}
              label={t`Copy link`}
              isDisabled={copyingForwardId === actionForward.id}
              onPress={() => copyForwardUrl(actionForward)}
            />
            {direct ? (
              <SidebarButton
                icon={<Network className="size-4" />}
                label={t`Copy raw address`}
                onPress={() => copyRawForwardAddress(actionForward)}
              />
            ) : null}
            <SidebarButton
              icon={<Unplug className="size-4 text-danger" />}
              label={<span className="text-danger">{t`Stop forwarding`}</span>}
              isDisabled={stoppingForwardId === actionForward.id}
              onPress={() => stopForward(actionForward)}
            />
          </div>
        </BottomSheet>
      ) : null}

      {manualOpen ? (
        <BottomSheet
          label={t`Forward a port`}
          closeLabel={t`Close forward a port`}
          onClose={() => setManualOpen(false)}
        >
          <div className="m-sheet-head">
            <span>{t`Forward a port`}</span>
          </div>
          <div className="flex flex-col gap-3 px-0.5 pb-1">
            <p className="text-xs leading-5 text-muted">
              <Trans>Enter the port a dev server on your desktop is listening on.</Trans>
            </p>
            <Input
              aria-label={t`Port`}
              value={manualPort}
              type="number"
              inputMode="numeric"
              min={1}
              max={65535}
              placeholder={t`3000`}
              onChange={(event) => setManualPort(event.currentTarget.value)}
            />
            <Button
              fullWidth
              variant="tertiary"
              isDisabled={!manualPortValid}
              onPress={() => {
                startForward(manualPortNumber);
                setManualPort("");
                setManualOpen(false);
              }}
            >
              <Plug className="size-4" />
              <Trans>Forward</Trans>
            </Button>
          </div>
        </BottomSheet>
      ) : null}
    </div>
  );
}
