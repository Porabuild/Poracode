import { describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
const execFileMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());

vi.mock("node:child_process", async (importActual) => {
  const actual = await importActual<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: spawnSyncMock,
    execFile: execFileMock,
  };
});

async function loadTerminalEnv() {
  vi.resetModules();
  return import("./terminalEnv");
}

function probeLocation() {
  return process.platform === "win32"
    ? {
        kind: "wsl" as const,
        distro: "Ubuntu",
        linuxPath: "/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
      }
    : { kind: "posix" as const, path: "/repo" };
}

describe("resolveTerminalColorEnv", () => {
  it.each([1, null])(
    "caches unavailable terminfo (probe status %s) across terminal opens",
    async (status) => {
      spawnSyncMock.mockClear().mockReturnValue({ status });
      const { resolveTerminalColorEnv } = await loadTerminalEnv();
      const location = probeLocation();

      expect(resolveTerminalColorEnv(location)).toEqual({
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      });
      expect(resolveTerminalColorEnv(location)).toEqual({
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      });
      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    },
  );

  it("falls back to xterm-256color when ghostty terminfo is unavailable", async () => {
    spawnSyncMock.mockReturnValue({ status: 1 });
    const { resolveTerminalColorEnv } = await loadTerminalEnv();

    expect(resolveTerminalColorEnv({ kind: "posix", path: "/repo" })).toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
  });

  it.skipIf(process.platform === "win32")(
    "uses xterm-ghostty when the host terminfo entry is available",
    async () => {
      spawnSyncMock.mockReturnValue({ status: 0 });
      const { resolveTerminalColorEnv } = await loadTerminalEnv();

      expect(resolveTerminalColorEnv({ kind: "posix", path: "/repo" })).toEqual({
        TERM: "xterm-ghostty",
        COLORTERM: "truecolor",
      });
      expect(spawnSyncMock).toHaveBeenCalledWith(
        "infocmp",
        ["-x", "xterm-ghostty"],
        expect.objectContaining({ stdio: "ignore", timeout: 250, windowsHide: true }),
      );
    },
  );

  it.skipIf(process.platform !== "win32")(
    "uses xterm-ghostty when the WSL terminfo entry is available",
    async () => {
      spawnSyncMock.mockReturnValue({ status: 0 });
      const { resolveTerminalColorEnv } = await loadTerminalEnv();

      expect(
        resolveTerminalColorEnv({
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
        }),
      ).toEqual({
        TERM: "xterm-ghostty",
        COLORTERM: "truecolor",
      });
      expect(spawnSyncMock).toHaveBeenCalledWith(
        expect.stringContaining("wsl"),
        ["-d", "Ubuntu", "--", "sh", "-lc", "infocmp -x xterm-ghostty >/dev/null 2>&1"],
        expect.objectContaining({ stdio: "ignore", timeout: 250, windowsHide: true }),
      );
    },
  );

  it("coalesces concurrent async terminfo probes via resolveTerminalColorEnvAsync", async () => {
    execFileMock.mockClear().mockImplementation((_cmd, _args, _opts, cb) => {
      setTimeout(() => (cb as (err: Error | null) => void)(null), 10);
    });
    const { resolveTerminalColorEnvAsync } = await loadTerminalEnv();
    const location = probeLocation();
    const [a, b] = await Promise.all([
      resolveTerminalColorEnvAsync(location),
      resolveTerminalColorEnvAsync(location),
    ]);
    expect(a).toEqual({ TERM: "xterm-ghostty", COLORTERM: "truecolor" });
    expect(b).toEqual({ TERM: "xterm-ghostty", COLORTERM: "truecolor" });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining([expect.stringContaining("xterm-ghostty")]),
    );
    expect(execFileMock.mock.calls[0]?.[2]).toEqual({
      timeout: 250,
      windowsHide: true,
    });
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("falls back and caches when the async terminfo probe fails", async () => {
    execFileMock.mockClear().mockImplementation((_cmd, _args, _opts, cb) => {
      setTimeout(() => (cb as (err: Error) => void)(new Error("ENOENT")), 0);
    });
    const { resolveTerminalColorEnvAsync } = await loadTerminalEnv();
    const location = probeLocation();

    expect(await resolveTerminalColorEnvAsync(location)).toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
    expect(await resolveTerminalColorEnvAsync(location)).toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("falls back without probing when the location kind cannot run on this host", async () => {
    spawnSyncMock.mockReturnValue({ status: 0 });
    const { resolveTerminalColorEnv } = await loadTerminalEnv();
    const location =
      process.platform === "win32"
        ? { kind: "posix" as const, path: "/repo" }
        : {
            kind: "wsl" as const,
            distro: "Ubuntu",
            linuxPath: "/repo",
            uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
          };

    expect(resolveTerminalColorEnv(location)).toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });
});

describe("getIterm2StatusL2TerminalEnv", () => {
  const spoofingAdapter = { spoofsIterm2StatusEnv: true } as const;

  it("spoofs iTerm for spoofing adapters when CLI hooks are not active", async () => {
    const { getIterm2StatusL2TerminalEnv } = await loadTerminalEnv();

    expect(
      getIterm2StatusL2TerminalEnv({
        adapter: spoofingAdapter,
        disableCliHookPlugin: false,
        cliHookEnvInjected: false,
      }),
    ).toEqual({
      TERM_PROGRAM: "iTerm.app",
      TERM_PROGRAM_VERSION: "3.6.6",
    });
  });

  it("does not spoof iTerm while hooks are active", async () => {
    const { getIterm2StatusL2TerminalEnv } = await loadTerminalEnv();

    expect(
      getIterm2StatusL2TerminalEnv({
        adapter: spoofingAdapter,
        disableCliHookPlugin: false,
        cliHookEnvInjected: true,
      }),
    ).toEqual({});
  });

  it("spoofs iTerm when hooks are injected but disabled", async () => {
    const { getIterm2StatusL2TerminalEnv } = await loadTerminalEnv();

    expect(
      getIterm2StatusL2TerminalEnv({
        adapter: spoofingAdapter,
        disableCliHookPlugin: true,
        cliHookEnvInjected: true,
      }),
    ).toEqual({
      TERM_PROGRAM: "iTerm.app",
      TERM_PROGRAM_VERSION: "3.6.6",
    });
  });

  it("spoofs iTerm for partial-L1 adapters even while hooks are active", async () => {
    const { getIterm2StatusL2TerminalEnv } = await loadTerminalEnv();

    expect(
      getIterm2StatusL2TerminalEnv({
        adapter: { partialL1: true },
        disableCliHookPlugin: false,
        cliHookEnvInjected: true,
      }),
    ).toEqual({
      TERM_PROGRAM: "iTerm.app",
      TERM_PROGRAM_VERSION: "3.6.6",
    });
  });

  it("does not spoof iTerm for adapters without the capability", async () => {
    const { getIterm2StatusL2TerminalEnv } = await loadTerminalEnv();

    expect(
      getIterm2StatusL2TerminalEnv({
        adapter: {},
        disableCliHookPlugin: false,
        cliHookEnvInjected: false,
      }),
    ).toEqual({});
  });
});
