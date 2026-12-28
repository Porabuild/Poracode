// @vitest-environment jsdom
import "@/renderer/testUtils/clientDraftDatabase";
import { draftContentSchema } from "@/renderer/state/composerDrafts/checkpointSchema";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readClientDraftAsset,
  isClientDraftAsset,
  stageClientDraftAsset,
  settleClientDraftAssetSaves,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
import { importClientDraftFiles } from "@/renderer/utils/browserFilePicker";
import { storableAttachment, storableAttachments, useAttachments } from "./useAttachments";

const toastDanger = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock("@heroui/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@heroui/react")>()),
  toast: { danger: toastDanger },
}));

const bridge = vi.hoisted(() => ({
  saveClipboardImage: vi.fn<() => Promise<string>>(),
  readClientDraftFile: undefined as undefined | ((input: { url: string }) => Promise<Uint8Array>),
}));
const electronHost = vi.hoisted(() => ({
  token: null as string | null,
}));
vi.mock("@/renderer/bridge", () => ({ isRemoteSession: () => false, readBridge: () => bridge }));
vi.mock("@/renderer/clientRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/clientRuntime")>()),
  readElectronHostBridge: () =>
    electronHost.token !== null
      ? ({ getClientDraftImportToken: async () => electronHost.token! } as never)
      : null,
}));

function pendingFile(name = "clipboard.png", type = "image/png") {
  const bytes = new Uint8Array([1, 2, 3]);
  const file = new File([bytes], name, { type });
  let finish!: (data: ArrayBuffer) => void;
  const read = vi.spyOn(file, "arrayBuffer").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  return { file, read, finish: () => finish(bytes.buffer), bytes };
}

describe("client-owned composer attachments", () => {
  const createObjectURL = vi.fn<(source: Blob) => string>(() => "blob:app/pasted-1");
  const revokeObjectURL = vi.fn<(url: string) => void>();
  beforeEach(() => {
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
    bridge.saveClipboardImage.mockClear();
    bridge.readClientDraftFile = undefined;
    electronHost.token = null;
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  });
  afterEach(() => {
    Reflect.deleteProperty(URL, "createObjectURL");
    Reflect.deleteProperty(URL, "revokeObjectURL");
  });

  it("exposes selected file references before React commits the update", () => {
    const { result } = renderHook(() => useAttachments());
    const read = result.current.getAttachments;
    const segments = result.current.toSegments;
    act(() => {
      result.current.addFiles(["C:\\first.txt"]);
      result.current.addFiles(["C:\\second.txt"]);
      expect(read().map((a) => a.path)).toEqual(["C:\\first.txt", "C:\\second.txt"]);
      expect(segments()).toEqual([
        { kind: "attachment", path: "C:\\first.txt", mimeType: "text/plain" },
        { kind: "attachment", path: "C:\\second.txt", mimeType: "text/plain" },
      ]);
    });
    expect(result.current.attachments).toHaveLength(2);
  });

  it("keeps a stable draft reference while waiting for the device write", async () => {
    const pending = pendingFile();
    const { result } = renderHook(() => useAttachments());
    let paste!: Promise<void>;
    act(() => {
      paste = result.current.addClipboardImage(pending.file);
    });
    await waitFor(() => expect(pending.read).toHaveBeenCalledOnce());
    const path = result.current.getDraftAttachments()[0]!.path;
    expect(isClientDraftAsset(path)).toBe(true);
    expect(result.current.getAttachments()).toEqual([]);
    const ready = vi.fn<() => void>();
    const waiting = paste.then(ready);
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    await act(async () => {
      pending.finish();
      await paste;
      await waiting;
    });
    expect(ready).toHaveBeenCalledOnce();
    expect(result.current.getAttachments()[0]?.path).toBe(path);
  });

  it("stores exact pasted bytes on the client regardless of the selected host", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const file = new File([bytes], "clipboard.png", { type: "image/png" });
    const { result } = renderHook(() =>
      useAttachments({ source: { remoteServerId: "target-host" } }),
    );
    await act(async () => {
      await result.current.addClipboardImage(file);
    });
    const path = result.current.attachments[0]!.path;
    const saved = await readClientDraftAsset(path);
    expect(new Uint8Array(await saved.blob.arrayBuffer())).toEqual(bytes);
    expect(saved.mimeType).toBe("image/png");
    expect(result.current.toSegments()).toEqual([
      { kind: "attachment", path, mimeType: "image/png" },
    ]);
    expect(bridge.saveClipboardImage).not.toHaveBeenCalled();
  });

  it("keeps a canvas prompt on its image through a saved draft and a failed send", async () => {
    const file = new File([new Uint8Array([1])], "page-edited.png", { type: "image/png" });
    const area = { prompt: "Make this bigger", sourceUrl: "https://shop.test/cart" };
    const { result } = renderHook(() => useAttachments());
    await act(async () => {
      await result.current.addClipboardImage(file, area);
    });
    const { path } = result.current.attachments[0]!;
    const saved = draftContentSchema.parse(
      JSON.parse(
        JSON.stringify({ segments: [], attachments: result.current.getDraftAttachments() }),
      ),
    );
    act(() => result.current.clearAll());
    act(() => result.current.restore(saved.attachments));
    expect(result.current.attachments[0]).toMatchObject({ path, ...area });
    expect(result.current.toSegments([{ kind: "text", content: "Hi" }])).toEqual([
      { kind: "text", content: "Hi" },
      { kind: "attachment", path, mimeType: "image/png" },
      {
        kind: "text",
        content:
          "\n\nCanvas area 1 of 1 (the last attached image), from https://shop.test/cart:\nMake this bigger\n",
      },
    ]);
    act(() => result.current.removeAttachment(result.current.attachments[0]!.id));
    expect(result.current.toSegments()).toEqual([]);
  });

  it("opens a draft saved before images could carry a prompt", () => {
    const attachments = [{ id: "a", path: "/tmp/a.png", name: "a.png", isImage: true }];
    expect(draftContentSchema.parse({ segments: [], attachments })).toEqual({
      segments: [],
      attachments,
    });
  });

  it.each(["remove", "clear", "restore"] as const)(
    "removes pending attachments and ignores their late import after %s",
    async (action) => {
      const pending = pendingFile();
      const { result } = renderHook(() => useAttachments());
      let paste!: Promise<void>;
      act(() => {
        paste = result.current.addClipboardImage(pending.file);
      });
      await waitFor(() => expect(pending.read).toHaveBeenCalledOnce());
      expect(result.current.hasPendingUploads()).toBe(true);
      act(() => {
        if (action === "remove") result.current.removeAttachment(result.current.attachments[0]!.id);
        else if (action === "clear") result.current.clearAll();
        else result.current.restore([]);
      });
      expect(result.current.hasPendingUploads()).toBe(false);
      expect(result.current.attachments).toEqual([]);
      await act(async () => {
        pending.finish();
        await paste;
      });
      expect(result.current.attachments).toEqual([]);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
    },
  );

  it("releases the preview and ignores late imports when the composer unmounts", async () => {
    const pending = pendingFile();
    const onDraftChange = vi.fn<() => void>();
    const { result, unmount } = renderHook(() => useAttachments({ onDraftChange }));
    let paste!: Promise<void>;
    act(() => {
      paste = result.current.addClipboardImage(pending.file);
    });
    await waitFor(() => expect(pending.read).toHaveBeenCalledOnce());
    unmount();
    onDraftChange.mockClear();
    await act(async () => {
      pending.finish();
      await paste;
    });
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it("owns the pasted preview until removal", async () => {
    const file = new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" });
    const { result } = renderHook(() => useAttachments());
    await act(async () => {
      await result.current.addClipboardImage(file);
    });
    const attachment = result.current.attachments[0]!;
    expect(attachment.previewUrl).toBe("blob:app/pasted-1");
    expect(createObjectURL).toHaveBeenCalledWith(file);
    act(() => result.current.removeAttachment(attachment.id));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
    expect(result.current.attachments).toEqual([]);
  });

  it("swaps restored attachment sets while keeping unrelated files", async () => {
    const { result } = renderHook(() => useAttachments());
    await act(async () => {
      await result.current.addClipboardImage(
        new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" }),
      );
    });
    act(() => result.current.addFiles(["/tmp/notes.txt"]));
    const [pasted, kept] = result.current.attachments;
    const incoming = { id: "draft-b", path: "/tmp/b.png", name: "b.png", isImage: true };
    act(() => result.current.swap([pasted!], [incoming]));
    expect(result.current.attachments).toEqual([kept, incoming]);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
    act(() => result.current.swap([incoming], [pasted!]));
    expect(result.current.getDraftAttachments()).toEqual([kept, storableAttachment(pasted!)]);
  });

  it("releases every pasted preview on clearAll", async () => {
    const { result } = renderHook(() => useAttachments());
    await act(async () => {
      await result.current.addClipboardImage(
        new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" }),
      );
    });
    act(() => result.current.clearAll());
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
    expect(result.current.attachments).toEqual([]);
  });

  it("restores a fresh object URL from saved client bytes", async () => {
    const { result } = renderHook(() => useAttachments());
    await act(async () => {
      await result.current.addClipboardImage(
        new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" }),
      );
    });
    const attachment = result.current.attachments[0]!;
    const saved = storableAttachment(attachment);
    expect(saved).not.toHaveProperty("previewUrl");
    expect(isClientDraftAsset(saved.path)).toBe(true);
    act(() => result.current.restore([attachment]));
    expect(result.current.attachments[0]?.previewUrl).toBeUndefined();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(2));
    expect(result.current.attachments[0]?.path).toBe(saved.path);
  });

  it("does not reattach an import that finishes after clearAll", async () => {
    const pending = pendingFile();
    const { result } = renderHook(() => useAttachments());
    let paste!: Promise<void>;
    act(() => {
      paste = result.current.addClipboardImage(pending.file);
    });
    await waitFor(() => expect(pending.read).toHaveBeenCalledOnce());
    act(() => result.current.clearAll());
    await act(async () => {
      pending.finish();
      await paste;
    });
    expect(result.current.attachments).toEqual([]);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
  });

  it("paints immediately and checkpoints the reserved path while byte import is pending", async () => {
    const pending = pendingFile();
    const { result } = renderHook(() => useAttachments());
    let paste!: Promise<void>;
    act(() => {
      paste = result.current.addClipboardImage(pending.file);
    });
    expect(result.current.attachments[0]?.previewUrl).toBe("blob:app/pasted-1");
    expect(result.current.hasPendingUploads()).toBe(true);
    expect(result.current.isUploading).toBe(true);
    expect(result.current.toSegments()).toEqual([]);
    const [saved] = storableAttachments(result.current.attachments);
    expect(isClientDraftAsset(saved!.path)).toBe(true);
    expect(saved).not.toHaveProperty("previewUrl");
    await waitFor(() => expect(pending.read).toHaveBeenCalledOnce());
    await act(async () => {
      pending.finish();
      await paste;
    });
    expect(result.current.hasPendingUploads()).toBe(false);
    expect(result.current.toSegments()[0]).toMatchObject({ kind: "attachment", path: saved!.path });
  });

  it("retains a failed device write and its preview for retry or explicit removal", async () => {
    const file = new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" });
    vi.spyOn(file, "arrayBuffer").mockRejectedValueOnce(new Error("device write refused"));
    const { result } = renderHook(() => useAttachments());
    await act(async () => {
      await expect(result.current.addClipboardImage(file)).rejects.toThrow(
        "Couldn't save this draft",
      );
    });
    expect(result.current.attachments).toHaveLength(1);
    expect(result.current.attachments[0]?.previewUrl).toBe("blob:app/pasted-1");
    expect(result.current.hasPendingUploads()).toBe(false);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    act(() => result.current.removeAttachment(result.current.attachments[0]!.id));
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it("releases outstanding previews on unmount", async () => {
    const { result, unmount } = renderHook(() => useAttachments());
    await act(async () => {
      await result.current.addClipboardImage(
        new File([new Uint8Array([1])], "clipboard.png", { type: "image/png" }),
      );
    });
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:app/pasted-1");
  });

  it("replaces the temporary native preview with the imported image bytes", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const read = vi.fn<(input: { url: string }) => Promise<Uint8Array>>().mockResolvedValue(bytes);
    bridge.readClientDraftFile = read;
    const create = vi.fn<(blob: Blob) => string>(() => "blob:native-import");
    const revoke = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const { result, unmount } = renderHook(() => useAttachments());
    act(() => result.current.addFiles(["/tmp/picked.png"]));
    await waitFor(() => expect(result.current.isUploading).toBe(false));
    expect(isClientDraftAsset(result.current.attachments[0]!.path)).toBe(true);
    expect(result.current.attachments[0]?.previewUrl).toBe("blob:native-import");
    expect(new Uint8Array(await create.mock.calls[0]![0].arrayBuffer())).toEqual(bytes);
    expect(read).toHaveBeenCalledWith({ url: "poracode-local://local/tmp/picked.png" });
    unmount();
    expect(revoke).toHaveBeenCalledWith("blob:native-import");
    bridge.readClientDraftFile = undefined;
  });

  it("does not allocate an image preview URL for an imported non-image file", async () => {
    bridge.readClientDraftFile = vi
      .fn<() => Promise<Uint8Array>>()
      .mockResolvedValue(new Uint8Array([1]));
    const create = vi.fn<(blob: Blob) => string>(() => "blob:unused");
    Object.assign(URL, {
      createObjectURL: create,
      revokeObjectURL: vi.fn<(url: string) => void>(),
    });
    const { result, unmount } = renderHook(() => useAttachments());
    act(() => result.current.addFiles(["/tmp/notes.txt"]));
    await waitFor(() => expect(result.current.isUploading).toBe(false));
    expect(create).not.toHaveBeenCalled();
    expect(result.current.getDraftAttachments()).toHaveLength(1);
    unmount();
    bridge.readClientDraftFile = undefined;
  });

  describe("Electron streaming native draft import", () => {
    beforeEach(() => {
      electronHost.token = "test-draft-token";
      toastDanger.mockClear();
    });

    afterEach(() => {
      electronHost.token = null;
      vi.restoreAllMocks();
    });

    it("streams local files over poracode-local without invoking single-message IPC", async () => {
      const readIpc = vi.fn<() => Promise<Uint8Array>>();
      bridge.readClientDraftFile = readIpc;
      const bytes = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(bytes, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
      );
      const { result } = renderHook(() => useAttachments());

      act(() => result.current.addFiles(["C:\\Users\\me\\Downloads\\BloodHeroUI.mp4"]));
      await waitFor(() => expect(result.current.isUploading).toBe(false));

      expect(readIpc).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledWith(
        "poracode-local://local/C:/Users/me/Downloads/BloodHeroUI.mp4?draftImport=test-draft-token",
      );
      const path = result.current.attachments[0]!.path;
      expect(isClientDraftAsset(path)).toBe(true);
      const stored = await readClientDraftAsset(path);
      expect(stored.mimeType).toBe("video/mp4");
      expect(new Uint8Array(await stored.blob.arrayBuffer())).toEqual(bytes);
    });

    it("removes the chip and shows the 2 GB toast when the local stream returns 413", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("Client draft attachment exceeds the upload size limit.", { status: 413 }),
      );
      const { result } = renderHook(() => useAttachments());

      act(() => result.current.addFiles(["C:\\Users\\me\\Downloads\\Huge.mp4"]));
      await waitFor(() => expect(result.current.attachments).toHaveLength(0));

      expect(result.current.isUploading).toBe(false);
      expect(toastDanger).toHaveBeenCalledOnce();
      expect(toastDanger.mock.calls[0]![0]).toContain("larger than 2 GB");
    });

    it("suppresses toast and draft callbacks when a pending chip is removed before 413 settles", async () => {
      let resolveFetch!: (response: Response) => void;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFetch = resolve)));
      const onDraftChange = vi.fn<() => void>();
      const { result } = renderHook(() => useAttachments({ onDraftChange }));

      act(() => result.current.addFiles(["C:\\Users\\me\\Downloads\\Huge.mp4"]));
      const id = result.current.attachments[0]!.id;
      const path = result.current.attachments[0]!.path;
      act(() => result.current.removeAttachment(id));
      onDraftChange.mockClear();

      await waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce());
      await act(async () => {
        resolveFetch(new Response("too large", { status: 413 }));
        await settleClientDraftAssetSaves([path]);
      });

      expect(toastDanger).not.toHaveBeenCalled();
      expect(onDraftChange).not.toHaveBeenCalled();
    });

    it("keeps the chip and source path for Send retry on non-413 stream failure", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("Failed to open file.", { status: 500 }),
      );
      const { result } = renderHook(() => useAttachments());

      act(() => result.current.addFiles(["C:\\Users\\me\\Downloads\\Retry.mp4"]));
      await waitFor(() => expect(result.current.isUploading).toBe(false));

      expect(result.current.attachments).toHaveLength(1);
      expect(isClientDraftAsset(result.current.attachments[0]!.path)).toBe(true);
      expect(result.current.attachments[0]?.source?.path).toBe(
        "C:\\Users\\me\\Downloads\\Retry.mp4",
      );
      expect(toastDanger).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalled();
    });
  });

  describe("remote pick and drop import", () => {
    beforeEach(() => toastDanger.mockClear());

    it("shows the chip as uploading until the device write finishes", async () => {
      const pending = pendingFile("clip.mp4", "video/mp4");
      const video = pending.file;
      const { result } = renderHook(() => useAttachments());

      // The import resolves with reserved paths before the bytes are saved.
      const paths = await importClientDraftFiles([video]);
      act(() => result.current.addFiles(paths));

      expect(result.current.attachments).toHaveLength(1);
      expect(result.current.attachments[0]).toMatchObject({ name: "clip.mp4", uploading: true });
      expect(result.current.isUploading).toBe(true);
      expect(result.current.hasPendingUploads()).toBe(true);
      expect(result.current.toSegments()).toEqual([]);
      expect(result.current.getAttachments()).toEqual([]);

      await waitFor(() => expect(pending.read).toHaveBeenCalledOnce());
      await act(async () => {
        pending.finish();
        await settleClientDraftAssetSaves(paths);
      });
      await waitFor(() => expect(result.current.isUploading).toBe(false));
      expect(result.current.attachments[0]).not.toHaveProperty("uploading");
      expect(result.current.toSegments()[0]).toMatchObject({ kind: "attachment", path: paths[0] });
    });

    it("keeps the chip with its reserved path when the device write fails", async () => {
      const video = new File([new Uint8Array([1])], "clip.mp4", { type: "video/mp4" });
      vi.spyOn(video, "arrayBuffer").mockRejectedValueOnce(new Error("quota exceeded"));
      const { result } = renderHook(() => useAttachments());
      const paths = await importClientDraftFiles([video]);
      act(() => result.current.addFiles(paths));
      expect(result.current.isUploading).toBe(true);

      await waitFor(() => expect(result.current.isUploading).toBe(false));
      expect(result.current.attachments).toHaveLength(1);
      expect(result.current.attachments[0]?.path).toBe(paths[0]);
      expect(toastDanger).toHaveBeenCalledOnce();
      expect(toastDanger.mock.calls[0]![0]).toContain("Couldn't save this draft");
    });

    it("removes the chip when the file is over the attachment limit", async () => {
      const huge = new File([new Uint8Array([1])], "huge.mp4", { type: "video/mp4" });
      Object.defineProperty(huge, "size", { value: 3 * 1024 ** 3 });
      const { path } = stageClientDraftAsset(huge, huge.name);
      const { result } = renderHook(() => useAttachments());
      act(() => result.current.addFiles([path]));
      expect(result.current.isUploading).toBe(true);

      await waitFor(() => expect(result.current.attachments).toHaveLength(0));
      expect(result.current.isUploading).toBe(false);
      expect(toastDanger).toHaveBeenCalledOnce();
      expect(toastDanger.mock.calls[0]![0]).toContain("larger than 2 GB");
    });

    it("ignores a late save after the composer was cleared", async () => {
      const pending = pendingFile("clip.mp4", "video/mp4");
      const video = pending.file;
      const { result } = renderHook(() => useAttachments());
      const paths = await importClientDraftFiles([video]);
      act(() => result.current.addFiles(paths));
      act(() => result.current.clearAll());
      await waitFor(() => expect(pending.read).toHaveBeenCalledOnce());
      await act(async () => {
        pending.finish();
        await settleClientDraftAssetSaves(paths);
      });
      expect(result.current.attachments).toEqual([]);
    });

    it("does not mark an already saved reference as uploading", async () => {
      const file = new File([new Uint8Array([1])], "note.txt", { type: "text/plain" });
      const [path] = await importClientDraftFiles([file]);
      await settleClientDraftAssetSaves([path!]);
      const { result } = renderHook(() => useAttachments());
      act(() => result.current.addFiles([path!]));
      expect(result.current.isUploading).toBe(false);
    });

    it("re-attaches uploading state when restoring a draft whose save is still in flight", async () => {
      const pending = pendingFile("clip.mp4", "video/mp4");
      const { result } = renderHook(() => useAttachments());
      const paths = await importClientDraftFiles([pending.file]);
      act(() => result.current.addFiles(paths));
      const stored = storableAttachments(result.current.attachments);
      expect(stored[0]).not.toHaveProperty("uploading");

      act(() => result.current.restore(stored));
      expect(result.current.isUploading).toBe(true);
      expect(result.current.hasPendingUploads()).toBe(true);

      await waitFor(() => expect(pending.read).toHaveBeenCalledOnce());
      await act(async () => {
        pending.finish();
        await settleClientDraftAssetSaves(paths);
      });
      await waitFor(() => expect(result.current.isUploading).toBe(false));
      expect(result.current.hasPendingUploads()).toBe(false);
    });

    it("suppresses error toasts and late draft callbacks after a pending chip is removed", async () => {
      let rejectRead!: (error: Error) => void;
      const failing = new File([new Uint8Array([1])], "bad.mp4", { type: "video/mp4" });
      const readSpy = vi
        .spyOn(failing, "arrayBuffer")
        .mockImplementationOnce(() => new Promise((_, reject) => (rejectRead = reject)));
      const onDraftChange = vi.fn<() => void>();
      const { result } = renderHook(() => useAttachments({ onDraftChange }));
      const paths = await importClientDraftFiles([failing]);
      act(() => result.current.addFiles(paths));
      const id = result.current.attachments[0]!.id;
      act(() => result.current.removeAttachment(id));
      onDraftChange.mockClear();

      await waitFor(() => expect(readSpy).toHaveBeenCalledOnce());
      await act(async () => {
        rejectRead(new Error("quota exceeded"));
        await settleClientDraftAssetSaves(paths);
      });
      expect(toastDanger).not.toHaveBeenCalled();
      expect(onDraftChange).not.toHaveBeenCalled();
    });
  });
});
