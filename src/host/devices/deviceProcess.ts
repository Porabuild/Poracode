import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants as osConstants } from "node:os";
import { stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { runNativeCommandBytes } from "@/shared/native/runNativeCommand";

export class DeviceWorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export interface DeviceProcessHandle extends EventEmitter {
  readonly pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  unref(): this;
}

export async function findDeviceTool(
  name: string,
  candidates: string[] = [],
): Promise<string | null> {
  const executable = process.platform === "win32" ? `${name}.exe` : name;
  for (const path of [
    ...candidates,
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, executable)),
  ]) {
    if (
      await stat(path).then(
        (entry) => entry.isFile(),
        () => false,
      )
    )
      return path;
  }
  return null;
}

export async function runDeviceCommand(
  file: string,
  args: string[],
  signal: AbortSignal,
  timeout = 15_000,
): Promise<Buffer> {
  signal.throwIfAborted();
  try {
    const { stdout } = await runNativeCommandBytes(file, args, {
      signal,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    signal.throwIfAborted();
    return stdout;
  } catch (error) {
    signal.throwIfAborted();
    const rawStderr =
      error && typeof error === "object" && "stderr" in error ? error.stderr : undefined;
    const stderr = Buffer.isBuffer(rawStderr)
      ? rawStderr.toString("utf8")
      : typeof rawStderr === "string"
        ? rawStderr
        : "";
    const fallback = error instanceof Error ? error.message : String(error);
    throw new DeviceWorkspaceError(
      "device_command_failed",
      stderr.trim().slice(0, 2000) || fallback,
    );
  }
}

export function launchDeviceProcess(file: string, args: string[]): Promise<DeviceProcessHandle> {
  return new Promise((resolve, reject) => {
    const hostd = tryResolveHostdBinary();
    if (!hostd) {
      reject(new Error("Native device process launcher is unavailable."));
      return;
    }
    const child = spawn(hostd, ["--device-launch-stdio"], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      shell: false,
    });
    let output = "";
    let settled = false;
    let observer: DeviceProcessHandle | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      child.stdin?.removeListener("error", onError);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("data", onData);
      child.kill();
      reject(error);
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!observer || observer.exitCode !== null || observer.signalCode !== null) return;
      observer.exitCode = code;
      observer.signalCode = signal;
      observer.emit("exit", code, signal);
      observer.emit("close", code, signal);
    };
    const parseLine = (line: string) => {
      let response: unknown;
      try {
        response = JSON.parse(line);
      } catch {
        if (!observer)
          fail(new Error("Native device process launcher returned an invalid response."));
        return;
      }
      if (!response || typeof response !== "object") {
        if (!observer)
          fail(new Error("Native device process launcher returned an invalid response."));
        return;
      }
      const value = response as { op?: unknown; pid?: unknown; code?: unknown; signal?: unknown };
      if (!observer) {
        if (
          value.op !== "started" ||
          !Number.isSafeInteger(value.pid) ||
          typeof value.pid !== "number" ||
          value.pid <= 0
        ) {
          fail(new Error("Native device process launcher could not start the emulator."));
          return;
        }
        observer = Object.assign(new EventEmitter(), {
          pid: value.pid,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          unref() {
            return this;
          },
        }) as DeviceProcessHandle;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        child.removeListener("error", onError);
        // Keep the observer for early emulator exit without making an
        // externally owned emulator hold the app's event loop open.
        (child.stdout as (typeof child.stdout & { unref?: () => void }) | null)?.unref?.();
        (child.stdin as (typeof child.stdin & { unref?: () => void }) | null)?.unref?.();
        child.unref();
        resolve(observer);
        return;
      }
      if (value.op !== "exit") return;
      const code = typeof value.code === "number" ? value.code : null;
      const signal =
        typeof value.signal === "number"
          ? ((Object.entries(osConstants.signals).find(
              ([, number]) => number === value.signal,
            )?.[0] as NodeJS.Signals | undefined) ?? null)
          : null;
      finish(code, signal);
    };
    const onData = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.length > 16_384) {
        if (!observer)
          fail(new Error("Native device process launcher returned an oversized response."));
        output = output.slice(-4096);
        return;
      }
      let newline = output.indexOf("\n");
      while (newline >= 0) {
        const line = output.slice(0, newline);
        output = output.slice(newline + 1);
        if (line) parseLine(line);
        newline = output.indexOf("\n");
      }
    };
    const onError = (error: Error) => fail(error);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!observer) {
        fail(
          new Error(
            code === 0
              ? "Native device process launcher closed before readiness."
              : "Native device process launcher failed.",
          ),
        );
        return;
      }
      finish(code, signal);
    };

    child.stdout?.on("data", onData);
    child.stdout?.on("error", () => undefined);
    child.stdin?.once("error", onError);
    child.once("error", onError);
    child.once("close", onClose);
    timer = setTimeout(() => fail(new Error("Native device process launcher timed out.")), 10_000);
    timer.unref?.();
    child.once("spawn", () => {
      try {
        child.stdin!.write(JSON.stringify({ op: "launch", command: file, args }) + "\n");
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}
