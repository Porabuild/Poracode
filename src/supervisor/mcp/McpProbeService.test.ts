import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  McpProbeEnvironment,
  McpProbeResult,
  McpServer,
  ProjectLocation,
} from "@/shared/contracts";
import { nativeMcpRelayBinaryPath } from "./McpToolFilterService";
import { McpProbeService } from "./McpProbeService";

afterEach(() => {
  vi.unstubAllEnvs();
});

type HostProbe = (
  server: McpServer,
  environment: McpProbeEnvironment,
  signal: AbortSignal,
) => Promise<McpProbeResult>;
type WslProbe = (
  server: McpServer,
  location: Extract<ProjectLocation, { kind: "wsl" }>,
  environment: McpProbeEnvironment,
  signal: AbortSignal,
) => Promise<McpProbeResult>;

const server: McpServer = {
  id: "test",
  name: "test",
  description: "",
  enabled: true,
  timeoutMs: 2_000,
  transport: { type: "stdio", command: "test-command", args: [], env: {} },
};

function available(runtime: "host" | "wsl", projectScoped: boolean): McpProbeResult {
  return {
    status: "available",
    toolCount: 3,
    latencyMs: 1,
    environment: { runtime, projectScoped },
  };
}

const STDIO_FIXTURE = String.raw`
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1.2.3" }
        }
      }) + "\n");
    } else if (message.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            { name: "one", description: "", inputSchema: { type: "object" } },
            { name: "two", description: "", inputSchema: { type: "object" } }
          ]
        }
      }) + "\n");
    }
  }
});
`;

const fixtureServer: McpServer = {
  id: "stdio-fixture",
  name: "stdio-fixture",
  description: "",
  enabled: true,
  timeoutMs: 5_000,
  transport: { type: "stdio", command: process.execPath, args: ["-e", STDIO_FIXTURE], env: {} },
};

/** Helpers root with a staged `--probe`-capable relay, when one was prepared. */
function stagedRelayHelpersDir(): string | undefined {
  const candidates = [
    process.env.PORACODE_WSL_HELPERS_DIR,
    join(process.cwd(), "resources", "wsl-helpers"),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    try {
      const manifest = JSON.parse(
        readFileSync(join(candidate, "mcp-relay", "manifest.json"), "utf8"),
      ) as { probe?: unknown };
      if (manifest.probe === true && nativeMcpRelayBinaryPath(candidate)) {
        return candidate;
      }
    } catch {
      // No staged relay under this candidate.
    }
  }
  return undefined;
}

const stagedHelpersDir = stagedRelayHelpersDir();
const stagedBinaryExists = stagedHelpersDir !== undefined && existsSync(stagedHelpersDir);

describe("McpProbeService", () => {
  it("does not probe when account authorization explicitly denies the server", async () => {
    const probeHost = vi.fn<HostProbe>(async () => available("host", false));
    const probeWsl = vi.fn<WslProbe>(async () => available("wsl", true));
    const service = new McpProbeService({
      probeHost,
      probeWsl,
      applyAuthorization: async () => undefined,
    });
    const remote = {
      ...server,
      id: "plugin:notes:service",
      transport: { type: "http" as const, url: "https://example.org/mcp", headers: {} },
    };
    await expect(service.probe({ server: remote })).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "probe-unavailable" },
    });
    await expect(
      service.probe({
        server: remote,
        projectLocation: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/workspace",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\workspace",
        },
      }),
    ).resolves.toMatchObject({ status: "unavailable" });
    expect(probeHost).not.toHaveBeenCalled();
    expect(probeWsl).not.toHaveBeenCalled();
  });

  it("preserves ordinary OAuth challenges if stored authorization is unavailable", async () => {
    const challenge: McpProbeResult = {
      status: "auth-required",
      toolCount: 0,
      latencyMs: 0,
      environment: { runtime: "host", projectScoped: false },
      error: { code: "auth-required", message: "Sign in required.", authScheme: "oauth" },
    };
    const probeHost = vi.fn<HostProbe>(async () => challenge);
    const service = new McpProbeService({
      probeHost,
      applyAuthorization: async () => {
        throw new Error("Stored OAuth authorization unavailable.");
      },
    });
    const remote = {
      ...server,
      transport: { type: "http" as const, url: "https://example.org/mcp", headers: {} },
    };
    await expect(service.probe({ server: remote })).resolves.toEqual(challenge);
    expect(probeHost).toHaveBeenCalledWith(remote, challenge.environment, expect.any(AbortSignal));
  });

  it("probes user-scoped servers on the host without inventing a project cwd", async () => {
    const probeHost = vi.fn<HostProbe>(async () => available("host", false));
    const probeWsl = vi.fn<WslProbe>(async () => available("wsl", true));
    const service = new McpProbeService({ probeHost, probeWsl });

    await expect(service.probe({ server })).resolves.toMatchObject({
      status: "available",
      environment: { runtime: "host", projectScoped: false },
    });
    expect(probeHost).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: expect.not.objectContaining({ cwd: expect.anything() }),
      }),
      { runtime: "host", projectScoped: false },
      expect.any(AbortSignal),
    );
    expect(probeWsl).not.toHaveBeenCalled();
  });

  it("uses the native project cwd for a host workspace probe", async () => {
    const probeHost = vi.fn<HostProbe>(async () => available("host", true));
    const location: ProjectLocation = { kind: "windows", path: "C:\\workspace" };
    const service = new McpProbeService({ probeHost });

    await service.probe({ server, projectLocation: location });

    expect(probeHost).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: expect.objectContaining({ type: "stdio", cwd: "C:\\workspace" }),
      }),
      { runtime: "host", projectScoped: true },
      expect.any(AbortSignal),
    );
  });

  it("routes a WSL workspace probe into its distro and Linux cwd", async () => {
    const probeHost = vi.fn<HostProbe>(async () => available("host", true));
    const probeWsl = vi.fn<WslProbe>(async () => available("wsl", true));
    const location: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/demo/workspace",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\workspace",
    };
    const service = new McpProbeService({ probeHost, probeWsl });

    await expect(service.probe({ server, projectLocation: location })).resolves.toMatchObject({
      environment: { runtime: "wsl", projectScoped: true },
    });
    expect(probeWsl).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: expect.objectContaining({ type: "stdio", cwd: "/home/demo/workspace" }),
      }),
      location,
      { runtime: "wsl", projectScoped: true },
      expect.any(AbortSignal),
    );
    expect(probeHost).not.toHaveBeenCalled();
  });

  it("preserves an explicitly configured stdio cwd", async () => {
    let received: McpServer | undefined;
    const probeHost = vi.fn<HostProbe>(async (candidate) => {
      received = candidate;
      return available("host", true);
    });
    const service = new McpProbeService({ probeHost });

    await service.probe({
      server: {
        ...server,
        transport: {
          type: "stdio",
          command: "test-command",
          args: [],
          env: {},
          cwd: "C:\\custom",
        },
      },
      projectLocation: { kind: "windows", path: "C:\\workspace" },
    });

    expect(received?.transport).toMatchObject({ cwd: "C:\\custom" });
  });

  it("bounds a WSL executor with the configured timeout", async () => {
    const probeWsl = vi.fn<WslProbe>(
      (_server, _location, _environment, signal) =>
        new Promise<McpProbeResult>((resolve) => {
          signal.addEventListener(
            "abort",
            () =>
              resolve({
                status: "unavailable",
                toolCount: 0,
                latencyMs: 10,
                environment: { runtime: "wsl", projectScoped: true },
                error: { code: "timeout", message: "Connection timed out." },
              }),
            { once: true },
          );
        }),
    );
    const service = new McpProbeService({ probeWsl });

    await expect(
      service.probe({
        server: { ...server, timeoutMs: 10 },
        projectLocation: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/demo/workspace",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\workspace",
        },
      }),
    ).resolves.toMatchObject({ status: "unavailable", error: { code: "timeout" } });
  });

  it("fails closed without an in-process fallback when no staged relay exists", async () => {
    vi.stubEnv("PORACODE_WSL_HELPERS_DIR", "/definitely-missing-poracode-helpers");
    const service = new McpProbeService();

    await expect(service.probe({ server: fixtureServer })).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "probe-unavailable" },
    });
  });

  it.skipIf(!stagedBinaryExists)(
    "probes through the staged poracode-mcp-relay --probe binary by default",
    async () => {
      vi.stubEnv("PORACODE_WSL_HELPERS_DIR", stagedHelpersDir!);
      const service = new McpProbeService();

      await expect(service.probe({ server: fixtureServer })).resolves.toMatchObject({
        status: "available",
        toolCount: 2,
        tools: ["one", "two"],
        environment: { runtime: "host", projectScoped: false },
        serverInfo: { name: "fixture", version: "1.2.3" },
      });
    },
  );
});
