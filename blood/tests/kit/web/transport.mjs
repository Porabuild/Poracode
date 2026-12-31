// Same measurement, theme, event and paint adapters as app_web. No pairing,
// authority, network commands or service worker. Split tests run with the
// production preference adapter on the isolated kit origin.
import { panelStorage } from "./panel-storage.js";
export async function transport(port, redraw, options) {
  const chrome = options.spec.scene === "kit-chrome" && options.spec.variant === "main";
  if (chrome || options.spec.variant === "filemarks") {
    const response = await fetch(new URL("./file-marks.pack", import.meta.url), {
      redirect: "error",
      credentials: "omit",
    });
    if (!response.ok || !port.fileMarks(await bounded(response, 8388608)))
      throw Error("Invalid file icons");
  }
  if (chrome || options.spec.variant === "artmarks" || options.spec.variant === "indicators") {
    const response = await fetch(new URL("./artwork.json", import.meta.url), {
      redirect: "error",
      credentials: "omit",
    });
    if (!response.ok) throw Error("Missing local artwork");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.byteLength || bytes.byteLength > 1048576 || !port.artwork(bytes))
      throw Error("Invalid local artwork");
  }
  if (!port.kit({ ...options.spec, scale: devicePixelRatio }, innerWidth))
    throw Error("Kit scene rejected");
  const flushSplit = chrome ? panelStorage(port) : null;
  const ink = document.createElement("canvas").getContext("2d");
  applyTheme(port, ink);
  return {
    frame(frame) {
      flushSplit?.();
      window.kitFrame = {
        seq: (window.kitFrame?.seq ?? 0) + 1,
        controls: frame.controls.length,
        modal: frame.modal,
      };
    },
    close() {},
  };
}
