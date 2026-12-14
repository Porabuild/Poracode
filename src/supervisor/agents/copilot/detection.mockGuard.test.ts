import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_AGENTS_ENV } from "@/supervisor/agentLaunchGuard";
import type { AcpProbeResult } from "../acp";
import type { DetectProbeCtx } from "../base";
import {
  ACP_TRANSPORT,
  type NativeTransportCapability,
  type ProviderTransportLaunchSpec,
  type ProviderTransportProcess,
  type StartedProviderTransport,
} from "@/shared/native/providerTransportClient";

const mocks = vi.hoisted(() => ({
  probeAcpCapabilities:
    vi.fn<
      (
        command: string,
        args: string[],
        cwd: string,
        options?: { timeoutMs?: number; label?: string },
      ) => Promise<AcpProbeResult | undefined>
    >(),
  startProviderTransport:
    vi.fn<
      (
        capability: NativeTransportCapability,
        spec: ProviderTransportLaunchSpec,
      ) => Promise<StartedProviderTransport>
    >(),
  stopProviderTransport: vi.fn<(child: ProviderTransportProcess) => Promise<void>>(),
}));

// Only the shared ACP probe is replaced (its refusal is covered by the guard
// suite); every other `../acp` export stays real for the capability merge.
vi.mock("../acp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp")>()),
  probeAcpCapabilities: mocks.probeAcpCapabilities,
}));

vi.mock("@/shared/native/providerTransportClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/providerTransportClient")>()),
  startProviderTransport: mocks.startProviderTransport,
}));
vi.mock("@/shared/native/stopProviderTransport", () => ({
  stopProviderTransport: mocks.stopProviderTransport,
}));

import { copilotDetectionSpec } from "./detection";

const workDir = "/tmp/copilot-detection-transport-test";
const fixtureCommand = "/tmp/copilot-detection-transport-test/copilot";
let fakeChild: ProviderTransportProcess;

function createFakeChild(): ProviderTransportProcess {
  const child = Object.assign(new EventEmitter(), {
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    requestMessages: new Writable({
      objectMode: true,
      write(_message, _encoding, callback) {
        callback();
      },
    }),
    messages: new PassThrough({ objectMode: true }),
    stderr: new PassThrough(),
    pid: 123,
    providerPid: 456,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: vi.fn<() => boolean>(() => true),
    ref() {
      return this;
    },
    unref() {
      return this;
    },
  });
  return child as unknown as ProviderTransportProcess;
}

beforeEach(() => {
  fakeChild = createFakeChild();
  mocks.startProviderTransport.mockReset().mockResolvedValue({
    child: fakeChild,
    ready: Promise.resolve(),
  });
  mocks.stopProviderTransport.mockReset().mockImplementation(async (child) => {
    (child.messages as PassThrough).end();
    child.requestMessages.end();
    child.stderr.end();
  });
  mocks.probeAcpCapabilities.mockReset();
  mocks.probeAcpCapabilities.mockResolvedValue({
    models: [{ id: "fixture-model", label: "Fixture Model" }],
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function mockSessionEnv(): void {
  vi.stubEnv(MOCK_AGENTS_ENV, "1");
  vi.stubEnv("PORACODE_IS_DEV", "1");
}

function realModeEnv(): void {
  vi.stubEnv(MOCK_AGENTS_ENV, "0");
}

function probeCtx(signal?: AbortSignal): DetectProbeCtx {
  return {
    location: { kind: "posix", path: workDir },
    executablePath: fixtureCommand,
    ...(signal ? { signal } : {}),
  };
}

describe("copilot model-effort probe mock-QA guard", () => {
  it("refuses the model-effort session before starting native transport", async () => {
    mockSessionEnv();
    const result = await copilotDetectionSpec.capabilitiesProbe?.(probeCtx());

    expect(result?.models).toHaveLength(1);
    // `copilotDefaultCapabilities` always carries an (empty) efforts map.
    expect(result?.modelEfforts).toEqual({});
    expect(mocks.startProviderTransport).not.toHaveBeenCalled();
    // The probe's internal sweep timeout (15s) must never be reached here.
  }, 20_000);

  it("starts the ACP native transport and stops it when model probing is aborted", async () => {
    realModeEnv();
    const abort = new AbortController();
    const pending = copilotDetectionSpec.capabilitiesProbe?.(probeCtx(abort.signal));
    await vi.waitFor(() => expect(mocks.startProviderTransport).toHaveBeenCalledOnce());
    abort.abort();

    const result = await pending;
    expect(mocks.startProviderTransport).toHaveBeenCalledWith(
      ACP_TRANSPORT,
      expect.objectContaining({ command: fixtureCommand, args: ["--acp", "--stdio"] }),
    );
    expect(mocks.stopProviderTransport).toHaveBeenCalledExactlyOnceWith(fakeChild);
    expect(result?.modelEfforts).toEqual({});
    expect(result?.models).toHaveLength(1);
  });
});
