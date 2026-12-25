import { Fragment } from "react";
import { Button } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import type { MessageDescriptor } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { RefreshCw } from "lucide-react";
import type { RemoteAccessScope } from "@/shared/remote";
import { useAsyncOperation } from "@/renderer/hooks/useAsyncOperation";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { remoteConnectionKey, type RemoteServerRecord } from "@/renderer/state/remoteServers/types";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { useRemoteServerStatusLabel } from "@/renderer/components/common/RemoteServerStatusDot";

const scopeLabels = {
  "session:read": msg`Read sessions`,
  "session:operate": msg`Operate sessions`,
  "terminal:read": msg`Read terminals`,
  "terminal:operate": msg`Control terminals`,
  "requests:resolve": msg`Respond to agent requests`,
  "projects:manage": msg`Manage projects`,
  "ports:forward": msg`Forward ports`,
} satisfies Record<RemoteAccessScope, MessageDescriptor>;

interface RemoteConnectionFact {
  readonly id: "method" | "endpoint" | "host";
  readonly label: string;
  readonly value: string;
  /** An identifier worth copying, shown in monospace. */
  readonly code: boolean;
}

/** What this device saved about a connection, safe to show: never its credentials. */
export function useRemoteConnectionFacts(server: RemoteServerRecord): RemoteConnectionFact[] {
  const { t } = useLingui();
  const transport = server.transport;
  let endpoint: string | null = null;
  if (transport?.kind === "ssh") {
    const { target, port } = transport.connection;
    endpoint = port === undefined ? target : `${target}:${port}`;
  } else if (transport?.kind !== "environment") {
    try {
      const url = new URL(server.endpoint);
      if (url.protocol === "http:" || url.protocol === "https:") {
        endpoint = `${url.origin}${url.pathname}`;
      }
    } catch {
      // A malformed saved endpoint must not expose credentials as raw text.
    }
  }
  const method =
    transport?.kind === "ssh"
      ? "SSH"
      : transport?.kind === "environment"
        ? t`Host-owned environment`
        : null;

  return [
    // A direct pairing is the default; its endpoint already says everything.
    ...(method === null
      ? []
      : [{ id: "method" as const, label: t`Connection method`, value: method, code: false }]),
    ...(transport?.kind === "environment"
      ? []
      : [
          {
            id: "endpoint" as const,
            label: t`Saved endpoint`,
            value: endpoint ?? t`Unavailable`,
            code: endpoint !== null,
          },
        ]),
    { id: "host", label: t`Host ID`, value: server.desktopId, code: true },
  ];
}

export function RemotePermissionList(props: { readonly scopes: readonly RemoteAccessScope[] }) {
  const { t } = useLingui();
  if (props.scopes.length === 0) {
    return (
      <p className="text-muted">
        <Trans>No permissions granted.</Trans>
      </p>
    );
  }
  return (
    <ul className="list-disc space-y-1 pl-5 text-muted">
      {props.scopes.map((scope) => (
        <li key={scope}>{t(scopeLabels[scope])}</li>
      ))}
    </ul>
  );
}

/** Compact connection summary for the mobile connection sheet. */
export function RemoteConnectionDetails({ server }: { readonly server: RemoteServerRecord }) {
  const { t } = useLingui();
  const connectionKey = remoteConnectionKey(server);
  const runtime = useRemoteServersStore((state) => state.runtime[connectionKey]);
  const reconnectServer = useRemoteServersStore((state) => state.reconnectServer);
  const { busy, error, run } = useAsyncOperation();
  const status = runtime?.status ?? "offline";
  const statusLabel = useRemoteServerStatusLabel(status);
  const facts = useRemoteConnectionFacts(server);

  return (
    <section aria-label={t`Connection details`} className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xs font-semibold text-foreground/80">
          <Trans>Connection details</Trans>
        </h3>
        <Button
          variant="tertiary"
          size="sm"
          isDisabled={busy || status === "connecting"}
          onPress={() => run(() => reconnectServer(connectionKey))}
        >
          <RefreshCw
            className={`size-3.5 ${busy || status === "connecting" ? "animate-spin" : ""}`}
          />
          <Trans>Reconnect</Trans>
        </Button>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
        <dt className="text-muted">
          <Trans>Status</Trans>
        </dt>
        <dd>{statusLabel}</dd>
        {facts.map((fact) => (
          <Fragment key={fact.id}>
            <dt className="text-muted">{fact.label}</dt>
            <dd className={`break-all select-text ${fact.code ? "font-mono" : ""}`}>
              {fact.value}
            </dd>
          </Fragment>
        ))}
        {server.appVersion ? (
          <>
            <dt className="text-muted">
              <Trans>Version</Trans>
            </dt>
            <dd className="break-all">{server.appVersion}</dd>
          </>
        ) : null}
      </dl>
      <details className="text-xs">
        <summary className="cursor-pointer text-foreground/80">
          <Trans>Granted permissions</Trans> ({server.scopes.length})
        </summary>
        <div className="mt-2">
          <RemotePermissionList scopes={server.scopes} />
        </div>
      </details>
      {error || ((status === "error" || status === "offline") && runtime?.message) ? (
        <InlineAlert tone="danger">{error || runtime?.message}</InlineAlert>
      ) : null}
    </section>
  );
}
