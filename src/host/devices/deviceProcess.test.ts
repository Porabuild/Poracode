import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { NativeCommandError, runNativeCommandBytes } from "@/shared/native/runNativeCommand";
import { DeviceWorkspaceError, launchDeviceProcess, runDeviceCommand } from "./deviceProcess";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn<typeof spawn>(),
}));
vi.mock("@/shared/native/hostdBinary", () => ({
  tryResolveHostdBinary: vi.fn<typeof tryResolveHostdBinary>(),
}));

vi.mock("@/shared/native/runNativeCommand", async (original) => ({
  ...(await original<typeof import("@/shared/native/runNativeCommand")>()),
  runNativeCommandBytes: vi.fn<typeof runNativeCommandBytes>(),
}));

beforeEach(() => {
  vi.mocked(runNativeCommandBytes).mockReset();
  vi.mocked(spawn).mockReset();
  vi.mocked(tryResolveHostdBinary).mockReset();
});

function launchChildFixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 987,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn<() => boolean>(() => true),
    unref: vi.fn<() => void>(),
  });
  return child;
}

describe("launchDeviceProcess", () => {
  it("starts an emulator through hostd and retains its process observer", async () => {
    vi.mocked(tryResolveHostdBinary).mockReturnValue("/native/poracode-hostd");
    const child = launchChildFixture();
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
    const request = vi.fn<(_chunk: unknown) => void>();
    child.stdin.on("data", request);

    const pending = launchDeviceProcess("/android/emulator", ["-avd", "Pixel_API_35"]);
    queueMicrotask(() => {
      child.emit("spawn");
      // Both native frames can arrive in a single pipe chunk. Preserve the
      // emulator's actual status rather than hostd's transport exit code.
      child.stdout.write('{"op":"started","pid":1234}\n{"op":"exit","code":7,"signal":null}\n');
    });
    const observed = await pending;
    expect(observed.pid).toBe(1234);
    expect(observed.exitCode).toBe(7);
    expect(spawn).toHaveBeenCalledWith("/native/poracode-hostd", ["--device-launch-stdio"], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      shell: false,
    });
    expect(JSON.parse(request.mock.calls[0]![0]!.toString())).toEqual({
      op: "launch",
      command: "/android/emulator",
      args: ["-avd", "Pixel_API_35"],
    });
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it("fails closed when native hostd is missing", async () => {
    vi.mocked(tryResolveHostdBinary).mockReturnValue(undefined);
    await expect(launchDeviceProcess("/android/emulator", [])).rejects.toThrow(
      "Native device process launcher is unavailable.",
    );
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("runDeviceCommand", () => {
  it("uses native byte capture with the caller signal, timeout and output limit", async () => {
    const signal = new AbortController().signal;
    const png = Buffer.from([0, 255, 137, 80, 78, 71]);
    vi.mocked(runNativeCommandBytes).mockResolvedValue({ stdout: png, stderr: Buffer.alloc(0) });

    await expect(
      runDeviceCommand("adb", ["exec-out", "screencap", "-p"], signal, 2_000),
    ).resolves.toBe(png);
    expect(runNativeCommandBytes).toHaveBeenCalledWith("adb", ["exec-out", "screencap", "-p"], {
      signal,
      timeout: 2_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  });

  it("retains bounded device command diagnostics", async () => {
    const signal = new AbortController().signal;
    vi.mocked(runNativeCommandBytes).mockRejectedValue(
      new NativeCommandError(1, "", `${"x".repeat(2_100)}\n`),
    );

    await expect(runDeviceCommand("adb", ["devices"], signal)).rejects.toMatchObject({
      code: "device_command_failed",
      status: 409,
      message: "x".repeat(2_000),
    } satisfies Partial<DeviceWorkspaceError>);
  });

  it("preserves caller cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runDeviceCommand("adb", ["devices"], controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(runNativeCommandBytes).not.toHaveBeenCalled();
  });
});
