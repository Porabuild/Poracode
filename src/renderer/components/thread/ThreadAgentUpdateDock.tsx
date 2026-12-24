import { useEffect, useState } from "react";
import { toast } from "@heroui/react";
import { Download } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { extractAcpGenericInstanceId, type AgentStatus, type Project } from "@/shared/contracts";
import { localizeCatalogMessage } from "@/shared/messages";
import {
  formatUpdateCommandLine,
  isNewerVersion,
  resolveSharedUpdateCommand,
} from "@/shared/agents/updateResolver";
import { agentManagementHostForConnection } from "@/renderer/components/providers/settings/agentManagementHost";
import { runAgentInstallCommand } from "@/renderer/actions/agentLoginActions";
import { Button } from "@/renderer/components/common/Button";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { getComposerRuntimeUpdate } from "@/renderer/components/providers/providerComposer";
import { useCombinedProviderRuntimeUpdates } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import {
  currentWslDistros,
  envLabelForStatus,
  findStatusForTarget,
} from "@/renderer/utils/acpRegistryAuth";
import { ThreadDockHeader, ThreadDockSection } from "./ThreadDockUI";

/**
 * Composer-placed status row that surfaces "{agent} v0.130.0 → v0.130.5 is
 * available" with an inline Update button. Reads the *project-scoped* status
 * (Windows for Windows projects, the matching WSL distro for WSL projects), so
 * a draft against a WSL project never offers to update the Windows binary —
 * and vice versa. Providers with independently versioned composer runtimes can
 * register runtime-specific or combined-runtime probes and update commands;
 * otherwise this uses the provider binary metadata on `AgentStatus`.
 *
 * Mirrors `ThreadAuthRequiredDock` in pattern. Hidden when:
 *   - The agent is not installed in the project's env.
 *   - The kind has no npm package mapping (no way to probe latest).
 *   - The npm registry probe hasn't returned a version yet (no flicker).
 *   - The installed version is equal-or-newer than the latest published one.
 *   - The agent is an ACP-registry instance (those route through the registry
 *     update flow in the settings overlay, not this dock).
 */
export function ThreadAgentUpdateDock(props: {
  agentStatus: AgentStatus;
  project: Project;
  onUpdatingChange?: (updating: boolean) => void;
}) {
  const { agentStatus, project, onUpdatingChange } = props;
  const { t } = useLingui();
  const [latestVersion, setLatestVersion] = useState<
    { updateKey: string; version: string | undefined } | undefined
  >(undefined);
  const [pendingUpdateKey, setPendingUpdateKey] = useState<string>();
  const location = project.location;
  const host = agentManagementHostForConnection(project.remoteServerId ?? location.remoteServerId);
  const wslDistro = location.kind === "wsl" ? location.distro : undefined;
  const combinedUpdates = useCombinedProviderRuntimeUpdates([agentStatus], {}, host);
  const combinedEntry = combinedUpdates.entryFor(agentStatus);

  const registryAgentId = extractAcpGenericInstanceId(agentStatus.kind);
  const runtimeUpdate = getComposerRuntimeUpdate(agentStatus.kind)?.({ agentStatus, project });
  const updateKey = JSON.stringify([host.key, agentStatus.kind, wslDistro, runtimeUpdate?.label]);
  const updateTargetKey = updateKey;
  const pending = pendingUpdateKey === updateTargetKey;
  const installed = runtimeUpdate?.installed ?? agentStatus.installed;
  const installedVersion = runtimeUpdate?.installedVersion ?? agentStatus.version;
  const npmPackageName = runtimeUpdate?.npmPackage?.name;
  const npmPackageMinVersion = runtimeUpdate?.npmPackage?.minVersion;
  const npmPackageMaxExclusiveMajor = runtimeUpdate?.npmPackage?.maxExclusiveMajor;
  const runtimeUpdateHandled = runtimeUpdate !== undefined;

  useEffect(() => {
    if (combinedEntry.supported) return;
    if (registryAgentId) return;
    if (!installed || !installedVersion) return;
    if (runtimeUpdateHandled && !npmPackageName) return;
    let cancelled = false;
    const kind = agentStatus.kind;
    host
      .getLatestAgentVersion({
        agentKind: kind,
        ...(npmPackageName
          ? {
              npmPackage: {
                name: npmPackageName,
                ...(npmPackageMinVersion ? { minVersion: npmPackageMinVersion } : {}),
                ...(npmPackageMaxExclusiveMajor
                  ? { maxExclusiveMajor: npmPackageMaxExclusiveMajor }
                  : {}),
              },
            }
          : wslDistro
            ? { wslDistro }
            : {}),
      })
      .then((result) => {
        if (cancelled) return;
        setLatestVersion({ updateKey, version: result.version });
      })
      .catch((error) => {
        console.warn(
          `[ThreadAgentUpdateDock] getLatestAgentVersion(${kind}) failed:`,
          error instanceof Error ? error.message : error,
        );
      });
    return () => {
      cancelled = true;
    };
  }, [
    agentStatus.kind,
    combinedEntry.supported,
    installed,
    installedVersion,
    host,
    wslDistro,
    npmPackageMaxExclusiveMajor,
    npmPackageMinVersion,
    npmPackageName,
    registryAgentId,
    runtimeUpdateHandled,
    updateKey,
  ]);

  // Identity-gated read so a stale entry from a previous agent never matches
  // the current one (avoids one-frame flash on agent switch).
  const resolvedLatest =
    latestVersion && latestVersion.updateKey === updateKey ? latestVersion.version : undefined;

  const isOutdated =
    !combinedEntry.supported &&
    registryAgentId === undefined &&
    installed &&
    resolvedLatest !== undefined &&
    installedVersion !== undefined &&
    isNewerVersion(resolvedLatest, installedVersion);

  useEffect(() => {
    if (!combinedEntry.supported) {
      onUpdatingChange?.(false);
      return;
    }
    onUpdatingChange?.(combinedEntry.pending);
    return () => onUpdatingChange?.(false);
  }, [combinedEntry.pending, combinedEntry.supported, onUpdatingChange]);

  if (combinedEntry.supported) {
    // One row like the single-runtime dock: the outdated runtimes collapse into
    // a truncated summary in the header instead of a version list below it.
    const summary = combinedEntry.runtimes
      .flatMap((runtime) =>
        runtime.updateAvailable && runtime.installedVersion && runtime.latestVersion
          ? [`${runtime.label} v${runtime.installedVersion} → v${runtime.latestVersion}`]
          : [],
      )
      .join(" · ");
    if (!summary && !combinedEntry.pending) return null;
    return (
      <ThreadDockSection
        placement="composer"
        collapsed={false}
        ariaLabel={t`Agent update available`}
      >
        <ThreadDockHeader
          icon={Download}
          iconClassName="text-foreground"
          title={t`Update available`}
          actions={
            <Button
              size="sm"
              variant="ghost"
              className="h-6 min-w-0 px-2 text-xs text-foreground"
              isDisabled={combinedEntry.pending}
              isPending={combinedEntry.pending}
              onPress={() => void combinedUpdates.updateStatus(agentStatus)}
            >
              {combinedEntry.pending ? (
                <PixelLoader size="xs" />
              ) : (
                <Download className="size-3.5" />
              )}
              {combinedEntry.pending ? <Trans>Updating</Trans> : <Trans>Update</Trans>}
            </Button>
          }
        >
          <span className="min-w-0 flex-1 truncate leading-5 text-[color:var(--muted)]">
            {summary || agentStatus.label}
          </span>
        </ThreadDockHeader>
      </ThreadDockSection>
    );
  }

  if (!pending && !isOutdated) {
    return null;
  }

  const envKind = location.kind;
  const previewCommand = runtimeUpdate
    ? undefined
    : resolveSharedUpdateCommand({
        update: agentStatus.update,
        executablePath: agentStatus.executablePath,
        envKind,
      });
  const previewCommandLine = previewCommand ? formatUpdateCommandLine(previewCommand) : undefined;

  const envLabel = envLabelForStatus(agentStatus);
  const updateLabel = runtimeUpdate?.label ?? agentStatus.label;

  async function handleUpdate() {
    if (!resolvedLatest || pendingUpdateKey !== undefined) return;
    const releasePackage = runtimeUpdate?.reservePackage?.(
      project.remoteServerId ?? project.location.remoteServerId,
    );
    if (runtimeUpdate?.reservePackage && !releasePackage) return;
    setPendingUpdateKey(updateTargetKey);
    onUpdatingChange?.(true);
    try {
      const versionedCommand = runtimeUpdate?.commandForVersion?.(resolvedLatest);
      const runtimeCommand = runtimeUpdate?.commandForVersion
        ? versionedCommand
        : runtimeUpdate?.command;
      if (runtimeUpdate?.commandForVersion && !runtimeCommand) {
        toast.danger(t`Unable to update ${updateLabel}.`);
        return;
      }
      let binaryOutput: string | undefined;
      if (runtimeCommand) {
        const exitCode = await new Promise<number>((resolve) => {
          const opened = runAgentInstallCommand({
            label: updateLabel,
            command: runtimeCommand,
            project,
            purpose: "update",
            onCommandComplete: resolve,
          });
          if (!opened) resolve(-1);
        });
        if (exitCode !== 0) {
          toast.danger(t`Unable to update ${updateLabel}.`);
          return;
        }
      } else {
        const result = await host.updateAgentBinary({
          agentKind: agentStatus.kind,
          envKind,
          ...(wslDistro ? { wslDistro } : {}),
        });
        binaryOutput = result.output;
        if (!result.ok) {
          const agentLabel = agentStatus.label;
          const detailText = localizeCatalogMessage(result.output?.trim() ?? "");
          toast.danger(
            detailText
              ? t`Unable to update ${agentLabel}: ${detailText}`
              : t`Unable to update ${agentLabel}.`,
          );
          return;
        }
      }
      const env = wslDistro
        ? { kind: "wsl" as const, distro: wslDistro }
        : { kind: "native" as const };
      const wslDistros =
        env.kind === "wsl"
          ? [...new Set([...currentWslDistros(), env.distro])]
          : currentWslDistros();
      const response = await host.refreshAgentStatuses(wslDistros, {
        agentKinds: [agentStatus.kind],
        envs: [env],
      });
      if (runtimeUpdate?.commandForVersion) {
        const refreshed = findStatusForTarget(response, agentStatus.kind, env);
        const detected = refreshed
          ? getComposerRuntimeUpdate(agentStatus.kind)?.({
              agentStatus: refreshed,
              project,
            })?.installedVersion
          : undefined;
        // Exit 0 is not enough: a range install reports success while the
        // detected package is still the old release.
        if (!detected || isNewerVersion(resolvedLatest, detected)) {
          toast.danger(t`Unable to update ${updateLabel}.`);
          return;
        }
      } else if (!runtimeCommand) {
        const refreshed = findStatusForTarget(response, agentStatus.kind, env);
        // Exit 0 alone does not guarantee the binary advanced (e.g. a package
        // manager cache lag or `already installed` warning). Surface the output
        // instead of claiming success when the re-probed binary is still behind.
        if (
          refreshed &&
          (!refreshed.installed ||
            (refreshed.version !== undefined && isNewerVersion(resolvedLatest, refreshed.version)))
        ) {
          const agentLabel = agentStatus.label;
          const detailText = localizeCatalogMessage(binaryOutput?.trim() ?? "");
          toast.danger(
            detailText
              ? t`Unable to update ${agentLabel}: ${detailText}`
              : t`Unable to update ${agentLabel}.`,
          );
          return;
        }
      }
      toast.success(t`${updateLabel} updated to v${resolvedLatest}.`);
    } catch (error) {
      toast.danger(
        error instanceof Error ? error.message : t`Unable to update ${agentStatus.label}.`,
      );
    } finally {
      releasePackage?.();
      setPendingUpdateKey(undefined);
      onUpdatingChange?.(false);
    }
  }

  const versionDescription = resolvedLatest
    ? `v${installedVersion} → v${resolvedLatest}`
    : `v${installedVersion}`;
  const description = `${envLabel ? `${envLabel} · ` : ""}${versionDescription}${
    previewCommandLine ? ` · ${previewCommandLine}` : ""
  }`;

  return (
    <ThreadDockSection placement="composer" collapsed={false} ariaLabel={t`Agent update available`}>
      <ThreadDockHeader
        icon={Download}
        iconClassName="text-foreground"
        title={t`Update available`}
        actions={
          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              className="h-6 min-w-0 px-2 text-xs text-foreground"
              isDisabled={pendingUpdateKey !== undefined}
              isPending={pending}
              onPress={() => void handleUpdate()}
            >
              {pending ? <PixelLoader size="xs" /> : <Download className="size-3.5" />}
              {pending ? <Trans>Updating</Trans> : <Trans>Update</Trans>}
            </Button>
          </div>
        }
      >
        <span className="min-w-0 flex-1 truncate leading-5 text-[color:var(--muted)]">
          {updateLabel}: {description}
        </span>
      </ThreadDockHeader>
    </ThreadDockSection>
  );
}
