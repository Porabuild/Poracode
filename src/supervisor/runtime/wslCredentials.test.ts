import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { batchWslCommandsAsyncMock } = vi.hoisted(() => ({
  batchWslCommandsAsyncMock:
    vi.fn<(distro: string, commands: string[]) => Promise<{ ok: boolean; stdout: string }[]>>(),
}));

vi.mock("../agents/base", () => ({
  batchWslCommandsAsync: (distro: string, commands: string[]) =>
    batchWslCommandsAsyncMock(distro, commands),
}));

import { readClaudeCredsFromWsl, setWslCredentialProjectScope } from "./wslCredentials";

function listNativeDistros(names: string[]) {
  return vi.fn<() => Promise<unknown>>().mockResolvedValue(names);
}

describe("wslCredentials project-scope gate", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    setWslCredentialProjectScope(undefined);
    batchWslCommandsAsyncMock.mockReset();
  });

  it("skips all distro reads when no WSL project or session is active", async () => {
    const listWslDistros = listNativeDistros(["Ubuntu"]);
    const dispose = setWslCredentialProjectScope(() => false, listWslDistros);
    await expect(readClaudeCredsFromWsl()).resolves.toBeUndefined();
    expect(listWslDistros).not.toHaveBeenCalled();
    expect(batchWslCommandsAsyncMock).not.toHaveBeenCalled();

    dispose();
    setWslCredentialProjectScope(() => true, listWslDistros);
    batchWslCommandsAsyncMock.mockResolvedValue([{ ok: true, stdout: "token-json" }]);
    await expect(readClaudeCredsFromWsl()).resolves.toBe("token-json");
    expect(listWslDistros).toHaveBeenCalledOnce();
  });

  it("reads across distros and returns the first non-empty result when WSL is active", async () => {
    const listWslDistros = listNativeDistros(["Ubuntu", "Debian"]);
    setWslCredentialProjectScope(() => true, listWslDistros);
    batchWslCommandsAsyncMock
      .mockResolvedValueOnce([{ ok: true, stdout: "" }])
      .mockResolvedValueOnce([{ ok: true, stdout: "  token-json  " }]);
    await expect(readClaudeCredsFromWsl()).resolves.toBe("token-json");
    expect(batchWslCommandsAsyncMock).toHaveBeenNthCalledWith(1, "Ubuntu", [
      "cat $HOME/.claude/.credentials.json 2>/dev/null",
    ]);
    expect(batchWslCommandsAsyncMock).toHaveBeenNthCalledWith(2, "Debian", [
      "cat $HOME/.claude/.credentials.json 2>/dev/null",
    ]);
    expect(listWslDistros).toHaveBeenCalledOnce();
  });

  it("stays unconstrained when no scope predicate is wired", async () => {
    const listWslDistros = listNativeDistros(["Ubuntu"]);
    setWslCredentialProjectScope(undefined, listWslDistros);
    batchWslCommandsAsyncMock.mockResolvedValue([{ ok: true, stdout: "token-json" }]);
    await expect(readClaudeCredsFromWsl()).resolves.toBe("token-json");
  });
});
