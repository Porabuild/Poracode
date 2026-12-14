import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WslCommandClient } from "./commandClient";
import type { WslLineChildOpts } from "../wslChild";

interface FakeChild extends ChildProcess {
  stdin: PassThrough;
  stdout: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
}

function makeFakeChild(options: WslLineChildOpts) {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  const requests: Array<Record<string, unknown>> = [];
  let pending = "";
  child.stdin.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const frame = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (frame) requests.push(JSON.parse(frame) as Record<string, unknown>);
      newline = pending.indexOf("\n");
    }
  });
  child.kill = (signal = "SIGTERM") => {
    child.killed = true;
    child.signalCode = typeof signal === "string" ? signal : "SIGTERM";
    child.exitCode = null;
    queueMicrotask(() => {
      child.emit("exit", null, child.signalCode);
      child.emit("close", null, child.signalCode);
      child.stdin.destroy();
      child.stdout.destroy();
    });
    return true;
  };
  return {
    child,
    requests,
    hello() {
      options.onLine(
        JSON.stringify({ helper: "poracode-wslexec", protocolVersion: 1, mode: "commands" }),
      );
    },
    respond(message: Record<string, unknown>) {
      options.onLine(JSON.stringify(message));
    },
    die() {
      child.exitCode = 1;
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
      child.stdin.destroy();
      child.stdout.destroy();
    },
  };
}

let helpersRoot: string;
let children: ReturnType<typeof makeFakeChild>[];

beforeEach(() => {
  helpersRoot = join(
    tmpdir(),
    `wsl-command-test-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(join(helpersRoot, "wslexec", "linux-x64"), { recursive: true });
  writeFileSync(join(helpersRoot, "wslexec", "linux-x64", "poracode-wslexec"), "fixture");
  children = [];
});

afterEach(() => {
  for (const fake of children) {
    if (fake.child.exitCode === null && fake.child.signalCode === null) fake.die();
  }
  rmSync(helpersRoot, { recursive: true, force: true });
});

function clientFor(
  options: {
    helloTimeoutMs?: number;
    disposeTimeoutMs?: number;
    deploy?: () => Promise<{ home: string; linuxBaseDir: string } | null>;
  } = {},
) {
  return new WslCommandClient({
    helpersDir: helpersRoot,
    probeArch: async () => "x64",
    deploy:
      options.deploy ??
      (async () => ({ home: "/home/test", linuxBaseDir: "/home/test/.poracode" })),
    spawn: (spawnOptions) => {
      const fake = makeFakeChild(spawnOptions);
      children.push(fake);
      return fake.child;
    },
    helloTimeoutMs: options.helloTimeoutMs ?? 100,
    disposeTimeoutMs: options.disposeTimeoutMs ?? 20,
  });
}

describe("WslCommandClient", () => {
  it("allows the larger request frame only for the bounded forge helper invocation", async () => {
    const client = clientFor();
    const pending = client.request(
      "Ubuntu",
      "/v1/process/exec",
      {
        command: "/home/test/.poracode/forge-http/poracode-forge-http",
        args: ["--forge-http-stdio"],
        maxInputBytes: 8 * 1024 * 1024,
        maxOutputBytes: 68 * 1024 * 1024,
        input: "x".repeat(3 * 1024 * 1024),
      },
      1_000,
    );
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    const request = children[0]!.requests[0]!;
    expect(request).toMatchObject({
      op: "/v1/process/exec",
      body: {
        command: "/home/test/.poracode/forge-http/poracode-forge-http",
        maxInputBytes: 8 * 1024 * 1024,
        maxOutputBytes: 68 * 1024 * 1024,
      },
    });
    children[0]!.respond({ id: request.id, ok: true, data: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });

    const oversizedInput = client.request(
      "Ubuntu",
      "/v1/process/exec",
      {
        command: "/home/test/.poracode/forge-http/poracode-forge-http",
        args: ["--forge-http-stdio"],
        maxInputBytes: 8 * 1024 * 1024,
        maxOutputBytes: 68 * 1024 * 1024,
        input: "x".repeat(8 * 1024 * 1024 + 1),
      },
      1_000,
    );
    await expect(oversizedInput).rejects.toThrow("request exceeds the frame limit");

    for (const body of [
      {
        command: "git",
        args: ["status"],
        input: "x".repeat(3 * 1024 * 1024),
      },
      {
        command: "/home/test/.poracode/forge-http/renamed-helper",
        args: ["--forge-http-stdio"],
        maxInputBytes: 8 * 1024 * 1024,
        maxOutputBytes: 68 * 1024 * 1024,
        input: "x".repeat(3 * 1024 * 1024),
      },
      {
        command: "/home/test/.poracode/forge-http/poracode-forge-http",
        args: ["--unexpected-mode"],
        maxInputBytes: 8 * 1024 * 1024,
        maxOutputBytes: 68 * 1024 * 1024,
        input: "x".repeat(3 * 1024 * 1024),
      },
    ]) {
      await expect(client.request("Ubuntu", "/v1/process/exec", body, 1_000)).rejects.toThrow(
        "request exceeds the frame limit",
      );
    }
    await client.dispose();
  });

  it("starts one helper per distro and correlates typed responses by string id", async () => {
    const client = clientFor();
    const first = client.request<{ result: number }>(
      "Ubuntu",
      "/v1/git/exec",
      { command: "status" },
      1_000,
    );
    const second = client.request<{ result: number }>(
      "Ubuntu",
      "/v1/git/batch",
      { calls: [1, 2] },
      1_000,
    );
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(2));
    const firstRequest = children[0]!.requests[0]!;
    const secondRequest = children[0]!.requests[1]!;
    expect(firstRequest).toMatchObject({ op: "/v1/git/exec", body: { command: "status" } });
    expect(typeof firstRequest.id).toBe("string");
    children[0]!.respond({ id: secondRequest.id, ok: true, data: { result: 2 } });
    children[0]!.respond({ id: firstRequest.id, ok: true, data: { result: 1 } });
    await expect(first).resolves.toEqual({ result: 1 });
    await expect(second).resolves.toEqual({ result: 2 });
    await client.dispose();
  });

  it("does not retry an operation after timeout and reuses a helper only on a later call", async () => {
    const client = clientFor({ disposeTimeoutMs: 10 });
    const pending = client.request("Ubuntu", "/v1/process/exec", { command: "write" }, 15);
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    await expect(pending).rejects.toMatchObject({ code: "ETIMEOUT" });
    await vi.waitFor(() => expect(children[0]!.child.killed).toBe(true));
    expect(children[0]!.requests).toHaveLength(1);

    const next = client.request("Ubuntu", "/v1/process/exec", { command: "new" }, 1_000);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[1]!.hello();
    await vi.waitFor(() => expect(children[1]!.requests).toHaveLength(1));
    const request = children[1]!.requests[0]!;
    children[1]!.respond({ id: request.id, ok: true, data: "done" });
    await expect(next).resolves.toBe("done");
    await client.dispose();
  });

  it("surfaces per-request overflow without evicting the helper", async () => {
    const client = clientFor();
    const pending = client.request("Ubuntu", "/v1/git/exec", {}, 1_000);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    children[0]!.respond({
      id: children[0]!.requests[0]!.id,
      ok: false,
      code: "EOVERFLOW",
      message: "serialized command reply exceeds the limit",
    });
    await expect(pending).rejects.toMatchObject({ code: "EOVERFLOW" });
    const next = client.request("Ubuntu", "/v1/git/exec", {}, 1_000);
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(2));
    children[0]!.respond({
      id: children[0]!.requests[1]!.id,
      ok: true,
      data: "still available",
    });
    await expect(next).resolves.toBe("still available");
    expect(children).toHaveLength(1);
    await client.dispose();
  });

  it("pins a helper protocol mismatch and refuses another spawn for that distro", async () => {
    const client = clientFor();
    const first = client.request("Ubuntu", "/v1/git/exec", {}, 1_000);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.respond({ helper: "poracode-wslexec", protocolVersion: 2, mode: "commands" });
    await expect(first).rejects.toThrow("protocol mismatch");
    await expect(client.request("Ubuntu", "/v1/git/exec", {}, 1_000)).rejects.toThrow(
      "protocol is unsupported",
    );
    expect(children).toHaveLength(1);
    await client.dispose();
  });

  it("fails pending work and waits for helper shutdown on dispose", async () => {
    const client = clientFor({ disposeTimeoutMs: 10 });
    const pending = client.request("Ubuntu", "/v1/git/exec", {}, 1_000);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    const disposal = client.dispose();
    await expect(pending).rejects.toThrow("disposed");
    await disposal;
    expect(children[0]!.child.killed).toBe(true);
    await expect(client.request("Ubuntu", "/v1/git/exec", {}, 1_000)).rejects.toThrow("disposed");
  });

  it("does not spawn a helper when disposal races with delayed staging", async () => {
    let finishDeploy!: (value: { home: string; linuxBaseDir: string }) => void;
    const deployed = new Promise<{ home: string; linuxBaseDir: string }>((resolve) => {
      finishDeploy = resolve;
    });
    const client = clientFor({ deploy: () => deployed });
    const request = client.request("Ubuntu", "/v1/git/exec", {}, 1_000);
    await vi.waitFor(() => expect(finishDeploy).toBeTypeOf("function"));
    const disposal = client.dispose();
    finishDeploy({ home: "/home/test", linuxBaseDir: "/home/test/.poracode" });
    await expect(request).rejects.toThrow("disposed");
    await disposal;
    expect(children).toHaveLength(0);
  });
});
