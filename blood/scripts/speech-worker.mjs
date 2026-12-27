import { env } from "@huggingface/transformers";
import "../../src/renderer/speech/voiceTranscriptionWorker.ts";

env.backends.onnx.wasm.wasmPaths = new URL("./", import.meta.url).href;
env.backends.onnx.wasm.numThreads = 1;
