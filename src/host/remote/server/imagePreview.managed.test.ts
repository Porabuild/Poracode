import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executeNativeManagedHostTestOperation,
  useNativeManagedHostFixture as createNativeManagedHostFixture,
} from "@/host/managedHost.testFixtures";
import {
  getCachedImagePreview,
  resetImagePreviews,
  scheduleImagePreview,
  setImagePreviewGenerator,
  setImagePreviewStoreDir,
} from "./imagePreview";

const state = vi.hoisted(() => ({ root: "" }));

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("@/host/managedHost.testFixtures");
  const writer = {
    executeOp: <T>(op: string, params: Record<string, unknown>) =>
      fixture.executeNativeManagedHostTestOperation<T>(state.root, op, params),
  };
  return {
    ...actual,
    getAsyncDatabaseWrites: () => (state.root ? writer : null),
  };
});

const managedHost = createNativeManagedHostFixture();
const flush = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
const PREVIEW = "data:image/jpeg;base64,AAA";

describe("managed image preview persistence", () => {
  afterEach(async () => {
    state.root = "";
    resetImagePreviews();
    await setImagePreviewStoreDir(null);
  });

  it("writes and reloads previews through the owning hostd profile", async () => {
    const { root, paths } = managedHost();
    state.root = root;
    const dir = join(root, "cache", "image-previews-v1");
    setImagePreviewGenerator(() => PREVIEW);
    await setImagePreviewStoreDir(dir);

    expect(
      scheduleImagePreview("managed-thread\0item\0[]", 3, () => ({
        data: Buffer.from([1, 2, 3]),
        mime: "image/png",
      })),
    ).toBe(true);
    await flush();

    const stored = await executeNativeManagedHostTestOperation<{
      entries: { key: string; preview: string }[];
    }>(root, "host.imagePreview.list", { dir });
    expect(stored.entries).toEqual([{ key: "managed-thread\0item\0[]", preview: PREVIEW }]);
    expect(paths.baseDir).toBe(root);

    resetImagePreviews();
    expect(getCachedImagePreview("managed-thread\0item\0[]")).toBeUndefined();
    setImagePreviewGenerator(() => "data:image/jpeg;base64,BBB");
    await setImagePreviewStoreDir(dir);
    expect(getCachedImagePreview("managed-thread\0item\0[]")).toBe(PREVIEW);
  });
});
