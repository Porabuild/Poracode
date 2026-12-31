import { prepareVoiceAudio } from "./voice-audio.js";
import { microphoneFailure } from "./microphone-permission.js";

const silenceMs = 1400;
const speechThreshold = 0.01;

// A recorder owns its resources until cancellation, failure, or finalization.
// Audio remains in memory. Only normalized speech goes to the local worker.
export function dictation(notify, handoff) {
  let live;
  let disposed = false;

  function stopMic(session) {
    clearTimeout(session.timer);
    if (session.processor) {
      session.processor.onaudioprocess = null;
      session.processor.disconnect();
      session.processor = undefined;
    }
    session.source?.disconnect();
    session.source = undefined;
    for (const track of session.stream?.getTracks() ?? []) track.stop();
    session.stream = undefined;
    if (session.context) void session.context.close().catch(() => {});
    session.context = undefined;
  }

  function cancel(session) {
    if (!session) return;
    if (live === session) live = undefined;
    stopMic(session);
    session.worker?.terminate();
    session.worker = undefined;
    session.chunks.length = 0;
  }

  function done(s, code, text = "") {
    if (disposed || live !== s) return;
    cancel(s);
    notify(s.serial, code, text);
  }

  function finish(s) {
    if (live !== s || s.finishing) return;
    if (!s.processor) {
      s.stopRequested = true;
      return;
    }
    s.finishing = true;
    const rate = s.context.sampleRate;
    stopMic(s);
    notify(s.serial, "transcribing");
    try {
      const samples = prepareVoiceAudio(s.chunks, rate);
      s.chunks.length = 0;
      if (!samples.length) {
        done(s, "empty");
        return;
      }
      if (s.remote) {
        const id = s.serial;
        cancel(s);
        if (!handoff(id, samples)) notify(id, "failure");
        return;
      }
      s.timer = setTimeout(() => done(s, "failure"), 240000);
      s.worker.postMessage(
        {
          type: "transcribe",
          id: s.serial,
          samples,
          options: s.options,
          stream: true,
        },
        [samples.buffer],
      );
    } catch {
      done(s, "failure");
    }
  }

  async function begin(s, settings) {
    const Microphone = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!globalThis.isSecureContext) return done(s, "insecure");
    if (!navigator.mediaDevices?.getUserMedia || !Microphone) return done(s, "unavailable");
    try {
      const context = new Microphone();
      s.context = context;
      const audio = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        ...(settings.microphoneDeviceId
          ? { deviceId: { exact: settings.microphoneDeviceId } }
          : {}),
      };
      const stream = await navigator.mediaDevices.getUserMedia({ audio });
      if (live !== s || disposed) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      s.stream = stream;
      if (context.state === "suspended") await context.resume();
      if (live !== s || disposed) return;
      s.options = {
        model: settings.transcriptionModel === "base" ? "base" : "tiny",
        language: settings.transcriptionLanguage || "en",
        useWebGpu: settings.useWebGpu !== false,
      };
      s.remote = settings.transcriptionBackend === "hex";
      if (!s.remote) {
        s.worker = new Worker(new URL("./voice-worker.js", import.meta.url), { type: "module" });
        s.worker.onerror = () => done(s, "failure");
        s.worker.onmessage = ({ data }) => {
          if (live !== s || data.id !== s.serial) return;
          if (data.type === "partial") notify(s.serial, "preview", data.text);
          else if (data.type === "result")
            done(s, data.text.trim() ? "result" : "empty", data.text.trim());
          else if (data.type === "error") done(s, "failure");
        };
        s.worker.postMessage({ type: "warmup", options: s.options });
      }
      s.source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      s.processor = processor;
      const rateLimit = Math.floor(context.sampleRate * (s.remote ? 300 : 1800));
      processor.onaudioprocess = ({ inputBuffer, outputBuffer }) => {
        outputBuffer.getChannelData(0).fill(0);
        if (live !== s || s.finishing) return;
        const chunk = new Float32Array(inputBuffer.getChannelData(0));
        const remaining = rateLimit - s.samples;
        s.chunks.push(chunk.subarray(0, remaining));
        s.samples += Math.min(remaining, chunk.length);
        if (s.samples >= rateLimit) {
          finish(s);
          return;
        }
        let energy = 0;
        for (const n of chunk) energy += n * n;
        const time = performance.now();
        if (Math.sqrt(energy / chunk.length) >= speechThreshold) s.lastSpeech = time;
        else if (s.lastSpeech !== undefined && time - s.lastSpeech >= silenceMs) finish(s);
      };
      s.source.connect(processor);
      processor.connect(context.destination);
      for (const track of stream.getTracks())
        track.addEventListener("ended", () => {
          if (!s.finishing) done(s, "failure");
        });
      notify(s.serial, "recording");
      if (s.stopRequested) finish(s);
    } catch (error) {
      done(s, microphoneFailure(error));
    }
  }

  return {
    command(serial, action, settings = {}) {
      if (disposed) return;
      if (action === "start") {
        cancel(live);
        const s = { serial, chunks: [], samples: 0, finishing: false };
        live = s;
        void begin(s, settings);
      } else if (live && live.serial === serial) {
        if (action === "stop") finish(live);
        else if (action === "cancel") cancel(live);
      }
    },
    close() {
      disposed = true;
      cancel(live);
    },
  };
}
