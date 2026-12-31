// An isolated module instance holds neither the app nor a host token.
// Frames are raster data supplied only by the active camera or file picker.
let engine;
async function load() {
  const request = await fetch(new URL("./kodaqr.wasm", import.meta.url), {
    credentials: "omit",
    redirect: "error",
    mode: "same-origin",
  });
  if (!request.ok) throw Error("QR reader unavailable");
  const { instance } = await WebAssembly.instantiate(await request.arrayBuffer(), {});
  const api = instance.exports;
  api.__wasm_call_ctors?.();
  if (api.kodaqr_abi_version() !== 1) throw Error("Unsupported QR interface");
  return api;
}

export function scanQR(api, pixels, width, height) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 4096 ||
    height > 4096 ||
    width * height > 4194304 ||
    pixels.byteLength !== 4 * width * height
  )
    return null;
  const length = pixels.byteLength,
    capacity = 8192;
  const start = api.blood_alloc(length + capacity, 16) >>> 0;
  if (!start) throw Error("QR image allocation failed");
  const end = start + length;
  let trapped = true;
  try {
    new Uint8Array(api.memory.buffer, start, length).set(pixels);
    const n = api.kodaqr_scan(start, length, width, height, end, capacity) >>> 0;
    trapped = false;
    if (n === 0xffffffff || n > capacity) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(api.memory.buffer, end, n),
    );
  } finally {
    try {
      new Uint8Array(api.memory.buffer, start, length + capacity).fill(0);
    } catch {
      // Never mask a Wasm trap during memory wipe.
    }
    if (!trapped) api.blood_free(start, length + capacity);
  }
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  self.onmessage = async ({ data }) => {
    const { id, pixels, width, height } = data;
    try {
      const api = await (engine ??= load());
      self.postMessage({ id, text: scanQR(api, pixels, width, height) });
    } catch {
      engine = undefined;
      self.postMessage({ id, failed: true });
    } finally {
      pixels.fill(0);
    }
  };
}
