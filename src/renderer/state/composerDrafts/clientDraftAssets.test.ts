import "@/renderer/testUtils/clientDraftDatabase";
import { Blob as NodeBlob } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { transact } from "./clientDraftDb";
import { readClientDraftAsset, stageClientDraftAsset } from "./clientDraftDatabase";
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
});
