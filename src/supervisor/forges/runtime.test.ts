import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WslBridgeClient } from "../wsl/bridge/client";
import { ForgeRuntime } from "./runtime";

const wslMocks = vi.hoisted(() => ({
  resolveDistroArch: vi.fn<() => Promise<"x64">>(async () => "x64" as const),
  markDistroBinaryExecutable: vi.fn<() => Promise<boolean>>(async () => true),
  deployFilesToWslHome: vi.fn<() => Promise<{ linuxBaseDir: string }>>(async () => ({
    linuxBaseDir: "/home/fixture/.poracode",
  })),
  resolveWslHelpersDir: vi.fn<() => string | undefined>(),
}));

vi.mock("../wsl/runtime", () => ({
  resolveDistroArch: wslMocks.resolveDistroArch,
  markDistroBinaryExecutable: wslMocks.markDistroBinaryExecutable,
}));
vi.mock("../wsl/wslDeploy", () => ({
  deployFilesToWslHome: wslMocks.deployFilesToWslHome,
  resolveWslHelpersDir: wslMocks.resolveWslHelpersDir,
}));

describe("source review runtime", () => {
  let helperRoot: string | undefined;

  afterEach(() => {
    if (helperRoot) rmSync(helperRoot, { recursive: true, force: true });
    helperRoot = undefined;
    wslMocks.resolveWslHelpersDir.mockReset();
  });

  const location = {
    kind: process.platform === "win32" ? ("windows" as const) : ("posix" as const),
    path: process.cwd(),
  };

  it("feeds offline credential-helper input through stdin without placing it in argv", async () => {
    const runtime = new ForgeRuntime(() => undefined);
    const output = await runtime.run(
      location,
      process.execPath,
      ["-e", "process.stdin.pipe(process.stdout)"],
      {},
      false,
      "protocol=https\nhost=fixture.example\n\n",
    );
    expect(output).toBe("protocol=https\nhost=fixture.example\n\n");
  });

  it("builds added/deleted empty-file and renamed-file diffs without dropping the change", async () => {
    const runtime = new ForgeRuntime(() => undefined);
    expect(await runtime.patch(location, "empty.txt", null, "")).toContain("new file mode 100644");
    expect(await runtime.patch(location, "empty.txt", "", null)).toContain(
      "deleted file mode 100644",
    );
    expect(
      await runtime.patch(location, "new name.txt", "same\n", "same\n", "old name.txt"),
    ).toContain('rename from "old name.txt"\nrename to "new name.txt"');
    expect(await runtime.patch(location, "a.ts", "old\n", "new\n")).toContain("-old\n+new\n");
  });

  it("uses the staged native WSL helper with login environment and command stdin", async () => {
    const wsl = {
      kind: "wsl" as const,
      distro: "Fixture",
      linuxPath: "/repo",
      uncPath: "\\\\wsl.localhost\\Fixture\\repo",
    };
    const processExec = vi.fn<
      (
        location: unknown,
        input: {
          command: string;
          args: string[];
          input?: string;
          env?: Record<string, string>;
          loginEnv?: boolean;
          cwd: string;
          maxInputBytes?: number;
          maxOutputBytes?: number;
        },
      ) => Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }>
    >(async (_location: unknown, input) => ({
      ok: true,
      exitCode: 0,
      stdout: input.input?.startsWith("{")
        ? JSON.stringify({
            ok: true,
            status: 200,
            headers: {},
            bodyBase64: Buffer.from("{}").toString("base64"),
          })
        : "{}",
      stderr: "",
    }));
    const forgeEnvironment = vi.fn<() => Promise<Record<string, string>>>(async () => ({
      HOME: "/home/fixture",
    }));
    helperRoot = mkdtempSync(join(tmpdir(), "poracode-forge-http-test-"));
    const helper = join(helperRoot, "forge-http", "linux-x64", "poracode-forge-http");
    mkdirSync(join(helperRoot, "forge-http", "linux-x64"), { recursive: true });
    writeFileSync(helper, "fixture helper");
    wslMocks.resolveWslHelpersDir.mockReturnValue(helperRoot);
    const runtime = new ForgeRuntime(
      () => ({ processExec, forgeEnvironment }) as unknown as WslBridgeClient,
    );
    expect(await runtime.environment(wsl)).toEqual({ HOME: "/home/fixture" });
    expect(forgeEnvironment).toHaveBeenCalledWith(wsl);
    await runtime.http(wsl)({
      url: "https://fixture.example/api/user",
      method: "GET",
      headers: { Authorization: "fixture" },
    });
    await runtime.run(
      wsl,
      "cafe",
      ["auth", "http", "credential", "get"],
      { CAFE_TOKEN: "" },
      false,
      "host=fixture.example\n\n",
    );
    expect(wslMocks.resolveDistroArch).toHaveBeenCalledWith("Fixture");
    expect(wslMocks.deployFilesToWslHome).toHaveBeenCalledWith("Fixture", [
      { src: helper, relDest: "forge-http/poracode-forge-http" },
    ]);
    expect(wslMocks.markDistroBinaryExecutable).toHaveBeenCalledWith(
      "Fixture",
      "/home/fixture/.poracode/forge-http/poracode-forge-http",
    );
    expect(processExec).toHaveBeenCalledTimes(2);
    const http = processExec.mock.calls[0]![1];
    expect(http).toMatchObject({
      command: "/home/fixture/.poracode/forge-http/poracode-forge-http",
      args: ["--forge-http-stdio"],
      cwd: "/repo",
      loginEnv: true,
      timeoutMs: 32_000,
      maxInputBytes: 8 * 1024 * 1024,
      maxOutputBytes: 68 * 1024 * 1024,
    });
    expect(http.env).toBeUndefined();
    expect(JSON.parse(http.input!)).toEqual({
      url: "https://fixture.example/api/user",
      method: "GET",
      headers: { Authorization: "fixture" },
    });
    expect(processExec.mock.calls[1]![1]).toEqual({
      command: "cafe",
      args: ["auth", "http", "credential", "get"],
      cwd: "/repo",
      loginEnv: true,
      timeoutMs: 30_000,
      env: { CAFE_TOKEN: "" },
      input: "host=fixture.example\n\n",
    });
  });

  it("scopes WSL scratch writes to the created directory and cleans up on failure", async () => {
    const dir = "/tmp/poracode-forge-Abcd12";
    const wslLocation = {
      kind: "wsl" as const,
      distro: "Fixture",
      linuxPath: "/repo",
      uncPath: "unused",
    };
    const writeNewFile = vi.fn<(...args: unknown[]) => unknown>();
    const rm = vi.fn<(...args: unknown[]) => unknown>();
    const runtime = new ForgeRuntime(
      () =>
        ({
          processExec: async () => ({ ok: true, stdout: dir }),
          writeNewFile,
          rm,
        }) as unknown as WslBridgeClient,
    );
    await expect(
      runtime.temporary(wslLocation, { old: "data" }, async () => {
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect(writeNewFile).toHaveBeenCalledWith(
      expect.objectContaining({ linuxPath: dir }),
      dir + "/old",
      Buffer.from("data"),
    );
    expect(rm).toHaveBeenCalledWith(expect.objectContaining({ linuxPath: "/tmp" }), dir, {
      recursive: true,
      force: true,
    });
  });
});
