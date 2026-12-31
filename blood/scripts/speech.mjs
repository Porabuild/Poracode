// Bundle only the browser speech backend used by the renderer. The worker
// stays lazy, never receives host credentials, and runs entirely on-device.
import { build } from "esbuild";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("../../src/renderer/speech/", import.meta.url));
await build({
  entryPoints: {
    "voice-worker": fileURLToPath(new URL("./speech-worker.mjs", import.meta.url)),
    "voice-audio": join(engine, "voiceAudio.ts"),
  },
  outdir: process.argv[2],
  format: "esm",
  platform: "browser",
  target: "es2022",
  bundle: true,
  minify: true,
  legalComments: "eof",
  loader: { ".wasm": "file" },
  logLevel: "warning",
});

// The runtime is fetched only by the speech worker, never during boot.
// Serve executable code from this immutable local build, not a public CDN.
const ort = fileURLToPath(new URL("../../node_modules/onnxruntime-web/dist/", import.meta.url));
for (const file of [
  "ort-wasm-simd-threaded.asyncify.wasm",
  "ort-wasm-simd-threaded.asyncify.mjs",
]) {
  await copyFile(join(ort, file), join(process.argv[2], file));
}
