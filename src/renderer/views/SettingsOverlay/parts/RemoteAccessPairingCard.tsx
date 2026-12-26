import { useEffect, useState } from "react";
import { Button, Disclosure, ToggleButton, ToggleButtonGroup } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Copy, ExternalLink, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { toDataURL } from "qrcode";
import { readBridge } from "@/renderer/bridge";
import { PixelLoader } from "@/renderer/components/common";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { CountBadge } from "@/renderer/components/common/CountBadge";
import type { RemoteAccessPairingInfo, RemoteAccessSessionSummary } from "@/shared/remote";
import {
  buildDesktopPairingUrl,
  normalizePairingEndpoint,
  parsePairingUrlParts,
  retargetPairingUrl,
} from "@/shared/remote/pairingUrl";
import { useCopyValue } from "./useCopyValue";

function formatSessionTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function sessionName(session: RemoteAccessSessionSummary, fallback: string): string {
  return session.client?.label ?? fallback;
}

function sessionMeta(session: RemoteAccessSessionSummary, fallback: string): string {
  const parts = [session.client?.deviceType, session.client?.os].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : fallback;
}

function pairingTokenFromUrl(value: string): string | null {
  return parsePairingUrlParts(value)?.token ?? null;
}

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.ceil(remainingMs / 1000);
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

/**
 * The single reading of a code's expiry, shared by the countdown and the
 * rotation timer so they cannot disagree. An unparseable value counts as lapsed:
 * the UI says so and rotation mints immediately, which repairs it.
 */
export function pairingExpiryMs(expiresAt: string): number {
  const expiresAtMs = new Date(expiresAt).getTime();
  return Number.isFinite(expiresAtMs) ? expiresAtMs : 0;
}

/** Milliseconds left on the displayed code, re-read every second until it lapses. */
function usePairingCodeRemainingMs(expiresAt: string): number {
  const expiresAtMs = pairingExpiryMs(expiresAt);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    // Stop once the code has lapsed — further ticks cannot change the output.
    const timer = setInterval(() => {
      setNowMs(Date.now());
      if (Date.now() >= expiresAtMs) clearInterval(timer);
    }, 1_000);
    return () => clearInterval(timer);
  }, [expiresAtMs]);
  return Math.max(0, expiresAtMs - nowMs);
}

export function CopyValueRow(props: {
  label: string;
  value: string;
  copyLabel: string;
  failureMessage: string;
  onCopy: (value: string, label: string, failureMessage: string) => void;
}) {
  const { t } = useLingui();

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] gap-2 py-2">
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">{props.label}</p>
        <code className="mt-1 block min-w-0 truncate font-mono text-xs text-muted">
          {props.value}
        </code>
      </div>
      <Button
        size="sm"
        variant="ghost"
        isIconOnly
        aria-label={props.copyLabel}
        onPress={() => props.onCopy(props.value, props.label, props.failureMessage)}
      >
        <Copy className="size-3.5" />
        <span className="sr-only">{t`Copy`}</span>
      </Button>
    </div>
  );
}

function PairedDevicesDisclosure(props: {
  sessions: readonly RemoteAccessSessionSummary[];
  revokingSessionId: string | null;
  onRevoke: (sessionId: string) => void;
}) {
  const { t } = useLingui();
  const unnamedDeviceLabel = t`Unnamed device`;
  const remoteSessionLabel = t`Remote session`;

  return (
    <Disclosure className="content-surface">
      <Disclosure.Heading>
        <Disclosure.Trigger className="flex w-full min-w-0 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--row-hover)]">
          <ShieldCheck className="size-4 shrink-0 text-muted" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">
              <Trans>Paired devices</Trans>
            </span>
            <span className="block text-xs text-muted">
              {props.sessions.length === 0 ? (
                <Trans>No paired devices yet.</Trans>
              ) : (
                <Trans>Review or revoke paired sessions.</Trans>
              )}
            </span>
          </span>
          <CountBadge>{props.sessions.length}</CountBadge>
          <Disclosure.Indicator className="size-3.5 shrink-0 text-muted" />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="divide-y divide-[var(--hairline-soft)] border-t border-[var(--hairline-soft)] p-0">
          {props.sessions.length === 0 ? (
            <p className="px-4 py-3 text-xs text-muted">
              <Trans>New phones, tablets, and browsers appear here after pairing.</Trans>
            </p>
          ) : (
            props.sessions.map((session) => {
              const name = sessionName(session, unnamedDeviceLabel);
              const meta = sessionMeta(session, remoteSessionLabel);
              const expiresAt = formatSessionTime(session.expiresAt);
              const revoking = props.revokingSessionId === session.id;
              return (
                <div key={session.id} className="flex items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">{name}</p>
                    <p className="truncate text-xs text-muted">{t`${meta} · expires ${expiresAt}`}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                      {session.connected !== undefined ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={`size-1.5 rounded-full ${session.connected ? "bg-emerald-400" : "bg-muted/60"}`}
                          />
                          {session.connected ? (
                            <Trans>Connected</Trans>
                          ) : (
                            <Trans>Disconnected</Trans>
                          )}
                        </span>
                      ) : null}
                      <span>
                        {session.lastConnectedAt
                          ? t`Last connected: ${formatSessionTime(session.lastConnectedAt)}`
                          : t`Last connected: unknown`}
                      </span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    isIconOnly
                    isDisabled={revoking}
                    aria-label={t`Revoke ${name}`}
                    onPress={() => props.onRevoke(session.id)}
                  >
                    {revoking ? (
                      <PixelLoader size="sm" />
                    ) : (
                      <Trash2 className="size-3.5 text-danger" />
                    )}
                  </Button>
                </div>
              );
            })
          )}
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}

export function PairingReady(props: {
  info: Extract<RemoteAccessPairingInfo, { status: "ready" }>;
  isRefreshing: boolean;
  revokingSessionId: string | null;
  pairingPreset: "operator" | "viewer";
  onPairingPresetChange: (preset: "operator" | "viewer") => void;
  onRefresh: () => void;
  onRevoke: (sessionId: string) => void;
}) {
  const { t } = useLingui();
  const desktopEndpointLabel = t`Desktop endpoint`;
  const pairingTokenLabel = t`Pairing token`;
  const pairingLinkLabel = t`Pairing link`;
  const advertisedEndpoint = normalizePairingEndpoint(props.info.httpBaseUrl);
  const directEndpoint = normalizePairingEndpoint(props.info.localHttpBaseUrl);
  const tailscaleUrl = props.info.tailscaleHttpBaseUrl ?? props.info.tailnetHttpBaseUrl;
  const tailscaleEndpoint = tailscaleUrl ? normalizePairingEndpoint(tailscaleUrl) : null;
  const endpoints = {
    local:
      props.info.loopbackHttpBaseUrl ??
      (props.info.lanHttpBaseUrl || props.info.tailnetHttpBaseUrl ? null : directEndpoint),
    lan: props.info.lanHttpBaseUrl ?? null,
    tailscale: tailscaleEndpoint,
    public:
      advertisedEndpoint !== directEndpoint && advertisedEndpoint !== tailscaleEndpoint
        ? advertisedEndpoint
        : null,
  };
  type EndpointKind = keyof typeof endpoints;
  const defaultKind: EndpointKind = tailscaleEndpoint
    ? "tailscale"
    : endpoints.public
      ? "public"
      : endpoints.lan
        ? "lan"
        : "local";
  const [endpointKind, setEndpointKind] = useState<EndpointKind>(defaultKind);
  const selectedKind = endpoints[endpointKind] ? endpointKind : defaultKind;
  const selectedEndpoint = normalizePairingEndpoint(
    endpoints[selectedKind] ?? props.info.httpBaseUrl,
  );
  const pairingUrl = retargetPairingUrl(props.info.pairingUrl, selectedEndpoint);
  const pairingToken = pairingTokenFromUrl(pairingUrl);
  const desktopPairingUrl = pairingToken
    ? buildDesktopPairingUrl({ httpBaseUrl: selectedEndpoint, credential: pairingToken })
    : pairingUrl;
  const remainingMs = usePairingCodeRemainingMs(props.info.pairingExpiresAt);
  const countdown = formatCountdown(remainingMs);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  // Regenerating the QR when the URL changes clears the stale image first.
  // Derived from `pairingUrl`, so adjust during render; the async encode
  // stays in the effect.
  const [prevPairingUrl, setPrevPairingUrl] = useState(pairingUrl);
  if (prevPairingUrl !== pairingUrl) {
    setPrevPairingUrl(pairingUrl);
    setQrDataUrl(null);
  }

  useEffect(() => {
    let cancelled = false;
    void toDataURL(pairingUrl, {
      errorCorrectionLevel: "M",
      margin: 1,
      scale: 8,
      type: "image/png",
      color: {
        dark: "#111827",
        light: "#ffffff",
      },
    }).then(
      (value) => {
        if (!cancelled) setQrDataUrl(value);
      },
      () => {
        if (!cancelled) setQrDataUrl(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [pairingUrl]);

  const copyValue = useCopyValue();
  const handleCopy = (value: string, label: string, failureMessage: string) =>
    void copyValue(value, label, failureMessage);

  return (
    <div className="space-y-4">
      <ContentSurface className="space-y-5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <ToggleButtonGroup
            aria-label={desktopEndpointLabel}
            className="poracode-remote-access-toggle-group h-8 [&_button]:h-8 [&_button]:min-h-0 [&_button]:min-w-0 [&_button]:px-3"
            selectionMode="single"
            disallowEmptySelection
            size="sm"
            selectedKeys={[selectedKind]}
            onSelectionChange={(keys) => {
              const next = [...keys][0];
              if (next === "local" || next === "lan" || next === "tailscale" || next === "public") {
                setEndpointKind(next);
              }
            }}
          >
            <ToggleButton id="local" isDisabled={!endpoints.local}>
              <Trans>Local</Trans>
            </ToggleButton>
            <ToggleButton id="lan" isDisabled={!endpoints.lan}>
              <ToggleButtonGroup.Separator />
              <Trans>LAN</Trans>
            </ToggleButton>
            <ToggleButton id="tailscale" isDisabled={!tailscaleEndpoint}>
              <ToggleButtonGroup.Separator />
              <Trans>Tailscale</Trans>
            </ToggleButton>
            {endpoints.public ? (
              <ToggleButton id="public">
                <ToggleButtonGroup.Separator />
                <Trans>Public URL</Trans>
              </ToggleButton>
            ) : null}
          </ToggleButtonGroup>
          <p className="text-xs text-muted">
            {selectedKind === "local" ? (
              <Trans>Only works on this computer.</Trans>
            ) : selectedKind === "lan" ? (
              <Trans>Use on devices connected to the same network.</Trans>
            ) : null}
          </p>
        </div>
        <div className="grid gap-6 lg:grid-cols-[220px_minmax(0,1fr)]">
          <div className="space-y-3">
            <div className="flex aspect-square w-full max-w-[220px] items-center justify-center rounded-[6px] bg-white p-3">
              {qrDataUrl ? (
                <img src={qrDataUrl} alt={t`Remote access pairing QR code`} className="size-full" />
              ) : (
                <PixelLoader size="md" />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="tertiary"
                onPress={() => void readBridge().openExternal(desktopPairingUrl)}
              >
                <ExternalLink className="size-3.5" />
                <Trans>Open</Trans>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                isDisabled={props.isRefreshing}
                onPress={props.onRefresh}
              >
                {props.isRefreshing ? (
                  <PixelLoader size="sm" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
                <Trans>New code</Trans>
              </Button>
            </div>
            <p className="text-xs text-muted">
              {remainingMs > 0 ? t`This code expires in ${countdown}` : t`This code has expired.`}
            </p>
            <ToggleButtonGroup
              aria-label={t`Pairing access`}
              className="poracode-remote-access-toggle-group h-8 [&_button]:h-8 [&_button]:min-h-0 [&_button]:min-w-0 [&_button]:px-3"
              selectionMode="single"
              disallowEmptySelection
              size="sm"
              selectedKeys={[props.pairingPreset]}
              onSelectionChange={(keys) => {
                const next = [...keys][0];
                if (next === "operator" || next === "viewer") props.onPairingPresetChange(next);
              }}
            >
              <ToggleButton id="operator">
                <Trans>Operator</Trans>
              </ToggleButton>
              <ToggleButton id="viewer">
                <ToggleButtonGroup.Separator />
                <Trans>Viewer</Trans>
              </ToggleButton>
            </ToggleButtonGroup>
            <p className="text-xs text-muted">
              {props.pairingPreset === "viewer" ? (
                <Trans>Grants read-only viewer access.</Trans>
              ) : (
                <Trans>Grants full operator access.</Trans>
              )}
            </p>
          </div>

          <div className="min-w-0 divide-y divide-[var(--hairline-soft)]">
            <CopyValueRow
              label={desktopEndpointLabel}
              value={selectedEndpoint}
              copyLabel={t`Copy desktop endpoint`}
              failureMessage={t`Unable to copy desktop endpoint.`}
              onCopy={handleCopy}
            />
            {pairingToken ? (
              <CopyValueRow
                label={pairingTokenLabel}
                value={pairingToken}
                copyLabel={t`Copy pairing token`}
                failureMessage={t`Unable to copy pairing token.`}
                onCopy={handleCopy}
              />
            ) : null}
            <CopyValueRow
              label={pairingLinkLabel}
              value={pairingUrl}
              copyLabel={t`Copy pairing link`}
              failureMessage={t`Unable to copy pairing link.`}
              onCopy={handleCopy}
            />
          </div>
        </div>
      </ContentSurface>
      <PairedDevicesDisclosure
        sessions={props.info.sessions}
        revokingSessionId={props.revokingSessionId}
        onRevoke={props.onRevoke}
      />
    </div>
  );
}
