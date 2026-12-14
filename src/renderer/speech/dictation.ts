import type { AudioTranscriptionBackend, AudioTranscriptionModel } from "@/shared/settings";
import type { HexVoiceJob } from "@/shared/contracts/hexVoice";
import { createHexVoiceSession, type HexVoiceSession } from "./hexVoice";

export interface DictationOptions {
  backend: AudioTranscriptionBackend;
  model: AudioTranscriptionModel;
  hexModel: string;
  language: string;
  useWebGpu: boolean;
  hexSession?: HexVoiceSession;
}

/**
 * The Chrome extension transcribes on the connected host (Hex) instead of
 * shipping the built-in Whisper runtime, which would add tens of megabytes of
 * WebAssembly to the extension package.
 */
const BUILT_IN_TRANSCRIPTION = import.meta.env.VITE_PORACODE_BUILD_TARGET !== "extension";

/** The backend this client actually uses for the user's chosen backend. */
export function effectiveDictationBackend(
  selected: AudioTranscriptionBackend,
): AudioTranscriptionBackend {
  return BUILT_IN_TRANSCRIPTION ? selected : "hex";
}

function loadBuiltInTranscription() {
  return import("./voiceTranscription");
}

export function warmupDictation(options: DictationOptions): void {
  if (!BUILT_IN_TRANSCRIPTION || options.backend !== "transformers") return;
  void loadBuiltInTranscription().then(
    (module) => module.warmupVoiceTranscription(options),
    () => {
      // A failed chunk load surfaces again, with its error, on transcribe.
    },
  );
}

export function transcribeDictation(
  samples: Float32Array,
  options: DictationOptions,
  callbacks: {
    signal: AbortSignal;
    onPartial: (text: string) => void;
    onProgress?: (job: HexVoiceJob) => void;
  },
): Promise<string> {
  if (!BUILT_IN_TRANSCRIPTION || options.backend === "hex") {
    return (options.hexSession ?? createHexVoiceSession()).transcribe(samples, {
      model: options.hexModel,
      language: options.language,
      signal: callbacks.signal,
      ...(callbacks.onProgress ? { onProgress: callbacks.onProgress } : {}),
    });
  }
  return loadBuiltInTranscription().then((module) =>
    module.transcribeVoiceAudio(samples, options, { onPartial: callbacks.onPartial }),
  );
}
