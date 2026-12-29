import { strict as assert } from "node:assert";
import test from "node:test";
import {
  browserSlot,
  deviceSlot,
  firstPictureSlot,
  mirroredSurface,
  pictureSurfaces,
  visionPreviewSlot,
  visionSlot,
} from "../packages/app_web/browser/surface-image.js";

function scene() {
  const images = [];
  const root = {
    ownerDocument: {
      createElement(tag) {
        assert.equal(tag, "img");
        return {
          style: {},
          remove() {
            this.removed = true;
          },
          removeAttribute(name) {
            assert.equal(name, "src");
            delete this.src;
          },
        };
      },
    },
    append(node) {
      images.push(node);
    },
  };
  const host = { serial: 3n, lease: 2n, data: "/9j/Qg==", reads: 0 };
  const display = mirroredSurface(
    {
      pictureStamp: (source, lease) => {
        assert.equal(source, 0);
        return lease ? host.lease : host.serial;
      },
      pictureData: (source) => {
        assert.equal(source, 0);
        host.reads++;
        return host.data;
      },
    },
    root,
  );
  const item = {
    slotId: browserSlot,
    rect: [12, 16, 400, 300],
    clip: [16, 24, 360, 260],
    radii: [1, 2, 3, 4],
    visible: true,
  };
  const present = (overrides = {}, modal = false) =>
    display.frame({ modal, surfaces: [{ ...item, ...overrides }] });
  return { host, display, images, present };
}

await test("browser frame uses the measured viewport and updates geometry without requesting duplicate data", () => {
  const { host, display, images, present } = scene();
  present();
  assert.equal(host.reads, 1);
  assert.equal(images.length, 1);
  const first = images[0];
  assert.equal(first.alt, "");
  assert.equal(first.draggable, false);
  assert.equal(first.src, "data:image/jpeg;base64,/9j/Qg==");
  assert.deepEqual(first.style, {
    transform: "translate3d(12px,16px,0)",
    width: "400px",
    height: "300px",
    borderRadius: "1px 2px 3px 4px",
    clipPath: "inset(8px 36px 32px 4px)",
  });
  present({ rect: [8, 10, 410, 220] });
  assert.equal(first.style.transform, "translate3d(8px,10px,0)");
  assert.equal(host.reads, 1);
  host.serial++;
  host.data = "/9j/Rg==";
  present();
  assert.equal(images.length, 1);
  assert.equal(first.src, "data:image/jpeg;base64,/9j/Rg==");
  display.close();
  assert.equal(first.src, undefined);
  assert.equal(first.removed, true);
  present();
  assert.equal(host.reads, 2);
});

await test("hidden panels, replacement tabs and modal coverage remove pixels before a new image can load", () => {
  const { host, display, images, present } = scene();
  present();
  host.lease++;
  present();
  assert.equal(images.length, 2);
  assert.equal(images[0].removed, true);
  assert.equal(images[0].src, undefined);
  present({}, true);
  assert.equal(images[1].removed, true);
  assert.equal(images[1].src, undefined);
  present({ overlay: true }, true);
  assert.equal(images.length, 3);
  display.frame(null);
  assert.equal(images[2].removed, undefined);
  host.lease = 0n;
  display.frame(null);
  assert.equal(images[2].removed, true);
  host.lease = 8n;
  present();
  present({ visible: false });
  assert.equal(images[3].src, undefined);
  present();
  present({ rect: [100, 100, 0, 200] });
  assert.equal(images[4].src, undefined);
  present();
  display.frame({ surfaces: [] });
  assert.equal(images[5].src, undefined);
});

await test("the mirror does not accept a URL, markup, non-JPEG data, partial encodings or a retired frame", () => {
  const { host, images, present } = scene();
  for (const payload of [
    "",
    "https://example.test/",
    "data:image/jpeg;base64,/9j/",
    "<svg/>",
    "/9j/x",
    "/9j/+===",
    "iVBORw0KGgo=",
    "/9j/\r\n==",
  ]) {
    host.data = payload;
    host.serial++;
    present();
  }
  assert.equal(images.length, 0);
  host.data = "/9j/Qg==";
  host.serial = 0n;
  present();
  assert.equal(images.length, 0);
  host.serial = 17n;
  host.lease = 0n;
  present();
  assert.equal(images.length, 0);
  Object.defineProperty(host, "data", {
    get() {
      host.lease++;
      return "/9j/Qg==";
    },
  });
  host.lease = 5n;
  present();
  assert.equal(images.length, 0);
});

function sources() {
  const images = [];
  const root = {
    ownerDocument: {
      createElement: () => ({
        style: {},
        remove() {
          this.removed = true;
        },
        removeAttribute() {
          delete this.src;
        },
      }),
    },
    append: (node) => images.push(node),
  };
  const hosts = [
    { lease: 1n, serial: 1n, data: "/9j/QQ==" },
    { lease: 1n, serial: 1n, data: "/9j/Qg==" },
    { lease: 1n, serial: 1n, data: "iVBORw0KGgo=" },
  ];
  const display = pictureSurfaces(
    {
      pictureStamp: (source, lease) => (lease ? hosts[source].lease : hosts[source].serial),
      pictureData: (source) => hosts[source].data,
    },
    root,
  );
  const row = (slotId, overlay = false) => ({
    slotId,
    overlay,
    rect: [0, 0, 40, 30],
    clip: [0, 0, 40, 30],
    radii: [0, 0, 0, 0],
    visible: true,
  });
  const shown = () => images.filter((image) => !image.removed).map((image) => image.src);
  return { hosts, images, display, row, shown };
}

await test("device and vision pictures paint only their own slot and admit PNG only for vision", () => {
  const { hosts, display, row, shown } = sources();
  display.frame({ surfaces: [row(deviceSlot), row(visionSlot)] });
  assert.deepEqual(shown(), [
    "data:image/jpeg;base64,/9j/Qg==",
    "data:image/png;base64,iVBORw0KGgo=",
  ]);
  hosts[1].data = "iVBORw0KGgo=";
  hosts[1].serial++;
  display.frame({ surfaces: [row(deviceSlot), row(visionSlot)] });
  assert.deepEqual(shown(), ["data:image/png;base64,iVBORw0KGgo="]);
  hosts[2].lease = 0n;
  display.frame(null);
  assert.deepEqual(shown(), []);
});

await test("an open vision preview replaces the dock picture and never enlarges it", () => {
  const { images, display, row, shown } = sources();
  display.frame({ surfaces: [row(visionSlot)] });
  assert.equal(images[0].style.objectFit, undefined);
  display.frame({ modal: true, surfaces: [row(visionSlot), row(visionPreviewSlot, true)] });
  assert.equal(images[0].removed, true);
  assert.equal(images[1].style.objectFit, "scale-down");
  assert.equal(shown().length, 1);
  display.close();
  assert.deepEqual(shown(), []);
});

await test("every picture slot stays outside the range handed to selected files", () => {
  for (const slot of [browserSlot, deviceSlot, visionSlot, visionPreviewSlot])
    assert.ok(slot >= firstPictureSlot);
});
