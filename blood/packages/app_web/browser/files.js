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
export function selectedFiles(port, redraw) {
  const surface = document.getElementById("surface");
  const files = new Map(),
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
  function reset() {
    for (const key of files.keys()) forget(key);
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
      if (!(blob instanceof File) || next > 0xffffffff) continue;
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
      const [x, y, width, height] = item.rect;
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
      const [l, t, w, h] = item.clip;
      const inset = [
        Math.max(0, t - y),
        Math.max(0, x + width - l - w),
        Math.max(0, y + height - t - h),
        Math.max(0, l - x),
      ];
      Object.assign(img.style, {
        transform: "translate3d(" + x + "px," + y + "px,0)",
        width: width + "px",
        height: height + "px",
        borderRadius: item.radii.map((v) => v + "px").join(" "),
        clipPath: w > 0 && h > 0 ? "inset(" + inset.map((v) => v + "px").join(" ") + ")" : "none",
      });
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
      if (req.upload) files.get(req.upload.handle)?.readers.delete(controller);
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
