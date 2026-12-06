import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import { buildClaudeMcpServers } from "../userMcp";
import { writeClaudeMcpConfigFile } from "./sdkMcpConfigFile";

const launchFiles = vi.hoisted(() => ({
  stage: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
}));
vi.mock("../base/launchFiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../base/launchFiles")>();
  return {
    ...actual,
    stageLaunchFiles: (...args: Parameters<typeof actual.stageLaunchFiles>) =>
      (launchFiles.stage ?? actual.stageLaunchFiles)(...args),
  };
});

const location: ProjectLocation = { kind: "posix", path: "/fixture" };
const servers = buildClaudeMcpServers([
  {
    id: "chrome",
    name: "chrome",
    timeoutMs: 30_000,
    transport: {
      type: "http",
      url: "http://127.0.0.1:1/mcp",
      headers: { Authorization: "Bearer x" },
    },
  },
]);

describe("writeClaudeMcpConfigFile", () => {
  it("writes the servers as a private mcp.json", async () => {
    const file = await writeClaudeMcpConfigFile(location, servers);
    try {
      expect(file.path.endsWith("mcp.json")).toBe(true);
      expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual({ mcpServers: servers });
    } finally {
      await file.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("keeps the file to its owner", async () => {
    const file = await writeClaudeMcpConfigFile(location, servers);
    try {
      expect(statSync(file.path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(file.path)).mode & 0o777).toBe(0o700);
    } finally {
      await file.dispose();
    }
  });

  it("removes the file and its directory once, however often it is disposed", async () => {
    const file = await writeClaudeMcpConfigFile(location, servers);
    expect(existsSync(file.path)).toBe(true);
    await expect(Promise.all([file.dispose(), file.dispose()])).resolves.toEqual([true, true]);
    await expect(file.dispose()).resolves.toBe(true);
    expect(existsSync(file.path)).toBe(false);
    expect(existsSync(dirname(file.path))).toBe(false);
  });

  it("reports success when the file is already gone", async () => {
    const file = await writeClaudeMcpConfigFile(location, servers);
    await expect(file.dispose()).resolves.toBe(true);
    const again = await writeClaudeMcpConfigFile(location, servers);
    rmSync(dirname(again.path), { recursive: true, force: true });
    await expect(again.dispose()).resolves.toBe(true);
    await expect(file.dispose()).resolves.toBe(true);
  });

  it("resolves false after a failed removal, tries again, and never rejects", async () => {
    const cleanup = vi
      .fn<() => void>()
      .mockImplementationOnce(() => {
        throw new Error("EBUSY");
      })
      .mockImplementation(() => {});
    launchFiles.stage = async () => ({ directory: "/staged/claude-mcp", cleanup });
    try {
      const file = await writeClaudeMcpConfigFile(location, servers);
      expect(file.path).toBe(join("/staged/claude-mcp", "mcp.json"));
      await expect(file.dispose()).resolves.toBe(false);
      expect(cleanup).toHaveBeenCalledOnce();
      await expect(file.dispose()).resolves.toBe(true);
      expect(cleanup).toHaveBeenCalledTimes(2);
      await expect(file.dispose()).resolves.toBe(true);
      expect(cleanup).toHaveBeenCalledTimes(2);
    } finally {
      launchFiles.stage = undefined;
    }
  });
});
