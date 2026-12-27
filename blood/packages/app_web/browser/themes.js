// File bytes stay on this device. The owner never learns picker paths or
// draft contents, and generation checks remain in the shared Blood model.
export function themeFiles(port, redraw) {
  let chooser,
    closed = false;
  const limit = port.themeLimit();
  const finish = (id, status, bytes = new Uint8Array()) => {
    if (!closed && port.themeImport(id, status, bytes)) redraw();
  };
  function dismiss() {
    if (!chooser) return;
    chooser.onchange = null;
    chooser.oncancel = null;
    chooser.remove();
    chooser = null;
  }
  function choose(id) {
    dismiss();
    const input = document.createElement("input");
    chooser = input;
    input.type = "file";
    input.accept = ".json,application/json";
    input.hidden = true;
    input.oncancel = () => {
      dismiss();
      finish(id, 0);
    };
    input.onchange = async () => {
      const file = input.files?.[0];
      dismiss();
      if (!file) {
        finish(id, 0);
        return;
      }
      if (!file.size || file.size > limit) {
        finish(id, 2);
        return;
      }
      let bytes;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.length !== file.size) {
          finish(id, 2);
          return;
        }
      } catch {
        finish(id, 2);
        return;
      }
      try {
        finish(id, 1, bytes);
      } finally {
        bytes.fill(0);
      }
    };
    document.body.append(input);
    try {
      input.click();
    } catch {
      dismiss();
      finish(id, 2);
    }
  }
  function save() {
    const doc = port.themeExport(limit);
    if (!doc) return;
    const blob = new Blob([doc], { type: "application/json" });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = "poracode-theme.json";
    try {
      document.body.append(link);
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  }
  return {
    frame() {
      if (closed) return;
      const job = port.themeJob();
      if (job === 1n) save();
      else if (job > 1n) choose(job / 2n);
    },
    close() {
      closed = true;
      dismiss();
    },
  };
}

const boot = "poracode.web-blood.boot.v1";
let ui = "Geist,system-ui,sans-serif",
  mono = "GeistMono,ui-monospace,SFMono-Regular,Menlo,monospace";
export function faceStack(code) {
  return code ? mono : ui;
}

function background(value) {
  document.documentElement.style.setProperty("--blood-window", value);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", value);
}

export function paintBoot(dark) {
  try {
    const color = JSON.parse(localStorage.getItem(boot));
    if (color?.dark === dark && /^#[a-f0-9]{6}$/u.test(color.bg)) background(color.bg);
  } catch {
    /* malformed or unavailable cache, wait for the real theme */
  }
}

export function applyTheme(port, ink) {
  const resolved = port.theme();
  if (!resolved) return;
  const bg = "#" + (resolved.background >>> 8).toString(16).padStart(6, "0");
  const fg = "#" + (resolved.foreground >>> 8).toString(16).padStart(6, "0");
  background(bg);
  try {
    localStorage.setItem(boot, JSON.stringify({ dark: resolved.dark, bg }));
  } catch {
    /* optional cold launch cache */
  }
  const next = resolved.ui || "Geist,system-ui,sans-serif";
  const code = resolved.mono || "GeistMono,ui-monospace,SFMono-Regular,Menlo,monospace";
  const root = document.documentElement;
  // Keep the surrounding DOM (IME, editor fields, toolbar overlays and
  // portal content) on the same tokens as the shared canvas.
  const optional = (name, value) => {
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  };
  const full = resolved.width === "full",
    wide = resolved.width === "wide";
  optional("--poracode-chat-max-width", full ? "100%" : wide ? "1160px" : "");
  optional("--poracode-chat-shell-max-width", full ? "100%" : wide ? "1280px" : "");
  if (resolved.density === "comfortable") delete root.dataset.uiDensity;
  else root.dataset.uiDensity = resolved.density;
  if (resolved.wrap) root.dataset.codeWordWrap = "on";
  else delete root.dataset.codeWordWrap;
  for (const [index, name] of ["--hairline-soft", "--hairline", "--hairline-strong"].entries())
    optional(
      name,
      resolved.contrast === 100
        ? ""
        : "color-mix(in oklab, var(--foreground) " + resolved.lines[index] + "%, transparent)",
    );
  for (const name of ["--poracode-font-sans", "--font-sans"]) optional(name, resolved.ui);
  for (const name of ["--poracode-font-mono", "--font-mono"]) optional(name, resolved.mono);
  root.style.setProperty("--foreground", fg);
  root.style.setProperty("--blood-ink", fg);
  root.style.setProperty("--blood-ui", next);
  root.style.setProperty("--blood-mono", code);
  ui = next;
  mono = code;
  if (ink) {
    const widths = [];
    for (const weight of [400, 500, 600, 700]) {
      ink.font = weight + " 100px " + next;
      for (let codePoint = 32; codePoint <= 126; codePoint++)
        widths.push(ink.measureText(String.fromCharCode(codePoint)).width / 100);
    }
    port.advances(new Float32Array(widths));
  }
}
