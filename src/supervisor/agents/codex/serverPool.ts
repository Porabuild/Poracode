import type {
  ProviderTransportProcess,
  StartedProviderTransport,
} from "@/shared/native/providerTransportClient";
import { createHash } from "node:crypto";
import type { ProjectLocation, ResolvedMcpServer } from "@/shared/contracts";
import { codexAgentSettingOverrideArgs } from "@/shared/agents/codexAgentSettings";
import { resolveNodeForDistro } from "../../wsl/runtime";
import type { CreateStructuredSessionInput } from "../base";
import { buildCodexMcp } from "./mcpConfig";
import { isCodexAgentsConfigSupported } from "./agentsConfigSupport";
import { buildCodexAppServerCommand } from "./argv";
import type { CodexLocalProfileRoute } from "@/shared/agents/codex/localProfile";
import { CodexAppServerConnection } from "./appServerRpc";
import { buildCodexMcpSkillConflictArgs } from "./mcpSkillConflicts";
import { CODEX_TRANSPORT, CodexStdioTransport } from "./stdioTransport";
import { startProviderTransport } from "@/shared/native/providerTransportClient";

interface ServerSnapshot {
  appServer: ProviderTransportProcess;
  connection: CodexAppServerConnection;
  transport: CodexStdioTransport;
}

interface PoolEntry {
  ready: Promise<ServerSnapshot>;
  leases: number;
  /**
   * Set when the final lease was released while an acquisition was still
   * resolving its async pool key. The process is torn down once the pending
   * acquisition either reserves a lease or finishes without one.
   */
  pendingTeardown?: boolean;
}

export interface AcquiredCodexAppServer {
  connection: CodexAppServerConnection;
  dispose(): void;
}

const THREAD_SCOPED_MCP_SERVER_IDS = new Set(["app-controls", "browser", "chrome", "computer-use"]);
const pool = new Map<string, PoolEntry>();
const spawnedAppServers = new Set<ProviderTransportProcess>();
const spawnedConnections = new Set<CodexAppServerConnection>();
/**
 * Acquisitions that have not reserved a lease yet because their pool key is
 * still being computed (skill-conflict reads are worker-backed). While any
 * acquisition is pending, a released last lease defers teardown so the
 * in-flight acquisition can still join the live process instead of spawning a
 * duplicate.
 */
let pendingAcquisitions = 0;

function executionRuntimeKey(location: ProjectLocation): string {
  switch (location.kind) {
    case "windows":
      return "windows";
    case "wsl":
      return `wsl:${location.distro}`;
    case "posix":
      return "posix";
  }
}

function normalizedMcpServer(server: ResolvedMcpServer): ResolvedMcpServer {
  if (!THREAD_SCOPED_MCP_SERVER_IDS.has(server.id) || server.transport.type === "stdio") {
    return server;
  }
  const url = new URL(server.transport.url);
  url.searchParams.delete("thread");
  url.searchParams.delete("title");
  url.searchParams.delete("disable");
  return {
    ...server,
    transport: {
      ...server.transport,
      url: url.toString(),
    },
  };
}

async function poolFingerprint(
  location: ProjectLocation,
  mcpServers: readonly ResolvedMcpServer[],
  nativeMcpNames: readonly string[],
): Promise<string> {
  const normalizedServers = mcpServers.map(normalizedMcpServer);
  const mcp = buildCodexMcp(normalizedServers, nativeMcpNames);
  return createHash("sha256")
    .update(
      JSON.stringify({
        servers: normalizedServers,
        env: mcp.env,
        config: mcp.config,
        skillConflictArgs: await buildCodexMcpSkillConflictArgs(location, normalizedServers),
      }),
    )
    .digest("hex");
}

/**
 * Identity of one shareable app-server process. Async because the skill
 * fingerprint reads the distro's codex home through the WSL staging worker
 * (never a synchronous UNC handle) before the key can be computed.
 */
export async function codexAppServerPoolKey(
  location: ProjectLocation,
  mcpServers: readonly ResolvedMcpServer[],
  wslExecPath?: string,
  wslNodePath?: string,
  env?: Record<string, string>,
  agentSettings?: Record<string, boolean | string>,
  nativeMcpNames: readonly string[] = [],
  localKey?: string,
): Promise<string> {
  // A profile's `CODEX_HOME` selects the account the app-server runs as, so
  // profiles must never share a pooled server with each other or the base.
  const envFingerprint = env
    ? createHash("sha256")
        .update(JSON.stringify(Object.entries(env).toSorted(([a], [b]) => a.localeCompare(b))))
        .digest("hex")
    : "";
  return [
    executionRuntimeKey(location),
    wslExecPath ?? "",
    wslNodePath ?? "",
    await poolFingerprint(location, mcpServers, nativeMcpNames),
    envFingerprint,
    // Sub-agent defaults are fixed at spawn, so a changed setting needs a fresh server.
    codexAgentSettingOverrideArgs(agentSettings, await isCodexAgentsConfigSupported(location)).join(
      " ",
    ),
    localKey ?? "",
  ].join("|");
}

async function spawnAppServer(
  command: Awaited<ReturnType<typeof buildCodexAppServerCommand>>,
): Promise<StartedProviderTransport> {
  return startProviderTransport(CODEX_TRANSPORT, {
    command: command.command,
    args: command.args,
    ...(command.cwd !== undefined ? { cwd: command.cwd } : {}),
    env: { ...command.env, TERM: "xterm-256color" },
  });
}

async function spawnAndWire(
  input: CreateStructuredSessionInput,
  wslExecPath: string | undefined,
  wslNodePath: string | undefined,
  onExit: (appServer: ProviderTransportProcess, connection: CodexAppServerConnection) => void,
  nativeMcpNames: readonly string[],
  local?: CodexLocalProfileRoute,
): Promise<ServerSnapshot> {
  const started = await spawnAppServer(
    await buildCodexAppServerCommand(input.projectLocation, {
      ...(wslExecPath !== undefined ? { wslExecPath } : {}),
      ...(wslNodePath !== undefined ? { wslNodePath } : {}),
      ...(input.mcpServers !== undefined ? { mcpServers: input.mcpServers } : {}),
      ...(input.env ? { env: input.env } : {}),
      ...(input.agentSettings ? { agentSettings: input.agentSettings } : {}),
      ...(local ? { local } : {}),
      includeMcpConfig: false,
      nativeMcpNames,
    }),
  );
  const appServer = started.child;
  spawnedAppServers.add(appServer);
  const transport = new CodexStdioTransport(appServer);
  const connection = new CodexAppServerConnection(transport);
  spawnedConnections.add(connection);
  appServer.prependOnceListener("exit", () => onExit(appServer, connection));

  try {
    await started.ready;
  } catch (error) {
    spawnedAppServers.delete(appServer);
    spawnedConnections.delete(connection);
    connection.dispose(new Error("Codex app-server failed during startup."));
    if (!appServer.killed) appServer.kill();
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Codex app-server failed to spawn: ${detail}${transport.formatOutput()}`, {
      cause: error,
    });
  }
  if (appServer.exitCode !== null) {
    spawnedAppServers.delete(appServer);
    spawnedConnections.delete(connection);
    connection.dispose(new Error("Codex app-server exited during startup."));
    throw new Error(`Codex app-server exited early.${transport.formatOutput()}`);
  }

  return { appServer, connection, transport };
}

function teardownEntry(key: string, entry: PoolEntry, snapshot: ServerSnapshot): void {
  if (pool.get(key) === entry) pool.delete(key);
  spawnedConnections.delete(snapshot.connection);
  spawnedAppServers.delete(snapshot.appServer);
  snapshot.connection.dispose(new Error("Last Codex app-server pool lease released."));
  if (!snapshot.appServer.killed) snapshot.appServer.kill();
}

/** Run deferred teardowns once no acquisition is still computing its pool key. */
function flushPendingTeardowns(): void {
  if (pendingAcquisitions > 0) return;
  for (const [key, entry] of [...pool]) {
    if (!entry.pendingTeardown || entry.leases > 0) continue;
    void entry.ready
      .then((snapshot) => teardownEntry(key, entry, snapshot))
      .catch(() => {
        if (pool.get(key) === entry) pool.delete(key);
      });
  }
}

export async function acquireCodexAppServer(
  input: CreateStructuredSessionInput,
  wslExecPath?: string,
  nativeMcpNames: readonly string[] = [],
  local?: CodexLocalProfileRoute,
): Promise<AcquiredCodexAppServer> {
  pendingAcquisitions += 1;
  try {
    const wslNodePath =
      input.projectLocation.kind === "wsl"
        ? (await resolveNodeForDistro(input.projectLocation.distro)).nodePath
        : undefined;
    const mcpServers = input.mcpServers ?? [];
    const key = await codexAppServerPoolKey(
      input.projectLocation,
      mcpServers,
      wslExecPath,
      wslNodePath,
      input.env,
      input.agentSettings,
      nativeMcpNames,
      local ? JSON.stringify(local) : undefined,
    );
    let entry = pool.get(key);
    if (!entry) {
      const ready = spawnAndWire(
        input,
        wslExecPath,
        wslNodePath,
        (appServer, connection) => {
          spawnedAppServers.delete(appServer);
          spawnedConnections.delete(connection);
          if (pool.get(key) === entry) pool.delete(key);
        },
        nativeMcpNames,
        local,
      );
      entry = { ready, leases: 0 };
      pool.set(key, entry);
      ready.catch(() => {
        if (pool.get(key) === entry) pool.delete(key);
      });
    }

    entry.pendingTeardown = false;
    entry.leases += 1;
    let snapshot: ServerSnapshot;
    try {
      snapshot = await entry.ready;
    } catch (error) {
      entry.leases -= 1;
      throw error;
    }
    let released = false;
    return {
      connection: snapshot.connection,
      dispose: () => {
        if (released) return;
        released = true;
        entry.leases -= 1;
        if (entry.leases > 0) return;
        if (pendingAcquisitions > 0) {
          entry.pendingTeardown = true;
          return;
        }
        teardownEntry(key, entry, snapshot);
      },
    };
  } finally {
    pendingAcquisitions -= 1;
    flushPendingTeardowns();
  }
}

export function shutdownSpawnedCodexAppServers(): void {
  pool.clear();
  const error = new Error("Codex app-server pool disposed.");
  for (const connection of spawnedConnections) {
    connection.dispose(error);
  }
  spawnedConnections.clear();
  for (const appServer of spawnedAppServers) {
    if (!appServer.killed) appServer.kill();
  }
  spawnedAppServers.clear();
}
