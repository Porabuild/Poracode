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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupervisorEvent } from "@/shared/ipc";
import { HOST_RESOURCE_BUSY_CODE, isHostResourceBusyError } from "@/shared/hostResourceAdmission";
import {
  GIT_ADMISSION_QUEUE_FULL_CODE,
  isGitProcessAdmissionRefusal,
} from "@/shared/gitProcessAdmission";
import {
  THREAD_LAUNCH_FAILED_REFUSAL_CODE,
  isThreadLaunchFailedRefusal,
} from "@/shared/threadLaunchRefusal";
import {
  THREAD_SESSION_ABSENCE_REFUSAL_CODE,
  isThreadSessionAbsenceRefusal,
} from "@/shared/threadSessionRefusal";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import { closeDatabase, initDatabase } from "@/host/db/connection";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { fixtureTerminalQueue } from "@/host/remote/server/terminalScrollbackPersistence.testFixtures";
import {
  inactivateLiveThreads,
  refreshExecutionCustody,
} from "@/backend/inactivateLiveThreads.testFixtures";
import { controlledThreadLaunchSchema } from "@/shared/contracts/threadExecution";
import { parseExecdServiceReply } from "@/shared/contracts/execd";
import {
  controlledLaunchDigest,
  ExecutionCustodyJournal,
  retirementOperationId,
  type ExecutorInventoryEvidence,
} from "@/backend/executionCustody/ExecutionCustodyJournal.testFixtures";

const forkMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
const resolveSupervisorExecdMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => string | undefined>(() => undefined),
);
const setPriorityMock = vi.hoisted(() => vi.fn<(pid: number, priority: number) => void>());
const terminateChildProcessTreeMock = vi.hoisted(() => vi.fn<() => void>());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: forkMock };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, setPriority: setPriorityMock };
});

vi.mock("@/shared/processTree", () => ({
  terminateChildProcessTree: terminateChildProcessTreeMock,
}));

vi.mock("@/supervisor/pty/ptyFactory", () => ({
  resolveSupervisorExecdPath: resolveSupervisorExecdMock,
}));

import {
  SupervisorClient,
  SupervisorUnavailableError,
  type SupervisorClientOptions,
} from "./SupervisorClient";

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
  child.send = vi.fn<(message: unknown, callback?: SendCallback) => boolean>();
  child.kill = vi.fn<() => boolean>();
  return child;
}

function makeClient(
  options: Partial<
    Pick<
      SupervisorClientOptions,
      | "prepareStartThread"
      | "prepareRuntimeLaunch"
      | "pendingRuntimeIngress"
      | "prepareWorkspaceLaunch"
      | "executionCustody"
      | "recoverExecutorSession"
      | "onEvent"
      | "onExecutionCustodyChanged"
      | "onReset"
      | "reportError"
    >
  > = {},
) {
  const child = makeFakeChild();
  forkMock.mockReturnValue(child);
  const client = new SupervisorClient({
    appVersion: "test",
    isDev: true,
    supervisorPath: "/fake/supervisor.cjs",
    wslHelpersDir: "/fake/wsl",
    secretStorageKey: "key",
    baseDir: "/base",
    onEvent: vi.fn<(event: SupervisorEvent) => void>(),
    onReset: vi.fn<() => void>(),
    ...options,
  });
  void client.start();
  return { client, child };
}

if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;

const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

/** Direct read of the private request ledger for cleanup assertions. */
function pendingRequestCount(client: SupervisorClient): number {
  return (client as unknown as { pendingRequests: Map<string, unknown> }).pendingRequests.size;
}

function admissionStatusFixture() {
  return {
    resolution: { kind: "configured" },
    policy: {
      maxActiveAgentSessions: 1,
      maxActiveTerminalShells: 0,
      maxActiveGenerationHelpers: 0,
      overloadRetryAfterMs: 1_000,
    },
    usage: {
      agentSessions: { active: 1, pending: 0, retiring: 0 },
      terminalShells: { active: 0, pending: 0, retiring: 0 },
      generationHelpers: { active: 0, pending: 0, retiring: 0 },
      total: 1,
      refusals: 0,
    },
  };
}

/** Capture the request id passed to `send`, replying via the provided callback. */
function captureSentId(child: FakeChild): () => string {
  let id = "";
  child.send.mockImplementation((message, callback) => {
    id = (message as { id: string }).id;
    callback?.();
    return true;
  });
  return () => id;
}

describe.skipIf(!sqliteAvailable)("controlled execution custody", () => {
  let directory: string;
  let journal: ExecutionCustodyJournal;
  let platform: PropertyDescriptor;
  let fault: ((point: string) => void) | undefined;
  const launchBase = {
    threadId: "controlled-thread",
    projectLocation: { kind: "windows" as const, path: "C:\\repo" },
    agentKind: "neutral",
    config: { model: "test" },
    prompt: "Inspect",
    initialSize: { cols: 80, rows: 24 },
  };
  const launch = { ...launchBase, presentationMode: "terminal" as const };
  const unnamedLaunch = {
    projectLocation: launch.projectLocation,
    agentKind: launch.agentKind,
    config: launch.config,
    prompt: launch.prompt,
    initialSize: launch.initialSize,
    presentationMode: launch.presentationMode,
  };
  type Request = { id: string; type: string; payload: Record<string, unknown> };

  beforeEach(() => {
    forkMock.mockReset();
    platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    directory = mkdtempSync(join(tmpdir(), "poracode-execution-ipc-"));
    journal = ExecutionCustodyJournal.open({
      path: join(directory, "custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
      fault: (point) => fault?.(point),
    });
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    resolveSupervisorExecdMock.mockReset();
    resolveSupervisorExecdMock.mockReturnValue("/fake/poracode-execd");
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    journal.close();
    rmSync(directory, { recursive: true, force: true });
    fault = undefined;
    vi.unstubAllEnvs();
  });

  function fixture(
    options: Partial<
      Pick<
        SupervisorClientOptions,
        | "prepareStartThread"
        | "prepareWorkspaceLaunch"
        | "recoverExecutorSession"
        | "onEvent"
        | "onExecutionCustodyChanged"
        | "onReset"
        | "reportError"
      >
    > = {},
  ) {
    const { client, child } = makeClient({ executionCustody: journal, ...options });
    const requests: Request[] = [];
    child.send.mockImplementation((message, callback) => {
      requests.push(message as Request);
      callback?.();
      return true;
    });
    const reply = (request: Request, data: unknown) =>
      child.emit("message", { replyTo: request.id, ok: true, data });
    return { client, child, requests, reply };
  }

  function start(client: SupervisorClient, operationId: string) {
    return client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId,
      launch,
    });
  }

  function started(operationId: string) {
    return { version: 2, operationId, threadId: launch.threadId, state: "started" };
  }

  function cancelled(operationId: string, confirmed: boolean) {
    return { version: 2, operationId, threadId: launch.threadId, state: "cancelled", confirmed };
  }

  async function negotiate(
    f: ReturnType<typeof fixture>,
    options: {
      storeId?: string;
      highest?: number;
      witness?: number;
      items?: ExecutorInventoryEvidence["items"];
      dropOpen?: boolean;
      stopAfterBarrier?: boolean;
      offset?: number;
      platform?: string;
      capabilities?: string[];
    } = {},
  ) {
    const offset = options.offset ?? 0;
    await vi.waitFor(() => expect(f.requests).toHaveLength(offset + 1));
    const prepare = f.requests[offset]!;
    expect(prepare.type).toBe("execution-authority-v1");
    const root = prepare.payload.authority as {
      rootId: string;
      rootEpoch: number;
      authorityInstanceId: string;
    };
    const expected = prepare.payload.expected as
      | { executorStoreId: string; pid: number; bootId: string; creationTicks: string }
      | undefined;
    const executorInstanceId = (prepare.payload.provisioning as { executorInstanceId: string })
        .executorInstanceId,
      executorStoreId = options.storeId ?? expected?.executorStoreId ?? randomUUID();
    const base = { v: 5, rootId: root.rootId };
    const ready = {
      ...base,
      type: "service-ready",
      executorVersion: "0.5.0",
      protocolVersion: 5,
      platform: options.platform ?? "win32",
      arch: process.arch,
      pid: expected?.pid ?? process.pid,
      creationTicks: expected?.creationTicks ?? "132741234567890001",
      bootId: expected?.bootId ?? randomUUID(),
      executorInstanceId,
      executorStoreId,
      highestAcceptedEpoch: options.highest ?? 0,
      highestAdmittedOperationSeq: options.witness ?? 0,
      capabilities: options.capabilities ?? [
        "windows-conpty-v2",
        "executor-inventory-v2",
        "epoch-barrier-v1",
        "named-job-custody-v1",
        "named-pipe-custody-v1",
        "mutual-hmac-v1",
        "lease-renewal-v1",
        "execution-readoption-v1",
        "stream-writeback-v1",
      ],
    };
    f.reply(prepare, { version: 2, ready });
    await vi.waitFor(() => expect(f.requests).toHaveLength(offset + 2));
    const offer = f.requests[offset + 1]!;
    const offered = offer.payload.authority as typeof root;
    const barrier = {
      ...base,
      type: "barrier",
      ...offered,
      executorStoreId,
      highestAcceptedEpoch: options.highest ?? 0,
      highestAdmittedOperationSeq: options.witness ?? 0,
      items: (options.items ?? []).map((item) => ({
        exitCode: null,
        finalFromByte: null,
        finalToByte: null,
        ...item,
        remainingLeaseMs: item.remainingLeaseMs ?? null,
      })),
    };
    // The live socket path parses every executor frame with this contract.
    // Validate the harness inventory too, so a fake shape that the real
    // executor could never emit cannot hide an inventory rejection failure.
    expect(parseExecdServiceReply(new TextEncoder().encode(JSON.stringify(barrier)))).toEqual(
      barrier,
    );
    f.reply(offer, { version: 2, barrier });
    if (options.stopAfterBarrier) return { executorInstanceId, executorStoreId, offered };
    await vi.waitFor(() => expect(f.requests).toHaveLength(offset + 3));
    const open = f.requests[offset + 2]!;
    if (!options.dropOpen)
      f.reply(open, { version: 2, opened: { ...base, type: "opened", ...offered } });
    return { executorInstanceId, executorStoreId, offered };
  }

  function startedExecutor(operationId: string, threadId: string, rootId: string) {
    return {
      version: 2,
      operationId,
      threadId,
      state: "started",
      executorEvidence: {
        pid: 321,
        creationTicks: "132741234567890123",
        jobName: `Local\\poracode-execd-${rootId}-${operationId}`,
      },
    };
  }

  it("reconciles an orphan and journals its rotated lease before reattaching", async () => {
    const first = fixture();
    const operationId = randomUUID();
    const starting = start(first.client, operationId);
    const peer = await negotiate(first);
    await vi.waitFor(() => expect(first.requests).toHaveLength(4));
    first.reply(
      first.requests[3]!,
      startedExecutor(operationId, launch.threadId, journal.authority.rootId),
    );
    await starting;
    const claim = journal.getClaim(operationId)!;
    first.child.connected = false;
    first.child.emit("close", 0);
    const second = fixture({
      recoverExecutorSession: async () => ({
        session: {
          threadId: launch.threadId,
          agentKind: launch.agentKind,
          projectLocation: launch.projectLocation,
          config: launch.config,
          status: "working",
          attention: "working",
          canResumeWithConfig: false,
          scrollback: "previous output",
          outputLength: 15,
        },
      }),
    });
    await negotiate(second, {
      storeId: peer.executorStoreId,
      highest: peer.offered.rootEpoch,
      witness: 1,
      items: [
        {
          operationId,
          executionGenerationId: operationId,
          operationSeq: 1,
          leaseId: claim.leaseId!,
          scopeKey: launch.threadId,
          state: "orphaned",
          pid: 321,
          creationTicks: "132741234567890123",
          jobName: `Local\\poracode-execd-${journal.authority.rootId}-${operationId}`,
          remainingLeaseMs: 29_000,
          exitCode: null,
          finalFromByte: null,
          finalToByte: null,
          proof: null,
        },
      ],
    });
    await vi.waitFor(() => expect(second.requests).toHaveLength(4));
    const readopt = second.requests[3]!.payload.request as Extract<
      import("@/shared/contracts/execd").ExecdServiceRequest,
      { type: "readopt" }
    >;
    expect(readopt.leaseId).toBe(claim.leaseId);
    expect(readopt.newLeaseId).not.toBe(claim.leaseId);
    expect(journal.getClaim(operationId)?.state).toBe("reconciling");
    second.reply(second.requests[3]!, {
      version: 2,
      readopted: {
        v: 5,
        rootId: journal.authority.rootId,
        type: "readopted",
        operationId: readopt.operationId,
        operationSeq: readopt.operationSeq,
        executionGenerationId: operationId,
        leaseId: readopt.newLeaseId,
        streamGenerationId: readopt.streamGenerationId,
        retainedFromByte: 5,
        retainedToByte: 7,
        disconnectByte: 5,
        replayFromByte: 5,
        continuity: "replaced" as const,
        highestInputSeq: 3,
        cols: 80,
        rows: 24,
      },
    });
    await vi.waitFor(() => expect(second.requests).toHaveLength(5));
    expect(journal.getClaim(operationId)).toMatchObject({
      state: "running",
      leaseId: readopt.newLeaseId,
    });
    expect(second.requests[4]!.payload).toMatchObject({
      action: "attach",
      executionGenerationId: operationId,
      session: { threadId: launch.threadId, scrollback: "previous output" },
    });
    second.reply(second.requests[4]!, { version: 2, attached: true });
    const handshake = (
      second.client as unknown as { executorHandshake: { promise: Promise<unknown> } }
    ).executorHandshake;
    await expect(handshake.promise).resolves.toBe(peer.executorInstanceId);
  });

  it("journals a POSIX controlled launch despite the retired opt-out, records its pgid identity, and readopts it after restart", async () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
    vi.stubEnv("PORACODE_CONTROLLED_POSIX_EXECD", "0");
    // Default-on: no PORACODE_EXECD_BIN opt-in is required when the binary
    // resolves (here the resolver reports a packaged/staged/dev binary). The
    // retired PORACODE_CONTROLLED_POSIX_EXECD opt-out must not disable custody.
    vi.stubEnv("PORACODE_EXECD_BIN", "");
    resolveSupervisorExecdMock.mockReturnValue("/fake/poracode-execd");
    const posixCapabilities = [
      "posix-pty-v1",
      "executor-inventory-v2",
      "epoch-barrier-v1",
      "process-group-custody-v1",
      "unix-socket-custody-v1",
      "mutual-hmac-v1",
      "lease-renewal-v1",
      "execution-readoption-v1",
      "stream-writeback-v1",
    ];
    const posixLaunch = {
      ...launch,
      projectLocation: { kind: "posix" as const, path: "/repo" },
    };
    const first = fixture();
    const operationId = randomUUID();
    const starting = first.client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId,
      launch: posixLaunch,
    });
    const peer = await negotiate(first, {
      platform: "darwin",
      capabilities: posixCapabilities,
    });
    await vi.waitFor(() => expect(first.requests).toHaveLength(4));
    first.reply(first.requests[3]!, {
      version: 2,
      operationId,
      threadId: launch.threadId,
      state: "started",
      executorEvidence: {
        pid: 321,
        creationTicks: "132741234567890123",
        jobName: "pgid:321",
      },
    });
    await starting;
    const claim = journal.getClaim(operationId)!;
    expect(claim).toMatchObject({ pid: 321, jobName: "pgid:321", state: "running" });

    first.child.connected = false;
    first.child.emit("close", 0);
    const second = fixture({
      recoverExecutorSession: async () => ({
        session: {
          threadId: launch.threadId,
          agentKind: launch.agentKind,
          projectLocation: posixLaunch.projectLocation,
          config: launch.config,
          status: "working",
          attention: "working",
          canResumeWithConfig: false,
          scrollback: "previous output",
          outputLength: 15,
        },
      }),
    });
    await negotiate(second, {
      platform: "darwin",
      capabilities: posixCapabilities,
      storeId: peer.executorStoreId,
      highest: peer.offered.rootEpoch,
      witness: 1,
      items: [
        {
          operationId,
          executionGenerationId: operationId,
          operationSeq: 1,
          leaseId: claim.leaseId!,
          scopeKey: launch.threadId,
          state: "orphaned",
          pid: 321,
          creationTicks: "132741234567890123",
          jobName: "pgid:321",
          remainingLeaseMs: 29_000,
          exitCode: null,
          finalFromByte: null,
          finalToByte: null,
          proof: null,
        },
      ],
    });
    await vi.waitFor(() => expect(second.requests).toHaveLength(4));
    const readopt = second.requests[3]!.payload.request as Extract<
      import("@/shared/contracts/execd").ExecdServiceRequest,
      { type: "readopt" }
    >;
    expect(readopt.leaseId).toBe(claim.leaseId);
    expect(readopt.newLeaseId).not.toBe(claim.leaseId);
    second.reply(second.requests[3]!, {
      version: 2,
      readopted: {
        v: 5,
        rootId: journal.authority.rootId,
        type: "readopted",
        operationId: readopt.operationId,
        operationSeq: readopt.operationSeq,
        executionGenerationId: operationId,
        leaseId: readopt.newLeaseId,
        streamGenerationId: readopt.streamGenerationId,
        retainedFromByte: 5,
        retainedToByte: 7,
        disconnectByte: 5,
        replayFromByte: 5,
        continuity: "replaced" as const,
        highestInputSeq: 3,
        cols: 80,
        rows: 24,
      },
    });
    await vi.waitFor(() => expect(second.requests).toHaveLength(5));
    expect(journal.getClaim(operationId)).toMatchObject({
      state: "running",
      leaseId: readopt.newLeaseId,
      jobName: "pgid:321",
    });
    expect(second.requests[4]!.payload).toMatchObject({
      action: "attach",
      executionGenerationId: operationId,
      session: { threadId: launch.threadId, scrollback: "previous output" },
    });
    second.reply(second.requests[4]!, { version: 2, attached: true });
    const handshake = (
      second.client as unknown as { executorHandshake: { promise: Promise<unknown> } }
    ).executorHandshake;
    await expect(handshake.promise).resolves.toBe(peer.executorInstanceId);
  });

  it("does not journal a POSIX controlled launch when no execd binary resolves", async () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
    vi.stubEnv("PORACODE_EXECD_BIN", "");
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const posixLaunch = {
      ...launch,
      projectLocation: { kind: "posix" as const, path: "/repo" },
    };
    const f = fixture();
    const operationId = randomUUID();
    const starting = f.client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId,
      launch: posixLaunch,
    });
    // No executor negotiation is attempted and no custody claim is journaled:
    // the launch is dispatched without an executor identity when no executor
    // binary is resolvable on this host.
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    expect(f.requests[0]!.type).toBe("controlThreadExecution");
    f.reply(f.requests[0]!, {
      version: 2,
      operationId,
      threadId: launch.threadId,
      state: "started",
    });
    await starting;
    expect(journal.getClaim(operationId)).toBeUndefined();
  });

  function finalRecordItem(input: {
    operationId: string;
    generation: string;
    leaseId: string;
    finalFromByte: number;
    finalToByte: number;
    exitCode?: number;
  }) {
    return {
      operationId: input.operationId,
      executionGenerationId: input.generation,
      operationSeq: 1,
      leaseId: input.leaseId,
      scopeKey: launch.threadId,
      // A real executor retires internally while retaining the final record.
      state: "retired" as const,
      pid: 321,
      creationTicks: "132741234567890123",
      jobName: `Local\\poracode-execd-${journal.authority.rootId}-${input.generation}`,
      remainingLeaseMs: null,
      exitCode: input.exitCode ?? 0,
      finalFromByte: input.finalFromByte,
      finalToByte: input.finalToByte,
      proof: {
        executorConfirmed: true as const,
        kernelEmpty: true as const,
        resourcesJoined: true as const,
        launchEffectsFenced: true as const,
      },
    };
  }

  function recoveredFinalSession() {
    return {
      threadId: launch.threadId,
      agentKind: launch.agentKind,
      projectLocation: launch.projectLocation,
      config: launch.config,
      status: "working" as const,
      attention: "working" as const,
      canResumeWithConfig: false,
      scrollback: "prior output",
      outputLength: 12,
    };
  }

  it("collects a dead execution's final tail through the durable output pipeline", async () => {
    const operationId = randomUUID();
    const generation = operationId;
    const leaseId = randomUUID();
    const streamGenerationId = randomUUID();
    const finalFromByte = 4;
    const finalToByte = 14;
    let highWater: { highWaterByte: number; streamGenerationId: string } | undefined = {
      highWaterByte: finalFromByte,
      streamGenerationId,
    };
    const appends: string[] = [];
    const committed: number[] = [];
    let client: SupervisorClient | undefined;
    const persistence = fixtureTerminalQueue({
      append: (_threadId, data) => appends.push(data),
      onStreamCommitted: (_threadId, commit) => {
        committed.push(commit.highWaterByte);
        client?.sendExecdOutputAck({
          executionGenerationId: commit.executionGenerationId,
          streamGenerationId: commit.streamGenerationId,
          committedHighWaterByte: commit.highWaterByte,
        });
      },
      flushIntervalMs: 100_000,
    });
    const f = fixture({
      recoverExecutorSession: async () => ({
        session: recoveredFinalSession(),
        ...(highWater ? { ledger: { ...highWater, rootId: journal.authority.rootId } } : {}),
      }),
      onEvent: (event) => persistence.handle(event),
    });
    client = f.client;
    void (
      f.client as unknown as { executorAuthority(child: unknown): Promise<unknown> }
    ).executorAuthority(f.child);
    await negotiate(f, {
      witness: 1,
      items: [finalRecordItem({ operationId, generation, leaseId, finalFromByte, finalToByte })],
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const collect = f.requests[3]!;
    expect(collect.payload).toMatchObject({
      action: "collect-final",
      executionGenerationId: generation,
      operationId,
      operationSeq: 1,
      leaseId,
      streamGenerationId,
      committedHighWaterByte: finalFromByte,
      finalToByte,
      exitCode: 0,
      session: { threadId: launch.threadId, scrollback: "prior output" },
    });
    f.reply(collect, { version: 2, collected: true });
    const commit = (highWaterByte: number) => ({
      executionGenerationId: generation,
      streamGenerationId,
      scopeKey: launch.threadId,
      rootId: journal.authority.rootId,
      highWaterByte,
    });
    f.child.emit("message", {
      type: "thread-output",
      threadId: launch.threadId,
      data: "hello",
      outputLength: 17,
      terminalInstanceId: streamGenerationId,
      streamCommit: commit(finalFromByte + 5),
    });
    f.child.emit("message", {
      type: "thread-output",
      threadId: launch.threadId,
      data: " tail",
      outputLength: 22,
      terminalInstanceId: streamGenerationId,
      streamCommit: commit(finalToByte),
    });
    await persistence.drain();
    expect(appends.join("")).toBe("hello tail");
    expect(committed.at(-1)).toBe(finalToByte);
    expect(
      f.requests.some(
        (message) =>
          (message as { control?: string }).control === "execd-output-ack" &&
          (message as { committedHighWaterByte?: number }).committedHighWaterByte === finalToByte,
      ),
    ).toBe(true);
  });

  it("does not recollect a final record once the ledger covers its end", async () => {
    const operationId = randomUUID();
    const generation = operationId;
    const leaseId = randomUUID();
    const streamGenerationId = randomUUID();
    const f = fixture({
      recoverExecutorSession: async () => ({
        session: recoveredFinalSession(),
        ledger: { highWaterByte: 14, streamGenerationId, rootId: journal.authority.rootId },
      }),
    });
    void (
      f.client as unknown as { executorAuthority(child: unknown): Promise<unknown> }
    ).executorAuthority(f.child);
    await negotiate(f, {
      witness: 1,
      items: [
        finalRecordItem({
          operationId,
          generation,
          leaseId,
          finalFromByte: 4,
          finalToByte: 14,
        }),
      ],
    });
    const handshake = (f.client as unknown as { executorHandshake: { promise: Promise<unknown> } })
      .executorHandshake;
    await expect(handshake.promise).resolves.toEqual(expect.any(String));
    expect(f.requests).toHaveLength(3);
    expect(f.requests.some((request) => request.payload.action === "collect-final")).toBe(false);
  });

  it("collects the full final range when no stream ledger row exists", async () => {
    const operationId = randomUUID();
    const generation = operationId;
    const leaseId = randomUUID();
    const f = fixture({
      recoverExecutorSession: async () => ({ session: recoveredFinalSession() }),
    });
    void (
      f.client as unknown as { executorAuthority(child: unknown): Promise<unknown> }
    ).executorAuthority(f.child);
    await negotiate(f, {
      witness: 1,
      items: [
        finalRecordItem({
          operationId,
          generation,
          leaseId,
          finalFromByte: 9,
          finalToByte: 21,
          exitCode: 7,
        }),
      ],
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const collect = f.requests[3]!.payload;
    expect(collect).toMatchObject({
      action: "collect-final",
      committedHighWaterByte: 9,
      finalToByte: 21,
      exitCode: 7,
    });
    expect(typeof (collect as { streamGenerationId: string }).streamGenerationId).toBe("string");
    expect((collect as { streamGenerationId: string }).streamGenerationId).not.toBe("");
    f.reply(f.requests[3]!, { version: 2, collected: true });
  });

  it("keeps a rejected re-adoption reconciling without blocking unrelated work", async () => {
    const first = fixture();
    const operationId = randomUUID();
    const starting = start(first.client, operationId);
    const peer = await negotiate(first);
    await vi.waitFor(() => expect(first.requests).toHaveLength(4));
    first.reply(
      first.requests[3]!,
      startedExecutor(operationId, launch.threadId, journal.authority.rootId),
    );
    await starting;
    const claim = journal.getClaim(operationId)!;
    first.child.connected = false;
    first.child.emit("close", 0);
    const second = fixture({
      recoverExecutorSession: async () => ({
        session: {
          threadId: launch.threadId,
          agentKind: launch.agentKind,
          projectLocation: launch.projectLocation,
          config: launch.config,
          status: "working",
          attention: "working",
          canResumeWithConfig: false,
          scrollback: "",
          outputLength: 0,
        },
      }),
    });
    await negotiate(second, {
      storeId: peer.executorStoreId,
      highest: peer.offered.rootEpoch,
      witness: 1,
      items: [
        {
          operationId,
          executionGenerationId: operationId,
          operationSeq: 1,
          leaseId: claim.leaseId!,
          scopeKey: launch.threadId,
          state: "orphaned",
          pid: 321,
          creationTicks: "132741234567890123",
          jobName: `Local\\poracode-execd-${journal.authority.rootId}-${operationId}`,
          remainingLeaseMs: 29_000,
          exitCode: null,
          finalFromByte: null,
          finalToByte: null,
          proof: null,
        },
      ],
    });
    await vi.waitFor(() => expect(second.requests).toHaveLength(4));
    const reAdoption = second.requests[3]!;
    const reAdoptionId = (reAdoption.payload.request as { operationId: string }).operationId;
    second.child.emit("message", {
      replyTo: reAdoption.id,
      ok: false,
      error: "Executor re-adoption was rejected.",
    });
    const handshake = (
      second.client as unknown as { executorHandshake: { promise: Promise<unknown> } }
    ).executorHandshake;
    await expect(handshake.promise).resolves.toBe(peer.executorInstanceId);
    expect(journal.getClaim(operationId)?.state).toBe("reconciling");
    expect(journal.getOperation(reAdoptionId)?.state).toBe("ambiguous");
    const unrelated = second.client.call("startThread", { ...launch, threadId: "unrelated" });
    await vi.waitFor(() => expect(second.requests).toHaveLength(5));
    second.reply(second.requests[4]!, { threadId: "unrelated" });
    await expect(unrelated).resolves.toEqual({ threadId: "unrelated" });
  });

  it("reconnects a lost pipe within the same supervisor using a fresh incarnation", async () => {
    const f = fixture({
      recoverExecutorSession: async () => ({
        session: {
          threadId: launch.threadId,
          agentKind: launch.agentKind,
          projectLocation: launch.projectLocation,
          config: launch.config,
          status: "working",
          attention: "working",
          canResumeWithConfig: false,
          scrollback: "",
          outputLength: 0,
        },
      }),
    });
    const operationId = randomUUID();
    const starting = start(f.client, operationId);
    const peer = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    f.reply(
      f.requests[3]!,
      startedExecutor(operationId, launch.threadId, journal.authority.rootId),
    );
    await starting;
    const claim = journal.getClaim(operationId)!;
    f.child.emit("message", { kind: "execd-control-lost", version: 1 });
    expect(journal.getClaim(operationId)?.state).toBe("running");
    f.child.emit("message", { kind: "execd-control-lost", version: 2 });
    expect(journal.getClaim(operationId)?.state).toBe("reconciling");
    const recovery = (f.client as unknown as { executorHandshake: { promise: Promise<unknown> } })
      .executorHandshake.promise;
    await negotiate(f, {
      offset: 4,
      storeId: peer.executorStoreId,
      highest: peer.offered.rootEpoch,
      witness: 1,
      items: [
        {
          operationId,
          executionGenerationId: operationId,
          operationSeq: 1,
          leaseId: claim.leaseId!,
          scopeKey: launch.threadId,
          state: "orphaned",
          pid: 321,
          creationTicks: "132741234567890123",
          jobName: `Local\\poracode-execd-${journal.authority.rootId}-${operationId}`,
          remainingLeaseMs: 29_000,
          exitCode: null,
          finalFromByte: null,
          finalToByte: null,
          proof: null,
        },
      ],
    });
    expect(f.requests[4]!.payload).toMatchObject({
      action: "prepare",
      reconnect: true,
      incarnation: 2,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(8));
    const readopt = f.requests[7]!.payload.request as Extract<
      import("@/shared/contracts/execd").ExecdServiceRequest,
      { type: "readopt" }
    >;
    f.reply(f.requests[7]!, {
      version: 2,
      readopted: {
        v: 5,
        rootId: journal.authority.rootId,
        type: "readopted",
        operationId: readopt.operationId,
        operationSeq: readopt.operationSeq,
        executionGenerationId: operationId,
        leaseId: readopt.newLeaseId,
        streamGenerationId: readopt.streamGenerationId,
        retainedFromByte: 0,
        retainedToByte: 0,
        disconnectByte: 0,
        replayFromByte: 0,
        continuity: "replaced" as const,
        highestInputSeq: 0,
        cols: 80,
        rows: 24,
      },
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(9));
    f.reply(f.requests[8]!, { version: 2, attached: true });
    await expect(recovery).resolves.toBe(peer.executorInstanceId);
    expect(journal.getClaim(operationId)).toMatchObject({
      state: "running",
      leaseId: readopt.newLeaseId,
    });
    expect(f.child.connected).toBe(true);
  });

  function createProjectionThreads(): void {
    initDatabase(join(directory, "threads.sqlite"));
    dbUpsertProject(
      {
        id: "project",
        name: "Fixture",
        location: { kind: "windows", path: "C:\\repo" },
        createdAt: "2026-01-01T00:00:00Z",
      },
      0,
    );
    for (const [index, id] of [launch.threadId, "unrelated"].entries())
      dbUpsertThread(
        {
          id,
          projectId: "project",
          title: id,
          agentKind: "neutral",
          config: { model: "test" },
          status: "working",
          attention: "working",
          presentationMode: "terminal",
          canResumeWithConfig: true,
          archived: false,
          done: false,
          starred: false,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        index,
      );
  }

  it.each(["contradiction", "invalid", "before-commit", "after-commit"] as const)(
    "publishes inventory quarantine only after a committed %s",
    async (boundary) => {
      initDatabase(join(directory, "threads.sqlite"));
      try {
        dbUpsertProject(
          {
            id: "project",
            name: "Fixture",
            location: { kind: "windows", path: "C:\\repo" },
            createdAt: "2026-01-01T00:00:00Z",
          },
          0,
        );
        for (const [index, id] of ["blocked", "unrelated"].entries())
          dbUpsertThread(
            {
              id,
              projectId: "project",
              title: id,
              agentKind: "neutral",
              config: { model: "test" },
              status: "working",
              attention: "working",
              presentationMode: "terminal",
              canResumeWithConfig: true,
              archived: false,
              done: false,
              starred: false,
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
            index,
          );
        const published: SupervisorEvent[] = [];
        const onExecutionCustodyChanged = vi.fn<
          NonNullable<SupervisorClientOptions["onExecutionCustodyChanged"]>
        >((scopes) => {
          published.push(
            ...refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id), scopes),
          );
        });
        const f = fixture({ onExecutionCustodyChanged });
        if (boundary === "before-commit" || boundary === "after-commit")
          fault = (point) => {
            if (point === `${boundary === "before-commit" ? "before" : "after"}-inventory-commit`)
              throw new Error("inventory fault");
          };
        const pending = start(f.client, randomUUID()).catch((error: unknown) => error);
        const item = (id: string, pid: number) => ({
          operationId: id,
          executionGenerationId: id,
          operationSeq: 1,
          leaseId: randomUUID(),
          scopeKey: "blocked",
          state: "running" as const,
          pid,
          creationTicks: String(pid),
          jobName: `Local\\poracode-execd-${journal.authority.rootId}-${id}`,
          exitCode: null,
          finalFromByte: null,
          finalToByte: null,
          proof: null,
        });
        await negotiate(f, {
          witness: 1,
          items:
            boundary === "invalid"
              ? [{ ...item(randomUUID(), 301), operationSeq: 2 }]
              : [item(randomUUID(), 301), item(randomUUID(), 302)],
          stopAfterBarrier: true,
        });
        expect(await pending).toBeInstanceOf(Error);
        const committed = boundary === "contradiction" || boundary === "after-commit";
        const blockedEvent = expect.objectContaining({
          threadId: "blocked",
          status: "error",
          interruptedTurn: "restart",
        });
        // Provisioning, incarnation and executor registration commit without changing scopes.
        expect(onExecutionCustodyChanged).toHaveBeenCalledTimes(committed ? 4 : 3);
        expect(onExecutionCustodyChanged.mock.calls.slice(0, 3)).toEqual([[[]], [[]], [[]]]);
        expect(published).toEqual(committed ? [blockedEvent] : []);
        expect(dbGetThread("blocked")).toMatchObject(
          committed ? { status: "error", interruptedTurn: "restart" } : { status: "working" },
        );
        expect(journal.isScopeRecoveryBlocked("blocked")).toBe(committed);
        expect(refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id))).toEqual([]);
        expect(dbGetThread("unrelated")?.status).toBe("working");
      } finally {
        closeDatabase();
      }
    },
  );

  it.each(["named", "unnamed", "ensure", "controlled"] as const)(
    "blocks a %s launch after a global rollback even after a clean handshake",
    async (variant) => {
      const executorStoreId = randomUUID();
      const executorInstanceId = randomUUID();
      const root = journal.authority;
      const ready = {
        rootId: root.rootId,
        executorInstanceId,
        executorStoreId,
        highestAcceptedEpoch: root.rootEpoch,
        highestAdmittedOperationSeq: 0,
        pid: 123,
        bootId: randomUUID(),
      };
      journal.recordExecutorInstance(ready);
      journal.forgetExecutorInstance(executorInstanceId);
      expect(() =>
        journal.recordExecutorInstance({
          ...ready,
          executorInstanceId: randomUUID(),
          highestAcceptedEpoch: 0,
        }),
      ).toThrow(/rolled back/u);
      const f = fixture();
      const request =
        variant === "controlled"
          ? start(f.client, randomUUID())
          : f.client.call(
              variant === "ensure" ? "ensureThreadRunning" : "startThread",
              variant === "unnamed" ? unnamedLaunch : launch,
            );
      const pending = request.catch((error: unknown) => error);
      await negotiate(f, { highest: root.rootEpoch, storeId: executorStoreId });
      expect(await pending).toBeInstanceOf(Error);
      expect(f.requests).toHaveLength(3);
      expect(journal.isGloballyBlocked()).toBe(true);
    },
  );

  it.each(["named", "unnamed"] as const)(
    "allows an ordinary %s launch without executor custody evidence",
    async (variant) => {
      const f = fixture();
      const pending = f.client.call("startThread", variant === "named" ? launch : unnamedLaunch);
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      expect(f.requests[0]!.type).toBe("startThread");
      f.reply(f.requests[0]!, { threadId: "allocated-thread" });
      await expect(pending).resolves.toEqual({ threadId: "allocated-thread" });
      expect(journal.isGloballyBlocked()).toBe(false);
    },
  );

  it("refuses an old cancellation immediately when a rejected snapshot contains a live orphan", async () => {
    const executorStoreId = randomUUID();
    const executorInstanceId = randomUUID();
    const root = journal.authority;
    journal.recordExecutorInstance({
      rootId: root.rootId,
      executorInstanceId,
      executorStoreId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 0,
      pid: 123,
      bootId: randomUUID(),
    });
    journal.confirmExecutorEpochOpened({ ...root, executorInstanceId });
    const rejected = randomUUID();
    const entry = journal.prepareControlledLaunch({ operationId: rejected, launch });
    journal.markLaunchDispatching(rejected, executorInstanceId);
    journal.prepareRetirement(rejected);
    journal.markRetirementDispatching(rejected);
    journal.recordExecutorNotAdmitted(rejected, {
      executorInstanceId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
      launchEffectsFenced: true,
    });
    const prior = randomUUID();
    journal.prepareControlledLaunch({ operationId: prior, launch: { ...launch, threadId: "B" } });
    journal.rejectLaunchBeforeEffect(prior);
    journal.forgetExecutorInstance(executorInstanceId);
    const f = fixture();
    const recovery = f.client
      .call("startThread", { ...launch, threadId: "other" })
      .catch((e: unknown) => e);
    const orphan = randomUUID();
    const wrong = {
      operationId: rejected,
      executionGenerationId: rejected,
      leaseId: entry.claim.leaseId!,
      operationSeq: 1,
      state: "running" as const,
      scopeKey: launch.threadId,
      pid: 300,
      creationTicks: "100",
      jobName: `Local\\poracode-execd-${root.rootId}-${rejected}`,
      exitCode: null,
      finalFromByte: null,
      finalToByte: null,
      proof: null,
    };
    const live = {
      ...wrong,
      scopeKey: "B",
      pid: 301,
      creationTicks: "101",
      leaseId: randomUUID(),
      operationId: orphan,
      executionGenerationId: orphan,
      operationSeq: 2,
      jobName: `Local\\poracode-execd-${root.rootId}-${orphan}`,
    };
    await negotiate(f, {
      storeId: executorStoreId,
      highest: root.rootEpoch,
      witness: 2,
      items: [wrong, live],
      stopAfterBarrier: true,
    });
    expect(await recovery).toMatchObject({ message: expect.stringContaining("rejected launch") });
    await expect(
      f.client.call("controlThreadExecution", { version: 2, action: "cancel", operationId: prior }),
    ).rejects.toThrow(/contradicted/u);
  });

  it.each([
    "ready",
    "ready-store",
    "ready-epoch",
    "barrier",
    "store",
    "nonce",
    "malformed",
    "malformed-identity",
  ] as const)(
    "records only authenticated negotiation contradictions in %s across restart",
    async (phase) => {
      const first = fixture();
      const operationId = randomUUID();
      const starting = start(first.client, operationId);
      const peer = await negotiate(first);
      await vi.waitFor(() => expect(first.requests).toHaveLength(4));
      const cancelling = first.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(first.requests).toHaveLength(5));
      const result = { ...cancelled(operationId, true), executorOutcome: "not-admitted" };
      first.reply(first.requests[4]!, result);
      await cancelling;
      first.reply(first.requests[3]!, result);
      await starting;
      first.child.connected = false;
      first.child.emit("close", 0);

      const replacement = fixture();
      const recovering = replacement.client
        .call("startThread", { ...launch, threadId: "unrelated" })
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(replacement.requests).toHaveLength(1));
      const common = { v: 5, rootId: journal.authority.rootId };
      const prepare = replacement.requests[0]!;
      const provisioning = prepare.payload.provisioning as { executorInstanceId: string };
      const previous = prepare.payload.expected as {
        pid: number;
        creationTicks: string;
        bootId: string;
      };
      const readyStore = phase === "ready-store" ? randomUUID() : peer.executorStoreId;
      replacement.reply(replacement.requests[0]!, {
        version: 2,
        ready: {
          ...common,
          type: "service-ready",
          executorVersion: "0.5.0",
          protocolVersion: 5,
          platform: "win32",
          arch: process.arch,
          executorInstanceId: provisioning.executorInstanceId,
          executorStoreId: readyStore,
          highestAcceptedEpoch: phase === "ready-epoch" ? 0 : peer.offered.rootEpoch,
          highestAdmittedOperationSeq: phase === "ready" ? 0 : 1,
          pid: previous.pid,
          creationTicks: previous.creationTicks,
          bootId: previous.bootId,
          capabilities: [
            "windows-conpty-v2",
            "executor-inventory-v2",
            "epoch-barrier-v1",
            "named-job-custody-v1",
            "named-pipe-custody-v1",
            "mutual-hmac-v1",
            "lease-renewal-v1",
            "execution-readoption-v1",
            "stream-writeback-v1",
          ],
        },
      });
      {
        await vi.waitFor(() => {
          if (replacement.requests.length !== 2) throw new Error("Waiting for the barrier request");
        });
        replacement.reply(replacement.requests[1]!, {
          version: 2,
          barrier: {
            ...common,
            ...(replacement.requests[1]!.payload.authority as object),
            type: "barrier",
            ...(phase === "nonce" ? { serviceNonce: "c".repeat(48) } : {}),
            executorStoreId:
              phase === "store" || phase === "malformed-identity" ? randomUUID() : readyStore,
            highestAcceptedEpoch: peer.offered.rootEpoch,
            highestAdmittedOperationSeq: phase === "malformed" ? -1 : phase === "barrier" ? 0 : 1,
            items:
              phase === "malformed-identity"
                ? [
                    {
                      operationId: randomUUID(),
                      executionGenerationId: randomUUID(),
                      operationSeq: 2,
                      leaseId: randomUUID(),
                      scopeKey: "invalid",
                      state: "running",
                      pid: null,
                      creationTicks: null,
                      jobName: null,
                      remainingLeaseMs: null,
                      exitCode: null,
                      finalFromByte: null,
                      finalToByte: null,
                      proof: null,
                    },
                  ]
                : [],
          },
        });
      }
      expect(await recovering).toBeInstanceOf(Error);
      const contradicted =
        phase !== "nonce" && phase !== "malformed" && phase !== "malformed-identity";
      expect(journal.isScopeBlocked(launch.threadId)).toBe(contradicted);
      const cancel = (client: SupervisorClient) =>
        client
          .call("controlThreadExecution", { version: 2, action: "cancel", operationId })
          .catch((error: unknown) => error);
      const expected = contradicted
        ? { message: "Controlled retirement is contradicted by blocked execution custody." }
        : { confirmed: true };
      expect(await cancel(replacement.client)).toMatchObject(expected);
      journal.close();
      journal = ExecutionCustodyJournal.open({
        path: join(directory, "custody.sqlite"),
        ownerGeneration: randomUUID(),
        writerGeneration: randomUUID(),
      });
      expect(journal.isScopeBlocked(launch.threadId)).toBe(contradicted);
      expect(await cancel(fixture().client)).toMatchObject(expected);
    },
  );

  it.each([false, true])(
    "refuses cached cancellation for a process-linked rejected orphan (reopen=%s)",
    async (reopen) => {
      const executorInstanceId = randomUUID();
      const executorStoreId = randomUUID();
      const root = journal.authority;
      journal.recordExecutorInstance({
        rootId: root.rootId,
        executorInstanceId,
        executorStoreId,
        highestAcceptedEpoch: 0,
        highestAdmittedOperationSeq: 0,
        pid: 123,
        bootId: randomUUID(),
      });
      journal.confirmExecutorEpochOpened({ ...root, executorInstanceId });
      const operationId = randomUUID();
      const leaseId = journal.prepareControlledLaunch({ operationId, launch }).claim.leaseId!;
      journal.markLaunchDispatching(operationId, executorInstanceId);
      const job = (id: string) => `Local\\poracode-execd-${root.rootId}-${id}`;
      journal.recordExecutionIdentity({
        operationId,
        executorInstanceId,
        leaseId,
        pid: 321,
        creationTicks: "100",
        jobName: job(operationId),
      });
      journal.completeLaunch(operationId);
      journal.prepareRetirement(operationId);
      journal.markRetirementDispatching(operationId);
      journal.completeExecutorRetirement(operationId, {
        executorConfirmed: true,
        kernelEmpty: true,
        resourcesJoined: true,
        launchEffectsFenced: true,
        leaseId,
        executorInstanceId,
        operationSeq: 1,
      });
      const missing = randomUUID();
      journal.prepareControlledLaunch({
        operationId: missing,
        launch: { ...launch, threadId: "missing-a" },
      });
      journal.markLaunchDispatching(missing, executorInstanceId);
      journal.forgetExecutorInstance(executorInstanceId);
      const f = fixture();
      const recovery = f.client
        .call("startThread", { ...launch, threadId: "another" })
        .catch((error: unknown) => error);
      const old = {
        operationId,
        executionGenerationId: operationId,
        leaseId,
        operationSeq: 1,
        scopeKey: launch.threadId,
        pid: 321,
        creationTicks: "100",
        jobName: job(operationId),
        state: "retired" as const,
        proof: {
          executorConfirmed: true,
          kernelEmpty: true,
          resourcesJoined: true,
          launchEffectsFenced: true,
        } as const,
      };
      const orphan = randomUUID();
      const live = {
        ...old,
        operationId: orphan,
        executionGenerationId: orphan,
        leaseId: randomUUID(),
        operationSeq: 3,
        scopeKey: "orphan-b",
        jobName: job(orphan),
        state: "running" as const,
        exitCode: null,
        finalFromByte: null,
        finalToByte: null,
        proof: null,
      };
      await negotiate(f, {
        storeId: executorStoreId,
        highest: root.rootEpoch,
        witness: 3,
        items: [old, live],
        stopAfterBarrier: true,
      });
      expect(await recovery).toMatchObject({
        message: expect.stringContaining("cover its admission witness"),
      });
      if (reopen) {
        f.child.connected = false;
        f.child.emit("close", 0);
        journal.close();
        journal = ExecutionCustodyJournal.open({
          path: join(directory, "custody.sqlite"),
          ownerGeneration: randomUUID(),
          writerGeneration: randomUUID(),
        });
      }
      const client = reopen ? fixture().client : f.client;
      await expect(
        client.call("controlThreadExecution", { version: 2, action: "cancel", operationId }),
      ).rejects.toThrow(/contradicted/u);
    },
  );

  function witnessAndTakeOver() {
    const root = journal.authority;
    const storeId = randomUUID();
    const instance = randomUUID();
    journal.recordExecutorInstance({
      rootId: root.rootId,
      executorInstanceId: instance,
      executorStoreId: storeId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 0,
      pid: 123,
      bootId: randomUUID(),
    });
    const operationId = randomUUID();
    const claim = journal.prepareControlledLaunch({ operationId, launch }).claim;
    journal.close();
    journal = ExecutionCustodyJournal.open({
      path: join(directory, "custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    return { root, storeId, operationId, claim };
  }

  it.each([
    ["startThread", false],
    ["ensureThreadRunning", true],
  ] as const)(
    "reconciles before %s and refuses a contradicted cancellation (scope differs: %s)",
    async (procedure, differentScope) => {
      const old = witnessAndTakeOver();
      expect(journal.getClaim(old.operationId)?.state).toBe("retired");
      const f = fixture();
      const starting = f.client.call(procedure, launch).catch((error: unknown) => error);
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      await expect(
        f.client.call("controlThreadExecution", {
          version: 2,
          action: "cancel",
          operationId: old.operationId,
        }),
      ).resolves.toEqual(cancelled(old.operationId, true));
      await negotiate(f, {
        storeId: old.storeId,
        highest: old.root.rootEpoch,
        witness: 1,
        stopAfterBarrier: true,
        items: [
          {
            operationId: old.operationId,
            executionGenerationId: old.operationId,
            operationSeq: 1,
            leaseId: old.claim.leaseId!,
            scopeKey: differentScope ? "foreign-thread" : launch.threadId,
            state: "running",
            pid: 321,
            creationTicks: "132741234567890123",
            jobName: `Local\\poracode-execd-${old.root.rootId}-${old.operationId}`,
            exitCode: null,
            finalFromByte: null,
            finalToByte: null,
            proof: null,
          },
        ],
      });
      expect(await starting).toMatchObject({ message: expect.stringMatching(/contradicts/u) });
      expect(f.requests).toHaveLength(2);
      expect(f.requests.every((request) => request.type === "execution-authority-v1")).toBe(true);
      expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
      await expect(
        f.client.call("controlThreadExecution", {
          version: 2,
          action: "cancel",
          operationId: old.operationId,
        }),
      ).rejects.toThrow(/contradicted/u);
      await expect(
        f.client.call("reserveThreadExecution", {
          version: 1,
          action: "cancel",
          operationId: old.operationId,
          threadId: launch.threadId,
        }),
      ).rejects.toThrow(/contradicted/u);
      expect(f.requests).toHaveLength(2);
    },
  );

  it("holds an unrelated launch until the witnessed inventory is reconciled and opened", async () => {
    const old = witnessAndTakeOver();
    const f = fixture();
    const pending = f.client.call("startThread", { ...launch, threadId: "unrelated" });
    const peer = await negotiate(f, {
      storeId: old.storeId,
      highest: old.root.rootEpoch,
      stopAfterBarrier: true,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(3));
    expect(f.requests.every((request) => request.type === "execution-authority-v1")).toBe(true);
    f.reply(f.requests[2]!, {
      version: 2,
      opened: {
        v: 5,
        type: "opened",
        ...peer.offered,
      },
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    expect(f.requests[3]!.type).toBe("startThread");
    f.reply(f.requests[3]!, { threadId: "unrelated" });
    await expect(pending).resolves.toEqual({ threadId: "unrelated" });
  });

  it.each(["launch", "retirement"] as const)(
    "publishes a confirmed-false %s as recovery immediately after its journal commit",
    async (stage) => {
      createProjectionThreads();
      try {
        const published: SupervisorEvent[] = [];
        const f = fixture({
          onExecutionCustodyChanged: (scopes) => {
            published.push(
              ...refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id), scopes),
            );
          },
        });
        const operationId = randomUUID();
        const starting = start(f.client, operationId);
        const peer = await negotiate(f);
        await vi.waitFor(() => expect(f.requests).toHaveLength(4));
        if (stage === "retirement") {
          f.reply(
            f.requests[3]!,
            startedExecutor(operationId, launch.threadId, peer.offered.rootId),
          );
          await starting;
        }
        const pending =
          stage === "launch"
            ? starting
            : f.client.call("controlThreadExecution", {
                version: 2,
                action: "cancel",
                operationId,
              });
        const responseIndex = stage === "launch" ? 3 : 4;
        await vi.waitFor(() => expect(f.requests).toHaveLength(responseIndex + 1));
        f.reply(f.requests[responseIndex]!, cancelled(operationId, false));
        await expect(pending).resolves.toMatchObject({ confirmed: false });
        expect(journal.getClaim(operationId)?.state).toBe("reconciling");
        expect(dbGetThread(launch.threadId)).toMatchObject({ status: "error", attention: "error" });
        expect(dbGetThread("unrelated")?.status).toBe("working");
        expect(published).toEqual([
          expect.objectContaining({ threadId: launch.threadId, status: "error" }),
        ]);
      } finally {
        closeDatabase();
      }
    },
  );

  it("publishes exact no-admission release before an after-commit failure and retry", async () => {
    createProjectionThreads();
    try {
      const published: SupervisorEvent[] = [];
      const f = fixture({
        onExecutionCustodyChanged: (scopes) => {
          published.push(
            ...refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id), scopes),
          );
        },
      });
      const operationId = randomUUID();
      const starting = start(f.client, operationId);
      await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      f.reply(f.requests[3]!, cancelled(operationId, false));
      await starting;
      expect(dbGetThread(launch.threadId)?.status).toBe("error");

      const retiring = f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      expect(dbGetThread(launch.threadId)?.status).toBe("error");
      fault = (point) => {
        if (point === "after-retire-complete-commit") throw new Error("after commit");
      };
      f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: "not-admitted" });
      await expect(retiring).rejects.toThrow("after commit");
      expect(journal.getClaim(operationId)?.state).toBe("retired");
      expect(dbGetThread(launch.threadId)?.status).toBe("inactive");
      expect(published).toEqual([
        expect.objectContaining({ threadId: launch.threadId, status: "error" }),
        expect.objectContaining({ threadId: launch.threadId, status: "inactive" }),
      ]);
      fault = undefined;
      await expect(
        f.client.call("controlThreadExecution", { version: 2, action: "cancel", operationId }),
      ).resolves.toMatchObject({ confirmed: true });
      expect(f.requests).toHaveLength(5);
      expect(dbGetThread(launch.threadId)?.status).toBe("inactive");
      expect(published).toHaveLength(2);
    } finally {
      closeDatabase();
    }
  });

  it("publishes owner-loss recovery only once across the commit and reset sweep", async () => {
    createProjectionThreads();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    try {
      const published: SupervisorEvent[] = [];
      const f = fixture({
        onExecutionCustodyChanged: (scopes) => {
          published.push(
            ...refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id), scopes),
          );
        },
        onReset: () => {
          const events = inactivateLiveThreads((id) => journal.isScopeRecoveryBlocked(id));
          published.push(...events.inactiveEvents, ...events.blockedEvents);
        },
      });
      const operationId = randomUUID();
      const starting = start(f.client, operationId);
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      f.reply(f.requests[0]!, started(operationId));
      await starting;
      published.length = 0;
      f.child.connected = false;
      f.child.emit("close", 0);
      expect(
        published.filter((event) => "threadId" in event && event.threadId === launch.threadId),
      ).toEqual([expect.objectContaining({ type: "thread-state", status: "error" })]);
      expect(dbGetThread(launch.threadId)?.status).toBe("error");
    } finally {
      closeDatabase();
    }
  });

  it.each(["not-admitted", "not-attempted", "retired"] as const)(
    "confirms exact %s cancellation after host restart and clean inventory",
    async (outcome) => {
      const f = fixture();
      const operationId = randomUUID();
      const starting = start(f.client, operationId);
      const first = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const retiring = f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      const result = { ...cancelled(operationId, true), executorOutcome: outcome };
      f.reply(f.requests[4]!, result);
      await retiring;
      f.reply(f.requests[3]!, result);
      await starting;
      const claim = journal.getClaim(operationId)!;
      f.child.connected = false;
      f.child.emit("close", 0);
      const replacementChild = makeFakeChild();
      forkMock.mockReturnValue(replacementChild);
      await f.client.start();
      await expect(
        f.client.call("controlThreadExecution", {
          version: 2,
          action: "cancel",
          operationId,
        }),
      ).resolves.toEqual(cancelled(operationId, true));
      expect(replacementChild.send).not.toHaveBeenCalled();
      replacementChild.connected = false;
      replacementChild.emit("close", 0);
      journal.close();
      journal = ExecutionCustodyJournal.open({
        path: join(directory, "custody.sqlite"),
        ownerGeneration: randomUUID(),
        writerGeneration: randomUUID(),
      });
      const replacement = fixture();
      await expect(
        replacement.client.call("controlThreadExecution", {
          version: 2,
          action: "cancel",
          operationId,
        }),
      ).resolves.toEqual(cancelled(operationId, true));
      const pending = replacement.client.call("startThread", { ...launch, threadId: "unrelated" });
      const items: ExecutorInventoryEvidence["items"] =
        outcome === "not-attempted"
          ? []
          : [
              {
                operationId,
                executionGenerationId: operationId,
                operationSeq: 1,
                leaseId: claim.leaseId!,
                scopeKey: launch.threadId,
                state: outcome,
                pid: null,
                creationTicks: null,
                jobName: `Local\\poracode-execd-${first.offered.rootId}-${operationId}`,
                proof:
                  outcome === "retired"
                    ? {
                        executorConfirmed: true,
                        kernelEmpty: true,
                        resourcesJoined: true,
                        launchEffectsFenced: true,
                      }
                    : null,
              },
            ];
      await negotiate(replacement, {
        storeId: first.executorStoreId,
        highest: first.offered.rootEpoch,
        witness: outcome === "not-attempted" ? 0 : 1,
        items,
      });
      await vi.waitFor(() => expect(replacement.requests).toHaveLength(4));
      replacement.reply(replacement.requests[3]!, { threadId: "unrelated" });
      await pending;
      expect(journal.isScopeBlocked(launch.threadId)).toBe(false);
      await expect(
        replacement.client.call("reserveThreadExecution", {
          version: 1,
          action: "cancel",
          operationId,
          threadId: launch.threadId,
        }),
      ).resolves.toEqual({ ...cancelled(operationId, true), version: 1 });
      const successor = randomUUID();
      journal.prepareControlledLaunch({ operationId: successor, launch });
      expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
      await expect(
        replacement.client.call("controlThreadExecution", {
          version: 2,
          action: "cancel",
          operationId,
        }),
      ).resolves.toEqual(cancelled(operationId, true));
      journal.rejectLaunchBeforeEffect(successor);
    },
  );

  it("persists a rejected inventory contradiction across host restart", async () => {
    const f = fixture();
    const operationId = randomUUID();
    const starting = start(f.client, operationId);
    const first = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    const noAdmission = { ...cancelled(operationId, true), executorOutcome: "not-admitted" };
    f.reply(f.requests[4]!, noAdmission);
    await expect(retiring).resolves.toMatchObject(noAdmission);
    f.reply(f.requests[3]!, noAdmission);
    await expect(starting).resolves.toMatchObject(noAdmission);
    await expect(
      f.client.call("controlThreadExecution", { version: 2, action: "cancel", operationId }),
    ).resolves.toEqual(cancelled(operationId, true));
    const claim = journal.getClaim(operationId)!;
    f.child.connected = false;
    f.child.emit("close", 0);

    const replacement = makeFakeChild();
    const requests: Request[] = [];
    replacement.send.mockImplementation((message, callback) => {
      requests.push(message as Request);
      callback?.();
      return true;
    });
    forkMock.mockReturnValue(replacement);
    await f.client.start();
    const next = f.client
      .call("startThread", { ...launch, threadId: "inventory-probe" })
      .catch((error: unknown) => error);
    const second = {
      client: f.client,
      child: replacement,
      requests,
      reply: (request: Request, data: unknown) =>
        replacement.emit("message", { replyTo: request.id, ok: true, data }),
    };
    const peer = await negotiate(second, {
      storeId: first.executorStoreId,
      highest: first.offered.rootEpoch,
      witness: 1,
      stopAfterBarrier: true,
      items: [
        {
          operationId,
          executionGenerationId: operationId,
          operationSeq: 1,
          leaseId: claim.leaseId!,
          scopeKey: launch.threadId,
          state: "running",
          pid: 321,
          creationTicks: "132741234567890123",
          jobName: `Local\\poracode-execd-${first.offered.rootId}-${operationId}`,
          exitCode: null,
          finalFromByte: null,
          finalToByte: null,
          proof: null,
        },
      ],
    });
    expect(await next).toMatchObject({
      message: "Executor inventory contradicts a rejected launch",
    });
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(journal.isScopeBlocked("unrelated")).toBe(false);
    await expect(
      f.client.call("controlThreadExecution", { version: 2, action: "cancel", operationId }),
    ).rejects.toThrow("contradicted");
    await expect(
      f.client.call("reserveThreadExecution", {
        version: 1,
        action: "cancel",
        operationId,
        threadId: launch.threadId,
      }),
    ).rejects.toThrow("contradicted");

    replacement.connected = false;
    replacement.emit("close", 0);
    journal.close();
    journal = ExecutionCustodyJournal.open({
      path: join(directory, "custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    const restarted = fixture();
    const recovery = restarted.client
      .call("startThread", { ...launch, threadId: "recovery-probe" })
      .catch((error: unknown) => error);
    await negotiate(restarted, {
      storeId: first.executorStoreId,
      highest: peer.offered.rootEpoch,
      witness: 1,
      stopAfterBarrier: true,
      items: [
        {
          operationId,
          executionGenerationId: operationId,
          operationSeq: 1,
          leaseId: claim.leaseId!,
          scopeKey: launch.threadId,
          state: "not-admitted",
          pid: null,
          creationTicks: null,
          jobName: `Local\\poracode-execd-${first.offered.rootId}-${operationId}`,
          exitCode: null,
          finalFromByte: null,
          finalToByte: null,
          proof: null,
        },
      ],
    });
    expect(await recovery).toMatchObject({
      message: "Executor inventory contradicts previously witnessed rows",
    });
    await expect(
      restarted.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      }),
    ).rejects.toThrow("contradicted");
  });

  it("confirms a pre-dispatch rejection after a clean inventory reconciles", async () => {
    const old = witnessAndTakeOver();
    const f = fixture();
    const pending = f.client.call("startThread", { ...launch, threadId: "unrelated" });
    await negotiate(f, { storeId: old.storeId, highest: old.root.rootEpoch });
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    f.reply(f.requests[3]!, { threadId: "unrelated" });
    await pending;
    await expect(
      f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId: old.operationId,
      }),
    ).resolves.toEqual(cancelled(old.operationId, true));
  });

  it.each([
    ["startThread", "retired"],
    ["ensureThreadRunning", "retired"],
    ["startThread", "running"],
    ["ensureThreadRunning", "running"],
  ] as const)(
    "reconciles an already claimed scope before %s when inventory is %s",
    async (procedure, state) => {
      const operationId = randomUUID();
      const onExecutionCustodyChanged = vi.fn<() => string | undefined>(
        () => journal.getClaim(operationId)?.state,
      );
      const f = fixture({ onExecutionCustodyChanged });
      const starting = start(f.client, operationId);
      const first = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      f.reply(f.requests[3]!, startedExecutor(operationId, launch.threadId, first.offered.rootId));
      await starting;
      const claim = journal.getClaim(operationId)!;
      f.child.connected = false;
      f.child.emit("close", 0);
      expect(onExecutionCustodyChanged).toHaveLastReturnedWith("reconciling");
      onExecutionCustodyChanged.mockClear();

      const replacement = makeFakeChild();
      const requests: Request[] = [];
      replacement.send.mockImplementation((message, callback) => {
        requests.push(message as Request);
        callback?.();
        return true;
      });
      forkMock.mockReturnValue(replacement);
      await f.client.start();
      const next = f.client.call(procedure, launch).catch((error: unknown) => error);
      const second = {
        client: f.client,
        child: replacement,
        requests,
        reply: (request: Request, data: unknown) =>
          replacement.emit("message", { replyTo: request.id, ok: true, data }),
      };
      await negotiate(second, {
        storeId: first.executorStoreId,
        highest: first.offered.rootEpoch,
        witness: 1,
        items: [
          {
            operationId,
            executionGenerationId: operationId,
            operationSeq: 1,
            leaseId: claim.leaseId!,
            scopeKey: launch.threadId,
            state,
            pid: 321,
            creationTicks: "132741234567890123",
            jobName: `Local\\poracode-execd-${first.offered.rootId}-${operationId}`,
            proof:
              state === "retired"
                ? {
                    executorConfirmed: true,
                    kernelEmpty: true,
                    resourcesJoined: true,
                    launchEffectsFenced: true,
                  }
                : null,
          },
        ],
      });
      expect(onExecutionCustodyChanged).toHaveReturnedWith(
        state === "retired" ? "retired" : "reconciling",
      );
      await vi.waitFor(() => expect(requests).toHaveLength(state === "retired" ? 4 : 3));
      if (state === "retired") second.reply(requests[3]!, { threadId: launch.threadId });
      expect(await next).toMatchObject(
        state === "retired"
          ? { threadId: launch.threadId }
          : { message: "Execution scope is already claimed or quarantined by controlled custody." },
      );
      expect(requests.at(-1)?.type).toBe(
        state === "retired" ? procedure : "execution-authority-v1",
      );
    },
  );

  it("retains and retries a lost owner when the journal write is locked", async () => {
    initDatabase(join(directory, "threads.sqlite"));
    try {
      dbUpsertProject(
        {
          id: "project",
          name: "Fixture",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: "2026-01-01T00:00:00Z",
        },
        0,
      );
      dbUpsertThread(
        {
          id: launch.threadId,
          projectId: "project",
          title: "Terminal",
          agentKind: "neutral",
          config: { model: "test" },
          status: "working",
          attention: "working",
          presentationMode: "terminal",
          canResumeWithConfig: true,
          archived: false,
          done: false,
          starred: false,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        0,
      );
      const published: SupervisorEvent[] = [];
      const reportError = vi.fn<NonNullable<SupervisorClientOptions["reportError"]>>();
      const f = fixture({
        reportError,
        onReset: () => {
          const events = inactivateLiveThreads((id) => journal.isScopeRecoveryBlocked(id));
          published.push(...events.inactiveEvents, ...events.blockedEvents);
        },
        onExecutionCustodyChanged: (scopes) => {
          published.push(
            ...refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id), scopes),
          );
        },
      });
      const operationId = randomUUID();
      const starting = start(f.client, operationId);
      const first = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      f.reply(f.requests[3]!, startedExecutor(operationId, launch.threadId, first.offered.rootId));
      await starting;
      const claim = journal.getClaim(operationId)!;
      expect(claim.state).toBe("running");
      published.length = 0;

      const journalDb = (journal as unknown as { db: Database.Database }).db;
      journalDb.pragma("busy_timeout = 0");
      const lock = new Database(
        join(directory, "custody.sqlite"),
        resolveBetterSqliteNativeBindingOptions(),
      );
      try {
        lock.exec("BEGIN IMMEDIATE");
        f.child.connected = false;
        f.child.emit("close", 0);
        expect(reportError).toHaveBeenCalledWith(
          expect.objectContaining({ code: "SQLITE_BUSY" }),
          expect.anything(),
        );
        expect(journal.getClaim(operationId)?.state).toBe("running");
        const owners = (f.client as unknown as { controlledLaunchChildren: Map<string, unknown> })
          .controlledLaunchChildren;
        expect(owners.get(operationId)).toEqual({ child: f.child, scopeKey: launch.threadId });
        expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
        expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
        expect(dbGetThread(launch.threadId)?.status).toBe("error");
        expect(published).toEqual([
          expect.objectContaining({ threadId: launch.threadId, status: "error" }),
        ]);
        expect(refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id))).toEqual([]);
      } finally {
        lock.exec("ROLLBACK");
        lock.close();
      }

      const replacement = makeFakeChild();
      const requests: Request[] = [];
      replacement.send.mockImplementation((message, callback) => {
        requests.push(message as Request);
        callback?.();
        return true;
      });
      forkMock.mockReturnValue(replacement);
      await f.client.start();
      const next = f.client.call("startThread", launch);
      const second = {
        client: f.client,
        child: replacement,
        requests,
        reply: (request: Request, data: unknown) =>
          replacement.emit("message", { replyTo: request.id, ok: true, data }),
      };
      expect(journal.getClaim(operationId)?.state).toBe("reconciling");
      expect(
        (
          f.client as unknown as { controlledLaunchChildren: Map<string, unknown> }
        ).controlledLaunchChildren.has(operationId),
      ).toBe(false);
      expect(dbGetThread(launch.threadId)?.status).toBe("error");
      await negotiate(second, {
        storeId: first.executorStoreId,
        highest: first.offered.rootEpoch,
        witness: 1,
        items: [
          {
            operationId,
            executionGenerationId: operationId,
            operationSeq: 1,
            leaseId: claim.leaseId!,
            scopeKey: launch.threadId,
            state: "retired",
            pid: 321,
            creationTicks: "132741234567890123",
            jobName: `Local\\poracode-execd-${first.offered.rootId}-${operationId}`,
            proof: {
              executorConfirmed: true,
              kernelEmpty: true,
              resourcesJoined: true,
              launchEffectsFenced: true,
            },
          },
        ],
      });
      await vi.waitFor(() => expect(requests).toHaveLength(4));
      second.reply(requests[3]!, { threadId: launch.threadId });
      await expect(next).resolves.toEqual({ threadId: launch.threadId });
      expect(journal.getClaim(operationId)?.state).toBe("retired");
      expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(false);
      expect(dbGetThread(launch.threadId)?.status).toBe("inactive");
      expect(published.at(-1)).toMatchObject({ threadId: launch.threadId, status: "inactive" });
    } finally {
      closeDatabase();
    }
  });

  it("fails closed with a witnessed store when executor service is unavailable", async () => {
    witnessAndTakeOver();
    const f = fixture();
    const pending = f.client.call("startThread", launch).catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, { version: 2, unavailable: true });
    expect(await pending).toMatchObject({ message: expect.stringMatching(/unavailable/u) });
    expect(f.requests).toHaveLength(1);
  });

  it("keeps the first non-executor fallback when no executor store was witnessed", async () => {
    const f = fixture(),
      operationId = randomUUID(),
      pending = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, { version: 2, unavailable: true });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    expect(f.requests[1]!.type).toBe("controlThreadExecution");
    f.reply(f.requests[1]!, started(operationId));
    await expect(pending).resolves.toEqual(started(operationId));
    expect(journal.getExecutorWitness()).toBeUndefined();
  });

  it("reconciles an authenticated service before admitting an executor launch", async () => {
    const operationId = randomUUID(),
      f = fixture();
    const pending = start(f.client, operationId);
    const peer = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const request = f.requests[3]!;
    expect(request.payload.executionIdentity).toMatchObject({
      operationSeq: 1,
      executionGenerationId: operationId,
      scopeKey: launch.threadId,
    });
    expect(journal.getScopeClaim(launch.threadId)).toMatchObject({
      rootEpoch: peer.offered.rootEpoch,
      executorInstanceId: peer.executorInstanceId,
    });
    f.reply(request, startedExecutor(operationId, launch.threadId, peer.offered.rootId));
    await pending;
    expect(journal.getScopeClaim(launch.threadId)).toMatchObject({
      state: "running",
      pid: 321,
      creationTicks: "132741234567890123",
    });
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    await expect(start(f.client, operationId)).rejects.toThrow(
      /already dispatched|already claimed|retired/u,
    );
    expect(f.requests).toHaveLength(4);
  });

  it("does not advance the executor witness when started identity validation fails", async () => {
    const operationId = randomUUID(),
      f = fixture(),
      pending = start(f.client, operationId);
    const peer = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const invalid = startedExecutor(operationId, launch.threadId, peer.offered.rootId);
    invalid.executorEvidence.jobName = "Local\\foreign-job";
    f.reply(f.requests[3]!, invalid);
    await expect(pending).rejects.toThrow("does not match the dispatched claim");
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
    expect(journal.getClaim(operationId)?.pid).toBeNull();
    await expect(start(f.client, randomUUID())).rejects.toThrow("admission is blocked");
  });

  it("uses v2 executor retirement proof for a v1 reservation and preserves its reply shape", async () => {
    const operationId = randomUUID(),
      f = fixture(),
      starting = start(f.client, operationId);
    const peer = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    f.reply(f.requests[3]!, startedExecutor(operationId, launch.threadId, peer.offered.rootId));
    await starting;
    const retiring = f.client.call("reserveThreadExecution", {
      version: 1,
      action: "cancel",
      operationId,
      threadId: launch.threadId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    expect(f.requests[4]).toMatchObject({
      type: "controlThreadExecution",
      payload: { version: 2, action: "cancel", operationId },
    });
    const control = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: "retired" });
    await expect(retiring).resolves.toEqual({ ...cancelled(operationId, true), version: 1 });
    await expect(control).resolves.toEqual({
      ...cancelled(operationId, true),
      executorOutcome: "retired",
    });
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    const nextId = randomUUID(),
      next = start(f.client, nextId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(6));
    expect(f.requests[5]!.payload.executionIdentity).toMatchObject({ operationSeq: 2 });
    f.reply(f.requests[5]!, startedExecutor(nextId, launch.threadId, peer.offered.rootId));
    await next;
  });

  it.each(["not-admitted", "retired"] as const)(
    "recovers a failed executor launch with exact %s evidence",
    async (outcome) => {
      const operationId = randomUUID(),
        f = fixture(),
        starting = start(f.client, operationId);
      const peer = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const leaseId = journal.getClaim(operationId)!.leaseId;
      const record = vi.spyOn(
        journal,
        outcome === "not-admitted" ? "recordExecutorNotAdmitted" : "completeExecutorRetirement",
      );
      const errorCode =
        outcome === "not-admitted" ? HOST_RESOURCE_BUSY_CODE : THREAD_LAUNCH_FAILED_REFUSAL_CODE;
      const errorMessage =
        outcome === "not-admitted" ? "Host capacity is full" : "Provider launch failed";
      f.child.emit("message", {
        replyTo: f.requests[3]!.id,
        ok: false,
        error: errorMessage,
        errorCode,
        retryAfterMs: 1_000,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      expect(f.requests[4]).toMatchObject({
        type: "controlThreadExecution",
        payload: { version: 2, action: "cancel", operationId },
      });
      expect(journal.getClaim(operationId)?.state).toBe("retiring");
      f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: outcome });
      const error = await starting.catch((reason: unknown) => reason);
      expect(error).toMatchObject({
        message: errorMessage,
        code: errorCode,
        ...(outcome === "not-admitted" ? { retryAfterMs: 1_000 } : {}),
      });
      expect(
        outcome === "not-admitted"
          ? isHostResourceBusyError(error)
          : isThreadLaunchFailedRefusal(error),
      ).toBe(true);
      expect(record).toHaveBeenCalledExactlyOnceWith(
        operationId,
        expect.objectContaining({
          executorInstanceId: peer.executorInstanceId,
          operationSeq: 1,
          leaseId,
          launchEffectsFenced: true,
        }),
      );
      expect(journal.getOperation(operationId)?.state).toBe(
        outcome === "not-admitted" ? "rejected" : "completed",
      );
      expect(journal.getOperation(retirementOperationId(operationId))?.state).toBe("completed");
      expect(journal.getClaim(operationId)?.state).toBe("retired");
      expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
      const nextId = randomUUID(),
        next = start(f.client, nextId);
      await vi.waitFor(() => expect(f.requests).toHaveLength(6));
      expect(f.requests[5]!.payload.executionIdentity).toMatchObject({ operationSeq: 2 });
      f.reply(f.requests[5]!, startedExecutor(nextId, launch.threadId, peer.offered.rootId));
      await next;
    },
  );

  it.each(["unconfirmed", "missing outcome", "foreign operation", "foreign thread"] as const)(
    "keeps a failed executor launch ambiguous after %s cleanup",
    async (cleanup) => {
      const operationId = randomUUID(),
        f = fixture(),
        starting = start(f.client, operationId);
      await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      f.child.emit("message", { replyTo: f.requests[3]!.id, ok: false, error: "launch failed" });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      f.reply(f.requests[4]!, {
        ...cancelled(
          cleanup === "foreign operation" ? randomUUID() : operationId,
          cleanup !== "unconfirmed",
        ),
        ...(cleanup === "foreign thread" ? { threadId: "another-thread" } : {}),
        ...(cleanup !== "missing outcome" ? { executorOutcome: "retired" } : {}),
      });
      await expect(starting).rejects.toThrow("launch failed");
      expect(journal.getOperation(retirementOperationId(operationId))?.state).toBe("ambiguous");
      expect(journal.getClaim(operationId)?.state).toBe("reconciling");
      expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
      await expect(start(f.client, randomUUID())).rejects.toThrow("admission is blocked");
      expect(f.requests).toHaveLength(5);
    },
  );

  it("recovers executor launch errors through the controlled workspace bridge", async () => {
    const operationId = randomUUID(),
      f = fixture({
        prepareWorkspaceLaunch: () => ({
          owner: "owner",
          scope: {
            primaryLocation: launch.projectLocation,
            additionalDirectories: [],
            revision: 1,
          },
        }),
      }),
      starting = start(f.client, operationId);
    await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    expect(f.requests[3]!.payload.action).toBe("support");
    f.reply(f.requests[3]!, { version: 3, incarnation: randomUUID() });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    expect(f.requests[4]!.payload.action).toBe("launch");
    f.child.emit("message", { replyTo: f.requests[4]!.id, ok: false, error: "launch failed" });
    await vi.waitFor(() => expect(f.requests).toHaveLength(6));
    expect(f.requests[5]).toMatchObject({
      type: "controlThreadExecution",
      payload: { version: 2, action: "cancel", operationId },
    });
    f.reply(f.requests[5]!, { ...cancelled(operationId, true), executorOutcome: "not-admitted" });
    await expect(starting).rejects.toThrow("launch failed");
    expect(journal.getOperation(operationId)?.state).toBe("rejected");
    expect(journal.getClaim(operationId)?.state).toBe("retired");
  });

  it.each(["unavailable", "transport failure", "timeout"] as const)(
    "preserves the launch error when cleanup has a %s",
    async (failure) => {
      const operationId = randomUUID(),
        f = fixture(),
        starting = f.client.call(
          "controlThreadExecution",
          { version: 2, action: "start", operationId, launch },
          { requestTimeoutMs: 300 },
        );
      await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      if (failure === "transport failure") {
        f.child.send.mockImplementation((message, callback) => {
          f.requests.push(message as Request);
          callback?.(epipe());
          return false;
        });
      }
      const failed = starting.catch((error: unknown) => error);
      f.child.emit("message", { replyTo: f.requests[3]!.id, ok: false, error: "launch failed" });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      if (failure === "unavailable") {
        f.child.emit("message", {
          replyTo: f.requests[4]!.id,
          ok: false,
          error: "Unknown thread execution",
        });
      }
      expect(await failed).toMatchObject({ message: "launch failed" });
      expect(f.requests).toHaveLength(5);
      expect(journal.getOperation(retirementOperationId(operationId))?.state).toBe("ambiguous");
      expect(journal.getClaim(operationId)?.state).toBe("reconciling");
      expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
    },
  );

  it.each([
    ["child", "before"],
    ["executor", "before"],
    ["child", "during"],
    ["executor", "during"],
  ] as const)(
    "keeps launch cleanup ambiguous when the %s changes %s cancellation",
    async (owner, when) => {
      const operationId = randomUUID(),
        f = fixture(),
        starting = start(f.client, operationId);
      await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      f.child.emit("message", { replyTo: f.requests[3]!.id, ok: false, error: "launch failed" });
      if (when === "during") await vi.waitUntil(() => f.requests.length === 5);
      if (owner === "child") {
        f.child.connected = false;
        f.child.emit("close", 0);
      } else {
        const client = f.client as unknown as { executorBinding: { executorInstanceId: string } };
        client.executorBinding.executorInstanceId = randomUUID();
      }
      if (when === "during" && owner === "executor")
        f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: "retired" });
      await expect(starting).rejects.toThrow("launch failed");
      expect(f.requests).toHaveLength(when === "before" ? 4 : 5);
      expect(journal.getClaim(operationId)?.state).toBe("reconciling");
      expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq ?? 0).toBe(0);
    },
  );

  it.each(["in flight", "completed"] as const)(
    "does not duplicate a %s cancellation when the executor launch fails",
    async (state) => {
      const operationId = randomUUID(),
        f = fixture(),
        starting = start(f.client, operationId);
      await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const retiring = f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      if (state === "completed") {
        f.reply(f.requests[4]!, {
          ...cancelled(operationId, true),
          executorOutcome: "not-admitted",
        });
        await retiring;
      }
      f.child.emit("message", { replyTo: f.requests[3]!.id, ok: false, error: "launch failed" });
      await Promise.resolve();
      expect(f.requests).toHaveLength(5);
      if (state === "in flight")
        f.reply(f.requests[4]!, {
          ...cancelled(operationId, true),
          executorOutcome: "not-admitted",
        });
      await expect(retiring).resolves.toMatchObject({ confirmed: true });
      await expect(starting).rejects.toThrow("launch failed");
      expect(journal.getClaim(operationId)?.state).toBe("retired");
      expect(journal.getOperation(operationId)?.state).toBe("rejected");
      expect(f.requests).toHaveLength(5);
    },
  );

  it("does not attempt cleanup after an executor launch transport failure", async () => {
    const operationId = randomUUID(),
      f = fixture();
    f.child.send.mockImplementation((message, callback) => {
      const request = message as Request;
      f.requests.push(request);
      const fail = request.type === "controlThreadExecution" && request.payload.action === "start";
      callback?.(fail ? epipe() : undefined);
      return !fail;
    });
    const starting = start(f.client, operationId);
    await negotiate(f);
    await expect(starting).rejects.toThrow("write EPIPE");
    expect(f.requests).toHaveLength(4);
    expect(journal.getOperation(operationId)?.state).toBe("ambiguous");
    expect(journal.getClaim(operationId)?.state).toBe("reconciling");
    expect(journal.getOperation(retirementOperationId(operationId))).toBeUndefined();
  });

  it("does not attempt cleanup after an executor launch times out", async () => {
    const operationId = randomUUID(),
      f = fixture(),
      starting = f.client.call(
        "controlThreadExecution",
        { version: 2, action: "start", operationId, launch },
        { requestTimeoutMs: 300 },
      );
    await negotiate(f);
    await expect(starting).rejects.toThrow('Supervisor request "controlThreadExecution" timed out');
    expect(f.requests).toHaveLength(4);
    expect(journal.getOperation(operationId)?.state).toBe("ambiguous");
    expect(journal.getClaim(operationId)?.state).toBe("reconciling");
    expect(journal.getOperation(retirementOperationId(operationId))).toBeUndefined();
  });

  it.each(["not-admitted", "retired"] as const)(
    "passes exact %s evidence to the required atomic journal operation",
    async (outcome) => {
      const operationId = randomUUID(),
        f = fixture(),
        starting = start(f.client, operationId);
      const peer = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const method =
        outcome === "not-admitted" ? "recordExecutorNotAdmitted" : "completeExecutorRetirement";
      const record = vi.fn<() => never>(() => {
        throw new Error("journal fixture stopped before commit");
      });
      Object.defineProperty(journal, method, { configurable: true, value: record });
      const retiring = f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      const leaseId = journal.getClaim(operationId)!.leaseId;
      f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: outcome });
      await expect(retiring).rejects.toThrow("journal fixture stopped before commit");
      expect(record).toHaveBeenCalledExactlyOnceWith(
        operationId,
        expect.objectContaining({
          executorInstanceId: peer.executorInstanceId,
          operationSeq: 1,
          leaseId,
          launchEffectsFenced: true,
        }),
      );
      expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
      expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
      f.reply(f.requests[3]!, { ...cancelled(operationId, true), executorOutcome: outcome });
      await expect(starting).rejects.toThrow("not durably recorded");
    },
  );

  it.each(["foreign operation", "foreign executor"] as const)(
    "rejects a retirement reply with %s even when it claims executor proof",
    async (foreign) => {
      const operationId = randomUUID(),
        f = fixture(),
        starting = start(f.client, operationId);
      const peer = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      f.reply(f.requests[3]!, startedExecutor(operationId, launch.threadId, peer.offered.rootId));
      await starting;
      const retiring = f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      if (foreign === "foreign executor") {
        const client = f.client as unknown as { executorBinding: { executorInstanceId: string } };
        client.executorBinding.executorInstanceId = randomUUID();
      }
      f.reply(f.requests[4]!, {
        ...cancelled(foreign === "foreign operation" ? randomUUID() : operationId, true),
        executorOutcome: "retired",
      });
      await expect(retiring).rejects.toThrow("could not be confirmed");
      expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
      expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    },
  );

  it.each(["not-admitted", "retired"] as const)(
    "fails closed when the atomic journal operation for %s is unavailable",
    async (outcome) => {
      const method =
        outcome === "not-admitted" ? "recordExecutorNotAdmitted" : "completeExecutorRetirement";
      const target = journal as unknown as Record<string, unknown>;
      const original = target[method];
      target[method] = () => {
        throw new Error("journal integration is unavailable");
      };
      const operationId = randomUUID(),
        f = fixture(),
        starting = start(f.client, operationId);
      await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const retiring = f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: outcome });
      await expect(retiring).rejects.toThrow("journal integration is unavailable");
      target[method] = original;
      expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
      expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
      f.reply(f.requests[3]!, { ...cancelled(operationId, true), executorOutcome: outcome });
      await expect(starting).rejects.toThrow("not durably recorded");
      await expect(start(f.client, randomUUID())).rejects.toThrow("admission is blocked");
    },
  );

  it("rejects a rolled-back admission witness before dispatch", async () => {
    const root = journal.authority,
      storeId = randomUUID(),
      instance = randomUUID();
    journal.recordExecutorInstance({
      rootId: root.rootId,
      executorInstanceId: instance,
      executorStoreId: storeId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 4,
      pid: 123,
      bootId: randomUUID(),
    });
    journal.forgetExecutorInstance(instance);
    const f = fixture(),
      operationId = randomUUID(),
      pending = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    const base = { v: 5, rootId: root.rootId };
    const executorInstanceId = (
      f.requests[0]!.payload.provisioning as { executorInstanceId: string }
    ).executorInstanceId;
    f.reply(f.requests[0]!, {
      version: 2,
      ready: {
        ...base,
        type: "service-ready",
        executorVersion: "0.5.0",
        protocolVersion: 5,
        platform: "win32",
        arch: process.arch,
        pid: 123,
        creationTicks: "132741234567890001",
        bootId: randomUUID(),
        executorInstanceId,
        executorStoreId: storeId,
        highestAcceptedEpoch: 0,
        highestAdmittedOperationSeq: 3,
        capabilities: [
          "windows-conpty-v2",
          "executor-inventory-v2",
          "epoch-barrier-v1",
          "named-job-custody-v1",
          "named-pipe-custody-v1",
          "mutual-hmac-v1",
          "lease-renewal-v1",
          "execution-readoption-v1",
          "stream-writeback-v1",
        ],
      },
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    f.reply(f.requests[1]!, {
      version: 2,
      barrier: {
        ...base,
        ...(f.requests[1]!.payload.authority as object),
        type: "barrier",
        executorStoreId: storeId,
        highestAcceptedEpoch: 0,
        highestAdmittedOperationSeq: 3,
        items: [],
      },
    });
    await expect(pending).rejects.toThrow(/rolled back/u);
    expect(journal.getOperation(operationId)).toBeUndefined();
    expect(f.requests).toHaveLength(2);
  });

  it("refuses a barrier witness that omits its admitted execution", async () => {
    const root = journal.authority,
      storeId = randomUUID(),
      instance = randomUUID(),
      oldOperation = randomUUID();
    journal.recordExecutorInstance({
      rootId: root.rootId,
      executorInstanceId: instance,
      executorStoreId: storeId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 0,
      pid: 123,
      bootId: randomUUID(),
    });
    journal.confirmExecutorEpochOpened({
      rootId: root.rootId,
      rootEpoch: root.rootEpoch,
      authorityInstanceId: root.authorityInstanceId,
      executorInstanceId: instance,
    });
    journal.prepareControlledLaunch({
      operationId: oldOperation,
      executionGenerationId: oldOperation,
      launch,
    });
    journal.markLaunchDispatching(oldOperation, instance);
    journal.markLaunchAmbiguous(oldOperation);
    journal.forgetExecutorInstance(instance);
    const f = fixture(),
      operationId = randomUUID(),
      pending = start(f.client, operationId).catch((error: unknown) => error);
    const peer = await negotiate(f, {
      storeId,
      highest: root.rootEpoch,
      witness: 1,
      stopAfterBarrier: true,
    });
    expect(peer.offered.rootEpoch).toBeGreaterThan(root.rootEpoch);
    expect(await pending).toMatchObject({
      message: "Executor inventory does not cover its admission witness",
    });
    expect(journal.getOperation(oldOperation)?.state).toBe("ambiguous");
    expect(f.requests).toHaveLength(2);
  });

  it("serializes executor starts so operation sequences cannot overtake", async () => {
    const f = fixture(),
      firstId = randomUUID(),
      secondId = randomUUID();
    const first = start(f.client, firstId);
    const second = f.client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId: secondId,
      launch: { ...launch, threadId: "another-thread" },
    });
    const peer = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const one = f.requests[3]!;
    expect((one.payload.executionIdentity as { operationSeq: number }).operationSeq).toBe(1);
    await Promise.resolve();
    expect(f.requests).toHaveLength(4);
    const firstPayload = one.payload as { operationId: string; launch: { threadId: string } };
    f.reply(
      one,
      startedExecutor(firstPayload.operationId, firstPayload.launch.threadId, peer.offered.rootId),
    );
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    const two = f.requests[4]!;
    expect((two.payload.executionIdentity as { operationSeq: number }).operationSeq).toBe(2);
    const secondPayload = two.payload as { operationId: string; launch: { threadId: string } };
    f.reply(
      two,
      startedExecutor(
        secondPayload.operationId,
        secondPayload.launch.threadId,
        peer.offered.rootId,
      ),
    );
    await Promise.all([first, second]);
  });

  it.each(["revoked", "owner changed", "scope changed", "new grant"] as const)(
    "rechecks a queued workspace launch when its grant is %s",
    async (change) => {
      const firstId = randomUUID(),
        secondId = randomUUID();
      const initial = {
        owner: "owner",
        scope: { primaryLocation: launch.projectLocation, additionalDirectories: [], revision: 1 },
      };
      let selection: typeof initial | undefined = change === "new grant" ? undefined : initial;
      const reader = vi.fn<NonNullable<SupervisorClientOptions["prepareWorkspaceLaunch"]>>(
        (input) => (input.threadId === "queued-thread" ? selection : undefined),
      );
      const f = fixture({ prepareWorkspaceLaunch: reader });
      const first = start(f.client, firstId);
      const peer = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const second = f.client.call("controlThreadExecution", {
        version: 2,
        action: "start",
        operationId: secondId,
        launch: { ...launch, threadId: "queued-thread" },
      });
      const rejected = second.catch((error: unknown) => error);
      const waitForSupport = async () => {
        await vi.waitFor(() => expect(f.requests).toHaveLength(5));
        expect(f.requests[4]!.payload.action).toBe("support");
        f.reply(f.requests[4]!, { version: 3, incarnation: randomUUID() });
        await vi.waitFor(() =>
          expect(
            reader.mock.calls.filter(([input]) => input.threadId === "queued-thread"),
          ).toHaveLength(3),
        );
      };
      const waitForSelection = async () => {
        await vi.waitFor(() =>
          expect(reader.mock.calls.some(([input]) => input.threadId === "queued-thread")).toBe(
            true,
          ),
        );
      };
      await (change === "new grant" ? waitForSelection() : waitForSupport());
      if (change === "revoked") selection = undefined;
      else if (change === "owner changed") selection = { ...initial, owner: "replacement" };
      else if (change === "scope changed") initial.scope.revision = 2;
      else selection = initial;
      f.reply(f.requests[3]!, startedExecutor(firstId, launch.threadId, peer.offered.rootId));
      await first;
      expect(await rejected).toMatchObject({ name: "WorkspaceLaunchUnavailableError" });
      expect(journal.getOperation(secondId)).toBeUndefined();
      expect(f.requests.filter((request) => request.payload.operationId === secondId)).toHaveLength(
        0,
      );
    },
  );

  it.each(
    (["controlThreadExecution", "reserveThreadExecution"] as const).flatMap((procedure) =>
      (["confirmed", "unconfirmed", "failed"] as const).map((outcome) => ({ procedure, outcome })),
    ),
  )(
    "fences a queued start before $outcome $procedure cancellation without waiting for admission",
    async ({ procedure, outcome }) => {
      const firstId = randomUUID(),
        secondId = randomUUID();
      const reader = vi.fn<NonNullable<SupervisorClientOptions["prepareWorkspaceLaunch"]>>(
        () => undefined,
      );
      const f = fixture({ prepareWorkspaceLaunch: reader });
      const first = start(f.client, firstId);
      const peer = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const queuedLaunch = { ...launch, threadId: "queued-thread" };
      const preparing = f.client.call("reserveThreadExecution", {
        version: 1,
        action: "prepare",
        operationId: secondId,
        threadId: queuedLaunch.threadId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      f.reply(f.requests[4]!, {
        version: 1,
        operationId: secondId,
        threadId: queuedLaunch.threadId,
        state: "prepared",
      });
      await preparing;
      const startQueued = () =>
        f.client.call("controlThreadExecution", {
          version: 2,
          action: "start",
          operationId: secondId,
          launch: queuedLaunch,
        });
      const queued = startQueued().catch((error: unknown) => error);
      await vi.waitFor(() =>
        expect(reader.mock.calls.some(([input]) => input.threadId === "queued-thread")).toBe(true),
      );
      await expect(
        f.client.call("reserveThreadExecution", {
          version: 1,
          action: "cancel",
          operationId: secondId,
          threadId: "wrong-thread",
        }),
      ).rejects.toThrow(/scope/u);
      const cancellation =
        procedure === "controlThreadExecution"
          ? f.client.call(procedure, { version: 2, action: "cancel", operationId: secondId })
          : f.client.call(procedure, {
              version: 1,
              action: "cancel",
              operationId: secondId,
              threadId: "queued-thread",
            });
      await vi.waitFor(() => expect(f.requests).toHaveLength(6));
      expect(f.requests[5]).toMatchObject({
        type: procedure,
        payload: { action: "cancel", operationId: secondId },
      });
      await expect(startQueued()).rejects.toThrow("cancelled before dispatch");
      if (outcome === "failed")
        f.child.emit("message", { replyTo: f.requests[5]!.id, ok: false, error: "cancel failed" });
      else
        f.reply(f.requests[5]!, {
          ...cancelled(secondId, outcome === "confirmed"),
          threadId: "queued-thread",
          version: procedure === "reserveThreadExecution" ? 1 : 2,
        });
      const cancellationResult = await cancellation.catch((error: unknown) => error);
      expect(cancellationResult).toMatchObject(
        outcome === "failed"
          ? { message: "cancel failed" }
          : { confirmed: outcome === "confirmed", threadId: "queued-thread" },
      );
      f.reply(f.requests[3]!, startedExecutor(firstId, launch.threadId, peer.offered.rootId));
      await first;
      expect(await queued).toMatchObject({
        message: "Controlled launch was cancelled before dispatch.",
      });
      await expect(startQueued()).rejects.toThrow("cancelled before dispatch");
      expect(journal.getOperation(secondId)).toBeUndefined();
      expect(f.requests).toHaveLength(6);
    },
  );

  it("keeps later executor admission closed when a cancelled dispatch lacks a witness", async () => {
    const f = fixture(),
      operationId = randomUUID(),
      pending = start(f.client, operationId);
    await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    f.reply(f.requests[4]!, cancelled(operationId, true));
    await expect(retiring).rejects.toThrow("Executor retirement evidence is unavailable");
    f.reply(f.requests[3]!, cancelled(operationId, true));
    await expect(pending).rejects.toThrow("not durably recorded");
    const laterId = randomUUID();
    await expect(
      f.client.call("controlThreadExecution", {
        version: 2,
        action: "start",
        operationId: laterId,
        launch: { ...launch, threadId: "later-thread" },
      }),
    ).rejects.toThrow("admission is blocked");
    expect(journal.getScopeClaim("later-thread")).toBeUndefined();
    expect(f.requests).toHaveLength(5);
  });

  it.each(["not-admitted", "retired"] as const)(
    "joins the durable %s decision when the start reply arrives first",
    async (outcome) => {
      const f = fixture();
      const operationId = randomUUID();
      const starting = start(f.client, operationId);
      await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const retiring = f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      const observed = vi.fn<(value: unknown) => void>();
      void starting.then(observed, observed);
      f.reply(f.requests[3]!, { ...cancelled(operationId, true), executorOutcome: outcome });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observed).not.toHaveBeenCalled();
      expect(journal.getClaim(operationId)?.state).toBe("retiring");
      f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: outcome });
      await expect(Promise.all([starting, retiring])).resolves.toEqual([
        { ...cancelled(operationId, true), executorOutcome: outcome },
        { ...cancelled(operationId, true), executorOutcome: outcome },
      ]);
      expect(journal.getClaim(operationId)?.state).toBe("retired");
    },
  );

  it("rejects both callers when the start reply precedes a cancellation without executor proof", async () => {
    const f = fixture();
    const operationId = randomUUID();
    const starting = start(f.client, operationId);
    const startResult = starting.catch((error: unknown) => error);
    await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    f.reply(f.requests[3]!, cancelled(operationId, true));
    f.reply(f.requests[4]!, cancelled(operationId, true));
    await expect(retiring).rejects.toThrow("Executor retirement evidence is unavailable");
    expect(await startResult).toMatchObject({
      message: expect.stringMatching(/not durably recorded/u),
    });
    expect(journal.getClaim(operationId)?.state).toBe("reconciling");
  });

  it("rejects a confirmed start reply for a different operation", async () => {
    const f = fixture();
    const operationId = randomUUID();
    const starting = start(f.client, operationId);
    await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    f.reply(f.requests[3]!, cancelled(randomUUID(), true));
    await expect(starting).rejects.toThrow("does not match the execution claim");
    expect(journal.getClaim(operationId)?.state).toBe("reconciling");
  });

  it("rejects a start reply that contradicts the durable no-admission outcome", async () => {
    const f = fixture();
    const operationId = randomUUID();
    const starting = start(f.client, operationId);
    await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: "not-admitted" });
    await retiring;
    const successor = randomUUID();
    journal.prepareControlledLaunch({ operationId: successor, launch });
    f.reply(f.requests[3]!, { ...cancelled(operationId, true), executorOutcome: "retired" });
    await expect(starting).rejects.toThrow("conflicts with its durable executor outcome");
    journal.rejectLaunchBeforeEffect(successor);
    await expect(
      f.client.call("controlThreadExecution", { version: 2, action: "cancel", operationId }),
    ).rejects.toThrow("contradicted");
    f.child.connected = false;
    f.child.emit("close", 0);
    journal.close();
    journal = ExecutionCustodyJournal.open({
      path: join(directory, "custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    const restarted = fixture();
    await expect(
      restarted.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      }),
    ).rejects.toThrow("contradicted");
  });

  it("persists an authenticated started reply that contradicts no-admission", async () => {
    const f = fixture();
    const operationId = randomUUID();
    const starting = start(f.client, operationId);
    const peer = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: "not-admitted" });
    await retiring;
    f.reply(f.requests[3]!, startedExecutor(operationId, launch.threadId, peer.offered.rootId));
    await expect(starting).rejects.toThrow("contradicts its durable no-admission");
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(journal.isScopeBlocked("unrelated")).toBe(false);
    f.child.connected = false;
    f.child.emit("close", 0);
    journal.close();
    journal = ExecutionCustodyJournal.open({
      path: join(directory, "custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    const restarted = fixture();
    await expect(
      restarted.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      }),
    ).rejects.toThrow("contradicted");
  });

  it.each([
    ["started", "committed"],
    ["started", "before-commit"],
    ["started", "after-commit"],
    ["cancelled", "committed"],
    ["cancelled", "before-commit"],
    ["cancelled", "after-commit"],
  ] as const)("publishes a late %s contradiction only after %s", async (replyKind, boundary) => {
    initDatabase(join(directory, "threads.sqlite"));
    try {
      dbUpsertProject(
        {
          id: "project",
          name: "Fixture",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: "2026-01-01T00:00:00Z",
        },
        0,
      );
      for (const [index, id] of [launch.threadId, "unrelated"].entries())
        dbUpsertThread(
          {
            id,
            projectId: "project",
            title: id,
            agentKind: "neutral",
            config: { model: "test" },
            status: "working",
            attention: "working",
            presentationMode: "terminal",
            canResumeWithConfig: true,
            archived: false,
            done: false,
            starred: false,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
          index,
        );
      const published: SupervisorEvent[] = [];
      const onExecutionCustodyChanged = vi.fn<
        NonNullable<SupervisorClientOptions["onExecutionCustodyChanged"]>
      >((scopes) => {
        published.push(
          ...refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id), scopes),
        );
      });
      const f = fixture({ onExecutionCustodyChanged });
      const operationId = randomUUID();
      const starting = start(f.client, operationId).catch((error: unknown) => error);
      const peer = await negotiate(f);
      await vi.waitFor(() => expect(f.requests).toHaveLength(4));
      const retiring = f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(5));
      f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: "not-admitted" });
      await retiring;
      onExecutionCustodyChanged.mockClear();
      published.length = 0;
      if (boundary !== "committed")
        fault = (point) => {
          if (point === `${boundary === "before-commit" ? "before" : "after"}-contradiction-commit`)
            throw new Error("contradiction fault");
        };
      f.reply(
        f.requests[3]!,
        replyKind === "started"
          ? startedExecutor(operationId, launch.threadId, peer.offered.rootId)
          : { ...cancelled(operationId, true), executorOutcome: "retired" },
      );
      expect(await starting).toBeInstanceOf(Error);
      const committed = boundary !== "before-commit";
      const blockedEvent = expect.objectContaining({ threadId: launch.threadId, status: "error" });
      expect(onExecutionCustodyChanged).toHaveBeenCalledTimes(committed ? 1 : 0);
      expect(published).toEqual(committed ? [blockedEvent] : []);
      expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(committed);
      expect(dbGetThread(launch.threadId)?.status).toBe(committed ? "error" : "working");
      expect(dbGetThread("unrelated")?.status).toBe("working");
      expect(refreshExecutionCustody((id) => journal.isScopeRecoveryBlocked(id))).toEqual([]);
    } finally {
      closeDatabase();
    }
  });

  it.each([
    ["not-admitted", "after launch reply"],
    ["retired", "after launch reply"],
    ["not-admitted", "before launch reply"],
    ["retired", "before launch reply"],
    ["not-admitted", "after commit error"],
    ["retired", "after commit error"],
  ] as const)("reopens admission after exact %s evidence, %s", async (outcome, order) => {
    const f = fixture();
    const operationId = randomUUID();
    const starting = start(f.client, operationId);
    const peer = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    if (order !== "before launch reply") {
      f.reply(f.requests[3]!, cancelled(operationId, false));
      await starting;
    }
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    if (order === "after commit error")
      fault = (point) => {
        if (point === "after-retire-complete-commit") throw new Error("after commit");
      };
    f.reply(f.requests[4]!, { ...cancelled(operationId, true), executorOutcome: outcome });
    const retirementResult = await retiring.then(
      () => null,
      (error: unknown) => error,
    );
    expect(retirementResult instanceof Error ? retirementResult.message : retirementResult).toBe(
      order === "after commit error" ? "after commit" : null,
    );
    fault = undefined;
    if (order === "before launch reply") {
      f.reply(f.requests[3]!, cancelled(operationId, false));
      await starting;
    }
    expect(journal.getClaim(operationId)?.state).toBe("retired");
    const nextId = randomUUID();
    const next = start(f.client, nextId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(6));
    expect(f.requests[5]!.payload.executionIdentity).toMatchObject({ operationSeq: 2 });
    f.reply(f.requests[5]!, startedExecutor(nextId, launch.threadId, peer.offered.rootId));
    await next;
  });

  it("does not clear ambiguous admission when a different execution retires", async () => {
    const f = fixture();
    const firstId = randomUUID();
    const first = start(f.client, firstId);
    const peer = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    f.reply(f.requests[3]!, startedExecutor(firstId, launch.threadId, peer.offered.rootId));
    await first;
    const ambiguousId = randomUUID();
    const ambiguous = f.client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId: ambiguousId,
      launch: { ...launch, threadId: "ambiguous-thread" },
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(5));
    f.reply(f.requests[4]!, { ...cancelled(ambiguousId, false), threadId: "ambiguous-thread" });
    await ambiguous;
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId: firstId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(6));
    f.reply(f.requests[5]!, { ...cancelled(firstId, true), executorOutcome: "retired" });
    await retiring;
    await expect(start(f.client, randomUUID())).rejects.toThrow("admission is blocked");
    expect(journal.getClaim(ambiguousId)?.state).toBe("reconciling");
    expect(f.requests).toHaveLength(6);
  });

  it("reuses the same authority epoch after supervisor restart with the same store", async () => {
    const f = fixture(),
      firstId = randomUUID(),
      pending = start(f.client, firstId);
    const first = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    f.reply(f.requests[3]!, startedExecutor(firstId, launch.threadId, first.offered.rootId));
    await pending;
    const replacement = makeFakeChild();
    const requests: Request[] = [];
    replacement.send.mockImplementation((message, callback) => {
      requests.push(message as Request);
      callback?.();
      return true;
    });
    f.child.connected = false;
    f.child.emit("close", 1);
    forkMock.mockReturnValue(replacement);
    await f.client.start();
    const next = f.client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId: randomUUID(),
      launch: { ...launch, threadId: "replacement-thread" },
    });
    const secondFixture = {
      client: f.client,
      child: replacement,
      requests,
      reply: (request: Request, data: unknown) =>
        replacement.emit("message", { replyTo: request.id, ok: true, data }),
    };
    const second = await negotiate(secondFixture, {
      storeId: first.executorStoreId,
      highest: first.offered.rootEpoch,
      witness: 1,
      items: [
        {
          operationId: firstId,
          operationSeq: 1,
          executionGenerationId: firstId,
          leaseId: journal.getClaim(firstId)!.leaseId!,
          scopeKey: launch.threadId,
          state: "running",
          pid: 321,
          creationTicks: "132741234567890123",
          jobName: `Local\\poracode-execd-${first.offered.rootId}-${firstId}`,
          exitCode: null,
          finalFromByte: null,
          finalToByte: null,
          proof: null,
        },
      ],
    });
    expect(second.offered).toEqual(first.offered);
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    const sent = requests[3]!.payload as { operationId: string; launch: { threadId: string } };
    secondFixture.reply(
      requests[3]!,
      startedExecutor(sent.operationId, sent.launch.threadId, second.offered.rootId),
    );
    await next;
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
  });

  it("answers only exactly retired inventory claims without a supervisor", async () => {
    const f = fixture(),
      operationId = randomUUID();
    const starting = start(f.client, operationId);
    const first = await negotiate(f);
    await vi.waitFor(() => expect(f.requests).toHaveLength(4));
    f.reply(f.requests[3]!, startedExecutor(operationId, launch.threadId, first.offered.rootId));
    await starting;
    const claim = journal.getClaim(operationId)!;
    f.child.connected = false;
    f.child.emit("close", 0);
    expect(journal.getClaim(operationId)?.state).toBe("reconciling");
    const replacement = makeFakeChild(),
      requests: Request[] = [];
    replacement.send.mockImplementation((message, callback) => {
      requests.push(message as Request);
      callback?.();
      return true;
    });
    forkMock.mockReturnValue(replacement);
    await f.client.start();
    const nextId = randomUUID();
    const next = f.client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId: nextId,
      launch: { ...launch, threadId: "replacement-thread" },
    });
    const replacementFixture = {
      client: f.client,
      child: replacement,
      requests,
      reply: (request: Request, data: unknown) =>
        replacement.emit("message", { replyTo: request.id, ok: true, data }),
    };
    const second = await negotiate(replacementFixture, {
      storeId: first.executorStoreId,
      highest: first.offered.rootEpoch,
      witness: 1,
      items: [
        {
          operationId,
          operationSeq: 1,
          executionGenerationId: operationId,
          leaseId: claim.leaseId!,
          scopeKey: launch.threadId,
          state: "retired",
          pid: 321,
          creationTicks: "132741234567890123",
          jobName: `Local\\poracode-execd-${first.offered.rootId}-${operationId}`,
          proof: {
            executorConfirmed: true,
            kernelEmpty: true,
            resourcesJoined: true,
            launchEffectsFenced: true,
          },
        },
      ],
    });
    expect(journal.getClaim(operationId)?.state).toBe("retired");
    expect(journal.getOperation(retirementOperationId(operationId))).toBeUndefined();
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    replacementFixture.reply(
      requests[3]!,
      startedExecutor(nextId, "replacement-thread", second.offered.rootId),
    );
    await next;
    replacement.connected = false;
    replacement.emit("close", 0);
    expect(journal.getClaim(nextId)?.state).toBe("reconciling");
    const forkCount = forkMock.mock.calls.length;
    await expect(
      f.client.call(
        "controlThreadExecution",
        {
          version: 2,
          action: "cancel",
          operationId,
        },
        { startIfNeeded: false },
      ),
    ).resolves.toEqual(cancelled(operationId, true));
    await expect(
      f.client.call(
        "reserveThreadExecution",
        {
          version: 1,
          action: "cancel",
          operationId,
          threadId: launch.threadId,
        },
        { startIfNeeded: false },
      ),
    ).resolves.toEqual({ ...cancelled(operationId, true), version: 1 });
    await expect(
      f.client.call(
        "reserveThreadExecution",
        {
          version: 1,
          action: "cancel",
          operationId,
          threadId: "wrong-thread",
        },
        { startIfNeeded: false },
      ),
    ).rejects.toThrow(/scope/u);
    await expect(
      f.client.call(
        "controlThreadExecution",
        {
          version: 2,
          action: "cancel",
          operationId: nextId,
        },
        { startIfNeeded: false },
      ),
    ).rejects.toBeInstanceOf(SupervisorUnavailableError);
    expect(forkMock).toHaveBeenCalledTimes(forkCount);
    expect(requests).toHaveLength(4);
  });

  it("reoffers the same authority when the epoch-open acknowledgement was lost", async () => {
    const f = fixture(),
      firstId = randomUUID();
    const pending = start(f.client, firstId).catch((error: unknown) => error);
    const first = await negotiate(f, { dropOpen: true });
    const replacement = makeFakeChild(),
      requests: Request[] = [];
    replacement.send.mockImplementation((message, callback) => {
      requests.push(message as Request);
      callback?.();
      return true;
    });
    f.child.connected = false;
    f.child.emit("close", 1);
    expect(await pending).toBeInstanceOf(Error);
    forkMock.mockReturnValue(replacement);
    await f.client.start();
    const nextId = randomUUID(),
      next = start(f.client, nextId);
    const secondFixture = {
      client: f.client,
      child: replacement,
      requests,
      reply: (request: Request, data: unknown) =>
        replacement.emit("message", { replyTo: request.id, ok: true, data }),
    };
    const second = await negotiate(secondFixture, {
      storeId: first.executorStoreId,
      highest: first.offered.rootEpoch,
    });
    expect(second.offered).toEqual(first.offered);
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    secondFixture.reply(
      requests[3]!,
      startedExecutor(nextId, launch.threadId, second.offered.rootId),
    );
    await next;
    expect(journal.getOperation(firstId)).toBeUndefined();
  });

  it("does not create a launch claim when cancellation wins during authority negotiation", async () => {
    const f = fixture(),
      operationId = randomUUID();
    let active = true;
    const pending = f.client.call(
      "controlThreadExecution",
      { version: 2, action: "start", operationId, launch },
      {
        assertLaunchCurrent: () => {
          if (!active) throw new Error("launch cancelled");
        },
      },
    );
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    active = false;
    await negotiate(f);
    await expect(pending).rejects.toThrow("launch cancelled");
    expect(journal.getOperation(operationId)).toBeUndefined();
    expect(f.requests).toHaveLength(3);
  });

  it("commits the final scoped launch and dispatch before IPC, and refuses duplicate starts", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const scope = {
      primaryLocation: launch.projectLocation,
      additionalDirectories: [],
      revision: 1,
    };
    const f = fixture({
      prepareStartThread: (input) => ({ ...input, prompt: "Prepared prompt" }),
      prepareWorkspaceLaunch: () => ({ owner: "owner", scope }),
    });
    let dispatched: ReturnType<ExecutionCustodyJournal["getOperation"]>;
    f.child.send.mockImplementation((message, callback) => {
      const request = message as Request;
      f.requests.push(request);
      callback?.();
      if (request.payload.action === "support")
        queueMicrotask(() => f.reply(request, { version: 3, incarnation: randomUUID() }));
      else dispatched = journal.getOperation(operationId);
      return true;
    });
    const pending = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    expect(dispatched?.state).toBe("dispatching");
    expect(dispatched?.executionGenerationId).toBe(operationId);
    expect(f.requests[1]!.payload.executionIdentity).toEqual({
      operationSeq: dispatched?.operationSeq,
      executionGenerationId: operationId,
      leaseId: journal.getClaim(operationId)?.leaseId,
      scopeKey: launch.threadId,
    });
    expect(f.requests[1]!.payload.launch).not.toHaveProperty("executionIdentity");
    expect(dispatched?.requestDigest).toBe(
      controlledLaunchDigest({
        ...(f.requests[1]!.payload.launch as object),
        workspaceScope: f.requests[1]!.payload.scope,
      }),
    );
    await expect(start(f.client, operationId)).rejects.toThrow(/already dispatched/u);
    await expect(
      f.client.call("controlThreadExecution", {
        version: 2,
        action: "start",
        operationId,
        launch: { ...launch, config: { model: "different" } },
      }),
    ).rejects.toThrow(/identity conflict/u);
    await expect(start(f.client, randomUUID())).rejects.toThrow(/scope is already claimed/u);
    expect(f.requests).toHaveLength(2);
    f.reply(f.requests[1]!, started(operationId));
    await expect(pending).resolves.toMatchObject({ state: "started" });
    expect(journal.getOperation(operationId)?.state).toBe("completed");
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("running");
  });

  it("does not send if the dispatch commit fails", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    fault = (point) => {
      if (point === "before-launch-dispatch-commit") throw new Error("dispatch commit failed");
    };
    await expect(start(f.client, operationId)).rejects.toThrow("dispatch commit failed");
    expect(f.requests).toHaveLength(0);
    expect(journal.getOperation(operationId)?.state).toBe("rejected");
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
  });

  it("refuses caller-supplied executor identity before creating a claim", async () => {
    const operationId = randomUUID();
    const f = fixture();
    await expect(
      f.client.call("controlThreadExecution", {
        version: 2,
        action: "start",
        operationId,
        launch,
        executionIdentity: {
          operationSeq: 1,
          executionGenerationId: operationId,
          leaseId: randomUUID(),
          scopeKey: launch.threadId,
        },
      }),
    ).rejects.toThrow("supplied only by the owning host");
    expect(journal.getOperation(operationId)).toBeUndefined();
    expect(f.requests).toHaveLength(0);
  });

  it("records a lost or refused launch reply as ambiguous", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const pending = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    expect(f.requests[0]!.payload.executionIdentity).toEqual({
      operationSeq: journal.getOperation(operationId)?.operationSeq,
      executionGenerationId: operationId,
      leaseId: journal.getClaim(operationId)?.leaseId,
      scopeKey: launch.threadId,
    });
    expect(f.requests[0]!.payload.launch).not.toHaveProperty("executionIdentity");
    f.child.emit("message", {
      replyTo: f.requests[0]!.id,
      ok: false,
      error: "No runtime started",
      errorCode: THREAD_LAUNCH_FAILED_REFUSAL_CODE,
    });
    await expect(pending).rejects.toThrow("No runtime started");
    expect(journal.getOperation(operationId)?.state).toBe("ambiguous");
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
  });

  it.each(["controlThreadExecution", "reserveThreadExecution"] as const)(
    "journals %s cancellation and refuses to redispatch an unconfirmed retirement",
    async (procedure) => {
      const operationId = randomUUID();
      resolveSupervisorExecdMock.mockReturnValue(undefined);
      const f = fixture();
      const pending = start(f.client, operationId);
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      f.reply(f.requests[0]!, started(operationId));
      await pending;
      const cancel = (threadId = launch.threadId) =>
        procedure === "controlThreadExecution"
          ? f.client.call(procedure, { version: 2, action: "cancel", operationId })
          : f.client.call(procedure, { version: 1, action: "cancel", operationId, threadId });
      const first = cancel();
      await vi.waitFor(() => expect(f.requests).toHaveLength(2));
      expect(journal.getOperation(retirementOperationId(operationId))?.state).toBe("dispatching");
      f.reply(f.requests[1]!, {
        ...cancelled(operationId, false),
        version: procedure === "reserveThreadExecution" ? 1 : 2,
      });
      await expect(first).resolves.toMatchObject({ confirmed: false });
      expect(journal.getOperation(retirementOperationId(operationId))?.state).toBe("ambiguous");
      await expect(cancel()).rejects.toThrow(/cannot be dispatched again/u);
      expect(f.requests).toHaveLength(2);
      expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
    },
  );

  it("does not let a late start reply undo an already confirmed concurrent retirement", async () => {
    const operationId = randomUUID();
    const onExecutionCustodyChanged = vi.fn<() => string | undefined>(
      () => journal.getClaim(operationId)?.state,
    );
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture({ onExecutionCustodyChanged });
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    const retiring = f.client.call("reserveThreadExecution", {
      version: 1,
      action: "cancel",
      operationId,
      threadId: launch.threadId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    f.reply(f.requests[1]!, { ...cancelled(operationId, true), version: 1 });
    await retiring;
    expect(onExecutionCustodyChanged).toHaveReturnedWith("retired");
    f.reply(f.requests[0]!, started(operationId));
    await expect(starting).resolves.toMatchObject({ state: "started" });
    expect(journal.getOperation(operationId)?.state).toBe("ambiguous");
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
  });

  it("joins concurrent cancellation entry points only after checking their scope", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    const first = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    await expect(
      f.client.call("reserveThreadExecution", {
        version: 1,
        action: "cancel",
        operationId,
        threadId: "another-thread",
      }),
    ).rejects.toThrow(/scope/u);
    const second = f.client.call("reserveThreadExecution", {
      version: 1,
      action: "cancel",
      operationId,
      threadId: launch.threadId,
    });
    await Promise.resolve();
    expect(f.requests).toHaveLength(2);
    f.reply(f.requests[1]!, cancelled(operationId, true));
    await expect(Promise.all([first, second])).resolves.toEqual([
      cancelled(operationId, true),
      { ...cancelled(operationId, true), version: 1 },
    ]);
    await expect(
      f.client.call("controlThreadExecution", {
        version: 2,
        action: "cancel",
        operationId,
      }),
    ).resolves.toEqual(cancelled(operationId, true));
    expect(f.requests).toHaveLength(2);
  });

  it("returns each caller's version when a reservation cancellation is shared with control", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    const first = f.client.call("reserveThreadExecution", {
      version: 1,
      action: "cancel",
      operationId,
      threadId: launch.threadId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    const second = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await Promise.resolve();
    expect(f.requests).toHaveLength(2);
    f.reply(f.requests[1]!, { ...cancelled(operationId, true), version: 1 });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ...cancelled(operationId, true), version: 1 },
      cancelled(operationId, true),
    ]);
    await expect(
      f.client.call("controlThreadExecution", { version: 2, action: "cancel", operationId }),
    ).resolves.toEqual(cancelled(operationId, true));
    expect(f.requests).toHaveLength(2);
  });

  it("refuses an unknown reservation cancellation against a claimed scope", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    await expect(
      f.client.call("reserveThreadExecution", {
        version: 1,
        action: "cancel",
        operationId: randomUUID(),
        threadId: launch.threadId,
      }),
    ).rejects.toThrow(/does not match the execution scope/u);
    expect(f.requests).toHaveLength(1);
  });

  it.each(["dispatching", "acknowledged", "ambiguous"] as const)(
    "never redispatches a recorded %s retirement",
    async (state) => {
      const operationId = randomUUID();
      resolveSupervisorExecdMock.mockReturnValue(undefined);
      const f = fixture();
      const starting = start(f.client, operationId);
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      f.reply(f.requests[0]!, started(operationId));
      await starting;
      journal.prepareRetirement(operationId);
      journal.markRetirementDispatching(operationId);
      if (state === "acknowledged") journal.acknowledgeRetirement(operationId);
      if (state === "ambiguous") journal.markRetirementAmbiguous(operationId);
      await expect(
        f.client.call("controlThreadExecution", {
          version: 2,
          action: "cancel",
          operationId,
        }),
      ).rejects.toThrow(/cannot be dispatched again/u);
      expect(f.requests).toHaveLength(1);
    },
  );

  it("rejects a confirmed retirement reply if the exact owner identity changed", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    (
      f.client as unknown as { controlledLaunchChildren: Map<string, unknown> }
    ).controlledLaunchChildren.set(operationId, {
      child: makeFakeChild(),
      scopeKey: launch.threadId,
    });
    f.reply(f.requests[1]!, cancelled(operationId, true));
    await expect(retiring).rejects.toThrow(/could not be confirmed/u);
    expect(journal.getOperation(retirementOperationId(operationId))?.state).toBe("ambiguous");
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
  });

  it.each(["startThread", "ensureThreadRunning"] as const)(
    "blocks %s and a GUI controlled launch while the thread has a custody claim",
    async (procedure) => {
      const operationId = randomUUID();
      resolveSupervisorExecdMock.mockReturnValue(undefined);
      const f = fixture();
      const starting = start(f.client, operationId);
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      f.reply(f.requests[0]!, started(operationId));
      await starting;
      await expect(f.client.call(procedure, launch)).rejects.toThrow(/scope is already claimed/u);
      await expect(
        f.client.call("controlThreadExecution", {
          version: 2,
          action: "start",
          operationId: randomUUID(),
          launch: { ...launch, presentationMode: "gui" },
        }),
      ).rejects.toThrow(/scope is already claimed/u);
      await expect(
        f.client.call("controlThreadExecution", {
          version: 2,
          action: "start",
          operationId: randomUUID(),
          launch: { ...launch, projectLocation: { kind: "posix", path: "/repo" } },
        }),
      ).rejects.toThrow(/scope is already claimed/u);
      await expect(
        f.client.call("controlThreadExecution", {
          version: 2,
          action: "start",
          operationId: randomUUID(),
          launch: {
            ...launch,
            config: { ...launch.config, executionEnvironment: { kind: "wsl", distro: "Ubuntu" } },
          },
        }),
      ).rejects.toThrow(/scope is already claimed/u);
      expect(f.requests).toHaveLength(1);
    },
  );

  it.each([
    ["startThread", false],
    ["ensureThreadRunning", false],
    ["startThread", true],
    ["ensureThreadRunning", true],
  ] as const)(
    "blocks %s for a quarantined scope (workspace negotiation: %s)",
    async (procedure, scoped) => {
      const scope = {
        primaryLocation: launch.projectLocation,
        additionalDirectories: [],
        revision: 1,
      };
      resolveSupervisorExecdMock.mockReturnValue(undefined);
      const f = fixture(
        scoped ? { prepareWorkspaceLaunch: () => ({ owner: "owner", scope }) } : {},
      );
      const quarantine = () => {
        const executorInstanceId = randomUUID();
        const executorStoreId = randomUUID();
        const operationId = randomUUID();
        journal.recordExecutorInstance({
          rootId: journal.authority.rootId,
          executorInstanceId,
          executorStoreId,
          highestAcceptedEpoch: 0,
          highestAdmittedOperationSeq: 1,
          pid: 123,
          bootId: randomUUID(),
        });
        journal.reconcileInventory({
          ...journal.authority,
          executorInstanceId,
          executorStoreId,
          highestAcceptedEpoch: 0,
          highestAdmittedOperationSeq: 1,
          items: [
            {
              executionGenerationId: operationId,
              operationId,
              operationSeq: 1,
              scopeKey: launch.threadId,
              leaseId: randomUUID(),
              state: "running",
              pid: 321,
              creationTicks: "132741234567890123",
              jobName: `Local\\poracode-${operationId}`,
              exitCode: null,
              finalFromByte: null,
              finalToByte: null,
              proof: null,
            },
          ],
        });
        expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
        expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
      };
      if (!scoped) quarantine();
      const starting = f.client.call(procedure, launch).catch((error: unknown) => error);
      await vi.waitFor(() => expect(f.requests).toHaveLength(scoped ? 1 : 0));
      if (scoped) {
        quarantine();
        f.reply(f.requests[0]!, { version: 1, incarnation: randomUUID() });
      }
      expect(await starting).toMatchObject({
        message: expect.stringMatching(/scope is already claimed or quarantined/u),
      });
      expect(f.requests).toHaveLength(scoped ? 1 : 0);
    },
  );

  it("allows an unrelated thread while one scope is claimed", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    const other = f.client.call("startThread", { ...launch, threadId: "unrelated-thread" });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    f.reply(f.requests[1]!, { threadId: "unrelated-thread" });
    await expect(other).resolves.toMatchObject({ threadId: "unrelated-thread" });
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("running");
  });

  it("rechecks the custody scope after asynchronous workspace negotiation", async () => {
    const scope = {
      primaryLocation: launch.projectLocation,
      additionalDirectories: [],
      revision: 1,
    };
    const f = fixture({ prepareWorkspaceLaunch: () => ({ owner: "owner", scope }) });
    const starting = f.client.call("startThread", launch);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    journal.prepareControlledLaunch({ operationId: randomUUID(), launch });
    f.reply(f.requests[0]!, { version: 1, incarnation: randomUUID() });
    await expect(starting).rejects.toThrow(/scope is already claimed/u);
    expect(f.requests).toHaveLength(1);
  });

  it("allows an exact prepared controlled launch replay, but not a changed replay", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    journal.prepareControlledLaunch({
      operationId,
      launch: controlledThreadLaunchSchema.parse(launch),
    });
    const f = fixture();
    await expect(
      f.client.call("controlThreadExecution", {
        version: 2,
        action: "start",
        operationId,
        launch: { ...launch, prompt: "changed" },
      }),
    ).rejects.toThrow(/identity conflict/u);
    expect(f.requests).toHaveLength(0);
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("running");
  });

  it("refuses an older prepared claim whose generation differs before dispatch", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    journal.prepareControlledLaunch({
      operationId,
      executionGenerationId: randomUUID(),
      launch: controlledThreadLaunchSchema.parse(launch),
    });
    const f = fixture();
    await expect(start(f.client, operationId)).rejects.toThrow(/identity conflict/u);
    expect(f.requests).toHaveLength(0);
    expect(journal.getOperation(operationId)?.state).toBe("prepared");
  });

  it("records only matching same-child exits and leaves successor retirement unproven", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    f.child.emit("message", { type: "thread-exited", threadId: "another-thread", exitCode: 0 });
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("running");
    f.child.emit("message", { type: "thread-exited", threadId: launch.threadId, exitCode: 0 });
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("exit_observed");
    f.child.emit("close", 0);
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
    const replacement = makeFakeChild();
    forkMock.mockReturnValue(replacement);
    await expect(f.client.call("startThread", launch)).rejects.toThrow(/scope is already claimed/u);
    f.child.emit("message", { type: "thread-exited", threadId: launch.threadId, exitCode: 0 });
    replacement.emit("message", { type: "thread-exited", threadId: launch.threadId, exitCode: 0 });
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
  });

  it("keeps an exit before the start reply ambiguous", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.child.emit("message", { type: "thread-exited", threadId: launch.threadId, exitCode: 0 });
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    expect(journal.getOperation(operationId)?.state).toBe("ambiguous");
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
  });

  it("marks an in-flight retirement ambiguous when its supervisor is lost", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    const retiring = f.client.call("controlThreadExecution", {
      version: 2,
      action: "cancel",
      operationId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    f.child.emit("close", 0);
    await expect(retiring).rejects.toThrow(/Supervisor exited/u);
    expect(journal.getOperation(retirementOperationId(operationId))?.state).toBe("ambiguous");
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
    const replacement = makeFakeChild();
    forkMock.mockReturnValue(replacement);
    await expect(
      f.client.call("controlThreadExecution", { version: 2, action: "cancel", operationId }),
    ).rejects.toThrow(/cannot be dispatched again/u);
    expect(replacement.send).not.toHaveBeenCalled();
  });

  it("refuses an omitted controlled presentation without inventing a provider default", async () => {
    const f = fixture();
    const operationId = randomUUID();
    await expect(
      f.client.call("controlThreadExecution", {
        version: 2,
        action: "start",
        operationId,
        launch: launchBase,
      }),
    ).rejects.toThrow(/explicit presentation mode/u);
    expect(f.requests).toHaveLength(0);
    expect(journal.getOperation(operationId)).toBeUndefined();
  });

  it("does not treat an unknown reservation on a replacement supervisor as retirement proof", async () => {
    const operationId = randomUUID();
    resolveSupervisorExecdMock.mockReturnValue(undefined);
    const f = fixture();
    const starting = start(f.client, operationId);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await starting;
    f.child.emit("close", 0);
    const replacement = makeFakeChild();
    forkMock.mockReturnValue(replacement);
    let request: Request | undefined;
    replacement.send.mockImplementation((message, callback) => {
      request = message as Request;
      callback?.();
      return true;
    });
    await expect(
      f.client.call("reserveThreadExecution", {
        version: 1,
        action: "cancel",
        operationId,
        threadId: launch.threadId,
      }),
    ).rejects.toThrow(/no exact owning supervisor/u);
    expect(request).toBeUndefined();
    expect(journal.getOperation(retirementOperationId(operationId))).toBeUndefined();
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
  });

  it.each([
    { platform: "win32", location: launch.projectLocation, mode: "terminal", journaled: true },
    { platform: "win32", location: launch.projectLocation, mode: "gui", journaled: false },
    { platform: "linux", location: launch.projectLocation, mode: "terminal", journaled: false },
    {
      platform: "win32",
      location: { kind: "posix", path: "/repo" },
      mode: "terminal",
      journaled: false,
    },
    {
      platform: "win32",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
      },
      mode: "terminal",
      journaled: false,
    },
  ] as const)(
    "classifies custody from the prepared host launch: $platform $location.kind $mode",
    async ({ platform: os, location, mode, journaled }) => {
      Object.defineProperty(process, "platform", { configurable: true, value: os });
      const operationId = randomUUID();
      resolveSupervisorExecdMock.mockReturnValue(undefined);
      const f = fixture();
      const pending = f.client.call("controlThreadExecution", {
        version: 2,
        action: "start",
        operationId,
        launch: {
          ...launchBase,
          projectLocation: location,
          ...(mode ? { presentationMode: mode } : {}),
        },
      });
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      f.reply(f.requests[0]!, started(operationId));
      await pending;
      expect(journal.getOperation(operationId) !== undefined).toBe(journaled);
    },
  );

  it.each(["gui", "terminal"] as const)(
    "classifies the final prepared %s presentation",
    async (mode) => {
      const operationId = randomUUID();
      resolveSupervisorExecdMock.mockReturnValue(undefined);
      const f = fixture({ prepareStartThread: (input) => ({ ...input, presentationMode: mode }) });
      const pending = start(f.client, operationId);
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      f.reply(f.requests[0]!, started(operationId));
      await pending;
      expect(journal.getOperation(operationId) !== undefined).toBe(mode === "terminal");
    },
  );

  it("does not journal a Windows project whose provider runs in WSL", async () => {
    const operationId = randomUUID();
    const f = fixture();
    const pending = f.client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId,
      launch: {
        ...launch,
        config: { ...launch.config, executionEnvironment: { kind: "wsl", distro: "Ubuntu" } },
      },
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, started(operationId));
    await pending;
    expect(journal.getOperation(operationId)).toBeUndefined();
  });

  it("does not journal reservation-only cancellation", async () => {
    const operationId = randomUUID();
    const f = fixture();
    const preparing = f.client.call("reserveThreadExecution", {
      version: 1,
      action: "prepare",
      operationId,
      threadId: launch.threadId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reply(f.requests[0]!, { ...started(operationId), version: 1, state: "prepared" });
    await preparing;
    expect(journal.getOperation(operationId)).toBeUndefined();
    const pending = f.client.call("reserveThreadExecution", {
      version: 1,
      action: "cancel",
      operationId,
      threadId: launch.threadId,
    });
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    f.reply(f.requests[1]!, { ...cancelled(operationId, true), version: 1 });
    await pending;
    expect(journal.getOperation(operationId)).toBeUndefined();
    expect(journal.getOperation(retirementOperationId(operationId))).toBeUndefined();
  });
});

describe("SupervisorClient.start idempotency", () => {
  beforeEach(() => {
    forkMock.mockReset();
    setPriorityMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  it("does not restart a healthy supervisor when called again (P1-3)", () => {
    const { client, child } = makeClient();

    // A duplicate boot path must be a no-op, never kill the running child.
    void client.start();
    void client.start();

    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(child.connected).toBe(true);
    expect(terminateChildProcessTreeMock).not.toHaveBeenCalled();
  });

  it("restart() explicitly replaces a running supervisor after it closes", async () => {
    const { client, child } = makeClient();
    const replacement = makeFakeChild();
    forkMock.mockReturnValue(replacement);

    const restarting = client.restart();

    expect(terminateChildProcessTreeMock).toHaveBeenCalledTimes(1);
    child.emit("close", 0);
    await restarting;
    expect(forkMock).toHaveBeenCalledTimes(2);
    void child;
  });
});

describe("SupervisorClient launch preparation", () => {
  beforeEach(() => {
    forkMock.mockReset();
    setPriorityMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  it("does not fork a lazy call until preparation resolves, then reads fresh extra env", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const gate = Promise.withResolvers<void>();
    let ingressReady = false;
    const prepareLaunch = vi.fn<() => Promise<void>>(async () => {
      await gate.promise;
      ingressReady = true;
    });
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      prepareLaunch,
      resolveExtraEnv: () =>
        ingressReady ? { PORACODE_APP_CONTROLS_MCP_URL: "http://127.0.0.1:4321" } : {},
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });
    const getId = captureSentId(child);

    const promise = client.call("any" as never, undefined as never);
    await Promise.resolve();
    await Promise.resolve();

    expect(prepareLaunch).toHaveBeenCalledTimes(1);
    expect(forkMock).not.toHaveBeenCalled();
    expect(client.isSupervisorProvenAbsent()).toBe(false);

    gate.resolve();
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));
    expect(forkMock).toHaveBeenCalledWith(
      "/fake/supervisor.cjs",
      [],
      expect.objectContaining({
        env: expect.objectContaining({
          PORACODE_APP_CONTROLS_MCP_URL: "http://127.0.0.1:4321",
        }),
      }),
    );
    child.emit("message", { replyTo: getId(), ok: true, data: "started-prepared" });
    await expect(promise).resolves.toBe("started-prepared");
  });

  it("forwards the host-owned executor directory after composition environment overrides", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      executorStateDir: "/owned-executor",
      resolveExtraEnv: () => ({ poracode_execd_state_dir: "/foreign-executor" }),
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });
    await client.start();
    expect(forkMock).toHaveBeenCalledWith(
      "/fake/supervisor.cjs",
      [],
      expect.objectContaining({
        env: expect.objectContaining({ PORACODE_EXECD_STATE_DIR: "/owned-executor" }),
      }),
    );
    const options = forkMock.mock.calls[0]![2] as { env: Record<string, string> };
    expect(options.env.poracode_execd_state_dir).toBeUndefined();
  });

  it("fails a launch whose preparation fails and retries preparation on the next start", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const prepareLaunch = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("Ingress failed to start."))
      .mockResolvedValue(undefined);
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      prepareLaunch,
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });

    await expect(client.start()).rejects.toThrow("Ingress failed to start.");
    expect(forkMock).not.toHaveBeenCalled();
    expect(client.isSupervisorProvenAbsent()).toBe(true);

    await client.start();
    expect(prepareLaunch).toHaveBeenCalledTimes(2);
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it("does not fork when disposal lands while launch preparation is pending", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const gate = Promise.withResolvers<void>();
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      prepareLaunch: () => gate.promise,
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });

    const starting = client.start();
    await client.dispose();
    gate.resolve();
    await starting;

    expect(forkMock).not.toHaveBeenCalled();
  });

  it.each(["start", "restart"] as const)(
    "%s launches a fresh flight after a pending preparation is stopped",
    async (operation) => {
      const child = makeFakeChild();
      forkMock.mockReturnValue(child);
      const oldGate = Promise.withResolvers<void>();
      const newGate = Promise.withResolvers<void>();
      const prepareLaunch = vi
        .fn<() => Promise<void>>()
        .mockReturnValueOnce(oldGate.promise)
        .mockReturnValueOnce(newGate.promise);
      const client = new SupervisorClient({
        appVersion: "test",
        isDev: false,
        supervisorPath: "/fake/supervisor.cjs",
        wslHelpersDir: "/fake/wsl",
        secretStorageKey: "key",
        baseDir: "/base",
        prepareLaunch,
        onEvent: vi.fn<(event: SupervisorEvent) => void>(),
        onReset: vi.fn<() => void>(),
      });

      const cancelledStart = client.start();
      await client.stop(new Error("Supervisor stopped during preparation."));
      const replacementStart = client[operation]();
      await Promise.resolve();

      oldGate.resolve();
      await cancelledStart;
      expect(forkMock).not.toHaveBeenCalled();
      expect(prepareLaunch).toHaveBeenCalledTimes(2);
      expect(client.isSupervisorProvenAbsent()).toBe(false);

      newGate.resolve();
      await replacementStart;
      expect(forkMock).toHaveBeenCalledTimes(1);
      expect(child.connected).toBe(true);
    },
  );
});

describe("SupervisorClient positive absence proof (H2)", () => {
  beforeEach(() => {
    forkMock.mockReset();
    setPriorityMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  function makeBareClient(): SupervisorClient {
    return new SupervisorClient({
      appVersion: "test",
      isDev: true,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });
  }

  it("proves absence only when no child and no transition exists", () => {
    const client = makeBareClient();
    expect(client.isSupervisorProvenAbsent()).toBe(true);
  });

  it("does not prove absence for a live or merely disconnected child", async () => {
    const { client, child } = makeClient();
    expect(client.isSupervisorProvenAbsent()).toBe(false);
    child.connected = false;
    expect(client.isSupervisorProvenAbsent()).toBe(false);
  });

  it("does not prove absence while a stop or restart transition is in flight", async () => {
    const { client, child } = makeClient();
    const stopping = client.stop(new Error("shutdown"));
    expect(client.isSupervisorProvenAbsent()).toBe(false);
    child.emit("close", 0);
    await stopping;
    expect(client.isSupervisorProvenAbsent()).toBe(true);
  });

  it("does not prove absence while a crash restart is scheduled", async () => {
    const { client, child } = makeClient();
    child.emit("exit", 1);
    child.emit("close", 1);
    expect(client.isSupervisorProvenAbsent()).toBe(false);
    // Disposal cancels the scheduled restart; absence is proven afterwards.
    await client.dispose();
    expect(client.isSupervisorProvenAbsent()).toBe(true);
  });
});

describe("SupervisorClient.call", () => {
  beforeEach(() => {
    forkMock.mockReset();
    setPriorityMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  it("lowers the desktop supervisor priority before agents are started", () => {
    const child = makeFakeChild();
    child.pid = 42;
    forkMock.mockReturnValue(child);
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: true,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      preferUiResponsiveness: true,
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });

    void client.start();

    expect(setPriorityMock).toHaveBeenCalledExactlyOnceWith(42, expect.any(Number));
  });

  it("forwards downstream output backpressure to the supervisor", () => {
    const { client, child } = makeClient();

    client.setOutputBackpressured(true);
    client.setOutputBackpressured(false);

    expect(child.send).toHaveBeenNthCalledWith(
      1,
      { control: "set-output-backpressure", paused: true },
      expect.any(Function),
    );
    expect(child.send).toHaveBeenNthCalledWith(
      2,
      { control: "set-output-backpressure", paused: false },
      expect.any(Function),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not fork until the first supervisor call", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/lazy-base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });
    const getId = captureSentId(child);

    expect(forkMock).not.toHaveBeenCalled();
    const promise = client.call("any" as never, undefined as never);

    expect(forkMock).toHaveBeenCalledExactlyOnceWith(
      "/fake/supervisor.cjs",
      [],
      expect.objectContaining({
        env: expect.objectContaining({ PORACODE_DATA_DIR: "/lazy-base" }),
      }),
    );
    child.emit("message", { replyTo: getId(), ok: true, data: "started-lazily" });
    await expect(promise).resolves.toBe("started-lazily");
  });

  it("forks exactly once for concurrent first calls", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });
    const ids: string[] = [];
    child.send.mockImplementation((message, callback) => {
      ids.push((message as { id: string }).id);
      callback?.();
      return true;
    });

    const first = client.call("first" as never, undefined as never);
    const second = client.call("second" as never, undefined as never);

    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(ids).toHaveLength(2);
    child.emit("message", { replyTo: ids[0], ok: true, data: "first" });
    child.emit("message", { replyTo: ids[1], ok: true, data: "second" });
    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
  });

  it("serializes thread mutations while keeping unrelated threads concurrent", async () => {
    const { client, child } = makeClient();
    const ids: string[] = [];
    child.send.mockImplementation((message, callback) => {
      ids.push((message as { id: string }).id);
      callback?.();
      return true;
    });

    const first = client.call("startThread", { threadId: "thread-a" } as never);
    const second = client.call("sendThreadInput", { threadId: "thread-a" } as never);
    const unrelated = client.call("startThread", { threadId: "thread-b" } as never);
    await vi.waitFor(() => expect(ids).toHaveLength(2));

    child.emit("message", { replyTo: ids[0], ok: true, data: "a-started" });
    await vi.waitFor(() => expect(ids).toHaveLength(3));
    child.emit("message", { replyTo: ids[1], ok: true, data: "b-started" });
    child.emit("message", { replyTo: ids[2], ok: true, data: "a-input" });

    await expect(Promise.all([first, second, unrelated])).resolves.toEqual([
      "a-started",
      "a-input",
      "b-started",
    ]);
  });

  it("lets interrupt and server-request replies bypass a queued mutation", async () => {
    const { client, child } = makeClient();
    const requests: Array<{ id: string; type: string }> = [];
    child.send.mockImplementation((message, callback) => {
      const request = message as { id: string; type: string };
      requests.push({ id: request.id, type: request.type });
      callback?.();
      return true;
    });

    const mutation = client.call("startThread", { threadId: "thread-a" } as never);
    const interrupt = client.call("interruptThread", { threadId: "thread-a" } as never);
    const answer = client.call("resolveThreadServerRequest", { threadId: "thread-a" } as never);
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[0]?.type).toBe("startThread");

    const requestByType = (type: string): string => {
      const request = requests.find((entry) => entry.type === type);
      if (!request) throw new Error(`Missing ${type} request.`);
      return request.id;
    };
    child.emit("message", {
      replyTo: requestByType("interruptThread"),
      ok: true,
      data: "interrupted",
    });
    child.emit("message", {
      replyTo: requestByType("resolveThreadServerRequest"),
      ok: true,
      data: "answered",
    });
    child.emit("message", { replyTo: requestByType("startThread"), ok: true, data: "started" });

    await expect(Promise.all([mutation, interrupt, answer])).resolves.toEqual([
      "started",
      "interrupted",
      "answered",
    ]);
  });

  it("cancels a queued mutation when a thread control call arrives", async () => {
    const { client, child } = makeClient();
    const requests: Array<{ id: string; type: string }> = [];
    child.send.mockImplementation((message, callback) => {
      const request = message as { id: string; type: string };
      requests.push({ id: request.id, type: request.type });
      callback?.();
      return true;
    });

    const first = client.call("startThread", { threadId: "thread-a" } as never);
    const queued = client.call("sendThreadInput", { threadId: "thread-a" } as never);
    const sameControl = client.captureThreadControlState("thread-a");
    const afterOneControl = client.captureThreadControlState("thread-a", 1);
    const interrupt = client.call("interruptThread", { threadId: "thread-a" } as never);
    expect(sameControl()).toBe(false);
    expect(afterOneControl()).toBe(true);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests.map((request) => request.type)).toEqual(["startThread", "interruptThread"]);

    child.emit("message", { replyTo: requests[1]!.id, ok: true, data: "interrupted" });
    child.emit("message", { replyTo: requests[0]!.id, ok: true, data: "started" });

    await expect(first).resolves.toBe("started");
    await expect(interrupt).resolves.toBe("interrupted");
    await expect(queued).rejects.toThrow("cancelled by a control operation");
  });

  it("does not cancel queued input when answering a server request", async () => {
    const { client, child } = makeClient();
    const requests: Array<{ id: string; type: string }> = [];
    child.send.mockImplementation((message, callback) => {
      const request = message as { id: string; type: string };
      requests.push({ id: request.id, type: request.type });
      callback?.();
      return true;
    });

    const start = client.call("startThread", { threadId: "thread-a" } as never);
    const input = client.call("sendThreadInput", { threadId: "thread-a" } as never);
    const answer = client.call("resolveThreadServerRequest", { threadId: "thread-a" } as never);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests.map((request) => request.type)).toEqual([
      "startThread",
      "resolveThreadServerRequest",
    ]);

    child.emit("message", { replyTo: requests[1]!.id, ok: true, data: "answered" });
    child.emit("message", { replyTo: requests[0]!.id, ok: true, data: "started" });
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]?.type).toBe("sendThreadInput");
    child.emit("message", { replyTo: requests[2]!.id, ok: true, data: "sent" });

    await expect(Promise.all([start, input, answer])).resolves.toEqual([
      "started",
      "sent",
      "answered",
    ]);
  });

  it("starts again on demand after a clean supervisor exit", async () => {
    const firstChild = makeFakeChild();
    const secondChild = makeFakeChild();
    forkMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });
    const firstId = captureSentId(firstChild);
    const first = client.call("first" as never, undefined as never);
    firstChild.emit("message", { replyTo: firstId(), ok: true, data: null });
    await first;
    firstChild.emit("exit", 0);
    firstChild.emit("close", 0);
    const secondId = captureSentId(secondChild);

    const second = client.call("second" as never, undefined as never);

    expect(forkMock).toHaveBeenCalledTimes(2);
    secondChild.emit("message", { replyTo: secondId(), ok: true, data: "restarted" });
    await expect(second).resolves.toBe("restarted");
  });

  it("does not fork after disposal", async () => {
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });

    await client.dispose();

    await expect(client.call("any" as never, undefined as never)).rejects.toThrow("disposed");
    expect(forkMock).not.toHaveBeenCalled();
  });

  it("does not run a scheduled crash restart after disposal", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });
    void client.start();
    child.emit("exit", 1);
    child.emit("close", 1);

    await client.dispose();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it("rejects (does not orphan the caller) when send fails with EPIPE", async () => {
    const { client, child } = makeClient();
    child.send.mockImplementation((_message, callback) => {
      callback?.(epipe());
      return true;
    });
    await expect(client.call("any" as never, undefined as never)).rejects.toThrow("EPIPE");
  });

  it("rejects when send throws synchronously with EPIPE", async () => {
    const { client, child } = makeClient();
    child.send.mockImplementation(() => {
      throw epipe();
    });
    await expect(client.call("any" as never, undefined as never)).rejects.toThrow("EPIPE");
  });

  it("rejects on a non-EPIPE send error", async () => {
    const { client, child } = makeClient();
    child.send.mockImplementation((_message, callback) => {
      callback?.(new Error("boom"));
      return true;
    });
    await expect(client.call("any" as never, undefined as never)).rejects.toThrow("boom");
  });

  it("resolves when a matching reply arrives", async () => {
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("any" as never, undefined as never);
    await vi.waitFor(() => expect(child.send).toHaveBeenCalled());
    child.emit("message", { replyTo: getId(), ok: true, data: "result-value" });
    await expect(promise).resolves.toBe("result-value");
  });

  it("rechecks cancellation after waiting for native launch context", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = true;
    const { client, child } = makeClient({
      prepareStartThread: async (payload) => {
        started.resolve();
        await release.promise;
        return payload;
      },
    });
    const calls = child.send.mock.calls.length;
    const pending = client.call(
      "startThread",
      {
        threadId: "t",
        projectLocation: { kind: "posix", path: "/project" },
        agentKind: "codex",
        config: { model: "test" },
        prompt: "Inspect",
        initialSize: { cols: 90, rows: 30 },
      },
      {
        assertLaunchCurrent: () => {
          if (!active) throw new Error("launch cancelled");
        },
      },
    );
    await started.promise;
    active = false;
    release.resolve();
    await expect(pending).rejects.toThrow("launch cancelled");
    expect(child.send.mock.calls).toHaveLength(calls);
  });

  it.each(["startThread", "ensureThreadRunning"] as const)(
    "holds %s before dispatch and fails closed on a rejected touch",
    async (procedure) => {
      const started = Promise.withResolvers<void>();
      const touch = Promise.withResolvers<void>();
      const { client, child } = makeClient({
        prepareRuntimeLaunch: () => {
          started.resolve();
          return touch.promise;
        },
      });
      const calls = child.send.mock.calls.length;
      const request = client.call(procedure, {
        threadId: "t",
        projectLocation: { kind: "posix", path: "/project" },
        agentKind: "codex",
        config: { model: "test" },
        prompt: "Inspect",
        initialSize: { cols: 90, rows: 30 },
      });
      await started.promise;
      expect(child.send.mock.calls).toHaveLength(calls);
      touch.reject(new Error("touch refused"));
      await expect(request).rejects.toThrow("touch refused");
      expect(child.send.mock.calls).toHaveLength(calls);
    },
  );

  it.each(["startThread", "ensureThreadRunning"] as const)(
    "applies main-process start invariants to %s",
    async (procedure) => {
      const { client, child } = makeClient({
        prepareStartThread: (payload) => ({
          ...payload,
          invariantDisabledBuiltInMcpServerIds: ["crossagents"],
        }),
      });
      let request: { id: string; payload: unknown } | undefined;
      child.send.mockImplementation((message, callback) => {
        request = message as { id: string; payload: unknown };
        callback?.();
        return true;
      });
      const promise = client.call(procedure, {
        threadId: "child-thread",
        projectLocation: { kind: "windows", path: "C:\\repo" },
        agentKind: "codex",
        config: { model: "test" },
        prompt: "Inspect this.",
        initialSize: { cols: 120, rows: 40 },
      });
      await vi.waitFor(() => expect(request).toBeDefined());
      expect(request?.payload).toMatchObject({
        invariantDisabledBuiltInMcpServerIds: ["crossagents"],
      });
      child.emit("message", { replyTo: request!.id, ok: true, data: { threadId: "child-thread" } });
      await expect(promise).resolves.toEqual({ threadId: "child-thread" });
    },
  );

  it("applies host launch invariants to a controlled execution's nested launch", async () => {
    const { client, child } = makeClient({
      prepareStartThread: (payload) => ({
        ...payload,
        invariantDisabledBuiltInMcpServerIds: ["crossagents"],
      }),
    });
    let request: { id: string; type: string; payload: unknown } | undefined;
    child.send.mockImplementation((message, callback) => {
      request = message as typeof request;
      callback?.();
      return true;
    });
    const promise = client.call("controlThreadExecution", {
      version: 2,
      action: "start",
      operationId: "b36805a3-1c39-49af-af5c-3fe205ad45ef",
      launch: {
        threadId: "controlled",
        agentKind: "neutral",
        projectLocation: { kind: "posix", path: "/repo" },
        config: { model: "model" },
        prompt: "Inspect",
        initialSize: { cols: 80, rows: 24 },
      },
    });
    await vi.waitFor(() => expect(request).toBeDefined());
    expect(request).toMatchObject({
      type: "controlThreadExecution",
      payload: { launch: { invariantDisabledBuiltInMcpServerIds: ["crossagents"] } },
    });
    child.emit("message", {
      replyTo: request!.id,
      ok: true,
      data: {
        version: 2,
        state: "started",
        operationId: "b36805a3-1c39-49af-af5c-3fe205ad45ef",
        threadId: "controlled",
      },
    });
    await expect(promise).resolves.toMatchObject({ state: "started" });
  });

  it.each([false, true])(
    "negotiates controlled workspace v3 without unscoped fallback (old peer: %s)",
    async (oldPeer) => {
      const operationId = "b36805a3-1c39-49af-af5c-3fe205ad45ef";
      const scope = {
        primaryLocation: { kind: "posix" as const, path: "/repo" },
        additionalDirectories: [{ kind: "posix" as const, path: "/extra" }],
        revision: 2,
      };
      const { client, child } = makeClient({
        prepareWorkspaceLaunch: () => ({ owner: "actual-host-owner", scope }),
      });
      const messages: Array<{
        id: string;
        type: string;
        payload: { action: string; version: number };
      }> = [];
      child.send.mockImplementation((message, callback) => {
        const request = message as (typeof messages)[number];
        messages.push(request);
        callback?.();
        if (request.payload.action === "support")
          queueMicrotask(() =>
            child.emit(
              "message",
              oldPeer
                ? {
                    replyTo: request.id,
                    ok: false,
                    error: "Unknown private workspace-runtime-v3 request",
                  }
                : { replyTo: request.id, ok: true, data: { version: 3, incarnation: operationId } },
            ),
          );
        else
          queueMicrotask(() =>
            child.emit("message", {
              replyTo: request.id,
              ok: true,
              data: { version: 2, operationId, threadId: "controlled", state: "started" },
            }),
          );
        return true;
      });
      const run = client.call("controlThreadExecution", {
        version: 2,
        action: "start",
        operationId,
        launch: {
          threadId: "controlled",
          agentKind: "neutral",
          projectLocation: scope.primaryLocation,
          config: { model: "model" },
          prompt: "Inspect",
          initialSize: { cols: 80, rows: 24 },
        },
      });
      const result = await run.catch((error: unknown) => error);
      const expectedError = { message: expect.stringContaining("approved folders") };
      expect(result).toMatchObject(oldPeer ? expectedError : { state: "started" });
      expect(messages).toHaveLength(oldPeer ? 1 : 2);
      expect(messages.at(-1)).toMatchObject({
        type: "workspace-runtime-v3",
        payload: oldPeer
          ? { version: 3, action: "support" }
          : { version: 3, action: "launch", operationId, scope },
      });
      expect(messages.every((message) => message.type === "workspace-runtime-v3")).toBe(true);
    },
  );

  it("rejects when the reply reports failure", async () => {
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("any" as never, undefined as never);
    await vi.waitFor(() => expect(child.send).toHaveBeenCalled());
    child.emit("message", { replyTo: getId(), ok: false, error: "handler failed" });
    await expect(promise).rejects.toThrow("handler failed");
  });

  it("times out a request whose reply never arrives", async () => {
    vi.useFakeTimers();
    const { client, child } = makeClient();
    captureSentId(child);
    const promise = client.call("slow" as never, undefined as never);
    // Capture the eventual rejection now so it is never an unhandled rejection.
    const guarded = promise.catch((error: unknown) => error);
    // Flush the `await startedGate` continuation so the request + timer register…
    await vi.advanceTimersByTimeAsync(0);
    expect(child.send).toHaveBeenCalled();
    // …then advance past the timeout window.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
    const error = await guarded;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/timed out/);
  });

  it("keeps a queued binary update request alive beyond the ordinary ten-minute deadline", async () => {
    vi.useFakeTimers();
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    let settled = false;
    const promise = client.call("updateAgentBinary", { agentKind: "test-agent", envKind: "posix" });
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(settled).toBe(false);
    child.emit("message", {
      replyTo: getId(),
      ok: true,
      data: { ok: true, strategy: "npm-global" },
    });
    await expect(promise).resolves.toEqual({ ok: true, strategy: "npm-global" });
  });

  it("clears the timeout once resolved (no late rejection)", async () => {
    vi.useFakeTimers();
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("any" as never, undefined as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.send).toHaveBeenCalled();
    child.emit("message", { replyTo: getId(), ok: true, data: "ok" });
    await expect(promise).resolves.toBe("ok");
    // Advancing past the timeout window must not produce a late rejection.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
  });
});

describe("SupervisorClient typed refusal rehydration", () => {
  beforeEach(() => {
    forkMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  it("rehydrates errorCode and retryAfterMs onto the rejected error", async () => {
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("startThread", { threadId: "thread-a" } as never);
    child.emit("message", {
      replyTo: getId(),
      ok: false,
      error: "Host agent-session capacity is full.",
      errorCode: "host_resource_busy",
      retryAfterMs: 250,
    });

    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(isHostResourceBusyError(error)).toBe(true);
    expect(error).toMatchObject({ code: "host_resource_busy", retryAfterMs: 250 });
  });

  it("rehydrates a Git admission refusal without classifying it as host admission", async () => {
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("getGitStatus", { projectLocation: {} } as never);
    child.emit("message", {
      replyTo: getId(),
      ok: false,
      error: "Git short admission queue is full.",
      errorCode: GIT_ADMISSION_QUEUE_FULL_CODE,
      retryAfterMs: 500,
    });

    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(isGitProcessAdmissionRefusal(error)).toBe(true);
    expect(isHostResourceBusyError(error)).toBe(false);
    expect(error).toMatchObject({ code: GIT_ADMISSION_QUEUE_FULL_CODE, retryAfterMs: 500 });
  });

  it("rehydrates the typed missing-session refusal onto its own carrier, not a pressure class", async () => {
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("sendThreadInput", { threadId: "t1" } as never);
    child.emit("message", {
      replyTo: getId(),
      ok: false,
      error: "Unknown thread session: t1",
      errorCode: THREAD_SESSION_ABSENCE_REFUSAL_CODE,
    });

    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(isThreadSessionAbsenceRefusal(error)).toBe(true);
    expect(isHostResourceBusyError(error)).toBe(false);
    expect(isGitProcessAdmissionRefusal(error)).toBe(false);
    expect(error).toMatchObject({ code: THREAD_SESSION_ABSENCE_REFUSAL_CODE });
    expect((error as Error).message).toBe("Unknown thread session: t1");
    expect((error as { retryAfterMs?: number }).retryAfterMs).toBeUndefined();
  });

  it("rehydrates the typed launch-failed refusal onto its own carrier, not a pressure class", async () => {
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("startThread", { threadId: "t1" } as never);
    child.emit("message", {
      replyTo: getId(),
      ok: false,
      error: "Provider session failed during open",
      errorCode: THREAD_LAUNCH_FAILED_REFUSAL_CODE,
    });

    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(isThreadLaunchFailedRefusal(error)).toBe(true);
    expect(isHostResourceBusyError(error)).toBe(false);
    expect(isGitProcessAdmissionRefusal(error)).toBe(false);
    expect(error).toMatchObject({ code: THREAD_LAUNCH_FAILED_REFUSAL_CODE });
    expect((error as Error).message).toBe("Provider session failed during open");
    expect((error as { retryAfterMs?: number }).retryAfterMs).toBeUndefined();
  });

  it("keeps a predecessor message-only unknown-session reply untyped", async () => {
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("sendThreadInput", { threadId: "t1" } as never);
    child.emit("message", { replyTo: getId(), ok: false, error: "Unknown thread session: t1" });

    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    // The local IPC path degrades to the historical plain Error: the message
    // survives for the existing matchers, and no code is ever invented.
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Unknown thread session: t1");
    expect(isThreadSessionAbsenceRefusal(error)).toBe(false);
    expect(isHostResourceBusyError(error)).toBe(false);
    expect((error as { code?: unknown }).code).toBeUndefined();
  });

  it("keeps an old message-only failure reply graceful", async () => {
    const { client, child } = makeClient();
    const getId = captureSentId(child);
    const promise = client.call("startThread", { threadId: "thread-a" } as never);
    child.emit("message", { replyTo: getId(), ok: false, error: "Unknown thread session." });

    const error = (await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    )) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Unknown thread session.");
    expect(isHostResourceBusyError(error)).toBe(false);
    expect((error as { code?: unknown }).code).toBeUndefined();
  });

  it("rejects typed without forking when startIfNeeded is false and nothing is running", async () => {
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: true,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/lazy-base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });

    await expect(
      client.call("getResourceAdmissionStatus", {}, { startIfNeeded: false }),
    ).rejects.toBeInstanceOf(SupervisorUnavailableError);
    expect(forkMock).not.toHaveBeenCalled();
  });

  it("peeks as unavailable without forking a lazy supervisor", async () => {
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: true,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/lazy-base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
    });

    await expect(client.peekResourceAdmissionStatus()).resolves.toEqual({
      kind: "unavailable",
      reason: "supervisor-not-running",
    });
    expect(forkMock).not.toHaveBeenCalled();
  });

  it("returns the on-demand status and degrades safely on an old supervisor failure", async () => {
    const { client, child } = makeClient();
    const requests: string[] = [];
    child.send.mockImplementation((message, callback) => {
      requests.push((message as { id: string }).id);
      callback?.();
      return true;
    });
    const status = {
      resolution: { kind: "configured" },
      policy: {
        maxActiveAgentSessions: 1,
        maxActiveTerminalShells: 0,
        maxActiveGenerationHelpers: 0,
        overloadRetryAfterMs: 1_000,
      },
      usage: {
        agentSessions: { active: 1, pending: 0, retiring: 0 },
        terminalShells: { active: 0, pending: 0, retiring: 0 },
        generationHelpers: { active: 0, pending: 0, retiring: 0 },
        total: 1,
        refusals: 0,
      },
    };

    const peek = client.peekResourceAdmissionStatus();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    child.emit("message", { replyTo: requests[0], ok: true, data: status });
    await expect(peek).resolves.toEqual({ kind: "available", status });

    // An older supervisor loud-rejects the unknown procedure with a failure
    // reply; diagnostics degrade to unavailable instead of inventing zeroes.
    const failing = client.peekResourceAdmissionStatus();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    child.emit("message", {
      replyTo: requests[1],
      ok: false,
      error: "Supervisor request handler is not a function",
    });
    await expect(failing).resolves.toEqual({ kind: "unavailable", reason: "supervisor-error" });
  });
});

describe("SupervisorClient admission diagnostics budget", () => {
  beforeEach(() => {
    forkMock.mockReset();
    setPriorityMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retires a hung diagnostics request at the short deadline and ignores a late reply", async () => {
    vi.useFakeTimers();
    const { client, child } = makeClient();
    const ids: string[] = [];
    child.send.mockImplementation((message, callback) => {
      ids.push((message as { id: string }).id);
      callback?.();
      return true;
    });

    const peek = client.peekResourceAdmissionStatus();
    let outcome: unknown = "pending";
    void peek.then((value) => {
      outcome = value;
    });
    expect(ids).toHaveLength(1);
    expect(pendingRequestCount(client)).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome).toEqual({ kind: "unavailable", reason: "supervisor-error" });
    // The deadline retired the actual request bookkeeping and its timer.
    expect(pendingRequestCount(client)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // A late reply for the retired request is ignored, and the expired peek
    // sends no follow-up request of its own.
    child.emit("message", { replyTo: ids[0], ok: true, data: admissionStatusFixture() });
    expect(pendingRequestCount(client)).toBe(0);
    expect(ids).toHaveLength(1);

    // The next peek is a fresh read, not a cached result.
    const after = client.peekResourceAdmissionStatus();
    expect(ids).toHaveLength(2);
    child.emit("message", { replyTo: ids[1], ok: true, data: admissionStatusFixture() });
    await expect(after).resolves.toEqual({
      kind: "available",
      status: admissionStatusFixture(),
    });
  });

  it("coalesces concurrent diagnostics peeks and reads fresh after they settle", async () => {
    const { client, child } = makeClient();
    const ids: string[] = [];
    child.send.mockImplementation((message, callback) => {
      ids.push((message as { id: string }).id);
      callback?.();
      return true;
    });

    const first = client.peekResourceAdmissionStatus();
    const second = client.peekResourceAdmissionStatus();
    const third = client.peekResourceAdmissionStatus();
    expect(ids).toHaveLength(1);

    child.emit("message", { replyTo: ids[0], ok: true, data: admissionStatusFixture() });
    const available = { kind: "available", status: admissionStatusFixture() } as const;
    await expect(Promise.all([first, second, third])).resolves.toEqual([
      available,
      available,
      available,
    ]);

    // Coalescing is not caching: the next peek issues a new request.
    const fourth = client.peekResourceAdmissionStatus();
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
    child.emit("message", { replyTo: ids[1], ok: true, data: admissionStatusFixture() });
    await expect(fourth).resolves.toEqual({
      kind: "available",
      status: admissionStatusFixture(),
    });
  });

  it("answers unavailable at once during a stop transition while ordinary calls still wait", async () => {
    const { client, child } = makeClient();
    const ids: string[] = [];
    child.send.mockImplementation((message, callback) => {
      ids.push((message as { id: string }).id);
      callback?.();
      return true;
    });

    const stopping = client.stop(new Error("stopping"));
    const peek = client.peekResourceAdmissionStatus();
    let peekOutcome: unknown = "pending";
    void peek.then((value) => {
      peekOutcome = value;
    });
    await vi.waitFor(() => expect(peekOutcome).not.toBe("pending"), { timeout: 250 });
    expect(peekOutcome).toEqual({
      kind: "unavailable",
      reason: "supervisor-not-running",
    });
    expect(child.send).not.toHaveBeenCalled();

    // Ordinary callers keep the historical semantics: an RPC parks on the
    // transition and proceeds once the supervisor is replaced.
    const call = client.call("any" as never, undefined as never);
    expect(child.send).not.toHaveBeenCalled();
    child.emit("close", 0);
    await stopping;
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    child.emit("message", { replyTo: ids[0], ok: true, data: "proceeded" });
    await expect(call).resolves.toBe("proceeded");
  });
});

describe("SupervisorClient lifecycle", () => {
  beforeEach(() => {
    forkMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("terminates the supervisor tree without restarting it when disposed", async () => {
    vi.useFakeTimers();
    const { client, child } = makeClient();

    const disposing = client.dispose();
    child.emit("exit", 1);
    child.emit("close", 1);
    await disposing;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(terminateChildProcessTreeMock).toHaveBeenCalledExactlyOnceWith(child);
    expect(forkMock).toHaveBeenCalledOnce();
  });

  it("joins queued thread mutations before disposal resolves", async () => {
    const { client, child } = makeClient();
    const first = client.call("startThread", { threadId: "thread-a" } as never);
    const queued = client.call("sendThreadInput", { threadId: "thread-a" } as never);

    const disposal = client.dispose();
    child.emit("close", 0);
    await disposal;

    await expect(first).rejects.toThrow("Supervisor exited");
    await expect(queued).rejects.toThrow("cancelled by a control operation");
  });
});

describe("SupervisorClient event-flow-control negotiation", () => {
  beforeEach(() => {
    forkMock.mockReset();
    setPriorityMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  it("never sends set-event-backpressure to a legacy peer without the capability", () => {
    const { client, child } = makeClient();

    client.setEventBackpressured(true, "host-persistence-degraded");
    client.setEventBackpressured(false);

    expect(client.getPeerFlowControlVersions()).toEqual([]);
    expect(child.send).not.toHaveBeenCalled();
  });
  it("sends set-event-backpressure only after the peer advertises version 1", () => {
    const onFlowControlReady = vi.fn<() => void>();
    const { client, child } = makeClient({ onFlowControlReady } as never);

    child.emit("message", { kind: "supervisor-flow-control-capabilities", versions: [1] });
    client.setEventBackpressured(true, "host-persistence-refusing");
    client.setEventBackpressured(false);

    expect(onFlowControlReady).toHaveBeenCalledOnce();
    expect(client.getPeerFlowControlVersions()).toEqual([1]);
    expect(child.send).toHaveBeenNthCalledWith(
      1,
      {
        control: "set-event-backpressure",
        paused: true,
        reason: "host-persistence-refusing",
      },
      expect.any(Function),
    );
    expect(child.send).toHaveBeenNthCalledWith(
      2,
      { control: "set-event-backpressure", paused: false },
      expect.any(Function),
    );
  });

  it("keeps the output-pressure plane independent of the capability", () => {
    const { client, child } = makeClient();

    client.setOutputBackpressured(true);

    expect(child.send).toHaveBeenCalledWith(
      { control: "set-output-backpressure", paused: true },
      expect.any(Function),
    );
  });

  it("catches a consumer throw instead of letting it escape the IPC handler", () => {
    const reportError = vi.fn<(error: unknown) => void>();
    const { child } = makeClient({
      onEvent: () => {
        throw new Error("consumer boom");
      },
      reportError,
    } as never);

    expect(() => child.emit("message", { type: "thread-reset", threadId: "t1" })).not.toThrow();
    expect(reportError).toHaveBeenCalledOnce();
  });
});

describe("SupervisorClient canonical credit negotiation (B1)", () => {
  beforeEach(() => {
    forkMock.mockReset();
    setPriorityMock.mockReset();
    terminateChildProcessTreeMock.mockReset();
  });

  function advertise(
    child: FakeChild,
    capabilities: {
      supportsCanonicalCredit?: boolean;
      canonicalFlowGeneration?: string;
    } = {},
  ): void {
    child.emit("message", {
      kind: "supervisor-flow-control-capabilities",
      versions: [1],
      ...capabilities,
    });
  }

  it("grants a credit window only to a credit-capable peer, echoing its boot generation", () => {
    const { client, child } = makeClient();
    advertise(child);

    client.setEventBackpressured(true, "host-persistence-degraded", {
      canonicalCreditBytes: 5_000,
      threadIds: ["t1"],
    });
    expect(child.send).toHaveBeenLastCalledWith(
      {
        control: "set-event-backpressure",
        paused: true,
        reason: "host-persistence-degraded",
        threadIds: ["t1"],
      },
      expect.any(Function),
    );

    advertise(child, { supportsCanonicalCredit: true, canonicalFlowGeneration: "boot-1" });
    client.setEventBackpressured(false, undefined, {
      canonicalCreditBytes: 5_000,
      canonicalAckSeq: 0,
    });
    expect(child.send).toHaveBeenLastCalledWith(
      {
        control: "set-event-backpressure",
        paused: false,
        canonicalCreditBytes: 5_000,
        canonicalFlowGeneration: "boot-1",
        canonicalAckSeq: 0,
      },
      expect.any(Function),
    );
    expect(client.getPeerCanonicalCapabilities()).toMatchObject({
      supportsCanonicalCredit: true,
      generation: "boot-1",
    });
  });

  it("coalesces acks and never sends one to a legacy peer", async () => {
    const { client, child } = makeClient();

    client.acknowledgeCanonicalFlow(3);
    expect(child.send).not.toHaveBeenCalled();

    advertise(child, { supportsCanonicalCredit: true, canonicalFlowGeneration: "boot-1" });
    expect(client.getPeerCanonicalCapabilities().supportsCanonicalCredit).toBe(true);

    client.acknowledgeCanonicalFlow(3);
    client.acknowledgeCanonicalFlow(5);
    client.acknowledgeCanonicalFlow(4);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(child.send).toHaveBeenCalledExactlyOnceWith(
      { control: "ack-canonical-flow", ackSeq: 5, generation: "boot-1" },
      expect.any(Function),
    );

    // Re-acking an already-acked sequence is a no-op.
    child.send.mockClear();
    client.acknowledgeCanonicalFlow(5);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(child.send).not.toHaveBeenCalled();
  });

  it("drops an ack scheduled for a replaced supervisor generation", async () => {
    const { client, child } = makeClient();
    advertise(child, { supportsCanonicalCredit: true, canonicalFlowGeneration: "boot-1" });

    client.acknowledgeCanonicalFlow(4);
    // The replacement advertises a new generation before the coalesced ack
    // fires: the old sequence must never be sent against the new ledger.
    advertise(child, { supportsCanonicalCredit: true, canonicalFlowGeneration: "boot-2" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(child.send).not.toHaveBeenCalled();

    client.acknowledgeCanonicalFlow(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(child.send).toHaveBeenCalledExactlyOnceWith(
      { control: "ack-canonical-flow", ackSeq: 1, generation: "boot-2" },
      expect.any(Function),
    );
  });
});

describe("SupervisorClient transport injection", () => {
  beforeEach(() => {
    forkMock.mockReset();
  });

  it("routes sends and inbound replies through an injected FramedIpcChannel", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const listeners = new Set<(message: unknown) => void>();
    const send = vi.fn<(message: unknown, callback?: SendCallback) => boolean>(
      (_message, callback) => {
        callback?.(null);
        return true;
      },
    );
    const close = vi.fn<() => void>();
    const transport = {
      isConnected: true,
      send,
      onMessage: (listener: (message: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onClose: () => () => undefined,
      close,
    };
    const transportFactory = vi.fn<NonNullable<SupervisorClientOptions["transportFactory"]>>(
      () => transport,
    );
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: true,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
      transportFactory,
    });
    void client.start();

    expect(transportFactory).toHaveBeenCalledWith(child);

    const reply = client.confirmCrossHostThreadGrants("request-1", true);
    const request = send.mock.calls[0]?.[0] as {
      id: string;
      type: string;
      payload: unknown;
    };
    expect(request).toMatchObject({
      type: "cross-host-grants-confirm-v1",
      payload: { requestId: "request-1", ok: true },
    });
    // The injected channel replaces Node fork IPC for outbound traffic.
    expect(child.send).not.toHaveBeenCalled();

    for (const listener of listeners) listener({ replyTo: request.id, ok: true, data: undefined });
    await expect(reply).resolves.toBeUndefined();

    child.emit("close", 0);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("rejects in-flight requests when an injected channel closes before child exit", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const closeListeners = new Set<(error?: Error) => void>();
    const send = vi.fn<(message: unknown, callback?: SendCallback) => boolean>(
      (_message, callback) => {
        callback?.(null);
        return true;
      },
    );
    const close = vi.fn<() => void>();
    const transport = {
      isConnected: true,
      send,
      onMessage: () => () => undefined,
      onClose: (listener: (error?: Error) => void) => {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      close,
    };
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: true,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      onEvent: vi.fn<(event: SupervisorEvent) => void>(),
      onReset: vi.fn<() => void>(),
      transportFactory: () => transport,
    });
    void client.start();

    const reply = client.confirmCrossHostThreadGrants("request-1", true);
    expect(send).toHaveBeenCalledTimes(1);

    const failure = new Error("Supervisor socket closed.");
    for (const listener of closeListeners) listener(failure);

    // The request settles from the close signal, not from its timeout.
    await expect(reply).rejects.toBe(failure);
    expect(close).toHaveBeenCalledTimes(1);

    child.emit("close", 0);
  });
});
