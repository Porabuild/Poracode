// Browser and desktop preview bridge for local and client-draft PDFs.
// Mirrors `openPdfPreview.ts` with synchronous popup reservation and blob URL
// lifecycle cleanup on popup close or pagehide.

export const CLIENT_DRAFT_ASSET_PREFIX = "poracode-draft-asset:";

export function isClientDraftAsset(path) {
  return typeof path === "string" && path.startsWith(CLIENT_DRAFT_ASSET_PREFIX);
}

export function attachmentFileName(path) {
  const raw = String(path ?? "");
  const index = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
  return index >= 0 ? raw.slice(index + 1) : raw;
}

export function resolveHostFilePath(filePath, projectLocation) {
  const raw = String(filePath ?? "");
  if (
    !projectLocation?.path ||
    raw.startsWith("/") ||
    raw.startsWith("\\\\") ||
    raw.startsWith("//") ||
    /^[a-zA-Z]:[/\\]/.test(raw)
  ) {
    return raw;
  }
  const cleanRel = raw.replace(/^(?:\.[\\/])+/, "");
  const base = String(projectLocation.path).replace(/[\\/]+$/, "");
  if (projectLocation.kind === "windows") {
    return `${base}\\${cleanRel.replace(/\//g, "\\")}`;
  }
  return `${base}/${cleanRel.replace(/\\/g, "/")}`;
}

export function toFileUrl(hostPath) {
  const normalized = String(hostPath ?? "").replace(/\\/g, "/");
  const prefix = normalized.startsWith("/") ? "file://" : "file:///";
  const encoded = normalized
    .split("/")
    .map((segment, index) =>
      index === 0 && /^[a-zA-Z]:$/.test(segment) ? segment : encodeURIComponent(segment),
    )
    .join("/");
  return prefix + encoded;
}

function displayBrowserPdf(preview, blob, host) {
  if (preview.closed) return;
  const urlApi = host.URL;
  const url = urlApi.createObjectURL(blob);
  let timer = undefined;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (timer !== undefined) host.clearInterval(timer);
    host.removeEventListener?.("pagehide", release);
    urlApi.revokeObjectURL(url);
  };
  try {
    preview.location.replace(url);
    timer = host.setInterval(() => {
      if (preview.closed) release();
    }, 1000);
    host.addEventListener?.("pagehide", release, { once: true });
  } catch (error) {
    release();
    throw error;
  }
}

export function openPdfPreview(file, projectLocation, env) {
  const absolutePath = typeof file === "string" ? file : file.path;
  if (isClientDraftAsset(absolutePath)) {
    const desktop = Boolean(env.hasDesktopHost?.());
    const preview = desktop ? undefined : env.window.open("about:blank", "_blank");
    if (!desktop && !preview) return;
    if (preview) preview.opener = null;
    const reference =
      typeof file === "string"
        ? { path: file, name: attachmentFileName(file), mimeType: "application/pdf" }
        : file;
    return Promise.resolve(env.readDraftAsset(reference))
      .then(async ({ blob }) => {
        if (desktop) {
          await env.bridge.browserPreviewClientPdf({
            data: new Uint8Array(await blob.arrayBuffer()),
          });
        } else if (preview) {
          displayBrowserPdf(preview, blob, env.window);
        }
      })
      .catch((error) => {
        preview?.close?.();
        (env.console ?? console).error("[poracode] client PDF preview failed", error);
      });
  }
  const hostPath = resolveHostFilePath(absolutePath, projectLocation);
  return Promise.resolve(
    env.bridge.browserCreateTab({ url: toFileUrl(hostPath), activate: true, reveal: true }),
  ).catch(() => {});
}
