import type { VoiceTranscriptionProgress } from "./voiceTranscriptionWorker";

/**
 * Model download/load progress from the built-in Whisper worker. A separate
 * module so the composer can listen without importing the worker runtime.
 */
const progressListeners = new Set<(progress: VoiceTranscriptionProgress) => void>();

export function subscribeVoiceTranscriptionProgress(
  listener: (progress: VoiceTranscriptionProgress) => void,
): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

export function publishVoiceTranscriptionProgress(progress: VoiceTranscriptionProgress): void {
  for (const listener of progressListeners) {
    listener(progress);
  }
}
