import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearImageThumbs,
  peekImageThumb,
  retainImageThumb,
  storeImageThumb,
} from "./imageThumbCache";

describe("imageThumbCache", () => {
  let revoke: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(() => {
    clearImageThumbs();
    vi.restoreAllMocks();
  });

  it("keys thumbnails by source and request", () => {
    const thumb = storeImageThumb("a.png", "160", "blob:a");
    expect(peekImageThumb("a.png", "160")).toBe(thumb);
    expect(peekImageThumb("a.png", "96")).toBeNull();
    expect(peekImageThumb("b.png", "160")).toBeNull();
  });

  it("evicts the least recently shown source and revokes its URL", () => {
    storeImageThumb("first.png", "160", "blob:first");
    storeImageThumb("second.png", "160", "blob:second");
    retainImageThumb(peekImageThumb("first.png", "160")!)();
    for (let i = 0; i < 95; i++) storeImageThumb(`${i}.png`, "160", `blob:${i}`);
    expect(peekImageThumb("first.png", "160")).not.toBeNull();
    expect(peekImageThumb("second.png", "160")).toBeNull();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:second");
  });

  it("keeps an evicted URL alive until its last tile releases it", () => {
    const release = retainImageThumb(storeImageThumb("a.png", "160", "blob:a"));
    clearImageThumbs();
    expect(revoke).not.toHaveBeenCalled();
    release();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:a");
  });

  it("bounds the source text retained by data URLs", () => {
    const big = "x".repeat(20 * 1024 * 1024);
    storeImageThumb(`a${big}`, "160", "blob:a");
    storeImageThumb(`b${big}`, "160", "blob:b");
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:a");
    expect(peekImageThumb(`b${big}`, "160")).not.toBeNull();
  });
});
