import { afterEach, describe, expect, it, vi } from "vitest";

const runNativeCommandMock = vi.hoisted(() =>
  vi.fn<typeof import("@/shared/native/runNativeCommand").runNativeCommand>(),
);
const resolveHostdMock = vi.hoisted(() =>
  vi.fn<() => string | undefined>(() => "/native/poracode-hostd"),
);

vi.mock("@/shared/native/hostdBinary", () => ({ tryResolveHostdBinary: resolveHostdMock }));
vi.mock("@/shared/native/runNativeCommand", () => ({ runNativeCommand: runNativeCommandMock }));

import { fetchPublicRegistry } from "./publicRegistryTransport";

afterEach(() => {
  vi.unstubAllEnvs();
  runNativeCommandMock.mockReset();
  resolveHostdMock.mockReset().mockReturnValue("/native/poracode-hostd");
});

describe("fetchPublicRegistry", () => {
  it("uses the native one-shot endpoint with a credential-free environment", async () => {
    vi.stubEnv("OPENAI_API_KEY", "must-not-cross-process");
    runNativeCommandMock.mockResolvedValue({
      stdout: JSON.stringify({
        ok: true,
        status: 200,
        bodyBase64: Buffer.from('{"version":"1.2.3"}').toString("base64"),
      }),
      stderr: "",
    });

    await expect(
      fetchPublicRegistry({ source: "npm-latest", target: "@scope/package" }),
    ).resolves.toEqual({ status: 200, body: Buffer.from('{"version":"1.2.3"}') });

    expect(runNativeCommandMock).toHaveBeenCalledWith(
      "/native/poracode-hostd",
      ["--provider-registry-stdio"],
      expect.objectContaining({
        input: JSON.stringify({ source: "npm-latest", target: "@scope/package" }),
        timeout: 10_000,
        maxBuffer: 12 * 1024 * 1024,
        env: expect.not.objectContaining({ OPENAI_API_KEY: expect.anything() }),
      }),
    );
  });

  it("fails closed on malformed, unsuccessful, or oversized native replies", async () => {
    runNativeCommandMock.mockResolvedValueOnce({ stdout: "not json", stderr: "" });
    await expect(fetchPublicRegistry({ source: "acp-registry" })).rejects.toThrow("invalid reply");

    runNativeCommandMock.mockResolvedValueOnce({ stdout: "null", stderr: "" });
    await expect(fetchPublicRegistry({ source: "acp-registry" })).rejects.toThrow("invalid reply");

    runNativeCommandMock.mockResolvedValueOnce({ stdout: "[]", stderr: "" });
    await expect(fetchPublicRegistry({ source: "acp-registry" })).rejects.toThrow("invalid reply");

    runNativeCommandMock.mockResolvedValueOnce({
      stdout: JSON.stringify({ ok: false, error: "request-failed" }),
      stderr: "",
    });
    await expect(fetchPublicRegistry({ source: "acp-registry" })).rejects.toThrow("request failed");

    runNativeCommandMock.mockResolvedValueOnce({
      stdout: JSON.stringify({ ok: true, status: 200, bodyBase64: "!!!!" }),
      stderr: "",
    });
    await expect(fetchPublicRegistry({ source: "acp-registry" })).rejects.toThrow(
      "invalid response",
    );
    runNativeCommandMock.mockResolvedValueOnce({
      stdout: JSON.stringify({
        ok: true,
        status: 200,
        bodyBase64: Buffer.alloc(256 * 1024 + 1).toString("base64"),
      }),
      stderr: "",
    });
    await expect(
      fetchPublicRegistry({ source: "homebrew-cask", target: "fixture" }),
    ).rejects.toThrow("limit");
  });

  it("decodes a maximum-sized valid registry response without regex scanning", async () => {
    const expected = Buffer.alloc(8 * 1024 * 1024, 7);
    runNativeCommandMock.mockResolvedValue({
      stdout: JSON.stringify({
        ok: true,
        status: 200,
        bodyBase64: expected.toString("base64"),
      }),
      stderr: "",
    });

    const result = await fetchPublicRegistry({ source: "acp-registry" });
    expect(result.body.byteLength).toBe(expected.byteLength);
    expect(result.body[0]).toBe(7);
    expect(result.body.at(-1)).toBe(7);
  });
});
