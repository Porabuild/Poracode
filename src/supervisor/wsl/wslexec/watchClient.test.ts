import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WslWatchClient } from "./watchClient";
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
  child.stdin.on("end", () => {
    child.exitCode = 0;
    queueMicrotask(() => {
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      child.stdin.destroy();
      child.stdout.destroy();
    });
  });
  child.kill = (signal = "SIGTERM") => {
    child.killed = true;
    child.signalCode = typeof signal === "string" ? signal : "SIGTERM";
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
        JSON.stringify({ helper: "poracode-wslexec", protocolVersion: 1, mode: "watch" }),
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
    `wsl-watch-test-${process.pid}-${Math.random().toString(36).slice(2)}`,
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
    reconnectDelaysMs?: readonly number[];
    deploy?: () => Promise<{ home: string; linuxBaseDir: string } | null>;
  } = {},
) {
  return new WslWatchClient({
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
    helloTimeoutMs: 100,
    disposeTimeoutMs: 20,
    reconnectDelaysMs: options.reconnectDelaysMs ?? [0, 0, 1],
  });
}

describe("WslWatchClient", () => {
  it("reports startup failure from the native watch helper", async () => {
    const client = new WslWatchClient({
      helpersDir: helpersRoot,
      probeArch: async () => null,
      deploy: async () => ({ home: "/home/test", linuxBaseDir: "/home/test/.poracode" }),
      spawn: (spawnOptions) => {
        const fake = makeFakeChild(spawnOptions);
        children.push(fake);
        return fake.child;
      },
    });
    await expect(
      client.subscribe("Ubuntu", "startup-failure", { projectRoot: "/repo", paths: [] }, vi.fn()),
    ).rejects.toThrow(/WSL helper is unavailable/);
    expect(children).toHaveLength(0);
    await client.dispose();
  });

  it("subscribes with the existing body and dispatches asynchronous watch events", async () => {
    const client = clientFor();
    const onEvent = vi.fn<(event: unknown) => void>();
    const subscriptionId = "watch-1";
    const subscribe = client.subscribe(
      "Ubuntu",
      subscriptionId,
      { projectRoot: "/home/u/project", paths: [{ path: "/home/u/project", scope: "git" }] },
      onEvent,
    );
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    const request = children[0]!.requests[0]!;
    expect(request).toMatchObject({
      op: "/v1/watch/subscribe",
      body: {
        projectRoot: "/home/u/project",
        subscriptionId,
        paths: [{ path: "/home/u/project", scope: "git" }],
        ignore: [],
      },
    });
    children[0]!.respond({
      type: "watch",
      subscriptionId,
      scope: "git",
      paths: [".git/HEAD"],
    });
    expect(onEvent).toHaveBeenCalledWith({
      subscriptionId,
      scope: "git",
      paths: [".git/HEAD"],
    });
    children[0]!.respond({ id: request.id, ok: true, data: { ok: true } });
    await subscribe;
    const unsubscription = client.unsubscribe("Ubuntu", subscriptionId);
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(2));
    const unsubscribe = children[0]!.requests[1]!;
    expect(unsubscribe).toMatchObject({
      op: "/v1/watch/unsubscribe",
      body: { subscriptionId },
    });
    children[0]!.respond({ id: unsubscribe.id, ok: true, data: { ok: true } });
    await unsubscription;
    await client.dispose();
  });

  it("does not send duplicate subscribe requests for an existing id", async () => {
    const client = clientFor();
    const body = { projectRoot: "/repo", paths: [], ignore: [] };
    const first = client.subscribe("Ubuntu", "same-id", body, vi.fn());
    const second = client.subscribe("Ubuntu", "same-id", body, vi.fn());
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    const request = children[0]!.requests[0]!;
    children[0]!.respond({ id: request.id, ok: true, data: { ok: true } });
    await Promise.all([first, second]);
    expect(children[0]!.requests).toHaveLength(1);
    await client.dispose();
  });

  it("restores active subscriptions after helper restart", async () => {
    const client = clientFor({ reconnectDelaysMs: [0] });
    const onEvent = vi.fn<(event: unknown) => void>();
    const subscriptionId = "persistent-watch";
    const body = { projectRoot: "/repo", paths: [{ path: "/repo", scope: "worktree" as const }] };
    const subscription = client.subscribe("Ubuntu", subscriptionId, body, onEvent);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    const initial = children[0]!.requests[0]!;
    children[0]!.respond({ id: initial.id, ok: true, data: { ok: true } });
    await subscription;
    children[0]!.die();

    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[1]!.hello();
    await vi.waitFor(() => expect(children[1]!.requests).toHaveLength(1));
    const restored = children[1]!.requests[0]!;
    expect(restored).toMatchObject({
      op: "/v1/watch/subscribe",
      body: { ...body, subscriptionId },
    });
    children[1]!.respond({
      type: "watch",
      subscriptionId,
      scope: "worktree",
      paths: ["src/a.ts"],
    });
    expect(onEvent).toHaveBeenCalledWith({
      subscriptionId,
      scope: "worktree",
      paths: ["src/a.ts"],
    });
    children[1]!.respond({ id: restored.id, ok: true, data: { ok: true } });
    await vi.waitFor(() => expect(children[1]!.requests).toHaveLength(1));
    const unsubscription = client.unsubscribe("Ubuntu", subscriptionId);
    await vi.waitFor(() => expect(children[1]!.requests).toHaveLength(2));
    const unsubscribe = children[1]!.requests[1]!;
    children[1]!.respond({ id: unsubscribe.id, ok: true, data: { ok: true } });
    await unsubscription;
    await client.dispose();
  });

  it("retires a helper when restoring a subscription fails and retries the subscription", async () => {
    const client = clientFor({ reconnectDelaysMs: [0] });
    const onEvent = vi.fn<(event: unknown) => void>();
    const subscription = client.subscribe(
      "Ubuntu",
      "retry-watch",
      { projectRoot: "/repo", paths: [] },
      onEvent,
    );
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    children[0]!.respond({ id: children[0]!.requests[0]!.id, ok: true, data: {} });
    await subscription;
    children[0]!.die();

    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[1]!.hello();
    await vi.waitFor(() => expect(children[1]!.requests).toHaveLength(1));
    children[1]!.respond({
      id: children[1]!.requests[0]!.id,
      ok: false,
      code: "EIO",
      message: "temporary subscription failure",
    });

    await vi.waitFor(() => expect(children).toHaveLength(3));
    children[2]!.hello();
    await vi.waitFor(() => expect(children[2]!.requests).toHaveLength(1));
    const replay = children[2]!.requests[0]!;
    children[2]!.respond({ id: replay.id, ok: true, data: {} });
    children[2]!.respond({
      type: "watch",
      subscriptionId: "retry-watch",
      scope: "git",
      paths: [".git/HEAD"],
    });
    expect(onEvent).toHaveBeenCalledWith({
      subscriptionId: "retry-watch",
      scope: "git",
      paths: [".git/HEAD"],
    });
    const unsubscribe = client.unsubscribe("Ubuntu", "retry-watch");
    await vi.waitFor(() => expect(children[2]!.requests).toHaveLength(2));
    children[2]!.respond({ id: children[2]!.requests[1]!.id, ok: true, data: {} });
    await unsubscribe;
    await client.dispose();
  });

  it("does not spawn a helper when disposal races with delayed staging", async () => {
    let finishDeploy!: (value: { home: string; linuxBaseDir: string }) => void;
    const deployed = new Promise<{ home: string; linuxBaseDir: string }>((resolve) => {
      finishDeploy = resolve;
    });
    const client = clientFor({ deploy: () => deployed });
    const subscription = client.subscribe(
      "Ubuntu",
      "staged-watch",
      { projectRoot: "/repo", paths: [] },
      vi.fn(),
    );
    await vi.waitFor(() => expect(finishDeploy).toBeTypeOf("function"));
    const disposal = client.dispose();
    finishDeploy({ home: "/home/test", linuxBaseDir: "/home/test/.poracode" });
    await expect(subscription).rejects.toThrow("disposed");
    await disposal;
    expect(children).toHaveLength(0);
  });

  it("sends unwatch before disposing the helper", async () => {
    const client = clientFor();
    const subscription = client.subscribe(
      "Ubuntu",
      "dispose-watch",
      { projectRoot: "/repo", paths: [] },
      vi.fn(),
    );
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.hello();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(1));
    const subscribe = children[0]!.requests[0]!;
    children[0]!.respond({ id: subscribe.id, ok: true, data: { ok: true } });
    await subscription;
    const disposed = client.dispose();
    await vi.waitFor(() => expect(children[0]!.requests).toHaveLength(2));
    const unsubscribe = children[0]!.requests[1]!;
    expect(unsubscribe).toMatchObject({ op: "/v1/watch/unsubscribe" });
    children[0]!.respond({ id: unsubscribe.id, ok: true, data: { ok: true } });
    await disposed;
    expect(children[0]!.child.exitCode).toBe(0);
  });
});
