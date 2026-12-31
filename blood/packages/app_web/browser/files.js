import { firstPictureSlot, placeSurfaceImage } from "./surface-image.js";

// File bytes stay in a per-window registry. A selected host never sees
// paths or handles and cannot issue a browser File or synthetic picker.
const previews = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
]);
const uploadOperations = new Set(["attachment-upload", "attachment-upload-chunk"]);
const MAX_TRANSFER_CHUNK_BYTES = 4194304;
const MAX_TRANSFER_TOTAL_BYTES = 536870912;
const transferPathPattern =
  /^\/api\/thread-transfers\/([A-Za-z0-9][A-Za-z0-9-]{7,63})\/package\?offset=(\d+)&total=(\d+)&sha256=([0-9a-f]{64})$/u;
export function isValidTransferUploadRequest(req) {
  const upload = req?.upload;
  if (
    !upload ||
    upload.transfer !== true ||
    req.operation !== "thread-transfer-upload" ||
    req.method !== "POST" ||
    !req.bearer ||
    req.body
  ) {
    return false;
  }
  const { handle, offset, count, total } = upload;
  const match = typeof req.path === "string" ? transferPathPattern.exec(req.path) : null;
  return Boolean(
    match &&
    Number.isSafeInteger(handle) &&
    handle > 0 &&
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(count) &&
    Number.isSafeInteger(total) &&
    offset >= 0 &&
    count > 0 &&
    count <= MAX_TRANSFER_CHUNK_BYTES &&
    total > 0 &&
    total <= MAX_TRANSFER_TOTAL_BYTES &&
    offset < total &&
    count <= total - offset &&
    match[2] === String(offset) &&
    match[3] === String(total),
  );
}
export function selectedFiles(port, redraw) {
  const surface = document.getElementById("surface");
  const files = new Map(),
    transfers = new Map(),
    layers = new Map();
  let next = 1,
    closed = false,
    chooser;
  function abort(handle) {
    for (const controller of files.get(handle)?.readers ?? []) controller.abort();
  }
  function forget(handle) {
    const file = files.get(handle);
    if (!file) return;
    abort(handle);
    if (file.url) URL.revokeObjectURL(file.url);
    files.delete(handle);
  }
  function releaseTransfer(handle) {
    const entry = transfers.get(handle);
    if (!entry) return;
    for (const controller of entry.readers) controller.abort();
    entry.readers.clear();
    transfers.delete(handle);
  }
  function reset() {
    for (const key of files.keys()) forget(key);
    for (const key of transfers.keys()) releaseTransfer(key);
    for (const node of layers.values()) node.remove();
    layers.clear();
    if (chooser) {
      chooser.onchange = null;
      chooser.remove();
      chooser = null;
    }
  }
  function stage(grant, picked) {
    if (closed || !grant) return;
    for (const blob of picked) {
      if (!(blob instanceof File) || next >= firstPictureSlot) continue;
      const handle = next++;
      const mime = blob.type.toLowerCase();
      const ok = port.stageFile(grant, { handle, name: blob.name, mime, size: blob.size });
      if (ok)
        files.set(handle, {
          blob,
          readers: new Set(),
          url: previews.has(mime) ? URL.createObjectURL(blob) : null,
        });
    }
    redraw();
  }
  function open(grant) {
    if (chooser) chooser.remove();
    const input = document.createElement("input");
    chooser = input;
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    const dismiss = () => {
      if (chooser === input) chooser = null;
      input.remove();
      input.onchange = null;
      input.oncancel = null;
    };
    input.oncancel = dismiss;
    input.onchange = () => {
      if (chooser === input) stage(grant, Array.from(input.files));
      dismiss();
    };
    surface.append(input);
    input.click();
  }
  function paste(event) {
    if (closed || event.defaultPrevented || !event.clipboardData?.files.length) return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        "input,textarea[data-editor],textarea[data-commit],[contenteditable=true]",
      )
    )
      return;
    const grant = port.fileGrant();
    if (!grant) return;
    event.preventDefault();
    stage(grant, event.clipboardData.files);
  }
  function drag(event) {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  }
  function drop(event) {
    if (closed || !event.dataTransfer?.files.length) return;
    event.preventDefault();
    stage(port.fileGrant(), event.dataTransfer.files);
  }
  window.addEventListener("paste", paste, true);
  surface.addEventListener("dragover", drag);
  surface.addEventListener("drop", drop);

  function show(frame) {
    if (!frame) return;
    const visible = new Set();
    for (const item of frame.surfaces) {
      const chosen = files.get(item.slotId);
      if (!chosen?.url || !item.visible || (frame.modal && !item.overlay)) continue;
      const id = item.slotId + "-" + item.overlay;
      const [, , width, height] = item.rect;
      if (width <= 0 || height <= 0) continue;
      let img = layers.get(id);
      if (!img) {
        img = document.createElement("img");
        img.className = "draft-image";
        img.alt = "";
        img.draggable = false;
        img.src = chosen.url;
        surface.append(img);
        layers.set(id, img);
      }
      placeSurfaceImage(img, item);
      visible.add(id);
    }
    for (const [id, node] of layers)
      if (!visible.has(id)) {
        node.remove();
        layers.delete(id);
      }
  }
  return {
    read(req, controller) {
      const { upload } = req;
      if (
        !upload ||
        upload.transfer === true ||
        !uploadOperations.has(req.operation) ||
        req.method !== "POST" ||
        !req.bearer ||
        req.body ||
        !req.path.startsWith("/api/files/attachment")
      )
        throw Error("Unexpected attachment request");
      const { handle, offset, count, total } = upload;
      const file = files.get(handle);
      if (
        !file ||
        file.blob.size !== total ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(count) ||
        count <= 0 ||
        count > total - offset
      )
        throw Error("Stale attachment selection");
      file.readers.add(controller);
      return file.blob.slice(offset, offset + count, "application/octet-stream");
    },
    finish(req, controller) {
      if (req.upload && req.upload.transfer !== true)
        files.get(req.upload.handle)?.readers.delete(controller);
    },
    registerTransfer(handle, bytes) {
      if (closed || !Number.isSafeInteger(handle) || handle <= 0 || transfers.has(handle))
        return false;
      let entry = null;
      if (typeof Blob === "function" && bytes instanceof Blob) {
        if (bytes.size <= 0 || bytes.size > MAX_TRANSFER_TOTAL_BYTES) return false;
        entry = { blob: bytes, bytes: null, size: bytes.size, readers: new Set() };
      } else if (bytes instanceof Uint8Array) {
        if (bytes.byteLength <= 0 || bytes.byteLength > MAX_TRANSFER_TOTAL_BYTES) return false;
        entry = { blob: null, bytes, size: bytes.byteLength, readers: new Set() };
      } else if (bytes instanceof ArrayBuffer) {
        if (bytes.byteLength <= 0 || bytes.byteLength > MAX_TRANSFER_TOTAL_BYTES) return false;
        entry = {
          blob: null,
          bytes: new Uint8Array(bytes),
          size: bytes.byteLength,
          readers: new Set(),
        };
      } else {
        return false;
      }
      transfers.set(handle, entry);
      return true;
    },
    releaseTransfer,
    readTransfer(req, controller) {
      const upload = req?.upload;
      if (
        closed ||
        !upload ||
        upload.transfer !== true ||
        req.operation !== "thread-transfer-upload" ||
        req.method !== "POST" ||
        !req.bearer ||
        req.body
      )
        throw Error("Unexpected transfer upload request");
      const { handle, offset, count, total } = upload;
      if (!isValidTransferUploadRequest(req)) throw Error("Invalid transfer upload request");
      const entry = transfers.get(handle);
      if (!entry || entry.size !== total) throw Error("Stale transfer lease");
      if (controller) entry.readers.add(controller);
      if (entry.blob) return entry.blob.slice(offset, offset + count, "application/octet-stream");
      return entry.bytes.subarray(offset, offset + count);
    },
    finishTransfer(req, controller) {
      if (req?.upload?.transfer === true) {
        transfers.get(req.upload.handle)?.readers.delete(controller);
      }
    },
    frame(frame) {
      if (closed) return;
      for (let cmd = port.fileAction(); cmd; cmd = port.fileAction()) {
        const token = Math.floor(cmd / 8);
        switch (cmd % 8) {
          case 1:
            open(token);
            break;
          case 2:
            forget(token);
            break;
          case 3:
            abort(token);
            break;
          case 4:
            reset();
            break;
        }
      }
      show(frame);
    },
    close() {
      closed = true;
      window.removeEventListener("paste", paste, true);
      surface.removeEventListener("dragover", drag);
      surface.removeEventListener("drop", drop);
      reset();
    },
  };
}
