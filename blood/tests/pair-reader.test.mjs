import assert from "node:assert/strict";
import { test } from "node:test";
import { qrReader, scanPhoto } from "../packages/app_web/browser/qr-decode.js";
import { cameraFailure, pairingDevice } from "../packages/app_web/browser/pairing.js";

function fakeDevice() {
  const scope = new EventTarget();
  const document = new EventTarget();
  const video = {
    readyState: 2,
    videoWidth: 1200,
    videoHeight: 800,
    style: {},
    hidden: true,
    setAttribute() {},
    async play() {},
    pause() {},
    remove() {},
  };
  const track = {
    stopped: 0,
    stop() {
      this.stopped++;
    },
  };
  const stream = { getTracks: () => [track] };
  const calls = [];
  const timers = new Map();
  let next = 1;
  let time = 0;
  let command = 0;
  const port = {
    pairAction() {
      const v = command;
      command = 0;
      return v;
    },
    pairDevice() {
      return false;
    },
    pairVideo() {
      return null;
    },
    pairResult(id, kind, text) {
      calls.push([id, kind, text]);
      return text === "match";
    },
  };
  document.visibilityState = "visible";
  document.body = { append() {} };
  document.createElement = () => video;
  Object.assign(scope, {
    document,
    navigator: {
      mediaDevices: {
        async getUserMedia(constraints) {
          assert.deepEqual(constraints, {
            video: { facingMode: { ideal: "environment" } },
            audio: false,
          });
          return stream;
        },
      },
    },
    isSecureContext: true,
    performance: { now: () => time },
    setTimeout(fn, delay) {
      const id = next++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });
  const reader = pairingDevice(port, () => {}, scope);
  function frame(value) {
    command = value;
    reader.frame();
  }
  function advance() {
    const [id, task] = [...timers][0];
    timers.delete(id);
    time += task.delay;
    task.fn();
    return task.delay;
  }
  return { scope, video, calls, reader, frame, track, timers, advance, stream };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

await test("one detector per camera session, first nonempty value, unrelated frames continue and accepted codes stop immediately", async () => {
  const { scope, reader, frame, calls, track, advance, timers } = fakeDevice();
  const samples = ["other", "match", "duplicate"];
  let created = 0;
  scope.BarcodeDetector = class {
    constructor(options) {
      assert.deepEqual(options, { formats: ["qr_code"] });
      created++;
    }
    async detect() {
      return [{ rawValue: "" }, { rawValue: samples.shift() }];
    }
  };
  frame(9);
  await settle();
  assert.deepEqual(calls, [
    [1, 1, ""],
    [1, 6, "other"],
  ]);
  assert.equal(advance(), 100);
  await settle();
  assert.deepEqual(calls.at(-1), [1, 6, "match"]);
  assert.equal(created, 1);
  assert.equal(track.stopped, 1);
  assert.equal(timers.size, 0);
  assert.deepEqual(samples, ["duplicate"]);
  reader.close();
  assert.equal(track.stopped, 1);
});

await test("a camera stream resolving after dismissal is stopped without decoding or starting a timer", async () => {
  const { scope, frame, reader, track, calls, stream, timers } = fakeDevice();
  const permission = Promise.withResolvers();
  scope.navigator.mediaDevices.getUserMedia = () => permission.promise;
  frame(9);
  frame(18);
  permission.resolve(stream);
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(track.stopped, 1);
  assert.equal(timers.size, 0);
  reader.close();
});

await test("camera errors keep the fallback actionable without prompting on insecure origins", async () => {
  assert.equal(cameraFailure({ name: "SecurityError" }), "blocked");
  assert.equal(cameraFailure({ name: "OverconstrainedError" }), "absent");
  const { scope, frame, reader, calls, track } = fakeDevice();
  let opens = 0;
  scope.navigator.mediaDevices.getUserMedia = () => {
    opens++;
    throw new DOMException("", "NotAllowedError");
  };
  scope.isSecureContext = false;
  frame(9);
  assert.equal(opens, 0);
  scope.isSecureContext = true;
  frame(17);
  await settle();
  assert.equal(opens, 1);
  assert.deepEqual(calls, [
    [1, 2, ""],
    [2, 3, ""],
  ]);
  assert.equal(track.stopped, 0);
  reader.close();
});

await test("the fallback keeps a single raster surface and reader, skips zero-sized frames and handles engine errors", async () => {
  let canvases = 0,
    workers = 0,
    closed = 0;
  const sent = [];
  const scope = {
    BarcodeDetector: class {
      constructor() {
        throw Error("unsupported format");
      }
    },
    document: {
      createElement(name) {
        assert.equal(name, "canvas");
        canvases++;
        return {
          getContext() {
            return {
              drawImage() {},
              clearRect() {},
              fillRect() {},
              getImageData(_x, _y, w, h) {
                return { data: new Uint8ClampedArray(w * h * 4) };
              },
            };
          },
        };
      },
    },
    Worker: class {
      constructor() {
        workers++;
      }
      postMessage({ id, width, height }) {
        sent.push([width, height]);
        this.onmessage({ data: { id, text: "test" } });
      }
      terminate() {
        closed++;
      }
    },
  };
  const reader = qrReader(scope);
  assert.equal(await reader.decode({}, 0, 40), null);
  assert.equal(canvases, 0);
  assert.equal(await reader.decode({}, 1920, 1080, 640), "test");
  assert.equal(await reader.decode({}, 1080, 1920, 640), "test");
  assert.deepEqual(sent, [
    [640, 360],
    [360, 640],
  ]);
  assert.equal(canvases, 1);
  assert.equal(workers, 1);
  reader.close();
  assert.equal(closed, 1);
  assert.equal(await reader.decode({}, 600, 800), null);
  let released = false;
  scope.createImageBitmap = async () => ({
    width: 4,
    height: 3,
    close() {
      released = true;
    },
  });
  assert.equal(await scanPhoto({}, scope), "test");
  assert.ok(released);
});

await test("an empty native detector result reports no QR payload without a fallback raster", async () => {
  let inspected = 0;
  const reader = qrReader({
    BarcodeDetector: class {
      async detect() {
        inspected++;
        return inspected === 1 ? [] : [{ rawValue: "" }, {}];
      }
    },
  });
  assert.equal(await reader.decode({}, 128, 128), null);
  assert.equal(await reader.decode({}, 128, 128), null);
  assert.equal(inspected, 2);
  reader.close();
});
