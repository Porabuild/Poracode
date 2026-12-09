import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { McpTransport, ProjectLocation, ResolvedMcpServer } from "@/shared/contracts";
import { markDistroBinaryExecutable, resolveDistroArch } from "../wsl/runtime";
import { deployFilesToWslTempBase, resolveWslHelpersDir } from "../wsl/wslDeploy";
import {
  MCP_FILTER_CONFIG_ENV,
  MCP_FILTER_CONFIG_V1_ENV,
  MCP_FILTER_CONFIG_V2_ENV,
  MCP_FILTER_CONFIG_V3_ENV,
  MCP_HTTP_RELAY_CONFIG_ENV,
  MCP_STDIO_CONFIG_ENV,
  MCP_STDIO_CONFIG_VERSION,
  encodeMcpHttpRelayConfig,
} from "./mcpToolFilterConfig";

interface FilterOptions {
  remoteViaStdio?: boolean;
  proxyStdioCwd?: boolean;
  isolateConnectionFailures?: boolean;
  omitInvalidSchemaPatterns?: boolean;
  maxSchemaDepth?: number;
}

/**
 * Every spawned MCP proxy/relay/filter/stdio helper is the native
 * `poracode-mcp-relay` binary; there is no JavaScript fallback.
 */
interface McpLaunchHelper {
  path: string;
  env: Record<string, string>;
}

function requiresFiltering(server: ResolvedMcpServer, options: FilterOptions): boolean {
  return (
    options.isolateConnectionFailures === true ||
    (server.disabledTools?.length ?? 0) > 0 ||
    (options.remoteViaStdio === true && server.transport.type !== "stdio")
  );
}

/**
 * Transports this module wrapped in a launch helper. Marking the produced
 * object (rather than sniffing env keys) keeps a user stdio server that
 * happens to carry a helper env var from skipping the filter; a copied
 * transport that loses the marker only costs an extra relay, never a bypass.
 */
const helperRelayTransports = new WeakSet<McpTransport>();

/** A Poracode launch helper already relays this server under its policy. */
function isHelperRelay(transport: McpTransport): boolean {
  return helperRelayTransports.has(transport);
}

/** A Poracode-served endpoint applies the server's tool policy itself. */
function isHostEndpoint(server: ResolvedMcpServer): boolean {
  return server.directTransport !== undefined && server.transport.type === "http";
}

function filterConfig(server: ResolvedMcpServer, options: FilterOptions): string {
  return Buffer.from(
    JSON.stringify({
      ...(options.maxSchemaDepth !== undefined
        ? {
            version: 3,
            maxSchemaDepth: options.maxSchemaDepth,
            ...(options.omitInvalidSchemaPatterns ? { omitInvalidSchemaPatterns: true } : {}),
            ...(!requiresFiltering(server, options) ? { schemaOnly: true } : {}),
          }
        : options.omitInvalidSchemaPatterns
          ? {
              version: 2,
              omitInvalidSchemaPatterns: true,
              // New native wrappers preserve the rest of the protocol and stdio
              // environment; existing filtering lanes retain their old policy.
              ...(!requiresFiltering(server, options) ? { schemaOnly: true } : {}),
            }
          : options.isolateConnectionFailures
            ? { version: 1 }
            : {}),
      ...(options.isolateConnectionFailures ? { isolateConnectionFailures: true } : {}),
      server,
      disabledTools: server.disabledTools ?? [],
    }),
    "utf8",
  ).toString("base64url");
}

/** Staged target id of the native relay for this host, when one exists. */
export function nativeRelayTargetId(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (platform === "darwin") return "darwin-universal";
  if (platform === "win32") {
    return arch === "x64" || arch === "arm64" ? `win32-${arch}` : undefined;
  }
  if (platform === "linux") {
    return arch === "x64" || arch === "arm64" ? `linux-${arch}` : undefined;
  }
  return undefined;
}

/** Staged native relay binary for this host, when the prepare script produced one. */
export function nativeMcpRelayBinaryPath(helpersDir: string): string | undefined {
  const id = nativeRelayTargetId();
  if (!id) return undefined;
  const path = join(
    helpersDir,
    "mcp-relay",
    id,
    process.platform === "win32" ? "poracode-mcp-relay.exe" : "poracode-mcp-relay",
  );
  return existsSync(path) ? path : undefined;
}

function nativeRelayPath(helpersDir: string | undefined): string | undefined {
  return helpersDir ? nativeMcpRelayBinaryPath(helpersDir) : undefined;
}

/** Staged static musl native relay binary for a WSL distro of `arch`. */
function wslNativeMcpRelayBinaryPath(
  helpersDir: string | undefined,
  arch: "x64" | "arm64" | null,
): string | undefined {
  if (!helpersDir || !arch) return undefined;
  const path = join(helpersDir, "mcp-relay", `linux-${arch}`, "poracode-mcp-relay");
  return existsSync(path) ? path : undefined;
}

function stagedRelayManifest(
  helpersDir: string | undefined,
): { helperVersion: string } | undefined {
  if (!helpersDir) return undefined;
  try {
    const raw = JSON.parse(
      readFileSync(join(helpersDir, "mcp-relay", "manifest.json"), "utf8"),
    ) as {
      helper?: unknown;
      helperVersion?: unknown;
    };
    if (raw?.helper !== "poracode-mcp-relay" || typeof raw.helperVersion !== "string") {
      return undefined;
    }
    return { helperVersion: raw.helperVersion };
  } catch {
    return undefined;
  }
}

/** `helperVersion >= minimum`; a malformed staged manifest is never eligible. */
function relayHelperVersionAtLeast(
  helpersDir: string | undefined,
  minimum: readonly [number, number, number],
): boolean {
  const manifest = stagedRelayManifest(helpersDir);
  if (!manifest) return false;
  const parts = manifest.helperVersion.split(".").map((part) => Number(part));
  if (parts.length !== 3 || parts.some((part) => !Number.isSafeInteger(part) || part < 0)) {
    return false;
  }
  for (let index = 0; index < 3; index += 1) {
    const value = parts[index]!;
    const floor = minimum[index]!;
    if (value > floor) return true;
    if (value < floor) return false;
  }
  return true;
}

/**
 * `https:` streamable-HTTP and legacy `sse` upstream transports (plus every
 * earlier mode: stdio launcher, HTTP relay, tool filtering, schema proxying,
 * and `isolateConnectionFailures`) require native `poracode-mcp-relay`
 * `>= 0.3.0`. Older or unmanifested staged binaries are never eligible.
 */
export function nativeRelaySupportsAllTransports(helpersDir: string | undefined): boolean {
  return relayHelperVersionAtLeast(helpersDir, [0, 3, 0]);
}

function launchHelper(
  server: ResolvedMcpServer,
  options: FilterOptions,
  nativeRelay: string,
): McpLaunchHelper {
  const transport = server.transport;
  if (
    transport.type === "http" &&
    isHostEndpoint(server) &&
    options.omitInvalidSchemaPatterns !== true &&
    options.maxSchemaDepth === undefined &&
    // Isolation needs the filter proxy's diagnostic tool, not a transparent relay.
    options.isolateConnectionFailures !== true
  ) {
    const env = {
      [MCP_HTTP_RELAY_CONFIG_ENV]: encodeMcpHttpRelayConfig({
        url: transport.url,
        headers: transport.headers,
        timeoutMs: server.timeoutMs,
        disabledTools: [...(server.disabledTools ?? [])],
      }),
    };
    // The native relay serves `http:` and `https:` endpoints alike.
    return { path: nativeRelay, env };
  }
  if (
    options.omitInvalidSchemaPatterns === true ||
    options.maxSchemaDepth !== undefined ||
    requiresFiltering(server, options)
  ) {
    const env = {
      [options.maxSchemaDepth !== undefined
        ? MCP_FILTER_CONFIG_V3_ENV
        : options.omitInvalidSchemaPatterns
          ? MCP_FILTER_CONFIG_V2_ENV
          : options.isolateConnectionFailures
            ? MCP_FILTER_CONFIG_V1_ENV
            : MCP_FILTER_CONFIG_ENV]: filterConfig(server, options),
    };
    return { path: nativeRelay, env };
  }
  const env = {
    [MCP_STDIO_CONFIG_ENV]: Buffer.from(
      JSON.stringify({ version: MCP_STDIO_CONFIG_VERSION, server }),
    ).toString("base64url"),
  };
  return { path: nativeRelay, env };
}

export async function prepareMcpToolFilters<T extends ResolvedMcpServer>(
  servers: readonly T[],
  location: ProjectLocation,
  options: FilterOptions = {},
): Promise<T[]> {
  const transformsTools =
    options.omitInvalidSchemaPatterns === true ||
    options.maxSchemaDepth !== undefined ||
    options.isolateConnectionFailures === true;
  const needsProxy = (server: T) => {
    // Relaying a relay would only add another process per agent session.
    if (isHelperRelay(server.transport) && !transformsTools) return false;
    if (isHostEndpoint(server)) return options.remoteViaStdio === true || transformsTools;
    return (
      transformsTools ||
      (server.disabledTools?.length ?? 0) > 0 ||
      (options.remoteViaStdio === true && server.transport.type !== "stdio") ||
      Boolean(options.proxyStdioCwd && server.transport.type === "stdio" && server.transport.cwd)
    );
  };
  const proxiedServers = servers.filter(needsProxy);
  if (proxiedServers.length === 0) return [...servers];

  const helpersDir = resolveWslHelpersDir();
  // Selection trusts only the staged helperVersion; the native helper
  // revalidates its envelope versions before connecting, so a mismatched
  // manifest/binary pair fails closed instead of running an unknown protocol.
  // There is no JavaScript fallback: a missing or < 0.3.0 binary is fatal.
  if (!nativeRelaySupportsAllTransports(helpersDir)) {
    throw new Error("Poracode MCP launch helper is unavailable.");
  }
  const helperByServer = new Map<T, McpLaunchHelper>();
  const assignHelpers = (nativeRelay: string): void => {
    helperByServer.clear();
    for (const server of proxiedServers) {
      helperByServer.set(server, launchHelper(server, options, nativeRelay));
    }
  };

  if (location.kind === "wsl") {
    // WSL2 runs the host architecture; a missing probe or an unstaged binary
    // for that arch fails closed instead of executing the wrong ELF.
    const distroArch = await resolveDistroArch(location.distro);
    const wslNativeSrc = wslNativeMcpRelayBinaryPath(helpersDir, distroArch);
    if (!wslNativeSrc) {
      throw new Error("Poracode MCP launch helper is unavailable.");
    }
    const wslNativeRel = "mcp-filter/poracode-mcp-relay";
    const deployed = await deployFilesToWslTempBase(
      location.distro,
      `poracode-mcp-filter-${process.pid}`,
      [{ src: wslNativeSrc, relDest: wslNativeRel }],
    );
    if (!deployed) throw new Error("Poracode MCP launch helper could not be deployed to WSL.");
    const linuxNativePath = `${deployed.linuxBaseDir}/${wslNativeRel}`;
    if (
      !(await markDistroBinaryExecutable(
        location.distro,
        linuxNativePath,
        ...((deployed.filesWritten ?? 0) > 0 ? [{ force: true }] : []),
      ))
    ) {
      throw new Error("Poracode MCP launch helper could not be deployed to WSL.");
    }
    assignHelpers(linuxNativePath);
  } else {
    const nativeRelay = nativeRelayPath(helpersDir);
    if (!nativeRelay) {
      throw new Error("Poracode MCP launch helper is unavailable.");
    }
    assignHelpers(nativeRelay);
  }

  return servers.map((server) => {
    const helper = helperByServer.get(server);
    if (!helper) return server;
    const { directTransport, ...relayed } = server;
    // Let the native connection owner expand values and apply its reserved
    // environment policy before a schema-only wrapper starts the server.
    const inheritedServerStdioEnv =
      (options.omitInvalidSchemaPatterns || options.maxSchemaDepth !== undefined) &&
      !requiresFiltering(server, options) &&
      server.transport.type === "stdio"
        ? server.transport.env
        : {};
    const transport: McpTransport = {
      type: "stdio",
      command: helper.path,
      args: [] as string[],
      env: {
        ...inheritedServerStdioEnv,
        ...helper.env,
      },
      cwd: location.kind === "wsl" ? location.linuxPath : location.path,
    };
    helperRelayTransports.add(transport);
    return {
      ...relayed,
      // A direct connection would bypass schema normalization.
      ...(directTransport &&
      options.omitInvalidSchemaPatterns !== true &&
      options.maxSchemaDepth === undefined
        ? { directTransport }
        : {}),
      transport,
    } as T;
  });
}
