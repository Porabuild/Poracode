import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import type { ResolvedMcpServer } from "@/shared/contracts";

const fsState = vi.hoisted(() => ({ binaryExists: true, helperVersion: "0.3.0" }));
vi.mock("node:fs", () => ({
  existsSync: () => fsState.binaryExists,
  readFileSync: () =>
    JSON.stringify({ helper: "poracode-mcp-relay", helperVersion: fsState.helperVersion }),
}));
vi.mock("../wsl/wslDeploy", () => ({
  resolveWslHelpersDir: () => "/helpers",
  deployFilesToWslTempBase: vi.fn<() => undefined>(),
}));
import { nativeRelayTargetId, prepareMcpToolFilters } from "./McpToolFilterService";

const server: ResolvedMcpServer = {
  id: "remote",
  name: "Remote",
  timeoutMs: 15000,
  transport: {
    type: "http",
    url: "https://example.com/mcp",
    headers: { Authorization: "Bearer example" },
  },
};

function stagedBinaryPath(): string {
  const id = nativeRelayTargetId()!;
  return join(
    "/helpers",
    "mcp-relay",
    id,
    process.platform === "win32" ? "poracode-mcp-relay.exe" : "poracode-mcp-relay",
  );
}

describe("MCP stdio relay preparation", () => {
  it("preserves remote servers when no filtering or relay is requested", async () => {
    const result = await prepareMcpToolFilters([server], { kind: "posix", path: "/project" });
    expect(result[0]).toBe(server);
  });
  it("relays https remote servers through the native binary and retains credentials in env", async () => {
    fsState.binaryExists = true;
    fsState.helperVersion = "0.3.0";
    const [result] = await prepareMcpToolFilters(
      [server],
      { kind: "posix", path: "/project" },
      { remoteViaStdio: true },
    );
    expect(result?.transport.type).toBe("stdio");
    if (result?.transport.type !== "stdio") throw new Error("Expected stdio");
    expect(result.transport.command).toBe(stagedBinaryPath());
    expect(result.transport.args).toEqual([]);
    const config = JSON.parse(
      Buffer.from(result.transport.env.PORACODE_MCP_FILTER_CONFIG!, "base64url").toString("utf8"),
    );
    expect(config).toEqual({ server, disabledTools: [] });
    expect(result.transport.command).not.toContain("Bearer");
  });
  it("fails closed when the native binary is missing or older than 0.3.0", async () => {
    fsState.binaryExists = false;
    await expect(
      prepareMcpToolFilters(
        [server],
        { kind: "posix", path: "/project" },
        { remoteViaStdio: true },
      ),
    ).rejects.toThrow("Poracode MCP launch helper is unavailable.");
    fsState.binaryExists = true;
    fsState.helperVersion = "0.2.2";
    await expect(
      prepareMcpToolFilters(
        [server],
        { kind: "posix", path: "/project" },
        { remoteViaStdio: true },
      ),
    ).rejects.toThrow("Poracode MCP launch helper is unavailable.");
    fsState.helperVersion = "0.3.0";
  });
  it("does not double-wrap existing unfiltered stdio servers", async () => {
    const local: ResolvedMcpServer = {
      ...server,
      transport: { type: "stdio", command: "node", args: ["server.js"], env: {} },
    };
    expect(
      (
        await prepareMcpToolFilters(
          [local],
          { kind: "posix", path: "/project" },
          { remoteViaStdio: true },
        )
      )[0],
    ).toBe(local);
  });
});
