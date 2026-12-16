import { afterEach, describe, expect, it, vi } from "vitest";

const runNativeCommandMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>(),
);

vi.mock("@/shared/native/runNativeCommand", () => ({
  runNativeCommand: runNativeCommandMock,
}));

import {
  resetWindowsCredentialPresenceCacheForTests,
  windowsCredentialTargetExists,
} from "./windowsClaudeVault";

function succeed(stdout: string) {
  runNativeCommandMock.mockResolvedValue({ stdout, stderr: "" });
}

describe("windowsCredentialTargetExists", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    resetWindowsCredentialPresenceCacheForTests();
    runNativeCommandMock.mockReset();
  });

  it("does not query Credential Manager off Windows or for an unsafe target", async () => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    await expect(windowsCredentialTargetExists("gemini-cli-api-key/default-api-key")).resolves.toBe(
      false,
    );
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    await expect(windowsCredentialTargetExists("gemini\ncli")).resolves.toBe(false);
    expect(runNativeCommandMock).not.toHaveBeenCalled();
  });

  it("treats an exact yes as present and any other result as absent", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    succeed("yes");
    await expect(windowsCredentialTargetExists("gemini-cli-api-key/default-api-key")).resolves.toBe(
      true,
    );

    resetWindowsCredentialPresenceCacheForTests();
    succeed("no");
    await expect(windowsCredentialTargetExists("gemini-cli-api-key/default-api-key")).resolves.toBe(
      false,
    );

    resetWindowsCredentialPresenceCacheForTests();
    runNativeCommandMock.mockRejectedValue(new Error("powershell failed"));
    await expect(windowsCredentialTargetExists("gemini-cli-api-key/default-api-key")).resolves.toBe(
      false,
    );
  });

  it("shares one in-flight query and reuses a confirmed result", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runNativeCommandMock.mockImplementation(async () => {
      await gate;
      return { stdout: "yes", stderr: "" };
    });

    const first = windowsCredentialTargetExists("gemini-cli-api-key/default-api-key");
    const second = windowsCredentialTargetExists("gemini-cli-api-key/default-api-key");
    release?.();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(runNativeCommandMock).toHaveBeenCalledTimes(1);

    runNativeCommandMock.mockClear();
    await expect(windowsCredentialTargetExists("gemini-cli-api-key/default-api-key")).resolves.toBe(
      true,
    );
    expect(runNativeCommandMock).not.toHaveBeenCalled();
  });
});
