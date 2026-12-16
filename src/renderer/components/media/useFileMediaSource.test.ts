import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorMediaSource, type EditorMediaSource } from "./fileMediaSource";
import { useFileMediaSource } from "./useFileMediaSource";

vi.mock("./fileMediaSource", () => ({
  createEditorMediaSource: vi.fn<typeof createEditorMediaSource>(),
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});
const location = { kind: "posix" as const, path: "/project" };
function source(id: string): EditorMediaSource {
  return {
    ticket: `pc_media_${id}`,
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    url: `http://host/${id}`,
    sizeBytes: 10,
    modifiedAtMs: 1,
    contentType: "video/mp4",
    renew: vi.fn<EditorMediaSource["renew"]>(async () => ({
      ticket: `pc_media_${id}`,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    })),
    release: vi.fn<() => Promise<void>>(async () => {}),
    readImageBytes: async () => new Uint8Array(),
  };
}

describe("editor media source ownership", () => {
  it("retires a late result from a switched file, hides the previous coordinate and releases on unmount", async () => {
    let complete!: (source: EditorMediaSource) => void;
    const first = source("first");
    const second = source("second");
    vi.mocked(createEditorMediaSource)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      )
      .mockResolvedValueOnce(second);
    const screen = renderHook(({ path }) => useFileMediaSource(location, path, 1, 0), {
      initialProps: { path: "first.mp4" },
    });
    screen.rerender({ path: "second.mp4" });
    await waitFor(() => expect(screen.result.current.source).toBe(second));
    await act(async () => complete(first));
    expect(first.release).toHaveBeenCalledOnce();
    expect(screen.result.current.source).toBe(second);
    screen.unmount();
    expect(second.release).toHaveBeenCalledOnce();
  });

  it("renews the same ticket/URL through 90s/180s without reminting, releasing, or resetting metadata/read ownership", async () => {
    vi.useFakeTimers();
    const first = source("first");
    vi.mocked(createEditorMediaSource).mockResolvedValue(first);
    const screen = renderHook(() => useFileMediaSource(location, "clip.mp4", 1, 0));
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(181_000));
    expect(first.renew).toHaveBeenCalledTimes(2);
    expect(createEditorMediaSource).toHaveBeenCalledOnce();
    expect(first.release).not.toHaveBeenCalled();
    expect(screen.result.current.source).toMatchObject({
      url: first.url,
      ticket: first.ticket,
      sizeBytes: first.sizeBytes,
      readImageBytes: first.readImageBytes,
    });
    expect(Date.parse(screen.result.current.source!.expiresAt)).toBe(Date.now() + 119_000);
    screen.unmount();
    expect(first.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a valid source through transient/older-host failures, retries with a bound, and retires only at expiry", async () => {
    vi.useFakeTimers();
    const first = source("first");
    vi.mocked(first.renew).mockRejectedValue(new Error("404"));
    vi.mocked(createEditorMediaSource).mockResolvedValue(first);
    const screen = renderHook(() => useFileMediaSource(location, "clip.mp4", 1, 0));
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(119_999));
    expect(first.renew).toHaveBeenCalledTimes(3);
    expect(screen.result.current.source).toBe(first);
    expect(screen.result.current.failed).toBe(false);
    expect(first.release).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.result.current.failed).toBe(true);
    expect(screen.result.current.source).toBeNull();
    expect(first.release).toHaveBeenCalledOnce();
    screen.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not spin near a session limit and ignores late renewal after retirement", async () => {
    vi.useFakeTimers();
    const first = source("first");
    vi.mocked(first.renew).mockResolvedValue({ ticket: first.ticket, expiresAt: first.expiresAt });
    vi.mocked(createEditorMediaSource).mockResolvedValue(first);
    const screen = renderHook(() => useFileMediaSource(location, "clip.mp4", 1, 0));
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(119_999));
    expect(first.renew).toHaveBeenCalledOnce();
    expect(first.release).not.toHaveBeenCalled();
    screen.unmount();
    expect(vi.getTimerCount()).toBe(0);

    const second = source("late");
    let complete!: (value: { ticket: string; expiresAt: string }) => void;
    vi.mocked(second.renew).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    vi.mocked(createEditorMediaSource).mockResolvedValue(second);
    const next = renderHook(() => useFileMediaSource(location, "other.mp4", 1, 0));
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    next.unmount();
    await act(async () =>
      complete({ ticket: second.ticket, expiresAt: new Date(Date.now() + 120_000).toISOString() }),
    );
    expect(second.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("expires a session-capped preview honestly without auto-remint and recovers only after explicit Reload", async () => {
    vi.useFakeTimers();
    const capped = { ...source("capped"), expiresAt: new Date(Date.now() + 2_000).toISOString() };
    const refreshed = source("refreshed");
    vi.mocked(createEditorMediaSource)
      .mockResolvedValueOnce(capped)
      .mockResolvedValueOnce(refreshed);
    const screen = renderHook(({ reload }) => useFileMediaSource(location, "clip.mp4", 1, reload), {
      initialProps: { reload: 0 },
    });
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.result.current.failed).toBe(true);
    expect(screen.result.current.source).toBeNull();
    expect(createEditorMediaSource).toHaveBeenCalledOnce();
    expect(capped.renew).not.toHaveBeenCalled();
    expect(capped.release).toHaveBeenCalledOnce();
    screen.rerender({ reload: 1 }); // The existing explicit Reload control changes this scope key.
    await act(async () => {});
    expect(screen.result.current.failed).toBe(false);
    expect(screen.result.current.source).toBe(refreshed);
    expect(createEditorMediaSource).toHaveBeenCalledTimes(2);
    screen.unmount();
    expect(refreshed.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the active source mounted during same-file reload and skips redundant watcher catch-up", async () => {
    vi.useFakeTimers();
    const first = { ...source("first"), modifiedAtMs: 100 };
    const second = { ...source("second"), modifiedAtMs: 200 };
    const third = { ...source("third"), modifiedAtMs: 300 };
    let resolveSecond!: (value: EditorMediaSource) => void;
    let resolveThird!: (value: EditorMediaSource) => void;
    vi.mocked(createEditorMediaSource)
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveThird = resolve;
          }),
      );
    const screen = renderHook(
      ({ version, reload }) => useFileMediaSource(location, "tone.wav", version, reload),
      { initialProps: { version: 1, reload: 0 } },
    );
    await act(async () => {});
    expect(screen.result.current.source).toBe(first);

    screen.rerender({ version: 1, reload: 1 });
    expect(screen.result.current.source).toBe(first);
    expect(first.release).not.toHaveBeenCalled();

    await act(async () => resolveSecond(second));
    expect(screen.result.current.source).toBe(second);
    expect(first.release).toHaveBeenCalledOnce();

    screen.rerender({ version: 200, reload: 1 });
    expect(screen.result.current.source).toBe(second);
    expect(createEditorMediaSource).toHaveBeenCalledTimes(2);
    expect(second.release).not.toHaveBeenCalled();

    screen.rerender({ version: 300, reload: 1 });
    expect(screen.result.current.source).toBe(second);
    expect(second.release).not.toHaveBeenCalled();

    await act(async () => resolveThird(third));
    expect(screen.result.current.source).toBe(third);
    expect(second.release).toHaveBeenCalledOnce();

    screen.unmount();
    expect(third.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
