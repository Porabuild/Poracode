import type {
  VoiceTranscriptionRequest,
  VoiceTranscriptionResponse,
} from "./voiceTranscriptionWorker";
import { publishVoiceTranscriptionProgress } from "./voiceTranscriptionProgress";
import type { AudioTranscriptionModel } from "@/shared/settings";

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<
  number,
  {
    onPartial?: (text: string) => void;
    resolve: (text: string) => void;
    reject: (error: Error) => void;
  }
>();

export interface VoiceTranscriptionOptions {
  language: string;
  model: AudioTranscriptionModel;
  useWebGpu: boolean;
}

function getWorker(): Worker {
  if (typeof Worker === "undefined") {
    throw new Error("Voice input requires worker support.");
  }
  if (!worker) {
    worker = new Worker(new URL("./voiceTranscriptionWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<VoiceTranscriptionResponse>) => {
      if (event.data.type === "progress") {
        publishVoiceTranscriptionProgress(event.data.progress);
        return;
      }
      const entry = pending.get(event.data.id);
      if (!entry) return;
      if (event.data.type === "partial") {
        entry.onPartial?.(event.data.text);
        return;
      }
      pending.delete(event.data.id);
      if (event.data.type === "result") {
        entry.resolve(event.data.text);
      } else {
        entry.reject(new Error(event.data.error));
      }
    };
    worker.onerror = (event) => {
      const error = new Error(event.message || "Voice transcription worker failed.");
      for (const entry of pending.values()) {
        entry.reject(error);
      }
      pending.clear();
      worker?.terminate();
      worker = null;
    };
  }
  return worker;
}

/**
 * Eagerly spin up the worker and start loading the speech model. Called when
 * recording begins so the model init (and, on first ever use, the download)
 * overlaps the seconds the user spends speaking. Safe to call repeatedly and a
 * no-op where workers are unavailable.
 */
export function warmupVoiceTranscription(options: VoiceTranscriptionOptions): void {
  try {
    getWorker().postMessage({ type: "warmup", options } satisfies VoiceTranscriptionRequest);
  } catch {
    // Worker unsupported; the real error surfaces on transcribeVoiceAudio.
  }
}

export function transcribeVoiceAudio(
  samples: Float32Array,
  options: VoiceTranscriptionOptions,
  callbacks?: { onPartial?: (text: string) => void },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, {
      resolve,
      reject,
      ...(callbacks?.onPartial ? { onPartial: callbacks.onPartial } : {}),
    });
    try {
      getWorker().postMessage(
        {
          type: "transcribe",
          id,
          samples,
          options,
          ...(callbacks?.onPartial ? { stream: true } : {}),
        } satisfies VoiceTranscriptionRequest,
        [samples.buffer as ArrayBuffer],
      );
    } catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
