import { Button, Card } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  GitFork,
  Link,
  LogIn,
  Trash2,
} from "lucide-react";
import {
  acpGenericKind,
  type AcpRegistryAgent,
  type AgentStatus,
  type InstalledAcpRegistryAgent,
  type Project,
} from "@/shared/contracts";
import { msg } from "@lingui/core/macro";
import { readBridge } from "@/renderer/bridge";
import { i18n } from "@/renderer/i18n/i18n";
import { PixelLoader } from "@/renderer/components/common";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import {
  findAgentAuthMethodForStatus,
  findTerminalAuthMethodForStatus,
} from "@/renderer/utils/acpRegistryAuth";
import type { MachineDescriptor } from "@/renderer/state/machines";
import { APP_SUPPORTED_ACP_AGENT_IDS, REGISTRY_AGENT_FAMILY_KIND } from "./agentRegistryNative";

/** Small metadata pill shared by the native and ACP registry cards. */
export function RegistryTag(props: { label: string }) {
  return (
    <span className="rounded border border-[var(--hairline)] bg-[var(--surface-hover)]/40 px-1.5 py-0.5 text-[10px] font-medium text-muted">
      {props.label}
    </span>
  );
}

export function RegistryCardTitle(props: { label: string; onOpen?: () => void }) {
  if (!props.onOpen) {
    return <Card.Title className="truncate text-sm font-medium">{props.label}</Card.Title>;
  }
  return (
    <Card.Title className="truncate text-sm font-medium">
      <button
        type="button"
        className="truncate text-left text-foreground hover:underline"
        onClick={props.onOpen}
      >
        {props.label}
      </button>
    </Card.Title>
  );
}

function distributionLabel(agent: AcpRegistryAgent): string {
  if (agent.distribution.npx) return `npx ${agent.distribution.npx.package}`;
  if (agent.distribution.uvx) return `uvx ${agent.distribution.uvx.package}`;
  if (agent.distribution.binary) return i18n._(msg`Binary`);
  return i18n._(msg`Custom`);
}

/**
 * The registry install record narrowed to one machine: the per-environment
 * version when the record tracks installations separately, otherwise the record
 * itself once the machine-scoped status confirms it.
 */
export function installedRecordForMachine(
  record: InstalledAcpRegistryAgent | undefined,
  machine: MachineDescriptor,
  scopedRegistryStatus: AgentStatus | undefined,
): InstalledAcpRegistryAgent | undefined {
  if (!record) return undefined;
  if (record.installations) {
    if (machine.ref.env.kind === "wsl") {
      const wslInstall = record.installations.wsl?.[machine.ref.env.distro];
      return wslInstall ? { ...record, version: wslInstall.version } : undefined;
    }
    const nativeInstall = record.installations.native;
    return nativeInstall ? { ...record, version: nativeInstall.version } : undefined;
  }
  if (machine.ref.env.kind === "wsl") {
    return scopedRegistryStatus ? record : undefined;
  }
  return record;
}

function detectedStatusesForKinds(
  detectedInstalledByKind: ReadonlyMap<string, AgentStatus[]>,
  ...kinds: Array<string | undefined>
): AgentStatus[] {
  return kinds.flatMap((kind) => (kind ? (detectedInstalledByKind.get(kind) ?? []) : []));
}

/** Picks the most actionable detected status across kinds: missing auth first. */
export function detectedStatusForKinds(
  detectedInstalledByKind: ReadonlyMap<string, AgentStatus[]>,
  ...kinds: Array<string | undefined>
): AgentStatus | undefined {
  const statuses = detectedStatusesForKinds(detectedInstalledByKind, ...kinds);
  return (
    statuses.find((status) => status.authState === "missing" && status.loginCommand) ??
    statuses.find((status) => status.authState === "missing") ??
    statuses[0]
  );
}

function AgentIcon(props: {
  agent: AcpRegistryAgent;
  installedKind?: string;
  isInstalled?: boolean;
}) {
  return (
    <ProviderIcon
      kind={props.installedKind ?? `acp-registry:${props.agent.id}`}
      icon={props.agent.icon}
      fallbackLabel={props.agent.name}
      className={`size-6 shrink-0 rounded-md ${props.isInstalled ? "!text-foreground !opacity-100" : ""}`}
    />
  );
}

export function AcpRegistryAgentCard(props: {
  agent: AcpRegistryAgent;
  machine: MachineDescriptor;
  installedRecord: InstalledAcpRegistryAgent | undefined;
  detectedInstalledByKind: ReadonlyMap<string, AgentStatus[]>;
  isRemoteHost: boolean;
  isMachineOnline: boolean;
  isAgentPending: boolean;
  isAuthPending: boolean;
  loginProject: Project | undefined;
  onInstall: (agent: AcpRegistryAgent) => void;
  onUpdate: (agent: AcpRegistryAgent) => void;
  onRemove: (agentId: string) => void;
  onAuthenticate: (agentId: string, methodId: string, status: AgentStatus) => void;
  onTerminalLogin: (input: {
    agentKind: string;
    agentId: string;
    status: AgentStatus;
    loginCommand: string;
    env?: Record<string, string>;
    project?: Project;
  }) => void;
  onOpenAgentSettings?: ((kind: string) => void) | undefined;
}) {
  const { t } = useLingui();
  const { agent, detectedInstalledByKind } = props;
  const adapterKind = acpGenericKind(agent.id);
  const familyKind = REGISTRY_AGENT_FAMILY_KIND[agent.id];
  const scopedRegistryStatus = detectedStatusForKinds(detectedInstalledByKind, adapterKind);
  const installedRecord = installedRecordForMachine(
    props.installedRecord,
    props.machine,
    scopedRegistryStatus,
  );
  const detectedStatuses = detectedStatusesForKinds(
    detectedInstalledByKind,
    adapterKind,
    familyKind,
  );
  const familyDetectedStatuses = detectedStatusesForKinds(detectedInstalledByKind, familyKind);
  const localStatus = detectedStatusForKinds(detectedInstalledByKind, adapterKind, familyKind);
  const localInstalled = familyDetectedStatuses.length > 0;
  const isRemoteInstalled = props.isRemoteHost && scopedRegistryStatus !== undefined;
  const rowInstalledKind = installedRecord?.adapterKind ?? familyKind;
  const canRemove = installedRecord !== undefined || isRemoteInstalled;
  const installedVersion =
    installedRecord?.version ?? (isRemoteInstalled ? scopedRegistryStatus?.version : undefined);
  const isAvailable = canRemove || localInstalled;
  const needsLogin = localStatus?.authState === "missing";
  const loginCommand = localStatus?.loginCommand;
  const agentAuthMethod = findAgentAuthMethodForStatus(localStatus);
  const terminalAuthMethod = findTerminalAuthMethodForStatus(localStatus);
  const agentAuthStatuses = needsLogin
    ? detectedStatuses.filter((status) => status.authState === "missing")
    : detectedStatuses;
  const agentAuthEntries = agentAuthStatuses.flatMap((status) => {
    const method = findAgentAuthMethodForStatus(status);
    return method ? [{ status, method }] : [];
  });
  const loginProject = props.loginProject;

  return (
    <Card className="w-full p-3.5">
      <div className="flex items-start gap-3">
        <AgentIcon
          agent={agent}
          {...(rowInstalledKind ? { installedKind: rowInstalledKind } : {})}
          isInstalled={isAvailable}
        />

        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex items-start justify-between gap-4">
            <Card.Header className="flex min-w-0 flex-1 flex-col items-start gap-1 p-0">
              <div className="flex flex-wrap items-center gap-2">
                <RegistryCardTitle
                  label={agent.name}
                  {...(isAvailable && props.onOpenAgentSettings
                    ? { onOpen: () => props.onOpenAgentSettings?.(rowInstalledKind ?? adapterKind) }
                    : {})}
                />
                <span className="text-xs font-normal tabular-nums text-muted">
                  v{installedVersion ?? agent.version}
                </span>
                <RegistryTag label={t`ACP`} />
                {APP_SUPPORTED_ACP_AGENT_IDS.has(agent.id) ? (
                  <RegistryTag label={t`Native support`} />
                ) : null}
              </div>
              <Card.Description className="line-clamp-2 text-xs text-muted">
                {agent.description}
              </Card.Description>
            </Card.Header>

            <div className="flex shrink-0 flex-col items-end gap-2">
              {canRemove ? (
                <>
                  {installedVersion !== undefined && installedVersion !== agent.version ? (
                    <Button
                      size="sm"
                      variant="tertiary"
                      isPending={props.isAgentPending}
                      isDisabled={!props.isMachineOnline}
                      onPress={() => props.onUpdate(agent)}
                    >
                      {({ isPending }) => (
                        <>
                          {isPending ? (
                            <PixelLoader size="xs" />
                          ) : (
                            <ArrowUpCircle className="size-4" />
                          )}
                          {isPending ? t`Updating` : t`Update to v${agent.version}`}
                        </>
                      )}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="tertiary"
                    className="text-danger hover:bg-danger hover:text-white"
                    isPending={props.isAgentPending}
                    isDisabled={!props.isMachineOnline}
                    onPress={() => props.onRemove(agent.id)}
                  >
                    {({ isPending }) => (
                      <>
                        {isPending ? <PixelLoader size="xs" /> : <Trash2 className="size-4" />}
                        {isPending ? t`Deleting` : t`Delete`}
                      </>
                    )}
                  </Button>
                </>
              ) : localInstalled ? (
                <span className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-muted">
                  <CheckCircle2 className="size-3.5 text-success" />
                  <Trans>Detected</Trans>
                </span>
              ) : (
                <Button
                  size="sm"
                  variant="tertiary"
                  isPending={props.isAgentPending}
                  isDisabled={!props.isMachineOnline}
                  onPress={() => props.onInstall(agent)}
                >
                  {({ isPending }) => (
                    <>
                      {isPending ? <PixelLoader size="xs" /> : <Download className="size-4" />}
                      {isPending ? t`Installing` : t`Install`}
                    </>
                  )}
                </Button>
              )}
              {isAvailable && needsLogin ? (
                <div className="flex max-w-[13rem] flex-col items-end gap-1 text-right text-xs text-warning">
                  <span className="inline-flex items-center gap-1">
                    <AlertTriangle className="size-3.5" />
                    <Trans>Sign in required</Trans>
                  </span>
                  {agentAuthMethod ? (
                    <div className="flex flex-col items-end gap-2">
                      {(agentAuthEntries.length > 0
                        ? agentAuthEntries
                        : localStatus
                          ? [{ status: localStatus, method: agentAuthMethod }]
                          : []
                      ).map((entry) => (
                        <Button
                          key={`${entry.status.kind}-${entry.status.envKind ?? "local"}-${entry.status.envDistro ?? "default"}-auth`}
                          size="sm"
                          variant="tertiary"
                          isPending={props.isAuthPending}
                          isDisabled={!props.isMachineOnline}
                          onPress={() =>
                            props.onAuthenticate(agent.id, entry.method.id, entry.status)
                          }
                        >
                          <LogIn className="size-3.5" />
                          {t`Login`}
                        </Button>
                      ))}
                    </div>
                  ) : loginCommand && localStatus ? (
                    <Button
                      size="sm"
                      variant="tertiary"
                      isPending={props.isAuthPending}
                      isDisabled={!props.isMachineOnline}
                      onPress={() =>
                        props.onTerminalLogin({
                          agentKind: adapterKind,
                          agentId: agent.id,
                          status: localStatus,
                          loginCommand,
                          ...(terminalAuthMethod?.env ? { env: terminalAuthMethod.env } : {}),
                          ...(loginProject ? { project: loginProject } : {}),
                        })
                      }
                    >
                      {({ isPending }) => (
                        <>
                          {isPending ? <PixelLoader size="xs" /> : <LogIn className="size-3.5" />}
                          {isPending ? t`Signing in` : t`Login`}
                        </>
                      )}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <Card.Footer className="flex flex-wrap items-start gap-x-4 gap-y-2 p-0 text-xs text-muted">
            <span className="font-medium">
              <Trans>ID: {agent.id}</Trans>
            </span>
            <span>{distributionLabel(agent)}</span>
            {agent.repository ? (
              <button
                type="button"
                className="inline-flex items-center gap-1 text-muted transition-colors hover:text-foreground"
                onClick={() => void readBridge().openExternal(agent.repository!)}
              >
                <GitFork className="size-3.5" />
                <Trans>Repository</Trans>
              </button>
            ) : null}
            {agent.website ? (
              <button
                type="button"
                className="inline-flex items-center gap-1 text-muted transition-colors hover:text-foreground"
                onClick={() => void readBridge().openExternal(agent.website!)}
              >
                <Link className="size-3.5" />
                <Trans>Website</Trans>
              </button>
            ) : null}
          </Card.Footer>
        </div>
      </div>
    </Card>
  );
}
