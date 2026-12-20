// @vitest-environment jsdom

import { createRef } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

const mocks = vi.hoisted(() => ({
  settings: {
    audio: {
      microphoneDeviceId: "",
      transcriptionLanguage: "fr",
      transcriptionModel: "tiny",
      transcriptionBackend: "hex",
      hexModel: "parakeet_v3",
      useWebGpu: true,
    },
  },
  prepareAudio: vi.fn<(...args: unknown[]) => Float32Array>(),
  subscribeProgress: vi.fn<(...args: unknown[]) => () => void>(() => () => {}),
  transcribe: vi.fn<(...args: unknown[]) => Promise<string>>(),
  warmup: vi.fn<(...args: unknown[]) => void>(),
  effectiveBackend: vi.fn<(backend: string) => string>(),
  begin: vi.fn<(...args: unknown[]) => Promise<void>>(),
  cancel: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: (selector: (state: typeof mocks.settings) => unknown) =>
    selector(mocks.settings),
}));
vi.mock("@/renderer/speech/voiceAudio", () => ({
  prepareVoiceAudio: mocks.prepareAudio,
}));
vi.mock("@/renderer/speech/voiceTranscriptionProgress", () => ({
  subscribeVoiceTranscriptionProgress: mocks.subscribeProgress,
}));
vi.mock("@/renderer/speech/dictation", () => ({
  effectiveDictationBackend: mocks.effectiveBackend,
  transcribeDictation: mocks.transcribe,
  warmupDictation: mocks.warmup,
}));
vi.mock("@/renderer/speech/hexVoice", () => ({
  createHexVoiceSession: () => ({ begin: mocks.begin, cancel: mocks.cancel }),
  HexVoiceError: class extends Error {},
}));
vi.mock("./voiceError", () => ({
  formatVoiceError: (error: unknown) => String(error),
  showVoiceCaptureError: vi.fn<(...args: unknown[]) => void>(),
}));

import { VoiceInputButton, type VoiceInputHandle } from "./VoiceInputButton";
import { HexVoiceError } from "@/renderer/speech/hexVoice";

let getUserMedia: Mock<() => Promise<MediaStream>>;
let track: { stop: ReturnType<typeof vi.fn<() => void>> };
const originalAudioContext = window.AudioContext;

class FakeAudioContext {
  readonly state = "running";
  readonly sampleRate = 48_000;
  readonly destination = {} as AudioDestinationNode;

  async close() {}
  async resume() {}

  createMediaStreamSource() {
    return {
      connect: vi.fn<() => void>(),
      disconnect: vi.fn<() => void>(),
    } as unknown as MediaStreamAudioSourceNode;
  }

  createScriptProcessor() {
    return {
      onaudioprocess: null,
      connect: vi.fn<() => void>(),
      disconnect: vi.fn<() => void>(),
    } as unknown as ScriptProcessorNode;
  }
}

beforeEach(() => {
  mocks.settings.audio.transcriptionBackend = "hex";
  mocks.settings.audio.transcriptionLanguage = "fr";
  mocks.settings.audio.transcriptionModel = "tiny";
  mocks.settings.audio.hexModel = "parakeet_v3";
  mocks.subscribeProgress.mockReturnValue(() => {});
  mocks.effectiveBackend.mockImplementation((backend) => backend);
  mocks.prepareAudio.mockReturnValue(new Float32Array([0.25]));
  mocks.transcribe.mockReset().mockResolvedValue("native transcript");
  mocks.begin.mockResolvedValue(undefined);
  mocks.cancel.mockResolvedValue(undefined);
  track = { stop: vi.fn<() => void>() };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  getUserMedia = vi.fn<() => Promise<MediaStream>>(async () => stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  Object.defineProperty(window, "AudioContext", { configurable: true, value: FakeAudioContext });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Object.defineProperty(window, "AudioContext", {
    configurable: true,
    value: originalAudioContext,
  });
  vi.clearAllMocks();
});

describe("VoiceInputButton", () => {
  it("captures in a browser and sends the selected Hex transcript to its callback", async () => {
    const onTranscript = vi.fn<(transcript: string) => void>();
    render(<VoiceInputButton onTranscript={onTranscript} />);

    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Stop voice input" })).toBeInTheDocument(),
    );
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(mocks.begin).toHaveBeenCalledWith("parakeet_v3", "fr", expect.any(AbortSignal));
    expect(mocks.begin.mock.invocationCallOrder[0]).toBeLessThan(
      getUserMedia.mock.invocationCallOrder[0]!,
    );
    expect(mocks.warmup).toHaveBeenCalledWith(
      expect.objectContaining({ backend: "hex", hexModel: "parakeet_v3" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop voice input" }));
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("native transcript"));
    expect(mocks.transcribe).toHaveBeenCalledWith(
      expect.any(Float32Array),
      expect.objectContaining({
        backend: "hex",
        model: "tiny",
        hexModel: "parakeet_v3",
        language: "fr",
        useWebGpu: true,
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("shows a setup action without opening the microphone when Hex is not ready", async () => {
    mocks.begin.mockRejectedValue(new HexVoiceError("not_ready"));
    render(<VoiceInputButton onTranscript={vi.fn<(transcript: string) => void>()} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await screen.findByRole("button", { name: "Audio settings" });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
  });

  it("records through Hex when this client cannot run the stored built-in backend", async () => {
    mocks.settings.audio.transcriptionBackend = "transformers";
    mocks.effectiveBackend.mockReturnValue("hex");
    render(<VoiceInputButton onTranscript={vi.fn<(transcript: string) => void>()} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Stop voice input" })).toBeInTheDocument(),
    );
    expect(mocks.effectiveBackend).toHaveBeenCalledWith("transformers");
    expect(mocks.begin).toHaveBeenCalledWith("parakeet_v3", "fr", expect.any(AbortSignal));
    expect(mocks.warmup).toHaveBeenCalledWith(expect.objectContaining({ backend: "hex" }));
  });

  it("offers no settings action in the chat sidebar, which has no settings", async () => {
    vi.stubEnv("VITE_PORACODE_BUILD_TARGET", "extension");
    mocks.begin.mockRejectedValue(new HexVoiceError("not_ready"));
    render(<VoiceInputButton onTranscript={vi.fn<(transcript: string) => void>()} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await screen.findByRole("heading", { name: "Voice input needs attention" });
    expect(screen.queryByRole("button", { name: "Audio settings" })).toBeNull();
  });

  it("retries retained audio with the original model and bound session", async () => {
    mocks.transcribe.mockRejectedValueOnce(new Error("Connection lost"));
    const onTranscript = vi.fn<(transcript: string) => void>();
    render(<VoiceInputButton onTranscript={onTranscript} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop voice input" }));
    const retry = await screen.findByRole("button", { name: "Retry transcription" });
    const originalOptions = mocks.transcribe.mock.calls[0]![1];
    mocks.settings.audio.hexModel = "different-model";
    fireEvent.click(retry);
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("native transcript"));
    expect(mocks.transcribe.mock.calls[1]![1]).toBe(originalOptions);
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it("releases the preloaded job when microphone permission is refused", async () => {
    getUserMedia.mockRejectedValue(new DOMException("permission denied", "NotAllowedError"));
    render(<VoiceInputButton onTranscript={vi.fn<(transcript: string) => void>()} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await waitFor(() => expect(mocks.cancel).toHaveBeenCalled());
    expect(mocks.transcribe).not.toHaveBeenCalled();
  });

  it("releases the preloaded job when capture unmounts", async () => {
    const view = render(<VoiceInputButton onTranscript={vi.fn<(transcript: string) => void>()} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await screen.findByRole("button", { name: "Stop voice input" });
    view.unmount();
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("stops the microphone before awaiting host cleanup after capture setup fails", async () => {
    let finishCancellation!: () => void;
    mocks.cancel.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishCancellation = resolve;
        }),
    );
    const createSource = vi
      .spyOn(FakeAudioContext.prototype, "createMediaStreamSource")
      .mockImplementationOnce(() => {
        throw new Error("capture setup failed");
      });
    render(<VoiceInputButton onTranscript={vi.fn<(transcript: string) => void>()} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await waitFor(() => expect(mocks.cancel).toHaveBeenCalledTimes(1));
    expect(track.stop).toHaveBeenCalledTimes(1);
    finishCancellation();
    createSource.mockRestore();
    await screen.findByRole("button", { name: "Start voice input" });
  });

  it("releases an empty recording without starting transcription", async () => {
    mocks.prepareAudio.mockReturnValue(new Float32Array());
    render(<VoiceInputButton onTranscript={vi.fn<(transcript: string) => void>()} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop voice input" }));
    await waitFor(() => expect(mocks.cancel).toHaveBeenCalled());
    expect(mocks.transcribe).not.toHaveBeenCalled();
  });

  it("cancels transcription and never inserts a late result", async () => {
    let resolve!: (text: string) => void;
    mocks.transcribe.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const onTranscript = vi.fn<(transcript: string) => void>();
    render(<VoiceInputButton onTranscript={onTranscript} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel transcription" }));
    const callbacks = mocks.transcribe.mock.calls[0]![2] as { signal: AbortSignal };
    expect(callbacks.signal.aborted).toBe(true);
    resolve("late result");
    await screen.findByRole("button", { name: "Start voice input" });
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("shows recording and transcription statuses in an auto-open tooltip with animated icons and no inline label", async () => {
    let resolveTranscribe!: (text: string) => void;
    let onProgressCallback: ((progress: { phase: string }) => void) | undefined;
    mocks.transcribe.mockImplementationOnce((_samples, _options, callbacks) => {
      onProgressCallback = (callbacks as { onProgress?: (progress: { phase: string }) => void })
        ?.onProgress;
      return new Promise<string>((done) => {
        resolveTranscribe = done;
      });
    });

    const onTranscript = vi.fn<(transcript: string) => void>();
    const { container } = render(<VoiceInputButton onTranscript={onTranscript} />);
    const root = container.firstElementChild as HTMLElement;

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(root.querySelectorAll("button")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    const stopButton = await screen.findByRole("button", { name: "Stop voice input" });

    // Recording state: single button showing the live level meter, with the stop
    // square only revealed on hover/focus; no inline timer label, auto-open tooltip.
    expect(root.querySelectorAll("button")).toHaveLength(1);
    expect(stopButton.querySelector("[data-voice-level]")).toBeInTheDocument();
    expect(stopButton.querySelectorAll(".poracode-voice-level__bar")).toHaveLength(4);
    expect(stopButton.querySelector("svg")).toHaveClass("opacity-0", "group-hover:opacity-100");
    expect(stopButton).not.toHaveClass("text-danger");
    expect(root.textContent).toBe("");
    const recordingTooltip = await screen.findByRole("tooltip");
    expect(recordingTooltip).toHaveTextContent("Recording");
    expect(recordingTooltip).toHaveTextContent("0:00");

    fireEvent.click(stopButton);
    const cancelButton = await screen.findByRole("button", { name: "Cancel transcription" });

    // Transcribing state: single button, animated loader, no inline status text, auto-open tooltip.
    expect(root.querySelectorAll("button")).toHaveLength(1);
    expect(cancelButton.querySelector(".poracode-pixel-loader")).toBeInTheDocument();
    expect(root.textContent).toBe("");
    const transcribingTooltip = await screen.findByRole("tooltip");
    expect(transcribingTooltip.textContent).toBe("Transcribing voice");

    act(() => {
      onProgressCallback?.({ phase: "uploading" });
    });
    await waitFor(() => expect(screen.getByRole("tooltip").textContent).toBe("Uploading audio…"));

    act(() => {
      onProgressCallback?.({ phase: "loading" });
    });
    await waitFor(() => expect(screen.getByRole("tooltip").textContent).toBe("Loading model…"));

    act(() => {
      resolveTranscribe("hello world");
    });
    await screen.findByRole("button", { name: "Start voice input" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    expect(onTranscript).toHaveBeenCalledWith("hello world");
  });

  it("keeps failure feedback anchored to the single button without adding an inline sibling button", async () => {
    mocks.transcribe.mockRejectedValueOnce(new Error("Connection lost"));
    const { container } = render(
      <VoiceInputButton onTranscript={vi.fn<(transcript: string) => void>()} />,
    );
    const root = container.firstElementChild as HTMLElement;

    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop voice input" }));

    await screen.findByRole("button", { name: "Retry transcription" });
    const buttons = root.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAttribute("aria-label", "Voice input needs attention");

    fireEvent.click(screen.getByRole("button", { name: "Discard recording" }));
    await screen.findByRole("button", { name: "Start voice input" });
    expect(root.querySelectorAll("button")).toHaveLength(1);
  });

  it("reports accurate canToggle and isActive state via the imperative handle", async () => {
    let resolveTranscribe!: (text: string) => void;
    mocks.transcribe.mockReturnValueOnce(
      new Promise<string>((done) => {
        resolveTranscribe = done;
      }),
    );
    const ref = createRef<VoiceInputHandle>();
    const onTranscript = vi.fn<(transcript: string) => void>();
    const view = render(<VoiceInputButton ref={ref} onTranscript={onTranscript} />);

    expect(ref.current?.canToggle?.()).toBe(true);
    expect(ref.current?.isActive?.()).toBe(false);

    view.rerender(<VoiceInputButton ref={ref} onTranscript={onTranscript} isDisabled />);
    expect(ref.current?.canToggle?.()).toBe(false);
    expect(ref.current?.isActive?.()).toBe(false);

    view.rerender(
      <VoiceInputButton ref={ref} onTranscript={onTranscript} unavailableHint="Needs HTTPS" />,
    );
    expect(ref.current?.canToggle?.()).toBe(false);

    view.rerender(<VoiceInputButton ref={ref} onTranscript={onTranscript} />);
    expect(ref.current?.canToggle?.()).toBe(true);

    await act(async () => {
      expect(ref.current?.toggle()).toBe(true);
    });
    await screen.findByRole("button", { name: "Stop voice input" });
    expect(ref.current?.canToggle?.()).toBe(true);
    expect(ref.current?.isActive?.()).toBe(true);

    // Stopping enters cancellable Hex transcribing: still active & toggleable (cancel).
    await act(async () => {
      expect(ref.current?.toggle()).toBe(true);
    });
    await screen.findByRole("button", { name: "Cancel transcription" });
    expect(ref.current?.canToggle?.()).toBe(true);
    expect(ref.current?.isActive?.()).toBe(true);

    await act(async () => {
      resolveTranscribe("done");
    });
    await screen.findByRole("button", { name: "Start voice input" });
    expect(ref.current?.isActive?.()).toBe(false);
    expect(ref.current?.canToggle?.()).toBe(true);
  });

  it("finishes an in-progress recording and resolves once the transcript is committed", async () => {
    const ref = createRef<VoiceInputHandle>();
    const onTranscript = vi.fn<(transcript: string) => void>();
    const onDictatingChange = vi.fn<(dictating: boolean) => void>();
    render(
      <VoiceInputButton
        ref={ref}
        onTranscript={onTranscript}
        onDictatingChange={onDictatingChange}
      />,
    );
    expect(ref.current?.isDictating?.()).toBe(false);
    await expect(ref.current?.finishDictation?.()).resolves.toBe("empty");

    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await screen.findByRole("button", { name: "Stop voice input" });
    expect(ref.current?.isDictating?.()).toBe(true);
    await waitFor(() => expect(onDictatingChange).toHaveBeenLastCalledWith(true));

    let outcome: Promise<string> | undefined;
    act(() => {
      outcome = ref.current?.finishDictation?.();
    });
    // A second caller waits on the same transcription instead of starting another.
    const again = ref.current?.finishDictation?.();
    await expect(outcome).resolves.toBe("committed");
    await expect(again).resolves.toBe("committed");
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("native transcript");
    expect(mocks.transcribe).toHaveBeenCalledOnce();
    await waitFor(() => expect(onDictatingChange).toHaveBeenLastCalledWith(false));
    expect(ref.current?.isDictating?.()).toBe(false);
  });

  it("reports a failed finish so a pending send is dropped", async () => {
    mocks.transcribe.mockRejectedValueOnce(new Error("Connection lost"));
    const ref = createRef<VoiceInputHandle>();
    const onTranscript = vi.fn<(transcript: string) => void>();
    render(<VoiceInputButton ref={ref} onTranscript={onTranscript} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await screen.findByRole("button", { name: "Stop voice input" });

    let outcome: Promise<string> | undefined;
    act(() => {
      outcome = ref.current?.finishDictation?.();
    });
    await expect(outcome).resolves.toBe("failed");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("settles a waiting finish as failed when the button unmounts mid-transcription", async () => {
    mocks.settings.audio.transcriptionBackend = "transformers";
    mocks.transcribe.mockReturnValueOnce(new Promise<string>(() => {}));
    const ref = createRef<VoiceInputHandle>();
    const onTranscript = vi.fn<(transcript: string) => void>();
    const view = render(<VoiceInputButton ref={ref} onTranscript={onTranscript} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await screen.findByRole("button", { name: "Stop voice input" });

    let outcome: Promise<string> | undefined;
    act(() => {
      outcome = ref.current?.finishDictation?.();
    });
    view.unmount();
    await expect(outcome).resolves.toBe("failed");
    expect(onTranscript).not.toHaveBeenCalled();
  });
});
