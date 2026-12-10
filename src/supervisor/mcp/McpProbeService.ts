import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  mcpProbePayloadSchema,
  mcpProbeResultSchema,
  type McpProbeEnvironment,
  type McpProbePayload,
  type McpProbeResult,
  type McpServer,
  type ProjectLocation,
} from "@/shared/contracts";
import { terminateProcessTree } from "@/shared/processTree";
import { getWslCommand } from "../agents/base";
import { markDistroBinaryExecutable, resolveDistroArch } from "../wsl/runtime";
import { deployFilesToWslTempBase, resolveWslHelpersDir } from "../wsl/wslDeploy";
import { nativeMcpRelayBinaryPath } from "./McpToolFilterService";
import { unavailableMcpProbeResult } from "./probeMcpServer";

const PROBE_OUTPUT_MAX_BYTES = 64 * 1024;

type WslLocation = Extract<ProjectLocation, { kind: "wsl" }>;
type HostProbe = (
  server: McpServer,
  environment: McpProbeEnvironment,
  signal: AbortSignal,
) => Promise<McpProbeResult>;
type WslProbe = (
  server: McpServer,
  location: WslLocation,
  environment: McpProbeEnvironment,
  signal: AbortSignal,
) => Promise<McpProbeResult>;

export interface McpProbeServiceOptions {
  probeHost?: HostProbe;
  probeWsl?: WslProbe;
  /**
   * Optional: attaches a stored OAuth `Authorization` header to HTTP/SSE
   * servers before probing. Returning undefined explicitly denies the probe;
   * an authorization error retains the ordinary unauthenticated challenge path.
   */
  applyAuthorization?: (server: McpServer) => Promise<McpServer | undefined>;
}

function applyProjectCwd(server: McpServer, location: ProjectLocation | undefined): McpServer {
  if (!location || server.transport.type !== "stdio" || server.transport.cwd) return server;
  const cwd = location.kind === "wsl" ? location.linuxPath : location.path;
  return { ...server, transport: { ...server.transport, cwd } };
}

function abortPromise(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/**
 * The staged relay manifest must advertise the `--probe` capability: a
 * binary staged before the probe mode shipped has the same helper version
 * but no such mode, so it fails closed here instead of being invoked.
 */
function probeCapableManifest(helpersDir: string | undefined): boolean {
  if (!helpersDir) return false;
  try {
    const raw = JSON.parse(
      readFileSync(join(helpersDir, "mcp-relay", "manifest.json"), "utf8"),
    ) as { helper?: unknown; helperVersion?: unknown; probe?: unknown };
    return (
      raw?.helper === "poracode-mcp-relay" &&
      typeof raw.helperVersion === "string" &&
      raw.helperVersion.length > 0 &&
      raw.probe === true
    );
  } catch {
    return false;
  }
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

/**
 * Spawns `poracode-mcp-relay --probe` (directly on the host, or via `wsl.exe`
 * inside the distro), feeds it the bounded `{ server, environment }` payload,
 * and parses its single `McpProbeResult` JSON line. Server stderr stays
 * ignored so probe output never copies it into Poracode logs.
 */
function runProbeProcess(
  command: string,
  args: readonly string[],
  server: McpServer,
  environment: McpProbeEnvironment,
  signal: AbortSignal,
): Promise<McpProbeResult> {
  return new Promise<McpProbeResult>((resolve) => {
    let child: ChildProcess | undefined;
    let output = "";
    let settled = false;
    const finish = (result: McpProbeResult): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    // The relay runs in its own POSIX process group (detached spawn below),
    // so aborting kills the relay's whole tree — including a probed stdio
    // server it spawned — instead of only the relay pid. On Windows,
    // terminateProcessTree's taskkill /T walk covers the tree.
    const terminateRelayTree = (): void => {
      if (!child || typeof child.pid !== "number") return;
      terminateProcessTree(
        child.pid,
        process.platform === "win32" ? undefined : { ownedProcessGroup: true },
      );
    };
    const onAbort = (): void => {
      terminateRelayTree();
      finish(unavailableMcpProbeResult("timeout", environment, "Connection timed out."));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawn(command, [...args], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        // POSIX: own process group so terminateRelayTree can kill(-pid).
        detached: process.platform !== "win32",
      });
    } catch {
      finish(unavailableMcpProbeResult("probe-unavailable", environment));
      return;
    }

    child.on("error", () => finish(unavailableMcpProbeResult("probe-unavailable", environment)));
    child.stdin?.on("error", () => {
      terminateRelayTree();
      finish(unavailableMcpProbeResult("probe-unavailable", environment));
    });
    child.stdout?.on("error", () => {
      terminateRelayTree();
      finish(unavailableMcpProbeResult("probe-unavailable", environment));
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      output += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (Buffer.byteLength(output, "utf8") > PROBE_OUTPUT_MAX_BYTES && child) {
        terminateRelayTree();
        finish(unavailableMcpProbeResult("protocol-error", environment));
      }
    });
    child.on("close", () => {
      if (settled) return;
      try {
        const result = mcpProbeResultSchema.parse(JSON.parse(output));
        finish({ ...result, environment });
      } catch {
        finish(unavailableMcpProbeResult("probe-unavailable", environment));
      }
    });

    child.stdin?.end(JSON.stringify({ server, environment }));
  });
}

async function runHostProbe(
  server: McpServer,
  environment: McpProbeEnvironment,
  signal: AbortSignal,
): Promise<McpProbeResult> {
  const helpersDir = resolveWslHelpersDir();
  const binary = helpersDir ? nativeMcpRelayBinaryPath(helpersDir) : undefined;
  if (!binary || !probeCapableManifest(helpersDir)) {
    return unavailableMcpProbeResult("probe-unavailable", environment);
  }
  return runProbeProcess(binary, ["--probe"], server, environment, signal);
}

async function runWslProbe(
  server: McpServer,
  location: WslLocation,
  environment: McpProbeEnvironment,
  signal: AbortSignal,
): Promise<McpProbeResult> {
  const helpersDir = resolveWslHelpersDir();
  if (!probeCapableManifest(helpersDir)) {
    return unavailableMcpProbeResult("probe-unavailable", environment);
  }
  // WSL2 runs the host architecture; a missing probe or an unstaged binary
  // for that arch fails closed instead of executing the wrong ELF.
  const distroArch = await Promise.race([resolveDistroArch(location.distro), abortPromise(signal)]);
  if (signal.aborted) throw signal.reason;
  const binarySource = wslNativeMcpRelayBinaryPath(helpersDir, distroArch);
  if (!binarySource) {
    return unavailableMcpProbeResult("probe-unavailable", environment);
  }

  const deployed = await deployFilesToWslTempBase(
    location.distro,
    `poracode-mcp-probe-${process.pid}`,
    [{ src: binarySource, relDest: "mcp-probe/poracode-mcp-relay" }],
    { signal },
  );
  if (!deployed) return unavailableMcpProbeResult("probe-unavailable", environment);
  if (signal.aborted) throw signal.reason;
  const linuxBinary = `${deployed.linuxBaseDir}/mcp-probe/poracode-mcp-relay`;
  if (
    !(await markDistroBinaryExecutable(
      location.distro,
      linuxBinary,
      ...((deployed.filesWritten ?? 0) > 0 ? [{ force: true }] : []),
    ))
  ) {
    return unavailableMcpProbeResult("probe-unavailable", environment);
  }
  if (signal.aborted) throw signal.reason;

  return runProbeProcess(
    getWslCommand(),
    ["-d", location.distro, "--cd", location.linuxPath, "--", linuxBinary, "--probe"],
    server,
    environment,
    signal,
  );
}

export class McpProbeService {
  private readonly probeHost: HostProbe;
  private readonly probeWsl: WslProbe;
  private readonly applyAuthorization:
    | ((server: McpServer) => Promise<McpServer | undefined>)
    | undefined;
  private readonly active = new Set<AbortController>();

  constructor(options: McpProbeServiceOptions = {}) {
    this.probeHost = options.probeHost ?? runHostProbe;
    this.probeWsl = options.probeWsl ?? runWslProbe;
    this.applyAuthorization = options.applyAuthorization;
  }

  async probe(input: McpProbePayload): Promise<McpProbeResult> {
    const payload = mcpProbePayloadSchema.parse(input);
    const environment: McpProbeEnvironment = {
      runtime: payload.projectLocation?.kind === "wsl" ? "wsl" : "host",
      projectScoped: payload.projectLocation !== undefined,
    };
    let server = applyProjectCwd(payload.server, payload.projectLocation);
    if (this.applyAuthorization) {
      const authorized = await this.applyAuthorization(server).catch(() => server);
      if (!authorized) return unavailableMcpProbeResult("probe-unavailable", environment);
      server = authorized;
    }
    const controller = new AbortController();
    this.active.add(controller);
    // The native probe enforces `timeoutMs` itself; this timer is the outer
    // bound that also terminates the relay process tree on expiry.
    const timeout = setTimeout(
      () => controller.abort(new DOMException("The operation timed out", "TimeoutError")),
      server.timeoutMs,
    );
    timeout.unref?.();

    try {
      if (payload.projectLocation?.kind === "wsl") {
        return await this.probeWsl(server, payload.projectLocation, environment, controller.signal);
      }
      return await this.probeHost(server, environment, controller.signal);
    } catch {
      return controller.signal.aborted
        ? unavailableMcpProbeResult("timeout", environment, "Connection timed out.")
        : unavailableMcpProbeResult("probe-unavailable", environment);
    } finally {
      clearTimeout(timeout);
      this.active.delete(controller);
    }
  }

  dispose(): void {
    for (const controller of this.active) controller.abort();
    this.active.clear();
  }
}
