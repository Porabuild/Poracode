import { useRef, useState } from "react";
import { toast } from "@heroui/react";
import { Download, Info } from "lucide-react";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { compareVersions } from "@/shared/changelog";
import type { AgentStatus, Project } from "@/shared/contracts";
import { localizeCatalogMessage } from "@/shared/messages";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useEntityHostOffline } from "@/renderer/hooks/useEntityHostReady";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import type { ComposerRuntimeRequirement } from "../providers/composerRuntimeRequirement";
import { agentManagementHostForConnection } from "../providers/settings/agentManagementHost";
import { Button } from "../common/Button";
import { PixelLoader } from "../common/PixelLoader";
import {
  findStatusForTarget,
  scopeEnvForStatus,
  statusUpdateScope,
} from "@/renderer/utils/acpRegistryAuth";
import { ThreadDockHeader, ThreadDockSection } from "./ThreadDockUI";

export function ThreadRuntimeInstallDock(props: {
  requirement: ComposerRuntimeRequirement;
  agentStatus: AgentStatus;
  project: Project;
  onUpdatingChange?: (updating: boolean) => void;
}) {
  const { t } = useLingui();
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const { requirement, agentStatus, project, onUpdatingChange } = props;
  const remoteServerId = project.remoteServerId ?? project.location.remoteServerId;
  const pairedHostOffline = useRemoteServersStore((state) => {
    if (!remoteServerId) return false;
    const status = state.runtime[remoteServerId]?.status;
    return status === "offline" || status === "error";
  });
  const hostOffline = useEntityHostOffline(project) || pairedHostOffline;
  const compactLayout = useCompactLayout();

  const installable = requirement.registryAgentId !== undefined;
  const updateBinary = requirement.updateAgentBinary;
  const actionable = installable || updateBinary !== undefined;

  function toastUpdateFailure(output?: string) {
    const agentLabel = agentStatus.label;
    const detailText = localizeCatalogMessage(output?.trim() ?? "");
    toast.danger(
      detailText
        ? t`Unable to update ${agentLabel}: ${detailText}`
        : t`Unable to update ${agentLabel}.`,
    );
  }

  async function install() {
    if (busy.current || hostOffline || !requirement.registryAgentId) return;
    const registryAgentId = requirement.registryAgentId;
    busy.current = true;
    setPending(true);
    onUpdatingChange?.(true);
    const host = agentManagementHostForConnection(
      project.remoteServerId ?? project.location.remoteServerId,
    );
    const target = scopeEnvForStatus(agentStatus);
    try {
      const result = await host.installAcpRegistryAgent({
        agentId: registryAgentId,
        target,
      });
      host.recordRegistryInstalls(result.installed, [registryAgentId]);
      await host.rediscoverAgents(target.kind === "wsl" ? [target.distro] : [], {
        agentKinds: [agentStatus.kind],
        envs: [target],
      });
    } catch (error) {
      toast.danger(
        error instanceof Error ? error.message : t`Unable to install ${agentStatus.label}.`,
      );
    } finally {
      busy.current = false;
      setPending(false);
      onUpdatingChange?.(false);
    }
  }

  async function update() {
    if (busy.current || hostOffline || !updateBinary) return;
    busy.current = true;
    setPending(true);
    onUpdatingChange?.(true);
    const host = agentManagementHostForConnection(
      project.remoteServerId ?? project.location.remoteServerId,
    );
    const scope = statusUpdateScope(agentStatus);
    const target = scopeEnvForStatus(agentStatus);
    try {
      const result = await host.updateAgentBinary({
        agentKind: agentStatus.kind,
        envKind: scope.envKind,
        ...(scope.wslDistro ? { wslDistro: scope.wslDistro } : {}),
      });
      if (!result.ok) {
        toastUpdateFailure(result.output);
        return;
      }
      const pools = await host.rediscoverAgents(target.kind === "wsl" ? [target.distro] : [], {
        agentKinds: [agentStatus.kind],
        envs: [target],
      });
      const refreshed = findStatusForTarget(pools, agentStatus.kind, target);
      const newVersion = refreshed?.runtimeVariants?.cli?.version ?? refreshed?.version;
      const minVersion = updateBinary.minVersion;
      const stillBelowMin =
        minVersion !== undefined &&
        (refreshed === undefined ||
          (refreshed.runtimeVariants?.acp?.installed !== true &&
            (!refreshed.installed || !newVersion || compareVersions(newVersion, minVersion) < 0)));
      if (stillBelowMin) {
        toastUpdateFailure(result.output);
        return;
      }
      toast.success(
        newVersion
          ? t`${agentStatus.label} updated to v${newVersion}.`
          : t`${agentStatus.label} updated.`,
      );
    } catch (error) {
      toast.danger(
        error instanceof Error ? error.message : t`Unable to update ${agentStatus.label}.`,
      );
    } finally {
      busy.current = false;
      setPending(false);
      onUpdatingChange?.(false);
    }
  }

  const title = requirement.title ?? msg`Not installed`;
  const isInstallAction = installable && requirement.installLabel !== undefined;
  const actionLabel = isInstallAction
    ? t(requirement.installLabel!)
    : updateBinary
      ? t(pending ? (updateBinary.pendingLabel ?? updateBinary.label) : updateBinary.label)
      : undefined;
  const actionButton = actionLabel ? (
    <Button
      size="sm"
      variant="ghost"
      className="h-6 min-w-0 px-2 text-xs text-foreground"
      isDisabled={pending || hostOffline}
      isPending={pending}
      onPress={() => {
        if (isInstallAction) {
          void install();
        } else if (updateBinary) {
          void update();
        }
      }}
    >
      {pending ? <PixelLoader size="xs" /> : <Download className="size-3.5" />}
      {actionLabel}
    </Button>
  ) : undefined;

  return (
    <ThreadDockSection placement="composer" collapsed={false} ariaLabel={t(title)}>
      <ThreadDockHeader
        icon={actionable ? Download : Info}
        iconClassName="text-warning"
        title={t(title)}
        actions={actionButton}
        stackedContent={compactLayout}
      >
        <span
          className={`min-w-0 flex-1 leading-5 text-[color:var(--muted)] ${
            compactLayout ? "whitespace-normal" : "truncate"
          }`}
          title={t(requirement.description)}
        >
          {t(requirement.description)}
        </span>
      </ThreadDockHeader>
    </ThreadDockSection>
  );
}
