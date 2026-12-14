/**
 * Audio preparation shared by every dictation backend: merge the captured
 * chunks, trim silence, reject near-silent takes and resample to 16 kHz.
 * Kept apart from the built-in Whisper runtime so clients that transcribe on
 * the host (the Chrome extension) do not bundle that runtime.
 */
const TARGET_SAMPLE_RATE = 16_000;
const MIN_AUDIO_SECONDS = 0.25;
const MIN_PEAK = 0.01;
const MIN_RMS = 0.001;
const SILENCE_FRAME_RMS = 0.003;

export function prepareVoiceAudio(chunks: Float32Array[], inputSampleRate: number): Float32Array {
  const merged = mergeAudioChunks(chunks);
  const trimmed = trimSilence(merged, inputSampleRate);
  if (!hasEnoughSignal(trimmed, inputSampleRate)) return new Float32Array();
  return inputSampleRate === TARGET_SAMPLE_RATE
    ? trimmed
    : resampleLinear(trimmed, inputSampleRate, TARGET_SAMPLE_RATE);
}

function mergeAudioChunks(chunks: Float32Array[]): Float32Array {
  let length = 0;
  for (const chunk of chunks) {
    length += chunk.length;
  }

  const merged = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function hasEnoughSignal(input: Float32Array, sampleRate: number): boolean {
  if (input.length < sampleRate * MIN_AUDIO_SECONDS) return false;

  let peak = 0;
  let sumSquares = 0;
  for (const sample of input) {
    const absolute = Math.abs(sample);
    peak = Math.max(peak, absolute);
    sumSquares += sample * sample;
  }

  const rms = Math.sqrt(sumSquares / input.length);
  return peak >= MIN_PEAK && rms >= MIN_RMS;
}

function trimSilence(input: Float32Array, sampleRate: number): Float32Array {
  const frameSize = Math.max(1, Math.round(sampleRate * 0.02));
  let firstFrame = -1;
  let lastFrame = -1;

  for (let frameStart = 0; frameStart < input.length; frameStart += frameSize) {
    const frameEnd = Math.min(input.length, frameStart + frameSize);
    let sumSquares = 0;
    for (let i = frameStart; i < frameEnd; i++) {
      const sample = input[i] ?? 0;
      sumSquares += sample * sample;
    }

    if (Math.sqrt(sumSquares / (frameEnd - frameStart)) >= SILENCE_FRAME_RMS) {
      if (firstFrame < 0) firstFrame = frameStart;
      lastFrame = frameEnd;
    }
  }

  if (firstFrame < 0) return new Float32Array();

  const padding = Math.round(sampleRate * 0.15);
  return input.slice(
    Math.max(0, firstFrame - padding),
    Math.min(input.length, lastFrame + padding),
  );
}

function resampleLinear(input: Float32Array, inputRate: number, outputRate: number): Float32Array {
  const ratio = inputRate / outputRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  for (let i = 0; i < output.length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const nextIndex = Math.min(index + 1, input.length - 1);
    const fraction = position - index;
    const current = input[index] ?? 0;
    const next = input[nextIndex] ?? current;
    output[i] = current + (next - current) * fraction;
  }

  return output;
}
