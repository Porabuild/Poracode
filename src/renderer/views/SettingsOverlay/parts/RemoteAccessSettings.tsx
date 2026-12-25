import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ExternalLink } from "lucide-react";
import { readBridge } from "@/renderer/bridge";
import { Input, PixelLoader, ToggleSwitch } from "@/renderer/components/common";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type { RemoteAccessTailscaleStatus } from "@/shared/ipc";
import type { RemoteAccessPairingInfo } from "@/shared/remote";
import { CopyValueRow, PairingReady, pairingExpiryMs } from "./RemoteAccessPairingCard";
import { useCopyValue } from "./useCopyValue";
import { ManagedHostEnvironmentsSection } from "./ManagedHostEnvironmentsSection";
import { SettingRow, SettingsPage } from "./SettingsForm";

interface PairingViewState {
  readonly info: RemoteAccessPairingInfo | null;
  readonly error: string | null;
}

async function readPairingViewState(): Promise<PairingViewState> {
  const info = await readBridge().getRemoteAccessPairing();
  return pairingViewStateFromInfo(info);
}

function pairingViewStateFromInfo(info: RemoteAccessPairingInfo): PairingViewState {
  return { info, error: null };
}

function friendlyError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function addressInUsePort(error: unknown): string | null {
  if (!(error instanceof Error) || !error.message.includes("EADDRINUSE")) return null;
  return /:(\d+)\b/.exec(error.message)?.[1] ?? null;
}

function RemoteAccessSwitch(props: {
  status: RemoteAccessPairingInfo["status"] | null;
  isDisabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const { t } = useLingui();
  const enabled = props.status === "ready" || props.status === "starting";

  return (
    <ToggleSwitch
      isSelected={enabled}
      isDisabled={props.isDisabled}
      aria-label={t`Remote Access`}
      onChange={props.onChange}
    />
  );
}

function RemoteAccessHeaderDescription(props: {
  status: RemoteAccessPairingInfo["status"] | null;
}) {
  const { t } = useLingui();
  const statusLabel =
    props.status === "ready" ? t`Online` : props.status === "starting" ? t`Starting` : t`Off`;
  const lanAllowed = useSharedSettings((settings) => settings.remoteAccessLanAllowed);
  const body =
    props.status === "ready" && lanAllowed
      ? t`Devices can pair while this desktop is reachable on your local network. Connections use HTTP unless TLS is configured; use only on trusted networks.`
      : props.status === "starting"
        ? t`The desktop server is still coming online.`
        : props.status === "disabled"
          ? t`Turn on remote access to show a pairing code.`
          : t`Pair a phone, tablet, or browser with this desktop.`;
  const statusClass =
    props.status === "ready"
      ? "bg-emerald-400"
      : props.status === "starting"
        ? "bg-accent"
        : "bg-muted/60";

  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {props.status ? (
        <span className="inline-flex items-center gap-1.5">
          <span className={`size-1.5 rounded-full ${statusClass}`} />
          {statusLabel}
        </span>
      ) : null}
      <span>{body}</span>
    </span>
  );
}

/** Mint the next code this long before the current one lapses. */
const PAIRING_ROTATE_LEAD_MS = 60_000;

/** True when `value` parses as an http/https URL with no path, query, or hash. */
function isOriginOnlyUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.pathname !== "/" && url.pathname !== "") return false;
    return !url.search && !url.hash;
  } catch {
    return false;
  }
}

function tailscaleHint(
  status: RemoteAccessTailscaleStatus | null,
  labels: {
    checking: string;
    notInstalled: string;
    notRunning: string;
    needsLogin: string;
    ready: string;
  },
): string {
  if (!status) return labels.checking;
  switch (status.daemon) {
    case "not-installed":
      return labels.notInstalled;
    case "not-running":
      return labels.notRunning;
    case "needs-login":
      return labels.needsLogin;
    case "error":
      return status.message ?? labels.notRunning;
    case "running":
      return labels.ready;
  }
}

/**
 * Probe the Tailscale daemon status once. Module scope (not a hook closure)
 * so the polling effect and the action handlers can share it without dep
 * arrays: the setter and the in-flight flag are both stable. Keeps the last
 * known status on a transient probe failure.
 */
async function fetchTailscaleStatus(
  setStatus: (status: RemoteAccessTailscaleStatus | null) => void,
  inFlightRef: RefObject<boolean>,
): Promise<void> {
  if (inFlightRef.current) return;
  inFlightRef.current = true;
  try {
    setStatus(await readBridge().getRemoteAccessTailscaleStatus());
  } catch {
    // Keep the last known status on a transient probe failure.
  } finally {
    inFlightRef.current = false;
  }
}

/**
 * Secure-URL configuration for the running remote-access server: a Tailscale
 * HTTPS toggle (disabled with a hint until the local daemon is running) plus a
 * custom public base URL. Both persist their setting and restart the server so
 * the advertised pairing URL updates; the new pairing info is bubbled up so the
 * QR / endpoint refresh in place.
 */
function RemoteAccessAdvanced(props: {
  onPairingChanged: (info: RemoteAccessPairingInfo) => void;
}) {
  const { t } = useLingui();
  const savedTailscaleEnabled = useSharedSettings((state) => state.remoteAccessTailscaleHttps);
  // The switch moves when pressed; the host's answer, which can take a network
  // round trip on a remote client, only confirms it or puts the saved value back.
  const [requestedTailscale, setRequestedTailscale] = useState<boolean | null>(null);
  const tailscaleEnabled = requestedTailscale ?? savedTailscaleEnabled;
  const isTogglingTailscale = requestedTailscale !== null;
  const advertisedUrl = useSharedSettings((state) => state.remoteAccessAdvertisedUrl);
  const [status, setStatus] = useState<RemoteAccessTailscaleStatus | null>(null);
  const [isStartingTailscale, setIsStartingTailscale] = useState(false);
  const [urlDraft, setUrlDraft] = useState(advertisedUrl);
  const [isSavingUrl, setIsSavingUrl] = useState(false);

  // Poll the daemon so lifecycle transitions (app launched, logged in, HTTPS
  // provisioned) surface live without reopening Settings. The immediate
  // re-poll after an action is an event that calls the same module helper
  // directly (rather than a trigger dep): the 5s cadence keeps its phase and
  // at most one extra probe follows an action.
  const pollInFlightRef = useRef(false);
  useEffect(() => {
    void fetchTailscaleStatus(setStatus, pollInFlightRef);
    const timer = setInterval(() => void fetchTailscaleStatus(setStatus, pollInFlightRef), 5_000);
    return () => {
      clearInterval(timer);
    };
  }, []);

  const triggerStatusRefresh = () => void fetchTailscaleStatus(setStatus, pollInFlightRef);

  // Reflect external changes (e.g. a remote client editing the URL) into the
  // draft. Derived from `advertisedUrl`, so adjust during render.
  const [prevAdvertisedUrl, setPrevAdvertisedUrl] = useState(advertisedUrl);
  if (prevAdvertisedUrl !== advertisedUrl) {
    setPrevAdvertisedUrl(advertisedUrl);
    setUrlDraft(advertisedUrl);
  }

  const daemonReady = status?.daemon === "running";
  const hint = tailscaleHint(status, {
    checking: t`Checking Tailscale…`,
    notInstalled: t`Install Tailscale to enable HTTPS access through MagicDNS.`,
    notRunning: t`Start Tailscale to enable HTTPS access through MagicDNS.`,
    needsLogin: t`Log in to Tailscale to enable HTTPS access through MagicDNS.`,
    ready: tailscaleEnabled
      ? t`Ready. New pairing codes will advertise the Tailscale HTTPS URL when serve is active.`
      : t`Ready. Turn this on to advertise the Tailscale HTTPS URL in new pairing codes.`,
  });

  const launchTailscale = async () => {
    setIsStartingTailscale(true);
    try {
      const result = await readBridge().startTailscale();
      if (result.ok) {
        triggerStatusRefresh();
      } else {
        toast.danger(result.message ?? t`Unable to start Tailscale.`);
      }
    } catch (error) {
      toast.danger(friendlyError(error, t`Unable to start Tailscale.`));
    } finally {
      setIsStartingTailscale(false);
    }
  };

  const copyValue = useCopyValue();

  const toggleTailscale = async (enabled: boolean) => {
    setRequestedTailscale(enabled);
    try {
      const info = await readBridge().setRemoteAccessTailscaleHttps({ enabled });
      props.onPairingChanged(info);
      const next = await readBridge().getRemoteAccessTailscaleStatus();
      setStatus(next);
      if (enabled && !next.serveActive && next.message) {
        toast.danger(next.message);
      }
    } catch (error) {
      toast.danger(friendlyError(error, t`Unable to update Tailscale HTTPS.`));
      void readBridge()
        .getRemoteAccessTailscaleStatus()
        .then(setStatus)
        .catch(() => {});
    } finally {
      setRequestedTailscale(null);
    }
  };

  const saveUrl = async () => {
    const trimmed = urlDraft.trim();
    if (trimmed === advertisedUrl) return;
    if (trimmed && !isOriginOnlyUrl(trimmed)) {
      toast.danger(t`Enter a full origin URL like https://code.example.com, with no path.`);
      return;
    }
    setIsSavingUrl(true);
    try {
      const info = await readBridge().setRemoteAccessAdvertisedUrl({ url: trimmed });
      props.onPairingChanged(info);
      toast.success(t`Public URL updated.`);
    } catch (error) {
      toast.danger(friendlyError(error, t`Unable to update the public URL.`));
      setUrlDraft(advertisedUrl);
    } finally {
      setIsSavingUrl(false);
    }
  };

  return (
    <div className="space-y-4 border-t border-border/60 pt-6">
      <SettingRow
        title={t`Tailscale HTTPS`}
        description={t`Optional. Enabling this runs tailscale serve for the remote access port, then new pairing codes use your tailnet's HTTPS MagicDNS URL. Leave it off to use the LAN address or Public URL below.`}
      >
        <ToggleSwitch
          isSelected={tailscaleEnabled}
          // Stays operable while enabled even if the daemon went away, so the
          // user can always turn the setting off.
          isDisabled={(!daemonReady && !tailscaleEnabled) || isTogglingTailscale}
          aria-label={t`Tailscale HTTPS`}
          onChange={(enabled) => void toggleTailscale(enabled)}
        />
      </SettingRow>
      <p className="-mt-2 text-xs text-muted">{hint}</p>
      {status?.daemon === "not-installed" ? (
        <Button
          size="sm"
          variant="tertiary"
          className="-mt-2"
          onPress={() => void readBridge().openExternal("https://tailscale.com/download")}
        >
          <ExternalLink className="size-3.5" />
          <Trans>Install Tailscale</Trans>
        </Button>
      ) : status?.daemon === "not-running" || status?.daemon === "needs-login" ? (
        <Button
          size="sm"
          variant="tertiary"
          className="-mt-2"
          isDisabled={isStartingTailscale}
          onPress={() => void launchTailscale()}
        >
          {isStartingTailscale ? <PixelLoader size="sm" /> : null}
          {status.daemon === "not-running" ? (
            <Trans>Start Tailscale</Trans>
          ) : (
            <Trans>Open Tailscale</Trans>
          )}
        </Button>
      ) : null}
      {status?.serveActive && status.httpsUrl ? (
        <CopyValueRow
          label={t`Tailscale URL`}
          value={status.httpsUrl}
          copyLabel={t`Copy Tailscale URL`}
          failureMessage={t`Unable to copy Tailscale URL.`}
          onCopy={(value, label, failureMessage) => void copyValue(value, label, failureMessage)}
        />
      ) : null}
      <SettingRow
        title={t`Public URL`}
        description={
          <Trans>
            Advertise a custom base URL, e.g. a reverse proxy or tunnel. Leave empty for automatic.
          </Trans>
        }
      >
        <div className="flex w-[320px] shrink-0 items-center gap-2">
          <Input
            aria-label={t`Public URL`}
            className="min-w-0 flex-1 font-mono text-xs"
            placeholder="https://code.example.com"
            value={urlDraft}
            disabled={isSavingUrl}
            onChange={(event) => setUrlDraft(event.target.value)}
            onBlur={() => void saveUrl()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void saveUrl();
              }
            }}
          />
        </div>
      </SettingRow>
    </div>
  );
}

/**
 * Mobile push pipeline settings. The desktop's `PushCoordinator` maps
 * `thread-state` transitions to APNs pushes / Live Activity updates for paired
 * iOS devices; these two switches gate that entirely and control whether
 * conversation titles leave the device through Apple's push service.
 */
function RemotePushSection() {
  const { t } = useLingui();
  const pushEnabled = useSharedSettings((state) => state.remotePushEnabled);
  const setPushEnabled = useSharedSettings((state) => state.setRemotePushEnabled);
  const redactContent = useSharedSettings((state) => state.remotePushRedactContent);
  const setRedactContent = useSharedSettings((state) => state.setRemotePushRedactContent);

  return (
    <div className="space-y-4 border-t border-border/60 pt-6">
      <SettingRow
        title={t`Mobile push notifications`}
        description={
          <Trans>
            Push updates to paired mobile devices when threads finish or need you, even when the app
            is closed.
          </Trans>
        }
      >
        <ToggleSwitch
          isSelected={pushEnabled}
          aria-label={t`Mobile push notifications`}
          onChange={setPushEnabled}
        />
      </SettingRow>
      <SettingRow
        title={t`Redact notification content`}
        description={
          <Trans>
            Send generic text instead of conversation titles through Apple&apos;s push service.
          </Trans>
        }
      >
        <ToggleSwitch
          isSelected={redactContent}
          isDisabled={!pushEnabled}
          aria-label={t`Redact notification content`}
          onChange={setRedactContent}
        />
      </SettingRow>
    </div>
  );
}

export function RemoteAccessSettings() {
  const { t } = useLingui();
  const [state, setState] = useState<PairingViewState>({
    info: null,
    error: null,
  });
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isToggling, setIsToggling] = useState(false);
  const lanAllowed = useSharedSettings((settings) => settings.remoteAccessLanAllowed);
  const [isTogglingLan, setIsTogglingLan] = useState(false);
  const toggleLan = async (enabled: boolean) => {
    setIsTogglingLan(true);
    try {
      const info = await readBridge().setRemoteAccessLanEnabled({ enabled });
      setState(pairingViewStateFromInfo(info));
    } catch (error) {
      toast.danger(friendlyError(error, t`Unable to update local network access.`));
      setState(
        await readPairingViewState().catch(() => ({
          info: null,
          error: friendlyError(error, t`Unable to update local network access.`),
        })),
      );
    } finally {
      setIsTogglingLan(false);
    }
  };

  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
  const [pairingPreset, setPairingPreset] = useState<"operator" | "viewer">("operator");
  const isLoading = state.info === null && state.error === null;

  useEffect(() => {
    let cancelled = false;
    let pairingChanged = false;
    const unsubscribe = readBridge().onRemoteAccessPairingChanged((info) => {
      pairingChanged = true;
      setState(pairingViewStateFromInfo(info));
    });
    async function loadInitialPairing() {
      try {
        const next = await readPairingViewState();
        if (!cancelled && !pairingChanged) {
          setState(next);
        }
      } catch (error) {
        if (!cancelled && !pairingChanged) {
          setState({
            info: null,
            error: friendlyError(error, t`Unable to load remote access pairing.`),
          });
        }
      }
    }
    void loadInitialPairing();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [t]);

  // The code on screen is one-time and short-lived, but the server mints it once
  // at startup — so a panel opened hours later would show a credential the
  // desktop has already dropped, and pairing would fail with "Invalid pairing
  // token" as if the desktop were unreachable. Keep the displayed code inside
  // its own advertised window: rotating re-runs this with the new expiry, which
  // schedules the next mint. A code that is still fresh is left alone.
  const pairingExpiresAt = state.info?.status === "ready" ? state.info.pairingExpiresAt : undefined;
  useEffect(() => {
    if (!pairingExpiresAt) return;
    let cancelled = false;
    const rotate = async () => {
      try {
        const info = await readBridge().refreshRemoteAccessPairing({
          preset: pairingPreset,
        });
        if (!cancelled) setState(pairingViewStateFromInfo(info));
      } catch {
        // Keep the current code on a transient failure; "New code" still works.
      }
    };
    // An already-lapsed code mints immediately (zero delay); a fresh one waits.
    const timer = setTimeout(
      () => void rotate(),
      Math.max(0, pairingExpiryMs(pairingExpiresAt) - PAIRING_ROTATE_LEAD_MS - Date.now()),
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pairingExpiresAt, pairingPreset]);

  const refresh = async (preset: "operator" | "viewer" = pairingPreset) => {
    setIsRefreshing(true);
    try {
      const info = await readBridge().refreshRemoteAccessPairing({ preset });
      setState(pairingViewStateFromInfo(info));
    } catch (error) {
      const message = friendlyError(error, t`Unable to load remote access pairing.`);
      setState({ info: null, error: message });
      toast.danger(message);
    } finally {
      setIsRefreshing(false);
    }
  };

  const revokeSession = async (sessionId: string) => {
    setRevokingSessionId(sessionId);
    try {
      const result = await readBridge().revokeRemoteAccessSession({ sessionId });
      if (result.revoked) {
        toast.success(t`Remote session revoked.`);
      } else {
        toast.danger(t`That remote session was already gone.`);
      }
      setState(await readPairingViewState());
    } catch (error) {
      toast.danger(friendlyError(error, t`Unable to revoke remote session.`));
    } finally {
      setRevokingSessionId(null);
    }
  };

  const toggleRemoteAccess = async (enabled: boolean) => {
    setIsToggling(true);
    setState((current) => ({
      ...current,
      info: enabled ? { status: "starting" } : { status: "disabled" },
      error: null,
    }));
    try {
      const info = await readBridge().setRemoteAccessEnabled({ enabled });
      setState(pairingViewStateFromInfo(info));
    } catch (error) {
      const occupiedPort = addressInUsePort(error);
      const message = occupiedPort
        ? t`Remote access port ${occupiedPort} is already in use. Stop the other server, then retry.`
        : friendlyError(error, t`Unable to update remote access.`);
      if (occupiedPort) {
        toast.danger(message, {
          actionProps: {
            children: t`Retry`,
            onPress: () => void toggleRemoteAccess(true),
            variant: "danger",
          },
        });
      } else {
        toast.danger(message);
      }
      try {
        setState(await readPairingViewState());
      } catch {
        setState({ info: null, error: message });
      }
    } finally {
      setIsToggling(false);
    }
  };

  return (
    <div data-settings-anchor="remoteAccess.enabled">
      <SettingsPage
        title={t`Remote Access`}
        description={<RemoteAccessHeaderDescription status={state.info?.status ?? null} />}
        actions={
          state.info || isToggling ? (
            <RemoteAccessSwitch
              status={state.info?.status ?? null}
              isDisabled={isToggling || isTogglingLan || state.info?.status === "starting"}
              onChange={(enabled) => void toggleRemoteAccess(enabled)}
            />
          ) : null
        }
      >
        {isLoading ? (
          <div className="flex items-center gap-3 text-sm text-muted">
            <PixelLoader size="sm" />
            <Trans>Loading remote access…</Trans>
          </div>
        ) : state.error ? (
          <InlineAlert tone="danger" className="text-sm">
            {state.error}
          </InlineAlert>
        ) : (
          <div className="space-y-10">
            <SettingRow
              anchorId="remoteAccess.lan"
              title={t`Local network access`}
              description={
                <Trans>
                  Allow connections on your local network. HTTP connections can be read by others on
                  the network. Use only on trusted networks or configure HTTPS.
                </Trans>
              }
            >
              <ToggleSwitch
                isSelected={lanAllowed}
                isDisabled={isTogglingLan || isToggling || state.info?.status === "starting"}
                aria-label={t`Local network access`}
                onChange={(enabled) => void toggleLan(enabled)}
              />
            </SettingRow>
            {state.info?.status === "ready" ? (
              <>
                <PairingReady
                  key={`${state.info.lanHttpBaseUrl ?? "local"}:${state.info.tailscaleHttpBaseUrl ?? state.info.tailnetHttpBaseUrl ?? ""}`}
                  info={state.info}
                  isRefreshing={isRefreshing}
                  revokingSessionId={revokingSessionId}
                  pairingPreset={pairingPreset}
                  onPairingPresetChange={(preset) => {
                    setPairingPreset(preset);
                    void refresh(preset);
                  }}
                  onRefresh={() => void refresh()}
                  onRevoke={(sessionId) => void revokeSession(sessionId)}
                />
                <RemoteAccessAdvanced
                  onPairingChanged={(info) => setState(pairingViewStateFromInfo(info))}
                />
                <RemotePushSection />
              </>
            ) : null}
            {/*
            The desktop's own host-owned environments are managed through the
            live loopback authority, independent of whether remote access is
            advertised — so this exists in the OFF state too (managed-parent
            integration).
          */}
            <ManagedHostEnvironmentsSection />
          </div>
        )}
      </SettingsPage>
    </div>
  );
}
