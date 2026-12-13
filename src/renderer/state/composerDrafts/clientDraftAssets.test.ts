import "@/renderer/testUtils/clientDraftDatabase";
import { Blob as NodeBlob } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { transact, writeDeadlineMs } from "./clientDraftDb";
import {
  pendingClientDraftAssetSave,
  readClientDraftAsset,
  settleClientDraftAssetSaves,
  stageClientDraftAsset,
} from "./clientDraftDatabase";
import { importClientDraftFiles } from "@/renderer/utils/browserFilePicker";

vi.mock("@/shared/attachmentUpload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/attachmentUpload")>();
  return {
    ...actual,
    SINGLE_REQUEST_ATTACHMENT_BYTES: 8,
    MAX_CHUNKED_ATTACHMENT_BYTES: 32,
  };
});

async function stored(path: string): Promise<{ data?: unknown; blob?: unknown }> {
  return transact(["assets"], "readonly", (tx, done) => {
    const request = tx.objectStore("assets").get(path);
    request.onsuccess = () => done(request.result as { data?: unknown; blob?: unknown });
  });
}

describe("client draft attachment records", () => {
  it("keeps the byte record at or below the single-request limit", async () => {
    const bytes = new Uint8Array(8).fill(7);
    const staged = stageClientDraftAsset(new Blob([bytes], { type: "text/plain" }), "note.txt");
    await staged.saved;
    const record = await stored(staged.path);
    expect(ArrayBuffer.isView(record.data)).toBe(true);
    expect((record.data as Uint8Array).byteLength).toBe(8);
    expect(record.blob).toBeUndefined();
    expect(
      new Uint8Array(await (await readClientDraftAsset(staged.path)).blob.arrayBuffer()),
    ).toEqual(bytes);
  });

  it("stores a larger file as a blob and reads it back", async () => {
    const bytes = new Uint8Array(9).fill(4);
    // happy-dom's Blob does not round-trip through IndexedDB; Node's Blob does.
    const staged = stageClientDraftAsset(
      new NodeBlob([bytes], { type: "video/mp4" }) as unknown as Blob,
      "clip.mp4",
    );
    await staged.saved;
    const record = await stored(staged.path);
    expect(record.blob).toMatchObject({ size: 9, type: "video/mp4" });
    expect(typeof (record.blob as Blob).arrayBuffer).toBe("function");
    expect(record.data).toBeUndefined();
    const restored = await readClientDraftAsset(staged.path);
    expect(restored.mimeType).toBe("video/mp4");
    expect(new Uint8Array(await restored.blob.arrayBuffer())).toEqual(bytes);
  });

  it("throws attachment_too_large and import leaves that error unwrapped", async () => {
    const tooBig = new File([new Uint8Array(33)], "huge.mp4", { type: "video/mp4" });
    await expect(stageClientDraftAsset(tooBig, tooBig.name).saved).rejects.toMatchObject({
      code: "attachment_too_large",
    });
    await expect(importClientDraftFiles([tooBig])).rejects.toMatchObject({
      code: "attachment_too_large",
    });
    await expect(importClientDraftFiles([tooBig])).rejects.not.toThrow(/Couldn't save this draft/);
  });

  it("returns reserved paths before the device write finishes", async () => {
    const file = new File([new Uint8Array(4)], "clip.mp4", { type: "video/mp4" });
    let finish!: (data: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockImplementationOnce(
      () => new Promise<ArrayBuffer>((resolve) => (finish = resolve)),
    );
    const [path] = await importClientDraftFiles([file]);
    const saving = pendingClientDraftAssetSave(path!);
    expect(saving).toBeDefined();
    let settled = false;
    void saving!.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    finish(new ArrayBuffer(4));
    await settleClientDraftAssetSaves([path!]);
    expect(settled).toBe(true);
    expect(pendingClientDraftAssetSave(path!)).toBeUndefined();
  });

  it("rejects an oversized import before staging any file", async () => {
    const ok = new File([new Uint8Array(4)], "ok.txt");
    const tooBig = new File([new Uint8Array(33)], "huge.mp4");
    const stage = vi.spyOn(await import("./clientDraftDatabase"), "stageClientDraftAsset");
    await expect(importClientDraftFiles([ok, tooBig])).rejects.toMatchObject({
      code: "attachment_too_large",
    });
    expect(stage).not.toHaveBeenCalled();
    stage.mockRestore();
  });

  it("settles saves without throwing when one fails", async () => {
    const bad = new File([new Uint8Array(4)], "bad.bin");
    vi.spyOn(bad, "arrayBuffer").mockRejectedValueOnce(new Error("disk full"));
    const { path } = stageClientDraftAsset(bad, bad.name);
    await expect(settleClientDraftAssetSaves([path, "not-staged"])).resolves.toBeUndefined();
  });

  it("gives the asset write a size-scaled deadline instead of the fixed 10 s", async () => {
    expect(writeDeadlineMs(0)).toBe(10_000);
    expect(writeDeadlineMs(32)).toBeGreaterThan(10_000);
    expect(writeDeadlineMs(512 * 1024 ** 2)).toBeGreaterThan(writeDeadlineMs(64 * 1024 ** 2));
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === "number") delays.push(delay);
      return real(handler as () => void, delay, ...args);
    }) as typeof setTimeout);
    try {
      const staged = stageClientDraftAsset(
        new NodeBlob([new Uint8Array(30)], { type: "video/mp4" }) as unknown as Blob,
        "clip.mp4",
      );
      await staged.saved;
    } finally {
      spy.mockRestore();
    }
    expect(delays).toContain(writeDeadlineMs(30));
  });

  it("reads small stored bytes back without changing them", async () => {
    const bytes = Uint8Array.from([9, 8, 7, 6]);
    const staged = stageClientDraftAsset(new Blob([bytes], { type: "image/png" }), "a.png");
    await staged.saved;
    const restored = await readClientDraftAsset(staged.path);
    expect(restored.blob.type).toBe("image/png");
    expect(new Uint8Array(await restored.blob.arrayBuffer())).toEqual(bytes);
  });
});
