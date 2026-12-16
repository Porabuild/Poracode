import { getAsyncDatabaseWrites, closeAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
vi.mock(
  "@/shared/ipc/transport/framedChild",
  async () => import("@/shared/ipc/transport/framedChild.testFixtures"),
);
vi.mock(
  "@/host/supervisor/nativeSupervisor",
  async () => import("@/host/supervisor/nativeSupervisor.testFixtures"),
);
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import {
  ExecutionCustodyJournal,
  type WslInventoryEvidenceItem,
} from "@/backend/executionCustody/ExecutionCustodyJournal";
import {
  WSL_EXECUTION_AUTHORITY_REQUEST,
  WSL_RECOVERY_LEASE_BUDGET_MS,
  WSL_RECOVERY_REQUEST_TIMEOUT_MS,
} from "@/supervisor/wsl/wslexec/recovery";

const forkMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
const terminateChildProcessTreeMock = vi.hoisted(() =>
  vi.fn<(child: unknown) => void>((child) => {
    const fake = child as FakeChild;
    fake.connected = false;
    queueMicrotask(() => fake.emit("close", 0));
  }),
);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: forkMock };
});

vi.mock("@/shared/processTree", () => ({
  terminateChildProcessTree: terminateChildProcessTreeMock,
}));

import { SupervisorClient, type SupervisorClientOptions } from "./SupervisorClient";

type SendCallback = (error?: Error | null) => void;

interface FakeChild extends EventEmitter {
  connected: boolean;
  pid?: number;
  stdout: null;
  stderr: null;
  send: ReturnType<typeof vi.fn<(message: unknown, callback?: SendCallback) => boolean>>;
  kill: ReturnType<typeof vi.fn<() => boolean>>;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.connected = true;
  child.stdout = null;
  child.stderr = null;
  child.send = vi.fn<(message: unknown, callback?: SendCallback) => boolean>((_m, callback) => {
    callback?.();
    return true;
  });
  child.kill = vi.fn<() => boolean>(() => true);
  return child;
}

if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;

const wslLocation = {
  kind: "wsl" as const,
  distro: "Ubuntu",
  linuxPath: "/repo",
  uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
};

const session = {
  threadId: "thread-1",
  agentKind: "neutral",
  projectLocation: wslLocation,
  config: { model: "test" },
  status: "working" as const,
  attention: "working" as const,
  canResumeWithConfig: false,
  scrollback: "",
  outputLength: 0,
};

type WslRequest = {
  id: string;
  type: string;
  payload: Record<string, unknown> & { action?: string };
};

describe.skipIf(!sqliteAvailable)("WSL host-restart recovery", () => {
  let directory: string;
  let helpers: string;
  let journal: ExecutionCustodyJournal;
  let operationId: string;
  let generationOne: string;
  let generationTwo: string;
  let child: FakeChild;
  let requests: WslRequest[];
  let platform: PropertyDescriptor;

  beforeEach(async () => {
    forkMock.mockReset();
    platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    directory = mkdtempSync(join(tmpdir(), "poracode-wsl-recovery-"));
    await startNativeTestWriter(join(directory, "state.sqlite"));
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "win32",
    });
    helpers = join(directory, "helpers");
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    mkdirSync(join(helpers, "wslexec", `linux-${arch}`), { recursive: true });
    writeFileSync(join(helpers, "wslexec", `linux-${arch}`, "poracode-wslexec"), "fake");
    journal = await ExecutionCustodyJournal.openManaged(
      {
        path: join(directory, "execution-custody.sqlite"),
        ownerGeneration: randomUUID(),
        writerGeneration: randomUUID(),
      },
      getAsyncDatabaseWrites()!,
    );
    operationId = randomUUID();
    generationOne = randomUUID();
    generationTwo = randomUUID();
    await journal.admitControlledLaunch({
      operationId,
      executorKind: "wslexec-v2",
      wslDistro: "Ubuntu",
      launch: { threadId: "thread-1" },
    });
    await journal.transition({ action: "completeLaunch", operationId: operationId });
    // Host restart: a new journal takeover moves running claims to reconciling.
    journal.close();
    journal = await ExecutionCustodyJournal.openManaged(
      {
        path: join(directory, "execution-custody.sqlite"),
        ownerGeneration: randomUUID(),
        writerGeneration: randomUUID(),
      },
      getAsyncDatabaseWrites()!,
    );
    child = makeFakeChild();
    requests = [];
    forkMock.mockReturnValue(child);
    child.send.mockImplementation((message, callback) => {
      requests.push(message as WslRequest);
      callback?.();
      return true;
    });
  });

  afterEach(async () => {
    Object.defineProperty(process, "platform", platform);
    journal?.close();
    await closeAsyncDatabaseWrites();
    rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function clientWith(
    options: Partial<Pick<SupervisorClientOptions, "recoverExecutorSession">> = {},
  ): SupervisorClient {
    return new SupervisorClient({
      appVersion: "test",
      isDev: true,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: helpers,
      secretStorageKey: "key",
      baseDir: "/base",
      executionCustody: journal,
      recoverExecutorSession: async () => ({
        session,
        ledger: {
          highWaterByte: 5,
          rootId: "daemon-1",
          streamGenerationId: generationOne,
        },
      }),
      onEvent: vi.fn<() => void>(),
      onReset: vi.fn<() => void>(),
      reportError: vi.fn<() => void>(),
      ...options,
    });
  }

  function wslRequests(action: string): WslRequest[] {
    return requests.filter(
      (request) =>
        request.type === WSL_EXECUTION_AUTHORITY_REQUEST && request.payload.action === action,
    );
  }

  async function waitFor(action: string): Promise<WslRequest> {
    await vi.waitFor(() => expect(wslRequests(action).length).toBeGreaterThan(0));
    return wslRequests(action)[0]!;
  }

  function reply(request: WslRequest, data: unknown): void {
    child.emit("message", { replyTo: request.id, ok: true, data });
  }

  function inventory(items: unknown[], executorInstanceId = "daemon-1") {
    return {
      version: 1,
      ok: true,
      action: "inventory",
      executorInstanceId,
      items,
    };
  }

  function liveItem(overrides: Partial<WslInventoryEvidenceItem> = {}): WslInventoryEvidenceItem {
    return {
      executionId: operationId,
      state: "running",
      pid: 42,
      streamGenerationId: generationOne,
      retainedFrom: 0,
      retainedTo: 12,
      processStart: "123456",
      ...overrides,
    };
  }

  it("re-adopts and attaches inside the daemon lease budget", async () => {
    const client = clientWith();
    const startedAt = performance.now();
    void client.start();
    const inventoryRequest = await waitFor("inventory");
    expect(inventoryRequest.payload.distro).toBe("Ubuntu");
    reply(inventoryRequest, inventory([liveItem()]));

    const readopt = await waitFor("readopt");
    expect(readopt.payload).toMatchObject({
      distro: "Ubuntu",
      executionId: operationId,
      highWater: 5,
      streamGenerationId: generationOne,
    });
    reply(readopt, {
      version: 1,
      ok: true,
      action: "readopt",
      executorInstanceId: "daemon-1",
      pid: 42,
      processStart: "123456",
      verdict: "preserved",
      streamGenerationId: generationOne,
      retainedFrom: 0,
      retainedTo: 12,
    });

    const attach = await waitFor("attach");
    expect(attach.payload).toMatchObject({
      executionId: operationId,
      highWater: 5,
      streamGenerationId: generationOne,
      scopeKey: "thread-1",
      cols: expect.any(Number),
      rows: expect.any(Number),
      session: { threadId: "thread-1" },
    });
    expect(typeof attach.payload.operationSeq).toBe("number");
    expect(typeof attach.payload.leaseId).toBe("string");
    reply(attach, {
      version: 1,
      ok: true,
      action: "attach",
      executorInstanceId: "daemon-1",
    });

    await vi.waitFor(async () =>
      expect((await journal.readClaim(operationId))?.state).toBe("running"),
    );
    expect(await journal.readClaim(operationId)).toMatchObject({
      executorKind: "wslexec-v2",
      wslDistro: "Ubuntu",
      wslPid: 42,
      wslProcessStart: "123456",
      wslDaemonInstanceId: "daemon-1",
    });
    expect(journal.isScopeRecoveryBlocked("thread-1")).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(WSL_RECOVERY_LEASE_BUDGET_MS);
    await client.dispose();
  });

  it("does not load retained transcripts for absent WSL inventory entries", async () => {
    const recover = vi.fn<NonNullable<SupervisorClientOptions["recoverExecutorSession"]>>(
      async () => ({ session }),
    );
    const client = clientWith({ recoverExecutorSession: recover });
    try {
      void client.start();
      reply(await waitFor("inventory"), inventory([]));
      await vi.waitFor(async () =>
        expect((await journal.readClaim(operationId))?.state).toBe("unresolved"),
      );
      expect(recover).not.toHaveBeenCalled();
    } finally {
      await client.dispose();
    }
  });

  it("isolates an unreadable WSL transcript from the next live execution", async () => {
    const other = randomUUID();
    await journal.admitControlledLaunch({
      operationId: other,
      executorKind: "wslexec-v2",
      wslDistro: "Ubuntu",
      launch: { threadId: "thread-2" },
    });
    await journal.transition({ action: "completeLaunch", operationId: other });
    journal.close();
    journal = await ExecutionCustodyJournal.openManaged(
      {
        path: join(directory, "execution-custody.sqlite"),
        ownerGeneration: randomUUID(),
        writerGeneration: randomUUID(),
      },
      getAsyncDatabaseWrites()!,
    );
    const client = clientWith({
      recoverExecutorSession: async (threadId) => {
        if (threadId === "thread-1") throw new Error("Damaged transcript");
        return { session: { ...session, threadId } };
      },
    });
    try {
      void client.start();
      reply(
        await waitFor("inventory"),
        inventory([liveItem(), liveItem({ executionId: other, pid: 43 })]),
      );
      const readopt = await waitFor("readopt");
      expect(readopt.payload.executionId).toBe(other);
      expect((await journal.readClaim(operationId))?.state).toBe("unresolved");
      reply(readopt, { version: 1, ok: false, code: "EUNAVAIL", detail: "fixture" });
      await vi.waitFor(async () =>
        expect((await journal.readClaim(other))?.state).toBe("unresolved"),
      );
    } finally {
      await client.dispose();
    }
  });

  it("fences a missing execution instead of fabricating retirement", async () => {
    const client = clientWith({ recoverExecutorSession: async () => ({ session }) });
    void client.start();
    const inventoryRequest = await waitFor("inventory");
    reply(inventoryRequest, inventory([]));
    await vi.waitFor(async () =>
      expect((await journal.readClaim(operationId))?.state).toBe("unresolved"),
    );
    expect(journal.isScopeRecoveryBlocked("thread-1")).toBe(true);
    expect(wslRequests("readopt")).toHaveLength(0);
    expect(wslRequests("collect-final")).toHaveLength(0);
    await client.dispose();
  });

  it("collects a post-expiry retired final record without resurrecting it", async () => {
    const client = clientWith();
    void client.start();
    const inventoryRequest = await waitFor("inventory");
    reply(
      inventoryRequest,
      inventory([
        liveItem({
          state: "retired",
          retired: true,
          exitCode: 0,
          retainedFrom: 4,
          retainedTo: 10,
        }),
      ]),
    );
    const collect = await waitFor("collect-final");
    expect(collect.payload).toMatchObject({
      executionId: operationId,
      highWater: 5,
      streamGenerationId: generationOne,
      scopeKey: "thread-1",
    });
    reply(collect, {
      version: 1,
      ok: true,
      action: "collect-final",
      executorInstanceId: "daemon-1",
    });
    await vi.waitFor(async () =>
      expect((await journal.readClaim(operationId))?.state).toBe("retired"),
    );
    expect((await journal.getLaunchEvidence(operationId))?.outcome).toBe("retired");
    expect(wslRequests("readopt")).toHaveLength(0);
    expect(journal.isScopeRecoveryBlocked("thread-1")).toBe(false);
    await client.dispose();
  });

  it("fences claims when the daemon instance changed", async () => {
    await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [liveItem()],
    });
    const client = clientWith();
    void client.start();
    const inventoryRequest = await waitFor("inventory");
    reply(inventoryRequest, inventory([liveItem()], "daemon-2"));
    await vi.waitFor(async () =>
      expect((await journal.readClaim(operationId))?.state).toBe("unresolved"),
    );
    expect(wslRequests("readopt")).toHaveLength(0);
    expect(journal.isScopeRecoveryBlocked("thread-1")).toBe(true);
    await client.dispose();
  });

  it("fences claims when the inventory request times out instead of attaching", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let client: SupervisorClient | undefined;
    try {
      client = clientWith();
      void client.start();
      await waitFor("inventory");
      expect(wslRequests("inventory")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(WSL_RECOVERY_REQUEST_TIMEOUT_MS + 1);
      await vi.waitFor(async () =>
        expect((await journal.readClaim(operationId))?.state).toBe("unresolved"),
      );
      expect(journal.isScopeRecoveryBlocked("thread-1")).toBe(true);
      expect(wslRequests("readopt")).toHaveLength(0);
      expect(wslRequests("attach")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      await client?.dispose();
    }
  });

  it("collects a final record when the execution retires after inventory", async () => {
    const client = clientWith();
    void client.start();
    const inventoryRequest = await waitFor("inventory");
    reply(inventoryRequest, inventory([liveItem()]));
    const readopt = await waitFor("readopt");
    reply(readopt, {
      version: 1,
      ok: true,
      action: "readopt",
      executorInstanceId: "daemon-1",
      pid: 42,
      processStart: "123456",
      verdict: "preserved",
      streamGenerationId: generationOne,
      retainedFrom: 0,
      retainedTo: 12,
      state: "final",
      finalItem: {
        ...liveItem({ state: "retired", retired: true, exitCode: 0 }),
      },
    });
    const collect = await waitFor("collect-final");
    expect(collect.payload).toMatchObject({
      executionId: operationId,
      highWater: 5,
      streamGenerationId: generationOne,
      scopeKey: "thread-1",
    });
    // A final-record readopt must never take the live attach path.
    expect(wslRequests("attach")).toHaveLength(0);
    reply(collect, {
      version: 1,
      ok: true,
      action: "collect-final",
      executorInstanceId: "daemon-1",
    });
    await vi.waitFor(async () =>
      expect((await journal.readClaim(operationId))?.state).toBe("retired"),
    );
    expect((await journal.getLaunchEvidence(operationId))?.outcome).toBe("retired");
    expect(journal.isScopeRecoveryBlocked("thread-1")).toBe(false);
    expect(wslRequests("readopt")).toHaveLength(1);
    await client.dispose();
  });

  it("fences a ledger from a different WSL daemon before readoption", async () => {
    const client = clientWith({
      recoverExecutorSession: async () => ({
        session,
        ledger: { highWaterByte: 5, rootId: "old-daemon", streamGenerationId: generationOne },
      }),
    });
    try {
      void client.start();
      reply(await waitFor("inventory"), inventory([liveItem()]));
      await vi.waitFor(async () =>
        expect((await journal.readClaim(operationId))?.state).toBe("unresolved"),
      );
      expect(wslRequests("readopt")).toHaveLength(0);
      expect(wslRequests("attach")).toHaveLength(0);
    } finally {
      await client.dispose();
    }
  });

  it("forces replacement when no ledger row exists", async () => {
    const client = clientWith({ recoverExecutorSession: async () => ({ session }) });
    void client.start();
    const inventoryRequest = await waitFor("inventory");
    reply(inventoryRequest, inventory([liveItem()]));
    const readopt = await waitFor("readopt");
    expect(readopt.payload.highWater).toBe(0);
    expect(readopt.payload.streamGenerationId).not.toBe(generationOne);
    reply(readopt, {
      version: 1,
      ok: true,
      action: "readopt",
      executorInstanceId: "daemon-1",
      pid: 42,
      processStart: "123456",
      verdict: "replaced",
      streamGenerationId: generationTwo,
      retainedFrom: 4,
      retainedTo: 12,
    });
    const attach = await waitFor("attach");
    expect(attach.payload.streamGenerationId).toBe(generationTwo);
    reply(attach, {
      version: 1,
      ok: true,
      action: "attach",
      executorInstanceId: "daemon-1",
    });
    await vi.waitFor(async () =>
      expect((await journal.readClaim(operationId))?.state).toBe("running"),
    );
    expect(await journal.readClaim(operationId)).toMatchObject({
      streamGenerationId: generationTwo,
      outputByteHighWater: 0,
    });
    await client.dispose();
  });
});
