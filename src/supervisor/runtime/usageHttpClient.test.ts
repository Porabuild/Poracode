import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNodeHttpClient } from "./usageHttpClient";

describe("createNodeHttpClient", () => {
  afterEach(() => vi.unstubAllGlobals());

  // eslint-disable-next-line vitest/expect-expect -- Concurrent cases assert through the per-test context expect.
  it.concurrent("recovers from an actual socket closed before the response", async (context) => {
    let requests = 0;
    const server = createServer((req, res) => {
      requests += 1;
      if (requests === 1) req.socket.destroy();
      else res.end('{"usage":42}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      context
        .expect(await createNodeHttpClient().request({ url: `http://127.0.0.1:${port}/quota` }))
        .toMatchObject({ status: 200, body: '{"usage":42}' });
      context.expect(requests).toBe(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  // eslint-disable-next-line vitest/expect-expect -- Concurrent cases assert through the per-test context expect.
  it.concurrent.for([
    "EAI_AGAIN",
    "ENOTFOUND",
    "ECONNRESET",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
  ])("recovers a GET from %s without requiring a manual refresh", async (code, context) => {
    const calls: Parameters<typeof fetch>[] = [];
    const fetchFake: typeof fetch = async (input, init) => {
      calls.push([input, init]);
      if (calls.length === 1) {
        throw new TypeError("fetch failed", { cause: { code } });
      }
      return new Response('{"usage":42}', { status: 200 });
    };

    const request = createNodeHttpClient(fetchFake).request({
      url: "https://usage.example/quota",
      headers: { Authorization: "Bearer fixture" },
      redirect: "error",
    });
    context.expect(calls).toHaveLength(1);
    context.expect(await request).toMatchObject({ status: 200, body: '{"usage":42}' });
    context.expect(calls).toHaveLength(2);
    context.expect(calls[1]).toEqual(calls[0]);
  });

  // eslint-disable-next-line vitest/expect-expect -- Concurrent cases assert through the per-test context expect.
  it.concurrent("stops after one retry when the connection remains unavailable", async (context) => {
    const error = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    const calls: Parameters<typeof fetch>[] = [];
    const fetchFake: typeof fetch = async (input, init) => {
      calls.push([input, init]);
      throw error;
    };

    await context
      .expect(
        createNodeHttpClient(fetchFake).request({
          url: "https://usage.example/quota",
          method: "GET",
        }),
      )
      .rejects.toBe(error);
    context.expect(calls).toHaveLength(2);
  });

  it("reads the current global fetch at request time", async () => {
    const client = createNodeHttpClient();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await client.request({ url: "https://usage.example/quota" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the original timeout while waiting to retry", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createNodeHttpClient().request({ url: "https://usage.example/quota", timeoutMs: 500 }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts the retry at the original deadline", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ETIMEDOUT" } }))
      .mockImplementationOnce(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createNodeHttpClient().request({ url: "https://usage.example/quota", timeoutMs: 1_500 }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 429, 503])("does not retry HTTP %i responses", async (status) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status }));
    vi.stubGlobal("fetch", fetchMock);

    expect(
      await createNodeHttpClient().request({ url: "https://usage.example/quota" }),
    ).toMatchObject({
      status,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["CERT_HAS_EXPIRED", "ERR_INVALID_URL", undefined])(
    "does not retry non-transient failures (%s)",
    async (code) => {
      const error = new TypeError("fetch failed", { cause: { code } });
      const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(error);
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        createNodeHttpClient().request({ url: "https://usage.example/quota" }),
      ).rejects.toBe(error);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("does not replay a POST after a connection failure", async () => {
    const error = new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(error);
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createNodeHttpClient().request({
        url: "https://oauth.example/token",
        method: "POST",
        body: "fixture-form",
      }),
    ).rejects.toBe(error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("passes the caller's redirect policy to fetch", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await createNodeHttpClient().request({
      method: "POST",
      url: "https://oauth2.googleapis.com/token",
      body: "secret-form",
      redirect: "error",
    });

    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
  });
});
