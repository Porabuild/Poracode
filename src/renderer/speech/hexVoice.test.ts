import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HexVoiceJob, HexVoiceRequest, HexVoiceResponse } from "@/shared/contracts/hexVoice";
import { HEX_VOICE_CHUNK_BYTES, HEX_VOICE_MAX_AUDIO_BYTES } from "@/shared/contracts/hexVoice";
import {
  encodeVoiceWav,
  createHexVoiceSession,
  HexVoiceError,
  listHexVoiceModels,
  prepareHexVoiceModel,
  transcribeHexVoice,
} from "./hexVoice";

const { call, remote, getRemoteClient } = vi.hoisted(() => ({
  call: vi.fn<(request: HexVoiceRequest) => Promise<HexVoiceResponse>>(),
  remote: vi.fn<() => boolean>(() => false),
  getRemoteClient: vi.fn<
    () => {
      callRemoteProcedure: (name: string, request: HexVoiceRequest) => Promise<HexVoiceResponse>;
    } | null
  >(() => null),
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ hexVoice: call }),
  isRemoteSession: remote,
}));
vi.mock("@/renderer/browser/remoteBridge", () => ({ getRemoteBridgeClient: getRemoteClient }));

const selection = () => ({
  model: "parakeet_v3",
  language: "ru",
  signal: new AbortController().signal,
});

beforeEach(() => {
  call.mockReset();
  remote.mockReturnValue(false);
  getRemoteClient.mockReturnValue(null);
  call.mockImplementation(async (request) => {
    if (request.action === "list") {
      return {
        kind: "catalog",
        models: [
          {
            id: "parakeet_v3",
            name: "Parakeet v3",
            installed: true,
            verified: true,
            downloadBytes: null,
            languages: ["ru", "en"],
            supportsLanguageDetection: false,
          },
        ],
      };
    }
    if (request.action === "cancel") return { kind: "cancelled" };
    if (!("id" in request)) throw new Error("Expected a voice job request");
    return {
      kind: "job",
      job: {
        id: request.id,
        supportsWait: true,
        phase:
          request.action === "finish" || request.action === "status" || request.action === "wait"
            ? "done"
            : request.action === "prepare"
              ? "preparing"
              : "uploading",
        ...(request.action === "finish" ? { transcript: "recognized words" } : {}),
      },
    };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("Hex client audio", () => {
  it("keeps uploads and cleanup on the original host after the PWA switches hosts", async () => {
    remote.mockReturnValue(true);
    const nextHost = {
      callRemoteProcedure:
        vi.fn<(name: string, request: HexVoiceRequest) => Promise<HexVoiceResponse>>(),
    };
    const originalHost = {
      callRemoteProcedure: vi.fn<
        (name: string, request: HexVoiceRequest) => Promise<HexVoiceResponse>
      >(async (_name, request) => {
        if (request.action === "begin") getRemoteClient.mockReturnValue(nextHost);
        return call(request);
      }),
    };
    getRemoteClient.mockReturnValue(originalHost);

    await expect(transcribeHexVoice(new Float32Array([0.5]), selection())).resolves.toBe(
      "recognized words",
    );
    expect(
      originalHost.callRemoteProcedure.mock.calls.map(([, request]) => request.action),
    ).toEqual(["begin", "append", "finish", "cancel"]);
    expect(nextHost.callRemoteProcedure).not.toHaveBeenCalled();
  });

  it("refuses a remote operation without a connected host", async () => {
    remote.mockReturnValue(true);
    await expect(transcribeHexVoice(new Float32Array([0.5]), selection())).rejects.toMatchObject({
      code: "disconnected",
    });
    expect(call).not.toHaveBeenCalled();
  });

  it("uses the capture job for upload without a second begin or readiness round trip", async () => {
    const session = createHexVoiceSession();
    await session.begin("parakeet_v3", "ru", new AbortController().signal);
    const begun = call.mock.calls[0]![0];
    if (begun.action !== "begin") throw new Error("expected begin");
    await expect(session.transcribe(new Float32Array([0.5]), selection())).resolves.toBe(
      "recognized words",
    );
    expect(call.mock.calls.map(([request]) => request.action)).toEqual([
      "begin",
      "append",
      "finish",
      "cancel",
    ]);
    expect(call.mock.calls.every(([request]) => "id" in request && request.id === begun.id)).toBe(
      true,
    );
  });

  it("cancels an abandoned capture and permits a fresh recording", async () => {
    const session = createHexVoiceSession();
    await session.begin("parakeet_v3", "ru", new AbortController().signal);
    await session.cancel();
    await session.transcribe(new Float32Array([0.5]), selection());
    expect(call.mock.calls.map(([request]) => request.action)).toEqual([
      "begin",
      "cancel",
      "begin",
      "append",
      "finish",
      "cancel",
    ]);
  });

  it("does not hold a legacy host's short upload lease while recording", async () => {
    vi.useFakeTimers();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (request) => {
      const response = await original(request);
      if (response.kind !== "job") return response;
      const job = { ...response.job };
      delete job.supportsWait;
      return { kind: "job", job };
    });
    const session = createHexVoiceSession();
    await session.begin("parakeet_v3", "ru", new AbortController().signal);
    expect(call.mock.calls.map(([request]) => request.action)).toEqual(["begin", "cancel"]);
    await vi.advanceTimersByTimeAsync(70_000);
    await expect(session.transcribe(new Float32Array([0.5]), selection())).resolves.toBe(
      "recognized words",
    );
    expect(call.mock.calls.map(([request]) => request.action)).toEqual([
      "begin",
      "cancel",
      "begin",
      "append",
      "finish",
      "cancel",
    ]);
  });

  it("cleans up a begin that arrives after its caller has cancelled", async () => {
    let resolve!: (response: HexVoiceResponse) => void;
    call.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const session = createHexVoiceSession();
    const abort = new AbortController();
    const starting = session.begin("parakeet_v3", "ru", abort.signal);
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    const begun = call.mock.calls[0]![0];
    if (begun.action !== "begin") throw new Error("expected begin");
    abort.abort();
    await expect(starting).rejects.toMatchObject({ code: "cancelled" });
    const cancelledBeforeResponse = call.mock.calls.length;
    resolve({ kind: "job", job: { id: begun.id, phase: "uploading" } });
    await vi.waitFor(() => expect(call.mock.calls.length).toBeGreaterThan(cancelledBeforeResponse));
    expect(call.mock.calls.at(-1)![0]).toEqual({ action: "cancel", id: begun.id });
  });

  it("preserves the legacy host's status polling cadence", async () => {
    vi.useFakeTimers();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (request) =>
      request.action === "finish"
        ? { kind: "job", job: { id: request.id, phase: "transcribing" } }
        : request.action === "status"
          ? { kind: "job", job: { id: request.id, phase: "done", transcript: "fast words" } }
          : original(request),
    );
    const operation = transcribeHexVoice(new Float32Array([0.5]), selection());
    await vi.advanceTimersByTimeAsync(399);
    expect(call.mock.calls.some(([request]) => request.action === "status")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(operation).resolves.toBe("fast words");
  });

  it("awaits host completion without a renderer timer when the host advertises support", async () => {
    vi.useFakeTimers();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (request) =>
      request.action === "finish"
        ? { kind: "job", job: { id: request.id, phase: "transcribing", supportsWait: true } }
        : request.action === "wait"
          ? {
              kind: "job",
              job: {
                id: request.id,
                phase: "done",
                transcript: "host completion",
                supportsWait: true,
              },
            }
          : original(request),
    );
    await expect(transcribeHexVoice(new Float32Array([0.5]), selection())).resolves.toBe(
      "host completion",
    );
    expect(call.mock.calls.map(([request]) => request.action)).toEqual([
      "begin",
      "append",
      "finish",
      "wait",
      "cancel",
    ]);
  });

  it("binds a session to the host selected before capture", async () => {
    remote.mockReturnValue(true);
    const originalHost = {
      callRemoteProcedure: vi.fn<
        (name: string, request: HexVoiceRequest) => Promise<HexVoiceResponse>
      >(async (_name, request) => call(request)),
    };
    const nextHost = {
      callRemoteProcedure:
        vi.fn<(name: string, request: HexVoiceRequest) => Promise<HexVoiceResponse>>(),
    };
    getRemoteClient.mockReturnValue(originalHost);
    const session = createHexVoiceSession();
    getRemoteClient.mockReturnValue(nextHost);

    await expect(session.transcribe(new Float32Array([0.5]), selection())).resolves.toBe(
      "recognized words",
    );
    expect(originalHost.callRemoteProcedure).toHaveBeenCalled();
    expect(nextHost.callRemoteProcedure).not.toHaveBeenCalled();
  });

  it("surfaces the host readiness check before capture without a redundant catalog call", async () => {
    call.mockResolvedValueOnce({ kind: "error", code: "not_ready" });
    await expect(
      createHexVoiceSession().begin("parakeet_v3", "ru", new AbortController().signal),
    ).rejects.toMatchObject({ code: "not_ready" });
    expect(call.mock.calls.map(([request]) => request.action)).toEqual(["begin", "cancel"]);
  });

  it("encodes bounded mono PCM16 WAV and rejects invalid samples", () => {
    const wav = encodeVoiceWav(new Float32Array([-2, -0.5, 0, 0.5, 2]));
    const view = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(wav.length - 8);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(40, true)).toBe(10);
    expect([0, 1, 2, 3, 4].map((i) => view.getInt16(44 + i * 2, true))).toEqual([
      -32768, -16384, 0, 16384, 32767,
    ]);
    expect(() => encodeVoiceWav(new Float32Array([NaN]))).toThrow(/voice request is invalid/i);
    expect(() => encodeVoiceWav(new Float32Array())).toThrow(/voice request is invalid/i);
    expect(() => encodeVoiceWav(new Float32Array(HEX_VOICE_MAX_AUDIO_BYTES / 2))).toThrow(
      /voice request is invalid/i,
    );
  });

  it("uploads ordered bounded chunks to the selected model and returns the transcript", async () => {
    const samples = new Float32Array(HEX_VOICE_CHUNK_BYTES).fill(0.25);
    await expect(transcribeHexVoice(samples, selection())).resolves.toBe("recognized words");
    const requests = call.mock.calls.map(([request]) => request);
    expect(requests[0]).toMatchObject({ action: "begin", model: "parakeet_v3", language: "ru" });
    const uploads = requests.filter((request) => request.action === "append");
    expect(uploads.map((request) => request.offset)).toEqual([
      0,
      HEX_VOICE_CHUNK_BYTES,
      HEX_VOICE_CHUNK_BYTES * 2,
    ]);
    const decoded = uploads.map((request) =>
      Uint8Array.from(atob(request.audioBase64), (char) => char.charCodeAt(0)),
    );
    const joined = new Uint8Array(decoded.reduce((size, chunk) => size + chunk.length, 0));
    let offset = 0;
    for (const chunk of decoded) {
      expect(chunk.length).toBeLessThanOrEqual(HEX_VOICE_CHUNK_BYTES);
      joined.set(chunk, offset);
      offset += chunk.length;
    }
    expect(joined).toEqual(encodeVoiceWav(samples));
    expect(requests.at(-1)?.action).toBe("cancel");
  });

  it("polls preparation progress without sending audio", async () => {
    vi.useFakeTimers();
    const progress = vi.fn<(job: HexVoiceJob) => void>();
    const operation = prepareHexVoiceModel({ ...selection(), onProgress: progress });
    await vi.advanceTimersByTimeAsync(500);
    await operation;
    expect(progress.mock.calls.map(([job]) => job.phase)).toEqual([
      "preparing",
      "preparing",
      "done",
    ]);
    expect(call.mock.calls.some(([request]) => request.action === "append")).toBe(false);
  });

  it("cancels the same owner job even when aborted during begin", async () => {
    let resolve!: (response: HexVoiceResponse) => void;
    call.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const abort = new AbortController();
    const operation = transcribeHexVoice(new Float32Array([0.5]), {
      ...selection(),
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(call.mock.calls.length).toBeGreaterThan(0));
    const request = call.mock.calls[0]![0];
    if (request.action !== "begin") throw new Error("expected begin");
    abort.abort();
    resolve({ kind: "job", job: { id: request.id, phase: "uploading" } });
    await expect(operation).rejects.toMatchObject({ code: "cancelled" });
    expect(call).toHaveBeenCalledWith({ action: "cancel", id: request.id });
    expect(call.mock.calls.some(([value]) => value.action === "append")).toBe(false);
  });

  it("reports the internal audio deadline as timeout, not user cancellation", async () => {
    const audioDeadline = new AbortController();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((milliseconds) =>
        milliseconds === 240_000 ? audioDeadline.signal : originalTimeout(milliseconds),
      );
    let resolveBegin!: (response: HexVoiceResponse) => void;
    call.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBegin = resolve;
        }),
    );
    const operation = transcribeHexVoice(new Float32Array([0.5]), selection());
    await vi.waitFor(() => expect(resolveBegin).toBeTypeOf("function"));
    audioDeadline.abort();
    const begin = call.mock.calls.find(([request]) => request.action === "begin")?.[0];
    if (!begin || begin.action !== "begin") throw new Error("expected begin");
    resolveBegin({ kind: "job", job: { id: begin.id, phase: "uploading" } });
    await expect(operation).rejects.toMatchObject({ code: "timeout" });
    timeoutSpy.mockRestore();
  });

  it("surfaces unavailable and not-ready errors without silently switching backend", async () => {
    call.mockResolvedValueOnce({ kind: "error", code: "unavailable" });
    await expect(listHexVoiceModels("en")).rejects.toMatchObject({ code: "unavailable" });
    call.mockResolvedValueOnce({ kind: "error", code: "not_ready" });
    await expect(transcribeHexVoice(new Float32Array([0.5]), selection())).rejects.toMatchObject({
      code: "not_ready",
    });
  });

  it("offers the built-in backend only in builds that include it", () => {
    expect(new HexVoiceError("unavailable").message).toContain("built-in backend");
    vi.stubEnv("VITE_PORACODE_BUILD_TARGET", "extension");
    expect(new HexVoiceError("unavailable").message).toBe(
      "Hex is unavailable on this host. Install a compatible Hex executable and restart Poracode.",
    );
  });

  it("sends extension users to the host's Audio settings, since the sidebar has none", () => {
    expect(new HexVoiceError("not_ready").message).toBe(
      "Prepare the selected Hex model in Audio settings before recording.",
    );
    vi.stubEnv("VITE_PORACODE_BUILD_TARGET", "extension");
    for (const code of ["not_ready", "failed"] as const) {
      expect(new HexVoiceError(code).message).toContain("Poracode's Audio settings on the host");
    }
  });
});
