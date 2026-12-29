const FEEDBACK_URL = "https://poracode.com/api/feedback";
const BLOB_API_URL = "https://vercel.com/api/blob";
const BLOB_API_VERSION = "13";
const ACCEPT = ".png,.jpg,.jpeg,.webp,.gif,.mp4,.webm";
const ISSUES_URL = "https://github.com/Porabuild/Poracode/issues";
const ISSUE_RE = /^https:\/\/github\.com\/Porabuild\/Poracode\/issues\/\d+$/u;
const ALLOWED_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/webm",
]);
const CONFIG_LIMIT = 65536;
const REPLY_LIMIT = 1048576;
const REQUEST_BODY_LIMIT = 32768;
const UPLOAD_REPLY_LIMIT = 65536;
const MAX_FILE_BYTES = 10000000;
const CONFIG_TIMEOUT_MS = 10000;
const REQUEST_TIMEOUT_MS = 150000;
const UPLOAD_TIMEOUT_MS = 150000;
const MAX_BLOB_PATH = 950;

function hasControl(text) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

function storeIdFromToken(token) {
  if (
    typeof token !== "string" ||
    !token.startsWith("vercel_blob_client_") ||
    token.length > 8192 ||
    hasControl(token)
  )
    return "";
  const parts = token.split("_");
  if (parts.length < 5) return "";
  const storeId = parts[3];
  if (!storeId || storeId.length > 128 || !/^[A-Za-z0-9-]+$/u.test(storeId)) return "";
  return storeId;
}

function parseBlobError(bytes) {
  if (!bytes || !bytes.byteLength) return "";
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    const msg = parsed?.error?.message;
    return typeof msg === "string" && msg.length <= 1024 ? msg : "";
  } catch {
    return "";
  }
}

export function feedbackBridge(port, redraw, readBody) {
  const picked = new Map();
  const active = new Set();
  let nextHandle = 1;
  let closed = false;
  let chooser = null;

  function clearChooser() {
    if (!chooser) return;
    chooser.onchange = null;
    chooser.oncancel = null;
    chooser.remove();
    chooser = null;
  }

  function pruneHandles() {
    const live = new Set(port.feedbackActiveHandles());
    for (const handle of picked.keys()) {
      if (!live.has(handle)) picked.delete(handle);
    }
  }

  function openPicker() {
    clearChooser();
    const host = document.getElementById("surface") ?? document.body;
    if (!host) return;
    const input = document.createElement("input");
    chooser = input;
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    input.accept = ACCEPT;
    const dismiss = () => {
      if (chooser === input) chooser = null;
      input.onchange = null;
      input.oncancel = null;
      input.remove();
    };
    input.oncancel = dismiss;
    input.onchange = () => {
      if (!closed && chooser === input) {
        const selected = Array.from(input.files ?? []);
        const added = [];
        const batch = [];
        for (const file of selected) {
          if (!(file instanceof File)) continue;
          const handle = nextHandle++;
          picked.set(handle, file);
          added.push(handle);
          batch.push({ handle, name: file.name, size: file.size });
        }
        if (batch.length > 0) {
          const ok = port.feedbackAddFiles(batch);
          if (!ok) {
            for (const handle of added) picked.delete(handle);
          }
          redraw();
        }
      }
      dismiss();
    };
    host.append(input);
    input.click();
  }

  async function runConfig(effect) {
    if (effect.url !== FEEDBACK_URL || effect.method !== "GET" || effect.credentials !== "omit") {
      if (!closed && port.feedbackConfigReply(effect.request_id, 0, new Uint8Array())) redraw();
      return;
    }
    const timeout = Math.max(
      1,
      Math.min(Number(effect.timeout_ms) || CONFIG_TIMEOUT_MS, CONFIG_TIMEOUT_MS),
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const entry = { controller, timer };
    active.add(entry);
    let status = 0;
    let body = new Uint8Array();
    try {
      const res = await fetch(FEEDBACK_URL, {
        method: "GET",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.redirected && !(res.status >= 300 && res.status < 400)) {
        const cl = res.headers.get("content-length");
        if (!cl || Number(cl) <= CONFIG_LIMIT) {
          body = await readBody(res, CONFIG_LIMIT);
          status = res.status;
        }
      }
    } catch {
      status = 0;
      body = new Uint8Array();
    } finally {
      clearTimeout(timer);
      active.delete(entry);
      if (!closed && port.feedbackConfigReply(effect.request_id, status, body)) redraw();
    }
  }

  async function runRequest(effect) {
    if (
      effect.url !== FEEDBACK_URL ||
      effect.method !== "POST" ||
      effect.credentials !== "omit" ||
      typeof effect.body !== "string" ||
      effect.body.length === 0 ||
      effect.body.length > REQUEST_BODY_LIMIT
    ) {
      if (!closed && port.feedbackReply(effect.request_id, 0, new Uint8Array())) redraw();
      return;
    }
    const timeout = Math.max(
      1,
      Math.min(Number(effect.timeout_ms) || REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS),
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const entry = { controller, timer };
    active.add(entry);
    let status = 0;
    let body = new Uint8Array();
    try {
      const res = await fetch(FEEDBACK_URL, {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: effect.body,
        signal: controller.signal,
      });
      if (!res.redirected && !(res.status >= 300 && res.status < 400)) {
        const cl = res.headers.get("content-length");
        if (!cl || Number(cl) <= REPLY_LIMIT) {
          body = await readBody(res, REPLY_LIMIT);
          status = res.status;
        }
      }
    } catch {
      status = 0;
      body = new Uint8Array();
    } finally {
      clearTimeout(timer);
      active.delete(entry);
      if (!closed && port.feedbackReply(effect.request_id, status, body)) redraw();
    }
  }

  async function runUpload(effect) {
    const file = picked.get(effect.attachment_handle);
    const grant = file ? port.feedbackUploadGrant(effect.request_id) : null;
    const storeId = grant ? storeIdFromToken(grant.token) : "";
    const validGrant =
      Boolean(file) &&
      file.size >= 1 &&
      file.size <= MAX_FILE_BYTES &&
      Boolean(grant) &&
      typeof grant.path === "string" &&
      grant.path.length > 0 &&
      grant.path.length <= MAX_BLOB_PATH &&
      !grant.path.includes("//") &&
      !hasControl(grant.path) &&
      ALLOWED_TYPES.has(grant.type) &&
      Boolean(storeId);
    if (!validGrant) {
      if (!closed && port.feedbackUploadDone(effect.request_id, false, "")) redraw();
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    const entry = { controller, timer };
    active.add(entry);
    let ok = false;
    let message = "";
    try {
      const params = new URLSearchParams({ pathname: grant.path });
      const uploadUrl = `${BLOB_API_URL}/?${params.toString()}`;
      const requestId = `${storeId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
      const res = await fetch(uploadUrl, {
        method: "PUT",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        cache: "no-store",
        headers: {
          authorization: `Bearer ${grant.token}`,
          "x-vercel-blob-store-id": storeId,
          "x-vercel-blob-access": "private",
          "x-content-type": grant.type,
          "x-api-version": BLOB_API_VERSION,
          "x-api-blob-request-id": requestId,
          "x-api-blob-request-attempt": "0",
        },
        body: file,
        signal: controller.signal,
      });
      if (!res.redirected && !(res.status >= 300 && res.status < 400)) {
        const cl = res.headers.get("content-length");
        const replyBytes =
          !cl || Number(cl) <= UPLOAD_REPLY_LIMIT
            ? await readBody(res, UPLOAD_REPLY_LIMIT)
            : new Uint8Array();
        if (res.ok) ok = true;
        else message = parseBlobError(replyBytes);
      }
    } catch {
      ok = false;
      message = "";
    } finally {
      clearTimeout(timer);
      active.delete(entry);
      if (!closed && port.feedbackUploadDone(effect.request_id, ok, message)) redraw();
    }
  }

  return {
    frame() {
      if (closed) return;
      const flags = port.feedbackPending();
      const activeCount = flags >>> 8;
      if (picked.size > 0 && activeCount !== picked.size) pruneHandles();
      if ((flags & 7) === 0) return;
      if ((flags & 4) !== 0) {
        const url = port.feedbackExternalUrl();
        if (url === ISSUES_URL || ISSUE_RE.test(url)) {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      }
      if ((flags & 2) !== 0 && port.feedbackFilePick()) openPicker();
      if ((flags & 1) !== 0) {
        for (const effect of port.feedbackEffects()) {
          if (effect.kind === "fetch_config") void runConfig(effect);
          else if (effect.kind === "request") void runRequest(effect);
          else if (effect.kind === "upload") void runUpload(effect);
        }
      }
    },
    close() {
      closed = true;
      clearChooser();
      picked.clear();
      for (const entry of active) {
        clearTimeout(entry.timer);
        entry.controller.abort();
      }
      active.clear();
    },
  };
}
