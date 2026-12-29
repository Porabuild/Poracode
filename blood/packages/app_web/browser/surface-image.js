// Slots above 0x7ffffffd belong to retained surfaces, never user files.
export const browserSlot = 0x7ffffffe;

export function placeSurfaceImage(image, item) {
  const [x, y, width, height] = item.rect;
  const [l, t, w, h] = item.clip;
  const inset = [
    Math.max(0, t - y),
    Math.max(0, x + width - l - w),
    Math.max(0, y + height - t - h),
    Math.max(0, l - x),
  ];
  Object.assign(image.style, {
    transform: "translate3d(" + x + "px," + y + "px,0)",
    width: width + "px",
    height: height + "px",
    borderRadius: item.radii.map((v) => v + "px").join(" "),
    clipPath: w > 0 && h > 0 ? "inset(" + inset.map((v) => v + "px").join(" ") + ")" : "none",
  });
}

// Never navigate to a mirrored URL. Only a JPEG from the current host
// may be painted. A fresh element across a lease change prevents a pending
// old image from appearing while a different tab's first image decodes.
export function mirroredSurface(port, root) {
  let image;
  let previousLease = 0n;
  let previousSerial = 0n;
  let closed = false;
  function clear() {
    image?.remove();
    image?.removeAttribute("src");
    image = undefined;
    previousLease = 0n;
    previousSerial = 0n;
  }
  return {
    frame(frame) {
      if (closed) return;
      if (!frame) {
        if (image && previousLease !== port.browserStamp(true)) clear();
        return;
      }
      const item = frame.surfaces?.find(
        (row) => row.slotId === browserSlot && row.visible && (!frame.modal || row.overlay),
      );
      if (!item || !(item.rect[2] > 0 && item.rect[3] > 0)) return clear();
      const lease = port.browserStamp(true);
      const serial = port.browserStamp(false);
      if (!lease || !serial) return clear();
      if (previousLease !== lease) clear();
      if (previousSerial !== serial) {
        const source = port.browserFrame();
        if (
          !source.startsWith("/9j/") ||
          source.length > 16777216 ||
          source.length % 4 ||
          !/^[a-zA-Z0-9+/]+={0,2}$/u.test(source) ||
          lease !== port.browserStamp(true) ||
          serial !== port.browserStamp(false)
        )
          return clear();
        if (!image) {
          image = root.ownerDocument.createElement("img");
          image.className = "browser-frame";
          image.alt = "";
          image.draggable = false;
          image.decoding = "async";
          root.append(image);
        }
        image.src = "data:image/jpeg;base64," + source;
        previousSerial = serial;
        previousLease = lease;
      }
      placeSurfaceImage(image, item);
    },
    close() {
      closed = true;
      clear();
    },
  };
}
