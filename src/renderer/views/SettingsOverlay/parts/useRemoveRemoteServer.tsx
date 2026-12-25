import { useState, type ReactNode } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import {
  environmentTransportHasParent,
  isEnvironmentServer,
  remoteConnectionKey,
  type RemoteServerRecord,
} from "@/renderer/state/remoteServers/types";

/**
 * What removing a saved connection takes with it, worded for a confirmation.
 * The desktop dialog and the mobile sheet both render this.
 */
export function useRemoteServerRemoval(server: RemoteServerRecord): {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  remove: () => void;
} {
  const { t } = useLingui();
  const connectionKey = remoteConnectionKey(server);
  // Select the stable `servers` array and derive dependents outside the hook:
  // a filtering selector allocates a new array per snapshot, which
  // useSyncExternalStore reads as a perpetually fresh snapshot and loops the
  // caller into React #185. Same predicate as the remove cascade.
  const servers = useRemoteServersStore((state) => state.servers);
  const removeServer = useRemoteServersStore((state) => state.removeServer);
  const parentRef = { kind: "connection", connectionId: connectionKey } as const;
  const hasDependents =
    !isEnvironmentServer(server) &&
    servers.some(
      (candidate) =>
        candidate.transport?.kind === "environment" &&
        environmentTransportHasParent(candidate.transport, parentRef),
    );

  return {
    title: t`Remove this connection?`,
    body: hasDependents ? (
      <Trans>
        This connection owns host-owned environment records on this device. Removing it also removes
        those local records and their device grants. The host keeps its environments.
      </Trans>
    ) : (
      <Trans>
        Removes this device's saved connection and credentials. It does not stop the host or revoke
        access on other devices.
      </Trans>
    ),
    confirmLabel: hasDependents ? t`Remove connection and environments` : t`Remove connection`,
    remove: () => {
      if (hasDependents) removeServer(connectionKey, { cascadeEnvironments: true });
      else removeServer(connectionKey);
    },
  };
}

/** Desktop removal: confirms in a dialog first. Render `confirmDialog` once. */
export function useRemoveRemoteServer(server: RemoteServerRecord): {
  requestRemove: () => void;
  confirmDialog: ReactNode;
} {
  const { title, body, confirmLabel, remove } = useRemoteServerRemoval(server);
  const [confirming, setConfirming] = useState(false);

  return {
    requestRemove: () => setConfirming(true),
    confirmDialog: (
      <ConfirmDialog
        isOpen={confirming}
        title={title}
        body={body}
        confirmLabel={confirmLabel}
        onConfirm={() => {
          setConfirming(false);
          remove();
        }}
        onClose={() => setConfirming(false)}
      />
    ),
  };
}
