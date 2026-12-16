import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<(binary: string, args: string[], options: unknown) => unknown>(),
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

import { createNativeUsageHttpClient } from "./usageHttpClient";

class FixtureChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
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

it("uses hostd and preserves binary response bytes and separate cookies", async () => {
  const child = new FixtureChild();
  mocks.spawn.mockImplementation((binary: string, args: string[], options: unknown) => {
    expect(binary).toBe("/fixture/poracode-hostd");
    expect(args).toEqual(["--usage-http-stdio"]);
    expect(options).toMatchObject({
      stdio: ["pipe", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    });
    let request = "";
    child.stdin.on("data", (chunk: Buffer) => {
      request += chunk.toString("utf8");
    });
    child.stdin.once("end", () => {
      expect(JSON.parse(request)).toMatchObject({
        url: "https://usage.example/grpc",
        method: "POST",
        bodyBase64: Buffer.from([0, 1, 255]).toString("base64"),
        timeoutMs: 10_000,
        maxResponseBytes: 1024,
        redirect: "error",
      });
      child.stdout.write(
        `${JSON.stringify({
          status: 200,
          headers: { "content-type": "application/grpc-web+proto" },
          bodyBase64: Buffer.from([0, 128, 255]).toString("base64"),
          setCookies: ["sid=one; Path=/", "sid=two; Path=/"],
        })}\n`,
      );
      child.finish(0);
    });
    return child;
  });

  const response = await createNativeUsageHttpClient({ maxResponseBytes: 1024 }).request({
    url: "https://usage.example/grpc",
    method: "POST",
    headers: { authorization: "Bearer fixture" },
    bodyBytes: Uint8Array.from([0, 1, 255]),
    timeoutMs: 10_000,
    redirect: "error",
  });
  expect(response.status).toBe(200);
  expect(response.bodyBytes).toEqual(Buffer.from([0, 128, 255]));
  expect(response.setCookies).toEqual(["sid=one; Path=/", "sid=two; Path=/"]);
  expect(response.headers).toEqual({ "content-type": "application/grpc-web+proto" });
});

it("aborts and joins the native helper when the caller cancels", async () => {
  const child = new FixtureChild();
  mocks.spawn.mockReturnValue(child);
  const controller = new AbortController();
  const pending = createNativeUsageHttpClient().requestWithSignal(
    { url: "https://usage.example/quota" },
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(child.signalCode).toBe("SIGTERM");
});

it("returns only generic diagnostics for native request failures", async () => {
  const child = new FixtureChild();
  mocks.spawn.mockImplementation(() => {
    child.stdin.resume();
    child.stdin.once("end", () => {
      child.stdout.write('{"error":"response-too-large"}\n');
      child.finish(0);
    });
    return child;
  });

  await expect(
    createNativeUsageHttpClient({ maxResponseBytes: 256 }).request({
      url: "https://usage.example/path?token=secret",
    }),
  ).rejects.toMatchObject({
    code: "response-too-large",
    message: "Native usage HTTP request failed.",
  });
});
