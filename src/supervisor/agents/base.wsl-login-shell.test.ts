import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runNativeCommandMock, spawnSyncMock } = vi.hoisted(() => ({
  runNativeCommandMock: vi.fn<typeof import("@/shared/native/runNativeCommand").runNativeCommand>(),
  spawnSyncMock: vi.fn<() => { error?: undefined; status: number; stdout: string }>(),
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawnSync: spawnSyncMock,
  };
});

vi.mock("@/shared/native/runNativeCommand", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/runNativeCommand")>()),
  runNativeCommand: runNativeCommandMock,
}));

import {
  buildWslLoginShellCommand,
  clearExecutablePathCache,
  getCachedWslHomeDirectory,
  getCachedWslShellPath,
  getWslProjectShellEnv,
  batchWslCommandsAsync,
  prepareWslDistroEnvironment,
  primeWslLaunchEnvironment,
  primeWslProjectShellEnv,
  readWslLoginShellCommandOutputAsync,
  resolveWslHomeDirectory,
  setWslProcessBridgeClient,
  WslLaunchEnvironmentUnpreparedError,
} from "./base";

const ENV_MARKER = "__PORACODE_WSL_ENV__";

function probeStdout(shellPath: string, home: string): string {
  return `${ENV_MARKER}\n${shellPath}\n${home}\n`;
}

/**
 * A fake `wsl.exe` whose probe responds for every distro except the ones named
 * in `stallingDistros`, which never emit output or close — a stalled distro.
 */
function installFakeWslProbe(stallingDistros: readonly string[] = []) {
  const calls: string[] = [];
  const pending = new Map<string, (value: { stdout: string; stderr: string }) => void>();
  runNativeCommandMock.mockImplementation(async (_command, args) => {
    const distroIndex = args.indexOf("-d");
    const distro = distroIndex >= 0 ? (args[distroIndex + 1] ?? "") : "";
    calls.push(distro);
    if (stallingDistros.includes(distro))
      return new Promise((resolve) => pending.set(distro, resolve));
    return { stdout: probeStdout("/usr/bin/zsh", "/home/demo"), stderr: "" };
  });
  return { calls, pending };
}

describe("WSL process bridge helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runNativeCommandMock.mockReset();
  });

  afterEach(() => {
    setWslProcessBridgeClient(undefined);
  });

  it("routes login-shell command output through the bridge when available", async () => {
    const processExec = vi.fn<
      () => Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }>
    >(async () => ({ ok: true, stdout: "claude 1.0.0\n", stderr: "", exitCode: 0 }));
    setWslProcessBridgeClient({ processExec } as never);

    const result = await readWslLoginShellCommandOutputAsync(
      "Ubuntu",
      "/tmp",
      "/home/demo/.nvm/versions/node/v24/bin/claude",
      ["--version"],
    );

    expect(result).toEqual({ ok: true, stdout: "claude 1.0.0", stderr: "" });
    expect(runNativeCommandMock).not.toHaveBeenCalled();
    expect(processExec).toHaveBeenCalledWith(
      {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/tmp",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\",
      },
      {
        command: "/home/demo/.nvm/versions/node/v24/bin/claude",
        cwd: "/tmp",
        args: ["--version"],
        loginEnv: true,
        timeoutMs: 10_000,
      },
    );
  });

  it("routes batched shell probes through the bridge when available", async () => {
    const processBatch = vi.fn<
      () => Promise<{
        results: { ok: boolean; stdout: string; stderr: string; exitCode: number }[];
      }>
    >(async () => ({
      results: [
        { ok: true, stdout: "/usr/bin/codex\n", stderr: "", exitCode: 0 },
        { ok: false, stdout: "", stderr: "missing", exitCode: 1 },
      ],
    }));
    setWslProcessBridgeClient({ processBatch } as never);

    const result = await batchWslCommandsAsync("Ubuntu", ["command -v codex", "missing --version"]);

    expect(result).toEqual([
      { ok: true, stdout: "/usr/bin/codex" },
      { ok: false, stdout: "" },
    ]);
    expect(runNativeCommandMock).not.toHaveBeenCalled();
    expect(processBatch).toHaveBeenCalledWith(
      {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\",
      },
      {
        timeoutMs: 15_000,
        commands: [
          { command: "sh", cwd: "/", args: ["-lc", "command -v codex"], loginEnv: true },
          { command: "sh", cwd: "/", args: ["-lc", "missing --version"], loginEnv: true },
        ],
      },
    );
  });

  it("captures and caches the WSL project env through the bridge", async () => {
    const processExec = vi.fn<
      () => Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }>
    >(async () => ({
      ok: true,
      stdout: [
        "__PORACODE_ENV_BEGIN__",
        "PATH=/home/demo/.nvm/versions/node/v24/bin:/usr/bin:/bin",
        "NVM_DIR=/home/demo/.nvm",
        "EDITOR=nvim",
        "PWD=/home/demo/project",
        "SHLVL=1",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
    }));
    setWslProcessBridgeClient({ processExec } as never);

    await expect(primeWslProjectShellEnv("Ubuntu", "/home/demo/project")).resolves.toEqual({
      PATH: "/home/demo/.nvm/versions/node/v24/bin:/usr/bin:/bin",
      NVM_DIR: "/home/demo/.nvm",
      EDITOR: "nvim",
    });

    expect(getWslProjectShellEnv("Ubuntu", "/home/demo/project")).toEqual({
      PATH: "/home/demo/.nvm/versions/node/v24/bin:/usr/bin:/bin",
      NVM_DIR: "/home/demo/.nvm",
      EDITOR: "nvim",
    });
    expect(runNativeCommandMock).not.toHaveBeenCalled();
    expect(processExec).toHaveBeenCalledWith(
      {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/demo/project",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\",
      },
      {
        command: "sh",
        cwd: "/home/demo/project",
        args: ["-lc", "printf '%s\\n' '__PORACODE_ENV_BEGIN__'; env"],
        loginEnv: true,
        timeoutMs: 15_000,
      },
    );
  });
});

describe("WSL launch-environment preparation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runNativeCommandMock.mockReset();
    clearExecutablePathCache();
    setWslProcessBridgeClient(undefined);
  });

  it("reads the login shell and home once through a bounded async probe", async () => {
    const { calls } = installFakeWslProbe();

    await expect(prepareWslDistroEnvironment("Ubuntu")).resolves.toEqual({
      shellPath: "/usr/bin/zsh",
      home: "/home/demo",
    });
    await expect(prepareWslDistroEnvironment("Ubuntu")).resolves.toEqual({
      shellPath: "/usr/bin/zsh",
      home: "/home/demo",
    });
    expect(calls).toEqual(["Ubuntu"]);

    expect(getCachedWslShellPath("Ubuntu")).toBe("/usr/bin/zsh");
    expect(getCachedWslHomeDirectory("Ubuntu")).toBe("/home/demo");
    expect(buildWslLoginShellCommand("Ubuntu", "/tmp", "echo hi").args).toEqual([
      "-d",
      "Ubuntu",
      "--cd",
      "/tmp",
      "--exec",
      "/usr/bin/zsh",
      "-l",
      "-i",
      "-c",
      "echo hi",
    ]);
    await expect(resolveWslHomeDirectory("Ubuntu")).resolves.toBe("/home/demo");
  });

  it("hands the direct probe script to sh verbatim, not through the default shell", async () => {
    installFakeWslProbe();

    await prepareWslDistroEnvironment("Ubuntu");

    const args = runNativeCommandMock.mock.calls[0]?.[1] as string[] | undefined;
    expect(args?.slice(0, 5)).toEqual(["-d", "Ubuntu", "--exec", "sh", "-lc"]);
    expect(args?.[5]).toContain(`printf '%s\\n' "$shell" "$HOME"`);
  });

  it("prefers the bridge for the probe when it is live", async () => {
    const processExec = vi.fn<
      (...args: unknown[]) => Promise<{
        ok: boolean;
        stdout: string;
        stderr: string;
        exitCode: number;
      }>
    >(async () => ({
      ok: true,
      stdout: probeStdout("/usr/bin/fish", "/home/bridge"),
      stderr: "",
      exitCode: 0,
    }));
    setWslProcessBridgeClient({ processExec } as never);

    await expect(prepareWslDistroEnvironment("Ubuntu")).resolves.toEqual({
      shellPath: "/usr/bin/fish",
      home: "/home/bridge",
    });
    expect(runNativeCommandMock).not.toHaveBeenCalled();
    expect(getCachedWslHomeDirectory("Ubuntu")).toBe("/home/bridge");
  });

  it("fails closed without spawning or assuming a shell on a cold read", () => {
    expect(() => buildWslLoginShellCommand("ColdDistro", "/tmp", "echo hi")).toThrow(
      WslLaunchEnvironmentUnpreparedError,
    );
    expect(runNativeCommandMock).not.toHaveBeenCalled();
  });

  it("invalidates prepared values and re-probes after an explicit cache clear", async () => {
    const { calls } = installFakeWslProbe();
    await prepareWslDistroEnvironment("Ubuntu");
    expect(getCachedWslShellPath("Ubuntu")).toBe("/usr/bin/zsh");

    clearExecutablePathCache();
    expect(getCachedWslShellPath("Ubuntu")).toBeUndefined();
    expect(() => buildWslLoginShellCommand("Ubuntu", "/tmp", "echo hi")).toThrow(
      WslLaunchEnvironmentUnpreparedError,
    );

    await prepareWslDistroEnvironment("Ubuntu");
    expect(calls).toEqual(["Ubuntu", "Ubuntu"]);
  });

  it("starts a fresh probe after a cache clear instead of joining a stale flight", async () => {
    const probes: Array<{ resolve: (value: { stdout: string; stderr: string }) => void }> = [];
    runNativeCommandMock.mockImplementation(() => {
      return new Promise((resolve) => {
        probes.push({ resolve });
      });
    });

    const stale = prepareWslDistroEnvironment("Stale");
    await vi.waitFor(() => expect(probes).toHaveLength(1));

    clearExecutablePathCache();
    const fresh = prepareWslDistroEnvironment("Stale");
    await vi.waitFor(() => expect(probes).toHaveLength(2));

    probes[1]!.resolve({ stdout: probeStdout("/usr/bin/zsh", "/home/demo"), stderr: "" });
    await expect(fresh).resolves.toEqual({ shellPath: "/usr/bin/zsh", home: "/home/demo" });

    // The pre-clear flight finishes late and cannot repopulate the caches.
    probes[0]!.resolve({ stdout: probeStdout("/usr/bin/bash", "/home/stale"), stderr: "" });
    await expect(stale).resolves.toBeUndefined();
    expect(getCachedWslShellPath("Stale")).toBe("/usr/bin/zsh");
    expect(getCachedWslHomeDirectory("Stale")).toBe("/home/demo");
  });

  it("keeps local work and other distros moving while one distro stalls", async () => {
    const { calls, pending } = installFakeWslProbe(["Stalled"]);

    const stalled = prepareWslDistroEnvironment("Stalled");
    let localAdvanced = false;
    const local = new Promise<void>((resolve) => {
      setImmediate(() => {
        localAdvanced = true;
        resolve();
      });
    });
    const ubuntu = await prepareWslDistroEnvironment("Ubuntu");
    await local;

    expect(localAdvanced).toBe(true);
    expect(ubuntu?.shellPath).toBe("/usr/bin/zsh");
    expect(calls.sort()).toEqual(["Stalled", "Ubuntu"]);

    // An aborted caller rejects only its own wait; the shared flight and other
    // distros stay usable.
    const controller = new AbortController();
    const aborted = prepareWslDistroEnvironment("Stalled", { signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toThrow(/abort/i);
    await expect(prepareWslDistroEnvironment("Debian")).resolves.toMatchObject({
      shellPath: "/usr/bin/zsh",
    });

    // A late probe completion after invalidation must not repopulate the cache.
    clearExecutablePathCache();
    pending.get("Stalled")?.({ stdout: probeStdout("/usr/bin/zsh", "/home/demo"), stderr: "" });
    await expect(stalled).resolves.toBeUndefined();
    expect(getCachedWslShellPath("Stalled")).toBeUndefined();
    expect(getCachedWslHomeDirectory("Stalled")).toBeUndefined();
  });

  it("seeds a prepared environment without spawning", async () => {
    primeWslLaunchEnvironment("Ubuntu", { shellPath: "/bin/bash", home: undefined });
    expect(runNativeCommandMock).not.toHaveBeenCalled();
    expect(buildWslLoginShellCommand("Ubuntu", "/tmp", "echo hi").args[5]).toBe("/bin/bash");
    expect(await resolveWslHomeDirectory("Ubuntu")).toBeUndefined();
  });
});
