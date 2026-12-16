import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readMacKeychainPassword,
  readMacKeychainFingerprint,
  writeMacKeychainPassword,
  withMacKeychainAuthorizationRetry,
  resetMacKeychainStateForTests,
} from "./macKeychain";
import { retireMacKeychainCommands } from "./macKeychainProcess";
import { NativeCommandError } from "@/shared/native/runNativeCommand";

const runNative = vi.hoisted(() =>
  vi.fn<
    (
      command: string,
      args: readonly string[],
      options: { signal?: AbortSignal; input?: string; requireStopConfirmation?: boolean },
    ) => Promise<{ stdout: string; stderr: string }>
  >(),
);
const resolveCredStoreBinary = vi.hoisted(() => vi.fn<() => string>(() => "/fixture/credstore"));
vi.mock("@/shared/native/runNativeCommand", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/runNativeCommand")>()),
  runNativeCommand: runNative,
}));
vi.mock("@/shared/hostOwnership/rustCredStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/hostOwnership/rustCredStore")>()),
  resolveCredStoreBinary,
}));

type Request = {
  args: readonly string[];
  options: { signal?: AbortSignal; input?: string; requireStopConfirmation?: boolean };
  resolve: (value: { stdout: string; stderr: string }) => void;
  reject: (error: unknown) => void;
};

describe("Keychain native command retirement", () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  let requests: Request[];

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    resetMacKeychainStateForTests();
    requests = [];
    runNative.mockReset().mockImplementation(
      (_command: string, args: readonly string[], options: Request["options"]) =>
        new Promise((resolve, reject) => {
          requests.push({ args, options, resolve, reject });
        }),
    );
  });

  afterEach(async () => {
    for (const request of requests) {
      request.reject(new NativeCommandError("ABORT_ERR", "", ""));
    }
    await retireMacKeychainCommands();
    Object.defineProperty(process, "platform", platformDescriptor);
  });

  it("aborts every command, joins native reaping and prevents retries from launching", async () => {
    const item = { service: "fixture-login", account: "user" };
    const password = readMacKeychainPassword(item);
    const attributes = readMacKeychainFingerprint({ ...item, service: "fixture-attributes" });
    const write = writeMacKeychainPassword(
      { ...item, service: "fixture-write" },
      "synthetic-token",
    ).catch(() => undefined);
    const forced = withMacKeychainAuthorizationRetry(() => readMacKeychainPassword(item));
    await Promise.resolve();
    expect(requests).toHaveLength(3);

    let completed = false;
    const retirement = retireMacKeychainCommands().then(() => {
      completed = true;
    });
    expect(requests.every((request) => request.options.signal?.aborted)).toBe(true);
    expect(completed).toBe(false);
    expect(runNative).toHaveBeenCalledTimes(3);

    for (const request of requests) request.reject(new NativeCommandError("ABORT_ERR", "", ""));
    await retirement;
    await expect(Promise.all([password, attributes, write, forced])).resolves.toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(completed).toBe(true);
    await expect(
      readMacKeychainPassword({ service: "fresh-login", account: "user" }),
    ).resolves.toBeUndefined();
    expect(runNative).toHaveBeenCalledTimes(3);
  });

  it("retains command custody until the native owner confirms termination", async () => {
    const password = readMacKeychainPassword({ service: "fixture-login", account: "user" });
    await Promise.resolve();
    const retirement = retireMacKeychainCommands();
    expect(requests[0]?.options.signal?.aborted).toBe(true);
    expect(resetMacKeychainStateForTests).toThrow("still active");

    requests[0]?.reject(new NativeCommandError("ABORT_ERR", "", ""));
    await expect(password).resolves.toBeUndefined();
    await expect(retirement).resolves.toBeUndefined();
    expect(resetMacKeychainStateForTests).not.toThrow();
  });

  it("reports native stop failures instead of treating an unconfirmed child as retired", async () => {
    const password = readMacKeychainPassword({ service: "fixture-login", account: "user" });
    await Promise.resolve();
    expect(requests[0]?.options).toMatchObject({ requireStopConfirmation: true });

    const retirement = retireMacKeychainCommands();
    requests[0]?.reject(new NativeCommandError("STOP_UNCONFIRMED", "", ""));
    await expect(password).resolves.toBeUndefined();
    await expect(retirement).rejects.toMatchObject({
      name: "AggregateError",
      message: "Keychain command shutdown was not confirmed.",
    });
  });
});
