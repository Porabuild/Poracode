import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_EXPORT_CHUNK_BYTES,
  sessionExportStartSchema,
  sessionExportReadSchema,
} from "@/shared/contracts/sessionExport";
import { HostSessionExports } from "./hostSessionExport";

const mocks = vi.hoisted(() => ({
  spawn:
    vi.fn<
      (
        path: string,
        args: string[],
        options: { env: NodeJS.ProcessEnv; windowsHide: boolean; stdio: string[] },
      ) => unknown
    >(),
  exists: vi.fn<() => boolean>(() => true),
  begin: vi.fn<(threadId: string) => unknown>(),
  flush: vi.fn<(token: unknown) => Promise<{ kind: string }>>(),
  read: vi.fn<(token: unknown, read: () => Promise<void>) => Promise<void>>(),
  release: vi.fn<(token: unknown) => void>(),
  notice: vi.fn<() => null>(() => null),
}));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", () => ({ existsSync: mocks.exists }));
vi.mock("@/host/db/shadow/rustWriter", () => ({
  resolveHostDbWriterBinary: vi.fn<() => string>(() => "resolved-writer"),
  tryResolveHostDbWriterBinary: vi.fn<() => string | undefined>(() => undefined),
}));
vi.mock("@/host/db", () => ({ getRuntimeThreadGapNotice: mocks.notice }));
vi.mock("@/host/db/runtimeItems", () => ({ fenceRefusalError: () => new Error("Fence refused") }));
vi.mock("@/host/db/runtimePersistenceRuntime", () => ({
  beginRuntimeFence: mocks.begin,
  flushRuntimeFence: mocks.flush,
  readRuntimeFenceAsync: mocks.read,
  releaseRuntimeFence: mocks.release,
}));

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  exitCode: number | null;
  signalCode: string | null;
  kill: ReturnType<typeof vi.fn<() => boolean>>;
}

function fakeChild(options: { closeOnKill?: boolean } = {}): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn<() => boolean>(),
  }) as FakeChild;
  child.kill.mockImplementation(() => {
    if (options.closeOnKill !== false) queueMicrotask(() => child.emit("close", null));
    return true;
  });
  return child;
}

/** Drive one fake `--export-session` child on the stderr/stdout protocol. */
function driveChild(
  child: FakeChild,
  options: { ready?: boolean; data?: Buffer; finish?: boolean; tamper?: boolean },
) {
  queueMicrotask(() => {
    if (options.ready === false) return;
    child.stderr.write('{"kind":"ready"}\n');
    if (options.finish !== false) {
      const data = options.data ?? Buffer.from('{"fixture":"🦉"}\n');
      child.stderr.write(
        `${JSON.stringify({
          kind: "complete",
          bytes: data.length,
          sha256: options.tamper
            ? createHash("sha256").update("tampered").digest("hex")
            : createHash("sha256").update(data).digest("hex"),
        })}\n`,
      );
      child.stdout.end(data);
      child.exitCode = 0;
      queueMicrotask(() => child.emit("close", 0));
    }
  });
}

const hosts: HostSessionExports[] = [];
function fixture(
  options: {
    ready?: boolean;
    data?: Buffer;
    closeOnKill?: boolean;
    finish?: boolean;
    tamper?: boolean;
  } = {},
) {
  vi.clearAllMocks();
  mocks.exists.mockReturnValue(true);
  mocks.begin.mockReturnValue({ threadId: "thread" });
  mocks.flush.mockResolvedValue({ kind: "committed" });
  mocks.read.mockImplementation(async (_token, read: () => Promise<void>) => read());
  const child = fakeChild(options);
  mocks.spawn.mockImplementation(() => {
    driveChild(child, options);
    return child;
  });
  const host = new HostSessionExports({ writerBinary: "owned-writer", dbPath: "owned.sqlite" });
  hosts.push(host);
  const controller = new AbortController();
  const context = {
    signal: controller.signal,
    assertActive: () => controller.signal.throwIfAborted(),
  };
  const start = () =>
    host.execute({ action: "sessions-export-start", threadId: "thread" }, context);
  return { host, child, controller, context, start };
}
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("owned session export lifecycle", () => {
  it("streams bounded chunks with exact offsets and a joined, matching checksum", async () => {
    const data = Buffer.from("α🧪".repeat(40_000));
    const f = fixture({ data });
    const started = sessionExportStartSchema.parse(await f.start());
    const received: Buffer[] = [];
    let final: { nextOffset: number; sha256: string } | undefined;
    let offset = 0;
    for (;;) {
      const reply = sessionExportReadSchema.parse(
        await f.host.execute(
          {
            action: "sessions-export-read",
            threadId: "thread",
            exportId: started.exportId,
            offset,
          },
          f.context,
        ),
      );
      if (reply.finished) {
        final = reply;
        break;
      }
      const bytes = Buffer.from(reply.data, "base64");
      expect(bytes.length).toBeLessThanOrEqual(SESSION_EXPORT_CHUNK_BYTES);
      received.push(bytes);
      offset = reply.nextOffset;
    }
    expect(Buffer.concat(received)).toEqual(data);
    expect(final).toMatchObject({
      nextOffset: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
    expect(
      await f.host.execute(
        { action: "sessions-export-cancel", threadId: "thread", exportId: started.exportId },
        f.context,
      ),
    ).toMatchObject({ closed: true });
  });

  it("keeps wrong identity and offset requests from consuming or closing the selected snapshot", async () => {
    const f = fixture();
    const started = sessionExportStartSchema.parse(await f.start());
    await expect(f.start()).rejects.toThrow("Another session export");
    for (const extra of [{ exportId: randomUUID() }, { threadId: "elsewhere" }, { offset: 1 }])
      await expect(
        f.host.execute(
          {
            action: "sessions-export-read",
            threadId: "thread",
            exportId: started.exportId,
            offset: 0,
            ...extra,
          },
          f.context,
        ),
      ).rejects.toThrow(/unknown|offset/);
    expect(f.child.kill).not.toHaveBeenCalled();
    expect(
      await f.host.execute(
        {
          action: "sessions-export-read",
          threadId: "thread",
          exportId: started.exportId,
          offset: 0,
        },
        f.context,
      ),
    ).toMatchObject({ finished: false });
  });

  it("joins child and pipe closure before cancellation is confirmed, including repeated cancellation", async () => {
    const f = fixture({ closeOnKill: false, finish: false });
    const started = sessionExportStartSchema.parse(await f.start());
    const command = {
      action: "sessions-export-cancel",
      threadId: "thread",
      exportId: started.exportId,
    } as const;
    let closed = false;
    const pending = f.host.execute(command, f.context).then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(f.child.stdout.destroyed).toBe(true);
    expect(f.child.stderr.destroyed).toBe(true);
    f.child.emit("close", null);
    await pending;
    expect(await f.host.execute(command, f.context)).toMatchObject({ closed: true });
    expect(f.child.kill).toHaveBeenCalledTimes(1);
  });

  it("shutdown retains startup custody until a pending persistence fence settles without spawning", async () => {
    const f = fixture();
    const flush = Promise.withResolvers<{ kind: string }>();
    mocks.flush.mockReturnValue(flush.promise);
    const start = f.start();
    const rejection = start.catch((error: unknown) => error);
    let disposed = false;
    const disposal = f.host.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(disposed).toBe(false);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    flush.resolve({ kind: "committed" });
    expect(await rejection).toMatchObject({ message: expect.stringMatching(/cancelled|expired/) });
    await disposal;
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("aborts a held snapshot read and waits for owned process closure", async () => {
    const f = fixture({ finish: false, closeOnKill: false });
    const started = sessionExportStartSchema.parse(await f.start());
    const read = f.host.execute(
      { action: "sessions-export-read", threadId: "thread", exportId: started.exportId, offset: 0 },
      f.context,
    );
    const rejected = read.catch((error: unknown) => error);
    f.controller.abort(new Error("request cancelled"));
    let disposed = false;
    const dispose = f.host.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    f.child.emit("close", null);
    expect(await rejected).toMatchObject({ message: expect.stringMatching(/cancelled/) });
    await dispose;
  });

  it("enforces the idle deadline on a read even before the next sweep", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    const f = fixture({ finish: false });
    const started = sessionExportStartSchema.parse(await f.start());
    vi.setSystemTime(Date.now() + 120_001);
    await expect(
      f.host.execute(
        {
          action: "sessions-export-read",
          threadId: "thread",
          exportId: started.exportId,
          offset: 0,
        },
        f.context,
      ),
    ).rejects.toThrow(/expired/);
    expect(f.child.kill).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing writer binary and an uncommitted prefix before spawn", async () => {
    const f = fixture();
    mocks.exists.mockReturnValueOnce(false);
    await expect(f.start()).rejects.toThrow("Upgrade");
    mocks.flush.mockResolvedValue({ kind: "degraded" });
    await expect(f.start()).rejects.toThrow("Fence refused");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("admits a replacement after the idle lease and refuses the absolute deadline despite recent reads", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    const f = fixture({ finish: false });
    const first = sessionExportStartSchema.parse(await f.start());
    vi.setSystemTime(Date.now() + 120_001);
    // Replacement uses a fresh spawned writer stream after exact prior retirement.
    const originalChild = f.child;
    const replacement = fakeChild();
    mocks.spawn.mockImplementation(() => {
      driveChild(replacement, { finish: false });
      return replacement;
    });
    const next = sessionExportStartSchema.parse(await f.start());
    expect(next.exportId).not.toBe(first.exportId);
    expect(originalChild.kill).toHaveBeenCalledOnce();
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(Date.now() + 110_000);
      replacement.stdout.write("a".repeat(SESSION_EXPORT_CHUNK_BYTES));
      await f.host.execute(
        {
          action: "sessions-export-read",
          threadId: "thread",
          exportId: next.exportId,
          offset: i * SESSION_EXPORT_CHUNK_BYTES,
        },
        f.context,
      );
    }
    vi.setSystemTime(next.expiresAt);
    await expect(
      f.host.execute(
        {
          action: "sessions-export-read",
          threadId: "thread",
          exportId: next.exportId,
          offset: 5 * SESSION_EXPORT_CHUNK_BYTES,
        },
        f.context,
      ),
    ).rejects.toThrow("expired");
    expect(replacement.kill).toHaveBeenCalledOnce();
  });

  it("retires a writer which never confirms its snapshot before the fence deadline", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    const f = fixture({ ready: false });
    const start = f.start();
    const rejected = start.catch((error: unknown) => error);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await rejected).toMatchObject({
      message: expect.stringContaining("export worker failed"),
    });
    expect(f.child.kill).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("does not forward provider, host, device credentials or Node injection flags", async () => {
    vi.stubEnv("PRIVATE_PROVIDER_KEY", "private");
    vi.stubEnv("NODE_OPTIONS", "--require private.cjs");
    vi.stubEnv("PORACODE_DEVICE_SIGNING_KEY", "private");
    const f = fixture();
    await f.start();
    const [binary, args, options] = mocks.spawn.mock.calls[0]!;
    expect(binary).toBe("owned-writer");
    expect(args).toEqual([
      "--export-session",
      "--database",
      "owned.sqlite",
      "--thread-id",
      "thread",
    ]);
    for (const name of ["PRIVATE_PROVIDER_KEY", "NODE_OPTIONS", "PORACODE_DEVICE_SIGNING_KEY"])
      expect(options.env).not.toHaveProperty(name);
    expect(options.windowsHide).toBe(true);
    expect(options).not.toHaveProperty("execArgv");
  });

  it("rejects completion when the writer checksum does not match the streamed bytes", async () => {
    const f = fixture({ tamper: true });
    const started = sessionExportStartSchema.parse(await f.start());
    const chunk = sessionExportReadSchema.parse(
      await f.host.execute(
        {
          action: "sessions-export-read",
          threadId: "thread",
          exportId: started.exportId,
          offset: 0,
        },
        f.context,
      ),
    );
    expect(chunk).toMatchObject({ finished: false });
    await expect(
      f.host.execute(
        {
          action: "sessions-export-read",
          threadId: "thread",
          exportId: started.exportId,
          offset: chunk.nextOffset,
        },
        f.context,
      ),
    ).rejects.toThrow("did not complete with a matching checksum");
    await expect(
      f.host.execute(
        {
          action: "sessions-export-read",
          threadId: "thread",
          exportId: started.exportId,
          offset: chunk.nextOffset,
        },
        f.context,
      ),
    ).rejects.toThrow("unknown or has expired");
  });

  it("cancels a spawned writer that has not confirmed its snapshot", async () => {
    const f = fixture({ ready: false });
    const rejected = f.start().catch((error: unknown) => error);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    f.controller.abort(new Error("request cancelled"));
    expect(await rejected).toMatchObject({
      message: expect.stringMatching(/cancelled/),
    });
    expect(f.child.kill).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
});
