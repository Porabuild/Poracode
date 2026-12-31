// A reader is scoped to one scanner session or one explicitly picked file.
// Frame pixels never leave the device and no URL is interpreted in JavaScript.
export function qrReader(scope = globalThis) {
  let detector;
  try {
    if (typeof scope.BarcodeDetector === "function")
      detector = new scope.BarcodeDetector({ formats: ["qr_code"] });
  } catch {
    // Some browsers implement the interface but do not support QR format.
  }
  let worker,
    canvas,
    pending,
    serial = 0,
    stopped = false;
  function reset() {
    worker?.terminate();
    worker = null;
    const job = pending;
    pending = null;
    job?.reject(Error("The QR reader stopped"));
  }
  function ensureWorker() {
    if (worker) return worker;
    const next = new scope.Worker(new URL("./qr-worker.js", import.meta.url), { type: "module" });
    worker = next;
    next.onerror = () => {
      if (next === worker) reset();
    };
    next.onmessageerror = next.onerror;
    next.onmessage = ({ data }) => {
      if (next !== worker || !pending || data.id !== pending.id) return;
      const job = pending;
      pending = null;
      if (data.failed) job.reject(Error("QR reader failed"));
      else job.resolve(data.text);
    };
    return next;
  }
  async function decode(source, width, height, edge = 2048) {
    if (
      stopped ||
      pending ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    )
      return null;
    if (detector) {
      try {
        const results = await detector.detect(source);
        return stopped
          ? null
          : (results.find((row) => typeof row.rawValue === "string" && row.rawValue)?.rawValue ??
              null);
      } catch {
        if (stopped) return null;
        detector = null;
      }
    }
    const scale = Math.min(1, Math.min(edge, 2048) / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale)),
      h = Math.max(1, Math.round(height * scale));
    canvas ??= scope.document.createElement("canvas");
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true, alpha: false });
    if (!ctx) return null;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(source, 0, 0, w, h);
    const pixels = ctx.getImageData(0, 0, w, h).data;
    ctx.clearRect(0, 0, w, h);
    const active = ensureWorker();
    return new Promise((resolve, reject) => {
      const id = ++serial;
      pending = { id, resolve, reject };
      try {
        active.postMessage({ id, width: w, height: h, pixels }, [pixels.buffer]);
      } catch (err) {
        pending = null;
        reject(err);
      }
    });
  }
  return {
    decode,
    close() {
      stopped = true;
      reset();
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas = null;
      }
      detector = null;
    },
  };
}

export async function scanPhoto(file, scope = globalThis) {
  const bitmap = await scope.createImageBitmap(file);
  const reader = qrReader(scope);
  try {
    return await reader.decode(bitmap, bitmap.width, bitmap.height);
  } finally {
    reader.close();
    bitmap.close();
  }
}
