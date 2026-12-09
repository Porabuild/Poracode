import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServer, ResolvedMcpServer } from "@/shared/contracts";
import {
  nativeRelaySupportsAllTransports,
  nativeRelayTargetId,
  prepareMcpToolFilters,
} from "./McpToolFilterService";

const wslMocks = vi.hoisted(() => ({
  resolveNodeForDistro: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    nodePath: "/opt/node/bin/node",
  })),
  resolveDistroArch: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => "x64"),
  markDistroBinaryExecutable: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
  deployFilesToWslTempBase: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    home: "/home/u",
    linuxBaseDir: "/home/u/.poracode/poracode-mcp-filter-test",
  })),
}));

vi.mock("../wsl/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wsl/runtime")>()),
  resolveNodeForDistro: wslMocks.resolveNodeForDistro,
  resolveDistroArch: wslMocks.resolveDistroArch,
  markDistroBinaryExecutable: wslMocks.markDistroBinaryExecutable,
}));
vi.mock("../wsl/wslDeploy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wsl/wslDeploy")>()),
  deployFilesToWslTempBase: wslMocks.deployFilesToWslTempBase,
}));
import {
  MCP_FILTER_CONFIG_ENV,
  MCP_FILTER_CONFIG_V1_ENV,
  MCP_FILTER_CONFIG_V2_ENV,
  MCP_FILTER_CONFIG_V3_ENV,
  MCP_HTTP_RELAY_CONFIG_ENV,
  MCP_STDIO_CONFIG_ENV,
  encodeMcpHttpRelayConfig,
  readMcpHttpRelayConfig,
  readMcpToolFilterConfig,
} from "./mcpToolFilterConfig";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  wslMocks.resolveNodeForDistro.mockClear();
  wslMocks.resolveDistroArch.mockReset();
  wslMocks.resolveDistroArch.mockResolvedValue("x64");
  wslMocks.markDistroBinaryExecutable.mockReset();
  wslMocks.markDistroBinaryExecutable.mockResolvedValue(true);
  wslMocks.deployFilesToWslTempBase.mockClear();
  wslMocks.deployFilesToWslTempBase.mockResolvedValue({
    home: "/home/u",
    linuxBaseDir: "/home/u/.poracode/poracode-mcp-filter-test",
  });
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
const fixtureSecret = "poracode-sensitive-fixture-value";
const server: McpServer = {
  id: "fixture",
  name: "fixture",
  description: "",
  enabled: true,
  timeoutMs: 1000,
  transport: {
    type: "stdio",
    command: "node",
    args: ["relative.mjs"],
    cwd: "/plugin",
    env: { FIXTURE: fixtureSecret },
  },
};

/** Stages a fake native relay binary + manifest in a temp helpers root. */
function stageNative(root: string, helperVersion = "0.3.0"): string {
  const id =
    process.platform === "darwin"
      ? "darwin-universal"
      : process.platform === "win32"
        ? `win32-${process.arch}`
        : `linux-${process.arch}`;
  const dir = join(root, "mcp-relay", id);
  mkdirSync(dir, { recursive: true });
  const path = join(
    dir,
    process.platform === "win32" ? "poracode-mcp-relay.exe" : "poracode-mcp-relay",
  );
  writeFileSync(path, "");
  writeFileSync(
    join(root, "mcp-relay", "manifest.json"),
    JSON.stringify({ helper: "poracode-mcp-relay", helperVersion, relayConfigVersion: 1 }),
  );
  return path;
}

function stageNativeManifestOnly(root: string, helperVersion = "0.3.0"): void {
  mkdirSync(join(root, "mcp-relay"), { recursive: true });
  writeFileSync(
    join(root, "mcp-relay", "manifest.json"),
    JSON.stringify({ helper: "poracode-mcp-relay", helperVersion, relayConfigVersion: 1 }),
  );
}

function helpersRoot(helperVersion = "0.3.0"): { root: string; binary: string } {
  const root = mkdtempSync(join(tmpdir(), "poracode-mcp-test-"));
  roots.push(root);
  const binary = stageNative(root, helperVersion);
  vi.stubEnv("PORACODE_WSL_HELPERS_DIR", root);
  return { root, binary };
}

function emptyHelpersRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "poracode-mcp-test-"));
  roots.push(root);
  vi.stubEnv("PORACODE_WSL_HELPERS_DIR", root);
  return root;
}

const posix = { kind: "posix" as const, path: "/project" };

describe("MCP launch transport compatibility", () => {
  it("reads configurations written by the previous unversioned helper", () => {
    const config = { server, disabledTools: ["restricted"] };
    const encoded = Buffer.from(JSON.stringify(config)).toString("base64url");
    expect(readMcpToolFilterConfig({ [MCP_FILTER_CONFIG_ENV]: encoded })).toEqual(config);
    expect(() =>
      readMcpToolFilterConfig({
        [MCP_FILTER_CONFIG_ENV]: encoded,
        [MCP_FILTER_CONFIG_V1_ENV]: Buffer.from(JSON.stringify({ version: 2, ...config })).toString(
          "base64url",
        ),
      }),
    ).toThrow("Unsupported MCP filter configuration version");
  });

  it("wraps external MCPs in a failure-isolating native helper without changing upstream configuration", async () => {
    const { binary } = helpersRoot();
    const [wrapped] = await prepareMcpToolFilters([server], posix, {
      isolateConnectionFailures: true,
    });
    if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
    expect(wrapped!.transport.command).toBe(binary);
    expect(wrapped!.transport.args).toEqual([]);
    expect(wrapped!.transport.env[MCP_FILTER_CONFIG_ENV]).toBeUndefined();
    expect(readMcpToolFilterConfig(wrapped!.transport.env)).toEqual({
      version: 1,
      isolateConnectionFailures: true,
      server,
      disabledTools: [],
    });
    expect(wrapped!.transport.command + wrapped!.transport.args.join(" ")).not.toContain(
      fixtureSecret,
    );
  });

  it("preserves native transports unless filtering or cwd emulation is needed", async () => {
    vi.stubEnv("PORACODE_WSL_HELPERS_DIR", "/missing");
    expect(await prepareMcpToolFilters([server], posix)).toEqual([server]);
    await expect(prepareMcpToolFilters([server], posix, { proxyStdioCwd: true })).rejects.toThrow(
      "Poracode MCP launch helper is unavailable.",
    );
  });

  it("fails closed when the native binary is missing or older than 0.3.0", async () => {
    emptyHelpersRoot();
    await expect(prepareMcpToolFilters([server], posix, { proxyStdioCwd: true })).rejects.toThrow(
      "Poracode MCP launch helper is unavailable.",
    );

    const manifestOnly = mkdtempSync(join(tmpdir(), "poracode-mcp-test-"));
    roots.push(manifestOnly);
    stageNativeManifestOnly(manifestOnly);
    vi.stubEnv("PORACODE_WSL_HELPERS_DIR", manifestOnly);
    await expect(prepareMcpToolFilters([server], posix, { proxyStdioCwd: true })).rejects.toThrow(
      "Poracode MCP launch helper is unavailable.",
    );

    for (const version of ["0.1.0", "0.2.0", "0.2.2"]) {
      helpersRoot(version);
      await expect(prepareMcpToolFilters([server], posix, { proxyStdioCwd: true })).rejects.toThrow(
        "Poracode MCP launch helper is unavailable.",
      );
    }
  });

  it("preserves the original cwd, environment, and timeout inside the proxy config", async () => {
    const { binary } = helpersRoot();
    const [wrapped] = await prepareMcpToolFilters([server], posix, { proxyStdioCwd: true });
    expect(wrapped!.transport.type).toBe("stdio");
    if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
    expect(wrapped!.transport.command).toBe(binary);
    expect(wrapped!.transport.args).toEqual([]);
    const config = JSON.parse(
      Buffer.from(wrapped!.transport.env.PORACODE_MCP_STDIO_CONFIG!, "base64url").toString("utf8"),
    );
    expect(config).toEqual({ version: 1, server });
    expect(wrapped!.transport.command + wrapped!.transport.args.join(" ")).not.toContain(
      fixtureSecret,
    );
  });
});

it("versions schema-normalizing helpers while retaining prior helper configurations", async () => {
  helpersRoot();
  const [wrapped] = await prepareMcpToolFilters([server], posix, {
    omitInvalidSchemaPatterns: true,
    isolateConnectionFailures: true,
  });
  if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
  const env = wrapped!.transport.env;
  expect(env[MCP_FILTER_CONFIG_ENV]).toBeUndefined();
  expect(env[MCP_FILTER_CONFIG_V1_ENV]).toBeUndefined();
  expect(env[MCP_FILTER_CONFIG_V2_ENV]).toBeDefined();
  expect(readMcpToolFilterConfig(env)).toEqual({
    version: 2,
    omitInvalidSchemaPatterns: true,
    isolateConnectionFailures: true,
    server,
    disabledTools: [],
  });
  const previous = { version: 1, server, disabledTools: [], isolateConnectionFailures: true };
  expect(
    readMcpToolFilterConfig({
      [MCP_FILTER_CONFIG_V1_ENV]: Buffer.from(JSON.stringify(previous)).toString("base64url"),
    }),
  ).toEqual(previous);
  expect(() =>
    readMcpToolFilterConfig({
      [MCP_FILTER_CONFIG_V2_ENV]: Buffer.from(JSON.stringify({ ...previous, version: 3 })).toString(
        "base64url",
      ),
    }),
  ).toThrow("Unsupported MCP filter configuration version");
});

it("versions depth limits separately and continues to read v2 helper configurations", async () => {
  helpersRoot();
  const [wrapped] = await prepareMcpToolFilters([server], posix, {
    omitInvalidSchemaPatterns: true,
    maxSchemaDepth: 10,
  });
  if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
  const env = wrapped!.transport.env;
  expect(env[MCP_FILTER_CONFIG_V2_ENV]).toBeUndefined();
  expect(readMcpToolFilterConfig(env)).toEqual({
    version: 3,
    omitInvalidSchemaPatterns: true,
    maxSchemaDepth: 10,
    schemaOnly: true,
    server,
    disabledTools: [],
  });
  const previous = { version: 2, server, disabledTools: [], omitInvalidSchemaPatterns: true };
  expect(
    readMcpToolFilterConfig({
      [MCP_FILTER_CONFIG_V2_ENV]: Buffer.from(JSON.stringify(previous)).toString("base64url"),
    }),
  ).toEqual(previous);
  expect(() =>
    readMcpToolFilterConfig({
      [MCP_FILTER_CONFIG_V3_ENV]: Buffer.from(
        JSON.stringify({ ...previous, version: 3, maxSchemaDepth: 0 }),
      ).toString("base64url"),
    }),
  ).toThrow("Unsupported MCP schema depth limit");
});

it.each([false, true])(
  "retains stdio environment semantics when adding schema proxying, prior filtering %s",
  async (filtered) => {
    helpersRoot();
    const [wrapped] = await prepareMcpToolFilters(
      [{ ...server, disabledTools: filtered ? ["restricted"] : [] }],
      posix,
      { omitInvalidSchemaPatterns: true, proxyStdioCwd: true },
    );
    if (wrapped!.transport.type !== "stdio") throw Error("expected stdio");
    const config = readMcpToolFilterConfig(wrapped!.transport.env);
    expect(config.schemaOnly).toBe(filtered ? undefined : true);
    for (const [key, value] of Object.entries(
      server.transport.type === "stdio" ? server.transport.env : {},
    )) {
      expect(wrapped!.transport.env[key]).toBe(filtered ? undefined : value);
    }
    expect(config.server.transport).toEqual(server.transport);
  },
);

it.each(["stdio", "http"] as const)(
  "uses protocol-preserving normalization for previously direct %s servers",
  async (type) => {
    const { binary } = helpersRoot();
    const input: McpServer =
      type === "stdio"
        ? server
        : { ...server, transport: { type: "http", url: "https://example.test/mcp", headers: {} } };
    const [wrapped] = await prepareMcpToolFilters([input], posix, {
      omitInvalidSchemaPatterns: true,
    });
    if (wrapped!.transport.type !== "stdio") throw Error("expected stdio");
    expect(wrapped!.transport.command).toBe(binary);
    expect(readMcpToolFilterConfig(wrapped!.transport.env).schemaOnly).toBe(true);
  },
);

describe("host endpoint relays", () => {
  const route = {
    type: "http" as const,
    url: "http://127.0.0.1:9300/route-1/mcp",
    headers: { Authorization: "Bearer route-secret" },
  };
  const endpoint: ResolvedMcpServer = {
    id: "sentry",
    name: "sentry",
    timeoutMs: 45_000,
    disabledTools: ["delete_project"],
    transport: route,
    directTransport: route,
  };

  it("relays host endpoints through the native helper and keeps the direct transport", async () => {
    const { binary } = helpersRoot();
    const [wrapped] = await prepareMcpToolFilters([endpoint], posix, { remoteViaStdio: true });
    if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
    expect(wrapped!.transport.command).toBe(binary);
    expect(wrapped!.transport.args).toEqual([]);
    expect(wrapped!.directTransport).toEqual(route);
    expect(wrapped!.disabledTools).toEqual(["delete_project"]);
    expect(readMcpHttpRelayConfig(wrapped!.transport.env)).toEqual({
      version: 1,
      url: route.url,
      headers: route.headers,
      timeoutMs: 45_000,
      disabledTools: ["delete_project"],
    });
    expect(wrapped!.transport.command + wrapped!.transport.args.join(" ")).not.toContain(
      "route-secret",
    );
  });

  it("does not relay host endpoints when only their tool policy is set", async () => {
    vi.stubEnv("PORACODE_WSL_HELPERS_DIR", "/missing");
    expect(await prepareMcpToolFilters([endpoint], posix)).toEqual([endpoint]);
  });

  it("keeps the failure-isolating proxy, whose diagnostics a direct connection matches", async () => {
    const { binary } = helpersRoot();
    const [wrapped] = await prepareMcpToolFilters([endpoint], posix, {
      remoteViaStdio: true,
      isolateConnectionFailures: true,
    });
    if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
    expect(wrapped!.transport.command).toBe(binary);
    expect(wrapped!.directTransport).toEqual(route);
  });

  it("never offers a direct connection that would skip schema normalization", async () => {
    const { binary } = helpersRoot();
    const [wrapped] = await prepareMcpToolFilters([endpoint], posix, {
      remoteViaStdio: true,
      omitInvalidSchemaPatterns: true,
    });
    if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
    expect(wrapped!.transport.command).toBe(binary);
    expect(wrapped!.directTransport).toBeUndefined();
  });

  it("does not wrap a relayed server again for a second launch pass", async () => {
    helpersRoot();
    const external: ResolvedMcpServer = {
      id: "remote",
      name: "remote",
      timeoutMs: 15_000,
      disabledTools: ["restricted"],
      transport: { type: "http", url: "https://example.test/mcp", headers: {} },
    };
    const first = await prepareMcpToolFilters([endpoint, external], posix, {
      remoteViaStdio: true,
    });
    const second = await prepareMcpToolFilters(first, posix, { remoteViaStdio: true });
    expect(second).toEqual(first);
  });

  describe("native relay", () => {
    const wslLinuxBinary = (
      root: string,
      helperVersion = "0.3.0",
      arch: "x64" | "arm64" = "x64",
    ) => {
      const dir = join(root, "mcp-relay", `linux-${arch}`);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "poracode-mcp-relay");
      writeFileSync(path, "");
      writeFileSync(
        join(root, "mcp-relay", "manifest.json"),
        JSON.stringify({ helper: "poracode-mcp-relay", helperVersion, relayConfigVersion: 1 }),
      );
      return path;
    };

    const wslLocation = {
      kind: "wsl" as const,
      distro: "Ubuntu",
      linuxPath: "/repo",
      uncPath: "\\\\wsl$\\Ubuntu\\repo",
    };

    it("launches the staged native binary for https host endpoints too", async () => {
      const { binary } = helpersRoot();
      const httpsEndpoint: ResolvedMcpServer = {
        ...endpoint,
        transport: { type: "http", url: "https://example.test/mcp", headers: {} },
        directTransport: { type: "http", url: "https://example.test/mcp", headers: {} },
      };
      const [wrapped] = await prepareMcpToolFilters([httpsEndpoint], posix, {
        remoteViaStdio: true,
      });
      if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
      expect(wrapped!.transport.command).toBe(binary);
      expect(wrapped!.transport.args).toEqual([]);
      expect(readMcpHttpRelayConfig(wrapped!.transport.env).url).toBe("https://example.test/mcp");
    });

    it("uses the 0.3.0 native binary for stdio cwd, schema-only, filtering, https, sse, and isolation", async () => {
      const { binary } = helpersRoot();

      const [stdioCwd] = await prepareMcpToolFilters([server], posix, { proxyStdioCwd: true });
      if (stdioCwd!.transport.type !== "stdio") throw new Error("expected stdio");
      expect(stdioCwd!.transport.command).toBe(binary);
      expect(stdioCwd!.transport.args).toEqual([]);
      expect(stdioCwd!.transport.env[MCP_STDIO_CONFIG_ENV]).toEqual(expect.any(String));

      const [schemaOnly] = await prepareMcpToolFilters([server], posix, {
        omitInvalidSchemaPatterns: true,
        proxyStdioCwd: true,
      });
      if (schemaOnly!.transport.type !== "stdio") throw new Error("expected stdio");
      expect(schemaOnly!.transport.command).toBe(binary);
      expect(schemaOnly!.transport.env.FIXTURE).toBe(fixtureSecret);
      expect(readMcpToolFilterConfig(schemaOnly!.transport.env).schemaOnly).toBe(true);

      const [depthLimited] = await prepareMcpToolFilters([server], posix, {
        maxSchemaDepth: 10,
      });
      if (depthLimited!.transport.type !== "stdio") throw new Error("expected stdio");
      expect(depthLimited!.transport.command).toBe(binary);
      expect(depthLimited!.transport.env.FIXTURE).toBe(fixtureSecret);
      expect(depthLimited!.transport.env[MCP_FILTER_CONFIG_V3_ENV]).toEqual(expect.any(String));
      expect(readMcpToolFilterConfig(depthLimited!.transport.env)).toMatchObject({
        version: 3,
        maxSchemaDepth: 10,
        schemaOnly: true,
      });

      const [filteredStdio, filteredHttp, httpsServer, sseServer] = await prepareMcpToolFilters(
        [
          { ...server, disabledTools: ["restricted"] },
          {
            ...server,
            disabledTools: ["restricted"],
            transport: { type: "http", url: "http://127.0.0.1:8123/mcp", headers: {} },
          },
          {
            ...server,
            disabledTools: ["restricted"],
            transport: { type: "http", url: "https://example.test/mcp", headers: {} },
          },
          {
            ...server,
            disabledTools: ["restricted"],
            transport: { type: "sse", url: "http://127.0.0.1:8123/sse", headers: {} },
          },
        ],
        posix,
        { remoteViaStdio: true },
      );
      for (const wrapped of [filteredStdio, filteredHttp, httpsServer, sseServer]) {
        if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
        expect(wrapped!.transport.command).toBe(binary);
        expect(wrapped!.transport.args).toEqual([]);
      }
      if (filteredStdio!.transport.type !== "stdio") throw new Error("expected stdio");
      expect(filteredStdio!.transport.env.FIXTURE).toBeUndefined();

      const [isolated] = await prepareMcpToolFilters([server], posix, {
        isolateConnectionFailures: true,
      });
      if (isolated!.transport.type !== "stdio") throw new Error("expected stdio");
      expect(isolated!.transport.command).toBe(binary);
      expect(readMcpToolFilterConfig(isolated!.transport.env)).toMatchObject({
        version: 1,
        isolateConnectionFailures: true,
      });

      const [isolatedHttps, isolatedSse] = await prepareMcpToolFilters(
        [
          {
            ...server,
            transport: { type: "http" as const, url: "https://example.test/mcp", headers: {} },
          },
          {
            ...server,
            transport: { type: "sse" as const, url: "http://127.0.0.1:8123/sse", headers: {} },
          },
        ],
        posix,
        { isolateConnectionFailures: true },
      );
      for (const wrapped of [isolatedHttps, isolatedSse] as Array<ResolvedMcpServer | undefined>) {
        if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
        expect(wrapped!.transport.command).toBe(binary);
      }
    });

    it("deploys and executes the static linux-x64 binary inside x64 WSL without resolving Node", async () => {
      const root = emptyHelpersRoot();
      wslLinuxBinary(root);
      const [relayedEndpoint, filteredServer] = await prepareMcpToolFilters(
        [endpoint, { ...server, disabledTools: ["restricted"] }],
        wslLocation,
        { remoteViaStdio: true },
      );
      if (
        relayedEndpoint!.transport.type !== "stdio" ||
        filteredServer!.transport.type !== "stdio"
      ) {
        throw new Error("expected stdio");
      }
      const expectedPath =
        "/home/u/.poracode/poracode-mcp-filter-test/mcp-filter/poracode-mcp-relay";
      expect(relayedEndpoint!.transport.command).toBe(expectedPath);
      expect(relayedEndpoint!.transport.args).toEqual([]);
      expect(relayedEndpoint!.transport.cwd).toBe("/repo");
      expect(filteredServer!.transport.command).toBe(expectedPath);
      expect(wslMocks.markDistroBinaryExecutable).toHaveBeenCalledWith("Ubuntu", expectedPath);
      expect(wslMocks.resolveNodeForDistro).not.toHaveBeenCalled();
      expect(wslMocks.deployFilesToWslTempBase).toHaveBeenLastCalledWith(
        "Ubuntu",
        expect.any(String),
        [
          expect.objectContaining({
            src: join(root, "mcp-relay", "linux-x64", "poracode-mcp-relay"),
            relDest: "mcp-filter/poracode-mcp-relay",
          }),
        ],
      );
    });

    it("deploys the linux-arm64 binary inside arm64 WSL without resolving Node", async () => {
      const root = emptyHelpersRoot();
      wslLinuxBinary(root, "0.3.0", "arm64");
      wslMocks.resolveDistroArch.mockResolvedValueOnce("arm64");
      const [relayedEndpoint] = await prepareMcpToolFilters([endpoint], wslLocation, {
        remoteViaStdio: true,
      });
      if (relayedEndpoint!.transport.type !== "stdio") throw new Error("expected stdio");
      expect(relayedEndpoint!.transport.command).toBe(
        "/home/u/.poracode/poracode-mcp-filter-test/mcp-filter/poracode-mcp-relay",
      );
      expect(wslMocks.deployFilesToWslTempBase).toHaveBeenCalledWith(
        "Ubuntu",
        expect.any(String),
        expect.arrayContaining([
          expect.objectContaining({
            src: join(root, "mcp-relay", "linux-arm64", "poracode-mcp-relay"),
          }),
        ]),
      );
      expect(wslMocks.resolveNodeForDistro).not.toHaveBeenCalled();
    });

    it("fails closed in WSL for an unstaged distro arch, unknown arch, chmod failure, or deploy failure", async () => {
      // Missing linux-x64 binary.
      emptyHelpersRoot();
      stageNativeManifestOnly(roots.at(-1)!, "0.3.0");
      await expect(
        prepareMcpToolFilters([endpoint], wslLocation, { remoteViaStdio: true }),
      ).rejects.toThrow("Poracode MCP launch helper is unavailable.");

      // arm64 distro with only the linux-x64 binary staged: never run the
      // wrong ELF.
      const armRoot = emptyHelpersRoot();
      wslLinuxBinary(armRoot, "0.3.0", "x64");
      wslMocks.resolveDistroArch.mockResolvedValueOnce("arm64");
      await expect(
        prepareMcpToolFilters([endpoint], wslLocation, { remoteViaStdio: true }),
      ).rejects.toThrow("Poracode MCP launch helper is unavailable.");

      // x64 distro with only the linux-arm64 binary staged.
      const x64Root = emptyHelpersRoot();
      wslLinuxBinary(x64Root, "0.3.0", "arm64");
      await expect(
        prepareMcpToolFilters([endpoint], wslLocation, { remoteViaStdio: true }),
      ).rejects.toThrow("Poracode MCP launch helper is unavailable.");

      // An unknown distro arch is never guessed.
      const unknownArchRoot = emptyHelpersRoot();
      wslLinuxBinary(unknownArchRoot, "0.3.0", "x64");
      wslMocks.resolveDistroArch.mockResolvedValueOnce(null);
      await expect(
        prepareMcpToolFilters([endpoint], wslLocation, { remoteViaStdio: true }),
      ).rejects.toThrow("Poracode MCP launch helper is unavailable.");

      // chmod / executable check failure.
      const chmodFailRoot = emptyHelpersRoot();
      wslLinuxBinary(chmodFailRoot, "0.3.0", "x64");
      wslMocks.markDistroBinaryExecutable.mockResolvedValueOnce(false);
      await expect(
        prepareMcpToolFilters([{ ...server, disabledTools: ["restricted"] }], wslLocation, {
          remoteViaStdio: true,
        }),
      ).rejects.toThrow("Poracode MCP launch helper could not be deployed to WSL.");

      // A failed native deploy fails closed instead of falling back.
      const deployFailRoot = emptyHelpersRoot();
      wslLinuxBinary(deployFailRoot, "0.3.0", "x64");
      wslMocks.deployFilesToWslTempBase.mockResolvedValueOnce(null);
      await expect(
        prepareMcpToolFilters([endpoint], wslLocation, { remoteViaStdio: true }),
      ).rejects.toThrow("Poracode MCP launch helper could not be deployed to WSL.");
      expect(wslMocks.markDistroBinaryExecutable).not.toHaveBeenCalledWith(
        "Ubuntu",
        expect.stringContaining("mcp-filter/poracode-mcp-relay"),
        expect.anything(),
      );
    });

    it("does not re-wrap a native relay entry on a second pass", async () => {
      helpersRoot();
      const first = await prepareMcpToolFilters([endpoint], posix, { remoteViaStdio: true });
      const second = await prepareMcpToolFilters(first, posix, { remoteViaStdio: true });
      expect(second).toEqual(first);
    });

    it("forces chmod when WSL temp staging re-writes the binary after a /tmp wipe", async () => {
      const root = emptyHelpersRoot();
      const dir = join(root, "mcp-relay", "linux-x64");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "poracode-mcp-relay"), "elf");
      writeFileSync(
        join(root, "mcp-relay", "manifest.json"),
        JSON.stringify({
          helper: "poracode-mcp-relay",
          helperVersion: "0.3.0",
          relayConfigVersion: 1,
        }),
      );
      const wslProject = {
        kind: "wsl" as const,
        distro: "Ubuntu",
        linuxPath: "/project",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\project",
      };

      wslMocks.deployFilesToWslTempBase.mockResolvedValueOnce({
        linuxBaseDir: "/tmp/poracode-mcp-filter-restaged",
        filesWritten: 1,
      });
      await prepareMcpToolFilters([endpoint], wslProject, { remoteViaStdio: true });
      expect(wslMocks.markDistroBinaryExecutable).toHaveBeenLastCalledWith(
        "Ubuntu",
        "/tmp/poracode-mcp-filter-restaged/mcp-filter/poracode-mcp-relay",
        { force: true },
      );

      wslMocks.deployFilesToWslTempBase.mockResolvedValueOnce({
        linuxBaseDir: "/tmp/poracode-mcp-filter-restaged",
        filesWritten: 0,
      });
      await prepareMcpToolFilters([endpoint], wslProject, { remoteViaStdio: true });
      expect(wslMocks.markDistroBinaryExecutable).toHaveBeenLastCalledWith(
        "Ubuntu",
        "/tmp/poracode-mcp-filter-restaged/mcp-filter/poracode-mcp-relay",
      );
    });

    it("gates native modes on helper versions >= 0.3.0", () => {
      const root = mkdtempSync(join(tmpdir(), "poracode-mcp-test-"));
      roots.push(root);
      const writeVersion = (helperVersion: unknown) => {
        mkdirSync(join(root, "mcp-relay"), { recursive: true });
        writeFileSync(
          join(root, "mcp-relay", "manifest.json"),
          JSON.stringify({ helper: "poracode-mcp-relay", helperVersion, relayConfigVersion: 1 }),
        );
      };
      writeVersion("0.2.2");
      expect(nativeRelaySupportsAllTransports(root)).toBe(false);
      writeVersion("0.3.0");
      expect(nativeRelaySupportsAllTransports(root)).toBe(true);
      writeVersion("0.3.1");
      expect(nativeRelaySupportsAllTransports(root)).toBe(true);
      writeVersion("1.0.0");
      expect(nativeRelaySupportsAllTransports(root)).toBe(true);
      writeVersion("0.3");
      expect(nativeRelaySupportsAllTransports(root)).toBe(false);
      writeVersion("0.3.x");
      expect(nativeRelaySupportsAllTransports(root)).toBe(false);
      expect(nativeRelaySupportsAllTransports(join(root, "missing"))).toBe(false);
      expect(nativeRelaySupportsAllTransports(undefined)).toBe(false);
    });

    it("resolves staged target ids for x64 and arm64 Linux hosts", () => {
      expect(nativeRelayTargetId("linux", "x64")).toBe("linux-x64");
      expect(nativeRelayTargetId("linux", "arm64")).toBe("linux-arm64");
      expect(nativeRelayTargetId("linux", "riscv64")).toBeUndefined();
      expect(nativeRelayTargetId("darwin", "arm64")).toBe("darwin-universal");
      expect(nativeRelayTargetId("win32", "arm64")).toBe("win32-arm64");
    });
  });

  it("rejects relay envelopes from another version", () => {
    const encoded = encodeMcpHttpRelayConfig({
      url: route.url,
      headers: {},
      timeoutMs: 1_000,
      disabledTools: [],
    });
    const decoded = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    const reencode = (fields: Record<string, unknown>) => ({
      [MCP_HTTP_RELAY_CONFIG_ENV]: Buffer.from(JSON.stringify({ ...decoded, ...fields })).toString(
        "base64url",
      ),
    });
    expect(readMcpHttpRelayConfig({ [MCP_HTTP_RELAY_CONFIG_ENV]: encoded }).url).toBe(route.url);
    expect(() => readMcpHttpRelayConfig(reencode({ version: 2 }))).toThrow("Unsupported");
    expect(() => readMcpHttpRelayConfig(reencode({ url: "file:///etc/passwd" }))).toThrow(
      "Unsupported",
    );
    // Non-string header values fail closed like the native relay's parser.
    expect(() => readMcpHttpRelayConfig(reencode({ headers: { "x-a": 5 } }))).toThrow(
      "Unsupported",
    );
    expect(() => readMcpHttpRelayConfig(reencode({ headers: ["x-a"] }))).toThrow("Unsupported");
    expect(() => readMcpHttpRelayConfig({})).toThrow("Missing");
  });

  it("still wraps a user stdio server that merely carries a helper env key", async () => {
    const { binary } = helpersRoot();
    const userServer: ResolvedMcpServer = {
      id: "user",
      name: "user",
      timeoutMs: 15_000,
      disabledTools: ["restricted"],
      transport: {
        type: "stdio",
        command: "user-mcp",
        args: [],
        env: { PORACODE_MCP_STDIO_CONFIG: "user-supplied" },
      },
    };
    const [wrapped] = await prepareMcpToolFilters([userServer], posix);
    if (wrapped!.transport.type !== "stdio") throw new Error("expected stdio");
    expect(wrapped!.transport.command).toBe(binary);
  });
});

it("refuses schema-only envelopes that would bypass filtering or failure isolation", () => {
  const encode = (fields: Record<string, unknown>) => ({
    [MCP_FILTER_CONFIG_V2_ENV]: Buffer.from(
      JSON.stringify({ version: 2, server, disabledTools: [], schemaOnly: true, ...fields }),
    ).toString("base64url"),
  });
  expect(() => readMcpToolFilterConfig(encode({ disabledTools: ["blocked"] }))).toThrow(
    "cannot filter tools",
  );
  expect(() => readMcpToolFilterConfig(encode({ isolateConnectionFailures: true }))).toThrow(
    "cannot filter tools",
  );
});
