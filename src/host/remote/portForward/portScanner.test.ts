import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<(binary: string, args: string[], options: Record<string, unknown>) => unknown>(),
  resolveHostd: vi.fn<() => string | undefined>(() => "/fixture/poracode-hostd"),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));
vi.mock("@/shared/native/hostdBinary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/hostdBinary")>()),
  tryResolveHostdBinary: mocks.resolveHostd,
}));

import { scanPorts } from "./portScanner";

class FixtureChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    queueMicrotask(() => this.finish(null, signal));
    return true;
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    queueMicrotask(() => this.emit("close", code, signal));
  }
}

afterEach(() => {
  mocks.spawn.mockReset();
  mocks.resolveHostd.mockReset().mockReturnValue("/fixture/poracode-hostd");
});

it("uses the bounded native helper and sorts validated detected ports", async () => {
  const child = new FixtureChild();
  mocks.spawn.mockImplementation(
    (binary: string, args: string[], options: Record<string, unknown>) => {
      expect(binary).toBe("/fixture/poracode-hostd");
      expect(args).toEqual(["--dev-servers-stdio"]);
      expect(options).toMatchObject({
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      child.stdin.once("data", (frame: Buffer) => {
        expect(JSON.parse(frame.toString("utf8"))).toEqual({
          candidatePorts: [5173, 3000],
          timeoutMs: 250,
        });
        child.stdout.write(
          `${JSON.stringify({
            ports: [
              { port: 5173, protocol: "http", label: "Vite" },
              { port: 3000, protocol: "unknown", label: "Next.js / Node" },
            ],
          })}\n`,
        );
        child.finish(0);
      });
      return child;
    },
  );

  await expect(scanPorts([5173, 3000], 250)).resolves.toEqual([
    { port: 3000, protocol: "unknown", label: "Next.js / Node" },
    { port: 5173, protocol: "http", label: "Vite" },
  ]);
});

it("rejects candidates outside bounded port and timeout inputs before spawning", async () => {
  await expect(scanPorts([0], 250)).rejects.toThrow("Invalid local development port candidates.");
  await expect(scanPorts([3000], 0)).rejects.toThrow(
    "Invalid local development port probe timeout.",
  );
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it("rejects native results that escape the requested candidate list", async () => {
  const child = new FixtureChild();
  mocks.spawn.mockImplementation(() => {
    child.stdin.once("data", () => {
      child.stdout.write('{"ports":[{"port":9999,"protocol":"http"}]}\n');
      child.finish(0);
    });
    return child;
  });
  await expect(scanPorts([3000], 100)).rejects.toThrow(
    "Native local development port scan returned an invalid result.",
  );
});
