import { afterEach, describe, expect, it, vi } from "vitest";
import { writeSubmittedPrompt } from "./promptWrite";

describe("writeSubmittedPrompt", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops before the next chunk when its admission fence closes", async () => {
    vi.useFakeTimers();
    let current = true;
    const write = vi.fn<(data: string) => void>(() => {
      current = false;
    });
    const pending = writeSubmittedPrompt(
      { write },
      ["text", "\r"],
      { kind: "posix", path: "/tmp/project" },
      () => current,
    );
    const result = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(8);
    expect(await result).toEqual(expect.any(Error));
    expect(write.mock.calls).toEqual([["text"]]);
  });

  it("keeps a prompt submitted when Stop follows its final write", async () => {
    vi.useFakeTimers();
    let current = true;
    const write = vi.fn<(data: string) => void>((chunk) => {
      if (chunk === "\r") current = false;
    });
    const pending = writeSubmittedPrompt(
      { write },
      ["text", "\r"],
      { kind: "posix", path: "/tmp/project" },
      () => current,
    );
    await vi.advanceTimersByTimeAsync(8);
    await expect(pending).resolves.toBeUndefined();
    expect(write.mock.calls).toEqual([["text"], ["\r"]]);
  });

  it("writes direct-input chunks sequentially with delays between them", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(data: string) => void>();

    const pending = writeSubmittedPrompt({ write }, ["h", "i", "\r"], {
      kind: "posix",
      path: "/tmp/project",
    });

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenNthCalledWith(1, "h");

    await vi.advanceTimersByTimeAsync(24);
    await pending;

    expect(write).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenNthCalledWith(2, "i");
    expect(write).toHaveBeenNthCalledWith(3, "\r");
  });

  it("preserves inner newlines on posix so the prompt is not submitted mid-stream", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(data: string) => void>();

    const pending = writeSubmittedPrompt({ write }, ["hi\n\n@/tmp/file ", "\r"], {
      kind: "posix",
      path: "/tmp/project",
    });

    await vi.advanceTimersByTimeAsync(16);
    await pending;

    expect(write).toHaveBeenNthCalledWith(1, "hi\n\n@/tmp/file ");
    expect(write).toHaveBeenNthCalledWith(2, "\r");
  });

  it("passes chunks through unchanged on Windows", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(data: string) => void>();

    const pending = writeSubmittedPrompt({ write }, ["hi\n\n@C:/tmp/file ", "\r"], {
      kind: "windows",
      path: "C:/tmp/project",
    });

    await vi.advanceTimersByTimeAsync(16);
    await pending;

    expect(write).toHaveBeenNthCalledWith(1, "hi\n\n@C:/tmp/file ");
    expect(write).toHaveBeenNthCalledWith(2, "\r");
  });
});
