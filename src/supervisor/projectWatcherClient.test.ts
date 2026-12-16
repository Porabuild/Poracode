import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_HELPER_PROTOCOL_VERSION } from "./git/gitNativeHelperProtocol";
import { ProjectWatcherClient } from "./projectWatcherClient";
import type { ProjectWatchCommand, ProjectWatchScope } from "./projectWatcherProtocol";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<(...args: unknown[]) => unknown>(),
}));

vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("./git/gitNativeHelperClient", () => ({
  nativeGitHelperBinaryPath: () => undefined,
  nativeGitHelperTargetId: () => undefined,
}));

function childHarness() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn<() => boolean>(() => {
      queueMicrotask(() => child.emit("close", 0));
      return true;
    }),
    unref: vi.fn<() => void>(),
  });
  const writes: ProjectWatchCommand[] = [];
  child.stdin.on("data", (data: Buffer) => {
    writes.push(JSON.parse(data.toString()) as ProjectWatchCommand);
  });
  return {
    child,
    writes,
    reply(value: object) {
      child.stdout.write(
        `${JSON.stringify({ protocolVersion: GIT_HELPER_PROTOCOL_VERSION, ...value })}\n`,
      );
    },
  };
}

type Harness = ReturnType<typeof childHarness>;

function spawnQueue(...harnesses: Harness[]): void {
  for (const harness of harnesses) mocks.spawn.mockReturnValueOnce(harness.child);
}

const clients: ProjectWatcherClient[] = [];
function client(native = true) {
  const instance = new ProjectWatcherClient({
    nativeBinaryPath: native ? "/helper" : false,
  });
  clients.push(instance);
  return instance;
}

beforeEach(() => {
  mocks.spawn.mockReset();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((entry) => entry.dispose()));
  vi.useRealTimers();
});

describe("ProjectWatcherClient", () => {
  it("accepts ignore-only hints while preserving notifications without hints", async () => {
    const harness = childHarness();
    mocks.spawn.mockReturnValue(harness.child);
    const changed = vi.fn<(scope: ProjectWatchScope, gitChanged?: boolean) => void>();
    const subscription = client().watch("/repo", changed);
    harness.reply({ kind: "ready", id: 0 });
    harness.reply({ kind: "ready", id: 1 });
    await subscription.ready;
    harness.reply({ kind: "changed", id: 1, scope: "worktree", gitChanged: false });
    harness.reply({ kind: "changed", id: 1, scope: "worktree" });
    harness.reply({ kind: "changed", id: 1, scope: "git" });
    expect(changed.mock.calls).toEqual([["worktree", false], ["worktree"], ["git"]]);
  });

  it.each([false, true])(
    "recovers after a stable replacement with clean close %s",
    async (cleanClose) => {
      vi.useFakeTimers();
      const first = childHarness();
      const replacement = childHarness();
      const third = childHarness();
      const fourth = childHarness();
      spawnQueue(first, replacement, third, fourth);
      const instance = client();
      const changed = vi.fn<(scope: ProjectWatchScope) => void>();
      const failed = vi.fn<(error: Error) => void>();
      const subscription = instance.watch("/repo", changed, failed);
      first.reply({ kind: "ready", id: 0 });
      first.reply({ kind: "ready", id: 1 });
      await subscription.ready;
      first.child.emit("close", 1);
      replacement.reply({ kind: "ready", id: 0 });
      replacement.reply({ kind: "ready", id: 1 });
      await vi.advanceTimersByTimeAsync(30_000);
      let nextId = 1;
      let failing = replacement;
      if (cleanClose) {
        subscription.unsubscribe();
        await Promise.resolve();
        const next = instance.watch("/next", changed, failed);
        nextId = 2;
        failing = third;
        failing.reply({ kind: "ready", id: 0 });
        failing.reply({ kind: "ready", id: nextId });
        await next.ready;
      }
      failing.child.emit("close", 1);
      const recovered = cleanClose ? fourth : third;
      expect(mocks.spawn).toHaveBeenCalledTimes(cleanClose ? 4 : 3);
      recovered.reply({ kind: "ready", id: 0 });
      recovered.reply({ kind: "ready", id: nextId });
      changed.mockClear();
      recovered.reply({ kind: "changed", id: nextId, scope: "git" });
      expect(changed).toHaveBeenCalledExactlyOnceWith("git");
      expect(failed).not.toHaveBeenCalled();
    },
  );

  it("stops a native crash loop even when each replacement acknowledges the watch", async () => {
    const first = childHarness();
    const replacement = childHarness();
    spawnQueue(first, replacement);
    const instance = client();
    const failed = vi.fn<(error: Error) => void>();
    const subscription = instance.watch("/repo", () => {}, failed);
    first.reply({ kind: "ready", id: 0 });
    first.reply({ kind: "ready", id: 1 });
    await subscription.ready;
    first.child.emit("close", 1);
    replacement.reply({ kind: "ready", id: 0 });
    replacement.reply({ kind: "ready", id: 1 });
    replacement.child.emit("close", 1);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error("Project watcher exited (1)"));
  });

  it("isolates repeated subscription failures from healthy native watches", async () => {
    const native = childHarness();
    mocks.spawn.mockReturnValue(native.child);
    const instance = client();
    const failed = vi.fn<(error: Error) => void>();
    const healthyChanged = vi.fn<(scope: ProjectWatchScope) => void>();
    const a = instance.watch("/a", () => {}, failed);
    const b = instance.watch("/b", () => {}, failed);
    const healthy = instance.watch("/healthy", healthyChanged);
    native.reply({ kind: "ready", id: 0 });
    for (const id of [1, 2, 3]) native.reply({ kind: "ready", id });
    await Promise.all([a.ready, b.ready, healthy.ready]);
    for (const id of [1, 2]) {
      native.reply({ kind: "error", id, error: "root removed" });
      expect(native.writes.at(-1)).toMatchObject({ kind: "watch", id });
      native.reply({ kind: "error", id, error: "root absent on retry" });
    }
    native.reply({ kind: "changed", id: 3, scope: "worktree" });
    expect(healthyChanged).toHaveBeenCalledExactlyOnceWith("worktree");
    expect(failed).toHaveBeenCalledTimes(2);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(native.child.kill).not.toHaveBeenCalled();
  });

  it("rejects a missing native root without downgrading healthy subscriptions", async () => {
    const native = childHarness();
    mocks.spawn.mockReturnValue(native.child);
    const instance = client();
    const changed = vi.fn<(scope: ProjectWatchScope) => void>();
    const healthy = instance.watch("/healthy", changed);
    const missing = instance.watch("/missing", () => {});
    const rejected = missing.ready.catch((error: unknown) => error);
    native.reply({ kind: "ready", id: 0 });
    native.reply({ kind: "ready", id: 1 });
    native.reply({ kind: "error", id: 2, error: "missing root" });
    await expect(rejected).resolves.toEqual(new Error("missing root"));
    await healthy.ready;
    native.reply({ kind: "changed", id: 1, scope: "git" });
    expect(changed).toHaveBeenCalledExactlyOnceWith("git");
    expect(native.child.kill).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("shares one native watch process and only delivers acknowledged scoped notifications", async () => {
    const native = childHarness();
    mocks.spawn.mockReturnValue(native.child);
    const instance = client();
    const onA = vi.fn<(scope: ProjectWatchScope) => void>(),
      onB = vi.fn<(scope: ProjectWatchScope) => void>();
    const a = instance.watch("/a", onA),
      b = instance.watch("/b", onB);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.spawn.mock.calls[0]?.[1]).toEqual(["--watch-v3"]);
    expect(native.writes).toEqual([]);
    native.reply({ kind: "ready", id: 0 });
    expect(native.writes.map((entry) => entry.kind)).toEqual(["watch", "watch"]);
    native.reply({ kind: "changed", id: 1, scope: "worktree" });
    expect(onA).not.toHaveBeenCalled();
    native.reply({ kind: "ready", id: 1 });
    native.reply({ kind: "ready", id: 2 });
    await Promise.all([a.ready, b.ready]);
    native.reply({ kind: "changed", id: 2, scope: "git" });
    expect(onA).not.toHaveBeenCalled();
    expect(onB).toHaveBeenCalledExactlyOnceWith("git");
    a.unsubscribe();
    expect(native.writes.at(-1)).toMatchObject({ kind: "unwatch", id: 1 });
    native.reply({ kind: "changed", id: 1, scope: "worktree" });
    expect(onA).not.toHaveBeenCalled();
  });

  it("uses fresh IDs for replacement and ignores old notifications before and after ACK", async () => {
    const native = childHarness();
    mocks.spawn.mockReturnValue(native.child);
    const instance = client();
    const oldChanged = vi.fn<(scope: ProjectWatchScope) => void>(),
      nextChanged = vi.fn<(scope: ProjectWatchScope) => void>();
    const old = instance.watch("/old", oldChanged);
    old.unsubscribe();
    const replacement = instance.watch("/new", nextChanged);
    native.reply({ kind: "ready", id: 0 });
    expect(native.writes).toEqual([
      { protocolVersion: GIT_HELPER_PROTOCOL_VERSION, id: 2, kind: "watch", rootPath: "/new" },
    ]);
    native.reply({ kind: "ready", id: 1 });
    native.reply({ kind: "changed", id: 1, scope: "git" });
    native.reply({ kind: "ready", id: 2 });
    await replacement.ready;
    native.reply({ kind: "changed", id: 1, scope: "worktree" });
    native.reply({ kind: "changed", id: 2, scope: "worktree" });
    expect(oldChanged).not.toHaveBeenCalled();
    expect(nextChanged).toHaveBeenCalledExactlyOnceWith("worktree");
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("rejects the previous v3 helper protocol and recovers on a replacement helper", async () => {
    const stale = childHarness();
    const current = childHarness();
    spawnQueue(stale, current);
    const instance = client();
    const changed = vi.fn<(scope: ProjectWatchScope) => void>();
    const subscription = instance.watch("/repo", changed);
    stale.reply({ protocolVersion: 3, kind: "ready", id: 0 });
    expect(stale.child.kill).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    current.reply({ kind: "ready", id: 0 });
    expect(current.writes).toEqual([
      {
        protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
        kind: "watch",
        id: 1,
        rootPath: "/repo",
      },
    ]);
    current.reply({ kind: "ready", id: 1 });
    await subscription.ready;
    current.reply({ kind: "changed", id: 1, scope: "worktree" });
    expect(changed).toHaveBeenCalledExactlyOnceWith("worktree");
    stale.reply({ kind: "changed", id: 1, scope: "git" });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("recovers when a v2 executable refuses the new watch mode", async () => {
    const stale = childHarness();
    const current = childHarness();
    spawnQueue(stale, current);
    const instance = client();
    const subscription = instance.watch("/repo", vi.fn<(scope: ProjectWatchScope) => void>());
    stale.child.emit("close", 2);
    current.reply({ kind: "ready", id: 0 });
    current.reply({ kind: "ready", id: 1 });
    await subscription.ready;
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it("recovers every live scope after native failure and discards retired ones", async () => {
    const native = childHarness();
    const replacement = childHarness();
    spawnQueue(native, replacement);
    const instance = client();
    const onA = vi.fn<(scope: ProjectWatchScope) => void>(),
      onB = vi.fn<(scope: ProjectWatchScope) => void>();
    const a = instance.watch("/a", onA),
      b = instance.watch("/b", onB);
    native.reply({ kind: "ready", id: 0 });
    native.reply({ kind: "ready", id: 1 });
    native.reply({ kind: "ready", id: 2 });
    await Promise.all([a.ready, b.ready]);
    b.unsubscribe();
    native.child.emit("close", 1);
    replacement.reply({ kind: "ready", id: 0 });
    expect(replacement.writes).toHaveLength(1);
    expect(replacement.writes[0]).toMatchObject({ kind: "watch", id: 1, rootPath: "/a" });
    replacement.reply({ kind: "ready", id: 1 });
    expect(onA.mock.calls).toEqual([["git"], ["worktree"]]);
    expect(onB).not.toHaveBeenCalled();
    await instance.dispose();
    expect(replacement.child.kill).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it("times out native startup once and does not leave a helper behind", async () => {
    vi.useFakeTimers();
    const stale = childHarness();
    const current = childHarness();
    spawnQueue(stale, current);
    const instance = client();
    const subscription = instance.watch("/repo", vi.fn<(scope: ProjectWatchScope) => void>());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stale.child.kill).toHaveBeenCalledOnce();
    current.reply({ kind: "ready", id: 0 });
    current.reply({ kind: "ready", id: 1 });
    await subscription.ready;
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it("reports a clean unavailable state when no native binary exists", async () => {
    const instance = client(false);
    const failed = vi.fn<(error: Error) => void>();
    const subscription = instance.watch(
      "/repo",
      vi.fn<(scope: ProjectWatchScope) => void>(),
      failed,
    );
    await expect(subscription.ready).rejects.toThrow(/unavailable: poracode-git-helper/);
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      new Error("Project watcher unavailable: poracode-git-helper --watch-v3 binary not found"),
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("tears down startup without allowing late readiness to recreate subscriptions", async () => {
    const native = childHarness();
    mocks.spawn.mockReturnValue(native.child);
    const instance = client();
    const subscription = instance.watch("/repo", vi.fn<(scope: ProjectWatchScope) => void>());
    await instance.dispose();
    await subscription.ready;
    native.reply({ kind: "ready", id: 0 });
    expect(native.writes).toEqual([]);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });
});
