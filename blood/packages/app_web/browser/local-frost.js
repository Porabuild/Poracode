// One local backdrop per visible rounded overlay. The host still paints its
// fill, shadow and text, and owns hit testing and keyboard traversal.
const layers = new WeakMap();

// UPSTREAM(bloodheroui/local-frost): keep each local blur between the base and overlay canvases.
export function syncLocalFrost(overlay, panels) {
  if (!overlay) return;
  let nodes = layers.get(overlay);
  if (!nodes && !panels?.length) return;
  if (!nodes) {
    nodes = [];
    layers.set(overlay, nodes);
  }
  let used = 0;
  if (overlay.parentNode) {
    for (const { x, y, w, h, r, a } of panels ?? []) {
      if (![x, y, w, h, r, a].every(Number.isFinite) || w <= 0 || h <= 0 || r <= 0 || a <= 0)
        continue;
      const frame = [x, y, w, h, r, a].join("/");
      let item = nodes[used];
      if (!item) {
        const node = overlay.ownerDocument.createElement("div");
        node.className = "local-frost";
        node.setAttribute("aria-hidden", "true");
        overlay.parentNode.insertBefore(node, overlay);
        item = { node, frame: "" };
        nodes.push(item);
      }
      if (item.frame !== frame) {
        Object.assign(item.node.style, {
          left: x + "px",
          top: y + "px",
          width: w + "px",
          height: h + "px",
          borderRadius: r + "px",
          opacity: String(Math.min(1, a)),
        });
        item.frame = frame;
      }
      used += 1;
    }
  }
  while (nodes.length > used) nodes.pop().node.remove();
  if (!nodes.length) layers.delete(overlay);
}
