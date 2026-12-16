import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindNativeAcpTextReader,
  readTextFileContent,
  type NativeAcpTextReader,
} from "./sessionTextFileRead";

describe("ACP native text reads", () => {
  let unbind: (() => void) | undefined;
  afterEach(() => {
    unbind?.();
    unbind = undefined;
  });

  it("uses a raw native read for an unrestricted request", async () => {
    const reader = vi.fn<NativeAcpTextReader>(async () => ({ content: "raw\r\n🙂\n" }));
    unbind = bindNativeAcpTextReader(reader);

    await expect(readTextFileContent("/project/file.txt", undefined, null)).resolves.toBe(
      "raw\r\n🙂\n",
    );
    expect(reader).toHaveBeenCalledWith("/project/file.txt", null, null);
  });

  it("normalizes ordinary ranges without changing one-based line semantics", async () => {
    const reader = vi.fn<NativeAcpTextReader>(
      async (_path: string, line: number | null, limit: number | null) => ({
        content: `${line}:${limit}`,
      }),
    );
    unbind = bindNativeAcpTextReader(reader);

    await expect(readTextFileContent("/project/file.txt", 2.9, 4.8)).resolves.toBe("2:4");
    await expect(readTextFileContent("/project/file.txt", -4, -2)).resolves.toBe("1:0");
    await expect(readTextFileContent("/project/file.txt", null, 0)).resolves.toBe("1:0");
  });

  it("keeps NaN and infinities equivalent to JS slice indexes using safe integers", async () => {
    const reader = vi.fn<NativeAcpTextReader>(
      async (_path: string, line: number | null, limit: number | null) => ({
        content: `${line}:${limit}`,
      }),
    );
    unbind = bindNativeAcpTextReader(reader);

    await readTextFileContent("/project/file.txt", Number.NaN, Number.NaN);
    await readTextFileContent(
      "/project/file.txt",
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    );
    await readTextFileContent(
      "/project/file.txt",
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    );
    expect(reader.mock.calls).toEqual([
      ["/project/file.txt", 1, 0],
      ["/project/file.txt", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
      ["/project/file.txt", 1, 0],
    ]);
  });

  it("clamps finite values to the safe integer transport range", async () => {
    const reader = vi.fn<NativeAcpTextReader>(async () => ({ content: "ok" }));
    unbind = bindNativeAcpTextReader(reader);

    await readTextFileContent(
      "/project/file.txt",
      Number.MAX_SAFE_INTEGER + 100,
      Number.MAX_SAFE_INTEGER + 100,
    );
    expect(reader).toHaveBeenCalledWith(
      "/project/file.txt",
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    );
  });

  it("preserves native filesystem error codes", async () => {
    unbind = bindNativeAcpTextReader(async () => ({ code: "ENOENT" }));
    await expect(readTextFileContent("/project/missing.txt", 1, 10)).rejects.toMatchObject({
      code: "ENOENT",
      message: "Native ACP text read failed (ENOENT).",
    });
  });

  it("fails closed before the native host binds", async () => {
    await expect(readTextFileContent("/project/file.txt", null, null)).rejects.toThrow(
      "Native ACP text reader is not bound.",
    );
  });
});
