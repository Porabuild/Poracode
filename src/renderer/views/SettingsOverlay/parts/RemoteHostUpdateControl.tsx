import { useEffect } from "react";
import { Button, toast } from "@heroui/react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { Trans, useLingui } from "@lingui/react/macro";
import { CircleAlert, RefreshCw } from "lucide-react";
import { isMessageKey, localizeHostMessage, msg } from "@/shared/messages";
import { useAsyncOperation } from "@/renderer/hooks/useAsyncOperation";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { remoteConnectionKey, type RemoteServerRecord } from "@/renderer/state/remoteServers/types";

export function RemoteHostUpdateControl({
  server,
  isOnline,
}: {
  readonly server: RemoteServerRecord;
  readonly isOnline: boolean;
}) {
  const { t } = useLingui();
  const connectionKey = remoteConnectionKey(server);
  const getHostUpdateState = useRemoteServersStore((s) => s.getHostUpdateState);
  const checkHostUpdate = useRemoteServersStore((s) => s.checkHostUpdate);
  const installHostUpdate = useRemoteServersStore((s) => s.installHostUpdate);
  const updateState = useRemoteServersStore((s) => s.hostUpdates[connectionKey]);
  const restarting = useRemoteServersStore(
    (s) => s.hostUpdateRestarts[connectionKey] !== undefined,
  );
  // Hosts also check on their own; only an outcome requested here is worth reporting.
  const checkOutcome = useRemoteServersStore((s) => s.hostUpdateChecks[connectionKey]);
  const outcome = checkOutcome === "pending" ? undefined : checkOutcome;
  const { busy, error, run } = useAsyncOperation();
  const updateStatus = updateState?.status;
  const isUpdating =
    updateStatus?.type === "checking" ||
    updateStatus?.type === "update-available" ||
    updateStatus?.type === "downloading";

  useEffect(() => {
    if (!isOnline) return;
    void getHostUpdateState(connectionKey).catch(() => undefined);
  }, [getHostUpdateState, isOnline, connectionKey]);

  useEffect(() => {
    if (!isUpdating) return;
    const timer = setInterval(() => {
      void getHostUpdateState(connectionKey).catch(() => undefined);
    }, 1_000);
    return () => clearInterval(timer);
  }, [getHostUpdateState, isUpdating, connectionKey]);

  const check = () =>
    run(async () => {
      await checkHostUpdate(connectionKey);
    });

  const install = () =>
    run(async () => {
      await installHostUpdate(connectionKey);
      toast.success(t`The host is restarting to install the update.`);
    });

  const hostFailure =
    outcome?.type !== "error"
      ? null
      : outcome.messageKey && isMessageKey(outcome.messageKey)
        ? msg(outcome.messageKey)
        : outcome.message
          ? localizeHostMessage(outcome.message)
          : t`Host update failed.`;
  const failure = busy ? null : (error ?? hostFailure);
  const currentVersion = updateState?.currentVersion ?? server.appVersion;

  return (
    <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-xs">
      <span className="mr-auto shrink-0 text-muted">
        <Trans>Version</Trans>
      </span>
      {currentVersion ? (
        <span className="min-w-0 break-all text-foreground select-text">{currentVersion}</span>
      ) : null}
      {restarting ? (
        <span role="status" className="flex items-center gap-1.5 text-xs text-muted">
          <PixelLoader size="xs" aria-hidden />
          <Trans>The host is restarting to install the update.</Trans>
        </span>
      ) : updateStatus?.type === "downloaded" ? (
        <Button variant="secondary" size="sm" isDisabled={busy || !isOnline} onPress={install}>
          <Trans>Install v{updateStatus.version}</Trans>
        </Button>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          className="-mr-2"
          isDisabled={busy || isUpdating || !isOnline}
          onPress={check}
        >
          <RefreshCw className={`size-3.5 ${busy || isUpdating ? "animate-spin" : ""}`} />
          {updateStatus?.type === "downloading" ? (
            <Trans>Downloading… {Math.round(updateStatus.percent)}%</Trans>
          ) : busy ||
            updateStatus?.type === "checking" ||
            updateStatus?.type === "update-available" ? (
            <Trans>Checking…</Trans>
          ) : (
            <Trans>Check for update</Trans>
          )}
        </Button>
      )}
      {outcome?.type === "update-not-available" ? (
        <span className="text-xs text-muted">
          <Trans>Host is up to date.</Trans>
        </span>
      ) : null}
      {failure ? (
        <span role="alert" className="flex items-center gap-1 text-xs text-danger">
          <CircleAlert className="size-3.5 shrink-0" />
          {failure}
        </span>
      ) : null}
    </div>
  );
}
