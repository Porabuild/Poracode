export interface BrowserFilePickerOptions {
  readonly attachmentThreadId: string;
  readonly filters?: readonly { readonly extensions: readonly string[] }[];
  readonly upload: (input: {
    readonly threadId: string;
    readonly fileName: string;
    readonly blob: Blob;
  }) => Promise<string>;
}

/** Delay after the window regains focus before a picker with no files counts as cancelled. */
export const PICKER_CANCEL_FALLBACK_MS = 1000;

async function pickBrowserFiles(filters?: BrowserFilePickerOptions["filters"]): Promise<File[]> {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.hidden = true;
  const extensions = filters?.flatMap((filter) => filter.extensions) ?? [];
  if (extensions.length > 0) {
    input.accept = extensions.map((extension) => `.${extension.replace(/^\./, "")}`).join(",");
  }

  const files = await new Promise<File[]>((resolve) => {
    let settled = false;
    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (selected: File[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(focusTimer);
      window.removeEventListener("focus", handleWindowFocus);
      input.remove();
      resolve(selected);
    };
    // Browsers without the input `cancel` event only signal a dismissed picker
    // by refocusing the window. Give a real selection time to deliver `change`
    // (its files are already populated by then) before treating it as cancel.
    function handleWindowFocus() {
      clearTimeout(focusTimer);
      focusTimer = setTimeout(() => {
        if ((input.files?.length ?? 0) === 0) finish([]);
      }, PICKER_CANCEL_FALLBACK_MS);
    }
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])), { once: true });
    input.addEventListener("cancel", () => finish([]), { once: true });
    window.addEventListener("focus", handleWindowFocus);
    document.body.append(input);
    input.click();
  });
  return files;
}

export async function pickAndUploadBrowserFiles(
  options: BrowserFilePickerOptions,
): Promise<string[] | null> {
  const files = await pickBrowserFiles(options.filters);
  if (files.length === 0) return null;

  return Promise.all(
    files.map(async (file) =>
      options.upload({
        threadId: options.attachmentThreadId,
        fileName: file.name,
        blob: file,
      }),
    ),
  );
}

/** A composer picker imports bytes on this client; host selection is unrelated. */
export async function pickClientDraftFiles(): Promise<string[] | null> {
  const files = await pickBrowserFiles();
  if (files.length === 0) return null;
  return importClientDraftFiles(files);
}

/**
 * Stages picked or dropped files in client draft storage and returns their
 * reserved asset references immediately. The device write continues in the
 * background: composers show each reference as uploading until
 * `pendingClientDraftAssetSave(path)` settles, so a large file never blocks the
 * UI. A file over the attachment limit rejects before anything is staged.
 */
export async function importClientDraftFiles(files: readonly File[]): Promise<string[]> {
  const [
    { stageClientDraftAsset },
    { clientDraftAttachmentTooLargeError },
    { MAX_CLIENT_DRAFT_ATTACHMENT_BYTES },
  ] = await Promise.all([
    import("@/renderer/state/composerDrafts/clientDraftDatabase"),
    import("@/renderer/state/composerDrafts/persistenceError"),
    import("@/shared/clientDraftAssets"),
  ]);
  const oversized = files.find((file) => file.size > MAX_CLIENT_DRAFT_ATTACHMENT_BYTES);
  if (oversized) throw clientDraftAttachmentTooLargeError(oversized.name);
  return files.map((file) => stageClientDraftAsset(file, file.name).path);
}
