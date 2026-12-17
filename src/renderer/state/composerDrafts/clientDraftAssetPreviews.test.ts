import "@/renderer/testUtils/clientDraftDatabase";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_DRAFT_PREVIEW_GRACE_MS,
  MAX_CLIENT_DRAFT_PREVIEWS,
  reclaimClientDraftAssets,
  resolveClientDraftAssetPreview,
  revokeClientDraftAssetPreview,
  stageClientDraftAsset,
  useClientDraftAssetPreviewUrl,
  warmClientDraftAssetPreviews,
} from "./clientDraftDatabase";

describe("client draft asset previews", () => {
  let nextUrl = 0;
  let createObjectURL: ReturnType<typeof vi.fn<(source: Blob) => string>>;
  let revokeObjectURL: ReturnType<typeof vi.fn<(url: string) => void>>;
  let prevCreate: PropertyDescriptor | undefined;
  let prevRevoke: PropertyDescriptor | undefined;

  beforeEach(() => {
    nextUrl = 0;
    prevCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    prevRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    createObjectURL = vi.fn<(source: Blob) => string>(() => `blob:draft-preview-${++nextUrl}`);
    revokeObjectURL = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (prevCreate) Object.defineProperty(URL, "createObjectURL", prevCreate);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (prevRevoke) Object.defineProperty(URL, "revokeObjectURL", prevRevoke);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
  });

  it("warms once and resolves synchronously on initial hook mount", async () => {
    const staged = stageClientDraftAsset(
      new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      "Image 1.png",
    );
    await staged.saved;

    await warmClientDraftAssetPreviews([staged.path, staged.path]);
    expect(resolveClientDraftAssetPreview(staged.path)).toBe("blob:draft-preview-1");
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    const { result } = renderHook(() => useClientDraftAssetPreviewUrl(staged.path));
    expect(result.current).toBe("blob:draft-preview-1");
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("loads an unwarmed persisted asset asynchronously and notifies subscribers", async () => {
    const staged = stageClientDraftAsset(
      new Blob([new Uint8Array([4, 5])], { type: "image/png" }),
      "shot.png",
    );
    await staged.saved;

    expect(resolveClientDraftAssetPreview(staged.path)).toBe("");
    const { result } = renderHook(() => useClientDraftAssetPreviewUrl(staged.path));
    expect(result.current).toBe("");

    await waitFor(() => expect(result.current).toBe("blob:draft-preview-1"));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("retains the preview across unmount/remount within the grace period and revokes after expiry", async () => {
    const staged = stageClientDraftAsset(
      new Blob([new Uint8Array([7, 8])], { type: "image/png" }),
      "grace.png",
    );
    await staged.saved;
    await warmClientDraftAssetPreviews([staged.path]);

    vi.useFakeTimers();

    const first = renderHook(() => useClientDraftAssetPreviewUrl(staged.path));
    expect(first.result.current).toBe("blob:draft-preview-1");

    first.unmount();
    act(() => {
      vi.advanceTimersByTime(CLIENT_DRAFT_PREVIEW_GRACE_MS - 1);
    });
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(resolveClientDraftAssetPreview(staged.path)).toBe("blob:draft-preview-1");

    const second = renderHook(() => useClientDraftAssetPreviewUrl(staged.path));
    expect(second.result.current).toBe("blob:draft-preview-1");

    // Staying mounted keeps the preview alive past the original grace deadline.
    act(() => {
      vi.advanceTimersByTime(CLIENT_DRAFT_PREVIEW_GRACE_MS * 2);
    });
    expect(revokeObjectURL).not.toHaveBeenCalled();

    second.unmount();
    act(() => {
      vi.advanceTimersByTime(CLIENT_DRAFT_PREVIEW_GRACE_MS);
    });
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:draft-preview-1");
    expect(resolveClientDraftAssetPreview(staged.path)).toBe("");
  });

  it("revokes immediately on explicit revoke or asset reclamation", async () => {
    const first = stageClientDraftAsset(
      new Blob([new Uint8Array([1])], { type: "image/png" }),
      "a.png",
    );
    const second = stageClientDraftAsset(
      new Blob([new Uint8Array([2])], { type: "image/png" }),
      "b.png",
    );
    await Promise.all([first.saved, second.saved]);
    await warmClientDraftAssetPreviews([first.path, second.path]);

    const { result, unmount } = renderHook(() => useClientDraftAssetPreviewUrl(first.path));
    expect(result.current).toBe("blob:draft-preview-1");
    unmount();

    revokeClientDraftAssetPreview(first.path);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:draft-preview-1");
    expect(resolveClientDraftAssetPreview(first.path)).toBe("");

    await reclaimClientDraftAssets([second.path], new Set());
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:draft-preview-2");
    expect(resolveClientDraftAssetPreview(second.path)).toBe("");
  });

  it("evicts oldest unreferenced entries when exceeding MAX_CLIENT_DRAFT_PREVIEWS", async () => {
    const paths: string[] = [];
    for (let i = 0; i <= MAX_CLIENT_DRAFT_PREVIEWS; i += 1) {
      const asset = stageClientDraftAsset(
        new Blob([new Uint8Array([i % 255])], { type: "image/png" }),
        `img-${i}.png`,
      );
      await asset.saved;
      paths.push(asset.path);
    }

    await warmClientDraftAssetPreviews(paths);

    expect(resolveClientDraftAssetPreview(paths[0]!)).toBe("");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:draft-preview-1");
    expect(resolveClientDraftAssetPreview(paths[MAX_CLIENT_DRAFT_PREVIEWS]!)).toBe(
      `blob:draft-preview-${MAX_CLIENT_DRAFT_PREVIEWS + 1}`,
    );
  });

  it("degrades safely to an empty string when URL.createObjectURL is unavailable", async () => {
    Reflect.deleteProperty(URL, "createObjectURL");
    const staged = stageClientDraftAsset(
      new Blob([new Uint8Array([9])], { type: "image/png" }),
      "no-url.png",
    );
    await staged.saved;

    await warmClientDraftAssetPreviews([staged.path]);
    expect(resolveClientDraftAssetPreview(staged.path)).toBe("");

    const { result } = renderHook(() => useClientDraftAssetPreviewUrl(staged.path));
    expect(result.current).toBe("");
  });

  it("does not evict a newly warmed preview when all MAX_CLIENT_DRAFT_PREVIEWS slots are active", async () => {
    const activeHooks: Array<() => void> = [];
    for (let i = 0; i < MAX_CLIENT_DRAFT_PREVIEWS; i += 1) {
      const asset = stageClientDraftAsset(
        new Blob([new Uint8Array([i % 255])], { type: "image/png" }),
        `active-${i}.png`,
      );
      await asset.saved;
      const hook = renderHook(() => useClientDraftAssetPreviewUrl(asset.path));
      await waitFor(() => expect(hook.result.current).not.toBe(""));
      activeHooks.push(hook.unmount);
    }

    try {
      const extra = stageClientDraftAsset(
        new Blob([new Uint8Array([99])], { type: "image/png" }),
        "extra.png",
      );
      await extra.saved;

      await warmClientDraftAssetPreviews([extra.path]);

      expect(resolveClientDraftAssetPreview(extra.path)).toBe(
        `blob:draft-preview-${MAX_CLIENT_DRAFT_PREVIEWS + 1}`,
      );
      expect(revokeObjectURL).not.toHaveBeenCalled();
    } finally {
      for (const unmount of activeHooks) unmount();
    }
  });

  it("does not churn subscriptions or grace timers when rerendering with the same path", async () => {
    const staged = stageClientDraftAsset(
      new Blob([new Uint8Array([1, 2])], { type: "image/png" }),
      "stable.png",
    );
    await staged.saved;
    await warmClientDraftAssetPreviews([staged.path]);

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const { result, rerender, unmount } = renderHook(
      ({ path }: { path: string }) => useClientDraftAssetPreviewUrl(path),
      { initialProps: { path: staged.path } },
    );
    expect(result.current).toBe("blob:draft-preview-1");

    setTimeoutSpy.mockClear();
    clearTimeoutSpy.mockClear();

    rerender({ path: staged.path });
    rerender({ path: staged.path });

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(clearTimeoutSpy).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    unmount();
  });
});
