// Retained picture slots sit at the top of the range, never user files.
// `source` matches the picture codes exported by the Wasm client.
export const browserSlot = 0x7ffffffe;
export const deviceSlot = 0x7ffffffd;
export const visionSlot = 0x7ffffffc;
export const visionPreviewSlot = 0x7ffffffb;
export const firstPictureSlot = visionPreviewSlot;

const jpeg = [["/9j/", "image/jpeg"]];
const jpegOrPng = [...jpeg, ["iVBORw0KGgo", "image/png"]];
const pictureSlots = [
  { slot: browserSlot, source: 0, formats: jpeg },
  { slot: deviceSlot, source: 1, formats: jpeg },
  { slot: visionSlot, source: 2, formats: jpegOrPng },
  // max-width and max-height never enlarge a picture; the dock's size-full does.
  { slot: visionPreviewSlot, source: 2, formats: jpegOrPng, fit: "scale-down" },
];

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

// Never navigate to a mirrored URL. Only an admitted image from the current
// host may be painted. A fresh element across a lease change prevents a pending
// old image from appearing while a different tab's first image decodes.
export function mirroredSurface(port, root, picture = pictureSlots[0]) {
  const stamp = (lease) => port.pictureStamp(picture.source, lease);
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
        if (image && previousLease !== stamp(true)) clear();
        return;
      }
      const item = frame.surfaces?.find(
        (row) => row.slotId === picture.slot && row.visible && (!frame.modal || row.overlay),
      );
      if (!item || !(item.rect[2] > 0 && item.rect[3] > 0)) return clear();
      const lease = stamp(true);
      const serial = stamp(false);
      if (!lease || !serial) return clear();
      if (previousLease !== lease) clear();
      if (previousSerial !== serial) {
        const source = port.pictureData(picture.source);
        const mime = picture.formats.find(([magic]) => source.startsWith(magic))?.[1];
        if (
          !mime ||
          source.length > 16777216 ||
          source.length % 4 ||
          !/^[a-zA-Z0-9+/]+={0,2}$/u.test(source) ||
          lease !== stamp(true) ||
          serial !== stamp(false)
        )
          return clear();
        if (!image) {
          image = root.ownerDocument.createElement("img");
          image.className = "browser-frame";
          image.alt = "";
          image.draggable = false;
          image.decoding = "async";
          if (picture.fit) image.style.objectFit = picture.fit;
          root.append(image);
        }
        image.src = "data:" + mime + ";base64," + source;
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

export function pictureSurfaces(port, root) {
  const surfaces = pictureSlots.map((picture) => mirroredSurface(port, root, picture));
  return {
    frame(frame) {
      for (const surface of surfaces) surface.frame(frame);
    },
    close() {
      for (const surface of surfaces) surface.close();
    },
  };
}
