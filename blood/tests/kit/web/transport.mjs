// Same measurement, theme, event and paint adapters as app_web. No pairing,
// authority, network commands, service worker or persistence in this harness.
export async function transport(port, redraw, options) {
  if (!port.kit(options.spec, innerWidth)) throw Error("Kit scene rejected");
  const ink = document.createElement("canvas").getContext("2d");
  applyTheme(port, ink);
  return {
    frame(frame) {
      window.kitFrame = {
        seq: (window.kitFrame?.seq ?? 0) + 1,
        controls: frame.controls.length,
        modal: frame.modal,
      };
    },
    close() {},
  };
}
