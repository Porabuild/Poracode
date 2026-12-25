import { useCallback, useState } from "react";
import { agentStatusForPresentation } from "@/shared/agentSelection";
import type { AgentStatus, ScheduledTaskRun, ScheduleRunInboxQuery } from "@/shared/contracts";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { isRemoteSession } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { callHostProcedure } from "@/renderer/state/hostProcedures";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSettingsHostServer } from "@/renderer/state/settingsHostStore";

export const LOCAL_MACHINE_ID = "local";

/** Automations run in the structured runtime, so only signed-in GUI agents qualify. */
function runnableAgents(statuses: readonly AgentStatus[]): AgentStatus[] {
  return statuses
    .filter((agent) =>
      (agent.capabilities.presentationModes ?? [agent.capabilities.presentationMode]).includes(
        "gui",
      ),
    )
    .map((agent) => agentStatusForPresentation(agent, "gui"))
    .filter(
      (agent) =>
        agent.installed && agent.authState !== "missing" && agent.capabilities.models.length > 0,
    );
}

/**
 * The machine whose automations are shown. The host that owns a project also
 * owns and runs its automations; every read here goes to that host. Compact
 * clients pick their host outside this page and pass it as `remoteDesktopId`.
 */
export function useAutomationHost(options: {
  compact: boolean;
  remoteDesktopId: string | undefined;
}) {
  const [selectedId, setSelectedId] = useState(LOCAL_MACHINE_ID);
  const servers = useRemoteServersStore((state) => state.servers);
  // A removed server must not leave a dead machine selected.
  const machineId =
    !options.compact && servers.some((server) => remoteConnectionKey(server) === selectedId)
      ? selectedId
      : LOCAL_MACHINE_ID;
  const hostKey = machineId === LOCAL_MACHINE_ID ? undefined : machineId;
  const attachedServer = useSettingsHostServer();
  // A browser is attached to a paired host, so that host's rows are mirrored too.
  const remoteKey =
    hostKey ??
    options.remoteDesktopId ??
    (isRemoteSession() && attachedServer ? remoteConnectionKey(attachedServer) : undefined);
  const server = servers.find((candidate) => remoteConnectionKey(candidate) === remoteKey);
  // The desktop app always ships with its own host; any other host may be older.
  const supportsOptions =
    remoteKey === undefined && !isRemoteSession()
      ? true
      : server?.automationOptionsAvailable === true;
  const { windows } = useHostAgentStatusPools(hostKey);

  const loadSnapshot = useCallback(
    (query: ScheduleRunInboxQuery) => callHostProcedure(hostKey, "getAutomationsSnapshot", query),
    [hostKey],
  );
  const loadInbox = useCallback(
    (query: ScheduleRunInboxQuery) => callHostProcedure(hostKey, "getScheduleRunInbox", query),
    [hostKey],
  );
  const loadRuns = useCallback(
    (id: string): Promise<ScheduledTaskRun[]> =>
      callHostProcedure(hostKey, "getScheduleRuns", { id }),
    [hostKey],
  );
  /** Runs carry the host's thread id; paired hosts are mirrored here under another id. */
  const resolveThreadId = useCallback(
    (hostThreadId: string): string =>
      remoteKey === undefined
        ? hostThreadId
        : (useAppStore
            .getState()
            .threads.find(
              (thread) => thread.remoteServerId === remoteKey && thread.remoteId === hostThreadId,
            )?.id ?? hostThreadId),
    [remoteKey],
  );

  return {
    machineId,
    /** The connection that commands go through; undefined is the attached host. */
    hostKey,
    /** The paired host whose mirrored projects, threads and events belong here. */
    remoteKey,
    /** Identifies this host's data in caches and change events. */
    scope: `${machineId}:${remoteKey ?? ""}`,
    hasPairedMachines: servers.length > 0,
    /** Whether this host can run shell commands and stop at an end date. */
    supportsOptions,
    agents: runnableAgents(windows),
    selectMachine: (id: string | null) => setSelectedId(id ?? LOCAL_MACHINE_ID),
    loadSnapshot,
    loadInbox,
    loadRuns,
    resolveThreadId,
  };
}

export type AutomationHost = ReturnType<typeof useAutomationHost>;
