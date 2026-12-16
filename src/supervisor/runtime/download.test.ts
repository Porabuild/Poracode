import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const hostdMock = vi.hoisted(() => vi.fn<() => string | undefined>(() => "/fixture/hostd"));
const spawnMock = vi.hoisted(() =>
  vi.fn<(command: string, args: string[], options: unknown) => unknown>(),
);
vi.mock("@/shared/native/hostdBinary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/hostdBinary")>()),
  tryResolveHostdBinary: hostdMock,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: spawnMock,
}));

import { downloadToFile } from "./download";

class FixtureChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  closed = false;
  killed = false;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = true;
    this.signalCode = signal;
    queueMicrotask(() => this.finish(1, signal));
    return true;
  }

  emitEvent(event: unknown): void {
    this.stdout.write(`${JSON.stringify(event)}\n`);
  }

  finish(code: number, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.closed = true;
    this.stdout.end();
    this.emit("close", code, signal);
  }
}

const directories: string[] = [];
afterEach(() => {
  spawnMock.mockReset();
  hostdMock.mockReset().mockReturnValue("/fixture/hostd");
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "poracode-runtime-download-"));
  directories.push(directory);
  return { directory, path: join(directory, "archive") };
}

function installFixtureChild(
  respond: (child: FixtureChild, request: Record<string, unknown>) => void,
): () => FixtureChild {
  let child: FixtureChild | undefined;
  spawnMock.mockImplementation((command: string, args: string[], options: unknown) => {
    expect(command).toBe("/fixture/hostd");
    expect(args).toEqual(["--runtime-download-stdio"]);
    expect(options).toMatchObject({
      stdio: ["pipe", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    });
    child = new FixtureChild();
    let input = "";
    child.stdin.on("data", (chunk: Buffer) => {
      input += chunk.toString("utf8");
    });
    child.stdin.once("end", () =>
      respond(child!, JSON.parse(input.trim()) as Record<string, unknown>),
    );
    return child;
  });
  return () => {
    if (!child) throw new Error("Fixture native helper was not started.");
    return child;
  };
}

it("streams Rust progress, passes a bounded atomic request, and forwards verification phase", async () => {
  const { path } = fixture();
  const sha256 = "a".repeat(64);
  const childOf = installFixtureChild((child, request) => {
    expect(request).toMatchObject({
      url: "https://example.invalid/archive",
      destPath: path,
      maxBytes: 1024,
      sha256,
    });
    expect(dirname(request.tempPath as string)).toBe(dirname(path));
    expect(request.tempPath).toMatch(/\.poracode-download-[0-9a-f-]+\.tmp$/u);
    child.emitEvent({ kind: "progress", bytesReceived: 256, bytesTotal: 512 });
    child.emitEvent({ kind: "verify-start" });
    child.emitEvent({ kind: "progress", bytesReceived: 512, bytesTotal: 512 });
    child.emitEvent({ kind: "done", bytesReceived: 512, sha256 });
    child.finish(0);
  });
  const progress: Array<{ bytesReceived: number; bytesTotal: number }> = [];
  const verifyStart = vi.fn<() => void>();

  await downloadToFile("https://example.invalid/archive", path, {
    maxBytes: 1024,
    sha256,
    onProgress: (event) => progress.push(event),
    onVerifyStart: verifyStart,
  });

  expect(progress).toEqual([
    { bytesReceived: 256, bytesTotal: 512 },
    { bytesReceived: 512, bytesTotal: 512 },
  ]);
  expect(verifyStart).toHaveBeenCalledOnce();
  expect(childOf().closed).toBe(true);
  expect(existsSync(path)).toBe(false);
  expect(spawnMock).toHaveBeenCalledOnce();
});

it("keeps HTTP status errors generic and excludes URL query credentials", async () => {
  const { path } = fixture();
  const childOf = installFixtureChild((child) => {
    child.emitEvent({ kind: "error", code: "http-error", status: 404 });
    child.finish(0);
  });
  const url = "https://example.invalid/archive?token=secret";

  await expect(downloadToFile(url, path)).rejects.toThrow("HTTP 404 fetching runtime download.");
  expect(childOf().closed).toBe(true);
});

it("kills and joins the Rust helper on abort, then removes its temporary sibling", async () => {
  const controller = new AbortController();
  const { path } = fixture();
  let requestPath = "";
  let markRequest!: () => void;
  const requested = new Promise<void>((resolve) => {
    markRequest = resolve;
  });
  const childOf = installFixtureChild((child, request) => {
    requestPath = request.tempPath as string;
    writeFileSync(requestPath, "partial download");
    markRequest();
  });
  const pending = downloadToFile("https://example.invalid/archive", path, {
    signal: controller.signal,
  });
  await requested;
  controller.abort();

  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(childOf().killed).toBe(true);
  expect(childOf().closed).toBe(true);
  expect(existsSync(requestPath)).toBe(false);
});

it("rejects unsafe bounds before starting the helper", async () => {
  const { path } = fixture();
  await expect(
    downloadToFile("https://example.invalid/archive", path, { maxBytes: 0 }),
  ).rejects.toThrow("maxBytes must be an integer");
  expect(spawnMock).not.toHaveBeenCalled();
});

it("rejects a native SHA mismatch before publishing the destination", async () => {
  const { path } = fixture();
  const actualSha256 = "b".repeat(64);
  const childOf = installFixtureChild((child, request) => {
    expect(request.sha256).toBe("a".repeat(64));
    child.emitEvent({ kind: "verify-start" });
    child.emitEvent({ kind: "error", code: "sha256-mismatch", actualSha256 });
    child.finish(0);
  });
  await expect(
    downloadToFile("https://example.invalid/archive", path, { sha256: "a".repeat(64) }),
  ).rejects.toMatchObject({ code: "sha256-mismatch" });
  expect(childOf().closed).toBe(true);
  expect(existsSync(path)).toBe(false);
});

it("accepts nullable error metadata emitted by Rust and preserves checksum failures", async () => {
  const { path } = fixture();
  installFixtureChild((child) => {
    child.emitEvent({
      kind: "error",
      code: "sha256-mismatch",
      actualSha256: "f".repeat(64),
      status: null,
    });
    child.finish(0);
  });
  await expect(
    downloadToFile("https://example.invalid/file", path, { sha256: "b".repeat(64) }),
  ).rejects.toMatchObject({ code: "sha256-mismatch" });
});
it("rejects a malformed last line after close without waiting for a second close", async () => {
  const { path } = fixture();
  installFixtureChild((child) => {
    child.stdout.write("{");
    child.finish(0);
  });
  await expect(downloadToFile("https://example.invalid/file", path)).rejects.toThrow(
    "Invalid native runtime download response",
  );
});
