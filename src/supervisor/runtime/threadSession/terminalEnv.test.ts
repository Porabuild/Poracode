import { beforeEach, describe, expect, it, vi } from "vitest";

const runNativeCommandMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>(),
);
vi.mock("@/shared/native/runNativeCommand", () => ({
  runNativeCommand: runNativeCommandMock,
}));

beforeEach(() => {
  runNativeCommandMock.mockReset();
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
  it("returns immediately and warms the synchronous cache through a native one-shot", async () => {
    const probe = Promise.withResolvers<{ stdout: string; stderr: string }>();
    runNativeCommandMock.mockReturnValue(probe.promise);
    const { resolveTerminalColorEnv, resolveTerminalColorEnvAsync } = await loadTerminalEnv();
    const location = probeLocation();

    expect(resolveTerminalColorEnv(location)).toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
    expect(runNativeCommandMock).toHaveBeenCalledTimes(1);
    probe.resolve({ stdout: "", stderr: "" });
    await expect(resolveTerminalColorEnvAsync(location)).resolves.toEqual({
      TERM: "xterm-ghostty",
      COLORTERM: "truecolor",
    });
    expect(resolveTerminalColorEnv(location)).toEqual({
      TERM: "xterm-ghostty",
      COLORTERM: "truecolor",
    });
  });

  it("falls back to xterm-256color when native infocmp fails", async () => {
    runNativeCommandMock.mockRejectedValue(new Error("ENOENT"));
    const { resolveTerminalColorEnv, resolveTerminalColorEnvAsync } = await loadTerminalEnv();
    const location = probeLocation();

    await expect(resolveTerminalColorEnvAsync(location)).resolves.toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
    expect(resolveTerminalColorEnv(location).TERM).toBe("xterm-256color");
  });

  it("coalesces concurrent async terminfo probes via resolveTerminalColorEnvAsync", async () => {
    const probe = Promise.withResolvers<{ stdout: string; stderr: string }>();
    runNativeCommandMock.mockReturnValue(probe.promise);
    const { resolveTerminalColorEnvAsync } = await loadTerminalEnv();
    const location = probeLocation();
    const aPromise = resolveTerminalColorEnvAsync(location);
    const bPromise = resolveTerminalColorEnvAsync(location);
    probe.resolve({ stdout: "", stderr: "" });
    const [a, b] = await Promise.all([aPromise, bPromise]);
    expect(a).toEqual({ TERM: "xterm-ghostty", COLORTERM: "truecolor" });
    expect(b).toEqual({ TERM: "xterm-ghostty", COLORTERM: "truecolor" });
    expect(runNativeCommandMock).toHaveBeenCalledTimes(1);
    expect(runNativeCommandMock.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining([expect.stringContaining("xterm-ghostty")]),
    );
    expect(runNativeCommandMock.mock.calls[0]?.[2]).toEqual({
      timeout: 250,
      maxBuffer: 256 * 1024,
    });
  });

  it("falls back and caches when the async terminfo probe fails", async () => {
    runNativeCommandMock.mockRejectedValue(new Error("ENOENT"));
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
    expect(runNativeCommandMock).toHaveBeenCalledTimes(1);
  });

  it("falls back without probing when the location kind cannot run on this host", async () => {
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
    expect(runNativeCommandMock).not.toHaveBeenCalled();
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
