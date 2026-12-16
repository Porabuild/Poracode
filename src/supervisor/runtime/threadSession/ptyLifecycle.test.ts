import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { EXECD_SERVICE_PROTOCOL_VERSION } from "@/shared/contracts/execd";
import { ExecdExecutorService } from "../../pty/execdExecutorService";
import { EXECD_PTY_RETIREMENT_TIMEOUT_MS, ExecdWindowsPty } from "../../pty/execdWindowsPty";
import type { IPty } from "../../pty/managedPty";
import type { SessionRuntime, ShellSessionRuntime } from "../sessionTypes";
import { registerManagedPty } from "../../pty/managedPty";
import { MANAGED_PTY_CLOSE_TIMEOUT_MS, PtyLifecycle } from "./ptyLifecycle";

function runtimeWithResize(resize: IPty["resize"]): SessionRuntime {
  return {
    pty: { resize } as IPty,
    ptyExited: false,
  } as SessionRuntime;
}

describe("PtyLifecycle.resize", () => {
  it.each(["Cannot resize a pty that has already exited", "ioctl(2) failed, ENOTTY"])(
    "treats the the PTY bridge exit race as an expected outcome: %s",
    (message) => {
      const lifecycle = new PtyLifecycle();
      const session = runtimeWithResize(() => {
        throw new Error(message);
      });

      expect(() => lifecycle.resize(session, 120, 40)).not.toThrow();
      expect(session.ptyExited).toBe(true);
    },
  );

  it("does not call native resize after lifecycle teardown", () => {
    const resize = vi.fn<IPty["resize"]>();
    const lifecycle = new PtyLifecycle();
    const session = runtimeWithResize(resize);
    session.ignoreExit = true;

    lifecycle.resize(session, 120, 40);

    expect(resize).not.toHaveBeenCalled();
  });

  it("propagates unrelated native resize failures", () => {
    const lifecycle = new PtyLifecycle();
    const session = runtimeWithResize(() => {
      throw new Error("native resize invariant failed");
    });

    expect(() => lifecycle.resize(session, 120, 40)).toThrow("native resize invariant failed");
    expect(session.ptyExited).toBe(false);
  });
});

describe("PtyLifecycle shutdown", () => {
  it("keeps managed custody after a resize exit race and a stale exited flag", async () => {
    const lifecycle = new PtyLifecycle();
    const session = runtimeWithResize(() => {
      throw new Error("Cannot resize a pty that has already exited");
    });
    const joined = Promise.withResolvers<void>();
    const owner = {
      closed: joined.promise,
      exitConfirmed: false,
      close: vi.fn<() => Promise<void>>(async () => {}),
    };
    registerManagedPty(session.pty!, owner);
    lifecycle.track(session);
    lifecycle.resize(session, 120, 40);
    expect(session.ptyExited).toBe(false);
    session.ptyExited = true;
    let settled = false;
    const waiting = lifecycle.waitForExit(session).then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    owner.exitConfirmed = true;
    joined.resolve();
    await expect(waiting).resolves.toBe(true);
  });

  it("closes the managed owner for thread and shell sessions without a PID kill", async () => {
    const lifecycle = new PtyLifecycle();
    const session = runtimeWithResize(() => {});
    const nativeKill = vi.fn<IPty["kill"]>();
    session.pty!.kill = nativeKill;
    const close = vi.fn<() => Promise<void>>(async () => {});
    registerManagedPty(session.pty!, {
      closed: Promise.resolve(),
      exitConfirmed: true,
      close,
    });
    session.ptyExited = true;
    lifecycle.kill(session);
    lifecycle.killShell(session as unknown as ShellSessionRuntime);
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(2);
    expect(nativeKill).not.toHaveBeenCalled();
  });

  it.each([0, 4321])("routes retirement through the adapter without probing PID %i", (pid) => {
    const osKill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const lifecycle = new PtyLifecycle();
      const kill = vi.fn<IPty["kill"]>();
      const session = { pty: { pid, kill }, ptyExited: false } as unknown as SessionRuntime;
      lifecycle.kill(session);
      lifecycle.killShell(session as unknown as ShellSessionRuntime);
      expect(kill).toHaveBeenCalledTimes(2);
      lifecycle.resolveExit(session);
      lifecycle.kill(session);
      lifecycle.killShell(session as unknown as ShellSessionRuntime);
      expect(kill).toHaveBeenCalledTimes(2);
      expect(osKill).not.toHaveBeenCalled();
    } finally {
      osKill.mockRestore();
    }
  });

  it("retains custody after an adapter error without signalling a recycled PID", async () => {
    const osKill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const lifecycle = new PtyLifecycle();
      const kill = vi.fn<IPty["kill"]>(() => {
        throw new Error("retirement failed");
      });
      const session = { pty: { pid: 4321, kill }, ptyExited: false } as unknown as SessionRuntime;
      lifecycle.track(session);
      lifecycle.kill(session);
      expect(kill).toHaveBeenCalledOnce();
      expect(osKill).not.toHaveBeenCalled();
      expect(session.ptyExited).toBe(false);
      const waiting = lifecycle.waitForAllExits();
      lifecycle.resolveExit(session);
      await expect(waiting).resolves.toBe(true);
    } finally {
      osKill.mockRestore();
    }
  });

  it("joins every tracked PTY until its exit callback resolves", async () => {
    const lifecycle = new PtyLifecycle();
    const first = runtimeWithResize(() => {});
    const second = runtimeWithResize(() => {});
    lifecycle.track(first);
    lifecycle.track(second);

    let settled = false;
    const waiting = lifecycle.waitForAllExits().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    lifecycle.resolveExit(first);
    await Promise.resolve();
    expect(settled).toBe(false);
    lifecycle.resolveExit(second);
    await waiting;
    expect(settled).toBe(true);
  });

  it("reports an unconfirmed PTY instead of treating the deadline as an exit", async () => {
    vi.useFakeTimers();
    try {
      const lifecycle = new PtyLifecycle();
      const session = runtimeWithResize(() => {});
      lifecycle.track(session);

      const waiting = lifecycle.waitForAllExits();
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(waiting).resolves.toBe(false);
      expect(session.ptyExited).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles exit tracking on resolveExit without touching bridge internals", () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const workerTerminate = vi.fn<() => Promise<number>>(async () => 0);
      const session = {
        pty: {
          pid: 7777,
          resize: () => {
            throw new Error("Cannot resize a pty that has already exited");
          },
          _agent: {
            _conoutSocketWorker: {
              _isDisposed: false,
              _worker: { terminate: workerTerminate },
              dispose: vi.fn<() => void>(),
            },
          },
        } as unknown as IPty,
        ptyExited: false,
      } as SessionRuntime;

      const lifecycle = new PtyLifecycle();
      lifecycle.track(session);

      // Resize race marks exit tracking settled; the bridge owns its child
      // process, so no platform worker disposal is needed on either path.
      lifecycle.resize(session, 100, 30);
      expect(session.ptyExited).toBe(true);
      expect(workerTerminate).not.toHaveBeenCalled();

      // Real onExit callback invokes resolveExit and settles tracking.
      lifecycle.resolveExit(session);
      expect(session.ptyExited).toBe(true);
      expect(workerTerminate).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it("allows managed executor PTYs to finish draining past 2s within the 8s execd retirement window", async () => {
    vi.useFakeTimers();
    try {
      expect(MANAGED_PTY_CLOSE_TIMEOUT_MS).toBeGreaterThan(EXECD_PTY_RETIREMENT_TIMEOUT_MS);
      const lifecycle = new PtyLifecycle();
      const session = runtimeWithResize(() => {});
      const closed = Promise.withResolvers<void>();
      const owner = {
        closed: closed.promise,
        exitConfirmed: false,
        close: vi.fn<() => Promise<void>>(async () => undefined),
      };
      registerManagedPty(session.pty!, owner);
      lifecycle.track(session);

      let settled = false;
      const waiting = lifecycle.waitForAllExits().then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(7_000);
      expect(settled).toBe(false);

      owner.exitConfirmed = true;
      closed.resolve();
      await expect(waiting).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a managed PTY as unconfirmed after the bounded managed retirement timeout", async () => {
    vi.useFakeTimers();
    try {
      const lifecycle = new PtyLifecycle();
      const session = runtimeWithResize(() => {});
      const closed = Promise.withResolvers<void>();
      registerManagedPty(session.pty!, {
        closed: closed.promise,
        exitConfirmed: false,
        close: vi.fn<() => Promise<void>>(async () => undefined),
      });
      lifecycle.track(session);

      const waiting = lifecycle.waitForAllExits();
      await vi.advanceTimersByTimeAsync(MANAGED_PTY_CLOSE_TIMEOUT_MS - 1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(waiting).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains retiring ExecdWindowsPty children during ExecdExecutorService.shutdown while rejecting unclosed children", async () => {
    vi.useFakeTimers();
    try {
      const rootId = randomUUID();
      const executionGenerationId = randomUUID();
      const streamGenerationId = randomUUID();
      const authority = { rootId, rootEpoch: 1, authorityInstanceId: randomUUID() };
      const execution = {
        operationId: executionGenerationId,
        operationSeq: 1,
        executionGenerationId,
        leaseId: randomUUID(),
        scopeKey: "thread",
      };
      const service = new ExecdExecutorService(() => undefined);
      const internals = service as unknown as {
        rootId: string;
        authority: typeof authority;
        readyFrame: Record<string, unknown>;
        socket: {
          writable: boolean;
          destroyed: boolean;
          write: (data: string, cb?: (error?: Error | null) => void) => void;
          end: () => void;
        };
        children: Map<string, ExecdWindowsPty>;
        executions: Map<string, typeof execution>;
        streams: Map<string, string>;
        inbox: Array<{ frame: Record<string, unknown>; bytes: Buffer }>;
      };
      internals.rootId = rootId;
      internals.authority = authority;
      internals.readyFrame = { type: "service-ready" };
      internals.socket = {
        writable: true,
        destroyed: false,
        write: (_data, cb) => cb?.(null),
        end: () => undefined,
      };
      internals.executions.set(execution.executionGenerationId, execution);
      internals.streams.set(execution.executionGenerationId, streamGenerationId);

      const pty = new ExecdWindowsPty(
        "cmd.exe",
        [],
        { cols: 80, rows: 24, cwd: process.cwd(), env: {} },
        service,
        execution,
        authority,
      );
      internals.children.set(execution.executionGenerationId, pty);
      await Promise.resolve();
      await Promise.resolve();
      pty.receive({
        v: EXECD_SERVICE_PROTOCOL_VERSION,
        rootId,
        ...execution,
        streamGenerationId,
        type: "started",
        pid: 123,
        creationTicks: "12345",
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      });

      // Unclosed child must still be refused immediately.
      expect(pty.closing).toBe(false);
      await expect(service.shutdown()).rejects.toThrow("Executor executions remain unretired.");

      // Once retirement is in flight, shutdown waits for the orderly drain.
      const closePromise = pty.close();
      expect(pty.closing).toBe(true);
      internals.inbox.push({
        frame: { v: EXECD_SERVICE_PROTOCOL_VERSION, rootId, type: "shutdown-complete" },
        bytes: Buffer.alloc(0),
      });
      const shuttingDown = service.shutdown();
      await vi.advanceTimersByTimeAsync(3_500);
      pty.receive({
        v: EXECD_SERVICE_PROTOCOL_VERSION,
        rootId,
        ...execution,
        streamGenerationId,
        type: "retired",
      });
      await closePromise;
      await expect(shuttingDown).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
