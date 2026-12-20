import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpStdioEnvironment } from "../../mcp/mcpToolFilterProxy";
import { registerMcpBridgeTools } from "../../mcp/toolBridge";
import poracodeMcpExtension, { type PiMcpExtensionApi } from "./mcpExtension";

vi.mock("../../mcp/toolBridge", () => ({
  registerMcpBridgeTools: vi.fn<typeof registerMcpBridgeTools>(),
  mcpBridgeToolName: vi.fn<() => string>(),
}));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("Pi extension lifecycle", () => {
  it("closes connections on reload and quit but preserves them for native session switches", async () => {
    for (const reason of ["new", "resume", "fork", "reload", "quit"]) {
      const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      vi.mocked(registerMcpBridgeTools).mockResolvedValue(close);
      vi.stubEnv(
        "PORACODE_PI_MCP",
        Buffer.from(JSON.stringify({ version: 1, servers: [] })).toString("base64url"),
      );
      const on = vi.fn<PiMcpExtensionApi["on"]>();
      await poracodeMcpExtension({ registerTool() {}, on });
      expect(on).toHaveBeenCalledWith("session_shutdown", expect.any(Function));
      const result = on.mock.calls[0]![1]({ reason });
      const closes = reason === "reload" || reason === "quit";
      expect(result instanceof Promise).toBe(closes);
      expect(result === undefined).toBe(!closes);
      await result;
      expect(close).toHaveBeenCalledTimes(closes ? 1 : 0);
    }
  });
  it("consumes the environment before connecting and reuses it once only for reload", async () => {
    const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    vi.mocked(registerMcpBridgeTools).mockImplementation(async () => {
      expect(process.env.PORACODE_PI_MCP).toBeUndefined();
      return close;
    });
    vi.stubEnv(
      "PORACODE_PI_MCP",
      Buffer.from(JSON.stringify({ version: 1, servers: [] })).toString("base64url"),
    );
    const first = vi.fn<PiMcpExtensionApi["on"]>();
    await poracodeMcpExtension({ registerTool() {}, on: first });
    expect(process.env.PORACODE_PI_MCP).toBeUndefined();
    await first.mock.calls[0]![1]({ reason: "reload" });
    const second = vi.fn<PiMcpExtensionApi["on"]>();
    await poracodeMcpExtension({ registerTool() {}, on: second });
    expect(registerMcpBridgeTools).toHaveBeenCalledTimes(2);
    await second.mock.calls[0]![1]({ reason: "quit" });
    await poracodeMcpExtension({ registerTool() {}, on() {} });
    expect(registerMcpBridgeTools).toHaveBeenCalledTimes(2);
  });

  it("does not inherit Pi credentials into other MCP stdio processes", () => {
    vi.stubEnv("PORACODE_PI_MCP", "private-envelope");
    vi.stubEnv("PORACODE_PI_MCP_FILE", "private-path");
    vi.stubEnv("FIXTURE_INHERITED", "visible");
    expect(mcpStdioEnvironment({}, true)).not.toHaveProperty("PORACODE_PI_MCP");
    expect(mcpStdioEnvironment({}, true)).not.toHaveProperty("PORACODE_PI_MCP_FILE");
    expect(mcpStdioEnvironment({}, true)).toHaveProperty("FIXTURE_INHERITED", "visible");
  });

  it("consumes a private file before connecting and reloads without rereading it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-pi-mcp-"));
    const path = join(dir, "config");
    try {
      writeFileSync(
        path,
        Buffer.from(JSON.stringify({ version: 1, servers: [] })).toString("base64url"),
      );
      vi.stubEnv("PORACODE_PI_MCP_FILE", path);
      vi.stubEnv("PORACODE_PI_MCP", "ignored");
      const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      vi.mocked(registerMcpBridgeTools).mockImplementation(async () => {
        expect(process.env.PORACODE_PI_MCP).toBeUndefined();
        expect(process.env.PORACODE_PI_MCP_FILE).toBeUndefined();
        return close;
      });
      const first = vi.fn<PiMcpExtensionApi["on"]>();
      await poracodeMcpExtension({ registerTool() {}, on: first });
      unlinkSync(path);
      await first.mock.calls[0]![1]({ reason: "reload" });
      const second = vi.fn<PiMcpExtensionApi["on"]>();
      await poracodeMcpExtension({ registerTool() {}, on: second });
      expect(registerMcpBridgeTools).toHaveBeenCalledTimes(2);
      await second.mock.calls[0]![1]({ reason: "quit" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid file paths and oversized files without falling back to inline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-pi-mcp-"));
    try {
      const oversized = join(dir, "oversized");
      const valid = Buffer.from(JSON.stringify({ version: 1, servers: [] })).toString("base64url");
      writeFileSync(oversized, valid + " ".repeat(4 * 1024 * 1024));
      for (const path of ["", "relative", join(dir, "missing"), dir, oversized]) {
        vi.stubEnv("PORACODE_PI_MCP_FILE", path);
        vi.stubEnv("PORACODE_PI_MCP", valid);
        await expect(poracodeMcpExtension({ registerTool() {}, on() {} })).rejects.toThrow(
          "Invalid Poracode MCP launch configuration",
        );
        expect(process.env.PORACODE_PI_MCP).toBeUndefined();
        expect(process.env.PORACODE_PI_MCP_FILE).toBeUndefined();
      }
      expect(registerMcpBridgeTools).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects symlinks to configuration files", async (context) => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-pi-mcp-"));
    try {
      const target = join(dir, "target");
      const link = join(dir, "link");
      writeFileSync(
        target,
        Buffer.from(JSON.stringify({ version: 1, servers: [] })).toString("base64url"),
      );
      try {
        symlinkSync(target, link, "file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM")
          context.skip("Symlink creation unavailable");
        throw error;
      }
      vi.stubEnv("PORACODE_PI_MCP_FILE", link);
      await expect(poracodeMcpExtension({ registerTool() {}, on() {} })).rejects.toThrow(
        "Invalid Poracode MCP launch configuration",
      );
      expect(registerMcpBridgeTools).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes invalid envelopes without exposing their contents", async () => {
    vi.stubEnv("PORACODE_PI_MCP", Buffer.from("invalid secret").toString("base64url"));
    await expect(poracodeMcpExtension({ registerTool() {}, on() {} })).rejects.toThrow(
      "Invalid Poracode MCP launch configuration",
    );
    expect(process.env.PORACODE_PI_MCP).toBeUndefined();
    expect(registerMcpBridgeTools).not.toHaveBeenCalled();
  });

  it("rejects unsupported launch envelopes before connecting", async () => {
    vi.stubEnv(
      "PORACODE_PI_MCP",
      Buffer.from(JSON.stringify({ version: 0, servers: [] })).toString("base64url"),
    );
    await expect(poracodeMcpExtension({ registerTool() {}, on() {} })).rejects.toThrow(
      "Unsupported",
    );
    expect(registerMcpBridgeTools).not.toHaveBeenCalled();
  });
});
