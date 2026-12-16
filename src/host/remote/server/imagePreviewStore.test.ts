import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  databaseImagePreviewSchema,
  databaseImagePreviewSnapshotSchema,
} from "@/host/db/databaseReadWorkerProtocol.testFixtures";
import {
  getCachedImagePreview,
  imagePreviewKey,
  resetImagePreviews,
  scheduleImagePreview,
  setImagePreviewGenerator,
  setImagePreviewStoreDir,
} from "./imagePreview";

const native = vi.hoisted(() => ({
  entries: [] as { key: string; preview: string }[],
  calls: [] as { op: string; params: Record<string, unknown> }[],
  fail: false,
}));

vi.mock("@/host/db/nativeStorage", () => ({
  bindNativeStorage: () => ({
    request: async (op: string, params: Record<string, unknown>) => {
      native.calls.push({ op, params });
      if (native.fail) throw new Error("native host unavailable");
      if (op === "host.imagePreview.list") return { entries: [...native.entries] };
      if (op === "host.imagePreview.write") {
        const entry = { key: params.key as string, preview: params.preview as string };
        native.entries = native.entries.filter((item) => item.key !== entry.key);
        native.entries.push(entry);
        return { ok: true };
      }
      throw new Error(`unexpected operation: ${op}`);
    },
  }),
}));

const flush = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
const source = () => ({ data: Buffer.from([1, 2, 3]), mime: "image/png" });
const PREVIEW = "data:image/jpeg;base64,AAA";

describe("persisted image preview store", () => {
  beforeEach(async () => {
    resetImagePreviews();
    await setImagePreviewStoreDir(null);
    native.entries = [];
    native.calls = [];
    native.fail = false;
  });

  it("bounds worker preview events and snapshots before they enter the owning cache", () => {
    expect(databaseImagePreviewSchema.safeParse({ key: "k", preview: PREVIEW }).success).toBe(true);
    expect(
      databaseImagePreviewSchema.safeParse({ key: "é".repeat(2049), preview: PREVIEW }).success,
    ).toBe(false);
    expect(
      databaseImagePreviewSchema.safeParse({ key: "k", preview: `${PREVIEW}${"é".repeat(2049)}` })
        .success,
    ).toBe(false);
    expect(
      databaseImagePreviewSnapshotSchema.safeParse(
        Array.from({ length: 513 }, (_, i) => ({ key: `${i}`, preview: PREVIEW })),
      ).success,
    ).toBe(false);
    expect(
      databaseImagePreviewSnapshotSchema.safeParse(
        Array.from({ length: 512 }, (_, i) => ({
          key: `${i}${"x".repeat(3000)}`,
          preview: PREVIEW,
        })),
      ).success,
    ).toBe(false);
  });

  it("serves a generated preview after an in-memory reset without regenerating", async () => {
    const generator = vi.fn<() => string>(() => PREVIEW);
    setImagePreviewGenerator(generator);
    await setImagePreviewStoreDir("/managed/cache/image-previews-v1");
    const key = imagePreviewKey("thread-1", "item-1", ["images", 0]);
    expect(scheduleImagePreview(key, 3, source)).toBe(true);
    await flush();
    expect(getCachedImagePreview(key)).toBe(PREVIEW);
    await vi.waitFor(() => {
      expect(native.entries).toEqual([{ key, preview: PREVIEW }]);
    });

    resetImagePreviews();
    expect(getCachedImagePreview(key)).toBeUndefined();
    const nextGenerator = vi.fn<() => string>(() => "data:image/jpeg;base64,BBB");
    setImagePreviewGenerator(nextGenerator);
    await setImagePreviewStoreDir("/managed/cache/image-previews-v1");
    expect(getCachedImagePreview(key)).toBe(PREVIEW);
    expect(scheduleImagePreview(key, 3, source)).toBe(false);
    await flush();
    expect(nextGenerator).not.toHaveBeenCalled();
    expect(native.calls.map(({ op }) => op)).toEqual([
      "host.imagePreview.list",
      "host.imagePreview.write",
      "host.imagePreview.list",
    ]);
  });

  it("ignores invalid stored entries and preserves native oldest-first order", async () => {
    native.entries = [
      { key: "old", preview: PREVIEW },
      { key: "invalid-url", preview: "https://example.test/x.png" },
      { key: "", preview: PREVIEW },
      { key: "new", preview: "data:image/png;base64,BBB" },
    ];
    await setImagePreviewStoreDir("/managed/cache/image-previews-v1");
    expect(getCachedImagePreview("old")).toBe(PREVIEW);
    expect(getCachedImagePreview("new")).toBe("data:image/png;base64,BBB");
    expect(getCachedImagePreview("invalid-url")).toBeUndefined();
    expect(getCachedImagePreview("")).toBeUndefined();
  });

  it("delegates persistence and retention to native storage", async () => {
    setImagePreviewGenerator(() => PREVIEW);
    await setImagePreviewStoreDir("/managed/cache/image-previews-v1");
    expect(scheduleImagePreview("new", 3, source)).toBe(true);
    await flush();
    await vi.waitFor(() => {
      expect(native.calls.some(({ op }) => op === "host.imagePreview.write")).toBe(true);
    });
    const write = native.calls.find(({ op }) => op === "host.imagePreview.write");
    expect(write?.params).toEqual({
      dir: "/managed/cache/image-previews-v1",
      key: "new",
      preview: PREVIEW,
    });
  });

  it("keeps preview generation working when native storage is unavailable", async () => {
    native.fail = true;
    setImagePreviewGenerator(() => PREVIEW);
    await setImagePreviewStoreDir("/managed/cache/image-previews-v1");
    expect(scheduleImagePreview("local-only", 3, source)).toBe(true);
    await flush();
    expect(getCachedImagePreview("local-only")).toBe(PREVIEW);
  });

  it("does not persist or preload without a store directory", async () => {
    setImagePreviewGenerator(() => PREVIEW);
    expect(
      scheduleImagePreview(imagePreviewKey("thread-1", "item-1", ["images", 0]), 3, source),
    ).toBe(true);
    await flush();
    expect(getCachedImagePreview(imagePreviewKey("thread-1", "item-1", ["images", 0]))).toBe(
      PREVIEW,
    );
    expect(native.calls).toEqual([]);
  });
});
