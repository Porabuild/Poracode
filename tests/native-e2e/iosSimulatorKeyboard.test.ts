import { execFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync, type Stats } from "node:fs";
import { access, stat } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startIosSimulatorKeyboard } from "./harness/iosSimulatorKeyboard.ts";
import { ProcessCleanup } from "./harness/processCleanup.ts";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn<typeof execFile>(),
  spawn: vi.fn<typeof spawn>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  access: vi.fn<typeof access>(),
  stat: vi.fn<typeof stat>(),
}));

const socketRoot = join("keyboard-test", "sockets");
const readinessTimeoutMs = 15_000;

function companion() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn<ChildProcess["kill"]>(() => true),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  return child;
}

function startKeyboard(cleanup = new ProcessCleanup()) {
  return startIosSimulatorKeyboard({
    udid: "7423c3cf-1729-4e3d-9b20-b01d869246de",
    cleanup,
    readinessTimeoutMs,
    socketRoot,
  });
}

describe("iOS UI test key presses", () => {
  // XCTest's typeKey detaches the simulated hardware keyboard. The app then stops
  // registering its shortcuts, and every later test in the batch can lose them.
  // The one allowed call is typeNativeE2EKey's fallback for runs without the harness.
  it("go through the harness instead of typeKey", () => {
    const root = join(import.meta.dirname, "../../ios/App/NativeE2ETests");
    const calls = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".swift"))
      .flatMap((file) =>
        readFileSync(join(root, file), "utf8")
          .split(/\r?\n/)
          .map((line) => line.replace(/\/\/.*/, "").trim())
          .filter((line) => /\b(?:typeKey|withKeyModifiers)\b/.test(line))
          .map((line) => `${file}: ${line}`),
      );
    expect(calls).toEqual([
      "NativeFamilyJourneyUITests.swift: app.typeKey(XCUIKeyboardKey(rawValue: key), modifierFlags: modifiers)",
    ]);
  });
});

describe("iOS simulator keyboard readiness", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("PATH", "keyboard-test");
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(stat).mockResolvedValue({ isFile: () => true } as Stats);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it("retries a timed-out handshake once on a fresh socket after the first companion closes", async () => {
    const first = companion();
    const second = companion();
    const ready = startKeyboard();

    await vi.advanceTimersByTimeAsync(readinessTimeoutMs);
    expect(first.kill).toHaveBeenCalledWith("SIGTERM");
    expect(spawn).toHaveBeenCalledTimes(1);
    first.emit("exit", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(1);

    first.emit("close", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toContain(join(socketRoot, "c.sock"));
    expect(vi.mocked(spawn).mock.calls[1]?.[1]).toContain(join(socketRoot, "r.sock"));
    second.stdout.write(`${JSON.stringify({ grpc_path: join(socketRoot, "r.sock") })}\n`);
    await expect(ready).resolves.toHaveProperty("pressSimulatorKey");
  });

  it("holds Control instead of Command when the key press asks for it", async () => {
    const child = companion();
    const ready = startKeyboard();
    await vi.advanceTimersByTimeAsync(0);
    child.stdout.write(`${JSON.stringify({ grpc_path: join(socketRoot, "c.sock") })}\n`);
    const keyboard = await ready;
    vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      (args.at(-1) as (error: Error | null) => void)(null);
      return Object.assign(new EventEmitter(), { pid: 2, exitCode: 0, signalCode: null });
    }) as unknown as typeof execFile);

    await keyboard.pressSimulatorKey("g", true, false);
    await keyboard.pressSimulatorKey("v", true, true);
    await keyboard.pressSimulatorKey("`", false, true);
    await keyboard.pressSimulatorKey("\t", true, true);
    await keyboard.pressSimulatorKey("a", false, false);

    const flags = vi.mocked(execFile).mock.calls.map((call) => (call[1] as string[]).slice(4));
    expect(flags).toEqual([
      ["10", "--command", "--shift"],
      ["25", "--control", "--shift"],
      ["53", "--control"],
      ["43", "--control", "--shift"],
      ["4", "--command"],
    ]);
  });

  it("retries when a killed companion takes seconds to close", async () => {
    const first = companion();
    const second = companion();
    const ready = startKeyboard();

    await vi.advanceTimersByTimeAsync(readinessTimeoutMs + 2_000);
    expect(first.kill).toHaveBeenCalledWith("SIGKILL");
    await vi.advanceTimersByTimeAsync(5_000);
    first.emit("close", null, "SIGKILL");
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(2);
    second.stdout.write(`${JSON.stringify({ grpc_path: join(socketRoot, "r.sock") })}\n`);
    await expect(ready).resolves.toHaveProperty("pressSimulatorKey");
  });

  it("fails after two timeouts and stops the second companion", async () => {
    const first = companion();
    const second = companion();
    const result = startKeyboard().catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(readinessTimeoutMs);
    first.emit("close", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(readinessTimeoutMs);
    expect(second.kill).toHaveBeenCalledWith("SIGTERM");
    second.emit("close", null, "SIGTERM");
    expect(await result).toMatchObject({
      message: expect.stringContaining("idb_companion readiness timed out."),
    });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("does not start a replacement during harness shutdown", async () => {
    const cleanup = new ProcessCleanup();
    const first = companion();
    const result = startKeyboard(cleanup).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(readinessTimeoutMs);
    first.emit("exit", null, "SIGTERM");
    await cleanup.shutdown();
    first.emit("close", null, "SIGTERM");
    expect(await result).toMatchObject({
      message: expect.stringContaining("idb_companion readiness timed out."),
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("reports both causes when a timed-out companion cannot be closed", async () => {
    const child = companion();
    const result = startKeyboard().catch((error: unknown) => error);

    // The spawn happens after the asynchronous PATH lookup.
    await vi.advanceTimersByTimeAsync(0);
    child.stderr?.emit("data", Buffer.from("waiting for simulator"));
    // Readiness deadline, then the SIGTERM grace and SIGKILL windows.
    await vi.advanceTimersByTimeAsync(readinessTimeoutMs + 12_000);
    expect(await result).toMatchObject({
      message: expect.stringMatching(
        /Startup: Error: idb_companion readiness timed out\..*waiting for simulator.*Cleanup: Error: Owned child exit and pipe closure remain unconfirmed\./s,
      ),
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("reports why a companion exited early, including output after its exit", async () => {
    const child = companion();
    const result = startKeyboard().catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(0);
    child.emit("exit", 1, null);
    child.stderr?.emit("data", Buffer.from("simulator is not booted"));
    child.emit("close", 1, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toMatchObject({
      message: expect.stringContaining(
        "exited before its handshake (1). Output: simulator is not booted",
      ),
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("fails closed on a mismatched socket handshake", async () => {
    const first = companion();
    const result = startKeyboard().catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(0);
    first.stdout.write('{"grpc_path":"foreign.sock"}\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(first.kill).toHaveBeenCalledWith("SIGTERM");
    first.emit("close", null, "SIGTERM");
    expect(await result).toMatchObject({ message: "idb_companion grpc_path mismatch." });
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
