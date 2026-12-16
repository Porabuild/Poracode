vi.mock(
  "@/shared/ipc/transport/framedChild",
  async () => import("@/shared/ipc/transport/framedChild.testFixtures"),
);
vi.mock(
  "@/host/supervisor/nativeSupervisor",
  async () => import("@/host/supervisor/nativeSupervisor.testFixtures"),
);
import { EventEmitter } from "node:events";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SUPERVISOR_EVENT_BACKPRESSURE_VERSION,
  isSupervisorFlowControl,
  type SupervisorEvent,
  type SupervisorFlowControl,
} from "@/shared/ipc";
import {
  FramedIpcTransport,
  type FramedIpcChannel,
} from "@/shared/ipc/transport/framedIpcTransport";
import type { HostResourceAdmissionStatus } from "@/shared/hostResourceAdmission";
import { SupervisorClient } from "@/host/supervisor/SupervisorClient";

const forkMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: forkMock };
});

vi.mock("@/supervisor/pty/ptyFactory", () => ({
  resolveSupervisorExecdPath: () => undefined,
}));

type SendCallback = (error?: Error | null) => void;

interface FakeChild extends EventEmitter {
  connected: boolean;
  exitCode?: number | null;
  stdout: null;
  stderr: null;
  send: ReturnType<typeof vi.fn<(message: unknown, callback?: SendCallback) => boolean>>;
  kill: ReturnType<typeof vi.fn<() => boolean>>;
}

interface FramedRequest {
  id: string;
  type: string;
  payload: unknown;
}

interface FramedLoopback {
  server: Server;
  host: FramedIpcTransport;
  supervisor: FramedIpcTransport;
}

let activeClients: Array<{ client: SupervisorClient; child: FakeChild }> = [];
let activeLoopbacks: FramedLoopback[] = [];

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.connected = true;
  child.stdout = null;
  child.stderr = null;
  child.send = vi.fn<(message: unknown, callback?: SendCallback) => boolean>(() => true);
  child.kill = vi.fn<() => boolean>(() => true);
  return child;
}

async function connectFramedLoopback(): Promise<FramedLoopback> {
  const server = createServer();
  const accepted = new Promise<Socket>((resolve, reject) => {
    server.once("connection", resolve);
    server.once("error", reject);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const hostSocket = connect({ host: "127.0.0.1", port: address.port });
  const supervisorSocket = await accepted;
  const host = new FramedIpcTransport(hostSocket, { role: "host" });
  const supervisor = new FramedIpcTransport(supervisorSocket, { role: "supervisor" });
  await Promise.all([host.ready, supervisor.ready]);
  return { server, host, supervisor };
}

function trackLoopback(loopback: FramedLoopback): FramedLoopback {
  activeLoopbacks.push(loopback);
  return loopback;
}

function makeClient(transport: FramedIpcChannel<unknown, unknown>) {
  const child = makeFakeChild();
  forkMock.mockReturnValue(child);
  const onEvent = vi.fn<(event: SupervisorEvent) => void>();
  const onReset = vi.fn<() => void>();
  const onFlowControlReady = vi.fn<() => void>();
  const onOutputShed = vi.fn<(threadIds: string[]) => void>();
  const reportError = vi.fn<(error: unknown) => void>();
  const client = new SupervisorClient({
    appVersion: "test",
    isDev: false,
    supervisorPath: "/fake/supervisor.cjs",
    wslHelpersDir: "/fake/wsl",
    secretStorageKey: "key",
    baseDir: "/base",
    transportFactory: () => transport,
    onEvent,
    onReset,
    onFlowControlReady,
    onOutputShed,
    reportError,
  });
  const tracked = { client, child };
  activeClients.push(tracked);
  return { ...tracked, onEvent, onReset, onFlowControlReady, onOutputShed, reportError };
}

function isFramedRequest(message: unknown): message is FramedRequest {
  if (typeof message !== "object" || message === null) return false;
  const candidate = message as Record<string, unknown>;
  return typeof candidate.id === "string" && typeof candidate.type === "string";
}

function admissionStatusFixture(): HostResourceAdmissionStatus {
  return {
    resolution: { kind: "configured" },
    policy: {
      maxActiveAgentSessions: 2,
      maxActiveTerminalShells: 1,
      maxActiveGenerationHelpers: 0,
      overloadRetryAfterMs: 1_000,
    },
    usage: {
      agentSessions: { active: 0, pending: 0, retiring: 0 },
      terminalShells: { active: 0, pending: 0, retiring: 0 },
      generationHelpers: { active: 0, pending: 0, retiring: 0 },
      total: 0,
      refusals: 0,
    },
  };
}

afterEach(async () => {
  for (const { client, child } of activeClients) {
    child.connected = false;
    child.exitCode = 0;
    await client.dispose().catch(() => undefined);
  }
  activeClients = [];
  for (const loopback of activeLoopbacks) {
    loopback.host.close();
    loopback.supervisor.close();
    await new Promise<void>((resolve) => loopback.server.close(() => resolve()));
  }
  activeLoopbacks = [];
  forkMock.mockReset();
});

describe("supervisor IPC over a framed socket", () => {
  it("carries a SupervisorClient request and supervisor reply over a loopback socket", async () => {
    const loopback = trackLoopback(await connectFramedLoopback());
    const requests: FramedRequest[] = [];
    const status = admissionStatusFixture();
    loopback.supervisor.onMessage((message) => {
      if (!isFramedRequest(message)) return;
      requests.push(message);
      loopback.supervisor.send({ replyTo: message.id, ok: true, data: status });
    });
    const { client, reportError } = makeClient(loopback.host);
    await client.start();

    const result = await client.call("getResourceAdmissionStatus", {});

    expect(result).toEqual(status);
    expect(requests).toEqual([
      expect.objectContaining({ type: "getResourceAdmissionStatus", payload: {} }),
    ]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("carries flow-control events and host controls over the framed socket", async () => {
    const loopback = trackLoopback(await connectFramedLoopback());
    const controls: SupervisorFlowControl[] = [];
    loopback.supervisor.onMessage((message) => {
      if (isSupervisorFlowControl(message)) controls.push(message);
    });
    const { client, onFlowControlReady, onOutputShed } = makeClient(loopback.host);
    await client.start();

    loopback.supervisor.send({
      kind: "supervisor-flow-control-capabilities",
      versions: [SUPERVISOR_EVENT_BACKPRESSURE_VERSION],
      maxInFlightBytes: 4_096,
      maxEnvelopeBytes: 1_024,
      supportsCanonicalCredit: false,
    });
    await vi.waitFor(() => expect(onFlowControlReady).toHaveBeenCalledTimes(1));
    expect(client.getPeerFlowControlVersions()).toEqual([SUPERVISOR_EVENT_BACKPRESSURE_VERSION]);

    loopback.supervisor.send({ kind: "supervisor-output-shed", threadIds: ["thread-a"] });
    await vi.waitFor(() => expect(onOutputShed).toHaveBeenCalledWith(["thread-a"]));

    client.setEventBackpressured(true, "host-persistence-degraded", {
      threadIds: ["thread-a"],
    });
    await vi.waitFor(() =>
      expect(controls).toContainEqual({
        control: "set-event-backpressure",
        paused: true,
        reason: "host-persistence-degraded",
        threadIds: ["thread-a"],
      }),
    );
  });

  it("rejects in-flight requests and resets on a clean supervisor disconnect", async () => {
    const loopback = trackLoopback(await connectFramedLoopback());
    const requests: FramedRequest[] = [];
    loopback.supervisor.onMessage((message) => {
      if (isFramedRequest(message)) requests.push(message);
    });
    const { client, child, onReset } = makeClient(loopback.host);
    await client.start();

    const pending = client.call("getResourceAdmissionStatus", {});
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    loopback.supervisor.close();

    await expect(pending).rejects.toThrow(
      "Supervisor transport closed before the supervisor exited.",
    );
    expect(onReset).not.toHaveBeenCalled();

    child.emit("close", 0);
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
