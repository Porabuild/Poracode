import { canInstall, isIosInstallBrowser, promptInstall, subscribeCanInstall } from "./install.js";
import { qrReader } from "./qr-decode.js";

const response = {
  playing: 1,
  insecure: 2,
  blocked: 3,
  absent: 4,
  failed: 5,
  scanned: 6,
  pasted: 7,
  image: 8,
  imageError: 9,
  imageCancelled: 10,
  closed: 11,
};

export function cameraFailure(err) {
  if (["NotAllowedError", "SecurityError"].includes(err?.name)) return "blocked";
  if (["NotFoundError", "OverconstrainedError"].includes(err?.name)) return "absent";
  return "failed";
}

// Keep the camera, image picker and all async callbacks scoped to one
// generation. They can never request a new client grant by themselves.
export function pairingDevice(port, redraw, scope = globalThis) {
  const { document, navigator } = scope;
  let current,
    closed = false,
    picker,
    labels;
  const capabilities = () => {
    if (
      !closed &&
      port.pairDevice(
        typeof navigator.clipboard?.readText === "function",
        canInstall(),
        isIosInstallBrowser(scope),
      )
    )
      redraw();
  };
  const unsubscribe = subscribeCanInstall(capabilities);
  const live = (job) => !closed && current === job;
  const reply = (serial, kind, text = "") => {
    if (closed) return false;
    const value = typeof text === "string" && text.length <= 16384 ? text : "";
    const accepted = port.pairResult(serial, response[kind], value);
    redraw();
    return Boolean(accepted);
  };
  function stop() {
    const job = current;
    current = null;
    if (!job) return;
    scope.clearTimeout(job.timer);
    job.reader?.close();
    job.photo?.close();
    job.stream?.getTracks().forEach((track) => track.stop());
    if (job.video) {
      job.video.pause();
      job.video.srcObject = null;
      job.video.remove();
    }
  }
  function leave() {
    const serial = current?.serial;
    cancelChoice();
    stop();
    if (serial) reply(serial, "closed");
  }
  function visibility() {
    if (document.visibilityState === "hidden" && current && !current.picking) leave();
  }
  document.addEventListener("visibilitychange", visibility);
  scope.addEventListener("pagehide", leave);

  async function readFrame(job) {
    if (!live(job) || job.picking || document.visibilityState === "hidden") return;
    if (job.reading) return;
    job.reading = true;
    const serial = job.serial;
    const started = scope.performance.now();
    const video = job.video;
    try {
      if (video?.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        const text = await job.reader.decode(video, video.videoWidth, video.videoHeight, 640);
        if (
          live(job) &&
          !job.picking &&
          job.serial === serial &&
          text &&
          reply(serial, "scanned", text)
        ) {
          if (live(job)) stop();
          return;
        }
      }
    } catch {
      // A single unreadable frame must not stop subsequent scans.
    } finally {
      job.reading = false;
    }
    if (live(job) && !job.picking && job.stream) {
      job.timer = scope.setTimeout(
        () => void readFrame(job),
        Math.max(0, 100 - (scope.performance.now() - started)),
      );
    }
  }

  async function open(serial) {
    stop();
    const job = { serial };
    current = job;
    if (!scope.isSecureContext) {
      reply(serial, "insecure");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      reply(serial, "failed");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      if (!live(job)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      job.stream = stream;
      job.reader = qrReader(scope);
      const video = document.createElement("video");
      job.video = video;
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      video.hidden = true;
      video.className = "pair-preview";
      video.setAttribute("aria-hidden", "true");
      document.body.append(video);
      video.srcObject = stream;
      await video.play();
      if (!live(job)) return;
      reply(job.serial, "playing");
      void readFrame(job);
    } catch (err) {
      if (!live(job)) return;
      const now = job.serial;
      const reason = cameraFailure(err);
      stop();
      current = { serial: now };
      reply(now, reason);
    }
  }

  let chosen = 0;
  function cancelChoice() {
    const serial = chosen;
    chosen = 0;
    if (serial) reply(serial, "imageCancelled");
  }
  function choose(serial) {
    stop();
    syncControls();
    chosen = serial;
    if (!picker) {
      cancelChoice();
      return;
    }
    try {
      picker.click();
    } catch {
      cancelChoice();
    }
  }
  function syncControls() {
    const status = port.pairControls?.() ?? 0;
    if (status !== 2 && picker) {
      picker.remove();
      picker = null;
      cancelChoice();
      if (current?.picking) stop();
    }
    if (!status) {
      labels = null;
      return;
    }
    labels ??= [1, 2, 3, 4].map((which) => port.pairLabel(which));
    if (status === 2 && !picker) {
      const element = document.createElement("input");
      element.type = "file";
      element.accept = "image/*";
      element.setAttribute("aria-label", labels[0]);
      element.className = "qr-photo-input";
      element.oncancel = cancelChoice;
      element.onchange = async () => {
        const file = element.files?.[0];
        element.value = "";
        if (closed || picker !== element) return;
        if (!file) {
          cancelChoice();
          return;
        }
        const id = chosen || port.pairPhoto();
        chosen = 0;
        if (!id) return;
        const job = { serial: id, picking: true, photo: qrReader(scope) };
        stop();
        current = job;
        let bitmap;
        try {
          bitmap = await scope.createImageBitmap(file);
          if (!live(job)) return;
          const text = await job.photo.decode(bitmap, bitmap.width, bitmap.height);
          if (live(job)) reply(id, "image", text);
        } catch {
          if (live(job)) reply(id, "imageError");
        } finally {
          bitmap?.close();
          if (live(job)) stop();
        }
      };
      picker = element;
      document.body.append(element);
    }
    const root = document.querySelector("#surface");
    for (const input of root?.querySelectorAll("input") ?? []) {
      if (input.getAttribute("aria-label") === labels[1]) {
        input.placeholder = labels[2];
        input.inputMode = "url";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.autocapitalize = "off";
      }
    }
    if (status === 2) {
      for (const button of root?.querySelectorAll("button") ?? []) {
        if (button.getAttribute("aria-label") === labels[3]) button.ariaExpanded = "false";
      }
    }
  }
  function position() {
    const video = current?.video;
    if (!video) return;
    const rect = port.pairVideo();
    video.hidden = !rect;
    if (!rect) return;
    const surface = document.querySelector("#surface").getBoundingClientRect();
    const [x, y, w, h] = rect;
    Object.assign(video.style, {
      left: surface.x + x + "px",
      top: surface.y + y + "px",
      width: w + "px",
      height: h + "px",
    });
  }
  capabilities();
  return {
    frame() {
      if (closed) return;
      const value = Number(port.pairAction());
      const serial = Math.floor(value / 8);
      switch (value % 8) {
        case 1:
          void open(serial);
          break;
        case 2:
          stop();
          break;
        case 3: {
          void (async () => {
            let pasted = "";
            try {
              pasted = await navigator.clipboard.readText();
            } catch {}
            reply(serial, "pasted", pasted);
          })();
          break;
        }
        case 4:
          choose(serial);
          break;
        case 5:
          void promptInstall().finally(capabilities);
          break;
      }
      syncControls();
      position();
    },
    close() {
      closed = true;
      picker?.remove();
      picker = null;
      unsubscribe();
      document.removeEventListener("visibilitychange", visibility);
      scope.removeEventListener("pagehide", leave);
      stop();
    },
  };
}
